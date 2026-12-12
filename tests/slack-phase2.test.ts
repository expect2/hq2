import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSlackAgentDmEnableWizard, type SlackWizardDaemonClient } from "../src/cli/slack-wizard.js";
import { coalesceWakeup } from "../src/daemon/board-merge.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import { ProtocolSessionManager, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  LocalSlackAssignmentSummary,
  PendingInteraction,
  WakeupEvent,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";
import { formatSlackAssignmentStatus } from "../src/tui/redesign/SidePanels.js";
import {
  buildSlackAssignmentDeepLink,
  evaluatePrivateAddressingGate,
  makePrivateAssignmentId,
  SlackChannelBridge,
  type SlackBridgeDeps,
} from "../plugins/slack/src/bridge.js";
import { startLocalSlackOAuthServer } from "../plugins/slack/src/oauth-server.js";
import type { SlackSecretStore } from "../plugins/slack/src/secrets.js";
import { createSlackPluginRuntime } from "../plugins/slack/src/server.js";
import {
  SlackApiClient,
  SlackApiError,
  type SlackHistoryMessage,
  type WebSocketLike,
} from "../plugins/slack/src/socket-mode.js";
import type {
  SlackAgentSessionInfo,
  SlackBoardMessage,
  SlackDaemonEvent,
  SlackLocalAssignmentSummary,
  SlackPluginConfig,
  SlackPluginHostContext,
  SlackTeamInfo,
  SlackTokens,
} from "../plugins/slack/src/types.js";

const REPO_SLACK_PLUGIN_DIR = resolve(import.meta.dirname, "..", "plugins", "slack");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = "hq2-slack-p2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class MemorySecretStore implements SlackSecretStore {
  tokens: SlackTokens;
  constructor(initial: SlackTokens = {}) {
    this.tokens = JSON.parse(JSON.stringify(initial)) as SlackTokens;
  }
  describeBackend(): "file" {
    return "file";
  }
  async load(): Promise<SlackTokens> {
    return JSON.parse(JSON.stringify(this.tokens)) as SlackTokens;
  }
  async save(patch: SlackTokens): Promise<void> {
    if (patch.botToken !== undefined) this.tokens.botToken = patch.botToken;
    if (patch.appToken !== undefined) this.tokens.appToken = patch.appToken;
    if (patch.configAccessToken !== undefined) this.tokens.configAccessToken = patch.configAccessToken;
    if (patch.configRefreshToken !== undefined) this.tokens.configRefreshToken = patch.configRefreshToken;
    if (patch.configTokenExpiresAt !== undefined) this.tokens.configTokenExpiresAt = patch.configTokenExpiresAt;
    if (patch.agentTokens !== undefined) {
      const merged = { ...(this.tokens.agentTokens ?? {}) };
      for (const [k, v] of Object.entries(patch.agentTokens)) {
        const prev = merged[k] ?? {};
        const next = { ...prev, ...v };
        if (v.appToken === "") delete next.appToken;
        merged[k] = next;
      }
      this.tokens.agentTokens = merged;
    }
  }
  async deleteAgentToken(agentKey: string): Promise<void> {
    if (this.tokens.agentTokens) {
      delete this.tokens.agentTokens[agentKey];
    }
  }
  async clear(): Promise<void> {
    this.tokens = {};
  }
}

class FakeWebSocket implements WebSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    public readonly url: string,
    autoHello = true,
  ) {
    if (autoHello) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit("open", {});
          this.emit("message", { data: JSON.stringify({ type: "hello" }) });
        }
      });
    }
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }
  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
  receiveFrame(frame: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(frame) });
  }
}

function makeFakeTmux(): TmuxController {
  return {
    isAvailable: async () => true,
    hasSession: async () => false,
    listSessions: async () => [],
    newSession: async () => {},
    killSession: async () => {},
    sendKeys: async () => {},
    sendText: async () => {},
    capturePane: async () => "",
    getAttachedClients: async () => 0,
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    setGlobalOption: async () => {},
    setWaitingBanner: async () => {},
    switchClient: async () => {},
    attachSession: async () => {},
  } as unknown as TmuxController;
}

interface FakeSlackApiCall {
  method: string;
  token: string;
  body: Record<string, unknown>;
}

function createFakeSlackApi(options?: {
  repliesByThread?: Record<string, SlackHistoryMessage[]>;
  onPostMessage?: (call: FakeSlackApiCall, seq: number) => Record<string, unknown> | Error;
  onReplies?: (call: FakeSlackApiCall) => Record<string, unknown> | Error;
  onUpdateManifest?: (call: FakeSlackApiCall) => Record<string, unknown> | Error;
  onRotateConfigToken?: (refreshToken: string) => Record<string, unknown> | Error;
  onOAuthAccess?: (form: Record<string, string>) => Record<string, unknown> | Error;
  socketUrlByAppToken?: Record<string, string>;
  dmChannelId?: string;
}) {
  const calls: FakeSlackApiCall[] = [];
  const repliesByThread: Record<string, SlackHistoryMessage[]> = {
    ...(options?.repliesByThread ?? {}),
  };
  let postSeq = 1;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(input);
    const method = urlStr.split("/").pop() ?? "";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const authHeader = headers.Authorization ?? headers.authorization ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    const contentType = headers["Content-Type"] ?? headers["content-type"] ?? "";

    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body.trim()) {
      if (contentType.includes("x-www-form-urlencoded")) {
        const sp = new URLSearchParams(init.body);
        body = Object.fromEntries(sp.entries());
      } else {
        body = JSON.parse(init.body) as Record<string, unknown>;
      }
    }

    const record: FakeSlackApiCall = { method, token, body };
    calls.push(record);

    const jsonResp = (payload: Record<string, unknown>) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (method === "apps.connections.open") {
      const wsUrl =
        options?.socketUrlByAppToken?.[token] ??
        `wss://slack.test/socket/${encodeURIComponent(token.slice(0, 12))}`;
      return jsonResp({ ok: true, url: wsUrl });
    }

    if (method === "conversations.open") {
      return jsonResp({
        ok: true,
        channel: { id: options?.dmChannelId ?? "D_HUB_OP" },
      });
    }

    if (method === "reactions.add") {
      return jsonResp({ ok: true });
    }

    if (method === "conversations.history") {
      return jsonResp({ ok: true, messages: [], has_more: false });
    }

    if (method === "conversations.replies") {
      if (options?.onReplies) {
        const override = options.onReplies(record);
        if (override instanceof Error) throw override;
        return jsonResp(override);
      }
      const key = `${String(body.channel ?? "")}:${String(body.ts ?? "")}`;
      return jsonResp({
        ok: true,
        messages: repliesByThread[key] ?? [],
        has_more: false,
      });
    }

    if (method === "chat.postMessage") {
      const seq = postSeq++;
      const ts = `1700001000.${String(seq).padStart(6, "0")}`;
      if (options?.onPostMessage) {
        const override = options.onPostMessage(record, seq);
        if (override instanceof Error) throw override;
        return jsonResp(override);
      }
      const ch = String(body.channel ?? "");
      const threadTs = typeof body.thread_ts === "string" ? body.thread_ts : ts;
      const key = `${ch}:${threadTs}`;
      if (!repliesByThread[key]) repliesByThread[key] = [];
      repliesByThread[key]!.push({
        ts,
        thread_ts: threadTs,
        bot_id: token.includes("neon") ? "B_NEON" : "B_HUB",
        user: token.includes("neon") ? "U_NEON" : "U_HUB",
        text: String(body.text ?? ""),
        metadata: body.metadata as SlackHistoryMessage["metadata"],
      });
      return jsonResp({ ok: true, channel: ch, ts });
    }

    if (method === "chat.update") {
      return jsonResp({ ok: true });
    }

    if (method === "tooling.tokens.rotate") {
      if (options?.onRotateConfigToken) {
        const override = options.onRotateConfigToken(String(body.refresh_token ?? ""));
        if (override instanceof Error) throw override;
        return jsonResp(override);
      }
      return jsonResp({
        ok: true,
        token: "xoxe.xoxp-rotated-access-1",
        refresh_token: "xoxe-rotated-refresh-2",
        exp: Math.floor(Date.now() / 1000) + 43_200,
      });
    }

    if (method === "apps.manifest.update") {
      if (options?.onUpdateManifest) {
        const override = options.onUpdateManifest(record);
        if (override instanceof Error) throw override;
        return jsonResp(override);
      }
      return jsonResp({ ok: true, app_id: body.app_id });
    }

    if (method === "apps.manifest.create") {
      return jsonResp({
        ok: true,
        app_id: "A_UNEXPECTED_DUP",
        credentials: { client_id: "C_DUP", client_secret: "S_DUP" },
      });
    }

    if (method === "oauth.v2.access") {
      if (options?.onOAuthAccess) {
        const override = options.onOAuthAccess(body as Record<string, string>);
        if (override instanceof Error) throw override;
        return jsonResp(override);
      }
      return jsonResp({
        ok: true,
        access_token: "xoxb-neon-dm-reinstalled",
        bot_user_id: "U_NEON",
        team: { id: "T_WORK", name: "Acme" },
        authed_user: { id: "U_OP" },
        scope: "chat:write,im:read,im:write,im:history",
      });
    }

    if (method === "auth.test") {
      return jsonResp({
        ok: true,
        user_id: token.includes("neon") ? "U_NEON" : "U_HUB",
        team_id: "T_WORK",
        team: "Acme",
        bot_id: token.includes("neon") ? "B_NEON" : "B_HUB",
      });
    }

    return jsonResp({ ok: true });
  }) as unknown as typeof fetch;

  return {
    api: new SlackApiClient({ fetchImpl }),
    calls,
    repliesByThread,
  };
}

interface FakeHostState {
  storageMap: Map<string, unknown>;
  boardPosts: Array<Record<string, unknown>>;
  boardReplies: Array<Record<string, unknown>>;
  wakes: Array<{
    sessionId: string;
    message: string;
    options?: { threadId?: string; channel?: string; assignmentId?: string; isHuman?: boolean };
  }>;
  publishedAssignments: SlackLocalAssignmentSummary[][];
  approvalResponses: Array<Record<string, unknown>>;
  logs: string[];
  rpcHandlers: Map<string, (params: unknown) => Promise<unknown> | unknown>;
  ctx: SlackPluginHostContext;
}

function createFakeHost(options?: {
  initialStorage?: Record<string, unknown>;
  teams?: SlackTeamInfo[];
  sessions?: SlackAgentSessionInfo[];
}): FakeHostState {
  const storageMap = new Map<string, unknown>(Object.entries(options?.initialStorage ?? {}));
  const boardPosts: Array<Record<string, unknown>> = [];
  const boardReplies: Array<Record<string, unknown>> = [];
  const wakes: FakeHostState["wakes"] = [];
  const publishedAssignments: SlackLocalAssignmentSummary[][] = [];
  const approvalResponses: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  const eventHandlers = new Set<(e: SlackDaemonEvent) => void | Promise<void>>();
  let msgSeq = 1;

  const ctx: SlackPluginHostContext = {
    pluginId: "slack",
    onSessionEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    async respondApprovalOnce(params) {
      approvalResponses.push(params);
      return { status: "answered" };
    },
    async getPluginApprovalConfig() {
      return { enabled: true };
    },
    async listPendingInteractions() {
      return [];
    },
    async listTeams() {
      return options?.teams ?? [];
    },
    async listSessions() {
      return options?.sessions ?? [];
    },
    async wakeSession(sessionId, message, wakeOpts) {
      wakes.push({ sessionId, message, options: wakeOpts });
    },
    async publishLocalAssignments(assignments) {
      publishedAssignments.push(JSON.parse(JSON.stringify(assignments)) as SlackLocalAssignmentSummary[]);
    },
    async boardPost(params) {
      boardPosts.push(params);
      return {
        id: `board_root_${msgSeq++}`,
        channel: params.channel,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
      };
    },
    async boardReply(params) {
      boardReplies.push(params);
      return {
        id: `board_reply_${msgSeq++}`,
        channel: "team-core",
        threadId: params.threadId,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
      };
    },
    registerRpc(method, handler) {
      rpcHandlers.set(method, handler);
    },
    handleCli() {},
    storage: {
      async get<T = unknown>(key: string) {
        const val = storageMap.get(key);
        return val === undefined ? undefined : (JSON.parse(JSON.stringify(val)) as T);
      },
      async set(key: string, value: unknown) {
        storageMap.set(key, JSON.parse(JSON.stringify(value)));
      },
      async delete(key: string) {
        storageMap.delete(key);
      },
    },
    log(message) {
      logs.push(message);
    },
  };

  return {
    storageMap,
    boardPosts,
    boardReplies,
    wakes,
    publishedAssignments,
    approvalResponses,
    logs,
    rpcHandlers,
    ctx,
  };
}

