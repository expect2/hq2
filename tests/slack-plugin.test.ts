import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { classifySingleActionApproval } from "../src/daemon/approval-scope.js";
import { parseBoardMessagesJson } from "../src/daemon/board-router.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { bundlePluginDirectory } from "../src/daemon/plugins/bundler.js";
import { installPlugin, readPluginManifest } from "../src/daemon/plugins/installer.js";
import { PluginHost } from "../src/daemon/plugins/plugin-host.js";
import {
  ClaudeStreamDriver,
  type ClaudeStreamDriverOptions,
} from "../src/daemon/protocol/claude-stream-driver.js";
import { extractProposedEditFromToolInput } from "../src/daemon/protocol/types.js";
import { validatePluginManifest } from "../src/shared/plugin-protocol.js";
import type { PendingInteraction } from "../src/shared/protocol.js";
import { isWrittenByMe } from "../src/tui/redesign/nav-model.js";
import {
  ACTION_APPROVAL_ALLOW_ONCE,
  ACTION_APPROVAL_DENY,
  buildApprovalCard,
  buildNeedsYouDigestCard,
  buildPausedApprovalCard,
  buildSettledApprovalCard,
  formatWaitDuration,
  SLACK_SECTION_TEXT_LIMIT,
  type SlackBlock,
} from "../plugins/slack/src/cards.js";
import {
  buildSlackAppManifest,
  buildSlackManifestInstallUrl,
  DEFAULT_SLACK_BOT_SCOPES,
} from "../plugins/slack/src/manifest.js";
import {
  createSlackSecretStore,
  FileSecretStore,
  MacKeychainSecretStore,
  redactSecretsInText,
  redactSlackToken,
  validateAppToken,
  validateBotToken,
  type SecretCommandRunner,
  type SlackSecretStore,
} from "../plugins/slack/src/secrets.js";
import {
  createSlackPluginRuntime,
  type SlackPluginRuntime,
} from "../plugins/slack/src/server.js";
import {
  SlackApiClient,
  type SlackInteractivePayload,
  type WebSocketLike,
} from "../plugins/slack/src/socket-mode.js";
import {
  renderVercelBoardSyncProject,
  validateChannelMapping,
  writeVercelBoardSyncScaffold,
} from "../plugins/slack/src/sync-scaffold.js";
import type {
  SlackDaemonEvent,
  SlackPendingInteractionItem,
  SlackPluginApprovalConfig,
  SlackPluginApprovalResponse,
  SlackPluginHostContext,
  SlackTokens,
} from "../plugins/slack/src/types.js";

const REPO_SLACK_PLUGIN_DIR = resolve(import.meta.dirname, "..", "plugins", "slack");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = "hq2-slack-plugin-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class MemorySecretStore implements SlackSecretStore {
  tokens: SlackTokens;
  constructor(initial: SlackTokens = {}) {
    this.tokens = { ...initial };
  }
  describeBackend(): "keychain" {
    return "keychain";
  }
  async load(): Promise<SlackTokens> {
    return { ...this.tokens };
  }
  async save(tokens: SlackTokens): Promise<void> {
    if (tokens.botToken !== undefined) this.tokens.botToken = validateBotToken(tokens.botToken);
    if (tokens.appToken !== undefined) this.tokens.appToken = validateAppToken(tokens.appToken);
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

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit("open", {});
        this.emit("message", { data: JSON.stringify({ type: "hello" }) });
      }
    });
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

interface RecordedSlackApiCall {
  method: string;
  token: string;
  body?: Record<string, unknown>;
}

