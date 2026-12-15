import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardJevEnvToDaemon, handleDaemonRestart } from "../src/cli/index.js";
import { Hq2Client } from "../src/daemon/client.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { loadHq2Config, saveGlobalHq2Config } from "../src/daemon/config.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { NdjsonRpcPeer } from "../src/shared/rpc-stdio.js";
import {
  assertCleanForJev,
  buildAliasedRoster,
  buildHybridHistoryWindow,
  buildRedactionContext,
  compactMarkdownForHistory,
  DEFAULT_JEV_ENDPOINT,
  HYBRID_FULL_TURN_MAX_CHARS,
  HYBRID_OLDER_TURN_MAX_CHARS,
  HYBRID_ROOT_MAX_CHARS,
  HYBRID_TOTAL_HISTORY_BUDGET,
  JEV_MODEL,
  NEW_THREAD_HISTORY_PLACEHOLDER,
  NEW_THREAD_ROOT_PLACEHOLDER,
  parseJevChoiceResponse,
  redactTextForJev,
  smartTrimOlderTurn,
  suggestMentionWithJev,
  type MentionFetchLike,
} from "../src/daemon/mention-suggest.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import {
  bucketMentionConfidence,
  readAnalyticsEvents,
  recordAnalyticsEvent,
  sanitizeAnalyticsEvent,
} from "../src/shared/analytics.js";
import { computeEligibleMentionRosterKey } from "../src/shared/mention-suggest.js";
import {
  JEV_FORWARDED_ENV_KEYS,
  jevAvailable,
  pickForwardedJevEnv,
  resolveJevApiKey,
} from "../src/shared/jev.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  Team,
} from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.JEV_API_KEY;
  delete process.env.HQ2_JEV_ENDPOINT;
  delete process.env.HQ2_SOCKET;
  delete process.env.HQ2_HOME;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = "hq2-mention-suggest-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function makeFakeTmux(): TmuxController {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

const TEAM: Team = {
  id: "t-payments",
  name: "payments-core",
  boardChannel: "hq/payments-core",
  createdAt: "2026-12-01T00:00:00.000Z",
};

const OTHER_TEAM: Team = {
  id: "t-infra",
  name: "infra-ops",
  boardChannel: "hq/infra-ops",
  createdAt: "2026-12-01T00:00:00.000Z",
};

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "s-lead",
    name: "miles",
    teamId: TEAM.id,
    boardProfile: "hq2-payments-miles",
    host: "local",
    harness: "claude",
    model: "claude-opus-4-6",
    settings: {},
    cwd: "/Users/alice/git/payments",
    tmuxSession: "hq2-s-lead",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-01T00:00:01.000Z",
    lastActivityAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function makeJevResponse(choice: string, confidence: number): ReturnType<MentionFetchLike> {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      model: JEV_MODEL,
      answers: {
        recipient: {
          type: "choice",
          choice,
          confidence,
          probabilities: { [choice]: confidence },
        },
      },
    }),
  });
}

function collectAllFilesText(rootDir: string): string {
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          chunks.push(`=== ${fullPath} ===\n${readFileSync(fullPath, "utf8")}`);
        } catch {
          // skip unreadable files
        }
      }
    }
  };
  walk(rootDir);
  return chunks.join("\n");
}

function seedTwoMemberTeam(daemon: Hq2Daemon): void {
  const internalState = (daemon as unknown as { state: { teams: Team[]; sessions: AgentSession[] } }).state;
  internalState.teams.push(TEAM);
  const s1 = makeSession({ id: "s-c1", name: "miles", boardProfile: "hq2-payments-miles" });
  const s2 = makeSession({
    id: "s-c2",
    name: "trane",
    boardProfile: "hq2-payments-trane",
    createdAt: "2026-12-01T00:00:02.000Z",
  });
  internalState.sessions.push(s1, s2);
  daemon.workspaceStore.setPointPerson(`team:${TEAM.id}`, s1.id);
}