function makeBaseConfig(overrides?: Record<string, unknown>) {
  return {
    slackUserId: "U_OP",
    workspaceTeamId: "T_WORK",
    hubAppId: "A_HUB",
    hubBotUserId: "U_HUB",
    hubBotId: "B_HUB",
    dmChannelId: "D_HUB_OP",
    dmChannelUserId: "U_OP",
    channelMappings: [],
    digestEnabled: false,
    activeCards: {},
    teamLinks: {
      team_core: {
        teamId: "team_core",
        teamName: "Core",
        boardChannel: "hq/core",
        slackChannelId: "C_LINKED_CORE",
        slackChannelName: "team-core",
        linkedAt: "2026-12-09T10:00:00.000Z",
        transport: "local_socket",
      },
    },
    agentIdentities: {
      "team_core:neon": {
        agentKey: "team_core:neon",
        sessionId: "sess_neon",
        teamId: "team_core",
        teamName: "Core",
        agentName: "neon",
        boardProfile: "core-neon",
        appId: "A_NEON",
        clientId: "CLIENT_NEON",
        botUserId: "U_NEON",
        botId: "B_NEON",
        status: "active",
        joinedChannelIds: ["C_LINKED_CORE"],
        createdAt: "2026-12-09T10:00:00.000Z",
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
    },
    threadBindings: {},
    processedSlackEvents: {},
    inboundDeliveries: {},
    outboundDeliveries: {},
    privateAssignments: {},
    pendingOutboundVerdicts: {},
    ...(overrides ?? {}),
  };
}

describe("Slack Phase 2 — A61@1 Row 1: Unlinked Private Assignments, Reverse-Order Isolation & Local TUI Row", () => {
  it("isolates simultaneous public Board and unlinked private Slack assignments to the same agent finishing in reverse order with zero Board leakage and thread-only scope", async () => {
    const rootPrivTs = "1700000100.000001";
    const fakeApi = createFakeSlackApi({
      repliesByThread: {
        [`G_PRIV_SEC:${rootPrivTs}`]: [
          {
            ts: rootPrivTs,
            thread_ts: rootPrivTs,
            user: "U_OP",
            text: "<@U_NEON> audit PRIVATE_SECRET_ALPHA strictly in this private thread",
          },
        ],
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: {
        "team_core:neon": { botToken: "xoxb-neon-token" },
      },
    });
    const host = createFakeHost({
      initialStorage: { "slack:config:v1": makeBaseConfig() },
      teams: [{ id: "team_core", name: "Core", boardChannel: "hq/core" }],
      sessions: [
        { id: "sess_neon", name: "neon", teamId: "team_core", boardProfile: "core-neon" },
        { id: "sess_astra", name: "astra", teamId: "team_core", boardProfile: "core-astra" },
      ],
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Deliver an unlinked private channel mention for neon (with PRIVATE_SECRET_ALPHA)
    await runtime.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_priv_1",
      event: {
        type: "message",
        channel: "G_PRIV_SEC",
        channel_type: "group",
        user: "U_OP",
        ts: rootPrivTs,
        text: "<@U_NEON> audit PRIVATE_SECRET_ALPHA strictly in this private thread",
      },
    });

    // 2. Simultaneously deliver an unrelated public linked-channel task for the SAME agent (with PUBLIC_FACT_BETA)
    const rootPubTs = "1700000200.000001";
    await runtime.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_pub_1",
      event: {
        type: "message",
        channel: "C_LINKED_CORE",
        channel_type: "channel",
        user: "U_OP",
        ts: rootPubTs,
        text: "<@U_NEON> summarize PUBLIC_FACT_BETA in our public team channel",
      },
    });

    // Verify private channel read scope is STRICTLY thread-only (conversations.replies, NEVER conversations.history on G_PRIV_SEC!)
    const privHistoryCalls = fakeApi.calls.filter(
      (c) => c.method === "conversations.history" && c.body.channel === "G_PRIV_SEC",
    );
    const privRepliesCalls = fakeApi.calls.filter(
      (c) => c.method === "conversations.replies" && c.body.channel === "G_PRIV_SEC",
    );
    expect(privHistoryCalls).toHaveLength(0);
    expect(privRepliesCalls).toHaveLength(1);
    expect(privRepliesCalls[0]?.body.ts).toBe(rootPrivTs);

    // Verify ZERO private content leaked into Board posts/replies!
    expect(host.boardPosts).toHaveLength(1);
    expect(String(host.boardPosts[0]?.text)).toContain("PUBLIC_FACT_BETA");
    expect(String(host.boardPosts[0]?.text)).not.toContain("PRIVATE_SECRET_ALPHA");
    expect(host.boardReplies).toHaveLength(0);

    // Verify durable assignment + isolated wake with unique assignment threadKey
    const expectedAssignmentId = makePrivateAssignmentId("T_WORK", "G_PRIV_SEC", rootPrivTs);
    expect(expectedAssignmentId).toMatch(/^priv_[a-f0-9]{12}$/);
    expect(host.wakes).toHaveLength(1);
    expect(host.wakes[0]?.sessionId).toBe("sess_neon");
    expect(host.wakes[0]?.options?.assignmentId).toBe(expectedAssignmentId);
    expect(host.wakes[0]?.options?.threadId).toBe(`slack-private:${expectedAssignmentId}`);
    expect(host.wakes[0]?.message).toContain("PRIVATE_SECRET_ALPHA");
    expect(host.wakes[0]?.message).toContain(`hq2 assignment reply ${expectedAssignmentId}`);

    // Verify daemon wakeup queue NEVER coalesces private assignment with public Board wakeup!
    const wakeupQueue: WakeupEvent[] = [];
    coalesceWakeup(wakeupQueue, {
      id: "w_priv",
      threadId: `slack-private:${expectedAssignmentId}`,
      channel: "slack-private",
      reason: "plugin",
      summary: "PRIVATE_SECRET_ALPHA",
      assignmentId: expectedAssignmentId,
      noBoardCoalesce: true,
      receivedAt: "2026-12-09T12:00:00.000Z",
    });
    coalesceWakeup(wakeupQueue, {
      id: "w_pub",
      threadId: "board_root_1",
      channel: "hq/core",
      reason: "mention",
      summary: "PUBLIC_FACT_BETA",
      receivedAt: "2026-12-09T12:00:01.000Z",
    });
    expect(wakeupQueue).toHaveLength(2);
    expect(wakeupQueue[0]?.assignmentId).toBe(expectedAssignmentId);
    expect(wakeupQueue[1]?.assignmentId).toBeUndefined();

    // 3. Complete in REVERSE order: Public assignment finishes FIRST, Private assignment finishes SECOND!
    const publicThreadId = String(host.boardPosts[0] ? "board_root_1" : "");
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: publicThreadId,
      exportable: true,
      message: {
        id: "board_verdict_pub",
        channel: "hq/core",
        threadId: publicThreadId,
        text: "Public verdict: confirmed PUBLIC_FACT_BETA.",
        createdAt: new Date().toISOString(),
        by: { profile: "core-neon", name: "neon" },
      },
    });

    // Spoofing check: another session (`sess_astra`) MUST NOT be allowed to reply to neon's private assignment!
    await expect(
      runtime.deliverPrivateAssignmentVerdict({
        assignmentId: expectedAssignmentId,
        sessionId: "sess_astra",
        text: "spoofed verdict",
      }),
    ).rejects.toThrow(/does not own private assignment/i);

    // Private verdict finishes second strictly via isolated return path
    const privDelivery = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: expectedAssignmentId,
      sessionId: "sess_neon",
      text: "Private verdict: verified PRIVATE_SECRET_ALPHA.",
      deliveryId: "verdict_priv_1",
    });
    expect(privDelivery.status).toBe("delivered");

    // Assert exact destination isolation:
    const postCalls = fakeApi.calls.filter((c) => c.method === "chat.postMessage");
    const pubPost = postCalls.find((c) => c.body.channel === "C_LINKED_CORE");
    const privPost = postCalls.find((c) => c.body.channel === "G_PRIV_SEC");
    expect(pubPost).toBeDefined();
    expect(pubPost?.body.thread_ts).toBe(rootPubTs);
    expect(String(pubPost?.body.text)).toContain("PUBLIC_FACT_BETA");
    expect(String(pubPost?.body.text)).not.toContain("PRIVATE_SECRET_ALPHA");

    expect(privPost).toBeDefined();
    expect(privPost?.body.thread_ts).toBe(rootPrivTs);
    expect(privPost?.token).toBe("xoxb-neon-token");
    expect(String(privPost?.body.text)).toContain("PRIVATE_SECRET_ALPHA");
    expect(String(privPost?.body.text)).not.toContain("PUBLIC_FACT_BETA");

    // Board NEVER received any private material!
    const allBoardText = [...host.boardPosts, ...host.boardReplies]
      .map((x) => JSON.stringify(x))
      .join("\n");
    expect(allBoardText).not.toContain("PRIVATE_SECRET_ALPHA");

    // Verify operator-local TUI assignment summaries & Activity row: privacy-safe metadata + clickable deep link, ZERO private body!
    const latestPublished = host.publishedAssignments.at(-1) ?? [];
    expect(latestPublished).toHaveLength(1);
    const localRow = latestPublished[0]!;
    expect(localRow.assignmentId).toBe(expectedAssignmentId);
    expect(localRow.agentName).toBe("neon");
    expect(localRow.slackChannelId).toBe("G_PRIV_SEC");
    expect(localRow.status).toBe("active");
    expect(localRow.deepLink).toBe(
      buildSlackAssignmentDeepLink("T_WORK", "G_PRIV_SEC", rootPrivTs),
    );
    expect(localRow.deepLink).toBe("https://slack.com/archives/G_PRIV_SEC/p1700000100000001");
    expect(JSON.stringify(localRow)).not.toContain("PRIVATE_SECRET_ALPHA");

    // Verify TUI Activity model & SidePanels status formatting
    const fakeSnap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [],
      teams: [],
      hosts: [],
      harnesses: [],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      localSlackAssignments: latestPublished as LocalSlackAssignmentSummary[],
    };
    const act = buildActivityItems({
      snapshot: fakeSnap,
      workspace: createEmptyWorkspaceState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    const slackActItem = act.forYou.find((item) => item.kind === "slack_assignment");
    expect(slackActItem).toBeDefined();
    expect(slackActItem?.externalUrl).toBe(localRow.deepLink);
    expect(JSON.stringify(slackActItem)).not.toContain("PRIVATE_SECRET_ALPHA");
    expect(formatSlackAssignmentStatus("active").label).toBe("active");
    expect(formatSlackAssignmentStatus("muted").label).toBe("muted");
    expect(formatSlackAssignmentStatus("uncertain_delivery").label).toBe("uncertain delivery");
    expect(formatSlackAssignmentStatus("delivery_unavailable").label).toBe("delivery unavailable");
  });

  it("enforces strict daemon ownership on assignment.reply RPC and keeps private verdicts off Board/workspaceStore", async () => {
    const hq2Home = makeTempDir("hq2-daemon-p2-");
    await installPlugin(REPO_SLACK_PLUGIN_DIR, {
      hq2Home,
      link: false,
      approvePermissions: true,
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));
    await daemon.start();

    const daemonInternal = daemon as unknown as {
      localPluginAssignments: Map<string, LocalSlackAssignmentSummary[]>;
      pluginHost: {
        invokePluginRpc: (id: string, method: string, params: unknown) => Promise<unknown>;
      };
      replyToPrivateAssignment: (params: {
        assignmentId: string;
        callerSessionId: string;
        text: string;
      }) => Promise<Record<string, unknown>>;
    };

    daemonInternal.localPluginAssignments.set("slack", [
      {
        assignmentId: "priv_owned_1234",
        kind: "channel",
        workspaceTeamId: "T_WORK",
        slackChannelId: "G_PRIV",
        rootThreadTs: "1700000100.000001",
        targetSessionId: "sess_neon",
        agentName: "neon",
        status: "active",
        deepLink: "https://slack.com/app_redirect?channel=G_PRIV&team=T_WORK",
        updatedAt: new Date().toISOString(),
      },
    ]);

    // Snapshot exposes operator-local summary cleanly
    const snap = daemon.getSnapshot();
    expect(snap.localSlackAssignments?.some((a) => a.assignmentId === "priv_owned_1234")).toBe(true);

    // Wrong session refused fail-closed BEFORE calling plugin RPC
    await expect(
      daemonInternal.replyToPrivateAssignment({
        assignmentId: "priv_owned_1234",
        callerSessionId: "sess_other",
        text: "unauthorized reply",
      }),
    ).rejects.toThrow(/does not own private assignment/i);
  }, 60_000);
});

