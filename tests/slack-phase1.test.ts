import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import {
  runSlackPersonasSyncWizard,
  runSlackSetupWizard,
  type SlackWizardDaemonClient,
} from "../src/cli/slack-wizard.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { saveGlobalHq2Config } from "../src/daemon/config.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import { PluginHost } from "../src/daemon/plugins/plugin-host.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { OPERATOR_ONLY_PLUGIN_CLI_ERROR } from "../src/shared/plugin-protocol.js";
import type { AgentSession, BoardMessage, DaemonEvent, DaemonSnapshot, Team } from "../src/shared/protocol.js";
import {
  BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE,
  MAX_INBOUND_DELIVERIES,
  SAFE_DM_PAIRING_HINT,
} from "../plugins/slack/src/bridge.js";
import {
  buildIdentityAppManifest,
  buildSlackAppManifest,
  DEFAULT_SLACK_BOT_EVENTS,
  DEFAULT_SLACK_BOT_SCOPES,
} from "../plugins/slack/src/manifest.js";
import { startLocalSlackOAuthServer } from "../plugins/slack/src/oauth-server.js";
import {
  FileSecretStore,
  MacKeychainSecretStore,
  redactSecretsInText,
  redactSlackToken,
  validateConfigAccessToken,
  validateConfigRefreshToken,
  type SecretCommandRunner,
  type SlackSecretStore,
} from "../plugins/slack/src/secrets.js";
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

