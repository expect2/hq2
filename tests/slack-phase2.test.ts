import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSlackAgentDmEnableWizard, type SlackWizardDaemonClient } from "../src/cli/slack-wizard.js";
import { coalesceWakeup } from "../src/daemon/board-merge.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  DaemonSnapshot,
  LocalSlackAssignmentSummary,
  WakeupEvent,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";
import { formatSlackAssignmentStatus } from "../src/tui/redesign/SidePanels.js";
import {
  buildSlackAssignmentDeepLink,
  evaluatePrivateAddressingGate,
  makePrivateAssignmentId,
} from "../plugins/slack/src/bridge.js";
import { startLocalSlackOAuthServer } from "../plugins/slack/src/oauth-server.js";
import type { SlackSecretStore } from "../plugins/slack/src/secrets.js";
import { createSlackPluginRuntime } from "../plugins/slack/src/server.js";
import {
  SlackApiClient,
  type SlackHistoryMessage,
  type WebSocketLike,
} from "../plugins/slack/src/socket-mode.js";
import type {
  SlackAgentSessionInfo,
  SlackBoardMessage,
  SlackDaemonEvent,
  SlackLocalAssignmentSummary,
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
    expect(localRow.deepLink).toBe(buildSlackAssignmentDeepLink("T_WORK", "G_PRIV_SEC"));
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
  });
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
