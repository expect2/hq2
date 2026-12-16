import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type {
  PageApplyReceipt,
  PageApplyRequest,
  PageReadRequest,
  PageReadResult,
  PageRunRequest,
  PageRunResult,
} from "../pages/types.js";
import type {
  AgentSendResult,
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  Team,
} from "../shared/protocol.js";

export const HQ2_MCP_SERVER_NAME_PREFIX = "hq2_" as const;

export const HQ2_MCP_COORDINATION_TOOLS = [
  "whoami",
  "peers",
  "board_read",
  "board_reply",
  "board_post",
  "send",
  "artifact_publish",
  "assignment_reply",
  "page_read",
  "page_apply",
  "page_run",
] as const;

export type Hq2McpToolName = (typeof HQ2_MCP_COORDINATION_TOOLS)[number];

const ALLOWED_TOOL_SET: ReadonlySet<string> = new Set<string>(HQ2_MCP_COORDINATION_TOOLS);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";

export interface Hq2McpTokenGrant {
  token: string;
  url: string;
  serverName: string;
  generation: number;
}

export function buildAcpHttpMcpServerEntry(grant: Hq2McpTokenGrant): Record<string, unknown> {
  return {
    type: "http",
    name: grant.serverName,
    url: grant.url,
    headers: [{ name: "Authorization", value: `Bearer ${grant.token}` }],
  };
}

export interface Hq2McpPublishArtifactParams {
  threadId?: string;
  title?: string;
  summary: string;
  files?: string[];
  revise?: string;
  texts?: Array<{ name?: string; content: string }>;
}

export interface Hq2McpPublishArtifactResult {
  ref: string;
  revisionRef: string;
  title: string;
  summary: string;
  threadId: string | null;
  url: string;
  deduplicated: boolean;
}

export interface Hq2McpServerHost {
  /** Looks up a session owned locally by THIS daemon (never remote-only proxy sessions). */
  getLocalSession(sessionId: string): AgentSession | undefined;
  /** Optional lookup across local + federated sessions for formatting teammate labels. */
  getSessionById?(sessionId: string): AgentSession | undefined;
  /** Returns true while a local session is fenced by an in-flight or committed teleport move. */
  isSessionTeleportFenced(sessionId: string): boolean;
  /** Looks up a team by ID across merged local + federated teams. */
  getTeamById(teamId: string): Team | undefined;
  /** Returns the org-chart payload (teams, teammates, standalone agents) matching `hq2 peers`. */
  getPeersData(callerSessionId: string): Record<string, unknown>;
  /** Reads a Board or local thread by ID. */
  boardReadThread(threadId: string, options?: { tail?: number }): Promise<BoardThread | null>;
  /** Lists Board threads optionally filtered by channel. */
  boardListThreads(channel?: string): Promise<BoardThreadSummary[]>;
  /** Replies to a thread strictly as the token-bound session's boardProfile. */
  boardReplyAs(
    session: AgentSession,
    params: { threadId: string; text: string },
  ): Promise<BoardMessage | null | undefined>;
  /** Posts a new thread strictly as the token-bound session's boardProfile. */
  boardPostAs(
    session: AgentSession,
    params: { channel: string; text: string },
  ): Promise<BoardMessage | null | undefined>;
  /** Sends a peer or team message strictly from the token-bound session. */
  agentSend(
    session: AgentSession,
    params: { target: string; message: string; threadId?: string },
  ): Promise<AgentSendResult>;
  /** Publishes or revises an artifact strictly authored by the token-bound session. */
  publishArtifact(
    session: AgentSession,
    params: Hq2McpPublishArtifactParams,
  ): Promise<Hq2McpPublishArtifactResult>;
  /** Delivers a private assignment verdict strictly bound to `(session.id, assignmentId)` with zero Board leakage. */
  replyToPrivateAssignment?(
    session: AgentSession,
    params: { assignmentId: string; text: string; deliveryId?: string },
  ): Promise<Record<string, unknown>>;
  /** Reads a Living Page strictly as the token-bound persistent session. */
  pageRead?(session: AgentSession, params: PageReadRequest): Promise<PageReadResult>;
  /** Applies a bounded atomic batch of Living Page ops strictly as the token-bound persistent session. */
  pageApply?(session: AgentSession, params: PageApplyRequest): Promise<PageApplyReceipt>;
  /** Runs Level 2 Code Mode JS in a disposable QuickJS WASM sandbox scoped to a Living Page. */
  pageRun?(session: AgentSession, params: PageRunRequest): Promise<PageRunResult>;
  /** Optional daemon logger (never pass tokens to this). */
  log?(level: "info" | "warn" | "error", msg: string): void;
}

