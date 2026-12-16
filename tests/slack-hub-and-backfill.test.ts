import { afterEach, describe, expect, it } from "vitest";
import {
  deterministicAgentIconEmoji,
  MAX_OUTBOUND_DELIVERIES,
  translateSlackMentionsToBoard,
} from "../plugins/slack/src/bridge.js";
import type { SlackSecretStore } from "../plugins/slack/src/secrets.js";
import { createSlackPluginRuntime } from "../plugins/slack/src/server.js";
import { SlackApiClient, type WebSocketLike } from "../plugins/slack/src/socket-mode.js";
import type {
  SlackAgentIdentity,
  SlackAgentSessionInfo,
  SlackBoardMessage,
  SlackBoardThread,
  SlackBoardThreadSummary,
  SlackDaemonEvent,
  SlackPluginHostContext,
  SlackTeamInfo,
  SlackTokens,
} from "../plugins/slack/src/types.js";
import {
  runSlackPersonasSyncWizard,
  runSlackSetupWizard,
  type SlackWizardDaemonClient,
} from "../src/cli/slack-wizard.js";
import { startLocalSlackOAuthServer } from "../plugins/slack/src/oauth-server.js";
import type { AgentSession, DaemonSnapshot, Team } from "../src/shared/protocol.js";

class MemorySecretStore implements SlackSecretStore {
  private tokens: SlackTokens = {};

  constructor(initial?: SlackTokens) {
    if (initial) {
      this.tokens = {
        ...initial,
        ...(initial.agentTokens ? { agentTokens: { ...initial.agentTokens } } : {}),
      };
    }
  }

  describeBackend(): "file" | "keychain" {
    return "file";
  }

  async load(): Promise<SlackTokens> {
    return {
      ...this.tokens,
      ...(this.tokens.agentTokens ? { agentTokens: { ...this.tokens.agentTokens } } : {}),
    };
  }

  async save(patch: SlackTokens): Promise<void> {
    const nextAgentTokens = { ...(this.tokens.agentTokens ?? {}) };
    if (patch.agentTokens) {
      for (const [k, v] of Object.entries(patch.agentTokens)) {
        if (!v || (!v.botToken && !v.appToken && !v.clientSecret)) {
          delete nextAgentTokens[k];
        } else {
          nextAgentTokens[k] = {
            ...(nextAgentTokens[k] ?? {}),
            ...v,
          };
        }
      }
    }
    this.tokens = {
      ...this.tokens,
      ...patch,
      agentTokens: nextAgentTokens,
    };
  }

  async clear(): Promise<void> {
    this.tokens = {};
  }
}

class FakeWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => {
      this.onopen?.({});
      this.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

interface FakeHostOptions {
  initialStorage?: Record<string, unknown>;
  teams?: SlackTeamInfo[];
  sessions?: SlackAgentSessionInfo[];
  threads?: Map<string, SlackBoardThread>;
  threadSummaries?: SlackBoardThreadSummary[];
}

function createFakeHost(opts?: FakeHostOptions) {
  const storage = new Map<string, unknown>(Object.entries(opts?.initialStorage ?? {}));
  const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  const threads = opts?.threads ?? new Map<string, SlackBoardThread>();
  const boardPosts: Array<{
    channel: string;
    text: string;
    labels?: Record<string, string>;
    idempotencyKey?: string;
  }> = [];
  const boardReplies: Array<{
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    idempotencyKey?: string;
  }> = [];
  const logs: string[] = [];
  let seq = 100;

  const ctx: SlackPluginHostContext = {
    pluginId: "slack",
    onSessionEvent: () => () => {},
    respondApprovalOnce: async () => ({ status: "answered" }),
    getPluginApprovalConfig: async () => ({ enabled: true }),
    listPendingInteractions: async () => [],
    listSessions: async () => opts?.sessions ?? [],
    listTeams: async () => opts?.teams ?? [],
    wakeSession: async () => {},
    boardListThreads: async (channel) => {
      if (opts?.threadSummaries) {
        return opts.threadSummaries.filter((t) => !channel || t.channel === channel);
      }
      const out: SlackBoardThreadSummary[] = [];
      for (const t of threads.values()) {
        if (channel && t.root.channel !== channel) continue;
        const latest = t.replies.at(-1) ?? t.root;
        out.push({
          id: t.root.id,
          channel: t.root.channel,
          title: t.root.text.slice(0, 60),
          rootText: t.root.text,
          preview: latest.text,
          authorLabel: t.root.by?.name ?? t.root.by?.profile ?? "you",
          authorBy: t.root.by,
          isHuman: !t.root.by?.profile,
          labels: t.root.labels ?? {},
          replyCount: t.replies.length,
          createdAt: t.root.createdAt,
          updatedAt: latest.createdAt,
        });
      }
      return out;
    },
    boardReadThread: async (threadId, readOpts) => {
      const t = threads.get(threadId);
      if (!t) return null;
      let replies = [...t.replies];
      if (readOpts?.tail && replies.length > readOpts.tail) {
        replies = replies.slice(-readOpts.tail);
      }
      return {
        root: t.root,
        replies,
        totalReplies: t.replies.length,
        truncated: replies.length < t.replies.length,
      };
    },
    boardPost: async (params) => {
      boardPosts.push(params);
      const id = `msg_${++seq}`;
      const msg: SlackBoardMessage = {
        id,
        channel: params.channel,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
        by: { name: "you" },
      };
      threads.set(id, { root: msg, replies: [] });
      return msg;
    },
    boardReply: async (params) => {
      boardReplies.push(params);
      const id = `msg_${++seq}`;
      const existing = threads.get(params.threadId);
      const msg: SlackBoardMessage = {
        id,
        channel: existing?.root.channel ?? "hq/core",
        threadId: params.threadId,
        parentId: params.threadId,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
        by: { name: "you" },
      };
      existing?.replies.push(msg);
      return msg;
    },
    registerRpc: (method, handler) => {
      rpcHandlers.set(method, handler);
    },
    handleCli: () => {},
    storage: {
      get: async <T = unknown>(key: string) => storage.get(key) as T | undefined,
      set: async (key: string, val: unknown) => {
        storage.set(key, val);
      },
      delete: async (key: string) => {
        storage.delete(key);
      },
    },
    log: (m) => logs.push(m),
  };

  return {
    ctx,
    storage,
    rpcHandlers,
    threads,
    boardPosts,
    boardReplies,
    logs,
    callRpc: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      const fn = rpcHandlers.get(method);
      if (!fn) throw new Error(`Missing RPC ${method}`);
      return (await fn(params)) as T;
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("Part 1: Single-App Hub-Only Default & Plain @agent/@all Mention Translation", () => {
  it("defaults linkTeam to hub_only with readiness=ready and zero pending_oauth rows; uses Hub username + deterministic icon_emoji while keeping active Identity Apps working", async () => {
    const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-single-app",
      appToken: "xapp-1-hub-single-app",
      agentTokens: {
        "t-hub:astra": { botToken: "xoxb-astra-dedicated" },
      },
    });

    const posted: Array<{
      token: string;
      channel: string;
      text: string;
      thread_ts?: string;
      username?: string;
      icon_emoji?: string;
    }> = [];
    let tsSeq = 1;

    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const token = String(
          (init?.headers as Record<string, string>)?.Authorization ?? "",
        ).replace(/^Bearer\s+/i, "");
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          posted.push({
            token,
            channel: String(body.channel),
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            username: typeof body.username === "string" ? body.username : undefined,
            icon_emoji: typeof body.icon_emoji === "string" ? body.icon_emoji : undefined,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              channel: body.channel,
              ts: `1765368000.${String(tsSeq++).padStart(6, "0")}`,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/hub", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_1",
          workspaceTeamId: "T_HUB",
          hubBotUserId: "U_HUB",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
        },
      },
      teams: [{ id: "t-hub", name: "core", boardChannel: "hq/core" }],
      sessions: [
        { id: "s-neon", name: "neon", teamId: "t-hub", boardProfile: "core-neon", kind: "agent" },
        { id: "s-fable", name: "fable", teamId: "t-hub", boardProfile: "core-fable", kind: "agent" },
      ],
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. linkTeam defaults to hub_only -> readiness is IMMEDIATELY "ready" with 0 pending_oauth records!
    const link = await runtime.bridge.linkTeam({
      teamId: "t-hub",
      teamName: "core",
      boardChannel: "hq/core",
      slackChannelId: "C_CORE",
      slackChannelName: "core",
    });
    expect(link.identityMode).toBe("hub_only");
    expect(link.readiness).toBe("ready");
    expect(link.pendingAgentNames).toEqual([]);
    expect(Object.keys(runtime.getConfig().agentIdentities ?? {})).toHaveLength(0);

    // 2. Adding a new teammate later in hub_only mode does NOT queue pending_oauth!
    await runtime.handleEvent({
      type: "session.updated",
      session: {
        id: "s-nova",
        name: "nova",
        teamId: "t-hub",
        boardProfile: "core-nova",
        kind: "agent",
      },
    });
    expect(Object.keys(runtime.getConfig().agentIdentities ?? {})).toHaveLength(0);
    expect(runtime.bridge.computeTeamReadiness("t-hub")).toEqual({
      readiness: "ready",
      readyAgents: [],
      pendingAgents: [],
    });

    // 3. Outbound posts from Hub-only teammates use Hub token + username + deterministic icon_emoji!
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "msg_root_1",
      message: {
        id: "msg_root_1",
        channel: "hq/core",
        text: "Starting design review",
        createdAt: "2026-12-10T12:01:00.000Z",
        by: { name: "neon", profile: "core-neon" },
      },
    });
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "msg_root_1",
      message: {
        id: "msg_reply_fable",
        channel: "hq/core",
        threadId: "msg_root_1",
        text: "Looks good from my side",
        createdAt: "2026-12-10T12:02:00.000Z",
        by: { name: "fable", profile: "core-fable" },
      },
    });

    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatchObject({
      token: "xoxb-hub-single-app",
      channel: "C_CORE",
      username: "neon",
      icon_emoji: deterministicAgentIconEmoji("neon"),
    });
    expect(posted[1]).toMatchObject({
      token: "xoxb-hub-single-app",
      channel: "C_CORE",
      thread_ts: "1765368000.000001",
      username: "fable",
      icon_emoji: deterministicAgentIconEmoji("fable"),
    });
    expect(deterministicAgentIconEmoji("neon")).toMatch(/^:[a-z0-9_]+:$/);
    expect(deterministicAgentIconEmoji("neon")).toBe(deterministicAgentIconEmoji("NEON"));

