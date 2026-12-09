import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { runSlackSetupWizard, type SlackWizardDaemonClient } from "../src/cli/slack-wizard.js";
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
}

function createFakeHost(options?: FakeHostOptions) {
  const storageMap = new Map<string, unknown>(Object.entries(options?.initialStorage ?? {}));
  const eventHandlers = new Set<(e: SlackDaemonEvent) => void | Promise<void>>();
  const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
  const boardPosts: Array<{ channel: string; text: string; labels?: Record<string, string>; asProfile?: string }> = [];
  const boardReplies: Array<{ threadId: string; text: string; labels?: Record<string, string>; asProfile?: string }> = [];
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
      return [];
    },
    async listTeams() {
      return options?.teams ?? [];
    },
    async listSessions() {
      return options?.sessions ?? [];
    },
    async boardPost(params) {
      boardPosts.push(params);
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
      expect(await waiting).toEqual({ code: "good_code_123", state: flow.state });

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
      expect(invitedCalls).toHaveLength(1);
      expect(invitedCalls[0]!.channel).toBe("C_IMPROVE");
      expect(invitedCalls[0]!.users).toContain("U_OPERATOR_1");
      expect(invitedCalls[0]!.users).toContain("U_NEON_BOT");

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
      const postedMessages: Array<{ channel: string; text: string }> = [];
      const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const method = String(input).split("/").pop() ?? "";
        if (method === "chat.postMessage") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { channel: string; text: string };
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
      expect(postedMessages).toHaveLength(0);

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
      expect(confirmed).toEqual({ slackUserId: "U_OP", workspaceTeamId: "T_REAL" });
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

      // CRITICAL: Envelope MUST NOT be ACKed while durable write is still in progress!
      expect(ws.sent).toEqual([]);
      expect(host.boardPosts).toHaveLength(1);

      // Complete durable write -> NOW ACK is sent!
      releaseStorageWrite!();
      await flush();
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
    });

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
});