interface SessionTokenRecord {
  sessionId: string;
  generation: number;
  serverName: string;
  token: string;
  tokenBuf: Buffer;
  issuedAt: number;
  handshakeVerified: boolean;
}

interface McpToolExecResult {
  text: string;
  isError?: boolean;
}

interface McpToolDefinition {
  name: Hq2McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "whoami",
    description: "Return this agent's hq2 identity (sessionId, name, handle, board profile, team, role, host, cwd).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "peers",
    description: "List active hq2 teams, teammates, and standalone agents (same org chart as `hq2 peers`).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "board_read",
    description: "Read a Board/local thread by threadId, or list recent threads in a channel.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread ID to read." },
        channel: { type: "string", description: "Channel name (without #) when listing threads." },
        tail: { type: "number", description: "Limit number of replies (or threads when listing)." },
        all: { type: "boolean", description: "Return all replies (or list across all channels)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "board_reply",
    description: "Reply to a Board or local thread as this agent's hq2 profile.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Target thread ID to reply in." },
        text: { type: "string", description: "Reply text (Markdown supported)." },
      },
      required: ["threadId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "board_post",
    description: "Post a new message/thread to a Board channel (defaults to this agent's team channel).",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Target channel (defaults to team boardChannel)." },
        text: { type: "string", description: "Post text (Markdown supported)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "send",
    description: "Send a message to a peer agent or team (equivalent to `hq2 send`).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Recipient peer name/handle/profile or team name." },
        text: { type: "string", description: "Message text to send." },
        threadId: { type: "string", description: "Optional Board/local thread ID to reply in." },
      },
      required: ["target", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "artifact_publish",
    description: "Publish or revise a review artifact into a thread as this agent.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Thread ID to publish the artifact into." },
        title: { type: "string", description: "Artifact title (required for new artifacts)." },
        summary: { type: "string", description: "Plain-text summary of the artifact or revision." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Local file paths (relative to session cwd or absolute) to snapshot.",
        },
        revise: { type: "string", description: "Existing artifact ref to revise (e.g. `A17@1`)." },
        content: { type: "string", description: "Inline text/Markdown content to attach as a part." },
        filename: { type: "string", description: "Filename for inline `content` (defaults to `note.md`)." },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
  },
  {
    name: "assignment_reply",
    description:
      "Reply directly to an isolated private Slack assignment owned by this agent (stays strictly in the assigned Slack thread/DM — never posts to Vercel Board or shared channels).",
    inputSchema: {
      type: "object",
      properties: {
        assignmentId: { type: "string", description: "Private assignment ID (e.g. `priv_...`)." },
        text: { type: "string", description: "Verdict/reply text for this private assignment." },
        deliveryId: {
          type: "string",
          description: "Optional idempotent delivery correlation ID.",
        },
      },
      required: ["assignmentId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "page_read",
    description:
      "Read a Living Page (blocks, tables, durable IDs, versions, proposals, comments, asks, or changes). Pass pageId, plain threadId, or omit both when you have a single unambiguous active thread.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Target Living Page ID." },
        threadId: {
          type: "string",
          description:
            "Originating Board/local thread ID to resolve its canonical 1:1 Living Page (preferred over threadBinding).",
        },
        threadBinding: {
          type: "object",
          properties: {
            workspaceId: { type: "string" },
            source: { type: "string" },
            threadId: { type: "string" },
            teamId: { type: "string" },
            threadTitle: { type: "string" },
          },
          required: ["workspaceId", "source", "threadId"],
          description: "Optional explicit thread binding (prefer plain threadId when available).",
        },
        blockIds: { type: "array", items: { type: "string" } },
        tableId: { type: "string" },
        rowIds: { type: "array", items: { type: "string" } },
        includeBlocks: { type: "boolean" },
        includeProposals: { type: "boolean" },
        includeComments: { type: "boolean" },
        includeAsks: { type: "boolean" },
        sinceSeq: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "page_apply",
    description:
      "Submit a bounded atomic batch of Living Page ops (propose_edit, propose_block, delete_block, update_draft, comment, ask_peer) under one opId. Pass pageId, plain threadId, or omit both when you have a single unambiguous active thread.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Target Living Page ID." },
        threadId: {
          type: "string",
          description:
            "Originating Board/local thread ID to resolve its canonical 1:1 Living Page (preferred over threadBinding).",
        },
        threadBinding: {
          type: "object",
          properties: {
            workspaceId: { type: "string" },
            source: { type: "string" },
            threadId: { type: "string" },
            teamId: { type: "string" },
            threadTitle: { type: "string" },
          },
          required: ["workspaceId", "source", "threadId"],
        },
        opId: { type: "string", description: "Caller-chosen idempotency key for this batch." },
        ops: {
          type: "array",
          items: { type: "object" },
          description:
            "Ordered list of typed write ops; each op needs `{ key, op, ... }` where `op` is `propose_block` (`block`, `draftBlocks`, or `tableRow`), `propose_edit` (`blockId`+`expectedVersion`+`proposedText`, or `tableId`+`cells`), `delete_block` (`blockId`, optional `expectedVersion`, `expectedText`, `rationale`, `forceProposal`), `update_draft` (`proposalId`, `expectedDraftVersion`, `blocks` or `appendBlock`), `comment`, or `ask_peer`. Supported block `type` values: `paragraph` (`{ type:'paragraph', text }`), `heading` (`{ type:'heading', level:1|2|3, text }`), `list` (`{ type:'list', ordered?:boolean, items:string[] }`), `callout` (`{ type:'callout', tone, text }`), `code` (`{ type:'code', language, code }`), `diagram` (`{ type:'diagram', format, source, textEquivalent }`), `image` (`{ type:'image', filePath|bytesBase64|assetHash, altText, caption?, mimeType?, width?, height? }` — PNG/JPEG/WebP/GIF up to 10 MB; `filePath` is resolved locally relative to your session cwd), `table` (`{ type:'table', table }`).",
        },
        requesterId: { type: "string", description: "Optional human requester actorId." },
      },
      required: ["opId", "ops"],
      additionalProperties: false,
    },
  },
  {
    name: "page_run",
    description:
      "Run JS against a Living Page in a sandboxed QuickJS WASM isolate (page.read/readTable/changes + at most one page.apply). Pass pageId, plain threadId, or omit both when you have a single unambiguous active thread.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Target Living Page ID." },
        threadId: {
          type: "string",
          description:
            "Originating Board/local thread ID to resolve its canonical 1:1 Living Page (preferred over threadBinding).",
        },
        threadBinding: {
          type: "object",
          properties: {
            workspaceId: { type: "string" },
            source: { type: "string" },
            threadId: { type: "string" },
            teamId: { type: "string" },
            threadTitle: { type: "string" },
          },
          required: ["workspaceId", "source", "threadId"],
        },
        opId: { type: "string", description: "Caller-chosen idempotency key for the single page.apply commit." },
        code: { type: "string", description: "JavaScript code body executed in QuickJS WASM." },
        input: { description: "Optional structured input exposed as `input` / `page.input` inside the sandbox." },
        timeoutMs: { type: "number", description: "Optional wall-clock timeout in ms (default 5000)." },
      },
      required: ["opId", "code"],
      additionalProperties: false,
    },
  },
];

