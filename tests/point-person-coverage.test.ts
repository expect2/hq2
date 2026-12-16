import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { harnessQuotaKey } from "../src/shared/quota.js";
import type {
  AgentSession,
  BoardMessage,
  DaemonSnapshot,
  HarnessQuotaState,
  Hq2DaemonState,
  Team,
} from "../src/shared/protocol.js";
import {
  collectDisconnectedHosts,
  DEFAULT_POINT_PERSON_RANKING,
  isSessionUnavailableForPointPerson,
  resolveConversationPointPersonDetails,
  resolveHumanMessageRecipients,
  teamConversationId,
} from "../src/shared/workspace.js";
import { buildActivityItems, resolveComposerAudience } from "../src/tui/redesign/model.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempHome(prefix = "hq2-pp-cov-"): string {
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

async function waitForPausedMarker(
  worker: ReturnType<typeof spawn>,
  markerPath: string,
  stderrChunks: string[],
  timeoutMs = 20_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(markerPath)) {
      const content = readFileSync(markerPath, "utf8");
      if (content.length > 0) return content;
    }
    if (worker.exitCode !== null || worker.signalCode !== null) {
      throw new Error(
        `Worker exited before writing ${markerPath} (code=${worker.exitCode}, signal=${worker.signalCode}): ${stderrChunks.join("").trim()}`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${markerPath} (worker exitCode=${worker.exitCode}, signal=${worker.signalCode}): ${stderrChunks.join("").trim()}`,
  );
}

function makeFakeTmux(
  sentLog?: Array<{ session: string; text: string }>,
  liveSessionNames: string[] = ["hq2-s-fable", "hq2-s-neon", "hq2-s-astra"],
): TmuxController {
  return {
    listSessions: async () =>
      liveSessionNames.map((name) => ({ name, attachedClients: 0, paneDead: false })),
    hasSession: async (name: string) => liveSessionNames.includes(name),
    createSession: async () => {},
    killSession: async () => {},
    sendText: async (session: string, text: string) => {
      sentLog?.push({ session, text });
    },
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  const now = new Date().toISOString();
  const id = overrides.id ?? "sess-1";
  const name = overrides.name ?? "fable";
  return {
    id,
    name,
    teamId: "team-improve",
    boardProfile: `hq2-improve-${name}`,
    host: "local",
    harness: "claude",
    settings: { model: "claude-opus-4-6-fable", effort: "high" },
    model: "claude-opus-4-6-fable",
    cwd: "/tmp/repo",
    tmuxSession: `hq2-${id}`,
    runtimeMode: "interactive",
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

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "team-improve",
    name: "hq2-improve",
    boardChannel: "hq/hq2-improve",
    cwd: "/tmp/repo",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeTrio() {
  const team = makeTeam();
  const fable = makeSession({
    id: "s-fable",
    name: "fable",
    boardProfile: "hq2-improve-fable",
    harness: "claude",
    model: "claude-opus-4-6-fable",
    settings: { model: "claude-opus-4-6-fable", effort: "high" },
  });
  const neon = makeSession({
    id: "s-neon",
    name: "neon",
    boardProfile: "hq2-improve-neon",
    harness: "agy",
    model: "gemini-4-neon",
    settings: { model: "gemini-4-neon", effort: "high" },
  });
  const astra = makeSession({
    id: "s-astra",
    name: "astra",
    boardProfile: "hq2-improve-astra",
    harness: "codex",
    model: "gpt-6.2-astra",
    settings: { model: "gpt-6.2-astra", effort: "high" },
  });
  return { team, fable, neon, astra };
}

function seedState(home: string, state: Partial<Hq2DaemonState>) {
  mkdirSync(home, { recursive: true });
  const full: Hq2DaemonState = {
    version: 1,
    sessions: [],
    teams: [],
    hosts: [],
    ...state,
  };
  writeFileSync(join(home, "state.json"), JSON.stringify(full, null, 2), "utf8");
}

function createTestDaemon(
  home: string,
  opts?: {
    sentLog?: Array<{ session: string; text: string }>;
    boardPosts?: Array<{ channel: string; text: string }>;
    boardConfigured?: boolean;
    tmux?: TmuxController;
    hostAlias?: string;
  },
) {
  const boardPosts = opts?.boardPosts ?? [];
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(
      {
        ...(opts?.boardConfigured ? { board: { url: "https://board.test.local" } } : {}),
        quota: {
          notifyTeamChannel: Boolean(opts?.boardConfigured),
          autoResumeOnReset: false,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  const runner = vi.fn(async (_cmd: string, args: string[]) => {
    if (args[0] === "board" && args[1] === "post") {
      const channel = args[2] ?? "hq/hq2-improve";
      const text = args[3] ?? "";
      boardPosts.push({ channel, text });
      return {
        stdout: JSON.stringify({
          message: {
            id: `msg_notice_${boardPosts.length}`,
            channel,
            text,
            createdAt: new Date().toISOString(),
            by: { profile: "hq2" },
          },
        }),
        stderr: "",
      };
    }
    return { stdout: JSON.stringify({ messages: [] }), stderr: "" };
  });

  const boardRouter = new BoardRouter({
    boardConfig: opts?.boardConfigured ? { url: "https://board.test.local" } : undefined,
    runner,
    useDirectHttp: false,
  });

  const daemon = new Hq2Daemon({
    hq2Home: home,
    hostAlias: opts?.hostAlias,
    tmux: opts?.tmux ?? makeFakeTmux(opts?.sentLog),
    boardRouter,
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
  });
  cleanups.push(() => daemon.shutdown());
  return { daemon, boardPosts, runner };
}

describe("A49@1 Automatic Point-Person Quota Failover & Restoration", () => {
  it("Scenario 1: Fable hits quota while Neon is working -> untagged queues on Neon, explicit @fable stays on Fable, one-line handoff notice posted once", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    neon.status = "working";
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    const sentLog: Array<{ session: string; text: string }> = [];
    const boardPosts: Array<{ channel: string; text: string }> = [];
    const { daemon } = createTestDaemon(home, { sentLog, boardPosts, boardConfigured: true });
    await daemon.start({ listenSocket: false });

    const resetsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await daemon.handleSessionQuotaSignal(
      fable.id,
      {
        severity: "exhausted",
        harness: "claude",
        bucket: "fable",
        resetsAt,
        resetConfidence: "exact",
        window: "seven_day_overage_included",
        message: "Fable limit reached",
      },
      { activeTurnPrompt: "Review PR #42" },
    );

    // One-line handoff notice included in the deduplicated [quota] notice
    expect(boardPosts.length).toBe(1);
    expect(boardPosts[0]!.text).toContain(
      "Point person temporarily covered by neon until fable recovers.",
    );

    // Duplicate exhaustion signal in the same window must NOT emit a second transition notice
    await daemon.handleSessionQuotaSignal(
      fable.id,
      {
        severity: "exhausted",
        harness: "claude",
        bucket: "fable",
        resetsAt,
        resetConfidence: "exact",
        window: "seven_day_overage_included",
        message: "Fable limit reached",
      },
      {},
    );
    expect(boardPosts.length).toBe(1);

    // Clear any team notice wakeup on Neon so we can cleanly inspect human message routing
    const snapBefore = daemon.getSnapshot();
    const neonBefore = snapBefore.sessions.find((s) => s.id === neon.id)!;
    neonBefore.queuedWakeups = [];

    // 1a. Untagged human message -> queues on Neon (which is working) with addressedToRole: true
    const untaggedMsg: BoardMessage = {
      id: "msg_untagged_1",
      channel: team.boardChannel,
      text: "Can someone check the build failure?",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const untaggedWakeups = daemon.boardRouter.evaluateWakeups(
      [untaggedMsg],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      daemon.buildWorkspaceRoutingContext(),
    );
    expect(untaggedWakeups).toHaveLength(1);
    expect(untaggedWakeups[0]!.sessionId).toBe(neon.id);
    expect(untaggedWakeups[0]!.event.addressedToRole).toBe(true);
    expect(untaggedWakeups[0]!.event.roleConversationId).toBe(teamConversationId(team.id));

    await daemon.sendWakeupToSession(untaggedWakeups[0]!.sessionId, untaggedWakeups[0]!.event);
    const neonAfter = daemon.getSnapshot().sessions.find((s) => s.id === neon.id)!;
    expect(neonAfter.queuedWakeups.some((w) => w.messageId === "msg_untagged_1")).toBe(true);

    // 1b. Explicit @fable message -> stays addressed strictly to Fable (never redirected to Neon!)
    const explicitMsg: BoardMessage = {
      id: "msg_explicit_fable",
      channel: team.boardChannel,
      text: "@fable please double check this once you are back",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const explicitWakeups = daemon.boardRouter.evaluateWakeups(
      [explicitMsg],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      daemon.buildWorkspaceRoutingContext(),
    );
    expect(explicitWakeups).toHaveLength(1);
    expect(explicitWakeups[0]!.sessionId).toBe(fable.id);
    expect(explicitWakeups[0]!.event.addressedToRole).toBeUndefined();

    await daemon.sendWakeupToSession(explicitWakeups[0]!.sessionId, explicitWakeups[0]!.event);
    const fableAfter = daemon.getSnapshot().sessions.find((s) => s.id === fable.id)!;
    expect(fableAfter.queuedWakeups.some((w) => w.messageId === "msg_explicit_fable")).toBe(true);
  });

  it("Scenario 2: Shared exhausted model bucket skips both (even sibling working); warning causes no handoff; probing keeps cover; disconnected remote host skipped", () => {
    const team = makeTeam();
    const fable1 = makeSession({
      id: "s-fable-1",
      name: "fable",
      harness: "claude",
      model: "claude-opus-4-6-fable",
      status: "quota_limited",
    });
    const fable2 = makeSession({
      id: "s-fable-2",
      name: "fable-two",
      harness: "claude",
      model: "claude-opus-4-6-fable",
      status: "working", // Still displays working!
    });
    const neon = makeSession({
      id: "s-neon",
      name: "neon",
      harness: "agy",
      model: "gemini-4-neon",
      status: "completed",
    });
    const remoteAstra = makeSession({
      id: "s-astra-remote",
      name: "astra",
      host: "builder",
      harness: "codex",
      model: "gpt-6.2-astra",
      status: "completed",
    });

    const quotas: Record<string, HarnessQuotaState> = {
      [harnessQuotaKey("local", "claude", "fable")]: {
        host: "local",
        harness: "claude",
        bucket: "fable",
        state: "exhausted",
        detectedAt: new Date().toISOString(),
      },
      [harnessQuotaKey("local", "agy")]: {
        host: "local",
        harness: "agy",
        state: "warning",
        utilizationPct: 92,
        detectedAt: new Date().toISOString(),
      },
    };

    // 2a. Both Fable siblings share exhausted bucket -> both skipped; Neon has warning -> stays eligible & covers!
    const details = resolveConversationPointPersonDetails({
      conversationId: teamConversationId(team.id),
      participants: [fable1, fable2, neon],
      ranking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: quotas,
    });
    expect(details.designated?.id).toBe(fable1.id);
    expect(details.effective?.id).toBe(neon.id);
    expect(details.isFallback).toBe(true);
    expect(details.fallbackReason).toBe("quota_limited");
    expect(details.waitingForPointPerson).toBe(false);

    // 2b. Warning alone on designated point person causes ZERO handoff
    const warningOnlyQuotas: Record<string, HarnessQuotaState> = {
      [harnessQuotaKey("local", "claude", "fable")]: {
        host: "local",
        harness: "claude",
        bucket: "fable",
        state: "warning",
        utilizationPct: 95,
        detectedAt: new Date().toISOString(),
      },
    };
    const healthyFable = { ...fable1, status: "completed" as const };
    const warnDetails = resolveConversationPointPersonDetails({
      conversationId: teamConversationId(team.id),
      participants: [healthyFable, neon],
      ranking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: warningOnlyQuotas,
    });
    expect(warnDetails.effective?.id).toBe(healthyFable.id);
    expect(warnDetails.isFallback).toBe(false);

    // 2c. Pending recovery probe keeps cover active even after quota bucket cleared!
    const probingDetails = resolveConversationPointPersonDetails({
      conversationId: teamConversationId(team.id),
      participants: [healthyFable, neon],
      ranking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: {},
      probingQuotaKeys: [harnessQuotaKey("local", "claude", "fable")],
    });
    expect(probingDetails.designated?.id).toBe(healthyFable.id);
    expect(probingDetails.effective?.id).toBe(neon.id);
    expect(probingDetails.isFallback).toBe(true);
    expect(probingDetails.fallbackReason).toBe("quota_limited");

    // 2d. Disconnected remote host is skipped even if last snapshot showed `completed`
    const disconnectedHosts = collectDisconnectedHosts([
      { alias: "local", status: "connected" },
      { alias: "builder", status: "offline" },
    ]);
    expect(
      isSessionUnavailableForPointPerson(remoteAstra, { disconnectedHosts }),
    ).toEqual({ unavailable: true, reason: "disconnected" });

    const remoteDetails = resolveConversationPointPersonDetails({
      conversationId: teamConversationId(team.id),
      participants: [fable1, remoteAstra],
      overrideSessionId: remoteAstra.id,
      ranking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: quotas,
      disconnectedHosts,
    });
    expect(remoteDetails.designated?.id).toBe(remoteAstra.id);
    expect(remoteDetails.effective).toBeUndefined();
    expect(remoteDetails.waitingForPointPerson).toBe(true);
    expect(remoteDetails.fallbackReason).toBe("disconnected");
  });

  it("Scenario 3: Fable recovers while Neon is answering -> Neon keeps dispatched turn, next unassigned goes to Fable; manual pin to Astra takes precedence and survives restart", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    const sentLog: Array<{ session: string; text: string }> = [];
    const { daemon } = createTestDaemon(home, { sentLog });
    await daemon.start({ listenSocket: false });

    // Exhaust Fable
    await daemon.handleSessionQuotaSignal(
      fable.id,
      {
        severity: "exhausted",
        harness: "claude",
        bucket: "fable",
        resetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        message: "Fable limit reached",
      },
      {},
    );

    // Send first untagged message -> immediately dispatches to Neon (putting Neon into working)
    const firstMsg: BoardMessage = {
      id: "msg_turn_1",
      channel: team.boardChannel,
      text: "First question while Fable is paused",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const firstWakeups = daemon.boardRouter.evaluateWakeups(
      [firstMsg],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      daemon.buildWorkspaceRoutingContext(),
    );
    expect(firstWakeups[0]?.sessionId).toBe(neon.id);
    await daemon.sendWakeupToSession(firstWakeups[0]!.sessionId, firstWakeups[0]!.event);
    expect(sentLog.some((s) => s.session === neon.tmuxSession && s.text.includes("First question"))).toBe(
      true,
    );

    // Fable recovers while Neon is still answering (`working`)
    await daemon.clearHarnessQuota("claude", "local", { bucket: "fable", resume: false });

    // Already-dispatched msg_turn_1 stays committed to Neon (re-sending to Fable is refused!)
    const dupCheck = await daemon.sendWakeupToSession(fable.id, firstWakeups[0]!.event);
    expect(dupCheck.delivered).toBe(false);
    expect(dupCheck.alreadyClaimed).toBe("delivered");

    // Next unassigned question goes back to Fable!
    const secondMsg: BoardMessage = {
      id: "msg_turn_2",
      channel: team.boardChannel,
      text: "Second question after Fable recovers",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const secondWakeups = daemon.boardRouter.evaluateWakeups(
      [secondMsg],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      daemon.buildWorkspaceRoutingContext(),
    );
    expect(secondWakeups[0]?.sessionId).toBe(fable.id);

    // Now exhaust Fable again and manually pin Astra during the outage
    await daemon.handleSessionQuotaSignal(
      fable.id,
      {
        severity: "exhausted",
        harness: "claude",
        bucket: "fable",
        resetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        message: "Fable limit reached again",
      },
      {},
    );
    await daemon.handleRpcRequest("workspace.setPointPerson", {
      conversationId: teamConversationId(team.id),
      sessionId: astra.id,
    });
    expect(daemon.resolvePointPersonForConversation(teamConversationId(team.id)).effective?.id).toBe(
      astra.id,
    );

    // Fable recovers -> manual pin to Astra MUST remain authoritative!
    await daemon.clearHarnessQuota("claude", "local", { bucket: "fable", resume: false });
    expect(daemon.resolvePointPersonForConversation(teamConversationId(team.id)).effective?.id).toBe(
      astra.id,
    );

    // Restart daemon -> manual pin to Astra survives restart!
    await daemon.shutdown();
    const { daemon: daemon2 } = createTestDaemon(home);
    await daemon2.start({ listenSocket: false });
    const afterRestart = daemon2.resolvePointPersonForConversation(teamConversationId(team.id));
    expect(afterRestart.designated?.id).toBe(astra.id);
    expect(afterRestart.effective?.id).toBe(astra.id);
    expect(afterRestart.isFallback).toBe(false);
  });

  it("Scenario 4: All members exhaust quota -> two posts survive daemon restart -> Astra recovers first -> both assigned in arrival order -> re-observing either ID causes zero duplicate delivery", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    const sentLog1: Array<{ session: string; text: string }> = [];
    const { daemon: daemon1 } = createTestDaemon(home, { sentLog: sentLog1 });
    await daemon1.start({ listenSocket: false });

    const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
    await daemon1.handleSessionQuotaSignal(
      fable.id,
      { severity: "exhausted", harness: "claude", bucket: "fable", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon1.handleSessionQuotaSignal(
      neon.id,
      { severity: "exhausted", harness: "agy", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon1.handleSessionQuotaSignal(
      astra.id,
      { severity: "exhausted", harness: "codex", resetsAt: futureReset, message: "limit" },
      {},
    );

    const convId = teamConversationId(team.id);
    expect(daemon1.resolvePointPersonForConversation(convId).waitingForPointPerson).toBe(true);

    // Two unaddressed human posts arrive while everyone is exhausted
    const post1: BoardMessage = {
      id: "msg_held_1",
      channel: team.boardChannel,
      text: "First held question",
      createdAt: "2026-12-09T10:00:00.000Z",
      by: { handle: "meir" },
    };
    const post2: BoardMessage = {
      id: "msg_held_2",
      channel: team.boardChannel,
      text: "Second held question",
      createdAt: "2026-12-09T10:01:00.000Z",
      by: { handle: "meir" },
    };

    const w1 = daemon1.boardRouter.evaluateWakeups(
      [post1, post2],
      daemon1.getSnapshot().sessions,
      daemon1.getSnapshot().teams,
      Date.now(),
      daemon1.buildWorkspaceRoutingContext(),
    );
    expect(w1).toHaveLength(0);
    expect(daemon1.getHeldRoleQueue(convId).map((x) => x.sourceMessageId)).toEqual([
      "msg_held_1",
      "msg_held_2",
    ]);

    // Persist check & full daemon restart
    await daemon1.shutdown();
    const persistedState = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
    expect(persistedState.unassignedRoleQueue?.[convId]?.map((x) => x.sourceMessageId)).toEqual([
      "msg_held_1",
      "msg_held_2",
    ]);

    const sentLog2: Array<{ session: string; text: string }> = [];
    const { daemon: daemon2 } = createTestDaemon(home, { sentLog: sentLog2 });
    await daemon2.start({ listenSocket: false });

    // Still held after restart while all remain exhausted
    expect(daemon2.getHeldRoleQueue(convId).map((x) => x.sourceMessageId)).toEqual([
      "msg_held_1",
      "msg_held_2",
    ]);

    // Astra recovers first -> both assigned to Astra in exact arrival order!
    // (First dispatches immediately, putting Astra in `working`; second queues on Astra!)
    await daemon2.clearHarnessQuota("codex", "local", { resume: false });

    expect(daemon2.getHeldRoleQueue(convId)).toHaveLength(0);
    expect(sentLog2).toHaveLength(1);
    expect(sentLog2[0]!.session).toBe(astra.tmuxSession);
    expect(sentLog2[0]!.text).toContain("First held question");

    const astraAfter = daemon2.getSnapshot().sessions.find((s) => s.id === astra.id)!;
    expect(astraAfter.queuedWakeups.some((w) => w.messageId === "msg_held_2")).toBe(true);

    // Re-observing EITHER source ID (even if Fable now recovers!) causes ZERO duplicate delivery
    await daemon2.clearHarnessQuota("claude", "local", { bucket: "fable", resume: false });
    const reobserved = daemon2.boardRouter.evaluateWakeups(
      [post1, post2],
      daemon2.getSnapshot().sessions,
      daemon2.getSnapshot().teams,
      Date.now(),
      daemon2.buildWorkspaceRoutingContext(),
    );
    for (const d of reobserved) {
      const res = await daemon2.sendWakeupToSession(d.sessionId, d.event);
      expect(res.delivered).toBe(false);
      expect(res.queued).toBe(false);
    }
    // Fable received nothing for msg_held_1 or msg_held_2
    expect(sentLog2.filter((s) => s.session === fable.tmuxSession)).toHaveLength(0);
    const fableAfter = daemon2.getSnapshot().sessions.find((s) => s.id === fable.id)!;
    expect(fableAfter.queuedWakeups).toHaveLength(0);
  });

  it("Scenario 5: Open decision (decision_author) and pending approval on Fable NEVER transfer to Neon when Neon covers role", () => {
    const { team, fable, neon, astra } = makeTrio();
    fable.status = "quota_limited";
    fable.pendingInteraction = {
      id: "perm-1",
      kind: "permission",
      toolName: "Bash",
      title: "Run rm -rf build",
      options: [{ id: "allow", label: "Allow once", decision: "allow" }],
      requestedAt: new Date().toISOString(),
    };
    const quotas: Record<string, HarnessQuotaState> = {
      [harnessQuotaKey("local", "claude", "fable")]: {
        host: "local",
        harness: "claude",
        bucket: "fable",
        state: "exhausted",
        detectedAt: new Date().toISOString(),
      },
    };

    // Unmentioned decision reply -> STILL goes to Fable (`decision_author`), NEVER Neon!
    const decisionRes = resolveHumanMessageRecipients({
      text: "Go with option A",
      conversationKind: "team",
      conversationId: teamConversationId(team.id),
      isThreadReply: true,
      allSessions: [fable, neon, astra],
      teams: [team],
      participants: [fable, neon, astra],
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      decisionAuthorProfile: fable.boardProfile,
      harnessQuotas: quotas,
    });
    expect(decisionRes.mode).toBe("decision_author");
    expect(decisionRes.recipients.map((s) => s.id)).toEqual([fable.id]);

    // Meanwhile, an ordinary unmentioned team post DOES go to cover Neon
    const normalRes = resolveHumanMessageRecipients({
      text: "Check CI status",
      conversationKind: "team",
      conversationId: teamConversationId(team.id),
      isThreadReply: false,
      allSessions: [fable, neon, astra],
      teams: [team],
      participants: [fable, neon, astra],
      pointPersonRanking: DEFAULT_POINT_PERSON_RANKING,
      harnessQuotas: quotas,
    });
    expect(normalRes.mode).toBe("point_person");
    expect(normalRes.recipients.map((s) => s.id)).toEqual([neon.id]);

    // Pending approval remains strictly on Fable, never on Neon
    expect(fable.pendingInteraction?.id).toBe("perm-1");
    expect(neon.pendingInteraction).toBeUndefined();
  });

  it("Re-routes unstarted queued role-addressed wakeups when cover hits quota while leaving explicit mentions untouched", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    neon.status = "working";
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    const sentLog: Array<{ session: string; text: string }> = [];
    const { daemon } = createTestDaemon(home, { sentLog });
    await daemon.start({ listenSocket: false });

    const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
    await daemon.handleSessionQuotaSignal(
      fable.id,
      { severity: "exhausted", harness: "claude", bucket: "fable", resetsAt: futureReset, message: "limit" },
      {},
    );

    const convId = teamConversationId(team.id);
    // Queue one role-addressed wakeup AND one explicit @neon mention while Neon is working
    await daemon.sendWakeupToSession(neon.id, {
      id: "wk-role",
      threadId: "th-role",
      channel: team.boardChannel,
      reason: "human_reply",
      summary: "Unstarted role message",
      author: "meir",
      messageId: "msg_role_reroute",
      messages: [
        {
          id: "msg_role_reroute",
          author: "meir",
          createdAt: new Date().toISOString(),
          text: "Unstarted role message",
        },
      ],
      isHuman: true,
      receivedAt: new Date().toISOString(),
      addressedToRole: true,
      roleConversationId: convId,
    });
    await daemon.sendWakeupToSession(neon.id, {
      id: "wk-explicit",
      threadId: "th-explicit",
      channel: team.boardChannel,
      reason: "mention",
      summary: "@neon direct ping",
      author: "meir",
      messageId: "msg_explicit_neon",
      messages: [
        {
          id: "msg_explicit_neon",
          author: "meir",
          createdAt: new Date().toISOString(),
          text: "@neon direct ping",
        },
      ],
      isHuman: true,
      receivedAt: new Date().toISOString(),
    });

    // Now Neon hits quota BEFORE starting either queued wakeup -> role wakeup moves to Astra; explicit stays on Neon!
    await daemon.handleSessionQuotaSignal(
      neon.id,
      { severity: "exhausted", harness: "agy", resetsAt: futureReset, message: "limit" },
      {},
    );

    const neonAfter = daemon.getSnapshot().sessions.find((s) => s.id === neon.id)!;
    expect(neonAfter.queuedWakeups.some((w) => w.messageId === "msg_explicit_neon")).toBe(true);
    expect(neonAfter.queuedWakeups.some((w) => w.messageId === "msg_role_reroute")).toBe(false);
    expect(sentLog.some((s) => s.session === astra.tmuxSession && s.text.includes("Unstarted role message"))).toBe(
      true,
    );
  });

  it("Composer preview and actual recipient agree across normal, covering, and waiting states", () => {
    const { team, fable, neon, astra } = makeTrio();
    const baseSnapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [fable, neon, astra],
      teams: [team],
      hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
      harnesses: [],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
      harnessQuotas: {},
      probingQuotaKeys: [],
    };
    const workspace = {
      version: 1 as const,
      groups: [],
      removedGroupChannels: [],
      pointPersonByConversation: {},
      pointPersonRanking: { ...DEFAULT_POINT_PERSON_RANKING },
      paneLayouts: {},
      removedThreadGuests: {},
      localConversations: {},
      activityReadIds: [],
      settledDecisionIds: [],
    };

    // 1. Normal
    const normalPreview = resolveComposerAudience({
      target: { kind: "team", teamId: team.id },
      draft: "Status?",
      isThread: false,
      snapshot: baseSnapshot,
      workspace,
    });
    expect(normalPreview.label).toContain("fable answers");

    // 2. Covering (Fable exhausted, Neon covers)
    const coveringSnap: DaemonSnapshot = {
      ...baseSnapshot,
      harnessQuotas: {
        [harnessQuotaKey("local", "claude", "fable")]: {
          host: "local",
          harness: "claude",
          bucket: "fable",
          state: "exhausted",
          detectedAt: new Date().toISOString(),
        },
      },
    };
    const coveringPreview = resolveComposerAudience({
      target: { kind: "team", teamId: team.id },
      draft: "Status?",
      isThread: false,
      snapshot: coveringSnap,
      workspace,
    });
    expect(coveringPreview.label).toContain("neon answers · covering for fable");

    // 3. All exhausted -> waiting
    const waitingSnap: DaemonSnapshot = {
      ...coveringSnap,
      harnessQuotas: {
        ...coveringSnap.harnessQuotas,
        [harnessQuotaKey("local", "agy")]: {
          host: "local",
          harness: "agy",
          state: "exhausted",
          detectedAt: new Date().toISOString(),
        },
        [harnessQuotaKey("local", "codex")]: {
          host: "local",
          harness: "codex",
          state: "exhausted",
          detectedAt: new Date().toISOString(),
        },
      },
    };
    const waitingPreview = resolveComposerAudience({
      target: { kind: "team", teamId: team.id },
      draft: "Status?",
      isThread: false,
      snapshot: waitingSnap,
      workspace,
    });
    expect(waitingPreview.label).toContain("Waiting for a point person · message saved");
    expect(waitingPreview.tone).toBe("warn");
  });

  it("Local TUI send holds message in unassignedRoleQueue when all members are exhausted and drains once on recovery", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    const sentLog: Array<{ session: string; text: string }> = [];
    const { daemon } = createTestDaemon(home, { sentLog });
    await daemon.start({ listenSocket: false });

    const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
    await daemon.handleSessionQuotaSignal(
      fable.id,
      { severity: "exhausted", harness: "claude", bucket: "fable", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon.handleSessionQuotaSignal(
      neon.id,
      { severity: "exhausted", harness: "agy", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon.handleSessionQuotaSignal(
      astra.id,
      { severity: "exhausted", harness: "codex", resetsAt: futureReset, message: "limit" },
      {},
    );

    const convId = teamConversationId(team.id);
    const localRes = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Saved local team message while everyone is paused",
    });
    expect(localRes.deliveredSessionIds).toEqual([]);
    expect(localRes.queuedSessionIds).toEqual([]);
    expect(daemon.getHeldRoleQueue(convId).map((m) => m.sourceMessageId)).toEqual([
      localRes.message.id,
    ]);

    // Neon recovers -> held local message drains once to Neon
    await daemon.clearHarnessQuota("agy", "local", { resume: false });
    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(0);
    expect(sentLog).toHaveLength(1);
    expect(sentLog[0]!.session).toBe(neon.tmuxSession);
    expect(sentLog[0]!.text).toContain("Saved local team message while everyone is paused");

    // Second reconcile causes zero extra deliveries
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(sentLog).toHaveLength(1);
  });

  it("Regression A50#5: held role message stays durable on disk until delivery ack and recovers after mid-drain crash", async () => {
    const home = makeTempHome();
    const { team, fable, neon, astra } = makeTrio();
    seedState(home, { teams: [team], sessions: [fable, neon, astra] });

    let releaseSend!: () => void;
    let sendStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });

    const slowTmux = makeFakeTmux();
    let gateNextCheck = false;
    slowTmux.hasSession = async () => {
      if (gateNextCheck) {
        gateNextCheck = false;
        sendStarted();
        await sendGate;
      }
      return true;
    };

    const { daemon: daemon1 } = createTestDaemon(home, { tmux: slowTmux });
    await daemon1.start({ listenSocket: false });

    const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
    await daemon1.handleSessionQuotaSignal(
      fable.id,
      { severity: "exhausted", harness: "claude", bucket: "fable", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon1.handleSessionQuotaSignal(
      neon.id,
      { severity: "exhausted", harness: "agy", resetsAt: futureReset, message: "limit" },
      {},
    );
    await daemon1.handleSessionQuotaSignal(
      astra.id,
      { severity: "exhausted", harness: "codex", resetsAt: futureReset, message: "limit" },
      {},
    );

    const convId = teamConversationId(team.id);
    const msg: BoardMessage = {
      id: "msg_crash_mid_drain",
      channel: team.boardChannel,
      text: "Must survive a crash mid-drain",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    daemon1.boardRouter.evaluateWakeups(
      [msg],
      daemon1.getSnapshot().sessions,
      daemon1.getSnapshot().teams,
      Date.now(),
      daemon1.buildWorkspaceRoutingContext(),
    );
    expect(daemon1.getHeldRoleQueue(convId).map((m) => m.sourceMessageId)).toEqual(["msg_crash_mid_drain"]);

    // Recover Astra; drain starts and blocks inside tmux.hasSession BEFORE wire write / submitting.
    gateNextCheck = true;
    const clearPromise = daemon1.clearHarnessQuota("codex", "local", { resume: false });
    await startedPromise;

    // Inspect disk state while delivery is still pre-write: held message MUST still be durable and reserved!
    const midCrashDisk = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
    expect(midCrashDisk.unassignedRoleQueue?.[convId]?.map((m) => m.sourceMessageId)).toEqual([
      "msg_crash_mid_drain",
    ]);
    expect(midCrashDisk.roleMessageAssignments?.[`${convId}::msg_crash_mid_drain`]?.status).toBe(
      "reserved",
    );

    // Copy disk state into a fresh home simulating an abrupt crash right before ack
    const crashedHome = makeTempHome("hq2-crash-copy-");
    writeFileSync(join(crashedHome, "state.json"), JSON.stringify(midCrashDisk, null, 2), "utf8");

    // Unblock daemon1 so cleanup finishes cleanly
    releaseSend();
    await clearPromise;

    // Boot fresh daemon2 from the pre-ack crash snapshot -> drains once to Astra!
    const sentLog2: Array<{ session: string; text: string }> = [];
    const { daemon: daemon2 } = createTestDaemon(crashedHome, { sentLog: sentLog2 });
    await daemon2.start({ listenSocket: false });

    expect(sentLog2).toHaveLength(1);
    expect(sentLog2[0]!.session).toBe(astra.tmuxSession);
    expect(sentLog2[0]!.text).toContain("Must survive a crash mid-drain");
    expect(daemon2.getHeldRoleQueue(convId)).toHaveLength(0);
  });

  it("Regression A50#6: pre-acceptance protocol transport failure rolls back reservation so retry succeeds", async () => {
    const home = makeTempHome();
    const { team, fable, neon } = makeTrio();
    const protoFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "completed" };
    const protoNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(home, { teams: [team], sessions: [protoFable, protoNeon] });

    const { daemon } = createTestDaemon(home);
    await daemon.start({ listenSocket: false });

    const calls: string[] = [];
    let shouldFail = true;
    const protoMgr = (daemon as unknown as {
      protocolManager: {
        isBusy: (id: string) => boolean;
        isDraining: (id: string) => boolean;
        sendMessage: (session: AgentSession, prompt: string) => Promise<void>;
      };
    }).protocolManager;
    protoMgr.isBusy = () => false;
    protoMgr.isDraining = () => false;
    protoMgr.sendMessage = async (_session: AgentSession, prompt: string) => {
      calls.push(prompt);
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transport disconnected before accept");
      }
    };

    const convId = teamConversationId(team.id);
    const event = {
      id: "wake_retry_proto_1",
      channel: team.boardChannel,
      threadId: "msg_retry_proto_1",
      messageId: "msg_retry_proto_1",
      author: "meir",
      summary: "Retryable prompt",
      reason: "human_reply" as const,
      isHuman: true,
      addressedToRole: true,
      roleConversationId: convId,
      receivedAt: new Date().toISOString(),
    };

    // First attempt fails before transport acceptance -> must throw & NOT stick as dispatched
    await expect(daemon.sendWakeupToSession(protoFable.id, event)).rejects.toThrow(
      /transport disconnected before accept/i,
    );
    expect(calls).toHaveLength(1);

    // Retry with same sourceMessageId succeeds!
    const retryRes = await daemon.sendWakeupToSession(protoFable.id, event);
    expect(retryRes.delivered).toBe(true);
    expect(calls).toHaveLength(2);

    // Third attempt after acceptance is rejected as already claimed (no duplicate!)
    const dupRes = await daemon.sendWakeupToSession(protoFable.id, event);
    expect(dupRes.delivered).toBe(false);
    expect(dupRes.alreadyClaimed).toBe("delivered");
    expect(calls).toHaveLength(2);
  });

  it("Regression A50#7: split-host remote daemon defers unaddressed role routing to hub while preserving explicit mentions", async () => {
    const hubHome = makeTempHome("hq2-hub-");
    const remoteHome = makeTempHome("hq2-remote-");
    const { team, fable, neon } = makeTrio();
    const remoteNeon: AgentSession = { ...neon, host: "builder", status: "completed" };

    seedState(hubHome, { teams: [team], sessions: [fable] });
    seedState(remoteHome, { teams: [team], sessions: [remoteNeon] });

    const { daemon: hubDaemon } = createTestDaemon(hubHome, { hostAlias: "local" });
    const { daemon: remoteDaemon } = createTestDaemon(remoteHome, { hostAlias: "builder" });
    await hubDaemon.start({ listenSocket: false });
    await remoteDaemon.start({ listenSocket: false });

    // 1. Remote daemon defers unaddressed team post to hub (zero local wakeups, zero local held queue)
    const unaddressed: BoardMessage = {
      id: "msg_split_unaddressed",
      channel: team.boardChannel,
      text: "Who owns this split-host task?",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const remoteCtx = remoteDaemon.buildWorkspaceRoutingContext();
    expect(remoteCtx.deferRoleRoutingToHub).toBe(true);
    const remoteWakeups = remoteDaemon.boardRouter.evaluateWakeups(
      [unaddressed],
      remoteDaemon.getSnapshot().sessions,
      remoteDaemon.getSnapshot().teams,
      Date.now(),
      remoteCtx,
    );
    expect(remoteWakeups).toHaveLength(0);
    expect(remoteDaemon.getHeldRoleQueue(teamConversationId(team.id))).toHaveLength(0);

    // 2. Hub evaluates merged sessions (local + remote) and chooses ONE single assignee
    const hubCtx = hubDaemon.buildWorkspaceRoutingContext();
    expect(hubCtx.deferRoleRoutingToHub).toBe(false);
    const hubWakeups = hubDaemon.boardRouter.evaluateWakeups(
      [unaddressed],
      [...hubDaemon.getSnapshot().sessions, remoteNeon],
      hubDaemon.getSnapshot().teams,
      Date.now(),
      hubCtx,
    );
    expect(hubWakeups).toHaveLength(1);
    expect(hubWakeups[0]!.sessionId).toBe(fable.id);

    // 3. Explicit @mention on remote daemon still routes locally to remoteNeon!
    const explicitRemote: BoardMessage = {
      id: "msg_split_mention",
      channel: team.boardChannel,
      text: "@neon please check builder disk space",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const remoteMentionWakeups = remoteDaemon.boardRouter.evaluateWakeups(
      [explicitRemote],
      remoteDaemon.getSnapshot().sessions,
      remoteDaemon.getSnapshot().teams,
      Date.now(),
      remoteCtx,
    );
    expect(remoteMentionWakeups).toHaveLength(1);
    expect(remoteMentionWakeups[0]!.sessionId).toBe(remoteNeon.id);
  });

  it("Regression A50@4#1: reserved unacknowledged held message is reassigned and delivered once if preferred point person changes during restart", async () => {
    const home = makeTempHome("hq2-reassign-restart-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, status: "quota_limited" };
    const pausedNeon: AgentSession = { ...neon, status: "quota_limited" };
    seedState(home, { teams: [team], sessions: [pausedFable, pausedNeon] });

    let releaseDrain!: () => void;
    let enteredDrain!: () => void;
    const drainGate = new Promise<void>((r) => {
      releaseDrain = r;
    });
    const drainStarted = new Promise<void>((r) => {
      enteredDrain = r;
    });

    const { daemon: first } = createTestDaemon(home);
    await first.start({ listenSocket: false });

    const convId = teamConversationId(team.id);
    const post = await first.sendLocalConversationPost({
      conversationId: convId,
      text: "Check the release after restart",
    });
    expect(first.getHeldRoleQueue(convId).map((h) => h.sourceMessageId)).toEqual([post.message.id]);

    // Cover becomes eligible and first daemon reserves it for Neon, then blocks pre-ack
    const firstState = (first as unknown as { state: Hq2DaemonState }).state;
    firstState.sessions.find((s) => s.id === neon.id)!.status = "completed";
    vi.spyOn(first, "sendWakeupToSession").mockImplementation(async () => {
      enteredDrain();
      await drainGate;
      return { delivered: false, queued: false };
    });
    const firstDrain = first.reconcileRoleAssignmentsAndHeldQueue();
    await drainStarted;

    // Simulate hub restart from disk while Neon still holds a `"reserved"` (unacknowledged) entry
    const { daemon: restarted } = createTestDaemon(home);
    const restartedState = (restarted as unknown as { state: Hq2DaemonState }).state;
    expect(restartedState.unassignedRoleQueue?.[convId]?.[0]?.sourceMessageId).toBe(post.message.id);
    expect(restartedState.roleMessageAssignments?.[`${convId}::${post.message.id}`]?.status).toBe(
      "reserved",
    );

    // Primary recovers AND gets pinned before restarted hub reconciles
    restartedState.sessions.find((s) => s.id === fable.id)!.status = "completed";
    restarted.workspaceStore.setPointPerson(convId, fable.id);

    const receipts: Array<{ target: string; messageId?: string }> = [];
    vi.spyOn(restarted, "sendWakeupToSession").mockImplementation(async (target, event) => {
      receipts.push({ target, messageId: event.messageId });
      return { delivered: true, queued: false };
    });

    await restarted.reconcileRoleAssignmentsAndHeldQueue();
    releaseDrain();
    await firstDrain;

    expect(receipts).toEqual([{ target: fable.id, messageId: post.message.id }]);
    expect(restarted.getHeldRoleQueue(convId)).toHaveLength(0);
    expect(restartedState.roleMessageAssignments?.[`${convId}::${post.message.id}`]).toMatchObject({
      sessionId: fable.id,
      status: "dispatched",
    });
  });

  it("Regression A50@4#2: ordinary Board poll ingress retains role post in unassignedRoleQueue after pre-acceptance transport failure and delivers once on reconcile", async () => {
    const home = makeTempHome("hq2-poll-ingress-retry-");
    const { team, fable } = makeTrio();
    const protoFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "completed" };
    seedState(home, { teams: [team], sessions: [protoFable] });

    const post: BoardMessage = {
      id: "msg_poll_transient_1",
      channel: team.boardChannel,
      text: "Can the point person check this build?",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const router = new BoardRouter({
      runner: async () => ({ stdout: JSON.stringify([post]), stderr: "" }),
      useDirectHttp: false,
    });
    router.setCursor("older");
    router.seedSeenMessageIds(["older"]);

    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      boardRouter: router,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    vi.spyOn(daemon as unknown as { renderThreadNotes: () => Promise<string> }, "renderThreadNotes").mockResolvedValue(
      "Read the current Board question",
    );
    const accepted: string[] = [];
    const sendSpy = vi
      .spyOn(daemon.protocolManager, "sendMessage")
      .mockRejectedValueOnce(new Error("transport still starting"))
      .mockImplementation(async (session) => {
        accepted.push(session.id);
        return { queued: false, steered: false };
      });

    // Ordinary poll advances cursor & seenMessageIds, then transport fails before accepting
    const pollRes = await daemon.pollBoardOnce();
    expect(pollRes.messages.map((m) => m.id)).toEqual([post.id]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(daemon.getHeldRoleQueue(teamConversationId(team.id)).map((m) => m.sourceMessageId)).toEqual([
      post.id,
    ]);

    // Reconcile retries from unassignedRoleQueue and delivers exactly once
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    await daemon.pollBoardOnce();
    await daemon.reconcileRoleAssignmentsAndHeldQueue();

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(accepted).toEqual([protoFable.id]);
    expect(daemon.getHeldRoleQueue(teamConversationId(team.id))).toHaveLength(0);
  });

  it("Regression A50@4#3: updating board.pollIntervalMs reschedules the running Board poller live", async () => {
    vi.useFakeTimers();
    const home = makeTempHome("hq2-live-poll-interval-");
    const { team } = makeTrio();
    const router = new BoardRouter({
      pollIntervalMs: 2000,
      runner: async () => ({ stdout: "[]", stderr: "" }),
      useDirectHttp: false,
    });
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      boardRouter: router,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(async () => {
      router.stopPolling();
      vi.useRealTimers();
      await daemon.shutdown();
    });

    const pollSpy = vi.spyOn(router, "pollOnce").mockResolvedValue({ messages: [], wakeups: [] });
    router.startPolling(
      () => ({ sessions: [], teams: [team] }),
      () => {},
    );

    const saved = await daemon.updateConfig({ board: { pollIntervalMs: 500 } });
    expect(saved.boardPollIntervalMs).toBe(500);

    await vi.advanceTimersByTimeAsync(1500);
    expect(pollSpy).toHaveBeenCalledTimes(3);
  });

  it("Regression A50@5#1: write-ahead hosted Board ingress survives hub crash between cursor save and transport acceptance", async () => {
    const root = makeTempHome("hq2-wa-poll-");
    const firstHome = join(root, "first");
    const recoveredHome = join(root, "recovered");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const coverNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(firstHome, { teams: [team], sessions: [pausedFable, coverNeon] });

    const boardPost: BoardMessage = {
      id: "msg_wa_poll_42",
      channel: team.boardChannel,
      text: "Can whoever is covering check the handoff?",
      createdAt: new Date().toISOString(),
      by: { handle: "meir" },
    };
    const makePair = (home: string) => {
      const router = new BoardRouter({
        runner: async () => ({ stdout: JSON.stringify([boardPost]), stderr: "" }),
        useDirectHttp: false,
      });
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: makeFakeTmux(),
        boardRouter: router,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });
      cleanups.push(() => daemon.shutdown());
      return { router, daemon };
    };

    const first = makePair(firstHome);
    first.daemon.workspaceStore.setPointPerson(teamConversationId(team.id), pausedFable.id);
    first.router.setCursor("older");
    first.router.seedSeenMessageIds(["older"]);

    let releaseRender!: () => void;
    let enteredRender!: () => void;
    const renderGate = new Promise<void>((r) => {
      releaseRender = r;
    });
    const renderStarted = new Promise<void>((r) => {
      enteredRender = r;
    });
    vi.spyOn(
      first.daemon as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockImplementation(async () => {
      enteredRender();
      await renderGate;
      return "";
    });

    const originalPoll = first.daemon.pollBoardOnce();
    await renderStarted;

    // Crash snapshot taken AFTER boardSeenMessageIds/cursor persisted and BEFORE transport acceptance
    cpSync(firstHome, recoveredHome, { recursive: true });
    const recovered = makePair(recoveredHome);
    const recState = (recovered.daemon as unknown as { state: Hq2DaemonState }).state;
    expect(recState.boardSeenMessageIds).toContain(boardPost.id);
    expect(recState.unassignedRoleQueue?.[teamConversationId(team.id)]?.[0]?.sourceMessageId).toBe(
      boardPost.id,
    );

    const accepted: string[] = [];
    vi.spyOn(
      recovered.daemon as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(boardPost.text);
    vi.spyOn(recovered.daemon.protocolManager, "sendMessage").mockImplementation(async (s) => {
      accepted.push(s.id);
      return { queued: false, steered: false };
    });

    await recovered.daemon.pollBoardOnce();
    await recovered.daemon.reconcileRoleAssignmentsAndHeldQueue();
    await recovered.daemon.pollBoardOnce();
    await recovered.daemon.reconcileRoleAssignmentsAndHeldQueue();

    releaseRender();
    await originalPoll;

    expect(accepted).toEqual([coverNeon.id]);
    expect(recovered.daemon.getHeldRoleQueue(teamConversationId(team.id))).toHaveLength(0);
  });

  it("Regression A50@5#2: write-ahead local team post survives first transport rejection + restart and delivers once without duplicating local message", async () => {
    const home = makeTempHome("hq2-wa-local-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const coverNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(home, { teams: [team], sessions: [pausedFable, coverNeon] });

    const convId = teamConversationId(team.id);
    const question = "Check the local post write-ahead handoff";

    const { daemon: first } = createTestDaemon(home);
    first.workspaceStore.setPointPerson(convId, pausedFable.id);
    vi.spyOn(
      first as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    const sendSpy = vi
      .spyOn(first.protocolManager, "sendMessage")
      .mockRejectedValueOnce(new Error("native session is starting"));

    await first.sendLocalConversationPost({ conversationId: convId, text: question }).catch(() => undefined);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(first.workspaceStore.getLocalMessages(convId).filter((m) => m.text === question)).toHaveLength(1);
    expect(first.getHeldRoleQueue(convId)).toHaveLength(1);

    await first.shutdown();

    // Restart fresh daemon from the same home -> local message stays single, held item drains once to cover
    const { daemon: recovered } = createTestDaemon(home);
    expect(recovered.workspaceStore.getLocalMessages(convId).filter((m) => m.text === question)).toHaveLength(1);

    const accepted: string[] = [];
    vi.spyOn(
      recovered as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(recovered.protocolManager, "sendMessage").mockImplementation(async (s) => {
      accepted.push(s.id);
      return { queued: false, steered: false };
    });

    await recovered.reconcileRoleAssignmentsAndHeldQueue();
    await recovered.reconcileRoleAssignmentsAndHeldQueue();

    expect(accepted).toEqual([coverNeon.id]);
    expect(recovered.getHeldRoleQueue(convId)).toHaveLength(0);
  });

  it("Regression A50@6#1: crash snapshot immediately after appendLocalMessage recovers local role delivery via workspace.json roleDelivery intent", async () => {
    const root = makeTempHome("hq2-local-crash-gap-");
    const firstHome = join(root, "first");
    const crashCopy = join(root, "crash-copy");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const coverNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(firstHome, { teams: [team], sessions: [pausedFable, coverNeon] });

    const convId = teamConversationId(team.id);
    const question = "Recover me across the workspace.json -> state.json crash gap";

    const { daemon: first } = createTestDaemon(firstHome);
    first.workspaceStore.setPointPerson(convId, pausedFable.id);
    (first as unknown as { saveState(): void }).saveState();

    // Capture crash snapshot immediately after workspaceStore.appendLocalMessage writes workspace.json
    // and BEFORE state.json writes unassignedRoleQueue!
    const origAppend = first.workspaceStore.appendLocalMessage.bind(first.workspaceStore);
    let snapshotted = false;
    vi.spyOn(first.workspaceStore, "appendLocalMessage").mockImplementation((conversation, post) => {
      const saved = origAppend(conversation, post);
      if (!snapshotted) {
        cpSync(firstHome, crashCopy, { recursive: true });
        snapshotted = true;
      }
      return saved;
    });
    vi.spyOn(
      first as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(first.protocolManager, "sendMessage").mockResolvedValue({ queued: false, steered: false });

    await first.sendLocalConversationPost({ conversationId: convId, text: question });

    // Boot recovered daemon from the pre-state.json crash copy
    const { daemon: recovered } = createTestDaemon(crashCopy);
    expect(recovered.workspaceStore.getLocalMessages(convId)).toHaveLength(1);
    expect(recovered.getHeldRoleQueue(convId)).toHaveLength(0); // wasn't written to state.json yet!

    const accepted: string[] = [];
    vi.spyOn(
      recovered as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(recovered.protocolManager, "sendMessage").mockImplementation(async (s) => {
      accepted.push(s.id);
      return { queued: false, steered: false };
    });

    await recovered.reconcileRoleAssignmentsAndHeldQueue();
    await recovered.reconcileRoleAssignmentsAndHeldQueue();

    expect(accepted).toEqual([coverNeon.id]);
    expect(recovered.getHeldRoleQueue(convId)).toHaveLength(0);
  });

  it("Regression A50@6#2: sendLocalConversationPost returns an honest receipt instead of throwing on transient pre-acceptance transport failure", async () => {
    const home = makeTempHome("hq2-local-honest-receipt-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const coverNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(home, { teams: [team], sessions: [pausedFable, coverNeon] });

    const convId = teamConversationId(team.id);
    const question = "Do not make the caller retry into duplicate visible posts";

    const { daemon } = createTestDaemon(home);
    daemon.workspaceStore.setPointPerson(convId, pausedFable.id);
    vi.spyOn(
      daemon as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    const accepted: string[] = [];
    vi.spyOn(daemon.protocolManager, "sendMessage")
      .mockRejectedValueOnce(new Error("transport starting"))
      .mockImplementation(async (s) => {
        accepted.push(s.id);
        return { queued: false, steered: false };
      });

    let threw = false;
    let receipt: Awaited<ReturnType<Hq2Daemon["sendLocalConversationPost"]>> | undefined;
    try {
      receipt = await daemon.sendLocalConversationPost({ conversationId: convId, text: question });
    } catch {
      threw = true;
    }

    expect(threw).toBe(false);
    expect(receipt?.deliveredSessionIds).toEqual([]);
    expect(receipt?.queuedSessionIds).toEqual([]);
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(1);
    expect(daemon.getHeldRoleQueue(convId).map((h) => h.sourceMessageId)).toEqual([receipt!.message.id]);

    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(accepted).toEqual([coverNeon.id]);
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(1);
    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(0);
  });

  it("Regression A50@6#3: overlapping drain of post A + immediate post B + failing post C never wipes out C via stale heldList alias", async () => {
    const home = makeTempHome("hq2-overlap-held-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const pausedNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "quota_limited" };
    seedState(home, { teams: [team], sessions: [pausedFable, pausedNeon] });

    const convId = teamConversationId(team.id);
    const { daemon } = createTestDaemon(home);
    daemon.workspaceStore.setPointPerson(convId, pausedFable.id);

    // Post A held while cover is paused
    await daemon.sendLocalConversationPost({ conversationId: convId, text: "First" });
    const liveState = (daemon as unknown as { state: Hq2DaemonState }).state;
    liveState.sessions.find((s) => s.id === neon.id)!.status = "completed";

    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const firstReached = new Promise<void>((r) => {
      firstStarted = r;
    });

    const accepted: string[] = [];
    let allowThird = false;
    vi.spyOn(
      daemon as unknown as {
        renderThreadNotes: (
          s: AgentSession,
          events: Array<{ messages?: Array<{ text: string }> }>,
        ) => Promise<string>;
      },
      "renderThreadNotes",
    ).mockImplementation(async (_s, events) => {
      const text = events[0]!.messages![0]!.text;
      if (text === "First") {
        firstStarted();
        await firstGate;
      }
      return text;
    });
    vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementation(async (_s, text) => {
      if (text === "Third" && !allowThird) {
        throw new Error("transport starting");
      }
      accepted.push(text);
      return { queued: false, steered: false };
    });

    // Start draining First (parks in renderThreadNotes)
    const drain = daemon.reconcileRoleAssignmentsAndHeldQueue();
    await firstReached;

    // While First is paused, Second succeeds immediately (retiring Second -> replacing array),
    // and Third fails transiently (queued in the new array).
    await daemon.sendLocalConversationPost({ conversationId: convId, text: "Second" });
    await daemon.sendLocalConversationPost({ conversationId: convId, text: "Third" });
    expect(daemon.getHeldRoleQueue(convId).some((h) => h.text === "Third")).toBe(true);

    // Release First -> MUST NOT delete unassignedRoleQueue[convId] and wipe Third!
    releaseFirst();
    await drain;

    expect(daemon.getHeldRoleQueue(convId).some((h) => h.text === "Third")).toBe(true);

    // Now transport recovers -> Third is delivered exactly once!
    allowThird = true;
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    await daemon.reconcileRoleAssignmentsAndHeldQueue();

    expect(accepted.filter((t) => t === "First")).toHaveLength(1);
    expect(accepted.filter((t) => t === "Second")).toHaveLength(1);
    expect(accepted.filter((t) => t === "Third")).toHaveLength(1);
    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(0);
  });

  it("Regression A50@7#1: restart snapshot captured at clearLocalMessageRoleDelivery already has state.json dispatched and never replays", async () => {
    const root = makeTempHome("hq2-ack-order-");
    const liveHome = join(root, "live");
    const afterAckHome = join(root, "at-ack");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const coverNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "completed" };
    seedState(liveHome, { teams: [team], sessions: [pausedFable, coverNeon] });

    const convId = teamConversationId(team.id);
    const question = "Confirm state.json dispatch precedes workspace clear";
    const { daemon: first } = createTestDaemon(liveHome);
    first.workspaceStore.setPointPerson(convId, pausedFable.id);

    const acceptedBefore: string[] = [];
    vi.spyOn(
      first as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(first.protocolManager, "sendMessage").mockImplementation(async (s) => {
      acceptedBefore.push(s.id);
      return { queued: false, steered: false };
    });

    const origClear = first.workspaceStore.clearLocalMessageRoleDelivery.bind(first.workspaceStore);
    let captured = false;
    vi.spyOn(first.workspaceStore, "clearLocalMessageRoleDelivery").mockImplementation((c, id) => {
      const cleared = origClear(c, id);
      if (cleared && !captured) {
        captured = true;
        cpSync(liveHome, afterAckHome, { recursive: true });
      }
      return cleared;
    });

    const { message } = await first.sendLocalConversationPost({ conversationId: convId, text: question });
    expect(acceptedBefore).toEqual([coverNeon.id]);
    expect(captured).toBe(true);

    const { daemon: recovered } = createTestDaemon(afterAckHome);
    const recMsg = recovered.workspaceStore.getLocalMessages(convId).find((m) => m.id === message.id);
    expect(recMsg?.roleDelivery).toBeUndefined();
    const recState = (recovered as unknown as { state: Hq2DaemonState }).state;
    expect(recState.roleMessageAssignments?.[`${convId}::${message.id}`]?.status).toBe("dispatched");
    expect(recovered.getHeldRoleQueue(convId)).toHaveLength(0);

    const acceptedAfter: string[] = [];
    vi.spyOn(
      recovered as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(recovered.protocolManager, "sendMessage").mockImplementation(async (s) => {
      acceptedAfter.push(s.id);
      return { queued: false, steered: false };
    });
    await recovered.reconcileRoleAssignmentsAndHeldQueue();
    expect(acceptedAfter).toEqual([]);
  });

  it("Regression A50@7#2: remote cover queueing a local role post preserves single ownership when primary recovers", async () => {
    const root = makeTempHome("hq2-remote-queue-owner-");
    const hubHome = join(root, "hub");
    const remoteHome = join(root, "remote");
    const { team, fable, neon } = makeTrio();
    const primary: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const remoteCover: AgentSession = {
      ...neon,
      host: "builder",
      runtimeMode: "protocol",
      status: "working",
    };
    seedState(hubHome, { teams: [team], sessions: [primary] });
    seedState(remoteHome, { teams: [team], sessions: [remoteCover] });

    const { daemon: hub } = createTestDaemon(hubHome, { hostAlias: "local" });
    const { daemon: remote } = createTestDaemon(remoteHome, { hostAlias: "builder" });
    const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
    hubState.hosts.push({ alias: "builder", target: "fixture", addedAt: team.createdAt });

    const hubInternals = hub as unknown as {
      remoteSnapshots: Map<string, ReturnType<Hq2Daemon["getSnapshot"]>>;
      remoteProxies: Map<string, unknown>;
    };
    hubInternals.remoteSnapshots.set("builder", remote.getSnapshot());
    hubInternals.remoteProxies.set("builder", {
      state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
      dispose: () => {},
      call: async (
        method: string,
        p: {
          sessionId: string;
          event: Parameters<Hq2Daemon["sendWakeupToSession"]>[1];
          customPromptText?: string;
          mirrorLocalRoot?: Parameters<Hq2Daemon["sendWakeupToSession"]>[3];
        },
      ) => {
        if (method !== "session.wakeup") throw new Error(`unexpected RPC ${method}`);
        return remote.sendWakeupToSession(p.sessionId, p.event, p.customPromptText, p.mirrorLocalRoot);
      },
    });

    const convId = teamConversationId(team.id);
    hub.workspaceStore.setPointPerson(convId, primary.id);

    const hubAccepted: string[] = [];
    vi.spyOn(
      hub as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue("Question 1");
    vi.spyOn(hub.protocolManager, "sendMessage").mockImplementation(async (s) => {
      hubAccepted.push(s.id);
      return { queued: false, steered: false };
    });

    const firstRes = await hub.sendLocalConversationPost({
      conversationId: convId,
      text: "Question 1",
    });
    expect(firstRes.queuedSessionIds).toEqual([remoteCover.id]);

    // Primary recovers while remoteCover still holds Question 1 in its queuedWakeups
    hubInternals.remoteSnapshots.set("builder", remote.getSnapshot());
    hubState.sessions.find((s) => s.id === primary.id)!.status = "completed";
    await hub.reconcileRoleAssignmentsAndHeldQueue();
    expect(hubAccepted).toEqual([]);

    // Remote cover flushes its queued copy -> single delivery across both daemons!
    const remoteAccepted: string[] = [];
    vi.spyOn(
      remote as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue("Question 1");
    vi.spyOn(remote.protocolManager, "sendMessage").mockImplementation(async (s) => {
      remoteAccepted.push(s.id);
      return { queued: false, steered: false };
    });
    const remoteState = (remote as unknown as { state: Hq2DaemonState }).state;
    remoteState.sessions.find((s) => s.id === remoteCover.id)!.status = "completed";
    await remote.flushQueuedWakeups(remoteCover.id);

    expect([...remoteAccepted, ...hubAccepted]).toEqual([remoteCover.id]);

    // Next NEW post goes immediately to recovered primary!
    await hub.sendLocalConversationPost({ conversationId: convId, text: "Question 2" });
    expect(hubAccepted).toEqual([primary.id]);
  });

  it("Regression A50@7#3: flushQueuedWakeups keeps payload retryable across pre-acceptance transport failure and restart", async () => {
    const home = makeTempHome("hq2-flush-ack-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const busyNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "working" };
    seedState(home, { teams: [team], sessions: [pausedFable, busyNeon] });

    const convId = teamConversationId(team.id);
    const question = "Must survive flush failure before native acceptance";
    const { daemon: first } = createTestDaemon(home);
    first.workspaceStore.setPointPerson(convId, pausedFable.id);

    const post = await first.sendLocalConversationPost({ conversationId: convId, text: question });
    expect(post.queuedSessionIds).toEqual([busyNeon.id]);

    const firstState = (first as unknown as { state: Hq2DaemonState }).state;
    firstState.sessions.find((s) => s.id === busyNeon.id)!.status = "completed";
    vi.spyOn(
      first as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    const failSpy = vi
      .spyOn(first.protocolManager, "sendMessage")
      .mockRejectedValueOnce(new Error("transport unavailable before native acceptance"));

    await first.flushQueuedWakeups(busyNeon.id).catch(() => undefined);
    expect(failSpy).toHaveBeenCalledTimes(1);
    expect(firstState.sessions.find((s) => s.id === busyNeon.id)!.queuedWakeups).toHaveLength(1);
    expect(firstState.roleMessageAssignments?.[`${convId}::${post.message.id}`]?.status).toBe("reserved");

    await first.shutdown();

    // Restart from disk -> reconcile does not duplicate, flush retries and delivers once cleanly!
    const { daemon: recovered } = createTestDaemon(home);
    const accepted: string[] = [];
    vi.spyOn(
      recovered as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue(question);
    vi.spyOn(recovered.protocolManager, "sendMessage").mockImplementation(async (s) => {
      accepted.push(s.id);
      return { queued: false, steered: false };
    });

    await recovered.reconcileRoleAssignmentsAndHeldQueue();
    await recovered.flushQueuedWakeups(busyNeon.id);
    await recovered.flushQueuedWakeups(busyNeon.id);

    expect(accepted).toEqual([busyNeon.id]);
    const recState = (recovered as unknown as { state: Hq2DaemonState }).state;
    expect(recState.roleMessageAssignments?.[`${convId}::${post.message.id}`]?.status).toBe("dispatched");
    expect(recovered.workspaceStore.getLocalMessages(convId)[0]?.roleDelivery).toBeUndefined();
  });

  it("Regression A50@8#1: two overlapping flushQueuedWakeups calls dispatch a queued role post at most once", async () => {
    const home = makeTempHome("hq2-overlap-flush-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
    const busyNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "working" };
    seedState(home, { teams: [team], sessions: [pausedFable, busyNeon] });

    const convId = teamConversationId(team.id);
    const firstText = "Verify opening receipt once across overlapping flushes";
    const { daemon } = createTestDaemon(home);
    daemon.workspaceStore.setPointPerson(convId, pausedFable.id);

    const post = await daemon.sendLocalConversationPost({ conversationId: convId, text: firstText });
    expect(post.queuedSessionIds).toEqual([busyNeon.id]);

    const liveState = (daemon as unknown as { state: Hq2DaemonState }).state;
    const liveCover = liveState.sessions.find((s) => s.id === busyNeon.id)!;
    liveCover.status = "completed";

    let startedResolve!: () => void;
    let releaseResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });
    const release = new Promise<void>((r) => {
      releaseResolve = r;
    });

    type Renderer = {
      renderThreadNotes(s: AgentSession, w: AgentSession["queuedWakeups"]): Promise<string>;
    };
    const renderer = daemon as unknown as Renderer;
    const origRender = renderer.renderThreadNotes.bind(daemon);
    vi.spyOn(renderer, "renderThreadNotes").mockImplementation(async (s, w) => {
      const rendered = await origRender(s, w);
      startedResolve();
      await release;
      return rendered;
    });

    const sentTexts: string[] = [];
    vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementation(async (_s, text) => {
      sentTexts.push(text);
      return { queued: false, steered: false };
    });

    const p1 = daemon.flushQueuedWakeups(busyNeon.id);
    await started;
    const p2 = daemon.flushQueuedWakeups(busyNeon.id);
    releaseResolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe(true);
    expect(r2).toBe(false);
    expect(sentTexts.filter((t) => t.includes(firstText))).toHaveLength(1);
    expect(liveCover.queuedWakeups).toHaveLength(0);
  });

  it.each([true, false])(
    "Regression A50@8#2: reply arriving during native flush stays reserved and delivers once on next flush (sameThread=%s)",
    async (sameThread) => {
      const home = makeTempHome("hq2-inflight-arrival-");
      const { team, fable, neon } = makeTrio();
      const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited" };
      const busyNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "working" };
      seedState(home, { teams: [team], sessions: [pausedFable, busyNeon] });

      const convId = teamConversationId(team.id);
      const firstText = "First queued role post before flush";
      const laterText = "Second role post arriving mid-send";
      const { daemon } = createTestDaemon(home);
      daemon.workspaceStore.setPointPerson(convId, pausedFable.id);

      const first = await daemon.sendLocalConversationPost({ conversationId: convId, text: firstText });
      expect(first.queuedSessionIds).toEqual([busyNeon.id]);

      const liveState = (daemon as unknown as { state: Hq2DaemonState }).state;
      const liveCover = liveState.sessions.find((s) => s.id === busyNeon.id)!;
      liveCover.status = "completed";

      let enteredResolve!: () => void;
      let releaseResolve!: () => void;
      const entered = new Promise<void>((r) => {
        enteredResolve = r;
      });
      const release = new Promise<void>((r) => {
        releaseResolve = r;
      });

      const sentTexts: string[] = [];
      vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementation(async (_s, text) => {
        sentTexts.push(text);
        if (sentTexts.length === 1) {
          liveCover.status = "working";
          enteredResolve();
          await release;
        }
        return { queued: false, steered: false };
      });

      const flush = daemon.flushQueuedWakeups(busyNeon.id);
      await entered;

      const second = await daemon.sendLocalConversationPost({
        conversationId: convId,
        threadId: sameThread ? first.message.id : undefined,
        text: laterText,
      });
      expect(second.queuedSessionIds).toEqual([busyNeon.id]);

      releaseResolve();
      await flush;

      // Original post must be retired & dispatched; newly arrived post must still be queued & reserved!
      const outstandingIds = liveCover.queuedWakeups.flatMap((w) => w.messages?.map((m) => m.id) ?? []);
      expect(outstandingIds).not.toContain(first.message.id);
      expect(outstandingIds).toContain(second.message.id);
      expect(liveState.roleMessageAssignments?.[`${convId}::${first.message.id}`]?.status).toBe("dispatched");
      expect(liveState.roleMessageAssignments?.[`${convId}::${second.message.id}`]?.status).toBe("reserved");

      liveCover.status = "completed";
      await daemon.reconcileRoleAssignmentsAndHeldQueue();
      await daemon.flushQueuedWakeups(busyNeon.id);

      expect(sentTexts.filter((t) => t.includes(firstText))).toHaveLength(1);
      expect(sentTexts.filter((t) => t.includes(laterText))).toHaveLength(1);
      expect(liveCover.queuedWakeups).toHaveLength(0);
      expect(liveState.roleMessageAssignments?.[`${convId}::${second.message.id}`]?.status).toBe("dispatched");
    },
  );

  it.each([
    ["flush", "fail"],
    ["drain", "fail"],
    ["flush", "ready"],
    ["drain", "ready"],
  ] as const)(
    "Regression A50@9#1: ACP pre-prompt session/new failure keeps role post retryable and ready path dispatches once (%s, %s)",
    async (consumer, mode) => {
      const home = makeTempHome("hq2-acp-accept-");
      const { team, fable, neon } = makeTrio();
      const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited", cwd: home };
      const busyNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "working", cwd: home };
      seedState(home, { teams: [team], sessions: [pausedFable, busyNeon] });

      const acpPeerScript = [
        'const fs = require("node:fs");',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const [wirePath, peerMode] = process.argv.slice(2);',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  fs.appendFileSync(wirePath, req.method + "\\n");',
        '  const response = { jsonrpc: "2.0", id: req.id };',
        '  if (req.method === "initialize") response.result = { protocolVersion: 1, agentCapabilities: {} };',
        '  else if (req.method === "session/new" && peerMode === "fail") response.error = { code: -32001, message: "Authentication required" };',
        '  else if (req.method === "session/new") response.result = { sessionId: "fixture-session" };',
        '  else if (req.method === "session/prompt") return;',
        '  else response.result = {};',
        '  process.stdout.write(JSON.stringify(response) + "\\n");',
        '});',
      ].join("\n");

      const wirePath = join(home, "methods.log");
      const peerPath = join(home, "fixture.cjs");
      writeFileSync(peerPath, acpPeerScript);
      writeFileSync(wirePath, "");

      const { daemon } = createTestDaemon(home);
      const convId = teamConversationId(team.id);
      daemon.workspaceStore.setPointPerson(convId, pausedFable.id);
      const liveState = (daemon as unknown as { state: Hq2DaemonState }).state;
      const liveCover = liveState.sessions.find((s) => s.id === busyNeon.id)!;

      const manager = daemon.protocolManager;
      const hooks = (manager as unknown as { hooks: { buildCommand: (...args: unknown[]) => Promise<unknown> } }).hooks;
      vi.spyOn(hooks, "buildCommand").mockResolvedValue({
        built: { argv: [process.execPath, peerPath, wirePath, mode], transport: "persistent-acp" },
        env: {},
      });

      const post = await daemon.sendLocalConversationPost({
        conversationId: convId,
        text: "Verify native ACP acceptance",
      });
      expect(post.queuedSessionIds).toEqual([liveCover.id]);

      liveCover.status = "completed";
      if (consumer === "drain") {
        manager.enqueueMessage(liveCover, "Peer update", { source: { kind: "board", label: "test" } });
        await manager.drainQueue(liveCover.id);
      } else {
        await daemon.flushQueuedWakeups(liveCover.id);
      }

      if (mode === "ready") {
        await vi.waitFor(() => expect(readFileSync(wirePath, "utf8")).toContain("session/prompt"));
      }
      const methods = readFileSync(wirePath, "utf8").trim().split("\n");
      const persisted = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
      const status = persisted.roleMessageAssignments?.[`${convId}::${post.message.id}`]?.status;
      const stillQueued = persisted.sessions.some((s) =>
        s.queuedWakeups.some(
          (w) => w.messageId === post.message.id || w.messages?.some((m) => m.id === post.message.id),
        ),
      );
      const marker = daemon.workspaceStore.getLocalMessages(convId).find((m) => m.id === post.message.id)?.roleDelivery;

      expect(methods).toContain("session/new");
      expect(methods.filter((m) => m === "session/prompt")).toHaveLength(mode === "fail" ? 0 : 1);
      if (mode === "fail") {
        expect(status).not.toBe("dispatched");
        expect(stillQueued || Boolean(marker)).toBe(true);
      } else {
        expect(status).toBe("dispatched");
        expect(stillQueued).toBe(false);
        expect(marker).toBeUndefined();
      }
    },
  );

  it("Regression A50@9#2: cover hitting quota mid-takePendingThreadNotes discards stale batch and hands role post to exactly one agent", async () => {
    const home = makeTempHome("hq2-drain-quota-handoff-");
    const { team, fable, neon } = makeTrio();
    const pausedFable: AgentSession = { ...fable, runtimeMode: "protocol", status: "quota_limited", cwd: home };
    const busyNeon: AgentSession = { ...neon, runtimeMode: "protocol", status: "working", cwd: home };
    seedState(home, { teams: [team], sessions: [pausedFable, busyNeon] });

    const acpRecordScript = [
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'const [wirePath] = process.argv.slice(2);',
      'rl.on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  if (req.method === "session/prompt") fs.writeFileSync(wirePath + ".prompt", req.params.prompt[0].text);',
      '  const response = { jsonrpc: "2.0", id: req.id };',
      '  if (req.method === "initialize") response.result = { protocolVersion: 1, agentCapabilities: {} };',
      '  else if (req.method === "session/new") response.result = { sessionId: "fixture-session" };',
      '  else if (req.method === "session/prompt") return;',
      '  else response.result = {};',
      '  process.stdout.write(JSON.stringify(response) + "\\n");',
      '});',
    ].join("\n");
    const peerPath = join(home, "record-peer.cjs");
    writeFileSync(peerPath, acpRecordScript);

    const { daemon } = createTestDaemon(home);
    const convId = teamConversationId(team.id);
    daemon.workspaceStore.setPointPerson(convId, pausedFable.id);
    const liveState = (daemon as unknown as { state: Hq2DaemonState }).state;
    const livePrimary = liveState.sessions.find((s) => s.id === pausedFable.id)!;
    const liveCover = liveState.sessions.find((s) => s.id === busyNeon.id)!;

    const manager = daemon.protocolManager;
    const hooks = (manager as unknown as { hooks: { buildCommand: (s: AgentSession) => Promise<unknown> } }).hooks;
    vi.spyOn(hooks, "buildCommand").mockImplementation(async (s) => ({
      built: { argv: [process.execPath, peerPath, join(home, s.id)], transport: "persistent-acp" },
      env: {},
    }));

    const question = "Hand this to exactly one agent when cover exhausts quota mid-drain";
    const post = await daemon.sendLocalConversationPost({ conversationId: convId, text: question });
    expect(post.queuedSessionIds).toEqual([liveCover.id]);

    manager.enqueueMessage(liveCover, "Peer update", { source: { kind: "board", label: "test" } });
    liveCover.status = "completed";

    type NotesRenderer = { renderThreadNotes: (s: AgentSession, e: AgentSession["queuedWakeups"]) => Promise<string> };
    const renderer = daemon as unknown as NotesRenderer;
    const origRender = renderer.renderThreadNotes.bind(daemon);
    let startedResolve!: () => void;
    let releaseResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });
    const release = new Promise<void>((r) => {
      releaseResolve = r;
    });
    vi.spyOn(renderer, "renderThreadNotes").mockImplementation(async (s, e) => {
      const rendered = await origRender(s, e);
      if (s.id === liveCover.id) {
        startedResolve();
        await release;
      }
      return rendered;
    });

    const drain = manager.drainQueue(liveCover.id);
    await started;

    liveCover.status = "quota_limited";
    livePrimary.status = "completed";
    await daemon.reconcileRoleAssignmentsAndHeldQueue();

    releaseResolve();
    await drain;

    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    await daemon.flushQueuedWakeups(livePrimary.id);

    const received = () =>
      liveState.sessions
        .filter((s) => {
          try {
            return readFileSync(join(home, `${s.id}.prompt`), "utf8").includes(question);
          } catch {
            return false;
          }
        })
        .map((s) => s.id);

    await vi.waitFor(() => expect(received().length).toBeGreaterThan(0));
    await vi.waitFor(() => {
      for (const s of liveState.sessions) {
        if (manager.isBusy(s.id)) {
          expect(readFileSync(join(home, `${s.id}.prompt`), "utf8")).toBeTruthy();
        }
      }
    });
    expect(received()).toEqual([livePrimary.id]);
  });

  it.each(["refuse", "drop-confirmation", "acknowledge"] as const)(
    "Regression A50@10: Codex retry boundary across restart with first transport outcome %s",
    async (mode) => {
      const home = makeTempHome(`hq2-codex-retry-boundary-${mode}-`);
      const { team, fable, neon } = makeTrio();
      const pausedPrimary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        harness: "claude",
        runtimeMode: "protocol",
        status: "quota_limited",
        cwd: home,
      };
      const busyCover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        harness: "codex",
        runtimeMode: "protocol",
        status: "working",
        cwd: home,
      };
      seedState(home, { teams: [team], sessions: [pausedPrimary, busyCover] });

      const codexPeerScript = [
        'const fs = require("node:fs");',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const [auditPath, member, peerMode] = process.argv.slice(2);',
        'function reply(id, result) { process.stdout.write(JSON.stringify({ id, result }) + "\\n"); }',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.id == null) return;',
        '  if (req.method === "initialize") return reply(req.id, {});',
        '  if (req.method === "thread/start" || req.method === "thread/resume") {',
        '    if (peerMode === "refuse") {',
        '      process.stdout.write(JSON.stringify({ id: req.id, error: { code: -32001, message: "Authentication required" } }) + "\\n");',
        '      return;',
        '    }',
        '    return reply(req.id, { thread: { id: "thread-" + member } });',
        '  }',
        '  if (req.method === "turn/start") {',
        '    fs.appendFileSync(auditPath, JSON.stringify({ member, text: req.params.input[0].text }) + "\\n");',
        '    if (peerMode === "drop-confirmation") process.exit(23);',
        '    return reply(req.id, { turn: { id: "turn-" + member } });',
        '  }',
        '  reply(req.id, {});',
        '});',
      ].join("\n");

      const auditPath = join(home, "actions.jsonl");
      const peerPath = join(home, "codex-peer.cjs");
      writeFileSync(auditPath, "");
      writeFileSync(peerPath, codexPeerScript);

      const attachPeer = (d: Hq2Daemon, behavior: string) => {
        const hooks = (
          d.protocolManager as unknown as {
            hooks: { buildCommand: (s: AgentSession) => Promise<unknown> };
          }
        ).hooks;
        vi.spyOn(hooks, "buildCommand").mockImplementation(async (s: AgentSession) => ({
          built: {
            argv: [process.execPath, peerPath, auditPath, s.id, behavior],
            transport: "persistent-codex-app-server",
          },
          env: {},
        }));
      };

      const promptText = "Verify Codex pre-prompt refusal vs post-submission uncertain drop";
      const readDeliveredMembers = () =>
        readFileSync(auditPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { member: string; text: string })
          .filter((r) => r.text.includes(promptText))
          .map((r) => r.member);

      const { daemon: first } = createTestDaemon(home);
      const convId = teamConversationId(team.id);
      first.workspaceStore.setPointPerson(convId, pausedPrimary.id);
      const firstState = (first as unknown as { state: Hq2DaemonState }).state;
      const firstCover = firstState.sessions.find((s) => s.id === "cover")!;

      attachPeer(first, mode);
      const post = await first.sendLocalConversationPost({
        conversationId: convId,
        text: promptText,
      });
      expect(post.queuedSessionIds).toEqual(["cover"]);

      firstCover.status = "completed";
      await first.flushQueuedWakeups(firstCover.id);
      expect(readDeliveredMembers()).toEqual(mode === "refuse" ? [] : ["cover"]);

      await first.shutdown();

      const { daemon: restarted } = createTestDaemon(home);
      const restartedState = (restarted as unknown as { state: Hq2DaemonState }).state;
      const restoredCover = restartedState.sessions.find((s) => s.id === "cover")!;
      const restoredPrimary = restartedState.sessions.find((s) => s.id === "primary")!;
      restoredCover.status = "quota_limited";
      restoredPrimary.status = "completed";

      attachPeer(restarted, "acknowledge");
      await restarted.reconcileRoleAssignmentsAndHeldQueue();
      await restarted.flushQueuedWakeups(restoredPrimary.id);
      await restarted.reconcileRoleAssignmentsAndHeldQueue();

      expect(readDeliveredMembers()).toEqual(mode === "refuse" ? ["primary"] : ["cover"]);

      const receipt = restartedState.roleMessageAssignments?.[`${convId}::${post.message.id}`];
      if (mode === "refuse") {
        expect(receipt?.status).toBe("dispatched");
        expect(receipt?.sessionId).toBe("primary");
      } else if (mode === "drop-confirmation") {
        expect(receipt?.status).toBe("uncertain");
        expect(receipt?.sessionId).toBe("cover");
      } else {
        expect(receipt?.status).toBe("dispatched");
        expect(receipt?.sessionId).toBe("cover");
      }
      expect(
        restarted.workspaceStore
          .getLocalMessages(convId)
          .find((m) => m.id === post.message.id)?.roleDelivery,
      ).toBeUndefined();
    },
  );

  it.each(["before", "after-write", "after-ack"] as const)(
    "Regression A50@11: recovers a role post after abrupt SIGKILL daemon exit at %s",
    async (pause) => {
      const home = makeTempHome(`hq2-sigkill-role-${pause}-`);
      const { team, fable, neon } = makeTrio();
      const pausedPrimary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        harness: "claude",
        runtimeMode: "protocol",
        status: "quota_limited",
        cwd: home,
      };
      const busyCover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        harness: "codex",
        runtimeMode: "protocol",
        status: "working",
        cwd: home,
      };
      seedState(home, { teams: [team], sessions: [pausedPrimary, busyCover] });

      const peerScript = [
        'const fs = require("node:fs");',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const [dir, member, pauseAt] = process.argv.slice(2);',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.id == null) return;',
        '  let result = {};',
        '  if (req.method === "thread/start" || req.method === "thread/resume") {',
        '    if (pauseAt === "before") { fs.writeFileSync(dir + "/paused.tmp", "in handshake"); fs.renameSync(dir + "/paused.tmp", dir + "/paused"); return; }',
        '    result = { thread: { id: "thread-" + member } };',
        '  }',
        '  if (req.method === "turn/start") {',
        '    fs.appendFileSync(dir + "/actions.jsonl", JSON.stringify({ member, text: req.params.input[0].text }) + "\\n");',
        '    if (pauseAt === "after-write") { fs.writeFileSync(dir + "/paused.tmp", "received turn/start"); fs.renameSync(dir + "/paused.tmp", dir + "/paused"); return; }',
        '    result = { turn: { id: "turn-" + member } };',
        '  }',
        '  process.stdout.write(JSON.stringify({ id: req.id, result }) + "\\n");',
        '});',
      ].join("\n");

      const workerScript = [
        'import { writeFileSync } from "node:fs";',
        'const [dir, pauseAt, daemonModule] = process.argv.slice(2);',
        'const { Hq2Daemon } = await import(daemonModule);',
        'const d = new Hq2Daemon({ hq2Home: dir, enableBoardPolling: false, enablePlugins: false, installGlobalHooks: false });',
        'const cover = d.state.sessions.find((s) => s.id === "cover");',
        'cover.status = "completed";',
        'd.protocolManager.hooks.buildCommand = async (s) => ({',
        '  built: { argv: [process.execPath, dir + "/peer.cjs", dir, s.id, pauseAt], transport: "persistent-codex-app-server" },',
        '  env: {},',
        '});',
        'await d.flushQueuedWakeups(cover.id);',
        'if (pauseAt === "after-ack") writeFileSync(dir + "/paused", "flush finished");',
        'setInterval(() => {}, 5_000);',
      ].join("\n");

      const peerPath = join(home, "peer.cjs");
      const workerPath = join(home, "worker.ts");
      const auditPath = join(home, "actions.jsonl");
      writeFileSync(peerPath, peerScript);
      writeFileSync(workerPath, workerScript);
      writeFileSync(auditPath, "");

      const { daemon } = createTestDaemon(home);
      const convId = teamConversationId(team.id);
      daemon.workspaceStore.setPointPerson(convId, pausedPrimary.id);
      const text = "Verify write-ahead submitting checkpoint across SIGKILL";
      const { message, queuedSessionIds } = await daemon.sendLocalConversationPost({
        conversationId: convId,
        text,
      });
      expect(queuedSessionIds).toEqual(["cover"]);
      await daemon.shutdown();

      const modulePath = join(process.cwd(), "src", "daemon", "index.ts");
      const workerStderr: string[] = [];
      const worker = spawn("bun", [workerPath, home, pause, modulePath], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      worker.stderr?.on("data", (chunk: Buffer | string) => {
        workerStderr.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      });
      const stopped = new Promise<void>((resolve, reject) => {
        worker.once("close", () => resolve());
        worker.once("error", reject);
      });
      try {
        await waitForPausedMarker(worker, join(home, "paused"), workerStderr, 20_000);
        worker.kill("SIGKILL");
        await stopped;
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) {
          worker.kill("SIGKILL");
          await stopped;
        }
      }

      const key = `${convId}::${message.id}`;
      const diskBeforeRestart = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
      expect(diskBeforeRestart.roleMessageAssignments?.[key]?.status).toBe(
        pause === "before" ? "reserved" : pause === "after-write" ? "submitting" : "dispatched",
      );

      const { daemon: recovered } = createTestDaemon(home);
      const recState = (recovered as unknown as { state: Hq2DaemonState }).state;
      recState.sessions.find((s) => s.id === "cover")!.status = "quota_limited";
      recState.sessions.find((s) => s.id === "primary")!.status = "completed";
      const hooks = (
        recovered.protocolManager as unknown as {
          hooks: { buildCommand: (s: AgentSession) => Promise<unknown> };
        }
      ).hooks;
      vi.spyOn(hooks, "buildCommand").mockImplementation(async (s: AgentSession) => ({
        built: {
          argv: [process.execPath, peerPath, home, s.id, "respond"],
          transport: "persistent-codex-app-server",
        },
        env: {},
      }));

      await recovered.reconcileRoleAssignmentsAndHeldQueue();
      await recovered.flushQueuedWakeups("primary");
      await recovered.reconcileRoleAssignmentsAndHeldQueue();

      const recipients = readFileSync(auditPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { member: string; text: string })
        .filter((r) => r.text.includes(text))
        .map((r) => r.member);

      expect(recipients).toEqual(pause === "before" ? ["primary"] : ["cover"]);
      expect(recState.roleMessageAssignments?.[key]?.status).toBe(
        pause === "after-write" ? "uncertain" : "dispatched",
      );
      expect(
        recovered.workspaceStore.getLocalMessages(convId).find((m) => m.id === message.id)
          ?.roleDelivery,
      ).toBeUndefined();
    },
    30_000,
  );

  it.each(["direct", "merged", "steering", "tmux"] as const)(
    "Regression A50@12#1: records exactly one recipient after SIGKILL during %s delivery",
    async (path) => {
      const home = makeTempHome(`hq2-sigkill-path-${path}-`);
      const { team, fable, neon } = makeTrio();
      const pausedPrimary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        harness: "claude",
        runtimeMode: "protocol",
        status: "quota_limited",
        cwd: home,
      };
      const busyCover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        harness: "codex",
        runtimeMode: "protocol",
        status: "working",
        cwd: home,
      };
      seedState(home, { teams: [team], sessions: [pausedPrimary, busyCover] });

      const targetText = "Please verify the opening receipt.";
      const peerScript = [
        'const fs = require("node:fs");',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'const [dir, member, pauseAt] = process.argv.slice(2);',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.id == null) return;',
        '  let result = {};',
        '  if (req.method === "thread/start" || req.method === "thread/resume") result = { thread: { id: "thread-" + member } };',
        '  if (req.method === "turn/start" || req.method === "turn/steer") {',
        '    fs.appendFileSync(dir + "/actions.jsonl", JSON.stringify({ member, method: req.method, text: req.params.input[0].text }) + "\\n");',
        '    if (pauseAt === "after-write" && req.params.input[0].text.includes("Please verify the opening receipt.")) {',
        '      fs.writeFileSync(dir + "/paused.tmp", "received " + req.method);',
        '      fs.renameSync(dir + "/paused.tmp", dir + "/paused");',
        '      return;',
        '    }',
        '    result = { turn: { id: "turn-" + member } };',
        '  }',
        '  process.stdout.write(JSON.stringify({ id: req.id, result }) + "\\n");',
        '});',
      ].join("\n");

      const workerScript = [
        'const [dir, pauseAt, daemonModule, mode, rootId, target] = process.argv.slice(2);',
        'const { Hq2Daemon } = await import(daemonModule);',
        'const d = new Hq2Daemon({ hq2Home: dir, enableBoardPolling: false, enablePlugins: false, installGlobalHooks: false });',
        'const cover = d.state.sessions.find((s) => s.id === "cover");',
        'cover.status = "completed";',
        'd.protocolManager.hooks.buildCommand = async (s) => ({',
        '  built: { argv: [process.execPath, dir + "/peer.cjs", dir, s.id, pauseAt], transport: "persistent-codex-app-server" },',
        '  env: {},',
        '});',
        'if (mode === "merged") {',
        '  d.protocolManager.enqueueMessage(cover, "Peer update", { source: { kind: "board", label: "fixture" } });',
        '  await d.protocolManager.drainQueue(cover.id);',
        '} else if (mode === "steering") {',
        '  await d.flushQueuedWakeups(cover.id);',
        `  await d.sendLocalConversationPost({ conversationId: "${teamConversationId(team.id)}", threadId: rootId, text: target });`,
        '} else {',
        '  if (mode === "tmux") {',
        '    cover.runtimeMode = "interactive";',
        '    const origSend = d.tmux.sendText.bind(d.tmux);',
        '    d.tmux.sendText = async (...args) => { await origSend(...args); await new Promise(() => {}); };',
        '  }',
        `  await d.sendLocalConversationPost({ conversationId: "${teamConversationId(team.id)}", text: target });`,
        '}',
        'setInterval(() => {}, 5_000);',
      ].join("\n");

      const peerPath = join(home, "peer.cjs");
      const workerPath = join(home, "worker.ts");
      const auditPath = join(home, "actions.jsonl");
      writeFileSync(peerPath, peerScript);
      writeFileSync(workerPath, workerScript);
      writeFileSync(auditPath, "");

      const convId = teamConversationId(team.id);
      const { daemon } = createTestDaemon(home);
      daemon.workspaceStore.setPointPerson(convId, pausedPrimary.id);
      const rootText = path === "merged" ? targetText : "Open this work thread.";
      const { message, queuedSessionIds } = await daemon.sendLocalConversationPost({
        conversationId: convId,
        text: rootText,
      });
      expect(queuedSessionIds).toEqual(["cover"]);
      await daemon.shutdown();

      const socket = `hq2-test-${basename(home)}`;
      let ownTmux = false;
      if (path === "tmux") {
        const termPath = join(home, "terminal.cjs");
        writeFileSync(
          termPath,
          [
            'const fs = require("node:fs");',
            'const dir = process.argv[2];',
            'const rl = require("node:readline").createInterface({ input: process.stdin });',
            'rl.on("line", (text) => {',
            '  if (!text.includes("Please verify the opening receipt.")) return;',
            '  fs.appendFileSync(dir + "/actions.jsonl", JSON.stringify({ member: "cover", method: "tmux", text }) + "\\n");',
            '  fs.writeFileSync(dir + "/paused.tmp", "terminal received line");',
            '  fs.renameSync(dir + "/paused.tmp", dir + "/paused");',
            '});',
          ].join("\n"),
        );
        execFileSync("tmux", [
          "-L",
          socket,
          "-f",
          "/dev/null",
          "new-session",
          "-d",
          "-s",
          busyCover.tmuxSession,
          process.execPath,
          termPath,
          home,
        ]);
        ownTmux = true;
        // afterEach also runs when the test times out; the finally below does not.
        cleanups.push(() => {
          try {
            execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
          } catch {
            // already gone
          }
        });
      }

      const modulePath = join(process.cwd(), "src", "daemon", "index.ts");
      const workerStderr: string[] = [];
      const worker = spawn(
        "bun",
        [workerPath, home, "after-write", modulePath, path, message.id, targetText],
        { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HQ2_TMUX_SOCKET: socket } },
      );
      worker.stderr?.on("data", (chunk: Buffer | string) => {
        workerStderr.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      });
      const stopped = new Promise<void>((resolve, reject) => {
        worker.once("close", () => resolve());
        worker.once("error", reject);
      });
      try {
        await waitForPausedMarker(worker, join(home, "paused"), workerStderr, 20_000);
        worker.kill("SIGKILL");
        await stopped;
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) {
          worker.kill("SIGKILL");
          await stopped;
        }
        if (ownTmux) {
          try {
            execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
          } catch {
            // ignore cleanup errors
          }
        }
      }

      const disk = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as Hq2DaemonState;
      const { daemon: recovered } = createTestDaemon(home);
      const targetMsg = recovered.workspaceStore
        .getLocalMessages(convId)
        .find((m) => m.text === targetText)!;
      const key = `${convId}::${targetMsg.id}`;
      expect(disk.roleMessageAssignments?.[key]?.status).toBe("submitting");

      const recState = (recovered as unknown as { state: Hq2DaemonState }).state;
      recState.sessions.find((s) => s.id === "cover")!.status = "quota_limited";
      recState.sessions.find((s) => s.id === "primary")!.status = "completed";
      const hooks = (
        recovered.protocolManager as unknown as {
          hooks: { buildCommand: (s: AgentSession) => Promise<unknown> };
        }
      ).hooks;
      vi.spyOn(hooks, "buildCommand").mockImplementation(async (s: AgentSession) => ({
        built: {
          argv: [process.execPath, peerPath, home, s.id, "respond"],
          transport: "persistent-codex-app-server",
        },
        env: {},
      }));

      await recovered.reconcileRoleAssignmentsAndHeldQueue();
      await recovered.flushQueuedWakeups("primary");
      await recovered.reconcileRoleAssignmentsAndHeldQueue();

      const recipients = readFileSync(auditPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { member: string; text: string })
        .filter((r) => r.text.includes(targetText))
        .map((r) => r.member);

      expect(recipients).toEqual(["cover"]);
      expect(recState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
      expect(
        recovered.workspaceStore.getLocalMessages(convId).find((m) => m.id === targetMsg.id)
          ?.roleDelivery,
      ).toBeUndefined();
    },
    30_000,
  );

  it.each(["confirmed", "lost"] as const)(
    "Regression A50@12#2: keeps one recipient across remote cover queue handoff when RPC reply is %s",
    async (ack) => {
      const hubHome = makeTempHome(`hq2-remote-ack-hub-${ack}-`);
      const remoteHome = makeTempHome(`hq2-remote-ack-worker-${ack}-`);
      const { team, fable, neon } = makeTrio();
      const primary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        runtimeMode: "protocol",
        status: "quota_limited",
      };
      const cover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        runtimeMode: "protocol",
        status: "working",
      };
      seedState(hubHome, {
        teams: [team],
        sessions: [primary],
        hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
      });
      seedState(remoteHome, { teams: [team], sessions: [cover] });

      const { daemon: hub } = createTestDaemon(hubHome);
      const { daemon: remote } = createTestDaemon(remoteHome);
      const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
      const remoteState = (remote as unknown as { state: Hq2DaemonState }).state;
      const livePrimary = hubState.sessions.find((s) => s.id === "primary")!;
      const liveCover = remoteState.sessions.find((s) => s.id === "cover")!;

      const hubShim = hub as unknown as {
        remoteSnapshots: Map<string, DaemonSnapshot>;
        remoteProxies: Map<string, unknown>;
      };
      hubShim.remoteSnapshots.set("builder", remote.getSnapshot());
      type WakeArgs = {
        sessionId: string;
        event: Parameters<Hq2Daemon["sendWakeupToSession"]>[1];
        customPromptText?: string;
        mirrorLocalRoot?: Parameters<Hq2Daemon["sendWakeupToSession"]>[3];
      };
      const proxyState = { alias: "builder", target: "fixture", status: "connected", harnesses: [] };
      hubShim.remoteProxies.set("builder", {
        state: proxyState,
        dispose: () => {},
        call: async (method: string, params: WakeArgs) => {
          if (method !== "session.wakeup") throw new Error(`unexpected RPC ${method}`);
          const res = await remote.sendWakeupToSession(
            params.sessionId,
            params.event,
            params.customPromptText,
            params.mirrorLocalRoot,
          );
          if (ack === "lost") {
            throw new Error("disconnected after remote queue write");
          }
          return res;
        },
      });

      const convId = teamConversationId(team.id);
      hub.workspaceStore.setPointPerson(convId, livePrimary.id);

      const hubDelivered: string[] = [];
      const remoteDelivered: string[] = [];
      vi.spyOn(hub as unknown as { renderThreadNotes: () => Promise<string> }, "renderThreadNotes").mockResolvedValue("Check handoff");
      vi.spyOn(hub.protocolManager, "sendMessage").mockImplementation(async (s) => {
        hubDelivered.push(s.id);
        return { queued: false, steered: false };
      });
      vi.spyOn(remote as unknown as { renderThreadNotes: () => Promise<string> }, "renderThreadNotes").mockResolvedValue("Check handoff");
      vi.spyOn(remote.protocolManager, "sendMessage").mockImplementation(async (s) => {
        remoteDelivered.push(s.id);
        return { queued: false, steered: false };
      });

      const post = await hub.sendLocalConversationPost({
        conversationId: convId,
        text: "Can whoever is covering check the handoff?",
      });
      if (ack === "confirmed") {
        expect(post.queuedSessionIds).toEqual(["cover"]);
        hubShim.remoteSnapshots.set("builder", remote.getSnapshot());
      } else {
        proxyState.status = "disconnected";
      }
      expect(liveCover.queuedWakeups.map((w) => w.messageId)).toContain(post.message.id);

      livePrimary.status = "completed";
      await hub.reconcileRoleAssignmentsAndHeldQueue();

      liveCover.status = "completed";
      await remote.flushQueuedWakeups(liveCover.id);

      expect([...remoteDelivered, ...hubDelivered]).toEqual(["cover"]);
      const key = `${convId}::${post.message.id}`;
      expect(hubState.roleMessageAssignments?.[key]?.status).toBe(
        ack === "lost" ? "uncertain" : "dispatched",
      );
    },
  );

  it.each(["normal", "request lost", "reply lost", "reply lost after remote flush"] as const)(
    "Regression A50@13#1: reconciles remote role handoff after reconnect (%s)",
    async (mode) => {
      const hubHome = makeTempHome(`hq2-remote-reconn-hub-${mode.replace(/\s+/g, "-")}-`);
      const remoteHome = makeTempHome(`hq2-remote-reconn-worker-${mode.replace(/\s+/g, "-")}-`);
      const { team, fable, neon } = makeTrio();
      const primary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        runtimeMode: "protocol",
        status: "quota_limited",
      };
      const cover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        runtimeMode: "protocol",
        status: "working",
      };
      seedState(hubHome, {
        teams: [team],
        sessions: [primary],
        hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
      });
      seedState(remoteHome, { teams: [team], sessions: [cover] });

      const { daemon: hub } = createTestDaemon(hubHome);
      const { daemon: remote } = createTestDaemon(remoteHome);
      const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
      const remoteState = (remote as unknown as { state: Hq2DaemonState }).state;
      const livePrimary = hubState.sessions.find((s) => s.id === "primary")!;
      const liveCover = remoteState.sessions.find((s) => s.id === "cover")!;

      const hubDelivered: string[] = [];
      const remoteDelivered: string[] = [];
      vi.spyOn(
        hub as unknown as { renderThreadNotes: () => Promise<string> },
        "renderThreadNotes",
      ).mockResolvedValue("Check handoff");
      vi.spyOn(hub.protocolManager, "sendMessage").mockImplementation(async (s) => {
        hubDelivered.push(s.id);
        return { queued: false, steered: false };
      });
      vi.spyOn(
        remote as unknown as { renderThreadNotes: () => Promise<string> },
        "renderThreadNotes",
      ).mockResolvedValue("Check handoff");
      vi.spyOn(remote.protocolManager, "sendMessage").mockImplementation(async (s) => {
        remoteDelivered.push(s.id);
        return { queued: false, steered: false };
      });

      const hubTransport = hub as unknown as {
        remoteProxies: Map<string, unknown>;
        applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
      };
      let dropFirst = mode !== "normal";
      const proxy = {
        state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
        dispose() {},
        call: async (name: string, params: unknown) => {
          if (name === "session.wakeup" && dropFirst) {
            dropFirst = false;
            if (mode === "reply lost" || mode === "reply lost after remote flush") {
              await remote.handleRpcRequest(name, params);
            }
            throw new Error("connection interrupted");
          }
          return remote.handleRpcRequest(name, params);
        },
      };
      hubTransport.remoteProxies.set("builder", proxy);
      hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());

      const convId = teamConversationId(team.id);
      hub.workspaceStore.setPointPerson(convId, livePrimary.id);

      const post = await hub.sendLocalConversationPost({
        conversationId: convId,
        text: "Can whoever is covering check the handoff?",
      });
      const key = `${convId}::${post.message.id}`;

      const queuedBeforeReconnect = liveCover.queuedWakeups.some(
        (w) => w.messageId === post.message.id,
      );
      expect(queuedBeforeReconnect).toBe(mode !== "request lost");

      // While offline, primary recovers — hub must NEVER reassign an uncertain remote handoff.
      proxy.state.status = "offline";
      livePrimary.status = "completed";
      await hub.reconcileRoleAssignmentsAndHeldQueue();
      expect(hubDelivered).toEqual([]);
      if (mode !== "normal") {
        expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
        expect(hubState.roleMessageAssignments?.[key]?.pendingRemoteHandoff?.host).toBe("builder");
      }

      // If remote already flushed before reconnect, its queuedWakeups will be empty at reconnect time,
      // testing idempotent deduplication via remoteWakeupReceipts!
      if (mode === "reply lost after remote flush") {
        liveCover.status = "completed";
        await remote.flushQueuedWakeups(liveCover.id);
      }

      // Remote host reconnects -> hub reconciles uncertain remote receipt!
      proxy.state.status = "connected";
      hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
      await hub.reconcileRemoteHost("builder", proxy as never);
      await hub.reconcileRoleAssignmentsAndHeldQueue();

      if (mode !== "reply lost after remote flush") {
        liveCover.status = "completed";
        await remote.flushQueuedWakeups(liveCover.id);
      }

      hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
      await hub.reconcileRemoteHost("builder", proxy as never);
      await hub.reconcileRoleAssignmentsAndHeldQueue();

      const recipients = [...hubDelivered, ...remoteDelivered];
      const receipt = hubState.roleMessageAssignments?.[key];
      expect(recipients).toEqual(["cover"]);
      expect(receipt?.status).toBe("dispatched");
      expect(receipt?.sessionId).toBe("cover");
      expect(receipt?.pendingRemoteHandoff).toBeUndefined();
      expect(
        hub.workspaceStore.getLocalMessages(convId).find((m) => m.id === post.message.id)
          ?.roleDelivery,
      ).toBeUndefined();
    },
  );

  it("Regression A50@13#2: absent queue row in snapshot while remote is unreachable keeps uncertain and never reassigns to primary", async () => {
    const hubHome = makeTempHome("hq2-remote-unreachable-hub-");
    const remoteHome = makeTempHome("hq2-remote-unreachable-worker-");
    const { team, fable, neon } = makeTrio();
    const primary: AgentSession = {
      ...fable,
      id: "primary",
      name: "primary",
      runtimeMode: "protocol",
      status: "quota_limited",
    };
    const cover: AgentSession = {
      ...neon,
      id: "cover",
      name: "cover",
      runtimeMode: "protocol",
      status: "working",
    };
    seedState(hubHome, {
      teams: [team],
      sessions: [primary],
      hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
    });
    seedState(remoteHome, { teams: [team], sessions: [cover] });

    const { daemon: hub } = createTestDaemon(hubHome);
    const { daemon: remote } = createTestDaemon(remoteHome);
    const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
    const livePrimary = hubState.sessions.find((s) => s.id === "primary")!;

    const hubDelivered: string[] = [];
    vi.spyOn(
      hub as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue("Check handoff");
    vi.spyOn(hub.protocolManager, "sendMessage").mockImplementation(async (s) => {
      hubDelivered.push(s.id);
      return { queued: false, steered: false };
    });

    const hubTransport = hub as unknown as {
      remoteProxies: Map<string, unknown>;
      applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
    };
    const proxy = {
      state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
      dispose() {},
      call: async () => {
        throw new Error("remote unreachable");
      },
    };
    hubTransport.remoteProxies.set("builder", proxy);
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());

    const convId = teamConversationId(team.id);
    hub.workspaceStore.setPointPerson(convId, livePrimary.id);

    const post = await hub.sendLocalConversationPost({
      conversationId: convId,
      text: "Check unreachable remote behavior",
    });
    const key = `${convId}::${post.message.id}`;

    // Remote snapshot has an empty queue for `cover`, and RPC stays failing/unreachable.
    livePrimary.status = "completed";
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
    await hub.reconcileRemoteHost("builder", proxy as never);
    await hub.reconcileRoleAssignmentsAndHeldQueue();

    expect(hubDelivered).toEqual([]);
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
    expect(hubState.roleMessageAssignments?.[key]?.sessionId).toBe("cover");
    expect(hubState.roleMessageAssignments?.[key]?.pendingRemoteHandoff?.host).toBe("builder");

    // Also offline with empty snapshot: still stays uncertain and does not reassign to primary.
    proxy.state.status = "offline";
    await hub.reconcileRoleAssignmentsAndHeldQueue();
    expect(hubDelivered).toEqual([]);
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
  });

  it.each([
    "ordinary restart",
    "legacy peer without capability",
    "aged out",
    "overlapping retry",
    "uncertain native result",
  ] as const)(
    "Regression A50@14#1: remote receipt proof survives %s",
    async (mode) => {
      const root = makeTempHome(`hq2-remote-proof-${mode.replace(/\s+/g, "-")}-`);
      const hubHome = join(root, "hub");
      const remoteHome = join(root, "remote");
      mkdirSync(hubHome, { recursive: true });
      mkdirSync(remoteHome, { recursive: true });

      const { team, fable, neon } = makeTrio();
      const primary: AgentSession = {
        ...fable,
        id: "primary",
        name: "primary",
        harness: "claude",
        runtimeMode: "protocol",
        status: "quota_limited",
      };
      const cover: AgentSession = {
        ...neon,
        id: "cover",
        name: "cover",
        harness: "claude",
        runtimeMode: "protocol",
        status: "completed",
      };
      seedState(hubHome, {
        teams: [team],
        sessions: [primary],
        hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
      });
      seedState(remoteHome, { teams: [team], sessions: [cover] });

      const { daemon: hub } = createTestDaemon(hubHome);
      let { daemon: remote } = createTestDaemon(remoteHome);
      const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
      const hubTransport = hub as unknown as {
        remoteProxies: Map<string, unknown>;
        applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
      };

      const instruction = "Verify the handoff.";
      const seen: string[] = [];
      let resolveFirstStarted!: () => void;
      const firstStarted = new Promise<void>((r) => {
        resolveFirstStarted = r;
      });
      let resolveFinishFirst!: () => void;
      const finishFirst = new Promise<void>((r) => {
        resolveFinishFirst = r;
      });
      let firstNative = true;
      let detached: Promise<unknown> | undefined;
      let intercepted: { sessionId: string; event: AgentSession["queuedWakeups"][number] } | undefined;
      const rpcCallsAfterReconnect: string[] = [];
      let reconnected = false;

      const instrument = (d: Hq2Daemon) => {
        vi.spyOn(
          d as unknown as { renderThreadNotes: () => Promise<string> },
          "renderThreadNotes",
        ).mockResolvedValue(instruction);
        vi.spyOn(d.protocolManager, "sendMessage").mockImplementation(async (_s, prompt, opts) => {
          if (firstNative && mode === "overlapping retry") {
            firstNative = false;
            resolveFirstStarted();
            await finishFirst;
            return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
          }
          opts?.onBeforePromptWrite?.();
          if (firstNative && mode === "uncertain native result") {
            firstNative = false;
            return { queued: false, steered: false, dispatchOutcome: "uncertain" };
          }
          if (prompt === instruction) seen.push("cover");
          firstNative = false;
          return { queued: false, steered: false };
        });
      };

      instrument(remote);
      const proxy = {
        state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
        hasCapability: (cap: string) =>
          mode === "legacy peer without capability" ? false : cap === "role.reconcileRemoteWakeup",
        dispose() {},
        call: async (name: string, params: unknown) => {
          if (reconnected) rpcCallsAfterReconnect.push(name);
          if (name === "session.wakeup" && !intercepted) {
            intercepted = params as { sessionId: string; event: AgentSession["queuedWakeups"][number] };
            if (mode === "overlapping retry") {
              detached = remote.handleRpcRequest(name, params);
              await firstStarted;
            } else {
              await remote.handleRpcRequest(name, params);
            }
            proxy.state.status = "offline";
            throw new Error("reply not received");
          }
          return remote.handleRpcRequest(name, params);
        },
      };

      hubTransport.remoteProxies.set("builder", proxy);
      hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());

      const convId = teamConversationId(team.id);
      hub.workspaceStore.setPointPerson(convId, primary.id);

      const post = await hub.sendLocalConversationPost({
        conversationId: convId,
        text: instruction,
      });
      expect(intercepted).toBeDefined();
      const sourceId = post.message.id;
      const key = `${convId}::${sourceId}`;

      if (mode === "aged out") {
        for (let i = 0; i < 502; i++) {
          const id = `later-${i}`;
          await remote.handleRpcRequest("session.wakeup", {
            sessionId: "cover",
            customPromptText: "other",
            event: { ...intercepted!.event, id, messageId: id, messages: undefined },
          });
        }
      }

      if (mode === "aged out" || mode === "ordinary restart") {
        await remote.shutdown();
        const reopened = createTestDaemon(remoteHome);
        remote = reopened.daemon;
        const restoredCover = (
          remote as unknown as { state: Hq2DaemonState }
        ).state.sessions.find((s) => s.id === "cover")!;
        restoredCover.status = "completed";
        instrument(remote);
      }

      reconnected = true;
      proxy.state.status = "connected";
      hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
      const reconciliation = hub.reconcileRemoteHost("builder", proxy as never);
      if (mode === "overlapping retry") {
        await new Promise<void>((r) => setImmediate(r));
        resolveFinishFirst();
        await detached;
      }
      await reconciliation;
      await hub.reconcileRoleAssignmentsAndHeldQueue();

      if (mode === "uncertain native result") {
        expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
        expect(seen).toHaveLength(0);
      } else if (mode === "legacy peer without capability") {
        expect(seen).toHaveLength(1);
        expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
        expect(rpcCallsAfterReconnect).not.toContain("session.wakeup");
        expect(rpcCallsAfterReconnect).not.toContain("role.reconcileRemoteWakeup");
      } else {
        expect(seen).toHaveLength(1);
        expect(hubState.roleMessageAssignments?.[key]?.status).toBe("dispatched");
        expect(hubState.roleMessageAssignments?.[key]?.pendingRemoteHandoff).toBeUndefined();
      }
    },
  );

  it("Regression A50@14#2: watermark & expiry safety refuse late replay after eviction", async () => {
    const remoteHome = makeTempHome("hq2-remote-watermark-");
    const { team, neon } = makeTrio();
    const cover: AgentSession = {
      ...neon,
      id: "cover",
      name: "cover",
      runtimeMode: "protocol",
      status: "completed",
    };
    const nowMs = Date.now();
    seedState(remoteHome, {
      teams: [team],
      sessions: [cover],
      remoteWakeupReceiptWatermarkMs: nowMs - 10_000,
    });

    const { daemon: remote } = createTestDaemon(remoteHome);
    const sendSpy = vi.spyOn(remote.protocolManager, "sendMessage").mockResolvedValue({
      queued: false,
      steered: false,
    });

    // Case 1: handoff createdAtMs <= watermark -> refused as uncertain, zero replay!
    const resWatermark = (await remote.handleRpcRequest("role.reconcileRemoteWakeup", {
      handoffId: "h-old",
      sessionId: "cover",
      event: {
        id: "ev-old",
        threadId: "t-old",
        channel: team.boardChannel,
        reason: "human_reply",
        summary: "Old post",
        messageId: "msg_evicted",
        receivedAt: new Date(nowMs - 20_000).toISOString(),
        addressedToRole: true,
        roleConversationId: teamConversationId(team.id),
      },
      createdAtMs: nowMs - 20_000,
      expiresAtMs: nowMs + 60_000,
    })) as { ok: boolean; outcome: string; reason?: string };

    expect(resWatermark).toEqual({
      ok: true,
      outcome: "uncertain",
      reason: "receipt_window_expired",
    });

    // Case 2: handoff past expiresAtMs -> refused as uncertain, zero replay!
    const resExpired = (await remote.handleRpcRequest("role.reconcileRemoteWakeup", {
      handoffId: "h-exp",
      sessionId: "cover",
      event: {
        id: "ev-exp",
        threadId: "t-exp",
        channel: team.boardChannel,
        reason: "human_reply",
        summary: "Expired post",
        messageId: "msg_expired",
        receivedAt: new Date(nowMs - 5_000).toISOString(),
        addressedToRole: true,
        roleConversationId: teamConversationId(team.id),
      },
      createdAtMs: nowMs - 5_000,
      expiresAtMs: nowMs - 1_000,
    })) as { ok: boolean; outcome: string; reason?: string };

    expect(resExpired).toEqual({
      ok: true,
      outcome: "uncertain",
      reason: "receipt_window_expired",
    });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("Regression A50@15#1: old peer upgraded in place after unconfirmed handoff refuses replay via remoteReceiptCapableAtSend", async () => {
    const root = makeTempHome("hq2-peer-upgrade-");
    const hubHome = join(root, "hub");
    const remoteHome = join(root, "remote");
    mkdirSync(hubHome, { recursive: true });
    mkdirSync(remoteHome, { recursive: true });

    const { team, fable, neon } = makeTrio();
    const primary: AgentSession = {
      ...fable,
      id: "primary",
      name: "primary",
      harness: "claude",
      runtimeMode: "protocol",
      status: "quota_limited",
    };
    const cover: AgentSession = {
      ...neon,
      id: "cover",
      name: "cover",
      harness: "claude",
      runtimeMode: "protocol",
      status: "completed",
    };
    seedState(hubHome, {
      teams: [team],
      sessions: [primary],
      hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
    });
    seedState(remoteHome, { teams: [team], sessions: [cover] });

    const { daemon: hub } = createTestDaemon(hubHome);
    let { daemon: remote } = createTestDaemon(remoteHome);
    const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
    const hubTransport = hub as unknown as {
      remoteProxies: Map<string, unknown>;
      applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
    };

    const prompt = "Check the rolling-upgrade handoff.";
    const copies: string[] = [];
    const observe = (d: Hq2Daemon) => {
      vi.spyOn(
        d as unknown as { renderThreadNotes: () => Promise<string> },
        "renderThreadNotes",
      ).mockResolvedValue(prompt);
      vi.spyOn(d.protocolManager, "sendMessage").mockImplementation(async (_s, text, opts) => {
        opts?.onBeforePromptWrite?.();
        if (text === prompt) copies.push("cover");
        return { queued: false, steered: false };
      });
    };
    observe(remote);

    let peerUpgraded = false;
    const callsAfterUpgrade: string[] = [];
    const proxy = {
      state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
      hasCapability: (cap: string) => (peerUpgraded ? cap === "role.reconcileRemoteWakeup" : false),
      dispose() {},
      call: async (name: string, params: unknown) => {
        if (peerUpgraded) callsAfterUpgrade.push(name);
        if (name === "session.wakeup") {
          await remote.handleRpcRequest(name, params);
          proxy.state.status = "offline";
          throw new Error("lost reply");
        }
        return remote.handleRpcRequest(name, params);
      },
    };

    hubTransport.remoteProxies.set("builder", proxy);
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
    const convId = teamConversationId(team.id);
    hub.workspaceStore.setPointPerson(convId, primary.id);

    const post = await hub.sendLocalConversationPost({ conversationId: convId, text: prompt });
    const key = `${convId}::${post.message.id}`;
    expect(copies).toEqual(["cover"]);
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
    expect(
      hubState.roleMessageAssignments?.[key]?.pendingRemoteHandoff?.remoteReceiptCapableAtSend,
    ).toBe(false);

    // Simulate peer upgrading in place with an empty remote receipt table (as an old peer had none)
    // and now advertising `role.reconcileRemoteWakeup`.
    await remote.shutdown();
    const freshRemoteHome = join(root, "upgraded-remote");
    mkdirSync(freshRemoteHome, { recursive: true });
    seedState(freshRemoteHome, { teams: [team], sessions: [cover] });
    remote = createTestDaemon(freshRemoteHome).daemon;
    observe(remote);

    peerUpgraded = true;
    proxy.state.status = "connected";
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
    await hub.reconcileRemoteHost("builder", proxy as never);
    await hub.reconcileRoleAssignmentsAndHeldQueue();

    expect(copies).toEqual(["cover"]);
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
    expect(callsAfterUpgrade).not.toContain("role.reconcileRemoteWakeup");
    expect(callsAfterUpgrade).not.toContain("session.wakeup");
  });

  it("Regression A50@15#2: legacy handoff with undefined remoteReceiptCapableAtSend stays uncertain without replay, but settles on positive snapshot proof", async () => {
    const root = makeTempHome("hq2-legacy-handoff-");
    const hubHome = join(root, "hub");
    const remoteHome = join(root, "remote");
    mkdirSync(hubHome, { recursive: true });
    mkdirSync(remoteHome, { recursive: true });

    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    const msgId = "local_legacy_handoff_1";
    const key = `${convId}::${msgId}`;
    const primary: AgentSession = {
      ...fable,
      id: "primary",
      name: "primary",
      runtimeMode: "protocol",
      status: "completed",
    };
    const cover: AgentSession = {
      ...neon,
      id: "cover",
      name: "cover",
      runtimeMode: "protocol",
      status: "working",
    };
    const legacyEvent: AgentSession["queuedWakeups"][number] = {
      id: "ev-legacy",
      threadId: msgId,
      channel: team.boardChannel,
      reason: "human_reply",
      summary: "Legacy handoff",
      messageId: msgId,
      receivedAt: team.createdAt,
      addressedToRole: true,
      roleConversationId: convId,
    };
    seedState(hubHome, {
      teams: [team],
      sessions: [primary],
      hosts: [{ alias: "builder", target: "fixture", addedAt: team.createdAt }],
      roleMessageAssignments: {
        [key]: {
          sessionId: "cover",
          status: "uncertain",
          updatedAt: team.createdAt,
          pendingRemoteHandoff: {
            handoffId: "h-legacy",
            host: "builder",
            sessionId: "cover",
            event: legacyEvent,
            createdAtMs: Date.now() - 1_000,
            expiresAtMs: Date.now() + 60_000,
            // remoteReceiptCapableAtSend intentionally omitted (undefined)
          },
        },
      },
    });
    seedState(remoteHome, { teams: [team], sessions: [cover] });

    const { daemon: hub } = createTestDaemon(hubHome);
    const { daemon: remote } = createTestDaemon(remoteHome);
    const hubState = (hub as unknown as { state: Hq2DaemonState }).state;
    const remoteState = (remote as unknown as { state: Hq2DaemonState }).state;
    const hubTransport = hub as unknown as {
      remoteProxies: Map<string, unknown>;
      applyRemoteSnapshot: (alias: string, snap: DaemonSnapshot) => void;
    };

    const calls: string[] = [];
    const proxy = {
      state: { alias: "builder", target: "fixture", status: "connected", harnesses: [] },
      hasCapability: () => true,
      dispose() {},
      call: async (name: string, params: unknown) => {
        calls.push(name);
        return remote.handleRpcRequest(name, params);
      },
    };
    hubTransport.remoteProxies.set("builder", proxy);
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());

    // Without snapshot proof, undefined remoteReceiptCapableAtSend MUST NOT call reconcileRemoteWakeup or session.wakeup.
    await hub.reconcileRemoteHost("builder", proxy as never);
    await hub.reconcileRoleAssignmentsAndHeldQueue();
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("uncertain");
    expect(calls).not.toContain("role.reconcileRemoteWakeup");
    expect(calls).not.toContain("session.wakeup");

    // Once a fresh remote snapshot positively shows `msgId` in `cover.queuedWakeups`, settle to `"dispatched"`.
    remoteState.sessions.find((s) => s.id === "cover")!.queuedWakeups.push(legacyEvent);
    hubTransport.applyRemoteSnapshot("builder", remote.getSnapshot());
    await hub.reconcileRemoteHost("builder", proxy as never);
    expect(hubState.roleMessageAssignments?.[key]?.status).toBe("dispatched");
    expect(hubState.roleMessageAssignments?.[key]?.pendingRemoteHandoff).toBeUndefined();
  });

  it("R14: saves and holds normal team messages when all agents are explicitly stopped, keeps them stopped, survives restart, and delivers once on concurrent start", async () => {
    const hq2Home = makeTempHome("hq2-r14-all-stopped-");
    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    const stoppedA: AgentSession = {
      ...fable,
      id: "s-stop-a",
      name: "alpha",
      boardProfile: "alpha",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    const stoppedB: AgentSession = {
      ...neon,
      id: "s-stop-b",
      name: "beta",
      boardProfile: "beta",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [stoppedA, stoppedB] });

    const { daemon: first } = createTestDaemon(hq2Home);
    const receipt = await first.sendLocalConversationPost({
      conversationId: convId,
      text: "Check release notes when someone starts",
    });

    // Durably saved & held, clear notice, ZERO auto-starts!
    expect(receipt.held).toBe(true);
    expect(receipt.deliveredSessionIds).toEqual([]);
    expect(receipt.undeliveredReason).toContain("No agent is running — message saved");
    expect(receipt.undeliveredReason).toContain("hq2 start");
    expect(receipt.undeliveredReason).toContain("hq2 team start");
    const snap1 = first.getSnapshot();
    expect(snap1.sessions.every((s) => s.desiredState === "stopped" && s.status === "stopped")).toBe(true);
    expect(snap1.heldRoleMessages?.some((h) => h.sourceMessageId === receipt.message.id)).toBe(true);
    expect(first.workspaceStore.getLocalMessages(convId).some((m) => m.id === receipt.message.id)).toBe(true);
    const act1 = buildActivityItems({
      snapshot: snap1,
      workspace: first.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(act1.awaiting.some((a) => a.kind === "undelivered_message" && a.threadId === receipt.message.id)).toBe(
      true,
    );
    await first.shutdown();

    // Restart daemon from disk -> saved message & Activity item survive intact
    const { daemon: second } = createTestDaemon(hq2Home);
    (second as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    const snap2 = second.getSnapshot();
    expect(snap2.sessions.every((s) => s.desiredState === "stopped" && s.status === "stopped")).toBe(true);
    expect(snap2.heldRoleMessages?.some((h) => h.sourceMessageId === receipt.message.id)).toBe(true);
    expect(second.workspaceStore.getLocalMessages(convId).some((m) => m.id === receipt.message.id)).toBe(true);

    // Start BOTH stopped members concurrently -> saved message is delivered EXACTLY ONCE!
    const delivered: Array<{ sessionId: string; prompt: string }> = [];
    const pm = second.protocolManager as unknown as {
      sendMessage: (
        session: AgentSession,
        prompt: string,
        opts?: { onBeforePromptWrite?: () => void },
      ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
    };
    pm.sendMessage = async (session, prompt, opts) => {
      opts?.onBeforePromptWrite?.();
      await new Promise((r) => setTimeout(r, 15));
      delivered.push({ sessionId: session.id, prompt });
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    };

    await Promise.all([second.startSession(stoppedA.id), second.startSession(stoppedB.id)]);

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.prompt).toContain("Check release notes when someone starts");
    expect(second.getSnapshot().heldRoleMessages ?? []).toHaveLength(0);
  });

  it("R3 (Case B): mid-turn crash after prompt acceptance preserves acceptance receipt, never replays side effects, hands off once to a single recovery owner on concurrent start, and resolves Activity", async () => {
    const hq2Home = makeTempHome("hq2-r3-midturn-crash-");
    const markerFile = join(hq2Home, "durable-side-effect.marker");
    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    const owner: AgentSession = {
      ...fable,
      id: "s-r3-owner",
      name: "fable",
      boardProfile: "fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
    };
    const cover: AgentSession = {
      ...neon,
      id: "s-r3-cover",
      name: "neon",
      boardProfile: "neon",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [owner, cover] });

    const { daemon } = createTestDaemon(hq2Home);
    (daemon as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    const daemonInternal = daemon as unknown as {
      state: Hq2DaemonState;
      protocolManager: {
        sendMessage: (
          session: AgentSession,
          prompt: string,
          opts?: { onBeforePromptWrite?: () => void; source?: { label?: string } },
        ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
        hooks: {
          onStatusChange?: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
        };
      };
    };

    const originalTaskText = "RUN_ONE_TIME_MIGRATION_SIDE_EFFECT";
    const recoveryDeliveries: Array<{ sessionId: string; prompt: string }> = [];
    let failFirstRecoveryPreWrite = true;

    daemonInternal.protocolManager.sendMessage = async (session, prompt, opts) => {
      if (opts?.source?.label === "recovery_handoff") {
        if (failFirstRecoveryPreWrite) {
          failFirstRecoveryPreWrite = false;
          // Pre-write recovery failure must release claim so retry succeeds cleanly
          return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
        }
        opts?.onBeforePromptWrite?.();
        await new Promise((r) => setTimeout(r, 20));
        recoveryDeliveries.push({ sessionId: session.id, prompt });
        return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
      }

      // Original prompt execution: accept prompt, write durable marker file, then crash mid-turn before replying!
      opts?.onBeforePromptWrite?.();
      appendFileSync(markerFile, `executed-by:${session.id}\n`, "utf8");
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    };

    const post = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: originalTaskText,
    });
    const assignmentKey = `${convId}::${post.message.id}`;

    // Verify original prompt was accepted and durable side effect ran ONCE
    expect(post.deliveredSessionIds).toEqual([owner.id]);
    expect(readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(daemonInternal.state.roleMessageAssignments?.[assignmentKey]).toMatchObject({
      sessionId: owner.id,
      status: "dispatched",
    });

    // Crash owner mid-turn BEFORE posting any reply in the thread
    daemonInternal.protocolManager.hooks.onStatusChange?.(owner.id, "crashed", "Process exited with code 137");

    // 1. Original acceptance receipt MUST be preserved, original prompt NEVER re-queued!
    expect(daemonInternal.state.roleMessageAssignments?.[assignmentKey]).toMatchObject({
      sessionId: owner.id,
      status: "dispatched",
    });
    expect(daemonInternal.state.unassignedRoleQueue?.[convId] ?? []).toHaveLength(0);

    // 2. Durable InterruptedTurnRecord persisted in state.json AND surfaced as interrupted_turn Activity item!
    const snapCrashed = daemon.getSnapshot();
    expect(snapCrashed.interruptedTurns).toHaveLength(1);
    expect(snapCrashed.interruptedTurns![0]).toMatchObject({
      conversationId: convId,
      threadId: post.message.id,
      sourceMessageId: post.message.id,
      originalSessionId: owner.id,
      originalSessionName: "fable",
    });
    const actBefore = buildActivityItems({
      snapshot: snapCrashed,
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    const interruptedItem = actBefore.awaiting.find((a) => a.kind === "interrupted_turn");
    expect(interruptedItem).toBeDefined();
    expect(interruptedItem!.threadId).toBe(post.message.id);
    expect(interruptedItem!.sourceMessageId).toBe(post.message.id);
    expect(interruptedItem!.title).toContain("fable crashed mid-turn");

    // 3. First recovery attempt fails pre-write -> claim is released so subsequent start succeeds cleanly!
    await daemon.startSession(owner.id);
    expect(recoveryDeliveries).toHaveLength(0);
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns![0]!.claimedBySessionId).toBeUndefined();

    // 4. Start BOTH owner and cover concurrently -> EXACTLY 1 recovery owner, ZERO side-effect replay!
    await Promise.all([daemon.startSession(owner.id), daemon.startSession(cover.id)]);

    expect(readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(1);
    expect(recoveryDeliveries).toHaveLength(1);
    expect(recoveryDeliveries[0]!.prompt).toContain("[hq2 mid-turn crash recovery handoff]");
    expect(recoveryDeliveries[0]!.prompt).toContain(post.message.id);
    expect(recoveryDeliveries[0]!.prompt).toContain("fable");
    expect(recoveryDeliveries[0]!.prompt).toMatch(/inspect/i);
    expect(recoveryDeliveries[0]!.prompt).toMatch(/without repeating already-done side effects/i);

    // 5. Original acceptance receipt still preserved; R17: InterruptedTurnRecord & Activity item stay open
    //    until the claiming recovery owner actually posts a reply in that thread!
    expect(daemonInternal.state.roleMessageAssignments?.[assignmentKey]).toMatchObject({
      sessionId: owner.id,
      status: "dispatched",
    });
    const snapClaimed = daemon.getSnapshot();
    expect(snapClaimed.interruptedTurns).toHaveLength(1);
    const claimingId = recoveryDeliveries[0]!.sessionId;
    expect(snapClaimed.interruptedTurns![0]!.claimedBySessionId).toBe(claimingId);
    const actClaimed = buildActivityItems({
      snapshot: snapClaimed,
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(actClaimed.awaiting.filter((a) => a.kind === "interrupted_turn")).toHaveLength(1);

    // Once the claiming recovery owner posts its reply in the thread, the Activity item resolves!
    const claimingProfile = claimingId === owner.id ? "fable" : "neon";
    await daemon.replyBoardThread(post.message.id, "Inspected partial work and completed cleanly.", {
      asProfile: claimingProfile,
    });
    const snapAfter = daemon.getSnapshot();
    expect(snapAfter.interruptedTurns ?? []).toHaveLength(0);
    const actAfter = buildActivityItems({
      snapshot: snapAfter,
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(actAfter.awaiting.filter((a) => a.kind === "interrupted_turn")).toHaveLength(0);
  });

  it("R3 (Case A control): crash BEFORE prompt write (pre_prompt_failed) keeps original prompt retryable in unassignedRoleQueue and delivers once on resume", async () => {
    const hq2Home = makeTempHome("hq2-r3-preprompt-");
    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    const owner: AgentSession = {
      ...fable,
      id: "s-r3a-owner",
      name: "fable",
      boardProfile: "fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
    };
    const cover: AgentSession = {
      ...neon,
      id: "s-r3a-cover",
      name: "neon",
      boardProfile: "neon",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [owner, cover] });

    const { daemon } = createTestDaemon(hq2Home);
    (daemon as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    const daemonInternal = daemon as unknown as {
      state: Hq2DaemonState;
      protocolManager: {
        sendMessage: (
          session: AgentSession,
          prompt: string,
          opts?: { onBeforePromptWrite?: () => void; source?: { label?: string } },
        ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
        hooks: {
          onStatusChange?: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
        };
      };
    };

    let shouldFailPreWrite = true;
    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    daemonInternal.protocolManager.sendMessage = async (session, prompt, opts) => {
      if (shouldFailPreWrite) {
        shouldFailPreWrite = false;
        // Crash BEFORE prompt write (`onBeforePromptWrite` is NOT called!)
        daemonInternal.protocolManager.hooks.onStatusChange?.(session.id, "crashed", "spawn failed pre-write");
        return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
      }
      opts?.onBeforePromptWrite?.();
      deliveredPrompts.push({ sessionId: session.id, prompt });
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    };

    const post = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Deliver this original prompt on retry",
    });

    // Pre-write failure: NO InterruptedTurnRecord; original message stays held in unassignedRoleQueue!
    expect(post.held).toBe(true);
    expect(daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    expect(daemonInternal.state.unassignedRoleQueue?.[convId]?.some((h) => h.sourceMessageId === post.message.id)).toBe(
      true,
    );

    // Resume owner -> original prompt is automatically delivered ONCE!
    await daemon.startSession(owner.id);
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]!.prompt).toContain("Deliver this original prompt on retry");
    expect(deliveredPrompts[0]!.prompt).not.toContain("[hq2 mid-turn crash recovery handoff]");
    expect(daemonInternal.state.unassignedRoleQueue?.[convId] ?? []).toHaveLength(0);
  });

  it("R3 regression: fast crash synchronously after stdin write creates InterruptedTurnRecord, respects needs_permission guard, and prefers original resumed owner first", async () => {
    const hq2Home = makeTempHome("hq2-r3-fast-crash-");
    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    // `fable` (Claude) ranks higher as point person than `neon` (Gemini).
    // Start with `fable` awaiting permission (needs_permission) and `neon` as the running cover that accepts the turn!
    const higherRankedTeammate: AgentSession = {
      ...fable,
      id: "s-r3f-fable",
      name: "fable",
      boardProfile: "fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "needs_permission" as AgentSession["status"],
    };
    const originalOwner: AgentSession = {
      ...neon,
      id: "s-r3f-neon",
      name: "neon",
      boardProfile: "neon",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
    };
    seedState(hq2Home, { teams: [team], sessions: [higherRankedTeammate, originalOwner] });

    const { daemon } = createTestDaemon(hq2Home);
    (daemon as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    // Set explicit point person to `neon` for the initial turn, then switch point person to `fable`
    // so we prove original resumed owner (`neon`) still gets first dibs on recovery over higher-ranked `fable`!
    daemon.workspaceStore.setPointPerson(convId, originalOwner.id);

    const daemonInternal = daemon as unknown as {
      state: Hq2DaemonState;
      protocolManager: {
        sendMessage: (
          session: AgentSession,
          prompt: string,
          opts?: { onBeforePromptWrite?: () => void; source?: { label?: string } },
        ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
        hooks: {
          onStatusChange?: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
        };
      };
    };

    const recoveryDeliveries: Array<{ sessionId: string; prompt: string }> = [];
    daemonInternal.protocolManager.sendMessage = async (session, prompt, opts) => {
      if (opts?.source?.label === "recovery_handoff") {
        recoveryDeliveries.push({ sessionId: session.id, prompt });
        return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
      }
      // Fast crash: stdin write occurs (`onBeforePromptWrite`), child crashes SYNCHRONOUSLY
      // BEFORE `sendMessage` even resolves with `"accepted"`!
      opts?.onBeforePromptWrite?.();
      daemonInternal.protocolManager.hooks.onStatusChange?.(
        session.id,
        "crashed",
        "immediate crash right after stdin write",
      );
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    };

    const post = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Fast crash right after stdin write",
    });

    // 1. Even though crash happened synchronously inside sendMessage before it resolved,
    //    InterruptedTurnRecord MUST be durably created!
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns![0]).toMatchObject({
      conversationId: convId,
      threadId: post.message.id,
      sourceMessageId: post.message.id,
      originalSessionId: originalOwner.id,
      originalSessionName: "neon",
    });

    // 2. `fable` is in `needs_permission` -> MUST NOT receive the recovery prompt!
    await new Promise((r) => setTimeout(r, 10));
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(recoveryDeliveries).toHaveLength(0);
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // 3. Now BOTH `fable` (higher-ranked & explicit point person) AND `neon` (original crashed owner)
    //    are eligible simultaneously -> original resumed owner (`neon`) MUST get first dibs!
    daemon.workspaceStore.setPointPerson(convId, higherRankedTeammate.id);
    const liveFable = daemonInternal.state.sessions.find((s) => s.id === higherRankedTeammate.id)!;
    const liveNeon = daemonInternal.state.sessions.find((s) => s.id === originalOwner.id)!;
    liveFable.status = "completed";
    liveNeon.status = "completed";
    await daemon.reconcileRoleAssignmentsAndHeldQueue();

    expect(recoveryDeliveries).toHaveLength(1);
    expect(recoveryDeliveries[0]!.sessionId).toBe(originalOwner.id);
    expect(recoveryDeliveries[0]!.prompt).toContain("[hq2 mid-turn crash recovery handoff]");
    expect(recoveryDeliveries[0]!.prompt).toContain(post.message.id);
    // R17: InterruptedTurnRecord stays open after recovery claim until original resumed owner replies
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns![0]!.claimedBySessionId).toBe(originalOwner.id);
    await daemon.replyBoardThread(post.message.id, "Recovered and finished.", {
      asProfile: "neon",
    });
    expect(daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
  });

  it("R17 (Fable #177): resuming crashed original owner keeps interrupted_turn Activity item open with zero duplicate handoffs until that owner posts a reply", async () => {
    const hq2Home = makeTempHome("hq2-r17-resume-reply-");
    const { team, fable, astra } = makeTrio();
    const convId = teamConversationId(team.id);
    const owner: AgentSession = {
      ...fable,
      id: "s-r17-owner",
      name: "fable",
      boardProfile: "fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
    };
    const peer: AgentSession = {
      ...astra,
      id: "s-r17-peer",
      name: "astra",
      boardProfile: "astra",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [owner, peer] });

    const { daemon } = createTestDaemon(hq2Home);
    (daemon as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    daemon.workspaceStore.setPointPerson(convId, owner.id);
    const daemonInternal = daemon as unknown as {
      state: Hq2DaemonState;
      protocolManager: {
        sendMessage: (
          session: AgentSession,
          prompt: string,
          opts?: { onBeforePromptWrite?: () => void; source?: { label?: string } },
        ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
        hooks: {
          onStatusChange?: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
        };
      };
    };

    const recoveryDeliveries: Array<{ sessionId: string; prompt: string }> = [];
    daemonInternal.protocolManager.sendMessage = async (session, prompt, opts) => {
      if (opts?.source?.label === "recovery_handoff") {
        recoveryDeliveries.push({ sessionId: session.id, prompt });
        return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
      }
      opts?.onBeforePromptWrite?.();
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    };

    const post = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Check migration status before reply",
    });

    // Crash owner mid-turn before replying
    daemonInternal.protocolManager.hooks.onStatusChange?.(owner.id, "crashed", "SIGKILL");
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // Resume crashed original owner -> recovery handoff accepted, but NO reply posted yet
    await daemon.startSession(owner.id);
    expect(recoveryDeliveries).toHaveLength(1);
    expect(recoveryDeliveries[0]!.sessionId).toBe(owner.id);

    // 1. interrupted_turn Activity item MUST remain visible because no reply was posted!
    const snapResumed = daemon.getSnapshot();
    expect(snapResumed.interruptedTurns).toHaveLength(1);
    expect(snapResumed.interruptedTurns![0]!.claimedBySessionId).toBe(owner.id);
    const actResumed = buildActivityItems({
      snapshot: snapResumed,
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(actResumed.awaiting.some((a) => a.kind === "interrupted_turn" && a.threadId === post.message.id)).toBe(
      true,
    );

    // 2. Subsequent reconcile ticks MUST NOT resend duplicate recovery handoffs while owner is running
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(recoveryDeliveries).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // 3. Unrelated peer replying in the same thread MUST NOT clear the interrupted_turn Activity item!
    await daemon.replyBoardThread(post.message.id, "Standing by if you need review", { asProfile: "astra" });
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // 4. ONLY when the resumed claiming owner (`fable`) posts a reply in that thread does it clear!
    await daemon.replyBoardThread(post.message.id, "Inspected partial work and finished migration.", {
      asProfile: "fable",
    });
    expect(daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    const actFinal = buildActivityItems({
      snapshot: daemon.getSnapshot(),
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(actFinal.awaiting.filter((a) => a.kind === "interrupted_turn")).toHaveLength(0);
  });

  it("R3 (A102@1): survives lost-ack crash, ignores unrelated peer comments, survives recovery-lost-ack without duplicate handoffs, and records transcript progress", async () => {
    const hq2Home = makeTempHome("hq2-r3-a102-");
    const { team, fable, neon, astra } = makeTrio();
    const convId = teamConversationId(team.id);
    const owner: AgentSession = {
      ...fable,
      id: "s-a102-owner",
      name: "fable",
      boardProfile: "fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
    };
    const peer: AgentSession = {
      ...astra,
      id: "s-a102-peer",
      name: "astra",
      boardProfile: "astra",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    const cover: AgentSession = {
      ...neon,
      id: "s-a102-cover",
      name: "neon",
      boardProfile: "neon",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [owner, peer, cover] });

    const { daemon } = createTestDaemon(hq2Home);
    (daemon as unknown as { hasCustomProtocolSpawner: boolean }).hasCustomProtocolSpawner = true;
    const daemonInternal = daemon as unknown as {
      state: Hq2DaemonState;
      protocolManager: {
        getTranscript: (session: AgentSession) => {
          sessionId: string;
          items: Array<{ id: string; kind: string; text: string; timestamp: string }>;
          queuedMessages: string[];
          model?: string;
          plan?: null;
          contextUsage?: null;
        };
        sendMessage: (
          session: AgentSession,
          prompt: string,
          opts?: { onBeforePromptWrite?: () => void; source?: { label?: string } },
        ) => Promise<{ queued: boolean; steered: boolean; accepted: boolean; dispatchOutcome: string }>;
        hooks: {
          onStatusChange?: (sessionId: string, status: AgentSession["status"], detail?: string) => void;
        };
      };
    };

    const transcriptItems: Array<{ id: string; kind: string; text: string; timestamp: string }> = [];
    daemonInternal.protocolManager.getTranscript = (session) => ({
      sessionId: session.id,
      items: [...transcriptItems],
      queuedMessages: [],
      model: session.model,
      plan: null,
      contextUsage: null,
    });

    const recoveryPrompts: Array<{ sessionId: string; prompt: string }> = [];
    daemonInternal.protocolManager.sendMessage = async (session, prompt, opts) => {
      if (opts?.source?.label === "recovery_handoff") {
        recoveryPrompts.push({ sessionId: session.id, prompt });
        // Simulate recovery-lost-ack (`uncertain` outcome on recovery handoff itself!)
        return { queued: false, steered: false, accepted: false, dispatchOutcome: "uncertain" };
      }
      // Simulate lost-ack: prompt writes to stdin, tool runs, child crashes with `uncertain`!
      opts?.onBeforePromptWrite?.();
      transcriptItems.push({
        id: "t-1",
        kind: "tool",
        text: "write_file",
        timestamp: new Date(Date.now() + 50).toISOString(),
      });
      daemonInternal.protocolManager.hooks.onStatusChange?.(
        session.id,
        "crashed",
        "transport dropped confirmation after side effect",
      );
      return { queued: false, steered: false, accepted: false, dispatchOutcome: "uncertain" };
    };

    const post = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Run one-shot migration on lost-ack",
    });

    // 1. lost-ack: InterruptedTurnRecord & Activity item MUST survive with uncertainDispatch + tool progress!
    const snap1 = daemon.getSnapshot();
    expect(snap1.interruptedTurns).toHaveLength(1);
    expect(snap1.interruptedTurns![0]).toMatchObject({
      conversationId: convId,
      threadId: post.message.id,
      sourceMessageId: post.message.id,
      originalSessionId: owner.id,
      uncertainDispatch: true,
      toolCallCount: 1,
    });
    expect(
      daemonInternal.state.roleMessageAssignments?.[`${convId}::${post.message.id}`]?.status,
    ).toBe("uncertain");
    const act1 = buildActivityItems({
      snapshot: snap1,
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(act1.awaiting.some((a) => a.kind === "interrupted_turn" && a.threadId === post.message.id)).toBe(
      true,
    );

    // 2. peer-comment: unrelated teammate (`astra`) commenting in thread MUST NOT resolve the interrupted turn!
    await daemon.replyBoardThread(post.message.id, "FYI I noticed a log spike", { asProfile: "astra" });
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // 3. recovery-lost-ack: owner resumes -> recovery handoff returns `uncertain` -> Activity item MUST stay visible
    //    AND subsequent reconcile ticks MUST NOT resend duplicate recovery handoffs!
    await daemon.startSession(owner.id);
    expect(recoveryPrompts).toHaveLength(1);
    expect(recoveryPrompts[0]!.sessionId).toBe(owner.id);
    expect(recoveryPrompts[0]!.prompt).toContain("Recorded progress before crash: 1 tool call");
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns![0]!.recoveryUncertain).toBe(true);
    expect(daemon.getSnapshot().interruptedTurns![0]!.claimedBySessionId).toBe(owner.id);

    // Subsequent reconcile ticks & cover starting MUST NOT duplicate the recovery handoff!
    await daemon.startSession(cover.id);
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(recoveryPrompts).toHaveLength(1);
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // Unrelated peer comment STILL must not resolve recoveryUncertain!
    await daemon.replyBoardThread(post.message.id, "Still watching", { asProfile: "astra" });
    expect(daemon.getSnapshot().interruptedTurns).toHaveLength(1);

    // 4. ONLY the recovery owner (`fable`) replying in the thread resolves the interrupted turn & Activity item!
    await daemon.replyBoardThread(post.message.id, "Inspected work and finished cleanly.", {
      asProfile: "fable",
    });
    expect(daemon.getSnapshot().interruptedTurns ?? []).toHaveLength(0);
    const actFinal = buildActivityItems({
      snapshot: daemon.getSnapshot(),
      workspace: daemon.workspaceStore.getState(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(actFinal.awaiting.filter((a) => a.kind === "interrupted_turn")).toHaveLength(0);
  });

  it("R14 (A102@1): rolls back orphaned local message and held queue entry on saveState failure so retry produces 1 message, while preserving 2 intentional identical sends", async () => {
    const hq2Home = makeTempHome("hq2-r14-rollback-");
    const { team, fable, neon } = makeTrio();
    const convId = teamConversationId(team.id);
    const stoppedA: AgentSession = {
      ...fable,
      id: "s-r14rb-a",
      name: "alpha",
      boardProfile: "alpha",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    const stoppedB: AgentSession = {
      ...neon,
      id: "s-r14rb-b",
      name: "beta",
      boardProfile: "beta",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "stopped",
    };
    seedState(hq2Home, { teams: [team], sessions: [stoppedA, stoppedB] });

    const { daemon } = createTestDaemon(hq2Home);
    const origSaveState = (daemon as unknown as { saveState: () => void }).saveState.bind(daemon);
    let failNextSave = true;
    (daemon as unknown as { saveState: () => void }).saveState = () => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error("Simulated EIO writing state.json");
      }
      origSaveState();
    };

    // 1. Failed queue checkpoint throws AND rolls back BOTH workspace.json message AND in-memory held queue!
    await expect(
      daemon.sendLocalConversationPost({
        conversationId: convId,
        text: "Retryable stopped-team prompt",
        idempotencyKey: "req-retry-1",
      }),
    ).rejects.toThrow("Simulated EIO writing state.json");
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(0);
    expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(0);

    // 2. Retry succeeds cleanly with EXACTLY 1 message and 1 held entry!
    const retry1 = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Retryable stopped-team prompt",
      idempotencyKey: "req-retry-1",
    });
    expect(retry1.held).toBe(true);
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(1);
    expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(1);

    // 3. Explicit duplicate retry with SAME idempotencyKey returns existing message without duplicating
    const retryDup = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Retryable stopped-team prompt",
      idempotencyKey: "req-retry-1",
    });
    expect(retryDup.message.id).toBe(retry1.message.id);
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(1);
    expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(1);

    // 4. Two separate intentional sends of identical text (no shared idempotencyKey) remain distinct!
    const intentional2 = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Retryable stopped-team prompt",
    });
    expect(intentional2.message.id).not.toBe(retry1.message.id);
    expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(2);
    expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(2);
  });
});
