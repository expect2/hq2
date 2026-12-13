import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { formatCombinedTurnSummary, Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol/types.js";
import { TmuxController } from "../src/daemon/tmux.js";
import type {
  ActiveAcceptedTurn,
  AgentSession,
  DaemonSnapshot,
  Hq2DaemonState,
  Team,
} from "../src/shared/protocol.js";
import { teamConversationId } from "../src/shared/workspace.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";

// Batch H N1b: an accepted turn survives a daemon restart, `kill -9` and power loss as ONE
// durable Activity item (never two), confirmed completions leave zero items, and hq2 never
// replays earlier side effects automatically.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore
    }
  }
});

function makeTempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeTmux(liveSessionNames: string[] = []): TmuxController {
  return {
    socketName: "hq2-n1b-test",
    listSessions: async () =>
      liveSessionNames.map((name) => ({ name, attachedClients: 0, paneDead: false })),
    hasSession: async (name: string) => liveSessionNames.includes(name),
    createSession: async () => {},
    newSession: async () => {
      throw new Error("tmux unavailable in test");
    },
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
    getAttachedCount: async () => 0,
  } as unknown as TmuxController;
}

const TEAM: Team = {
  id: "team-n1b",
  name: "n1b",
  boardChannel: "hq/n1b",
  cwd: "/tmp/repo",
  createdAt: new Date().toISOString(),
};
const CONV = teamConversationId(TEAM.id);