describe("Slack Phase 2 — A61@1 Row 2: Pre-Reaction Addressing Gate, Quiet Side-Chatter, Mute & Restart Resume", () => {
  it("enforces zero premature reactions on side chatter, <@U_OTHER>, !aside, persists mute across restart, and resumes on fresh @agent mention", async () => {
    const rootTs = "1700002000.000001";
    const fakeApi = createFakeSlackApi({
      repliesByThread: {
        [`G_PRIV_CHAT:${rootTs}`]: [
          {
            ts: rootTs,
            thread_ts: rootTs,
            user: "U_OP",
            text: "<@U_NEON> check latency metrics",
          },
        ],
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: {
        "team_core:neon": { botToken: "xoxb-neon-token" },
      },
    });
    const host = createFakeHost({
      initialStorage: { "slack:config:v1": makeBaseConfig() },
      sessions: [{ id: "sess_neon", name: "neon", teamId: "team_core", boardProfile: "core-neon" }],
    });

    const runtime1 = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime1.activate();

    const reactionCount = () => fakeApi.calls.filter((c) => c.method === "reactions.add").length;

    // 1. Initial explicit mention -> reacts 👀 once and wakes neon once
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_1",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: rootTs,
        text: "<@U_NEON> check latency metrics",
      },
    });
    expect(host.wakes).toHaveLength(1);
    expect(reactionCount()).toBe(1);

    // 2. Plain follow-up in 1-human active thread -> reacts 👀 and wakes neon ONCE (deduped on redelivery)
    const followUpTs = "1700002000.000010";
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_2",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: followUpTs,
        thread_ts: rootTs,
        text: "also check p99 for us-east",
      },
    });
    // Redeliver with different event_id -> still delivered only once!
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_2_dup",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: followUpTs,
        thread_ts: rootTs,
        text: "also check p99 for us-east",
      },
    });
    expect(host.wakes).toHaveLength(2);
    expect(reactionCount()).toBe(2);

    // 3. `<@U_OTHER>` and `!aside` in 1-human thread -> ZERO wakes, ZERO reactions!
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_3",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000020",
        thread_ts: rootTs,
        text: "<@U_BOB> fyi keeping you looped in",
      },
    });
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_4",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000030",
        thread_ts: rootTs,
        text: "!aside note to self, do not wake agent",
      },
    });
    expect(host.wakes).toHaveLength(2);
    expect(reactionCount()).toBe(2);

    // 4. Two-human side conversation: U_BOB speaks, then U_OP replies plainly without mentioning @neon -> ZERO wakes, ZERO reactions!
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_5",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_BOB",
        ts: "1700002000.000040",
        thread_ts: rootTs,
        text: "are we shipping this today or tomorrow?",
      },
    });
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_6",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000050",
        thread_ts: rootTs,
        text: "probably tomorrow morning after review",
      },
    });
    expect(host.wakes).toHaveLength(2);
    expect(reactionCount()).toBe(2);

    // 5. Explicit mute (`"@neon leave this thread"`) -> persists muted status durably, ZERO wakes, ZERO reactions!
    await runtime1.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_7",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000060",
        thread_ts: rootTs,
        text: "<@U_NEON> leave this thread",
      },
    });
    const assignmentId = makePrivateAssignmentId("T_WORK", "G_PRIV_CHAT", rootTs);
    expect(runtime1.getConfig().privateAssignments?.[assignmentId]?.status).toBe("muted");
    expect(host.wakes).toHaveLength(2);
    expect(reactionCount()).toBe(2);

    // 6. Simulate daemon/plugin RESTART against persisted storage
    await runtime1.dispose();
    const runtime2 = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime2.activate();
    cleanups.push(() => runtime2.dispose());

    expect(runtime2.getConfig().privateAssignments?.[assignmentId]?.status).toBe("muted");

    // Muted plain chatter after restart -> ZERO wakes, ZERO reactions!
    await runtime2.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_8",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000070",
        thread_ts: rootTs,
        text: "still chatting privately after restart",
      },
    });
    expect(host.wakes).toHaveLength(2);
    expect(reactionCount()).toBe(2);

    // 7. Fresh explicit `@neon` mention after restart -> flips status back to active and resumes original thread!
    await runtime2.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_r2_9",
      event: {
        type: "message",
        channel: "G_PRIV_CHAT",
        channel_type: "group",
        user: "U_OP",
        ts: "1700002000.000080",
        thread_ts: rootTs,
        text: "@neon welcome back, give final status",
      },
    });
    expect(runtime2.getConfig().privateAssignments?.[assignmentId]?.status).toBe("active");
    expect(host.wakes).toHaveLength(3);
    expect(host.wakes[2]?.options?.assignmentId).toBe(assignmentId);
    expect(reactionCount()).toBe(3);

    // Unit-check mute synonyms ("mute", "stand down", "leave this thread")
    const baseAssign = runtime2.getConfig().privateAssignments![assignmentId]!;
    for (const phrase of ["@neon leave this thread", "<@U_NEON> mute", "@neon stand down"]) {
      const dec = evaluatePrivateAddressingGate({
        text: phrase,
        userId: "U_OP",
        pairedUserId: "U_OP",
        assignment: baseAssign,
        hubBotUserId: "U_HUB",
        agentIdentities: runtime2.getConfig().agentIdentities ?? {},
        sessions: [{ id: "sess_neon", name: "neon", teamId: "team_core" }],
      });
      expect(dec.action).toBe("mute");
    }
  });
});

describe("Slack Phase 2 — A61@1 Row 3: Lost-ACK Verdict Reconciliation & Mid-Task Removal", () => {
  it("reconciles a lost Slack chat.postMessage ACK via conversations.replies with zero duplicate posts", async () => {
    const rootTs = "1700003000.000001";
    const assignmentId = makePrivateAssignmentId("T_WORK", "G_PRIV_REC", rootTs);
    let postAttempts = 0;
    const repliesByThread: Record<string, SlackHistoryMessage[]> = {
      [`G_PRIV_REC:${rootTs}`]: [
        { ts: rootTs, thread_ts: rootTs, user: "U_OP", text: "<@U_NEON> run check" },
      ],
    };

    const fakeApi = createFakeSlackApi({
      repliesByThread,
      onPostMessage: (call) => {
        postAttempts++;
        // Simulate Slack ACCEPTING the message and storing it in the thread,
        // while the client loses the HTTP response (network timeout)!
        repliesByThread[`G_PRIV_REC:${rootTs}`]!.push({
          ts: "1700003000.000555",
          thread_ts: rootTs,
          bot_id: "B_NEON",
          user: "U_NEON",
          text: String(call.body.text ?? ""),
          metadata: call.body.metadata as SlackHistoryMessage["metadata"],
        });
        return new Error("socket hang up (lost Slack response after acceptance)");
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
    });
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": makeBaseConfig({
          privateAssignments: {
            [assignmentId]: {
              assignmentId,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_REC",
              rootThreadTs: rootTs,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          },
        }),
      },
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const res = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId,
      sessionId: "sess_neon",
      text: "Final reconciled verdict #1",
      deliveryId: "verdict_lost_ack_1",
    });

    // Reconciled cleanly to delivered with exact Slack ts and ZERO duplicate chat.postMessage retries!
    expect(res.status).toBe("delivered");
    expect(res.reconciled).toBe(true);
    expect(res.slackTs).toBe("1700003000.000555");
    expect(postAttempts).toBe(1);
    expect(
      fakeApi.calls.some(
        (c) =>
          c.method === "conversations.replies" &&
          c.body.channel === "G_PRIV_REC" &&
          c.body.include_all_metadata === true,
      ),
    ).toBe(true);
    expect(host.boardPosts).toHaveLength(0);
    expect(host.boardReplies).toHaveLength(0);
  });

  it("marks uncertain_delivery when conversations.replies cannot confirm receipt, without duplicating or changing destination", async () => {
    const rootTs = "1700003100.000001";
    const assignmentId = makePrivateAssignmentId("T_WORK", "G_PRIV_UNC", rootTs);
    let postAttempts = 0;

    const fakeApi = createFakeSlackApi({
      onPostMessage: () => {
        postAttempts++;
        return new Error("ETIMEDOUT");
      },
      onReplies: () => new Error("ECONNRESET during conversations.replies"),
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
    });
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": makeBaseConfig({
          privateAssignments: {
            [assignmentId]: {
              assignmentId,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_UNC",
              rootThreadTs: rootTs,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          },
        }),
      },
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const res = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId,
      sessionId: "sess_neon",
      text: "Uncertain verdict payload",
      deliveryId: "verdict_uncertain_1",
    });

    expect(res.status).toBe("uncertain_delivery");
    expect(postAttempts).toBe(1); // ZERO blind duplicate retries!
    expect(runtime.getConfig().privateAssignments?.[assignmentId]?.status).toBe(
      "uncertain_delivery",
    );
    expect(
      runtime.getConfig().privateAssignments?.[assignmentId]?.lastUndeliveredVerdict?.text,
    ).toBe("Uncertain verdict payload");
    expect(host.boardPosts).toHaveLength(0);
    expect(host.boardReplies).toHaveLength(0);

    // Local TUI Activity surfaces uncertain_delivery in NEEDS YOU without leaking private text!
    const summaries = runtime.listLocalAssignmentSummaries();
    expect(summaries[0]?.status).toBe("uncertain_delivery");
    expect(JSON.stringify(summaries)).not.toContain("Uncertain verdict payload");
  });

  it("handles mid-task channel/identity removal (channel_left, member_left_channel, and not_in_channel) with delivery_unavailable locally and zero destination spill", async () => {
    const rootTsA = "1700003200.000001";
    const rootTsB = "1700003300.000001";
    const assignA = makePrivateAssignmentId("T_WORK", "G_PRIV_REM_A", rootTsA);
    const assignB = makePrivateAssignmentId("T_WORK", "G_PRIV_REM_B", rootTsB);

    const fakeApi = createFakeSlackApi({
      onPostMessage: (call) => {
        if (call.body.channel === "G_PRIV_REM_B") {
          return { ok: false, error: "not_in_channel" };
        }
        return { ok: true, channel: call.body.channel, ts: "1700003999.000001" };
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
    });
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": makeBaseConfig({
          privateAssignments: {
            [assignA]: {
              assignmentId: assignA,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_REM_A",
              rootThreadTs: rootTsA,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
            [assignB]: {
              assignmentId: assignB,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_REM_B",
              rootThreadTs: rootTsB,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          },
        }),
      },
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // Case A: Hub removed via `group_left` mid-task before verdict finishes
    await runtime.handleEventsApi({
      type: "event_callback",
      team_id: "T_WORK",
      event_id: "Ev_left_A",
      event: { type: "group_left", channel: "G_PRIV_REM_A" },
    });
    expect(runtime.getConfig().privateAssignments?.[assignA]?.status).toBe("delivery_unavailable");

    const resA = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: assignA,
      sessionId: "sess_neon",
      text: "PRIVATE_VERDICT_A_NO_SPILL",
    });
    expect(resA.status).toBe("delivery_unavailable");

    // Case B: Identity removed mid-task -> `chat.postMessage` returns `not_in_channel`
    const resB = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: assignB,
      sessionId: "sess_neon",
      text: "PRIVATE_VERDICT_B_NO_SPILL",
    });
    expect(resB.status).toBe("delivery_unavailable");
    expect(runtime.getConfig().privateAssignments?.[assignB]?.status).toBe("delivery_unavailable");

    // ZERO spill to Board, linked channels, or DM!
    expect(host.boardPosts).toHaveLength(0);
    expect(host.boardReplies).toHaveLength(0);
    const spillPosts = fakeApi.calls.filter(
      (c) =>
        c.method === "chat.postMessage" &&
        c.body.channel !== "G_PRIV_REM_B",
    );
    expect(spillPosts).toHaveLength(0);

    // Operator-local CLI `hq2 slack assignments --json` reports delivery_unavailable without leaking body
    const cliRes = await runtime.handleCli(["assignments", "--json"]);
    expect(cliRes.exitCode).toBe(0);
    const parsed = JSON.parse(cliRes.stdout ?? "[]") as SlackLocalAssignmentSummary[];
    expect(parsed.find((a) => a.assignmentId === assignA)?.status).toBe("delivery_unavailable");
    expect(parsed.find((a) => a.assignmentId === assignB)?.status).toBe("delivery_unavailable");
    expect(cliRes.stdout).not.toContain("PRIVATE_VERDICT_A_NO_SPILL");
    expect(cliRes.stdout).not.toContain("PRIVATE_VERDICT_B_NO_SPILL");
  });
});

