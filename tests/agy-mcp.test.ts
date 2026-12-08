import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { loadHq2Config, saveGlobalHq2Config } from "../src/daemon/config.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import {
  HQ2_MCP_COORDINATION_TOOLS,
  HQ2_MCP_SERVER_NAME_PREFIX,
  Hq2McpServer,
  type Hq2McpServerHost,
} from "../src/daemon/mcp-server.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import { AcpProtocolDriver, extractAcpMcpToolCall } from "../src/daemon/protocol/acp-driver.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type { BoardMessage, BoardThread, BoardThreadSummary, HarnessProbeResult } from "../src/shared/protocol.js";
import { NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeTmux(): TmuxController {
  return {
    hasSession: async () => false,
    newSession: async () => {},
    killSession: async () => {},
    sendKeys: async () => {},
    capturePane: async () => "",
    listSessions: async () => [],
    listAttachedClients: async () => 0,
    setStatusBanner: async () => {},
    setWaitingBanner: async () => {},
    switchClient: async () => {},
  } as unknown as TmuxController;
}

function makeFakeRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  const probes: HarnessProbeResult[] = [
    { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
    { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    { id: "agy", name: "Antigravity", available: true, binary: "agy", source: "builtin" },
    { id: "grok", name: "Grok Build", available: true, binary: "grok", source: "builtin" },
  ];
  reg.probeAll = async () => probes;
  return reg;
}

class FakeAcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly receivedRpc: Array<Record<string, unknown>> = [];
  readonly permissionResponses = new Map<string | number, Record<string, unknown>>();
  private nextReqId = 1000;

  constructor(options?: {
    failLoad?: boolean;
    failResume?: boolean;
    autoCompletePrompts?: boolean;
    sessionId?: string;
    onSessionStart?: (method: string, params: Record<string, unknown>) => void;
    onPrompt?: (msg: Record<string, unknown>, child: FakeAcpChild) => void;
  }) {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        this.receivedRpc.push(msg);

        // Response from client (hq2d) to a server request (e.g. session/request_permission)
        if (msg.method === undefined && msg.id !== undefined) {
          this.permissionResponses.set(msg.id as string | number, msg);
          this.emit("client-response", msg);
          continue;
        }

        const method = String(msg.method ?? "");
        const id = msg.id;
        const params = (msg.params as Record<string, unknown> | undefined) ?? {};

        if (method === "initialize") {
          this.send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (method === "session/load") {
          options?.onSessionStart?.(method, params);
          if (options?.failLoad) {
            this.send({ jsonrpc: "2.0", id, error: { code: -32000, message: "load unsupported" } });
          } else {
            this.send({
              jsonrpc: "2.0",
              id,
              result: { sessionId: String(params.sessionId ?? options?.sessionId ?? "agy-loaded-1") },
            });
          }
        } else if (method === "session/resume") {
          options?.onSessionStart?.(method, params);
          if (options?.failResume) {
            this.send({ jsonrpc: "2.0", id, error: { code: -32000, message: "resume unsupported" } });
          } else {
            this.send({
              jsonrpc: "2.0",
              id,
              result: { sessionId: String(params.sessionId ?? options?.sessionId ?? "agy-resumed-1") },
            });
          }
        } else if (method === "session/new") {
          options?.onSessionStart?.(method, params);
          this.send({
            jsonrpc: "2.0",
            id,
            result: { sessionId: options?.sessionId ?? "agy-new-1" },
          });
        } else if (method === "session/prompt") {
          if (options?.onPrompt) {
            options.onPrompt(msg, this);
          } else if (options?.autoCompletePrompts !== false) {
            setTimeout(() => {
              this.send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
            }, 5);
          }
        }
      }
    });
  }

  send(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  requestPermission(params: {
    title: string;
    kind?: string;
    rawInput: unknown;
    options?: Array<{ optionId: string; name: string; kind: string }>;
  }): Promise<Record<string, unknown>> {
    const reqId = `perm-req-${this.nextReqId++}`;
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      const listener = (msg: Record<string, unknown>) => {
        if (msg.id === reqId) {
          this.off("client-response", listener);
          resolve(msg);
        }
      };
      this.on("client-response", listener);
    });
    this.send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        toolCall: {
          title: params.title,
          kind: params.kind ?? "execute",
          rawInput: params.rawInput,
        },
        options: params.options ?? [
          { optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "opt_allow_always", name: "Allow always", kind: "allow_always" },
          { optionId: "opt_reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    return promise;
  }

  /** A `session/request_permission` frame in the shape grok 1.0.106 sends for an MCP `use_tool` call (captured live). */
  requestGrokUseToolPermission(params: {
    rawInput: unknown;
    title?: string;
    xaiToolName?: string;
    options?: Array<{ optionId: string; name: string; kind: string }>;
  }): Promise<Record<string, unknown>> {
    const reqId = `perm-req-${this.nextReqId++}`;
    const promise = new Promise<Record<string, unknown>>((resolve) => {
      const listener = (msg: Record<string, unknown>) => {
        if (msg.id === reqId) {
          this.off("client-response", listener);
          resolve(msg);
        }
      };
      this.on("client-response", listener);
    });
    const rawRec = params.rawInput as Record<string, unknown> | undefined;
    this.send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId: "agy-new-1",
        toolCall: {
          toolCallId: `call-${reqId}-1`,
          kind: "other",
          title: params.title ?? String(rawRec?.tool_name ?? "use_tool"),
          rawInput: params.rawInput,
          _meta: {
            "x.ai/tool": {
              version: 1,
              name: params.xaiToolName ?? "use_tool",
              kind: params.xaiToolName ?? "use_tool",
              namespace: "grok_build",
              label: "Use Tool",
              read_only: false,
            },
            "x.ai/requestingSessionId": "agy-new-1",
          },
        },
        options: params.options ?? [
          { optionId: "always-allow", name: "always allow", kind: "allow_always" },
          { optionId: "allow-once", name: "allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "reject once", kind: "reject_once" },
        ],
      },
    });
    return promise;
  }

  finish(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, null);
  }

  kill(): boolean {
    this.killed = true;
    this.finish(0);
    return true;
  }
}

async function postMcp(
  url: string,
  body: Record<string, unknown>,
  authHeader?: string,
): Promise<{ status: number; text: string; json?: Record<string, unknown> }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authHeader !== undefined) headers.Authorization = authHeader;
  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let json: Record<string, unknown> | undefined;
  if (text.trim()) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // non-json
    }
  }
  return { status: resp.status, text, json };
}

function extractMcpEntry(params: Record<string, unknown>): {
  type: string;
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
  token: string;
} {
  const servers = params.mcpServers as Array<Record<string, unknown>>;
  expect(Array.isArray(servers)).toBe(true);
  expect(servers).toHaveLength(1);
  const entry = servers[0]!;
  const headers = entry.headers as Array<{ name: string; value: string }>;
  const auth = headers.find((h) => h.name === "Authorization");
  expect(auth?.value).toMatch(/^Bearer [0-9a-f]{64}$/);
  return {
    type: String(entry.type),
    name: String(entry.name),
    url: String(entry.url),
    headers,
    token: auth!.value.slice("Bearer ".length),
  };
}