function createFakeSlackHarness() {
  const apiCalls: RecordedSlackApiCall[] = [];
  const postedMessages: Array<{ channel: string; ts: string; text: string; blocks?: SlackBlock[] }> = [];
  const updatedMessages: Array<{ channel: string; ts: string; text: string; blocks?: SlackBlock[] }> = [];
  const sockets: FakeWebSocket[] = [];
  let tsSeq = 1;

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop() ?? "";
    const authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    const token = authHeader.replace(/^Bearer\s+/i, "");
    const body =
      typeof init?.body === "string" && init.body.trim()
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    apiCalls.push({ method, token, body });

    if (method === "auth.test") {
      return new Response(
        JSON.stringify({
          ok: true,
          user_id: "U_BOT_1",
          team_id: "T_WORKSPACE_1",
          team: "Test Workspace",
          bot_id: "B_1",
        }),
        { status: 200 },
      );
    }
    if (method === "conversations.open") {
      return new Response(JSON.stringify({ ok: true, channel: { id: "D_PAIR_1" } }), { status: 200 });
    }
    if (method === "chat.postMessage") {
      const ts = `1700000000.${String(tsSeq++).padStart(6, "0")}`;
      const channel = String(body?.channel ?? "D_PAIR_1");
      postedMessages.push({
        channel,
        ts,
        text: String(body?.text ?? ""),
        blocks: body?.blocks as SlackBlock[] | undefined,
      });
      return new Response(JSON.stringify({ ok: true, channel, ts }), { status: 200 });
    }
    if (method === "chat.update") {
      updatedMessages.push({
        channel: String(body?.channel ?? ""),
        ts: String(body?.ts ?? ""),
        text: String(body?.text ?? ""),
        blocks: body?.blocks as SlackBlock[] | undefined,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (method === "apps.connections.open") {
      return new Response(
        JSON.stringify({ ok: true, url: `wss://wss-primary.slack.test/link/${sockets.length + 1}` }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: false, error: `unknown_method_${method}` }), { status: 200 });
  }) as unknown as typeof fetch;

  const api = new SlackApiClient({ fetchImpl });
  const webSocketFactory = (url: string) => {
    const ws = new FakeWebSocket(url);
    sockets.push(ws);
    return ws;
  };

  return { api, apiCalls, postedMessages, updatedMessages, sockets, webSocketFactory };
}

function createFakeHostContext(options?: {
  initialStorage?: Record<string, unknown>;
  approvalConfig?: SlackPluginApprovalConfig;
  pendingInteractions?: SlackPendingInteractionItem[];
  onRespondApprovalOnce?: (params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }) => Promise<SlackPluginApprovalResponse> | SlackPluginApprovalResponse;
}) {
  const storageMap = new Map<string, unknown>(Object.entries(options?.initialStorage ?? {}));
  const eventHandlers = new Set<(e: SlackDaemonEvent) => void | Promise<void>>();
  const respondCalls: Array<{
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }> = [];
  const logs: string[] = [];

  let approvalConfig: SlackPluginApprovalConfig = options?.approvalConfig ?? { enabled: true };
  let pendingInteractions: SlackPendingInteractionItem[] = [...(options?.pendingInteractions ?? [])];

  const ctx: SlackPluginHostContext = {
    pluginId: "slack",
    onSessionEvent(handler) {
      eventHandlers.add(handler);
      return () => {
        eventHandlers.delete(handler);
      };
    },
    async respondApprovalOnce(params) {
      respondCalls.push(params);
      if (options?.onRespondApprovalOnce) {
        return await options.onRespondApprovalOnce(params);
      }
      return { status: "answered" };
    },
    async getPluginApprovalConfig() {
      return approvalConfig;
    },
    async listPendingInteractions() {
      return pendingInteractions;
    },
    handleCli() {
      // registered by runtime
    },
    storage: {
      async get<T = unknown>(key: string) {
        return storageMap.get(key) as T | undefined;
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
    ctx,
    storageMap,
    respondCalls,
    logs,
    setApprovalConfig(next: SlackPluginApprovalConfig) {
      approvalConfig = next;
    },
    setPendingInteractions(next: SlackPendingInteractionItem[]) {
      pendingInteractions = next;
    },
    async emitEvent(event: SlackDaemonEvent) {
      for (const h of eventHandlers) {
        await h(event);
      }
    },
  };
}

function makePendingItem(overrides?: Partial<SlackPendingInteractionItem>): SlackPendingInteractionItem {
  return {
    sessionId: "s-nova",
    agentName: "nova",
    teamId: "t-core",
    teamName: "core",
    host: "local",
    singleActionEligible: true,
    interaction: {
      id: "int-1",
      kind: "permission",
      toolName: "Bash",
      title: "Run unit tests?",
      detail: "bun run test",
      options: [
        { id: "allow", label: "Allow once", decision: "allow" },
        { id: "deny", label: "Deny", decision: "deny" },
      ],
      requestedAt: "2026-12-08T10:00:00.000Z",
    },
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 25));
}

describe("Slack Plugin (Part 2 — A35@3)", () => {
  describe("1. Real manifest validation, esbuild bundling, and PluginHost boot", () => {
    it("validates, bundles, installs, and boots plugins/slack cleanly through PluginHost with zero node_modules", async () => {
      // Confirm zero node_modules inside plugins/slack
      expect(existsSync(join(REPO_SLACK_PLUGIN_DIR, "node_modules"))).toBe(false);

      const rawManifest = JSON.parse(
        readFileSync(join(REPO_SLACK_PLUGIN_DIR, "hq2-plugin.json"), "utf8"),
      );
      const manifest = validatePluginManifest(rawManifest);
      expect(manifest.id).toBe("slack");
      expect(manifest.host).toBe("daemon");
      expect(manifest.permissions).toEqual([
        "network",
        "approval-control",
        "exec",
        "board",
        "session-control",
      ]);
      expect(manifest.contributes?.cli?.[0]?.subcommand).toBe("slack");

      // Install into an isolated temp hq2Home (copy mode, so repo plugins/slack stays untouched!)
      const hq2Home = makeTempDir("hq2-slack-install-");
      const secretsFile = join(hq2Home, "slack-secrets.json");
      const prevSecretsEnv = process.env.HQ2_SLACK_SECRETS_FILE;
      process.env.HQ2_SLACK_SECRETS_FILE = secretsFile;
      cleanups.push(() => {
        if (prevSecretsEnv === undefined) delete process.env.HQ2_SLACK_SECRETS_FILE;
        else process.env.HQ2_SLACK_SECRETS_FILE = prevSecretsEnv;
      });

      const installed = await installPlugin(REPO_SLACK_PLUGIN_DIR, {
        hq2Home,
        link: false,
        approvePermissions: true,
      });
      expect(installed.manifest.id).toBe("slack");

      // Also verify direct bundlePluginDirectory on the installed copy succeeds cleanly
      const copyManifest = readPluginManifest(installed.entry.installDir);
      const bundled = await bundlePluginDirectory(installed.entry.installDir, copyManifest);
      expect(bundled.serverOutPath).toBeTruthy();
      expect(existsSync(bundled.serverOutPath!)).toBe(true);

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
          respondApprovalOnce: async () => ({ status: "not_found" }),
          getPluginApprovalConfig: () => ({ enabled: true }),
          listPendingInteractions: () => [],
        },
        { hq2Home },
      );
      cleanups.push(() => host.shutdown());
      await host.startAll();

      const statuses = host.listStatuses();
      const slackStatus = statuses.find((s) => s.id === "slack");
      expect(slackStatus?.state).toBe("active");
      expect(slackStatus?.contributes?.cli).toContain("slack");

      // Exercise CLI live through worker thread
      const manifestRes = await host.invokeCli("slack", ["manifest", "--url-only"]);
      expect(manifestRes.exitCode).toBe(0);
      expect(manifestRes.stdout.trim()).toMatch(
        /^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/,
      );

      const setupRes = await host.invokeCli("slack", ["setup"]);
      expect(setupRes.exitCode).toBe(0);
      expect(setupRes.stdout).toContain("1. Create & install the Slack app");
      expect(setupRes.stdout).toContain("https://api.slack.com/apps?new_app=1&manifest_json=");

      const statusRes = await host.invokeCli("slack", ["status", "--json"]);
      expect(statusRes.exitCode).toBe(0);
      const parsedStatus = JSON.parse(statusRes.stdout);
      expect(parsedStatus.botToken).toBe("not set");
      expect(parsedStatus.appToken).toBe("not set");
      expect(parsedStatus.approvals.enabled).toBe(true);
    }, 60_000);
  });

  describe("2. Secret store: macOS Keychain via stdin, 0o600 fallback, validation & redaction", () => {
    it("uses security -i over stdin on macOS and NEVER passes raw tokens in CLI argv", async () => {
      const botToken = "xoxb-111111-222222-secretbotvalue";
      const appToken = "xapp-1-A00000-333333-secretappvalue";
      const calls: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
      const stored = new Map<string, string>();

      const runner: SecretCommandRunner = async (cmd, args, opts) => {
        calls.push({ cmd, args: [...args], stdin: opts?.stdin });
        if (args[0] === "-i") {
          const script = opts?.stdin ?? "";
          for (const line of script.split("\n")) {
            const addMatch = line.match(
              /^add-generic-password -U -a "([^"]+)" -s "([^"]+)" -w "([^"]+)"$/,
            );
            if (addMatch) {
              stored.set(`${addMatch[2]}:${addMatch[1]}`, addMatch[3]!);
            }
            const delMatch = line.match(/^delete-generic-password -a "([^"]+)" -s "([^"]+)"$/);
            if (delMatch) {
              const k = `${delMatch[2]}:${delMatch[1]}`;
              if (!stored.has(k)) {
                return { stdout: "", stderr: "The specified item could not be found in the keychain.", exitCode: 44 };
              }
              stored.delete(k);
            }
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "find-generic-password") {
          const account = args[args.indexOf("-a") + 1]!;
          const service = args[args.indexOf("-s") + 1]!;
          const val = stored.get(`${service}:${account}`);
          if (!val) {
            return { stdout: "", stderr: "could not be found", exitCode: 44 };
          }
          return { stdout: `${val}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected command", exitCode: 1 };
      };

      const store = new MacKeychainSecretStore({ service: "hq2.slack.test", runner });
      expect(store.describeBackend()).toBe("keychain");

      await store.save({ botToken, appToken });

      // Assert EVERY invocation never carried a raw secret in argv
      expect(calls).toHaveLength(1);
      expect(calls[0]!.cmd).toBe("security");
      expect(calls[0]!.args).toEqual(["-i"]);
      expect(calls[0]!.args.join(" ")).not.toContain(botToken);
      expect(calls[0]!.args.join(" ")).not.toContain(appToken);
      expect(calls[0]!.stdin).toContain(`-w "${botToken}"`);
      expect(calls[0]!.stdin).toContain(`-w "${appToken}"`);

      const loaded = await store.load();
      expect(loaded).toEqual({ botToken, appToken });
      // Read calls also never carry secret values in argv
      for (const c of calls) {
        expect(c.args.join(" ")).not.toContain(botToken);
        expect(c.args.join(" ")).not.toContain(appToken);
      }

      await store.clear();
      expect(await store.load()).toEqual({});
      // Second clear ignores exit 44 ("not found")
      await expect(store.clear()).resolves.toBeUndefined();
    });

    it("enforces 0o700 directory and 0o600 file permissions in fallback FileSecretStore", async () => {
      const dir = makeTempDir("hq2-slack-file-sec-");
      const subDir = join(dir, "secrets-dir");
      const filePath = join(subDir, "slack-secrets.json");

      // Pre-create with loose permissions to ensure tightening works
      mkdirSync(subDir, { recursive: true });
      chmodSync(subDir, 0o755);
      writeFileSync(filePath, "{}\n");
      chmodSync(filePath, 0o644);

      const store = new FileSecretStore(filePath);
      expect(store.describeBackend()).toBe("file");

      await store.save({ botToken: "xoxb-123-abc" });
      expect(statSync(subDir).mode & 0o777).toBe(0o700);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);

      // Partial save merges cleanly with existing token
      await store.save({ appToken: "xapp-1-xyz" });
      expect(await store.load()).toEqual({
        botToken: "xoxb-123-abc",
        appToken: "xapp-1-xyz",
      });

      await store.clear();
      expect(existsSync(filePath)).toBe(false);
      expect(await store.load()).toEqual({});

      // Factory honors HQ2_SLACK_SECRETS_FILE even when platform is darwin
      const prev = process.env.HQ2_SLACK_SECRETS_FILE;
      process.env.HQ2_SLACK_SECRETS_FILE = filePath;
      try {
        const created = createSlackSecretStore({ platform: "darwin" });
        expect(created.describeBackend()).toBe("file");
      } finally {
        if (prev === undefined) delete process.env.HQ2_SLACK_SECRETS_FILE;
        else process.env.HQ2_SLACK_SECRETS_FILE = prev;
      }
    });

    it("validates token prefixes and redacts tokens in logs/errors", () => {
      expect(validateBotToken("  xoxb-123-abc  ")).toBe("xoxb-123-abc");
      expect(validateAppToken("xapp-1-A123-xyz")).toBe("xapp-1-A123-xyz");

      expect(() => validateBotToken("xapp-wrong-prefix")).toThrow(/xoxb-/);
      try {
        validateBotToken("xoxp-super-secret-leak");
      } catch (err) {
        expect(String(err)).not.toContain("xoxp-super-secret-leak");
      }
      expect(() => validateAppToken("xoxb-wrong-prefix")).toThrow(/xapp-/);
      expect(() => validateBotToken("xoxb-has\nnewline")).toThrow(/control characters/);

      expect(redactSlackToken("xoxb-123456-abcdef")).toBe("xoxb-[REDACTED]");
      expect(redactSlackToken("xapp-1-999999-abcdef")).toBe("xapp-[REDACTED]");
      expect(redactSlackToken(undefined)).toBe("not set");

      const scrubbed = redactSecretsInText(
        "Failed with xoxb-111-secret and xapp-1-222-secret in header",
      );
      expect(scrubbed).toBe("Failed with [REDACTED] and [REDACTED] in header");
      expect(scrubbed).not.toContain("111-secret");
      expect(scrubbed).not.toContain("222-secret");
    });
  });

  describe("3. 2-Click Slack App Manifest & Vercel Board Sync Scaffold", () => {
    it("generates a valid Slack App Manifest and 2-click install URL with required scopes and Socket Mode", () => {
      const manifest = buildSlackAppManifest({ appName: "hq2-ops" });
      expect(manifest.display_information.name).toBe("hq2-ops");
      expect(manifest.features.bot_user.always_online).toBe(true);
      expect(manifest.settings.socket_mode_enabled).toBe(true);
      expect(manifest.settings.interactivity.is_enabled).toBe(true);
      expect(manifest.oauth_config.scopes.bot).toEqual([...DEFAULT_SLACK_BOT_SCOPES]);

      const url = buildSlackManifestInstallUrl(manifest);
      expect(url.startsWith("https://api.slack.com/apps?new_app=1&manifest_json=")).toBe(true);
      const parsedUrl = new URL(url);
      expect(JSON.parse(parsedUrl.searchParams.get("manifest_json")!)).toEqual(manifest);
    });

    it("validates channel mappings, refuses *-helpers and hq/messages, and scaffolds @vercel/board/sync-slack + grant commands", () => {
      expect(validateChannelMapping("Team-Core", "#hq/core")).toEqual({
        slackChannel: "#team-core",
        boardChannel: "hq/core",
      });

      expect(() => validateChannelMapping("#helpers", "hq/core-helpers")).toThrow(
        /\*-helpers/,
      );
      expect(() => validateChannelMapping("#helpers", "ops-HELPERS")).toThrow(
        /\*-helpers/,
      );
      expect(() => validateChannelMapping("#internal", "hq/messages")).toThrow(
        /hq\/messages/,
      );
      expect(() => validateChannelMapping("#bad channel", "hq/core")).toThrow(/Invalid Slack channel/);
      expect(() => validateChannelMapping("#good", "../escape")).toThrow(/Invalid Board channel/);

      const rendered = renderVercelBoardSyncProject({
        connector: "slack/acme",
        boardName: "hq-main",
        boardScope: "acme-team",
        mappings: [
          { slackChannel: "#team-core", boardChannel: "hq/core" },
          { slackChannel: "team-infra", boardChannel: "hq/infra" },
        ],
        projectName: "acme-board-sync",
      });

      const pkg = JSON.parse(rendered.files["package.json"]!);
      expect(pkg.name).toBe("acme-board-sync");
      expect(pkg.dependencies).toMatchObject({
        "@chat-adapter/slack": expect.any(String),
        "@vercel/board": expect.any(String),
        "@vercel/connect": expect.any(String),
        chat: expect.any(String),
        next: expect.any(String),
        react: expect.any(String),
        "react-dom": expect.any(String),
      });

      const routeTs = rendered.files["app/api/board/[[...path]]/route.ts"]!;
      expect(routeTs).toContain('import { board } from "@vercel/board"');
      expect(routeTs).toContain('import { channels, slack } from "@vercel/board/sync-slack"');
      expect(routeTs).toContain('name: "hq-main"');
      expect(routeTs).toContain("sync: {");
      expect(routeTs).toContain('slack: slack(\n      "slack/acme",\n      channels({');
      expect(routeTs).toContain('"#team-core": "hq/core"');
      expect(routeTs).toContain('"#team-infra": "hq/infra"');
      expect(routeTs).toContain("export const GET = team.fetch;");
      expect(routeTs).toContain("export const POST = team.fetch;");
      expect(routeTs).not.toContain("-helpers");

      expect(rendered.setupCommands).toEqual([
        "vercel board grants list --name hq-main --scope acme-team",
        'vercel board grants update g2 --name hq-main --scope acme-team --can "*=read,post,react,label"',
        'vercel board grants create --project <deployment-project-id> --name hq-main --scope acme-team --can "hq/core=read,post,react,label,sync" --can "hq/infra=read,post,react,label,sync"',
        "hq2 config slack-channels add hq/core",
        "hq2 config slack-channels add hq/infra",
        "hq2 config pair-human add slack:<U_SLACK_USER_ID> --principal <prj_...>",
      ]);

      // README documents Vercel Connect Slack trigger webhook URL + /invite step
      const readme = rendered.files["README.md"]!;
      expect(readme).toContain("https://<your-deployment>/api/board/webhooks/slack");
      expect(readme).toContain("/invite @");
      expect(
        readFileSync(resolve(import.meta.dirname, "..", "docs", "slack.md"), "utf8"),
      ).toContain("/api/board/webhooks/slack");

      // Generated pair-human command matches real Part 1 hosted Slack author shape
      const pairCmd = rendered.setupCommands
        .find((c) => c.startsWith("hq2 config pair-human add "))!
        .replaceAll("<U_SLACK_USER_ID>", "U0456")
        .replaceAll("<prj_...>", "prj_trusted");
      const pairMatch = pairCmd.match(/pair-human add (\S+) --principal (\S+)/);
      expect(pairMatch).toBeTruthy();
      const [hostedMsg] = parseBoardMessagesJson(
        JSON.stringify([
          {
            id: "msg_hosted_1",
            channel: "hq/core",
            text: "Looks good",
            by: {
              actor: "prj_trusted/slack:U0456",
              principal: "prj_trusted",
              profile: "slack:U0456",
            },
            author: { kind: "external", platform: "slack", name: "Ada" },
          },
        ]),
      );
      expect(isWrittenByMe(hostedMsg!.by, [`${pairMatch![2]}::${pairMatch![1]}`])).toBe(true);

      // Omitting boardName falls back to process.env.HQ2_BOARD_NAME cleanly
      const envNamed = renderVercelBoardSyncProject({
        connector: "slack/acme",
        mappings: [{ slackChannel: "#team-core", boardChannel: "hq/core" }],
      });
      expect(envNamed.files["app/api/board/[[...path]]/route.ts"]).toContain("HQ2_BOARD_NAME");

      // Writes cleanly to disk
      const outDir = join(makeTempDir("hq2-sync-scaffold-"), "board-sync");
      const written = writeVercelBoardSyncScaffold(outDir, {
        connector: "slack/acme",
        mappings: [{ slackChannel: "#team-core", boardChannel: "hq/core" }],
      });
      expect(existsSync(join(written.targetDir, "package.json"))).toBe(true);
      expect(existsSync(join(written.targetDir, "app/api/board/[[...path]]/route.ts"))).toBe(true);
      expect(existsSync(join(written.targetDir, "README.md"))).toBe(true);
    });
  });

  describe("4. Approval cards, Socket Mode E2E, guardrails, reconciliation, digest & teardown", () => {
    it("renders single-action buttons ONLY when singleActionEligible=true AND complete action fits without truncation, renders proposedEdit, and scrubs secrets", () => {
      // 1. Short single-action command with secret token -> buttons shown + token scrubbed
      const shortCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: true,
          interaction: {
            id: "i-short",
            kind: "permission",
            toolName: "Bash",
            title: "Run command",
            detail: "echo xoxb-99999-leak && bun run test",
            options: [
              { id: "allow", label: "Allow once", decision: "allow" },
              { id: "deny", label: "Deny", decision: "deny" },
            ],
            requestedAt: "2026-12-08T10:00:00.000Z",
          },
        }),
      );
      const actionsBlock = shortCard.blocks.find((b) => b.type === "actions");
      expect(actionsBlock).toBeDefined();
      if (actionsBlock?.type === "actions") {
        expect(actionsBlock.elements.map((e) => e.action_id)).toEqual([
          ACTION_APPROVAL_ALLOW_ONCE,
          ACTION_APPROVAL_DENY,
        ]);
      }
      expect(JSON.stringify(shortCard)).not.toContain("xoxb-99999-leak");
      expect(JSON.stringify(shortCard)).toContain("[REDACTED]");

      // 2. Short proposedEdit -> renders FULL oldText and newText alongside buttons
      const editCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: true,
          interaction: {
            id: "i-edit",
            kind: "permission",
            toolName: "Edit",
            title: "Edit config.ts",
            detail: "config.ts",
            proposedEdit: {
              filePath: "config.ts",
              oldText: "mode = 'blue'",
              newText: "mode = 'green'",
            },
            options: [
              { id: "allow", label: "Allow once", decision: "allow" },
              { id: "deny", label: "Deny", decision: "deny" },
            ],
            requestedAt: "2026-12-08T10:00:00.000Z",
          },
        }),
      );
      expect(editCard.blocks.some((b) => b.type === "actions")).toBe(true);
      const editNonAction = JSON.stringify(editCard.blocks.filter((b) => b.type !== "actions"));
      expect(editNonAction).toContain("mode = 'blue'");
      expect(editNonAction).toContain("mode = 'green'");

      // 3. Long truncated command (e.g. hiding trailing filename) -> ZERO action buttons!
      const longDetail = `format ${Array.from({ length: 420 }, (_, i) => `file${i}.txt`).join(" ")} final-target.txt`;
      const longCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: true,
          interaction: {
            id: "i-long",
            kind: "permission",
            toolName: "Bash",
            title: "Run long command",
            detail: longDetail,
            options: [
              { id: "allow", label: "Allow once", decision: "allow" },
              { id: "deny", label: "Deny", decision: "deny" },
            ],
            requestedAt: "2026-12-08T10:00:00.000Z",
          },
        }),
      );
      expect(longCard.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(longCard)).toContain("hq2 Activity");
      const longSection = longCard.blocks.find((b) => b.type === "section");
      expect(longSection?.type === "section" && longSection.text.text.length).toBeLessThanOrEqual(
        SLACK_SECTION_TEXT_LIMIT,
      );

      // 4. Oversized proposedEdit -> ZERO action buttons!
      const hugeEditCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: true,
          interaction: {
            id: "i-huge-edit",
            kind: "permission",
            toolName: "Edit",
            title: "Edit big.ts",
            detail: "big.ts",
            proposedEdit: {
              filePath: "big.ts",
              oldText: "x".repeat(2000),
              newText: "y".repeat(2000),
            },
            options: [
              { id: "allow", label: "Allow once", decision: "allow" },
              { id: "deny", label: "Deny", decision: "deny" },
            ],
            requestedAt: "2026-12-08T10:00:00.000Z",
          },
        }),
      );
      expect(hugeEditCard.blocks.some((b) => b.type === "actions")).toBe(false);

      // 5. Broader-scope request -> ZERO action buttons!
      const broadCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: false,
          scopeNote: "Persistent approval — decide in hq2 Activity",
        }),
      );
      expect(broadCard.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(broadCard)).not.toContain(ACTION_APPROVAL_ALLOW_ONCE);
      expect(JSON.stringify(broadCard)).toContain("Persistent approval — decide in hq2 Activity");

      // 6. Settled and paused cards remove all actions blocks
      const settled = buildSettledApprovalCard(shortCard, "Approved once via Slack");
      expect(settled.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(settled)).toContain("Approved once via Slack");

      const paused = buildPausedApprovalCard(shortCard);
      expect(paused.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(paused)).toContain(
        "Phone approvals paused — still waiting in hq2 Activity",
      );
    });

    it("handles Socket Mode single-action approval, idempotent second tap, and blocks unauthorized users fail-closed", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });
      let answered = false;
      const host = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
        onRespondApprovalOnce: async () => {
          if (answered) return { status: "already_answered" };
          answered = true;
          return { status: "answered" };
        },
      });

      const runtime: SlackPluginRuntime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();
      await flushMicrotasks();

      expect(slack.sockets).toHaveLength(1);
      expect(runtime.isSocketConnected()).toBe(true);

      // 1. Live single-action interaction.requested posts DM card with Allow once + Deny
      const item = makePendingItem();
      await host.emitEvent({
        type: "interaction.requested",
        ...item,
      });
      expect(slack.postedMessages).toHaveLength(1);
      const posted = slack.postedMessages[0]!;
      expect(posted.blocks?.some((b) => b.type === "actions")).toBe(true);

      const actionValue = JSON.stringify({
        sessionId: item.sessionId,
        interactionId: item.interaction.id,
        host: item.host,
      });

      // 2. Unauthorized Slack user taps Allow once -> acked by Socket Mode, NEVER calls respondApprovalOnce!
      const ws = slack.sockets[0]!;
      ws.receiveFrame({
        envelope_id: "env-unauth-1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_ATTACKER_9" },
          channel: { id: posted.channel },
          message: { ts: posted.ts, text: posted.text, blocks: posted.blocks },
          actions: [{ action_id: ACTION_APPROVAL_ALLOW_ONCE, value: actionValue }],
        } satisfies SlackInteractivePayload,
      });
      await flushMicrotasks();
      expect(ws.sent.some((s) => s.includes('"env-unauth-1"'))).toBe(true);
      expect(host.respondCalls).toHaveLength(0);
      expect(slack.updatedMessages).toHaveLength(0);

      // 3. Paired user taps Allow once -> calls respondApprovalOnce once and updates card to "Approved once via Slack"
      ws.receiveFrame({
        envelope_id: "env-allow-1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_PAIRED_1" },
          channel: { id: posted.channel },
          message: { ts: posted.ts, text: posted.text, blocks: posted.blocks },
          actions: [{ action_id: ACTION_APPROVAL_ALLOW_ONCE, value: actionValue }],
        } satisfies SlackInteractivePayload,
      });
      await flushMicrotasks();
      expect(ws.sent.some((s) => s.includes('"env-allow-1"'))).toBe(true);
      expect(host.respondCalls).toEqual([
        {
          sessionId: "s-nova",
          interactionId: "int-1",
          decision: "allow_once",
          actorLabel: "Slack",
        },
      ]);
      expect(slack.updatedMessages).toHaveLength(1);
      expect(slack.updatedMessages[0]!.blocks?.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(slack.updatedMessages[0]!.blocks)).toContain("Approved once via Slack");

      // 4. Stale / duplicate tap from cached phone client -> "Already answered", does NOT re-approve!
      ws.receiveFrame({
        envelope_id: "env-allow-2",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_PAIRED_1" },
          channel: { id: posted.channel },
          message: { ts: posted.ts, text: posted.text, blocks: posted.blocks },
          actions: [{ action_id: ACTION_APPROVAL_ALLOW_ONCE, value: actionValue }],
        } satisfies SlackInteractivePayload,
      });
      await flushMicrotasks();
      expect(slack.updatedMessages).toHaveLength(2);
      expect(JSON.stringify(slack.updatedMessages[1]!.blocks)).toContain("Already answered");

      // 5. Deny button calls respondApprovalOnce with decision "deny" and updates card to "Denied via Slack"
      answered = false;
      const denyItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-deny-1" },
      });
      await host.emitEvent({ type: "interaction.requested", ...denyItem });
      const denyPosted = slack.postedMessages[1]!;
      ws.receiveFrame({
        envelope_id: "env-deny-1",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_PAIRED_1" },
          channel: { id: denyPosted.channel },
          message: { ts: denyPosted.ts, text: denyPosted.text, blocks: denyPosted.blocks },
          actions: [
            {
              action_id: ACTION_APPROVAL_DENY,
              value: JSON.stringify({
                sessionId: denyItem.sessionId,
                interactionId: denyItem.interaction.id,
                host: denyItem.host,
              }),
            },
          ],
        } satisfies SlackInteractivePayload,
      });
      await flushMicrotasks();
      expect(host.respondCalls.at(-1)).toEqual({
        sessionId: "s-nova",
        interactionId: "int-deny-1",
        decision: "deny",
        actorLabel: "Slack",
      });
      expect(JSON.stringify(slack.updatedMessages.at(-1)?.blocks)).toContain("Denied via Slack");
    });

    it("syncs Activity resolution, withdrawn prompts, live off-switch (without answering!), and team allowlist", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });
      const host = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
        approvalConfig: { enabled: true, teamIds: ["t-core"] },
        onRespondApprovalOnce: async () => ({ status: "off" }),
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();
      await flushMicrotasks();

      // 1. Non-allowed team is filtered out
      await host.emitEvent({
        type: "interaction.requested",
        ...makePendingItem({
          sessionId: "s-other",
          agentName: "miles",
          teamId: "t-other",
          teamName: "other",
          interaction: { ...makePendingItem().interaction, id: "int-other" },
        }),
      });
      expect(slack.postedMessages).toHaveLength(0);

      // 2. Allowed team posts two cards (int-act and int-wd) + one broader-scope card (zero buttons)
      const actItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-act" },
      });
      const wdItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-wd" },
      });
      const broadItem = makePendingItem({
        singleActionEligible: false,
        interaction: { ...makePendingItem().interaction, id: "int-broad" },
      });
      await host.emitEvent({ type: "interaction.requested", ...actItem });
      await host.emitEvent({ type: "interaction.requested", ...wdItem });
      await host.emitEvent({ type: "interaction.requested", ...broadItem });
      expect(slack.postedMessages).toHaveLength(3);
      expect(slack.postedMessages[2]!.blocks?.some((b) => b.type === "actions")).toBe(false);

      // 3. Answered in hq2 Activity -> updates Slack DM in place
      await host.emitEvent({
        type: "interaction.resolved",
        sessionId: actItem.sessionId,
        interactionId: actItem.interaction.id,
        outcome: "allow",
        source: "activity",
        host: "local",
      });
      expect(
        slack.updatedMessages.some(
          (m) =>
            m.ts === slack.postedMessages[0]!.ts &&
            !m.blocks?.some((b) => b.type === "actions") &&
            JSON.stringify(m.blocks).includes("Answered in hq2 Activity"),
        ),
      ).toBe(true);

      // 4. Withdrawn -> updates Slack DM in place
      await host.emitEvent({
        type: "interaction.withdrawn",
        sessionId: wdItem.sessionId,
        interactionId: wdItem.interaction.id,
        reason: "interrupted",
        host: "local",
      });
      expect(
        slack.updatedMessages.some(
          (m) =>
            m.ts === slack.postedMessages[1]!.ts &&
            !m.blocks?.some((b) => b.type === "actions") &&
            JSON.stringify(m.blocks).includes("Withdrawn — no longer pending"),
        ),
      ).toBe(true);

      // 5. Post another active card, then toggle plugin approvals OFF -> removes buttons WITHOUT calling respondApprovalOnce!
      const liveItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-live" },
      });
      await host.emitEvent({ type: "interaction.requested", ...liveItem });
      const livePosted = slack.postedMessages[3]!;
      expect(livePosted.blocks?.some((b) => b.type === "actions")).toBe(true);

      host.setApprovalConfig({ enabled: false, teamIds: ["t-core"] });
      host.setPendingInteractions([liveItem]);
      await host.emitEvent({ type: "plugin.approvals_toggled", enabled: false, teamIds: ["t-core"] });

      expect(host.respondCalls).toHaveLength(0);
      expect(
        slack.updatedMessages.some(
          (m) =>
            m.ts === livePosted.ts &&
            !m.blocks?.some((b) => b.type === "actions") &&
            JSON.stringify(m.blocks).includes(
              "Phone approvals paused — still waiting in hq2 Activity",
            ),
        ),
      ).toBe(true);

      // Tapping a paused card refreshes paused status WITHOUT calling respondApprovalOnce!
      await runtime.handleInteractive({
        type: "block_actions",
        user: { id: "U_PAIRED_1" },
        channel: { id: livePosted.channel },
        message: { ts: livePosted.ts, text: livePosted.text, blocks: livePosted.blocks },
        actions: [
          {
            action_id: ACTION_APPROVAL_ALLOW_ONCE,
            value: JSON.stringify({
              sessionId: liveItem.sessionId,
              interactionId: liveItem.interaction.id,
              host: liveItem.host,
            }),
          },
        ],
      });
      expect(host.respondCalls).toHaveLength(0);
      expect(
        JSON.stringify(slack.updatedMessages.at(-1)?.blocks),
      ).toContain("Phone approvals paused — still waiting in hq2 Activity");

      // Re-enabling approvals reconciles and restores buttons in place WITHOUT posting a duplicate DM!
      const postedCountBeforeReenable = slack.postedMessages.length;
      host.setApprovalConfig({ enabled: true, teamIds: ["t-core"] });
      await host.emitEvent({ type: "plugin.approvals_toggled", enabled: true, teamIds: ["t-core"] });
      expect(slack.postedMessages.length).toBe(postedCountBeforeReenable);
      expect(slack.updatedMessages.at(-1)?.ts).toBe(livePosted.ts);
      expect(slack.updatedMessages.at(-1)?.blocks?.some((b) => b.type === "actions")).toBe(true);
    });

    it("reconciles persisted cards on startup without duplicating already-posted cards and retires stale ones", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });

      const keptItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-kept" },
      });
      const newItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-new" },
      });

      const host = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {
              "local:s-nova:int-kept": {
                key: "local:s-nova:int-kept",
                channel: "D_PAIR_1",
                ts: "1700000000.000001",
                sessionId: "s-nova",
                interactionId: "int-kept",
                host: "local",
                teamId: "t-core",
                summary: {
                  agentName: "nova",
                  teamName: "core",
                  host: "local",
                  toolName: "Bash",
                  kind: "permission",
                  title: "Run unit tests?",
                  detail: "bun run test",
                  singleActionEligible: true,
                },
                createdAt: "2026-12-08T10:00:00.000Z",
              },
              "local:s-nova:int-stale": {
                key: "local:s-nova:int-stale",
                channel: "D_PAIR_1",
                ts: "1700000000.000002",
                sessionId: "s-nova",
                interactionId: "int-stale",
                host: "local",
                teamId: "t-core",
                summary: {
                  agentName: "nova",
                  teamName: "core",
                  host: "local",
                  toolName: "Bash",
                  kind: "permission",
                  title: "Old prompt",
                  singleActionEligible: true,
                },
                createdAt: "2026-12-08T09:00:00.000Z",
              },
            },
          },
        },
        pendingInteractions: [keptItem, newItem],
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();

      // Only the missing item (int-new) was posted — int-kept was NOT duplicated!
      expect(slack.postedMessages).toHaveLength(1);
      expect(JSON.stringify(slack.postedMessages[0]!.blocks)).toContain("int-new");

      // Stale card (int-stale) was retired in place!
      expect(slack.updatedMessages).toHaveLength(1);
      expect(slack.updatedMessages[0]!.ts).toBe("1700000000.000002");
      expect(JSON.stringify(slack.updatedMessages[0]!.blocks)).toContain(
        "Withdrawn — no longer pending",
      );
      expect(runtime.getConfig().activeCards["local:s-nova:int-stale"]).toBeUndefined();
      expect(runtime.getConfig().activeCards["local:s-nova:int-kept"]).toBeDefined();
      expect(runtime.getConfig().activeCards["local:s-nova:int-new"]).toBeDefined();
    });

    it("formats daily Needs-You digest with wait durations & per-team counts and sends at most once per day", async () => {
      const nowMs = new Date(2026, 11, 8, 9, 30, 0).getTime(); // local 09:30
      expect(formatWaitDuration(new Date(nowMs - (2 * 60 + 14) * 60_000).toISOString(), nowMs)).toBe(
        "2h 14m",
      );
      expect(formatWaitDuration(new Date(nowMs - 45 * 60_000).toISOString(), nowMs)).toBe("45m");

      const items: SlackPendingInteractionItem[] = [
        makePendingItem({
          teamId: "t-core",
          teamName: "core",
          singleActionEligible: true,
          interaction: {
            ...makePendingItem().interaction,
            id: "d1",
            title: "Run tests",
            requestedAt: new Date(nowMs - (2 * 60 + 14) * 60_000).toISOString(),
          },
        }),
        makePendingItem({
          sessionId: "s-fable",
          agentName: "fable",
          teamId: "t-infra",
          teamName: "infra",
          singleActionEligible: false,
          interaction: {
            ...makePendingItem().interaction,
            id: "d2",
            kind: "question",
            toolName: undefined,
            title: "Approve schema rollout?",
            requestedAt: new Date(nowMs - 45 * 60_000).toISOString(),
          },
        }),
      ];

      const card = buildNeedsYouDigestCard(items, nowMs);
      const serialized = JSON.stringify(card);
      expect(serialized).toContain("Needs You · 2 waiting");
      expect(serialized).toContain("#core: *1*");
      expect(serialized).toContain("#infra: *1*");
      expect(serialized).toContain("2h 14m");
      expect(serialized).toContain("45m");
      expect(serialized).toContain("single-action");
      expect(serialized).toContain("Activity only");

      let currentNowMs = nowMs;
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });
      const host = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: true,
            digestTime: "09:00",
            activeCards: {},
          },
        },
        pendingInteractions: items,
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        now: () => currentNowMs,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();

      // Clear any startup approval card posts so we measure digest sends cleanly
      const beforeDigestPosts = slack.postedMessages.length;

      // 1st run at 09:30 -> sends digest
      expect(await runtime.checkAndSendDailyDigest()).toBe(true);
      expect(slack.postedMessages.length).toBe(beforeDigestPosts + 1);
      expect(slack.postedMessages.at(-1)?.text).toContain("Needs You: 2 waiting");

      // 2nd run same day -> skips (at most once per day)
      expect(await runtime.checkAndSendDailyDigest()).toBe(false);
      expect(slack.postedMessages.length).toBe(beforeDigestPosts + 1);

      // Next day at 09:05 -> sends again
      currentNowMs = new Date(2026, 11, 9, 9, 5, 0).getTime();
      expect(await runtime.checkAndSendDailyDigest()).toBe(true);
      expect(slack.postedMessages.length).toBe(beforeDigestPosts + 2);

      // CLI dry-run previews without posting
      const dryRun = await runtime.handleCli(["digest", "--dry-run"]);
      expect(dryRun.exitCode).toBe(0);
      expect(dryRun.stdout).toContain("Needs You · 2 waiting");
      expect(slack.postedMessages.length).toBe(beforeDigestPosts + 2);
    });

    it("supports full CLI workflow (setup --tokens-stdin, channels, test, clear-tokens), reconnects on disconnect, and tears down cleanly", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore();
      const host = createFakeHostContext();
      const scaffoldOut = join(makeTempDir("hq2-cli-scaffold-"), "sync-app");

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        initialReconnectMs: 20,
        maxReconnectMs: 50,
        digestCheckIntervalMs: 60_000,
        readStdin: async () => "BOT_TOKEN=xoxb-cli-secret-1\nAPP_TOKEN=xapp-1-cli-secret-2\n",
      });
      await runtime.activate();

      // Setup via stdin + flags (tokens NEVER echoed in stdout or stored in ctx.storage!)
      const setupRes = await runtime.handleCli([
        "setup",
        "--user",
        "U01234567",
        "--tokens-stdin",
        "--connector",
        "slack/team",
        "--map",
        "#team-core=hq/core",
        "--scaffold-dir",
        scaffoldOut,
        "--digest",
        "08:30",
      ]);
      expect(setupRes.exitCode).toBe(0);
      expect(setupRes.stdout).not.toContain("xoxb-cli-secret-1");
      expect(setupRes.stdout).not.toContain("xapp-1-cli-secret-2");
      expect(setupRes.stdout).toContain("xoxb-[REDACTED]");
      expect(setupRes.stdout).toContain("xapp-[REDACTED]");
      expect(existsSync(join(scaffoldOut, "app/api/board/[[...path]]/route.ts"))).toBe(true);

      // Confirm ctx.storage holds ZERO secret tokens
      const persistedJson = JSON.stringify(host.storageMap.get("slack:config:v1"));
      expect(persistedJson).not.toContain("xoxb-cli-secret-1");
      expect(persistedJson).not.toContain("xapp-1-cli-secret-2");

      await flushMicrotasks();
      expect(slack.sockets).toHaveLength(1);
      expect(runtime.isSocketConnected()).toBe(true);

      // Slack Socket Mode disconnect frame triggers clean reconnect
      slack.sockets[0]!.receiveFrame({ type: "disconnect", reason: "refresh_requested" });
      await new Promise((r) => setTimeout(r, 60));
      expect(slack.sockets.length).toBeGreaterThanOrEqual(2);
      expect(runtime.isSocketConnected()).toBe(true);

      // Test command calls auth.test and sends a test DM without leaking tokens
      const testRes = await runtime.handleCli(["test"]);
      expect(testRes.exitCode).toBe(0);
      expect(testRes.stdout).toContain("Slack auth verified");
      expect(testRes.stdout).not.toContain("xoxb-cli-secret-1");
      expect(testRes.stdout).not.toContain("xapp-1-cli-secret-2");

      // Channels subcommand refuses *-helpers
      const badChan = await runtime.handleCli(["channels", "add", "#bad", "hq/core-helpers"]);
      expect(badChan.exitCode).toBe(1);
      expect(badChan.stderr).toContain("*-helpers");

      // clear-tokens wipes secrets and disconnects Socket Mode cleanly
      const clearRes = await runtime.handleCli(["clear-tokens"]);
      expect(clearRes.exitCode).toBe(0);
      expect(await secrets.load()).toEqual({});
      expect(runtime.isSocketConnected()).toBe(false);
      expect(slack.sockets.at(-1)?.closed).toBe(true);

      // Teardown cleanly closes all handles
      await runtime.dispose();
      expect(runtime.isSocketConnected()).toBe(false);
    });

    it("settles/pauses immediately when interaction.resolved or plugin.approvals_toggled arrives while postMessage is in flight", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });
      const host = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });

      let releasePost1!: () => void;
      const gate1 = new Promise<void>((r) => {
        releasePost1 = r;
      });
      let releasePost2!: () => void;
      const gate2 = new Promise<void>((r) => {
        releasePost2 = r;
      });

      const origPost = slack.api.postMessage.bind(slack.api);
      let postCallIdx = 0;
      vi.spyOn(slack.api, "postMessage").mockImplementation(async (token, params) => {
        const idx = ++postCallIdx;
        if (idx === 1) await gate1;
        if (idx === 2) await gate2;
        return await origPost(token, params);
      });

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();

      // Case A: interaction.resolved arrives BEFORE postMessage returns
      const itemA = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-race-resolved" },
      });
      const postPromiseA = host.emitEvent({ type: "interaction.requested", ...itemA });
      await flushMicrotasks();

      await host.emitEvent({
        type: "interaction.resolved",
        sessionId: itemA.sessionId,
        interactionId: itemA.interaction.id,
        outcome: "allow",
        source: "activity",
        host: "local",
      });
      releasePost1();
      await postPromiseA;

      expect(slack.postedMessages).toHaveLength(1);
      expect(slack.updatedMessages).toHaveLength(1);
      expect(slack.updatedMessages[0]!.ts).toBe(slack.postedMessages[0]!.ts);
      expect(slack.updatedMessages[0]!.blocks?.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(slack.updatedMessages[0]!.blocks)).toContain(
        "Answered in hq2 Activity",
      );
      expect(runtime.getConfig().activeCards["local:s-nova:int-race-resolved"]).toBeUndefined();

      // Case B: plugin.approvals_toggled { enabled: false } arrives BEFORE postMessage returns
      const itemB = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-race-paused" },
      });
      const postPromiseB = host.emitEvent({ type: "interaction.requested", ...itemB });
      await flushMicrotasks();

      host.setApprovalConfig({ enabled: false });
      await host.emitEvent({ type: "plugin.approvals_toggled", enabled: false });
      releasePost2();
      await postPromiseB;

      expect(host.respondCalls).toHaveLength(0);
      expect(slack.postedMessages).toHaveLength(2);
      expect(slack.updatedMessages).toHaveLength(2);
      expect(slack.updatedMessages[1]!.ts).toBe(slack.postedMessages[1]!.ts);
      expect(slack.updatedMessages[1]!.blocks?.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(slack.updatedMessages[1]!.blocks)).toContain(
        "Phone approvals paused — still waiting in hq2 Activity",
      );
      expect(runtime.getConfig().activeCards["local:s-nova:int-race-paused"]?.paused).toBe(true);
    });

    it("loads tokens via --tokens-file --delete-tokens-file and ignores block_actions from non-DM channels fail-closed", async () => {
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore();
      const host = createFakeHostContext();

      const tmpDir = makeTempDir("hq2-tokens-file-");
      const tokensFile = join(tmpDir, "slack.env");
      writeFileSync(
        tokensFile,
        "BOT_TOKEN=xoxb-file-secret-1\nAPP_TOKEN=xapp-1-file-secret-2\n",
        { mode: 0o600 },
      );

      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();

      const setupRes = await runtime.handleCli([
        "setup",
        "--user",
        "U01234567",
        "--tokens-file",
        tokensFile,
        "--delete-tokens-file",
      ]);
      expect(setupRes.exitCode).toBe(0);
      expect(setupRes.stdout).not.toContain("xoxb-file-secret-1");
      expect(setupRes.stdout).not.toContain("xapp-1-file-secret-2");
      expect(setupRes.stdout).toContain("Deleted temporary tokens file");
      expect(existsSync(tokensFile)).toBe(false);
      expect(await secrets.load()).toEqual({
        botToken: "xoxb-file-secret-1",
        appToken: "xapp-1-file-secret-2",
      });

      // Post an approval card so dmChannelId is established ("D_PAIR_1")
      const item = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-dm-check" },
      });
      await host.emitEvent({ type: "interaction.requested", ...item });
      expect(runtime.getConfig().dmChannelId).toBe("D_PAIR_1");

      // block_actions from a public/non-DM channel (even by the paired user!) MUST be ignored fail-closed
      await runtime.handleInteractive({
        type: "block_actions",
        user: { id: "U01234567" },
        channel: { id: "C_PUBLIC_CHANNEL" },
        message: {
          ts: slack.postedMessages[0]!.ts,
          text: slack.postedMessages[0]!.text,
          blocks: slack.postedMessages[0]!.blocks,
        },
        actions: [
          {
            action_id: ACTION_APPROVAL_ALLOW_ONCE,
            value: JSON.stringify({
              sessionId: item.sessionId,
              interactionId: item.interaction.id,
              host: item.host,
            }),
          },
        ],
      });
      expect(host.respondCalls).toHaveLength(0);
      expect(slack.updatedMessages).toHaveLength(0);

      // Same paired user in the actual DM channel ("D_PAIR_1") succeeds
      await runtime.handleInteractive({
        type: "block_actions",
        user: { id: "U01234567" },
        channel: { id: "D_PAIR_1" },
        message: {
          ts: slack.postedMessages[0]!.ts,
          text: slack.postedMessages[0]!.text,
          blocks: slack.postedMessages[0]!.blocks,
        },
        actions: [
          {
            action_id: ACTION_APPROVAL_ALLOW_ONCE,
            value: JSON.stringify({
              sessionId: item.sessionId,
              interactionId: item.interaction.id,
              host: item.host,
            }),
          },
        ],
      });
      expect(host.respondCalls).toHaveLength(1);
      expect(slack.updatedMessages).toHaveLength(1);
    });

    it("enforces strict (dmChannel, ts, host, tracked card) binding, first-pairing delivery, overlap dedup, retry across restart, team-scoped digest, and CLI operator-only guard", async () => {
      // 1. CLI operator-only guard blocks mutating `hq2 x slack` inside agent, assistant, and helper sessions
      const prevSession = process.env.HQ2_SESSION_ID;
      const prevKind = process.env.HQ2_SESSION_KIND;
      try {
        for (const [sid, kind] of [
          ["s-agent-1", "agent"],
          ["s-assistant", "assistant"],
          ["s-helper-1", "work"],
        ] as const) {
          process.env.HQ2_SESSION_ID = sid;
          process.env.HQ2_SESSION_KIND = kind;
          await expect(runCli(["x", "slack", "setup", "--user", "U01234567"])).rejects.toThrow(
            /Refused: plugin configuration requires an operator shell/,
          );
          await expect(runCli(["x", "slack", "clear-tokens"])).rejects.toThrow(
            /Refused: plugin configuration requires an operator shell/,
          );
          await expect(runCli(["x", "slack", "channels", "add", "#c", "hq/core"])).rejects.toThrow(
            /Refused: plugin configuration requires an operator shell/,
          );
        }
      } finally {
        if (prevSession === undefined) delete process.env.HQ2_SESSION_ID;
        else process.env.HQ2_SESSION_ID = prevSession;
        if (prevKind === undefined) delete process.env.HQ2_SESSION_KIND;
        else process.env.HQ2_SESSION_KIND = prevKind;
      }

      // 2. First-time pairing immediately delivers waiting requests, and changing --user pauses old DM + delivers to new DM
      const slack = createFakeSlackHarness();
      const secrets = new MemorySecretStore({
        botToken: "xoxb-test-bot",
        appToken: "xapp-test-app",
      });
      const waitingItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-first-pair" },
      });
      const host = createFakeHostContext({
        pendingInteractions: [waitingItem],
      });
      const runtime = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => runtime.dispose());
      await runtime.activate();
      expect(slack.postedMessages).toHaveLength(0);

      const pair1 = await runtime.handleCli(["setup", "--user", "U11111111"]);
      expect(pair1.exitCode).toBe(0);
      expect(slack.postedMessages).toHaveLength(1);
      const firstPosted = slack.postedMessages[0]!;

      // 3. Strict binding on block_actions: missing ts, wrong ts, wrong host, untracked card -> ALL ignored (0 respondApprovalOnce calls!)
      for (const badPayload of [
        {
          // Missing message.ts
          type: "block_actions",
          user: { id: "U11111111" },
          channel: { id: firstPosted.channel },
          message: { text: firstPosted.text, blocks: firstPosted.blocks },
          actions: [
            {
              action_id: ACTION_APPROVAL_ALLOW_ONCE,
              value: JSON.stringify({
                sessionId: waitingItem.sessionId,
                interactionId: waitingItem.interaction.id,
                host: "local",
              }),
            },
          ],
        },
        {
          // Wrong message.ts
          type: "block_actions",
          user: { id: "U11111111" },
          channel: { id: firstPosted.channel },
          message: { ts: "9999999999.000001", text: firstPosted.text, blocks: firstPosted.blocks },
          actions: [
            {
              action_id: ACTION_APPROVAL_ALLOW_ONCE,
              value: JSON.stringify({
                sessionId: waitingItem.sessionId,
                interactionId: waitingItem.interaction.id,
                host: "local",
              }),
            },
          ],
        },
        {
          // Wrong host (must NOT cross-match local card!)
          type: "block_actions",
          user: { id: "U11111111" },
          channel: { id: firstPosted.channel },
          message: { ts: firstPosted.ts, text: firstPosted.text, blocks: firstPosted.blocks },
          actions: [
            {
              action_id: ACTION_APPROVAL_ALLOW_ONCE,
              value: JSON.stringify({
                sessionId: waitingItem.sessionId,
                interactionId: waitingItem.interaction.id,
                host: "builder",
              }),
            },
          ],
        },
      ] satisfies SlackInteractivePayload[]) {
        await runtime.handleInteractive(badPayload);
      }
      expect(host.respondCalls).toHaveLength(0);

      // Recipient change pauses old DM card and delivers waiting item to newly paired DM
      const pair2 = await runtime.handleCli(["setup", "--user", "U22222222"]);
      expect(pair2.exitCode).toBe(0);
      expect(slack.updatedMessages.some((u) => u.ts === firstPosted.ts)).toBe(true);
      expect(slack.postedMessages).toHaveLength(2);

      // 4. Overlapping reconcile + interaction.requested posts strictly 1 card
      const overlapItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-overlap" },
      });
      host.setPendingInteractions([waitingItem, overlapItem]);
      const beforeOverlap = slack.postedMessages.length;
      await Promise.all([
        runtime.reconcilePendingInteractions(),
        runtime.handleEvent({ type: "interaction.requested", ...overlapItem }),
      ]);
      expect(slack.postedMessages.length).toBe(beforeOverlap + 1);

      // 5. Failed withdrawal edit persists pendingTerminalStatus and retries cleanly across restart
      const overlapPosted = slack.postedMessages.at(-1)!;
      const updateSpy = vi
        .spyOn(slack.api, "updateMessage")
        .mockRejectedValueOnce(new Error("Slack 503"));
      host.setPendingInteractions([waitingItem]);
      await runtime.handleEvent({
        type: "interaction.withdrawn",
        host: overlapItem.host,
        sessionId: overlapItem.sessionId,
        interactionId: overlapItem.interaction.id,
      });
      expect(
        runtime.getConfig().activeCards["local:s-nova:int-overlap"]?.pendingTerminalStatus,
      ).toBe("Withdrawn — no longer pending");
      updateSpy.mockRestore();

      await runtime.dispose();
      const restarted = createSlackPluginRuntime(host.ctx, {
        secretStore: secrets,
        api: slack.api,
        webSocketFactory: slack.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => restarted.dispose());
      await restarted.activate();
      expect(
        slack.updatedMessages.some(
          (u) =>
            u.ts === overlapPosted.ts &&
            JSON.stringify(u.blocks).includes("Withdrawn — no longer pending"),
        ),
      ).toBe(true);
      expect(restarted.getConfig().activeCards["local:s-nova:int-overlap"]).toBeUndefined();

      // 6. Team-scoped digest filtering respects approvalCfg.teamIds in BOTH dry-run CLI and scheduled digest
      const otherTeamItem = makePendingItem({
        sessionId: "s-other",
        agentName: "secret-agent",
        teamId: "t-private",
        teamName: "private",
        interaction: { ...makePendingItem().interaction, id: "int-private", title: "Private prompt" },
      });
      host.setApprovalConfig({ enabled: true, teamIds: ["t-core"] });
      host.setPendingInteractions([waitingItem, otherTeamItem]);
      const digestPreview = await restarted.handleCli(["digest", "--dry-run"]);
      expect(digestPreview.exitCode).toBe(0);
      expect(digestPreview.stdout).toContain("Needs You · 1 waiting");
      expect(digestPreview.stdout).toContain("#core");
      expect(digestPreview.stdout).not.toContain("secret-agent");
      expect(digestPreview.stdout).not.toContain("Private prompt");
    });

    it("guards incomplete file changes + non-actionable cards, preserves indentation whitespace, handles recipient re-pair mid-post, and retains withdrawal during final policy refresh (A48@2)", async () => {
      // 1. Incomplete file change renders ZERO buttons even if singleActionEligible=true, and non-actionable cards refuse forged button taps
      const incompleteFileChange = makePendingItem({
        singleActionEligible: true,
        interaction: {
          id: "int-incomplete-edit",
          kind: "permission",
          toolName: "Edit",
          title: "Approve file changes?",
          detail: "Adjust formatting",
          options: [
            { id: "allow", label: "Allow once", decision: "allow" },
            { id: "deny", label: "Deny", decision: "deny" },
          ],
          requestedAt: "2026-12-08T10:00:00.000Z",
        },
      });
      const incompleteCard = buildApprovalCard(incompleteFileChange);
      expect(incompleteCard.blocks.some((b) => b.type === "actions")).toBe(false);
      expect(JSON.stringify(incompleteCard)).toContain("File change details are incomplete");

      // 2. Indentation-only proposedEdit preserves literal leading spaces inside fenced code blocks
      const indentCard = buildApprovalCard(
        makePendingItem({
          singleActionEligible: true,
          interaction: {
            id: "int-indent",
            kind: "permission",
            toolName: "Edit",
            title: "Edit example.py",
            detail: "example.py",
            proposedEdit: {
              filePath: "example.py",
              oldText: "    return 1",
              newText: "        return 1",
            },
            options: [
              { id: "allow", label: "Allow once", decision: "allow" },
              { id: "deny", label: "Deny", decision: "deny" },
            ],
            requestedAt: "2026-12-08T10:00:00.000Z",
          },
        }),
      );
      expect(indentCard.blocks.some((b) => b.type === "actions")).toBe(true);
      const indentSections = indentCard.blocks
        .filter((b): b is Extract<SlackBlock, { type: "section" }> => b.type === "section")
        .map((b) => b.text.text)
        .join("\n");
      expect(indentSections).toContain("\n    return 1\n");
      expect(indentSections).toContain("\n        return 1\n");

      // 3. Forged block_actions against a posted non-actionable card is ignored fail-closed (0 respondApprovalOnce calls)
      const slack0 = createFakeSlackHarness();
      const secrets0 = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const host0 = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U_PAIRED_1",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      const rt0 = createSlackPluginRuntime(host0.ctx, {
        secretStore: secrets0,
        api: slack0.api,
        webSocketFactory: slack0.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rt0.dispose());
      await rt0.activate();
      await host0.emitEvent({ type: "interaction.requested", ...incompleteFileChange });
      expect(rt0.getConfig().activeCards["local:s-nova:int-incomplete-edit"]?.actionable).toBe(false);
      await rt0.handleInteractive({
        type: "block_actions",
        user: { id: "U_PAIRED_1" },
        channel: { id: slack0.postedMessages[0]!.channel },
        message: { ts: slack0.postedMessages[0]!.ts },
        actions: [
          {
            action_id: ACTION_APPROVAL_ALLOW_ONCE,
            value: JSON.stringify({
              sessionId: incompleteFileChange.sessionId,
              interactionId: incompleteFileChange.interaction.id,
              host: incompleteFileChange.host,
            }),
          },
        ],
      });
      expect(host0.respondCalls).toHaveLength(0);

      // 4. Re-pairing --user mid-post retires the old-DM card and keeps the only active card in the new DM
      const slack1 = createFakeSlackHarness();
      const secrets1 = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const raceItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-gen-race" },
      });
      const host1 = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U11111111",
            dmChannelId: "D_OLD_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      vi.spyOn(slack1.api, "openDmChannel").mockResolvedValue("D_NEW_2");
      let markPostStarted!: () => void;
      const postStarted = new Promise<void>((r) => {
        markPostStarted = r;
      });
      let releaseOldPost!: () => void;
      const oldPostGate = new Promise<void>((r) => {
        releaseOldPost = r;
      });
      const origPost1 = slack1.api.postMessage.bind(slack1.api);
      vi.spyOn(slack1.api, "postMessage")
        .mockImplementationOnce(async (token, params) => {
          markPostStarted();
          await oldPostGate;
          return await origPost1(token, params);
        })
        .mockImplementation(async (token, params) => await origPost1(token, params));

      const rt1 = createSlackPluginRuntime(host1.ctx, {
        secretStore: secrets1,
        api: slack1.api,
        webSocketFactory: slack1.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rt1.dispose());
      await rt1.activate();
      host1.setPendingInteractions([raceItem]);

      const oldPostPromise = rt1.handleEvent({ type: "interaction.requested", ...raceItem });
      await postStarted;
      const reparentPromise = rt1.handleCli(["setup", "--user", "U22222222"]);
      await new Promise((r) => setTimeout(r, 15));
      releaseOldPost();
      await Promise.all([oldPostPromise, reparentPromise]);
      await rt1.reconcilePendingInteractions();

      expect(rt1.getConfig().slackUserId).toBe("U22222222");
      expect(Object.values(rt1.getConfig().activeCards).map((c) => c.channel)).toEqual(["D_NEW_2"]);
      expect(
        slack1.updatedMessages.some(
          (u) =>
            u.channel === "D_OLD_1" &&
            JSON.stringify(u.blocks).includes("Recipient changed — moved to updated DM"),
        ),
      ).toBe(true);

      // 5. Withdrawal arriving during post's final getPluginApprovalConfig() lookup still settles card cleanly
      const slack2 = createFakeSlackHarness();
      const secrets2 = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const host2 = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U11111111",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      let markPolicyStarted!: () => void;
      const policyStarted = new Promise<void>((r) => {
        markPolicyStarted = r;
      });
      let releasePolicy!: () => void;
      const policyGate = new Promise<void>((r) => {
        releasePolicy = r;
      });
      const rt2 = createSlackPluginRuntime(host2.ctx, {
        secretStore: secrets2,
        api: slack2.api,
        webSocketFactory: slack2.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rt2.dispose());
      await rt2.activate();

      vi.spyOn(host2.ctx, "getPluginApprovalConfig")
        .mockResolvedValueOnce({ enabled: true })
        .mockImplementationOnce(async () => {
          markPolicyStarted();
          await policyGate;
          return { enabled: true };
        });

      const policyRaceItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-policy-race" },
      });
      const postPromise2 = rt2.handleEvent({ type: "interaction.requested", ...policyRaceItem });
      await policyStarted;
      const withdrawPromise2 = rt2.handleEvent({
        type: "interaction.withdrawn",
        sessionId: policyRaceItem.sessionId,
        interactionId: policyRaceItem.interaction.id,
        host: policyRaceItem.host,
      });
      releasePolicy();
      await Promise.all([withdrawPromise2, postPromise2]);

      expect(
        Object.values(rt2.getConfig().activeCards).filter((c) => !c.pendingTerminalStatus),
      ).toHaveLength(0);
      expect(slack2.updatedMessages.some((u) => u.text.includes("Withdrawn"))).toBe(true);
    });

    it("propagates replace_all scope on Edit/MultiEdit, drains terminal events during saveConfig (post & restore), and binds ensureDmChannel across re-pairing (A48@3)", async () => {
      // 1. Claude Edit replace_all: true vs false renders distinct Slack cards showing replacement scope
      const renderClaudeEdit = (replaceAll: boolean) => {
        const requests: PendingInteraction[] = [];
        const driver = new ClaudeStreamDriver({
          callbacks: { onInteractionRequest: (req: PendingInteraction) => requests.push(req) },
        } as unknown as ClaudeStreamDriverOptions);
        driver["handleLine"](
          JSON.stringify({
            type: "control_request",
            request_id: "copy-review",
            request: {
              subtype: "can_use_tool",
              tool_name: "Edit",
              input: {
                file_path: "handbook.md",
                old_string: "Monday",
                new_string: "Tuesday",
                replace_all: replaceAll,
              },
            },
          }),
        );
        expect(requests).toHaveLength(1);
        const interaction = requests[0]!;
        const scope = classifySingleActionApproval(interaction);
        return buildApprovalCard({
          agentName: "Writer",
          host: "local",
          sessionId: "writer",
          interaction,
          singleActionEligible: scope.eligible,
          scopeNote: scope.scopeNote,
        });
      };

      const singleEditCard = renderClaudeEdit(false);
      const replaceAllCard = renderClaudeEdit(true);
      expect(replaceAllCard.blocks).not.toEqual(singleEditCard.blocks);
      expect(JSON.stringify(replaceAllCard.blocks)).toMatch(
        /(?:all|every) occurrences?|replace[_ ]all/i,
      );

      // MultiEdit with nested replace_all: true also preserves replaceAll: true
      const multiEdit = extractProposedEditFromToolInput("MultiEdit", {
        file_path: "handbook.md",
        edits: [
          { old_string: "foo", new_string: "bar" },
          { old_string: "Monday", new_string: "Tuesday", replace_all: true },
        ],
      });
      expect(multiEdit?.replaceAll).toBe(true);

      // 2a. Withdrawal arriving while ctx.storage.set is suspended during normal postApprovalForItem
      const slackPost = createFakeSlackHarness();
      const secretsPost = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const hostPost = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U11111111",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      const rtPost = createSlackPluginRuntime(hostPost.ctx, {
        secretStore: secretsPost,
        api: slackPost.api,
        webSocketFactory: slackPost.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rtPost.dispose());
      await rtPost.activate();

      const savingPost = Promise.withResolvers<void>();
      const releasePostStorage = Promise.withResolvers<void>();
      const origSetPost = hostPost.ctx.storage.set.bind(hostPost.ctx.storage);
      vi.spyOn(hostPost.ctx.storage, "set").mockImplementationOnce(async (k, v) => {
        await origSetPost(k, v);
        savingPost.resolve();
        await releasePostStorage.promise;
      });

      const postItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-save-race-post" },
      });
      const postFlight = rtPost.handleEvent({ type: "interaction.requested", ...postItem });
      await Promise.race([postFlight, savingPost.promise]);
      const wdFlight = rtPost.handleEvent({
        type: "interaction.withdrawn",
        host: postItem.host,
        sessionId: postItem.sessionId,
        interactionId: postItem.interaction.id,
      });
      releasePostStorage.resolve();
      await Promise.all([wdFlight, postFlight]);
      expect(Object.keys(rtPost.getConfig().activeCards)).toHaveLength(0);
      expect(slackPost.updatedMessages.some((u) => u.text.includes("Withdrawn"))).toBe(true);

      // 2b. Resolution arriving while ctx.storage.set is suspended during paused-card restore path
      const slackRestore = createFakeSlackHarness();
      const secretsRestore = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const restoreItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-save-race-restore" },
      });
      const hostRestore = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U11111111",
            dmChannelId: "D_PAIR_1",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {
              "local:s-nova:int-save-race-restore": {
                key: "local:s-nova:int-save-race-restore",
                channel: "D_PAIR_1",
                ts: "1700000000.000099",
                sessionId: restoreItem.sessionId,
                interactionId: restoreItem.interaction.id,
                host: "local",
                teamId: restoreItem.teamId,
                paused: true,
                summary: {
                  agentName: "nova",
                  teamName: "core",
                  host: "local",
                  toolName: "Bash",
                  kind: "permission",
                  title: "Run unit tests?",
                  detail: "bun run test",
                  singleActionEligible: true,
                },
                createdAt: "2026-12-08T10:00:00.000Z",
              },
            },
          },
        },
        approvalConfig: { enabled: false },
        pendingInteractions: [restoreItem],
      });
      const rtRestore = createSlackPluginRuntime(hostRestore.ctx, {
        secretStore: secretsRestore,
        api: slackRestore.api,
        webSocketFactory: slackRestore.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rtRestore.dispose());
      await rtRestore.activate();

      hostRestore.setApprovalConfig({ enabled: true });
      const savingRestore = Promise.withResolvers<void>();
      const releaseRestoreStorage = Promise.withResolvers<void>();
      const origSetRestore = hostRestore.ctx.storage.set.bind(hostRestore.ctx.storage);
      vi.spyOn(hostRestore.ctx.storage, "set").mockImplementationOnce(async (k, v) => {
        await origSetRestore(k, v);
        savingRestore.resolve();
        await releaseRestoreStorage.promise;
      });

      const restoreFlight = rtRestore.reconcilePendingInteractions();
      await Promise.race([restoreFlight, savingRestore.promise]);
      const resFlight = rtRestore.handleEvent({
        type: "interaction.resolved",
        host: restoreItem.host,
        sessionId: restoreItem.sessionId,
        interactionId: restoreItem.interaction.id,
        outcome: "allow",
        source: "activity",
      });
      releaseRestoreStorage.resolve();
      await Promise.all([resFlight, restoreFlight]);
      expect(Object.keys(rtRestore.getConfig().activeCards)).toHaveLength(0);
      expect(
        slackRestore.updatedMessages.some((u) => u.text.includes("Answered in hq2 Activity")),
      ).toBe(true);

      // 3. Re-pairing while api.openDmChannel is suspended discards stale DM lookup without overwriting new dmChannelId
      const slackDm = createFakeSlackHarness();
      const secretsDm = new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" });
      const dmItem = makePendingItem({
        interaction: { ...makePendingItem().interaction, id: "int-dm-race" },
      });
      const hostDm = createFakeHostContext({
        initialStorage: {
          "slack:config:v1": {
            slackUserId: "U11111111",
            channelMappings: [],
            digestEnabled: false,
            activeCards: {},
          },
        },
      });
      const openingOldDm = Promise.withResolvers<void>();
      const releaseOldDm = Promise.withResolvers<void>();
      vi.spyOn(slackDm.api, "openDmChannel").mockImplementation(async (_token, uid) => {
        if (uid === "U11111111") {
          openingOldDm.resolve();
          await releaseOldDm.promise;
          return "D_OLD_STALE";
        }
        return "D_NEW_FRESH";
      });

      const rtDm = createSlackPluginRuntime(hostDm.ctx, {
        secretStore: secretsDm,
        api: slackDm.api,
        webSocketFactory: slackDm.webSocketFactory,
        digestCheckIntervalMs: 60_000,
      });
      cleanups.push(() => rtDm.dispose());
      await rtDm.activate();
      hostDm.setPendingInteractions([dmItem]);

      const oldPostAttempt = rtDm.handleEvent({ type: "interaction.requested", ...dmItem });
      await openingOldDm.promise;
      const reparent = rtDm.handleCli(["setup", "--user", "U22222222"]);
      await reparent;
      releaseOldDm.resolve();
      await oldPostAttempt;

      expect(rtDm.getConfig().slackUserId).toBe("U22222222");
      expect(rtDm.getConfig().dmChannelId).toBe("D_NEW_FRESH");
      expect(rtDm.getConfig().dmChannelUserId).toBe("U22222222");
      expect(slackDm.postedMessages.some((m) => m.channel === "D_OLD_STALE")).toBe(false);
      expect(Object.values(rtDm.getConfig().activeCards).map((c) => c.channel)).toEqual([
        "D_NEW_FRESH",
      ]);
    });

    it("renders distinct per-edit scope for MultiEdit batches and fails closed on incomplete MultiEdit batches (A48@4)", () => {
      const renderBatch = (firstAppliesToAll: boolean) => {
        const requests: PendingInteraction[] = [];
        const driver = new ClaudeStreamDriver({
          callbacks: { onInteractionRequest: (req: PendingInteraction) => requests.push(req) },
        } as unknown as ClaudeStreamDriverOptions);
        driver["handleLine"](
          JSON.stringify({
            type: "control_request",
            request_id: "batch-review",
            request: {
              subtype: "can_use_tool",
              tool_name: "MultiEdit",
              input: {
                file_path: "schedule.md",
                edits: [
                  { old_string: "Monday", new_string: "Tuesday", replace_all: firstAppliesToAll },
                  { old_string: "Friday", new_string: "Saturday", replace_all: !firstAppliesToAll },
                ],
              },
            },
          }),
        );
        expect(requests).toHaveLength(1);
        const interaction = requests[0]!;
        const scope = classifySingleActionApproval(interaction);
        expect(scope.eligible).toBe(true);
        return buildApprovalCard({
          agentName: "Writer",
          host: "local",
          sessionId: "writer",
          interaction,
          singleActionEligible: scope.eligible,
          scopeNote: scope.scopeNote,
        });
      };

      const allMondays = renderBatch(true);
      const allFridays = renderBatch(false);
      expect(allMondays.blocks.some((b) => b.type === "actions")).toBe(true);
      expect(allFridays.blocks.some((b) => b.type === "actions")).toBe(true);

      const visibleA = allMondays.blocks.filter((b) => b.type !== "actions");
      const visibleB = allFridays.blocks.filter((b) => b.type !== "actions");
      expect(visibleA).not.toEqual(visibleB);

      const textA = JSON.stringify(visibleA);
      expect(textA).toContain("Edit 1 of 2* _(replaces all occurrences)_");
      expect(textA).toContain("Edit 2 of 2* _(single occurrence)_");
      const textB = JSON.stringify(visibleB);
      expect(textB).toContain("Edit 1 of 2* _(single occurrence)_");
      expect(textB).toContain("Edit 2 of 2* _(replaces all occurrences)_");

      // Incomplete / malformed MultiEdit batches fail closed to hq2 Activity (ZERO action buttons)
      expect(
        extractProposedEditFromToolInput("MultiEdit", {
          file_path: "schedule.md",
          edits: [
            { old_string: "Monday", new_string: "Tuesday" },
            { old_string: "Friday" }, // missing new_string
          ],
        }),
      ).toBeUndefined();

      expect(
        extractProposedEditFromToolInput("MultiEdit", {
          file_path: "schedule.md",
          edits: [{ old_string: "Monday", new_string: "Tuesday" }, null],
        }),
      ).toBeUndefined();

      const missingOldBatch = extractProposedEditFromToolInput("MultiEdit", {
        file_path: "schedule.md",
        edits: [
          { old_string: "Monday", new_string: "Tuesday" },
          { new_string: "Saturday" }, // missing old_string
        ],
      });
      const missingOldInteraction: PendingInteraction = {
        id: "i-multi-missing-old",
        kind: "permission",
        toolName: "MultiEdit",
        title: "Edit schedule.md",
        detail: "schedule.md",
        proposedEdit: missingOldBatch,
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: "2026-12-08T10:00:00.000Z",
      };
      expect(classifySingleActionApproval(missingOldInteraction).eligible).toBe(false);
      expect(
        buildApprovalCard({
          agentName: "Writer",
          host: "local",
          sessionId: "writer",
          interaction: missingOldInteraction,
          singleActionEligible: true,
        }).blocks.some((b) => b.type === "actions"),
      ).toBe(false);

      // Flattened MultiEdit lacking per-edit `edits[]` array also fails closed
      const flattenedMultiEdit: PendingInteraction = {
        ...missingOldInteraction,
        id: "i-multi-flattened",
        proposedEdit: { filePath: "schedule.md", oldText: "Monday", newText: "Tuesday" },
      };
      expect(classifySingleActionApproval(flattenedMultiEdit).eligible).toBe(false);
      expect(
        buildApprovalCard({
          agentName: "Writer",
          host: "local",
          sessionId: "writer",
          interaction: flattenedMultiEdit,
          singleActionEligible: true,
        }).blocks.some((b) => b.type === "actions"),
      ).toBe(false);
    });
  });
});

describe("Startup approval reconciliation is ordered before live approval events", () => {
  async function startWithDeferredSnapshot(initialPending: SlackPendingInteractionItem[]) {
    const slack = createFakeSlackHarness();
    const host = createFakeHostContext({
      initialStorage: {
        "slack:config:v1": {
          slackUserId: "U_PAIRED_1",
          channelMappings: [],
          digestEnabled: false,
          activeCards: {},
        },
      },
    });
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let snapshotRequested = false;
    host.ctx.listPendingInteractions = async () => {
      snapshotRequested = true;
      await snapshotGate;
      return initialPending;
    };
    const runtime = createSlackPluginRuntime(host.ctx, {
      secretStore: new MemorySecretStore({ botToken: "xoxb-test-bot", appToken: "xapp-test-app" }),
      api: slack.api,
      webSocketFactory: slack.webSocketFactory,
      digestCheckIntervalMs: 60_000,
    });
    cleanups.push(() => runtime.dispose());
    await runtime.activate({ awaitStartupRecovery: false });
    await flushMicrotasks();
    expect(snapshotRequested).toBe(true);
    return { slack, host, runtime, releaseSnapshot };
  }

  it("keeps a card for a request that arrives after the startup snapshot was taken", async () => {
    const { host, runtime, releaseSnapshot } = await startWithDeferredSnapshot([]);
    const fresh = makePendingItem({ interaction: { ...makePendingItem().interaction, id: "int-after-snapshot" } });
    const live = host.emitEvent({ type: "interaction.requested", ...fresh });
    // Without ordering, the live card is posted here, before the snapshot returns.
    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseSnapshot();
    await live;
    await flushMicrotasks();
    expect(runtime.getConfig().activeCards["local:s-nova:int-after-snapshot"]).toBeDefined();
    expect(runtime.getConfig().activeCards["local:s-nova:int-after-snapshot"]?.pendingTerminalStatus).toBeUndefined();
  });

  it("settles a card whose request was resolved while the startup snapshot was in flight", async () => {
    const item = makePendingItem({ interaction: { ...makePendingItem().interaction, id: "int-resolved-early" } });
    const { slack, host, runtime, releaseSnapshot } = await startWithDeferredSnapshot([item]);
    const resolved = host.emitEvent({
      type: "interaction.resolved",
      sessionId: item.sessionId,
      interactionId: item.interaction.id,
      outcome: "allow",
      source: "activity",
      host: "local",
    });
    releaseSnapshot();
    await resolved;
    await flushMicrotasks();
    expect(runtime.getConfig().activeCards["local:s-nova:int-resolved-early"]).toBeUndefined();
    const lastEdit = slack.updatedMessages.at(-1);
    expect(lastEdit?.blocks?.some((b) => b.type === "actions")).toBe(false);
  });

  it("handles a request and its resolution both received during startup in arrival order", async () => {
    const { host, runtime, releaseSnapshot } = await startWithDeferredSnapshot([]);
    const item = makePendingItem({ interaction: { ...makePendingItem().interaction, id: "int-both" } });
    const request = host.emitEvent({ type: "interaction.requested", ...item });
    const resolution = host.emitEvent({
      type: "interaction.resolved",
      sessionId: item.sessionId,
      interactionId: item.interaction.id,
      outcome: "allow",
      source: "activity",
      host: "local",
    });
    releaseSnapshot();
    await Promise.all([request, resolution]);
    expect(runtime.getConfig().activeCards["local:s-nova:int-both"]).toBeUndefined();
  });

  it("keeps arrival order for a resolution received while the startup queue is still draining", async () => {
    const { host, runtime, releaseSnapshot } = await startWithDeferredSnapshot([]);
    // Hold the queued request at its first await (approval config) after reconciliation has
    // finished, so the resolution arrives while the startup queue is still draining.
    const realConfig = host.ctx.getPluginApprovalConfig.bind(host.ctx);
    let configCalls = 0;
    let releaseRequest!: () => void;
    const requestHeld = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    let requestReachedConfig!: () => void;
    const reachedConfig = new Promise<void>((resolve) => {
      requestReachedConfig = resolve;
    });
    host.ctx.getPluginApprovalConfig = async () => {
      configCalls += 1;
      if (configCalls === 1) {
        requestReachedConfig();
        await requestHeld;
      }
      return await realConfig();
    };
    const item = makePendingItem({ interaction: { ...makePendingItem().interaction, id: "int-draining" } });
    const request = host.emitEvent({ type: "interaction.requested", ...item });
    releaseSnapshot();
    await reachedConfig;
    const resolution = host.emitEvent({
      type: "interaction.resolved",
      sessionId: item.sessionId,
      interactionId: item.interaction.id,
      outcome: "allow",
      source: "activity",
      host: "local",
    });
    await flushMicrotasks();
    releaseRequest();
    await Promise.all([request, resolution]);
    expect(runtime.getConfig().activeCards["local:s-nova:int-draining"]).toBeUndefined();
  });
});