describe("Mention suggestions config & daemon RPC", () => {
  it("resolves Jev key strictly from env / in-memory runtimeEnv (process env always wins; stale config.jev.apiKey is never honored)", () => {
    expect(JEV_FORWARDED_ENV_KEYS).toEqual(["TYPESAFE_API_KEY", "JEV_API_KEY"]);
    expect(resolveJevApiKey({ env: {}, runtimeEnv: null })).toBeUndefined();
    expect(jevAvailable({ env: {}, runtimeEnv: null })).toBe(false);
    expect(
      jevAvailable({
        env: { TYPESAFE_API_KEY: "   ", JEV_API_KEY: "\t\n" },
        runtimeEnv: new Map([
          ["TYPESAFE_API_KEY", "  "],
          ["JEV_API_KEY", ""],
        ]),
      }),
    ).toBe(false);

    // Direct process env resolution
    expect(resolveJevApiKey({ env: { TYPESAFE_API_KEY: " ts-1 " } })).toBe("ts-1");
    expect(jevAvailable({ env: { TYPESAFE_API_KEY: "ts-1" } })).toBe(true);
    expect(resolveJevApiKey({ env: { JEV_API_KEY: " jev-2 " } })).toBe("jev-2");
    expect(jevAvailable({ env: { JEV_API_KEY: "jev-2" } })).toBe(true);

    // In-memory runtimeEnv fallback
    expect(
      resolveJevApiKey({
        env: {},
        runtimeEnv: new Map([["TYPESAFE_API_KEY", " rt-ts "]]),
      }),
    ).toBe("rt-ts");
    expect(
      resolveJevApiKey({
        env: {},
        runtimeEnv: { JEV_API_KEY: " rt-jev " },
      }),
    ).toBe("rt-jev");

    // Process env ALWAYS wins over runtimeEnv (even JEV_API_KEY in env over TYPESAFE_API_KEY in runtimeEnv)
    expect(
      resolveJevApiKey({
        env: { JEV_API_KEY: "daemon-jev" },
        runtimeEnv: new Map([["TYPESAFE_API_KEY", "forwarded-ts"]]),
      }),
    ).toBe("daemon-jev");

    // pickForwardedJevEnv strictly allow-lists only JEV_FORWARDED_ENV_KEYS with non-blank trimmed values
    expect(
      pickForwardedJevEnv({
        TYPESAFE_API_KEY: " ts-val ",
        JEV_API_KEY: "   ",
        OPENAI_API_KEY: "sk-ignored",
        PATH: "/usr/bin",
        OTHER_SECRET: "nope",
      }),
    ).toEqual({ TYPESAFE_API_KEY: "ts-val" });
    expect(pickForwardedJevEnv({ PATH: "/usr/bin" })).toEqual({});
    expect(pickForwardedJevEnv(null)).toEqual({});
  });

  it("keeps mentionSuggestions strictly in global ~/.hq2/config.json and ignores stale jev.apiKey in config.json", async () => {
    const hq2Home = makeTempDir("hq2-ms-home-");
    const repoRoot = makeTempDir("hq2-ms-repo-");
    mkdirSync(join(repoRoot, ".hq2"), { recursive: true });
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        jev: { apiKey: "stale-global-jev-key-must-be-ignored" },
        mentionSuggestions: { enabled: true, scope: "all_and_peers" },
      }),
    );
    writeFileSync(
      join(repoRoot, ".hq2", "config.json"),
      JSON.stringify({
        jev: { apiKey: "repo-evil-key" },
        mentionSuggestions: { enabled: false, scope: "all_only", threshold: 0.5 },
      }),
    );

    const loaded = loadHq2Config({ hq2Home, repoRoot });
    expect(loaded.mentionSuggestions).toEqual({ enabled: true, scope: "all_and_peers" });

    // Stale jev.apiKey on disk is NEVER honored by jevAvailable or Hq2Daemon
    expect(jevAvailable({ env: {} })).toBe(false);

    let fetchCalls = 0;
    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async () => {
        fetchCalls += 1;
        return makeJevResponse("Agent-B", 0.96);
      },
    });
    cleanups.push(() => daemon.shutdown());
    seedTwoMemberTeam(daemon);

    expect(daemon.getSnapshot().mentionSuggestionsHasKey).toBe(false);
    expect(
      await daemon.suggestMention({
        teamId: TEAM.id,
        draft: "Can you double-check the payment retry metrics?",
      }),
    ).toBeNull();
    expect(fetchCalls).toBe(0);
  });

  it("isolated empty-env daemon: empty shell sends 0 provideEnv calls; TYPESAFE_API_KEY local socket handoff works strictly in memory with zero canary on disk/snapshot/analytics/logs", async () => {
    const CANARY = "sk-canary-typesafe-9842-never-on-disk";
    const hq2Home = makeTempDir("hq2-jev-ts-");
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        analytics: { enabled: true },
        mentionSuggestions: { enabled: true, scope: "all_and_peers" },
      }),
    );
    let fetchCalls = 0;
    let seenAuth = "";
    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async (_url, init) => {
        fetchCalls += 1;
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return makeJevResponse("Agent-B", 0.95);
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());
    if (process.platform !== "win32") {
      expect(statSync(daemon.socketPath).mode & 0o777).toBe(0o600);
    }
    seedTwoMemberTeam(daemon);

    const client = new Hq2Client({ hq2Home, autoStart: false, autoReconnect: false });
    await client.connect();
    cleanups.push(() => client.close());

    const liveSnapshots: DaemonSnapshot[] = [];
    const unsub = client.onEvent((evt: DaemonEvent) => {
      if (evt.type === "snapshot") liveSnapshots.push(evt.snapshot);
    });
    cleanups.push(unsub);

    // 1. Daemon started with empty env -> mentionSuggestionsHasKey === false & 0 HTTP calls
    const snapBefore = await client.snapshot();
    expect(snapBefore.mentionSuggestionsHasKey).toBe(false);
    expect(
      await client.call("composer.suggestMention", {
        teamId: TEAM.id,
        draft: "Can you double-check the payment retry metrics?",
      }),
    ).toBeNull();
    expect(fetchCalls).toBe(0);

    // 2. Empty-shell client connect -> makes 0 daemon.provideEnv calls and leaves hasKey false
    const callSpy = vi.spyOn(client, "call");
    expect(await forwardJevEnvToDaemon(client, {})).toBe(false);
    expect(await forwardJevEnvToDaemon(client, { PATH: "/usr/bin", OPENAI_API_KEY: "sk-other" })).toBe(
      false,
    );
    expect(callSpy).not.toHaveBeenCalled();
    expect((await client.snapshot()).mentionSuggestionsHasKey).toBe(false);

    // 3. Non-allow-listed keys passed directly to daemon.provideEnv are ignored
    const rejected = await client.call<{ accepted: boolean; mentionSuggestionsHasKey: boolean }>(
      "daemon.provideEnv",
      {
        env: {
          PATH: "/evil/bin",
          OPENAI_API_KEY: "sk-nope",
          TYPESAFE_API_KEY: "   ",
        },
      },
    );
    expect(rejected).toEqual({ accepted: false, mentionSuggestionsHasKey: false });
    expect(liveSnapshots).toHaveLength(0);

    // 4. Local socket handoff with dummy canary key via TYPESAFE_API_KEY
    const accepted = await forwardJevEnvToDaemon(client, {
      TYPESAFE_API_KEY: CANARY,
      UNRELATED_SECRET: "should-never-be-sent",
    });
    expect(accepted).toBe(true);

    // Wait briefly for broadcast snapshot event over the local Unix socket
    await new Promise((r) => setTimeout(r, 30));
    expect(liveSnapshots.some((s) => s.mentionSuggestionsHasKey === true)).toBe(true);

    const snapAfter = await client.snapshot();
    expect(snapAfter.mentionSuggestionsHasKey).toBe(true);
    expect(JSON.stringify(snapAfter)).not.toContain(CANARY);

    // suggestMention succeeds with mock HTTP using the in-memory canary key
    const res = await client.call<{ targetName: string; insertText: string } | null>(
      "composer.suggestMention",
      {
        teamId: TEAM.id,
        draft: "Can you double-check the payment retry metrics?",
      },
    );
    expect(fetchCalls).toBe(1);
    expect(seenAuth).toBe(`Bearer ${CANARY}`);
    expect(res?.targetName).toBe("trane");

    // Persist config & state + record analytics to ensure zero leakage across every file on disk
    await daemon.updateConfig({ mentionSuggestions: { enabled: true, scope: "all_and_peers" } });
    recordAnalyticsEvent(
      {
        type: "mention_hint_shown",
        src: "tui",
        ui: "redesign",
        targetKind: "peer",
        confidenceBucket: "0.95+",
        latencyMs: 85,
      },
      { hq2Home, configEnabled: true },
    );

    // Canary MUST be absent from config.json, state.json, DaemonSnapshot JSON, analytics, and logs!
    expect(JSON.stringify(daemon.getSnapshot())).not.toContain(CANARY);
    expect(JSON.stringify(liveSnapshots)).not.toContain(CANARY);
    const allDiskContent = collectAllFilesText(hq2Home);
    expect(allDiskContent).not.toContain(CANARY);
    expect(allDiskContent).not.toContain("should-never-be-sent");
  });

  it("local socket handoff via JEV_API_KEY alias works strictly in memory with zero canary on disk/snapshot/analytics/logs", async () => {
    const CANARY_ALIAS = "sk-canary-jev-alias-7731-never-on-disk";
    const hq2Home = makeTempDir("hq2-jev-al-");
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        analytics: { enabled: true },
        mentionSuggestions: { enabled: true, scope: "all_and_peers" },
      }),
    );
    let seenAuth = "";
    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async (_url, init) => {
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return makeJevResponse("Agent-B", 0.94);
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());
    if (process.platform !== "win32") {
      expect(statSync(daemon.socketPath).mode & 0o777).toBe(0o600);
    }
    seedTwoMemberTeam(daemon);

    const client = new Hq2Client({ hq2Home, autoStart: false, autoReconnect: false });
    await client.connect();
    cleanups.push(() => client.close());

    expect((await client.snapshot()).mentionSuggestionsHasKey).toBe(false);

    const accepted = await forwardJevEnvToDaemon(client, { JEV_API_KEY: CANARY_ALIAS });
    expect(accepted).toBe(true);

    const snap = await client.snapshot();
    expect(snap.mentionSuggestionsHasKey).toBe(true);
    expect(JSON.stringify(snap)).not.toContain(CANARY_ALIAS);

    const res = await client.call<{ targetName: string } | null>("composer.suggestMention", {
      teamId: TEAM.id,
      draft: "Can you inspect the staging webhook timeout?",
    });
    expect(seenAuth).toBe(`Bearer ${CANARY_ALIAS}`);
    expect(res?.targetName).toBe("trane");

    await daemon.updateConfig({ mentionSuggestions: { enabled: true, scope: "all_and_peers" } });
    recordAnalyticsEvent(
      {
        type: "mention_hint_accepted",
        src: "tui",
        ui: "redesign",
        targetKind: "peer",
        confidenceBucket: "0.90-0.94",
        latencyMs: 90,
      },
      { hq2Home, configEnabled: true },
    );

    const allDiskContent = collectAllFilesText(hq2Home);
    expect(allDiskContent).not.toContain(CANARY_ALIAS);
  });

  it("daemon process.env key always wins and is never overwritten by daemon.provideEnv", async () => {
    const DAEMON_KEY = "sk-daemon-env-owner-key-111";
    const CLIENT_KEY = "sk-client-forwarded-key-222";
    const hq2Home = makeTempDir("hq2-jev-win-");
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        mentionSuggestions: { enabled: true, scope: "all_and_peers" },
      }),
    );
    let seenAuth = "";
    const daemon = new Hq2Daemon({
      hq2Home,
      env: { JEV_API_KEY: DAEMON_KEY },
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async (_url, init) => {
        seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        return makeJevResponse("Agent-B", 0.96);
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());
    if (process.platform !== "win32") {
      expect(statSync(daemon.socketPath).mode & 0o777).toBe(0o600);
    }
    seedTwoMemberTeam(daemon);

    const client = new Hq2Client({ hq2Home, autoStart: false, autoReconnect: false });
    await client.connect();
    cleanups.push(() => client.close());

    const provideRes = await client.call<{ accepted: boolean; mentionSuggestionsHasKey: boolean }>(
      "daemon.provideEnv",
      { env: { TYPESAFE_API_KEY: CLIENT_KEY } },
    );
    expect(provideRes).toEqual({ accepted: false, mentionSuggestionsHasKey: true });

    const res = await client.call<{ targetName: string } | null>("composer.suggestMention", {
      teamId: TEAM.id,
      draft: "Can you verify the webhook retry implementation?",
    });
    expect(res?.targetName).toBe("trane");
    expect(seenAuth).toBe(`Bearer ${DAEMON_KEY}`);
    expect(seenAuth).not.toContain(CLIENT_KEY);
  });

  it("hq2 restart forwards caller-shell Jev key in memory after daemon is reachable (and skips when shell is empty)", async () => {
    const CANARY_RESTART = "sk-canary-restart-handoff-5519";
    const hq2Home = makeTempDir("hq2-jev-rst-");
    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());

    expect(daemon.getSnapshot().mentionSuggestionsHasKey).toBe(false);

    // Empty shell restart -> leaves hasKey false
    await handleDaemonRestart(["--force-restart"], {
      hq2Home,
      platform: "darwin",
      env: {},
      inspectSupervisor: async () => ({
        kind: "unmanaged",
        reason: "service_not_installed",
      }),
      readPid: () => ({ pid: null, alive: false, sandboxBlocked: false }),
      waitForUnmanagedReady: async () => process.pid,
    });
    expect(daemon.getSnapshot().mentionSuggestionsHasKey).toBe(false);

    // Shell with TYPESAFE_API_KEY -> forwards in memory over the local socket after restart
    await handleDaemonRestart(["--force-restart"], {
      hq2Home,
      platform: "darwin",
      env: { TYPESAFE_API_KEY: CANARY_RESTART },
      inspectSupervisor: async () => ({
        kind: "unmanaged",
        reason: "service_not_installed",
      }),
      readPid: () => ({ pid: null, alive: false, sandboxBlocked: false }),
      waitForUnmanagedReady: async () => process.pid,
    });
    expect(daemon.getSnapshot().mentionSuggestionsHasKey).toBe(true);
    expect(JSON.stringify(daemon.getSnapshot())).not.toContain(CANARY_RESTART);
    expect(collectAllFilesText(hq2Home)).not.toContain(CANARY_RESTART);
  });

  it("strips legacy jev.apiKey from config.json on normal Settings/config save while preserving other settings and mode 0600 (loadHq2Config stays read-only)", async () => {
    const hq2Home = makeTempDir("hq2-jev-strip-");
    const configPath = join(hq2Home, "config.json");
    const legacyRaw = JSON.stringify(
      {
        jev: { apiKey: "legacy-canary" },
        mentionSuggestions: { enabled: true },
        analytics: { enabled: true },
      },
      null,
      2,
    );
    writeFileSync(configPath, `${legacyRaw}\n`, { mode: 0o644 });

    // loadHq2Config() MUST remain strictly read-only (never rewrites files on startup)
    const loaded = loadHq2Config({ hq2Home });
    expect(loaded.mentionSuggestions).toEqual({ enabled: true });
    expect(loaded.analytics).toEqual({ enabled: true });
    expect(readFileSync(configPath, "utf8")).toContain("legacy-canary");

    // Normal daemon.updateConfig (Settings save) strips legacy jev.apiKey & empty jev, preserves others, tightens to 0600, and warns once
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warnSpy.mockRestore());

    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());

    await daemon.updateConfig({ mentionSuggestions: { enabled: true, scope: "all_only" } });

    const afterUpdateRaw = readFileSync(configPath, "utf8");
    expect(afterUpdateRaw).not.toContain("legacy-canary");
    expect(afterUpdateRaw).not.toContain("apiKey");
    const afterUpdate = JSON.parse(afterUpdateRaw);
    expect(afterUpdate.jev).toBeUndefined();
    expect(afterUpdate.mentionSuggestions).toEqual({ enabled: true, scope: "all_only" });
    expect(afterUpdate.analytics).toEqual({ enabled: true });
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    // Direct saveGlobalHq2Config() also strips legacy jev.apiKey without mutating caller input (and does NOT warn a second time)
    const callerObj = {
      jev: { apiKey: "legacy-canary-direct" },
      mentionSuggestions: { enabled: true },
      analytics: { enabled: true },
    } as Record<string, unknown>;
    saveGlobalHq2Config(callerObj as import("../src/shared/protocol.js").Hq2Config, hq2Home);
    const afterDirectRaw = readFileSync(configPath, "utf8");
    expect(afterDirectRaw).not.toContain("legacy-canary-direct");
    expect(afterDirectRaw).not.toContain("apiKey");
    const afterDirect = JSON.parse(afterDirectRaw);
    expect(afterDirect.jev).toBeUndefined();
    expect(afterDirect.mentionSuggestions).toEqual({ enabled: true });
    expect(afterDirect.analytics).toEqual({ enabled: true });
    expect((callerObj.jev as Record<string, unknown>).apiKey).toBe("legacy-canary-direct");
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const legacyStripWarnings = warnSpy.mock.calls
      .map((args) => args.map(String).join(" "))
      .filter((msg) => msg.includes("jev.apiKey"));
    expect(legacyStripWarnings).toHaveLength(1);
    expect(legacyStripWarnings[0]).toContain("TYPESAFE_API_KEY");
    expect(legacyStripWarnings[0]).toContain("JEV_API_KEY");
    expect(legacyStripWarnings[0]).not.toContain("legacy-canary");
    expect(legacyStripWarnings[0]).not.toContain("legacy-canary-direct");
  });

  it("refuses daemon.provideEnv on custom HQ2_SOCKET with 0755 permissions or symlink socket while snapshot still succeeds", async () => {
    const CANARY = "sk-canary-socket-guard-755";
    const hq2Home = makeTempDir("hq2-jev-sock-");
    const daemon = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown());

    // 1. Custom HQ2_SOCKET with 0755 permissions -> 0 daemon.provideEnv calls, snapshot succeeds
    const realSocket = daemon.socketPath;
    chmodSync(realSocket, 0o755);
    process.env.HQ2_SOCKET = realSocket;

    const client755 = new Hq2Client({ autoStart: false, autoReconnect: false });
    expect(client755.socketPath).toBe(realSocket);
    await client755.connect();
    cleanups.push(() => client755.close());

    const spy755 = vi.spyOn(client755, "call");
    expect(await forwardJevEnvToDaemon(client755, { TYPESAFE_API_KEY: CANARY })).toBe(false);
    expect(spy755.mock.calls.filter(([m]) => m === "daemon.provideEnv")).toHaveLength(0);
    // Normal connection / snapshot still succeeds completely unaffected
    const snap755 = await client755.snapshot();
    expect(snap755.mentionSuggestionsHasKey).toBe(false);

    // 2. Restore 0600 on real socket, point custom HQ2_SOCKET to a symlink -> 0 daemon.provideEnv calls, snapshot succeeds
    chmodSync(realSocket, 0o600);
    const symlinkPath = join(hq2Home, "link.sock");
    symlinkSync(realSocket, symlinkPath);
    process.env.HQ2_SOCKET = symlinkPath;

    const clientLink = new Hq2Client({ autoStart: false, autoReconnect: false });
    expect(clientLink.socketPath).toBe(symlinkPath);
    await clientLink.connect();
    cleanups.push(() => clientLink.close());

    const spyLink = vi.spyOn(clientLink, "call");
    expect(await forwardJevEnvToDaemon(clientLink, { TYPESAFE_API_KEY: CANARY })).toBe(false);
    expect(spyLink.mock.calls.filter(([m]) => m === "daemon.provideEnv")).toHaveLength(0);
    const snapLink = await clientLink.snapshot();
    expect(snapLink.mentionSuggestionsHasKey).toBe(false);

    // 3. UID mismatch on 0600 real socket -> 0 daemon.provideEnv calls
    if (typeof process.getuid === "function") {
      const clientUid = new Hq2Client({ hq2Home, autoStart: false, autoReconnect: false });
      await clientUid.connect();
      cleanups.push(() => clientUid.close());
      const spyUid = vi.spyOn(clientUid, "call");
      expect(
        await forwardJevEnvToDaemon(
          clientUid,
          { TYPESAFE_API_KEY: CANARY },
          { getuid: () => process.getuid!() + 1 },
        ),
      ).toBe(false);
      expect(spyUid.mock.calls.filter(([m]) => m === "daemon.provideEnv")).toHaveLength(0);
    }
  });

  it("skips daemon.provideEnv on older daemon omitting mentionSuggestionsHasKey (undefined) and on daemon already reporting true", async () => {
    const CANARY = "sk-canary-cap-guard-991";

    // 1. Older daemon whose snapshot omits mentionSuggestionsHasKey (undefined) -> 0 daemon.provideEnv calls
    const legacyDir = makeTempDir("hq2-jev-old-");
    const legacySock = join(legacyDir, "hq2d.sock");
    const receivedMethods: string[] = [];
    const legacyServer = createServer((sock) => {
      const peer = new NdjsonRpcPeer(sock, sock, {
        role: "server",
        onRequest: (method) => {
          receivedMethods.push(method);
          if (method === "snapshot") {
            return {
              daemonPid: process.pid,
              hostAlias: "local",
              sessions: [],
              teams: [],
              hosts: [],
              harnesses: [],
              boardConfigured: false,
              pluginViews: [],
              plugins: [],
              // Note: mentionSuggestionsHasKey intentionally omitted (undefined)
            };
          }
          throw new Error(`Unknown RPC method: ${method}`);
        },
      });
      peer.sendHandshake({
        version: "0.0.1-legacy",
        protocolVersion: 1,
        pid: process.pid,
        platform: process.platform,
        hostAlias: "local",
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      legacyServer.once("error", rejectListen);
      legacyServer.listen(legacySock, () => {
        chmodSync(legacySock, 0o600);
        resolveListen();
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          legacyServer.close(() => resolveClose());
        }),
    );

    const legacyClient = new Hq2Client({
      hq2Home: legacyDir,
      autoStart: false,
      autoReconnect: false,
    });
    await legacyClient.connect();
    cleanups.push(() => legacyClient.close());

    expect(await forwardJevEnvToDaemon(legacyClient, { TYPESAFE_API_KEY: CANARY })).toBe(false);
    expect(receivedMethods).toEqual(["snapshot"]);
    expect(receivedMethods).not.toContain("daemon.provideEnv");
    // Normal connection continues unaffected
    const legacySnap = await legacyClient.snapshot();
    expect(legacySnap.mentionSuggestionsHasKey).toBeUndefined();

    // 2. 852f839-shaped mock daemon returning mentionSuggestionsHasKey: false WITHOUT supportsProvideEnv -> 0 daemon.provideEnv calls
    const prevBuildDir = makeTempDir("hq2-jev-852-");
    const prevBuildSock = join(prevBuildDir, "hq2d.sock");
    const prevBuildMethods: string[] = [];
    const prevBuildServer = createServer((sock) => {
      const peer = new NdjsonRpcPeer(sock, sock, {
        role: "server",
        onRequest: (method) => {
          prevBuildMethods.push(method);
          if (method === "snapshot") {
            return {
              daemonPid: process.pid,
              hostAlias: "local",
              sessions: [],
              teams: [],
              hosts: [],
              harnesses: [],
              boardConfigured: false,
              pluginViews: [],
              plugins: [],
              mentionSuggestionsHasKey: false,
              // Note: supportsProvideEnv intentionally omitted (852f839-shaped daemon)
            };
          }
          throw new Error(`Unknown RPC method: ${method}`);
        },
      });
      peer.sendHandshake({
        version: "0.1.0-852f839",
        protocolVersion: 1,
        pid: process.pid,
        platform: process.platform,
        hostAlias: "local",
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      prevBuildServer.once("error", rejectListen);
      prevBuildServer.listen(prevBuildSock, () => {
        chmodSync(prevBuildSock, 0o600);
        resolveListen();
      });
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          prevBuildServer.close(() => resolveClose());
        }),
    );

    const prevBuildClient = new Hq2Client({
      hq2Home: prevBuildDir,
      autoStart: false,
      autoReconnect: false,
    });
    await prevBuildClient.connect();
    cleanups.push(() => prevBuildClient.close());

    expect(await forwardJevEnvToDaemon(prevBuildClient, { TYPESAFE_API_KEY: CANARY })).toBe(false);
    expect(prevBuildMethods).toEqual(["snapshot"]);
    expect(prevBuildMethods).not.toContain("daemon.provideEnv");
    const prevBuildSnap = await prevBuildClient.snapshot();
    expect(prevBuildSnap.mentionSuggestionsHasKey).toBe(false);
    expect(prevBuildSnap.supportsProvideEnv).toBeUndefined();

    // 3. Daemon already reporting supportsProvideEnv: true and mentionSuggestionsHasKey: true -> 0 daemon.provideEnv calls
    const keyedHome = makeTempDir("hq2-jev-has-");
    const keyedDaemon = new Hq2Daemon({
      hq2Home: keyedHome,
      env: { TYPESAFE_API_KEY: "sk-existing-daemon-key" },
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await keyedDaemon.start();
    cleanups.push(() => keyedDaemon.shutdown());

    const keyedClient = new Hq2Client({
      hq2Home: keyedHome,
      autoStart: false,
      autoReconnect: false,
    });
    await keyedClient.connect();
    cleanups.push(() => keyedClient.close());

    const keyedSpy = vi.spyOn(keyedClient, "call");
    expect(await forwardJevEnvToDaemon(keyedClient, { TYPESAFE_API_KEY: CANARY })).toBe(false);
    expect(keyedSpy.mock.calls.filter(([m]) => m === "daemon.provideEnv")).toHaveLength(0);
    expect((await keyedClient.snapshot()).mentionSuggestionsHasKey).toBe(true);
  });

  it("live reconnect to a freshly restarted keyless daemon over a 0600 user-owned socket runs guarded handoff and flips mentionSuggestionsHasKey to true", async () => {
    const CANARY_RECONN = "sk-canary-live-reconnect-4421";
    const hq2Home = makeTempDir("hq2-jev-rcn-");

    const daemon1 = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon1.start();

    const connectedEvents: Array<{ isReconnect: boolean; socketPath: string; accepted: boolean }> = [];
    const client = new Hq2Client({
      hq2Home,
      autoStart: false,
      autoReconnect: true,
      reconnectIntervalMs: 30,
      onConnected: async (peer, { isReconnect, socketPath }) => {
        const accepted = await forwardJevEnvToDaemon(
          peer,
          { TYPESAFE_API_KEY: CANARY_RECONN },
          { socketPath },
        );
        connectedEvents.push({ isReconnect, socketPath, accepted });
      },
    });
    await client.connect();
    cleanups.push(() => client.close());

    const snapshots: DaemonSnapshot[] = [];
    const unsub = client.onEvent((evt: DaemonEvent) => {
      if (evt.type === "snapshot") snapshots.push(evt.snapshot);
    });
    cleanups.push(unsub);

    // First connect succeeded over 0600 socket and flipped daemon1 to hasKey: true
    expect(connectedEvents).toHaveLength(1);
    expect(connectedEvents[0]?.isReconnect).toBe(false);
    expect(connectedEvents[0]?.accepted).toBe(true);
    expect(daemon1.getSnapshot().mentionSuggestionsHasKey).toBe(true);

    // Shut down daemon1 and start a fresh keyless daemon2 on the same hq2Home
    await daemon1.shutdown();
    const daemon2 = new Hq2Daemon({
      hq2Home,
      env: {},
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon2.start();
    cleanups.push(() => daemon2.shutdown());
    expect(daemon2.getSnapshot().mentionSuggestionsHasKey).toBe(false);

    // Wait for auto-reconnect + guarded onConnected handoff + fresh snapshot broadcast
    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      (!connectedEvents.some((e) => e.isReconnect && e.accepted) ||
        !daemon2.getSnapshot().mentionSuggestionsHasKey ||
        !snapshots.some((s) => s.mentionSuggestionsHasKey === true))
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(connectedEvents.some((e) => e.isReconnect && e.accepted)).toBe(true);
    expect(daemon2.getSnapshot().mentionSuggestionsHasKey).toBe(true);
    expect(snapshots.some((s) => s.mentionSuggestionsHasKey === true)).toBe(true);
    expect(JSON.stringify(daemon2.getSnapshot())).not.toContain(CANARY_RECONN);
    expect(collectAllFilesText(hq2Home)).not.toContain(CANARY_RECONN);
  });

  it("exposes mentionSuggestions defaults & hasKey on DaemonSnapshot without leaking the API key and persists via config.update", async () => {
    const hq2Home = makeTempDir("hq2-ms-daemon-");
    process.env.TYPESAFE_API_KEY = "sk-typesafe-super-secret-value-12345";
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());

    const snap0 = daemon.getSnapshot();
    expect(snap0.mentionSuggestionsEnabled).toBe(false);
    expect(snap0.mentionSuggestionsThreshold).toBe(0.9);
    expect(snap0.mentionSuggestionsScope).toBe("all_and_peers");
    expect(snap0.mentionSuggestionsHasKey).toBe(true);
    expect(JSON.stringify(snap0)).not.toContain("sk-typesafe-super-secret-value-12345");

    const snap1 = await daemon.updateConfig({
      mentionSuggestions: { enabled: true, scope: "all_only", threshold: 0.94 },
    });
    expect(snap1.mentionSuggestionsEnabled).toBe(true);
    expect(snap1.mentionSuggestionsScope).toBe("all_only");
    expect(snap1.mentionSuggestionsThreshold).toBe(0.94);

    const saved = JSON.parse(readFileSync(join(hq2Home, "config.json"), "utf8"));
    expect(saved.mentionSuggestions).toEqual({
      enabled: true,
      scope: "all_only",
      threshold: 0.94,
    });
  });

  it("writes global ~/.hq2/config.json with mode 0o600 and preserves 0o600 across subsequent Settings/config saves", async () => {
    const hq2Home = makeTempDir("hq2-ms-mode600-");
    const configPath = join(hq2Home, "config.json");
    saveGlobalHq2Config({ analytics: { enabled: true } }, hq2Home);
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());

    await daemon.updateConfig({ mentionSuggestions: { enabled: true, scope: "all_and_peers" } });
    if (process.platform !== "win32") {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    expect(saved.analytics).toEqual({ enabled: true });
    expect(saved.mentionSuggestions).toEqual({ enabled: true, scope: "all_and_peers" });
  });

  it("handles composer.suggestMention end-to-end on Hq2Daemon and excludes open decision threads", async () => {
    const hq2Home = makeTempDir("hq2-ms-rpc-");
    process.env.TYPESAFE_API_KEY = "sk-daemon-rpc-test-key";
    let fetchCalls = 0;
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async () => {
        fetchCalls += 1;
        return makeJevResponse("Agent-B", 0.95);
      },
    });
    cleanups.push(() => daemon.shutdown());

    // Seed team + 2 active members via state
    const internalState = (daemon as unknown as { state: { teams: Team[]; sessions: AgentSession[] } }).state;
    internalState.teams.push(TEAM);
    const s1 = makeSession({ id: "s-d1", name: "miles", boardProfile: "hq2-payments-miles" });
    const s2 = makeSession({
      id: "s-d2",
      name: "trane",
      boardProfile: "hq2-payments-trane",
      createdAt: "2026-12-01T00:00:02.000Z",
    });
    internalState.sessions.push(s1, s2);
    daemon.workspaceStore.setPointPerson(`team:${TEAM.id}`, s1.id);

    // Disabled by default -> returns null without calling fetch
    expect(
      await daemon.suggestMention({
        teamId: TEAM.id,
        draft: "Please audit the checkout webhook retry logic",
      }),
    ).toBeNull();
    expect(fetchCalls).toBe(0);

    // Enable via updateConfig -> returns peer suggestion for Agent-B (trane)
    await daemon.updateConfig({
      mentionSuggestions: { enabled: true, scope: "all_and_peers", threshold: 0.9 },
    });
    const result = await daemon.suggestMention({
      teamId: TEAM.id,
      draft: "Please audit the checkout webhook retry logic",
    });
    expect(fetchCalls).toBe(1);
    expect(result).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.95,
      }),
    );

    // Open decision thread -> suppressed without calling fetch
    const decMsg = daemon.workspaceStore.appendLocalMessage(`team:${TEAM.id}`, {
      channel: TEAM.boardChannel,
      text: "Approve deploy?",
      labels: { request: "decision" },
      by: { profile: "hq2-payments-trane", name: "trane" },
    });
    const decResult = await daemon.suggestMention({
      teamId: TEAM.id,
      threadId: decMsg.id,
      draft: "Yes go ahead and deploy it right now",
    });
    expect(decResult).toBeNull();
    expect(fetchCalls).toBe(1);
  });

  it("uses cachedMessages + threadListCache on Board threads to return in <150ms despite a 2s-delayed BoardRouter fetch while triggering deduplicated background refresh", async () => {
    const hq2Home = makeTempDir("hq2-ms-latency-");
    process.env.TYPESAFE_API_KEY = "sk-daemon-latency-test-key";

    const pendingReleases: Array<() => void> = [];
    const cliCalls: string[][] = [];
    const slowRunner = vi.fn(async (_cmd: string, args: string[]) => {
      cliCalls.push([...args]);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
        pendingReleases.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      return { stdout: JSON.stringify({ messages: [] }), stderr: "" };
    });
    cleanups.push(() => {
      for (const release of pendingReleases.splice(0)) release();
    });

    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "main" },
      runner: slowRunner,
      useDirectHttp: false,
    });

    const nowMs = Date.now();
    const rootCreatedAt = new Date(nowMs - 4 * 60_000).toISOString();
    const replyCreatedAt = new Date(nowMs - 2 * 60_000).toISOString();
    const cachedMsgs: BoardMessage[] = [
      {
        id: "th-cached-1",
        channel: TEAM.boardChannel,
        text: "Investigating payment webhook retry backoff spikes in checkout.",
        createdAt: rootCreatedAt,
        by: { profile: "hq2-payments-trane", name: "trane" },
      },
      {
        id: "th-cached-1_1",
        channel: TEAM.boardChannel,
        threadId: "th-cached-1",
        parentId: "th-cached-1",
        text: "I reproduced the 502 retry storm and have a patch ready.",
        createdAt: replyCreatedAt,
        by: { profile: "hq2-payments-trane", name: "trane" },
      },
      {
        id: "th-cached-dec",
        channel: TEAM.boardChannel,
        text: "Approve production deploy?",
        createdAt: rootCreatedAt,
        labels: { request: "decision" },
        by: { profile: "hq2-payments-trane", name: "trane" },
      },
    ];

    // Seed BoardRouter's in-memory caches (simulating prior pollOnce + expired threadListCache >30s old)
    const internalRouter = boardRouter as unknown as {
      mergeCachedMessages(msgs: BoardMessage[]): void;
      threadListCache: Map<string, { at: number; result: BoardThreadSummary[] }>;
    };
    internalRouter.mergeCachedMessages(cachedMsgs);
    internalRouter.threadListCache.set(`${TEAM.boardChannel}|25`, {
      at: nowMs - 45_000, // stale (> 30s) so background refresh triggers, but still served immediately!
      result: [
        {
          id: "th-cached-1",
          channel: TEAM.boardChannel,
          title: "Payment webhook retry backoff spikes",
          preview: "I reproduced the 502 retry storm and have a patch ready.",
          authorLabel: "@hq2-payments-trane",
          authorBy: { profile: "hq2-payments-trane", name: "trane" },
          isHuman: false,
          labels: {},
          replyCount: 1,
          createdAt: rootCreatedAt,
          updatedAt: replyCreatedAt,
        },
      ],
    });

    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        board: { scope: "acme", name: "main" },
        mentionSuggestions: { enabled: true, scope: "all_and_peers", threshold: 0.9 },
      }),
    );

    const seenRequestBodies: Array<Record<string, unknown>> = [];
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async (_url, init) => {
        seenRequestBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            model: JEV_MODEL,
            answers: {
              target: {
                type: "choice",
                choice: "B",
                confidence: 0.76,
                probabilities: { B: 0.95, A: 0.03, ALL: 0.02 },
              },
            },
          }),
        });
      },
    });
    cleanups.push(() => daemon.shutdown());
    seedTwoMemberTeam(daemon);

    const t0 = performance.now();
    const res = await daemon.suggestMention({
      teamId: TEAM.id,
      threadId: "th-cached-1",
      draft: "Can you open the PR for that retry storm patch now?",
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(150);
    expect(res).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.95,
      }),
    );

    // Verify cached history + recent thread summary were actually passed to Jev
    const sentState = seenRequestBodies[0]?.state as Record<string, unknown>;
    expect(sentState.message_kind).toBe("in_thread_followup");
    expect(String(sentState.thread_root)).toContain("webhook retry backoff");
    expect(JSON.stringify(sentState.thread_history_before_message)).toContain("502 retry storm");
    expect(
      String((sentState.active_teammates as Record<string, string>)["Agent-B"]),
    ).toContain("Payment webhook retry backoff spikes");

    // Verify background refreshes were triggered for both readThread and listThreads
    const threadReadCallsBefore = cliCalls.filter(
      (args) => args[0] === "board" && args[1] === "read" && args[2] === "th-cached-1",
    ).length;
    const listCallsBefore = cliCalls.filter(
      (args) => args[0] === "board" && args[1] === "read" && args[2] === TEAM.boardChannel,
    ).length;
    expect(threadReadCallsBefore).toBe(1);
    expect(listCallsBefore).toBe(1);

    // Second immediate call must also be <150ms and deduplicate in-flight background refreshes
    const t1 = performance.now();
    const res2 = await daemon.suggestMention({
      teamId: TEAM.id,
      threadId: "th-cached-1",
      draft: "Can you open the PR for that retry storm patch right away?",
    });
    expect(performance.now() - t1).toBeLessThan(150);
    expect(res2?.targetName).toBe("trane");
    expect(
      cliCalls.filter(
        (args) => args[0] === "board" && args[1] === "read" && args[2] === "th-cached-1",
      ).length,
    ).toBe(1);
    expect(
      cliCalls.filter(
        (args) => args[0] === "board" && args[1] === "read" && args[2] === TEAM.boardChannel,
      ).length,
    ).toBe(1);

    // Cached open decision thread is still suppressed in <150ms without waiting on CLI
    const t2 = performance.now();
    const decRes = await daemon.suggestMention({
      teamId: TEAM.id,
      threadId: "th-cached-dec",
      draft: "Yes please go ahead and deploy to production now",
    });
    expect(performance.now() - t2).toBeLessThan(150);
    expect(decRes).toBeNull();
  });

  it("fails closed with 0 Jev calls on cold-cache miss for an existing threadId, while a brand-new thread without threadId still calls Jev", async () => {
    const hq2Home = makeTempDir("hq2-ms-cold-");
    process.env.TYPESAFE_API_KEY = "sk-daemon-cold-test-key";

    const pendingReleases: Array<() => void> = [];
    const cliCalls: string[][] = [];
    const slowRunner = vi.fn(async (_cmd: string, args: string[]) => {
      cliCalls.push([...args]);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
        pendingReleases.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      return { stdout: JSON.stringify({ messages: [] }), stderr: "" };
    });
    cleanups.push(() => {
      for (const release of pendingReleases.splice(0)) release();
    });

    const boardRouter = new BoardRouter({
      boardConfig: { scope: "acme", name: "main" },
      runner: slowRunner,
      useDirectHttp: false,
    });

    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({
        board: { scope: "acme", name: "main" },
        mentionSuggestions: { enabled: true, scope: "all_and_peers", threshold: 0.9 },
      }),
    );

    let jevCalls = 0;
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      mentionSuggestFetch: async () => {
        jevCalls += 1;
        return makeJevResponse("B", 0.96);
      },
    });
    cleanups.push(() => daemon.shutdown());
    seedTwoMemberTeam(daemon);

    // (a) Cold existing threadId whose fetch misses the 350ms bounded wait -> returns null with 0 Jev calls
    const coldRes = await daemon.suggestMention({
      teamId: TEAM.id,
      threadId: "th-cold-unread-999",
      draft: "Can you double-check the payment retry backoff patch?",
    });
    expect(coldRes).toBeNull();
    expect(jevCalls).toBe(0);
    // Background refresh was still kicked off to warm cache for subsequent requests
    expect(
      cliCalls.some(
        (args) => args[0] === "board" && args[1] === "read" && args[2] === "th-cold-unread-999",
      ),
    ).toBe(true);

    // (b) Genuinely new thread (no threadId) -> still calls Jev and returns hint
    const newThreadRes = await daemon.suggestMention({
      teamId: TEAM.id,
      draft: "Can you double-check the payment retry backoff patch?",
    });
    expect(jevCalls).toBe(1);
    expect(newThreadRes).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.96,
      }),
    );
  });
});