function makeSession(overrides: Partial<AgentSession>): AgentSession {
  const now = new Date().toISOString();
  const id = overrides.id ?? "s-owner";
  return {
    id,
    name: "fable",
    teamId: TEAM.id,
    boardProfile: "n1b-fable",
    host: "local",
    harness: "claude",
    settings: { model: "claude-test", effort: "high" },
    model: "claude-test",
    cwd: "/tmp/repo",
    tmuxSession: `hq2-${id}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: now,
    lastActivityAt: now,
    ...overrides,
  };
}

const OWNER = makeSession({ id: "s-owner", name: "fable", boardProfile: "n1b-fable" });
const COVER = makeSession({
  id: "s-cover",
  name: "neon",
  boardProfile: "n1b-neon",
  harness: "codex",
});

function seedState(home: string, state: Partial<Hq2DaemonState>) {
  const full: Hq2DaemonState = { version: 1, sessions: [], teams: [], hosts: [], ...state };
  writeFileSync(join(home, "state.json"), JSON.stringify(full, null, 2), "utf8");
}

function readDiskState(home: string): Hq2DaemonState {
  return JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
}

interface SendCall {
  sessionId: string;
  prompt: string;
  label?: string;
}

interface DaemonInternals {
  state: Hq2DaemonState;
  hasCustomProtocolSpawner: boolean;
  protocolManager: {
    sendMessage: (
      session: AgentSession,
      prompt: string,
      opts?: { onBeforePromptWrite?: () => void; source?: { label?: string; kind?: string } },
    ) => Promise<unknown>;
    stopSession: (sessionId: string, opts?: { forAttach?: boolean }) => Promise<void>;
    hooks: {
      onStatusChange: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
    };
  };
  applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
}

/**
 * Builds a daemon over `home` whose protocol runner is faked: every accepted (non-recovery)
 * prompt appends one line to `side-effects.log` — the durable side effect that must never repeat.
 */
function createDaemon(home: string, opts?: { liveTmux?: string[]; sends?: SendCall[] }) {
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ quota: { notifyTeamChannel: false, autoResumeOnReset: false } }),
    "utf8",
  );
  const boardRouter = new BoardRouter({
    boardConfig: undefined,
    runner: vi.fn(async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" })),
    useDirectHttp: false,
  });
  const daemon = new Hq2Daemon({
    hq2Home: home,
    tmux: makeFakeTmux(opts?.liveTmux),
    boardRouter,
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    watchdogIntervalMs: 60_000,
    harnessRefreshIntervalMs: 0,
  });
  const internals = daemon as unknown as DaemonInternals;
  internals.hasCustomProtocolSpawner = true;
  const sends = opts?.sends ?? [];
  internals.protocolManager.sendMessage = async (session, prompt, sendOpts) => {
    sends.push({ sessionId: session.id, prompt, label: sendOpts?.source?.label });
    sendOpts?.onBeforePromptWrite?.();
    if (sendOpts?.source?.label !== "recovery_handoff") {
      appendFileSync(join(home, "side-effects.log"), `${session.id}:${prompt.slice(0, 40)}\n`);
    }
    return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
  };
  cleanups.push(() => daemon.shutdown());
  return { daemon, internals, sends };
}

/** Boots a fresh daemon on `home` (what `hq2d` does after restart / crash / power loss). */
async function boot(home: string, opts?: { liveTmux?: string[] }) {
  const sends: SendCall[] = [];
  const created = createDaemon(home, { ...opts, sends });
  await created.daemon.start({ listenSocket: false });
  return { ...created, sends };
}

/** Graceful SIGTERM (`hq2 restart --force-restart`): the runner reports a status while stopping. */
async function gracefulShutdown(internals: DaemonInternals, daemon: Hq2Daemon, status: AgentSession["status"] = "completed") {
  internals.protocolManager.stopSession = async (sessionId) => {
    internals.protocolManager.hooks.onStatusChange(sessionId, status);
  };
  await daemon.shutdown({ reason: "SIGTERM" });
}

function interruptedItems(daemon: Hq2Daemon) {
  return buildActivityItems({
    snapshot: daemon.getSnapshot(),
    workspace: daemon.workspaceStore.getState(),
    threads: [],
    transcriptsBySession: new Map(),
  }).awaiting.filter((a) => a.kind === "interrupted_turn");
}

function sideEffectCount(home: string): number {
  const file = join(home, "side-effects.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0;
}

describe("Batch H N1b — durable accepted-turn recovery across daemon restart", () => {
  for (const stop of ["forced-restart", "kill-9"] as const) {
    it(`direct operator turn (${stop}): 1 inspect-only Activity item across a second restart, 0 replays`, async () => {
      const home = makeTempHome(`hq2-n1b-direct-${stop}-`);
      seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });

      const first = createDaemon(home);
      const res = await first.daemon.sendInputToSession(OWNER.id, "  Rotate the staging API keys once  ", {
        source: { kind: "human" },
      });
      expect(res.delivered).toBe(true);
      first.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
      expect(sideEffectCount(home)).toBe(1);

      // Persisted immediately on acceptance (before any shutdown).
      const accepted = readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn!;
      expect(accepted).toMatchObject({
        kind: "direct",
        conversationId: `direct:${OWNER.id}`,
        channel: "",
        threadId: "",
        summary: "Rotate the staging API keys once",
      });
      expect(accepted.sourceMessageId).toMatch(/^direct:[0-9a-f-]{36}$/);

      if (stop === "forced-restart") {
        await gracefulShutdown(first.internals, first.daemon);
        // Graceful SIGTERM lands in the exact same durable state as kill -9 / power loss.
        expect(readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toEqual(accepted);
      }

      const second = await boot(home);
      const records = second.daemon.getSnapshot().interruptedTurns ?? [];
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        kind: "direct",
        conversationId: `direct:${OWNER.id}`,
        sourceMessageId: accepted.sourceMessageId,
        threadId: "",
        originalSessionId: OWNER.id,
        summary: "Rotate the staging API keys once",
        daemonInterrupted: true,
        manualInspectOnly: true,
      });
      expect(second.internals.state.sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toBeUndefined();
      const items = interruptedItems(second.daemon);
      expect(items).toHaveLength(1);
      expect(items[0]!.title).toContain("direct turn was interrupted by an hq2d restart");
      expect(items[0]!.title).toContain("did not re-run");
      expect(items[0]!.threadId).toBeUndefined();
      expect(items[0]!.target).toEqual({ kind: "standalone", sessionId: OWNER.id });
      // No recovery prompt, no covering agent, no re-execution.
      expect(second.sends).toEqual([]);
      expect(sideEffectCount(home)).toBe(1);

      // Second daemon restart: still exactly ONE item, still zero sends.
      await gracefulShutdown(second.internals, second.daemon);
      const third = await boot(home);
      expect(third.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(1);
      expect(interruptedItems(third.daemon)).toHaveLength(1);
      expect(third.sends).toEqual([]);
      expect(sideEffectCount(home)).toBe(1);

      // The operator follows up on that session: the item resolves.
      await third.daemon.sendInputToSession(OWNER.id, "What state did you leave things in?", {
        source: { kind: "human" },
      });
      expect(interruptedItems(third.daemon)).toHaveLength(0);
    });
  }

  it("`hq2 send` from the operator is a durable direct turn and the operator can dismiss its item", async () => {
    const home = makeTempHome("hq2-n1b-hq2send-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    await first.daemon.agentSend({ target: "fable", message: "Ship the hotfix build" });
    const accepted = readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn!;
    expect(accepted).toMatchObject({ kind: "direct", summary: "Ship the hotfix build", threadId: "" });

    // kill -9: no shutdown at all.
    const second = await boot(home);
    const [record] = second.daemon.getSnapshot().interruptedTurns ?? [];
    expect(record).toMatchObject({ kind: "direct", manualInspectOnly: true, summary: "Ship the hotfix build" });
    expect(interruptedItems(second.daemon)).toHaveLength(1);
    expect(second.sends).toEqual([]);

    expect(second.daemon.resolveInterruptedTurn(record!.id)).toEqual({ resolved: true });
    expect(interruptedItems(second.daemon)).toHaveLength(0);
    await gracefulShutdown(second.internals, second.daemon);
    const third = await boot(home);
    expect(interruptedItems(third.daemon)).toHaveLength(0);
  });

  it("a Board/thread turn finishing on that session does not clear an interrupted direct turn; an operator follow-up does", async () => {
    const home = makeTempHome("hq2-n1b-direct-followup-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    await first.daemon.sendInputToSession(OWNER.id, "Migrate the cache once", { source: { kind: "human" } });

    const second = await boot(home);
    expect(interruptedItems(second.daemon)).toHaveLength(1);
    second.daemon.workspaceStore.setPointPerson(CONV, OWNER.id);
    const post = await second.daemon.sendLocalConversationPost({ conversationId: CONV, text: "Unrelated question" });
    expect(post.deliveredSessionIds).toEqual([OWNER.id]);
    second.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
    second.internals.protocolManager.hooks.onStatusChange(OWNER.id, "completed");
    expect(interruptedItems(second.daemon)).toHaveLength(1);

    await second.daemon.sendInputToSession(OWNER.id, "Did the cache migration finish?", { source: { kind: "human" } });
    expect(interruptedItems(second.daemon)).toHaveLength(0);
  });

  it("a direct turn that completes normally clears activeAcceptedTurn with zero Activity items", async () => {
    const home = makeTempHome("hq2-n1b-direct-done-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    await first.daemon.sendInputToSession(OWNER.id, "Summarise the logs", { source: { kind: "human" } });
    first.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
    first.internals.protocolManager.hooks.onStatusChange(OWNER.id, "completed");
    expect(readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toBeUndefined();
    const second = await boot(home);
    expect(second.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    expect(interruptedItems(second.daemon)).toHaveLength(0);
  });

  it("agent-to-agent and automated sends never create direct turns", async () => {
    const home = makeTempHome("hq2-n1b-peer-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    await first.daemon.sendInputToSession(OWNER.id, "peer note", { source: { kind: "peer", label: "neon" } });
    expect(first.internals.state.sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toBeUndefined();
  });

  for (const stop of ["forced-restart", "kill-9"] as const) {
    it(`local thread turn (${stop}): one owner recovery, 1 Activity item across a second restart, 0 duplicate replays, 0 cover sends`, async () => {
      const home = makeTempHome(`hq2-n1b-thread-${stop}-`);
      seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
      const first = createDaemon(home);
      first.daemon.workspaceStore.setPointPerson(CONV, OWNER.id);
      const post = await first.daemon.sendLocalConversationPost({
        conversationId: CONV,
        text: "RUN_ONE_TIME_MIGRATION",
      });
      expect(post.deliveredSessionIds).toEqual([OWNER.id]);
      first.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
      expect(sideEffectCount(home)).toBe(1);
      const accepted = readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn!;
      expect(accepted).toMatchObject({ threadId: post.message.id, sourceMessageId: post.message.id });

      if (stop === "forced-restart") {
        await gracefulShutdown(first.internals, first.daemon, "stopped");
        expect(readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toEqual(accepted);
      }

      // Boot 1: ONE interrupted record, recovery owned by the original owner only (inspect-first).
      const second = await boot(home);
      const records = second.daemon.getSnapshot().interruptedTurns ?? [];
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        threadId: post.message.id,
        sourceMessageId: post.message.id,
        originalSessionId: OWNER.id,
        daemonInterrupted: true,
        claimedBySessionId: OWNER.id,
      });
      expect(records[0]!.manualInspectOnly).toBeUndefined();
      expect(second.sends.map((s) => [s.sessionId, s.label])).toEqual([[OWNER.id, "recovery_handoff"]]);
      expect(second.sends[0]!.prompt).toContain("hq2d stopped mid-turn");
      expect(second.sends[0]!.prompt).toMatch(/Do NOT blindly re-run/);
      expect(second.sends[0]!.prompt).toContain(`hq2 board read ${post.message.id}`);
      expect(second.sends.some((s) => s.sessionId === COVER.id)).toBe(false);
      expect(sideEffectCount(home)).toBe(1);
      const items = interruptedItems(second.daemon);
      expect(items).toHaveLength(1);
      expect(items[0]!.threadId).toBe(post.message.id);
      expect(items[0]!.sourceMessageId).toBe(post.message.id);
      expect(items[0]!.title).toContain("interrupted by an hq2d restart");

      // The recovery turn is itself cut short by a second restart (graceful or kill -9).
      second.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
      if (stop === "forced-restart") await gracefulShutdown(second.internals, second.daemon);
      const third = await boot(home);
      const after = third.daemon.getSnapshot().interruptedTurns ?? [];
      expect(after).toHaveLength(1);
      expect(after[0]!.id).toBe(records[0]!.id);
      expect(after[0]!.recoveryUncertain).toBe(true);
      expect(interruptedItems(third.daemon)).toHaveLength(1);
      expect(third.sends).toEqual([]); // no duplicate recovery prompt, nothing to the cover
      expect(sideEffectCount(home)).toBe(1);

      // The owner replies in the thread: resolved, zero items.
      await third.daemon.replyBoardThread(post.message.id, "Inspected; migration already applied.", {
        asProfile: OWNER.boardProfile,
      });
      expect(third.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
      expect(interruptedItems(third.daemon)).toHaveLength(0);
    });
  }

  it("confirmed completion (reply posted before kill -9) clears with zero items and zero prompts", async () => {
    const home = makeTempHome("hq2-n1b-thread-replied-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    first.daemon.workspaceStore.setPointPerson(CONV, OWNER.id);
    const post = await first.daemon.sendLocalConversationPost({ conversationId: CONV, text: "Do the thing" });
    first.internals.protocolManager.hooks.onStatusChange(OWNER.id, "working");
    await first.daemon.replyBoardThread(post.message.id, "Done.", { asProfile: OWNER.boardProfile });
    expect(readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn?.replied).toBe(true);

    const second = await boot(home);
    expect(second.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    expect(interruptedItems(second.daemon)).toHaveLength(0);
    expect(second.sends).toEqual([]);
    expect(second.internals.state.sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn).toBeUndefined();
    expect(sideEffectCount(home)).toBe(1);
  });

  it("a reply that reached workspace.json just before the crash (state.json not updated) still counts as completion", async () => {
    const home = makeTempHome("hq2-n1b-thread-ws-reply-");
    seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
    const first = createDaemon(home);
    first.daemon.workspaceStore.setPointPerson(CONV, OWNER.id);
    const post = await first.daemon.sendLocalConversationPost({ conversationId: CONV, text: "Do the thing" });
    first.daemon.workspaceStore.appendLocalMessage(CONV, {
      channel: post.message.channel,
      threadId: post.message.id,
      parentId: post.message.id,
      text: "Done.",
      by: { profile: OWNER.boardProfile, name: OWNER.name },
      sessionId: OWNER.id,
    });
    expect(readDiskState(home).sessions.find((s) => s.id === OWNER.id)!.activeAcceptedTurn?.replied).toBeFalsy();

    const second = await boot(home);
    expect(second.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    expect(interruptedItems(second.daemon)).toHaveLength(0);
    expect(second.sends).toEqual([]);
  });

  it("a daemon-interrupted thread turn is never handed to a covering teammate while its owner exists", async () => {
    const home = makeTempHome("hq2-n1b-no-cover-");
    const turn: ActiveAcceptedTurn = {
      conversationId: CONV,
      channel: TEAM.boardChannel,
      threadId: "local_thread1",
      sourceMessageId: "local_thread1",
      summary: "Deploy",
      startedAt: new Date().toISOString(),
    };
    seedState(home, {
      teams: [TEAM],
      sessions: [
        // The owner is stopped (ineligible); the cover is idle and eligible.
        { ...OWNER, desiredState: "stopped", status: "stopped", activeAcceptedTurn: turn },
        COVER,
      ],
    });
    const second = await boot(home);
    const records = second.daemon.getSnapshot().interruptedTurns ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]!.claimedBySessionId).toBeUndefined();
    expect(second.sends).toEqual([]);
    expect(interruptedItems(second.daemon)).toHaveLength(1);
  });

  it("local tmux session: a live pane keeps its accepted turn across restart; a vanished pane records ONE item", async () => {
    const turn: ActiveAcceptedTurn = {
      conversationId: CONV,
      channel: TEAM.boardChannel,
      threadId: "local_tmux1",
      sourceMessageId: "local_tmux1",
      summary: "Refactor the parser",
      startedAt: new Date().toISOString(),
    };
    const tmuxOwner = { ...OWNER, runtimeMode: "interactive" as const, status: "working" as const, activeAcceptedTurn: turn };

    const liveHome = makeTempHome("hq2-n1b-tmux-live-");
    seedState(liveHome, { teams: [TEAM], sessions: [tmuxOwner] });
    const live = await boot(liveHome, { liveTmux: [tmuxOwner.tmuxSession] });
    expect(live.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    expect(interruptedItems(live.daemon)).toHaveLength(0);
    expect(live.internals.state.sessions[0]!.activeAcceptedTurn).toEqual(turn);
    expect(readDiskState(liveHome).sessions[0]!.activeAcceptedTurn).toEqual(turn);

    const goneHome = makeTempHome("hq2-n1b-tmux-gone-");
    seedState(goneHome, { teams: [TEAM], sessions: [tmuxOwner] });
    const gone = await boot(goneHome, { liveTmux: [] });
    const records = gone.daemon.getSnapshot().interruptedTurns ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ sourceMessageId: "local_tmux1", daemonInterrupted: true });
    expect(interruptedItems(gone.daemon)).toHaveLength(1);
  });

  describe("Astra #231 — remote SSH turn and a local daemon restart", () => {
    const REMOTE = makeSession({
      id: "s-remote",
      name: "astra",
      boardProfile: "n1b-astra",
      host: "astra",
      harness: "codex",
      status: "working",
    });

    async function seedRemoteTurn(prefix: string) {
      const home = makeTempHome(prefix);
      seedState(home, { teams: [TEAM], sessions: [OWNER, COVER, REMOTE] });
      const pre = createDaemon(home);
      const root = pre.daemon.workspaceStore.appendLocalMessage(CONV, {
        channel: TEAM.boardChannel,
        text: "Please benchmark the remote build",
        by: { name: "you" },
      });
      const turn: ActiveAcceptedTurn = {
        conversationId: CONV,
        channel: TEAM.boardChannel,
        threadId: root.id,
        sourceMessageId: root.id,
        summary: "Please benchmark the remote build",
        startedAt: new Date().toISOString(),
      };
      pre.internals.state.sessions.find((s) => s.id === REMOTE.id)!.activeAcceptedTurn = turn;
      (pre.daemon as unknown as { saveState: () => void }).saveState();
      return { home, root, turn };
    }

    it("remote turn finishing during the local restart: 1 owner reply, 0 recovery prompts, 0 Activity items, 0 cover assignments", async () => {
      const { home, root, turn } = await seedRemoteTurn("hq2-n1b-remote-done-");

      // Local hq2d restarts; the remote daemon keeps running the turn.
      const local = await boot(home);
      expect(local.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
      expect(local.internals.state.sessions.find((s) => s.id === REMOTE.id)!.activeAcceptedTurn).toEqual(turn);
      expect(local.sends).toEqual([]);

      // The remote owner's reply syncs back.
      await local.daemon.replyBoardThread(root.id, "Benchmarks posted: 1.8x faster.", {
        asProfile: REMOTE.boardProfile,
      });
      expect(local.internals.state.sessions.find((s) => s.id === REMOTE.id)!.activeAcceptedTurn).toBeUndefined();
      const replies =
        local.daemon.workspaceStore.findLocalThread(root.id)?.thread.replies.filter((m) => m.by?.profile === REMOTE.boardProfile) ?? [];
      expect(replies).toHaveLength(1);
      expect(local.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
      expect(interruptedItems(local.daemon)).toHaveLength(0);
      expect(local.sends.filter((s) => s.label === "recovery_handoff")).toHaveLength(0);
      expect(local.sends.filter((s) => s.sessionId === COVER.id)).toHaveLength(0);

      // A remote snapshot after reconnect changes nothing.
      local.internals.applyRemoteSnapshot("astra", {
        sessions: [{ ...REMOTE, host: "local", status: "completed" }],
        teams: [],
      } as unknown as DaemonSnapshot);
      expect(local.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    });

    it("remote session crashed after reconnect: ONE inspect-only item, never redispatched to a cover", async () => {
      const { home, root } = await seedRemoteTurn("hq2-n1b-remote-crash-");
      const local = await boot(home);
      // Still running remotely: keep waiting.
      local.internals.applyRemoteSnapshot("astra", {
        sessions: [{ ...REMOTE, host: "local", status: "working" }],
        teams: [],
      } as unknown as DaemonSnapshot);
      expect(local.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);

      local.internals.applyRemoteSnapshot("astra", {
        sessions: [{ ...REMOTE, host: "local", status: "crashed" }],
        teams: [],
      } as unknown as DaemonSnapshot);
      const records = local.daemon.getSnapshot().interruptedTurns ?? [];
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        threadId: root.id,
        originalSessionId: REMOTE.id,
        manualInspectOnly: true,
        remoteHost: "astra",
      });
      await local.daemon.reconcileRoleAssignmentsAndHeldQueue();
      expect(local.sends).toEqual([]);
      const items = interruptedItems(local.daemon);
      expect(items).toHaveLength(1);
      expect(items[0]!.title).toContain("unknown outcome");

      // Repeated snapshots never duplicate it.
      local.internals.applyRemoteSnapshot("astra", {
        sessions: [{ ...REMOTE, host: "local", status: "crashed" }],
        teams: [],
      } as unknown as DaemonSnapshot);
      expect(local.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(1);
    });
  });

  describe("real process boundary", () => {
    const daemonModule = pathToFileURL(resolve("src/daemon/index.ts")).href;
    const workerScript = [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      "const [dir, daemonModule, mode] = process.argv.slice(2);",
      "const { Hq2Daemon } = await import(daemonModule);",
      "const tmux = { socketName: 'hq2-n1b-worker', listSessions: async () => [], hasSession: async () => false, killSession: async () => {}, sendText: async () => {}, sendKey: async () => {}, capturePane: async () => '', setWaitingBanner: async () => {}, setSessionOption: async () => {}, getAttachedCount: async () => 0 };",
      "const d = new Hq2Daemon({ hq2Home: dir, tmux, enableBoardPolling: false, enablePlugins: false, installGlobalHooks: false, watchdogIntervalMs: 60000, harnessRefreshIntervalMs: 0 });",
      "d.hasCustomProtocolSpawner = true;",
      "d.protocolManager.sendMessage = async (s, prompt, opts) => {",
      "  opts?.onBeforePromptWrite?.();",
      "  appendFileSync(dir + '/side-effects.log', s.id + '\\n');",
      "  d.protocolManager.hooks.onStatusChange(s.id, 'working');",
      "  writeFileSync(dir + '/paused', 'accepted');",
      "  return await new Promise(() => {});",
      "};",
      "process.on('SIGTERM', () => { void d.shutdown({ reason: 'SIGTERM' }).then(() => process.exit(0)); });",
      "if (mode === 'direct') void d.sendInputToSession('s-owner', 'Rotate keys exactly once', { source: { kind: 'human' } });",
      `else { d.workspaceStore.setPointPerson(${JSON.stringify(CONV)}, 's-owner'); void d.sendLocalConversationPost({ conversationId: ${JSON.stringify(CONV)}, text: 'RUN_ONE_TIME_MIGRATION' }); }`,
      "setInterval(() => {}, 5000);",
    ].join("\n");

    async function runWorkerUntilAccepted(home: string, mode: "direct" | "thread") {
      const workerPath = join(home, "worker.ts");
      writeFileSync(workerPath, workerScript);
      const stderr: string[] = [];
      const child = spawn(process.execPath, [workerPath, home, daemonModule, mode], {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, HQ2_HOME: home },
      });
      child.stderr?.on("data", (c) => stderr.push(String(c)));
      cleanups.push(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      });
      const deadline = Date.now() + 20_000;
      while (!existsSync(join(home, "paused"))) {
        if (child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`worker did not accept the turn: ${stderr.join("")}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return child;
    }

    async function stopWorker(child: ReturnType<typeof spawn>, signal: "SIGKILL" | "SIGTERM") {
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill(signal);
      await exited;
    }

    for (const mode of ["direct", "thread"] as const) {
      for (const signal of ["SIGKILL", "SIGTERM"] as const) {
        it(`${mode} turn in a real hq2d process stopped with ${signal === "SIGKILL" ? "kill -9" : "graceful SIGTERM"}: 1 Activity item across two boots, 0 replays`, async () => {
          const home = makeTempHome(`hq2-n1b-proc-${mode}-${signal}-`);
          seedState(home, { teams: [TEAM], sessions: [OWNER, COVER] });
          const child = await runWorkerUntilAccepted(home, mode);
          await stopWorker(child, signal);
          const disk = readDiskState(home).sessions.find((s) => s.id === OWNER.id)!;
          expect(disk.activeAcceptedTurn).toBeDefined();
          expect(disk.activeAcceptedTurn!.kind === "direct").toBe(mode === "direct");

          const second = await boot(home);
          const records = second.daemon.getSnapshot().interruptedTurns ?? [];
          expect(records).toHaveLength(1);
          expect(records[0]!.daemonInterrupted).toBe(true);
          expect(Boolean(records[0]!.manualInspectOnly)).toBe(mode === "direct");
          expect(interruptedItems(second.daemon)).toHaveLength(1);
          // Direct: nothing is sent. Thread: exactly one inspect-first recovery prompt to the owner.
          expect(second.sends.map((s) => [s.sessionId, s.label])).toEqual(
            mode === "direct" ? [] : [[OWNER.id, "recovery_handoff"]],
          );
          expect(sideEffectCount(home)).toBe(1);

          await gracefulShutdown(second.internals, second.daemon);
          const third = await boot(home);
          expect(third.daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(1);
          expect(interruptedItems(third.daemon)).toHaveLength(1);
          expect(third.sends).toEqual([]);
          expect(sideEffectCount(home)).toBe(1);
        });
      }
    }
  });

  describe("A105@2 #1 & #2: queued direct turns and tmux Stop settlement", () => {
    class FakeProtocolChild extends EventEmitter {
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
      readonly pid = 42424;
      exitCode: number | null = null;
      readonly stdinLines: string[] = [];

      constructor() {
        super();
        let buf = "";
        this.stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim()) this.stdinLines.push(line);
          }
        });
      }

      emitJson(obj: Record<string, unknown>): void {
        this.stdout.write(`${JSON.stringify(obj)}\n`);
      }

      kill(): boolean {
        this.exitCode = 0;
        this.emit("close", 0, null);
        return true;
      }
    }

    it("A105@2 #1: queued operator direct message checkpoints activeAcceptedTurn when dispatched from queue", async () => {
      const home = makeTempHome("hq2-n1b-queued-direct-");
      const children = new Map<string, FakeProtocolChild>();
      const spawnProtocolProcess: SpawnProcessFn = (_bin, _args, opts) => {
        const sid = opts.env.HQ2_SESSION_ID ?? "unknown";
        const child = new FakeProtocolChild();
        children.set(sid, child);
        return child as unknown as ChildProcess;
      };
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
          useDirectHttp: false,
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess,
      });
      cleanups.push(() => daemon.shutdown({ stopSessions: true }));
      await daemon.start({ listenSocket: false });

      const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
      const opts = { source: { kind: "human" as const }, delivery: "queue" as const };
      await daemon.sendInputToSession(owner.id, "First request", opts);
      const secondReceipt = await daemon.sendInputToSession(owner.id, "Summarize the budget", opts);
      expect(secondReceipt.queued).toBe(true);

      const child = children.get(owner.id)!;
      child.emitJson({ type: "result", subtype: "success", result: "First request finished" });
      await vi.waitFor(() =>
        expect(child.stdinLines.some((l) => l.includes("Summarize the budget"))).toBe(true),
      );

      const durable = readDiskState(home).sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn;
      expect(durable?.kind).toBe("direct");
      expect(durable?.summary).toBe("Summarize the budget");

      await daemon.shutdown();
      const next = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        harnessRefreshIntervalMs: 0,
      });
      cleanups.push(() => next.shutdown());
      await next.start({ listenSocket: false });

      const records = (next.getSnapshot().interruptedTurns ?? []).filter(
        (r) => !r.resolvedAt && r.originalSessionId === owner.id,
      );
      expect(records.map((r) => r.summary)).toEqual(["Summarize the budget"]);
    });

    it("A105@2 #2: interactive tmux direct turn clears activeAcceptedTurn on native Stop hook", async () => {
      for (const finished of [false, true]) {
        const home = makeTempHome(`hq2-n1b-tmux-stop-${finished}-`);
        const daemon = new Hq2Daemon({
          hq2Home: home,
          tmux: makeFakeTmux(),
          boardRouter: new BoardRouter({
            boardConfig: undefined,
            runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
            useDirectHttp: false,
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => daemon.shutdown({ stopSessions: true }));
        await daemon.start({ listenSocket: false });

        const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
        const live = (await daemon.prepareAttachSession(owner.id)).session;
        live.status = "completed";
        live.attachedClients = 0;
        live.harnessSessionId = undefined;
        await daemon.sendInputToSession(owner.id, "Summarize the budget", {
          source: { kind: "human" },
          enter: true,
        });
        expect(
          readDiskState(home).sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn?.summary,
        ).toBe("Summarize the budget");

        if (finished) {
          daemon.handleHookEvent({ hq2SessionId: owner.id, event: "Stop", harness: "claude" });
        }
        await daemon.shutdown();

        const next = new Hq2Daemon({
          hq2Home: home,
          tmux: makeFakeTmux(),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => next.shutdown());
        await next.start({ listenSocket: false });

        const records = (next.getSnapshot().interruptedTurns ?? []).filter(
          (r) => !r.resolvedAt && r.originalSessionId === owner.id,
        );
        expect(records).toHaveLength(finished ? 0 : 1);
      }
    });

    it("A105@3 #1: pre-restart queued direct turn auto-draining on boot keeps earlier interrupted direct turn visible through dispatch and completion, whereas a post-restart operator follow-up resolves it", async () => {
      for (const timing of ["before", "after"] as const) {
        const home = makeTempHome(`hq2-n1b-queue-restart-${timing}-`);
        const makeHarness = () => {
          const children = new Map<string, FakeProtocolChild>();
          const spawnProtocolProcess: SpawnProcessFn = (_bin, _args, opts) => {
            const sid = opts.env.HQ2_SESSION_ID ?? "unknown";
            const child = new FakeProtocolChild();
            children.set(sid, child);
            return child as unknown as ChildProcess;
          };
          const daemon = new Hq2Daemon({
            hq2Home: home,
            tmux: makeFakeTmux(),
            boardRouter: new BoardRouter({
              boardConfig: undefined,
              runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
              useDirectHttp: false,
            }),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
            spawnProtocolProcess,
          });
          cleanups.push(() => daemon.shutdown({ stopSessions: true }));
          return { daemon, children };
        };

        const first = makeHarness();
        await first.daemon.start({ listenSocket: false });
        const owner = await first.daemon.createSession({ name: "reader", harness: "claude", cwd: home });
        const opts = { source: { kind: "human" as const }, delivery: "queue" as const };
        await first.daemon.sendInputToSession(owner.id, "Finish the March audit", opts);
        if (timing === "before") {
          expect(
            (await first.daemon.sendInputToSession(owner.id, "Summarize the April budget", opts))
              .queued,
          ).toBe(true);
        }
        await first.daemon.shutdown();

        const next = makeHarness();
        await next.daemon.start({ listenSocket: false });
        const unresolved = () =>
          (next.daemon.getSnapshot().interruptedTurns ?? [])
            .filter((r) => !r.resolvedAt)
            .map((r) => r.summary);

        if (timing === "after") {
          expect(unresolved()).toEqual(["Finish the March audit"]);
          await next.daemon.sendInputToSession(owner.id, "Inspect the interrupted March audit", opts);
        }
        const wanted = timing === "before" ? "April budget" : "interrupted March";
        await vi.waitFor(() =>
          expect(
            next.children.get(owner.id)?.stdinLines.some((line) => line.includes(wanted)),
          ).toBe(true),
        );
        const expected = timing === "before" ? ["Finish the March audit"] : [];
        expect(unresolved()).toEqual(expected);

        next.children
          .get(owner.id)!
          .emitJson({ type: "result", subtype: "success", result: "Second turn complete" });
        await vi.waitFor(() => expect(next.daemon.protocolManager.isBusy(owner.id)).toBe(false));
        expect(unresolved()).toEqual(expected);
      }
    });

    it("A105@3 #2: interactive direct message queued while attached and flushed via tmux fallback records activeAcceptedTurn", async () => {
      const home = makeTempHome("hq2-n1b-tmux-fallback-queue-");
      const tmux = makeFakeTmux();
      vi.spyOn(tmux, "hasSession").mockResolvedValue(true);
      const written = vi.spyOn(tmux, "sendText");
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux,
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
          useDirectHttp: false,
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
      });
      cleanups.push(() => daemon.shutdown({ stopSessions: true }));
      await daemon.start({ listenSocket: false });

      const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
      const live = (await daemon.prepareAttachSession(owner.id)).session;
      live.status = "working";
      live.attachedClients = 1;
      live.harnessSessionId = undefined;

      const receipt = await daemon.sendInputToSession(owner.id, "Summarize the April budget", {
        source: { kind: "human" },
        enter: true,
      });
      expect(receipt.queued).toBe(true);

      live.status = "completed";
      live.attachedClients = 0;
      expect(await daemon.flushQueuedWakeups(owner.id)).toBe(true);
      expect(written.mock.calls.filter((c) => c[1] === "Summarize the April budget")).toHaveLength(1);

      await daemon.shutdown();
      const next = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        harnessRefreshIntervalMs: 0,
      });
      cleanups.push(() => next.shutdown());
      await next.start({ listenSocket: false });
      const open = (next.getSnapshot().interruptedTurns ?? []).filter((r) => !r.resolvedAt);
      expect(open.map((r) => r.summary)).toEqual(["Summarize the April budget"]);
    });

    it("A105@4: interactive tmux handoff persists queue removal + ownership transfer atomically across success, first checkpoint, pre-write refusal, and ambiguous Enter", async () => {
      for (const mode of ["success", "checkpoint", "refused", "enter-unknown"] as const) {
        const home = makeTempHome(`hq2-n1b-tmux-handoff-${mode}-`);
        const tmux = makeFakeTmux();
        vi.spyOn(tmux, "hasSession").mockResolvedValue(true);
        const daemon = new Hq2Daemon({
          hq2Home: home,
          tmux,
          boardRouter: new BoardRouter({
            boardConfig: undefined,
            runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
            useDirectHttp: false,
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => daemon.shutdown({ stopSessions: true }));
        await daemon.start({ listenSocket: false });

        const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
        const live = (await daemon.prepareAttachSession(owner.id)).session;
        live.status = "working";
        live.attachedClients = 1;
        live.harnessSessionId = undefined;

        const jobs = ["Summarize March", "Summarize April"];
        for (const text of jobs) {
          const res = await daemon.sendInputToSession(owner.id, text, {
            source: { kind: "human" },
            enter: true,
          });
          expect(res.queued).toBe(true);
        }

        const durable = () => {
          const disk = readDiskState(home);
          return {
            queued: (disk.protocolQueues?.[owner.id] ?? []).map((x) => x.text),
            active: disk.sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn?.summary ?? null,
            open: (disk.interruptedTurns ?? []).filter((r) => !r.resolvedAt).map((r) => r.summary),
          };
        };

        live.status = "completed";
        live.attachedClients = 0;

        let typed = 0;
        const transport = Object.create(TmuxController.prototype) as TmuxController & {
          run: (args: string[]) => Promise<string>;
        };
        transport.run = async (args: string[]) => {
          if (args.includes("-l")) {
            if (mode === "refused") {
              const err = new Error("can't find pane") as Error & { tmuxStderr?: string };
              err.tmuxStderr = "can't find pane";
              throw err;
            }
            typed += 1;
          } else if (mode === "enter-unknown") {
            throw new Error("lost acknowledgement after submitting Enter");
          }
          return "";
        };
        vi.spyOn(tmux, "sendText").mockImplementation((name, text, enter) =>
          transport.sendText(name, text, enter, { enterDelayMs: 0 }),
        );

        const initialCheckpoint = readFileSync(join(home, "state.json"), "utf8");
        let firstCheckpoint: string | undefined;
        const saver = daemon as unknown as { saveState: () => void };
        const realSave = saver.saveState.bind(daemon);
        const saveSpy = vi.spyOn(saver, "saveState").mockImplementation(() => {
          realSave();
          if (typed === 0 && !firstCheckpoint) {
            firstCheckpoint = readFileSync(join(home, "state.json"), "utf8");
          }
        });

        await daemon.flushQueuedWakeups(owner.id).catch(() => false);
        saveSpy.mockRestore();

        const diskAfterFlush = durable();
        await daemon.shutdown();
        if (mode === "checkpoint") {
          writeFileSync(join(home, "state.json"), firstCheckpoint ?? initialCheckpoint, "utf8");
        }

        const next = new Hq2Daemon({
          hq2Home: home,
          tmux: makeFakeTmux(),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => next.shutdown());
        await next.start({ listenSocket: false });
        const afterBoot = durable();

        const represented = (cur: ReturnType<typeof durable>) =>
          jobs.every((job) =>
            [...cur.queued, cur.active, ...cur.open].some(
              (v) => typeof v === "string" && v.includes(job),
            ),
          );
        expect(represented(diskAfterFlush)).toBe(true);
        expect(represented(afterBoot)).toBe(true);
        if (mode === "refused") {
          expect(afterBoot.queued).toEqual(jobs);
        }
        if (mode === "enter-unknown") {
          expect(afterBoot.queued).toEqual([]);
          expect(afterBoot.open).toHaveLength(1);
        }
      }
    });

    it("A105@5 #1 & #2 + Fable #260 #2: ignores user prompt wording when classifying tmux errors, gives every combined message a fair summary share, and preserves restoredFromBoot across silent requeues", async () => {
      for (const mode of ["ordinary-wording", "long-first", "empty-stderr-multiline"] as const) {
        const home = makeTempHome(`hq2-n1b-tmux-ack-${mode}-`);
        const tmux = makeFakeTmux();
        vi.spyOn(tmux, "hasSession").mockResolvedValue(true);
        const daemon = new Hq2Daemon({
          hq2Home: home,
          tmux,
          boardRouter: new BoardRouter({
            boardConfig: undefined,
            runner: async () => ({ stdout: JSON.stringify({ messages: [] }), stderr: "" }),
            useDirectHttp: false,
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => daemon.shutdown({ stopSessions: true }));
        await daemon.start({ listenSocket: false });

        const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
        const live = (await daemon.prepareAttachSession(owner.id)).session;
        live.status = "working";
        live.attachedClients = 1;
        live.harnessSessionId = undefined;

        const first =
          mode === "ordinary-wording"
            ? "Explain why the meeting request was refused with no such target"
            : mode === "empty-stderr-multiline"
              ? "Explain the tmux error: can't find pane"
              : `March ${"meeting notes ".repeat(45)}`;
        const second = "Schedule the April meeting";
        for (const text of [first, second]) {
          expect(
            (await daemon.sendInputToSession(owner.id, text, { source: { kind: "human" }, enter: true }))
              .queued,
          ).toBe(true);
        }

        live.status = "completed";
        live.attachedClients = 0;

        // Simulate TmuxController.run wrapping the literal prompt in its formatted Error message
        // (including empty stderr with multiline prompt text containing "can't find pane"; A105@6).
        const transport = Object.create(TmuxController.prototype) as TmuxController & {
          run: (args: string[]) => Promise<string>;
        };
        transport.run = async (args: string[]) => {
          const stderr = mode === "empty-stderr-multiline" ? "" : "acknowledgement lost";
          const err = new Error(
            `tmux -L private ${args.join(" ")} failed: ${stderr || "Command failed"}`,
          ) as Error & {
            tmuxStderr?: string;
            tmuxCode?: number;
          };
          err.tmuxStderr = stderr;
          err.tmuxCode = 1;
          throw err;
        };
        vi.spyOn(tmux, "sendText").mockImplementation((name, text, enter) =>
          transport.sendText(name, text, enter, { enterDelayMs: 0 }),
        );

        await daemon.flushQueuedWakeups(owner.id).catch(() => false);
        const disk = readDiskState(home);
        expect(disk.protocolQueues?.[owner.id] ?? []).toEqual([]);
        const open = (disk.interruptedTurns ?? []).filter((r) => !r.resolvedAt);
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ uncertainDispatch: true, manualInspectOnly: true });
        expect(open[0]!.summary.length).toBeLessThanOrEqual(500);
        expect(open[0]!.summary).toContain(first.slice(0, 5));
        expect(open[0]!.summary).toContain(second);

        // Verify `restoredFromBoot` survives takeQueuedPromptsSilent -> prependQueuedPromptsSilent
        daemon.protocolManager.restoreQueue(live, [{ text: "Boot prompt", source: { kind: "human" } }]);
        const taken = daemon.protocolManager.takeQueuedPromptsSilent(owner.id);
        expect(taken[0]?.restoredFromBoot).toBe(true);
        daemon.protocolManager.prependQueuedPromptsSilent(owner.id, taken);
        const takenAgain = daemon.protocolManager.takeQueuedPromptsSilent(owner.id);
        expect(takenAgain[0]?.restoredFromBoot).toBe(true);
      }
    });
  });

  describe("Batch I R24 & R25 — steered-turn durability & single-line follow-up note", () => {
    it("formatCombinedTurnSummary allocates fair shares within 500 chars so long earlier prompts never crowd out later steers", () => {
      const longFirst = `March ${"budget line ".repeat(45)}`;
      const shortSecond = "April forecast";
      const shortThird = "May expenses";
      const combined = formatCombinedTurnSummary([longFirst, shortSecond, shortThird], 500, "; ");
      expect(combined.length).toBeLessThanOrEqual(500);
      expect(combined).toContain("March");
      expect(combined).toContain(shortSecond);
      expect(combined).toContain(shortThird);
    });

    it("R24: single/multiple composer steers and explicit steerSession persist in activeAcceptedTurn and survive two restarts as ONE item with zero replays", async () => {
      for (const mode of ["composer-multi", "explicit-steer"] as const) {
        const home = makeTempHome(`hq2-r24-${mode}-`);
        const wires: string[] = [];
        const makeChild = () => {
          const child = new EventEmitter() as EventEmitter & {
            stdin: PassThrough;
            stdout: PassThrough;
            stderr: PassThrough;
            pid: number;
            exitCode: number | null;
            killed: boolean;
            kill: () => boolean;
          };
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.pid = 43434;
          child.exitCode = null;
          child.killed = false;
          let buf = "";
          child.stdin.on("data", (chunk: Buffer | string) => {
            buf += chunk.toString();
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as { type?: string; message?: { content?: string } };
              if (msg.type === "user" && typeof msg.message?.content === "string") {
                wires.push(msg.message.content);
              }
            }
          });
          child.kill = () => {
            child.exitCode = 0;
            child.killed = true;
            child.emit("close", 0, null);
            return true;
          };
          return child as unknown as ChildProcess;
        };

        const d1 = new Hq2Daemon({
          hq2Home: home,
          tmux: makeFakeTmux(),
          boardRouter: new BoardRouter({
            boardConfig: undefined,
            useDirectHttp: false,
            runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
          spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
        });
        await d1.start({ listenSocket: false });
        const owner = await d1.createSession({ name: "reader", harness: "claude", cwd: home });
        expect(
          (await d1.sendInputToSession(owner.id, "March inventory", { source: { kind: "human" }, enter: true }))
            .delivered,
        ).toBe(true);
        if (mode === "explicit-steer") {
          expect((await d1.steerSession(owner.id, "April forecast")).steered).toBe(true);
        } else {
          expect(
            (await d1.sendInputToSession(owner.id, "April forecast", { source: { kind: "human" }, enter: true }))
              .steered,
          ).toBe(true);
          expect(
            (await d1.sendInputToSession(owner.id, "May expenses", { source: { kind: "human" }, enter: true }))
              .steered,
          ).toBe(true);
        }

        // Verify state.json on disk already has every steered message before shutdown
        const preCrash = readDiskState(home).sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn;
        expect(preCrash?.summary).toContain("March inventory");
        expect(preCrash?.summary).toContain("April forecast");
        if (mode === "composer-multi") {
          expect(preCrash?.summary).toContain("May expenses");
        }
        await d1.shutdown();

        // Boot 1 & Boot 2 from persisted state
        const wiresBeforeBoots = wires.length;
        let firstRecordId: string | undefined;
        for (const boot of [1, 2]) {
          const dn = new Hq2Daemon({
            hq2Home: home,
            tmux: makeFakeTmux(),
            boardRouter: new BoardRouter({
              boardConfig: undefined,
              useDirectHttp: false,
              runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
            }),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
            spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
          });
          await dn.start({ listenSocket: false });
          const open = (dn.getSnapshot().interruptedTurns ?? []).filter(
            (r) => !r.resolvedAt && r.originalSessionId === owner.id,
          );
          expect(open).toHaveLength(1);
          if (boot === 1) firstRecordId = open[0]!.id;
          else expect(open[0]!.id).toBe(firstRecordId);
          expect(open[0]!.summary).toContain("March inventory");
          expect(open[0]!.summary).toContain("April forecast");
          if (mode === "composer-multi") {
            expect(open[0]!.summary).toContain("May expenses");
          }
          expect(wires.length).toBe(wiresBeforeBoots);
          await dn.shutdown();
        }
      }
    });

    it("R24: rolls back steered summary on definite pre-write refusal/rejection, but retains it on uncertain post-write drop", async () => {
      const home = makeTempHome("hq2-r24-rollback-");
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
      });
      await daemon.start({ listenSocket: false });
      cleanups.push(() => daemon.shutdown());

      const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
      const live = daemon.getSnapshot().sessions.find((s) => s.id === owner.id)!;
      live.activeAcceptedTurn = {
        kind: "direct",
        conversationId: `direct:${owner.id}`,
        channel: "",
        threadId: "",
        sourceMessageId: "direct:first",
        summary: "March inventory",
        baseSummary: "March inventory",
        startedAt: new Date().toISOString(),
      };

      // 1. Definite rejection after onBeforePromptWrite -> rolled back cleanly
      vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementationOnce(async (_s, _p, opts) => {
        opts?.onBeforePromptWrite?.();
        opts?.onSteerRollback?.();
        return { queued: false, steered: false, accepted: false, rejected: true, error: "rejected" };
      });
      const rejected = await daemon.sendInputToSession(owner.id, "Bad steer", {
        source: { kind: "human" },
        enter: true,
      });
      expect(rejected.rejected).toBe(true);
      expect(live.activeAcceptedTurn?.summary).toBe("March inventory");
      expect(live.activeAcceptedTurn?.steeredMessages).toBeUndefined();

      // 2. Post-write uncertain drop -> retained on activeAcceptedTurn
      vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementationOnce(async (_s, _p, opts) => {
        opts?.onBeforePromptWrite?.();
        return { queued: false, steered: false, dispatchOutcome: "uncertain", error: "eof" };
      });
      await daemon.sendInputToSession(owner.id, "Uncertain steer", {
        source: { kind: "human" },
        enter: true,
      });
      expect(live.activeAcceptedTurn?.summary).toBe("March inventory; Uncertain steer");
      expect(live.activeAcceptedTurn?.steeredMessages).toHaveLength(1);
    });

    it("R25: prepends ONE single-line context note on first explicit follow-up (immediate or queued), keeps raw summary, sends later messages verbatim, and never prepends on restoredFromBoot", async () => {
      const home = makeTempHome("hq2-r25-followup-");
      const wires: string[] = [];
      let activeChild: (EventEmitter & { finish: () => void }) | undefined;
      const makeChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          pid: number;
          exitCode: number | null;
          killed: boolean;
          finish: () => void;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 44444;
        child.exitCode = null;
        child.killed = false;
        let buf = "";
        child.stdin.on("data", (chunk: Buffer | string) => {
          buf += chunk.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as { type?: string; message?: { content?: string } };
            if (msg.type === "user" && typeof msg.message?.content === "string") {
              wires.push(msg.message.content);
            }
          }
        });
        child.finish = () => {
          child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", result: "ok" })}\n`);
        };
        child.kill = () => {
          child.exitCode = 0;
          child.killed = true;
          child.emit("close", 0, null);
          return true;
        };
        activeChild = child;
        return child as unknown as ChildProcess;
      };

      const d1 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d1.start({ listenSocket: false });
      const owner = await d1.createSession({ name: "reader", harness: "claude", cwd: home });
      await d1.sendInputToSession(owner.id, "March inventory", { source: { kind: "human" }, enter: true });
      await d1.sendInputToSession(owner.id, "April forecast", { source: { kind: "human" }, enter: true });
      await d1.shutdown();

      // Boot 2: interrupted turn is open; send first explicit follow-up, verify single-line R25 note + raw summary
      const d2 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d2.start({ listenSocket: false });
      cleanups.push(() => d2.shutdown());

      const beforeFollow = wires.length;
      const follow = "Look at the current result and continue.";
      const later = "Start the June inventory.";
      expect(
        (await d2.sendInputToSession(owner.id, follow, { source: { kind: "human" }, enter: true })).delivered,
      ).toBe(true);
      const sentFollow = wires[beforeFollow]!;
      const [firstLine, ...restLines] = sentFollow.split("\n\n");
      expect(firstLine).not.toContain("\n");
      expect(firstLine).toMatch(/interrupted/i);
      expect(firstLine).toMatch(/inspect/i);
      expect(firstLine).toContain("March inventory");
      expect(firstLine).toContain("April forecast");
      expect(restLines.join("\n\n")).toBe(follow);
      // Active turn summary stays raw (no boilerplate prefix leaked into state)
      expect(
        readDiskState(home).sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn?.summary,
      ).toBe(follow);

      activeChild!.finish();
      for (let i = 0; i < 100 && d2.protocolManager.isBusy(owner.id); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(d2.protocolManager.isBusy(owner.id)).toBe(false);
      expect(
        (d2.getSnapshot().interruptedTurns ?? []).filter((r) => !r.resolvedAt && r.originalSessionId === owner.id),
      ).toHaveLength(0);

      // Second ordinary request arrives strictly verbatim
      expect(
        (await d2.sendInputToSession(owner.id, later, { source: { kind: "human" }, enter: true })).delivered,
      ).toBe(true);
      expect(wires[beforeFollow + 1]).toBe(later);

      // R26: transcript & streams JSONL keep the operator's exact raw words out of the bubble (no `[hq2 note: ...]`)
      const transcript = await d2.getSessionTranscript(owner.id);
      const diskItems: typeof transcript.items = readFileSync(
        join(home, "streams", `${owner.id}.items.jsonl`),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      for (const items of [transcript.items, diskItems]) {
        const humanTexts = items.flatMap((item) =>
          item.kind === "user" && item.source?.kind === "human" ? [item.text] : [],
        );
        expect(humanTexts.slice(-2)).toEqual([follow, later]);
        expect(humanTexts.some((t) => t.includes("[hq2 note:"))).toBe(false);
        expect(items.some((item) => item.kind === "notice" && /interrupted/i.test(item.text))).toBe(true);
      }
    });

    it("A106@2 #1: earlier thread reply does not settle a newer steered correction (even on same-ms timestamp), later reply settles it, and a refused steer preserves prior completion", async () => {
      const home = makeTempHome("hq2-r24-thread-order-");
      const makeChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          pid: number;
          exitCode: number | null;
          killed: boolean;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 45454;
        child.exitCode = null;
        child.killed = false;
        child.kill = () => {
          child.exitCode = 0;
          child.killed = true;
          child.emit("close", 0, null);
          return true;
        };
        return child as unknown as ChildProcess;
      };

      const d1 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d1.start({ listenSocket: false });
      const owner = await d1.createSession({ name: "reader", harness: "claude", cwd: home });
      const conversationId = `standalone:${owner.id}`;
      const rootPost = await d1.sendLocalConversationPost({ conversationId, text: "March inventory" });
      const threadId = rootPost.message.id;

      // Owner replies to March while turn is still running -> replied=true
      await d1.replyBoardThread(threadId, "March count done.", { asProfile: owner.boardProfile });
      const liveSession = d1.getSnapshot().sessions.find((s) => s.id === owner.id)!;
      expect(liveSession.activeAcceptedTurn?.replied).toBe(true);

      // A refused steer preserves prior completion evidence (`replied=true`)
      vi.spyOn(d1.protocolManager, "tryNativeSteerOutcome").mockResolvedValueOnce({
        status: "rejected",
        error: "rejected",
      });
      await d1.sendLocalConversationPost({ conversationId, threadId, text: "Refused steer" });
      expect(liveSession.activeAcceptedTurn?.replied).toBe(true);

      // Accepted steer resets `replied` to false
      const correction = await d1.sendLocalConversationPost({
        conversationId,
        threadId,
        text: "April forecast",
      });
      expect(correction.steeredSessionIds).toContain(owner.id);
      expect(liveSession.activeAcceptedTurn?.replied).toBe(false);

      // Force identical createdAt timestamps between the earlier reply and April to prove stored order wins
      const local = d1.workspaceStore.findLocalThread(threadId)!;
      const sameTs = "2026-12-13T02:00:00.000Z";
      for (const r of local.thread.replies) r.createdAt = sameTs;
      d1.workspaceStore.save();
      await d1.shutdown();

      // Restart: earlier reply MUST NOT settle April
      const d2 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d2.start({ listenSocket: false });
      cleanups.push(() => d2.shutdown());
      const open = (d2.getSnapshot().interruptedTurns ?? []).filter(
        (r) => !r.resolvedAt && r.threadId === threadId,
      );
      expect(open).toHaveLength(1);
      expect(open[0]!.summary).toContain("April forecast");
    });

    it("A106@2 #2: explicit operator follow-up steered into a running restoredFromBoot turn carries the R25 note and resolves March (and restores March on refusal)", async () => {
      const home = makeTempHome("hq2-r25-busy-followup-");
      const wires: string[] = [];
      const makeChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          pid: number;
          exitCode: number | null;
          killed: boolean;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 46464;
        child.exitCode = null;
        child.killed = false;
        let buf = "";
        child.stdin.on("data", (chunk: Buffer | string) => {
          buf += chunk.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as { type?: string; message?: { content?: string } };
            if (msg.type === "user" && typeof msg.message?.content === "string") {
              wires.push(msg.message.content);
            }
          }
        });
        child.kill = () => {
          child.exitCode = 0;
          child.killed = true;
          child.emit("close", 0, null);
          return true;
        };
        return child as unknown as ChildProcess;
      };

      const d1 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d1.start({ listenSocket: false });
      const owner = await d1.createSession({ name: "reader", harness: "claude", cwd: home });
      await d1.sendInputToSession(owner.id, "March inventory", { source: { kind: "human" }, enter: true });
      await d1.sendInputToSession(owner.id, "April forecast", {
        source: { kind: "human" },
        enter: true,
        delivery: "queue",
      });
      await d1.shutdown();

      // Boot 2: April drains from restoredFromBoot while March stays open
      const d2 = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await d2.start({ listenSocket: false });
      cleanups.push(() => d2.shutdown());
      for (let i = 0; i < 100 && !wires.includes("April forecast"); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(wires).toContain("April forecast");
      expect(d2.protocolManager.isBusy(owner.id)).toBe(true);
      expect(
        (d2.getSnapshot().interruptedTurns ?? []).filter((r) => !r.resolvedAt && r.originalSessionId === owner.id),
      ).toHaveLength(1);

      // Refused busy steer MUST restore March as unresolved
      vi.spyOn(d2.protocolManager, "sendMessage").mockImplementationOnce(async (_s, _p, opts) => {
        opts?.onBeforePromptWrite?.();
        opts?.onSteerRollback?.();
        return { queued: false, steered: false, accepted: false, rejected: true, error: "rejected" };
      });
      await d2.sendInputToSession(owner.id, "Refused follow-up", { source: { kind: "human" }, enter: true });
      expect(
        (d2.getSnapshot().interruptedTurns ?? []).filter((r) => !r.resolvedAt && r.originalSessionId === owner.id),
      ).toHaveLength(1);

      // Accepted busy steer carries R25 note and resolves March
      const follow = "Look at the current result and continue.";
      const res = await d2.sendInputToSession(owner.id, follow, { source: { kind: "human" }, enter: true });
      expect(res.steered).toBe(true);
      const lastWire = wires[wires.length - 1]!;
      expect(lastWire.endsWith(follow)).toBe(true);
      expect(lastWire).toContain("March inventory");
      expect(lastWire).toMatch(/interrupted/i);
      expect(lastWire).toMatch(/inspect/i);
      expect(
        (d2.getSnapshot().interruptedTurns ?? []).filter((r) => !r.resolvedAt && r.originalSessionId === owner.id),
      ).toHaveLength(0);
    });

    it("A106@3 #1 & #2: delayed hosted reply ack does not clear a newer steered correction, and overlapping direct follow-ups carry the R25 note strictly once", async () => {
      // 1. Hosted delayed-ack case
      const hostedHome = makeTempHome("hq2-r24-hosted-delay-");
      const makeChild = (wires: string[]) => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          pid: number;
          exitCode: number | null;
          killed: boolean;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 47474;
        child.exitCode = null;
        child.killed = false;
        let buf = "";
        child.stdin.on("data", (chunk: Buffer | string) => {
          buf += chunk.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as { type?: string; message?: { content?: string } };
            if (msg.type === "user" && typeof msg.message?.content === "string") {
              wires.push(msg.message.content);
            }
          }
        });
        child.kill = () => {
          child.exitCode = 0;
          child.killed = true;
          child.emit("close", 0, null);
          return true;
        };
        return child as unknown as ChildProcess;
      };

      const hostedWires: string[] = [];
      const dh1 = new Hq2Daemon({
        hq2Home: hostedHome,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild(hostedWires)) as unknown as SpawnProcessFn,
      });
      await dh1.start({ listenSocket: false });
      const owner = await dh1.createSession({ name: "reader", harness: "claude", cwd: hostedHome });
      const threadId = "hosted-thread-delay";
      const channel = "hq/test-hosted";
      const sendWake = (id: string, text: string) => {
        const createdAt = new Date().toISOString();
        return dh1.sendWakeupToSession(
          owner.id,
          {
            id: `wake-${id}`,
            messageId: id,
            channel,
            threadId,
            reason: "mention",
            isHuman: true,
            author: "operator",
            receivedAt: createdAt,
            summary: text,
            messages: [{ id, author: "operator", text, createdAt }],
          },
          text,
        );
      };
      expect((await sendWake("m1", "March inventory")).delivered).toBe(true);
      let releaseAck!: () => void;
      let posted!: () => void;
      const postedP = new Promise<void>((r) => {
        posted = r;
      });
      const ackP = new Promise<void>((r) => {
        releaseAck = r;
      });
      dh1.boardRouter.hasThreadParticipants = () => true;
      dh1.boardRouter.replyToThread = async (params) => {
        posted();
        await ackP;
        return {
          id: "reply-1",
          channel,
          threadId,
          parentId: threadId,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { name: "reader", profile: owner.boardProfile },
        };
      };
      const pendingReply = dh1.replyBoardThread(threadId, "March answer.", {
        asProfile: owner.boardProfile,
      });
      await postedP;
      expect((await sendWake("m2", "April forecast")).steered).toBe(true);
      releaseAck();
      await pendingReply;
      // Delayed ack for March MUST NOT mark the newer April steer as replied
      expect(
        dh1.getSnapshot().sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn?.replied,
      ).toBe(false);
      await dh1.shutdown();

      // 2. Concurrent overlapping direct follow-ups case
      const overlapHome = makeTempHome("hq2-r25-overlap-");
      const overlapWires: string[] = [];
      const do1 = new Hq2Daemon({
        hq2Home: overlapHome,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild(overlapWires)) as unknown as SpawnProcessFn,
      });
      await do1.start({ listenSocket: false });
      const s2 = await do1.createSession({ name: "reader", harness: "claude", cwd: overlapHome });
      await do1.sendInputToSession(s2.id, "March inventory", { source: { kind: "human" }, enter: true });
      await do1.sendInputToSession(s2.id, "April forecast", {
        source: { kind: "human" },
        enter: true,
        delivery: "queue",
      });
      await do1.shutdown();

      const do2 = new Hq2Daemon({
        hq2Home: overlapHome,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild(overlapWires)) as unknown as SpawnProcessFn,
      });
      await do2.start({ listenSocket: false });
      cleanups.push(() => do2.shutdown());
      for (let i = 0; i < 100 && !overlapWires.includes("April forecast"); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const before = overlapWires.length;
      const [r1, r2] = await Promise.all([
        do2.sendInputToSession(s2.id, "Look at the current result and continue.", {
          source: { kind: "human" },
          enter: true,
        }),
        do2.sendInputToSession(s2.id, "Start the June inventory.", {
          source: { kind: "human" },
          enter: true,
        }),
      ]);
      expect(r1.steered).toBe(true);
      expect(r2.steered).toBe(true);
      expect(overlapWires[before]).toContain("March inventory");
      expect(overlapWires[before]).toMatch(/interrupted/i);
      expect(overlapWires[before + 1]).toBe("Start the June inventory.");
    });

    it("A106@4: stale hosted reply ack after native agent exit keeps interrupted April item open, while current-reply and owner-after-exit close it", async () => {
      for (const mode of ["stale-ack", "current-reply", "owner-after-exit"] as const) {
        const home = makeTempHome(`hq2-a106v4-${mode}-`);
        let activeChild!: EventEmitter & { exitCode: number | null; killed: boolean; kill: () => boolean };
        const makeChild = () => {
          const child = new EventEmitter() as EventEmitter & {
            stdin: PassThrough;
            stdout: PassThrough;
            stderr: PassThrough;
            pid: number;
            exitCode: number | null;
            killed: boolean;
            kill: () => boolean;
          };
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.pid = 48484;
          child.exitCode = null;
          child.killed = false;
          child.kill = () => {
            child.exitCode = 0;
            child.killed = true;
            child.emit("close", 0, null);
            return true;
          };
          activeChild = child;
          return child as unknown as ChildProcess;
        };

        const daemon = new Hq2Daemon({
          hq2Home: home,
          tmux: makeFakeTmux(),
          boardRouter: new BoardRouter({
            boardConfig: undefined,
            useDirectHttp: false,
            runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
          }),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
          spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
        });
        await daemon.start({ listenSocket: false });
        cleanups.push(() => daemon.shutdown());

        const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
        const threadId = `hosted-exit-${mode}`;
        const channel = "hq/test-exit";
        const sendWake = (id: string, text: string) => {
          const createdAt = new Date().toISOString();
          return daemon.sendWakeupToSession(
            owner.id,
            {
              id: `wake-${id}`,
              messageId: id,
              channel,
              threadId,
              reason: "mention",
              isHuman: true,
              author: "operator",
              receivedAt: createdAt,
              summary: text,
              messages: [{ id, author: "operator", text, createdAt }],
            },
            text,
          );
        };
        expect((await sendWake("m1", "March inventory")).delivered).toBe(true);

        let posted!: () => void;
        let releaseAck!: () => void;
        const postedP = new Promise<void>((r) => {
          posted = r;
        });
        const ackP = new Promise<void>((r) => {
          releaseAck = r;
        });
        daemon.boardRouter.hasThreadParticipants = () => true;
        daemon.boardRouter.replyToThread = async (params) => {
          posted();
          await ackP;
          return {
            id: "owner-reply",
            channel,
            threadId,
            parentId: threadId,
            text: params.text,
            createdAt: new Date().toISOString(),
            by: { name: "reader", profile: owner.boardProfile },
          };
        };

        let pending: Promise<unknown> | undefined;
        if (mode === "stale-ack") {
          pending = daemon.replyBoardThread(threadId, "March answer.", {
            asProfile: owner.boardProfile,
          });
          await postedP;
        }
        expect((await sendWake("m2", "April forecast")).steered).toBe(true);
        if (mode === "current-reply") {
          pending = daemon.replyBoardThread(threadId, "April answer.", {
            asProfile: owner.boardProfile,
          });
          await postedP;
        }

        // Native child exits while daemon stays alive
        activeChild.exitCode = 1;
        activeChild.emit("exit", 1, null);
        activeChild.emit("close", 1, null);
        const openNow = () =>
          (daemon.getSnapshot().interruptedTurns ?? []).filter(
            (r) => !r.resolvedAt && r.threadId === threadId,
          );
        for (let i = 0; i < 100 && openNow().length === 0; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(openNow()).toHaveLength(1);
        expect(openNow()[0]!.summary).toContain("April forecast");

        if (mode === "owner-after-exit") {
          pending = daemon.replyBoardThread(threadId, "Recovery answer.", {
            asProfile: owner.boardProfile,
          });
          await postedP;
        }
        releaseAck();
        await pending;

        if (mode === "stale-ack") {
          expect(openNow()).toHaveLength(1);
          expect(openNow()[0]!.summary).toContain("April forecast");
        } else {
          expect(openNow()).toHaveLength(0);
        }
      }
    });

    it("A106@5: stale March ack during resumed owner recovery does not close an existing record updated with April after a second exit", async () => {
      const home = makeTempHome("hq2-a106v5-resumed-");
      let activeChild!: EventEmitter & { exitCode: number | null; killed: boolean; kill: () => boolean };
      const makeChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          pid: number;
          exitCode: number | null;
          killed: boolean;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 49494;
        child.exitCode = null;
        child.killed = false;
        child.kill = () => {
          child.exitCode = 0;
          child.killed = true;
          child.emit("close", 0, null);
          return true;
        };
        activeChild = child;
        return child as unknown as ChildProcess;
      };

      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: undefined,
          useDirectHttp: false,
          runner: async () => ({ stdout: '{"messages":[]}', stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
        spawnProtocolProcess: (() => makeChild()) as unknown as SpawnProcessFn,
      });
      await daemon.start({ listenSocket: false });
      cleanups.push(() => daemon.shutdown());

      const owner = await daemon.createSession({ name: "reader", harness: "claude", cwd: home });
      const threadId = "hosted-resumed-owner";
      const channel = "hq/test-resumed";
      const sendWake = (id: string, text: string) => {
        const createdAt = new Date().toISOString();
        return daemon.sendWakeupToSession(
          owner.id,
          {
            id: `wake-${id}`,
            messageId: id,
            channel,
            threadId,
            reason: "mention",
            isHuman: true,
            author: "operator",
            receivedAt: createdAt,
            summary: text,
            messages: [{ id, author: "operator", text, createdAt }],
          },
          text,
        );
      };
      expect((await sendWake("m1", "March inventory")).delivered).toBe(true);

      // Initial crash creates the interrupted record
      activeChild.exitCode = 1;
      activeChild.emit("close", 1, null);
      const openNow = () =>
        (daemon.getSnapshot().interruptedTurns ?? []).filter(
          (r) => !r.resolvedAt && r.threadId === threadId,
        );
      for (let i = 0; i < 100 && openNow().length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(openNow()).toHaveLength(1);
      const origRecordId = openNow()[0]!.id;

      // Resume owner -> recovery turn starts owning the same record
      await daemon.startSession(owner.id);
      for (
        let i = 0;
        i < 100 &&
        daemon.getSnapshot().sessions.find((s) => s.id === owner.id)?.activeAcceptedTurn
          ?.recoveryRecordId !== origRecordId;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }

      let posted!: () => void;
      let releaseAck!: () => void;
      const postedP = new Promise<void>((r) => {
        posted = r;
      });
      const ackP = new Promise<void>((r) => {
        releaseAck = r;
      });
      daemon.boardRouter.hasThreadParticipants = () => true;
      daemon.boardRouter.replyToThread = async (params) => {
        posted();
        await ackP;
        return {
          id: "owner-reply",
          channel,
          threadId,
          parentId: threadId,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { name: "reader", profile: owner.boardProfile },
        };
      };

      // Owner begins March reply, then April steers, then child exits again before March ack returns
      const pending = daemon.replyBoardThread(threadId, "March answer.", {
        asProfile: owner.boardProfile,
      });
      await postedP;
      expect((await sendWake("m2", "April forecast")).steered).toBe(true);
      activeChild.exitCode = 1;
      activeChild.emit("exit", 1, null);
      activeChild.emit("close", 1, null);
      for (
        let i = 0;
        i < 100 && !openNow().some((r) => r.summary.includes("April forecast"));
        i++
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(openNow()).toHaveLength(1);
      expect(openNow()[0]!.id).toBe(origRecordId);

      // Releasing the stale March ack MUST keep the updated April record open
      releaseAck();
      await pending;
      expect(openNow()).toHaveLength(1);
      expect(openNow()[0]!.id).toBe(origRecordId);
      expect(openNow()[0]!.summary).toContain("April forecast");
    });

    it("Batch J R26 (A107@2): refusal before native launch emits no INTERRUPTED_NOTE_NOTICE", async () => {
      const { ProtocolSessionManager, INTERRUPTED_NOTE_NOTICE } = await import(
        "../src/daemon/protocol-runner.js"
      );
      const home = mkdtempSync(join(tmpdir(), "hq2-r26-pre-launch-"));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      let launched = 0;
      const session = {
        id: "reader",
        name: "reader",
        harness: "claude" as const,
        host: "local",
        cwd: home,
        runtimeMode: "protocol" as const,
        settings: {},
        status: "completed" as const,
        queuedWakeups: [],
      } as unknown as AgentSession;
      const manager = new ProtocolSessionManager(
        {
          buildCommand: async () => {
            throw new Error("fixture: harness unavailable");
          },
          onSessionPersisted() {},
          onSessionIdDiscovered() {},
          onModelDiscovered() {},
          onStatusChange() {},
          onQueueChanged() {},
          onTurnCompleted() {},
        },
        {
          hq2Home: home,
          spawnProcess() {
            launched += 1;
            throw new Error("unexpected spawn");
          },
        },
      );
      const res = await manager.sendMessage(session, "Continue the audit", {
        source: { kind: "human" },
        formatFreshTurnPrompt: (s) => `[hq2 note: inspect the prior turn]\n\n${s}`,
      });
      expect(res.dispatchOutcome).toBe("pre_prompt_failed");
      expect(launched).toBe(0);
      const items = manager.getTranscript(session).items;
      expect(items.some((i) => i.kind === "notice" && i.text === INTERRUPTED_NOTE_NOTICE)).toBe(false);
    });
  });
});
