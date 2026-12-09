import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { runPageCodeMode, type PageCodeModeOptions } from "./codemode.js";
import { PageAuthorityStore } from "./store.js";
import {
  type PageActor,
  type PageApplyOp,
  type ThreadBinding,
  PageAuthorityError,
} from "./types.js";

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024; // 16 MB (allows up to 10 MB base64 assets)

export interface PageAuthorityServerOptions {
  store: PageAuthorityStore;
  host?: string;
  port?: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  publicUrl?: string;
  codeModeOptions?: PageCodeModeOptions;
  /** Optional operational log callback (never receives page content, prompts, or tokens). */
  log?: (entry: { event: string; pageId?: string; actorId?: string; outcome: string }) => void;
}

interface AuthSessionRecord {
  token: string;
  tokenBuf: Buffer;
  actor: PageActor;
  createdAt: number;
}

interface RoomClient {
  ws: WebSocket;
  pageId: string;
  actor: PageActor;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const t = auth.slice("Bearer ".length).trim();
    if (t) return t;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.hq2_page_session) return cookies.hq2_page_session;
  const qToken = url.searchParams.get("token");
  if (qToken && qToken.trim()) return qToken.trim();
  return null;
}

function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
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
        fail(new PageAuthorityError("payload_too_large", "Request body exceeds maximum size.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err));
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PageAuthorityError("invalid_json", "Request body must be a JSON object.", 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PageAuthorityError) throw err;
    throw new PageAuthorityError("invalid_json", "Invalid JSON body.", 400);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

/**
 * Standalone Living Pages HTTP + WebSocket Authority Server.
 *
 * Exposes ONLY the Page origin (`/p/:pageId`, `/api/pages/*`, `/api/invites/*`, `/api/auth/*`, `/ws/pages/:pageId`).
 * Never exposes `hq2d` RPC or `/a/` artifacts.
 */
export class PageAuthorityServer {
  readonly store: PageAuthorityStore;
  private server: HttpServer | HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private readonly host: string;
  private readonly requestedPort: number;
  private boundPort: number | null = null;
  private readonly tlsEnabled: boolean;
  private readonly tlsCertPath?: string;
  private readonly tlsKeyPath?: string;
  private readonly publicUrl?: string;
  private readonly codeModeOptions?: PageCodeModeOptions;
  private readonly logFn?: PageAuthorityServerOptions["log"];

  private readonly authSessions = new Map<string, AuthSessionRecord>();
  private readonly roomClients = new Map<string, Set<RoomClient>>();
  private unsubRevoked: (() => void) | null = null;
  private unsubEvents: (() => void) | null = null;

  constructor(options: PageAuthorityServerOptions) {
    this.store = options.store;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.tlsCertPath = options.tlsCertPath;
    this.tlsKeyPath = options.tlsKeyPath;
    this.tlsEnabled = Boolean(options.tlsCertPath && options.tlsKeyPath);
    this.publicUrl = options.publicUrl;
    this.codeModeOptions = options.codeModeOptions;
    this.logFn = options.log;
  }

  getPort(): number | null {
    return this.boundPort;
  }

  getBaseUrl(): string | null {
    if (this.publicUrl) return this.publicUrl.replace(/\/$/, "");
    if (this.boundPort === null) return null;
    const scheme = this.tlsEnabled ? "https" : "http";
    const displayHost = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return `${scheme}://${displayHost}:${this.boundPort}`;
  }

  getWsBaseUrl(): string | null {
    const base = this.getBaseUrl();
    if (!base) return null;
    return base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  }

  /** Issues a per-person human or per-session agent Bearer/cookie token. */
  issueSessionToken(actor: PageActor): string {
    if (actor.sessionKind === "work") {
      throw new PageAuthorityError(
        "work_helper_forbidden",
        "Refused to issue Living Pages token for ephemeral work session.",
        403,
      );
    }
    const token = randomBytes(32).toString("hex");
    this.authSessions.set(token, {
      token,
      tokenBuf: Buffer.from(token, "utf8"),
      actor: structuredClone(actor),
      createdAt: Date.now(),
    });
    return token;
  }

  revokeToken(token: string): void {
    this.authSessions.delete(token);
  }

  revokeTokensForActor(actorId: string): void {
    for (const [tok, rec] of this.authSessions.entries()) {
      if (rec.actor.actorId === actorId) {
        this.authSessions.delete(tok);
      }
    }
  }

  private resolveActor(token: string | null): PageActor | null {
    if (!token) return null;
    const buf = Buffer.from(token, "utf8");
    let matched: AuthSessionRecord | null = null;
    for (const rec of this.authSessions.values()) {
      if (buf.length === rec.tokenBuf.length && timingSafeEqual(buf, rec.tokenBuf)) {
        matched = rec;
      }
    }
    if (!matched) return null;
    if (matched.actor.sessionKind === "work") return null;
    return matched.actor;
  }

  async start(): Promise<{ port: number; url: string; wsUrl: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: this.getBaseUrl()!, wsUrl: this.getWsBaseUrl()! };
    }

    const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttp(req, res);
    };

    const srv: HttpServer | HttpsServer = this.tlsEnabled
      ? createHttpsServer(
          {
            cert: readFileSync(this.tlsCertPath!),
            key: readFileSync(this.tlsKeyPath!),
          },
          requestHandler,
        )
      : createHttpServer(requestHandler);

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    srv.on("upgrade", (req, socket, head) => {
      this.handleWsUpgrade(req, socket, head);
    });

    this.unsubRevoked = this.store.onMemberRevoked((pageId, actorId) => {
      this.disconnectRevokedMember(pageId, actorId);
    });

    this.unsubEvents = this.store.onPageEvent((pageId, event) => {
      this.broadcastRoom(pageId, {
        type: "room_event",
        pageId,
        eventType: event.type,
        seq: event.seq,
        docGeneration: event.docGeneration,
        ...(event.payload !== undefined ? { payload: event.payload } : {}),
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.requestedPort, this.host, () => {
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          reject(new Error("PageAuthorityServer failed to bind port."));
          return;
        }
        this.server = srv;
        this.boundPort = addr.port;
        resolve();
      });
    });

    return { port: this.boundPort!, url: this.getBaseUrl()!, wsUrl: this.getWsBaseUrl()! };
  }

  async close(): Promise<void> {
    this.unsubRevoked?.();
    this.unsubRevoked = null;
    this.unsubEvents?.();
    this.unsubEvents = null;

    for (const clients of this.roomClients.values()) {
      for (const client of clients) {
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    this.roomClients.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = null;
    }

    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private disconnectRevokedMember(pageId: string, actorId: string): void {
    const clients = this.roomClients.get(pageId);
    if (!clients) return;
    for (const client of Array.from(clients)) {
      if (client.actor.actorId === actorId) {
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify({ type: "access_revoked", pageId }));
          }
          client.ws.close(4403, "access_revoked");
        } catch {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
        clients.delete(client);
      }
    }
  }

  private broadcastRoom(pageId: string, payload: unknown, exclude?: RoomClient): void {
    const clients = this.roomClients.get(pageId);
    if (!clients) return;
    const text = JSON.stringify(payload);
    for (const client of clients) {
      if (client === exclude) continue;
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.send(text);
        } catch {
          // ignore broken pipe
        }
      }
    }
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/ws\/pages\/([^/]+)$/.exec(url.pathname);
    if (!m || !this.wss) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const pageId = decodeURIComponent(m[1]!);
    const token = extractToken(req, url);
    const actor = this.resolveActor(token);
    if (!actor) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Live access check on upgrade
    let yjsInit: { update: Uint8Array; docGeneration: number; seq: number };
    try {
      yjsInit = this.store.getYjsState(actor, pageId);
    } catch {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const client: RoomClient = { ws, pageId, actor };
      let set = this.roomClients.get(pageId);
      if (!set) {
        set = new Set();
        this.roomClients.set(pageId, set);
      }
      set.add(client);

      ws.send(
        JSON.stringify({
          type: "sync_init",
          pageId,
          seq: yjsInit.seq,
          docGeneration: yjsInit.docGeneration,
          yjsUpdateBase64: Buffer.from(yjsInit.update).toString("base64"),
        }),
      );

      ws.on("message", async (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "presence") {
          this.broadcastRoom(
            pageId,
            {
              type: "presence",
              pageId,
              actorId: actor.actorId,
              handle: actor.handle,
              state: msg.state ?? {},
            },
            client,
          );
          return;
        }
        if (msg.type === "yjs_update") {
          try {
            const updateBase64 = typeof msg.updateBase64 === "string" ? msg.updateBase64 : "";
            const baseDocGeneration =
              typeof msg.baseDocGeneration === "number" ? msg.baseDocGeneration : 0;
            const opId = typeof msg.opId === "string" ? msg.opId : undefined;
            const res = await this.store.applyHumanYjsUpdate(actor, {
              pageId,
              update: new Uint8Array(Buffer.from(updateBase64, "base64")),
              baseDocGeneration,
              opId,
            });
            ws.send(JSON.stringify({ type: "yjs_ack", ...res }));
            this.broadcastRoom(
              pageId,
              {
                type: "yjs_broadcast",
                pageId,
                updateBase64,
                seq: res.seq,
                docGeneration: res.docGeneration,
                actorId: actor.actorId,
              },
              client,
            );
          } catch (err) {
            const code = err instanceof PageAuthorityError ? err.code : "yjs_error";
            const message = err instanceof Error ? err.message : String(err);
            const details = err instanceof PageAuthorityError ? err.details : undefined;
            ws.send(JSON.stringify({ type: "yjs_rejected", code, message, ...(details ?? {}) }));
            if (code === "access_denied") {
              ws.close(4403, "access_revoked");
            }
          }
        }
      });

      ws.on("close", () => {
        const room = this.roomClients.get(pageId);
        room?.delete(client);
        if (room && room.size === 0) this.roomClients.delete(pageId);
      });
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const path = url.pathname;

    try {
      // Strictly reject non-Page routes (e.g. /a/ artifacts or /rpc)
      if (
        !path.startsWith("/p/") &&
        !path.startsWith("/api/pages") &&
        !path.startsWith("/api/invites") &&
        !path.startsWith("/api/auth")
      ) {
        sendJson(res, 404, { error: { code: "not_found", message: "Route not found on Page origin." } });
        return;
      }

      // Auth check helper
      const requireActor = (): PageActor => {
        const token = extractToken(req, url);
        const actor = this.resolveActor(token);
        if (!actor) {
          throw new PageAuthorityError("unauthorized", "Authentication required.", 401);
        }
        return actor;
      };

      // GET /api/auth/me
      if (method === "GET" && path === "/api/auth/me") {
        const actor = requireActor();
        sendJson(res, 200, { actor });
        return;
      }

      // Minimal Slice 1 top-level HTML shell: GET /p/:pageId
      const htmlMatch = /^\/p\/([^/]+)$/.exec(path);
      if (method === "GET" && htmlMatch) {
        const pageId = decodeURIComponent(htmlMatch[1]!);
        const actor = requireActor();
        const page = this.store.pageRead(actor, { pageId, includeBlocks: false });
        const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(page.title)} · hq2 Living Page</title>
</head>
<body data-page-id="${escapeHtml(page.pageId)}" data-doc-generation="${page.docGeneration}">
  <main id="living-page-root">
    <h1>${escapeHtml(page.title)}</h1>
    <p>Living Page Authority Slice 1 shell · seq ${page.seq}</p>
  </main>
</body>
</html>`;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
          "Content-Security-Policy": "default-src 'self'; script-src 'none'; object-src 'none'",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // POST /api/invites/:token/redeem
      const redeemMatch = /^\/api\/invites\/([^/]+)\/redeem$/.exec(path);
      if (method === "POST" && redeemMatch) {
        const actor = requireActor();
        const inviteToken = decodeURIComponent(redeemMatch[1]!);
        const result = await this.store.redeemInvite(actor, inviteToken);
        sendJson(res, 200, result);
        return;
      }

      // GET /api/pages
      if (method === "GET" && path === "/api/pages") {
        const actor = requireActor();
        const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
        const pages = this.store.listPages(actor, { workspaceId });
        sendJson(res, 200, { pages });
        return;
      }

      // POST /api/pages (create standalone private page)
      if (method === "POST" && path === "/api/pages") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const page = await this.store.createPrivatePage(actor, {
          workspaceId: String(body.workspaceId ?? "default"),
          title: String(body.title ?? "Untitled page"),
          initialBlocks: Array.isArray(body.initialBlocks) ? (body.initialBlocks as never[]) : undefined,
        });
        sendJson(res, 201, page);
        return;
      }

      // POST /api/pages/resolve-thread
      if (method === "POST" && path === "/api/pages/resolve-thread") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const binding = body.threadBinding as ThreadBinding | undefined;
        if (!binding?.workspaceId || !binding.source || !binding.threadId) {
          throw new PageAuthorityError("invalid_request", "threadBinding is required.", 400);
        }
        const resolved = this.store.resolveThreadPage(actor, binding);
        sendJson(res, 200, resolved);
        return;
      }

      // POST /api/pages/apply (supports threadBinding lazy materialization)
      if (method === "POST" && path === "/api/pages/apply") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const receipt = await this.store.pageApply(actor, {
          pageId: typeof body.pageId === "string" ? body.pageId : undefined,
          threadBinding: body.threadBinding as ThreadBinding | undefined,
          opId: String(body.opId ?? ""),
          ops: Array.isArray(body.ops) ? (body.ops as PageApplyOp[]) : [],
          requesterId: typeof body.requesterId === "string" ? body.requesterId : undefined,
        });
        sendJson(res, 200, receipt);
        return;
      }

      // POST /api/pages/run (Level 2 Code Mode)
      if (method === "POST" && path === "/api/pages/run") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const result = await runPageCodeMode(
          this.store,
          actor,
          {
            pageId: typeof body.pageId === "string" ? body.pageId : undefined,
            threadBinding: body.threadBinding as ThreadBinding | undefined,
            opId: String(body.opId ?? ""),
            code: String(body.code ?? ""),
            ...(body.input !== undefined ? { input: body.input } : {}),
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          },
          this.codeModeOptions,
        );
        sendJson(res, 200, result);
        return;
      }

      // Page-scoped routes: /api/pages/:pageId/...
      const pageMatch = /^\/api\/pages\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (pageMatch) {
        const actor = requireActor();
        const pageId = decodeURIComponent(pageMatch[1]!);
        const sub = pageMatch[2] ?? "";

        if (method === "GET" && sub === "") {
          const sinceSeqRaw = url.searchParams.get("sinceSeq");
          const tableId = url.searchParams.get("tableId") ?? undefined;
          const result = this.store.pageRead(actor, {
            pageId,
            tableId,
            sinceSeq: sinceSeqRaw !== null ? Number(sinceSeqRaw) : undefined,
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "read") {
          const body = await readJsonBody(req);
          const result = this.store.pageRead(actor, {
            pageId,
            includeBlocks: body.includeBlocks as boolean | undefined,
            blockIds: Array.isArray(body.blockIds) ? (body.blockIds as string[]) : undefined,
            tableId: typeof body.tableId === "string" ? body.tableId : undefined,
            rowIds: Array.isArray(body.rowIds) ? (body.rowIds as string[]) : undefined,
            includeProposals: body.includeProposals as boolean | undefined,
            includeComments: body.includeComments as boolean | undefined,
            includeAsks: body.includeAsks as boolean | undefined,
            sinceSeq: typeof body.sinceSeq === "number" ? body.sinceSeq : undefined,
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "apply") {
          const body = await readJsonBody(req);
          const receipt = await this.store.pageApply(actor, {
            pageId,
            opId: String(body.opId ?? ""),
            ops: Array.isArray(body.ops) ? (body.ops as PageApplyOp[]) : [],
            requesterId: typeof body.requesterId === "string" ? body.requesterId : undefined,
          });
          sendJson(res, 200, receipt);
          return;
        }

        if (method === "POST" && sub === "run") {
          const body = await readJsonBody(req);
          const result = await runPageCodeMode(
            this.store,
            actor,
            {
              pageId,
              opId: String(body.opId ?? ""),
              code: String(body.code ?? ""),
              ...(body.input !== undefined ? { input: body.input } : {}),
              timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            },
            this.codeModeOptions,
          );
          sendJson(res, 200, result);
          return;
        }

        if (method === "GET" && sub === "yjs") {
          const yjs = this.store.getYjsState(actor, pageId);
          sendJson(res, 200, {
            pageId,
            seq: yjs.seq,
            docGeneration: yjs.docGeneration,
            updateBase64: Buffer.from(yjs.update).toString("base64"),
          });
          return;
        }

        if (method === "POST" && sub === "yjs") {
          const body = await readJsonBody(req);
          const resYjs = await this.store.applyHumanYjsUpdate(actor, {
            pageId,
            update: new Uint8Array(Buffer.from(String(body.updateBase64 ?? ""), "base64")),
            baseDocGeneration: Number(body.baseDocGeneration ?? 0),
            opId: typeof body.opId === "string" ? body.opId : undefined,
          });
          sendJson(res, 200, resYjs);
          return;
        }

        if (method === "POST" && sub === "mutate") {
          const body = await readJsonBody(req);
          const out = await this.store.humanMutateBlocks(actor, {
            pageId,
            opId: typeof body.opId === "string" ? body.opId : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            addBlocks: Array.isArray(body.addBlocks) ? (body.addBlocks as never[]) : undefined,
            updateBlocks: Array.isArray(body.updateBlocks) ? (body.updateBlocks as never[]) : undefined,
            moveBlock: body.moveBlock as never,
            deleteBlockIds: Array.isArray(body.deleteBlockIds) ? (body.deleteBlockIds as string[]) : undefined,
          });
          sendJson(res, 200, out);
          return;
        }

        const decideMatch = /^proposals\/([^/]+)\/decide$/.exec(sub);
        if (method === "POST" && decideMatch) {
          const proposalId = decodeURIComponent(decideMatch[1]!);
          const body = await readJsonBody(req);
          const out = await this.store.decideProposal(actor, pageId, {
            proposalId,
            decision: body.decision === "decline" ? "decline" : "keep",
            decisionOpId: String(body.decisionOpId ?? ""),
            itemIds: Array.isArray(body.itemIds) ? (body.itemIds as string[]) : undefined,
            expectedDraftVersion:
              typeof body.expectedDraftVersion === "number" ? body.expectedDraftVersion : undefined,
            insertAfterBlockId: body.insertAfterBlockId as string | null | undefined,
          });
          sendJson(res, 200, out);
          return;
        }

        if (method === "POST" && sub === "invites") {
          const body = await readJsonBody(req);
          const invite = await this.store.createInvite(actor, pageId, {
            invitedUserId: String(body.invitedUserId ?? ""),
            invitedHandle: String(body.invitedHandle ?? ""),
            role: body.role === "viewer" ? "viewer" : "editor",
            ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
          });
          sendJson(res, 201, invite);
          return;
        }

        const revokeInvMatch = /^invites\/([^/]+)$/.exec(sub);
        if (method === "DELETE" && revokeInvMatch) {
          await this.store.revokeInvite(actor, pageId, decodeURIComponent(revokeInvMatch[1]!));
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && sub === "members/agent") {
          const body = await readJsonBody(req);
          const member = await this.store.admitAgent(actor, pageId, {
            actorId: String(body.actorId ?? ""),
            handle: String(body.handle ?? ""),
            displayName: typeof body.displayName === "string" ? body.displayName : undefined,
            harness: String(body.harness ?? ""),
            supportsIsolation: body.supportsIsolation as boolean | undefined,
            isolatedSessionId:
              typeof body.isolatedSessionId === "string" ? body.isolatedSessionId : undefined,
            hasBroaderAudience: body.hasBroaderAudience === true,
          });
          sendJson(res, 201, member);
          return;
        }

        const removeMemberMatch = /^members\/([^/]+)$/.exec(sub);
        if (method === "DELETE" && removeMemberMatch) {
          await this.store.removeMember(actor, pageId, decodeURIComponent(removeMemberMatch[1]!));
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "GET" && sub === "changes") {
          sendJson(res, 200, this.store.getChanges(actor, pageId));
          return;
        }

        if (method === "POST" && sub === "changes/seen") {
          const body = await readJsonBody(req);
          const out = await this.store.markSeen(actor, pageId, Number(body.upToSeq ?? 0));
          sendJson(res, 200, out);
          return;
        }

        if (method === "GET" && sub === "revisions") {
          sendJson(res, 200, { revisions: this.store.listRevisions(actor, pageId) });
          return;
        }

        if (method === "POST" && sub === "revisions/milestone") {
          const body = await readJsonBody(req);
          const rev = await this.store.saveMilestone(actor, pageId, {
            name: String(body.name ?? ""),
            summary: typeof body.summary === "string" ? body.summary : undefined,
          });
          sendJson(res, 201, rev);
          return;
        }

        if (method === "POST" && sub === "revisions/restore") {
          const body = await readJsonBody(req);
          const out = await this.store.restoreRevision(actor, pageId, {
            targetRevisionId: String(body.targetRevisionId ?? ""),
            expectedHeadSeq: Number(body.expectedHeadSeq ?? 0),
            opId: String(body.opId ?? ""),
          });
          sendJson(res, 200, out);
          return;
        }

        const revGetMatch = /^revisions\/([^/]+)$/.exec(sub);
        if (method === "GET" && revGetMatch) {
          const rev = this.store.getRevision(actor, pageId, decodeURIComponent(revGetMatch[1]!));
          sendJson(res, 200, rev);
          return;
        }

        if (method === "POST" && sub === "assets") {
          const body = await readJsonBody(req);
          const bytes = Buffer.from(String(body.bytesBase64 ?? ""), "base64");
          const meta = await this.store.storeAsset(actor, pageId, {
            bytes,
            mimeType: String(body.mimeType ?? ""),
            width: typeof body.width === "number" ? body.width : undefined,
            height: typeof body.height === "number" ? body.height : undefined,
          });
          sendJson(res, 201, meta);
          return;
        }

        const assetMatch = /^assets\/([a-f0-9]{64})$/i.exec(sub);
        if (method === "GET" && assetMatch) {
          const hash = assetMatch[1]!;
          const { meta, bytes } = this.store.readAsset(actor, pageId, hash);
          res.writeHead(200, {
            "Content-Type": meta.mimeType,
            "Content-Length": bytes.length,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(bytes);
          return;
        }

        if (method === "GET" && sub === "export/markdown") {
          sendJson(res, 200, this.store.exportMarkdown(actor, pageId));
          return;
        }
      }

      sendJson(res, 404, { error: { code: "not_found", message: "Endpoint not found." } });
    } catch (err) {
      if (err instanceof PageAuthorityError) {
        this.logFn?.({ event: "http.error", outcome: err.code });
        sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      this.logFn?.({ event: "http.error", outcome: "internal_error" });
      sendJson(res, 500, {
        error: {
          code: "internal_error",
          message: err instanceof Error ? err.message : "Internal server error",
        },
      });
    }
  }
}