describe("Hybrid History Window & Smart Trimming", () => {
  it("compacts fenced code blocks >260 chars to [code] and markdown tables to [table]", () => {
    const longCode = "```ts\n" + "const x = 1;\n".repeat(30) + "```";
    const shortCode = "```ts\nconst ok = true;\n```";
    const table = [
      "| Service | Latency | Status |",
      "| --- | --- | --- |",
      "| auth | 12ms | ok |",
      "| billing | 48ms | slow |",
    ].join("\n");
    const raw = `Intro line\n\n${longCode}\n\n${shortCode}\n\n${table}\n\nOutro line`;
    const compacted = compactMarkdownForHistory(raw);
    expect(compacted).toContain("[code]");
    expect(compacted).toContain(shortCode);
    expect(compacted).toContain("[table]");
    expect(compacted).not.toContain("const x = 1;");
    expect(compacted).not.toContain("| billing |");
  });

  it("smart-trims older turns to <=340 chars keeping head, routing lines, and tail", () => {
    const longTurn = [
      "Opening summary of the migration rollout plan with extra context words.",
      "Filler line 1 ".repeat(15),
      "Can @Agent-B review the checkout retry question before we assign approval?",
      "Filler line 2 ".repeat(15),
      "Final status line waiting for confirmation.",
    ].join("\n");
    const trimmed = smartTrimOlderTurn(longTurn);
    expect(trimmed.length).toBeLessThanOrEqual(HYBRID_OLDER_TURN_MAX_CHARS);
    expect(trimmed).toContain("Opening summary");
    expect(trimmed).toContain("@Agent-B");
    expect(trimmed).toContain("Final status line");
  });

  it("enforces root <=1200, last 12 full <=2200, up to 120 older smart-trimmed, strictly before now, formatted speaker+age turns, and 42,000 total budget", () => {
    const lead = makeSession({ id: "s1", name: "miles" });
    const peer = makeSession({ id: "s2", name: "trane", boardProfile: "hq2-payments-trane" });
    const seats = buildAliasedRoster([lead, peer], lead.id);
    const ctx = buildRedactionContext({
      activeSeats: seats,
      currentTeam: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
    });

    const baseMs = Date.parse("2026-12-10T12:00:00.000Z");
    const nowMs = baseMs + 200 * 60_000;
    const messages: BoardMessage[] = [
      {
        id: "m0",
        channel: TEAM.boardChannel,
        text: `ROOT_MARKER ${"A".repeat(2000)}`,
        createdAt: new Date(baseMs).toISOString(),
        by: { name: "alice" },
      },
    ];

    // Add 150 older/recent turns strictly before now (including human + system + agent speakers)
    for (let i = 1; i <= 150; i += 1) {
      const by =
        i === 149
          ? { profile: "hq2" }
          : i === 150
            ? { name: "alice" }
            : { profile: i % 2 === 0 ? "hq2-payments-trane" : "hq2-payments-miles" };
      messages.push({
        id: `m${i}`,
        channel: TEAM.boardChannel,
        threadId: "m0",
        text:
          i <= 138
            ? `OLD_TURN_${i} head\n${"x".repeat(400)}\nQuestion for @hq2/hq2-payments-trane review?\nTAIL_${i}`
            : `RECENT_TURN_${i} ${"B".repeat(2500)}`,
        createdAt: new Date(baseMs + i * 60_000).toISOString(),
        by,
      });
    }
    // Add a message at/after nowMs — must be strictly excluded
    messages.push({
      id: "m-future",
      channel: TEAM.boardChannel,
      threadId: "m0",
      text: "FUTURE_MESSAGE_SHOULD_NOT_APPEAR",
      createdAt: new Date(nowMs).toISOString(),
      by: { name: "alice" },
    });

    const history = buildHybridHistoryWindow(messages, ctx, nowMs);
    expect(history.messageKind).toBe("in_thread_followup");
    expect(history.totalChars).toBeLessThanOrEqual(HYBRID_TOTAL_HISTORY_BUDGET);
    expect(history.threadRoot.length).toBeLessThanOrEqual(HYBRID_ROOT_MAX_CHARS);
    expect(history.threadRoot).toContain("ROOT_MARKER");
    const joined = [history.threadRoot, ...history.historyTurns].join("\n");
    expect(joined).not.toContain("FUTURE_MESSAGE_SHOULD_NOT_APPEAR");

    // Last 12 turns (139..150) present in full (capped at 2200) with [Speaker, Xm ago] prefix
    for (let i = 139; i <= 150; i += 1) {
      const turn = history.historyTurns.find((t) => t.includes(`RECENT_TURN_${i} `));
      expect(turn).toBeDefined();
      expect(turn!.length).toBeLessThanOrEqual(HYBRID_FULL_TURN_MAX_CHARS + 32);
    }
    expect(history.historyTurns.some((t) => /^\[Agent-B, \d+m ago\] /.test(t))).toBe(true);
    expect(history.historyTurns.some((t) => /^\[System, 51m ago\] RECENT_TURN_149 /.test(t))).toBe(true);
    expect(history.historyTurns.some((t) => /^\[Operator, 50m ago\] RECENT_TURN_150 /.test(t))).toBe(true);

    // Older turns capped at <=120 (turns 1..18 dropped since 151 - 12 = 139, 139 - 120 = 19)
    expect(joined).not.toContain("OLD_TURN_1 ");
    expect(joined).not.toContain("OLD_TURN_18 ");
    // Smart-trimmed older turns retain aliased @Agent-B routing lines
    expect(joined).toContain("@Agent-B");

    // Empty thread -> new_thread_opening_post placeholder
    const empty = buildHybridHistoryWindow([], ctx, nowMs);
    expect(empty.messageKind).toBe("new_thread_opening_post");
    expect(empty.threadRoot).toBe(NEW_THREAD_ROOT_PLACEHOLDER);
    expect(empty.historyTurns).toEqual([]);
  });
});