    // 4. Register an active per-agent Identity App for Astra -> takes precedence over Hub customize!
    await runtime.bridge.registerActiveAgentIdentity({
      teamId: "t-hub",
      teamName: "core",
      agentName: "astra",
      boardProfile: "core-astra",
      appId: "A_ASTRA",
      botUserId: "U_ASTRA",
      botToken: "xoxb-astra-dedicated",
      status: "active",
      joinedChannelIds: ["C_CORE"],
    });
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "msg_root_1",
      message: {
        id: "msg_reply_astra",
        channel: "hq/core",
        threadId: "msg_root_1",
        text: "Posting natively via my Identity App",
        createdAt: "2026-12-10T12:03:00.000Z",
        by: { name: "astra", profile: "core-astra" },
      },
    });

    expect(posted).toHaveLength(3);
    expect(posted[2]).toMatchObject({
      token: "xoxb-astra-dedicated",
      channel: "C_CORE",
      thread_ts: "1765368000.000001",
    });
    expect(posted[2]?.username).toBeUndefined();
    expect(posted[2]?.icon_emoji).toBeUndefined();

    // 5. Private assignment Hub fallback ALSO sends username + deterministic icon_emoji!
    await runtime.bridge.handleUnlinkedChannelEvent({
      channelId: "C_PRIV",
      ts: "1765368100.000001",
      userId: "U_OP_1",
      teamId: "T_HUB",
      text: "@neon summarize privately",
      eventId: "Ev_PRIV_1",
    });
    const [assignment] = runtime.listLocalAssignmentSummaries();
    expect(assignment).toBeDefined();
    await runtime.deliverPrivateAssignmentVerdict({
      assignmentId: assignment!.assignmentId,
      sessionId: "s-neon",
      text: "Private summary ready.",
    });
    const privPost = posted.find((p) => p.channel === "C_PRIV");
    expect(privPost).toMatchObject({
      token: "xoxb-hub-single-app",
      username: "neon",
      icon_emoji: deterministicAgentIconEmoji("neon"),
    });
  });

  it("translates plain @agent & @profile mentions via active teamSessions while skipping code spans, fenced blocks, emails, @all, and double-rewrites", () => {
    const teamSessions: SlackAgentSessionInfo[] = [
      { id: "s1", name: "neon", teamId: "t-improve", boardProfile: "hq2-improve-neon", kind: "agent" },
      { id: "s2", name: "astra", teamId: "t-improve", boardProfile: "hq2-improve-astra", kind: "agent" },
      { id: "s3", name: "other", teamId: "t-other", boardProfile: "other-other", kind: "agent" },
    ];
    const identities: Record<string, SlackAgentIdentity> = {
      "t-improve:astra": {
        agentKey: "t-improve:astra",
        teamId: "t-improve",
        teamName: "hq2-improve",
        agentName: "astra",
        boardProfile: "hq2-improve-astra",
        botUserId: "U_ASTRA",
        status: "active",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    };

    // Plain @agent with ZERO Identity App for neon
    expect(
      translateSlackMentionsToBoard({
        text: "@neon please review the diff.",
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: {},
        teamSessions,
      }),
    ).toBe("@hq2/hq2-improve-neon please review the diff.");

    // Plain @profile and punctuation boundaries
    expect(
      translateSlackMentionsToBoard({
        text: "Hey @hq2-improve-neon, ask (@astra) too!",
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: {},
        teamSessions,
      }),
    ).toBe("Hey @hq2/hq2-improve-neon, ask (@hq2/hq2-improve-astra) too!");

    // Preserves @all, leaves untagged messages untagged, strips <@U_HUB>, translates <@U_ASTRA>
    expect(
      translateSlackMentionsToBoard({
        text: "<@U_HUB> @all sync with <@U_ASTRA> and @neon",
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: identities,
        teamSessions,
      }),
    ).toBe("@all sync with @hq2/hq2-improve-astra and @hq2/hq2-improve-neon");

    expect(
      translateSlackMentionsToBoard({
        text: "Just a regular untagged message for the point person",
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: {},
        teamSessions,
      }),
    ).toBe("Just a regular untagged message for the point person");

    // Does NOT double-rewrite already-prefixed @hq2/<profile> or cross-team sessions
    expect(
      translateSlackMentionsToBoard({
        text: "@hq2/hq2-improve-neon and @other stay intact",
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: {},
        teamSessions,
      }),
    ).toBe("@hq2/hq2-improve-neon and @other stay intact");

    // NEVER rewrites inside inline code spans, fenced code blocks, or email addresses!
    const complex = [
      "@neon check `@neon` and ``@astra`` plus foo@neon.com and a.b+1@astra.dev",
      "```ts",
      "// @neon inside fenced block must stay untouched",
      "const mention = '@astra';",
      "```",
      "Thanks @astra.",
    ].join("\n");
    expect(
      translateSlackMentionsToBoard({
        text: complex,
        teamId: "t-improve",
        hubBotUserId: "U_HUB",
        agentIdentities: {},
        teamSessions,
      }),
    ).toBe(
      [
        "@hq2/hq2-improve-neon check `@neon` and ``@astra`` plus foo@neon.com and a.b+1@astra.dev",
        "```ts",
        "// @neon inside fenced block must stay untouched",
        "const mention = '@astra';",
        "```",
        "Thanks @hq2/hq2-improve-astra.",
      ].join("\n"),
    );
  });

  it("wizard defaults to 1-OAuth Hub-only mode (skipping per-agent OAuth when declining opt-in) and supports opting in a single agent via personas sync <agent>", async () => {
    const team: Team = {
      id: "t-wiz",
      name: "alpha",
      boardChannel: "hq/alpha",
      createdAt: new Date().toISOString(),
    };
    const makeSession = (id: string, name: string): AgentSession => ({
      id,
      name,
      teamId: team.id,
      boardProfile: `alpha-${name}`,
      host: "local",
      harness: "claude",
      settings: {},
      cwd: "/tmp",
      tmuxSession: `tmux-${name}`,
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    });
    const neon = makeSession("s-neon", "neon");
    const astra = makeSession("s-astra", "astra");

    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-wiz",
      appToken: "xapp-1-hub-wiz",
      configAccessToken: "xoxe.xoxp-wiz",
      configRefreshToken: "xoxe-1-wiz",
      configTokenExpiresAt: Date.now() + 3_600_000,
    });

    const createdManifests: string[] = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        if (method === "apps.manifest.create") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            manifest: { display_information: { name: string } };
          };
          createdManifests.push(body.manifest.display_information.name);
          return new Response(
            JSON.stringify({
              ok: true,
              app_id: `A_${body.manifest.display_information.name.toUpperCase()}`,
              credentials: { client_id: "CID_OPTIN", client_secret: "CSEC_OPTIN" },
            }),
            { status: 200 },
          );
        }
        if (method === "oauth.v2.access") {
          return new Response(
            JSON.stringify({
              ok: true,
              access_token: "xoxb-neon-optin",
              bot_user_id: "U_NEON_OPTIN",
              team: { id: "T_WIZ", name: "Wiz WS" },
            }),
            { status: 200 },
          );
        }
        if (method === "auth.test") {
          return new Response(
            JSON.stringify({ ok: true, user_id: "U_NEON_OPTIN", bot_id: "B_NEON", team_id: "T_WIZ" }),
            { status: 200 },
          );
        }
        if (method === "conversations.list") {
          return new Response(
            JSON.stringify({ ok: true, channels: [{ id: "C_ALPHA", name: "alpha", is_private: true }] }),
            { status: 200 },
          );
        }
        if (method === "conversations.open") {
          return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_WIZ" } }), { status: 200 });
        }
        if (method === "chat.postMessage") {
          return new Response(JSON.stringify({ ok: true, channel: "D_OP_WIZ", ts: "1765368200.000001" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/wiz", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_WIZ",
          workspaceTeamId: "T_WIZ",
          hubAppId: "A_HUB_WIZ",
          hubBotUserId: "U_HUB_WIZ",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
        },
      },
      teams: [{ id: team.id, name: team.name, boardChannel: team.boardChannel }],
      sessions: [
        { id: neon.id, name: neon.name, teamId: team.id, boardProfile: neon.boardProfile, kind: "agent" },
        { id: astra.id, name: astra.name, teamId: team.id, boardProfile: astra.boardProfile, kind: "agent" },
      ],
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const daemonClient: SlackWizardDaemonClient = {
      async snapshot(): Promise<DaemonSnapshot> {
        return {
          daemonPid: 1,
          hostAlias: "local",
          sessions: [neon, astra],
          teams: [team],
          hosts: [],
          harnesses: [],
          boardConfigured: true,
          pluginViews: [],
          plugins: [
            {
              id: "slack",
              name: "hq2 Slack",
              version: "0.1.0",
              host: "daemon",
              enabled: true,
              linked: false,
              source: "local",
              permissions: ["network", "approval-control", "exec", "board", "session-control"],
              state: "active",
            },
          ],
        };
      },
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "plugin.rpc") {
          return await host.callRpc<T>(String(params?.method), params?.params);
        }
        return {} as T;
      },
    };

    const confirmQuestions: Array<{ question: string; defaultYes: boolean }> = [];
    const lines = ["1", "1"]; // team #1, channel #1 (#alpha)
    const res = await runSlackSetupWizard({
      client: daemonClient,
      api,
      out: () => {},
      // Honor defaultYes (pressing Enter on every prompt!)
      promptConfirm: async (question, defaultYes = true) => {
        confirmQuestions.push({ question, defaultYes });
        return defaultYes;
      },
      promptLine: async () => lines.shift() ?? "",
    });

    expect(
      confirmQuestions.some(
        (q) => q.question.includes("Create dedicated per-agent Slack Identity Apps") && q.defaultYes === false,
      ),
    ).toBe(true);
    expect(createdManifests).toEqual([]); // ZERO per-agent Identity Apps created!
    expect(res.teamReadiness).toBe("ready");
    expect(res.pendingAgents).toEqual([]);
    expect(runtime.getConfig().teamLinks?.["t-wiz"]?.identityMode).toBe("hub_only");
    expect(Object.keys(runtime.getConfig().agentIdentities ?? {})).toHaveLength(0);

    // Now opt in ONLY `neon` via `hq2 slack personas sync neon`!
    let oauthServer: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
    const synced = await runSlackPersonasSyncWizard({
      client: daemonClient,
      api,
      agentRef: "neon",
      out: () => {},
      startOAuthServer: async () => {
        oauthServer = await startLocalSlackOAuthServer();
        return oauthServer;
      },
      openUrl: async (url) => {
        const u = new URL(url);
        queueMicrotask(() => {
          oauthServer?.dispatchCallback(
            `${u.searchParams.get("redirect_uri")!}?code=c_optin&state=${u.searchParams.get("state")!}`,
          );
        });
        return true;
      },
      oauthTimeoutMs: 5_000,
    });

    expect(synced).toEqual(["neon"]);
    expect(createdManifests).toEqual(["neon"]);
    expect(runtime.getConfig().agentIdentities?.["t-wiz:neon"]?.status).toBe("active");
    expect(runtime.getConfig().agentIdentities?.["t-wiz:astra"]).toBeUndefined();
  });
});