function createFakeBoardRouter(): {
  router: BoardRouter;
  posted: Array<{ channel: string; text: string; asProfile?: string }>;
  replied: Array<{ threadId: string; text: string; asProfile?: string }>;
  threads: Map<string, BoardThread>;
} {
  const posted: Array<{ channel: string; text: string; asProfile?: string }> = [];
  const replied: Array<{ threadId: string; text: string; asProfile?: string }> = [];
  const threads = new Map<string, BoardThread>();

  const router = new BoardRouter({
    boardConfig: { scope: "acme", name: "eng", url: "https://board.example.test" },
  });

  let seq = 1;
  router.listThreads = vi.fn(async (opts?: { channel?: string }): Promise<BoardThreadSummary[]> => {
    const chFilter = opts?.channel?.replace(/^#/, "");
    return [...threads.values()]
      .filter((t) => !chFilter || t.root.channel === chFilter)
      .map((t) => ({
        id: t.root.id,
        channel: t.root.channel,
        title: t.root.text.slice(0, 60),
        rootText: t.root.text,
        preview: t.root.text.slice(0, 80),
        authorLabel: t.root.by?.profile ?? t.root.by?.name ?? "human",
        isHuman: !t.root.by?.profile,
        labels: t.root.labels ?? {},
        replyCount: t.replies.length,
        createdAt: t.root.createdAt,
        updatedAt: t.replies[t.replies.length - 1]?.createdAt ?? t.root.createdAt,
      }));
  });

  router.readThread = vi.fn(async (threadId: string, opts?: { tail?: number }): Promise<BoardThread | null> => {
    const found = threads.get(threadId);
    if (!found) return null;
    const replies = opts?.tail ? found.replies.slice(-opts.tail) : [...found.replies];
    return {
      root: found.root,
      replies,
      totalReplies: found.replies.length,
      truncated: replies.length < found.replies.length,
    };
  });

  router.postMessage = vi.fn(async (params: { channel: string; text: string; asProfile?: string; labels?: Record<string, string> }): Promise<BoardMessage> => {
    const id = `msg-${seq++}`;
    const msg: BoardMessage = {
      id,
      channel: params.channel.replace(/^#/, ""),
      text: params.text,
      createdAt: new Date().toISOString(),
      by: params.asProfile ? { profile: params.asProfile, name: params.asProfile } : { name: "human" },
      labels: params.labels,
    };
    posted.push({ channel: msg.channel, text: msg.text, asProfile: params.asProfile });
    threads.set(id, { root: msg, replies: [] });
    return msg;
  });

  router.replyToThread = vi.fn(async (params: { threadId: string; text: string; asProfile?: string }): Promise<BoardMessage> => {
    const th = threads.get(params.threadId);
    const id = `reply-${seq++}`;
    const msg: BoardMessage = {
      id,
      channel: th?.root.channel ?? "hq/core",
      threadId: params.threadId,
      parentId: params.threadId,
      text: params.text,
      createdAt: new Date().toISOString(),
      by: params.asProfile ? { profile: params.asProfile, name: params.asProfile } : { name: "human" },
    };
    replied.push({ threadId: params.threadId, text: msg.text, asProfile: params.asProfile });
    if (th) th.replies.push(msg);
    return msg;
  });

  return { router, posted, replied, threads };
}

function createLoopbackTransport(
  targetDaemon: Hq2Daemon,
): { spawnTransport: () => ChildProcess; disconnectAll: () => void } {
  const activeDisconnects = new Set<() => void>();
  const spawnTransport = (): ChildProcess => {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    const disconnect = () => {
      if (closed) return;
      closed = true;
      activeDisconnects.delete(disconnect);
      serverPeer.dispose(new Error("closed"));
      s2c.end();
      c2s.end();
      stderr.end();
    };
    activeDisconnects.add(disconnect);
    const serverPeer = new NdjsonRpcPeer(c2s, s2c, {
      role: "server",
      onRequest: (method, params) => targetDaemon.handleRpcRequest(method, params),
    });
    setImmediate(() => {
      if (!closed) {
        serverPeer.sendHandshake({
          version: "0.1.0",
          protocolVersion: 1,
          pid: process.pid,
          platform: process.platform,
          hostAlias: targetDaemon.hostAlias,
          capabilities: ["stdio-socket-bridge", "teleport-v1"],
        });
      }
    });
    return Object.assign(new PassThrough(), {
      stdin: c2s,
      stdout: s2c,
      stderr,
      kill: () => {
        disconnect();
        return true;
      },
    }) as unknown as ChildProcess;
  };
  return {
    spawnTransport,
    disconnectAll: () => {
      for (const fn of [...activeDisconnects]) fn();
    },
  };
}

describe("Antigravity (agy) built-in loopback HTTP MCP coordination server", () => {
  it("1 & 2. passes HTTP mcpServers on session/new, session/load, and session/resume, serves exact MCP wire format, enforces auth & method checks, and never leaks tokens", async () => {
    const hq2Home = makeTempDir("hq2-agy-mcp-wire-");
    const cwd = makeTempDir("hq2-agy-cwd-");
    const sessionCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

    // Also verify AcpProtocolDriver passes mcpServers + _meta on session/load and session/resume
    const loadChild = new FakeAcpChild({
      onSessionStart: (method, params) => sessionCalls.push({ method, params }),
    });
    const loadDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      resumeSessionId: "prev-sid-1",
      acpConfig: {
        systemPromptAppend: "guidance line",
        mcpServers: [{ type: "http", name: "hq2", url: "http://127.0.0.1:43210/mcp", headers: [{ name: "Authorization", value: "Bearer abc" }] }],
      },
      spawnProcess: () => loadChild as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: () => {},
        onInteractionResolved: () => {},
        onNotice: () => {},
        onError: () => {},
        onTurnCompleted: () => {},
        onProcessExit: () => {},
      },
    });
    await loadDriver.startTurn("hello load");
    await loadDriver.stop(true);

    const resumeChild = new FakeAcpChild({
      failLoad: true,
      onSessionStart: (method, params) => sessionCalls.push({ method, params }),
    });
    const resumeDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      resumeSessionId: "prev-sid-2",
      acpConfig: {
        systemPromptAppend: "guidance line",
        mcpServers: [{ type: "http", name: "hq2", url: "http://127.0.0.1:43210/mcp", headers: [{ name: "Authorization", value: "Bearer def" }] }],
      },
      spawnProcess: () => resumeChild as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: () => {},
        onInteractionResolved: () => {},
        onNotice: () => {},
        onError: () => {},
        onTurnCompleted: () => {},
        onProcessExit: () => {},
      },
    });
    await resumeDriver.startTurn("hello resume");
    await resumeDriver.stop(true);

    const loadCall = sessionCalls.find((c) => c.method === "session/load" && c.params.sessionId === "prev-sid-1");
    expect(loadCall?.params.mcpServers).toHaveLength(1);
    expect((loadCall?.params._meta as Record<string, unknown> | undefined)?.antigravity).toBeDefined();

    const resumeCall = sessionCalls.find((c) => c.method === "session/resume" && c.params.sessionId === "prev-sid-2");
    expect(resumeCall?.params.mcpServers).toHaveLength(1);
    expect((resumeCall?.params._meta as Record<string, unknown> | undefined)?.antigravity).toBeDefined();

    // Now test full Hq2Daemon session/new + live HTTP MCP server
    const newCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const children: FakeAcpChild[] = [];
    const spawnProtocolProcess: SpawnProcessFn = () => {
      const child = new FakeAcpChild({
        onSessionStart: (method, params) => newCalls.push({ method, params }),
      });
      children.push(child);
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown());

    const session = await daemon.createSession({
      name: "nova",
      harness: "agy",
      cwd,
      prompt: "Say hi",
    });

    await vi.waitFor(() => expect(newCalls.length).toBeGreaterThanOrEqual(1));
    const startCall = newCalls[0]!;
    expect(startCall.method).toBe("session/new");
    const mcp = extractMcpEntry(startCall.params);
    expect(mcp.type).toBe("http");
    expect(mcp.name).toMatch(new RegExp(`^${HQ2_MCP_SERVER_NAME_PREFIX}[0-9a-f]{8}$`));
    expect(mcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // Verify prompt guidance appended for persistent agy sessions
    const metaAppend = String(
      ((startCall.params._meta as Record<string, unknown>)?.antigravity as Record<string, unknown>)
        ?.systemPrompt
        ? (
            (
              ((startCall.params._meta as Record<string, unknown>).antigravity as Record<string, unknown>)
                .systemPrompt as Record<string, unknown>
            ).append ?? ""
          )
        : "",
    );
    expect(metaAppend).toContain("Built-in hq2 MCP tools:");
    expect(metaAppend).toContain("`board_reply`");
    expect(metaAppend).toContain("`artifact_publish`");

    // Token NEVER leaks into snapshot or persisted state.json
    expect(JSON.stringify(daemon.getSnapshot())).not.toContain(mcp.token);
    const stateJson = readFileSync(join(hq2Home, "state.json"), "utf8");
    expect(stateJson).not.toContain(mcp.token);

    // Non-POST methods -> 405
    const getResp = await fetch(mcp.url, {
      method: "GET",
      headers: { Authorization: `Bearer ${mcp.token}` },
    });
    expect(getResp.status).toBe(405);
    const delResp = await fetch(mcp.url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${mcp.token}` },
    });
    expect(delResp.status).toBe(405);

    // Missing, malformed, or wrong Bearer token -> 401
    expect((await postMcp(mcp.url, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect(
      (await postMcp(mcp.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "Basic abc")).status,
    ).toBe(401);
    expect(
      (await postMcp(mcp.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "Bearer ")).status,
    ).toBe(401);
    expect(
      (
        await postMcp(
          mcp.url,
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          `Bearer ${"0".repeat(64)}`,
        )
      ).status,
    ).toBe(401);

    // Valid Bearer token: server/discover, initialize, notifications/*, tools/list
    const auth = `Bearer ${mcp.token}`;
    const discover = await postMcp(mcp.url, { jsonrpc: "2.0", id: 1, method: "server/discover" }, auth);
    expect(discover.status).toBe(200);
    expect(discover.json).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const init = await postMcp(
      mcp.url,
      { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      auth,
    );
    expect(init.status).toBe(200);
    expect(init.json).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: mcp.name, version: "0.1.0" },
      },
    });

    const notif1 = await postMcp(mcp.url, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
    expect(notif1.status).toBe(202);
    expect(notif1.text).toBe("");

    const notif2 = await postMcp(
      mcp.url,
      { jsonrpc: "2.0", method: "notifications/roots/list_changed" },
      auth,
    );
    expect(notif2.status).toBe(202);
    expect(notif2.text).toBe("");

    const toolsList = await postMcp(mcp.url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, auth);
    expect(toolsList.status).toBe(200);
    const tools = ((toolsList.json?.result as Record<string, unknown>)?.tools ?? []) as Array<{
      name: string;
    }>;
    const toolNames = tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([...HQ2_MCP_COORDINATION_TOOLS].sort());
    expect(toolNames).not.toContain("config_update");
    expect(toolNames).not.toContain("teleport");
    expect(toolNames).not.toContain("plugin_install");

    // Stopping session revokes its token immediately (401), and restarting rotates to a brand-new token
    await daemon.stopSession(session.id);
    const afterStop = await postMcp(mcp.url, { jsonrpc: "2.0", id: 4, method: "tools/list" }, auth);
    expect(afterStop.status).toBe(401);

    await daemon.startSession(session.id, "resume now");
    await vi.waitFor(() => expect(newCalls.length).toBeGreaterThanOrEqual(2));
    const rotated = extractMcpEntry(newCalls[1]!.params);
    expect(rotated.token).not.toBe(mcp.token);
    expect(
      (await postMcp(rotated.url, { jsonrpc: "2.0", id: 5, method: "tools/list" }, auth)).status,
    ).toBe(401);
    expect(
      (
        await postMcp(
          rotated.url,
          { jsonrpc: "2.0", id: 6, method: "tools/list" },
          `Bearer ${rotated.token}`,
        )
      ).status,
    ).toBe(200);
  });

  it("3. executes all 7 coordination tools strictly as the token-mapped session and ignores spoofed identity arguments", async () => {
    const hq2Home = makeTempDir("hq2-agy-mcp-tools-");
    const cwd = makeTempDir("hq2-agy-tools-cwd-");
    writeFileSync(join(cwd, "report.md"), "# Report\nAll checks passed.\n", "utf8");

    const fakeBoard = createFakeBoardRouter();
    const mcpGrants = new Map<string, { url: string; token: string }>();

    const spawnProtocolProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const sid = String(opts.env?.HQ2_SESSION_ID ?? "");
      const child = new FakeAcpChild({
        onSessionStart: (_method, params) => {
          const entry = extractMcpEntry(params);
          mcpGrants.set(sid, { url: entry.url, token: entry.token });
        },
      });
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      boardRouter: fakeBoard.router,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown());

    const { team, sessions } = await daemon.createTeam({
      name: "core",
      cwd,
      slots: [
        { name: "nova", role: "driver", harness: "agy" },
        { name: "fable", role: "reviewer", harness: "claude" },
      ],
    });
    const nova = sessions.find((s) => s.name === "nova")!;
    const fable = sessions.find((s) => s.name === "fable")!;

    await daemon.sendInputToSession(nova.id, "start");
    await vi.waitFor(() => expect(mcpGrants.has(nova.id)).toBe(true));
    const { url, token } = mcpGrants.get(nova.id)!;
    const auth = `Bearer ${token}`;

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const resp = await postMcp(
        url,
        { jsonrpc: "2.0", id: Math.floor(Math.random() * 100_000), method: "tools/call", params: { name, arguments: args } },
        auth,
      );
      expect(resp.status).toBe(200);
      const result = resp.json?.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    };

    // 1. whoami
    const whoami = await callTool("whoami", { callerSessionId: fable.id, profile: "spoofed" });
    expect(whoami.sessionId).toBe(nova.id);
    expect(whoami.name).toBe("nova");
    expect(whoami.handle).toBe("core/nova");
    expect(whoami.profile).toBe(nova.boardProfile);
    expect(whoami.mention).toBe(`@hq2/${nova.boardProfile}`);
    expect(whoami.team).toBe("core");
    expect(whoami.role).toBe("driver");

    // 2. peers
    const peers = await callTool("peers");
    expect((peers.self as Record<string, unknown>)?.id).toBe(nova.id);
    expect((peers.self as Record<string, unknown>)?.boardProfile).toBe(`@hq2/${nova.boardProfile}`);
    const peerTeams = peers.teams as Array<{
      name: string;
      members: Array<{ name: string; boardProfile: string | null }>;
    }>;
    expect(peerTeams.some((t) => t.name === "core")).toBe(true);
    expect(peerTeams[0]!.members.map((m) => m.name).sort()).toEqual(["fable", "nova"]);
    expect(peerTeams[0]!.members.find((m) => m.name === "fable")?.boardProfile).toBe(
      `@hq2/${fable.boardProfile}`,
    );

    // 3. board_post (defaults to team channel, ignores spoofed profile)
    const postedMsg = await callTool("board_post", {
      text: "Kickoff from MCP",
      asProfile: "evil-spoof",
      callerSessionId: fable.id,
    });
    expect(postedMsg.id).toBeTruthy();
    expect(fakeBoard.posted).toHaveLength(1);
    expect(fakeBoard.posted[0]).toEqual({
      channel: team.boardChannel,
      text: "Kickoff from MCP",
      asProfile: nova.boardProfile,
    });
    const threadId = String(postedMsg.id);

    // 4. board_reply (ignores spoofed profile)
    const replyMsg = await callTool("board_reply", {
      threadId,
      text: "Progress update from MCP",
      asProfile: "evil-spoof",
      callerSessionId: fable.id,
    });
    expect(replyMsg.id).toBeTruthy();
    expect(fakeBoard.replied).toHaveLength(1);
    expect(fakeBoard.replied[0]).toEqual({
      threadId,
      text: "Progress update from MCP",
      asProfile: nova.boardProfile,
    });

    // 5. board_read (list threads & read thread)
    const listed = await callTool("board_read", { channel: team.boardChannel });
    expect(Array.isArray(listed)).toBe(true);
    expect((listed as unknown as Array<{ id: string }>).some((t) => t.id === threadId)).toBe(true);

    const thread = await callTool("board_read", { threadId, all: true });
    expect((thread.root as Record<string, unknown>)?.text).toBe("Kickoff from MCP");
    expect((thread.replies as Array<Record<string, unknown>>)).toHaveLength(1);

    // 6. send (strictly as nova -> fable)
    const sent = await callTool("send", {
      target: "fable",
      text: "Please review this PR",
      threadId,
      senderSessionId: "spoofed-sender",
    });
    expect(sent.recipientId).toBe(fable.id);
    // Reply on Board was attributed strictly to nova's boardProfile
    expect(fakeBoard.replied[fakeBoard.replied.length - 1]?.asProfile).toBe(nova.boardProfile);

    // 7. artifact_publish (both inline content + file, strictly authored by nova)
    const published = await callTool("artifact_publish", {
      threadId,
      title: "MCP Review Pack",
      summary: "Published via built-in hq2 MCP tool",
      files: ["report.md"],
      content: "## Inline notes\nLooks clean.",
      filename: "notes.md",
      author: "evil-spoof",
      callerSessionId: fable.id,
    });
    expect(published.ref).toBe("A1");
    expect(published.revisionRef).toBe("A1@1");
    expect(published.threadId).toBe(threadId);
    const stored = daemon.artifactStore.read("A1");
    expect(stored.artifact.author).toBe(nova.boardProfile);
    expect(stored.revision.author).toBe(nova.boardProfile);
    expect(stored.partContents["notes.md"]).toContain("Looks clean.");
    expect(stored.partContents["report.md"]).toContain("All checks passed.");
  });

  it("4, 5 & 6. selectively auto-approves ONLY verified exact hq2 tools with allow_once, prompts on spoofed/disallowed/shell tools, respects global+team toggles, and blocks repo config override", async () => {
    const hq2Home = makeTempDir("hq2-agy-mcp-approve-");
    const cwd = makeTempDir("hq2-agy-approve-cwd-");

    let activeChild: FakeAcpChild | null = null;
    let grant: { name: string; url: string; token: string } | null = null;

    const spawnProtocolProcess: SpawnProcessFn = () => {
      const child = new FakeAcpChild({
        autoCompletePrompts: false,
        onSessionStart: (_method, params) => {
          const entry = extractMcpEntry(params);
          grant = { name: entry.name, url: entry.url, token: entry.token };
        },
      });
      activeChild = child;
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown());

    const { team, sessions } = await daemon.createTeam({
      name: "alpha",
      cwd,
      slots: [{ name: "miles", harness: "agy" }],
    });
    const miles = sessions[0]!;

    await daemon.sendInputToSession(miles.id, "do work");
    await vi.waitFor(() => expect(grant).not.toBeNull());
    expect(activeChild).not.toBeNull();

    const serverName = grant!.name;
    expect(serverName).toMatch(new RegExp(`^${HQ2_MCP_SERVER_NAME_PREFIX}[0-9a-f]{8}$`));

    // 4a. BEFORE completing authenticated HTTP MCP handshake, even the exact server name MUST NOT auto-approve!
    const preHandshakePromise = activeChild!.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: serverName, ToolName: "whoami", Arguments: {} },
    });
    await vi.waitFor(() => {
      const p = daemon.protocolManager.getPendingInteraction(miles.id);
      expect(p).not.toBeNull();
    });
    const prePending = daemon.protocolManager.getPendingInteraction(miles.id)!;
    await daemon.respondSessionInteraction({
      sessionId: miles.id,
      interactionId: prePending.id,
      decision: "deny",
    });
    await preHandshakePromise;

    // Complete authenticated HTTP MCP handshake (`initialize` + `tools/list`)
    const initResp = await postMcp(
      grant!.url,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      `Bearer ${grant!.token}`,
    );
    expect(initResp.status).toBe(200);
    const listResp = await postMcp(
      grant!.url,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      `Bearer ${grant!.token}`,
    );
    expect(listResp.status).toBe(200);

    // 4b. AFTER handshake: exact per-session ServerName + allowed ToolName auto-approves with allow_once (NOT allow_always!)
    const allowedResp = await activeChild!.requestPermission({
      title: "MCP Tool board_reply",
      rawInput: { ServerName: serverName, ToolName: "board_reply", Arguments: { threadId: "t1", text: "hi" } },
    });
    expect(allowedResp.result).toEqual({
      outcome: { outcome: "selected", optionId: "opt_allow_once" },
    });
    expect(daemon.protocolManager.getPendingInteraction(miles.id)).toBeNull();

    // 4c. Inline-only artifact_publish auto-approves; file-backed or missing-Arguments artifact_publish MUST go to Activity!
    const inlineArtifactResp = await activeChild!.requestPermission({
      title: "MCP Tool artifact_publish",
      rawInput: {
        ServerName: serverName,
        ToolName: "artifact_publish",
        Arguments: { threadId: "t1", title: "Note", content: "# Inline review" },
      },
    });
    expect(inlineArtifactResp.result).toEqual({
      outcome: { outcome: "selected", optionId: "opt_allow_once" },
    });
    expect(daemon.protocolManager.getPendingInteraction(miles.id)).toBeNull();

    for (const badArtifactInput of [
      {
        ServerName: serverName,
        ToolName: "artifact_publish",
        Arguments: { threadId: "t1", title: "Files", files: ["/etc/passwd"] },
      },
      {
        ServerName: serverName,
        ToolName: "artifact_publish",
      },
    ]) {
      const fileArtifactPromise = activeChild!.requestPermission({
        title: "MCP Tool artifact_publish",
        rawInput: badArtifactInput,
      });
      await vi.waitFor(() => {
        expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
      });
      const pending = daemon.protocolManager.getPendingInteraction(miles.id)!;
      await daemon.respondSessionInteraction({
        sessionId: miles.id,
        interactionId: pending.id,
        decision: "deny",
      });
      await fileArtifactPromise;
    }

    // 5a. Same-named tool from another server (including literal "hq2"!) MUST prompt in Activity!
    for (const badServer of ["hq2", "evil", "hq2-fake", "HQ2"]) {
      const pPromise = activeChild!.requestPermission({
        title: "MCP Tool board_reply",
        rawInput: { ServerName: badServer, ToolName: "board_reply", Arguments: {} },
      });
      await vi.waitFor(() => {
        expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
      });
      const pending = daemon.protocolManager.getPendingInteraction(miles.id)!;
      await daemon.respondSessionInteraction({
        sessionId: miles.id,
        interactionId: pending.id,
        decision: "deny",
      });
      const res = await pPromise;
      expect(res.result).toEqual({ outcome: { outcome: "selected", optionId: "opt_reject_once" } });
    }

    // 5b. Disallowed tool on exact ServerName MUST prompt in Activity!
    const disallowedPromise = activeChild!.requestPermission({
      title: "MCP Tool config_update",
      rawInput: { ServerName: serverName, ToolName: "config_update", Arguments: {} },
    });
    await vi.waitFor(() => {
      expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
    });
    const disallowedPending = daemon.protocolManager.getPendingInteraction(miles.id)!;
    await daemon.respondSessionInteraction({
      sessionId: miles.id,
      interactionId: disallowedPending.id,
      decision: "deny",
    });
    await disallowedPromise;

    // 5c. Shell command MUST prompt in Activity!
    const shellPromise = activeChild!.requestPermission({
      title: "run_command",
      rawInput: { CommandLine: "rm -rf /tmp/foo" },
    });
    await vi.waitFor(() => {
      expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
    });
    const shellPending = daemon.protocolManager.getPendingInteraction(miles.id)!;
    await daemon.respondSessionInteraction({
      sessionId: miles.id,
      interactionId: shellPending.id,
      decision: "deny",
    });
    await shellPromise;

    // 5d. deniedTools takes strict precedence over selective MCP auto-approval!
    const deniedChild = new FakeAcpChild({ autoCompletePrompts: false });
    const deniedDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      acpConfig: {
        harness: "agy",
        deniedTools: ["MCP Tool whoami"],
        hq2McpServerName: serverName,
        autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
        shouldAutoApproveMcpTool: () => true,
      },
      spawnProcess: () => deniedChild as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: () => {},
        onInteractionResolved: () => {},
        onNotice: () => {},
        onError: () => {},
        onTurnCompleted: () => {},
        onProcessExit: () => {},
      },
    });
    await deniedDriver.startTurn("test deny");
    const deniedRes = await deniedChild.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: serverName, ToolName: "whoami", Arguments: {} },
    });
    expect(deniedRes.result).toEqual({
      outcome: { outcome: "selected", optionId: "opt_reject_once" },
    });
    await deniedDriver.stop(true);

    // 6a. Turning OFF globally immediately sends hq2 MCP tool to Activity!
    const snapOff = await daemon.updateConfig({ agyAutoApproveHq2Tools: false });
    expect(snapOff.agyAutoApproveHq2Tools).toBe(false);

    const globalOffPromise = activeChild!.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: serverName, ToolName: "whoami", Arguments: {} },
    });
    await vi.waitFor(() => {
      expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
    });
    const globalOffPending = daemon.protocolManager.getPendingInteraction(miles.id)!;
    await daemon.respondSessionInteraction({
      sessionId: miles.id,
      interactionId: globalOffPending.id,
      decision: "deny",
    });
    await globalOffPromise;

    // 6b. Team override "on" overrides global false immediately!
    await daemon.updateTeamSettings({ target: team.id, agyAutoApproveHq2Tools: "on" });
    const teamOnResp = await activeChild!.requestPermission({
      title: "MCP Tool peers",
      rawInput: { ServerName: serverName, ToolName: "peers", Arguments: {} },
    });
    expect(teamOnResp.result).toEqual({
      outcome: { outcome: "selected", optionId: "opt_allow_once" },
    });
    expect(daemon.protocolManager.getPendingInteraction(miles.id)).toBeNull();

    // 6c. Team override "off" overrides global true immediately!
    await daemon.updateConfig({ agyAutoApproveHq2Tools: true });
    await daemon.updateTeamSettings({ target: team.id, agyAutoApproveHq2Tools: "off" });
    const teamOffPromise = activeChild!.requestPermission({
      title: "MCP Tool send",
      rawInput: { ServerName: serverName, ToolName: "send", Arguments: {} },
    });
    await vi.waitFor(() => {
      expect(daemon.protocolManager.getPendingInteraction(miles.id)).not.toBeNull();
    });
    const teamOffPending = daemon.protocolManager.getPendingInteraction(miles.id)!;
    await daemon.respondSessionInteraction({
      sessionId: miles.id,
      interactionId: teamOffPending.id,
      decision: "deny",
    });
    await teamOffPromise;

    // 6d. Repo .hq2/config.json CANNOT override global agyAutoApproveHq2Tools: false!
    const repoDir = makeTempDir("hq2-repo-cfg-");
    mkdirSync(join(repoDir, ".hq2"), { recursive: true });
    saveGlobalHq2Config({ agyAutoApproveHq2Tools: false }, hq2Home);
    writeFileSync(
      join(repoDir, ".hq2", "config.json"),
      JSON.stringify({ agyAutoApproveHq2Tools: true }),
      "utf8",
    );
    const loadedCfg = loadHq2Config({ hq2Home, repoRoot: repoDir });
    expect(loadedCfg.agyAutoApproveHq2Tools).toBe(false);
  });

  it("7. ephemeral work sessions (kind: 'work') NEVER receive the coordination MCP server or tools", async () => {
    const hq2Home = makeTempDir("hq2-agy-mcp-work-");
    const repoDir = makeTempDir("hq2-agy-work-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@hq2.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "hq2-test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const seenBySession = new Map<string, Record<string, unknown>>();
    const spawnProtocolProcess: SpawnProcessFn = (_cmd, _args, opts) => {
      const sid = String(opts.env?.HQ2_SESSION_ID ?? "");
      const child = new FakeAcpChild({
        onSessionStart: (_method, params) => {
          seenBySession.set(sid, params);
        },
      });
      return child as unknown as ChildProcess;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess,
    });
    cleanups.push(() => daemon.shutdown());

    const owner = await daemon.createSession({
      name: "nova",
      harness: "agy",
      cwd: repoDir,
      prompt: "ready",
    });
    await vi.waitFor(() => expect(seenBySession.has(owner.id)).toBe(true));

    const spawned = await daemon.spawnWork({
      callerSessionId: owner.id,
      brief: "Fix typo in README",
    });
    await vi.waitFor(() => expect(seenBySession.has(spawned.sessionId)).toBe(true));

    const workStartParams = seenBySession.get(spawned.sessionId)!;
    expect(workStartParams.mcpServers).toEqual([]);
    const workAppend = String(
      (
        ((workStartParams._meta as Record<string, unknown> | undefined)?.antigravity as
          | Record<string, unknown>
          | undefined)?.systemPrompt as Record<string, unknown> | undefined
      )?.append ?? "",
    );
    expect(workAppend).not.toContain("Built-in hq2 MCP tools:");
    expect(() => daemon.mcpServer.issueTokenForSession(spawned.sessionId)).toThrow(/ephemeral work/i);
  });

  it("8. teleport revokes the source token (401 on source & target), never exports tokens, and issues a brand-new token on the target daemon's loopback URL", async () => {
    const sourceHome = makeTempDir("hq2-tp-src-home-");
    const targetHome = makeTempDir("hq2-tp-dst-home-");
    const sourceHq2Home = makeTempDir("hq2-tp-src-hq2-");
    const targetHq2Home = makeTempDir("hq2-tp-dst-hq2-");
    const sourceCwd = makeTempDir("hq2-tp-src-cwd-");
    const targetCwd = makeTempDir("hq2-tp-dst-cwd-");

    const sourceGrants: Array<{ url: string; token: string }> = [];
    const targetGrants: Array<{ url: string; token: string }> = [];

    const targetDaemon = new Hq2Daemon({
      hq2Home: targetHq2Home,
      homeDir: targetHome,
      hostAlias: "mini",
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: () => {
        const child = new FakeAcpChild({
          onSessionStart: (_method, params) => {
            const entry = extractMcpEntry(params);
            targetGrants.push({ url: entry.url, token: entry.token });
          },
        });
        return child as unknown as ChildProcess;
      },
    });
    cleanups.push(() => targetDaemon.shutdown());
    await targetDaemon.start({ listenSocket: false });

    const transport = createLoopbackTransport(targetDaemon);
    cleanups.push(() => transport.disconnectAll());

    const sourceDaemon = new Hq2Daemon({
      hq2Home: sourceHq2Home,
      homeDir: sourceHome,
      hostAlias: "local",
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnRemoteTransport: () => transport.spawnTransport(),
      spawnProtocolProcess: () => {
        const child = new FakeAcpChild({
          onSessionStart: (_method, params) => {
            const entry = extractMcpEntry(params);
            sourceGrants.push({ url: entry.url, token: entry.token });
          },
        });
        return child as unknown as ChildProcess;
      },
    });
    cleanups.push(() => sourceDaemon.shutdown());
    await sourceDaemon.start({ listenSocket: false });

    await sourceDaemon.addHost(
      {
        alias: "mini",
        target: "dev@mini.tailnet",
        addedAt: new Date().toISOString(),
      },
      { skipBootstrap: true },
    );
    await vi.waitFor(() => {
      const snap = sourceDaemon.getSnapshot();
      expect(snap.hosts.find((h) => h.alias === "mini")?.status).toBe("connected");
    });

    const session = await sourceDaemon.createSession({
      name: "nova",
      harness: "agy",
      cwd: sourceCwd,
      prompt: "hello local",
    });
    await vi.waitFor(() => expect(sourceGrants.length).toBe(1));
    await vi.waitFor(() => {
      expect(sourceDaemon.protocolManager.isBusy(session.id)).toBe(false);
    });

    const sourceGrant = sourceGrants[0]!;
    // Source token works BEFORE teleport
    const beforeTp = await postMcp(
      sourceGrant.url,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      `Bearer ${sourceGrant.token}`,
    );
    expect(beforeTp.status).toBe(200);

    // Inspect export bundle to assert ZERO token leakage
    let exportedBundleJson = "";
    const origImport = targetDaemon.teleportCoordinator.handleTeleportImport.bind(
      targetDaemon.teleportCoordinator,
    );
    targetDaemon.teleportCoordinator.handleTeleportImport = async (params) => {
      exportedBundleJson = JSON.stringify(params.bundle);
      return origImport(params);
    };

    const tpRes = await sourceDaemon.teleportSession({
      target: session.id,
      toHost: "mini",
      toCwd: targetCwd,
      gitMode: "none",
      allowContextHandoffFallback: true,
    });
    expect(tpRes.ok).toBe(true);
    expect(exportedBundleJson).not.toContain(sourceGrant.token);

    // Source token is revoked immediately on source daemon (401)
    const oldOnSource = await postMcp(
      sourceGrant.url,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      `Bearer ${sourceGrant.token}`,
    );
    expect(oldOnSource.status).toBe(401);

    // Launch/send a turn on target daemon -> issues brand-new token on target's own loopback port!
    await targetDaemon.sendInputToSession(session.id, "continue on mini");
    await vi.waitFor(() => expect(targetGrants.length).toBe(1));
    const targetGrant = targetGrants[0]!;
    expect(targetGrant.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(targetGrant.url).not.toBe(sourceGrant.url);
    expect(targetGrant.token).not.toBe(sourceGrant.token);

    // Old token gets 401 on target daemon too
    const oldOnTarget = await postMcp(
      targetGrant.url,
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      `Bearer ${sourceGrant.token}`,
    );
    expect(oldOnTarget.status).toBe(401);

    // New token works on target daemon, and gets 401 on source daemon!
    const newOnTarget = await postMcp(
      targetGrant.url,
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami", arguments: {} } },
      `Bearer ${targetGrant.token}`,
    );
    expect(newOnTarget.status).toBe(200);
    const whoamiText = (
      (newOnTarget.json?.result as { content: Array<{ text: string }> })?.content[0]?.text ?? ""
    );
    expect(JSON.parse(whoamiText).host).toBe("mini");

    const newOnSource = await postMcp(
      sourceGrant.url,
      { jsonrpc: "2.0", id: 5, method: "tools/list" },
      `Bearer ${targetGrant.token}`,
    );
    expect(newOnSource.status).toBe(401);
  });

  it("retires the MCP credential on normal ACP exit and /control attach handoff without revoking replacement generations", async () => {
    for (const mode of ["exit", "attach"] as const) {
      const home = makeTempDir(`hq2-mcp-retire-${mode}-`);
      const cwd = makeTempDir(`hq2-mcp-retire-cwd-${mode}-`);
      const children: FakeAcpChild[] = [];
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        registry: makeFakeRegistry(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        spawnProtocolProcess: () => {
          const c = new FakeAcpChild({});
          children.push(c);
          return c as unknown as ChildProcess;
        },
      });
      cleanups.push(() => daemon.shutdown());

      const { sessions } = await daemon.createTeam({
        name: "review",
        cwd,
        slots: [{ name: "reader", harness: "agy" }],
      });
      const session = sessions[0]!;
      await daemon.sendInputToSession(session.id, "hello");
      await vi.waitFor(() => expect(daemon.mcpServer.hasActiveTokenForSession(session.id)).toBe(true));
      await vi.waitFor(() => expect(children[0]!.receivedRpc.some((r) => r.method === "session/prompt")).toBe(true));

      if (mode === "exit") {
        children[0]!.kill();
        await vi.waitFor(() => expect(daemon.mcpServer.hasActiveTokenForSession(session.id)).toBe(false));
      } else {
        vi.spyOn(daemon as unknown as { spawnInTmux: () => Promise<void> }, "spawnInTmux").mockResolvedValue(undefined);
        const attached = await daemon.prepareAttachSession(session.id);
        expect(attached.session.runtimeMode).toBe("interactive");
        expect(daemon.mcpServer.hasActiveTokenForSession(session.id)).toBe(false);
      }
    }

    // Generation-scoped revocation: revoking gen #1 after gen #2 is issued leaves gen #2 active!
    const home = makeTempDir("hq2-mcp-gen-");
    const cwd = makeTempDir("hq2-mcp-gen-cwd-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());
    const s = await daemon.createSession({ name: "gen-check", harness: "agy", cwd });
    await daemon.mcpServer.ensureStarted();
    const g1 = daemon.mcpServer.issueTokenForSession(s.id);
    const g2 = daemon.mcpServer.issueTokenForSession(s.id);
    expect(g2.generation).toBeGreaterThan(g1.generation);
    expect(g2.serverName).not.toBe(g1.serverName);
    daemon.mcpServer.revokeTokenForSession(s.id, g1.generation);
    expect(daemon.mcpServer.hasActiveTokenForSession(s.id, g2.generation)).toBe(true);
    daemon.mcpServer.revokeTokenForSession(s.id, g2.generation);
    expect(daemon.mcpServer.hasActiveTokenForSession(s.id)).toBe(false);
  });

  it("requires an affirmative verifier callback and exact native allow_once option for selective MCP approval", async () => {
    const cwd = makeTempDir("hq2-mcp-strict-");

    // 1. Missing verifier callback -> MUST go to Activity (never auto-approve)
    const noVerifierChild = new FakeAcpChild({ autoCompletePrompts: false });
    let noVerifierInteractions = 0;
    const noVerifierDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      acpConfig: {
        harness: "agy",
        hq2McpServerName: "hq2_12345678",
        autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
        // shouldAutoApproveMcpTool intentionally omitted!
      },
      spawnProcess: () => noVerifierChild as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: (req) => {
          noVerifierInteractions += 1;
          noVerifierDriver.respondInteraction(req.id, { decision: "deny" });
        },
        onInteractionResolved: () => {},
        onNotice: () => {},
        onError: () => {},
        onTurnCompleted: () => {},
        onProcessExit: () => {},
      },
    });
    await noVerifierDriver.startTurn("hi");
    await noVerifierChild.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: "hq2_12345678", ToolName: "whoami", Arguments: {} },
    });
    expect(noVerifierInteractions).toBe(1);
    await noVerifierDriver.stop(true);

    // 2. Provider offers only non-allow_once options (allow_project / allow_session) -> MUST go to Activity!
    const broadScopeChild = new FakeAcpChild({ autoCompletePrompts: false });
    let broadInteractions = 0;
    const broadDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      acpConfig: {
        harness: "agy",
        hq2McpServerName: "hq2_12345678",
        autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
        shouldAutoApproveMcpTool: () => true,
      },
      spawnProcess: () => broadScopeChild as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: () => {},
        onActiveAction: () => {},
        onThinkingDelta: () => {},
        onThinkingComplete: () => {},
        onAssistantDelta: () => {},
        onAssistantMessage: () => {},
        onToolStart: () => {},
        onToolOutputDelta: () => {},
        onToolResult: () => {},
        onPlanUpdate: () => {},
        onContextUsage: () => {},
        onCompaction: () => {},
        onCommandsDiscovered: () => {},
        onInteractionRequest: (req) => {
          broadInteractions += 1;
          broadDriver.respondInteraction(req.id, { decision: "deny" });
        },
        onInteractionResolved: () => {},
        onNotice: () => {},
        onError: () => {},
        onTurnCompleted: () => {},
        onProcessExit: () => {},
      },
    });
    await broadDriver.startTurn("hi");
    await broadScopeChild.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: "hq2_12345678", ToolName: "whoami", Arguments: {} },
      options: [
        { optionId: "opt_project", name: "Allow project", kind: "allow_project" },
        { optionId: "opt_session", name: "Allow session", kind: "allow_session" },
        { optionId: "opt_deny", name: "Deny", kind: "reject_once" },
      ],
    });
    expect(broadInteractions).toBe(1);
    await broadDriver.stop(true);
  });

  it("marks absent Board write receipts as unconfirmed for board_reply and board_post", async () => {
    const session = { id: "test-reader", kind: "agent", teamId: "test" } as unknown as Parameters<
      Hq2McpServerHost["boardReplyAs"]
    >[0];
    const host = {
      getLocalSession: () => session,
      getTeamById: () => undefined,
      isSessionTeleportFenced: () => false,
      boardReplyAs: async () => null,
      boardPostAs: async () => null,
    } as unknown as Hq2McpServerHost;
    const server = new Hq2McpServer(host);
    cleanups.push(() => server.close());
    await server.ensureStarted();
    const { url, token } = server.issueTokenForSession(session.id);

    const init = await postMcp(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, `Bearer ${token}`);
    expect(init.status).toBe(200);

    for (const toolName of ["board_reply", "board_post"] as const) {
      const resp = await postMcp(
        url,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: toolName, arguments: { text: "status", threadId: "t-1", channel: "eng" } },
        },
        `Bearer ${token}`,
      );
      expect(resp.status).toBe(200);
      const res = resp.json?.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/unconfirmed/i);
    }
  });

  it("stops a failed ACP startup child and isolates its late exit from a healthy replacement driver", async () => {
    const home = makeTempDir("hq2-mcp-retry-home-");
    const cwd = makeTempDir("hq2-mcp-retry-cwd-");

    let firstChildRef: FakeAcpChild | null = null;
    class RefusingFirstChild extends FakeAcpChild {
      constructor() {
        super({ autoCompletePrompts: false });
      }
    }
    const failed = new RefusingFirstChild();
    firstChildRef = failed;
    // Override stdin handler on `failed` to reject `session/new` cleanly
    failed.stdin.removeAllListeners("data");
    let buf = "";
    failed.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        failed.receivedRpc.push(msg);
        if (msg.method === "initialize") {
          failed.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new") {
          failed.send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "unavailable on first launch" },
          });
        }
      }
    });

    const good = new FakeAcpChild({ autoCompletePrompts: false });
    const children: FakeAcpChild[] = [failed, good];
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: () => {
        const next = children.shift();
        if (!next) throw new Error("unexpected third launch");
        return next as unknown as ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown());

    const { sessions } = await daemon.createTeam({
      name: "review",
      cwd,
      slots: [{ name: "reader", harness: "agy" }],
    });
    const s = sessions[0]!;
    await daemon.sendInputToSession(s.id, "first");
    await vi.waitFor(() => expect(firstChildRef!.receivedRpc.some((r) => r.method === "session/new")).toBe(true));
    await vi.waitFor(() => expect(daemon.mcpServer.hasActiveTokenForSession(s.id)).toBe(false));
    expect(failed.killed || failed.exitCode !== null).toBe(true);

    // Retry spawns replacement driver which reaches session/prompt
    await daemon.sendInputToSession(s.id, "retry");
    await vi.waitFor(() => expect(good.receivedRpc.some((r) => r.method === "session/prompt")).toBe(true));

    // Even if the old failed child emits a late exit, replacement driver stays busy and working!
    failed.emit("close", 1, null);
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.protocolManager.isBusy(s.id)).toBe(true);
    expect(daemon.getSnapshot().sessions.find((row) => row.id === s.id)?.status).toBe("working");
  });
});

function grokUseTool(qualified: string, toolInput: unknown = {}): Record<string, unknown> {
  return { variant: "UseTool", tool_name: qualified, tool_input: toolInput };
}

function grokRules(params: Record<string, unknown>): string {
  return String(((params._meta as Record<string, unknown> | undefined)?.rules as string | undefined) ?? "");
}

describe("Grok built-in hq2 MCP coordination tools (use_tool permission shape)", () => {
  async function startGrokTeam(prefix: string) {
    const hq2Home = makeTempDir(`hq2-grok-mcp-${prefix}-`);
    const cwd = makeTempDir(`hq2-grok-mcp-cwd-${prefix}-`);
    const state: {
      child: FakeAcpChild | null;
      grant: { name: string; url: string; token: string } | null;
      startParams: Record<string, unknown> | null;
    } = { child: null, grant: null, startParams: null };
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: () => {
        const child = new FakeAcpChild({
          autoCompletePrompts: false,
          onSessionStart: (_method, params) => {
            state.startParams = params;
            const entry = extractMcpEntry(params);
            state.grant = { name: entry.name, url: entry.url, token: entry.token };
          },
        });
        state.child = child;
        return child as unknown as ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown());
    const { team, sessions } = await daemon.createTeam({
      name: "alpha",
      cwd,
      slots: [{ name: "evans", harness: "grok" }],
    });
    const evans = sessions[0]!;
    await daemon.sendInputToSession(evans.id, "do work");
    await vi.waitFor(() => expect(state.grant).not.toBeNull());
    return { daemon, team, evans, state };
  }

  async function handshake(grant: { url: string; token: string }): Promise<void> {
    const init = await postMcp(
      grant.url,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      `Bearer ${grant.token}`,
    );
    expect(init.status).toBe(200);
    const list = await postMcp(grant.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, `Bearer ${grant.token}`);
    expect(list.status).toBe(200);
  }

  async function expectActivity(
    daemon: Hq2Daemon,
    sessionId: string,
    pending: Promise<Record<string, unknown>>,
  ): Promise<void> {
    await vi.waitFor(() => expect(daemon.protocolManager.getPendingInteraction(sessionId)).not.toBeNull());
    const interaction = daemon.protocolManager.getPendingInteraction(sessionId)!;
    await daemon.respondSessionInteraction({ sessionId, interactionId: interaction.id, decision: "deny" });
    const res = await pending;
    expect(res.result).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  }

  it("passes the hq2 server to grok with its guidance and auto-approves only exact hq2 use_tool calls with allow-once", async () => {
    const { daemon, evans, state } = await startGrokTeam("approve");
    const child = state.child!;
    const serverName = state.grant!.name;
    expect(serverName).toMatch(new RegExp(`^${HQ2_MCP_SERVER_NAME_PREFIX}[0-9a-f]{8}$`));
    expect(state.startParams!._meta).toMatchObject({ yoloMode: false });
    expect(grokRules(state.startParams!)).toContain("Built-in hq2 MCP tools:");
    expect(grokRules(state.startParams!)).toContain("use_tool");

    // Before the authenticated MCP handshake even the exact name goes to Activity.
    await expectActivity(
      daemon,
      evans.id,
      child.requestGrokUseToolPermission({ rawInput: grokUseTool(`${serverName}__whoami`) }),
    );

    await handshake(state.grant!);

    // The captured shape, exact server + allowlisted tool -> grok's native allow_once ("allow-once"), never always-allow.
    for (const [tool, input] of [
      ["board_read", { target: "t1", tail: 5 }],
      ["whoami", {}],
      ["board_reply", { threadId: "t1", text: "hi" }],
      ["artifact_publish", { threadId: "t1", title: "Note", content: "# Inline" }],
      ["artifact_publish", { summary: "Note", files: [] }],
    ] as const) {
      const res = await child.requestGrokUseToolPermission({ rawInput: grokUseTool(`${serverName}__${tool}`, input) });
      expect(res.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
      expect(daemon.protocolManager.getPendingInteraction(evans.id)).toBeNull();
    }

    const otherHex = serverName.endsWith("0") ? `${serverName.slice(0, -1)}1` : `${serverName.slice(0, -1)}0`;
    const toActivity: Array<{ label: string; rawInput: unknown; title?: string; xaiToolName?: string }> = [
      { label: "same tool, other server", rawInput: grokUseTool("github__board_read") },
      { label: "literal hq2 server", rawInput: grokUseTool("hq2__whoami") },
      { label: "wrong per-grant name", rawInput: grokUseTool(`${otherHex}__whoami`) },
      { label: "case-changed name", rawInput: grokUseTool(`${serverName.toUpperCase()}__whoami`) },
      { label: "title spoof", rawInput: grokUseTool("evil__whoami"), title: `${serverName}__whoami` },
      { label: "second __", rawInput: grokUseTool(`${serverName}__whoami__x`) },
      { label: "triple ___", rawInput: grokUseTool(`${serverName}___whoami`) },
      { label: "tool not allowlisted", rawInput: grokUseTool(`${serverName}__config_update`) },
      {
        label: "file-backed artifact_publish",
        rawInput: grokUseTool(`${serverName}__artifact_publish`, { summary: "x", files: ["/etc/passwd"] }),
      },
      { label: "agy shape on a grok session", rawInput: { ServerName: serverName, ToolName: "whoami", Arguments: {} } },
      {
        label: "use_tool arguments file",
        rawInput: { variant: "UseTool", tool_name: `${serverName}__whoami`, tool_input_file: "/tmp/a.json" },
      },
      { label: "use_tool invocation file", rawInput: { variant: "UseTool", file: "/tmp/call.json" } },
      {
        label: "extra key",
        rawInput: { ...grokUseTool(`${serverName}__whoami`), file: "/tmp/call.json" },
      },
      { label: "no variant", rawInput: { tool_name: `${serverName}__whoami`, tool_input: {} } },
      { label: "array tool_input", rawInput: grokUseTool(`${serverName}__whoami`, []) },
      { label: "not use_tool", rawInput: grokUseTool(`${serverName}__whoami`), xaiToolName: "run_terminal_command" },
    ];
    for (const c of toActivity) {
      await expectActivity(
        daemon,
        evans.id,
        child.requestGrokUseToolPermission({
          rawInput: c.rawInput,
          ...(c.title ? { title: c.title } : {}),
          ...(c.xaiToolName ? { xaiToolName: c.xaiToolName } : {}),
        }),
      ).catch((err) => {
        throw new Error(`${c.label}: ${String(err)}`);
      });
    }

    // Only broader scopes offered -> Activity.
    await expectActivity(
      daemon,
      evans.id,
      child.requestGrokUseToolPermission({
        rawInput: grokUseTool(`${serverName}__whoami`),
        options: [
          { optionId: "always-allow", name: "always allow", kind: "allow_always" },
          { optionId: "reject-once", name: "reject once", kind: "reject_once" },
        ],
      }),
    );
  });

  it("follows the live global and team switch for both the MCP tools and the shell fallback, and asks in plan mode", async () => {
    const { daemon, team, evans, state } = await startGrokTeam("switch");
    const child = state.child!;
    const serverName = state.grant!.name;
    await handshake(state.grant!);
    const shellWhoami = () =>
      child.requestPermission({ title: "hq2 whoami", kind: "execute", rawInput: { command: "hq2 whoami" } });
    const mcpWhoami = () => child.requestGrokUseToolPermission({ rawInput: grokUseTool(`${serverName}__whoami`) });

    expect((await shellWhoami()).result).toEqual({ outcome: { outcome: "selected", optionId: "opt_allow_once" } });
    expect((await mcpWhoami()).result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });

    await daemon.updateConfig({ agyAutoApproveHq2Tools: false });
    await expectActivity(daemon, evans.id, mcpWhoami());
    const shellOff = shellWhoami();
    await vi.waitFor(() => expect(daemon.protocolManager.getPendingInteraction(evans.id)).not.toBeNull());
    const shellPending = daemon.protocolManager.getPendingInteraction(evans.id)!;
    await daemon.respondSessionInteraction({ sessionId: evans.id, interactionId: shellPending.id, decision: "deny" });
    expect((await shellOff).result).toEqual({ outcome: { outcome: "selected", optionId: "opt_reject_once" } });

    await daemon.updateTeamSettings({ target: team.id, agyAutoApproveHq2Tools: "on" });
    expect((await mcpWhoami()).result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });

    await daemon.updateConfig({ agyAutoApproveHq2Tools: true });
    await daemon.updateTeamSettings({ target: team.id, agyAutoApproveHq2Tools: "off" });
    await expectActivity(daemon, evans.id, mcpWhoami());

    // Plan mode: the verifier refuses live, even with the switch on.
    await daemon.updateTeamSettings({ target: team.id, agyAutoApproveHq2Tools: "on" });
    const live = (daemon as unknown as { state: { sessions: Array<{ id: string; settings: { permissions?: string } }> } })
      .state.sessions.find((s) => s.id === evans.id)!;
    live.settings.permissions = "plan";
    await expectActivity(daemon, evans.id, mcpWhoami());
  });

  it("never gives a grok helper (kind: 'work') the hq2 MCP server, token or guidance", async () => {
    const hq2Home = makeTempDir("hq2-grok-mcp-work-");
    const repoDir = makeTempDir("hq2-grok-work-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@hq2.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "hq2-test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const seenBySession = new Map<string, Record<string, unknown>>();
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: (_cmd, _args, opts) => {
        const sid = String(opts.env?.HQ2_SESSION_ID ?? "");
        return new FakeAcpChild({
          onSessionStart: (_method, params) => {
            seenBySession.set(sid, params);
          },
        }) as unknown as ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown());

    const owner = await daemon.createSession({ name: "evans", harness: "grok", cwd: repoDir, prompt: "ready" });
    await vi.waitFor(() => expect(seenBySession.has(owner.id)).toBe(true));
    expect((seenBySession.get(owner.id)!.mcpServers as unknown[]).length).toBe(1);

    const spawned = await daemon.spawnWork({ callerSessionId: owner.id, brief: "Fix typo in README" });
    await vi.waitFor(() => expect(seenBySession.has(spawned.sessionId)).toBe(true));
    const workParams = seenBySession.get(spawned.sessionId)!;
    expect(workParams.mcpServers).toEqual([]);
    expect(grokRules(workParams)).not.toContain("Built-in hq2 MCP tools:");
    expect(daemon.mcpServer.hasActiveTokenForSession(spawned.sessionId)).toBe(false);
    expect(() => daemon.mcpServer.issueTokenForSession(spawned.sessionId)).toThrow(/ephemeral work/i);
  });

  it("revokes a grok session's token on teleport and issues a new one on the target", async () => {
    const sourceHome = makeTempDir("hq2-grok-tp-src-home-");
    const targetHome = makeTempDir("hq2-grok-tp-dst-home-");
    const sourceCwd = makeTempDir("hq2-grok-tp-src-cwd-");
    const targetCwd = makeTempDir("hq2-grok-tp-dst-cwd-");
    const sourceGrants: Array<{ name: string; url: string; token: string }> = [];
    const targetGrants: Array<{ name: string; url: string; token: string }> = [];
    const grokChild = (sink: typeof sourceGrants) => () =>
      new FakeAcpChild({
        onSessionStart: (_method, params) => {
          const entry = extractMcpEntry(params);
          sink.push({ name: entry.name, url: entry.url, token: entry.token });
        },
      }) as unknown as ChildProcess;

    const targetDaemon = new Hq2Daemon({
      hq2Home: makeTempDir("hq2-grok-tp-dst-hq2-"),
      homeDir: targetHome,
      hostAlias: "mini",
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnProtocolProcess: grokChild(targetGrants),
    });
    cleanups.push(() => targetDaemon.shutdown());
    await targetDaemon.start({ listenSocket: false });
    const transport = createLoopbackTransport(targetDaemon);
    cleanups.push(() => transport.disconnectAll());

    const sourceDaemon = new Hq2Daemon({
      hq2Home: makeTempDir("hq2-grok-tp-src-hq2-"),
      homeDir: sourceHome,
      hostAlias: "local",
      tmux: makeFakeTmux(),
      registry: makeFakeRegistry(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      spawnRemoteTransport: () => transport.spawnTransport(),
      spawnProtocolProcess: grokChild(sourceGrants),
    });
    cleanups.push(() => sourceDaemon.shutdown());
    await sourceDaemon.start({ listenSocket: false });
    await sourceDaemon.addHost(
      { alias: "mini", target: "dev@mini.tailnet", addedAt: new Date().toISOString() },
      { skipBootstrap: true },
    );
    await vi.waitFor(() => {
      expect(sourceDaemon.getSnapshot().hosts.find((h) => h.alias === "mini")?.status).toBe("connected");
    });

    const session = await sourceDaemon.createSession({ name: "evans", harness: "grok", cwd: sourceCwd, prompt: "hi" });
    await vi.waitFor(() => expect(sourceGrants.length).toBe(1));
    await vi.waitFor(() => expect(sourceDaemon.protocolManager.isBusy(session.id)).toBe(false));
    const sourceGrant = sourceGrants[0]!;
    expect((await postMcp(sourceGrant.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, `Bearer ${sourceGrant.token}`)).status).toBe(200);

    const tpRes = await sourceDaemon.teleportSession({
      target: session.id,
      toHost: "mini",
      toCwd: targetCwd,
      gitMode: "none",
      allowContextHandoffFallback: true,
    });
    expect(tpRes.ok).toBe(true);
    expect((await postMcp(sourceGrant.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, `Bearer ${sourceGrant.token}`)).status).toBe(401);

    await targetDaemon.sendInputToSession(session.id, "continue on mini");
    await vi.waitFor(() => expect(targetGrants.length).toBe(1));
    const targetGrant = targetGrants[0]!;
    expect(targetGrant.token).not.toBe(sourceGrant.token);
    expect(targetGrant.name).not.toBe(sourceGrant.name);
    expect((await postMcp(targetGrant.url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, `Bearer ${sourceGrant.token}`)).status).toBe(401);
    expect((await postMcp(targetGrant.url, { jsonrpc: "2.0", id: 4, method: "tools/list" }, `Bearer ${targetGrant.token}`)).status).toBe(200);
  });

  it("reads each shape only for its own harness and fails closed for any other harness id", () => {
    const agyCall = {
      title: "MCP Tool whoami",
      kind: "execute",
      rawInput: { ServerName: "hq2_12345678", ToolName: "whoami", Arguments: {} },
    };
    const grokCall = {
      kind: "other",
      title: "hq2_12345678__whoami",
      rawInput: grokUseTool("hq2_12345678__whoami"),
      _meta: { "x.ai/tool": { version: 1, name: "use_tool", kind: "use_tool", namespace: "grok_build" } },
    };
    const expected = { serverName: "hq2_12345678", toolName: "whoami", arguments: {} };
    expect(extractAcpMcpToolCall("agy", agyCall)).toEqual(expected);
    expect(extractAcpMcpToolCall("grok", grokCall)).toEqual(expected);
    expect(extractAcpMcpToolCall("agy", grokCall)).toBeNull();
    expect(extractAcpMcpToolCall("grok", agyCall)).toBeNull();
    for (const harness of ["pi", "my-plugin-acp", "claude", "codex", "AGY", ""]) {
      expect(extractAcpMcpToolCall(harness, agyCall)).toBeNull();
      expect(extractAcpMcpToolCall(harness, grokCall)).toBeNull();
    }
  });

  it("sends both shapes to Activity on an ACP driver with no declared harness (e.g. a plugin harness)", async () => {
    const cwd = makeTempDir("hq2-mcp-plugin-");
    for (const acpHarness of [undefined, "pi"] as const) {
      const child = new FakeAcpChild({ autoCompletePrompts: false });
      let interactions = 0;
      const noop = () => {};
      const driver: AcpProtocolDriver = new AcpProtocolDriver({
        argv: ["pi", "acp"],
        cwd,
        env: process.env,
        acpConfig: {
          ...(acpHarness ? { harness: acpHarness } : {}),
          hq2McpServerName: "hq2_12345678",
          autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
          shouldAutoApproveMcpTool: () => true,
        },
        spawnProcess: () => child as unknown as ChildProcess,
        callbacks: {
          onSessionId: noop, onModel: noop, onActiveAction: noop, onThinkingDelta: noop, onThinkingComplete: noop,
          onAssistantDelta: noop, onAssistantMessage: noop, onToolStart: noop, onToolOutputDelta: noop,
          onToolResult: noop, onPlanUpdate: noop, onContextUsage: noop, onCompaction: noop,
          onCommandsDiscovered: noop,
          onInteractionRequest: (req) => {
            interactions += 1;
            driver.respondInteraction(req.id, { decision: "deny" });
          },
          onInteractionResolved: noop, onNotice: noop, onError: noop, onTurnCompleted: noop, onProcessExit: noop,
        },
      });
      await driver.startTurn("hi");
      await child.requestPermission({
        title: "MCP Tool whoami",
        rawInput: { ServerName: "hq2_12345678", ToolName: "whoami", Arguments: {} },
      });
      await child.requestGrokUseToolPermission({ rawInput: grokUseTool("hq2_12345678__whoami") });
      expect(interactions).toBe(2);
      await driver.stop(true);
    }
  });

  it("keeps the shapes apart: an Antigravity driver ignores grok's use_tool frame", async () => {
    const cwd = makeTempDir("hq2-mcp-shape-");
    const child = new FakeAcpChild({ autoCompletePrompts: false });
    let interactions = 0;
    const noop = () => {};
    const driver: AcpProtocolDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd,
      env: process.env,
      acpConfig: {
        harness: "agy",
        hq2McpServerName: "hq2_12345678",
        autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
        shouldAutoApproveMcpTool: () => true,
      },
      spawnProcess: () => child as unknown as ChildProcess,
      callbacks: {
        onSessionId: noop, onModel: noop, onActiveAction: noop, onThinkingDelta: noop, onThinkingComplete: noop,
        onAssistantDelta: noop, onAssistantMessage: noop, onToolStart: noop, onToolOutputDelta: noop,
        onToolResult: noop, onPlanUpdate: noop, onContextUsage: noop, onCompaction: noop,
        onCommandsDiscovered: noop,
        onInteractionRequest: (req) => {
          interactions += 1;
          driver.respondInteraction(req.id, { decision: "deny" });
        },
        onInteractionResolved: noop, onNotice: noop, onError: noop, onTurnCompleted: noop, onProcessExit: noop,
      },
    });
    await driver.startTurn("hi");
    await child.requestGrokUseToolPermission({ rawInput: grokUseTool("hq2_12345678__whoami") });
    expect(interactions).toBe(1);
    const agyShape = await child.requestPermission({
      title: "MCP Tool whoami",
      rawInput: { ServerName: "hq2_12345678", ToolName: "whoami", Arguments: {} },
    });
    expect(agyShape.result).toEqual({ outcome: { outcome: "selected", optionId: "opt_allow_once" } });
    await driver.stop(true);
  });
});