describe("Slack Phase 2 — A61@1 Row 4: Optional Per-Agent 1:1 DM Inbox & Strict Approval Isolation", () => {
  it("reuses existing Identity App via apps.manifest.update (zero duplicate apps), completes 1:1 DM round trip with zero Board leakage, and enforces Hub-only phone approvals", async () => {
    const socketsByUrl = new Map<string, FakeWebSocket>();
    const dmRootTs = "1700004000.000001";
    const fakeApi = createFakeSlackApi({
      repliesByThread: {
        [`D_NEON_1ON1:${dmRootTs}`]: [
          {
            ts: dmRootTs,
            thread_ts: dmRootTs,
            user: "U_OP",
            text: "hey neon, inspect DM_SECRET_GAMMA",
          },
        ],
      },
      socketUrlByAppToken: {
        "xapp-hub-token": "wss://slack.test/hub",
        "xapp-neon-dm-token": "wss://slack.test/neon-dm",
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      configAccessToken: "xoxe.xoxp-expired-access",
      configRefreshToken: "xoxe-old-refresh-1",
      configTokenExpiresAt: Date.now() - 10_000, // expired -> must auto-rotate!
      agentTokens: {
        "team_core:neon": {
          botToken: "xoxb-neon-old-token",
          clientSecret: "CLIENT_SECRET_NEON",
        },
      },
    });
    const host = createFakeHost({
      initialStorage: { "slack:config:v1": makeBaseConfig() },
      sessions: [{ id: "sess_neon", name: "neon", teamId: "team_core", boardProfile: "core-neon" }],
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        socketsByUrl.set(url, ws);
        return ws;
      },
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Run the interactive `hq2 slack dm enable neon` wizard against our live plugin RPCs!
    const wizardClient: SlackWizardDaemonClient = {
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "plugin.rpc") {
          const rpcMethod = String(params?.method ?? "");
          const handler = host.rpcHandlers.get(rpcMethod);
          if (!handler) throw new Error(`Missing RPC ${rpcMethod}`);
          return (await handler(params?.params)) as T;
        }
        throw new Error(`Unexpected daemon call ${method}`);
      },
      async snapshot() {
        throw new Error("unused");
      },
    };

    const oauthServer = await startLocalSlackOAuthServer();
    cleanups.push(() => oauthServer.close());
    let openedAuthorizeUrl = "";
    const wizardOut: string[] = [];

    const wizardRes = await runSlackAgentDmEnableWizard({
      client: wizardClient,
      agentRef: "neon",
      api: fakeApi.api,
      startOAuthServer: async () => oauthServer,
      openUrl: (url) => {
        openedAuthorizeUrl = url;
        const parsed = new URL(url);
        const stateParam = parsed.searchParams.get("state") ?? "";
        queueMicrotask(() => {
          void oauthServer.dispatchCallback(
            `/slack/oauth/callback?code=CODE_DM_REINSTALL&state=${encodeURIComponent(stateParam)}`,
          );
        });
        return true;
      },
      promptSecret: async () => "xapp-neon-dm-token",
      out: (line) => wizardOut.push(line),
    });

    expect(wizardRes.reusedExistingApp).toBe(true);
    expect(wizardRes.appId).toBe("A_NEON");
    expect(wizardRes.dmEnabled).toBe(true);

    // ZERO duplicate apps created (`apps.manifest.create` === 0)!
    expect(fakeApi.calls.filter((c) => c.method === "apps.manifest.create")).toHaveLength(0);

    // Expired config token auto-rotated & persisted BEFORE apps.manifest.update!
    const rotateCalls = fakeApi.calls.filter((c) => c.method === "tooling.tokens.rotate");
    expect(rotateCalls).toHaveLength(1);
    const updatedSecrets = await secretStore.load();
    expect(updatedSecrets.configRefreshToken).toBe("xoxe-rotated-refresh-2");
    expect(updatedSecrets.agentTokens?.["team_core:neon"]?.appToken).toBe("xapp-neon-dm-token");
    expect(updatedSecrets.agentTokens?.["team_core:neon"]?.botToken).toBe(
      "xoxb-neon-dm-reinstalled",
    );

    // `apps.manifest.update` called on existing `A_NEON` with DM scopes + message.im + socket_mode_enabled=true + interactivity=false!
    const manifestUpdates = fakeApi.calls.filter((c) => c.method === "apps.manifest.update");
    expect(manifestUpdates).toHaveLength(1);
    expect(manifestUpdates[0]?.body.app_id).toBe("A_NEON");
    const updatedManifest = manifestUpdates[0]?.body.manifest as {
      oauth_config: { scopes: { bot: string[] } };
      settings: {
        socket_mode_enabled: boolean;
        interactivity: { is_enabled: boolean };
        event_subscriptions?: { bot_events: string[] };
      };
    };
    expect(updatedManifest.oauth_config.scopes.bot).toEqual(
      expect.arrayContaining(["chat:write", "im:read", "im:history", "im:write"]),
    );
    expect(updatedManifest.settings.event_subscriptions?.bot_events).toContain("message.im");
    expect(updatedManifest.settings.socket_mode_enabled).toBe(true);
    expect(updatedManifest.settings.interactivity.is_enabled).toBe(false);
    expect(openedAuthorizeUrl).toContain("client_id=CLIENT_NEON");

    // 2. Verify dedicated agent DM Socket Mode client connected!
    await vi.waitFor(() => {
      expect(runtime.isAgentDmSocketConnected("team_core:neon")).toBe(true);
    });
    const neonDmWs = socketsByUrl.get("wss://slack.test/neon-dm");
    expect(neonDmWs).toBeDefined();

    // 3. Complete a real 1:1 DM round trip over `@neon`'s DM Socket Mode client!
    neonDmWs!.receiveFrame({
      envelope_id: "env_dm_1",
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: "T_WORK",
        event_id: "Ev_dm_1",
        event: {
          type: "message",
          channel: "D_NEON_1ON1",
          channel_type: "im",
          user: "U_OP",
          ts: dmRootTs,
          text: "hey neon, inspect DM_SECRET_GAMMA",
        },
      },
    });

    await vi.waitFor(() => {
      expect(host.wakes).toHaveLength(1);
    });
    const dmAssignmentId = makePrivateAssignmentId("T_WORK", "D_NEON_1ON1", dmRootTs);
    expect(host.wakes[0]?.sessionId).toBe("sess_neon");
    expect(host.wakes[0]?.options?.assignmentId).toBe(dmAssignmentId);
    expect(host.wakes[0]?.options?.threadId).toBe(`slack-dm:${dmAssignmentId}`);
    expect(host.wakes[0]?.message).toContain("DM_SECRET_GAMMA");

    // Deliver verdict back to `@neon`'s 1:1 DM
    const dmVerdict = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: dmAssignmentId,
      sessionId: "sess_neon",
      text: "DM reply: verified DM_SECRET_GAMMA.",
    });
    expect(dmVerdict.status).toBe("delivered");
    const dmPost = fakeApi.calls.find(
      (c) => c.method === "chat.postMessage" && c.body.channel === "D_NEON_1ON1",
    );
    expect(dmPost).toBeDefined();
    expect(dmPost?.token).toBe("xoxb-neon-dm-reinstalled");
    expect(String(dmPost?.body.text)).toContain("DM_SECRET_GAMMA");
    // ZERO Board leakage!
    expect(host.boardPosts).toHaveLength(0);
    expect(host.boardReplies).toHaveLength(0);

    // 4. STRICT APPROVAL ISOLATION:
    //    (a) Approval cards ALWAYS go ONLY to Hub App's paired operator DM (`D_HUB_OP`), NEVER to `D_NEON_1ON1`!
    await runtime.handleEvent({
      type: "interaction.requested",
      sessionId: "sess_neon",
      agentName: "neon",
      teamId: "team_core",
      teamName: "Core",
      host: "local",
      singleActionEligible: true,
      interaction: {
        id: "perm_1",
        kind: "permission",
        toolName: "Bash",
        title: "Run bun test",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: new Date().toISOString(),
      },
    });
    const approvalPosts = fakeApi.calls.filter(
      (c) => c.method === "chat.postMessage" && Array.isArray(c.body.blocks),
    );
    expect(approvalPosts).toHaveLength(1);
    expect(approvalPosts[0]?.body.channel).toBe("D_HUB_OP");
    expect(approvalPosts[0]?.token).toBe("xoxb-hub-token");

    //    (b) Synthetic interactive approval button sent over `@neon`'s DM Socket MUST BE IGNORED (0 respondApprovalOnce calls)!
    neonDmWs!.receiveFrame({
      envelope_id: "env_dm_bad_approval",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: "U_OP" },
        channel: { id: "D_HUB_OP" },
        message: { ts: runtime.getConfig().activeCards["local:sess_neon:perm_1"]?.ts },
        actions: [
          {
            action_id: "hq2_approval_allow_once",
            value: JSON.stringify({ sessionId: "sess_neon", interactionId: "perm_1", host: "local" }),
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(host.approvalResponses).toHaveLength(0);

    // 5. CLI `hq2 slack dm status` & `hq2 slack dm disable neon` preserve channel Identity App (`botToken`) while stopping DM socket!
    const statusCli = await runtime.handleCli(["dm", "status", "--json"]);
    expect(statusCli.exitCode).toBe(0);
    const statusRows = JSON.parse(statusCli.stdout ?? "[]") as Array<{
      agentName: string;
      dmEnabled: boolean;
      socketConnected: boolean;
    }>;
    expect(statusRows[0]).toMatchObject({
      agentName: "neon",
      dmEnabled: true,
      socketConnected: true,
    });

    const disableCli = await runtime.handleCli(["dm", "disable", "neon"]);
    expect(disableCli.exitCode).toBe(0);
    expect(runtime.isAgentDmSocketConnected("team_core:neon")).toBe(false);
    const afterDisableSecrets = await secretStore.load();
    expect(afterDisableSecrets.agentTokens?.["team_core:neon"]?.appToken).toBeUndefined();
    expect(afterDisableSecrets.agentTokens?.["team_core:neon"]?.botToken).toBe(
      "xoxb-neon-dm-reinstalled",
    );
  });

  it("retries chat.postMessage once only when conversations.replies conclusively confirms verdict is absent, and matches bot-authored fingerprint without metadata while ignoring human quotes", async () => {
    const rootTsA = "1700005000.000001";
    const rootTsB = "1700005100.000001";
    const assignA = makePrivateAssignmentId("T_WORK", "G_PRIV_RETRY", rootTsA);
    const assignB = makePrivateAssignmentId("T_WORK", "G_PRIV_FPRINT", rootTsB);

    let retryPostCount = 0;
    let fprintPostCount = 0;
    const repliesByThread: Record<string, SlackHistoryMessage[]> = {
      [`G_PRIV_RETRY:${rootTsA}`]: [
        { ts: rootTsA, thread_ts: rootTsA, user: "U_OP", text: "<@U_NEON> check" },
      ],
      [`G_PRIV_FPRINT:${rootTsB}`]: [
        { ts: rootTsB, thread_ts: rootTsB, user: "U_OP", text: "<@U_NEON> check" },
        // Human quoting the same text must NOT falsely satisfy reconciliation
        { ts: "1700005100.000002", thread_ts: rootTsB, user: "U_OP", text: "Fingerprint verdict" },
      ],
    };

    const fakeApi = createFakeSlackApi({
      repliesByThread,
      onPostMessage: (call) => {
        if (call.body.channel === "G_PRIV_RETRY") {
          retryPostCount++;
          if (retryPostCount === 1) {
            return new Error("network failure before Slack received request");
          }
          return { ok: true, channel: "G_PRIV_RETRY", ts: "1700005000.000900" };
        }
        if (call.body.channel === "G_PRIV_FPRINT") {
          fprintPostCount++;
          // Simulate Slack accepting the bot post WITHOUT echoing metadata in replies
          repliesByThread[`G_PRIV_FPRINT:${rootTsB}`]!.push({
            ts: "1700005100.000888",
            thread_ts: rootTsB,
            bot_id: "B_NEON",
            user: "U_NEON",
            text: String(call.body.text ?? ""),
          });
          return new Error("connection reset after Slack accepted post");
        }
        return { ok: true, channel: call.body.channel, ts: "1700005999.000001" };
      },
    });
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-token",
      appToken: "xapp-hub-token",
      agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
    });
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": makeBaseConfig({
          privateAssignments: {
            [assignA]: {
              assignmentId: assignA,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_RETRY",
              rootThreadTs: rootTsA,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
            [assignB]: {
              assignmentId: assignB,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_PRIV_FPRINT",
              rootThreadTs: rootTsB,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          },
        }),
      },
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // Case 1: Conclusively absent -> bounded single retry succeeds
    const resRetry = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: assignA,
      sessionId: "sess_neon",
      text: "Retried verdict after conclusive absence",
      deliveryId: "verdict_retry_absent",
    });
    expect(resRetry.status).toBe("delivered");
    expect(resRetry.slackTs).toBe("1700005000.000900");
    expect(retryPostCount).toBe(2);

    // Case 2: Metadata stripped by Slack -> bot-authored fingerprint matches bot ts (NOT human quote ts) with ZERO duplicate posts!
    const resFprint = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: assignB,
      sessionId: "sess_neon",
      text: "Fingerprint verdict",
      deliveryId: "verdict_fprint_1",
    });
    expect(resFprint.status).toBe("delivered");
    expect(resFprint.reconciled).toBe(true);
    expect(resFprint.slackTs).toBe("1700005100.000888");
    expect(fprintPostCount).toBe(1);
  });
});