describe("Dynamic Aliasing, Generic Redaction & Fail-Closed Guard", () => {
  it("aliases active non-stopped members to Agent-A..Z and scrubs all sensitive patterns & live identifiers", () => {
    const lead = makeSession({ id: "s1", name: "miles", boardProfile: "hq2-payments-miles" });
    const peer = makeSession({
      id: "s2",
      name: "trane",
      boardProfile: "hq2-payments-trane",
      createdAt: "2026-12-01T00:00:02.000Z",
    });
    const stopped = makeSession({
      id: "s3",
      name: "monk",
      boardProfile: "hq2-payments-monk",
      desiredState: "stopped",
      status: "stopped",
    });

    const seats = buildAliasedRoster([peer, lead, stopped], lead.id);
    expect(seats.map((s) => [s.alias, s.session.name, s.isDefaultLead])).toEqual([
      ["Agent-A", "miles", true],
      ["Agent-B", "trane", false],
    ]);

    const ctx = buildRedactionContext({
      activeSeats: seats,
      currentTeam: TEAM,
      allTeams: [TEAM, OTHER_TEAM],
      allSessions: [lead, peer, stopped],
      pairedHumanHandles: ["bob_ops"],
      pairedHumanActorIds: ["slack:user:U9999"],
      humanUsernames: ["alice_owner"],
      apiKey: "ts-live-key-987654",
    });

    const dirty = [
      "Team payments-core and infra-ops: ping @hq2/hq2-payments-trane and @hq2/unknown-bot and monk.",
      "Paired human bob_ops (alice_owner, slack:user:U9999) emailed dev@example.com from 10.20.30.40.",
      "Paths: /Users/alice/repo /home/bob/app ~/secrets/key /tmp/out.log /private/tmp/x.txt",
      "Secrets: sk-abc123456789 ghp_1234567890abcdef xoxb-111-222 Bearer tok_xyz AKIAIOSFODNN7EXAMPLE vcp_99887766",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "Msg ID msg_01ABCXYZ using claude-opus-4-6, codex-mini, gemini-2.5, antigravity, agy, gpt-5, sonnet, haiku.",
      "Leaked key: ts-live-key-987654",
    ].join("\n");

    const redacted = redactTextForJev(dirty, ctx);
    expect(redacted).toContain("@Agent-B");
    expect(assertCleanForJev(redacted, ctx)).toEqual({ clean: true });
    for (const forbidden of [
      "payments-core",
      "infra-ops",
      "miles",
      "trane",
      "monk",
      "bob_ops",
      "alice_owner",
      "dev@example.com",
      "10.20.30.40",
      "/Users/",
      "/home/",
      "~/",
      "/tmp/",
      "/private/tmp/",
      "sk-abc",
      "ghp_",
      "xoxb-",
      "Bearer",
      "AKIA",
      "PRIVATE KEY",
      "vcp_",
      "@hq2/",
      "msg_01ABCXYZ",
      "claude",
      "codex",
      "gemini",
      "antigravity",
      "agy",
      "gpt-5",
      "opus",
      "sonnet",
      "haiku",
      "ts-live-key-987654",
    ]) {
      expect(redacted.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it("assertCleanForJev fails closed if any sensitive pattern or live identifier leaks", () => {
    const lead = makeSession({ id: "s1", name: "miles" });
    const peer = makeSession({ id: "s2", name: "trane" });
    const seats = buildAliasedRoster([lead, peer], lead.id);
    const ctx = buildRedactionContext({
      activeSeats: seats,
      currentTeam: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      pairedHumanHandles: ["carol"],
      apiKey: "secret-key-xyz",
    });

    expect(assertCleanForJev("clean Agent-A text", ctx).clean).toBe(true);
    expect(assertCleanForJev("path /Users/bob/foo", ctx).clean).toBe(false);
    expect(assertCleanForJev("email a@b.co", ctx).clean).toBe(false);
    expect(assertCleanForJev("ip 192.168.1.5", ctx).clean).toBe(false);
    expect(assertCleanForJev("secret sk-1234567890", ctx).clean).toBe(false);
    expect(assertCleanForJev("mention @hq2/foo", ctx).clean).toBe(false);
    expect(assertCleanForJev("id msg_12345", ctx).clean).toBe(false);
    expect(assertCleanForJev("model claude-sonnet-4", ctx).clean).toBe(false);
    expect(assertCleanForJev("member trane leaked", ctx).clean).toBe(false);
    expect(assertCleanForJev("team payments-core leaked", ctx).clean).toBe(false);
    expect(assertCleanForJev("human carol leaked", ctx).clean).toBe(false);
    expect(assertCleanForJev("raw secret-key-xyz", ctx).clean).toBe(false);
  });
});

describe("suggestMentionWithJev Engine Filtering & Resilience", () => {
  const lead = makeSession({ id: "s1", name: "miles", role: "driver" });
  const peer = makeSession({
    id: "s2",
    name: "trane",
    boardProfile: "hq2-payments-trane",
    role: "reviewer",
    activeBoardThreadId: "th-auth",
    createdAt: "2026-12-01T00:00:02.000Z",
  });
  const helper = makeSession({
    id: "w1",
    name: "w-1",
    kind: "work",
    work: {
      workId: "w123",
      ownerSessionId: peer.id,
      ownerName: peer.name,
      title: "Fix Stripe webhook retries",
      brief: "Audit retry backoff in payments-core",
      worktreePath: "/Users/alice/.hq2/worktrees/w123",
      branch: "hq2-work/w123",
      baseRef: "main",
      state: "running",
      subagentsAllowed: true,
      passSeq: 1,
    },
  });
  const recentThreads: BoardThreadSummary[] = [
    {
      id: "th-auth",
      channel: TEAM.boardChannel,
      title: "Stripe webhook retry regression",
      preview: "Investigating 502 backoff",
      authorLabel: "hq2-payments-trane",
      isHuman: false,
      labels: {},
      replyCount: 3,
      createdAt: "2026-12-10T09:00:00.000Z",
      updatedAt: "2026-12-10T09:30:00.000Z",
    },
  ];

  it("maps Agent-B prediction back to real member, includes helpers & recent threads, and respects custom endpoint + JEV_API_KEY", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody = "";
    const fetchMock: MentionFetchLike = async (url, init) => {
      seenUrl = String(url);
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      seenBody = String(init?.body ?? "");
      return makeJevResponse("Agent-B", 0.94);
    };

    const res = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" },
      env: { JEV_API_KEY: "jev-test-key", HQ2_JEV_ENDPOINT: "https://stub.local/systemone" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer, helper],
      teamMembers: [lead, peer],
      teamHelpers: [helper],
      recentThreads,
      pointPersonId: lead.id,
      draft: "Can you check why the webhook retry backoff is still hitting 502s?",
      fetchImpl: fetchMock,
    });

    expect(seenUrl).toBe("https://stub.local/systemone");
    expect(seenAuth).toBe("Bearer jev-test-key");
    expect(seenBody).toContain(JEV_MODEL);
    expect(seenBody).toContain("Fix Stripe webhook retries");
    expect(seenBody).toContain("Stripe webhook retry regression");
    expect(seenBody).not.toContain("trane");
    expect(seenBody).not.toContain("miles");
    expect(seenBody).not.toContain("payments-core");

    // Verify exact tested Hybrid M1 structured JSON payload & zero lead-bias phrases
    const parsedReq = JSON.parse(seenBody) as {
      model: string;
      state: Record<string, unknown>;
      questions: {
        target: {
          type: string;
          instructions: string;
          criteria: Record<string, string>;
        };
      };
    };
    expect(parsedReq.model).toBe(JEV_MODEL);
    expect(parsedReq.state).toEqual({
      message_kind: "new_thread_opening_post",
      thread_root: NEW_THREAD_ROOT_PLACEHOLDER,
      thread_history_before_message: [NEW_THREAD_HISTORY_PLACEHOLDER],
      incoming_operator_message: "Can you check why the webhook retry backoff is still hitting 502s?",
      active_teammates: {
        "Agent-A": "Team consolidator / default point person",
        "Agent-B":
          "Active/recent helpers: Fix Stripe webhook retries (running). Recent threads driven: Stripe webhook retry regression",
      },
    });
    expect(parsedReq.questions.target.type).toBe("choice");
    expect(parsedReq.questions.target.instructions).toBe(
      "Predict who the operator intends to address in incoming_operator_message (explicit @mentions have been stripped). Pick a single teammate (A/B/C/...) if the message targets one teammate's recent turn, plan, helper, artifact, or domain ownership, OR pick ALL if the message asks the whole team to weigh in, debate, converge, or act together.",
    );
    expect(Object.keys(parsedReq.questions.target.criteria)).toEqual(["A", "B", "ALL"]);
    expect(parsedReq.questions.target.criteria.A).toContain("Address Agent-A directly");
    expect(parsedReq.questions.target.criteria.B).toContain("Address Agent-B directly");
    expect(parsedReq.questions.target.criteria.ALL).toContain("Address ALL teammates together");

    // Zero lead-bias phrasing anywhere in serialized payload
    expect(seenBody).not.toMatch(/routes to .* by default/i);
    expect(seenBody).not.toContain("choose the default lead seat");
    expect(seenBody).not.toContain("receives unmentioned messages automatically");

    expect(res).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.94,
        eligibleRosterKey: computeEligibleMentionRosterKey([lead, peer], lead.id),
      }),
    );
  });

  it("parseJevChoiceResponse prefers max(probabilities) over lower entry.confidence and falls back only when probabilities is absent", async () => {
    // 1. Direct unit check: probabilities[top] wins over lower entry.confidence
    expect(
      parseJevChoiceResponse({
        model: JEV_MODEL,
        answers: {
          target: {
            type: "choice",
            choice: "ALL",
            confidence: 0.78,
            probabilities: { ALL: 0.92, A: 0.08 },
          },
        },
      }),
    ).toEqual({ choice: "ALL", confidence: 0.92 });

    // Even if entry.choice disagrees or is missing, max(probabilities) wins
    expect(
      parseJevChoiceResponse({
        model: JEV_MODEL,
        answers: {
          target: {
            type: "choice",
            choice: "A",
            confidence: 0.61,
            probabilities: { A: 0.06, B: 0.94 },
          },
        },
      }),
    ).toEqual({ choice: "B", confidence: 0.94 });

    // Fallback to (entry.choice, entry.confidence) ONLY when probabilities is absent
    expect(
      parseJevChoiceResponse({
        model: JEV_MODEL,
        answers: {
          target: {
            type: "choice",
            choice: "B",
            confidence: 0.93,
          },
        },
      }),
    ).toEqual({ choice: "B", confidence: 0.93 });

    // 2. End-to-end with suggestMentionWithJev: confidence 0.78 (< 0.90) but probabilities.ALL = 0.92 (>= 0.90)
    const resAll = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Everyone weigh in on the release checklist before we ship.",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: JEV_MODEL,
          answers: {
            target: {
              type: "choice",
              choice: "ALL",
              confidence: 0.78,
              probabilities: { ALL: 0.92, A: 0.08 },
            },
          },
        }),
      }),
    });
    expect(resAll).toEqual(
      expect.objectContaining({
        kind: "all",
        targetName: "all",
        insertText: "@all ",
        confidence: 0.92,
      }),
    );

    // 3. Single-letter "B" maps to trane, and single-letter "A" (default lead) is suppressed
    const resB = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Can you check the webhook retry backoff implementation?",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: JEV_MODEL,
          answers: {
            target: {
              type: "choice",
              choice: "B",
              confidence: 0.72,
              probabilities: { B: 0.95, A: 0.05 },
            },
          },
        }),
      }),
    });
    expect(resB).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.95,
      }),
    );

    const resLead = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Can you summarize the overall release status?",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: JEV_MODEL,
          answers: {
            target: {
              type: "choice",
              choice: "A",
              confidence: 0.81,
              probabilities: { A: 0.97, B: 0.03 },
            },
          },
        }),
      }),
    });
    expect(resLead).toBeNull();
  });

  it("does not treat Board system actor (by.profile/name 'hq2') as a forbidden human identifier when draft mentions 'hq2'", async () => {
    const baseMs = Date.parse("2026-12-10T12:00:00.000Z");
    const nowMs = baseMs + 5 * 60_000;
    const threadMessages: BoardMessage[] = [
      {
        id: "th-sys-root",
        channel: TEAM.boardChannel,
        text: "Investigating hq2 daemon restart behavior.",
        createdAt: new Date(baseMs).toISOString(),
        by: { profile: "hq2-payments-trane", name: "trane" },
      },
      {
        id: "th-sys-notice",
        channel: TEAM.boardChannel,
        threadId: "th-sys-root",
        text: "Helper finished pass 1 cleanly.",
        createdAt: new Date(baseMs + 2 * 60_000).toISOString(),
        by: { profile: "hq2", name: "hq2" },
      },
    ];

    const seats = buildAliasedRoster([lead, peer], lead.id);
    const ctx = buildRedactionContext({
      activeSeats: seats,
      currentTeam: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      threadMessages,
    });
    expect(ctx.forbiddenLiterals.map((l) => l.toLowerCase())).not.toContain("hq2");
    expect(assertCleanForJev("Please verify the hq2 daemon restart behavior.", ctx)).toEqual({
      clean: true,
    });

    let seenBody = "";
    const res = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      threadMessages,
      pointPersonId: lead.id,
      nowMs,
      draft: "Can you verify the hq2 daemon restart fix before we merge?",
      fetchImpl: async (_url, init) => {
        seenBody = String(init?.body ?? "");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: JEV_MODEL,
            answers: {
              target: {
                type: "choice",
                choice: "B",
                confidence: 0.82,
                probabilities: { B: 0.94, A: 0.04, ALL: 0.02 },
              },
            },
          }),
        };
      },
    });

    expect(res).toEqual(
      expect.objectContaining({
        kind: "peer",
        targetName: "trane",
        insertText: "@trane ",
        confidence: 0.94,
      }),
    );
    const parsedReq = JSON.parse(seenBody) as {
      state: { incoming_operator_message: string; thread_history_before_message: string[] };
    };
    expect(parsedReq.state.incoming_operator_message).toContain("hq2");
    expect(parsedReq.state.thread_history_before_message).toContain(
      "[System, 3m ago] Helper finished pass 1 cleanly.",
    );
  });

  it("returns @all result with memberCount and allows ALL in all_only scope while suppressing peers", async () => {
    const fetchAll: MentionFetchLike = async (url) => {
      expect(String(url)).toBe(DEFAULT_JEV_ENDPOINT);
      return makeJevResponse("ALL", 0.96);
    };
    const resAll = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_only" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Everyone please drop a quick status update before standup.",
      fetchImpl: fetchAll,
    });
    expect(resAll).toEqual(
      expect.objectContaining({
        kind: "all",
        targetName: "all",
        insertText: "@all ",
        memberCount: 2,
        confidence: 0.96,
      }),
    );

    const fetchPeer: MentionFetchLike = async () => makeJevResponse("Agent-B", 0.97);
    const suppressed = await suggestMentionWithJev({
      config: { enabled: true, threshold: 0.9, scope: "all_only" },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Can you check the webhook retry backoff implementation?",
      fetchImpl: fetchPeer,
    });
    expect(suppressed).toBeNull();
  });

  it("returns null for disabled, missing key, short draft, existing @mention, slash command, <2 members, low confidence, default lead, or stopped seat", async () => {
    const fetchSpy = vi.fn(async () => makeJevResponse("Agent-B", 0.95));
    const base = {
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" as const },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Can you verify the webhook retry implementation?",
      fetchImpl: fetchSpy,
    };

    // Disabled
    expect(await suggestMentionWithJev({ ...base, config: { enabled: false } })).toBeNull();
    // Missing key
    expect(await suggestMentionWithJev({ ...base, env: {} })).toBeNull();
    // Short draft (<15 chars)
    expect(await suggestMentionWithJev({ ...base, draft: "short msg" })).toBeNull();
    // Already has @mention
    expect(await suggestMentionWithJev({ ...base, draft: "@trane please check this webhook" })).toBeNull();
    // Starts with /
    expect(await suggestMentionWithJev({ ...base, draft: "/review the latest artifact please" })).toBeNull();
    // <2 active members
    expect(await suggestMentionWithJev({ ...base, teamMembers: [lead] })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Below threshold
    expect(
      await suggestMentionWithJev({ ...base, fetchImpl: async () => makeJevResponse("Agent-B", 0.89) }),
    ).toBeNull();

    // Predicted seat is already default lead (Agent-A)
    expect(
      await suggestMentionWithJev({ ...base, fetchImpl: async () => makeJevResponse("Agent-A", 0.98) }),
    ).toBeNull();

    // Predicted seat stops before response returns
    expect(
      await suggestMentionWithJev({
        ...base,
        getLiveTeamMembers: () => [lead, { ...peer, desiredState: "stopped", status: "stopped" }],
        fetchImpl: async () => makeJevResponse("Agent-B", 0.96),
      }),
    ).toBeNull();
  });

  it("fails silently to null on timeout, HTTP error, or network error", async () => {
    const base = {
      config: { enabled: true, threshold: 0.9, scope: "all_and_peers" as const },
      env: { TYPESAFE_API_KEY: "ts-key" },
      team: TEAM,
      allTeams: [TEAM],
      allSessions: [lead, peer],
      teamMembers: [lead, peer],
      pointPersonId: lead.id,
      draft: "Can you verify the webhook retry implementation?",
    };

    // HTTP 500
    expect(
      await suggestMentionWithJev({
        ...base,
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      }),
    ).toBeNull();

    // Network throw
    expect(
      await suggestMentionWithJev({
        ...base,
        fetchImpl: async () => {
          throw new Error("ECONNRESET");
        },
      }),
    ).toBeNull();

    // AbortSignal timeout
    let aborted = false;
    expect(
      await suggestMentionWithJev({
        ...base,
        timeoutMs: 25,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("AbortError"));
            });
          }),
      }),
    ).toBeNull();
    expect(aborted).toBe(true);
  });
});