function makeTempDir(prefix = "hq2-slack-p1-"): string {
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
      this.tokens.agentTokens = { ...(this.tokens.agentTokens ?? {}), ...patch.agentTokens };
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

interface FakeHostOptions {
  initialStorage?: Record<string, unknown>;
  teams?: SlackTeamInfo[];
  sessions?: SlackAgentSessionInfo[];
  onStorageSet?: (key: string, value: unknown) => Promise<void> | void;
  onBoardPost?: (params: {
    channel: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }) => Promise<SlackBoardMessage | null> | SlackBoardMessage | null;
  onBoardReply?: (params: {
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }) => Promise<SlackBoardMessage | null> | SlackBoardMessage | null;
  pendingInteractions?: import("../plugins/slack/src/types.js").SlackPendingInteractionItem[];
  threadsById?: Record<string, { root: SlackBoardMessage; replies: SlackBoardMessage[] }>;
}

function createFakeHost(options?: FakeHostOptions) {
  const storageMap = new Map<string, unknown>(Object.entries(options?.initialStorage ?? {}));
  const eventHandlers = new Set<(e: SlackDaemonEvent) => void | Promise<void>>();
  const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  const boardPosts: Array<{
    channel: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }> = [];
  const boardReplies: Array<{
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }> = [];
  const logs: string[] = [];
  let msgSeq = 1;

  const ctx: SlackPluginHostContext = {
    pluginId: "slack",
    onSessionEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    async respondApprovalOnce() {
      return { status: "answered" };
    },
    async getPluginApprovalConfig() {
      return { enabled: true };
    },
    async listPendingInteractions() {
      return options?.pendingInteractions ?? [];
    },
    async listTeams() {
      return options?.teams ?? [];
    },
    async listSessions() {
      return options?.sessions ?? [];
    },
    async boardReadThread(threadId) {
      return options?.threadsById?.[threadId] ?? null;
    },
    async boardPost(params) {
      boardPosts.push(params);
      if (options?.onBoardPost) {
        return await options.onBoardPost(params);
      }
      const id = `msg_root_${msgSeq++}`;
      return {
        id,
        channel: params.channel,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
        by: params.asProfile ? { profile: params.asProfile } : { name: "you" },
      } satisfies SlackBoardMessage;
    },
    async boardReply(params) {
      boardReplies.push(params);
      if (options?.onBoardReply) {
        return await options.onBoardReply(params);
      }
      const id = `msg_reply_${msgSeq++}`;
      return {
        id,
        channel: "hq/hq2-improve",
        threadId: params.threadId,
        parentId: params.threadId,
        text: params.text,
        createdAt: new Date().toISOString(),
        labels: params.labels,
        by: params.asProfile ? { profile: params.asProfile } : { name: "you" },
      } satisfies SlackBoardMessage;
    },
    registerRpc(method, handler) {
      rpcHandlers.set(method, handler);
    },
    handleCli() {
      // registered by runtime
    },
    storage: {
      async get<T = unknown>(key: string) {
        return storageMap.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        if (options?.onStorageSet) {
          await options.onStorageSet(key, value);
        }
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
    ctx,
    storageMap,
    boardPosts,
    boardReplies,
    rpcHandlers,
    logs,
    async emitEvent(event: SlackDaemonEvent) {
      for (const h of eventHandlers) {
        await h(event);
      }
    },
    async callRpc<T = unknown>(method: string, params?: unknown): Promise<T> {
      const fn = rpcHandlers.get(method);
      if (!fn) throw new Error(`RPC "${method}" not registered`);
      return (await fn(params)) as T;
    },
  };
}

async function flush(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("Slack Phase 1 — Unified Minimal-Setup Integration", () => {
  describe("1. Extended Secrets, Config Token Rotation & Redaction", () => {
    it("redacts xoxe.xoxp-, xoxe-, xoxb-, xapp-, xoxp- and rotates config tokens cleanly", async () => {
      const cfgAccess = "xoxe.xoxp-1-secret-access-token";
      const cfgRefresh = "xoxe-1-secret-refresh-token";
      const botTok = "xoxb-111-222-secret-bot";
      const appTok = "xapp-1-A111-secret-app";
      const userTok = "xoxp-999-secret-user";

      expect(validateConfigAccessToken(cfgAccess)).toBe(cfgAccess);
      expect(validateConfigRefreshToken(cfgRefresh)).toBe(cfgRefresh);
      expect(redactSlackToken(cfgAccess)).toBe("xoxe.xoxp-[REDACTED]");
      expect(redactSlackToken(cfgRefresh)).toBe("xoxe-[REDACTED]");
      expect(redactSlackToken(botTok)).toBe("xoxb-[REDACTED]");
      expect(redactSlackToken(appTok)).toBe("xapp-[REDACTED]");
      expect(redactSlackToken(userTok)).toBe("xoxp-[REDACTED]");

      const raw = `Leaked ${cfgAccess} ${cfgRefresh} ${botTok} ${appTok} ${userTok}`;
      const scrubbed = redactSecretsInText(raw);
      expect(scrubbed).toBe("Leaked [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]");
      for (const secret of [cfgAccess, cfgRefresh, botTok, appTok, userTok]) {
        expect(scrubbed).not.toContain(secret);
      }

      // Extended FileSecretStore supports hub, config, and per-agent tokens + deleteAgentToken
      const fileStore = new FileSecretStore(join(makeTempDir(), "secrets.json"));
      await fileStore.save({
        botToken: botTok,
        appToken: appTok,
        configAccessToken: cfgAccess,
        configRefreshToken: cfgRefresh,
        configTokenExpiresAt: 1_900_000_000_000,
        agentTokens: {
          "t1:neon": { botToken: "xoxb-neon-111" },
          "t1:astra": { botToken: "xoxb-astra-222" },
        },
      });
      const loaded = await fileStore.load();
      expect(loaded.configAccessToken).toBe(cfgAccess);
      expect(loaded.configRefreshToken).toBe(cfgRefresh);
      expect(loaded.agentTokens?.["t1:neon"]?.botToken).toBe("xoxb-neon-111");
      expect(loaded.agentTokens?.["t1:astra"]?.botToken).toBe("xoxb-astra-222");

      await fileStore.deleteAgentToken("t1:neon");
      const afterDelete = await fileStore.load();
      expect(afterDelete.agentTokens?.["t1:neon"]).toBeUndefined();
      expect(afterDelete.agentTokens?.["t1:astra"]?.botToken).toBe("xoxb-astra-222");

      // MacKeychainSecretStore writes config & agent tokens via stdin only (never argv)
      const keychainStoreMap = new Map<string, string>();
      const keychainCalls: Array<{ args: string[]; stdin?: string }> = [];
      const runner: SecretCommandRunner = async (_cmd, args, opts) => {
        keychainCalls.push({ args: [...args], stdin: opts?.stdin });
        if (args[0] === "-i") {
          for (const line of (opts?.stdin ?? "").split("\n")) {
            const add = line.match(/^add-generic-password -U -a "([^"]+)" -s "([^"]+)" -w "(.+)"$/);
            if (add) {
              keychainStoreMap.set(`${add[2]}:${add[1]}`, add[3]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
            }
            const del = line.match(/^delete-generic-password -a "([^"]+)" -s "([^"]+)"$/);
            if (del) {
              keychainStoreMap.delete(`${del[2]}:${del[1]}`);
            }
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "find-generic-password") {
          const acc = args[args.indexOf("-a") + 1]!;
          const svc = args[args.indexOf("-s") + 1]!;
          const val = keychainStoreMap.get(`${svc}:${acc}`);
          if (!val) return { stdout: "", stderr: "could not be found", exitCode: 44 };
          return { stdout: `${val}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      };
      const macStore = new MacKeychainSecretStore({ service: "hq2.slack.p1", runner });
      await macStore.save({
        configRefreshToken: cfgRefresh,
        agentTokens: { "t1:neon": { botToken: "xoxb-neon-mac" } },
      });
      for (const call of keychainCalls) {
        expect(call.args.join(" ")).not.toContain(cfgRefresh);
        expect(call.args.join(" ")).not.toContain("xoxb-neon-mac");
      }
      expect((await macStore.load()).agentTokens?.["t1:neon"]?.botToken).toBe("xoxb-neon-mac");

      // tooling.tokens.rotate converts Slack epoch seconds to ms
      const rotateFetch = (async (input: string | URL, init?: RequestInit) => {
        expect(String(input)).toContain("/tooling.tokens.rotate");
        expect(String(init?.body ?? "")).toContain(`refresh_token=${encodeURIComponent(cfgRefresh)}`);
        return new Response(
          JSON.stringify({
            ok: true,
            token: "xoxe.xoxp-1-rotated-access",
            refresh_token: "xoxe-1-rotated-refresh",
            exp: 1_800_000_000,
            team_id: "T_ROT",
            user_id: "U_ROT",
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;
      const api = new SlackApiClient({ fetchImpl: rotateFetch });
      const rotated = await api.rotateConfigToken(cfgRefresh);
      expect(rotated).toEqual({
        token: "xoxe.xoxp-1-rotated-access",
        refreshToken: "xoxe-1-rotated-refresh",
        expiresAt: 1_800_000_000_000,
        teamId: "T_ROT",
        userId: "U_ROT",
      });
    });

    it("builds Hub manifest with channel/thread/DM scopes & events and lightweight Identity App manifest with socket_mode_enabled: false", () => {
      const hub = buildSlackAppManifest({
        redirectUrls: ["http://localhost:41234/slack/oauth/callback"],
      });
      expect(hub.oauth_config.redirect_urls).toEqual(["http://localhost:41234/slack/oauth/callback"]);
      expect(hub.oauth_config.scopes.bot).toEqual([...DEFAULT_SLACK_BOT_SCOPES]);
      expect(hub.settings.event_subscriptions?.bot_events).toEqual([...DEFAULT_SLACK_BOT_EVENTS]);
      expect(hub.settings.socket_mode_enabled).toBe(true);

      const idApp = buildIdentityAppManifest({
        agentName: "neon",
        teamName: "hq2-improve",
        redirectUrls: ["http://localhost:41234/slack/oauth/callback"],
      });
      expect(idApp.settings.socket_mode_enabled).toBe(false);
      expect(idApp.features.bot_user.display_name).toBe("neon");
      expect(idApp.oauth_config.scopes.bot).toEqual(["chat:write"]);
      expect(idApp.oauth_config.redirect_urls).toEqual(["http://localhost:41234/slack/oauth/callback"]);
    });
  });

  describe("2. Localhost OAuth Server + Interactive 1-Command Setup Wizard & Manual Fallback", () => {
    it("enforces CSRF state validation on localhost OAuth callback and completes full wizard end-to-end", async () => {
      // 1. Direct CSRF & success test on real localhost server
      const server = await startLocalSlackOAuthServer();
      cleanups.push(() => server.close());
      expect(server.port).toBeGreaterThan(0);
      expect(server.redirectUri).toBe(`http://localhost:${server.port}/slack/oauth/callback`);

      const flow = server.createFlow();
      const waiting = flow.waitForCode(5_000);
      waiting.catch(() => {});

      // Bad state -> HTTP 400 and MUST NOT resolve the pending flow
      const badRes = server.dispatchCallback(`${server.redirectUri}?code=evil_code&state=wrong_state`);
      expect(badRes.status).toBe(400);
      expect(badRes.body).toContain("Invalid OAuth State");

      // Missing state -> HTTP 400
      const missingRes = server.dispatchCallback(`${server.redirectUri}?code=evil_code`);
      expect(missingRes.status).toBe(400);

      // Wrong path -> HTTP 404
      const notFoundRes = server.dispatchCallback(`http://localhost:${server.port}/wrong/path`);
      expect(notFoundRes.status).toBe(404);

      // Valid state -> HTTP 200 and resolves with code
      const goodRes = server.dispatchCallback(`${server.redirectUri}?code=good_code_123&state=${flow.state}`);
      expect(goodRes.status).toBe(200);
      expect(goodRes.body).toContain("Connected to hq2");
      expect(await waiting).toEqual({ code: "good_code_123", state: flow.state, metadata: {} });

      // 2. End-to-end interactive wizard with real localhost OAuth server + simulated Slack Web API
      const team: Team = {
        id: "t-improve",
        name: "hq2-improve",
        boardChannel: "hq/hq2-improve",
        createdAt: new Date().toISOString(),
      };
      const neonSession: AgentSession = {
        id: "s-neon",
        name: "neon",
        teamId: team.id,
        boardProfile: "hq2-improve-neon",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: "/tmp",
        tmuxSession: "tmux-neon",
        desiredState: "running",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      };

      const secretStore = new MemorySecretStore();
      const createdManifests: Array<{ name: string; redirectUrls?: string[]; socketMode: boolean }> = [];
      const invitedCalls: Array<{ channel: string; users: string }> = [];
      const oauthFormBodies: string[] = [];
      const dmPosts: Array<{ channel: string; text: string }> = [];
      let appSeq = 1;

      const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = url.split("/").pop() ?? "";
        if (method === "tooling.tokens.rotate") {
          return new Response(
            JSON.stringify({
              ok: true,
              token: "xoxe.xoxp-1-wizard-access",
              refresh_token: "xoxe-1-wizard-refresh-next",
              exp: Math.floor(Date.now() / 1000) + 3600,
              team_id: "T_WIZ",
            }),
            { status: 200 },
          );
        }
        if (method === "apps.manifest.create") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            manifest: {
              display_information: { name: string };
              oauth_config: { redirect_urls?: string[] };
              settings: { socket_mode_enabled: boolean };
            };
          };
          createdManifests.push({
            name: body.manifest.display_information.name,
            redirectUrls: body.manifest.oauth_config.redirect_urls,
            socketMode: body.manifest.settings.socket_mode_enabled,
          });
          const id = appSeq++;
          return new Response(
            JSON.stringify({
              ok: true,
              app_id: id === 1 ? "A_HUB" : `A_AGENT_${id}`,
              credentials: {
                client_id: `CID_${id}`,
                client_secret: `CSEC_${id}`,
              },
            }),
            { status: 200 },
          );
        }
        if (method === "oauth.v2.access") {
          const bodyStr = String(init?.body ?? "");
          oauthFormBodies.push(bodyStr);
          const params = new URLSearchParams(bodyStr);
          const cid = params.get("client_id");
          const isHub = cid === "CID_1";
          return new Response(
            JSON.stringify({
              ok: true,
              access_token: isHub ? "xoxb-hub-wizard-111" : "xoxb-neon-wizard-222",
              bot_user_id: isHub ? "U_HUB_BOT" : "U_NEON_BOT",
              team: { id: "T_WIZ", name: "Wizard Workspace" },
              authed_user: { id: "U_OPERATOR_1" },
            }),
            { status: 200 },
          );
        }
        if (method === "auth.test") {
          const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? "");
          const isNeon = authHeader.includes("xoxb-neon");
          return new Response(
            JSON.stringify({
              ok: true,
              user_id: isNeon ? "U_NEON_BOT" : "U_HUB_BOT",
              bot_id: isNeon ? "B_NEON" : "B_HUB",
              team_id: "T_WIZ",
              team: "Wizard Workspace",
            }),
            { status: 200 },
          );
        }
        if (method === "conversations.list") {
          return new Response(JSON.stringify({ ok: true, channels: [] }), { status: 200 });
        }
        if (method === "conversations.create") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
          return new Response(
            JSON.stringify({ ok: true, channel: { id: "C_IMPROVE", name: body.name, is_private: true } }),
            { status: 200 },
          );
        }
        if (method === "conversations.invite") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; users: string };
          invitedCalls.push(body);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (method === "conversations.open") {
          return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_1" } }), { status: 200 });
        }
        if (method === "chat.postMessage") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; text: string };
          dmPosts.push({ channel: body.channel, text: body.text });
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: "1700000001.000001" }), { status: 200 });
        }
        if (method === "apps.connections.open") {
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/ws" }), { status: 200 });
        }
        if (method === "conversations.history" || method === "conversations.replies") {
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, error: `unhandled_${method}` }), { status: 200 });
      }) as unknown as typeof fetch;

      const api = new SlackApiClient({ fetchImpl });
      const host = createFakeHost({
        teams: [{ id: team.id, name: team.name, boardChannel: team.boardChannel }],
        sessions: [{ id: neonSession.id, name: neonSession.name, teamId: team.id, boardProfile: neonSession.boardProfile }],
      });
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      let approvalsEnabled = false;
      const daemonClient: SlackWizardDaemonClient = {
        async snapshot(): Promise<DaemonSnapshot> {
          return {
            daemonPid: 1,
            hostAlias: "local",
            sessions: [neonSession],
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
          if (method === "config.setPluginApprovals") {
            approvalsEnabled = Boolean(params?.enabled);
            return { enabled: approvalsEnabled } as T;
          }
          return {} as T;
        },
      };

      const secretAnswers = [
        "xoxe-1-initial-refresh-token", // App Config Refresh Token
        "xapp-1-A_HUB-socket-token",    // Single Hub xapp- token
      ];
      const lineAnswers = [
        "1", // Pick team #1 (hq2-improve)
        "0", // Create private #hq2-improve channel
      ];
      const openedUrls: string[] = [];
      let wizardOAuthServer: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;

      const wizardRes = await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          wizardOAuthServer = await startLocalSlackOAuthServer();
          return wizardOAuthServer;
        },
        promptSecret: async () => secretAnswers.shift() ?? "",
        promptLine: async () => lineAnswers.shift() ?? "",
        promptConfirm: async () => true,
        openUrl: async (authUrl) => {
          openedUrls.push(authUrl);
          // Simulate clicking "Allow" in browser -> redirects to exact localhost callback with state
          const parsed = new URL(authUrl);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          queueMicrotask(() => {
            wizardOAuthServer?.dispatchCallback(
              `${redirectUri}?code=oauth_code_${openedUrls.length}&state=${state}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      expect(wizardRes.mode).toBe("oauth");
      expect(wizardRes.hubAppId).toBe("A_HUB");
      expect(wizardRes.pairedUserId).toBe("U_OPERATOR_1");
      expect(wizardRes.linkedTeam?.slackChannelId).toBe("C_IMPROVE");
      expect(wizardRes.provisionedAgents).toEqual(["neon"]);
      expect(wizardRes.testDmSent).toBe(true);
      expect(approvalsEnabled).toBe(true);

      // Both manifests received the exact same ephemeral localhost redirect_url!
      expect(createdManifests).toHaveLength(2);
      expect(createdManifests[0]!.socketMode).toBe(true);
      expect(createdManifests[1]!.socketMode).toBe(false); // Identity App -> zero xapp- needed!
      expect(createdManifests[0]!.redirectUrls?.[0]).toMatch(/^http:\/\/localhost:\d+\/slack\/oauth\/callback$/);
      expect(createdManifests[1]!.redirectUrls).toEqual(createdManifests[0]!.redirectUrls);

      // oauth.v2.access used form-urlencoded
      expect(oauthFormBodies).toHaveLength(2);
      expect(oauthFormBodies[0]).toContain("client_id=CID_1");
      expect(oauthFormBodies[1]).toContain("client_id=CID_2");

      // Auto-invited paired operator + Neon bot into #hq2-improve
      expect(invitedCalls.length).toBeGreaterThanOrEqual(1);
      const allInvitedUsers = invitedCalls
        .filter((c) => c.channel === "C_IMPROVE")
        .flatMap((c) => c.users.split(","));
      expect(allInvitedUsers).toContain("U_OPERATOR_1");
      expect(allInvitedUsers).toContain("U_NEON_BOT");
      expect(wizardRes.teamReadiness).toBe("ready");
      expect(wizardRes.pendingAgents).toEqual([]);

      // Secrets stored properly (Hub + rotated config token + per-agent xoxb-)
      const savedSecrets = await secretStore.load();
      expect(savedSecrets.botToken).toBe("xoxb-hub-wizard-111");
      expect(savedSecrets.appToken).toBe("xapp-1-A_HUB-socket-token");
      expect(savedSecrets.configRefreshToken).toBe("xoxe-1-wizard-refresh-next");
      expect(savedSecrets.agentTokens?.["t-improve:neon"]?.botToken).toBe("xoxb-neon-wizard-222");
      expect(dmPosts.some((d) => d.text.includes("connection verified"))).toBe(true);
    });

    it("falls back cleanly to manual token setup + challenge pairing when localhost OAuth server is unavailable", async () => {
      const secretStore = new MemorySecretStore();
      const sockets: FakeWebSocket[] = [];
      const fetchImpl = (async (input: string | URL) => {
        const method = String(input).split("/").pop() ?? "";
        if (method === "auth.test") {
          return new Response(
            JSON.stringify({ ok: true, user_id: "U_HUB", bot_id: "B_HUB", team_id: "T_MAN", team: "Manual WS" }),
            { status: 200 },
          );
        }
        if (method === "apps.connections.open") {
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/manual" }), { status: 200 });
        }
        if (method === "conversations.open") {
          return new Response(JSON.stringify({ ok: true, channel: { id: "D_MAN_1" } }), { status: 200 });
        }
        if (method === "chat.postMessage") {
          return new Response(JSON.stringify({ ok: true, channel: "D_MAN_1", ts: "1700000002.000001" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, channels: [], messages: [] }), { status: 200 });
      }) as unknown as typeof fetch;

      const api = new SlackApiClient({ fetchImpl });
      const host = createFakeHost();
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const daemonClient: SlackWizardDaemonClient = {
        async snapshot(): Promise<DaemonSnapshot> {
          return {
            daemonPid: 1,
            hostAlias: "local",
            sessions: [],
            teams: [],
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
            const res = await host.callRpc<T>(String(params?.method), params?.params);
            if (params?.method === "slack.startPairingChallenge") {
              // Simulate operator DMing the exact challenge code to @hq2 over Socket Mode
              const code = (res as { code: string }).code;
              queueMicrotask(() => {
                void runtime.handleEventsApi({
                  team_id: "T_MAN",
                  event_id: "Ev_PAIR_1",
                  event: {
                    type: "message",
                    channel: "D_MAN_1",
                    channel_type: "im",
                    user: "U_MANUAL_OP",
                    text: code,
                    ts: "1700000001.100000",
                  },
                });
              });
            }
            return res;
          }
          return {} as T;
        },
      };

      const secretAnswers = [
        "",                        // Blank refresh token -> manual fallback
        "xoxb-manual-bot-111",     // Manual xoxb-
        "xapp-1-manual-app-222",   // Manual xapp-
      ];

      const res = await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          throw new Error("EADDRINUSE localhost blocked");
        },
        promptSecret: async () => secretAnswers.shift() ?? "",
        promptLine: async () => "",
        promptConfirm: async () => true,
        sleep: async () => flush(15),
        pairingTimeoutMs: 3_000,
      });

      expect(res.mode).toBe("manual");
      expect(res.pairedUserId).toBe("U_MANUAL_OP");
      expect(res.testDmSent).toBe(true);
    });
  });

  describe("3. Verified Operator Pairing Security (No Auto-Pair on Random DM)", () => {
    it("rejects unauthenticated random DM 'hi' and NEVER sends an approval card or sets slackUserId", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-1",
        appToken: "xapp-1-hub-1",
      });
      const postedMessages: Array<{ channel: string; text: string; blocks?: unknown[] }> = [];
      const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        if (method === "chat.postMessage") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            channel: string;
            text: string;
            blocks?: unknown[];
          };
          postedMessages.push(body);
          return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: "1700000010.000001" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/ws", messages: [] }), { status: 200 });
      }) as unknown as typeof fetch;

      const host = createFakeHost();
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api: new SlackApiClient({ fetchImpl }),
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Random attacker DMs "hi" while unpaired
      await runtime.handleEventsApi({
        team_id: "T_ATTACK",
        event_id: "Ev_RAND_1",
        event: {
          type: "message",
          channel: "D_ATTACKER",
          channel_type: "im",
          user: "U_ATTACKER",
          text: "hi",
          ts: "1700000010.000001",
        },
      });
      expect(runtime.getConfig().slackUserId).toBeUndefined();

      // Even if an interaction.requested fires immediately after, NO approval card is sent!
      await runtime.handleEvent({
        type: "interaction.requested",
        sessionId: "s-1",
        agentName: "neon",
        teamId: "t-1",
        teamName: "core",
        host: "local",
        singleActionEligible: true,
        interaction: {
          id: "int-sec-1",
          kind: "permission",
          toolName: "Bash",
          title: "Run tests?",
          detail: "bun test",
          options: [
            { id: "allow", label: "Allow once", decision: "allow" },
            { id: "deny", label: "Deny", decision: "deny" },
          ],
          requestedAt: new Date().toISOString(),
        },
      });
      // Plain greeting may reply ONLY with safe plain-text onboarding hint — ZERO approval cards or blocks!
      expect(postedMessages.every((m) => !m.blocks && m.text === SAFE_DM_PAIRING_HINT)).toBe(true);
      expect(Object.keys(runtime.getConfig().activeCards)).toHaveLength(0);

      // Start short-lived challenge: DMing wrong code does NOT set candidate
      const challenge = await runtime.bridge.startPairingChallenge();
      await runtime.handleEventsApi({
        team_id: "T_REAL",
        event_id: "Ev_WRONG",
        event: {
          type: "message",
          channel: "D_OP",
          channel_type: "im",
          user: "U_OP",
          text: "hi",
          ts: "1700000010.000002",
        },
      });
      expect(runtime.getConfig().pairingChallenge?.candidate).toBeUndefined();

      // DMing exact challenge code records candidate ONLY; STILL NOT paired until local confirmation!
      await runtime.handleEventsApi({
        team_id: "T_REAL",
        event_id: "Ev_GOOD_CODE",
        event: {
          type: "message",
          channel: "D_OP",
          channel_type: "im",
          user: "U_OP",
          text: challenge.code,
          ts: "1700000010.000003",
        },
      });
      expect(runtime.getConfig().pairingChallenge?.candidate?.userId).toBe("U_OP");
      expect(runtime.getConfig().slackUserId).toBeUndefined();

      // Local operator confirmation completes pairing
      const confirmed = await runtime.bridge.confirmPairing({ mode: "challenge" });
      expect(confirmed).toMatchObject({ slackUserId: "U_OP", workspaceTeamId: "T_REAL" });
      expect(runtime.getConfig().slackUserId).toBe("U_OP");
    });
  });

  describe("4. Socket Mode Durable Ingress BEFORE ACK, Idempotency & Reconnect Catch-Up", () => {
    it("awaits durable persistence BEFORE sending Socket Mode envelope ACK and deduplicates redeliveries (1 wake, not 2)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-dur",
        appToken: "xapp-1-hub-dur",
      });
      const sockets: FakeWebSocket[] = [];
      let releaseStorageWrite: (() => void) | null = null;
      let holdNextWrite = false;

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_DUR",
            hubBotUserId: "U_HUB",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "hq2-improve",
                boardChannel: "hq/hq2-improve",
                slackChannelId: "C_DUR",
                linkedAt: new Date().toISOString(),
              },
            },
          },
        },
        onStorageSet: async () => {
          if (holdNextWrite) {
            holdNextWrite = false;
            await new Promise<void>((resolveWrite) => {
              releaseStorageWrite = resolveWrite;
            });
          }
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "apps.connections.open") {
            return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/dur" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url, false);
          sockets.push(ws);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const ws = sockets[0]!;
      ws.emit("open", {});
      ws.receiveFrame({ type: "hello" });
      await flush();

      // Hold the durable storage.set write during ingress
      holdNextWrite = true;
      const envelope = {
        envelope_id: "env-durable-1",
        type: "events_api",
        payload: {
          team_id: "T_DUR",
          event_id: "Ev_DUR_1",
          event: {
            type: "message",
            channel: "C_DUR",
            user: "U_OP",
            text: "Please check build status",
            ts: "1700000100.000100",
          },
        },
      };
      ws.receiveFrame(envelope);
      await flush();

      // CRITICAL: Envelope MUST NOT be ACKed while durable write-ahead persistence is still in progress!
      expect(ws.sent).toEqual([]);

      // Complete durable write -> boardPost + final persistence complete -> NOW ACK is sent!
      releaseStorageWrite!();
      await flush();
      expect(host.boardPosts).toHaveLength(1);
      expect(ws.sent).toEqual([JSON.stringify({ envelope_id: "env-durable-1" })]);

      // Redeliver exact same message under a new envelope_id -> ACKed idempotently with ZERO duplicate wake!
      ws.receiveFrame({ ...envelope, envelope_id: "env-durable-1-retry" });
      await flush();
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardReplies).toHaveLength(0);
      expect(ws.sent).toContain(JSON.stringify({ envelope_id: "env-durable-1-retry" }));
    });

    it("catches up unseen replies on yesterday's root thread via conversations.replies on reconnect (1 wake)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cu",
        appToken: "xapp-1-hub-cu",
      });
      const yesterdayRootTs = "1699900000.000001";
      const offlineReplyTs = "1700000500.000200";
      const sockets: FakeWebSocket[] = [];

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CU",
            hubBotUserId: "U_HUB",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "hq2-improve",
                boardChannel: "hq/hq2-improve",
                slackChannelId: "C_CU",
                linkedAt: "2026-12-08T00:00:00.000Z",
                lastHistoryTs: "1700000000.000000", // newer than yesterday's root!
              },
            },
            threadBindings: {
              [`C_CU:${yesterdayRootTs}`]: {
                slackChannelId: "C_CU",
                rootThreadTs: yesterdayRootTs,
                hq2ThreadId: "msg_yesterday_root",
                teamId: "t-1",
                boardChannel: "hq/hq2-improve",
                lastSeenReplyTs: "1699900050.000001",
                updatedAt: "2026-12-08T00:00:00.000Z",
              },
            },
          },
        },
      });

      const repliesRequests: Array<{ channel: string; ts: string; oldest?: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "apps.connections.open") {
            return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cu" }), { status: 200 });
          }
          if (method === "conversations.history") {
            // Yesterday's root is NOT in recent history!
            return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
          }
          if (method === "conversations.replies") {
            repliesRequests.push({
              channel: String(body.channel),
              ts: String(body.ts),
              oldest: typeof body.oldest === "string" ? body.oldest : undefined,
            });
            const msgs: SlackHistoryMessage[] = [
              { ts: yesterdayRootTs, user: "U_OP", text: "Yesterday's thread" },
              { ts: offlineReplyTs, thread_ts: yesterdayRootTs, user: "U_OP", text: "Follow-up sent while laptop slept" },
            ];
            return new Response(JSON.stringify({ ok: true, messages: msgs }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      expect(repliesRequests.some((r) => r.ts === yesterdayRootTs)).toBe(true);
      expect(host.boardReplies).toHaveLength(1);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: "msg_yesterday_root",
        text: "Follow-up sent while laptop slept",
        labels: { slack_source: `C_CU:${offlineReplyTs}` },
      });

      // Re-running catchUp on another reconnect produces ZERO duplicate replies!
      await runtime.catchUpLinkedChannels();
      expect(host.boardReplies).toHaveLength(1);
    });
  });

  describe("5. Linked Channel Mention Round-Trip, Real Identity Posting & Write-Ahead Outbound Durability", () => {
    it("translates <@U_NEON> -> @hq2/hq2-improve-neon, keeps untagged messages untagged, posts reply via Neon own xoxb-, and suppresses echo loops", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-rt",
        appToken: "xapp-1-hub-rt",
        agentTokens: {
          "t-1:neon": { botToken: "xoxb-neon-own-token" },
        },
      });

      const postedToSlack: Array<{ token: string; channel: string; threadTs?: string; text: string; username?: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const token = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace(/^Bearer\s+/i, "");
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            postedToSlack.push({
              token,
              channel: String(body.channel),
              threadTs: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
              text: String(body.text),
              username: typeof body.username === "string" ? body.username : undefined,
            });
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700000200.00000${postedToSlack.length}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/rt", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_RT",
            hubBotUserId: "U_HUB",
            hubBotId: "B_HUB",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "hq2-improve",
                boardChannel: "hq/hq2-improve",
                slackChannelId: "C_RT",
                linkedAt: new Date().toISOString(),
              },
            },
            agentIdentities: {
              "t-1:neon": {
                agentKey: "t-1:neon",
                sessionId: "s-neon",
                teamId: "t-1",
                teamName: "hq2-improve",
                agentName: "neon",
                boardProfile: "hq2-improve-neon",
                appId: "A_NEON",
                botUserId: "U_NEON",
                botId: "B_NEON",
                status: "active",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // 1. Mention <@U_NEON> (and <@U_HUB>) -> translates to @hq2/hq2-improve-neon, strips <@U_HUB>
      await runtime.handleEventsApi({
        team_id: "T_RT",
        event_id: "Ev_M1",
        event: {
          type: "message",
          channel: "C_RT",
          user: "U_OP",
          text: "<@U_HUB> <@U_NEON> please check the PR",
          ts: "1700000200.000001",
        },
      });
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]!.text).toBe("@hq2/hq2-improve-neon please check the PR");
      expect(host.boardPosts[0]!.labels).toEqual({ slack_source: "C_RT:1700000200.000001" });

      // 2. Untagged message stays untagged so hq2d routes to active point person
      await runtime.handleEventsApi({
        team_id: "T_RT",
        event_id: "Ev_M2",
        event: {
          type: "message",
          channel: "C_RT",
          user: "U_OP",
          text: "Ship the release notes",
          ts: "1700000200.000002",
        },
      });
      expect(host.boardPosts).toHaveLength(2);
      expect(host.boardPosts[1]!.text).toBe("Ship the release notes");

      // 3. Echo suppression: board.message_posted carrying slack_source MUST NOT re-post to Slack
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/hq2-improve",
        threadId: "msg_root_1",
        message: {
          id: "msg_root_1",
          channel: "hq/hq2-improve",
          text: "@hq2/hq2-improve-neon please check the PR",
          createdAt: new Date().toISOString(),
          by: { profile: "hq2-improve-neon" },
          labels: { slack_source: "C_RT:1700000200.000001" },
        },
      });
      expect(postedToSlack).toHaveLength(0);

      // 4. Neon replies on Board -> posted to Slack thread using Neon's OWN xoxb- token!
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/hq2-improve",
        threadId: "msg_root_1",
        message: {
          id: "msg_neon_reply_1",
          channel: "hq/hq2-improve",
          threadId: "msg_root_1",
          text: "PR looks clean, all tests green!",
          createdAt: new Date().toISOString(),
          by: { profile: "hq2-improve-neon", name: "neon" },
        },
      });
      expect(postedToSlack).toHaveLength(1);
      expect(postedToSlack[0]).toEqual({
        token: "xoxb-neon-own-token",
        channel: "C_RT",
        threadTs: "1700000200.000001",
        text: "PR looks clean, all tests green!",
        username: undefined,
      });

      // 5. Slack echoes Neon's bot reply back over Socket Mode -> ZERO loop back to Board!
      await runtime.handleEventsApi({
        team_id: "T_RT",
        event_id: "Ev_BOT_ECHO",
        event: {
          type: "message",
          channel: "C_RT",
          user: "U_NEON",
          bot_id: "B_NEON",
          thread_ts: "1700000200.000001",
          text: "PR looks clean, all tests green!",
          ts: "1700000200.000001",
        },
      });
      expect(host.boardReplies).toHaveLength(0);
    });

    it("enforces outbound write-ahead durability: lost ACK -> uncertain (never double-posts on restart); channel_not_found -> delivery_unavailable", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-wa",
        appToken: "xapp-1-hub-wa",
      });

      let postAttempts = 0;
      let mode: "timeout" | "channel_not_found" = "timeout";
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "chat.postMessage") {
            postAttempts++;
            if (mode === "timeout") {
              throw new Error("network socket hang up after write");
            }
            return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/wa", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_WA",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            threadBindings: {
              "C_WA:1700000300.000001": {
                slackChannelId: "C_WA",
                rootThreadTs: "1700000300.000001",
                hq2ThreadId: "msg_wa_root",
                teamId: "t-1",
                boardChannel: "hq/core",
                updatedAt: new Date().toISOString(),
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();

      // 1. Ambiguous network error -> transitions to "uncertain"
      const msg1: SlackBoardMessage = {
        id: "msg_out_uncertain",
        channel: "hq/core",
        threadId: "msg_wa_root",
        text: "Finished build",
        createdAt: new Date().toISOString(),
        by: { profile: "core-neon", name: "neon" },
      };
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_wa_root",
        message: msg1,
      });
      expect(postAttempts).toBe(1);
      expect(runtime.getConfig().outboundDeliveries?.["msg_out_uncertain"]?.status).toBe("uncertain");
      await runtime.dispose();

      // Simulate daemon restart with persisted storage -> replaying msg1 MUST NOT double-post!
      const restarted = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await restarted.activate();
      cleanups.push(() => restarted.dispose());
      await restarted.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_wa_root",
        message: msg1,
      });
      expect(postAttempts).toBe(1);

      // 2. Definite Slack error channel_not_found -> transitions to "delivery_unavailable"
      mode = "channel_not_found";
      await restarted.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_wa_root",
        message: {
          id: "msg_out_unavail",
          channel: "hq/core",
          threadId: "msg_wa_root",
          text: "Another update",
          createdAt: new Date().toISOString(),
          by: { profile: "core-neon", name: "neon" },
        },
      });
      expect(postAttempts).toBe(2);
      expect(restarted.getConfig().outboundDeliveries?.["msg_out_unavail"]?.status).toBe("delivery_unavailable");
    });
  });

  describe("6. Teammate Lifecycle Sync (Auto-Rotation + apps.manifest.delete + pending_oauth)", () => {
    it("deletes Identity App via apps.manifest.delete (auto-rotating expired config token) on session.removed and queues pending_oauth on session.updated", async () => {
      const nowMs = 1_750_000_000_000;
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-lc",
        appToken: "xapp-1-hub-lc",
        configAccessToken: "xoxe.xoxp-1-expired-access",
        configRefreshToken: "xoxe-1-lc-refresh",
        configTokenExpiresAt: nowMs - 10_000, // expired!
        agentTokens: {
          "t-1:neon": { botToken: "xoxb-neon-lc" },
        },
      });

      const rotatedCalls: string[] = [];
      const deletedApps: Array<{ token: string; appId: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "tooling.tokens.rotate") {
            rotatedCalls.push(String(init?.body ?? ""));
            return new Response(
              JSON.stringify({
                ok: true,
                token: "xoxe.xoxp-1-fresh-access",
                refresh_token: "xoxe-1-lc-refresh-2",
                exp: Math.floor((nowMs + 3_600_000) / 1000),
              }),
              { status: 200 },
            );
          }
          if (method === "apps.manifest.delete") {
            const token = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace(/^Bearer\s+/i, "");
            const body = JSON.parse(String(init?.body ?? "{}")) as { app_id: string };
            deletedApps.push({ token, appId: body.app_id });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/lc", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_LC",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "hq2-improve",
                boardChannel: "hq/hq2-improve",
                slackChannelId: "C_LC",
                identityMode: "per_agent",
                linkedAt: new Date(nowMs).toISOString(),
              },
            },
            agentIdentities: {
              "t-1:neon": {
                agentKey: "t-1:neon",
                sessionId: "s-neon",
                teamId: "t-1",
                teamName: "hq2-improve",
                agentName: "neon",
                boardProfile: "hq2-improve-neon",
                appId: "A_NEON_DELETE_ME",
                botUserId: "U_NEON",
                status: "active",
                createdAt: new Date(nowMs).toISOString(),
                updatedAt: new Date(nowMs).toISOString(),
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => nowMs,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // 1. Removing Neon triggers token rotation + apps.manifest.delete + secret cleanup
      await runtime.handleEvent({ type: "session.removed", sessionId: "s-neon" });
      expect(rotatedCalls).toHaveLength(1);
      expect(deletedApps).toEqual([{ token: "xoxe.xoxp-1-fresh-access", appId: "A_NEON_DELETE_ME" }]);
      expect(runtime.getConfig().agentIdentities?.["t-1:neon"]).toBeUndefined();
      expect((await secretStore.load()).agentTokens?.["t-1:neon"]).toBeUndefined();
      expect((await secretStore.load()).configRefreshToken).toBe("xoxe-1-lc-refresh-2");

      // 2. Adding a new teammate (fable) to the linked team queues pending_oauth cleanly
      await runtime.handleEvent({
        type: "session.updated",
        session: {
          id: "s-fable",
          name: "fable",
          teamId: "t-1",
          boardProfile: "hq2-improve-fable",
        },
      });
      expect(runtime.getConfig().agentIdentities?.["t-1:fable"]).toMatchObject({
        agentKey: "t-1:fable",
        sessionId: "s-fable",
        agentName: "fable",
        status: "pending_oauth",
      });
    });
  });

  describe("7. Operator-Only Guard (Top-Level `hq2 slack` & `plugin.rpc`) + Daemon `board.message_posted`", () => {
    it("blocks mutating top-level `hq2 slack` commands and ALL Slack `plugin.rpc` calls inside managed sessions", async () => {
      const prevSession = process.env.HQ2_SESSION_ID;
      process.env.HQ2_SESSION_ID = "s-agent-guard";
      try {
        for (const args of [
          ["slack", "setup"],
          ["slack", "link", "core", "C123"],
          ["slack", "unlink", "core"],
          ["slack", "backfill", "core"],
          ["slack", "backfill", "core", "--dry-run"],
          ["slack", "personas", "sync"],
          ["slack", "personas", "delete", "t1:neon"],
          ["slack", "clear-tokens"],
          ["slack", "test"],
        ]) {
          await expect(runCli(args)).rejects.toThrow(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
        }
      } finally {
        if (prevSession === undefined) delete process.env.HQ2_SESSION_ID;
        else process.env.HQ2_SESSION_ID = prevSession;
      }

      // Real PluginHost + bundled plugins/slack enforces operator-only guard on plugin.rpc
      const hq2Home = makeTempDir("hq2-rpc-guard-");
      const prevSecrets = process.env.HQ2_SLACK_SECRETS_FILE;
      process.env.HQ2_SLACK_SECRETS_FILE = join(hq2Home, "slack-secrets.json");
      cleanups.push(() => {
        if (prevSecrets === undefined) delete process.env.HQ2_SLACK_SECRETS_FILE;
        else process.env.HQ2_SLACK_SECRETS_FILE = prevSecrets;
      });

      await installPlugin(REPO_SLACK_PLUGIN_DIR, {
        hq2Home,
        link: false,
        approvePermissions: true,
      });

      const host = new PluginHost(
        new HarnessRegistry(hq2Home),
        {
          listSessions: () => [],
          listTeams: () => [],
          wakeSession: async () => {},
          sendKeys: async () => {},
          spawnTeam: async () => {
            throw new Error("unused");
          },
          postBoard: async () => {},
          boardReadThread: async () => null,
          boardPost: async () => null,
          boardReply: async () => null,
          respondApprovalOnce: async () => ({ status: "not_found" }),
          getPluginApprovalConfig: () => ({ enabled: true }),
          listPendingInteractions: () => [],
        },
        { hq2Home },
      );
      cleanups.push(() => host.shutdown());
      await host.startAll();

      // Operator call (no callerSessionId) succeeds
      const state = (await host.invokePluginRpc("slack", "slack.getState", {})) as { configured: boolean };
      expect(state.configured).toBe(false);

      // Agent callerSessionId is refused fail-closed on plugin.rpc!
      await expect(
        host.invokePluginRpc("slack", "slack.getState", {}, { callerSessionId: "s-agent-1" }),
      ).rejects.toThrow(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
      await expect(
        host.invokePluginRpc("slack", "slack.saveHubSetup", { botToken: "xoxb-evil" }, { callerSessionId: "s-agent-1" }),
      ).rejects.toThrow(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
    }, 60_000);

    it("emits board.message_posted from Hq2Daemon on postBoardMessage, replyBoardThread (forwarding labels), and Board polling", async () => {
      const hq2Home = makeTempDir("hq2-daemon-events-");
      const now = new Date().toISOString();
      const team: Team = { id: "t-ev", name: "ev", boardChannel: "hq/ev", createdAt: now };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [], teams: [team], hosts: [] }),
      );
      saveGlobalHq2Config({ board: { url: "https://board.example.test" } }, hq2Home);

      const boardRouter = new BoardRouter({
        boardConfig: { url: "https://board.example.test" },
        runner: async () => ({ stdout: "{}", stderr: "" }),
      });
      const replyLabelsCaptured: Array<Record<string, string> | undefined> = [];
      vi.spyOn(boardRouter, "postMessage").mockImplementation(async (params) => ({
        id: "msg_p1",
        channel: params.channel,
        text: params.text,
        createdAt: now,
        labels: params.labels,
        by: params.asProfile ? { profile: params.asProfile } : { name: "you" },
      }));
      vi.spyOn(boardRouter, "replyToThread").mockImplementation(async (params) => {
        replyLabelsCaptured.push(params.labels);
        return {
          id: "msg_r1",
          channel: "hq/ev",
          threadId: params.threadId,
          parentId: params.threadId,
          text: params.text,
          createdAt: now,
          labels: params.labels,
          by: params.asProfile ? { profile: params.asProfile } : { name: "you" },
        };
      });

      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      const emitted: DaemonEvent[] = [];
      vi.spyOn(daemon.pluginHost, "broadcastEvent").mockImplementation((evt) => {
        emitted.push(evt);
      });

      // 1. Hosted postBoardMessage emits board.message_posted
      await daemon.postBoardMessage("hq/ev", "Root from Slack", { slack_source: "C1:1.1" });
      expect(
        emitted.some(
          (e) =>
            e.type === "board.message_posted" &&
            e.threadId === "msg_p1" &&
            e.message.labels?.slack_source === "C1:1.1",
        ),
      ).toBe(true);

      // 2. Hosted replyBoardThread forwards labels and emits board.message_posted
      await daemon.replyBoardThread("msg_p1", "Reply from Slack", {
        labels: { slack_source: "C1:1.2" },
      });
      expect(replyLabelsCaptured).toEqual([{ slack_source: "C1:1.2" }]);
      expect(
        emitted.some(
          (e) =>
            e.type === "board.message_posted" &&
            e.threadId === "msg_p1" &&
            e.message.id === "msg_r1" &&
            e.message.labels?.slack_source === "C1:1.2",
        ),
      ).toBe(true);

      // 3. Local thread post + reply also preserve labels and emit board.message_posted
      const localRoot = await daemon.postBoardMessage("team:t-ev", "Local Slack root", {
        slack_source: "C1:2.1",
      });
      expect(localRoot?.labels?.slack_source).toBe("C1:2.1");
      const localReply = await daemon.replyBoardThread(localRoot!.id, "Local Slack reply", {
        labels: { slack_source: "C1:2.2" },
      });
      expect(localReply?.labels?.slack_source).toBe("C1:2.2");
      expect(
        emitted.some(
          (e) =>
            e.type === "board.message_posted" &&
            e.threadId === localRoot!.id &&
            e.message.id === localReply!.id &&
            e.message.labels?.slack_source === "C1:2.2",
        ),
      ).toBe(true);

      // 4. Board poll result emits board.message_posted
      const polledMsg: BoardMessage = {
        id: "msg_polled_1",
        channel: "hq/ev",
        threadId: "msg_p1",
        text: "Agent reply observed on poll",
        createdAt: now,
        by: { profile: "ev-neon", name: "neon" },
      };
      await (
        daemon as unknown as {
          processBoardPollResult: (res: { messages: BoardMessage[]; wakeups: unknown[] }) => Promise<void>;
        }
      ).processBoardPollResult({ messages: [polledMsg], wakeups: [] });
      expect(
        emitted.some(
          (e) =>
            e.type === "board.message_posted" &&
            e.threadId === "msg_p1" &&
            e.message.id === "msg_polled_1",
        ),
      ).toBe(true);
    });
  });

  describe("8. Pass 2 Acceptance Cases (A61@1 Rows 1–6, #120/#121/#122)", () => {
    it("Row 1 (#120): rejects cross-workspace OAuth install, enforces strict localhost/PKCE-off, and preserves existing paired approval recipient", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-existing-hub",
        appToken: "xapp-1-existing-hub",
      });
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_EXISTING_OP",
            dmChannelId: "D_EXISTING_OP",
            dmChannelUserId: "U_EXISTING_OP",
            workspaceTeamId: "T_WORKSPACE_A",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });

      const createdManifests: Array<Record<string, unknown>> = [];
      const exchangedRedirectUris: string[] = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "tooling.tokens.rotate") {
            return new Response(
              JSON.stringify({
                ok: true,
                token: "xoxe.xoxp-1-access-a",
                refresh_token: "xoxe-1-refresh-a2",
                exp: Math.floor(Date.now() / 1000) + 3600,
                team_id: "T_WORKSPACE_A",
              }),
              { status: 200 },
            );
          }
          if (method === "apps.manifest.create") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { manifest: Record<string, unknown> };
            createdManifests.push(body.manifest);
            return new Response(
              JSON.stringify({
                ok: true,
                app_id: "A_HUB_NEW",
                credentials: { client_id: "CID_A", client_secret: "CSEC_A" },
              }),
              { status: 200 },
            );
          }
          if (method === "oauth.v2.access") {
            const form = new URLSearchParams(String(init?.body ?? ""));
            exchangedRedirectUris.push(form.get("redirect_uri") ?? "");
            // Wrong browser profile authorized T_WORKSPACE_B instead of T_WORKSPACE_A!
            return new Response(
              JSON.stringify({
                ok: true,
                access_token: "xoxb-wrong-workspace-token",
                bot_user_id: "U_WRONG_BOT",
                team: { id: "T_WORKSPACE_B", name: "Wrong Workspace B" },
                authed_user: { id: "U_OTHER_USER" },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/ws", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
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
            sessions: [],
            teams: [],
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

      let wizardServer: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
      const openedAuthorizeUrls: string[] = [];
      const confirmAnswers = [false]; // Do not reuse existing hub -> attempt fresh OAuth migration

      await expect(
        runSlackSetupWizard({
          client: daemonClient,
          api,
          out: () => {},
          startOAuthServer: async () => {
            wizardServer = await startLocalSlackOAuthServer();
            return wizardServer;
          },
          promptConfirm: async () => confirmAnswers.shift() ?? true,
          promptSecret: async () => "xoxe-1-refresh-workspace-a",
          promptLine: async () => "",
          openUrl: async (url) => {
            openedAuthorizeUrls.push(url);
            const u = new URL(url);
            const redirectUri = u.searchParams.get("redirect_uri")!;
            const state = u.searchParams.get("state")!;
            queueMicrotask(() => {
              wizardServer?.dispatchCallback(`${redirectUri}?code=code_wrong_ws&state=${state}`);
            });
            return true;
          },
          oauthTimeoutMs: 5_000,
        }),
      ).rejects.toThrow(/workspace mismatch/i);

      // Strict localhost redirect_uri across manifest, authorize URL, and oauth.v2.access; PKCE never enabled
      const expectedRedirect = `http://localhost:${wizardServer!.port}/slack/oauth/callback`;
      expect((createdManifests[0] as { oauth_config: { redirect_urls?: string[]; pkce_enabled?: boolean } }).oauth_config.redirect_urls).toEqual([expectedRedirect]);
      expect((createdManifests[0] as { oauth_config: { pkce_enabled?: boolean } }).oauth_config.pkce_enabled).toBeUndefined();
      expect(new URL(openedAuthorizeUrls[0]!).searchParams.get("redirect_uri")).toBe(expectedRedirect);
      expect(exchangedRedirectUris).toEqual([expectedRedirect]);

      // Existing paired approval recipient & tokens were preserved intact!
      expect(runtime.getConfig().slackUserId).toBe("U_EXISTING_OP");
      expect(runtime.getConfig().dmChannelId).toBe("D_EXISTING_OP");
      expect(runtime.getConfig().dmChannelUserId).toBe("U_EXISTING_OP");
      expect((await secretStore.load()).botToken).toBe("xoxb-existing-hub");
    });

    it("Row 2: handles two concurrent DM users safely — plain greeting hints without binding, only exact code creates candidate requiring local confirmation", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-pair2",
        appToken: "xapp-1-hub-pair2",
      });
      const postedDms: Array<{ channel: string; text: string; blocks?: unknown[] }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "chat.postMessage") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              channel: string;
              text: string;
              blocks?: unknown[];
            };
            postedDms.push(body);
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700001000.00000${postedDms.length}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p2", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost();
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const challenge = await runtime.bridge.startPairingChallenge();

      // User A sends plain "hi" -> receives ONLY safe plain-text onboarding hint, NEVER sets candidate or slackUserId!
      await runtime.handleEventsApi({
        team_id: "T_WS",
        event_id: "Ev_USER_A_HI",
        event: {
          type: "message",
          channel: "D_USER_A",
          channel_type: "im",
          user: "U_USER_A",
          text: "hi",
          ts: "1700001000.000001",
        },
      });
      expect(runtime.getConfig().pairingChallenge?.candidate).toBeUndefined();
      expect(runtime.getConfig().slackUserId).toBeUndefined();
      expect(postedDms).toHaveLength(1);
      expect(postedDms[0]).toEqual({
        channel: "D_USER_A",
        text: SAFE_DM_PAIRING_HINT,
        blocks: undefined,
      });

      // User A tries clicking an approval button -> ignored fail-closed
      const respondSpy = vi.spyOn(host.ctx, "respondApprovalOnce");
      await runtime.handleInteractive({
        type: "block_actions",
        user: { id: "U_USER_A" },
        channel: { id: "D_USER_A" },
        message: { ts: "1700001000.000001" },
        actions: [{ action_id: "hq2_approval_allow_once", value: JSON.stringify({ sessionId: "s1", interactionId: "i1" }) }],
      });
      expect(respondSpy).not.toHaveBeenCalled();

      // User B DMs the exact short-lived challenge code -> becomes candidate ONLY (still not bound!)
      await runtime.handleEventsApi({
        team_id: "T_WS",
        event_id: "Ev_USER_B_CODE",
        event: {
          type: "message",
          channel: "D_USER_B",
          channel_type: "im",
          user: "U_USER_B",
          text: challenge.code,
          ts: "1700001000.000002",
        },
      });
      expect(runtime.getConfig().pairingChallenge?.candidate).toEqual({
        userId: "U_USER_B",
        teamId: "T_WS",
      });
      expect(runtime.getConfig().slackUserId).toBeUndefined();

      // Explicit local confirmation binds User B cleanly
      const confirmed = await runtime.bridge.confirmPairing({ mode: "challenge" });
      expect(confirmed).toMatchObject({ slackUserId: "U_USER_B", workspaceTeamId: "T_WS" });
      expect(runtime.getConfig().slackUserId).toBe("U_USER_B");
    });

    it("Row 3 (#121): handles installed_needs_invite resume (invite-only retry), partial/ready team readiness, 10-app limit, and admin approval states", async () => {
      const team: Team = {
        id: "t-res",
        name: "resilience",
        boardChannel: "hq/resilience",
        createdAt: new Date().toISOString(),
      };
      const makeSession = (id: string, name: string): AgentSession => ({
        id,
        name,
        teamId: team.id,
        boardProfile: `resilience-${name}`,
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
      const fable = makeSession("s-fable", "fable");

      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-res",
        appToken: "xapp-1-hub-res",
        configAccessToken: "xoxe.xoxp-1-res",
        configRefreshToken: "xoxe-1-res",
        configTokenExpiresAt: Date.now() + 3_600_000,
      });

      let failNeonInvite = true;
      let failAstraWithAppLimit = true;
      let failFableWithAdminApproval = false;
      const manifestCreateNames: string[] = [];
      const inviteAttempts: Array<{ channel: string; users: string }> = [];
      let appSeq = 1;

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "apps.manifest.create") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              manifest: { display_information: { name: string } };
            };
            const name = body.manifest.display_information.name;
            manifestCreateNames.push(name);
            if (name === "astra" && failAstraWithAppLimit) {
              return new Response(JSON.stringify({ ok: false, error: "free_team_app_limit_exceeded" }), { status: 200 });
            }
            if (name === "fable" && failFableWithAdminApproval) {
              return new Response(JSON.stringify({ ok: false, error: "admin_approval_required" }), { status: 200 });
            }
            const id = appSeq++;
            return new Response(
              JSON.stringify({
                ok: true,
                app_id: `A_${name.toUpperCase()}_${id}`,
                credentials: { client_id: `CID_${name}`, client_secret: `CSEC_${name}` },
              }),
              { status: 200 },
            );
          }
          if (method === "oauth.v2.access") {
            const form = new URLSearchParams(String(init?.body ?? ""));
            const cid = form.get("client_id") ?? "";
            const name = cid.replace(/^CID_/, "");
            return new Response(
              JSON.stringify({
                ok: true,
                access_token: `xoxb-${name}-tok`,
                bot_user_id: `U_${name.toUpperCase()}`,
                team: { id: "T_RES", name: "Resilience WS" },
                authed_user: { id: "U_OP_RES" },
              }),
              { status: 200 },
            );
          }
          if (method === "auth.test") {
            const token = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace(/^Bearer\s+/i, "");
            const match = token.match(/^xoxb-([a-z]+)-/);
            const name = match?.[1] ?? "hub";
            return new Response(
              JSON.stringify({
                ok: true,
                user_id: `U_${name.toUpperCase()}`,
                bot_id: `B_${name.toUpperCase()}`,
                team_id: "T_RES",
                team: "Resilience WS",
              }),
              { status: 200 },
            );
          }
          if (method === "conversations.list") {
            return new Response(
              JSON.stringify({ ok: true, channels: [{ id: "C_RES", name: "resilience", is_private: true }] }),
              { status: 200 },
            );
          }
          if (method === "conversations.invite") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; users: string };
            inviteAttempts.push(body);
            if (body.users === "U_NEON" && failNeonInvite) {
              throw new Error("ECONNRESET transient drop before invite");
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "conversations.open") {
            return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_RES" } }), { status: 200 });
          }
          if (method === "chat.postMessage") {
            return new Response(JSON.stringify({ ok: true, channel: "D_OP_RES", ts: "1700002000.000001" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/res", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_RES",
            workspaceTeamId: "T_RES",
            hubAppId: "A_HUB_RES",
            hubBotUserId: "U_HUB",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
        teams: [{ id: team.id, name: team.name, boardChannel: team.boardChannel }],
        sessions: [
          { id: neon.id, name: neon.name, teamId: team.id, boardProfile: neon.boardProfile },
          { id: astra.id, name: astra.name, teamId: team.id, boardProfile: astra.boardProfile },
          { id: fable.id, name: fable.name, teamId: team.id, boardProfile: fable.boardProfile },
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
            sessions: [neon, astra, fable],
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

      const printedLines: string[] = [];
      let wizardServer: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
      const lineAnswers = ["1", "1"]; // Select team #1, existing channel #1 (#resilience)

      // Pass A: Neon OAuth succeeds -> invite drops (installed_needs_invite); Astra hits 10-app limit -> Astra & Fable marked app_limit_reached
      const resA = await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: (l) => printedLines.push(l),
        startOAuthServer: async () => {
          wizardServer = await startLocalSlackOAuthServer();
          return wizardServer;
        },
        promptConfirm: async () => true, // Reuse existing Hub
        promptLine: async () => lineAnswers.shift() ?? "",
        openUrl: async (url) => {
          const u = new URL(url);
          queueMicrotask(() => {
            wizardServer?.dispatchCallback(
              `${u.searchParams.get("redirect_uri")!}?code=c_ok&state=${u.searchParams.get("state")!}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      // Upfront display noted 1 Hub + 3 teammates & Slack Free 10-app limit
      expect(printedLines.join("\n")).toContain("10");
      expect(printedLines.join("\n")).toContain("1 Hub");
      expect(resA.teamReadiness).toBe("partial");
      expect(resA.pendingAgents).toEqual(["neon", "astra", "fable"]);
      expect(runtime.getConfig().agentIdentities?.["t-res:neon"]?.status).toBe("installed_needs_invite");
      expect(runtime.getConfig().agentIdentities?.["t-res:astra"]?.status).toBe("app_limit_reached");
      expect(runtime.getConfig().agentIdentities?.["t-res:fable"]?.status).toBe("app_limit_reached");
      expect((await secretStore.load()).agentTokens?.["t-res:neon"]?.botToken).toBe("xoxb-neon-tok");

      // Pass B: Connectivity recovers + workspace upgraded, EXCEPT Fable requires admin approval
      failNeonInvite = false;
      failAstraWithAppLimit = false;
      failFableWithAdminApproval = true;
      manifestCreateNames.length = 0;
      inviteAttempts.length = 0;

      const syncedB = await runSlackPersonasSyncWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          wizardServer = await startLocalSlackOAuthServer();
          return wizardServer;
        },
        openUrl: async (url) => {
          const u = new URL(url);
          queueMicrotask(() => {
            wizardServer?.dispatchCallback(
              `${u.searchParams.get("redirect_uri")!}?code=c_ok_b&state=${u.searchParams.get("state")!}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      // Neon was NOT re-created or re-OAuthed — ONLY invited!
      expect(manifestCreateNames).not.toContain("neon");
      expect(manifestCreateNames).toEqual(["astra", "fable"]);
      expect(inviteAttempts).toContainEqual({ channel: "C_RES", users: "U_NEON" });
      expect(syncedB).toEqual(["neon", "astra"]);
      expect(runtime.getConfig().agentIdentities?.["t-res:neon"]?.status).toBe("active");
      expect(runtime.getConfig().agentIdentities?.["t-res:neon"]?.joinedChannelIds).toContain("C_RES");
      expect(runtime.getConfig().agentIdentities?.["t-res:astra"]?.status).toBe("active");
      expect(runtime.getConfig().agentIdentities?.["t-res:fable"]?.status).toBe("admin_approval_required");
      expect(runtime.getConfig().teamLinks?.["t-res"]?.readiness).toBe("partial");
      expect(runtime.getConfig().teamLinks?.["t-res"]?.pendingAgentNames).toEqual(["fable"]);

      // Pass C: Admin approves Fable -> sync resumes ONLY Fable -> team readiness flips to READY!
      failFableWithAdminApproval = false;
      manifestCreateNames.length = 0;
      const syncedC = await runSlackPersonasSyncWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          wizardServer = await startLocalSlackOAuthServer();
          return wizardServer;
        },
        openUrl: async (url) => {
          const u = new URL(url);
          queueMicrotask(() => {
            wizardServer?.dispatchCallback(
              `${u.searchParams.get("redirect_uri")!}?code=c_ok_c&state=${u.searchParams.get("state")!}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      expect(manifestCreateNames).toEqual(["fable"]);
      expect(syncedC).toEqual(["fable"]);
      expect(runtime.getConfig().agentIdentities?.["t-res:fable"]?.status).toBe("active");
      expect(runtime.getConfig().teamLinks?.["t-res"]?.readiness).toBe("ready");
      expect(runtime.getConfig().teamLinks?.["t-res"]?.pendingAgentNames).toEqual([]);
    });

    it("Row 5: paginates conversations.history AND conversations.replies via next_cursor and surfaces explicit coverage-gap notice in status", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-pag",
        appToken: "xapp-1-hub-pag",
      });
      const oldRootTs = "1699800000.000001";

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_PAG",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-pag": {
                teamId: "t-pag",
                teamName: "pag",
                boardChannel: "hq/pag",
                slackChannelId: "C_PAG",
                linkedAt: "2026-12-08T00:00:00.000Z",
                lastHistoryTs: "1700000000.000000",
              },
            },
            threadBindings: {
              [`C_PAG:${oldRootTs}`]: {
                slackChannelId: "C_PAG",
                rootThreadTs: oldRootTs,
                hq2ThreadId: "msg_old_root",
                teamId: "t-pag",
                boardChannel: "hq/pag",
                lastSeenReplyTs: "1699800010.000001",
                updatedAt: "2026-12-08T00:00:00.000Z",
              },
            },
          },
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "apps.connections.open") {
            return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/pag" }), { status: 200 });
          }
          if (method === "conversations.history") {
            if (!body.cursor) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  messages: [{ ts: "1700000002.000001", user: "U_OP", text: "Page 1 root" }],
                  has_more: true,
                  response_metadata: { next_cursor: "hist_cursor_2" },
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [{ ts: "1700000001.000001", user: "U_OP", text: "Page 2 root" }],
                has_more: false,
                response_metadata: { next_cursor: "" },
              }),
              { status: 200 },
            );
          }
          if (method === "conversations.replies") {
            if (!body.cursor) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  messages: [
                    { ts: oldRootTs, user: "U_OP", text: "Old root" },
                    { ts: "1700000011.000001", thread_ts: oldRootTs, user: "U_OP", text: "Late reply page 1" },
                  ],
                  has_more: true,
                  response_metadata: { next_cursor: "rep_cursor_2" },
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [
                  { ts: "1700000012.000001", thread_ts: oldRootTs, user: "U_OP", text: "Late reply page 2" },
                ],
                has_more: false,
                response_metadata: { next_cursor: "" },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      // Both history pages recovered in chronological order
      expect(host.boardPosts.map((p) => p.text)).toEqual(["Page 2 root", "Page 1 root"]);
      // Both reply pages on yesterday's root recovered in chronological order
      expect(host.boardReplies.map((r) => r.text)).toEqual(["Late reply page 1", "Late reply page 2"]);

      // Coverage gap notice recorded and surfaced in `hq2 slack status`
      expect(runtime.getConfig().teamLinks?.["t-pag"]?.lastCoverageGap).toBe(
        BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE,
      );
      const statusText = await runtime.handleCli(["status"]);
      expect(statusText.stdout).toContain("Catch-up note:");
      expect(statusText.stdout).toContain("untracked older thread");
    });

    it("Row 6 (#122): replays bound thread across restart exporting ONLY shareable messages while durably skipping noSync quota notices, and enforces single-bridge transport mutual exclusion", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-priv",
        appToken: "xapp-1-hub-priv",
        agentTokens: {
          "t-priv:neon": { botToken: "xoxb-neon-priv" },
        },
      });

      const postedToSlack: Array<{ token: string; channel: string; threadTs?: string; text: string; username?: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const token = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace(/^Bearer\s+/i, "");
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            postedToSlack.push({
              token,
              channel: String(body.channel),
              threadTs: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
              text: String(body.text),
              username: typeof body.username === "string" ? body.username : undefined,
            });
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700003000.00000${postedToSlack.length}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/priv", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const threadRoot: SlackBoardMessage = {
        id: "msg_priv_root",
        channel: "hq/priv",
        text: "Original Slack message",
        createdAt: "2026-12-09T10:00:00.000Z",
        by: { name: "you" },
        labels: { slack_source: "C_PRIV:1700003000.000000" },
      };
      const humanQuestionFromTui: SlackBoardMessage = {
        id: "msg_human_tui_q",
        channel: "hq/priv",
        threadId: "msg_priv_root",
        text: "Can you also check latency?",
        createdAt: "2026-12-09T10:01:00.000Z",
        by: { name: "you" },
      };
      const noSyncQuotaNotice: SlackBoardMessage = {
        id: "msg_quota_nosync",
        channel: "hq/priv",
        threadId: "msg_priv_root",
        text: "[quota] @hq2/priv-astra hit usage limit (resets in 2h).",
        createdAt: "2026-12-09T10:02:00.000Z",
        by: { profile: "hq2" },
        noSync: true,
        labels: { hq2_no_sync: "true" },
      };
      const agentReply: SlackBoardMessage = {
        id: "msg_agent_reply",
        channel: "hq/priv",
        threadId: "msg_priv_root",
        text: "Latency is 14ms p99 — all clear!",
        createdAt: "2026-12-09T10:03:00.000Z",
        by: { profile: "priv-neon", name: "neon" },
      };

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_PRIV",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#priv", boardChannel: "hq/priv", transport: "cloud_sync" },
              { slackChannel: "#other", boardChannel: "hq/other", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-priv": {
                teamId: "t-priv",
                teamName: "priv",
                boardChannel: "hq/priv",
                slackChannelId: "C_PRIV",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            agentIdentities: {
              "t-priv:neon": {
                agentKey: "t-priv:neon",
                teamId: "t-priv",
                teamName: "priv",
                agentName: "neon",
                boardProfile: "priv-neon",
                botUserId: "U_NEON",
                status: "active",
                joinedChannelIds: ["C_PRIV"],
                createdAt: "2026-12-09T09:00:00.000Z",
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
            threadBindings: {
              "C_PRIV:1700003000.000000": {
                slackChannelId: "C_PRIV",
                rootThreadTs: "1700003000.000000",
                hq2ThreadId: "msg_priv_root",
                teamId: "t-priv",
                boardChannel: "hq/priv",
                updatedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        threadsById: {
          msg_priv_root: {
            root: threadRoot,
            replies: [humanQuestionFromTui, noSyncQuotaNotice, agentReply],
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      await flush();

      // ONLY the 2 shareable messages exported (human TUI question + Neon reply); quota noSync notice durably skipped!
      expect(postedToSlack).toHaveLength(2);
      expect(postedToSlack[0]).toMatchObject({
        token: "xoxb-hub-priv",
        channel: "C_PRIV",
        threadTs: "1700003000.000000",
        text: "Can you also check latency?",
      });
      expect(postedToSlack[1]).toMatchObject({
        token: "xoxb-neon-priv",
        channel: "C_PRIV",
        threadTs: "1700003000.000000",
        text: "Latency is 14ms p99 — all clear!",
      });
      expect(runtime.getConfig().outboundDeliveries?.["msg_quota_nosync"]?.status).toBe("skipped_no_sync");
      expect(runtime.getConfig().outboundDeliveries?.["msg_human_tui_q"]?.status).toBe("delivered");
      expect(runtime.getConfig().outboundDeliveries?.["msg_agent_reply"]?.status).toBe("delivered");
      await runtime.dispose();

      // Restart plugin from persisted storage -> replay produces ZERO duplicates and still skips noSync!
      const restarted = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await restarted.activate();
      cleanups.push(() => restarted.dispose());
      await restarted.replayOutboundBoundThreads();
      expect(postedToSlack).toHaveLength(2);

      // Single-bridge transport mutual exclusion:
      // 1. Linking hq/priv as local_socket switches legacy channelMappings entry to local_socket,
      //    so `channels scaffold` excludes hq/priv and only includes hq/other!
      await restarted.bridge.setChannelTransport("hq/priv", "local_socket");
      const outDir = join(makeTempDir("hq2-transport-scaffold-"), "sync");
      const scaffoldRes = await restarted.handleCli(["channels", "scaffold", outDir]);
      expect(scaffoldRes.exitCode).toBe(0);
      const { readFileSync } = await import("node:fs");
      const routeSrc = readFileSync(join(outDir, "app/api/board/[[...path]]/route.ts"), "utf8");
      expect(routeSrc).not.toContain("hq/priv");
      expect(routeSrc).toContain("hq/other");

      // 2. Switching hq/priv back to cloud_sync stops local Socket Mode from ingesting or posting!
      await restarted.handleCli(["channels", "transport", "hq/priv", "cloud_sync"]);
      await restarted.handleEventsApi({
        team_id: "T_PRIV",
        event_id: "Ev_CLOUD_OWNED",
        event: {
          type: "message",
          channel: "C_PRIV",
          user: "U_OP",
          text: "Cloud sync owns this channel now",
          ts: "1700003000.999999",
        },
      });
      expect(host.boardPosts).toHaveLength(0);
      await restarted.handleEvent({
        type: "board.message_posted",
        channel: "hq/priv",
        threadId: "msg_priv_root",
        message: {
          id: "msg_after_cloud_switch",
          channel: "hq/priv",
          threadId: "msg_priv_root",
          text: "Should not be posted by local socket",
          createdAt: "2026-12-09T10:10:00.000Z",
          by: { profile: "priv-neon", name: "neon" },
        },
      });
      expect(postedToSlack).toHaveLength(2);
    });
  });

  describe("9. Pass 3 Regression Suite (A61@2 + Code Review Fixes)", () => {
    it("1. hq2-first thread in linked team channel posts root to Slack, persists binding, and serializes immediate follow-up in-thread", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-hq2first",
        appToken: "xapp-1-hub-hq2first",
        agentTokens: {
          "t-1:neon": { botToken: "xoxb-neon-hq2first" },
        },
      });

      const posted: Array<{ token: string; channel: string; threadTs?: string; text: string }> = [];
      let releaseFirstPost!: () => void;
      let firstPostStarted!: () => void;
      const firstPostStartedP = new Promise<void>((r) => {
        firstPostStarted = r;
      });
      const firstPostGate = new Promise<void>((r) => {
        releaseFirstPost = r;
      });

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const token = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace(/^Bearer\s+/i, "");
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.postMessage") {
            const idx = posted.length + 1;
            if (idx === 1) {
              firstPostStarted();
              await firstPostGate;
            }
            const ts = `1700004000.00000${idx}`;
            posted.push({
              token,
              channel: String(body.channel),
              threadTs: typeof body.thread_ts === "string" ? body.thread_ts : undefined,
              text: String(body.text),
            });
            return new Response(JSON.stringify({ ok: true, channel: body.channel, ts }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p3-1", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_P3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "core",
                boardChannel: "hq/core",
                slackChannelId: "C_CORE",
                linkedAt: "2026-12-09T10:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: false,
              },
            },
            agentIdentities: {
              "t-1:neon": {
                agentKey: "t-1:neon",
                teamId: "t-1",
                teamName: "core",
                agentName: "neon",
                boardProfile: "core-neon",
                botUserId: "U_NEON",
                status: "active",
                joinedChannelIds: ["C_CORE"],
                createdAt: "2026-12-09T10:00:00.000Z",
                updatedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Fire root post from hq2 AND immediate agent follow-up reply concurrently!
      const pRoot = runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_hq2_root_1",
        message: {
          id: "msg_hq2_root_1",
          channel: "hq/core",
          text: "Kickoff: audit auth middleware",
          createdAt: "2026-12-09T10:00:01.000Z",
          by: { name: "you" },
        },
      });
      await firstPostStartedP;

      const pFollowUp = runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_hq2_root_1",
        message: {
          id: "msg_hq2_reply_1",
          channel: "hq/core",
          threadId: "msg_hq2_root_1",
          text: "On it — checking middleware now.",
          createdAt: "2026-12-09T10:00:02.000Z",
          by: { profile: "core-neon", name: "neon" },
        },
      });

      releaseFirstPost();
      await Promise.all([pRoot, pFollowUp]);

      // Root posted to channel (no threadTs), created binding, and follow-up posted in-thread via Neon's own token!
      expect(posted).toEqual([
        {
          token: "xoxb-hub-hq2first",
          channel: "C_CORE",
          threadTs: undefined,
          text: "Kickoff: audit auth middleware",
        },
        {
          token: "xoxb-neon-hq2first",
          channel: "C_CORE",
          threadTs: "1700004000.000001",
          text: "On it — checking middleware now.",
        },
      ]);
      expect(runtime.getConfig().threadBindings?.["C_CORE:1700004000.000001"]?.hq2ThreadId).toBe(
        "msg_hq2_root_1",
      );
    });

    it("2. parallel Slack root + immediate reply before Board accepts root produces a single Board thread", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p2",
        appToken: "xapp-1-hub-p2",
      });
      let releaseRootBoardPost!: () => void;
      let rootBoardPostStarted!: () => void;
      const rootStartedP = new Promise<void>((r) => {
        rootBoardPostStarted = r;
      });
      const rootGate = new Promise<void>((r) => {
        releaseRootBoardPost = r;
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_P3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "core",
                boardChannel: "hq/core",
                slackChannelId: "C_SER",
                linkedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        onBoardPost: async (params) => {
          rootBoardPostStarted();
          await rootGate;
          return {
            id: "msg_single_root",
            channel: params.channel,
            text: params.text,
            createdAt: "2026-12-09T10:00:01.000Z",
            labels: params.labels,
          };
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p3-2", messages: [] }), {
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

      // Root message arrives and blocks inside slow boardPost
      const pRoot = runtime.handleEventsApi({
        team_id: "T_P3",
        event_id: "Ev_SER_ROOT",
        event: {
          type: "message",
          channel: "C_SER",
          user: "U_OP",
          text: "First root message",
          ts: "1700005000.000001",
        },
      });
      await rootStartedP;

      // Immediate reply arrives BEFORE root finishes posting to Board!
      const pReply = runtime.handleEventsApi({
        team_id: "T_P3",
        event_id: "Ev_SER_REPLY",
        event: {
          type: "message",
          channel: "C_SER",
          user: "U_OP",
          text: "Immediate follow-up detail",
          ts: "1700005000.000002",
          thread_ts: "1700005000.000001",
        },
      });

      releaseRootBoardPost();
      await Promise.all([pRoot, pReply]);

      // Strictly 1 Board root and 1 Board reply in that exact root thread!
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardReplies).toHaveLength(1);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: "msg_single_root",
        text: "Immediate follow-up detail",
      });
    });

    it("3. lost Board response after Board accepted Slack message persists inbound uncertain and creates ZERO duplicate Board root on restart/redelivery", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p3",
        appToken: "xapp-1-hub-p3",
      });
      let failBoardPost = true;
      const committedByKey = new Map<string, SlackBoardMessage>();
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_P3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "core",
                boardChannel: "hq/core",
                slackChannelId: "C_LOST",
                linkedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        onBoardPost: async (params) => {
          const key = params.idempotencyKey ?? `${params.channel}:${params.text}`;
          if (!committedByKey.has(key)) {
            committedByKey.set(key, {
              id: `msg_committed_${committedByKey.size + 1}`,
              channel: params.channel,
              text: params.text,
              createdAt: "2026-12-09T10:00:01.000Z",
              labels: params.labels,
            });
          }
          if (failBoardPost) {
            throw new Error("socket hang up after Board accepted write");
          }
          return committedByKey.get(key)!;
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p3-3", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();

      const msgParams = {
        channelId: "C_LOST",
        ts: "1700006000.000001",
        userId: "U_OP",
        teamId: "T_P3",
        text: "Deploy release",
        eventId: "Ev_LOST_1",
      };

      await expect(runtime.bridge.handleIncomingChannelMessage(msgParams)).rejects.toThrow(
        /socket hang up/i,
      );
      expect(host.boardPosts).toHaveLength(1);
      expect(committedByKey.size).toBe(1);
      expect(runtime.getConfig().inboundDeliveries?.["C_LOST:1700006000.000001"]?.status).toBe(
        "uncertain",
      );

      // Direct handleIncomingChannelMessage redelivery does NOT blindly duplicate-post!
      failBoardPost = false;
      const directRetry = await runtime.bridge.handleIncomingChannelMessage({
        ...msgParams,
        eventId: "Ev_LOST_1_DIRECT",
      });
      expect(directRetry).toBe(false);
      expect(host.boardPosts).toHaveLength(1);
      await runtime.dispose();

      // Restart with persisted storage & Board now healthy -> idempotent recovery deduplicates to strictly 1 committed root!
      const restarted = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await restarted.activate();
      cleanups.push(() => restarted.dispose());

      await restarted.handleEventsApi({
        team_id: "T_P3",
        event_id: "Ev_LOST_1_RETRY",
        event: {
          type: "message",
          channel: "C_LOST",
          user: "U_OP",
          text: "Deploy release",
          ts: "1700006000.000001",
        },
      });
      expect(committedByKey.size).toBe(1);
      expect(restarted.getConfig().threadBindings?.["C_LOST:1700006000.000001"]?.hq2ThreadId).toBe(
        "msg_committed_1",
      );
    });

    it("4. overlapping Socket Mode redelivery while durable inbox saveConfig is pending sends ZERO early ACKs and resolves both once durable", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p4",
        appToken: "xapp-1-hub-p4",
      });
      const sockets: FakeWebSocket[] = [];
      let releaseSave!: () => void;
      let saveStarted!: () => void;
      let holdFirstSave = false;
      const saveStartedP = new Promise<void>((r) => {
        saveStarted = r;
      });
      const saveGate = new Promise<void>((r) => {
        releaseSave = r;
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_P3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "core",
                boardChannel: "hq/core",
                slackChannelId: "C_OVERLAP",
                linkedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        onStorageSet: async () => {
          if (holdFirstSave) {
            holdFirstSave = false;
            saveStarted();
            await saveGate;
          }
        },
        onBoardPost: async (params) => ({
          id: "msg_overlap_1",
          channel: params.channel,
          text: params.text,
          createdAt: "2026-12-09T10:00:01.000Z",
          labels: params.labels,
        }),
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p3-4", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url, false);
          sockets.push(ws);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const ws = sockets[0]!;
      ws.emit("open", {});
      ws.receiveFrame({ type: "hello" });
      await flush();

      const payload = {
        team_id: "T_P3",
        event_id: "Ev_OVERLAP_1",
        event: {
          type: "message",
          channel: "C_OVERLAP",
          user: "U_OP",
          text: "Check status",
          ts: "1700007000.000001",
        },
      };

      holdFirstSave = true;
      ws.receiveFrame({ envelope_id: "env-overlap-1", type: "events_api", payload });
      await saveStartedP;

      // Redelivered envelope arrives while first durable inbox saveConfig is STILL pending!
      ws.receiveFrame({ envelope_id: "env-overlap-2", type: "events_api", payload });
      await flush(30);

      // CRITICAL: NEITHER envelope may be ACKed early before durable inbox write completes!
      expect(ws.sent).toEqual([]);
      expect(host.boardPosts).toHaveLength(0);

      // Now finish saveConfig -> inbox drains ONCE and BOTH envelopes ACK cleanly!
      releaseSave();
      await flush(30);
      expect(host.boardPosts).toHaveLength(1);
      expect(ws.sent).toContain(JSON.stringify({ envelope_id: "env-overlap-1" }));
      expect(ws.sent).toContain(JSON.stringify({ envelope_id: "env-overlap-2" }));
    });

    it("5. concurrent live outbound delivery + reconnect replay on same agent reply posts EXACTLY ONCE to Slack", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p5",
        appToken: "xapp-1-hub-p5",
        agentTokens: { "t-1:neon": { botToken: "xoxb-neon-p5" } },
      });

      let releaseSlackPost!: () => void;
      const slackGate = new Promise<void>((r) => {
        releaseSlackPost = r;
      });
      let postCalls = 0;

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "chat.postMessage") {
            postCalls++;
            const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string };
            await slackGate;
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700008000.00000${postCalls}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p3-5", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const sharedReply: SlackBoardMessage = {
        id: "msg_race_reply_1",
        channel: "hq/core",
        threadId: "msg_race_root",
        text: "Build is green!",
        createdAt: "2026-12-09T10:05:00.000Z",
        by: { profile: "core-neon", name: "neon" },
      };

      const threadsById: Record<string, { root: SlackBoardMessage; replies: SlackBoardMessage[] }> = {};
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_P3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-1": {
                teamId: "t-1",
                teamName: "core",
                boardChannel: "hq/core",
                slackChannelId: "C_RACE",
                linkedAt: "2026-12-09T10:00:00.000Z",
              },
            },
            agentIdentities: {
              "t-1:neon": {
                agentKey: "t-1:neon",
                teamId: "t-1",
                teamName: "core",
                agentName: "neon",
                boardProfile: "core-neon",
                botUserId: "U_NEON",
                status: "active",
                joinedChannelIds: ["C_RACE"],
                createdAt: "2026-12-09T10:00:00.000Z",
                updatedAt: "2026-12-09T10:00:00.000Z",
              },
            },
            threadBindings: {
              "C_RACE:1700008000.000000": {
                slackChannelId: "C_RACE",
                rootThreadTs: "1700008000.000000",
                hq2ThreadId: "msg_race_root",
                teamId: "t-1",
                boardChannel: "hq/core",
                updatedAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        threadsById,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url, false),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Populate thread now so live delivery AND reconnect replay race on sharedReply concurrently!
      threadsById.msg_race_root = {
        root: {
          id: "msg_race_root",
          channel: "hq/core",
          text: "Run build",
          createdAt: "2026-12-09T10:00:00.000Z",
          labels: { slack_source: "C_RACE:1700008000.000000" },
        },
        replies: [sharedReply],
      };

      // Launch live event AND replay concurrently BEFORE Slack responds!
      const pLive = runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/core",
        threadId: "msg_race_root",
        message: sharedReply,
      });
      const pReplay = runtime.replayOutboundBoundThreads();

      await flush(25);
      releaseSlackPost();
      await Promise.all([pLive, pReplay]);

      expect(postCalls).toBe(1);
      expect(runtime.getConfig().outboundDeliveries?.["msg_race_reply_1"]?.status).toBe("delivered");
    });

    it("6. persists rotated App Config Refresh Token immediately and falls back to manual token setup when hub manifest is refused", async () => {
      const secretStore = new MemorySecretStore();
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "tooling.tokens.rotate") {
            return new Response(
              JSON.stringify({
                ok: true,
                token: "xoxe.xoxp-1-saved-access",
                refresh_token: "xoxe-1-saved-rotated-refresh",
                exp: Math.floor(Date.now() / 1000) + 3600,
                team_id: "T_FALLBACK",
              }),
              { status: 200 },
            );
          }
          if (method === "apps.manifest.create") {
            return new Response(JSON.stringify({ ok: false, error: "invalid_manifest" }), { status: 200 });
          }
          if (method === "auth.test") {
            return new Response(
              JSON.stringify({
                ok: true,
                user_id: "U_MAN_BOT",
                bot_id: "B_MAN",
                team_id: "T_FALLBACK",
                team: "Fallback WS",
              }),
              { status: 200 },
            );
          }
          if (method === "conversations.open") {
            return new Response(JSON.stringify({ ok: true, channel: { id: "D_FB_1" } }), { status: 200 });
          }
          if (method === "chat.postMessage") {
            return new Response(JSON.stringify({ ok: true, channel: "D_FB_1", ts: "1700009000.000001" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/fb", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost();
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
            sessions: [],
            teams: [],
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
            const res = await host.callRpc<T>(String(params?.method), params?.params);
            if (params?.method === "slack.startPairingChallenge") {
              const code = (res as { code: string }).code;
              queueMicrotask(() => {
                void runtime.handleEventsApi({
                  team_id: "T_FALLBACK",
                  event_id: "Ev_FB_PAIR",
                  event: {
                    type: "message",
                    channel: "D_FB_1",
                    channel_type: "im",
                    user: "U_FB_OP",
                    text: code,
                    ts: "1700009000.000002",
                  },
                });
              });
            }
            return res;
          }
          return {} as T;
        },
      };

      const secretAnswers = [
        "xoxe-1-initial-refresh-fb", // Refresh token rotates -> saved immediately -> manifest refused!
        "xoxb-manual-fallback-bot",  // Seamless fallback manual xoxb-
        "xapp-1-manual-fallback-app",// Seamless fallback manual xapp-
      ];

      const res = await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: () => {},
        promptSecret: async () => secretAnswers.shift() ?? "",
        promptLine: async () => "",
        promptConfirm: async () => true,
        sleep: async () => flush(15),
        pairingTimeoutMs: 3_000,
      });

      expect(res.mode).toBe("manual");
      expect(res.pairedUserId).toBe("U_FB_OP");
      expect(res.testDmSent).toBe(true);

      // Rotated refresh & access tokens were preserved in secretStore despite manifest refusal!
      const saved = await secretStore.load();
      expect(saved.configRefreshToken).toBe("xoxe-1-saved-rotated-refresh");
      expect(saved.configAccessToken).toBe("xoxe.xoxp-1-saved-access");
      expect(saved.botToken).toBe("xoxb-manual-fallback-bot");
      expect(saved.appToken).toBe("xapp-1-manual-fallback-app");
    });

    it("7. Code-review #1: binds challenge confirmation to exact (code, userId, teamId) and retires old approval cards on re-pair", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-repair",
        appToken: "xapp-1-hub-repair",
      });
      const updatedCards: Array<{ channel: string; ts: string; text: string }> = [];
      const postedCards: Array<{ channel: string; text: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "chat.update") {
            updatedCards.push({
              channel: String(body.channel),
              ts: String(body.ts),
              text: String(body.text),
            });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "conversations.open") {
            const users = String(body.users ?? "");
            return new Response(JSON.stringify({ ok: true, channel: { id: `D_${users}` } }), { status: 200 });
          }
          if (method === "chat.postMessage") {
            postedCards.push({ channel: String(body.channel), text: String(body.text) });
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700010000.00000${postedCards.length}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/repair", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const livePending = {
        sessionId: "s-1",
        agentName: "neon",
        teamId: "t-1",
        teamName: "core",
        host: "local",
        singleActionEligible: true,
        interaction: {
          id: "int-repair-1",
          kind: "permission" as const,
          toolName: "Bash",
          title: "Run tests?",
          detail: "bun test",
          options: [
            { id: "allow", label: "Allow once", decision: "allow" as const },
            { id: "deny", label: "Deny", decision: "deny" as const },
          ],
          requestedAt: "2026-12-09T10:00:00.000Z",
        },
      };

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OLD_OP",
            dmChannelId: "D_U_OLD_OP",
            dmChannelUserId: "U_OLD_OP",
            workspaceTeamId: "T_REPAIR",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {
              "local:s-1:int-repair-1": {
                key: "local:s-1:int-repair-1",
                channel: "D_U_OLD_OP",
                ts: "1700009999.000001",
                sessionId: "s-1",
                interactionId: "int-repair-1",
                host: "local",
                teamId: "t-1",
                summary: {
                  agentName: "neon",
                  teamName: "core",
                  host: "local",
                  toolName: "Bash",
                  kind: "permission",
                  title: "Run tests?",
                  detail: "bun test",
                  singleActionEligible: true,
                },
                actionable: true,
                paused: false,
                createdAt: "2026-12-09T10:00:00.000Z",
              },
            },
          },
        },
        pendingInteractions: [livePending],
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const challenge = await host.callRpc<{ code: string; expiresAt: number }>(
        "slack.startPairingChallenge",
        {},
      );
      await runtime.handleEventsApi({
        team_id: "T_REPAIR",
        event_id: "Ev_NEW_OP_CODE",
        event: {
          type: "message",
          channel: "D_U_NEW_OP",
          channel_type: "im",
          user: "U_NEW_OP",
          text: challenge.code,
          ts: "1700010000.000010",
        },
      });

      // Mismatched expectedUserId / expectedTeamId / expectedCode MUST be rejected!
      await expect(
        host.callRpc("slack.confirmPairing", {
          mode: "challenge",
          expectedCode: challenge.code,
          expectedUserId: "U_SOMEONE_ELSE",
          expectedTeamId: "T_REPAIR",
        }),
      ).rejects.toThrow(/candidate mismatch/i);
      await expect(
        host.callRpc("slack.confirmPairing", {
          mode: "challenge",
          expectedCode: "HQ2-WRONG",
          expectedUserId: "U_NEW_OP",
          expectedTeamId: "T_REPAIR",
        }),
      ).rejects.toThrow(/code no longer matches/i);
      await expect(
        host.callRpc("slack.confirmPairing", {
          mode: "challenge",
          expectedCode: challenge.code,
          expectedUserId: "U_NEW_OP",
          expectedTeamId: "T_OTHER",
        }),
      ).rejects.toThrow(/workspace mismatch/i);
      expect(runtime.getConfig().slackUserId).toBe("U_OLD_OP");

      // Exact (code, userId, teamId) succeeds, retires old card in D_U_OLD_OP, and reconciles live prompt into D_U_NEW_OP!
      await host.callRpc("slack.confirmPairing", {
        mode: "challenge",
        expectedCode: challenge.code,
        expectedUserId: "U_NEW_OP",
        expectedTeamId: "T_REPAIR",
      });

      expect(runtime.getConfig().slackUserId).toBe("U_NEW_OP");
      expect(updatedCards.some((u) => u.channel === "D_U_OLD_OP" && u.ts === "1700009999.000001")).toBe(
        true,
      );
      expect(postedCards.some((p) => p.channel === "D_U_NEW_OP")).toBe(true);
    });

    it("8. Code-review #2: pauses local bridge when migrating a deployed cloud mapping until confirmed disabled; fresh installs start unpaused", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-mig",
        appToken: "xapp-1-hub-mig",
      });
      const posted: Array<{ channel: string; text: string }> = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "chat.postMessage") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; text: string };
            posted.push(body);
            return new Response(
              JSON.stringify({ ok: true, channel: body.channel, ts: `1700011000.00000${posted.length}` }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/mig", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_MIG",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#deployed", boardChannel: "hq/deployed", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // 1. Migrating a deployed cloud mapping defaults pausedAwaitingCloudDisable = true!
      const deployedLink = await runtime.bridge.linkTeam({
        teamId: "t-deployed",
        teamName: "deployed",
        boardChannel: "hq/deployed",
        slackChannelId: "C_DEPLOYED",
      });
      expect(deployedLink.pausedAwaitingCloudDisable).toBe(true);

      // Fresh team with NO deployed cloud mapping starts unpaused immediately!
      const freshLink = await runtime.bridge.linkTeam({
        teamId: "t-fresh",
        teamName: "fresh",
        boardChannel: "hq/fresh",
        slackChannelId: "C_FRESH",
      });
      expect(freshLink.pausedAwaitingCloudDisable).toBe(false);

      // Outbound post on paused migrated channel is skipped; outbound post on fresh channel succeeds immediately!
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/deployed",
        threadId: "msg_dep_1",
        message: {
          id: "msg_dep_1",
          channel: "hq/deployed",
          text: "Should stay paused while cloud sync is active",
          createdAt: "2026-12-09T10:00:00.000Z",
          by: { profile: "deployed-neon", name: "neon" },
        },
      });
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/fresh",
        threadId: "msg_fresh_1",
        message: {
          id: "msg_fresh_1",
          channel: "hq/fresh",
          text: "Fresh channel posts right away",
          createdAt: "2026-12-09T10:00:01.000Z",
          by: { profile: "fresh-neon", name: "neon" },
        },
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        channel: "C_FRESH",
        text: "Fresh channel posts right away",
      });

      // Status surfaces paused state
      const statusBefore = await runtime.handleCli(["status"]);
      expect(statusBefore.stdout).toContain("paused: awaiting cloud disable");

      // Operator confirms cloud deployment disabled via `hq2 slack transport hq/deployed local --confirm-cloud-disabled`
      const unpauseRes = await runtime.handleCli([
        "transport",
        "hq/deployed",
        "local",
        "--confirm-cloud-disabled",
      ]);
      expect(unpauseRes.exitCode).toBe(0);
      expect(runtime.getConfig().teamLinks?.["t-deployed"]?.pausedAwaitingCloudDisable).toBe(false);

      // Now local outbound delivery flows cleanly!
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/deployed",
        threadId: "msg_dep_2",
        message: {
          id: "msg_dep_2",
          channel: "hq/deployed",
          text: "Cloud disabled — local bridge active now!",
          createdAt: "2026-12-09T10:05:00.000Z",
          by: { profile: "deployed-neon", name: "neon" },
        },
      });
      expect(posted).toHaveLength(2);
      expect(posted[1]).toMatchObject({
        channel: "C_DEPLOYED",
        text: "Cloud disabled — local bridge active now!",
      });
    });
  });

  describe("Pass 4 — A61@3 recovery & Hydrogen #134 pre-pilot regressions", () => {
    it("1. A61@3 #1: paused migration blocks live inbound + catch-up history, and advances cutover cursor on --confirm-cloud-disabled", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p4-1",
        appToken: "xapp-1-hub-p4-1",
      });

      const historyMessages: SlackHistoryMessage[] = [
        { ts: "1700010001.000001", user: "U_OP", text: "Pre-cutover message handled by cloud sync" },
        { ts: "1700010002.000001", user: "U_OP", text: "Second pre-cutover message handled by cloud sync" },
      ];
      let historyCalls = 0;

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "conversations.history") {
            historyCalls++;
            const oldest = typeof body.oldest === "string" ? Number.parseFloat(body.oldest) : -1;
            const limit = typeof body.limit === "number" ? body.limit : 100;
            const filtered = historyMessages.filter((m) => Number.parseFloat(m.ts) > oldest);
            // Slack returns newest-first
            const newestFirst = [...filtered].reverse().slice(0, limit);
            return new Response(JSON.stringify({ ok: true, messages: newestFirst }), { status: 200 });
          }
          if (method === "conversations.replies") {
            return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p4-1" }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_MIG4",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#mig", boardChannel: "hq/mig", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-mig": {
                teamId: "t-mig",
                teamName: "mig",
                boardChannel: "hq/mig",
                slackChannelId: "C_MIG",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      let ws: FakeWebSocket | null = null;
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 1700010005_000,
        webSocketFactory: (url) => {
          ws = new FakeWebSocket(url);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      // Startup catch-up skipped paused channel completely!
      expect(historyCalls).toBe(0);
      expect(host.boardPosts).toHaveLength(0);

      // Live inbound Socket Mode message while paused MUST be ignored (no Board post, no binding, no cursor advance)
      ws!.receiveFrame({
        envelope_id: "env-paused-live",
        type: "events_api",
        payload: {
          event_id: "EvPausedLive",
          team_id: "T_MIG4",
          event: {
            type: "message",
            channel: "C_MIG",
            channel_type: "channel",
            user: "U_OP",
            ts: "1700010002.000001",
            text: "Live message while cloud sync still owns channel",
          },
        },
      });
      await flush();

      expect(host.boardPosts).toHaveLength(0);
      expect(Object.keys(runtime.getConfig().threadBindings ?? {})).toHaveLength(0);
      expect(runtime.getConfig().teamLinks?.["t-mig"]?.lastHistoryTs).toBeUndefined();

      // Explicit catchUp while still paused MUST still skip it
      await runtime.bridge.catchUpLinkedChannels();
      expect(historyCalls).toBe(0);
      expect(host.boardPosts).toHaveLength(0);

      // Operator disables cloud sync & confirms cutover -> unpauses AND advances cutover cursor to max(nowTs, latestHistoryTs)!
      const unpause = await runtime.handleCli(["transport", "hq/mig", "local", "--confirm-cloud-disabled"]);
      expect(unpause.exitCode).toBe(0);
      expect(runtime.getConfig().teamLinks?.["t-mig"]?.pausedAwaitingCloudDisable).toBe(false);
      expect(runtime.getConfig().teamLinks?.["t-mig"]?.lastHistoryTs).toBe("1700010005.000000");
      expect(runtime.getConfig().teamLinks?.["t-mig"]?.cutoverAfterTs).toBe("1700010005.000000");

      // Catch-up right after cutover MUST NOT re-import pre-cutover cloud-synced messages!
      await runtime.bridge.catchUpLinkedChannels();
      expect(host.boardPosts).toHaveLength(0);

      // New post-cutover message IS imported cleanly!
      historyMessages.push({
        ts: "1700010010.000001",
        user: "U_OP",
        text: "First post-cutover local message",
      });
      await runtime.bridge.catchUpLinkedChannels();
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("First post-cutover local message");
    });

    it("2. A61@3 #3: recovers lost root binding from Board event carrying slack_source & holds follow-up reply until recovered", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p4-3",
        appToken: "xapp-1-hub-p4-3",
      });

      const postedToSlack: string[] = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "chat.postMessage") {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            postedToSlack.push(String(body.text ?? ""));
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p4-3", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_REC3",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-rec3": {
                teamId: "t-rec3",
                teamName: "rec3",
                boardChannel: "hq/rec3",
                slackChannelId: "C_REC3",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
        onBoardPost: async () => {
          // Simulate Board accepting root but response lost on wire
          throw new Error("socket hang up after Board accepted root");
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // 1. Root Slack message arrives -> Board write throws after commit -> status becomes "uncertain", no threadBinding yet
      await expect(
        runtime.bridge.handleIncomingChannelMessage({
          channelId: "C_REC3",
          ts: "1700020001.000001",
          userId: "U_OP",
          teamId: "T_REC3",
          text: "Root request whose ack was dropped",
          eventId: "EvRootDrop",
        }),
      ).rejects.toThrow(/socket hang up/i);

      expect(runtime.getConfig().inboundDeliveries?.["C_REC3:1700020001.000001"]?.status).toBe("uncertain");
      expect(runtime.getConfig().threadBindings?.["C_REC3:1700020001.000001"]).toBeUndefined();
      expect(host.boardPosts).toHaveLength(1);

      // 2. Follow-up Slack reply arrives while root is STILL unresolved -> MUST be held (NEVER creates a second Board root!)
      await expect(
        runtime.bridge.handleIncomingChannelMessage({
          channelId: "C_REC3",
          ts: "1700020002.000001",
          threadTs: "1700020001.000001",
          userId: "U_OP",
          teamId: "T_REC3",
          text: "Follow-up reply while root unresolved",
          eventId: "EvReplyHeld",
        }),
      ).rejects.toThrow(/Holding Slack reply/i);

      expect(host.boardPosts).toHaveLength(1); // Still only 1 boardPost attempt!
      expect(host.boardReplies).toHaveLength(0);
      expect(runtime.getConfig().inboundDeliveries?.["C_REC3:1700020002.000001"]).toBeUndefined();

      // 3. Board event arrives carrying matching `slack_source` -> restores threadBinding, promotes root to "delivered", suppresses Slack echo!
      await runtime.handleEvent({
        type: "board.message_posted",
        channel: "hq/rec3",
        threadId: "msg_recovered_root_1",
        message: {
          id: "msg_recovered_root_1",
          channel: "hq/rec3",
          text: "Root request whose ack was dropped",
          createdAt: "2026-12-09T10:00:00.000Z",
          by: { name: "you" },
          labels: { slack_source: "C_REC3:1700020001.000001" },
        },
      });

      expect(postedToSlack).toHaveLength(0); // Echo suppressed!
      expect(runtime.getConfig().threadBindings?.["C_REC3:1700020001.000001"]?.hq2ThreadId).toBe(
        "msg_recovered_root_1",
      );
      expect(runtime.getConfig().inboundDeliveries?.["C_REC3:1700020001.000001"]?.status).toBe("delivered");

      // 4. Now the held follow-up reply retries -> attaches cleanly to recovered root via boardReply!
      const ok = await runtime.bridge.handleIncomingChannelMessage({
        channelId: "C_REC3",
        ts: "1700020002.000001",
        threadTs: "1700020001.000001",
        userId: "U_OP",
        teamId: "T_REC3",
        text: "Follow-up reply while root unresolved",
        eventId: "EvReplyHeld",
      });
      expect(ok).toBe(true);
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardReplies).toHaveLength(1);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: "msg_recovered_root_1",
        text: "Follow-up reply while root unresolved",
        idempotencyKey: "slack:C_REC3:1700020002.000001",
      });
    });

    it("3. A61@3 #4: null or empty-id Board reply receipt stays uncertain (never delivered, never advances cursor, never ACKs)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-p4-4",
        appToken: "xapp-1-hub-p4-4",
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/p4-4", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_NULL",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-null": {
                teamId: "t-null",
                teamName: "nullcheck",
                boardChannel: "hq/nullcheck",
                slackChannelId: "C_NULL",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            threadBindings: {
              "C_NULL:1700030000.000001": {
                slackChannelId: "C_NULL",
                rootThreadTs: "1700030000.000001",
                hq2ThreadId: "msg_existing_root",
                teamId: "t-null",
                boardChannel: "hq/nullcheck",
                lastSeenReplyTs: "1700030000.000001",
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
          },
        },
        onBoardReply: async () => null,
      });

      let ws: FakeWebSocket | null = null;
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          ws = new FakeWebSocket(url);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      ws!.receiveFrame({
        envelope_id: "env-null-reply",
        type: "events_api",
        payload: {
          event_id: "EvNullReply",
          team_id: "T_NULL",
          event: {
            type: "message",
            channel: "C_NULL",
            channel_type: "channel",
            user: "U_OP",
            ts: "1700030005.000001",
            thread_ts: "1700030000.000001",
            text: "Reply whose Board receipt is null",
          },
        },
      });
      await flush();

      // Durable inbox recorded the replayable payload with status "uncertain" (NEVER "delivered")
      const rec = runtime.getConfig().inboundDeliveries?.["C_NULL:1700030005.000001"];
      expect(rec?.status).toBe("uncertain");
      expect(rec?.text).toBe("Reply whose Board receipt is null");
      expect(rec?.idempotencyKey).toBe("slack:C_NULL:1700030005.000001");
      // Must NOT mark processedSlackEvents or advance lastSeenReplyTs!
      expect(runtime.getConfig().processedSlackEvents?.["C_NULL:1700030005.000001"]).toBeUndefined();
      expect(runtime.getConfig().threadBindings?.["C_NULL:1700030000.000001"]?.lastSeenReplyTs).toBe(
        "1700030000.000001",
      );
    });

    it("4. A61@3 #2: BoardRouter carries idempotencyKey through directHttp + CLI fallback for postMessage & replyToThread, keeping identical-text Slack messages distinct", async () => {
      const boardUrl = "https://api.vercel.com/v1/messageboard/boards/brd_p4?teamId=team_p4";
      const threadId = "msg_22222222-2222-2222-2222-222222222222_1";

      // Simulated Board server dedupe store by idempotencyKey
      const committedRoots = new Map<string, BoardMessage>();
      const committedReplies = new Map<string, BoardMessage>();
      const httpIdempotencyHeaders: string[] = [];
      const httpBodyKeys: string[] = [];
      const cliArgsLog: string[][] = [];
      let rootSeq = 1;
      let replySeq = 2;

      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (method === "POST" && url.includes("/threads") && !url.includes("/messages")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const key = String(body.idempotencyKey ?? "");
          httpIdempotencyHeaders.push(headers["idempotency-key"] ?? "");
          httpBodyKeys.push(key);
          // Server commits root, then drops HTTP response (502)!
          if (!committedRoots.has(key)) {
            committedRoots.set(key, {
              id: `msg_root_srv_${rootSeq++}`,
              channel: String(body.channel ?? "hq/test"),
              text: String(body.text ?? ""),
              createdAt: "2026-12-09T10:00:00.000Z",
              labels: body.labels as Record<string, string> | undefined,
            });
          }
          return new Response(JSON.stringify({ error: { message: "Bad Gateway" } }), { status: 502 });
        }
        if (method === "POST" && url.includes("/threads/thr_22222222-2222-2222-2222-222222222222/messages")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const key = String(body.idempotencyKey ?? "");
          httpIdempotencyHeaders.push(headers["idempotency-key"] ?? "");
          httpBodyKeys.push(key);
          if (!committedReplies.has(key)) {
            committedReplies.set(key, {
              id: `msg_22222222-2222-2222-2222-222222222222_${replySeq++}`,
              channel: "hq/test",
              threadId,
              parentId: threadId,
              text: String(body.text ?? ""),
              createdAt: "2026-12-09T10:01:00.000Z",
              labels: body.labels as Record<string, string> | undefined,
            });
          }
          return new Response(JSON.stringify({ error: { message: "Bad Gateway" } }), { status: 502 });
        }
        if (method === "GET" && url.includes("/threads/thr_22222222-2222-2222-2222-222222222222/messages")) {
          // Return previously committed replies so we can test strict slack_source matching (not text matching!)
          const messages = [
            {
              id: threadId,
              seq: 1,
              text: "Root",
              createdAt: "2026-12-09T10:00:00.000Z",
              by: { handle: "op" },
            },
            ...[...committedReplies.values()].map((m, idx) => ({
              id: m.id,
              seq: idx + 2,
              text: m.text,
              createdAt: m.createdAt,
              labels: m.labels,
            })),
          ];
          return new Response(JSON.stringify({ messages }), { status: 200 });
        }
        return new Response(JSON.stringify({ thread: { messageCount: 1 + committedReplies.size } }), { status: 200 });
      }) as unknown as typeof fetch;

      const router = new BoardRouter({
        boardConfig: { url: boardUrl },
        useDirectHttp: true,
        tokenProvider: () => "tok_p4",
        fetchImpl,
        runner: async (_cmd, args) => {
          cliArgsLog.push([...args]);
          const idemIdx = args.indexOf("--idempotency-key");
          const idemKey = idemIdx >= 0 ? args[idemIdx + 1] : undefined;
          if (args[0] === "board" && args[1] === "post") {
            const msg = idemKey && committedRoots.get(idemKey);
            if (!msg) throw new Error("Expected CLI post fallback to carry matching --idempotency-key");
            return { stdout: JSON.stringify(msg), stderr: "" };
          }
          if (args[0] === "board" && args[1] === "reply") {
            const msg = idemKey && committedReplies.get(idemKey);
            if (!msg) throw new Error("Expected CLI reply fallback to carry matching --idempotency-key");
            return { stdout: JSON.stringify(msg), stderr: "" };
          }
          return { stdout: "[]", stderr: "" };
        },
      });

      // A. postMessage with directHttp 502 -> CLI fallback carries `--idempotency-key` -> server deduplicates to 1 root!
      const rootMsg = await router.postMessage({
        channel: "hq/test",
        text: "bump",
        labels: { slack_source: "C_P4:1700040001.000001" },
        idempotencyKey: "slack:C_P4:1700040001.000001",
      });
      expect(rootMsg?.id).toBe("msg_root_srv_1");
      expect(committedRoots.size).toBe(1);
      expect(httpIdempotencyHeaders[0]).toBe("slack:C_P4:1700040001.000001");
      expect(httpBodyKeys[0]).toBe("slack:C_P4:1700040001.000001");
      expect(cliArgsLog[0]).toContain("--idempotency-key");
      expect(cliArgsLog[0]).toContain("slack:C_P4:1700040001.000001");

      // B. replyToThread #1 ("bump", ts1) commits on directHttp then 502 -> reconciles by slack_source to reply #1!
      const rep1 = await router.replyToThread({
        threadId,
        text: "bump",
        labels: { slack_source: "C_P4:1700040002.000001" },
        idempotencyKey: "slack:C_P4:1700040002.000001",
      });
      expect(rep1?.id).toBe("msg_22222222-2222-2222-2222-222222222222_2");
      expect(committedReplies.size).toBe(1);

      // C. replyToThread #2 (IDENTICAL text "bump", DIFFERENT Slack ts2!) -> MUST stay distinct, NOT match rep1 by text!
      const rep2 = await router.replyToThread({
        threadId,
        text: "bump",
        labels: { slack_source: "C_P4:1700040003.000001" },
        idempotencyKey: "slack:C_P4:1700040003.000001",
      });
      expect(rep2?.id).toBe("msg_22222222-2222-2222-2222-222222222222_3");
      expect(committedReplies.size).toBe(2);
      expect(rep2?.id).not.toBe(rep1?.id);
    });

    it("5. Hydrogen #134: wizard calls conversations.join before conversations.invite when picking an unjoined public channel", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-join",
        appToken: "xapp-1-hub-join",
        configAccessToken: "xoxe.xoxp-join-cfg",
        configRefreshToken: "xoxe-1-join-ref",
        configTokenExpiresAt: Date.now() + 3600_000,
      });

      const apiCallOrder: string[] = [];
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "conversations.list") {
            return new Response(
              JSON.stringify({
                ok: true,
                channels: [
                  { id: "C_PUB_UNJOINED", name: "general-team", is_private: false, is_member: false },
                ],
              }),
              { status: 200 },
            );
          }
          if (method === "conversations.join") {
            apiCallOrder.push(`join:${body.channel}`);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "conversations.invite") {
            apiCallOrder.push(`invite:${body.channel}:${body.users}`);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "conversations.open") {
            return new Response(JSON.stringify({ ok: true, channel: { id: "D_OP_JOIN" } }), { status: 200 });
          }
          if (method === "chat.postMessage") {
            return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: "1700050000.000001" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/join", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_JOIN",
            workspaceTeamId: "T_JOIN",
            hubAppId: "A_HUB_JOIN",
            hubBotUserId: "U_HUB_JOIN",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const daemonClient: SlackWizardDaemonClient = {
        snapshot: async () =>
          ({
            teams: [{ id: "t-pub", name: "pubteam", boardChannel: "hq/pubteam" }],
            sessions: [],
            plugins: [
              {
                id: "slack",
                enabled: true,
                state: "active",
                permissions: ["network", "approval-control", "exec", "board", "session-control"],
              },
            ],
          }) as unknown as DaemonSnapshot,
        call: async (method, params) => {
          if (method === "plugin.rpc") {
            const p = params as { method: string; params?: unknown };
            return (await host.rpcHandlers.get(p.method)?.(p.params)) as never;
          }
          return { ok: true } as never;
        },
      };

      const lines = ["1", "1"]; // Pick team 1, pick existing public channel #1 (C_PUB_UNJOINED)
      await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: () => {},
        promptConfirm: async () => true, // Reuse existing Hub
        promptLine: async () => lines.shift() ?? "",
      });

      // conversations.join MUST happen BEFORE conversations.invite!
      expect(apiCallOrder[0]).toBe("join:C_PUB_UNJOINED");
      expect(apiCallOrder[1]).toBe("invite:C_PUB_UNJOINED:U_OP_JOIN");
    });

    it("6. Hydrogen #134: persists appId/clientId before OAuth and reuses app via apps.manifest.update on retry (zero duplicate app created)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-reuse",
        appToken: "xapp-1-hub-reuse",
        configAccessToken: "xoxe.xoxp-reuse-cfg",
        configRefreshToken: "xoxe-1-reuse-ref",
        configTokenExpiresAt: Date.now() + 3600_000,
      });

      const createdApps: string[] = [];
      const updatedApps: Array<{ appId: string; redirectUrls: string[] }> = [];
      let exchangedClientSecret = "";

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "oauth.v2.access") {
            const params = new URLSearchParams(String(init?.body ?? ""));
            exchangedClientSecret = params.get("client_secret") ?? "";
            return new Response(
              JSON.stringify({
                ok: true,
                access_token: "xoxb-neon-reused",
                bot_user_id: "U_NEON_REUSED",
                team: { id: "T_REUSE", name: "Reuse WS" },
              }),
              { status: 200 },
            );
          }
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "apps.manifest.create") {
            createdApps.push("A_NEON_ONCE");
            return new Response(
              JSON.stringify({
                ok: true,
                app_id: "A_NEON_ONCE",
                credentials: {
                  client_id: "cid-neon-once",
                  client_secret: "csec-neon-secret-123",
                },
              }),
              { status: 200 },
            );
          }
          if (method === "apps.manifest.update") {
            const manifest = body.manifest as { oauth_config?: { redirect_urls?: string[] } };
            updatedApps.push({
              appId: String(body.app_id ?? ""),
              redirectUrls: manifest.oauth_config?.redirect_urls ?? [],
            });
            return new Response(JSON.stringify({ ok: true, app_id: body.app_id }), { status: 200 });
          }
          if (method === "auth.test") {
            return new Response(
              JSON.stringify({ ok: true, user_id: "U_NEON_REUSED", team_id: "T_REUSE", bot_id: "B_NEON_R" }),
              { status: 200 },
            );
          }
          if (method === "conversations.invite" || method === "conversations.open") {
            return new Response(
              JSON.stringify({ ok: true, channel: { id: "D_OP_REUSE" } }),
              { status: 200 },
            );
          }
          if (method === "chat.postMessage") {
            return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: "1700060000.000001" }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/reuse", messages: [] }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_REUSE",
            workspaceTeamId: "T_REUSE",
            hubAppId: "A_HUB_REUSE",
            hubBotUserId: "U_HUB_REUSE",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-reuse": {
                teamId: "t-reuse",
                teamName: "reuseteam",
                boardChannel: "hq/reuseteam",
                slackChannelId: "C_REUSE",
                slackChannelName: "reuseteam",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
      });
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const daemonClient: SlackWizardDaemonClient = {
        snapshot: async () =>
          ({
            teams: [{ id: "t-reuse", name: "reuseteam", boardChannel: "hq/reuseteam" }],
            sessions: [
              { id: "s-neon", name: "neon", teamId: "t-reuse", boardProfile: "reuseteam-neon", kind: "agent" },
            ],
            plugins: [
              {
                id: "slack",
                enabled: true,
                state: "active",
                permissions: ["network", "approval-control", "exec", "board", "session-control"],
              },
            ],
          }) as unknown as DaemonSnapshot,
        call: async (method, params) => {
          if (method === "plugin.rpc") {
            const p = params as { method: string; params?: unknown };
            return (await host.rpcHandlers.get(p.method)?.(p.params)) as never;
          }
          return { ok: true } as never;
        },
      };

      // Pass 1: OAuth times out / user cancels AFTER apps.manifest.create succeeds!
      let server1: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
      await runSlackSetupWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          server1 = await startLocalSlackOAuthServer();
          return server1;
        },
        promptConfirm: async () => true,
        promptLine: async () => "1",
        openUrl: async () => true, // Never completes OAuth -> times out cleanly!
        oauthTimeoutMs: 60,
      });

      // App created ONCE and persisted BEFORE OAuth finished; clientSecret lives ONLY in secretStore (never config JSON!)
      expect(createdApps).toEqual(["A_NEON_ONCE"]);
      expect(runtime.getConfig().agentIdentities?.["t-reuse:neon"]?.appId).toBe("A_NEON_ONCE");
      expect(runtime.getConfig().agentIdentities?.["t-reuse:neon"]?.clientId).toBe("cid-neon-once");
      expect(runtime.getConfig().agentIdentities?.["t-reuse:neon"]?.status).toBe("pending_oauth");
      expect(JSON.stringify(runtime.getConfig())).not.toContain("csec-neon-secret-123");
      expect((await secretStore.load()).agentTokens?.["t-reuse:neon"]?.clientSecret).toBe(
        "csec-neon-secret-123",
      );

      // Pass 2: Retry via `runSlackPersonasSyncWizard` -> MUST reuse A_NEON_ONCE via apps.manifest.update (ZERO second create!)
      let server2: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
      const synced = await runSlackPersonasSyncWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          server2 = await startLocalSlackOAuthServer();
          return server2;
        },
        openUrl: async (url) => {
          const u = new URL(url);
          queueMicrotask(() => {
            server2?.dispatchCallback(
              `${u.searchParams.get("redirect_uri")!}?code=c_reused_ok&state=${u.searchParams.get("state")!}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      expect(createdApps).toEqual(["A_NEON_ONCE"]); // STILL only 1 create call ever!
      expect(updatedApps).toHaveLength(1);
      expect(updatedApps[0]?.appId).toBe("A_NEON_ONCE");
      expect(updatedApps[0]?.redirectUrls).toEqual([server2!.redirectUri]);
      expect(exchangedClientSecret).toBe("csec-neon-secret-123");
      expect(synced).toEqual(["neon"]);
      expect(runtime.getConfig().agentIdentities?.["t-reuse:neon"]?.status).toBe("active");
    });
  });

  describe("Pass 5 — A61@4 Durable Inbox, Cutover Boundary, Out-of-Order Replies & Secret-Store Resilience", () => {
    it("1. A61@4 #1: pre-commit Board outage persists full replayable inbox record and recovers ONCE on restart with exact idempotencyKey", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-a614-1",
        appToken: "xapp-1-hub-a614-1",
      });

      let boardDown = true;
      const committedByKey = new Map<string, SlackBoardMessage>();
      const observedKeys: string[] = [];

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_A614",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-outage": {
                teamId: "t-outage",
                teamName: "outage",
                boardChannel: "hq/outage",
                slackChannelId: "C_OUTAGE",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
        onBoardPost: async (params) => {
          const key = params.idempotencyKey ?? "";
          observedKeys.push(key);
          if (boardDown) {
            throw new Error("ECONNREFUSED: Board unavailable pre-commit");
          }
          if (!committedByKey.has(key)) {
            committedByKey.set(key, {
              id: `msg_outage_${committedByKey.size + 1}`,
              channel: params.channel,
              text: params.text,
              createdAt: "2026-12-09T10:00:00.000Z",
              labels: params.labels,
            });
          }
          return committedByKey.get(key)!;
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/a614-1", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      let ws1: FakeWebSocket | null = null;
      const run1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          ws1 = new FakeWebSocket(url);
          return ws1;
        },
      });
      await run1.activate();
      await flush();

      const eventPayload = {
        team_id: "T_A614",
        event_id: "EvOutage1",
        event: {
          type: "message",
          channel: "C_OUTAGE",
          channel_type: "channel",
          user: "U_OP",
          ts: "1700070001.000001",
          text: "Ship hotfix once Board is back",
        },
      };

      ws1!.receiveFrame({
        envelope_id: "env-outage-1",
        type: "events_api",
        payload: eventPayload,
      });
      await flush();

      // Event is durable on disk with full replayable payload + idempotencyKey and ACKed cleanly
      expect(ws1!.sent).toContain(JSON.stringify({ envelope_id: "env-outage-1" }));
      const stored = run1.getConfig().inboundDeliveries?.["C_OUTAGE:1700070001.000001"];
      expect(stored).toMatchObject({
        status: "uncertain",
        text: "Ship hotfix once Board is back",
        userId: "U_OP",
        boardChannel: "hq/outage",
        idempotencyKey: "slack:C_OUTAGE:1700070001.000001",
      });
      expect(committedByKey.size).toBe(0);
      await run1.dispose();

      // Board recovers, daemon restarts (Slack history is empty!) -> drains ONCE using exact idempotencyKey!
      boardDown = false;
      const run2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run2.activate();
      cleanups.push(() => run2.dispose());
      await flush();

      expect(committedByKey.size).toBe(1);
      expect(observedKeys).toEqual([
        "slack:C_OUTAGE:1700070001.000001",
        "slack:C_OUTAGE:1700070001.000001",
      ]);
      expect(run2.getConfig().inboundDeliveries?.["C_OUTAGE:1700070001.000001"]?.status).toBe("delivered");
      expect(run2.getConfig().threadBindings?.["C_OUTAGE:1700070001.000001"]?.hq2ThreadId).toBe(
        "msg_outage_1",
      );

      // Redelivery after recovery is a clean no-op
      await run2.handleEventsApi({ ...eventPayload, event_id: "EvOutage1Redeliver" });
      expect(committedByKey.size).toBe(1);
      expect(observedKeys).toHaveLength(2);
    });

    it("2. A61@4 #2: slow/hung Board write ACKs within <1.5s budget after durable inbox persist and recovers on restart with empty Slack history", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-a614-2",
        appToken: "xapp-1-hub-a614-2",
      });

      let hangBoard = true;
      let releaseHungBoard: (() => void) | null = null;
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_SLOW",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-slow": {
                teamId: "t-slow",
                teamName: "slow",
                boardChannel: "hq/slow",
                slackChannelId: "C_SLOW",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
        onBoardPost: async (params) => {
          if (hangBoard) {
            await new Promise<void>((r) => {
              releaseHungBoard = r;
            });
            throw new Error("aborted on shutdown");
          }
          return {
            id: "msg_slow_recovered_1",
            channel: params.channel,
            text: params.text,
            createdAt: "2026-12-09T10:01:00.000Z",
            labels: params.labels,
          };
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          // Slack conversations.history ALWAYS returns empty [] — recovery MUST come from durable local inbox!
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/a614-2", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      let ws1: FakeWebSocket | null = null;
      const run1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        socketAckBudgetMs: 120,
        webSocketFactory: (url) => {
          ws1 = new FakeWebSocket(url);
          return ws1;
        },
      });
      await run1.activate();
      await flush();

      const t0 = Date.now();
      ws1!.receiveFrame({
        envelope_id: "env-slow-1",
        type: "events_api",
        payload: {
          team_id: "T_SLOW",
          event_id: "EvSlow1",
          event: {
            type: "message",
            channel: "C_SLOW",
            channel_type: "channel",
            user: "U_OP",
            ts: "1700071001.000001",
            text: "Survive slow Board hang across restart",
          },
        },
      });

      // Wait up to 1.5s for ACK (must arrive well under 1.5s while Board is still hung!)
      while (ws1!.sent.length === 0 && Date.now() - t0 < 1_500) {
        await flush(20);
      }
      const ackElapsedMs = Date.now() - t0;
      expect(ackElapsedMs).toBeLessThan(1_500);
      expect(ws1!.sent).toContain(JSON.stringify({ envelope_id: "env-slow-1" }));
      expect(run1.getConfig().inboundDeliveries?.["C_SLOW:1700071001.000001"]?.status).toBe("submitting");

      // Simulate daemon crash & restart with Board healthy, empty Slack history, and ZERO Slack redeliveries!
      await run1.dispose();
      hangBoard = false;

      const run2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run2.activate();
      cleanups.push(() => {
        releaseHungBoard?.();
        return run2.dispose();
      });
      await flush();

      expect(run2.getConfig().inboundDeliveries?.["C_SLOW:1700071001.000001"]?.status).toBe("delivered");
      expect(run2.getConfig().threadBindings?.["C_SLOW:1700071001.000001"]?.hq2ThreadId).toBe(
        "msg_slow_recovered_1",
      );
      expect(host.boardPosts.filter((p) => p.text === "Survive slow Board hang across restart").length).toBeGreaterThanOrEqual(
        1,
      );
    });

    it("3. A61@4 #3: durable cutoverAfterTs drops <= cutover messages while accepting out-of-order post-cutover roots", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-a614-3",
        appToken: "xapp-1-hub-a614-3",
      });

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "conversations.history") {
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [{ ts: "10.000000", user: "U_OP", text: "Last cloud-synced msg" }],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/a614-3", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CUT",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#cut", boardChannel: "hq/cut", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cut": {
                teamId: "t-cut",
                teamName: "cut",
                boardChannel: "hq/cut",
                slackChannelId: "C_CUT",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 10_000,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Unpause freezes durable cutoverAfterTs strictly at confirmation timestamp "10.000000" (0µs fudge!)
      await runtime.bridge.setChannelTransport("hq/cut", "local_socket", {
        confirmCloudDisabled: true,
      });
      expect(runtime.getConfig().teamLinks?.["t-cut"]?.cutoverAfterTs).toBe("10.000000");
      expect(runtime.getConfig().teamLinks?.["t-cut"]?.lastHistoryTs).toBe("10.000000");

      // Pre-cutover messages (<= 10.000000, including numeric test "2.000001" < "10.000000"!) MUST be silently dropped
      await runtime.handleEventsApi({
        team_id: "T_CUT",
        event_id: "EvCutEq",
        event: { type: "message", channel: "C_CUT", user: "U_OP", ts: "10.000000", text: "At cutover boundary" },
      });
      await runtime.handleEventsApi({
        team_id: "T_CUT",
        event_id: "EvCutOld",
        event: { type: "message", channel: "C_CUT", user: "U_OP", ts: "2.000001", text: "Older than cutover (2 < 10 numerically)" },
      });
      expect(host.boardPosts).toHaveLength(0);

      // Post-cutover messages arriving OUT OF ORDER (12.000001 first, then 11.000001) MUST BOTH be accepted!
      await runtime.handleEventsApi({
        team_id: "T_CUT",
        event_id: "EvCut12",
        event: { type: "message", channel: "C_CUT", user: "U_OP", ts: "12.000001", text: "Post-cutover msg 12" },
      });
      expect(runtime.getConfig().teamLinks?.["t-cut"]?.lastHistoryTs).toBe("12.000001");
      expect(runtime.getConfig().teamLinks?.["t-cut"]?.cutoverAfterTs).toBe("10.000000");

      await runtime.handleEventsApi({
        team_id: "T_CUT",
        event_id: "EvCut11",
        event: { type: "message", channel: "C_CUT", user: "U_OP", ts: "11.000001", text: "Out-of-order post-cutover msg 11" },
      });
      expect(host.boardPosts.map((p) => p.text)).toEqual([
        "Post-cutover msg 12",
        "Out-of-order post-cutover msg 11",
      ]);
    });

    it("4. A61@4 #4: out-of-order child reply arriving before parent root NEVER becomes a Board root and attaches cleanly once parent arrives (or is fetched)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-a614-4",
        appToken: "xapp-1-hub-a614-4",
      });

      let returnParentFromRepliesApi = false;
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "conversations.replies") {
            if (returnParentFromRepliesApi && body.ts === "1700080010.000001") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  messages: [
                    { ts: "1700080010.000001", user: "U_OP", text: "Fetched parent root B" },
                    {
                      ts: "1700080011.000001",
                      thread_ts: "1700080010.000001",
                      user: "U_OP",
                      text: "Child B fetched via replies",
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/a614-4", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_OOO",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-ooo": {
                teamId: "t-ooo",
                teamName: "ooo",
                boardChannel: "hq/ooo",
                slackChannelId: "C_OOO",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Case A: Child reply arrives BEFORE parent root, and getThreadReplies does not have parent yet
      await runtime.handleEventsApi({
        team_id: "T_OOO",
        event_id: "EvChildFirst",
        event: {
          type: "message",
          channel: "C_OOO",
          user: "U_OP",
          ts: "1700080002.000001",
          thread_ts: "1700080001.000001",
          text: "Clarification arriving before root",
        },
      });

      // Child MUST NOT be posted as a Board root! It stays persisted as "awaiting_parent"
      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(0);
      expect(runtime.getConfig().inboundDeliveries?.["C_OOO:1700080002.000001"]?.status).toBe(
        "awaiting_parent",
      );

      // Now parent root arrives -> parent posts as single root AND waiting child immediately attaches as reply!
      await runtime.handleEventsApi({
        team_id: "T_OOO",
        event_id: "EvParentSecond",
        event: {
          type: "message",
          channel: "C_OOO",
          user: "U_OP",
          ts: "1700080001.000001",
          text: "Original parent root A",
        },
      });

      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Original parent root A");
      expect(host.boardReplies).toHaveLength(1);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: "msg_root_1",
        text: "Clarification arriving before root",
      });
      expect(runtime.getConfig().inboundDeliveries?.["C_OOO:1700080002.000001"]?.status).toBe("delivered");

      // Case B: Child reply arrives before parent root, and getThreadReplies CAN fetch parent immediately
      returnParentFromRepliesApi = true;
      await runtime.handleEventsApi({
        team_id: "T_OOO",
        event_id: "EvChildFetchParent",
        event: {
          type: "message",
          channel: "C_OOO",
          user: "U_OP",
          ts: "1700080011.000001",
          thread_ts: "1700080010.000001",
          text: "Child B fetched via replies",
        },
      });

      expect(host.boardPosts).toHaveLength(2);
      expect(host.boardPosts[1]?.text).toBe("Fetched parent root B");
      expect(host.boardReplies).toHaveLength(2);
      expect(host.boardReplies[1]).toMatchObject({
        threadId: "msg_root_3",
        text: "Child B fetched via replies",
      });
    });

    it("5. A61@4 #5: transient secret-store failure preserves existing appId with ZERO duplicate Slack apps, and resumes cleanly when recovered", async () => {
      let secretStoreDown = false;
      const backing = new MemorySecretStore({
        botToken: "xoxb-hub-sec",
        appToken: "xapp-1-hub-sec",
        configAccessToken: "xoxe.xoxp-sec-cfg",
        configRefreshToken: "xoxe-1-sec-ref",
        configTokenExpiresAt: Date.now() + 3600_000,
        agentTokens: {
          "t-sec:neon": { clientSecret: "csec-existing-neon" },
        },
      });
      const flakySecretStore: SlackSecretStore = {
        describeBackend: () => "file",
        load: async () => {
          if (secretStoreDown) {
            throw new Error("Keychain temporarily locked");
          }
          return backing.load();
        },
        save: (t) => backing.save(t),
        clear: () => backing.clear(),
        deleteAgentToken: (k) => backing.deleteAgentToken(k),
      };

      let createCalls = 0;
      let updateCalls = 0;
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "oauth.v2.access") {
            return new Response(
              JSON.stringify({
                ok: true,
                access_token: "xoxb-neon-sec-ok",
                bot_user_id: "U_NEON_SEC",
                team: { id: "T_SEC", name: "Sec WS" },
              }),
              { status: 200 },
            );
          }
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "apps.manifest.create") {
            createCalls++;
            return new Response(
              JSON.stringify({
                ok: true,
                app_id: `A_DUP_${createCalls}`,
                credentials: { client_id: "cid-dup", client_secret: "csec-dup" },
              }),
              { status: 200 },
            );
          }
          if (method === "apps.manifest.update") {
            updateCalls++;
            return new Response(JSON.stringify({ ok: true, app_id: body.app_id }), { status: 200 });
          }
          if (method === "auth.test") {
            return new Response(
              JSON.stringify({ ok: true, user_id: "U_NEON_SEC", team_id: "T_SEC", bot_id: "B_NEON_SEC" }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/sec", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP_SEC",
            workspaceTeamId: "T_SEC",
            hubAppId: "A_HUB_SEC",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-sec": {
                teamId: "t-sec",
                teamName: "secteam",
                boardChannel: "hq/secteam",
                slackChannelId: "C_SEC",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            agentIdentities: {
              "t-sec:neon": {
                agentKey: "t-sec:neon",
                sessionId: "s-neon",
                teamId: "t-sec",
                teamName: "secteam",
                agentName: "neon",
                boardProfile: "secteam-neon",
                appId: "A_EXISTING_99",
                clientId: "cid-existing-99",
                status: "pending_oauth",
                joinedChannelIds: [],
                createdAt: "2026-12-09T09:00:00.000Z",
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: flakySecretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const daemonClient: SlackWizardDaemonClient = {
        snapshot: async () =>
          ({
            teams: [{ id: "t-sec", name: "secteam", boardChannel: "hq/secteam" }],
            sessions: [
              { id: "s-neon", name: "neon", teamId: "t-sec", boardProfile: "secteam-neon", kind: "agent" },
            ],
            plugins: [
              {
                id: "slack",
                enabled: true,
                state: "active",
                permissions: ["network", "approval-control", "exec", "board", "session-control"],
              },
            ],
          }) as unknown as DaemonSnapshot,
        call: async (method, params) => {
          if (method === "plugin.rpc") {
            const p = params as { method: string; params?: unknown };
            return (await host.rpcHandlers.get(p.method)?.(p.params)) as never;
          }
          return { ok: true } as never;
        },
      };

      // Pass 1: Secret store throws on getPendingAgentClientSecret (after getState succeeds!)
      const origGetState = host.rpcHandlers.get("slack.getState")!;
      host.rpcHandlers.set("slack.getState", async (p) => {
        const prev = secretStoreDown;
        secretStoreDown = false;
        try {
          return await origGetState(p);
        } finally {
          secretStoreDown = prev;
        }
      });

      secretStoreDown = true;
      const outLines: string[] = [];
      const synced1 = await runSlackPersonasSyncWizard({
        client: daemonClient,
        api,
        out: (l) => outLines.push(l),
        openUrl: async () => true,
        oauthTimeoutMs: 5_000,
      });

      // CRITICAL: ZERO duplicate apps created, existing appId preserved intact!
      expect(createCalls).toBe(0);
      expect(updateCalls).toBe(0);
      expect(synced1).toEqual([]);
      expect(runtime.getConfig().agentIdentities?.["t-sec:neon"]?.appId).toBe("A_EXISTING_99");
      expect(runtime.getConfig().agentIdentities?.["t-sec:neon"]?.clientId).toBe("cid-existing-99");
      expect(outLines.join("\n")).toContain("A_EXISTING_99");

      // Pass 2: Secret store recovers -> reuses A_EXISTING_99 via apps.manifest.update with ZERO duplicate create!
      secretStoreDown = false;
      let server2: Awaited<ReturnType<typeof startLocalSlackOAuthServer>> | null = null;
      const synced2 = await runSlackPersonasSyncWizard({
        client: daemonClient,
        api,
        out: () => {},
        startOAuthServer: async () => {
          server2 = await startLocalSlackOAuthServer();
          return server2;
        },
        openUrl: async (url) => {
          const u = new URL(url);
          queueMicrotask(() => {
            server2?.dispatchCallback(
              `${u.searchParams.get("redirect_uri")!}?code=c_sec_ok&state=${u.searchParams.get("state")!}`,
            );
          });
          return true;
        },
        oauthTimeoutMs: 5_000,
      });

      expect(createCalls).toBe(0);
      expect(updateCalls).toBe(1);
      expect(synced2).toEqual(["neon"]);
      expect(runtime.getConfig().agentIdentities?.["t-sec:neon"]?.appId).toBe("A_EXISTING_99");
      expect(runtime.getConfig().agentIdentities?.["t-sec:neon"]?.status).toBe("active");
    });
  });

  describe("Pass 6 — A61@5 Inbox Boundary Cases (STORAGE_RETRY, INBOX_LIMIT, CUTOVER_CHILD)", () => {
    it("1. STORAGE_RETRY: rolls back uncommitted in-memory inbox entry when saveConfig fails and sends 0 ACKs across redeliveries until storage recovers", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-sr",
        appToken: "xapp-1-hub-sr",
      });

      let storageDown = false;
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_SR",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-sr": {
                teamId: "t-sr",
                teamName: "sr",
                boardChannel: "hq/sr",
                slackChannelId: "C_SR",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
          },
        },
        onStorageSet: async () => {
          if (storageDown) {
            throw new Error("ENOSPC: disk full while saving slack config");
          }
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/sr", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      let ws: FakeWebSocket | null = null;
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          ws = new FakeWebSocket(url);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      const payload = {
        team_id: "T_SR",
        event_id: "EvStorageFail1",
        event: {
          type: "message",
          channel: "C_SR",
          channel_type: "channel",
          user: "U_OP",
          ts: "1700090001.000001",
          text: "Must not ACK while storage fails",
        },
      };

      // Storage rejects writes -> first envelope AND redelivered envelope MUST send 0 ACKs and leave ZERO uncommitted entry in memory!
      storageDown = true;
      ws!.receiveFrame({ envelope_id: "env-sr-1", type: "events_api", payload });
      await flush();
      expect(ws!.sent).toEqual([]);
      expect(runtime.getConfig().inboundDeliveries?.["C_SR:1700090001.000001"]).toBeUndefined();
      expect(host.boardPosts).toHaveLength(0);

      // Redeliver while storage is STILL down -> must STILL fail & send 0 ACKs (never fooled by stale in-memory entry!)
      ws!.receiveFrame({ envelope_id: "env-sr-2", type: "events_api", payload });
      await flush();
      expect(ws!.sent).toEqual([]);
      expect(runtime.getConfig().inboundDeliveries?.["C_SR:1700090001.000001"]).toBeUndefined();
      expect(host.boardPosts).toHaveLength(0);

      // Storage recovers -> third redelivery persists cleanly, posts ONCE to Board, and ACKs!
      storageDown = false;
      ws!.receiveFrame({ envelope_id: "env-sr-3", type: "events_api", payload });
      await flush();
      expect(ws!.sent).toEqual([JSON.stringify({ envelope_id: "env-sr-3" })]);
      expect(host.boardPosts).toHaveLength(1);
      expect(runtime.getConfig().inboundDeliveries?.["C_SR:1700090001.000001"]?.status).toBe("delivered");
    });

    it("2. INBOX_LIMIT: preserves pending awaiting_parent child across compaction of 999 settled entries + restart, and applies backpressure (0 ACKs) when all slots are pending", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-lim",
        appToken: "xapp-1-hub-lim",
      });

      // Seed inbox with 1 oldest pending child + 999 settled delivered entries (= MAX_INBOUND_DELIVERIES)
      const initialInbound: Record<string, import("../plugins/slack/src/types.js").SlackInboundDelivery> = {
        "C_LIM:1700000002.000001": {
          slackChannelId: "C_LIM",
          ts: "1700000002.000001",
          threadTs: "1700000001.000001",
          userId: "U_OP",
          teamId: "T_LIM",
          text: "Oldest pending child waiting for parent",
          boardChannel: "hq/lim",
          teamIdRef: "t-lim",
          idempotencyKey: "slack:C_LIM:1700000002.000001",
          status: "awaiting_parent",
          createdAt: "2026-12-09T09:00:00.000Z",
          updatedAt: "2026-12-09T09:00:00.000Z",
        },
      };
      for (let i = 0; i < MAX_INBOUND_DELIVERIES - 1; i++) {
        const ts = `1700001000.${String(i + 1).padStart(6, "0")}`;
        initialInbound[`C_LIM:${ts}`] = {
          slackChannelId: "C_LIM",
          ts,
          userId: "U_OP",
          teamId: "T_LIM",
          text: `Settled ${i}`,
          boardChannel: "hq/lim",
          teamIdRef: "t-lim",
          idempotencyKey: `slack:C_LIM:${ts}`,
          status: "delivered",
          hq2MessageId: `msg_settled_${i}`,
          hq2ThreadId: `msg_settled_${i}`,
          createdAt: "2026-12-09T09:01:00.000Z",
          updatedAt: "2026-12-09T09:01:00.000Z",
        };
      }

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_LIM",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-lim": {
                teamId: "t-lim",
                teamName: "lim",
                boardChannel: "hq/lim",
                slackChannelId: "C_LIM",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            inboundDeliveries: initialInbound,
          },
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/lim", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const run1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run1.activate();

      // Add a new live message hitting MAX_INBOUND_DELIVERIES + 1 -> MUST evict oldest settled entry, NEVER the pending child!
      await run1.handleEventsApi({
        team_id: "T_LIM",
        event_id: "EvLimNew",
        event: {
          type: "message",
          channel: "C_LIM",
          user: "U_OP",
          ts: "1700002000.000001",
          text: "New message triggering compaction",
        },
      });

      expect(Object.keys(run1.getConfig().inboundDeliveries ?? {})).toHaveLength(MAX_INBOUND_DELIVERIES);
      expect(run1.getConfig().inboundDeliveries?.["C_LIM:1700000002.000001"]?.status).toBe("awaiting_parent");
      // Oldest settled entry was evicted to make room
      expect(run1.getConfig().inboundDeliveries?.["C_LIM:1700001000.000001"]).toBeUndefined();
      await run1.dispose();

      // Restart (runs normalizeConfig -> trimInboundDeliveries) -> pending child MUST still survive!
      const run2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run2.activate();
      cleanups.push(() => run2.dispose());
      expect(run2.getConfig().inboundDeliveries?.["C_LIM:1700000002.000001"]?.status).toBe("awaiting_parent");

      // Part B: Backpressure when ALL MAX_INBOUND_DELIVERIES slots are occupied by pending entries -> throws & sends 0 ACKs!
      const allPending: Record<string, import("../plugins/slack/src/types.js").SlackInboundDelivery> = {};
      for (let i = 0; i < MAX_INBOUND_DELIVERIES; i++) {
        const ts = `1700003000.${String(i + 1).padStart(6, "0")}`;
        allPending[`C_BP:${ts}`] = {
          slackChannelId: "C_BP",
          ts,
          threadTs: "1700002999.000001",
          userId: "U_OP",
          teamId: "T_BP",
          text: `Pending ${i}`,
          boardChannel: "hq/bp",
          teamIdRef: "t-bp",
          idempotencyKey: `slack:C_BP:${ts}`,
          status: "awaiting_parent",
          createdAt: "2026-12-09T09:00:00.000Z",
          updatedAt: "2026-12-09T09:00:00.000Z",
        };
      }
      const bpHost = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_BP",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-bp": {
                teamId: "t-bp",
                teamName: "bp",
                boardChannel: "hq/bp",
                slackChannelId: "C_BP",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            inboundDeliveries: allPending,
          },
        },
      });
      let wsBp: FakeWebSocket | null = null;
      const bpRuntime = createSlackPluginRuntime(bpHost.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => {
          wsBp = new FakeWebSocket(url);
          return wsBp;
        },
      });
      await bpRuntime.activate();
      cleanups.push(() => bpRuntime.dispose());
      await flush();

      wsBp!.receiveFrame({
        envelope_id: "env-bp-1",
        type: "events_api",
        payload: {
          team_id: "T_BP",
          event_id: "EvBpOverflow",
          event: {
            type: "message",
            channel: "C_BP",
            channel_type: "channel",
            user: "U_OP",
            ts: "1700004000.000001",
            text: "Overflow message when all 1000 slots pending",
          },
        },
      });
      await flush();

      // Backpressure MUST reject without mutating config or sending ACK!
      expect(wsBp!.sent).toEqual([]);
      expect(bpRuntime.getConfig().inboundDeliveries?.["C_BP:1700004000.000001"]).toBeUndefined();
      expect(bpHost.boardPosts).toHaveLength(0);
    });

    it("3. CUTOVER_CHILD: cutover at now=20_000 with older root 10.000001 sets cutoverAfterTs=20.000000, excludes delayed reply 19.000001, and delivers 21.000001", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cc",
        appToken: "xapp-1-hub-cc",
      });

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "conversations.history") {
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [
                  {
                    ts: "10.000001",
                    user: "U_OP",
                    text: "Old cloud-synced root",
                    reply_count: 1,
                    latest_reply: "18.000001",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cc", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CC",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#cc", boardChannel: "hq/cc", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cc": {
                teamId: "t-cc",
                teamName: "cc",
                boardChannel: "hq/cc",
                slackChannelId: "C_CC",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 20_000,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Confirm cutover at now=20_000 while latest history root is 10.000001 (latest_reply 18.000001)
      // -> cutoverAfterTs MUST be max(20.000000, 10.000001, 18.000001) = "20.000000"!
      await runtime.bridge.setChannelTransport("hq/cc", "local_socket", {
        confirmCloudDisabled: true,
      });
      expect(runtime.getConfig().teamLinks?.["t-cc"]?.cutoverAfterTs).toBe("20.000000");
      expect(runtime.getConfig().teamLinks?.["t-cc"]?.lastHistoryTs).toBe("20.000000");

      // Delayed reply at 19.000001 on old root 10.000001 MUST be dropped (<= 20.000000)!
      await runtime.handleEventsApi({
        team_id: "T_CC",
        event_id: "EvDelayedReply19",
        event: {
          type: "message",
          channel: "C_CC",
          user: "U_OP",
          ts: "19.000001",
          thread_ts: "10.000001",
          text: "Pre-cutover delayed reply",
        },
      });
      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(0);
      expect(runtime.getConfig().inboundDeliveries?.["C_CC:19.000001"]).toBeUndefined();

      // Post-cutover message at 21.000001 (> 20.000000) MUST be delivered cleanly!
      await runtime.handleEventsApi({
        team_id: "T_CC",
        event_id: "EvPostCut21",
        event: {
          type: "message",
          channel: "C_CC",
          user: "U_OP",
          ts: "21.000001",
          text: "Post-cutover message at 21s",
        },
      });
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Post-cutover message at 21s");
    });
  });

  describe("Pass 7 — A61@6 Overlapping Storage Rollback & Atomic Cutover Boundaries", () => {
    it("1. OVERLAPPING_STORAGE: per-key rollback on saveConfig failure NEVER clobbers a concurrent accepted inbox write that compacted inboundDeliveries", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-os",
        appToken: "xapp-1-hub-os",
      });

      // Seed exactly MAX_INBOUND_DELIVERIES settled entries so every new message triggers compaction (new map object!)
      const seeded: Record<string, import("../plugins/slack/src/types.js").SlackInboundDelivery> = {};
      for (let i = 0; i < MAX_INBOUND_DELIVERIES; i++) {
        const ts = `1700001000.${String(i + 1).padStart(6, "0")}`;
        seeded[`C_OS:${ts}`] = {
          slackChannelId: "C_OS",
          ts,
          userId: "U_OP",
          teamId: "T_OS",
          text: `Settled ${i}`,
          boardChannel: "hq/os",
          teamIdRef: "t-os",
          idempotencyKey: `slack:C_OS:${ts}`,
          status: "delivered",
          hq2MessageId: `msg_os_${i}`,
          hq2ThreadId: `msg_os_${i}`,
          createdAt: "2026-12-09T09:00:00.000Z",
          updatedAt: "2026-12-09T09:00:00.000Z",
        };
      }

      let failFirstSave!: () => void;
      let firstSaveStarted!: () => void;
      const firstSaveStartedP = new Promise<void>((r) => {
        firstSaveStarted = r;
      });
      const firstSaveGate = new Promise<void>((r) => {
        failFirstSave = r;
      });
      let heldFirst = false;

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_OS",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-os": {
                teamId: "t-os",
                teamName: "os",
                boardChannel: "hq/os",
                slackChannelId: "C_OS",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
              },
            },
            inboundDeliveries: seeded,
          },
        },
        onStorageSet: async (_key, value) => {
          const cfg = value as import("../plugins/slack/src/types.js").SlackPluginConfig;
          if (!heldFirst && cfg.inboundDeliveries?.["C_OS:1700095001.000001"]) {
            heldFirst = true;
            firstSaveStarted();
            await firstSaveGate;
            throw new Error("Simulated transient storage failure for first message");
          }
        },
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/os", messages: [] }), {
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

      // 1. "first" starts persisting and hangs inside saveConfig()
      const firstPromise = runtime.handleEventsApi({
        team_id: "T_OS",
        event_id: "EvFirstOs",
        event: {
          type: "message",
          channel: "C_OS",
          user: "U_OP",
          ts: "1700095001.000001",
          text: "First message whose saveConfig fails",
        },
      });
      await firstSaveStartedP;

      // 2. While "first" is still in saveConfig(), "second" arrives, compacts inboundDeliveries into a NEW map, saves, and delivers!
      await runtime.handleEventsApi({
        team_id: "T_OS",
        event_id: "EvSecondOs",
        event: {
          type: "message",
          channel: "C_OS",
          user: "U_OP",
          ts: "1700095002.000001",
          text: "Second message accepted concurrently",
        },
      });
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Second message accepted concurrently");
      expect(runtime.getConfig().inboundDeliveries?.["C_OS:1700095002.000001"]?.status).toBe("delivered");

      // 3. Now "first"'s saveConfig() rejects -> MUST roll back ONLY "first" and NEVER clobber "second"!
      failFirstSave();
      await expect(firstPromise).rejects.toThrow(/Simulated transient storage failure/i);

      expect(runtime.getConfig().inboundDeliveries?.["C_OS:1700095001.000001"]).toBeUndefined();
      expect(runtime.getConfig().inboundDeliveries?.["C_OS:1700095002.000001"]?.status).toBe("delivered");
      expect(host.boardPosts).toHaveLength(1);
    });

    it("2. FIRST_LINK: establishes durable cutoverAfterTs on first-time linkTeam({ confirmCloudDisabled: true }) with empty history", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-fl",
        appToken: "xapp-1-hub-fl",
      });

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/fl", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_FL",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#first", boardChannel: "hq/first", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {}, // Brand-new link — NO prior teamLinks entry!
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 20_000,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const link = await runtime.bridge.linkTeam({
        teamId: "t-first",
        teamName: "first",
        boardChannel: "hq/first",
        slackChannelId: "C_FIRST",
        confirmCloudDisabled: true,
      });

      expect(link.pausedAwaitingCloudDisable).toBe(false);
      expect(link.cutoverAfterTs).toBe("20.000000");
      expect(link.lastHistoryTs).toBe("20.000000");

      // Pre-cutover message dropped; post-cutover message delivered!
      await runtime.handleEventsApi({
        team_id: "T_FL",
        event_id: "EvFl19",
        event: { type: "message", channel: "C_FIRST", user: "U_OP", ts: "19.000001", text: "Pre-cutover 19" },
      });
      expect(host.boardPosts).toHaveLength(0);

      await runtime.handleEventsApi({
        team_id: "T_FL",
        event_id: "EvFl21",
        event: { type: "message", channel: "C_FIRST", user: "U_OP", ts: "21.000001", text: "Post-cutover 21" },
      });
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Post-cutover 21");
    });

    it("3. CUTOVER_IN_FLIGHT: stays paused & enforces confirm boundary while history fetch is in flight, ignores > confirmSecondCeilingTs, and delivers 21.000001 once", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cif",
        appToken: "xapp-1-hub-cif",
      });

      let historyStarted!: () => void;
      let releaseHistory!: () => void;
      const historyStartedP = new Promise<void>((r) => {
        historyStarted = r;
      });
      const historyGate = new Promise<void>((r) => {
        releaseHistory = r;
      });
      let holdFirstHistory = true;

      const historyMessages: SlackHistoryMessage[] = [
        { ts: "21.000001", user: "U_OP", text: "Post-confirm message 21" },
        { ts: "19.000001", user: "U_OP", text: "Late pre-confirm message 19" },
      ];

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const method = String(input).split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (method === "conversations.history") {
            if (holdFirstHistory) {
              holdFirstHistory = false;
              historyStarted();
              await historyGate;
            }
            const oldest = typeof body.oldest === "string" ? Number.parseFloat(body.oldest) : -1;
            const filtered = historyMessages.filter((m) => Number.parseFloat(m.ts) > oldest);
            return new Response(JSON.stringify({ ok: true, messages: filtered }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cif", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CIF",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#cif", boardChannel: "hq/cif", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cif": {
                teamId: "t-cif",
                teamName: "cif",
                boardChannel: "hq/cif",
                slackChannelId: "C_CIF",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 20_000,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Start confirming cutover at now=20_000 -> pauses on in-flight conversations.history!
      const confirmPromise = runtime.bridge.setChannelTransport("hq/cif", "local_socket", {
        confirmCloudDisabled: true,
      });
      await historyStartedP;

      // While history is STILL in flight: channel MUST stay paused AND cutoverAfterTs is already "20.000000"!
      expect(runtime.getConfig().teamLinks?.["t-cif"]?.pausedAwaitingCloudDisable).toBe(true);
      expect(runtime.getConfig().teamLinks?.["t-cif"]?.cutoverAfterTs).toBe("20.000000");

      // Late pre-confirm event 19.000001 arriving during in-flight history MUST be dropped!
      await runtime.handleEventsApi({
        team_id: "T_CIF",
        event_id: "EvCif19",
        event: { type: "message", channel: "C_CIF", user: "U_OP", ts: "19.000001", text: "Late pre-confirm message 19" },
      });
      expect(host.boardPosts).toHaveLength(0);

      // Release history returning [21.000001, 19.000001] -> 21.000001 > 20.999999 MUST NOT advance cutoverAfterTs!
      releaseHistory();
      await confirmPromise;

      expect(runtime.getConfig().teamLinks?.["t-cif"]?.pausedAwaitingCloudDisable).toBe(false);
      expect(runtime.getConfig().teamLinks?.["t-cif"]?.cutoverAfterTs).toBe("20.000000");
      expect(runtime.getConfig().teamLinks?.["t-cif"]?.lastHistoryTs).toBe("20.000000");

      // Catch-up now delivers 21.000001 ONCE while still excluding 19.000001!
      await runtime.bridge.catchUpLinkedChannels();
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Post-confirm message 21");

      // Live redelivery of 21.000001 is deduplicated cleanly (still 1 Board post!)
      await runtime.handleEventsApi({
        team_id: "T_CIF",
        event_id: "EvCif21Dup",
        event: { type: "message", channel: "C_CIF", user: "U_OP", ts: "21.000001", text: "Post-confirm message 21" },
      });
      expect(host.boardPosts).toHaveLength(1);
    });
  });

  describe("Pass 8 — A61@7 Post-Cutover Replies in Pre-Cutover Cloud-Synced Slack Threads", () => {
    it("1. bound=true: post-cutover clarification on a bound cloud-era root lands ONCE on cloudRootId across restart, catch-up, and redelivery", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cp1",
        appToken: "xapp-1-hub-cp1",
      });
      const cloudRootId = "msg_cloud_root_100";
      const cloudRootTs = "10.000001";

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "conversations.replies") {
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [
                  { ts: cloudRootTs, user: "U_OP", text: "Pre-cutover cloud root" },
                  { ts: "19.000001", thread_ts: cloudRootTs, user: "U_OP", text: "Pre-cutover cloud reply" },
                  { ts: "21.000001", thread_ts: cloudRootTs, user: "U_OP", text: "Post-cutover clarification" },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cp1", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CP1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cp1": {
                teamId: "t-cp1",
                teamName: "cp1",
                boardChannel: "hq/cp1",
                slackChannelId: "C_CP1",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                cutoverAfterTs: "20.000000",
                lastHistoryTs: "20.000000",
              },
            },
            threadBindings: {
              [`C_CP1:${cloudRootTs}`]: {
                slackChannelId: "C_CP1",
                rootThreadTs: cloudRootTs,
                hq2ThreadId: cloudRootId,
                teamId: "t-cp1",
                boardChannel: "hq/cp1",
                lastSeenReplyTs: cloudRootTs,
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
          },
        },
        threadsById: {
          [cloudRootId]: {
            root: {
              id: cloudRootId,
              channel: "hq/cp1",
              text: "Pre-cutover cloud root",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          },
        },
      });

      const run1 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run1.activate();

      // Post-cutover clarification lands ONCE on cloudRootId (pre-cutover 19.000001 excluded!)
      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(1);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: cloudRootId,
        text: "Post-cutover clarification",
        idempotencyKey: "slack:C_CP1:21.000001",
      });
      await run1.dispose();

      // Restart + catch-up + live redelivery -> STILL strictly 1 reply on cloudRootId!
      const run2 = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await run2.activate();
      cleanups.push(() => run2.dispose());

      await run2.bridge.catchUpLinkedChannels();
      await run2.handleEventsApi({
        team_id: "T_CP1",
        event_id: "EvCp1Redeliver",
        event: {
          type: "message",
          channel: "C_CP1",
          user: "U_OP",
          ts: "21.000001",
          thread_ts: cloudRootTs,
          text: "Post-cutover clarification",
        },
      });

      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(1);
    });

    it("2. bound=false: holds post-cutover reply + app_mention with 0 extra roots, records actionable lastCoverageGap, and drains ONCE after hq2 slack thread link", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cp2",
        appToken: "xapp-1-hub-cp2",
      });
      const cloudRootId = "msg_cloud_root_200";
      const cloudRootTs = "10.000001";

      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cp2", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CP2",
            hubBotUserId: "U_HUB",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cp2": {
                teamId: "t-cp2",
                teamName: "cp2",
                boardChannel: "hq/cp2",
                slackChannelId: "C_CP2",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                cutoverAfterTs: "20.000000",
                lastHistoryTs: "20.000000",
              },
            },
          },
        },
        threadsById: {
          [cloudRootId]: {
            root: {
              id: cloudRootId,
              channel: "hq/cp2",
              text: "Pre-cutover cloud root 200",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // 1. Post-cutover clarification arrives on unbound pre-cutover root -> 0 extra Board roots!
      await runtime.handleEventsApi({
        team_id: "T_CP2",
        event_id: "EvCp2Clarify",
        event: {
          type: "message",
          channel: "C_CP2",
          user: "U_OP",
          ts: "21.000001",
          thread_ts: cloudRootTs,
          text: "Post-cutover clarification on unbound cloud thread",
        },
      });

      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(0);
      expect(runtime.getConfig().inboundDeliveries?.["C_CP2:21.000001"]).toMatchObject({
        status: "awaiting_parent",
        text: "Post-cutover clarification on unbound cloud thread",
        threadTs: cloudRootTs,
      });

      // Actionable coverage gap identifies rootTs & exact CLI command (NOT generic re-mention advice!)
      const gap1 = runtime.getConfig().teamLinks?.["t-cp2"]?.lastCoverageGap ?? "";
      expect(gap1).toContain(`C_CP2:${cloudRootTs}`);
      expect(gap1).toContain(`hq2 slack thread link C_CP2 ${cloudRootTs}`);

      // 2. Follow-up `app_mention` on the same unbound pre-cutover root -> STILL 0 extra roots & preserves actionable gap!
      await runtime.handleEventsApi({
        team_id: "T_CP2",
        event_id: "EvCp2Mention",
        event: {
          type: "app_mention",
          channel: "C_CP2",
          user: "U_OP",
          ts: "22.000001",
          thread_ts: cloudRootTs,
          text: "<@U_HUB> please pick this up",
        },
      });
      // Duplicate message event for same ts=22.000001 deduplicates cleanly
      await runtime.handleEventsApi({
        team_id: "T_CP2",
        event_id: "EvCp2MentionMsgDup",
        event: {
          type: "message",
          channel: "C_CP2",
          user: "U_OP",
          ts: "22.000001",
          thread_ts: cloudRootTs,
          text: "<@U_HUB> please pick this up",
        },
      });

      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(0);

      // Catch-up MUST NOT overwrite the actionable pre-cutover notice with generic re-mention advice!
      await runtime.bridge.catchUpLinkedChannels();
      const statusOut = await runtime.handleCli(["status"]);
      expect(statusOut.stdout).toContain(`C_CP2:${cloudRootTs}`);
      expect(statusOut.stdout).toContain(`hq2 slack thread link C_CP2 ${cloudRootTs}`);

      // 3. Binding a nonexistent Board thread fails closed!
      const badBind = await runtime.handleCli(["thread", "link", "C_CP2", cloudRootTs, "msg_does_not_exist"]);
      expect(badBind.exitCode).toBe(1);
      expect(badBind.stderr).toContain("not found");

      // 4. Operator runs `hq2 slack thread link C_CP2 10.000001 msg_cloud_root_200` -> drains BOTH pending replies ONCE and clears gap!
      const linkRes = await runtime.handleCli(["thread", "link", "C_CP2", cloudRootTs, cloudRootId]);
      expect(linkRes.exitCode).toBe(0);
      expect(linkRes.stdout).toContain("drained 2 pending replies");
      expect(host.boardPosts).toHaveLength(0);
      expect(host.boardReplies).toHaveLength(2);
      expect(host.boardReplies[0]).toMatchObject({
        threadId: cloudRootId,
        text: "Post-cutover clarification on unbound cloud thread",
      });
      expect(host.boardReplies[1]).toMatchObject({
        threadId: cloudRootId,
        text: "please pick this up",
      });
      expect(runtime.getConfig().teamLinks?.["t-cp2"]?.lastCoverageGap).toBeUndefined();

      // Re-calling via RPC `slack.bindThread` is idempotent (0 duplicate replies!)
      const rpcRes = (await host.rpcHandlers.get("slack.bindThread")?.({
        slackChannelId: "C_CP2",
        rootThreadTs: cloudRootTs,
        hq2ThreadId: cloudRootId,
      })) as { drainedCount: number };
      expect(rpcRes.drainedCount).toBe(0);
      expect(host.boardReplies).toHaveLength(2);
    });

    it.each(["root", "reply-only"] as const)(
      "3. bound=false (%s): Phase 1 defers automatic Board listing lookup and keeps unbound pre-cutover clarifications awaiting_parent until manual hq2 slack thread link",
      async (kind) => {
        const secretStore = new MemorySecretStore({
          botToken: "xoxb-hub-cp3",
          appToken: "xapp-1-hub-cp3",
        });
        const cloudRootId = "msg_cloud_root_300";
        const cloudRootTs = "10.000001";

        const api = new SlackApiClient({
          fetchImpl: (async () =>
            new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cp3", messages: [] }), {
              status: 200,
            })) as unknown as typeof fetch,
        });

        const host = createFakeHost({
          initialStorage: {
            "slack:config:v1": {
              slackUserId: "U_OP",
              workspaceTeamId: "T_CP3",
              channelMappings: [],
              digestEnabled: false,
              activeCards: {},
              teamLinks: {
                "t-cp3": {
                  teamId: "t-cp3",
                  teamName: "cp3",
                  boardChannel: "hq/cp3",
                  slackChannelId: "C_CP3",
                  linkedAt: "2026-12-09T09:00:00.000Z",
                  transport: "local_socket",
                  cutoverAfterTs: "20.000000",
                  lastHistoryTs: "20.000000",
                },
              },
            },
          },
          threadsById:
            kind === "root"
              ? {
                  [cloudRootId]: {
                    root: {
                      id: cloudRootId,
                      channel: "hq/cp3",
                      text: "Cloud root 300",
                      createdAt: "2026-12-09T08:00:00.000Z",
                      labels: { slack_source: `C_CP3:${cloudRootTs}` },
                    },
                    replies: [],
                  },
                }
              : {
                  // reply-only ID resolves to a different root ID (invalid manual link target!)
                  candidate_reply: {
                    root: {
                      id: "different_board_root",
                      channel: "hq/cp3",
                      text: "Different root",
                      createdAt: "2026-12-09T08:00:00.000Z",
                    },
                    replies: [],
                  },
                },
        });

        const runtime = createSlackPluginRuntime(host.ctx, {
          secretStore,
          api,
          webSocketFactory: (url) => new FakeWebSocket(url),
        });
        await runtime.activate();
        cleanups.push(() => runtime.dispose());

        await runtime.handleEventsApi({
          team_id: "T_CP3",
          event_id: `EvCp3_${kind}`,
          event: {
            type: "message",
            channel: "C_CP3",
            user: "U_OP",
            ts: "21.000001",
            thread_ts: cloudRootTs,
            text: "Held pre-cutover clarification",
          },
        });

        // Both root and reply-only scenarios stay pending with ZERO automatic dispatch until operator repair!
        expect(host.boardPosts).toHaveLength(0);
        expect(host.boardReplies).toHaveLength(0);
        expect(runtime.getConfig().inboundDeliveries?.["C_CP3:21.000001"]?.status).toBe("awaiting_parent");
        expect(runtime.getConfig().teamLinks?.["t-cp3"]?.lastCoverageGap).toContain(
          `hq2 slack thread link C_CP3 ${cloudRootTs}`,
        );

        if (kind === "root") {
          const linkRes = await runtime.handleCli(["thread", "link", "C_CP3", cloudRootTs, cloudRootId]);
          expect(linkRes.exitCode).toBe(0);
          expect(host.boardReplies).toHaveLength(1);
          expect(host.boardReplies[0]).toMatchObject({
            threadId: cloudRootId,
            text: "Held pre-cutover clarification",
          });
        } else {
          // Linking a reply-only ID fails closed and keeps clarification pending!
          const badRes = await runtime.handleCli(["thread", "link", "C_CP3", cloudRootTs, "candidate_reply"]);
          expect(badRes.exitCode).toBe(1);
          expect(host.boardReplies).toHaveLength(0);
          expect(runtime.getConfig().inboundDeliveries?.["C_CP3:21.000001"]?.status).toBe("awaiting_parent");
        }
      },
    );
  });

  describe("Pass 9 — A61@8 Millisecond Cutover Ceiling, In-Flight Live Wait & bindExistingThread Validation", () => {
    it("1. CUTOVER_LIVE: ms-accurate ceiling keeps cutoverAfterTs=20.100000 and holds post-confirm live root (20.400000) + live reply (21.400000) until cutover commits", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-cl",
        appToken: "xapp-1-hub-cl",
      });

      let historyStarted!: () => void;
      let releaseHistory!: () => void;
      const historyStartedP = new Promise<void>((r) => {
        historyStarted = r;
      });
      const historyGate = new Promise<void>((r) => {
        releaseHistory = r;
      });
      let holdFirstHistory = true;

      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "conversations.history") {
            if (holdFirstHistory) {
              holdFirstHistory = false;
              historyStarted();
              await historyGate;
            }
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [
                  { ts: "20.400000", user: "U_OP", text: "Same-second post-confirm root" },
                  { ts: "10.000001", user: "U_OP", text: "Pre-cutover cloud root" },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cl", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_CL",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#cl", boardChannel: "hq/cl", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cl": {
                teamId: "t-cl",
                teamName: "cl",
                boardChannel: "hq/cl",
                slackChannelId: "C_CL",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      let ws: FakeWebSocket | null = null;
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 20_100, // 20.100000 -> confirmMsCeilingTs = 20.100999 (excludes 20.400000!)
        webSocketFactory: (url) => {
          ws = new FakeWebSocket(url);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      // Start cutover confirmation at now=20_100 -> history fetch hangs in flight
      const confirmPromise = runtime.bridge.setChannelTransport("hq/cl", "local_socket", {
        confirmCloudDisabled: true,
      });
      await historyStartedP;

      // Live events arrive WHILE cutover history is still pending:
      // A) Pre-cutover 19.000001 -> dropped immediately without blocking
      ws!.receiveFrame({
        envelope_id: "env-cl-pre",
        type: "events_api",
        payload: {
          team_id: "T_CL",
          event_id: "EvClPre19",
          event: { type: "message", channel: "C_CL", user: "U_OP", ts: "19.000001", text: "Pre-cutover 19" },
        },
      });
      // B) Post-confirmation root 20.400000 -> MUST wait for cutover (NOT prematurely ACKed/dropped!)
      ws!.receiveFrame({
        envelope_id: "env-cl-root",
        type: "events_api",
        payload: {
          team_id: "T_CL",
          event_id: "EvClRoot204",
          event: {
            type: "message",
            channel: "C_CL",
            user: "U_OP",
            ts: "20.400000",
            text: "Same-second post-confirm root",
          },
        },
      });
      // C) Post-confirmation reply 21.400000 on unbound pre-cutover root 10.000001 -> MUST wait & persist awaiting_parent!
      ws!.receiveFrame({
        envelope_id: "env-cl-reply",
        type: "events_api",
        payload: {
          team_id: "T_CL",
          event_id: "EvClReply214",
          event: {
            type: "message",
            channel: "C_CL",
            user: "U_OP",
            ts: "21.400000",
            thread_ts: "10.000001",
            text: "Live reply during cutover on unbound cloud root",
          },
        },
      });

      await flush(30);
      // Pre-cutover 19.000001 dropped; post-confirm root & reply are WAITING (not prematurely ACKed!)
      expect(ws!.sent).toContain(JSON.stringify({ envelope_id: "env-cl-pre" }));
      expect(ws!.sent).not.toContain(JSON.stringify({ envelope_id: "env-cl-root" }));
      expect(ws!.sent).not.toContain(JSON.stringify({ envelope_id: "env-cl-reply" }));
      expect(host.boardPosts).toHaveLength(0);

      // Now release history -> cutoverAfterTs MUST stay 20.100000 (excluding 20.400000 > 20.100999)!
      releaseHistory();
      await confirmPromise;
      await flush(30);

      expect(runtime.getConfig().teamLinks?.["t-cl"]?.cutoverAfterTs).toBe("20.100000");
      expect(runtime.getConfig().teamLinks?.["t-cl"]?.pausedAwaitingCloudDisable).toBe(false);

      // Post-confirm root 20.400000 delivered ONCE & ACKed!
      expect(host.boardPosts).toHaveLength(1);
      expect(host.boardPosts[0]?.text).toBe("Same-second post-confirm root");
      expect(ws!.sent).toContain(JSON.stringify({ envelope_id: "env-cl-root" }));

      // Post-confirm reply 21.400000 persisted as awaiting_parent with actionable lastCoverageGap & ACKed!
      expect(ws!.sent).toContain(JSON.stringify({ envelope_id: "env-cl-reply" }));
      expect(runtime.getConfig().inboundDeliveries?.["C_CL:21.400000"]).toMatchObject({
        status: "awaiting_parent",
        text: "Live reply during cutover on unbound cloud root",
        threadTs: "10.000001",
      });
      expect(runtime.getConfig().teamLinks?.["t-cl"]?.lastCoverageGap).toContain("C_CL:10.000001");
    });

    it("2. bindExistingThread rejects cross-channel Board roots and refuses to overwrite conflicting existing bindings", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-bv",
        appToken: "xapp-1-hub-bv",
      });
      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/bv", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_BV",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-bv": {
                teamId: "t-bv",
                teamName: "bv",
                boardChannel: "hq/bv",
                slackChannelId: "C_BV",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                cutoverAfterTs: "20.000000",
              },
            },
            threadBindings: {
              "C_BV:10.000001": {
                slackChannelId: "C_BV",
                rootThreadTs: "10.000001",
                hq2ThreadId: "msg_existing_bv_1",
                teamId: "t-bv",
                boardChannel: "hq/bv",
                lastSeenReplyTs: "10.000001",
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
          },
        },
        threadsById: {
          msg_wrong_channel: {
            root: {
              id: "msg_wrong_channel",
              channel: "hq/other-team",
              text: "Wrong channel root",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          },
          msg_existing_bv_1: {
            root: {
              id: "msg_existing_bv_1",
              channel: "hq/bv",
              text: "Original bound root",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          },
          msg_conflict_bv_2: {
            root: {
              id: "msg_conflict_bv_2",
              channel: "hq/bv",
              text: "Different root in same channel",
              createdAt: "2026-12-09T08:05:00.000Z",
            },
            replies: [],
          },
          msg_mismatched_reply_id: {
            root: {
              id: "msg_existing_bv_1",
              channel: "hq/bv",
              text: "Resolved to parent root instead of reply ID",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          },
        },
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // A. Reject Board root belonging to a different channel ("hq/other-team" != "hq/bv")
      await expect(
        runtime.bridge.bindExistingThread({
          slackChannelId: "C_BV",
          rootThreadTs: "11.000001",
          hq2ThreadId: "msg_wrong_channel",
        }),
      ).rejects.toThrow(/does not match linked channel/i);
      expect(runtime.getConfig().threadBindings?.["C_BV:11.000001"]).toBeUndefined();

      // B. Reject mismatched root ID (e.g., passing a reply ID instead of root thread ID)
      await expect(
        runtime.bridge.bindExistingThread({
          slackChannelId: "C_BV",
          rootThreadTs: "11.000001",
          hq2ThreadId: "msg_mismatched_reply_id",
        }),
      ).rejects.toThrow(/mismatched root ID/i);
      expect(runtime.getConfig().threadBindings?.["C_BV:11.000001"]).toBeUndefined();

      // C. Refuse to overwrite existing binding with a conflicting Board thread ID (preserves original!)
      await expect(
        runtime.bridge.bindExistingThread({
          slackChannelId: "C_BV",
          rootThreadTs: "10.000001",
          hq2ThreadId: "msg_conflict_bv_2",
        }),
      ).rejects.toThrow(/already bound/i);
      expect(runtime.getConfig().threadBindings?.["C_BV:10.000001"]?.hq2ThreadId).toBe(
        "msg_existing_bv_1",
      );

      // D. Idempotent when re-binding the exact same hq2ThreadId
      const sameRes = await runtime.bridge.bindExistingThread({
        slackChannelId: "C_BV",
        rootThreadTs: "10.000001",
        hq2ThreadId: "msg_existing_bv_1",
      });
      expect(sameRes.binding.hq2ThreadId).toBe("msg_existing_bv_1");
      expect(sameRes.drainedCount).toBe(0);
    });
  });

  describe("Pass 10 — A61@9 Strict Zero-Fudge Cutover (SAME_MS) & Concurrent Binding Race (BIND_RACE)", () => {
    it("1. SAME_MS: freezes cutoverAfterTs strictly at 20.100000 (0µs fudge) and delivers same-ms live root 20.100500 once even when overlapping history scan sees it", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-sms",
        appToken: "xapp-1-hub-sms",
      });

      let historySeen!: () => void;
      let resumeHistory!: () => void;
      const historySeenP = new Promise<void>((r) => {
        historySeen = r;
      });
      const historyResumeGate = new Promise<void>((r) => {
        resumeHistory = r;
      });
      let holdFirst = true;

      const ts = "20.100500";
      const api = new SlackApiClient({
        fetchImpl: (async (input: string | URL) => {
          const method = String(input).split("/").pop() ?? "";
          if (method === "conversations.history") {
            if (holdFirst) {
              holdFirst = false;
              historySeen();
              await historyResumeGate;
            }
            return new Response(
              JSON.stringify({
                ok: true,
                messages: [{ ts, user: "U_OP", text: "first local message" }],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/sms", messages: [] }), {
            status: 200,
          });
        }) as unknown as typeof fetch,
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_SMS",
            connector: "slack/acme",
            channelMappings: [
              { slackChannel: "#sms", boardChannel: "hq/sms", transport: "cloud_sync" },
            ],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-sms": {
                teamId: "t-sms",
                teamName: "sms",
                boardChannel: "hq/sms",
                slackChannelId: "C_SMS",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                pausedAwaitingCloudDisable: true,
              },
            },
          },
        },
      });

      let ws: FakeWebSocket | null = null;
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        now: () => 20_100, // Exact recorded confirmation timestamp: 20.100000
        webSocketFactory: (url) => {
          ws = new FakeWebSocket(url);
          return ws;
        },
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());
      await flush();

      const upgrading = runtime.bridge.setChannelTransport("hq/sms", "local_socket", {
        confirmCloudDisabled: true,
      });
      await historySeenP;

      // Same-millisecond post-confirmation live root 20.100500 arrives while history is open
      ws!.receiveFrame({
        envelope_id: "env-same-ms-1",
        type: "events_api",
        payload: {
          team_id: "T_SMS",
          event_id: "EvSameMs1",
          event: {
            type: "message",
            channel: "C_SMS",
            user: "U_OP",
            ts,
            text: "first local message",
          },
        },
      });

      resumeHistory();
      await upgrading;
      await flush(30);

      expect(runtime.getConfig().teamLinks?.["t-sms"]?.cutoverAfterTs).toBe("20.100000");
      expect(ws!.sent).toContain(JSON.stringify({ envelope_id: "env-same-ms-1" }));
      expect(host.boardPosts.map((p) => p.text)).toEqual(["first local message"]);
      expect(runtime.getConfig().inboundDeliveries?.[`C_SMS:${ts}`]?.status).toBe("delivered");
    });

    it("2. BIND_RACE: preserves the first confirmed binding when a slower concurrent bindExistingThread finishes reading a different valid root", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-hub-br",
        appToken: "xapp-1-hub-br",
      });
      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/br", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });

      let slowReadStarted!: () => void;
      let resumeSlowRead!: () => void;
      const slowReadStartedP = new Promise<void>((r) => {
        slowReadStarted = r;
      });
      const slowReadGate = new Promise<void>((r) => {
        resumeSlowRead = r;
      });

      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_OP",
            workspaceTeamId: "T_BR",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-br": {
                teamId: "t-br",
                teamName: "br",
                boardChannel: "hq/br",
                slackChannelId: "C_BR",
                linkedAt: "2026-12-09T09:00:00.000Z",
                transport: "local_socket",
                cutoverAfterTs: "20.000000",
              },
            },
          },
        },
      });

      // Override boardReadThread to pause only "alternate" while letting "confirmed-first" complete immediately
      host.ctx.boardReadThread = async (id: string) => {
        if (id === "alternate") {
          slowReadStarted();
          await slowReadGate;
        }
        return {
          root: {
            id,
            channel: "hq/br",
            text: id,
            createdAt: "2026-12-09T08:00:00.000Z",
          },
          replies: [],
        };
      };

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      const bind = (hq2ThreadId: string) =>
        runtime.bridge.bindExistingThread({
          slackChannelId: "C_BR",
          rootThreadTs: "10.100000",
          hq2ThreadId,
        });

      const latePromise = bind("alternate").then(
        () => "accepted",
        () => "conflict",
      );
      await slowReadStartedP;

      // Faster command commits "confirmed-first" while "alternate" is still awaiting boardReadThread!
      await bind("confirmed-first");

      // Release slow read -> "alternate" MUST detect conflict on re-read and preserve "confirmed-first"!
      resumeSlowRead();
      const outcome = await latePromise;
      expect(outcome).toBe("conflict");
      expect(runtime.getConfig().threadBindings?.["C_BR:10.100000"]?.hq2ThreadId).toBe(
        "confirmed-first",
      );
    });

    it("refuses binding a cached Board reply (parentId/threadId !== root.id) and allows linking the canonical root afterward (A61@10)", async () => {
      const secretStore = new MemorySecretStore({
        botToken: "xoxb-cr",
        appToken: "xapp-cr",
      });
      const api = new SlackApiClient({
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, url: "wss://fake.slack/cr", messages: [] }), {
            status: 200,
          })) as unknown as typeof fetch,
      });
      const host = createFakeHost({
        initialStorage: {
          "slack:config:v1": {
            workspaceTeamId: "T_CR",
            slackUserId: "U_OP",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
            teamLinks: {
              "t-cr": {
                teamId: "t-cr",
                teamName: "cr",
                boardChannel: "hq/cr",
                slackChannelId: "C_CR",
                linkedAt: "2026-12-09T08:00:00.000Z",
                transport: "local_socket",
                cutoverAfterTs: "20.100000",
              },
            },
            inboundDeliveries: {
              "C_CR:21.000000": {
                slackChannelId: "C_CR",
                ts: "21.000000",
                threadTs: "10.100000",
                teamId: "T_CR",
                teamIdRef: "t-cr",
                userId: "U_OP",
                boardChannel: "hq/cr",
                text: "held clarification",
                status: "awaiting_parent",
                updatedAt: "2026-12-09T09:00:00.000Z",
              },
            },
          },
        },
      });
      host.ctx.boardReadThread = async (id: string) => {
        if (id === "msg_reply_2") {
          // Simulates BoardRouter returning a cached reply inside thread.root when online reads fail
          return {
            root: {
              id: "msg_reply_2",
              threadId: "msg_root_1",
              parentId: "msg_root_1",
              channel: "hq/cr",
              text: "earlier reply",
              createdAt: "2026-12-09T08:01:00.000Z",
            },
            replies: [],
          };
        }
        if (id === "msg_root_1") {
          return {
            root: {
              id: "msg_root_1",
              channel: "hq/cr",
              text: "canonical root",
              createdAt: "2026-12-09T08:00:00.000Z",
            },
            replies: [],
          };
        }
        return null;
      };

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore,
        api,
        webSocketFactory: (url) => new FakeWebSocket(url),
      });
      await runtime.activate();
      cleanups.push(() => runtime.dispose());

      // Attempting to link the cached reply ID MUST fail and leave no binding
      await expect(
        runtime.bridge.bindExistingThread({
          slackChannelId: "C_CR",
          rootThreadTs: "10.100000",
          hq2ThreadId: "msg_reply_2",
        }),
      ).rejects.toThrow(/is a reply/i);
      expect(runtime.getConfig().threadBindings?.["C_CR:10.100000"]).toBeUndefined();
      expect(runtime.getConfig().inboundDeliveries?.["C_CR:21.000000"]?.status).toBe(
        "awaiting_parent",
      );

      // Linking the canonical root afterward MUST succeed and drain the held clarification once
      const res = await runtime.bridge.bindExistingThread({
        slackChannelId: "C_CR",
        rootThreadTs: "10.100000",
        hq2ThreadId: "msg_root_1",
      });
      expect(res.binding.hq2ThreadId).toBe("msg_root_1");
      expect(res.drainedCount).toBe(1);
      expect(host.boardReplies.map((r) => r.threadId)).toEqual(["msg_root_1"]);
      expect(runtime.getConfig().inboundDeliveries?.["C_CR:21.000000"]?.status).toBe(
        "delivered",
      );
    });
  });
});