function isAllowedLoopbackHost(hostHeader: string | string[] | undefined): boolean {
  const raw = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim().toLowerCase();
  if (!raw) return true;
  if (/^127\.0\.0\.1(?::\d+)?$/.test(raw)) return true;
  if (/^localhost(?::\d+)?$/.test(raw)) return true;
  if (/^\[::1\](?::\d+)?$/.test(raw)) return true;
  return false;
}

function extractBearerToken(authHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof raw !== "string") return null;
  if (!raw.startsWith("Bearer ")) return null;
  const token = raw.slice("Bearer ".length);
  if (!token || /\s/.test(token)) return null;
  return token;
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => fail(err));
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/**
 * Loopback-only HTTP MCP server hosted inside `hq2d`.
 *
 * Implements the live-verified `agy` ACP HTTP MCP wire contract:
 * - Binds strictly to `127.0.0.1:0`
 * - Per-session in-memory Bearer token auth with `crypto.timingSafeEqual`
 * - Exposes strictly the 7 persistent-agent coordination tools
 * - Enforces token-bound server-side session identity (never trusts caller-supplied identity)
 */
export class Hq2McpServer {
  private server: Server | null = null;
  private startPromise: Promise<{ port: number; url: string }> | null = null;
  private port: number | null = null;
  private readonly openSockets = new Set<Socket>();
  private readonly tokensBySession = new Map<string, SessionTokenRecord>();
  private nextGeneration = 0;