describe("Privacy-Safe Mention Hint Local Analytics", () => {
  it("records only targetKind, confidenceBucket, and latencyMs with zero message text or handles", () => {
    const hq2Home = makeTempDir("hq2-ms-analytics-");
    expect(bucketMentionConfidence(0.9)).toBe("0.90-0.94");
    expect(bucketMentionConfidence(0.949)).toBe("0.90-0.94");
    expect(bucketMentionConfidence(0.95)).toBe("0.95+");

    const eventTypes = [
      "mention_hint_shown",
      "mention_hint_accepted",
      "mention_hint_dismissed",
      "mention_hint_ignored",
      "mention_hint_overridden",
    ] as const;

    for (const type of eventTypes) {
      const ev = recordAnalyticsEvent(
        {
          type,
          src: "tui",
          ui: "redesign",
          targetKind: type === "mention_hint_accepted" ? "all" : "peer",
          confidenceBucket: type === "mention_hint_accepted" ? "0.95+" : "0.90-0.94",
          latencyMs: 245,
          // Attempt to smuggle extra fields — must be stripped
          teamId: "t-secret-team",
          threadId: "th-secret-thread",
          ...({ draft: "secret draft text", handle: "@trane" } as Record<string, unknown>),
        },
        { hq2Home, configEnabled: true },
      );
      expect(ev).not.toBeNull();
    }

    const stored = readAnalyticsEvents(hq2Home);
    expect(stored).toHaveLength(5);
    const raw = JSON.stringify(stored);
    expect(raw).not.toContain("secret draft text");
    expect(raw).not.toContain("@trane");
    expect(raw).not.toContain("anonTeamId");
    expect(raw).not.toContain("anonThreadId");
    expect(stored[0]).toMatchObject({
      type: "mention_hint_shown",
      targetKind: "peer",
      confidenceBucket: "0.90-0.94",
      latencyMs: 245,
    });
    expect(stored[1]).toMatchObject({
      type: "mention_hint_accepted",
      targetKind: "all",
      confidenceBucket: "0.95+",
      latencyMs: 245,
    });

    // Reject invalid targetKind or confidenceBucket
    expect(
      sanitizeAnalyticsEvent(
        { type: "mention_hint_shown", src: "tui", targetKind: "trane", confidenceBucket: "0.95+", latencyMs: 10 },
        hq2Home,
      ),
    ).toBeNull();
  });
});