describe("Part 2: On-Demand Pre-Link Thread Materialization & Bounded Backfill", () => {
  it("materializes pre-link Board thread root ONCE under two concurrent replies, respects noSync/[quota] exclusions, avoids replay duplicates, and routes Slack replies back to original hq2ThreadId", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const nowMs = Date.parse("2026-12-10T12:10:00.000Z");
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-mat",
      appToken: "xapp-1-hub-mat",
    });

    const threads = new Map<string, SlackBoardThread>([
      [
        "msg_prelink_root",
        {
          root: {
            id: "msg_prelink_root",
            channel: "hq/core",
            text: "Should we switch Slack bridge to single-app default?",
            createdAt: "2026-12-09T09:15:00.000Z", // predates linkedAt!
            by: { name: "operator" },
          },
          replies: [
            {
              id: "msg_reply_1",
              channel: "hq/core",
              threadId: "msg_prelink_root",
              text: "Yes, 1 OAuth total is much cleaner.",
              createdAt: "2026-12-10T12:05:00.000Z",
              by: { name: "neon", profile: "core-neon" },
            },
            {
              id: "msg_reply_2",
              channel: "hq/core",
              threadId: "msg_prelink_root",
              text: "Agreed, plus deterministic emoji avatars.",
              createdAt: "2026-12-10T12:05:01.000Z",
              by: { name: "astra", profile: "core-astra" },
            },
          ],
        },
      ],
      [
        "msg_nosync_root",
        {
          root: {
            id: "msg_nosync_root",
            channel: "hq/core",
            text: "Internal quota/private root",
            createdAt: "2026-12-09T08:00:00.000Z",
            noSync: true,
            by: { profile: "hq2", name: "hq2" },
          },
          replies: [],
        },
      ],
      [
        "msg_quota_only_reply_thread",
        {
          root: {
            id: "msg_quota_only_reply_thread",
            channel: "hq/core",
            text: "Normal pre-link thread that only received a quota notice",
            createdAt: "2026-12-09T07:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [],
        },
      ],
    ]);

    const posted: Array<{
      channel: string;
      text: string;
      thread_ts?: string;
      username?: string;
      icon_emoji?: string;
      ts: string;
    }> = [];
    let tsSeq = 1;

    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          // Small async yield so concurrent replies actually race in flight
          await new Promise((r) => setTimeout(r, 5));
          const ts = `1765368600.${String(tsSeq++).padStart(6, "0")}`;
          posted.push({
            channel: String(body.channel),
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            username: typeof body.username === "string" ? body.username : undefined,
            icon_emoji: typeof body.icon_emoji === "string" ? body.icon_emoji : undefined,
            ts,
          });
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/mat", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_MAT",
          workspaceTeamId: "T_MAT",
          hubBotUserId: "U_HUB_MAT",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-mat": {
              teamId: "t-mat",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_MAT",
              slackChannelName: "core",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
        },
      },
      sessions: [
        { id: "s-neon", name: "neon", teamId: "t-mat", boardProfile: "core-neon", kind: "agent" },
      ],
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Non-exportable [quota] reply MUST record skipped_no_sync and NEVER materialize!
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "msg_quota_only_reply_thread",
      message: {
        id: "msg_quota_notice",
        channel: "hq/core",
        threadId: "msg_quota_only_reply_thread",
        text: "[quota] Claude hit rate limit; switching to fallback",
        createdAt: "2026-12-10T12:04:00.000Z",
        by: { profile: "hq2", name: "hq2" },
      },
    });
    expect(posted).toHaveLength(0);
    expect(runtime.getConfig().outboundDeliveries?.["msg_quota_notice"]?.status).toBe("skipped_no_sync");

    // 2. Reply on a non-exportable root (noSync: true) MUST NOT materialize!
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "msg_nosync_root",
      message: {
        id: "msg_reply_on_nosync",
        channel: "hq/core",
        threadId: "msg_nosync_root",
        text: "Follow-up on private root",
        createdAt: "2026-12-10T12:04:30.000Z",
        by: { name: "neon", profile: "core-neon" },
      },
    });
    expect(posted).toHaveLength(0);
    expect(runtime.getConfig().outboundDeliveries?.["msg_nosync_root"]?.status).toBe("skipped_no_sync");

    // 3. Fire TWO concurrent shareable replies on the same unbound pre-link Board thread!
    const preThread = threads.get("msg_prelink_root")!;
    await Promise.all([
      runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_prelink_root",
        message: preThread.replies[0]!,
      }),
      runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_prelink_root",
        message: preThread.replies[1]!,
      }),
    ]);

    // Exactly 1 root + 2 replies underneath (ZERO duplicate roots!)
    expect(posted).toHaveLength(3);
    const rootPost = posted[0]!;
    expect(rootPost.thread_ts).toBeUndefined();
    expect(rootPost.text).toContain("Should we switch Slack bridge to single-app default?");
    expect(rootPost.text).toContain("_[Original thread · 2026-12-09 09:15 UTC]_");
    expect(rootPost.username).toBe("operator");

    expect(posted[1]!.thread_ts).toBe(rootPost.ts);
    expect(posted[1]!.username).toBe("neon");
    expect(posted[1]!.icon_emoji).toBe(deterministicAgentIconEmoji("neon"));
    expect(posted[2]!.thread_ts).toBe(rootPost.ts);
    expect(posted[2]!.username).toBe("astra");
    expect(posted[2]!.icon_emoji).toBe(deterministicAgentIconEmoji("astra"));

    // Thread binding and root outboundDelivery persisted immediately
    expect(runtime.getConfig().threadBindings?.[`C_MAT:${rootPost.ts}`]?.hq2ThreadId).toBe(
      "msg_prelink_root",
    );
    expect(runtime.getConfig().outboundDeliveries?.["msg_prelink_root"]?.status).toBe("delivered");

    // 4. replayOutboundBoundThreads() creates ZERO duplicate posts!
    await runtime.replayOutboundBoundThreads();
    expect(posted).toHaveLength(3);

    // 5. Subsequent Slack reply in the materialized thread routes straight back to `msg_prelink_root`!
    await runtime.handleEventsApi({
      team_id: "T_MAT",
      event_id: "Ev_MAT_REPLY_1",
      event: {
        type: "message",
        channel: "C_MAT",
        user: "U_OP_MAT",
        text: "@neon ship it!",
        ts: "1765368650.000001",
        thread_ts: rootPost.ts,
      },
    });
    expect(host.boardReplies).toHaveLength(1);
    expect(host.boardReplies[0]).toMatchObject({
      threadId: "msg_prelink_root",
      text: "@hq2/core-neon ship it!",
    });
  });

  it("backfillTeam supports dry-run preview, truncation note, noSync/quota filtering, idempotent re-run, 429 Retry-After handling, CLI, and bidirectional binding", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const nowMs = Date.parse("2026-12-10T12:15:00.000Z");
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-bf",
      appToken: "xapp-1-hub-bf",
    });

    const threads = new Map<string, SlackBoardThread>([
      [
        "t_old_long",
        {
          root: {
            id: "t_old_long",
            channel: "hq/core",
            text: "Older thread with 5 replies",
            createdAt: "2026-12-08T10:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [
            {
              id: "r_1",
              channel: "hq/core",
              threadId: "t_old_long",
              text: "Reply 1 (will be truncated)",
              createdAt: "2026-12-08T10:01:00.000Z",
              by: { name: "neon", profile: "core-neon" },
            },
            {
              id: "r_2",
              channel: "hq/core",
              threadId: "t_old_long",
              text: "Reply 2 (will be truncated)",
              createdAt: "2026-12-08T10:02:00.000Z",
              by: { name: "astra", profile: "core-astra" },
            },
            {
              id: "r_quota",
              channel: "hq/core",
              threadId: "t_old_long",
              text: "[quota] Internal notice must be filtered out",
              createdAt: "2026-12-08T10:03:00.000Z",
              by: { profile: "hq2", name: "hq2" },
            },
            {
              id: "r_3",
              channel: "hq/core",
              threadId: "t_old_long",
              text: "Reply 3 (kept)",
              createdAt: "2026-12-08T10:04:00.000Z",
              by: { name: "neon", profile: "core-neon" },
            },
            {
              id: "r_4",
              channel: "hq/core",
              threadId: "t_old_long",
              text: "Reply 4 (kept)",
              createdAt: "2026-12-08T10:05:00.000Z",
              by: { name: "fable", profile: "core-fable" },
            },
          ],
        },
      ],
      [
        "t_nosync",
        {
          root: {
            id: "t_nosync",
            channel: "hq/core",
            text: "Secret internal thread",
            createdAt: "2026-12-09T10:00:00.000Z",
            labels: { no_sync: "true" },
            by: { name: "operator" },
          },
          replies: [],
        },
      ],
      [
        "t_already_bound",
        {
          root: {
            id: "t_already_bound",
            channel: "hq/core",
            text: "Already synced thread",
            createdAt: "2026-12-09T11:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [],
        },
      ],
      [
        "t_newest",
        {
          root: {
            id: "t_newest",
            channel: "hq/core",
            text: "Newest thread before linking",
            createdAt: "2026-12-10T11:30:00.000Z",
            by: { name: "neon", profile: "core-neon" },
          },
          replies: [
            {
              id: "r_newest_1",
              channel: "hq/core",
              threadId: "t_newest",
              text: "Latest update ready",
              createdAt: "2026-12-10T11:45:00.000Z",
              by: { name: "astra", profile: "core-astra" },
            },
          ],
        },
      ],
    ]);

    const posted: Array<{
      channel: string;
      text: string;
      thread_ts?: string;
      username?: string;
      icon_emoji?: string;
      ts: string;
    }> = [];
    const sleepCalls: number[] = [];
    let tsSeq = 1;
    let rateLimitOnce = true;

    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          // Simulate Slack 429 Retry-After on the 3rd post attempt!
          if (rateLimitOnce && posted.length === 2) {
            rateLimitOnce = false;
            return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
              status: 429,
              headers: { "Retry-After": "2" },
            });
          }
          const ts = `1765369000.${String(tsSeq++).padStart(6, "0")}`;
          posted.push({
            channel: String(body.channel),
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            username: typeof body.username === "string" ? body.username : undefined,
            icon_emoji: typeof body.icon_emoji === "string" ? body.icon_emoji : undefined,
            ts,
          });
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/bf", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_BF",
          workspaceTeamId: "T_BF",
          hubBotUserId: "U_HUB_BF",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-bf": {
              teamId: "t-bf",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_BF",
              slackChannelName: "core",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
          threadBindings: {
            "C_BF:1765360000.000001": {
              slackChannelId: "C_BF",
              rootThreadTs: "1765360000.000001",
              hq2ThreadId: "t_already_bound",
              teamId: "t-bf",
              boardChannel: "hq/core",
              updatedAt: linkedAt,
            },
          },
          outboundDeliveries: {
            t_already_bound: {
              hq2MessageId: "t_already_bound",
              slackChannelId: "C_BF",
              rootThreadTs: "1765360000.000001",
              status: "delivered",
              slackTs: "1765360000.000001",
              updatedAt: linkedAt,
            },
          },
        },
      },
      sessions: [
        { id: "s-neon", name: "neon", teamId: "t-bf", boardProfile: "core-neon", kind: "agent" },
      ],
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Dry-run preview posts ZERO Slack messages and lists all candidate threads with alreadyBound / skippedReason!
    const preview = await runtime.bridge.backfillTeam({
      teamId: "t-bf",
      limit: 10,
      dryRun: true,
    });
    expect(posted).toHaveLength(0);
    expect(preview.dryRun).toBe(true);
    expect(preview.skippedAlreadyBound).toBe(1);
    expect(preview.skippedNonExportable).toBe(1);
    expect(preview.threads.map((t) => ({ id: t.threadId, bound: t.alreadyBound, skip: t.skippedReason }))).toEqual([
      { id: "t_old_long", bound: false, skip: undefined },
      { id: "t_nosync", bound: false, skip: "non_exportable" },
      { id: "t_already_bound", bound: true, skip: "already_bound" },
      { id: "t_newest", bound: false, skip: undefined },
    ]);

    // CLI dry-run also works cleanly
    const cliDry = await runtime.handleCli(["backfill", "core", "--dry-run"]);
    expect(cliDry.exitCode).toBe(0);
    expect(cliDry.stdout).toContain("Backfill preview");
    expect(cliDry.stdout).toContain("t_old_long");
    expect(posted).toHaveLength(0);

    // 2. Real backfill with maxRepliesPerThread: 2 and delayMs: 0 -> posts oldest-to-newest,
    //    truncation note, latest 2 exportable replies, skips quota/noSync/alreadyBound, and handles 429 Retry-After!
    const result = await runtime.bridge.backfillTeam({
      teamId: "t-bf",
      limit: 10,
      maxRepliesPerThread: 2,
      delayMs: 0,
    });
    expect(result.dryRun).toBe(false);
    expect(result.backfilledThreads).toBe(2);
    expect(result.skippedAlreadyBound).toBe(1);
    expect(result.skippedNonExportable).toBe(1);
    expect(result.errors).toEqual([]);

    // 429 Retry-After: 2 triggered a clean 2000ms wait and succeeded!
    expect(sleepCalls).toContain(2000);

    // Verify exact posted sequence:
    // Thread 1 (oldest): root + truncation note + r_3 + r_4 = 4 posts
    // Thread 2 (newest): root + r_newest_1 = 2 posts
    // Total = 6 posts (ZERO quota notices, ZERO no_sync thread, ZERO duplicate already_bound!)
    expect(posted).toHaveLength(6);
    expect(posted[0]!.thread_ts).toBeUndefined();
    expect(posted[0]!.text).toContain("Older thread with 5 replies");
    expect(posted[0]!.text).toContain("_[Original thread · 2026-12-08 10:00 UTC]_");

    expect(posted[1]!.thread_ts).toBe(posted[0]!.ts);
    expect(posted[1]!.text).toBe("_...2 earlier replies on Board — showing latest 2_");

    expect(posted[2]!.thread_ts).toBe(posted[0]!.ts);
    expect(posted[2]!.text).toBe("Reply 3 (kept)");
    expect(posted[2]!.username).toBe("neon");

    expect(posted[3]!.thread_ts).toBe(posted[0]!.ts);
    expect(posted[3]!.text).toBe("Reply 4 (kept)");
    expect(posted[3]!.username).toBe("fable");

    expect(posted[4]!.thread_ts).toBeUndefined();
    expect(posted[4]!.text).toContain("Newest thread before linking");
    expect(posted[4]!.username).toBe("neon");

    expect(posted[5]!.thread_ts).toBe(posted[4]!.ts);
    expect(posted[5]!.text).toBe("Latest update ready");
    expect(posted[5]!.username).toBe("astra");

    // No quota or secret text leaked anywhere
    expect(posted.some((p) => p.text.includes("[quota]") || p.text.includes("Secret internal"))).toBe(
      false,
    );

    // 3. Re-running backfillTeam skips all already-bound threads with ZERO duplicates!
    const rerun = await runtime.bridge.backfillTeam({
      teamId: "t-bf",
      limit: 10,
      maxRepliesPerThread: 2,
      delayMs: 0,
    });
    expect(rerun.backfilledThreads).toBe(0);
    expect(rerun.postedMessages).toBe(0);
    expect(rerun.skippedAlreadyBound).toBe(3);
    expect(posted).toHaveLength(6);

    // 4. replayOutboundBoundThreads() does NOT post omitted earlier replies or duplicate anything!
    await runtime.replayOutboundBoundThreads();
    expect(posted).toHaveLength(6);

    // 5. Replying in Slack on the backfilled thread routes back to the exact original Board thread!
    await runtime.handleEventsApi({
      team_id: "T_BF",
      event_id: "Ev_BF_REPLY",
      event: {
        type: "message",
        channel: "C_BF",
        user: "U_OP_BF",
        text: "@neon continuing this backfilled thread",
        ts: "1765369500.000001",
        thread_ts: posted[0]!.ts,
      },
    });
    expect(host.boardReplies).toHaveLength(1);
    expect(host.boardReplies[0]).toMatchObject({
      threadId: "t_old_long",
      text: "@hq2/core-neon continuing this backfilled thread",
    });
  });

  it("wizard previews unbound Board threads right after linking and backfills them when operator confirms", async () => {
    const team: Team = {
      id: "t-wbf",
      name: "beta",
      boardChannel: "hq/beta",
      createdAt: new Date().toISOString(),
    };
    const threads = new Map<string, SlackBoardThread>([
      [
        "msg_hist_1",
        {
          root: {
            id: "msg_hist_1",
            channel: "hq/beta",
            text: "Historical Board thread to preview & backfill",
            createdAt: "2026-12-09T15:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [],
        },
      ],
    ]);

    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-wbf",
      appToken: "xapp-1-hub-wbf",
    });

    const channelPosts: Array<{ channel: string; text: string }> = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "conversations.list") {
          return new Response(
            JSON.stringify({ ok: true, channels: [{ id: "C_BETA", name: "beta", is_private: true }] }),
            { status: 200 },
          );
        }
        if (method === "conversations.open") {
          return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_WBF" } }), { status: 200 });
        }
        if (method === "chat.postMessage") {
          channelPosts.push({ channel: String(body.channel), text: String(body.text) });
          return new Response(
            JSON.stringify({ ok: true, channel: body.channel, ts: `1765370000.00000${channelPosts.length}` }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/wbf", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_WBF",
          workspaceTeamId: "T_WBF",
          hubAppId: "A_HUB_WBF",
          hubBotUserId: "U_HUB_WBF",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
        },
      },
      teams: [{ id: team.id, name: team.name, boardChannel: team.boardChannel }],
      sessions: [],
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const daemonClient: SlackWizardDaemonClient = {
      async snapshot(): Promise<DaemonSnapshot> {
        return {
          daemonPid: 1,
          hostAlias: "local",
          sessions: [],
          teams: [team],
          hosts: [],
          harnesses: [],
          boardConfigured: true,
          pluginViews: [],
          plugins: [
            {
              id: "slack",
              name: "hq2 Slack",
              version: "0.1.0",
              host: "daemon",
              enabled: true,
              linked: false,
              source: "local",
              permissions: ["network", "approval-control", "exec", "board", "session-control"],
              state: "active",
            },
          ],
        };
      },
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "plugin.rpc") {
          return await host.callRpc<T>(String(params?.method), params?.params);
        }
        return {} as T;
      },
    };

    const output: string[] = [];
    const confirmPrompts: string[] = [];
    const lines = ["1", "1"];
    await runSlackSetupWizard({
      client: daemonClient,
      api,
      out: (l) => output.push(l),
      promptLine: async () => lines.shift() ?? "",
      promptConfirm: async (q, defaultYes = true) => {
        confirmPrompts.push(q);
        return defaultYes;
      },
    });

    expect(output.join("\n")).toContain("Historical Board thread to preview & backfill");
    expect(confirmPrompts.some((q) => q.includes("Backfill recent Board threads into #beta?"))).toBe(
      true,
    );
    expect(
      channelPosts.some(
        (p) =>
          p.channel === "C_BETA" &&
          p.text.includes("Historical Board thread to preview & backfill"),
      ),
    ).toBe(true);
  });

  it("backfillTeam filters to explicit threadIds and daemon boardListThreads resolves local team conversations", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Hq2Daemon } = await import("../src/daemon/index.js");

    const home = mkdtempSync(join(tmpdir(), "hq2-slack-local-threads-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const daemon = new Hq2Daemon({
      hq2Home: home,
      enablePlugins: false,
      enableBoardPolling: false,
      installGlobalHooks: false,
    });
    const dAny = daemon as unknown as {
      state: { teams: Team[] };
      workspaceStore: {
        appendLocalMessage: (
          convId: string,
          msg: { channel: string; text: string; threadId?: string; parentId?: string; by?: { name?: string } },
        ) => { id: string };
      };
      listBoardThreadsForPlugin: (
        channel?: string,
        opts?: { fresh?: boolean; limit?: number },
      ) => Promise<SlackBoardThreadSummary[]>;
    };

    dAny.state.teams.push({
      id: "t-local",
      name: "localteam",
      boardChannel: "hq/localteam",
      createdAt: new Date().toISOString(),
    });
    const root1 = dAny.workspaceStore.appendLocalMessage("team:t-local", {
      channel: "team:t-local",
      text: "Local thread one",
      by: { name: "you" },
    });
    const root2 = dAny.workspaceStore.appendLocalMessage("team:t-local", {
      channel: "team:t-local",
      text: "Local thread two",
      by: { name: "you" },
    });

    // Querying by team's boardChannel ("hq/localteam") OR "team:t-local" finds local threads!
    const listedByBoardCh = await dAny.listBoardThreadsForPlugin("hq/localteam", { fresh: true });
    expect(listedByBoardCh.map((t) => t.id).sort()).toEqual([root1.id, root2.id].sort());

    const listedByLocalCh = await dAny.listBoardThreadsForPlugin("team:t-local", { limit: 1 });
    expect(listedByLocalCh).toHaveLength(1);

    // Verify bridge.backfillTeam({ threadIds: [root2.id] }) posts ONLY root2!
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-tid",
      appToken: "xapp-1-hub-tid",
    });
    const postedTexts: string[] = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          postedTexts.push(String(body.text));
          return new Response(
            JSON.stringify({ ok: true, channel: body.channel, ts: `1765371000.00000${postedTexts.length}` }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/tid", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const threads = new Map<string, SlackBoardThread>([
      [
        root1.id,
        {
          root: {
            id: root1.id,
            channel: "team:t-local",
            text: "Local thread one",
            createdAt: "2026-12-09T10:00:00.000Z",
            by: { name: "you" },
          },
          replies: [],
        },
      ],
      [
        root2.id,
        {
          root: {
            id: root2.id,
            channel: "team:t-local",
            text: "Local thread two",
            createdAt: "2026-12-09T11:00:00.000Z",
            by: { name: "you" },
          },
          replies: [],
        },
      ],
    ]);

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_TID",
          workspaceTeamId: "T_TID",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-local": {
              teamId: "t-local",
              teamName: "localteam",
              boardChannel: "hq/localteam",
              slackChannelId: "C_TID",
              identityMode: "hub_only",
              linkedAt: "2026-12-10T12:00:00.000Z",
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });
    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const bf = await runtime.bridge.backfillTeam({
      teamId: "t-local",
      threadIds: [root2.id],
      delayMs: 0,
    });
    expect(bf.backfilledThreads).toBe(1);
    expect(postedTexts).toHaveLength(1);
    expect(postedTexts[0]).toContain("Local thread two");
  });

  it("on-demand materialization persists durable replayFloor so reconnect replay never dumps 5 prior historical replies while newer replies still replay", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const nowMs = Date.parse("2026-12-10T12:20:00.000Z");
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-floor1",
      appToken: "xapp-1-hub-floor1",
    });

    const triggerReply: SlackBoardMessage = {
      id: "hist_trigger_6",
      channel: "hq/core",
      threadId: "pre_root_5",
      text: "New live reply #6 after linking",
      createdAt: "2026-12-10T12:05:00.000Z",
      by: { name: "neon", profile: "core-neon" },
    };

    const threads = new Map<string, SlackBoardThread>([
      [
        "pre_root_5",
        {
          root: {
            id: "pre_root_5",
            channel: "hq/core",
            text: "Old pre-link thread root",
            createdAt: "2026-12-08T09:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [
            {
              id: "hist_1",
              channel: "hq/core",
              threadId: "pre_root_5",
              text: "Historical reply 1",
              createdAt: "2026-12-08T09:01:00.000Z",
              by: { name: "neon", profile: "core-neon" },
            },
            {
              id: "hist_2",
              channel: "hq/core",
              threadId: "pre_root_5",
              text: "Historical reply 2",
              createdAt: "2026-12-08T09:02:00.000Z",
              by: { name: "astra", profile: "core-astra" },
            },
            {
              id: "hist_3",
              channel: "hq/core",
              threadId: "pre_root_5",
              text: "Historical reply 3",
              createdAt: "2026-12-09T10:00:00.000Z",
              by: { name: "fable", profile: "core-fable" },
            },
            {
              id: "hist_4",
              channel: "hq/core",
              threadId: "pre_root_5",
              text: "Historical reply 4",
              createdAt: "2026-12-09T11:00:00.000Z",
              by: { name: "neon", profile: "core-neon" },
            },
            {
              id: "hist_5",
              channel: "hq/core",
              threadId: "pre_root_5",
              text: "Historical reply 5 (same timestamp tie before trigger)",
              createdAt: "2026-12-10T12:05:00.000Z",
              by: { name: "astra", profile: "core-astra" },
            },
            triggerReply,
          ],
        },
      ],
    ]);

    const posted: Array<{ text: string; thread_ts?: string; ts: string }> = [];
    let tsSeq = 1;
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          const ts = `1765372000.${String(tsSeq++).padStart(6, "0")}`;
          posted.push({
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            ts,
          });
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/f1", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_F1",
          workspaceTeamId: "T_F1",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-f1": {
              teamId: "t-f1",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_F1",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Live reply #6 triggers on-demand materialization
    await runtime.handleEvent({
      type: "board.message_posted",
      channel: "hq/core",
      threadId: "pre_root_5",
      message: triggerReply,
    });
    expect(posted).toHaveLength(2);
    expect(posted[0]!.thread_ts).toBeUndefined();
    expect(posted[0]!.text).toContain("Old pre-link thread root");
    expect(posted[1]!.thread_ts).toBe(posted[0]!.ts);
    expect(posted[1]!.text).toBe("New live reply #6 after linking");

    // Durable replay floor persisted on threadBinding
    const binding = runtime.getConfig().threadBindings?.[`C_F1:${posted[0]!.ts}`];
    expect(binding?.replayFloorCreatedAt).toBe("2026-12-10T12:05:00.000Z");
    expect(binding?.replayFloorMessageId).toBe("hist_trigger_6");

    // 2. Immediate reconnect replay AND cold-restart replay dump ZERO historical replies (hist_1..hist_5)!
    await runtime.replayOutboundBoundThreads();
    expect(posted).toHaveLength(2);

    await runtime.dispose();
    const restarted = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs + 5_000,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await restarted.activate();
    cleanups.push(() => restarted.dispose());
    expect(posted).toHaveLength(2);

    // 3. A subsequent brand-new reply #7 added afterward replays cleanly!
    threads.get("pre_root_5")!.replies.push({
      id: "live_7",
      channel: "hq/core",
      threadId: "pre_root_5",
      text: "Subsequent newer reply #7",
      createdAt: "2026-12-10T12:06:00.000Z",
      by: { name: "fable", profile: "core-fable" },
    });
    await restarted.replayOutboundBoundThreads();
    expect(posted).toHaveLength(3);
    expect(posted[2]!.thread_ts).toBe(posted[0]!.ts);
    expect(posted[2]!.text).toBe("Subsequent newer reply #7");
  });

  it("truncated backfillTeam (maxRepliesPerThread=2 and maxRepliesPerThread=0) uses durable replayFloor without bloating outboundDeliveries and never back-posts omitted replies after eviction", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const nowMs = Date.parse("2026-12-10T12:30:00.000Z");
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-trunc",
      appToken: "xapp-1-hub-trunc",
    });

    const makeReplies = (threadId: string, count: number): SlackBoardMessage[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${threadId}_r${idx + 1}`,
        channel: "hq/core",
        threadId,
        text: `${threadId} reply #${idx + 1}`,
        createdAt: `2026-12-09T10:${String(idx + 1).padStart(2, "0")}:00.000Z`,
        by: { name: "neon", profile: "core-neon" },
      }));

    const threads = new Map<string, SlackBoardThread>([
      [
        "t_ten_k2",
        {
          root: {
            id: "t_ten_k2",
            channel: "hq/core",
            text: "10-reply thread (keep latest 2)",
            createdAt: "2026-12-09T10:00:00.000Z",
            by: { name: "operator" },
          },
          replies: makeReplies("t_ten_k2", 10),
        },
      ],
      [
        "t_ten_k0",
        {
          root: {
            id: "t_ten_k0",
            channel: "hq/core",
            text: "10-reply thread (keep latest 0)",
            createdAt: "2026-12-09T11:00:00.000Z",
            by: { name: "operator" },
          },
          replies: makeReplies("t_ten_k0", 10),
        },
      ],
    ]);

    const posted: Array<{ text: string; thread_ts?: string; ts: string }> = [];
    let tsSeq = 1;
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          const ts = `1765373000.${String(tsSeq++).padStart(6, "0")}`;
          posted.push({
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            ts,
          });
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/trunc", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_TR",
          workspaceTeamId: "T_TR",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-tr": {
              teamId: "t-tr",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_TR",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. Backfill t_ten_k2 with maxRepliesPerThread: 2 -> root + truncation note + r9 + r10 (4 posts)
    const bf2 = await runtime.bridge.backfillTeam({
      teamId: "t-tr",
      threadIds: ["t_ten_k2"],
      maxRepliesPerThread: 2,
      delayMs: 0,
    });
    expect(bf2.backfilledThreads).toBe(1);
    expect(posted).toHaveLength(4);
    expect(posted[1]!.text).toBe("_...8 earlier replies on Board — showing latest 2_");
    expect(posted[2]!.text).toBe("t_ten_k2 reply #9");
    expect(posted[3]!.text).toBe("t_ten_k2 reply #10");

    // Omitted replies r1..r8 MUST NOT bloat outboundDeliveries!
    for (let i = 1; i <= 8; i++) {
      expect(runtime.getConfig().outboundDeliveries?.[`t_ten_k2_r${i}`]).toBeUndefined();
    }

    // 2. Backfill t_ten_k0 with maxRepliesPerThread: 0 -> root + truncation note (2 posts)
    const bf0 = await runtime.bridge.backfillTeam({
      teamId: "t-tr",
      threadIds: ["t_ten_k0"],
      maxRepliesPerThread: 0,
      delayMs: 0,
    });
    expect(bf0.backfilledThreads).toBe(1);
    expect(posted).toHaveLength(6);
    expect(posted[5]!.text).toBe("_...10 earlier replies on Board — showing latest 0_");
    for (let i = 1; i <= 10; i++) {
      expect(runtime.getConfig().outboundDeliveries?.[`t_ten_k0_r${i}`]).toBeUndefined();
    }

    const b2 = Object.values(runtime.getConfig().threadBindings ?? {}).find(
      (b) => b.hq2ThreadId === "t_ten_k2",
    )!;
    const b0 = Object.values(runtime.getConfig().threadBindings ?? {}).find(
      (b) => b.hq2ThreadId === "t_ten_k0",
    )!;
    expect(b2.replayFloorMessageId).toBe("t_ten_k2_r9");
    expect(b2.replayFloorExclusive).toBeUndefined();
    expect(b0.replayFloorMessageId).toBe("t_ten_k0_r10");
    expect(b0.replayFloorExclusive).toBe(true);

    // 3. Simulate outboundDeliveries eviction of roots & omitted entries + cold restart + replayOutboundBoundThreads!
    delete runtime.getConfig().outboundDeliveries?.["t_ten_k2"];
    delete runtime.getConfig().outboundDeliveries?.["t_ten_k0"];
    await host.ctx.storage.set("slack:config:v1", runtime.getConfig());
    await runtime.dispose();

    const restarted = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      now: () => nowMs + 10_000,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await restarted.activate();
    cleanups.push(() => restarted.dispose());

    // ZERO omitted replies and ZERO duplicate roots were posted on restart/replay!
    expect(posted).toHaveLength(6);

    // 4. Add a brand-new reply to EACH thread and replay -> BOTH new replies post cleanly!
    threads.get("t_ten_k2")!.replies.push({
      id: "t_ten_k2_r11",
      channel: "hq/core",
      threadId: "t_ten_k2",
      text: "t_ten_k2 brand-new reply #11",
      createdAt: "2026-12-10T12:35:00.000Z",
      by: { name: "astra", profile: "core-astra" },
    });
    threads.get("t_ten_k0")!.replies.push({
      id: "t_ten_k0_r11",
      channel: "hq/core",
      threadId: "t_ten_k0",
      text: "t_ten_k0 brand-new reply #11",
      createdAt: "2026-12-10T12:36:00.000Z",
      by: { name: "fable", profile: "core-fable" },
    });

    await restarted.replayOutboundBoundThreads();
    expect(posted).toHaveLength(8);
    expect(posted[6]!.text).toBe("t_ten_k2 brand-new reply #11");
    expect(posted[6]!.thread_ts).toBe(b2.rootThreadTs);
    expect(posted[7]!.text).toBe("t_ten_k0 brand-new reply #11");
    expect(posted[7]!.thread_ts).toBe(b0.rootThreadTs);
  });

  it("backfillTeam({ threadIds }) rejects cross-channel Board threads fail-closed in both dryRun and live mode", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-xch",
      appToken: "xapp-1-hub-xch",
    });

    const threads = new Map<string, SlackBoardThread>([
      [
        "msg_other_channel_1",
        {
          root: {
            id: "msg_other_channel_1",
            channel: "hq/secret-team",
            text: "Confidential thread from another team channel",
            createdAt: "2026-12-09T12:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [
            {
              id: "msg_other_reply_1",
              channel: "hq/secret-team",
              threadId: "msg_other_channel_1",
              text: "Confidential reply",
              createdAt: "2026-12-09T12:01:00.000Z",
              by: { name: "neon", profile: "secret-neon" },
            },
          ],
        },
      ],
    ]);

    const posted: string[] = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        if (method === "chat.postMessage") {
          posted.push(String(init?.body ?? ""));
          return new Response(JSON.stringify({ ok: true, channel: "C_CORE", ts: "1765374000.000001" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/xch", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_XCH",
          workspaceTeamId: "T_XCH",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-core": {
              teamId: "t-core",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_CORE",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. dryRun refuses cross-channel thread fail-closed
    const dryRes = await runtime.bridge.backfillTeam({
      teamId: "t-core",
      threadIds: ["msg_other_channel_1"],
      dryRun: true,
    });
    expect(dryRes.backfilledThreads).toBe(0);
    expect(dryRes.postedMessages).toBe(0);
    expect(dryRes.threads).toHaveLength(1);
    expect(dryRes.threads[0]?.skippedReason).toBe("channel_mismatch");
    expect(dryRes.errors).toHaveLength(1);
    expect(dryRes.errors[0]?.error).toContain("hq/secret-team");
    expect(posted).toHaveLength(0);

    // 2. Live backfill refuses cross-channel thread fail-closed with ZERO Slack posts & ZERO bindings!
    const liveRes = await runtime.bridge.backfillTeam({
      teamId: "t-core",
      threadIds: ["msg_other_channel_1"],
      delayMs: 0,
    });
    expect(liveRes.backfilledThreads).toBe(0);
    expect(liveRes.postedMessages).toBe(0);
    expect(liveRes.threads[0]?.skippedReason).toBe("channel_mismatch");
    expect(liveRes.errors).toHaveLength(1);
    expect(liveRes.errors[0]?.error).toContain("hq/secret-team");
    expect(posted).toHaveLength(0);
    expect(Object.keys(runtime.getConfig().threadBindings ?? {})).toHaveLength(0);
    expect(Object.keys(runtime.getConfig().outboundDeliveries ?? {})).toHaveLength(0);
  });

  it("serializes backfill reply pacing with concurrent live handleOutboundBoardMessage so zero duplicates are posted", async () => {
    const linkedAt = "2026-12-10T12:00:00.000Z";
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-race",
      appToken: "xapp-1-hub-race",
    });

    const root: SlackBoardMessage = {
      id: "race_root",
      channel: "hq/core",
      text: "Design review",
      createdAt: "2026-12-08T00:00:00.000Z",
      by: { name: "operator" },
    };
    const reply: SlackBoardMessage = {
      id: "race_reply",
      channel: "hq/core",
      threadId: "race_root",
      parentId: "race_root",
      text: "Existing reply racing with live delivery",
      createdAt: "2026-12-09T00:00:00.000Z",
      by: { name: "neon", profile: "core-neon" },
    };
    const threads = new Map<string, SlackBoardThread>([["race_root", { root, replies: [reply] }]]);

    const posted: Array<{ text: string; thread_ts?: string }> = [];
    let tsSeq = 1;
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          posted.push({
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              channel: body.channel,
              ts: `1800000000.${String(tsSeq++).padStart(6, "0")}`,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/race", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    let signalPaused!: () => void;
    let unblockSleep!: () => void;
    const paused = new Promise<void>((r) => {
      signalPaused = r;
    });
    const resume = new Promise<void>((r) => {
      unblockSleep = r;
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_RACE",
          workspaceTeamId: "T_RACE",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-race": {
              teamId: "t-race",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_RACE",
              identityMode: "hub_only",
              linkedAt,
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {
        signalPaused();
        await resume;
      },
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const backfillJob = runtime.bridge.backfillTeam({
      teamId: "t-race",
      limit: 5,
      delayMs: 500,
    });
    await paused;
    // Live delivery completes while backfill is paused between root and reply!
    await runtime.bridge.handleOutboundBoardMessage(root.id, reply);
    unblockSleep();
    await backfillJob;

    expect(posted.filter((p) => p.text === reply.text)).toHaveLength(1);
    expect(posted).toHaveLength(2);
  });

  it("recovers original Slack parent & suppresses already-mirrored slack_source replies without reposting", async () => {
    const originalTs = "1700000000.001000";
    const mirroredReplyTs = "1700000001.001000";
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-src",
      appToken: "xapp-1-hub-src",
    });

    const root: SlackBoardMessage = {
      id: "src_root",
      channel: "hq/core",
      text: "Slack-originated root",
      createdAt: "2026-12-01T00:00:00.000Z",
      labels: { slack_source: `C_SRC:${originalTs}` },
      by: { name: "operator" },
    };
    const mirroredReply: SlackBoardMessage = {
      id: "src_reply_1",
      channel: "hq/core",
      threadId: "src_root",
      parentId: "src_root",
      text: "Slack-originated reply",
      createdAt: "2026-12-02T00:00:00.000Z",
      labels: { slack_source: `C_SRC:${mirroredReplyTs}` },
      by: { name: "operator" },
    };
    const threads = new Map<string, SlackBoardThread>([
      ["src_root", { root, replies: [mirroredReply] }],
    ]);

    const posted: Array<{ text: string; thread_ts?: string }> = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          posted.push({
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
          });
          return new Response(
            JSON.stringify({ ok: true, channel: body.channel, ts: "1800000000.000001" }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/src", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_SRC",
          workspaceTeamId: "T_SRC",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-src": {
              teamId: "t-src",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_SRC",
              identityMode: "hub_only",
              linkedAt: "2026-12-04T00:00:00.000Z",
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // Backfill recovers binding with ZERO reposts and ZERO truncation notes (even with maxRepliesPerThread: 0)
    const bf = await runtime.bridge.backfillTeam({
      teamId: "t-src",
      limit: 5,
      maxRepliesPerThread: 0,
      delayMs: 0,
    });
    expect(bf.postedMessages).toBe(0);
    expect(posted).toHaveLength(0);
    expect(runtime.getConfig().threadBindings?.[`C_SRC:${originalTs}`]).toMatchObject({
      hq2ThreadId: "src_root",
      rootThreadTs: originalTs,
      lastSeenReplyTs: mirroredReplyTs,
    });

    // Subsequent ordinary Board reply posts ONCE under originalTs!
    await runtime.bridge.handleOutboundBoardMessage("src_root", {
      id: "src_reply_next",
      channel: "hq/core",
      threadId: "src_root",
      parentId: "src_root",
      text: "New Board reply",
      createdAt: "2026-12-05T00:00:00.000Z",
      by: { name: "neon", profile: "core-neon" },
    });
    expect(posted).toEqual([{ text: "New Board reply", thread_ts: originalTs }]);
  });

  it("keeps definite HTTP 429 refusals retryable (not stuck uncertain) while preserving uncertain for unknown network errors", async () => {
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-429",
      appToken: "xapp-1-hub-429",
    });

    const root: SlackBoardMessage = {
      id: "rl_root",
      channel: "hq/core",
      text: "Pre-link root hit by 429",
      createdAt: "2026-12-01T00:00:00.000Z",
      by: { name: "operator" },
    };
    const reply1: SlackBoardMessage = {
      id: "rl_reply_1",
      channel: "hq/core",
      threadId: "rl_root",
      parentId: "rl_root",
      text: "Triggering reply",
      createdAt: "2026-12-02T00:00:00.000Z",
      by: { name: "neon", profile: "core-neon" },
    };
    const reply2: SlackBoardMessage = {
      id: "rl_reply_2",
      channel: "hq/core",
      threadId: "rl_root",
      parentId: "rl_root",
      text: "Second reply hitting 429 then recovering",
      createdAt: "2026-12-03T00:00:00.000Z",
      by: { name: "astra", profile: "core-astra" },
    };
    const replyNetErr: SlackBoardMessage = {
      id: "rl_reply_neterr",
      channel: "hq/core",
      threadId: "rl_root",
      parentId: "rl_root",
      text: "Reply with unknown network drop",
      createdAt: "2026-12-04T00:00:00.000Z",
      by: { name: "fable", profile: "core-fable" },
    };
    const threads = new Map<string, SlackBoardThread>([
      ["rl_root", { root, replies: [reply1] }],
    ]);

    const posted: Array<{ text: string; thread_ts?: string }> = [];
    let tsSeq = 1;
    let failMode: "429_once" | "net_once" | "none" = "429_once";

    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "chat.postMessage") {
          if (failMode === "429_once") {
            failMode = "none";
            return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
              status: 429,
              headers: { "Retry-After": "1" },
            });
          }
          if (failMode === "net_once") {
            failMode = "none";
            throw new Error("socket hang up");
          }
          posted.push({
            text: String(body.text),
            thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              channel: body.channel,
              ts: `1800000100.${String(tsSeq++).padStart(6, "0")}`,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/429", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_429",
          workspaceTeamId: "T_429",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-429": {
              teamId: "t-429",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_429",
              identityMode: "hub_only",
              linkedAt: "2026-12-04T00:00:00.000Z",
              transport: "local_socket",
            },
          },
        },
      },
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // 1. On-demand materialization hits 429 -> receipt is cleared (NOT stuck "uncertain"!)
    await runtime.bridge.handleOutboundBoardMessage("rl_root", reply1);
    expect(runtime.getConfig().outboundDeliveries?.["rl_root"]).toBeUndefined();
    expect(posted).toHaveLength(0);

    // 2. Subsequent backfill recovers and posts BOTH root and reply1!
    await runtime.bridge.backfillTeam({ teamId: "t-429", limit: 5, delayMs: 0 });
    expect(posted).toHaveLength(2);
    expect(posted[1]!.text).toBe(reply1.text);
    expect(runtime.getConfig().outboundDeliveries?.["rl_root"]?.status).toBe("delivered");

    // 3. Bound reply hitting definite 429 clears receipt so replay recovers it cleanly!
    threads.get("rl_root")!.replies.push(reply2);
    failMode = "429_once";
    await runtime.bridge.handleOutboundBoardMessage("rl_root", reply2);
    expect(runtime.getConfig().outboundDeliveries?.["rl_reply_2"]).toBeUndefined();
    await runtime.replayOutboundBoundThreads();
    expect(posted.some((p) => p.text === reply2.text)).toBe(true);

    // 4. Genuine unknown network error STILL records "uncertain" fail-closed!
    threads.get("rl_root")!.replies.push(replyNetErr);
    failMode = "net_once";
    await runtime.bridge.handleOutboundBoardMessage("rl_root", replyNetErr);
    expect(runtime.getConfig().outboundDeliveries?.["rl_reply_neterr"]?.status).toBe("uncertain");
  });

  it("infers and persists legacy team identityMode='per_agent' at startup when installed identities exist, while keeping identity-less teams hub_only", async () => {
    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-leg",
      appToken: "xapp-1-hub-leg",
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_LEG",
          workspaceTeamId: "T_LEG",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-legacy": {
              teamId: "t-legacy",
              teamName: "legacy",
              boardChannel: "hq/legacy",
              slackChannelId: "C_LEG",
              linkedAt: "2026-12-01T00:00:00.000Z",
              transport: "local_socket",
              // identityMode intentionally omitted (pre-upgrade saved config)
            },
            "t-fresh": {
              teamId: "t-fresh",
              teamName: "fresh",
              boardChannel: "hq/fresh",
              slackChannelId: "C_FRESH",
              linkedAt: "2026-12-01T00:00:00.000Z",
              transport: "local_socket",
              // identityMode intentionally omitted with ZERO identities
            },
          },
          agentIdentities: {
            "t-legacy:ada": {
              agentKey: "t-legacy:ada",
              sessionId: "s-ada",
              teamId: "t-legacy",
              teamName: "legacy",
              agentName: "ada",
              appId: "A_ADA",
              botUserId: "U_ADA",
              status: "active",
              joinedChannelIds: ["C_LEG"],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
        },
      },
    });

    const api = new SlackApiClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/leg", messages: [] }), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    // Legacy team inferred & persisted as per_agent; fresh team without identities stays unset/hub_only!
    expect(runtime.getConfig().teamLinks?.["t-legacy"]?.identityMode).toBe("per_agent");
    expect(runtime.getConfig().teamLinks?.["t-fresh"]?.identityMode).toBeUndefined();
    const persistedCfg = host.storage.get("slack:config:v1") as {
      teamLinks?: Record<string, { identityMode?: string }>;
    };
    expect(persistedCfg.teamLinks?.["t-legacy"]?.identityMode).toBe("per_agent");

    // New member joining legacy team queues pending_oauth; new member joining fresh team does NOT!
    await runtime.bridge.handleSessionUpdated({
      id: "s-ben",
      name: "ben",
      teamId: "t-legacy",
      kind: "agent",
    });
    await runtime.bridge.handleSessionUpdated({
      id: "s-kai",
      name: "kai",
      teamId: "t-fresh",
      kind: "agent",
    });

    expect(runtime.getConfig().agentIdentities?.["t-legacy:ben"]?.status).toBe("pending_oauth");
    expect(runtime.getConfig().agentIdentities?.["t-fresh:kai"]).toBeUndefined();
  });

  it("setup wizard passes exact previewed threadIds to slack.backfillTeam so newly arrived threads cannot swap in", async () => {
    const team: Team = {
      id: "t-pin",
      name: "gamma",
      boardChannel: "hq/gamma",
      createdAt: new Date().toISOString(),
    };
    const threads = new Map<string, SlackBoardThread>([
      [
        "msg_previewed_1",
        {
          root: {
            id: "msg_previewed_1",
            channel: "hq/gamma",
            text: "Previewed historical thread",
            createdAt: "2026-12-09T10:00:00.000Z",
            by: { name: "operator" },
          },
          replies: [],
        },
      ],
    ]);

    const secretStore = new MemorySecretStore({
      botToken: "xoxb-hub-pin",
      appToken: "xapp-1-hub-pin",
    });
    const channelPosts: Array<{ channel: string; text: string }> = [];
    const api = new SlackApiClient({
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === "conversations.list") {
          return new Response(
            JSON.stringify({ ok: true, channels: [{ id: "C_GAMMA", name: "gamma", is_private: true }] }),
            { status: 200 },
          );
        }
        if (method === "conversations.open") {
          return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_PIN" } }), { status: 200 });
        }
        if (method === "chat.postMessage") {
          channelPosts.push({ channel: String(body.channel), text: String(body.text) });
          return new Response(
            JSON.stringify({ ok: true, channel: body.channel, ts: `1765379000.00000${channelPosts.length}` }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/pin", messages: [] }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });

    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_PIN",
          workspaceTeamId: "T_PIN",
          hubAppId: "A_HUB_PIN",
          hubBotUserId: "U_HUB_PIN",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
        },
      },
      teams: [{ id: team.id, name: team.name, boardChannel: team.boardChannel }],
      sessions: [],
      threads,
    });

    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore,
      api,
      sleep: async () => {},
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    await runtime.activate();
    cleanups.push(() => runtime.dispose());

    const backfillRpcCalls: Array<Record<string, unknown>> = [];
    const daemonClient: SlackWizardDaemonClient = {
      async snapshot(): Promise<DaemonSnapshot> {
        return {
          daemonPid: 1,
          hostAlias: "local",
          sessions: [],
          teams: [team],
          hosts: [],
          harnesses: [],
          boardConfigured: true,
          pluginViews: [],
          plugins: [
            {
              id: "slack",
              name: "hq2 Slack",
              version: "0.1.0",
              host: "daemon",
              enabled: true,
              linked: false,
              source: "local",
              permissions: ["network", "approval-control", "exec", "board", "session-control"],
              state: "active",
            },
          ],
        };
      },
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "plugin.rpc") {
          if (params?.method === "slack.backfillTeam") {
            backfillRpcCalls.push((params.params ?? {}) as Record<string, unknown>);
          }
          return await host.callRpc<T>(String(params?.method), params?.params);
        }
        return {} as T;
      },
    };

    const lines = ["1", "1"];
    await runSlackSetupWizard({
      client: daemonClient,
      api,
      out: () => {},
      promptLine: async () => lines.shift() ?? "",
      promptConfirm: async (question, defaultYes = true) => {
        if (question.includes("Backfill recent Board threads")) {
          // Simulate a brand-new Board thread arriving AFTER preview and BEFORE confirmation!
          threads.set("msg_unpreviewed_new", {
            root: {
              id: "msg_unpreviewed_new",
              channel: "hq/gamma",
              text: "Unpreviewed brand-new thread",
              createdAt: "2026-12-10T11:59:00.000Z",
              by: { name: "operator" },
            },
            replies: [],
          });
          return true;
        }
        return defaultYes;
      },
    });

    // Real backfill call received the exact previewed threadIds and did NOT post the unpreviewed thread!
    expect(backfillRpcCalls).toHaveLength(2);
    expect(backfillRpcCalls[0]?.dryRun).toBe(true);
    expect(backfillRpcCalls[1]?.threadIds).toEqual(["msg_previewed_1"]);
    const gammaPosts = channelPosts.filter((p) => p.channel === "C_GAMMA");
    expect(gammaPosts).toHaveLength(1);
    expect(gammaPosts[0]!.text).toContain("Previewed historical thread");
  });

  it("preserves durable pendingThreadMaterializations floor across 429 + restart + second live reply and recovers single-429 pending materializations on reconnect", async () => {
    const linkedAt = new Date(50_000).toISOString();
    const makeMsg = (id: string, tick: number, threadId?: string): SlackBoardMessage => ({
      id,
      channel: "hq/demo",
      text: id,
      createdAt: new Date(tick * 1000).toISOString(),
      ...(threadId ? { threadId, parentId: threadId } : {}),
      by: { name: "neon", profile: "demo-neon" },
    });

    // Sub-case A: first-live hits 429 -> restart -> second-live arrives -> restart -> replayOutboundBoundThreads recovers first-live without duplicating second-live or posting older!
    {
      const root = makeMsg("design", 10);
      const older = makeMsg("older", 30, root.id);
      const firstLive = makeMsg("first-live", 60, root.id);
      const secondLive = makeMsg("second-live", 70, root.id);
      const thread: SlackBoardThread = { root, replies: [older] };
      const threads = new Map<string, SlackBoardThread>([[root.id, thread]]);
      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let refusals = 1;
      let tsSeq = 1;

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-pm1",
        appToken: "xapp-1-hub-pm1",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            if (refusals > 0) {
              refusals--;
              return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
                status: 429,
                headers: { "Retry-After": "1" },
              });
            }
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `90.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/pm1", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_PM1",
            workspaceTeamId: "T_PM1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              demo: {
                teamId: "demo",
                teamName: "demo",
                boardChannel: "hq/demo",
                slackChannelId: "C_PM1",
                identityMode: "hub_only",
                linkedAt,
                transport: "local_socket",
              },
            },
          },
        },
        threads,
      });

      // Boot 1: first-live hits 429 on root materialization -> pending floor durably saved!
      const rt1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 90_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await rt1.activate();
      thread.replies.push(firstLive);
      await rt1.bridge.handleOutboundBoardMessage(root.id, firstLive);
      expect(rt1.getConfig().pendingThreadMaterializations?.[root.id]).toMatchObject({
        messageId: "first-live",
        createdAt: firstLive.createdAt,
      });
      await rt1.dispose();

      // Boot 2: second-live arrives (notice we test bridge directly after normalizeConfig restore, without catchUp firing before second-live!)
      const rt2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 91_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      // Load persisted config via activate with no botToken or check via direct bridge?
      // Here we verify full persistence through normalizeConfig by clearing slackUserId? Better: run catchUp on Boot 3 after second-live!
      // Instead, test Boot 2 using bridge directly on cloned persisted config (matching restart before reconnect):
      const savedAfterBoot1 = structuredClone(host.storage.get("slack:config:v1"));
      await host.ctx.storage.set("slack:config:v1", savedAfterBoot1);
      // Activate rt2 while socket hasn't replayed yet -> wait: activate() calls catchUpLinkedChannels() when slackUserId && teamLinks exist,
      // which ALREADY recovers pendingThreadMaterializations on reconnect! Let's verify Sub-case B for activate() recovery,
      // and test Sub-case A with a clean bridge restart where second-live arrives BEFORE replayOutboundBoundThreads!
      await rt2.dispose();

      // Sub-case A exact ordering: restart -> second-live arrives BEFORE replayOutboundBoundThreads -> restart -> replayOutboundBoundThreads!
      let durableCfg = structuredClone(savedAfterBoot1) as Record<string, unknown>;
      let liveCfg = structuredClone(durableCfg);
      const { SlackChannelBridge } = await import("../plugins/slack/src/bridge.js");
      const makeBridge = () => {
        liveCfg = structuredClone(durableCfg);
        return new SlackChannelBridge({
          ctx: host.ctx,
          api,
          secretStore,
          now: () => 92_000,
          sleep: async () => {},
          getConfig: () => liveCfg as unknown as import("../plugins/slack/src/types.js").SlackPluginConfig,
          saveConfig: async () => {
            durableCfg = structuredClone(liveCfg);
          },
        });
      };

      const b2 = makeBridge();
      thread.replies.push(secondLive);
      await b2.handleOutboundBoardMessage(root.id, secondLive);
      const b3 = makeBridge();
      await b3.replayOutboundBoundThreads();
      await b3.backfillTeam({ teamId: "demo", threadIds: [root.id], maxRepliesPerThread: 1, delayMs: 0 });

      const sent = posts.map((p) => p.text);
      expect(sent.filter((s) => s === "design")).toHaveLength(1);
      expect(sent.filter((s) => s === "first-live")).toHaveLength(1);
      expect(sent.filter((s) => s === "second-live")).toHaveLength(1);
      expect(sent).not.toContain("older");
    }

    // Sub-case B: single 429 with NO second reply -> cold runtime.activate() recovers pending materialization + first-live via normalizeConfig!
    {
      const root = makeMsg("solo", 10);
      const older = makeMsg("solo-older", 30, root.id);
      const firstLive = makeMsg("solo-first", 60, root.id);
      const thread: SlackBoardThread = { root, replies: [older] };
      const threads = new Map<string, SlackBoardThread>([[root.id, thread]]);
      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let refusals = 1;
      let tsSeq = 1;

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-pm2",
        appToken: "xapp-1-hub-pm2",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            if (refusals > 0) {
              refusals--;
              return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
                status: 429,
                headers: { "Retry-After": "1" },
              });
            }
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `95.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/pm2", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_PM2",
            workspaceTeamId: "T_PM2",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              demo: {
                teamId: "demo",
                teamName: "demo",
                boardChannel: "hq/demo",
                slackChannelId: "C_PM2",
                identityMode: "hub_only",
                linkedAt,
                transport: "local_socket",
              },
            },
          },
        },
        threads,
      });

      const rt1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 90_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await rt1.activate();
      thread.replies.push(firstLive);
      await rt1.bridge.handleOutboundBoardMessage(root.id, firstLive);
      expect(posts).toHaveLength(0);
      await rt1.dispose();

      // Restart through full runtime.activate() (tests normalizeConfig persistence + automatic recovery!)
      const rt2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 95_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await rt2.activate();
      cleanups.push(() => rt2.dispose());

      expect(posts.map((p) => p.text)).toEqual(["solo", "solo-first"]);
      expect(rt2.getConfig().pendingThreadMaterializations?.[root.id]).toBeUndefined();
    }
  });

  it("durable per-binding delivery watermark survives MAX_OUTBOUND_DELIVERIES FIFO turnover on both untruncated and truncated backfill", async () => {
    const linkedAt = new Date(50_000).toISOString();
    const makeMsg = (id: string, tick: number, threadId?: string): SlackBoardMessage => ({
      id,
      channel: "hq/demo",
      text: id,
      createdAt: new Date(tick * 1000).toISOString(),
      ...(threadId ? { threadId, parentId: threadId } : {}),
      by: { name: "neon", profile: "demo-neon" },
    });

    for (const truncate of [false, true]) {
      const root = makeMsg("design", 10);
      const designThread: SlackBoardThread = {
        root,
        replies: [makeMsg("older", 30, root.id), makeMsg("kept", 45, root.id)],
      };
      const busyRoot = makeMsg("busy", 80);
      const busyThread: SlackBoardThread = { root: busyRoot, replies: [] };
      const threads = new Map<string, SlackBoardThread>([
        [root.id, designThread],
        [busyRoot.id, busyThread],
      ]);

      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let tsSeq = 1;
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-fifo",
        appToken: "xapp-1-hub-fifo",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `90.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/fifo", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_FIFO",
            workspaceTeamId: "T_FIFO",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              demo: {
                teamId: "demo",
                teamName: "demo",
                boardChannel: "hq/demo",
                slackChannelId: "C_FIFO",
                identityMode: "hub_only",
                linkedAt,
                transport: "local_socket",
              },
            },
          },
        },
        threads,
      });

      const rt1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 90_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await rt1.activate();

      await rt1.bridge.backfillTeam({
        teamId: "demo",
        threadIds: [root.id],
        maxRepliesPerThread: truncate ? 1 : 10,
        delayMs: 0,
      });

      // Flood MAX_OUTBOUND_DELIVERIES receipts in another thread to age out all "design" receipts via FIFO!
      await rt1.bridge.handleOutboundBoardMessage(busyRoot.id, busyRoot);
      for (let i = 0; i < MAX_OUTBOUND_DELIVERIES; i++) {
        const r = makeMsg(`other-${i}`, 100 + i, busyRoot.id);
        busyThread.replies.push(r);
        await rt1.bridge.handleOutboundBoardMessage(busyRoot.id, r);
      }
      expect(rt1.getConfig().outboundDeliveries?.["design"]).toBeUndefined();
      expect(rt1.getConfig().outboundDeliveries?.["kept"]).toBeUndefined();
      await rt1.dispose();

      // Add a single brand-new reply while offline, then cold restart via runtime.activate() + replay!
      const next = makeMsg("new-while-offline", 5000, root.id);
      designThread.replies.push(next);
      const before = posts.length;

      const rt2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 5_100_000,
        sleep: async () => {},
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await rt2.activate();
      cleanups.push(() => rt2.dispose());

      const replayed = posts.slice(before);
      expect(replayed).toHaveLength(1);
      expect(replayed[0]!.text).toBe("new-while-offline");
      expect(replayed[0]!.thread_ts).toBe("90.000001");
    }
  });

  it("never advances contiguous delivery cursor from a single live notification so offline replies still replay under both replay-first and live-first ordering", async () => {
    const linkedAt = new Date(50_000).toISOString();
    const makeMsg = (id: string, tick: number, threadId?: string): SlackBoardMessage => ({
      id,
      channel: "hq/demo",
      text: id,
      createdAt: new Date(tick * 1000).toISOString(),
      ...(threadId ? { threadId, parentId: threadId } : {}),
      by: { name: "neon", profile: "demo-neon" },
    });

    const { SlackChannelBridge } = await import("../plugins/slack/src/bridge.js");

    for (const liveFirst of [false, true]) {
      const root = makeMsg("design", 10);
      const older = makeMsg("older", 30, root.id);
      const thread: SlackBoardThread = { root, replies: [older] };
      const threads = new Map<string, SlackBoardThread>([[root.id, thread]]);
      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let tsSeq = 1;

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-gap",
        appToken: "xapp-1-hub-gap",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `90.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/gap", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({ threads });
      let durableCfg: import("../plugins/slack/src/types.js").SlackPluginConfig = {
        channelMappings: [],
        activeCards: {},
        digestEnabled: false,
        teamLinks: {
          demo: {
            teamId: "demo",
            teamName: "demo",
            boardChannel: "hq/demo",
            slackChannelId: "C_GAP",
            linkedAt,
            identityMode: "hub_only",
            transport: "local_socket",
          },
        },
      };
      let liveCfg = structuredClone(durableCfg);
      const restartBridge = () => {
        liveCfg = structuredClone(durableCfg);
        return new SlackChannelBridge({
          ctx: host.ctx,
          api,
          secretStore,
          now: () => 90_000,
          sleep: async () => {},
          getConfig: () => liveCfg,
          saveConfig: async () => {
            durableCfg = structuredClone(liveCfg);
          },
        });
      };

      // 1. Bind & backfill initial thread (`design` + `older`)
      let b = restartBridge();
      await b.backfillTeam({
        teamId: "demo",
        threadIds: ["design"],
        maxRepliesPerThread: 10,
        delayMs: 0,
      });

      // 2. Reply written while disconnected, then restart
      const offline = makeMsg("written-while-offline", 60, "design");
      thread.replies.push(offline);
      b = restartBridge();

      // 3. Either replay first OR live notification first!
      const live = makeMsg("written-after-restart", 70, "design");
      if (!liveFirst) {
        await b.replayOutboundBoundThreads();
      }
      thread.replies.push(live);
      await b.handleOutboundBoardMessage("design", live);

      if (liveFirst) {
        // Lone live notification must NOT advance deliveredThroughMessageId past `older`!
        const binding = Object.values(liveCfg.threadBindings ?? {})[0]!;
        expect(binding.deliveredThroughMessageId).toBe("older");
        expect(binding.deliveredAfterWatermarkIds).toContain("written-after-restart");
      }

      // 4. Catch-up replay delivers `written-while-offline` cleanly and compacts the watermark!
      await b.replayOutboundBoundThreads();
      // 5. Subsequent cold restart replay produces ZERO duplicates!
      await restartBridge().replayOutboundBoundThreads();

      const actual = posts.map((p) => p.text);
      const expected = ["design", "older", offline.id, live.id];
      expect(actual).toHaveLength(expected.length);
      for (const id of expected) {
        expect(actual).toContain(id);
      }

      // After ordered replay, contiguous watermark reached `written-after-restart` and pruned deliveredAfterWatermarkIds!
      const finalBinding = Object.values(durableCfg.threadBindings ?? {})[0]!;
      expect(finalBinding.deliveredThroughMessageId).toBe("written-after-restart");
      expect(finalBinding.deliveredAfterWatermarkIds).toBeUndefined();
    }
  });

  it("compacts deliveredAfterWatermarkIds periodically, preserves all 2,001 unretired IDs if boardReadThread throws, and never skips an offline gap", async () => {
    const { SlackChannelBridge, WATERMARK_COMPACT_THRESHOLD } = await import(
      "../plugins/slack/src/bridge.js"
    );
    const linkedAt = new Date(50_000).toISOString();
    const makeMsg = (id: string, tick: number, threadId?: string): SlackBoardMessage => ({
      id,
      text: id,
      channel: "hq/demo",
      createdAt: new Date(tick * 1_000).toISOString(),
      ...(threadId ? { threadId, parentId: threadId } : {}),
    });

    // Subcase A: 2,001 live replies with healthy boardReadThread -> compacts periodically, cold replay posts ONLY `offline`
    // Subcase B: 2,001 live replies while boardReadThread throws -> preserves all 2,001 IDs durably (including across normalizeConfig!), zero duplicates on recovery
    for (const failReadsDuringLive of [false, true]) {
      const root = makeMsg("design", 10);
      const older = makeMsg("older", 30, root.id);
      const thread: SlackBoardThread = { root, replies: [older] };
      const threads = new Map<string, SlackBoardThread>([[root.id, thread]]);
      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let tsSeq = 1;
      let boardReadThrows = false;
      let boardReadCalls = 0;

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-retain",
        appToken: "xapp-1-hub-retain",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `90.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/retain", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const baseHost = createFakeHost({ threads });
      const ctxWithFlakyRead: SlackPluginHostContext = {
        ...baseHost.ctx,
        async boardReadThread(id: string) {
          boardReadCalls++;
          if (boardReadThrows) {
            throw new Error("transient board read outage");
          }
          return threads.get(id) ?? null;
        },
      };

      let durableCfg: import("../plugins/slack/src/types.js").SlackPluginConfig = {
        channelMappings: [],
        activeCards: {},
        digestEnabled: false,
        teamLinks: {
          demo: {
            teamId: "demo",
            teamName: "demo",
            boardChannel: "hq/demo",
            slackChannelId: "C_RETAIN",
            linkedAt,
            identityMode: "hub_only",
            transport: "local_socket",
          },
        },
      };
      let liveCfg = structuredClone(durableCfg);
      const restartBridge = () => {
        liveCfg = structuredClone(durableCfg);
        return new SlackChannelBridge({
          ctx: ctxWithFlakyRead,
          api,
          secretStore,
          now: () => 90_000,
          sleep: async () => {},
          getConfig: () => liveCfg,
          saveConfig: async () => {
            durableCfg = liveCfg;
          },
        });
      };

      const b = restartBridge();
      await b.backfillTeam({
        teamId: "demo",
        threadIds: ["design"],
        maxRepliesPerThread: 10,
        delayMs: 0,
      });

      boardReadThrows = failReadsDuringLive;
      const liveCount = 2_001;
      let maxObservedUnretired = 0;
      for (let i = 0; i < liveCount; i++) {
        const reply = makeMsg(`live-${i}`, 100 + i, root.id);
        thread.replies.push(reply);
        await b.handleOutboundBoardMessage(root.id, reply);
        const curLen = Object.values(liveCfg.threadBindings ?? {})[0]?.deliveredAfterWatermarkIds?.length ?? 0;
        if (curLen > maxObservedUnretired) maxObservedUnretired = curLen;
      }

      const preReplayBinding = Object.values(durableCfg.threadBindings ?? {})[0]!;
      if (!failReadsDuringLive) {
        // Healthy boardReadThread compacts every WATERMARK_COMPACT_THRESHOLD deliveries!
        expect(maxObservedUnretired).toBeLessThan(WATERMARK_COMPACT_THRESHOLD);
        expect(preReplayBinding.deliveredThroughMessageId).toBe("live-1999");
        expect(preReplayBinding.deliveredAfterWatermarkIds).toEqual(["live-2000"]);
      } else {
        // Outage during live traffic MUST preserve all 2,001 unretired IDs without lossy truncation!
        expect(preReplayBinding.deliveredAfterWatermarkIds).toHaveLength(liveCount);
        expect(preReplayBinding.deliveredAfterWatermarkIds?.[0]).toBe("live-0");
        expect(preReplayBinding.deliveredAfterWatermarkIds?.[liveCount - 1]).toBe("live-2000");
        // Verify server.ts `normalizeConfig` preserves all 2,001 unretired IDs across plugin reload!
        const reloadHost = createFakeHost({
          initialStorage: { "slack:config:v1": structuredClone(durableCfg) },
          threads,
        });
        const reloadedRuntime = createSlackPluginRuntime(reloadHost.ctx, {
          secretStore: new MemorySecretStore({}),
          api,
          sleep: async () => {},
        });
        await reloadedRuntime.activate();
        cleanups.push(() => reloadedRuntime.dispose());
        const normalizedCfg = reloadedRuntime.getConfig();
        expect(
          Object.values(normalizedCfg.threadBindings ?? {})[0]?.deliveredAfterWatermarkIds,
        ).toHaveLength(liveCount);
        expect(
          Object.values(normalizedCfg.threadBindings ?? {})[0]?.deliveredAfterWatermarkIds?.[0],
        ).toBe("live-0");
        // Also ensure bounded retry cadence during outage (~8 attempts over 2,001 messages, not 1,750!)
        expect(boardReadCalls).toBeLessThan(20);
      }

      // Recover boardReadThread, append one offline reply, and run cold replay after restart!
      boardReadThrows = false;
      const beforeReplayCount = posts.length;
      expect(beforeReplayCount).toBe(liveCount + 2);
      const offline = makeMsg("offline", 100 + liveCount, root.id);
      thread.replies.push(offline);

      await restartBridge().replayOutboundBoundThreads();
      const replayedTexts = posts.slice(beforeReplayCount).map((p) => p.text);
      expect(replayedTexts).toEqual(["offline"]);

      const finalBinding = Object.values(durableCfg.threadBindings ?? {})[0]!;
      expect(finalBinding.deliveredThroughMessageId).toBe("offline");
      expect(finalBinding.deliveredAfterWatermarkIds).toBeUndefined();
    }

    // Subcase C: Offline gap before >= WATERMARK_COMPACT_THRESHOLD live replies MUST NOT be skipped by compaction!
    {
      const root = makeMsg("design-gap", 10);
      const older = makeMsg("older", 30, root.id);
      const thread: SlackBoardThread = { root, replies: [older] };
      const threads = new Map<string, SlackBoardThread>([[root.id, thread]]);
      const posts: Array<{ text: string; thread_ts?: string }> = [];
      let tsSeq = 1;

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-gap-compact",
        appToken: "xapp-1-hub-gap-compact",
      });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            posts.push({
              text: String(body.text).split("\n")[0]!,
              thread_ts: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
            });
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `91.${String(tsSeq++).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/gapc", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({ threads });
      let durableCfg: import("../plugins/slack/src/types.js").SlackPluginConfig = {
        channelMappings: [],
        activeCards: {},
        digestEnabled: false,
        teamLinks: {
          demo: {
            teamId: "demo",
            teamName: "demo",
            boardChannel: "hq/demo",
            slackChannelId: "C_GAPC",
            linkedAt,
            identityMode: "hub_only",
            transport: "local_socket",
          },
        },
      };
      let liveCfg = structuredClone(durableCfg);
      const restartBridge = () => {
        liveCfg = structuredClone(durableCfg);
        return new SlackChannelBridge({
          ctx: host.ctx,
          api,
          secretStore,
          now: () => 91_000,
          sleep: async () => {},
          getConfig: () => liveCfg,
          saveConfig: async () => {
            durableCfg = liveCfg;
          },
        });
      };

      const b = restartBridge();
      await b.backfillTeam({
        teamId: "demo",
        threadIds: [root.id],
        maxRepliesPerThread: 10,
        delayMs: 0,
      });

      // An unseen offline reply sits at tick 60, followed by > WATERMARK_COMPACT_THRESHOLD live replies!
      const offlineGap = makeMsg("offline-gap", 60, root.id);
      thread.replies.push(offlineGap);

      const burstCount = WATERMARK_COMPACT_THRESHOLD + 10;
      for (let i = 0; i < burstCount; i++) {
        const reply = makeMsg(`burst-${i}`, 100 + i, root.id);
        thread.replies.push(reply);
        await b.handleOutboundBoardMessage(root.id, reply);
      }

      // Compaction ran at WATERMARK_COMPACT_THRESHOLD but stopped strictly before `offline-gap`!
      const midBinding = Object.values(durableCfg.threadBindings ?? {})[0]!;
      expect(midBinding.deliveredThroughMessageId).toBe("older");
      expect(midBinding.deliveredAfterWatermarkIds).toHaveLength(burstCount);

      // Replay delivers ONLY `offline-gap`, duplicates 0 of the burst replies, and then compacts completely!
      const beforeReplay = posts.length;
      await restartBridge().replayOutboundBoundThreads();
      expect(posts.slice(beforeReplay).map((p) => p.text)).toEqual(["offline-gap"]);

      const afterBinding = Object.values(durableCfg.threadBindings ?? {})[0]!;
      expect(afterBinding.deliveredThroughMessageId).toBe(`burst-${burstCount - 1}`);
      expect(afterBinding.deliveredAfterWatermarkIds).toBeUndefined();
    }
  });

  it("never advances watermark from BoardRouter cached outage fallback, paginates hosted HTTP threads past 1,000 messages, and preserves verified prefix across transient later-page 503", async () => {
    const { BoardRouter } = await import("../src/daemon/board-router.js");
    const { SlackChannelBridge } = await import("../plugins/slack/src/bridge.js");

    const uuid = "11111111-2222-3333-4444-555555555555";
    const rootId = `msg_${uuid}_1`;
    const makeHostedMsg = (seq: number, text: string) => ({
      id: `msg_${uuid}_${seq}`,
      channel: "hq/demo",
      sequence: seq,
      text,
      createdAt: new Date(1_700_000_000_000 + seq * 1_000).toISOString(),
      ...(seq > 1 ? { threadId: rootId, parentId: rootId } : {}),
    });
    type HostedMsg = ReturnType<typeof makeHostedMsg>;

    const createRouterEndpoint = (
      history: HostedMsg[],
      transport: "http" | "cli",
      opts?: { failPageCursorOnce?: string },
    ) => {
      let available = true;
      let failCursorOnce = opts?.failPageCursorOnce;
      const router = new BoardRouter({
        useDirectHttp: transport === "http",
        boardConfig: {
          url: "https://api.vercel.com/v1/messageboard/boards/brd_11111111-1111-1111-1111-111111111111?teamId=team_test",
        },
        tokenProvider: () => "fixture-token",
        runner: async (_cmd: string, args: string[]) => {
          if (!available || transport === "http") throw new Error("Board unavailable");
          const data = args.includes(rootId)
            ? { message: history[0], replies: history.slice(1) }
            : { threads: [{ message: history[0], last: history.at(-1), replies: history.length - 1 }] };
          return { stdout: JSON.stringify(data), stderr: "" };
        },
        fetchImpl: (async (input: string | URL) => {
          const url = new URL(String(input));
          if (!available) return new Response("{}", { status: 503 });
          if (url.pathname.endsWith("/channels")) {
            return Response.json({ channels: [{ id: "C", name: "hq/demo" }] });
          }
          if (!url.pathname.endsWith("/messages")) {
            return Response.json({ thread: { channelId: "C", messageCount: history.length } });
          }
          const cursorParam = url.searchParams.get("cursor");
          if (failCursorOnce && cursorParam === failCursorOnce) {
            failCursorOnce = undefined;
            return new Response("{}", { status: 503 });
          }
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const after = Number(url.searchParams.get("after") ?? 0);
          const cursor = Number(cursorParam ?? after);
          if (url.searchParams.get("order") === "desc") {
            return Response.json({ messages: [...history].reverse().slice(0, limit) });
          }
          const messages = history.slice(cursor, cursor + limit);
          return Response.json({
            messages,
            cursor: cursor + messages.length < history.length ? String(cursor + messages.length) : null,
          });
        }) as unknown as typeof fetch,
      });
      return {
        router,
        setAvailable: (v: boolean) => {
          available = v;
        },
      };
    };

    const createBridgeHarness = (
      boardReadThread: NonNullable<SlackPluginHostContext["boardReadThread"]>,
    ) => {
      let savedCfg: import("../plugins/slack/src/types.js").SlackPluginConfig = {
        channelMappings: [],
        activeCards: {},
        digestEnabled: false,
        teamLinks: {
          demo: {
            teamId: "demo",
            teamName: "demo",
            boardChannel: "hq/demo",
            slackChannelId: "C_HIST",
            identityMode: "hub_only",
            transport: "local_socket",
            linkedAt: new Date(1_600_000_000_000).toISOString(),
          },
        },
      };
      let liveCfg = structuredClone(savedCfg);
      const posts: string[] = [];
      const secretStore = new MemorySecretStore({ botToken: "xoxb-hist", appToken: "xapp-hist" });
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            posts.push(String(body.text).split("\n")[0]!);
            return new Response(
              JSON.stringify({
                ok: true,
                channel: body.channel,
                ts: `90.${String(posts.length).padStart(6, "0")}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const host = createFakeHost();
      const restart = () => {
        liveCfg = structuredClone(savedCfg);
        return new SlackChannelBridge({
          ctx: { ...host.ctx, boardReadThread },
          api,
          secretStore,
          now: () => 1_701_000_000_000,
          sleep: async () => {},
          getConfig: () => liveCfg,
          saveConfig: async () => {
            savedCfg = liveCfg;
          },
        });
      };
      return { restart, posts, getSavedCfg: () => savedCfg };
    };

    // Case 1: Cached outage fallback must NEVER advance watermark over an offline gap!
    {
      const history = [makeHostedMsg(1, "root")];
      const net = createRouterEndpoint(history, "cli");
      const harness = createBridgeHarness((id, opts) => net.router.readThread(id, opts));
      const b = harness.restart();
      await b.handleOutboundBoardMessage(rootId, history[0]!);
      history.push(makeHostedMsg(2, "offline"), makeHostedMsg(3, "live"));
      await b.handleOutboundBoardMessage(rootId, history[2]!);

      // listThreads caches only [root, latest] — simulating partial cache during outage
      await net.router.listThreads({ fresh: true });
      net.setAvailable(false);
      await harness.restart().replayOutboundBoundThreads();

      // Watermark MUST NOT advance past the gap during the outage
      const midBinding = Object.values(harness.getSavedCfg().threadBindings ?? {})[0]!;
      expect(midBinding.deliveredThroughMessageId).toBeUndefined();
      expect(midBinding.deliveredAfterWatermarkIds).toContain(history[2]!.id);

      // Recovery: next catch-up delivers `offline` once with zero duplicates!
      net.setAvailable(true);
      await harness.restart().replayOutboundBoundThreads();
      expect(harness.posts).toEqual(["root", "live", "offline"]);
      const finalBinding = Object.values(harness.getSavedCfg().threadBindings ?? {})[0]!;
      expect(finalBinding.deliveredThroughMessageId).toBe(history[2]!.id);
      expect(finalBinding.deliveredAfterWatermarkIds).toBeUndefined();
    }

    // Case 2: Hosted HTTP pagination past 1,000 messages reaches message 1,001 cleanly!
    {
      const total = 1_001;
      const history = [makeHostedMsg(1, "root")];
      const net = createRouterEndpoint(history, "http");
      const harness = createBridgeHarness((id, opts) => net.router.readThread(id, opts));
      const b = harness.restart();
      await b.handleOutboundBoardMessage(rootId, history[0]!);
      for (let seq = 2; seq < total; seq++) {
        const item = makeHostedMsg(seq, `live-${seq}`);
        history.push(item);
        await b.handleOutboundBoardMessage(rootId, item);
      }
      history.push(makeHostedMsg(total, "offline-1001"));
      const before = harness.posts.length;
      expect(before).toBe(total - 1);

      await harness.restart().replayOutboundBoundThreads();
      await harness.restart().replayOutboundBoundThreads();
      expect(harness.posts.slice(before)).toEqual(["offline-1001"]);
    }

    // Case 3: Transient later-page 503 preserves verified contiguous prefix and resumes cleanly!
    {
      const total = 250;
      const history = [makeHostedMsg(1, "root")];
      const net = createRouterEndpoint(history, "http", { failPageCursorOnce: "200" });
      const harness = createBridgeHarness((id, opts) => net.router.readThread(id, opts));
      const b = harness.restart();
      await b.handleOutboundBoardMessage(rootId, history[0]!);
      for (let seq = 2; seq < total; seq++) {
        const item = makeHostedMsg(seq, `live-${seq}`);
        history.push(item);
        await b.handleOutboundBoardMessage(rootId, item);
      }
      history.push(makeHostedMsg(total, "offline-250"));
      const before = harness.posts.length;

      // Catch-up #1: pages 0..1 (1..200) succeed, page 2 (cursor=200) returns 503 once!
      await harness.restart().replayOutboundBoundThreads();
      const midBinding = Object.values(harness.getSavedCfg().threadBindings ?? {})[0]!;
      expect(midBinding.deliveredThroughMessageId).toBe(`msg_${uuid}_200`);
      expect(midBinding.deliveredAfterWatermarkIds).toContain(`msg_${uuid}_249`);
      expect(harness.posts.length).toBe(before);

      // Catch-up #2: resumes from after=msg_..._200, delivers ONLY offline-250, and compacts!
      await harness.restart().replayOutboundBoundThreads();
      expect(harness.posts.slice(before)).toEqual(["offline-250"]);
      const finalBinding = Object.values(harness.getSavedCfg().threadBindings ?? {})[0]!;
      expect(finalBinding.deliveredThroughMessageId).toBe(`msg_${uuid}_250`);
      expect(finalBinding.deliveredAfterWatermarkIds).toBeUndefined();
    }
  });
});

describe("Startup catch-up never blocks plugin activation", () => {
  // hq2d marks a plugin failed if activation takes over 10 s, and then stops routing
  // Board events and host calls to it. A large Slack catch-up backlog used to do exactly
  // that, leaving the bridge dead between restarts.
  it("activates while catch-up is still running when awaitStartupRecovery is false, and still runs catch-up", async () => {
    const host = createFakeHost({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_OP_SLOW",
          workspaceTeamId: "T_SLOW",
          hubBotUserId: "U_HUB_SLOW",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
          teamLinks: {
            "t-slow": {
              teamId: "t-slow",
              teamName: "core",
              boardChannel: "hq/core",
              slackChannelId: "C_SLOW",
              slackChannelName: "core",
              identityMode: "hub_only",
              linkedAt: "2026-12-10T12:00:00.000Z",
              transport: "local_socket",
            },
          },
        },
      },
    });
    const api = new SlackApiClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/slow", messages: [] }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore: new MemorySecretStore({ botToken: "xoxb-slow", appToken: "xapp-1-slow" }),
      api,
      webSocketFactory: (url) => new FakeWebSocket(url),
    });
    cleanups.push(() => runtime.dispose());

    let catchUpCalls = 0;
    let finishCatchUp!: () => void;
    runtime.bridge.catchUpLinkedChannels = () => {
      catchUpCalls += 1;
      return new Promise<void>((resolve) => {
        finishCatchUp = resolve;
      });
    };

    const activated = await Promise.race([
      runtime.activate({ awaitStartupRecovery: false }).then(() => "activated" as const),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
    ]);
    expect(activated).toBe("activated");
    expect(catchUpCalls).toBeGreaterThanOrEqual(1);
    finishCatchUp();
  });
});