  constructor(private readonly host: Hq2McpServerHost) {}

  getPort(): number | null {
    return this.port;
  }

  getUrl(): string | null {
    return this.port !== null ? `http://127.0.0.1:${this.port}/mcp` : null;
  }

  async ensureStarted(): Promise<{ port: number; url: string }> {
    if (this.server && this.port !== null) {
      return { port: this.port, url: this.getUrl()! };
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<{ port: number; url: string }>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      srv.on("connection", (socket) => {
        this.openSockets.add(socket);
        socket.on("close", () => {
          this.openSockets.delete(socket);
        });
      });
      srv.once("error", (err) => {
        this.startPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          this.startPromise = null;
          srv.close();
          reject(new Error("Hq2McpServer failed to resolve bound loopback port."));
          return;
        }
        this.server = srv;
        this.port = addr.port;
        const url = `http://127.0.0.1:${addr.port}/mcp`;
        this.host.log?.("info", `hq2 MCP server listening on 127.0.0.1:${addr.port}`);
        resolve({ port: addr.port, url });
      });
    });

    return this.startPromise;
  }

  async close(): Promise<void> {
    this.tokensBySession.clear();
    this.startPromise = null;
    const srv = this.server;
    this.server = null;
    this.port = null;
    for (const sock of this.openSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.openSockets.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /**
   * Issues a fresh per-session Bearer token & unguessable server name (`hq2_<8 hex>`),
   * revoking any prior generation for `sessionId`.
   * Call `await ensureStarted()` before calling this method.
   */
  issueTokenForSession(sessionId: string): Hq2McpTokenGrant {
    const url = this.getUrl();
    if (!url) {
      throw new Error("Hq2McpServer is not started; call ensureStarted() before issuing tokens.");
    }
    const session = this.host.getLocalSession(sessionId);
    if (session?.kind === "work") {
      throw new Error("Refused to issue hq2 MCP token for ephemeral work session.");
    }
    this.revokeTokenForSession(sessionId);
    const generation = ++this.nextGeneration;
    const token = randomBytes(32).toString("hex");
    const serverName = `${HQ2_MCP_SERVER_NAME_PREFIX}${randomBytes(4).toString("hex")}`;
    this.tokensBySession.set(sessionId, {
      sessionId,
      generation,
      serverName,
      token,
      tokenBuf: Buffer.from(token, "utf8"),
      issuedAt: Date.now(),
      handshakeVerified: false,
    });
    return {
      token,
      url,
      serverName,
      generation,
    };
  }

  /**
   * Revokes the active credential for `sessionId`.
   * When `expectedGeneration` is supplied, only revokes if that exact generation is still active
   * so late retirement callbacks from an older driver never invalidate a replacement driver's grant.
   */
  revokeTokenForSession(sessionId: string, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined) {
      const current = this.tokensBySession.get(sessionId);
      if (!current || current.generation !== expectedGeneration) return;
    }
    this.tokensBySession.delete(sessionId);
  }

  hasActiveTokenForSession(sessionId: string, expectedGeneration?: number): boolean {
    const rec = this.tokensBySession.get(sessionId);
    if (!rec) return false;
    if (expectedGeneration !== undefined && rec.generation !== expectedGeneration) return false;
    const session = this.host.getLocalSession(sessionId);
    if (!session || session.kind === "work" || this.host.isSessionTeleportFenced(sessionId)) {
      return false;
    }
    return true;
  }

  hasVerifiedSessionHandshake(
    sessionId: string,
    options?: { expectedGeneration?: number; expectedServerName?: string },
  ): boolean {
    const rec = this.tokensBySession.get(sessionId);
    if (!rec || !rec.handshakeVerified) return false;
    if (options?.expectedGeneration !== undefined && rec.generation !== options.expectedGeneration) {
      return false;
    }
    if (options?.expectedServerName !== undefined && rec.serverName !== options.expectedServerName) {
      return false;
    }
    return this.hasActiveTokenForSession(sessionId, rec.generation);
  }

  /**
   * Constant-time token lookup & local session eligibility check.
   * Returns `null` if unknown, revoked, non-local, ephemeral (`kind === "work"`), or teleport-fenced.
   */
  private resolveRecordForToken(token: string): SessionTokenRecord | null {
    if (!token || typeof token !== "string") return null;
    const presentedBuf = Buffer.from(token, "utf8");
    let matched: SessionTokenRecord | null = null;
    for (const rec of this.tokensBySession.values()) {
      if (
        presentedBuf.length === rec.tokenBuf.length &&
        timingSafeEqual(presentedBuf, rec.tokenBuf)
      ) {
        matched = rec;
      }
    }
    if (!matched) return null;

    const session = this.host.getLocalSession(matched.sessionId);
    if (!session || session.kind === "work" || this.host.isSessionTeleportFenced(matched.sessionId)) {
      return null;
    }
    return matched;
  }

  resolveSessionForToken(token: string): string | null {
    return this.resolveRecordForToken(token)?.sessionId ?? null;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, {
        Allow: "POST",
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/mcp" && reqUrl.pathname !== "/mcp/") {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const token = extractBearerToken(req.headers.authorization);
    const tokenRecord = token ? this.resolveRecordForToken(token) : null;
    if (!tokenRecord) {
      res.writeHead(401, {
        "WWW-Authenticate": 'Bearer realm="hq2"',
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    const { sessionId, generation, serverName } = tokenRecord;

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const code = err instanceof Error && err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
      res.writeHead(code, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    // Any JSON-RPC notification (no `id`) -> HTTP 202 empty body
    if (!hasId) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const id = msg.id as string | number | null;
    if (!method) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      });
      return;
    }

    switch (method) {
      case "server/discover": {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      }

      case "ping": {
        sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
        return;
      }

      case "initialize": {
        if (!this.hasActiveTokenForSession(sessionId, generation)) {
          res.writeHead(401, {
            "WWW-Authenticate": 'Bearer realm="hq2"',
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        tokenRecord.handshakeVerified = true;
        const requestedVersion =
          typeof params.protocolVersion === "string" && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : DEFAULT_MCP_PROTOCOL_VERSION;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: "0.1.0" },
          },
        });
        return;
      }

      case "tools/list": {
        if (!this.hasActiveTokenForSession(sessionId, generation)) {
          res.writeHead(401, {
            "WWW-Authenticate": 'Bearer realm="hq2"',
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        tokenRecord.handshakeVerified = true;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOL_DEFINITIONS },
        });
        return;
      }

      case "tools/call": {
        const toolName = typeof params.name === "string" ? params.name : "";
        const toolArgs =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        if (!ALLOWED_TOOL_SET.has(toolName)) {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Unknown or disallowed hq2 MCP tool: ${toolName}` }],
              isError: true,
            },
          });
          return;
        }

        // Recheck that this exact token generation is STILL active immediately before dispatch
        if (!this.hasActiveTokenForSession(sessionId, generation)) {
          res.writeHead(401, {
            "WWW-Authenticate": 'Bearer realm="hq2"',
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }

        const session = this.host.getLocalSession(sessionId);
        if (!session || session.kind === "work" || this.host.isSessionTeleportFenced(sessionId)) {
          res.writeHead(401, {
            "WWW-Authenticate": 'Bearer realm="hq2"',
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }

        try {
          const execRes = await this.executeTool(toolName as Hq2McpToolName, toolArgs, session);
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: execRes.text }],
              ...(execRes.isError ? { isError: true } : {}),
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: message }],
              isError: true,
            },
          });
        }
        return;
      }

      default: {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
        return;
      }
    }
  }

  private async executeTool(
    toolName: Hq2McpToolName,
    args: Record<string, unknown>,
    session: AgentSession,
  ): Promise<McpToolExecResult> {
    if (session.kind === "work") {
      throw new Error("Ephemeral work sessions are not permitted to call hq2 coordination tools.");
    }

    const team = session.teamId ? this.host.getTeamById(session.teamId) : undefined;

    switch (toolName) {
      case "whoami": {
        const payload = {
          sessionId: session.id,
          name: session.name,
          handle: team ? `${team.name}/${session.name}` : (session.title || session.name),
          profile: session.boardProfile ?? null,
          mention: session.boardProfile ? `@hq2/${session.boardProfile}` : null,
          harness: session.harness,
          host: session.host,
          cwd: session.cwd,
          team: team?.name ?? null,
          boardChannel: team ? `#${team.boardChannel}` : null,
          role: session.role ?? null,
        };
        return { text: JSON.stringify(payload, null, 2) };
      }

      case "peers": {
        const data = this.host.getPeersData(session.id);
        return { text: JSON.stringify(data, null, 2) };
      }

      case "board_read": {
        const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
        const all = args.all === true;
        const tail =
          !all && typeof args.tail === "number" && Number.isFinite(args.tail) && args.tail > 0
            ? Math.floor(args.tail)
            : undefined;

        if (threadId) {
          const thread = await this.host.boardReadThread(threadId, tail !== undefined ? { tail } : {});
          if (!thread) {
            throw new Error(`Thread "${threadId}" not found.`);
          }
          return { text: JSON.stringify(thread, null, 2) };
        }

        const rawChannel = typeof args.channel === "string" ? args.channel.trim().replace(/^#/, "") : "";
        const channel = rawChannel || (!all && team?.boardChannel ? team.boardChannel : undefined);
        const threads = await this.host.boardListThreads(channel);
        const result = tail !== undefined ? threads.slice(0, tail) : threads;
        return { text: JSON.stringify(result, null, 2) };
      }

      case "board_reply": {
        const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!threadId) throw new Error("board_reply requires a non-empty `threadId`.");
        if (!text) throw new Error("board_reply requires a non-empty `text`.");
        // Strictly ignore any caller-supplied profile/identity; always use token-bound `session`.
        const msg = await this.host.boardReplyAs(session, { threadId, text });
        if (!msg) {
          return {
            isError: true,
            text: JSON.stringify(
              {
                status: "unconfirmed",
                threadId,
                message:
                  "Board reply is unconfirmed (no receipt returned). Check the thread with board_read before retrying to avoid duplicate replies.",
              },
              null,
              2,
            ),
          };
        }
        return { text: JSON.stringify(this.enrichBoardWriteResult(msg), null, 2) };
      }

      case "board_post": {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) throw new Error("board_post requires a non-empty `text`.");
        const rawChannel = typeof args.channel === "string" ? args.channel.trim().replace(/^#/, "") : "";
        const channel = rawChannel || team?.boardChannel || "";
        if (!channel) {
          throw new Error(
            "board_post requires `channel` when called from a standalone session without a team channel.",
          );
        }
        const msg = await this.host.boardPostAs(session, { channel, text });
        if (!msg) {
          return {
            isError: true,
            text: JSON.stringify(
              {
                status: "unconfirmed",
                channel,
                message:
                  "Board post is unconfirmed (no receipt returned). Check the channel with board_read before retrying to avoid duplicate posts.",
              },
              null,
              2,
            ),
          };
        }
        return { text: JSON.stringify(this.enrichBoardWriteResult(msg), null, 2) };
      }

      case "send": {
        const target = typeof args.target === "string" ? args.target.trim() : "";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        const threadId =
          typeof args.threadId === "string" && args.threadId.trim()
            ? args.threadId.trim()
            : undefined;
        if (!target) throw new Error("send requires a non-empty `target`.");
        if (!text) throw new Error("send requires a non-empty `text`.");
        const res = await this.host.agentSend(session, {
          target,
          message: text,
          ...(threadId ? { threadId } : {}),
        });
        return { text: JSON.stringify(res, null, 2) };
      }

      case "artifact_publish": {
        const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
        const revise = typeof args.revise === "string" && args.revise.trim() ? args.revise.trim() : undefined;
        if (!threadId && !revise) {
          throw new Error("artifact_publish requires a non-empty `threadId`.");
        }
        const rawTitle = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        const rawSummary =
          typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : undefined;
        const files = Array.isArray(args.files)
          ? args.files.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          : undefined;
        const content = typeof args.content === "string" ? args.content : undefined;
        const filename =
          typeof args.filename === "string" && args.filename.trim() ? args.filename.trim() : undefined;
        const texts =
          content !== undefined
            ? [{ ...(filename ? { name: filename } : {}), content }]
            : undefined;

        const summary = rawSummary ?? rawTitle ?? (revise ? "Revised artifact" : "Artifact update");
        const title = rawTitle ?? (!revise ? summary.slice(0, 80) : undefined);

        const published = await this.host.publishArtifact(session, {
          ...(threadId ? { threadId } : {}),
          ...(title ? { title } : {}),
          summary,
          ...(files && files.length > 0 ? { files } : {}),
          ...(revise ? { revise } : {}),
          ...(texts ? { texts } : {}),
        });
        return { text: JSON.stringify(published, null, 2) };
      }

      case "assignment_reply": {
        const assignmentId = typeof args.assignmentId === "string" ? args.assignmentId.trim() : "";
        const text = typeof args.text === "string" ? args.text.trim() : "";
        const deliveryId =
          typeof args.deliveryId === "string" && args.deliveryId.trim()
            ? args.deliveryId.trim()
            : undefined;
        if (!assignmentId) throw new Error("assignment_reply requires a non-empty `assignmentId`.");
        if (!text) throw new Error("assignment_reply requires a non-empty `text`.");
        if (!this.host.replyToPrivateAssignment) {
          throw new Error("Private assignment replies are not enabled on this daemon.");
        }
        const res = await this.host.replyToPrivateAssignment(session, {
          assignmentId,
          text,
          ...(deliveryId ? { deliveryId } : {}),
        });
        return { text: JSON.stringify(res, null, 2) };
      }

      case "page_read": {
        if (!this.host.pageRead) {
          throw new Error("Living Pages service is not configured on this daemon.");
        }
        const readReq: PageReadRequest = {
          ...(args as unknown as PageReadRequest),
          ...(typeof args.pageId === "string" && args.pageId.trim() ? { pageId: args.pageId.trim() } : {}),
          ...(typeof args.threadId === "string" && args.threadId.trim()
            ? { threadId: args.threadId.trim() }
            : {}),
        };
        const res = await this.host.pageRead(session, readReq);
        return { text: JSON.stringify(res, null, 2) };
      }

      case "page_apply": {
        if (!this.host.pageApply) {
          throw new Error("Living Pages service is not configured on this daemon.");
        }
        const opId = typeof args.opId === "string" ? args.opId.trim() : "";
        if (!opId) throw new Error("page_apply requires a non-empty `opId`.");
        if (!Array.isArray(args.ops) || args.ops.length === 0) {
          throw new Error("page_apply requires a non-empty `ops` array.");
        }
        const res = await this.host.pageApply(session, {
          ...(typeof args.pageId === "string" && args.pageId.trim() ? { pageId: args.pageId.trim() } : {}),
          ...(typeof args.threadId === "string" && args.threadId.trim()
            ? { threadId: args.threadId.trim() }
            : {}),
          ...(args.threadBinding && typeof args.threadBinding === "object"
            ? { threadBinding: args.threadBinding as PageApplyRequest["threadBinding"] }
            : {}),
          opId,
          ops: args.ops as PageApplyRequest["ops"],
          ...(typeof args.requesterId === "string" && args.requesterId.trim()
            ? { requesterId: args.requesterId.trim() }
            : {}),
        });
        return { text: JSON.stringify(res, null, 2) };
      }

      case "page_run": {
        if (!this.host.pageRun) {
          throw new Error("Living Pages service is not configured on this daemon.");
        }
        const opId = typeof args.opId === "string" ? args.opId.trim() : "";
        const code = typeof args.code === "string" ? args.code : "";
        if (!opId) throw new Error("page_run requires a non-empty `opId`.");
        if (!code.trim()) throw new Error("page_run requires non-empty `code`.");
        const res = await this.host.pageRun(session, {
          ...(typeof args.pageId === "string" && args.pageId.trim() ? { pageId: args.pageId.trim() } : {}),
          ...(typeof args.threadId === "string" && args.threadId.trim()
            ? { threadId: args.threadId.trim() }
            : {}),
          ...(args.threadBinding && typeof args.threadBinding === "object"
            ? { threadBinding: args.threadBinding as PageRunRequest["threadBinding"] }
            : {}),
          opId,
          code,
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
        });
        return { text: JSON.stringify(res, null, 2), ...(res.ok ? {} : { isError: true }) };
      }
    }
  }

  private enrichBoardWriteResult(msg: BoardMessage): BoardMessage & { warning?: string } {
    const suppressedIds = msg.hq2Delivery?.suppressedSessionIds;
    if (!suppressedIds || suppressedIds.length === 0) return msg;
    const reason = msg.hq2Delivery?.suppressedReason ?? "chatter_limit";
    const targets = suppressedIds.map((id) => {
      const peer = this.host.getSessionById?.(id) ?? this.host.getLocalSession(id);
      return peer?.boardProfile ? `@${peer.boardProfile}` : (peer?.name ?? id);
    });
    return {
      ...msg,
      warning: `Message posted, but wakeup for ${targets.join(", ")} is held until the chatter window clears (${reason}).`,
    };
  }
}
