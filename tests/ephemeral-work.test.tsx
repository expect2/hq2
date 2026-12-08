import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { AgyHarnessAdapter, resolveAgyModelWithEffort } from "../src/daemon/harnesses/agy.js";
import { ClaudeHarnessAdapter } from "../src/daemon/harnesses/claude.js";
import { CodexHarnessAdapter } from "../src/daemon/harnesses/codex.js";
import { GrokHarnessAdapter } from "../src/daemon/harnesses/grok.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon, WORK_SUBAGENTS_ALLOWED_LINE, WORK_SUBAGENTS_DISABLED_LINE } from "../src/daemon/index.js";
import { inspectWorktreeState, removeManagedWorktree } from "../src/daemon/worktree.js";
import { AcpProtocolDriver } from "../src/daemon/protocol/acp-driver.js";
import { CodexAppServerDriver } from "../src/daemon/protocol/codex-app-server-driver.js";
import { ProtocolSessionManager, type SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { TeamSettingsModal } from "../src/tui/modals/TeamSettingsModal.js";
import { ActivityPane } from "../src/tui/redesign/ActivityPane.js";
import { AgentSessionPane } from "../src/tui/redesign/AgentSessionPane.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";
import { buildTeamPage, emptyReadState } from "../src/tui/redesign/nav-model.js";
import { Sidebar, type SidebarItem } from "../src/tui/redesign/Sidebar.js";
import { TeamPage } from "../src/tui/redesign/TeamPage.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly writtenLines: string[] = [];

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          this.writtenLines.push(line);
          this.emit("stdin-line", line);
        }
      }
    });
  }

  emitStdout(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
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

function makeFakeTmux(): TmuxController {
  return {
    tmuxBin: "tmux",
    socketName: "hq2-test",
    listSessions: vi.fn(async () => []),
    hasSession: vi.fn(async () => false),
    createSession: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    capturePane: vi.fn(async () => ""),
    switchClient: vi.fn(async () => {}),
    ensureLayoutWindow: vi.fn(async () => {}),
    setWaitingBanner: vi.fn(async () => {}),
  } as unknown as TmuxController;
}

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hq2-work-repo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  writeFileSync(join(dir, ".env"), "SECRET_KEY=do-not-copy\n", "utf8");
  writeFileSync(join(dir, ".gitignore"), ".env\n", "utf8");
  execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

interface SpawnedRecord {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  proc: FakeChildProcess;
}

function createFakeClaudeSpawner() {
  const spawned: SpawnedRecord[] = [];
  const spawnProcess: SpawnProcessFn = (cmd, args, opts) => {
    const proc = new FakeChildProcess();
    spawned.push({
      cmd,
      args: [...args],
      cwd: String(opts?.cwd ?? ""),
      env: (opts?.env ?? {}) as NodeJS.ProcessEnv,
      proc,
    });
    return proc as unknown as ChildProcess;
  };
  return { spawned, spawnProcess };
}

function createTestDaemon(options: {
  hq2Home: string;
  spawnProcess: SpawnProcessFn;
}) {
  const daemon = new Hq2Daemon({
    hq2Home: options.hq2Home,
    registry: new HarnessRegistry(options.hq2Home),
    tmux: makeFakeTmux(),
    boardRouter: new BoardRouter({ boardConfig: {} }),
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    watchdogIntervalMs: 60_000,
    spawnProtocolProcess: options.spawnProcess,
  });
  cleanups.push(async () => {
    await daemon.shutdown();
  });
  return daemon;
}

describe("A6@4 Ephemeral Work Lifecycle & Acceptance Tests", () => {
  it("1. Two threads each spawn a parallel work while owner stays free, delivers results as peer messages, enforces 3-work cap, never copies .env, and excludes works from Board wakeups", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-home-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({ hq2Home, spawnProcess });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "hq2-improve",
      cwd: repoDir,
      slots: [{ name: "fable", harness: "claude", settings: { permissions: "accept-edits", sandbox: "workspace" } }],
    });
    const fable = sessions[0]!;

    // Simulate fable active in thread-A and spawning Work 1 (no --thread flag!)
    fable.status = "working";
    fable.activeBoardThreadId = "thread-A";
    fable.activeBoardChannel = team.boardChannel;
    const w1 = await daemon.spawnWork({
      callerSessionId: fable.id,
      brief: "Fix model picker focus ring in modal",
    });
    expect(w1.threadId).toBe("thread-A");
    expect(w1.worktreePath).toContain(join(hq2Home, "worktrees", w1.workId));
    expect(existsSync(w1.worktreePath)).toBe(true);
    expect(existsSync(join(w1.worktreePath, ".env"))).toBe(false);

    // Fable switches to thread-B and spawns Work 2 concurrently
    fable.activeBoardThreadId = "thread-B";
    const w2 = await daemon.spawnWork({
      callerSessionId: fable.id,
      brief: "Add keyboard shortcut tests for activity pane",
    });
    expect(w2.threadId).toBe("thread-B");
    expect(w2.worktreePath).not.toBe(w1.worktreePath);

    // Default cap is 10 helpers per agent; setting team `ephemeralMaxPerAgent: 3` enforces 3!
    expect(daemon.resolveMaxWorksForSession(fable)).toBe(10);
    await daemon.updateTeamSettings({ target: fable.teamId!, ephemeralMaxPerAgent: 3 });
    expect(daemon.resolveMaxWorksForSession(fable)).toBe(3);

    // Fable spawns Work 3 (configured cap = 3) and 4th concurrent spawn is rejected!
    const w3 = await daemon.spawnWork({
      callerSessionId: fable.id,
      brief: "Audit contrast tokens",
    });
    await expect(
      daemon.spawnWork({
        callerSessionId: fable.id,
        brief: "Fourth work must fail cap",
      }),
    ).rejects.toThrow(/Team helper limit reached \(3 per team\)\. Finish one with `hq2 spawn done <id>` to free its place/);

    // Ephemeral work itself can NEVER run hq2 spawn!
    await expect(
      daemon.spawnWork({
        callerSessionId: w1.sessionId,
        brief: "Recursive spawn must be refused",
      }),
    ).rejects.toThrow(/cannot run `hq2 spawn`/i);

    // Wait for Work 1 & Work 2 processes to launch and verify inherited permissions/sandbox ceiling
    await waitFor(() => spawned.length >= 3);
    const w1Rec = spawned.find((s) => s.env.HQ2_SESSION_ID === w1.sessionId)!;
    const w2Rec = spawned.find((s) => s.env.HQ2_SESSION_ID === w2.sessionId)!;
    expect(w1Rec).toBeTruthy();
    expect(w2Rec).toBeTruthy();
    expect(w1Rec.env.HQ2_SESSION_KIND).toBe("work");
    expect(w1Rec.args).toContain("acceptEdits");
    expect(w1Rec.args).not.toContain("--allowedTools");
    expect(w1Rec.args).toContain("--disallowedTools");
    expect(w1Rec.args).toContain("Bash(hq2 spawn*)");
    expect(w1Rec.args).toContain("Bash(vercel board*)");

    // Owner keeps talking directly with Meir while works are running!
    const sendSpy = vi.spyOn(daemon.protocolManager, "sendMessage");
    fable.status = "completed";
    await daemon.sendInputToSession(fable.id, "Meir asks: how is the plan?", {
      source: { kind: "human" },
    });
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: fable.id }),
      "Meir asks: how is the plan?",
      expect.objectContaining({ source: { kind: "human" } }),
    );

    // Make a commit inside Work 1's worktree, then finish Work 1's turn
    writeFileSync(join(w1.worktreePath, "fix.txt"), "fixed\n", "utf8");
    execFileSync("git", ["add", "fix.txt"], { cwd: w1.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "fix model picker"], { cwd: w1.worktreePath, stdio: "ignore" });

    sendSpy.mockClear();
    w1Rec.proc.emitStdout({ type: "system", subtype: "init", session_id: "claude-w1-sess" });
    w1Rec.proc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Fixed the focus ring and added a regression test." }] },
    });
    w1Rec.proc.emitStdout({ type: "result", subtype: "success", is_error: false });

    // Result arrives at fable as peer traffic (`steerIfBusy: false`) and Work 1 transitions to `review`
    await waitFor(() =>
      sendSpy.mock.calls.some(
        ([sess, text, opts]) =>
          sess.id === fable.id &&
          typeof text === "string" &&
          text.includes(w1.workId) &&
          text.includes("thread-A") &&
          text.includes("Fixed the focus ring") &&
          opts?.source?.kind === "peer" &&
          opts?.steerIfBusy === false,
      ),
    );
    const snap = daemon.getSnapshot();
    const w1Snap = snap.sessions.find((s) => s.id === w1.sessionId);
    expect(w1Snap?.work?.state).toBe("review");
    expect(w1Snap?.work?.resultDelivered).toBe(true);
    expect(w1Snap?.work?.lastHead).toBeTruthy();

    // BoardRouter NEVER wakes ephemeral works even on `@all` or team channel messages
    const router = new BoardRouter({ boardConfig: {} });
    const wakeups = router.evaluateWakeups(
      [
        {
          id: "msg-board-1",
          channel: team.boardChannel,
          text: "@all please check in",
          createdAt: new Date().toISOString(),
          by: { handle: "meir" },
        },
      ],
      snap.sessions,
      snap.teams,
    );
    expect(wakeups.some((w) => w.sessionId === w1.sessionId || w.sessionId === w2.sessionId || w.sessionId === w3.sessionId)).toBe(false);
  });

  it("2. Two works ask for approval at the same time; each answer reaches its own work and never blocks the owner (plus multi-request keying by ID on a single session)", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-perm-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({ hq2Home, spawnProcess });
    await daemon.start({ listenSocket: false });

    const { sessions } = await daemon.createTeam({
      name: "perm-team",
      cwd: repoDir,
      slots: [{ name: "fable", harness: "claude", settings: { permissions: "auto" } }],
    });
    const fable = sessions[0]!;

    const w1 = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Work one task" });
    const w2 = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Work two task" });
    await waitFor(() => spawned.length >= 2);

    const p1 = spawned.find((s) => s.env.HQ2_SESSION_ID === w1.sessionId)!.proc;
    const p2 = spawned.find((s) => s.env.HQ2_SESSION_ID === w2.sessionId)!.proc;

    // Both works ask for permission simultaneously!
    p1.emitStdout({
      type: "control_request",
      request_id: "req-w1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "bun test one" } },
    });
    p2.emitStdout({
      type: "control_request",
      request_id: "req-w2",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "bun test two" } },
    });

    await waitFor(() => {
      const snap = daemon.getSnapshot();
      const s1 = snap.sessions.find((s) => s.id === w1.sessionId);
      const s2 = snap.sessions.find((s) => s.id === w2.sessionId);
      return s1?.pendingInteraction?.id === "req-w1" && s2?.pendingInteraction?.id === "req-w2";
    });

    // Owner is NOT stalled or waiting!
    expect(daemon.getSnapshot().sessions.find((s) => s.id === fable.id)?.pendingInteraction).toBeUndefined();

    // Wrong interactionId is rejected cleanly!
    expect(
      daemon.protocolManager.respondInteraction(w1.sessionId, {
        interactionId: "req-w2",
        decision: "allow",
      }),
    ).toBe(false);

    // Answer Work 2 ONLY: Work 2 gets control_response, Work 1 stays pending!
    expect(
      daemon.protocolManager.respondInteraction(w2.sessionId, {
        interactionId: "req-w2",
        decision: "allow",
      }),
    ).toBe(true);
    expect(p2.writtenLines.some((l) => l.includes("req-w2") && l.includes("allow"))).toBe(true);
    expect(p1.writtenLines.some((l) => l.includes("req-w1"))).toBe(false);
    expect(daemon.protocolManager.getPendingInteraction(w1.sessionId)?.id).toBe("req-w1");
    expect(daemon.protocolManager.getPendingInteraction(w2.sessionId)).toBeNull();

    // Now answer Work 1 with deny: reaches ONLY Work 1!
    expect(
      daemon.protocolManager.respondInteraction(w1.sessionId, {
        interactionId: "req-w1",
        decision: "deny",
      }),
    ).toBe(true);
    expect(p1.writtenLines.some((l) => l.includes("req-w1") && l.includes("deny"))).toBe(true);

    // Also verify ProtocolSessionManager keys two simultaneous requests on the SAME session by ID!
    const singleHome = mkdtempSync(join(tmpdir(), "hq2-proto-multi-"));
    cleanups.push(() => rmSync(singleHome, { recursive: true, force: true }));
    const fakeSingle = createFakeClaudeSpawner();
    const manager = new ProtocolSessionManager(
      {
        buildCommand: async (session) => ({
          built: {
            transport: "persistent-claude-stream-json",
            argv: ["claude", "-p"],
            env: { HQ2_SESSION_ID: session.id },
          },
          env: {},
        }),
        onSessionIdDiscovered: () => {},
        onSessionPersisted: () => {},
        onStatusChange: () => {},
        onQueueChanged: () => {},
        onTurnCompleted: () => {},
      },
      { hq2Home: singleHome, spawnProcess: fakeSingle.spawnProcess },
    );
    const singleSess: AgentSession = {
      id: "multi-req-sess",
      name: "solo",
      host: "local",
      harness: "claude",
      settings: { permissions: "auto" },
      cwd: repoDir,
      tmuxSession: "hq2-solo",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
    await manager.sendMessage(singleSess, "run two tools");
    const sp = fakeSingle.spawned[0]!.proc;
    sp.emitStdout({
      type: "control_request",
      request_id: "same-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo 1" } },
    });
    sp.emitStdout({
      type: "control_request",
      request_id: "same-2",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo 2" } },
    });
    await waitFor(() => manager.getPendingInteractions("multi-req-sess").length === 2);
    expect(manager.getPendingInteractions("multi-req-sess").map((i) => i.id)).toEqual(["same-1", "same-2"]);
    expect(manager.respondInteraction("multi-req-sess", { interactionId: "same-2", decision: "deny" })).toBe(true);
    expect(manager.getPendingInteractions("multi-req-sess").map((i) => i.id)).toEqual(["same-1"]);
    expect(manager.respondInteraction("multi-req-sess", { interactionId: "same-1", decision: "allow" })).toBe(true);
    expect(manager.getPendingInteractions("multi-req-sess")).toEqual([]);
    await manager.stopAll();
  });

  it("3 & 4. Daemon restart mid-run marks work interrupted without re-running side effects, notifies owner once, and review follow-up resumes in the same folder & conversation", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-restart-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    // Boot daemon #1 and spawn a work that stays mid-run (with a discovered harnessSessionId)
    const spawner1 = createFakeClaudeSpawner();
    const daemon1 = createTestDaemon({ hq2Home, spawnProcess: spawner1.spawnProcess });
    await daemon1.start({ listenSocket: false });
    const { sessions } = await daemon1.createTeam({
      name: "restart-team",
      cwd: repoDir,
      slots: [{ name: "neon", harness: "claude" }],
    });
    const neon = sessions[0]!;
    const w = await daemon1.spawnWork({ callerSessionId: neon.id, brief: "Implement feature X" });
    await waitFor(() => spawner1.spawned.length >= 1);
    const workProc1 = spawner1.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
    workProc1.emitStdout({ type: "system", subtype: "init", session_id: "claude-work-mem-42" });
    await waitFor(
      () => daemon1.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.harnessSessionId === "claude-work-mem-42",
    );
    // Simulate persisted harness session + uncommitted file in worktree before daemon crashes/restarts
    const internalDaemon1 = daemon1 as unknown as {
      state: { sessions: AgentSession[] };
      saveState(): void;
    };
    const internalWork = internalDaemon1.state.sessions.find((s) => s.id === w.sessionId)!;
    internalWork.harnessSessionPersisted = true;
    internalDaemon1.saveState();
    writeFileSync(join(w.worktreePath, "wip.ts"), "export const wip = 1;\n", "utf8");
    await daemon1.shutdown();

    // Boot daemon #2 on the same hq2Home: must NOT re-run work!
    const spawner2 = createFakeClaudeSpawner();
    const daemon2 = createTestDaemon({ hq2Home, spawnProcess: spawner2.spawnProcess });
    await daemon2.start({ listenSocket: false });

    const restartedWork = daemon2.getSnapshot().sessions.find((s) => s.id === w.sessionId);
    expect(restartedWork?.work?.state).toBe("interrupted");
    expect(restartedWork?.status).toBe("stopped");
    // Work process must NOT have been auto-spawned on boot!
    expect(spawner2.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId)).toBe(false);
    // Owner WAS notified with the interruption notice (branch + git status)
    const ownerProc2 = spawner2.spawned.find((s) => s.env.HQ2_SESSION_ID === neon.id);
    expect(ownerProc2).toBeTruthy();
    await waitFor(() => ownerProc2!.proc.writtenLines.some((l) => l.includes("Work interrupted") && l.includes(w.branch)));

    // Owner resumes the SAME work with a review follow-up (`hq2 spawn send`) in the SAME folder & conversation!
    await daemon2.sendToWork({
      callerSessionId: neon.id,
      workId: w.workId,
      message: "Review bug: handle empty input too",
    });
    await waitFor(() => spawner2.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const resumedSpawn = spawner2.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!;
    expect(resumedSpawn.cwd).toBe(w.worktreePath);
    expect(resumedSpawn.args).toContain("--resume");
    expect(resumedSpawn.args).toContain("claude-work-mem-42");
    expect(resumedSpawn.proc.writtenLines.some((l) => l.includes("handle empty input too"))).toBe(true);
    expect(existsSync(join(w.worktreePath, "wip.ts"))).toBe(true);

    // Complete pass 2 -> returns to `review` and delivers pass 2 result back to owner!
    resumedSpawn.proc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Handled empty input cleanly." }] },
    });
    resumedSpawn.proc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(
      () => daemon2.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state === "review",
    );
    expect(daemon2.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.lastResultSummary).toContain(
      "Handled empty input cleanly.",
    );
  });

  it("5. `hq2 spawn done` removes worktree ONLY when clean and merged into main; preserves and asks Meir when dirty or unmerged", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-done-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({ hq2Home, spawnProcess });
    await daemon.start({ listenSocket: false });

    const { sessions } = await daemon.createTeam({
      name: "cleanup-team",
      cwd: repoDir,
      slots: [{ name: "fable", harness: "claude" }],
    });
    const fable = sessions[0]!;

    // Case A: Dirty worktree -> kept + PendingWorkCleanupRequest created
    const wDirty = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Dirty work" });
    writeFileSync(join(wDirty.worktreePath, "uncommitted.txt"), "wip\n", "utf8");
    const dirtyDone = await daemon.completeWork({ callerSessionId: fable.id, workId: wDirty.workId });
    expect(dirtyDone.removedWorktree).toBe(false);
    expect(dirtyDone.cleanupRequestId).toBeTruthy();
    expect(existsSync(wDirty.worktreePath)).toBe(true);
    expect(daemon.getSnapshot().pendingWorkCleanups?.some((r) => r.workId === wDirty.workId && r.dirty)).toBe(true);

    // Human chooses "keep" -> stays on disk, cleanup request clears
    const keepRes = await daemon.respondWorkCleanup({ requestId: dirtyDone.cleanupRequestId!, action: "keep" });
    expect(keepRes.ok).toBe(true);
    expect(keepRes.removed).toBe(false);
    expect(existsSync(wDirty.worktreePath)).toBe(true);
    expect(daemon.getSnapshot().pendingWorkCleanups?.some((r) => r.workId === wDirty.workId)).toBe(false);

    // Case B: Clean but unmerged worktree -> kept + PendingWorkCleanupRequest created; human "remove" deletes it
    const wUnmerged = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Unmerged work" });
    writeFileSync(join(wUnmerged.worktreePath, "feature.txt"), "unmerged\n", "utf8");
    execFileSync("git", ["add", "feature.txt"], { cwd: wUnmerged.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "unmerged commit"], { cwd: wUnmerged.worktreePath, stdio: "ignore" });
    const unmergedDone = await daemon.completeWork({ callerSessionId: fable.id, workId: wUnmerged.workId });
    expect(unmergedDone.removedWorktree).toBe(false);
    expect(unmergedDone.cleanupRequestId).toBeTruthy();
    expect(existsSync(wUnmerged.worktreePath)).toBe(true);
    expect(daemon.getSnapshot().pendingWorkCleanups?.some((r) => r.workId === wUnmerged.workId && r.unmerged)).toBe(true);

    const rmRes = await daemon.respondWorkCleanup({ requestId: unmergedDone.cleanupRequestId!, action: "remove" });
    expect(rmRes.ok).toBe(true);
    expect(rmRes.removed).toBe(true);
    expect(existsSync(wUnmerged.worktreePath)).toBe(false);

    // Case C: Clean AND merged into main -> removed automatically on `done`!
    const wMerged = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Merged work" });
    writeFileSync(join(wMerged.worktreePath, "merged.txt"), "merged\n", "utf8");
    execFileSync("git", ["add", "merged.txt"], { cwd: wMerged.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "merged commit"], { cwd: wMerged.worktreePath, stdio: "ignore" });
    execFileSync("git", ["merge", "--ff-only", wMerged.branch], { cwd: repoDir, stdio: "ignore" });
    const mergedDone = await daemon.completeWork({ callerSessionId: fable.id, workId: wMerged.workId });
    expect(mergedDone.removedWorktree).toBe(true);
    expect(existsSync(wMerged.worktreePath)).toBe(false);
  });

  it("6. Team switch 'ephemeral agents may use subagents' defaults to team setting, enforces flags across Claude/Codex/Agy/Grok, and injects exact 1-line prompt", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-subagents-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({ hq2Home, spawnProcess });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "subagent-team",
      cwd: repoDir,
      subagents: "off",
      slots: [{ name: "fable", harness: "claude" }],
    });
    const fable = sessions[0]!;

    // Default matches team's existing `subagents: "off"` -> ephemeral subagents OFF
    const wDefaultOff = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Task A" });
    expect(wDefaultOff.subagentsAllowed).toBe(false);
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === wDefaultOff.sessionId));
    const recOff = spawned.find((s) => s.env.HQ2_SESSION_ID === wDefaultOff.sessionId)!;
    expect(recOff.args).toContain("--disallowedTools");
    expect(recOff.args).toContain("Agent");
    expect(recOff.args.join(" ")).toContain(WORK_SUBAGENTS_DISABLED_LINE);
    expect(recOff.proc.writtenLines.join("\n")).toContain(WORK_SUBAGENTS_DISABLED_LINE);

    // Flip team switch: ephemeral agents MAY use subagents -> ON (even while team subagents stays off)
    await daemon.updateTeamSettings({ target: team.id, ephemeralSubagents: "on" });
    const wExplicitOn = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Task B" });
    expect(wExplicitOn.subagentsAllowed).toBe(true);
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === wExplicitOn.sessionId));
    const recOn = spawned.find((s) => s.env.HQ2_SESSION_ID === wExplicitOn.sessionId)!;
    expect(recOn.args).not.toContain("Agent");
    expect(recOn.args).toContain("--disallowedTools");
    expect(recOn.args).toContain("Bash(hq2 spawn*)");
    expect(recOn.args).toContain("Bash(vercel board*)");
    expect(recOn.args.join(" ")).toContain(WORK_SUBAGENTS_ALLOWED_LINE);
    expect(recOn.proc.writtenLines.join("\n")).toContain(WORK_SUBAGENTS_ALLOWED_LINE);

    // Verify all 4 harness adapters enforce `subagents: "off"` on protocol commands for work sessions
    const makeWorkSession = (harness: "claude" | "codex" | "agy" | "grok", subagents: "on" | "off"): AgentSession => ({
      id: `w-${harness}-${subagents}`,
      name: `w-${harness}-${subagents}`,
      kind: "work",
      host: "local",
      harness,
      settings: { permissions: "bypass", subagents },
      cwd: repoDir,
      tmuxSession: `hq2-work-${harness}`,
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    });

    const claudeOff = new ClaudeHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWorkSession("claude", "off"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(claudeOff.argv).toContain("--disallowedTools");
    expect(claudeOff.argv).toContain("Agent");

    const codexOff = new CodexHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWorkSession("codex", "off"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(codexOff.argv).toContain("--disable");
    expect(codexOff.argv).toContain("multi_agent");

    const grokOff = new GrokHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWorkSession("grok", "off"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(grokOff.transport).toBe("persistent-acp");
    expect(grokOff.env.GROK_SUBAGENTS).toBe("0");
    expect(grokOff.acpConfig?.deniedTools).toContain("spawn_subagent");

    const agyOff = new AgyHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWorkSession("agy", "off"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(agyOff.acpConfig?.deniedTools).toEqual(expect.arrayContaining(["invoke_subagent", "define_subagent"]));

    // Verify AcpProtocolDriver enforces `deniedTools` EVEN when `bypassPermissions: true`!
    const fakeAcpProc = new FakeChildProcess();
    const onInteractionRequest = vi.fn();
    const acpDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd: repoDir,
      env: {},
      acpConfig: { bypassPermissions: true, deniedTools: ["invoke_subagent", "define_subagent"] },
      spawnProcess: () => fakeAcpProc as unknown as ChildProcess,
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
        onInteractionRequest,
        onInteractionResolved: () => {},
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    fakeAcpProc.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        fakeAcpProc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        fakeAcpProc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } });
      } else if (msg.method === "session/prompt") {
        // Server asks to run invoke_subagent: driver MUST auto-deny!
        fakeAcpProc.emitStdout({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            toolCall: { title: "invoke_subagent", kind: "invoke_subagent" },
            options: [
              { optionId: "allow-1", name: "Allow", kind: "allow_once" },
              { optionId: "deny-1", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      }
    });
    await acpDriver.startTurn("test");
    await waitFor(() => fakeAcpProc.writtenLines.some((l) => l.includes('"id":99')));
    const denyLine = fakeAcpProc.writtenLines.find((l) => l.includes('"id":99'))!;
    expect(denyLine).toContain("deny-1");
    expect(onInteractionRequest).not.toHaveBeenCalled();
    await acpDriver.stop(true);
  });

  it("7. TUI screens show sidebar work counts, TeamPage thread works, Activity work provenance, AgentSessionPane works list, and TeamSettingsModal toggle", async () => {
    const team: Team = {
      id: "team-1",
      name: "hq2-improve",
      boardChannel: "hq/hq2-improve",
      subagents: "on",
      ephemeralSubagents: "inherit",
      createdAt: "2026-12-07T10:00:00Z",
    };
    const fable: AgentSession = {
      id: "fable-1",
      name: "fable",
      teamId: team.id,
      boardProfile: "hq2-improve-fable",
      host: "local",
      harness: "claude",
      model: "claude-opus-5-5",
      settings: {},
      cwd: "/repo/hq",
      tmuxSession: "hq2-fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-07T10:00:00Z",
      lastActivityAt: "2026-12-07T12:00:00Z",
    };
    const workPending: PendingInteraction = {
      id: "perm-w7f2",
      kind: "permission",
      toolName: "Bash",
      title: "Allow Bash?",
      detail: "bun test",
      options: [
        { id: "allow", label: "Approve once", decision: "allow" },
        { id: "deny", label: "Refuse", decision: "deny" },
      ],
      requestedAt: "2026-12-07T12:05:00Z",
    };
    const work1: AgentSession = {
      id: "w7f2",
      name: "w7f2",
      kind: "work",
      title: "model picker fix",
      teamId: team.id,
      host: "local",
      harness: "claude",
      settings: {},
      cwd: `${process.env.HOME ?? "/Users/test"}/.hq2/worktrees/w7f2`,
      branch: "hq2-work/w7f2",
      tmuxSession: "hq2-work-w7f2",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "waiting_for_input",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-07T12:00:00Z",
      lastActivityAt: "2026-12-07T12:05:00Z",
      pendingInteraction: workPending,
      pendingInteractions: [workPending],
      work: {
        workId: "w7f2",
        ownerSessionId: fable.id,
        ownerName: "fable",
        threadId: "th-1",
        channel: team.boardChannel,
        title: "model picker fix",
        brief: "Fix model picker",
        worktreePath: `${process.env.HOME ?? "/Users/test"}/.hq2/worktrees/w7f2`,
        branch: "hq2-work/w7f2",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
      },
    };
    const work2: AgentSession = {
      ...work1,
      id: "w9a1",
      name: "w9a1",
      title: "unit tests",
      status: "completed",
      pendingInteraction: null,
      pendingInteractions: undefined,
      work: {
        ...work1.work!,
        workId: "w9a1",
        title: "unit tests",
        branch: "hq2-work/w9a1",
        state: "review",
      },
    };
    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [fable, work1, work2],
      teams: [team],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
    };

    // 7a. Sidebar shows Helpers (2) under #hq2-improve (no `· N helpers` suffix on team members),
    // keeps `· 1 helper` on standalone agents, and counts only persistent agents as live
    const soloAgent: AgentSession = {
      ...fable,
      id: "solo-1",
      name: "solo",
      teamId: undefined,
    };
    const sbItems: SidebarItem[] = [
      { kind: "activity", label: "Activity", awaiting: 1, unread: 0 },
      { kind: "team", team, awaiting: 0, unread: 0 },
      {
        kind: "agent",
        session: fable,
        teamId: team.id,
        awaiting: 0,
        state: { word: "working…", tone: "working" },
      },
      { kind: "team-helpers-header", teamId: team.id, count: 2, collapsed: false, awaiting: 1 },
      {
        kind: "helper",
        session: work1,
        teamId: team.id,
        title: work1.work!.title,
        awaiting: 1,
        requests: [workPending],
        state: { word: "permission", tone: "warn" },
      },
      {
        kind: "helper",
        session: work2,
        teamId: team.id,
        title: work2.work!.title,
        awaiting: 0,
        state: { word: "review", tone: "muted" },
      },
      {
        kind: "standalone",
        session: soloAgent,
        awaiting: 0,
        activeWorks: 1,
        state: { word: "working…", tone: "working" },
      },
    ];
    const sbTui = await renderTui(
      <Sidebar
        width={34}
        height={20}
        focused={true}
        items={sbItems}
        selectedIndex={2}
        activeTarget={{ kind: "team", teamId: team.id }}
        snapshot={snapshot}
        onSelect={() => {}}
      />,
      { columns: 36, rows: 22 },
    );
    cleanups.push(() => sbTui.unmount());
    expect(sbTui.lastFrame()).toContain("Helpers (2)");
    expect(sbTui.lastFrame()).toContain("model picker");
    expect(sbTui.lastFrame()).toContain("unit tests");
    expect(sbTui.lastFrame()).toContain("working · 1 helper");
    expect(sbTui.lastFrame()).toContain("1 live");

    // 7b. Activity shows `#hq2-improve · helper "model picker fix"` + shortened `~/.hq2/worktrees/w7f2`
    const { awaiting } = buildActivityItems({
      snapshot,
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(awaiting).toHaveLength(1);
    expect(awaiting[0]!.authorLabel).toBe('#hq2-improve · helper "model picker fix"');
    expect(awaiting[0]!.placeLabel).toBe("~/.hq2/worktrees/w7f2");
    expect(awaiting[0]!.target).toEqual({
      kind: "session",
      sessionId: work1.id,
      returnTo: { kind: "team", teamId: team.id },
    });
    const actTui = await renderTui(
      <ActivityPane
        width={100}
        height={20}
        focused={true}
        awaiting={awaiting}
        forYou={[]}
        selectedIndex={0}
        narrowMode={false}
        onSelect={() => {}}
      />,
      { columns: 100, rows: 20 },
    );
    cleanups.push(() => actTui.unmount());
    expect(actTui.lastFrame()).toContain('#hq2-improve · helper "model picker fix"');
    expect(actTui.lastFrame()).toContain("~/.hq2/worktrees/w7f2");
    expect(actTui.lastFrame()).toContain("bun test");

    // 7c. TeamPage renders bound helpers on their thread row with team-scoped wording
    const threads: BoardThreadSummary[] = [
      {
        id: "th-1",
        channel: team.boardChannel,
        title: "Fix model picker focus ring",
        preview: "Working on it",
        authorLabel: "you",
        isHuman: true,
        labels: {},
        replyCount: 1,
        createdAt: "2026-12-07T11:00:00Z",
        updatedAt: "2026-12-07T12:00:00Z",
      },
    ];
    const page = buildTeamPage({
      threads,
      channel: team.boardChannel,
      readState: emptyReadState("2026-12-07T10:00:00Z"),
      sessions: snapshot.sessions,
    });
    const tpTui = await renderTui(
      <TeamPage
        width={110}
        height={24}
        title="#hq2-improve"
        subtitle="1 agent"
        items={page.rows}
        selectedIndex={0}
        listFocused={true}
        boxFocused={false}
        narrowMode={false}
        awaitingTotal={1}
        draftKey="team:1"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "New thread", compactLabel: "New", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenItem={() => {}}
      />,
      { columns: 110, rows: 24 },
    );
    cleanups.push(() => tpTui.unmount());
    expect(tpTui.lastFrame()).toContain('helper "model picker fix" (asks you)');
    expect(tpTui.lastFrame()).toContain('helper "unit tests" (review)');

    // 7d. Standalone AgentSessionPane lists personal helpers leading with title + state, id/branch dim on right
    const aspTui = await renderTui(
      <AgentSessionPane
        width={110}
        height={24}
        session={soloAgent}
        works={[work1, work2]}
        returnLabel="back"
        transcript={null}
        focusedRegion="main"
        draftKey="sess:solo"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message solo", compactLabel: "solo", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 110, rows: 24 },
    );
    cleanups.push(() => aspTui.unmount());
    const aspFrame = aspTui.lastFrame();
    expect(aspFrame).toContain("Helpers (2)");
    expect(aspFrame).toContain('"model picker fix" · asks you');
    expect(aspFrame).toContain("w7f2 · hq2-work/w7f2");
    expect(aspFrame).toContain('"unit tests" · review');

    // 7e. TeamSettingsModal shows Subagents + Helpers may use subagents side-by-side and saves!
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    const tsTui = await renderTui(
      <TeamSettingsModal team={team} activeHelpersCount={2} onSave={onSave} onClose={onClose} />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => tsTui.unmount());
    expect(tsTui.lastFrame()).toContain("Subagents");
    expect(tsTui.lastFrame()).toContain("Helpers may use subagents");
    expect(tsTui.lastFrame()).toContain("Helpers per team");
    expect(tsTui.lastFrame()).toContain("2 of 10 active");
    expect(tsTui.lastFrame()).toContain("default (matches team: on)");

    // Move down to Ephemeral switch, toggle to "off" (2 right presses: inherit -> on -> off), press Enter
    tsTui.stdin.write("\x1b[B");
    await tsTui.settle();
    tsTui.stdin.write("\x1b[C");
    await tsTui.settle();
    tsTui.stdin.write("\x1b[C");
    await tsTui.settle();
    expect(tsTui.lastFrame()).toContain("off");
    tsTui.stdin.write("\r");
    await tsTui.settle();
    expect(onSave).toHaveBeenCalledWith({
      target: team.id,
      subagents: "on",
      ephemeralSubagents: "off",
      ephemeralMaxPerTeam: null,
      ephemeralEffort: "inherit",
    });
  });

  it("8. Full WorkspaceApp handles work approval requests, dirty worktree cleanup confirmation, and /team-settings cleanly at 140x36 and 80x24", async () => {
    const team: Team = {
      id: "team-ws",
      name: "hq2-improve",
      boardChannel: "hq/hq2-improve",
      subagents: "on",
      ephemeralSubagents: "inherit",
      createdAt: "2026-12-07T10:00:00Z",
    };
    const fable: AgentSession = {
      id: "fable-ws",
      name: "fable",
      teamId: team.id,
      boardProfile: "hq2-improve-fable",
      host: "local",
      harness: "claude",
      model: "claude-opus-5-5",
      settings: {},
      cwd: "/repo/hq",
      tmuxSession: "hq2-fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-07T10:00:00Z",
      lastActivityAt: "2026-12-07T12:00:00Z",
    };
    const pendingW: PendingInteraction = {
      id: "req-w100",
      kind: "permission",
      toolName: "Bash",
      title: "Allow Bash?",
      detail: "bun test",
      options: [
        { id: "allow", label: "Approve once", decision: "allow" },
        { id: "deny", label: "Refuse", decision: "deny" },
      ],
      requestedAt: "2026-12-07T12:06:00Z",
    };
    const workSession: AgentSession = {
      id: "w100",
      name: "w100",
      kind: "work",
      title: "fix sidebar badge",
      teamId: team.id,
      host: "local",
      harness: "claude",
      settings: {},
      cwd: "/tmp/wt/w100",
      branch: "hq2-work/w100",
      tmuxSession: "hq2-work-w100",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "waiting_for_input",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-07T12:00:00Z",
      lastActivityAt: "2026-12-07T12:06:00Z",
      pendingInteraction: pendingW,
      pendingInteractions: [pendingW],
      work: {
        workId: "w100",
        ownerSessionId: fable.id,
        ownerName: "fable",
        threadId: "th-ws-1",
        channel: team.boardChannel,
        title: "fix sidebar badge",
        brief: "Fix sidebar badge",
        worktreePath: "/tmp/wt/w100",
        branch: "hq2-work/w100",
        baseRef: "main",
        state: "running",
        subagentsAllowed: true,
        passSeq: 1,
      },
    };
    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [fable, workSession],
      teams: [team],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
      workspace: createEmptyWorkspaceState(),
      artifacts: [],
      pendingWorkCleanups: [
        {
          id: "work-cleanup-w200",
          workId: "w200",
          workSessionId: "w200",
          workTitle: "unmerged refactor",
          ownerSessionId: fable.id,
          ownerName: "fable",
          teamId: team.id,
          worktreePath: "/tmp/wt/w200",
          branch: "hq2-work/w200",
          baseRef: "main",
          dirty: false,
          unmerged: true,
          reason: "branch hq2-work/w200 is not merged into main",
          requestedAt: "2026-12-07T12:04:00Z",
        },
      ],
    };

    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const respondWorkCleanup = vi.fn(async () => ({ ok: true, removed: false, workId: "w200" }));
    const updateTeamSettings = vi.fn(async (params) => ({
      ...team,
      subagents: params.subagents ?? team.subagents,
      ephemeralSubagents: params.ephemeralSubagents ?? team.ephemeralSubagents,
    }));

    const backend: WorkspaceRedesignBackend = {
      getSnapshot: async () => snapshot,
      subscribe: (_listener: (evt: DaemonEvent) => void) => () => {},
      capturePane: async () => "",
      getTranscript: async (sessionId) => ({
        sessionId,
        items: [],
        queuedMessages: [],
      }),
      sendInput: async () => undefined,
      respondInteraction,
      respondWorkCleanup,
      updateTeamSettings,
      createSession: async () => fable,
      createTeam: async () => ({ team, sessions: [fable] }),
      addTeamMember: async () => fable,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fable,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => null,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      openInIde2: async () => {},
      attachSession: async () => {},
    };

    // Starts on #hq2-improve (shows sidebar "Helpers (1)" without per-agent suffix, "Activity 2 need you", and TeamPage NEEDS YOU request!)
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 140, rows: 36 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();
    const frameTeam = tui.lastFrame();
    expect(frameTeam).toContain("Helpers (1)");
    expect(frameTeam).not.toContain("working · 1 helper");
    expect(frameTeam).toContain("2 need you");
    expect(frameTeam).toContain('helper "fix sidebar badge"');

    // Jump to /activity to verify BOTH work approval & dirty worktree cleanup appear with #team attribution, then approve w100
    tui.stdin.write("/activity\r");
    await tui.settle();
    const frameActivity = tui.lastFrame();
    expect(frameActivity).toContain('#hq2-improve · helper "fix sidebar badge"');
    expect(frameActivity).toContain('#hq2-improve · helper "unmerged refactor"');

    // Open first awaiting item (w100 permission), move right to Approve once, press Enter
    tui.stdin.write("\r");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "w100",
        interactionId: "req-w100",
        decision: "allow",
      }),
    );

    // Also render cleanly at narrow 80x24 without clipping crashes
    const narrowSnap: DaemonSnapshot = {
      ...snapshot,
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "activity" },
    };
    const narrowTui = await renderTui(
      <WorkspaceApp initialSnapshot={narrowSnap} backend={backend} />,
      { columns: 80, rows: 24 },
    );
    cleanups.push(() => narrowTui.unmount());
    await narrowTui.settle();
    expect(narrowTui.lastFrame()).toContain("Activity");
    expect(narrowTui.lastFrame()).toContain("fix sidebar badge");
  });

  it("9. Review hardening: boot preserves owner saved queue across 2 interrupted works, excludes works from broadcast/send/attach/startTeam, queues results for stopped owners, and enforces fail-closed merge/dirty/realpath checks", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-harden-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    // 9a. Boot order (#1): owner has a persisted human message AND 2 interrupted works -> saved queue preserved, zero dupes!
    const sp1 = createFakeClaudeSpawner();
    const d1 = createTestDaemon({ hq2Home, spawnProcess: sp1.spawnProcess });
    await d1.start({ listenSocket: false });
    const { team, sessions } = await d1.createTeam({
      name: "harden-team",
      cwd: repoDir,
      slots: [
        { name: "fable", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const fable = sessions[0]!;
    const astra = sessions[1]!;

    // Multi-thread ambiguity: 2 active threads leaves bound threadId unset instead of guessing
    fable.activeBoardThreadIds = ["th-1", "th-2"];
    fable.activeBoardThreadId = "th-1";
    const wA = await d1.spawnWork({ callerSessionId: fable.id, brief: "Interrupted work A" });
    expect(wA.threadId).toBeUndefined();

    fable.activeBoardThreadIds = ["th-solo"];
    fable.activeBoardThreadId = "th-solo";
    const wB = await d1.spawnWork({ callerSessionId: fable.id, brief: "Interrupted work B" });
    expect(wB.threadId).toBe("th-solo");

    // Persist a saved human message in fable's protocol queue BEFORE restart
    d1.protocolManager.enqueueMessage(fable, "Meir saved message before restart", {
      source: { kind: "human", label: "meir" },
    });
    await d1.shutdown();

    // Boot daemon #2: saved human message MUST run FIRST, and BOTH interruption notices arrive cleanly (no overwrite/dupe)!
    const sp2 = createFakeClaudeSpawner();
    const d2 = createTestDaemon({ hq2Home, spawnProcess: sp2.spawnProcess });
    await d2.start({ listenSocket: false });

    await waitFor(() => sp2.spawned.some((s) => s.env.HQ2_SESSION_ID === fable.id));
    const fableProc = sp2.spawned.find((s) => s.env.HQ2_SESSION_ID === fable.id)!.proc;
    await waitFor(() => fableProc.writtenLines.some((l) => l.includes("Meir saved message before restart")));
    // Complete turn 1 (Meir's saved message) so queued interruption notices drain in turn 2
    fableProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(
      () =>
        fableProc.writtenLines.some((l) => l.includes(wA.workId)) &&
        fableProc.writtenLines.some((l) => l.includes(wB.workId)),
    );
    const noticesForA = fableProc.writtenLines.filter((l) => l.includes(`Work interrupted: ${wA.workId}`));
    const noticesForB = fableProc.writtenLines.filter((l) => l.includes(`Work interrupted: ${wB.workId}`));
    expect(noticesForA).toHaveLength(1);
    expect(noticesForB).toHaveLength(1);
    // Interrupted works now have desiredState: "stopped"
    expect(d2.getSnapshot().sessions.find((s) => s.id === wA.sessionId)?.desiredState).toBe("stopped");

    // 9b. Work isolation (#2 & #3): broadcast, send <team>, send <workId>, work-as-caller, attach, startTeam
    await expect(
      d2.agentSend({ senderSessionId: astra.id, target: wA.workId, message: "hello work" }),
    ).rejects.toThrow();
    await expect(
      d2.agentSend({ senderSessionId: wA.sessionId, target: astra.name, message: "from work" }),
    ).rejects.toThrow(/cannot send peer messages/i);
    await expect(
      d2.agentBroadcast({ senderSessionId: wA.sessionId, teamId: team.id, message: "from work" }),
    ).rejects.toThrow(/cannot broadcast/i);
    await expect(
      d2.agentDecision({ senderSessionId: wA.sessionId, question: "from work?" }),
    ).rejects.toThrow(/cannot post decisions/i);
    await expect(
      d2.handleRpcRequest("board.postAs", { callerSessionId: wA.sessionId, channel: team.boardChannel, text: "hi" }),
    ).rejects.toThrow(/cannot post or reply on Vercel Board/i);
    await expect(d2.prepareAttachSession(wA.sessionId)).rejects.toThrow(/Cannot attach interactively/i);

    const bcastRes = await d2.agentBroadcast({
      senderSessionId: astra.id,
      teamId: team.id,
      message: "team ping",
    });
    expect(bcastRes.deliveredIds).not.toContain(wA.sessionId);
    expect(bcastRes.deliveredIds).not.toContain(wB.sessionId);
    expect(bcastRes.queuedIds).not.toContain(wA.sessionId);

    // startTeam must NOT re-arm stopped/interrupted/done works
    await d2.startTeam(team.id);
    expect(d2.getSnapshot().sessions.find((s) => s.id === wA.sessionId)?.desiredState).toBe("stopped");

    // 9c. Result for stopped owner (#6): work completes while owner is stopped -> queued, delivered on startSession!
    const wC = await d2.spawnWork({ callerSessionId: astra.id, brief: "Finish while astra stopped" });
    await waitFor(() => sp2.spawned.some((s) => s.env.HQ2_SESSION_ID === wC.sessionId));
    const wCProc = sp2.spawned.find((s) => s.env.HQ2_SESSION_ID === wC.sessionId)!.proc;
    await d2.stopSession(astra.id);
    wCProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Result while owner stopped." }] },
    });
    wCProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(
      () => d2.getSnapshot().sessions.find((s) => s.id === wC.sessionId)?.work?.state === "review",
    );
    await waitFor(() => d2.protocolManager.getQueuedCount(astra.id) === 1);
    expect(d2.getSnapshot().sessions.find((s) => s.id === wC.sessionId)?.desiredState).toBe("stopped");
    await d2.startSession(astra.id);
    await waitFor(() =>
      sp2.spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === astra.id &&
          s.proc.writtenLines.some((l) => l.includes("Result while owner stopped.")),
      ),
    );

    // 9d. Merge & dirty checks fail closed + realpath containment (#4 & #5)
    const noMainRepo = mkdtempSync(join(tmpdir(), "hq2-nomain-repo-"));
    cleanups.push(() => rmSync(noMainRepo, { recursive: true, force: true }));
    execFileSync("git", ["init", "-b", "trunk"], { cwd: noMainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@e.c"], { cwd: noMainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: noMainRepo, stdio: "ignore" });
    writeFileSync(join(noMainRepo, "f.txt"), "1\n", "utf8");
    execFileSync("git", ["add", "f.txt"], { cwd: noMainRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: noMainRepo, stdio: "ignore" });
    // Even with status.showUntrackedFiles=no, untracked file is caught as dirty AND missing main is unmerged!
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: noMainRepo, stdio: "ignore" });
    writeFileSync(join(noMainRepo, "secret-untracked.txt"), "x\n", "utf8");
    const insp = await inspectWorktreeState({
      repoRoot: noMainRepo,
      worktreePath: noMainRepo,
      branch: "trunk",
      baseRef: "trunk",
    });
    expect(insp.dirty).toBe(true);
    expect(insp.merged).toBe(false);
    expect(insp.reason).toContain("no main branch");

    // removeManagedWorktree refuses paths outside <hq2Home>/worktrees even with force: true!
    const outsideDir = mkdtempSync(join(tmpdir(), "hq2-outside-wt-"));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const refusedRm = await removeManagedWorktree({
      repoRoot: repoDir,
      worktreePath: outsideDir,
      force: true,
      hq2Home,
    });
    expect(refusedRm.removed).toBe(false);
    expect(refusedRm.reason).toMatch(/outside managed worktrees directory/i);
    expect(existsSync(outsideDir)).toBe(true);

    // 9e. AcpProtocolDriver exact tool match nit: denying "swarm" must NOT block unrelated tool containing "swarm"!
    const fakeAcp = new FakeChildProcess();
    const seenPerms: PendingInteraction[] = [];
    const acp = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd: repoDir,
      env: {},
      acpConfig: { deniedTools: ["swarm", "command(hq2 spawn)"] },
      spawnProcess: () => fakeAcp as unknown as ChildProcess,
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
        onInteractionRequest: (i) => seenPerms.push(i),
        onInteractionResolved: () => {},
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    fakeAcp.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        fakeAcp.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        fakeAcp.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-exact" } });
      } else if (msg.method === "session/prompt") {
        // 1. Unrelated tool whose title contains "swarm" -> MUST NOT be auto-denied!
        fakeAcp.emitStdout({
          jsonrpc: "2.0",
          id: 101,
          method: "session/request_permission",
          params: {
            toolCall: { title: "Edit swarm_docs.md", kind: "edit_file" },
            options: [
              { optionId: "allow-1", name: "Allow", kind: "allow_once" },
              { optionId: "deny-1", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        // 2. Shell command invoking `hq2 spawn` -> MUST be auto-denied!
        fakeAcp.emitStdout({
          jsonrpc: "2.0",
          id: 102,
          method: "session/request_permission",
          params: {
            toolCall: {
              title: "run_command",
              kind: "bash",
              rawInput: { command: 'hq2 spawn "nested"' },
            },
            options: [
              { optionId: "allow-2", name: "Allow", kind: "allow_once" },
              { optionId: "deny-2", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      }
    });
    await acp.startTurn("check exact deny");
    await waitFor(() => fakeAcp.writtenLines.some((l) => l.includes('"id":102')));
    expect(seenPerms.map((p) => p.toolName)).toEqual(["Edit swarm_docs.md"]);
    expect(fakeAcp.writtenLines.find((l) => l.includes('"id":102'))).toContain("deny-2");
    await acp.stop(true);
  });

  it("10. Follow-up polish: Codex/Grok deny rules, no duplicate result for stopped interactive owner, strict callerSessionId check, and double-restart stopped-owner boot notice", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-followup-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    // 10a. Codex & Grok deny rules for helpers
    const workCodexSession: AgentSession = {
      id: "w-codex-1",
      name: "w-codex-1",
      kind: "work",
      host: "local",
      harness: "codex",
      settings: { permissions: "accept-edits" },
      cwd: repoDir,
      tmuxSession: "hq2-work-codex",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
    const codexBuilt = new CodexHarnessAdapter(hq2Home).buildProtocolCommand({
      session: workCodexSession,
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(codexBuilt.codexAppServerConfig?.deniedCommandPrefixes).toEqual(
      expect.arrayContaining(["hq2 spawn", "vercel board", "hq2 board", "hq2 send"]),
    );

    const grokBuilt = new GrokHarnessAdapter(hq2Home).buildProtocolCommand({
      session: { ...workCodexSession, id: "w-grok-1", harness: "grok" },
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    // `grok agent stdio` ignores --deny, so hq2's ACP driver declines these approval requests.
    expect(grokBuilt.acpConfig?.deniedTools).toEqual(
      expect.arrayContaining(["command(hq2 spawn)", "command(vercel board)", "command(hq2 board)"]),
    );
    expect(grokBuilt.acpConfig?.autoApproveHq2Commands).toBeUndefined();

    // Verify CodexAppServerDriver auto-declines `vercel board` & `hq2 spawn` command approval requests
    const fakeCodexProc = new FakeChildProcess();
    const codexPerms: PendingInteraction[] = [];
    const codexDriver = new CodexAppServerDriver({
      argv: ["codex", "app-server"],
      cwd: repoDir,
      env: {},
      config: codexBuilt.codexAppServerConfig,
      spawnProcess: () => fakeCodexProc as unknown as ChildProcess,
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
        onInteractionRequest: (i) => codexPerms.push(i),
        onInteractionResolved: () => {},
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    fakeCodexProc.on("stdin-line", (line: string) => {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        fakeCodexProc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "thread/start") {
        fakeCodexProc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
      } else if (msg.method === "turn/start") {
        fakeCodexProc.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
        fakeCodexProc.emitStdout({
          jsonrpc: "2.0",
          id: 201,
          method: "item/commandExecution/requestApproval",
          params: { command: 'vercel board post hq/team "hello"' },
        });
        fakeCodexProc.emitStdout({
          jsonrpc: "2.0",
          id: 202,
          method: "item/commandExecution/requestApproval",
          params: { command: "bun test" },
        });
      }
    });
    await codexDriver.startTurn("test");
    await waitFor(() => fakeCodexProc.writtenLines.some((l) => l.includes('"id":201')));
    await waitFor(() => codexPerms.length === 1);
    expect(fakeCodexProc.writtenLines.find((l) => l.includes('"id":201'))).toContain("decline");
    expect(codexPerms[0]!.detail).toContain("bun test");
    await codexDriver.stop(true);

    // 10b. Missing callerSessionId without operatorOverride is rejected on send/stop/done
    const sp1 = createFakeClaudeSpawner();
    const d1 = createTestDaemon({ hq2Home, spawnProcess: sp1.spawnProcess });
    await d1.start({ listenSocket: false });
    const { sessions } = await d1.createTeam({
      name: "followup-team",
      cwd: repoDir,
      slots: [
        { name: "fable", harness: "claude" },
        { name: "neon", harness: "claude" },
      ],
    });
    const fable = sessions[0]!;
    const neon = sessions[1]!;
    const w1 = await d1.spawnWork({ callerSessionId: fable.id, brief: "Check owner guard" });
    await waitFor(() => sp1.spawned.some((s) => s.env.HQ2_SESSION_ID === w1.sessionId));
    await expect(d1.sendToWork({ workId: w1.workId, message: "sneaky" })).rejects.toThrow(/requires callerSessionId/i);
    await expect(d1.stopWork({ workId: w1.workId })).rejects.toThrow(/requires callerSessionId/i);
    await expect(d1.completeWork({ workId: w1.workId })).rejects.toThrow(/requires callerSessionId/i);

    // 10c. Stopped interactive owner receives result in queuedWakeups without duplicate on startSession
    const internalD1 = d1 as unknown as { state: { sessions: AgentSession[] }; saveState(): void };
    const neonState = internalD1.state.sessions.find((s) => s.id === neon.id)!;
    const wInteractive = await d1.spawnWork({ callerSessionId: neon.id, brief: "Interactive owner test" });
    await waitFor(() => sp1.spawned.some((s) => s.env.HQ2_SESSION_ID === wInteractive.sessionId));
    const wIntProc = sp1.spawned.find((s) => s.env.HQ2_SESSION_ID === wInteractive.sessionId)!.proc;
    neonState.runtimeMode = "interactive";
    neonState.desiredState = "stopped";
    neonState.status = "stopped";
    wIntProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Interactive owner result" }] },
    });
    wIntProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(() => neonState.queuedWakeups.some((w) => w.id === `work-${wInteractive.workId}-1`));
    const wIntState = internalD1.state.sessions.find((s) => s.id === wInteractive.sessionId)!;
    expect(wIntState.work?.resultDelivered).toBe(true);
    expect(wIntState.work?.lastDeliveredPassSeq).toBe(1);
    await d1.startSession(neon.id);
    // Must NOT have duplicated into protocol queue in addition to queuedWakeups!
    expect(d1.protocolManager.getQueuedMessages(neon.id)).toEqual([]);

    // 10d. Double daemon restart while owner is stopped: interruption notice STILL delivered once when owner starts!
    const fableState = internalD1.state.sessions.find((s) => s.id === fable.id)!;
    fableState.desiredState = "stopped";
    fableState.status = "stopped";
    internalD1.saveState();
    await d1.shutdown();

    // Restart #1 (fable still stopped)
    const sp2 = createFakeClaudeSpawner();
    const d2 = createTestDaemon({ hq2Home, spawnProcess: sp2.spawnProcess });
    await d2.start({ listenSocket: false });
    await d2.shutdown();

    // Restart #2 (fable still stopped -> then starts!)
    const sp3 = createFakeClaudeSpawner();
    const d3 = createTestDaemon({ hq2Home, spawnProcess: sp3.spawnProcess });
    await d3.start({ listenSocket: false });
    expect(sp3.spawned.some((s) => s.env.HQ2_SESSION_ID === fable.id)).toBe(false);
    await d3.startSession(fable.id);
    await waitFor(() =>
      sp3.spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === fable.id &&
          s.proc.writtenLines.some((l) => l.includes(`Work interrupted: ${w1.workId}`)),
      ),
    );
    const fableProc3 = sp3.spawned.find((s) => s.env.HQ2_SESSION_ID === fable.id)!.proc;
    expect(fableProc3.writtenLines.filter((l) => l.includes(`Work interrupted: ${w1.workId}`))).toHaveLength(1);
  });

  it("11. Model & effort control: per-spawn overrides > team defaults > owner inherit, mixed-model team safety, validation, and list visibility", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-model-effort-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({ hq2Home, spawnProcess });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "mixed-team",
      cwd: repoDir,
      slots: [
        { name: "fable", harness: "claude", settings: { model: "claude-opus-5-5", effort: "high" } },
        { name: "astra", harness: "codex", settings: { model: "gpt-6.2-astra", effort: "xhigh" } },
        { name: "neon", harness: "agy", settings: { model: "gemini-4-neon-high", effort: "high" } },
      ],
    });
    const fable = sessions.find((s) => s.name === "fable")!;
    const astra = sessions.find((s) => s.name === "astra")!;
    const neon = sessions.find((s) => s.name === "neon")!;

    // Validation rejects bad effort or flag-like model BEFORE consuming a work slot
    await expect(
      daemon.spawnWork({ callerSessionId: fable.id, brief: "Bad effort", effort: "turbo" as never }),
    ).rejects.toThrow(/Invalid effort/i);
    await expect(
      daemon.spawnWork({ callerSessionId: fable.id, brief: "Bad model", model: "--dangerously-skip" }),
    ).rejects.toThrow(/cannot start with "-"/i);
    expect(await daemon.listWorks({ callerSessionId: fable.id })).toHaveLength(0);

    // 1. Default inherit: inherits owner's model and effort
    const wInherit = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Inherit task" });
    expect(wInherit.model).toBe("claude-opus-5-5");
    expect(wInherit.effort).toBe("high");
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === wInherit.sessionId));
    const recInherit = spawned.find((s) => s.env.HQ2_SESSION_ID === wInherit.sessionId)!;
    expect(recInherit.args).toContain("--model");
    expect(recInherit.args).toContain("claude-opus-5-5");
    expect(recInherit.args).toContain("--effort");
    expect(recInherit.args).toContain("high");

    // 2. Team defaults: universal ephemeralEffort + per-harness ephemeralModels (does NOT leak claude model to codex/agy!)
    const updatedTeam = await daemon.updateTeamSettings({
      target: team.id,
      ephemeralEffort: "medium",
      ephemeralModels: { claude: "claude-sonnet-5-5" },
    });
    expect(updatedTeam.ephemeralEffort).toBe("medium");
    expect(updatedTeam.ephemeralModels).toEqual({ claude: "claude-sonnet-5-5" });

    const wTeamClaude = await daemon.spawnWork({ callerSessionId: fable.id, brief: "Team default Claude" });
    expect(wTeamClaude.model).toBe("claude-sonnet-5-5");
    expect(wTeamClaude.effort).toBe("medium");

    const wTeamCodex = await daemon.spawnWork({ callerSessionId: astra.id, brief: "Team default Codex" });
    expect(wTeamCodex.model).toBe("gpt-6.2-astra"); // keeps Codex model, NOT claude-sonnet-5-5
    expect(wTeamCodex.effort).toBe("medium"); // applies team effort

    const wTeamAgy = await daemon.spawnWork({ callerSessionId: neon.id, brief: "Team default Agy" });
    expect(wTeamAgy.model).toBe("gemini-4-neon-medium"); // rewrites suffixed agy model to match team effort!
    expect(wTeamAgy.effort).toBe("medium");

    // 3. Explicit per-spawn override beats team default
    const wOverride = await daemon.spawnWork({
      callerSessionId: fable.id,
      brief: "Explicit override",
      model: "claude-haiku-4-5",
      effort: "low",
    });
    expect(wOverride.model).toBe("claude-haiku-4-5");
    expect(wOverride.effort).toBe("low");
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === wOverride.sessionId));
    const recOverride = spawned.find((s) => s.env.HQ2_SESSION_ID === wOverride.sessionId)!;
    expect(recOverride.args).toContain("claude-haiku-4-5");
    expect(recOverride.args).toContain("low");

    // 4. `listWorks` exposes harness, model, and effort for visibility
    const listed = await daemon.listWorks({ callerSessionId: fable.id });
    const itemOverride = listed.find((i) => i.workId === wOverride.workId)!;
    expect(itemOverride.harness).toBe("claude");
    expect(itemOverride.model).toBe("claude-haiku-4-5");
    expect(itemOverride.effort).toBe("low");

    // 5. Atomic settings validation (Astra A16@1 #2): combined invalid update MUST NOT mutate team state
    await daemon.updateTeamSettings({ target: team.id, ephemeralEffort: "low", ephemeralMaxPerAgent: 5 });
    await expect(
      daemon.updateTeamSettings({
        target: team.id,
        ephemeralEffort: "high",
        ephemeralMaxPerAgent: 12,
        ephemeralModels: { claude: "bad name with spaces" },
      }),
    ).rejects.toThrow(/whitespace/i);
    const afterFailedSave = daemon.getSnapshot().teams.find((t) => t.id === team.id)!;
    expect(afterFailedSave.ephemeralEffort).toBe("low");
    expect(afterFailedSave.ephemeralMaxPerAgent).toBe(5);
    await expect(
      daemon.updateTeamSettings({ target: team.id, ephemeralMaxPerAgent: 0 }),
    ).rejects.toThrow(/1 to 20/i);
    await expect(
      daemon.updateTeamSettings({ target: team.id, ephemeralMaxPerAgent: 21 }),
    ).rejects.toThrow(/1 to 20/i);

    // 6. Clearing team defaults back to inherit / default 10
    const clearedTeam = await daemon.updateTeamSettings({
      target: team.id,
      ephemeralEffort: "inherit",
      ephemeralMaxPerAgent: null,
      ephemeralModels: { claude: null },
    });
    expect(clearedTeam.ephemeralEffort).toBeUndefined();
    expect(clearedTeam.ephemeralMaxPerAgent).toBeUndefined();
    expect(clearedTeam.ephemeralModels).toBeUndefined();
    expect(daemon.resolveMaxWorksForSession(fable)).toBe(10);
  });

  it("12. Harness correctness: Claude/Codex/Grok pass model+effort and Agy ACP resolves suffixed model IDs via availableModels", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-work-harnesses-me-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    // Unit checks on `resolveAgyModelWithEffort`
    const agyCatalog = [
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-pro-orchestrator-neon",
    ];
    expect(
      resolveAgyModelWithEffort({
        requestedModel: "gemini-4-neon-high",
        requestedEffort: "medium",
        availableModels: agyCatalog,
      }),
    ).toBe("gemini-4-neon-medium");
    expect(
      resolveAgyModelWithEffort({
        requestedModel: "gemini-4-neon",
        requestedEffort: "low",
        availableModels: agyCatalog,
      }),
    ).toBe("gemini-4-neon-low");
    expect(
      resolveAgyModelWithEffort({
        requestedModel: "gemini-4-neon-high",
        requestedEffort: "max",
        availableModels: agyCatalog,
      }),
    ).toBe("gemini-4-neon-xhigh"); // graceful step-down when -max isn't advertised
    expect(
      resolveAgyModelWithEffort({
        requestedEffort: "low",
        currentModelId: "gemini-4-neon-high",
        availableModels: agyCatalog,
      }),
    ).toBe("gemini-4-neon-low");
    expect(
      resolveAgyModelWithEffort({
        requestedModel: "gemini-pro-orchestrator-neon",
        requestedEffort: "medium",
        availableModels: agyCatalog,
      }),
    ).toBe("gemini-pro-orchestrator-neon");

    const makeWork = (
      harness: "claude" | "codex" | "agy" | "grok",
      model: string,
      effort: "low" | "medium" | "high" | "xhigh",
    ): AgentSession => ({
      id: `w-${harness}-me`,
      name: `w-${harness}-me`,
      kind: "work",
      host: "local",
      harness,
      settings: { model, effort, permissions: "bypass", subagents: "off" },
      model,
      cwd: repoDir,
      tmuxSession: `hq2-work-${harness}`,
      runtimeMode: "protocol",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    });

    const claudeCmd = new ClaudeHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWork("claude", "claude-sonnet-5-5", "medium"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(claudeCmd.argv).toContain("--model");
    expect(claudeCmd.argv).toContain("claude-sonnet-5-5");
    expect(claudeCmd.argv).toContain("--effort");
    expect(claudeCmd.argv).toContain("medium");

    const codexCmd = new CodexHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWork("codex", "gpt-5.4-mini", "low"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(codexCmd.codexAppServerConfig?.model).toBe("gpt-5.4-mini");
    expect(codexCmd.codexAppServerConfig?.effort).toBe("low");

    const grokCmd = new GrokHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWork("grok", "grok-4.7-fast", "medium"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    // Grok takes model and effort as ACP config options (session/set_config_option).
    expect(grokCmd.acpConfig?.model).toBe("grok-4.7-fast");
    expect(grokCmd.acpConfig?.effort).toBe("medium");

    const agyCmd = new AgyHarnessAdapter(hq2Home).buildProtocolCommand({
      session: makeWork("agy", "gemini-4-neon-high", "medium"),
      prompt: "hi",
      socketPath: "/tmp/s",
    });
    expect(agyCmd.acpConfig?.model).toBe("gemini-4-neon-medium");
    expect(agyCmd.acpConfig?.effort).toBe("medium");

    // Live AcpProtocolDriver check: switches session/set_model to `gemini-4-neon-low` when only effort="low" is set!
    const fakeAcp = new FakeChildProcess();
    const setModelRequests: string[] = [];
    const observedModels: string[] = [];
    fakeAcp.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.method === "initialize" && msg.id !== undefined) {
          fakeAcp.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new" && msg.id !== undefined) {
          fakeAcp.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "acp-me-1",
              models: {
                currentModelId: "gemini-4-neon-high",
                availableModels: agyCatalog.map((modelId) => ({ modelId })),
              },
            },
          });
        } else if (msg.method === "session/set_model" && msg.id !== undefined) {
          setModelRequests.push(String(msg.params?.modelId ?? ""));
          fakeAcp.emitStdout({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt" && msg.id !== undefined) {
          fakeAcp.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    const driver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd: repoDir,
      env: {},
      acpConfig: { effort: "low" },
      spawnProcess: () => fakeAcp as unknown as ChildProcess,
      callbacks: {
        onSessionId: () => {},
        onModel: (m) => observedModels.push(m),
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
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    await driver.startTurn("quick check");
    expect(setModelRequests).toEqual(["gemini-4-neon-low"]);
    expect(observedModels).toContain("gemini-4-neon-low");
    await driver.stop();

    // Astra A16@1 #1: If ACP refuses `session/set_model` for an explicit model/effort request,
    // fail BEFORE sending `session/prompt` (never silently spend a turn on the default high model)!
    const fakeAcpReject = new FakeChildProcess();
    let rejectedPromptCount = 0;
    const rejectedSetModelReqs: string[] = [];
    fakeAcpReject.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.method === "initialize" && msg.id !== undefined) {
          fakeAcpReject.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new" && msg.id !== undefined) {
          fakeAcpReject.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "acp-me-reject",
              models: {
                currentModelId: "gemini-4-neon-high",
                availableModels: ["gemini-4-neon-high", "gemini-4-neon-low"].map((modelId) => ({ modelId })),
              },
            },
          });
        } else if (msg.method === "session/set_model" && msg.id !== undefined) {
          rejectedSetModelReqs.push(String(msg.params?.modelId ?? ""));
          fakeAcpReject.emitStdout({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "model unavailable" },
          });
        } else if (msg.method === "session/prompt" && msg.id !== undefined) {
          rejectedPromptCount += 1;
          fakeAcpReject.emitStdout({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    const rejectDriver = new AcpProtocolDriver({
      argv: ["agy", "acp", "--stdio"],
      cwd: repoDir,
      env: {},
      acpConfig: { effort: "low" },
      spawnProcess: () => fakeAcpReject as unknown as ChildProcess,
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
        onTurnCompleted: () => {},
        onError: () => {},
        onNotice: () => {},
        onProcessExit: () => {},
      },
    });
    await expect(rejectDriver.startTurn("quick check")).rejects.toThrow(/Failed to switch Antigravity model/i);
    expect(rejectedSetModelReqs).toEqual(["gemini-4-neon-low"]);
    expect(rejectedPromptCount).toBe(0);
    await rejectDriver.stop();
  });

  it("13. TUI TeamSettingsModal saves helper effort/models and AgentSessionPane + TeamPage show helper model & effort", async () => {
    const team: Team = {
      id: "t-me",
      name: "hq2-improve",
      boardChannel: "hq/hq2-improve",
      subagents: "on",
      ephemeralSubagents: "inherit",
      ephemeralEffort: "inherit",
      createdAt: new Date().toISOString(),
    };
    let saved: unknown = null;
    const modal = await renderTui(
      <TeamSettingsModal
        team={team}
        teamHarnesses={["claude", "codex"]}
        onSave={async (params) => {
          saved = params;
        }}
        onClose={() => {}}
      />,
      { columns: 100, rows: 30 },
    );
    cleanups.push(() => modal.unmount());
    const frame0 = modal.lastFrame();
    expect(frame0).toContain("Helpers per team");
    expect(frame0).toContain("default (10)");
    expect(frame0).toContain("0 of 10 active");
    expect(frame0).toContain("Helper default effort");
    expect(frame0).toContain("inherit (starter)");
    expect(frame0).toContain("Helper model (claude)");
    expect(frame0).toContain("Helper model (codex)");
    expect(frame0).toContain("For new helpers. An agent can still pick a model or effort per helper.");

    // Move down twice to "Helpers per team", cycle right to 1 -> 2, then down to "Helper default effort", cycle to medium, Enter to save
    modal.stdin.write("\x1b[B");
    await modal.settle();
    modal.stdin.write("\x1b[B");
    await modal.settle();
    modal.stdin.write("\x1b[C");
    await modal.settle();
    modal.stdin.write("\x1b[C");
    await modal.settle();
    modal.stdin.write("\x1b[B");
    await modal.settle();
    modal.stdin.write("\x1b[C");
    await modal.settle();
    modal.stdin.write("\x1b[C");
    await modal.settle();
    modal.stdin.write("\r");
    await waitFor(() => saved !== null);
    expect(saved).toMatchObject({
      target: "t-me",
      ephemeralMaxPerTeam: 2,
      ephemeralEffort: "medium",
    });

    // Empty team clearly explains why there are no per-harness helper model rows
    const emptyModal = await renderTui(
      <TeamSettingsModal team={team} teamHarnesses={[]} onSave={async () => {}} onClose={() => {}} />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => emptyModal.unmount());
    expect(emptyModal.lastFrame()).toContain("Add an agent to this team to set per-harness helper models.");

    // Verify standalone AgentSessionPane & TeamPage show helper model & effort (deduping suffix on suffixed agy models)
    const now = new Date().toISOString();
    const standaloneOwner: AgentSession = {
      id: "s-astra",
      name: "astra",
      host: "local",
      harness: "codex",
      settings: { model: "gpt-6.2-astra", effort: "xhigh" },
      model: "gpt-6.2-astra",
      cwd: "/tmp/repo",
      tmuxSession: "hq2-astra",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: now,
      lastActivityAt: now,
    };
    const owner: AgentSession = {
      ...standaloneOwner,
      teamId: "t-me",
    };
    const codexHelper: AgentSession = {
      id: "w-m1",
      name: "w-m1",
      kind: "work",
      title: "verify patch",
      teamId: "t-me",
      host: "local",
      harness: "codex",
      settings: { model: "gpt-5.4-mini", effort: "medium" },
      model: "gpt-5.4-mini",
      cwd: "/tmp/wt1",
      branch: "hq2-work/w-m1",
      tmuxSession: "hq2-work-w-m1",
      desiredState: "running",
      status: "working",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: now,
      lastActivityAt: now,
      work: {
        workId: "w-m1",
        ownerSessionId: "s-astra",
        ownerName: "astra",
        threadId: "th-1",
        title: "verify patch",
        brief: "verify",
        worktreePath: "/tmp/wt1",
        branch: "hq2-work/w-m1",
        baseRef: "main",
        state: "running",
        subagentsAllowed: false,
        passSeq: 1,
        resultDelivered: false,
      },
    };
    const agyHelper: AgentSession = {
      ...codexHelper,
      id: "w-m2",
      name: "w-m2",
      harness: "agy",
      settings: { model: "gemini-4-neon-medium", effort: "medium" },
      model: "gemini-4-neon-medium",
      work: {
        ...codexHelper.work!,
        workId: "w-m2",
        ownerName: "neon",
        title: "check docs",
        branch: "hq2-work/w-m2",
      },
    };

    const pane = await renderTui(
      <AgentSessionPane
        width={120}
        height={24}
        session={standaloneOwner}
        works={[codexHelper, agyHelper]}
        returnLabel="back"
        transcript={null}
        focusedRegion="main"
        draftKey="sess:astra"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message astra", compactLabel: "astra", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 120, rows: 24 },
    );
    cleanups.push(() => pane.unmount());
    const paneText = pane.lastFrame();
    expect(paneText).toContain("gpt-5.4-mini · medium");
    expect(paneText).toContain("gemini-4-neon-medium");
    expect(paneText).not.toContain("gemini-4-neon-medium · medium");

    const page = buildTeamPage({
      threads: [
        {
          id: "th-1",
          channel: "hq/hq2-improve",
          title: "Teleport plan",
          preview: "Working on it",
          authorLabel: "meir",
          isHuman: true,
          labels: {},
          replyCount: 1,
          updatedAt: now,
          createdAt: now,
        },
      ],
      channel: "hq/hq2-improve",
      readState: emptyReadState(now),
      sessions: [owner, codexHelper, agyHelper],
    });
    const tp = await renderTui(
      <TeamPage
        width={140}
        height={24}
        title="#hq2-improve"
        subtitle="1 agent"
        items={page.rows}
        selectedIndex={0}
        listFocused={true}
        boxFocused={false}
        narrowMode={false}
        awaitingTotal={0}
        draftKey="team:t-me"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "New thread", compactLabel: "New", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenItem={() => {}}
      />,
      { columns: 140, rows: 24 },
    );
    cleanups.push(() => tp.unmount());
    const tpText = tp.lastFrame();
    expect(tpText).toContain("gpt-5.4-mini · medium");
    expect(tpText).toContain("gemini-4-neon-medium");
    expect(tpText).not.toContain("gemini-4-neon-medium · medium");
  });

  it("14. Astra A16 retry hardening: preserves requested model/effort across ACP reject, recover, no-catalog, and fallback, and reports failed starts to owner", async () => {
    for (const mode of ["reject", "recover", "no-catalog", "fallback"] as const) {
      const cwd = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), `hq2-work-acp-${mode}-`));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const wires = new Map<string, { models: string[]; prompts: string[] }>();
      let requestedLowAccepted = false;
      const catalog = ["gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high"];
      const spawnProcess: SpawnProcessFn = (_cmd, _args, options) => {
        const proc = new FakeChildProcess();
        const sid = String(options?.env?.HQ2_SESSION_ID ?? "");
        let wire = wires.get(sid);
        if (!wire) {
          wire = { models: [], prompts: [] };
          wires.set(sid, wire);
        }
        proc.on("stdin-line", (line: string) => {
          const m = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (!m.method || m.id === undefined) return;
          const res = (result: unknown) => proc.emitStdout({ jsonrpc: "2.0", id: m.id, result });
          switch (m.method) {
            case "initialize":
              res({ protocolVersion: 1 });
              return;
            case "session/new":
            case "session/load":
            case "session/resume":
              if (mode === "no-catalog") {
                res({ sessionId: "fixture-id" });
                return;
              }
              res({
                sessionId: "fixture-id",
                models: {
                  currentModelId: catalog[mode === "fallback" ? 0 : 2],
                  availableModels: catalog.map((modelId) => ({ modelId })),
                },
              });
              return;
            case "session/set_model":
              wire!.models.push(String(m.params?.modelId ?? ""));
              if (mode === "reject" || (mode === "recover" && !requestedLowAccepted)) {
                proc.emitStdout({
                  jsonrpc: "2.0",
                  id: m.id,
                  error: { code: -32602, message: "not available now" },
                });
                return;
              }
              res({});
              return;
            case "session/prompt": {
              const promptArr = (m.params?.prompt as Array<{ text?: string }>) ?? [];
              wire!.prompts.push(String(promptArr[0]?.text ?? ""));
              res({ stopReason: "end_turn" });
              return;
            }
            default:
              res({});
          }
        });
        return proc as unknown as ChildProcess;
      };

      const daemon = createTestDaemon({ hq2Home, spawnProcess });
      await daemon.start({ listenSocket: false });
      const {
        sessions: [owner],
      } = await daemon.createTeam({
        name: `t-${mode}`,
        cwd,
        slots: [
          {
            name: "owner",
            harness: "agy",
            settings: { model: "gemini-4-carbon-high", effort: "high" },
          },
        ],
      });
      const sendToOwnerSpy = vi.spyOn(daemon.protocolManager, "sendMessage");

      const w = await daemon.spawnWork({
        callerSessionId: owner!.id,
        brief: "fixture one",
        model: "gemini-4-carbon",
        effort: mode === "fallback" ? "max" : "low",
      });
      const getWorkState = () => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!;
      await waitFor(() => getWorkState()?.status === "crashed" || getWorkState()?.work?.state === "review");
      const wire = wires.get(w.sessionId)!;

      if (mode === "fallback") {
        expect(wire.models).toEqual(["gemini-4-carbon-high"]);
        expect((await daemon.listWorks({ callerSessionId: owner!.id })).find((x) => x.workId === w.workId)).toMatchObject({
          model: "gemini-4-carbon-high",
          effort: "high",
        });
      } else if (mode === "no-catalog") {
        expect(wire.prompts).toHaveLength(0);
        expect(getWorkState().work?.state).toBe("interrupted");
        expect(getWorkState().settings.effort).toBe("low");
        await waitFor(() =>
          sendToOwnerSpy.mock.calls.some(
            ([sess, text]) => sess.id === owner!.id && typeof text === "string" && text.includes("Status: failed"),
          ),
        );
      } else {
        expect(wire.prompts).toHaveLength(0);
        expect(getWorkState().work?.state).toBe("interrupted");
        expect(getWorkState().settings.model).toBe("gemini-4-carbon");
        expect(getWorkState().settings.effort).toBe("low");
        await waitFor(() =>
          sendToOwnerSpy.mock.calls.some(
            ([sess, text]) => sess.id === owner!.id && typeof text === "string" && text.includes("Status: failed"),
          ),
        );

        requestedLowAccepted = true;
        await daemon.sendToWork({
          callerSessionId: owner!.id,
          workId: w.workId,
          message: "fixture retry",
        });
        if (mode === "recover") {
          await waitFor(() => getWorkState().work?.state === "review");
          expect(wire.models.filter((m) => m === "gemini-4-carbon-low").length).toBeGreaterThanOrEqual(2);
          expect(wire.prompts).toEqual(["fixture retry"]);
          expect(getWorkState().model).toBe("gemini-4-carbon-low");
          expect(getWorkState().settings.effort).toBe("low");
        } else {
          await waitFor(() => getWorkState().work?.state === "interrupted" && getWorkState().status === "crashed");
          expect(wire.prompts).toHaveLength(0);
          expect(getWorkState().settings.effort).toBe("low");
        }
      }
    }
  });
});