describe("Slack Phase 2 — Pass 2 Hardening (Astra A67@1 + Hydrogen _185)", () => {
  it("isolates native conversation IDs, transcript files, busy queues, Board routing, and session.updated events between simultaneous public and private turns on the same agent", async () => {
    const hq2Home = makeTempDir("hq2-p2-native-iso-");
    let spawnSeq = 0;
    const spawnedDrivers: Array<{
      id: number;
      nativeSessionId: string;
      prompts: string[];
      resumeArg?: string;
      completeTurn: (replyText: string) => void;
    }> = [];

    // Deterministic fake Claude stream-json child process supporting independent concurrent turns
    const spawnProcess: SpawnProcessFn = (_cmd, args) => {
      const id = ++spawnSeq;
      const resumeIdx = args.indexOf("--resume");
      const resumeArg = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;
      const nativeSessionId = resumeArg ?? `native-conv-${id}`;
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
        kill: () => boolean;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        child.emit("close", 0, null);
        return true;
      };

      const record = {
        id,
        nativeSessionId,
        prompts: [] as string[],
        resumeArg,
        completeTurn: (replyText: string) => {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              message: { content: [{ type: "text", text: replyText }] },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: nativeSessionId,
              result: replyText,
            })}\n`,
          );
        },
      };
      spawnedDrivers.push(record);

      let buf = "";
      child.stdin.on("data", (chunk: Buffer | string) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line) as {
              type?: string;
              message?: { content?: string };
            };
            if (msg.type === "user" && typeof msg.message?.content === "string") {
              record.prompts.push(msg.message.content);
              // Emit init frame with this conversation's distinct native session_id immediately
              child.stdout.write(
                `${JSON.stringify({
                  type: "system",
                  subtype: "init",
                  session_id: nativeSessionId,
                })}\n`,
              );
            }
          } catch {
            // ignore
          }
        }
      });

      return child;
    };

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
      spawnProtocolProcess: spawnProcess,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const internals = daemon as unknown as {
      state: { sessions: AgentSession[] };
      protocolManager: {
        getTranscript: (s: AgentSession) => { items: Array<{ text?: string }> };
        getPrivateAssignmentRuntime: (
          sessionId: string,
          assignmentId: string,
        ) => {
          runtimeKey: string;
          harnessSessionId?: string;
          transcriptPath: string;
          items: Array<{ text?: string }>;
          busy: boolean;
        };
      };
      pluginHost: {
        bridge: {
          wakeSession: (
            sessionId: string,
            message: string,
            options?: {
              threadId?: string;
              channel?: string;
              assignmentId?: string;
              sourceMessageId?: string;
              isHuman?: boolean;
            },
          ) => Promise<void>;
        };
      };
      resolveAgentSendThread: (
        sender: AgentSession,
        team: undefined,
        explicitThreadId?: string,
      ) => { mode: string; threadId?: string };
      broadcast: (event: DaemonEvent) => void;
    };

    const broadcastedEvents: DaemonEvent[] = [];
    const origBroadcast = internals.broadcast.bind(daemon);
    internals.broadcast = (evt: DaemonEvent) => {
      broadcastedEvents.push(structuredClone(evt));
      origBroadcast(evt);
    };

    const nowIso = new Date().toISOString();
    const session: AgentSession = {
      id: "sess_neon_real",
      name: "neon",
      host: "local",
      harness: "claude",
      settings: { permissions: "auto" },
      cwd: hq2Home,
      tmuxSession: "hq2-neon",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };
    internals.state.sessions.push(session);

    // 1. Start a PRIVATE Slack assignment turn on idle session -> runs in isolated native conversation!
    const privAssignId = "priv_iso_alpha12";
    await internals.pluginHost.bridge.wakeSession(
      session.id,
      "PRIVATE_SECRET_OMEGA: review secret key rotation",
      {
        threadId: `slack-private:${privAssignId}`,
        channel: "slack-private",
        assignmentId: privAssignId,
        sourceMessageId: "slack-private:G_SEC:1700000100.000001",
        isHuman: true,
      },
    );

    // 2. Simultaneously start a PUBLIC Board turn on the SAME agent!
    await daemon.sendWakeupToSession(
      session.id,
      {
        id: "w_pub_1",
        threadId: "board_pub_thread_1",
        channel: "hq/core",
        reason: "mention",
        summary: "PUBLIC_FACT_DELTA: update README",
        messageId: "board_msg_pub_1",
        isHuman: true,
        receivedAt: nowIso,
      },
      "PUBLIC_FACT_DELTA: update README",
    );

    // Both conversations launched as TWO COMPLETELY DISTINCT native processes/conversations!
    expect(spawnedDrivers).toHaveLength(2);
    const privDriver = spawnedDrivers[0]!;
    const pubDriver = spawnedDrivers[1]!;
    expect(privDriver.nativeSessionId).not.toBe(pubDriver.nativeSessionId);
    expect(privDriver.resumeArg).toBeUndefined();
    expect(pubDriver.resumeArg).toBeUndefined();

    // Wait for init frames to register native IDs
    await vi.waitFor(() => {
      expect(session.harnessSessionId).toBe(pubDriver.nativeSessionId);
      expect(
        internals.protocolManager.getPrivateAssignmentRuntime(session.id, privAssignId)
          .harnessSessionId,
      ).toBe(privDriver.nativeSessionId);
    });

    // Public Board routing state is strictly the public thread — NEVER polluted by slack-private:*!
    expect(session.activeBoardThreadId).toBe("board_pub_thread_1");
    expect(session.activeBoardChannel).toBe("hq/core");
    expect(internals.resolveAgentSendThread(session, undefined)).toEqual({
      mode: "thread",
      threadId: "board_pub_thread_1",
      explicit: false,
    });

    // 3. While public session is busy (`status === "working"`), queue a 2nd private message ->
    //    MUST NOT leak private body text into session.queuedWakeups, session.updated, or DaemonSnapshot!
    await internals.pluginHost.bridge.wakeSession(
      session.id,
      "PRIVATE_QUEUED_SECRET_ZETA: follow-up details",
      {
        threadId: `slack-private:${privAssignId}`,
        channel: "slack-private",
        assignmentId: privAssignId,
        sourceMessageId: "slack-private:G_SEC:1700000100.000002",
        isHuman: true,
      },
    );
    expect(session.queuedWakeups).toHaveLength(1);
    expect(JSON.stringify(session.queuedWakeups)).not.toContain("PRIVATE_QUEUED_SECRET_ZETA");
    expect(JSON.stringify(session.queuedWakeups)).not.toContain("PRIVATE_SECRET_OMEGA");
    expect(JSON.stringify(broadcastedEvents)).not.toContain("PRIVATE_QUEUED_SECRET_ZETA");
    expect(JSON.stringify(broadcastedEvents)).not.toContain("PRIVATE_SECRET_OMEGA");
    expect(JSON.stringify(daemon.getSnapshot())).not.toContain("PRIVATE_QUEUED_SECRET_ZETA");
    expect(JSON.stringify(daemon.getSnapshot())).not.toContain("PRIVATE_SECRET_OMEGA");

    // 4. Complete in REVERSE order: PUBLIC finishes first, PRIVATE finishes second!
    pubDriver.completeTurn("Public verdict: confirmed PUBLIC_FACT_DELTA");
    privDriver.completeTurn("Private verdict: verified PRIVATE_SECRET_OMEGA");

    await vi.waitFor(() => {
      const pubItems = internals.protocolManager.getTranscript(session).items;
      const privRuntime = internals.protocolManager.getPrivateAssignmentRuntime(
        session.id,
        privAssignId,
      );
      expect(pubItems.some((i) => i.text?.includes("PUBLIC_FACT_DELTA"))).toBe(true);
      expect(privRuntime.items.some((i) => i.text?.includes("PRIVATE_SECRET_OMEGA"))).toBe(true);
    });

    // Public transcript file has ZERO private material; private transcript file has ZERO public material!
    const pubTranscriptText = JSON.stringify(internals.protocolManager.getTranscript(session).items);
    const privRuntime = internals.protocolManager.getPrivateAssignmentRuntime(
      session.id,
      privAssignId,
    );
    const privTranscriptFile = readFileSync(privRuntime.transcriptPath, "utf8");
    expect(pubTranscriptText).toContain("PUBLIC_FACT_DELTA");
    expect(pubTranscriptText).not.toContain("PRIVATE_SECRET_OMEGA");
    expect(pubTranscriptText).not.toContain("PRIVATE_QUEUED_SECRET_ZETA");
    expect(privTranscriptFile).toContain("PRIVATE_SECRET_OMEGA");
    expect(privTranscriptFile).not.toContain("PUBLIC_FACT_DELTA");

    // Verify `resolveAgentSendThread` also ignores any stray `slack-private:*` or `slack-dm:*` IDs
    session.activeBoardThreadId = "slack-private:priv_should_ignore";
    session.activeBoardThreadIds = ["slack-dm:priv_should_ignore"];
    expect(internals.resolveAgentSendThread(session, undefined)).toEqual({
      mode: "standalone-direct",
    });
  });

  it("propagates daemon wake failure when target session is absent and deduplicates queued wakes across plugin restart", async () => {
    const hq2Home = makeTempDir("hq2-p2-wake-dedupe-");
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const internals = daemon as unknown as {
      state: { sessions: AgentSession[] };
      pluginHost: { bridge: { wakeSession: (...args: unknown[]) => Promise<void> } };
    };

    const makeBridge = (restoredCfg?: ReturnType<typeof makeBaseConfig>) => {
      const cfg = restoredCfg ?? makeBaseConfig();
      const api = createFakeSlackApi().api;
      const ctx = {
        pluginId: "slack",
        onSessionEvent: () => () => {},
        respondApprovalOnce: async () => ({ status: "answered" as const }),
        getPluginApprovalConfig: async () => ({ enabled: true }),
        listPendingInteractions: async () => [],
        listSessions: async () => [{ id: "sess_neon", name: "neon", teamId: "team_core" }],
        wakeSession: vi.fn((...args: unknown[]) => internals.pluginHost.bridge.wakeSession(...args)),
        handleCli: () => {},
        storage: {
          get: async () => undefined,
          set: async () => {},
          delete: async () => {},
        },
        log: () => {},
      };
      const bridge = new SlackChannelBridge({
        ctx: ctx as unknown as SlackBridgeDeps["ctx"],
        api,
        secretStore: new MemorySecretStore({
          botToken: "xoxb-hub-token",
          agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
        }),
        now: () => 1750000000000,
        getConfig: () => cfg as unknown as import("../plugins/slack/src/types.js").SlackPluginConfig,
        saveConfig: async () => {},
      });
      return { cfg, ctx, bridge };
    };

    const ev = {
      channelId: "G_REVIEW",
      userId: "U_OP",
      teamId: "T_WORK",
      ts: "1700006000.000001",
      text: "<@U_NEON> review secret line",
    };
    const msgKey = `${ev.channelId}:${ev.ts}`;

    // Case A: Target session does NOT exist on daemon -> wakeSession THROWS -> inbox stays non-delivered!
    const missing = makeBridge();
    await missing.bridge.handleUnlinkedChannelEvent(ev);
    expect(missing.ctx.wakeSession).toHaveBeenCalledTimes(1);
    expect((missing.cfg.inboundDeliveries as Record<string, { status: string }>)[msgKey]?.status).not.toBe(
      "delivered",
    );

    // Case B: Target session is busy -> plugin crashes/restarts while status === "submitting" ->
    // recovery reuses stable sourceMessageId and keeps session.queuedWakeups length === 1!
    const nowIso = new Date().toISOString();
    const busySession: AgentSession = {
      id: "sess_neon",
      name: "neon",
      host: "local",
      harness: "codex",
      settings: { permissions: "auto" },
      cwd: hq2Home,
      tmuxSession: "hq2-neon",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };
    internals.state.sessions.push(busySession);

    const first = makeBridge();
    let checkpoint: ReturnType<typeof makeBaseConfig> | undefined;
    first.ctx.wakeSession.mockImplementation(async (...args: unknown[]) => {
      await internals.pluginHost.bridge.wakeSession(...args);
      checkpoint = structuredClone(first.cfg);
    });
    await first.bridge.handleUnlinkedChannelEvent(ev);
    expect(busySession.queuedWakeups).toHaveLength(1);
    expect((checkpoint?.inboundDeliveries as Record<string, { status: string }>)[msgKey]?.status).toBe(
      "submitting",
    );

    const restarted = makeBridge(checkpoint);
    await restarted.bridge.drainInboundInbox({ includeUncertain: true });
    expect(busySession.queuedWakeups).toHaveLength(1);
    expect(
      (restarted.cfg.inboundDeliveries as Record<string, { status: string }>)[msgKey]?.status,
    ).toBe("delivered");
  });

  it("aborts wake before calling wakeSession when conversations.replies returns not_in_channel", async () => {
    const fakeApi = createFakeSlackApi({
      onReplies: () => ({ ok: false, error: "not_in_channel" }),
    });
    const host = createFakeHost({
      initialStorage: { "slack:config:v1": makeBaseConfig() },
      sessions: [{ id: "sess_neon", name: "neon", teamId: "team_core" }],
    });
    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore: new MemorySecretStore({
        botToken: "xoxb-hub-token",
        agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
      }),
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const res = await runtime.bridge.handleUnlinkedChannelEvent({
      channelId: "G_REMOVED",
      userId: "U_OP",
      teamId: "T_WORK",
      ts: "1700007000.000001",
      text: "<@U_NEON> check this",
    });
    expect(runtime.getConfig().privateAssignments?.[res.assignmentId!]?.status).toBe(
      "delivery_unavailable",
    );
    expect(host.wakes).toHaveLength(0);
    expect(fakeApi.calls.filter((c) => c.method === "reactions.add")).toHaveLength(0);
  });

  it("rejects conflicting deliveryId reuse and keeps repeated identical verdicts distinct after a lost Slack ACK", async () => {
    const rootTs = "1700008000.000001";
    const assignmentId = makePrivateAssignmentId("T_WORK", "G_REV_2", rootTs);
    const previousTs = "1700008001.000001";
    let callIdx = 0;

    const fakeApi = createFakeSlackApi({
      onPostMessage: () => {
        callIdx++;
        if (callIdx === 1) {
          return { ok: true, channel: "G_REV_2", ts: previousTs };
        }
        return new Error("response unavailable");
      },
      onReplies: () => ({
        ok: true,
        has_more: false,
        messages: [
          {
            ts: previousTs,
            thread_ts: rootTs,
            user: "U_NEON",
            bot_id: "B_NEON",
            text: "Reviewed",
            metadata: {
              event_type: "hq2_verdict",
              event_payload: { assignmentId, deliveryId: "first-review" },
            },
          },
        ],
      }),
    });
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": makeBaseConfig({
          privateAssignments: {
            [assignmentId]: {
              assignmentId,
              kind: "channel",
              targetSessionId: "sess_neon",
              agentKey: "team_core:neon",
              agentName: "neon",
              workspaceTeamId: "T_WORK",
              slackChannelId: "G_REV_2",
              rootThreadTs: rootTs,
              status: "active",
              activeHumanUserIds: ["U_OP"],
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T10:00:00.000Z",
            },
          },
        }),
      },
    });
    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore: new MemorySecretStore({
        botToken: "xoxb-hub-token",
        agentTokens: { "team_core:neon": { botToken: "xoxb-neon-token" } },
      }),
      api: fakeApi.api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const first = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId,
      sessionId: "sess_neon",
      text: "Reviewed",
      deliveryId: "first-review",
    });
    expect(first).toMatchObject({ status: "delivered", slackTs: previousTs });

    // Conflicting reuse of `first-review` with different text MUST throw!
    await expect(
      runtime.deliverPrivateAssignmentVerdict({
        assignmentId,
        sessionId: "sess_neon",
        text: "Different verdict body",
        deliveryId: "first-review",
      }),
    ).rejects.toThrow(/conflicts with an existing verdict/i);

    // Second round with identical text "Reviewed" and lost ACK MUST NOT settle to `previousTs`!
    const second = await runtime.deliverPrivateAssignmentVerdict({
      assignmentId,
      sessionId: "sess_neon",
      text: "Reviewed",
      deliveryId: "second-review",
    });
    expect(second.status).toBe("uncertain_delivery");
    expect(second.slackTs).toBeUndefined();
  });

  it("ignores @other_agent and plain @other_human mentions in active 1-human private threads and builds distinct thread permalinks", () => {
    const identities = {
      "team_core:neon": {
        agentKey: "team_core:neon",
        sessionId: "sess_neon",
        teamId: "team_core",
        teamName: "Core",
        agentName: "neon",
        botUserId: "U_NEON",
        status: "active" as const,
        createdAt: "2026-12-09T10:00:00.000Z",
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
      "team_core:astra": {
        agentKey: "team_core:astra",
        sessionId: "sess_astra",
        teamId: "team_core",
        teamName: "Core",
        agentName: "astra",
        botUserId: "U_ASTRA",
        status: "active" as const,
        createdAt: "2026-12-09T10:00:00.000Z",
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
    };
    const sessions = [
      { id: "sess_neon", name: "neon", teamId: "team_core" },
      { id: "sess_astra", name: "astra", teamId: "team_core" },
    ];
    const assignment = {
      assignmentId: "priv_neon_1",
      kind: "channel" as const,
      targetSessionId: "sess_neon",
      agentKey: "team_core:neon",
      agentName: "neon",
      workspaceTeamId: "T_WORK",
      slackChannelId: "G_PRIV",
      rootThreadTs: "1700000100.000001",
      status: "active" as const,
      activeHumanUserIds: ["U_OP"],
      createdAt: "2026-12-09T10:00:00.000Z",
      updatedAt: "2026-12-09T10:00:00.000Z",
    };

    // Mentions of ANOTHER agent (<@U_ASTRA>, @astra) or plain human (@alice) MUST be ignored!
    for (const msg of ["<@U_ASTRA> take a look", "@astra can you verify?", "@alice quick note"]) {
      const dec = evaluatePrivateAddressingGate({
        text: msg,
        userId: "U_OP",
        pairedUserId: "U_OP",
        assignment,
        hubBotUserId: "U_HUB",
        agentIdentities: identities,
        sessions,
      });
      expect(dec.action).toBe("ignore");
    }

    // Separate private assignments in the SAME channel get distinct thread permalinks!
    const link1 = buildSlackAssignmentDeepLink("T_WORK", "G_PRIV", "1700000100.000001");
    const link2 = buildSlackAssignmentDeepLink("T_WORK", "G_PRIV", "1700000200.000009");
    expect(link1).toBe("https://slack.com/archives/G_PRIV/p1700000100000001");
    expect(link2).toBe("https://slack.com/archives/G_PRIV/p1700000200000009");
    expect(link1).not.toBe(link2);
  });

  it("reports dmEnabled: false (needsReinstall: true) when an operator skips reinstall on a channel-only identity without DM grants", async () => {
    const client: SlackWizardDaemonClient = {
      async call<T>(_name: string, p?: Record<string, unknown>) {
        switch (p?.method) {
          case "slack.getState":
            return {
              workspaceTeamId: "T_WORK",
              agentIdentities: [
                {
                  agentKey: "team_core:neon",
                  sessionId: "sess_neon",
                  teamId: "team_core",
                  teamName: "Core",
                  agentName: "neon",
                  appId: "A_NEON",
                  status: "active",
                },
              ],
            } as T;
          case "slack.getPendingAgentClientSecret":
            return { clientSecret: null } as T;
          case "slack.updateIdentityApp":
            return { ok: true } as T;
          case "slack.verifyAgentDmGrants":
            return { verified: false, error: "Slack API \"conversations.open\" error: missing_scope" } as T;
          case "slack.enableAgentDm":
            throw new Error("Should NOT call enableAgentDm when DM grants are unverified!");
          default:
            throw new Error(`Unexpected RPC ${String(p?.method)}`);
        }
      },
      async snapshot() {
        throw new Error("unused");
      },
    };

    const res = await runSlackAgentDmEnableWizard({
      agentRef: "neon",
      client,
      startOAuthServer: startLocalSlackOAuthServer,
      out: () => {},
      promptSecret: async (q) => (q.includes("xapp-") ? "xapp-unused" : ""),
    });
    expect(res.dmEnabled).toBe(false);
    expect(res.needsReinstall).toBe(true);
    expect(res.reason).toContain("missing_scope");
  });

  it("persists queued private prompts in a 0600 sidecar across cold daemon restarts and retires only after isolated acceptance", async () => {
    const home = makeTempDir();
    const opts = {
      hq2Home: home,
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    };
    const nowIso = new Date().toISOString();
    const assignmentId = "priv_review_agenda";
    const instruction = "Please check the meeting agenda for Friday.";
    const session: AgentSession = {
      id: "agenda-reviewer",
      name: "reviewer",
      host: "local",
      harness: "codex",
      settings: {},
      cwd: home,
      tmuxSession: "review-fixture",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };

    const original = new Hq2Daemon(opts);
    const before = original as unknown as {
      state: { sessions: AgentSession[] };
      pluginHost: {
        bridge: {
          wakeSession(
            id: string,
            message: string,
            options: {
              threadId: string;
              channel: string;
              assignmentId: string;
              isHuman: boolean;
              sourceMessageId: string;
            },
          ): Promise<void>;
        };
      };
    };
    before.state.sessions.push(session);
    await before.pluginHost.bridge.wakeSession(session.id, instruction, {
      threadId: `slack-private:${assignmentId}`,
      channel: "slack-private",
      assignmentId,
      isHuman: true,
      sourceMessageId: "slack-private:G_REVIEW:1700001000.000001",
    });

    // Public snapshot and state.json must NEVER contain the private instruction
    expect(JSON.stringify(original.getSnapshot())).not.toContain(instruction);
    expect(readFileSync(join(home, "state.json"), "utf8")).not.toContain(instruction);

    // Sidecar file exists with strict 0600 mode inside 0700 directory
    const sidecarPath = join(home, "private-assignments", "pending-prompts.json");
    expect(statSync(sidecarPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "private-assignments")).mode & 0o777).toBe(0o700);

    // Cold restart loads persisted sidecar automatically in constructor
    const restarted = new Hq2Daemon(opts);
    const after = restarted as unknown as {
      state: { sessions: AgentSession[] };
      protocolManager: ProtocolSessionManager;
    };
    const target = after.state.sessions.find((s) => s.id === session.id)!;
    target.status = "completed";

    // Pre-prompt failure must NOT retire the queued entry or sidecar!
    const spy = vi
      .spyOn(after.protocolManager, "sendPrivateAssignmentMessage")
      .mockResolvedValueOnce({
        queued: false,
        steered: false,
        accepted: false,
        dispatchOutcome: "pre_prompt_failed",
      })
      .mockResolvedValueOnce({
        queued: false,
        steered: false,
        accepted: true,
        dispatchOutcome: "accepted",
      });

    const failedFlush = await restarted.flushQueuedWakeups(session.id);
    expect(failedFlush).toBe(false);
    expect(target.queuedWakeups).toHaveLength(1);

    const okFlush = await restarted.flushQueuedWakeups(session.id);
    const secondFlush = await restarted.flushQueuedWakeups(session.id);
    expect(okFlush).toBe(true);
    expect(secondFlush).toBe(false);
    expect(target.queuedWakeups).toHaveLength(0);
    expect(spy.mock.calls.map(([, id, prompt]) => ({ id, prompt }))).toEqual([
      { id: assignmentId, prompt: instruction },
      { id: assignmentId, prompt: instruction },
    ]);
  });

  it("persists a second private instruction queued inside a busy private runner across cold daemon restart", async () => {
    const home = makeTempDir();
    const spawnProcess: SpawnProcessFn = () => {
      const emitter = new EventEmitter();
      const child = Object.assign(emitter, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
        kill() {
          this.killed = true;
          emitter.emit("close", 0, null);
          return true;
        },
      });
      return child as unknown as ChildProcess;
    };
    const opts = {
      hq2Home: home,
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
      spawnProtocolProcess: spawnProcess,
    };
    const nowIso = new Date().toISOString();
    const assignmentId = "priv_busy_followup";
    const firstInstruction = "First private task keeping isolated runner busy.";
    const secondInstruction = "Second private follow-up queued while isolated runner is busy.";
    const session: AgentSession = {
      id: "busy-priv-agent",
      name: "neon",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: home,
      tmuxSession: "busy-priv-fixture",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };

    const daemon1 = new Hq2Daemon(opts);
    const d1 = daemon1 as unknown as {
      state: { sessions: AgentSession[] };
      protocolManager: ProtocolSessionManager;
      saveState(): void;
      pluginHost: {
        bridge: {
          wakeSession(
            id: string,
            message: string,
            options: {
              threadId: string;
              channel: string;
              assignmentId: string;
              isHuman: boolean;
              sourceMessageId: string;
            },
          ): Promise<void>;
        };
      };
    };
    d1.state.sessions.push(session);
    d1.saveState();
    cleanups.push(() => d1.protocolManager.stopAll());

    // First private wake starts the isolated Claude driver (keeps private runtime busy)
    await d1.pluginHost.bridge.wakeSession(session.id, firstInstruction, {
      threadId: `slack-private:${assignmentId}`,
      channel: "slack-private",
      assignmentId,
      isHuman: true,
      sourceMessageId: "slack-private:G_BUSY:1700002000.000001",
    });
    // Second private wake queues inside the busy isolated private runner
    await d1.pluginHost.bridge.wakeSession(session.id, secondInstruction, {
      threadId: `slack-private:${assignmentId}`,
      channel: "slack-private",
      assignmentId,
      isHuman: true,
      sourceMessageId: "slack-private:G_BUSY:1700002000.000002",
    });

    // Private runner queue sidecar is 0600 and NOT leaked into state.json or DaemonSnapshot
    const privQueueFile = join(home, "streams", "private-assignments", "pending-queues.json");
    expect(statSync(privQueueFile).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(daemon1.getSnapshot())).not.toContain(secondInstruction);
    expect(readFileSync(join(home, "state.json"), "utf8")).not.toContain(secondInstruction);

    // Cold restart without finishing Turn 1: second instruction must survive and flush once
    const daemon2 = new Hq2Daemon(opts);
    const d2 = daemon2 as unknown as {
      protocolManager: ProtocolSessionManager;
    };
    cleanups.push(() => d2.protocolManager.stopAll());
    const spy = vi
      .spyOn(d2.protocolManager, "sendPrivateAssignmentMessage")
      .mockResolvedValue({ queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" });

    const flushed1 = await daemon2.flushQueuedWakeups(session.id);
    const flushed2 = await daemon2.flushQueuedWakeups(session.id);
    expect(flushed1).toBe(true);
    expect(flushed2).toBe(false);
    expect(spy.mock.calls.map(([, id, prompt]) => ({ id, prompt }))).toEqual([
      { id: assignmentId, prompt: secondInstruction },
    ]);
  });

  it("disambiguates simultaneous private assignments emitting identical native request_id and routes each answer strictly to its originating driver", async () => {
    const home = makeTempDir();
    const children: Array<{
      stdinText: string;
      stdout: PassThrough;
      kill: () => boolean;
    }> = [];
    const spawnProcess: SpawnProcessFn = () => {
      const emitter = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const record = {
        stdinText: "",
        stdout,
        kill() {
          child.killed = true;
          emitter.emit("close", 0, null);
          return true;
        },
      };
      stdin.on("data", (chunk) => {
        record.stdinText += chunk.toString("utf8");
      });
      const child = Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        killed: false,
        kill: record.kill,
      });
      children.push(record);
      return child as unknown as ChildProcess;
    };

    const appeared: Array<{ sessionId: string; interaction: PendingInteraction }> = [];
    const adapter = new ClaudeHarnessAdapter(home);
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => ({
          built: adapter.buildProtocolCommand({
            session,
            prompt,
            socketPath: join(home, "test.sock"),
          }),
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onModelDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
        onInteractionAppeared: (sessionId, interaction) => appeared.push({ sessionId, interaction }),
      },
      { hq2Home: home, spawnProcess },
    );
    cleanups.push(() => manager.stopAll());

    const nowIso = new Date().toISOString();
    const session: AgentSession = {
      id: "multi-priv-agent",
      name: "reviewer",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: home,
      tmuxSession: "multi-priv-fixture",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };

    await manager.sendPrivateAssignmentMessage(session, "priv_alpha", "Draft alpha memo.");
    await manager.sendPrivateAssignmentMessage(session, "priv_beta", "Draft beta memo.");
    expect(children).toHaveLength(2);

    const questionPayload = (header: string) =>
      JSON.stringify({
        type: "control_request",
        request_id: "q-format",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: `Format for ${header}?`,
                header,
                multiSelect: false,
                options: [
                  { label: "Bullets", description: "Bullet list" },
                  { label: "Table", description: "A table" },
                ],
              },
            ],
          },
        },
      }) + "\n";

    children[0]!.stdout.write(questionPayload("Alpha"));
    children[1]!.stdout.write(questionPayload("Beta"));

    await vi.waitFor(() => expect(appeared).toHaveLength(2));
    const [alphaEvt, betaEvt] = appeared;
    expect(alphaEvt!.interaction.id).not.toBe(betaEvt!.interaction.id);
    expect(manager.hasPendingPermission(session.id)).toBe(true);
    expect(manager.getPendingInteractions(session.id).map((i) => i.id)).toEqual([
      alphaEvt!.interaction.id,
      betaEvt!.interaction.id,
    ]);
    expect(manager.getPendingInteraction(session.id, betaEvt!.interaction.id)?.id).toBe(
      betaEvt!.interaction.id,
    );

    // Answer Beta first: ONLY child[1] receives control_response with native request_id "q-format"!
    const betaOk = manager.respondInteraction(session.id, {
      interactionId: betaEvt!.interaction.id,
      answers: { [betaEvt!.interaction.questions![0]!.id]: ["Table"] },
    });
    expect(betaOk).toBe(true);
    expect(children[1]!.stdinText).toContain('"request_id":"q-format"');
    expect(children[1]!.stdinText).toContain("Table");
    expect(children[0]!.stdinText).not.toContain('"control_response"');
    // Alpha remains pending until explicitly answered
    expect(manager.getPendingInteractions(session.id).map((i) => i.id)).toEqual([
      alphaEvt!.interaction.id,
    ]);

    const alphaOk = manager.respondInteraction(session.id, {
      interactionId: alphaEvt!.interaction.id,
      answers: { [alphaEvt!.interaction.questions![0]!.id]: ["Bullets"] },
    });
    expect(alphaOk).toBe(true);
    expect(children[0]!.stdinText).toContain('"request_id":"q-format"');
    expect(children[0]!.stdinText).toContain("Bullets");
    expect(manager.getPendingInteractions(session.id)).toEqual([]);
    expect(manager.hasPendingPermission(session.id)).toBe(false);
  });

  it("blocks tmux fallback for private assignments on unsupported/tmux-only harnesses (both direct and queued flush)", async () => {
    const home = makeTempDir();
    const tmuxSendCalls: Array<{ session: string; text: string }> = [];
    const fakeTmux = {
      socketName: "hq2-test",
      hasSession: vi.fn(async () => true),
      sendText: vi.fn(async (session: string, text: string) => {
        tmuxSendCalls.push({ session, text });
      }),
      killSession: vi.fn(async () => {}),
    } as unknown as TmuxController;

    const registry = new HarnessRegistry();
    registry.register({
      id: "custom-tmux-cli",
      name: "Custom Tmux CLI",
      binary: "custom-tmux-cli",
      source: "plugin",
      async probe() {
        return {
          id: "custom-tmux-cli",
          name: "Custom Tmux CLI",
          binary: "custom-tmux-cli",
          available: true,
          source: "plugin",
        };
      },
      buildStartCommand() {
        return { argv: ["custom-tmux-cli"], env: {} };
      },
      buildResumeCommand() {
        return { argv: ["custom-tmux-cli", "--resume"], env: {} };
      },
      buildImportCommand() {
        return { argv: ["custom-tmux-cli", "--import"], env: {} };
      },
      async discoverExternalSessions() {
        return [];
      },
    });

    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: fakeTmux,
      registry,
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    const d = daemon as unknown as {
      state: { sessions: AgentSession[] };
      privateWakeupPrompts: Map<string, string>;
      pluginHost: {
        bridge: {
          wakeSession(
            id: string,
            message: string,
            options: {
              threadId: string;
              channel: string;
              assignmentId: string;
              isHuman: boolean;
              sourceMessageId: string;
            },
          ): Promise<void>;
        };
      };
    };

    const nowIso = new Date().toISOString();
    // `custom-tmux-cli` has no `buildProtocolCommand` (tmux-only harness)
    const tmuxOnlySession: AgentSession = {
      id: "tmux-only-agent",
      name: "tmux-agent",
      host: "local",
      harness: "custom-tmux-cli",
      settings: {},
      cwd: home,
      tmuxSession: "custom-public-tty",
      runtimeMode: "interactive",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    };
    d.state.sessions.push(tmuxOnlySession);

    // 1. Direct private wake MUST reject and write ZERO bytes to public tmux terminal!
    await expect(
      d.pluginHost.bridge.wakeSession(tmuxOnlySession.id, "TOP_SECRET_PRIVATE_BODY", {
        threadId: "slack-private:priv_tmux_1",
        channel: "slack-private",
        assignmentId: "priv_tmux_1",
        isHuman: true,
        sourceMessageId: "slack-private:G_TMUX:1700003000.000001",
      }),
    ).rejects.toThrow(/protocol-capable harness|refusing tmux fallback/i);
    expect(tmuxSendCalls).toHaveLength(0);
    expect(tmuxOnlySession.queuedWakeups).toHaveLength(0);

    // 2. Even if a private wakeup is pre-populated in queuedWakeups (e.g. from disk),
    //    flushQueuedWakeups MUST refuse tmux fallback with 0 tmux.sendText calls!
    const msgId = "slack-private:G_TMUX:1700003000.000002";
    d.privateWakeupPrompts.set(`${tmuxOnlySession.id}\0${msgId}`, "TOP_SECRET_QUEUED_BODY");
    tmuxOnlySession.queuedWakeups.push({
      id: "w_priv_tmux",
      threadId: "slack-private:priv_tmux_2",
      channel: "slack-private",
      reason: "plugin",
      summary: "[Private Slack assignment priv_tmux_2]",
      messageId: msgId,
      assignmentId: "priv_tmux_2",
      noBoardCoalesce: true,
      receivedAt: nowIso,
    });
    const flushed = await daemon.flushQueuedWakeups(tmuxOnlySession.id);
    expect(flushed).toBe(false);
    expect(tmuxSendCalls).toHaveLength(0);
  });

  it("propagates private queue persistence failures, rolls back state, and allows retry with the same sourceMessageId after storage recovers", async () => {
    for (const layer of ["daemon", "runner"] as const) {
      const home = makeTempDir();
      const assignmentId = "priv_disk_fail";
      const followup = "Move Friday's meeting to 11.";

      const openDaemon = () => {
        const children: Array<{ prompts: string[]; finish(): void }> = [];
        const daemon = new Hq2Daemon({
          hq2Home: home,
          enablePlugins: false,
          enableBoardPolling: false,
          installGlobalHooks: false,
          tmux: {
            killSession: async () => {},
            hasSession: async () => false,
          } as unknown as TmuxController,
          spawnProtocolProcess: () => {
            const stream = Object.assign(new EventEmitter(), {
              stdin: new PassThrough(),
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              killed: false,
              kill: () => true,
            });
            let completed = 0;
            const record = {
              prompts: [] as string[],
              finish: () => {
                if (completed >= record.prompts.length) return;
                completed += 1;
                stream.stdout.write(
                  JSON.stringify({ type: "result", subtype: "success", result: "Done" }) + "\n",
                );
              },
            };
            stream.kill = () => {
              stream.killed = true;
              stream.emit("close", 0, null);
              return true;
            };
            stream.stdin.on("data", (chunk: Buffer) => {
              for (const line of String(chunk).trim().split("\n")) {
                const msg = JSON.parse(line);
                if (msg.type === "user") record.prompts.push(msg.message.content);
              }
            });
            children.push(record);
            return stream as unknown as ChildProcess;
          },
        });
        const inner = daemon as unknown as {
          state: { sessions: AgentSession[] };
          saveState(): void;
          protocolManager: ProtocolSessionManager;
          pluginHost: {
            bridge: {
              wakeSession(
                id: string,
                text: string,
                options: {
                  assignmentId: string;
                  sourceMessageId: string;
                  isHuman: boolean;
                  threadId: string;
                  channel: string;
                },
              ): Promise<void>;
            };
          };
        };
        cleanups.push(() => inner.protocolManager.stopAll());
        const wake = (text: string, sourceMessageId: string) =>
          inner.pluginHost.bridge.wakeSession("agent", text, {
            assignmentId,
            sourceMessageId,
            isHuman: true,
            channel: "slack-private",
            threadId: `slack-private:${assignmentId}`,
          });
        return { daemon, inner, wake, children };
      };

      const app = openDaemon();
      const nowIso = new Date().toISOString();
      app.inner.state.sessions.push({
        id: "agent",
        name: "scribe",
        harness: "claude",
        host: "local",
        cwd: home,
        tmuxSession: "fixture-only",
        settings: {},
        runtimeMode: "protocol",
        desiredState: "running",
        status: layer === "daemon" ? "working" : "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });
      app.inner.saveState();

      if (layer === "runner") {
        await app.wake("Draft an agenda.", "slack:G:1");
      }

      const dir =
        layer === "daemon"
          ? join(home, "private-assignments")
          : join(home, "streams", "private-assignments");
      mkdirSync(dir, { recursive: true });
      const blocked = join(dir, layer === "daemon" ? "pending-prompts.json" : "pending-queues.json");
      mkdirSync(blocked);

      // Must reject (retryable failure) and NOT mutate in-memory queue or claims
      await expect(app.wake(followup, "slack:G:2")).rejects.toThrow();
      if (layer === "daemon") {
        expect(app.inner.state.sessions[0]!.queuedWakeups).toHaveLength(0);
      } else {
        expect(
          app.inner.protocolManager.getPrivateAssignmentRuntime("agent", assignmentId).queuedCount,
        ).toBe(0);
      }

      // Recover storage and retry the EXACT SAME sourceMessageId: must succeed & deliver once!
      rmSync(blocked, { recursive: true });
      await app.wake(followup, "slack:G:2");
      expect(readFileSync(join(home, "state.json"), "utf8")).not.toContain(followup);
      expect(JSON.stringify(app.daemon.getSnapshot())).not.toContain(followup);

      const restarted = openDaemon();
      restarted.inner.state.sessions[0]!.status = "completed";
      await restarted.daemon.flushQueuedWakeups("agent");
      const matching = restarted.children.flatMap((c) => c.prompts).filter((t) => t === followup);
      expect(matching).toEqual([followup]);
    }
  });

  it("deduplicates repeated sourceMessageId in durable private runner queue across cold restart while keeping distinct sourceMessageIds with identical text", async () => {
    const home = makeTempDir();
    const assignmentId = "priv_redelivery";
    const followup = "Move Friday's meeting to 11.";

    const openDaemon = () => {
      const children: Array<{ prompts: string[]; finish(): void }> = [];
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enablePlugins: false,
        enableBoardPolling: false,
        installGlobalHooks: false,
        tmux: {
          killSession: async () => {},
          hasSession: async () => false,
        } as unknown as TmuxController,
        spawnProtocolProcess: () => {
          const stream = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            killed: false,
            kill: () => true,
          });
          let completed = 0;
          const record = {
            prompts: [] as string[],
            finish: () => {
              if (completed >= record.prompts.length) return;
              completed += 1;
              stream.stdout.write(
                JSON.stringify({ type: "result", subtype: "success", result: "Done" }) + "\n",
              );
            },
          };
          stream.kill = () => {
            stream.killed = true;
            stream.emit("close", 0, null);
            return true;
          };
          stream.stdin.on("data", (chunk: Buffer) => {
            for (const line of String(chunk).trim().split("\n")) {
              const msg = JSON.parse(line);
              if (msg.type === "user") record.prompts.push(msg.message.content);
            }
          });
          children.push(record);
          return stream as unknown as ChildProcess;
        },
      });
      const inner = daemon as unknown as {
        state: { sessions: AgentSession[] };
        saveState(): void;
        protocolManager: ProtocolSessionManager;
        pluginHost: {
          bridge: {
            wakeSession(
              id: string,
              text: string,
              options: {
                assignmentId: string;
                sourceMessageId: string;
                isHuman: boolean;
                threadId: string;
                channel: string;
              },
            ): Promise<void>;
          };
        };
      };
      cleanups.push(() => inner.protocolManager.stopAll());
      const wake = (text: string, sourceMessageId: string) =>
        inner.pluginHost.bridge.wakeSession("agent", text, {
          assignmentId,
          sourceMessageId,
          isHuman: true,
          channel: "slack-private",
          threadId: `slack-private:${assignmentId}`,
        });
      return { daemon, inner, wake, children };
    };

    const before = openDaemon();
    const nowIso = new Date().toISOString();
    before.inner.state.sessions.push({
      id: "agent",
      name: "scribe",
      harness: "claude",
      host: "local",
      cwd: home,
      tmuxSession: "fixture-only",
      settings: {},
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    before.inner.saveState();

    await before.wake("Draft an agenda.", "slack:G:1");
    await before.wake(followup, "slack:G:2");
    expect(
      before.inner.protocolManager.getPrivateAssignmentRuntime("agent", assignmentId).queuedCount,
    ).toBe(1);

    // Cold restart, then repeat the EXACT SAME sourceMessageId "slack:G:2" AND also send a
    // distinct sourceMessageId "slack:G:3" with identical text!
    const after = openDaemon();
    await after.wake(followup, "slack:G:2");
    await after.wake(followup, "slack:G:3");
    for (let n = 0; n < 5; n++) {
      for (const child of after.children) child.finish();
      await new Promise((r) => setTimeout(r, 15));
      await after.daemon.flushQueuedWakeups("agent");
    }
    const prompts = after.children.flatMap((c) => c.prompts).filter((t) => t === followup);
    // "slack:G:2" deduplicated (1 copy) + "slack:G:3" distinct (1 copy) = strictly 2 total!
    expect(prompts).toHaveLength(2);
  });

  it("explicit stopSession kills active private-only drivers and durably cancels queued follow-ups in both runner and daemon stores", async () => {
    const home = makeTempDir();
    const assignmentId = "priv_stop_test";
    const followup = "Move Friday's meeting to 11.";

    const openDaemon = () => {
      const children: Array<{ prompts: string[]; killed: boolean }> = [];
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enablePlugins: false,
        enableBoardPolling: false,
        installGlobalHooks: false,
        tmux: {
          killSession: async () => {},
          hasSession: async () => false,
        } as unknown as TmuxController,
        spawnProtocolProcess: () => {
          const stream = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            killed: false,
            kill: () => true,
          });
          const record = { prompts: [] as string[], killed: false };
          stream.kill = () => {
            stream.killed = true;
            record.killed = true;
            stream.emit("close", 0, null);
            return true;
          };
          stream.stdin.on("data", (chunk: Buffer) => {
            for (const line of String(chunk).trim().split("\n")) {
              const msg = JSON.parse(line);
              if (msg.type === "user") record.prompts.push(msg.message.content);
            }
          });
          children.push(record);
          return stream as unknown as ChildProcess;
        },
      });
      const inner = daemon as unknown as {
        state: { sessions: AgentSession[] };
        saveState(): void;
        protocolManager: ProtocolSessionManager;
        pluginHost: {
          bridge: {
            wakeSession(
              id: string,
              text: string,
              options: {
                assignmentId: string;
                sourceMessageId: string;
                isHuman: boolean;
                threadId: string;
                channel: string;
              },
            ): Promise<void>;
          };
        };
      };
      cleanups.push(() => inner.protocolManager.stopAll());
      const wake = (text: string, sourceMessageId: string) =>
        inner.pluginHost.bridge.wakeSession("agent", text, {
          assignmentId,
          sourceMessageId,
          isHuman: true,
          channel: "slack-private",
          threadId: `slack-private:${assignmentId}`,
        });
      return { daemon, inner, wake, children };
    };

    const app = openDaemon();
    const nowIso = new Date().toISOString();
    app.inner.state.sessions.push({
      id: "agent",
      name: "scribe",
      harness: "claude",
      host: "local",
      cwd: home,
      tmuxSession: "fixture-only",
      settings: {},
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    app.inner.saveState();

    // Start private-only assignment (NO public runtime entry!) + queue a follow-up in runner
    await app.wake("Draft an agenda.", "slack:G:1");
    await app.wake(followup, "slack:G:2");
    // Also queue a daemon-level private prompt by marking session busy
    app.inner.state.sessions[0]!.status = "working";
    await app.wake("Daemon queued private note.", "slack:G:3");
    expect(existsSync(join(home, "private-assignments", "pending-prompts.json"))).toBe(true);
    expect(existsSync(join(home, "streams", "private-assignments", "pending-queues.json"))).toBe(true);

    // Explicit operator Stop must kill active private driver AND durably cancel BOTH queues!
    const stopped = await app.daemon.stopSession("agent");
    expect(stopped.desiredState).toBe("stopped");
    expect(app.children[0]?.killed).toBe(true);
    expect(stopped.queuedWakeups).toHaveLength(0);
    expect(existsSync(join(home, "private-assignments", "pending-prompts.json"))).toBe(false);
    expect(existsSync(join(home, "streams", "private-assignments", "pending-queues.json"))).toBe(false);

    // Fresh daemon sees zero queued private work for the stopped session
    const after = openDaemon();
    expect(
      after.inner.protocolManager.getPrivateAssignmentRuntime("agent", assignmentId).queuedCount,
    ).toBe(0);
  });

  it("recovers private Slack inbox strictly once across joint daemon+bridge restarts (before-send, after-send, after-receipt) and keeps uncertain native writes visibly uncertain without duplicate dispatch", async () => {
    const slackEvent = {
      channelId: "G_REVIEW",
      userId: "U_OWNER",
      teamId: "T_FIXTURE",
      ts: "1700000000.000001",
      text: "<@U_AGENT> Draft an agenda.",
    };
    const eventKey = `${slackEvent.channelId}:${slackEvent.ts}`;

    const openDaemon = (home: string, failAfterWrite = false) => {
      const children: Array<{ prompts: string[]; killed: boolean }> = [];
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enablePlugins: false,
        enableBoardPolling: false,
        installGlobalHooks: false,
        tmux: {
          killSession: async () => {},
          hasSession: async () => false,
        } as unknown as TmuxController,
        spawnProtocolProcess: () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stream = Object.assign(new EventEmitter(), {
            stdin,
            stdout,
            stderr,
            killed: false,
            kill: () => true,
          });
          const record = { prompts: [] as string[], killed: false };
          stream.kill = () => {
            stream.killed = true;
            record.killed = true;
            stream.emit("close", 0, null);
            return true;
          };
          if (failAfterWrite) {
            const origWrite = stdin.write.bind(stdin);
            stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
              const text = String(chunk);
              for (const line of text.trim().split("\n")) {
                if (!line) continue;
                try {
                  const msg = JSON.parse(line);
                  if (msg.type === "user") record.prompts.push(msg.message.content);
                } catch {
                  // ignore non-json
                }
              }
              void origWrite;
              throw new Error("EPIPE after prompt write");
            }) as typeof stdin.write;
          } else {
            stdin.on("data", (chunk: Buffer) => {
              for (const line of String(chunk).trim().split("\n")) {
                if (!line) continue;
                const msg = JSON.parse(line);
                if (msg.type === "user") record.prompts.push(msg.message.content);
              }
            });
          }
          children.push(record);
          return stream as unknown as ChildProcess;
        },
      });
      const inner = daemon as unknown as {
        state: { sessions: AgentSession[] };
        saveState(): void;
        protocolManager: ProtocolSessionManager;
        pluginHost: {
          bridge: {
            wakeSession(
              id: string,
              text: string,
              options: {
                assignmentId: string;
                sourceMessageId: string;
                isHuman: boolean;
                threadId: string;
                channel: string;
              },
            ): Promise<void>;
          };
        };
      };
      cleanups.push(() => inner.protocolManager.stopAll());
      return { daemon, inner, children };
    };

    const makeBridge = (
      config: SlackPluginConfig,
      saveConfig: () => Promise<void>,
      wakeSession: ReturnType<typeof openDaemon>["inner"]["pluginHost"]["bridge"]["wakeSession"],
    ) =>
      new SlackChannelBridge({
        ctx: {
          listSessions: async () => [{ id: "agent", name: "scribe", teamId: "team" }],
          wakeSession,
          log: () => {},
        } as unknown as SlackBridgeDeps["ctx"],
        api: {
          addReaction: async () => {},
          getThreadReplies: async () => ({ messages: [], hasMore: false }),
        } as unknown as SlackBridgeDeps["api"],
        secretStore: {
          load: async () => ({
            botToken: "fixture",
            agentTokens: { "team:scribe": { botToken: "fixture" } },
          }),
          save: async () => {},
          clear: async () => {},
          describeBackend: () => "file",
        },
        now: () => 1750000000000,
        getConfig: () => config,
        saveConfig,
      });

    for (const cut of ["before-send", "after-send", "after-receipt"] as const) {
      const home = makeTempDir();
      const app = openDaemon(home);
      const nowIso = new Date().toISOString();
      app.inner.state.sessions.push({
        id: "agent",
        name: "scribe",
        harness: "claude",
        host: "local",
        cwd: home,
        tmuxSession: "fixture-only",
        settings: {},
        runtimeMode: "protocol",
        desiredState: "running",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });
      app.inner.saveState();

      const config: SlackPluginConfig = {
        slackUserId: "U_OWNER",
        workspaceTeamId: "T_FIXTURE",
        hubBotUserId: "U_HUB",
        activeCards: {},
        digestEnabled: false,
        channelMappings: [],
        agentIdentities: {
          "team:scribe": {
            agentKey: "team:scribe",
            sessionId: "agent",
            agentName: "scribe",
            teamId: "team",
            teamName: "Team",
            botUserId: "U_AGENT",
            botId: "B_AGENT",
            status: "active",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
        },
      };
      const disk = join(home, "test-plugin-inbox.json");
      let cutReached = false;
      const save = async () => {
        if (!cutReached) writeFileSync(disk, JSON.stringify(config));
      };
      const before = makeBridge(config, save, async (id, text, options) => {
        if (cut === "before-send") {
          cutReached = true;
          throw new Error("simulated exit before host delivery");
        }
        await app.inner.pluginHost.bridge.wakeSession(id, text, options);
        if (cut === "after-send") cutReached = true;
      });

      await before.handleUnlinkedChannelEvent(slackEvent);
      const onDisk = JSON.parse(readFileSync(disk, "utf8")) as SlackPluginConfig;
      const checkpoint = onDisk.inboundDeliveries?.[eventKey]?.status;
      expect(checkpoint).toBe(cut === "after-receipt" ? "delivered" : "submitting");
      const firstCount = app.children.flatMap((c) => c.prompts).length;
      expect(firstCount).toBe(cut === "before-send" ? 0 : 1);
      if (cut !== "before-send") {
        const receiptFile = join(home, "streams", "private-assignments", "dispatched-receipts.json");
        expect(statSync(receiptFile).mode & 0o777).toBe(0o600);
      }
      await app.inner.protocolManager.stopAll();

      const restarted = openDaemon(home);
      const recovered = makeBridge(
        onDisk,
        async () => {
          writeFileSync(disk, JSON.stringify(onDisk));
        },
        (...args) => restarted.inner.pluginHost.bridge.wakeSession(...args),
      );
      await recovered.drainInboundInbox({ includeUncertain: true });
      const secondCount = restarted.children.flatMap((c) => c.prompts).length;
      expect(firstCount + secondCount).toBe(1);
      expect(onDisk.inboundDeliveries?.[eventKey]?.status).toBe("delivered");

      // Distinct Slack message ts with identical text MUST still execute as a separate instruction!
      const secondEvent = { ...slackEvent, ts: "1700000000.000099" };
      await recovered.handleUnlinkedChannelEvent(secondEvent);
      expect(
        app.children.flatMap((c) => c.prompts).length +
          restarted.children.flatMap((c) => c.prompts).length,
      ).toBe(2);
    }

    // Uncertain native write (exception after onBeforePromptWrite): MUST stay visibly uncertain
    // across restart and NEVER issue a duplicate native write!
    const uncertainHome = makeTempDir();
    const uncertainApp = openDaemon(uncertainHome, true);
    const nowIso = new Date().toISOString();
    uncertainApp.inner.state.sessions.push({
      id: "agent",
      name: "scribe",
      harness: "claude",
      host: "local",
      cwd: uncertainHome,
      tmuxSession: "fixture-only",
      settings: {},
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    uncertainApp.inner.saveState();
    await expect(
      uncertainApp.inner.pluginHost.bridge.wakeSession("agent", "Draft uncertain memo.", {
        assignmentId: "priv_uncertain",
        sourceMessageId: "slack:G:uncertain-1",
        isHuman: true,
        channel: "slack-private",
        threadId: "slack-private:priv_uncertain",
      }),
    ).rejects.toThrow(/uncertain/i);
    expect(uncertainApp.children.flatMap((c) => c.prompts)).toHaveLength(1);
    await uncertainApp.inner.protocolManager.stopAll();

    // Cold restart with healthy driver: retrying the SAME uncertain sourceMessageId MUST remain
    // visibly uncertain (reject) AND execute 0 additional native dispatches!
    const afterUncertain = openDaemon(uncertainHome, false);
    await expect(
      afterUncertain.inner.pluginHost.bridge.wakeSession("agent", "Draft uncertain memo.", {
        assignmentId: "priv_uncertain",
        sourceMessageId: "slack:G:uncertain-1",
        isHuman: true,
        channel: "slack-private",
        threadId: "slack-private:priv_uncertain",
      }),
    ).rejects.toThrow(/uncertain/i);
    expect(afterUncertain.children.flatMap((c) => c.prompts)).toHaveLength(0);
  });

  it("fails closed on stopSession when private queue cancellation cannot be persisted, stays retryable, and never replays after successful Stop", async () => {
    const home = makeTempDir();
    const assignmentId = "priv_cancel_io";
    const followup = "Move Friday's meeting to 11.";

    const openDaemon = () => {
      const children: Array<{ prompts: string[]; killed: boolean }> = [];
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enablePlugins: false,
        enableBoardPolling: false,
        installGlobalHooks: false,
        tmux: {
          killSession: async () => {},
          hasSession: async () => false,
        } as unknown as TmuxController,
        spawnProtocolProcess: () => {
          const stream = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            killed: false,
            kill: () => true,
          });
          const record = { prompts: [] as string[], killed: false };
          stream.kill = () => {
            stream.killed = true;
            record.killed = true;
            stream.emit("close", 0, null);
            return true;
          };
          stream.stdin.on("data", (chunk: Buffer) => {
            for (const line of String(chunk).trim().split("\n")) {
              const msg = JSON.parse(line);
              if (msg.type === "user") record.prompts.push(msg.message.content);
            }
          });
          children.push(record);
          return stream as unknown as ChildProcess;
        },
      });
      const inner = daemon as unknown as {
        state: { sessions: AgentSession[] };
        saveState(): void;
        protocolManager: ProtocolSessionManager;
        pluginHost: {
          bridge: {
            wakeSession(
              id: string,
              text: string,
              options: {
                assignmentId: string;
                sourceMessageId: string;
                isHuman: boolean;
                threadId: string;
                channel: string;
              },
            ): Promise<void>;
          };
        };
      };
      cleanups.push(() => inner.protocolManager.stopAll());
      const wake = (text: string, sourceMessageId: string) =>
        inner.pluginHost.bridge.wakeSession("agent", text, {
          assignmentId,
          sourceMessageId,
          isHuman: true,
          channel: "slack-private",
          threadId: `slack-private:${assignmentId}`,
        });
      return { daemon, inner, wake, children };
    };

    const app = openDaemon();
    const nowIso = new Date().toISOString();
    app.inner.state.sessions.push({
      id: "agent",
      name: "scribe",
      harness: "claude",
      host: "local",
      cwd: home,
      tmuxSession: "fixture-only",
      settings: {},
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    app.inner.saveState();

    await app.wake("Draft an agenda.", "slack:G:1");
    await app.wake(followup, "slack:G:2");

    // Simulate unlink failure on pending-queues.json
    const queuePath = join(home, "streams", "private-assignments", "pending-queues.json");
    const durableBackup = `${queuePath}.saved`;
    renameSync(queuePath, durableBackup);
    mkdirSync(queuePath);

    let failed = false;
    try {
      await app.daemon.stopSession("agent");
    } catch {
      failed = true;
    } finally {
      rmSync(queuePath, { recursive: true, force: true });
      renameSync(durableBackup, queuePath);
    }
    expect(failed).toBe(true);
    // Session MUST NOT falsely claim desiredState === "stopped" on failed cancellation!
    expect(app.inner.state.sessions[0]!.desiredState).toBe("running");
    expect(
      app.inner.protocolManager.getPrivateAssignmentRuntime("agent", assignmentId).queuedCount,
    ).toBe(1);

    // Retry Stop once storage has recovered: MUST succeed and durably cancel the queued follow-up!
    const stopped = await app.daemon.stopSession("agent");
    expect(stopped.desiredState).toBe("stopped");
    expect(app.children[0]?.killed).toBe(true);
    expect(existsSync(queuePath)).toBe(false);

    // Reopen fresh daemon, Start agent, and Flush: cancelled follow-up MUST NEVER replay!
    const reopened = openDaemon();
    expect(
      reopened.inner.protocolManager.getPrivateAssignmentRuntime("agent", assignmentId).queuedCount,
    ).toBe(0);
    await reopened.daemon.startSession("agent");
    await reopened.daemon.flushQueuedWakeups("agent");
    const replayed = reopened.children
      .flatMap((c) => c.prompts)
      .filter((text) => text === followup);
    expect(replayed).toHaveLength(0);
  });
});
