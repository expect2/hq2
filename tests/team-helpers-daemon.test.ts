import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter, helperChannelForTeam, type CommandRunner } from "../src/daemon/board-router.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import {
  BOARD_MAX_MESSAGE_CHARS,
  Hq2Daemon,
  ROOT_BRIEF_PREVIEW_CHARS,
  chunkBoardMessage,
  formatHelperRootThreadMessages,
} from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import {
  createManagedWorktree,
  inspectWorktreeState,
  removeManagedWorktree,
  withRepoWorktreeLock,
} from "../src/daemon/worktree.js";
import type { AgentSession, BoardMessage } from "../src/shared/protocol.js";

const execFileAsync = promisify(execFile);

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
  const dir = mkdtempSync(join(tmpdir(), "hq2-team-helpers-repo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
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

/**
 * In-memory Vercel Board server mock driven through `BoardRouter`'s CLI runner.
 * Supports `post`, `reply`, `read` (all, by channel, by threadId, and `--after`),
 * and optional artificial delay hooks for testing overlapping async races.
 */
class InMemoryBoard {
  messages: BoardMessage[] = [];
  private seq = 0;
  maxMessageChars = 10_000;
  onReplyDelayMs?: (threadId: string, text: string) => Promise<void> | void;
  onReplyError?: (threadId: string, text: string) => void;
  afterReplyCommit?: (msg: BoardMessage) => Promise<void> | void;
  onReadError?: (target?: string) => void;

  seed(msg: Omit<BoardMessage, "id" | "createdAt"> & { id?: string; createdAt?: string }): BoardMessage {
    this.seq += 1;
    const full: BoardMessage = {
      id: msg.id ?? `msg_${this.seq}`,
      channel: msg.channel,
      threadId: msg.threadId,
      parentId: msg.parentId,
      text: msg.text,
      createdAt: msg.createdAt ?? new Date(Date.now() + this.seq * 10).toISOString(),
      by: msg.by,
      labels: msg.labels ?? {},
    };
    this.messages.push(full);
    return full;
  }

  getThreadReplies(threadId: string): BoardMessage[] {
    return this.messages.filter((m) => m.id !== threadId && (m.threadId === threadId || m.parentId === threadId));
  }

  getChannelRoots(channel: string): BoardMessage[] {
    return this.messages.filter((m) => m.channel === channel && !m.threadId && !m.parentId);
  }

  createRunner(): CommandRunner {
    return async (_cmd, args) => {
      if (args[0] !== "board") {
        return { stdout: "{}", stderr: "" };
      }
      const sub = args[1];

      if (sub === "post") {
        const channel = args[2]!;
        const text = args[3]!;
        if (text.length > this.maxMessageChars) {
          throw new Error("A message's text is at most 10,000 characters.");
        }
        let asProfile: string | undefined;
        const labels: Record<string, string> = {};
        for (let i = 4; i < args.length; i++) {
          if (args[i] === "--as" && args[i + 1]) {
            asProfile = args[++i];
          } else if (args[i] === "--label" && args[i + 1]) {
            const pair = args[++i]!;
            const eq = pair.indexOf("=");
            if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        }
        const created = this.seed({
          channel,
          text,
          labels,
          by: asProfile ? { profile: asProfile } : { handle: "meir" },
        });
        return { stdout: JSON.stringify({ message: created }), stderr: "" };
      }

      if (sub === "reply") {
        const threadId = args[2]!;
        const text = args[3]!;
        if (text.length > this.maxMessageChars) {
          throw new Error("A message's text is at most 10,000 characters.");
        }
        if (this.onReplyError) {
          this.onReplyError(threadId, text);
        }
        let asProfile: string | undefined;
        const labels: Record<string, string> = {};
        for (let i = 4; i < args.length; i++) {
          if (args[i] === "--as" && args[i + 1]) {
            asProfile = args[++i];
          } else if (args[i] === "--label" && args[i + 1]) {
            const pair = args[++i]!;
            const eq = pair.indexOf("=");
            if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        }
        if (this.onReplyDelayMs) {
          await this.onReplyDelayMs(threadId, text);
        }
        const root = this.messages.find((m) => m.id === threadId);
        const created = this.seed({
          channel: root?.channel ?? "general",
          threadId,
          parentId: threadId,
          text,
          labels,
          by: asProfile ? { profile: asProfile } : { handle: "meir" },
        });
        if (this.afterReplyCommit) {
          await this.afterReplyCommit(created);
        }
        return { stdout: JSON.stringify({ message: created }), stderr: "" };
      }

      if (sub === "read") {
        const target = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
        if (this.onReadError) {
          this.onReadError(target);
        }
        const afterIdx = args.indexOf("--after");
        const afterId = afterIdx >= 0 ? args[afterIdx + 1] : undefined;

        let list = [...this.messages];
        if (target) {
          const isThread = this.messages.some((m) => m.id === target);
          if (isThread) {
            const root = this.messages.find((m) => m.id === target)!;
            const replies = this.getThreadReplies(target);
            return { stdout: JSON.stringify({ message: root, replies }), stderr: "" };
          }
          list = list.filter((m) => m.channel === target);
        }
        if (afterId) {
          const idx = list.findIndex((m) => m.id === afterId);
          if (idx >= 0) list = list.slice(idx + 1);
        }
        const cursor = this.messages.at(-1)?.id;
        return { stdout: JSON.stringify({ messages: list, cursor }), stderr: "" };
      }

      return { stdout: "{}", stderr: "" };
    };
  }

  createRouter(): BoardRouter {
    return new BoardRouter({
      boardConfig: { scope: "test-scope", name: "test-board" },
      runner: this.createRunner(),
      useDirectHttp: false,
    });
  }
}

function createTestDaemon(options: {
  hq2Home: string;
  spawnProcess: SpawnProcessFn;
  boardRouter?: BoardRouter;
}) {
  const daemon = new Hq2Daemon({
    hq2Home: options.hq2Home,
    registry: new HarnessRegistry(options.hq2Home),
    tmux: makeFakeTmux(),
    boardRouter: options.boardRouter ?? new BoardRouter({ boardConfig: {} }),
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

describe("A32 Part 1 — Helpers as a team resource (Acceptance Tests 1–6)", () => {
  it("AT1: Takeover + restart — Neon starts helper, pass 1 finishes, Neon stops, Astra sends pass 2, daemon restarts mid-pass, pass finishes with zero duplicates across re-polls", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at1-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    const sp1 = createFakeClaudeSpawner();
    const d1 = createTestDaemon({
      hq2Home,
      spawnProcess: sp1.spawnProcess,
      boardRouter: board.createRouter(),
    });
    await d1.start({ listenSocket: false });

    const { team, sessions } = await d1.createTeam({
      name: "hq2-improve",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const neon = sessions.find((s) => s.name === "neon")!;
    const astra = sessions.find((s) => s.name === "astra")!;
    const expectedHelperChannel = helperChannelForTeam(team);
    expect(expectedHelperChannel).toBe("hq/hq2-improve-helpers");

    // Seed an issue thread in team channel & seed Board poller cursor
    const issueRoot = board.seed({
      channel: team.boardChannel,
      text: "Implement team helpers",
      by: { handle: "meir" },
    });
    await d1.pollBoardOnce();

    // Neon spawns helper while active in issueRoot
    neon.status = "working";
    neon.activeBoardThreadId = issueRoot.id;
    neon.activeBoardThreadIds = [issueRoot.id];
    neon.activeBoardChannel = team.boardChannel;
    const w = await d1.spawnWork({ callerSessionId: neon.id, brief: "Implement Part 1 daemon changes" });
    expect(w.teamId).toBe(team.id);
    expect(w.helperChannel).toBe("hq/hq2-improve-helpers");
    expect(w.helperThreadId).toBeTruthy();
    expect(w.activeRequesterName).toBe("neon");
    expect(w.activePassSeq).toBe(1);

    // Helper root landed in companion `-helpers` channel, NOT in team.boardChannel
    const helperRoots = board.getChannelRoots("hq/hq2-improve-helpers");
    expect(helperRoots).toHaveLength(1);
    expect(helperRoots[0]!.id).toBe(w.helperThreadId);
    expect(helperRoots[0]!.labels).toMatchObject({
      work: w.workId,
      kind: "helper",
      status: "active",
      issue: issueRoot.id,
    });
    expect(board.getChannelRoots(team.boardChannel)).toHaveLength(1); // only issueRoot!

    await waitFor(() => sp1.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const wProc1 = sp1.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
    wProc1.emitStdout({ type: "system", subtype: "init", session_id: "claude-helper-at1" });
    wProc1.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Pass 1 completed cleanly." }] },
    });
    wProc1.emitStdout({ type: "result", subtype: "success", is_error: false });

    // Pass 1 delivers to Neon, posts report in helperThreadId, and posts 1-line note in issueThreadId
    await waitFor(() => d1.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state === "review");
    await waitFor(() =>
      sp1.spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === neon.id &&
          s.proc.writtenLines.some((l) => l.includes("Pass 1 completed cleanly.")),
      ),
    );
    expect(
      board.getThreadReplies(w.helperThreadId!).filter((m) => m.text.includes("Pass 1 completed cleanly.")),
    ).toHaveLength(1);
    expect(
      board
        .getThreadReplies(issueRoot.id)
        .filter((m) => m.text.includes(`helper ${w.workId} finished pass 1`) && m.text.includes(w.helperThreadId!)),
    ).toHaveLength(1);

    // Neon goes offline/stopped
    await d1.stopSession(neon.id);
    expect(d1.getSnapshot().sessions.find((s) => s.id === neon.id)?.desiredState).toBe("stopped");

    // Astra takes over and sends Pass 2!
    const send2 = await d1.sendToWork({
      callerSessionId: astra.id,
      workId: w.workId,
      message: "Add edge-case tests for restart dedupe",
    });
    expect(send2.state).toBe("running");

    // Mark harnessSessionPersisted so restart resumes cleanly
    const internalD1 = d1 as unknown as { state: { sessions: AgentSession[] }; saveState(): void };
    const workState1 = internalD1.state.sessions.find((s) => s.id === w.sessionId)!;
    workState1.harnessSessionPersisted = true;
    internalD1.saveState();

    // Simulate daemon restart mid-pass (reload persisted state.json into fresh Hq2Daemon!)
    await d1.shutdown();

    const sp2 = createFakeClaudeSpawner();
    const d2 = createTestDaemon({
      hq2Home,
      spawnProcess: sp2.spawnProcess,
      boardRouter: board.createRouter(),
    });
    await d2.start({ listenSocket: false });

    // On boot after mid-pass crash:
    // - Still one helper, one worktree
    const workSessionsAfterRestart = d2.getSnapshot().sessions.filter((s) => s.kind === "work");
    expect(workSessionsAfterRestart).toHaveLength(1);
    expect(workSessionsAfterRestart[0]!.work?.worktreePath).toBe(w.worktreePath);
    expect(workSessionsAfterRestart[0]!.work?.state).toBe("interrupted");
    // - Interruption notice went to Astra (pass 2's requester), NOT Neon!
    await waitFor(() =>
      sp2.spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === astra.id &&
          s.proc.writtenLines.some((l) => l.includes(`Work interrupted: ${w.workId}`)),
      ),
    );
    expect(sp2.spawned.some((s) => s.env.HQ2_SESSION_ID === neon.id)).toBe(false);

    // Re-polling the Board after restart MUST NOT start a duplicate pass from pass 2's mirrored message!
    const passSeqBeforeRepoll = workSessionsAfterRestart[0]!.work!.passSeq;
    await d2.pollBoardOnce();
    await d2.pollBoardOnce();
    expect(d2.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(passSeqBeforeRepoll);
    expect(sp2.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId)).toBe(false);

    // Astra resumes in the same helper & worktree via Board mention in helperThreadId!
    const boardResumeMsg = board.seed({
      channel: "hq/hq2-improve-helpers",
      threadId: w.helperThreadId!,
      parentId: w.helperThreadId!,
      text: `@hq2/${w.workId} Continue and finish the edge-case tests`,
      by: { profile: astra.boardProfile },
    });
    await d2.pollBoardOnce();

    await waitFor(() => sp2.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const wRec2 = sp2.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!;
    expect(wRec2.cwd).toBe(w.worktreePath);
    const resumedPassSeq = d2.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!.passSeq;
    expect(resumedPassSeq).toBe(3);

    // Replaying the exact same Board message MUST NOT start another pass!
    await d2.handleHelperThreadMessages([boardResumeMsg]);
    expect(d2.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!.passSeq).toBe(3);

    // Complete Astra's interrupted-notice turn so Astra is idle and ready to receive the pass result
    const astraProc2 = sp2.spawned.find((s) => s.env.HQ2_SESSION_ID === astra.id)!.proc;
    astraProc2.emitStdout({ type: "result", subtype: "success", is_error: false });

    // Complete Astra's pass!
    wRec2.proc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Astra pass finished with all edge-case tests green." }] },
    });
    wRec2.proc.emitStdout({ type: "result", subtype: "success", is_error: false });

    await waitFor(() => d2.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state === "review");
    await waitFor(() =>
      astraProc2.writtenLines.some((l) => l.includes("Astra pass finished with all edge-case tests green.")),
    );

    // Assert: one helper, one worktree, exactly 1 result to Astra, 1 result in helperThreadId, 1 note in issueThreadId
    expect(d2.getSnapshot().sessions.filter((s) => s.kind === "work")).toHaveLength(1);
    expect(
      astraProc2.writtenLines.filter((l) => l.includes("Astra pass finished with all edge-case tests green.")),
    ).toHaveLength(1);
    expect(
      board
        .getThreadReplies(w.helperThreadId!)
        .filter((m) => m.text.includes("Astra pass finished with all edge-case tests green.")),
    ).toHaveLength(1);
    expect(
      board
        .getThreadReplies(issueRoot.id)
        .filter((m) => m.text.includes(`helper ${w.workId} finished pass 3`)),
    ).toHaveLength(1);

    // Simulate another daemon restart & re-poll -> ZERO duplicate deliveries or Board posts!
    await d2.shutdown();
    const sp3 = createFakeClaudeSpawner();
    const d3 = createTestDaemon({
      hq2Home,
      spawnProcess: sp3.spawnProcess,
      boardRouter: board.createRouter(),
    });
    await d3.start({ listenSocket: false });
    await d3.handleHelperThreadMessages([boardResumeMsg]);
    await d3.pollBoardOnce();
    expect(
      board
        .getThreadReplies(w.helperThreadId!)
        .filter((m) => m.text.includes("Astra pass finished with all edge-case tests green.")),
    ).toHaveLength(1);
    expect(
      board
        .getThreadReplies(issueRoot.id)
        .filter((m) => m.text.includes(`helper ${w.workId} finished pass 3`)),
    ).toHaveLength(1);
    expect(
      sp3.spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === astra.id &&
          s.proc.writtenLines.some((l) => l.includes("Astra pass finished with all edge-case tests green.")),
      ),
    ).toBe(false);
  });

  it("AT2: Back-to-back passes from different teammates deliver each result strictly to its own requester (even when pass 1 delivery overlaps pass 2 start)", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at2-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    // Create a controllable gate to delay pass 1's Board reply while pass 2 starts!
    let releasePass1BoardPost!: () => void;
    let pass1BoardPostEntered!: () => void;
    const pass1BoardGate = new Promise<void>((r) => {
      releasePass1BoardPost = r;
    });
    const pass1BoardStarted = new Promise<void>((r) => {
      pass1BoardPostEntered = r;
    });
    let delayedOnce = false;
    board.onReplyDelayMs = async (_threadId, text) => {
      if (!delayedOnce && text.includes("Pass 1 summary for Neon")) {
        delayedOnce = true;
        pass1BoardPostEntered();
        await pass1BoardGate;
      }
    };

    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({
      hq2Home,
      spawnProcess,
      boardRouter: board.createRouter(),
    });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "overlap-team",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const neon = sessions.find((s) => s.name === "neon")!;
    const astra = sessions.find((s) => s.name === "astra")!;
    const issueRoot = board.seed({
      channel: team.boardChannel,
      text: "Back-to-back passes issue",
      by: { handle: "meir" },
    });

    neon.status = "working";
    neon.activeBoardThreadId = issueRoot.id;
    neon.activeBoardThreadIds = [issueRoot.id];
    const w = await daemon.spawnWork({ callerSessionId: neon.id, brief: "First pass work" });

    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const wProc = spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;

    // Pass 1 completes -> enters delayed Board post while state is already `review`!
    wProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Pass 1 summary for Neon" }] },
    });
    wProc.emitStdout({ type: "result", subtype: "success", is_error: false });

    await pass1BoardStarted;
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state).toBe("review");

    // While pass 1 delivery is STILL IN FLIGHT, Astra starts pass 2!
    const send2 = await daemon.sendToWork({
      callerSessionId: astra.id,
      workId: w.workId,
      message: "Second pass work for Astra",
    });
    expect(send2.state).toBe("running");
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(2);

    // Release pass 1 delivery now (pass 2 is already active with passSeq = 2!)
    releasePass1BoardPost();

    // Pass 1 result MUST still go to Neon (NOT Astra!), and helper must stay running pass 2!
    await waitFor(() =>
      spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === neon.id &&
          s.proc.writtenLines.some((l) => l.includes("Pass 1 summary for Neon")),
      ),
    );
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state).toBe("running");

    // Now finish pass 2 -> must go strictly to Astra (NOT Neon!)
    wProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Pass 2 summary for Astra" }] },
    });
    wProc.emitStdout({ type: "result", subtype: "success", is_error: false });

    await waitFor(() =>
      spawned.some(
        (s) =>
          s.env.HQ2_SESSION_ID === astra.id &&
          s.proc.writtenLines.some((l) => l.includes("Pass 2 summary for Astra")),
      ),
    );
    await waitFor(() => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state === "review");

    const neonLines = spawned
      .filter((s) => s.env.HQ2_SESSION_ID === neon.id)
      .flatMap((s) => s.proc.writtenLines);
    const astraLines = spawned
      .filter((s) => s.env.HQ2_SESSION_ID === astra.id)
      .flatMap((s) => s.proc.writtenLines);

    expect(neonLines.filter((l) => l.includes("Pass 1 summary for Neon"))).toHaveLength(1);
    expect(neonLines.some((l) => l.includes("Pass 2 summary for Astra"))).toBe(false);
    expect(astraLines.filter((l) => l.includes("Pass 2 summary for Astra"))).toHaveLength(1);
    expect(astraLines.some((l) => l.includes("Pass 1 summary for Neon"))).toBe(false);

    expect(board.getThreadReplies(issueRoot.id).filter((m) => m.text.includes("finished pass 1"))).toHaveLength(1);
    expect(board.getThreadReplies(issueRoot.id).filter((m) => m.text.includes("finished pass 2"))).toHaveLength(1);
  });

  it("AT3: One pass at a time — running pass refuses work.send from teammate B AND Board reply posts exact refusal without starting a pass", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at3-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({
      hq2Home,
      spawnProcess,
      boardRouter: board.createRouter(),
    });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "guard-team",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const neon = sessions.find((s) => s.name === "neon")!;
    const astra = sessions.find((s) => s.name === "astra")!;
    const issueRoot = board.seed({
      channel: team.boardChannel,
      text: "Issue for guard test",
      by: { handle: "meir" },
    });

    neon.status = "working";
    neon.activeBoardThreadId = issueRoot.id;
    neon.activeBoardThreadIds = [issueRoot.id];
    const w = await daemon.spawnWork({ callerSessionId: neon.id, brief: "Neon's long pass" });
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const wProc = spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
    const writtenBefore = wProc.writtenLines.length;

    // 1. Astra tries `work.send` while Neon's pass 1 is running -> REFUSED with clear error naming neon & issue!
    await expect(
      daemon.sendToWork({
        callerSessionId: astra.id,
        workId: w.workId,
        message: "Do something else right now",
      }),
    ).rejects.toThrow(
      new RegExp(`Helper ${w.workId} is currently running pass 1 for neon \\(thread ${issueRoot.id}\\)`, "i"),
    );
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(1);
    expect(wProc.writtenLines.length).toBe(writtenBefore);

    // 2. Astra posts a reply in `helperThreadId` while Neon's pass 1 is running ->
    //    posts `"Seen in thread · not started, neon's pass is running."`, starts NOTHING, passSeq stays 1!
    const astraReply = await daemon.replyBoardThread(
      w.helperThreadId!,
      `@hq2/${w.workId} Can you also refactor foo.ts?`,
      { asProfile: astra.boardProfile },
    );
    expect(astraReply).toBeTruthy();

    const refusalReplies = board
      .getThreadReplies(w.helperThreadId!)
      .filter((m) => m.text.includes("Seen in thread · not started, neon's pass is running"));
    expect(refusalReplies).toHaveLength(1);
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(1);
    expect(wProc.writtenLines.length).toBe(writtenBefore);

    // Replaying the same message ID MUST NOT spam a second refusal reply!
    await daemon.handleHelperThreadMessages([astraReply!]);
    expect(
      board
        .getThreadReplies(w.helperThreadId!)
        .filter((m) => m.text.includes("Seen in thread · not started, neon's pass is running")),
    ).toHaveLength(1);

    // 3. Astra CAN stop the helper (`work.stop`) -> moves to `interrupted`, then Astra can start pass 2!
    const stopped = await daemon.stopWork({ callerSessionId: astra.id, workId: w.workId });
    expect(stopped.state).toBe("interrupted");
    const send2 = await daemon.sendToWork({
      callerSessionId: astra.id,
      workId: w.workId,
      message: "Take over after stop",
    });
    expect(send2.state).toBe("running");
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(2);
    expect(
      daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.activePass?.requesterSessionId,
    ).toBe(astra.id);
  });

  it("AT4: Concurrent first use lands in one shared companion `-helpers` channel with distinct threads, and enforces atomic per-team cap of 10 across teammates", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at4-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    const { spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({
      hq2Home,
      spawnProcess,
      boardRouter: board.createRouter(),
    });
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "concurrent-team",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const neon = sessions.find((s) => s.name === "neon")!;
    const astra = sessions.find((s) => s.name === "astra")!;
    const expectedChannel = `${team.boardChannel}-helpers`;

    // All 10 helpers spawned concurrently on the team's very first use while external git
    // operations run concurrently in the same repo (serialized via per-repo worktree lock).
    const concurrentGitNoise = (async () => {
      for (let i = 0; i < 4; i++) {
        await execFileAsync("git", ["status", "--porcelain"], { cwd: repoDir }).catch(() => {});
        await execFileAsync("git", ["pack-refs", "--all"], { cwd: repoDir }).catch(() => {});
      }
    })();

    const spawned10 = await Promise.all([
      ...Array.from({ length: 10 }, (_, idx) =>
        daemon.spawnWork({
          callerSessionId: idx % 2 === 0 ? neon.id : astra.id,
          brief: `Concurrent pool helper ${idx + 1}`,
        }),
      ),
    ]);
    await concurrentGitNoise;

    expect(spawned10).toHaveLength(10);
    for (const w of spawned10) {
      expect(w.helperChannel).toBe(expectedChannel);
      expect(w.helperThreadId).toBeTruthy();
      expect(existsSync(w.worktreePath)).toBe(true);
    }
    expect(new Set(spawned10.map((w) => w.helperThreadId)).size).toBe(10);
    expect(new Set(spawned10.map((w) => w.worktreePath)).size).toBe(10);

    // Zero helper threads leaked into team.boardChannel; all 10 landed in expectedChannel
    expect(board.getChannelRoots(team.boardChannel)).toHaveLength(0);
    expect(board.getChannelRoots(expectedChannel)).toHaveLength(10);
    expect(await daemon.listWorks({ callerSessionId: neon.id })).toHaveLength(10);
    expect(await daemon.listWorks({ callerSessionId: astra.id })).toHaveLength(10);

    // 11th spawn by EITHER teammate is rejected with team limit error!
    await expect(
      daemon.spawnWork({ callerSessionId: astra.id, brief: "11th helper must fail" }),
    ).rejects.toThrow(/Team helper limit reached \(10 per team\)/);
    await expect(
      daemon.spawnWork({ callerSessionId: neon.id, brief: "11th helper by neon must fail" }),
    ).rejects.toThrow(/Team helper limit reached \(10 per team\)/);

    // Offline Board fallback: separate daemon with unconfigured Board creates a local helper thread cleanly
    const offlineHome = mkdtempSync(join(tmpdir(), "hq2-a32-offline-"));
    cleanups.push(() => rmSync(offlineHome, { recursive: true, force: true }));
    const offlineDaemon = createTestDaemon({ hq2Home: offlineHome, spawnProcess });
    await offlineDaemon.start({ listenSocket: false });
    const offlineTeam = await offlineDaemon.createTeam({
      name: "offline-team",
      cwd: repoDir,
      ephemeralMaxPerTeam: 2,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const offNeon = offlineTeam.sessions[0]!;
    const offAstra = offlineTeam.sessions[1]!;
    // 3 concurrent spawns with cap=2 -> exactly 2 succeed and 1 rejects atomically!
    const settled = await Promise.allSettled([
      offlineDaemon.spawnWork({ callerSessionId: offNeon.id, brief: "Offline 1" }),
      offlineDaemon.spawnWork({ callerSessionId: offAstra.id, brief: "Offline 2" }),
      offlineDaemon.spawnWork({ callerSessionId: offNeon.id, brief: "Offline 3" }),
    ]);
    const fulfilled = settled.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<Hq2Daemon["spawnWork"]>>> => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0]!.value.helperChannel).toBe("hq/offline-team-helpers");
    expect(fulfilled[0]!.value.helperThreadId?.startsWith("local_")).toBe(true);
    expect(fulfilled[1]!.value.helperThreadId?.startsWith("local_")).toBe(true);
    expect(fulfilled[0]!.value.helperThreadId).not.toBe(fulfilled[1]!.value.helperThreadId);
  });

  it("AT5: Cross-teammate cleanup, peek, teammate removal survival, teleport survival, cross-team rejection, and @all exclusion", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at5-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({
      hq2Home,
      spawnProcess,
      boardRouter: board.createRouter(),
    });
    await daemon.start({ listenSocket: false });

    const teamA = await daemon.createTeam({
      name: "alpha",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude" },
        { name: "astra", harness: "claude" },
      ],
    });
    const teamB = await daemon.createTeam({
      name: "beta",
      cwd: repoDir,
      slots: [{ name: "fable", harness: "claude" }],
    });
    const solo = await daemon.createSession({
      name: "solo",
      harness: "claude",
      cwd: repoDir,
    });

    const neon = teamA.sessions.find((s) => s.name === "neon")!;
    const astra = teamA.sessions.find((s) => s.name === "astra")!;
    const fable = teamB.sessions.find((s) => s.name === "fable")!;

    // Neon spawns team helper w1
    const w1 = await daemon.spawnWork({ callerSessionId: neon.id, brief: "Alpha team helper" });
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w1.sessionId));
    const w1Proc = spawned.find((s) => s.env.HQ2_SESSION_ID === w1.sessionId)!.proc;
    w1Proc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Working on alpha helper output" }] },
    });

    // Visibility & auth checks: Astra sees w1; Fable (Team B) and Solo do NOT!
    expect((await daemon.listWorks({ callerSessionId: astra.id })).map((x) => x.workId)).toEqual([w1.workId]);
    expect(await daemon.listWorks({ callerSessionId: fable.id })).toEqual([]);
    expect(await daemon.listWorks({ callerSessionId: solo.id })).toEqual([]);

    // Same-team teammate Astra and human CLI can peek without interrupting; cross-team Fable is rejected!
    await waitFor(async () => {
      const out = await daemon.captureSessionPane(w1.workId, 40, astra.id);
      return out.includes("Working on alpha helper output");
    });
    const humanPeek = await daemon.captureSessionPane(w1.workId, 40);
    expect(humanPeek).toContain("Working on alpha helper output");
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w1.sessionId)?.work?.state).toBe("running");

    await expect(daemon.captureSessionPane(w1.workId, 40, fable.id)).rejects.toThrow(/only persistent teammates/i);
    await expect(
      daemon.sendToWork({ callerSessionId: fable.id, workId: w1.workId, message: "intrude" }),
    ).rejects.toThrow(/only persistent teammates/i);
    await expect(daemon.stopWork({ callerSessionId: fable.id, workId: w1.workId })).rejects.toThrow(
      /only persistent teammates/i,
    );
    await expect(daemon.completeWork({ callerSessionId: fable.id, workId: w1.workId })).rejects.toThrow(
      /only persistent teammates/i,
    );
    await expect(daemon.completeWork({ callerSessionId: solo.id, workId: w1.workId })).rejects.toThrow(
      /only persistent teammates/i,
    );

    // `@all` in main team channel AND in companion `-helpers` channel NEVER wakes `kind === "work"`!
    const snapBefore = daemon.getSnapshot();
    const wakeMain = daemon.boardRouter.evaluateWakeups(
      [
        {
          id: "m-all-main",
          channel: teamA.team.boardChannel,
          text: "@all sync up",
          createdAt: new Date().toISOString(),
          by: { handle: "meir" },
        },
      ],
      snapBefore.sessions,
      snapBefore.teams,
    );
    expect(wakeMain.some((d) => d.sessionId === w1.sessionId)).toBe(false);
    const wakeHelpers = daemon.boardRouter.evaluateWakeups(
      [
        {
          id: "m-all-helpers",
          channel: w1.helperChannel!,
          text: "@all sync up",
          createdAt: new Date().toISOString(),
          by: { handle: "meir" },
        },
      ],
      snapBefore.sessions,
      snapBefore.teams,
    );
    expect(wakeHelpers.some((d) => d.sessionId === w1.sessionId)).toBe(false);

    // Teleport independence: exporting a persistent teammate in Team A MUST NOT fail due to team helper w1!
    // (Verify the active-helper guard does not trip for `neon` even though neon spawned team helper w1.)
    await expect(
      daemon.teleportCoordinator.handleTeleportExport({
        sessionId: neon.id,
        moveId: "move-team-test",
        targetHost: "remote",
        targetHome: "/tmp/remote-home",
        targetCwd: repoDir,
        fromGeneration: 0,
        nextGeneration: 1,
        gitMode: "none",
        interruptIfBusy: true,
        syncMemory: false,
        allowContextHandoffFallback: true,
        forceDetach: true,
      }),
    ).resolves.toMatchObject({ session: expect.objectContaining({ id: neon.id }) });
    // Abort that test move fence so we can remove neon cleanly
    await daemon.teleportCoordinator.handleTeleportFinalize({
      sessionId: neon.id,
      moveId: "move-team-test",
      action: "abort",
      expectedGeneration: 1,
      reason: "test cleanup",
    });

    // Removing Neon from Team A MUST NOT kill/stop/orphan active team helper w1!
    await daemon.removeSession(neon.id);
    const w1AfterNeonRemoved = daemon.getSnapshot().sessions.find((s) => s.id === w1.sessionId);
    expect(w1AfterNeonRemoved).toBeTruthy();
    expect(w1AfterNeonRemoved?.teamId).toBe(teamA.team.id);
    expect(w1AfterNeonRemoved?.work?.state).toBe("running");

    // Helper finishes cleanly after its spawner Neon was removed -> persists result & posts in helperThreadId without crashing!
    w1Proc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(() => daemon.getSnapshot().sessions.find((s) => s.id === w1.sessionId)?.work?.state === "review");
    await waitFor(() =>
      board
        .getThreadReplies(w1.helperThreadId!)
        .some((m) => m.text.includes("Working on alpha helper output")),
    );
    expect(
      daemon.getSnapshot().sessions.find((s) => s.id === w1.sessionId)?.work?.lastResultSummary,
    ).toContain("Working on alpha helper output");

    // Make a commit in w1's worktree and merge it into main; then Astra calls `work.done` -> succeeds & removes worktree!
    writeFileSync(join(w1.worktreePath, "alpha-done.txt"), "done\n", "utf8");
    execFileSync("git", ["add", "alpha-done.txt"], { cwd: w1.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "alpha done"], { cwd: w1.worktreePath, stdio: "ignore" });
    execFileSync("git", ["merge", "--ff-only", w1.branch], { cwd: repoDir, stdio: "ignore" });

    const doneRes = await daemon.completeWork({ callerSessionId: astra.id, workId: w1.workId });
    expect(doneRes.removedWorktree).toBe(true);
    expect(existsSync(w1.worktreePath)).toBe(false);
    expect(
      board
        .getThreadReplies(w1.helperThreadId!)
        .some((m) => m.text.includes(`Helper ${w1.workId} closed by astra`) && m.text.includes("worktree removed")),
    ).toBe(true);
  });

  it("AT6: Approvals isolation — human typing 'yes' or 'approve' in helperThreadId NEVER resolves a pending tool permission; only Activity respondInteraction approves it", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-at6-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
    const board = new InMemoryBoard();

    const { spawned, spawnProcess } = createFakeClaudeSpawner();
    const daemon = createTestDaemon({
      hq2Home,
      spawnProcess,
      boardRouter: board.createRouter(),
    });
    await daemon.start({ listenSocket: false });

    const { sessions } = await daemon.createTeam({
      name: "approval-team",
      cwd: repoDir,
      slots: [
        { name: "neon", harness: "claude", settings: { permissions: "auto" } },
        { name: "astra", harness: "claude", settings: { permissions: "auto" } },
      ],
    });
    const neon = sessions.find((s) => s.name === "neon")!;
    const astra = sessions.find((s) => s.name === "astra")!;

    const w = await daemon.spawnWork({ callerSessionId: neon.id, brief: "Run tests needing tool approval" });
    await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
    const wProc = spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;

    // Seed Astra as a prior participant in helperThreadId to prove human replies there NEVER wake Astra either!
    daemon.boardRouter.seedThreadParticipation(w.helperThreadId!, astra.boardProfile!);

    // Helper raises a pending tool permission (`can_use_tool`)
    wProc.emitStdout({
      type: "control_request",
      request_id: "req-perm-at6",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /tmp/demo" } },
    });
    await waitFor(() => daemon.protocolManager.getPendingInteraction(w.sessionId)?.id === "req-perm-at6");
    expect(daemon.protocolManager.getPendingInteraction(w.sessionId)?.kind).toBe("permission");

    // Human posts "yes", "approve", and "allow" in helperThreadId via replyBoardThread AND via Board poll!
    await daemon.replyBoardThread(w.helperThreadId!, "yes");
    await daemon.replyBoardThread(w.helperThreadId!, "approve");
    const polledAllow = board.seed({
      channel: w.helperChannel!,
      threadId: w.helperThreadId!,
      parentId: w.helperThreadId!,
      text: "allow",
      by: { handle: "meir" },
    });
    await daemon.handleHelperThreadMessages([polledAllow]);

    // CRITICAL INVARIANT: Tool permission MUST stay pending and unapproved!
    expect(daemon.protocolManager.getPendingInteraction(w.sessionId)?.id).toBe("req-perm-at6");
    expect(daemon.protocolManager.hasPendingPermission(w.sessionId)).toBe(true);
    expect(wProc.writtenLines.some((l) => l.includes("req-perm-at6"))).toBe(false);
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(1);
    // Persistent teammate Astra was NOT woken by human replies in helperThreadId
    expect(spawned.some((s) => s.env.HQ2_SESSION_ID === astra.id)).toBe(false);

    // ONLY resolving via Activity (`respondSessionInteraction`) approves the tool permission!
    const approved = await daemon.respondSessionInteraction({
      sessionId: w.sessionId,
      interactionId: "req-perm-at6",
      decision: "allow",
    });
    expect(approved.ok).toBe(true);
    expect(daemon.protocolManager.getPendingInteraction(w.sessionId)).toBeNull();
    expect(wProc.writtenLines.some((l) => l.includes("req-perm-at6") && l.includes("allow"))).toBe(true);

    // Sibling check: when the helper raises an ordinary `kind: "question"` (AskUserQuestion),
    // a human reply in `helperThreadId` DOES resolve it cleanly and records its `boardMessageId`
    // so re-polling / replay never re-submits it!
    wProc.emitStdout({
      type: "control_request",
      request_id: "req-q-at6",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              header: "Output format",
              question: "Should the summary use JSON or Markdown?",
              options: [
                { label: "Markdown", description: "Human-readable markdown" },
                { label: "JSON", description: "Machine-readable JSON" },
              ],
            },
          ],
        },
      },
    });
    await waitFor(() => daemon.protocolManager.getPendingInteraction(w.sessionId)?.id === "req-q-at6");
    expect(daemon.protocolManager.getPendingInteraction(w.sessionId)?.kind).toBe("question");

    const qReply = await daemon.replyBoardThread(w.helperThreadId!, "Markdown");
    expect(qReply?.id).toBeTruthy();
    expect(daemon.protocolManager.getPendingInteraction(w.sessionId)).toBeNull();
    const qResponses = wProc.writtenLines.filter((l) => l.includes("req-q-at6") && l.includes("Markdown"));
    expect(qResponses).toHaveLength(1);
    expect(
      daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.acceptedBoardMessageIds,
    ).toContain(qReply!.id);

    // Replaying the exact same question-reply Board message MUST NOT re-submit or start a new pass!
    const writtenCountAfterQ = wProc.writtenLines.length;
    await daemon.handleHelperThreadMessages([qReply!]);
    expect(wProc.writtenLines.length).toBe(writtenCountAfterQ);
    expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(1);

    // Finish pass 1, then verify a human reply in helperThreadId starts pass 2 directly on the helper!
    wProc.emitStdout({
      type: "assistant",
      message: { content: [{ type: "text", text: "Pass 1 after approval done." }] },
    });
    wProc.emitStdout({ type: "result", subtype: "success", is_error: false });
    await waitFor(() => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state === "review");

    await daemon.replyBoardThread(w.helperThreadId!, "Please also add a README note.");
    await waitFor(() => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq === 2);
    const snapAfterHumanPass = daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId);
    expect(snapAfterHumanPass?.work?.state).toBe("running");
    expect(snapAfterHumanPass?.work?.activePass?.requesterKind).toBe("human");
    expect(wProc.writtenLines.some((l) => l.includes("Please also add a README note."))).toBe(true);
    // Persistent teammate Astra was STILL NOT woken by human reply in helperThreadId
    expect(spawned.some((s) => s.env.HQ2_SESSION_ID === astra.id)).toBe(false);

    // Verify persisted state.json contains team helper metadata cleanly
    const persisted = JSON.parse(readFileSync(join(hq2Home, "state.json"), "utf8")) as {
      sessions: AgentSession[];
    };
    const savedWork = persisted.sessions.find((s) => s.id === w.sessionId);
    expect(savedWork?.work?.helperChannel).toBe("hq/approval-team-helpers");
    expect(savedWork?.work?.helperThreadId).toBe(w.helperThreadId);
    expect(savedWork?.work?.passes?.[1]?.requesterName).toBe("neon");
    expect(savedWork?.work?.passes?.[2]?.requesterKind).toBe("human");
  });

  it("AT4b: Worktree per-repo queue serializes symlinked paths and retries transient external Git locks with backoff", async () => {
    const repoDir = makeTempGitRepo();
    const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a32-wtlock-"));
    cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

    // 1. Transient external Git lock (.git/index.lock + ref lock) -> retries with backoff and succeeds!
    const indexLockPath = join(repoDir, ".git", "index.lock");
    const refLockDir = join(repoDir, ".git", "refs", "heads", "hq2-work");
    const refLockPath = join(refLockDir, "wlockretry.lock");
    mkdirSync(refLockDir, { recursive: true });
    writeFileSync(indexLockPath, "external-lock\n", "utf8");
    writeFileSync(refLockPath, "external-ref-lock\n", "utf8");

    const releaseTimer = setTimeout(() => {
      try {
        unlinkSync(indexLockPath);
      } catch {
        // ignore
      }
      try {
        unlinkSync(refLockPath);
      } catch {
        // ignore
      }
    }, 120);
    cleanups.push(() => {
      clearTimeout(releaseTimer);
      for (const p of [indexLockPath, refLockPath]) {
        if (existsSync(p)) {
          try {
            unlinkSync(p);
          } catch {
            // ignore
          }
        }
      }
    });

    const startedAt = Date.now();
    const created = await createManagedWorktree({
      repoRoot: repoDir,
      workId: "wlockretry",
      hq2Home,
    });
    const elapsedMs = Date.now() - startedAt;
    expect(created.branch).toBe("hq2-work/wlockretry");
    expect(existsSync(created.worktreePath)).toBe(true);
    // Must have waited through at least one lock retry backoff instead of failing immediately
    expect(elapsedMs).toBeGreaterThanOrEqual(90);

    // 2. Non-lock Git errors fail promptly (never sleeping through 1.55s of lock retries)
    const nonLockStart = Date.now();
    await expect(
      createManagedWorktree({
        repoRoot: repoDir,
        workId: "wlockretry",
        hq2Home,
      }),
    ).rejects.toThrow(/already exists/i);
    expect(Date.now() - nonLockStart).toBeLessThan(500);

    // 3. Per-repo lock serializes across canonical & symlinked repo paths and recovers after errors
    const symlinkRepo = join(hq2Home, "repo-symlink");
    symlinkSync(repoDir, symlinkRepo, "dir");
    const order: string[] = [];
    const p1 = withRepoWorktreeLock(repoDir, async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 60));
      order.push("end-1");
      throw new Error("intentional task 1 error");
    });
    const p2 = withRepoWorktreeLock(symlinkRepo, async () => {
      order.push("start-2");
      order.push("end-2");
      return "ok-2";
    });
    await expect(p1).rejects.toThrow("intentional task 1 error");
    expect(await p2).toBe("ok-2");
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);

    // 4. Clean removal through per-repo queue + lock retry
    const rmRes = await removeManagedWorktree({
      repoRoot: repoDir,
      worktreePath: created.worktreePath,
      branch: created.branch,
      force: true,
      hq2Home,
    });
    expect(rmRes.removed).toBe(true);
    expect(existsSync(created.worktreePath)).toBe(false);
  });

  describe("A36@1 Astra adversarial review regressions", () => {
    async function createReviewFixture() {
      const board = new InMemoryBoard();
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a36-review-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const { spawned, spawnProcess } = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });
      const { team, sessions } = await daemon.createTeam({
        name: "review",
        cwd: repoDir,
        slots: [{ name: "riley", harness: "claude" }],
      });
      const owner = sessions[0]!;
      const issue = board.seed({
        channel: team.boardChannel,
        text: "Issue",
        by: { handle: "operator" },
      });
      owner.activeBoardThreadIds = [issue.id];
      owner.activeBoardThreadId = issue.id;
      owner.status = "working";
      const w = await daemon.spawnWork({ callerSessionId: owner.id, brief: "Review" });
      await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
      const child = spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      const work = () => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      const finish = async (summaryText = "Review complete") => {
        child.emitStdout({
          type: "assistant",
          message: { content: [{ type: "text", text: summaryText }] },
        });
        child.emitStdout({ type: "result", subtype: "success", is_error: false });
        await waitFor(() => Boolean(work().passes?.[1]?.deliveredAt));
      };
      return { daemon, board, owner, w, work, finish, issue, spawned, child };
    }

    it("1. confirmed stop during a slow Board post prevents that pass from reaching the harness, and a later pass can start cleanly", async () => {
      const { daemon, owner, board, w, finish, spawned } = await createReviewFixture();
      await finish();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let postStarted = false;
      const brief = "Review the updated heading";
      board.onReplyDelayMs = (id, text) => {
        if (id === w.helperThreadId && text.includes(brief)) {
          postStarted = true;
          return held;
        }
      };

      const followup = daemon
        .sendToWork({ workId: w.workId, callerSessionId: owner.id, message: brief })
        .catch(() => {});
      await waitFor(() => postStarted);
      try {
        const stopped = await daemon.stopWork({ workId: w.workId, callerSessionId: owner.id });
        expect(stopped.state).toBe("interrupted");
      } finally {
        release();
      }
      await followup;

      const helperInputsAfterStop = spawned
        .filter((s) => s.env.HQ2_SESSION_ID === w.sessionId)
        .flatMap((s) => s.proc.writtenLines);
      expect(helperInputsAfterStop.filter((input) => input.includes(brief))).toHaveLength(0);

      // A later pass can still start with its own instruction
      board.onReplyDelayMs = undefined;
      const nextBrief = "Proceed with the replacement instruction";
      const nextRes = await daemon.sendToWork({
        workId: w.workId,
        callerSessionId: owner.id,
        message: nextBrief,
      });
      expect(nextRes.state).toBe("running");
      const helperInputsAfterNext = spawned
        .filter((s) => s.env.HQ2_SESSION_ID === w.sessionId)
        .flatMap((s) => s.proc.writtenLines);
      expect(helperInputsAfterNext.filter((input) => input.includes(nextBrief))).toHaveLength(1);
      expect(helperInputsAfterNext.filter((input) => input.includes(brief))).toHaveLength(0);
    });

    it("2. keeps the requester's receipt pending when its first delivery fails, then retries cleanly on recovery", async () => {
      const { daemon, owner, work, finish } = await createReviewFixture();
      const manager = daemon.protocolManager as unknown as {
        sendMessage: (session: AgentSession, message: string, ...rest: unknown[]) => Promise<unknown>;
      };
      const originalSend = manager.sendMessage.bind(manager);
      let attempts = 0;
      manager.sendMessage = (session: AgentSession, message: string, ...rest: unknown[]) => {
        if (session.id === owner.id && message.includes("[Work result:")) {
          attempts += 1;
          if (attempts === 1) {
            return Promise.reject(new Error("requester temporarily unavailable"));
          }
        }
        return originalSend(session, message, ...rest);
      };

      const ended = finish().catch(() => {});
      await waitFor(() => attempts === 1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const markedBeforeRetry = Boolean(work().passes?.[1]?.deliveredAt);
      const resultDeliveredBeforeRetry = work().resultDelivered;

      await (daemon as unknown as { flushUndeliveredWorkResultsForOwner(s: AgentSession): Promise<void> })
        .flushUndeliveredWorkResultsForOwner(owner);
      await ended;

      expect({
        markedBeforeRetry,
        resultDeliveredBeforeRetry,
        attempts,
        markedAfterRetry: Boolean(work().passes?.[1]?.deliveredAt),
      }).toEqual({
        markedBeforeRetry: false,
        resultDeliveredBeforeRetry: false,
        attempts: 2,
        markedAfterRetry: true,
      });
    });

    it("3. recovers a missing issue note independently after requester delivery (with zero duplicate requester sends) and preserves original pass snapshot after pass 2 starts", async () => {
      const { daemon, board, owner, w, work, finish, issue, spawned } = await createReviewFixture();
      board.onReplyDelayMs = (id) => {
        if (id === issue.id) throw new Error("offline fixture");
      };
      await finish("Pass 1 original summary");
      expect(work().passes?.[1]?.deliveredAt).toBeTruthy();
      expect(work().passes?.[1]?.resultPostedAt).toBeTruthy();
      expect(work().passes?.[1]?.issueNotePostedAt).toBeUndefined();
      expect(work().passes?.[1]?.resultSummary).toBe("Pass 1 original summary");
      expect(work().passes?.[1]?.issueNoteLine).toContain("finished pass 1");

      const ownerMessagesBeforeRecovery = spawned
        .filter((s) => s.env.HQ2_SESSION_ID === owner.id)
        .flatMap((s) => s.proc.writtenLines)
        .filter((l) => l.includes("Pass 1 original summary")).length;
      expect(ownerMessagesBeforeRecovery).toBe(1);

      // Even if pass 2 starts while pass 1's issue note is still pending, recovery posts pass 1's own note once!
      board.onReplyDelayMs = undefined;
      await daemon.sendToWork({
        workId: w.workId,
        callerSessionId: owner.id,
        message: "Start pass 2 while pass 1 issue note recovers",
      });
      await (daemon as unknown as { flushUndeliveredWorkResultsForOwner(s: AgentSession): Promise<void> })
        .flushUndeliveredWorkResultsForOwner(owner);

      expect(
        board.getThreadReplies(issue.id).filter((m) => m.text.includes("finished pass 1")),
      ).toHaveLength(1);
      expect(work().passes?.[1]?.issueNotePostedAt).toBeTruthy();

      // Zero duplicate requester deliveries and zero duplicate helper-thread posts for pass 1!
      const ownerMessagesAfterRecovery = spawned
        .filter((s) => s.env.HQ2_SESSION_ID === owner.id)
        .flatMap((s) => s.proc.writtenLines)
        .filter((l) => l.includes("Pass 1 original summary")).length;
      expect(ownerMessagesAfterRecovery).toBe(1);
      expect(
        board
          .getThreadReplies(w.helperThreadId!)
          .filter((m) => m.text.includes("Pass 1 original summary")),
      ).toHaveLength(1);
    });

    it("4. a human @all reply in the companion thread leaves an idle helper asleep while ordinary replies still start a pass", async () => {
      const { board, w, daemon, finish, work } = await createReviewFixture();
      await finish();
      const broadcastMsg = board.seed({
        channel: w.helperChannel!,
        threadId: w.helperThreadId!,
        text: "@all status update",
        by: { handle: "operator" },
      });
      await (
        daemon as unknown as {
          processBoardPollResult(res: {
            messages: BoardMessage[];
            candidateMessages?: BoardMessage[];
            wakeups: [];
          }): Promise<void>;
        }
      ).processBoardPollResult({
        messages: [broadcastMsg],
        candidateMessages: [broadcastMsg],
        wakeups: [],
      });
      expect(work().passSeq).toBe(1);
      expect(work().state).toBe("review");

      // Ordinary follow-up reply without `@all` still starts pass 2 cleanly
      const followUpMsg = board.seed({
        channel: w.helperChannel!,
        threadId: w.helperThreadId!,
        text: "Please also add unit test coverage",
        by: { handle: "operator" },
      });
      await (
        daemon as unknown as {
          processBoardPollResult(res: {
            messages: BoardMessage[];
            candidateMessages?: BoardMessage[];
            wakeups: [];
          }): Promise<void>;
        }
      ).processBoardPollResult({
        messages: [followUpMsg],
        candidateMessages: [followUpMsg],
        wakeups: [],
      });
      expect(work().passSeq).toBe(2);
      expect(work().state).toBe("running");
    });

    it("5. A36@2: withRepoWorktreeLock serializes linked worktree checkouts with their primary checkout while allowing independent repos concurrently", async () => {
      const scratch = mkdtempSync(join(tmpdir(), "hq2-a36-linked-checkout-"));
      cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
      const primary = join(scratch, "primary");
      const linked = join(scratch, "linked");
      const independent = join(scratch, "independent");
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      git("init", "-b", "main", primary);
      git(
        "-C",
        primary,
        "-c",
        "user.name=Review",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      git("-C", primary, "worktree", "add", "--detach", linked, "HEAD");
      git("init", independent);

      const commonDir = (dir: string) =>
        realpathSync(git("-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"));
      expect(commonDir(primary)).toBe(commonDir(linked));

      let release!: () => void;
      const latch = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const locked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const order: string[] = [];
      const jobs: Promise<void>[] = [];
      try {
        jobs.push(
          withRepoWorktreeLock(primary, async () => {
            entered();
            await latch;
            order.push("released");
          }),
        );
        await locked;
        jobs.push(
          withRepoWorktreeLock(linked, async () => {
            order.push("linked");
          }),
        );
        await withRepoWorktreeLock(independent, async () => {
          order.push("independent");
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        release();
        await Promise.all(jobs);
        expect(order).toEqual(["independent", "released", "linked"]);
      } finally {
        release();
        await Promise.allSettled(jobs);
      }
    });

    it("6. A36@2: starting two teammates concurrently while missing issue-note recovery is in flight posts exactly one issue note", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a36-recovery-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const { spawned, spawnProcess } = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "recovery-team",
        cwd: repoDir,
        slots: [
          { name: "neon", harness: "claude" },
          { name: "astra", harness: "claude" },
        ],
      });
      const neon = sessions.find((s) => s.name === "neon")!;
      const astra = sessions.find((s) => s.name === "astra")!;
      const issue = board.seed({
        channel: team.boardChannel,
        text: "Issue for concurrent recovery",
        by: { handle: "operator" },
      });

      neon.activeBoardThreadIds = [issue.id];
      neon.activeBoardThreadId = issue.id;
      neon.status = "working";
      const w = await daemon.spawnWork({ callerSessionId: neon.id, brief: "Recover once" });
      await waitFor(() => spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
      const child = spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      const work = () => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;

      // Fail issue-thread note during initial completion while helper thread + requester succeed
      board.onReplyDelayMs = (id) => {
        if (id === issue.id) throw new Error("Board issue endpoint temporarily down");
      };
      child.emitStdout({
        type: "assistant",
        message: { content: [{ type: "text", text: "Pass 1 done" }] },
      });
      child.emitStdout({ type: "result", subtype: "success", is_error: false });
      await waitFor(() => Boolean(work().passes?.[1]?.deliveredAt));
      expect(work().passes?.[1]?.issueNotePostedAt).toBeUndefined();

      // Stop both teammates, restore Board with a slow gate on the issue-thread recovery post,
      // then start BOTH teammates while the first recovery post is still in flight!
      await daemon.stopSession(neon.id);
      await daemon.stopSession(astra.id);

      let releaseRecovery!: () => void;
      const heldRecovery = new Promise<void>((resolve) => {
        releaseRecovery = resolve;
      });
      let issuePostCalls = 0;
      board.onReplyDelayMs = async (id) => {
        if (id === issue.id) {
          issuePostCalls += 1;
          await heldRecovery;
        }
      };

      await daemon.startSession(neon.id);
      await waitFor(() => issuePostCalls === 1);
      await daemon.startSession(astra.id);
      // Give any racing second recovery a chance to fire before releasing
      await new Promise((resolve) => setTimeout(resolve, 40));
      releaseRecovery();

      await waitFor(() => Boolean(work().passes?.[1]?.issueNotePostedAt));
      expect(issuePostCalls).toBe(1);
      expect(
        board.getThreadReplies(issue.id).filter((m) => m.text.includes("finished pass 1")),
      ).toHaveLength(1);
    });

    it("7. A36@3: committed Board replies with lost acks reconcile on daemon restart without duplicating", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a36-lost-ack-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const firstSpawn = createFakeClaudeSpawner();
      const daemon1 = createTestDaemon({
        hq2Home,
        spawnProcess: firstSpawn.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon1.start({ listenSocket: false });

      const { team, sessions } = await daemon1.createTeam({
        name: "lost-ack-team",
        cwd: repoDir,
        slots: [{ name: "neon", harness: "claude" }],
      });
      const neon = sessions.find((s) => s.name === "neon")!;
      const issue = board.seed({
        channel: team.boardChannel,
        text: "Issue with dropped ack",
        by: { handle: "operator" },
      });

      neon.activeBoardThreadIds = [issue.id];
      neon.activeBoardThreadId = issue.id;
      neon.status = "working";

      const w = await daemon1.spawnWork({ callerSessionId: neon.id, brief: "Run pass with lost ack" });
      await waitFor(() => firstSpawn.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
      const child = firstSpawn.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      const work1 = () => daemon1.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;

      // Board stores both replies (helper thread report + issue thread note), then drops connection before ack!
      board.afterReplyCommit = (msg) => {
        if (msg.threadId === w.helperThreadId || msg.threadId === issue.id) {
          throw new Error("connection reset after Board committed reply");
        }
      };

      child.emitStdout({
        type: "assistant",
        message: { content: [{ type: "text", text: "Pass 1 completed despite lost ack." }] },
      });
      child.emitStdout({ type: "result", subtype: "success", is_error: false });
      await waitFor(() => Boolean(work1().passes?.[1]?.deliveredAt));

      expect(work1().passes?.[1]?.resultPostAttemptedAt).toBeTruthy();
      expect(work1().passes?.[1]?.issueNoteAttemptedAt).toBeTruthy();
      expect(work1().passes?.[1]?.resultPostedAt).toBeUndefined();
      expect(work1().passes?.[1]?.issueNotePostedAt).toBeUndefined();
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(1);
      expect(board.getThreadReplies(issue.id)).toHaveLength(1);

      // Restart daemon against the same persisted hq2Home and Board (acks now healthy)
      await daemon1.shutdown();
      board.afterReplyCommit = undefined;

      const secondSpawn = createFakeClaudeSpawner();
      const daemon2 = createTestDaemon({
        hq2Home,
        spawnProcess: secondSpawn.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon2.start({ listenSocket: false });

      const work2 = daemon2.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      expect(work2.passes?.[1]?.resultPostedAt).toBeTruthy();
      expect(work2.passes?.[1]?.issueNotePostedAt).toBeTruthy();
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(1);
      expect(board.getThreadReplies(issue.id)).toHaveLength(1);
    });

    it("8. A36@3: failed authoritative read leaves uncertain Board leg pending without blindly reposting", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a36-uncertain-read-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const firstSpawn = createFakeClaudeSpawner();
      const daemon1 = createTestDaemon({
        hq2Home,
        spawnProcess: firstSpawn.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon1.start({ listenSocket: false });

      const { team, sessions } = await daemon1.createTeam({
        name: "uncertain-read-team",
        cwd: repoDir,
        slots: [{ name: "neon", harness: "claude" }],
      });
      const neon = sessions.find((s) => s.name === "neon")!;
      const issue = board.seed({
        channel: team.boardChannel,
        text: "Issue with unreadable thread during recovery",
        by: { handle: "operator" },
      });

      neon.activeBoardThreadIds = [issue.id];
      neon.activeBoardThreadId = issue.id;
      neon.status = "working";

      const w = await daemon1.spawnWork({ callerSessionId: neon.id, brief: "Check uncertain read" });
      await waitFor(() => firstSpawn.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
      const child = firstSpawn.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      const work1 = () => daemon1.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;

      // Helper thread commits then drops ack; issue thread fails BEFORE committing
      board.onReplyDelayMs = (threadId) => {
        if (threadId === issue.id) throw new Error("Board issue endpoint down before commit");
      };
      board.afterReplyCommit = (msg) => {
        if (msg.threadId === w.helperThreadId) {
          throw new Error("connection reset after helper reply commit");
        }
      };

      child.emitStdout({
        type: "assistant",
        message: { content: [{ type: "text", text: "Pass 1 result." }] },
      });
      child.emitStdout({ type: "result", subtype: "success", is_error: false });
      await waitFor(() => Boolean(work1().passes?.[1]?.deliveredAt));

      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(1);
      expect(board.getThreadReplies(issue.id)).toHaveLength(0);

      // Now simulate Board reads failing during restart recovery:
      // Neither leg may blindly repost while reconciliation is uncertain!
      await daemon1.shutdown();
      board.onReplyDelayMs = undefined;
      board.afterReplyCommit = undefined;
      board.onReadError = (target) => {
        if (target === w.helperThreadId || target === issue.id) {
          throw new Error("Board read endpoint unavailable");
        }
      };

      const secondSpawn = createFakeClaudeSpawner();
      const daemon2 = createTestDaemon({
        hq2Home,
        spawnProcess: secondSpawn.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon2.start({ listenSocket: false });

      const work2 = () => daemon2.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      expect(work2().passes?.[1]?.resultPostedAt).toBeUndefined();
      expect(work2().passes?.[1]?.issueNotePostedAt).toBeUndefined();
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(1);
      expect(board.getThreadReplies(issue.id)).toHaveLength(0);

      // Restore reads and trigger recovery via teammate start:
      // helper thread reconciles as "found" (still 1 reply), issue thread reconciles as "missing" (posts once -> 1 reply)
      board.onReadError = undefined;
      await daemon2.stopSession(neon.id);
      await daemon2.startSession(neon.id);

      await waitFor(
        () => Boolean(work2().passes?.[1]?.resultPostedAt) && Boolean(work2().passes?.[1]?.issueNotePostedAt),
      );
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(1);
      expect(board.getThreadReplies(issue.id)).toHaveLength(1);
    });

    it("9. A36@3: BoardRouter.replyToThread reconciles ambiguous direct HTTP failure before CLI fallback", async () => {
      const boardUrl = "https://api.vercel.com/v1/messageboard/boards/brd_test123?teamId=team_test";
      const threadId = "msg_11111111-1111-1111-1111-111111111111_1";
      const deliveryKey = "hq2:work:w123:pass:1:issue";
      const replyText = "helper w123 finished pass 1 · completed · thread msg_222";

      // Case A: Direct HTTP POST commits on server then returns 502; subsequent GET finds committed reply -> no CLI fallback!
      const cliCallsA: string[][] = [];
      let postedBody: Record<string, unknown> | undefined;
      const fetchA = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST" && url.includes("/threads/thr_11111111-1111-1111-1111-111111111111/messages")) {
          postedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ error: { message: "Bad Gateway" } }), { status: 502 });
        }
        if (method === "GET" && url.includes("/threads/thr_11111111-1111-1111-1111-111111111111/messages")) {
          return new Response(
            JSON.stringify({
              messages: [
                {
                  id: threadId,
                  seq: 1,
                  text: "Root issue",
                  createdAt: "2026-01-01T00:00:00.000Z",
                  by: { handle: "operator" },
                },
                {
                  id: "msg_11111111-1111-1111-1111-111111111111_2",
                  seq: 2,
                  text: replyText,
                  createdAt: "2026-01-01T00:01:00.000Z",
                  by: { profile: "hq2" },
                  labels: { work_delivery: deliveryKey },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ thread: { messageCount: 2 } }), { status: 200 });
      }) as unknown as typeof fetch;

      const routerA = new BoardRouter({
        boardConfig: { url: boardUrl },
        useDirectHttp: true,
        tokenProvider: () => "tok_test",
        fetchImpl: fetchA,
        runner: async (_cmd, args) => {
          cliCallsA.push([...args]);
          throw new Error("CLI fallback must not be invoked when authoritative read finds reply");
        },
      });

      const reconciled = await routerA.replyToThread({
        threadId,
        text: replyText,
        asProfile: "hq2",
        idempotencyKey: deliveryKey,
        labels: { work_delivery: deliveryKey },
      });
      expect(postedBody?.idempotencyKey).toBe(deliveryKey);
      expect(postedBody?.operationId).toBe(deliveryKey);
      expect(postedBody?.labels).toEqual({ work_delivery: deliveryKey });
      expect(reconciled?.id).toBe("msg_11111111-1111-1111-1111-111111111111_2");
      expect(cliCallsA).toHaveLength(0);

      // Case B: Direct HTTP POST returns 502 AND authoritative read also fails -> throws instead of blindly calling CLI reply!
      const cliCallsB: string[][] = [];
      const fetchB = vi.fn(async () => {
        return new Response(JSON.stringify({ error: { message: "Service Unavailable" } }), { status: 503 });
      }) as unknown as typeof fetch;

      const routerB = new BoardRouter({
        boardConfig: { url: boardUrl },
        useDirectHttp: true,
        tokenProvider: () => "tok_test",
        fetchImpl: fetchB,
        runner: async (_cmd, args) => {
          cliCallsB.push([...args]);
          if (args[0] === "board" && args[1] === "read") {
            throw new Error("CLI read also failed");
          }
          throw new Error("CLI reply must not be invoked when authoritative read fails");
        },
      });

      await expect(
        routerB.replyToThread({
          threadId,
          text: replyText,
          asProfile: "hq2",
          idempotencyKey: deliveryKey,
          labels: { work_delivery: deliveryKey },
        }),
      ).rejects.toThrow(/ambiguous status 503/i);
      expect(cliCallsB.some((a) => a[1] === "reply")).toBe(false);
    });

    it("10. Startup loadState() reconciles local pendingWorkCleanups safely without touching remote-host entries", async () => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-cleanup-reconcile-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

      const existingKeptWt = join(hq2Home, "worktrees", "w-kept");
      const existingDirtyWt = join(hq2Home, "worktrees", "w-remat-dirty");
      const existingUnmergedWt = join(hq2Home, "worktrees", "w-remat-unmerged");
      const existingValidWt = join(hq2Home, "worktrees", "w-valid");
      const existingRunningWt = join(hq2Home, "worktrees", "w-running");
      for (const dir of [
        existingKeptWt,
        existingDirtyWt,
        existingUnmergedWt,
        existingValidWt,
        existingRunningWt,
      ]) {
        mkdirSync(dir, { recursive: true });
      }
      const goneWt = join(hq2Home, "worktrees", "w-gone");
      const remoteGoneWt = "/remote/machine/worktrees/w-remote-dirty";

      const makePersistedWorkSession = (
        workId: string,
        opts: {
          host?: string;
          state: "running" | "review" | "interrupted" | "done";
          worktreePath: string;
          cleanupBlockedReason?: string;
          doneAt?: string;
        },
      ): AgentSession => ({
        id: workId,
        name: workId,
        kind: "work",
        title: `Title ${workId}`,
        teamId: "team-1",
        host: opts.host ?? "local",
        harness: "claude",
        settings: {},
        cwd: opts.worktreePath,
        branch: `hq2-work/${workId}`,
        tmuxSession: `hq2-work-${workId}`,
        runtimeMode: "protocol",
        desiredState: opts.state === "done" ? "stopped" : "running",
        status: opts.state === "done" ? "completed" : "working",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: "2026-12-08T09:00:00Z",
        lastActivityAt: "2026-12-08T09:30:00Z",
        work: {
          workId,
          ownerSessionId: "sess-owner",
          ownerName: "neon",
          title: `Title ${workId}`,
          brief: `Brief ${workId}`,
          worktreePath: opts.worktreePath,
          branch: `hq2-work/${workId}`,
          baseRef: "main",
          state: opts.state,
          subagentsAllowed: true,
          passSeq: 1,
          ...(opts.cleanupBlockedReason ? { cleanupBlockedReason: opts.cleanupBlockedReason } : {}),
          ...(opts.doneAt ? { doneAt: opts.doneAt } : {}),
        },
      });

      const persistedState = {
        version: 1,
        teams: [],
        hosts: [],
        sessions: [
          // 1. Local done helper whose worktree is already gone -> clear cleanupBlockedReason & drop pending card
          makePersistedWorkSession("w-gone", {
            state: "done",
            worktreePath: goneWt,
            cleanupBlockedReason: "uncommitted changes",
            doneAt: "2026-12-08T09:40:00Z",
          }),
          // 2. Local done helper explicitly "Kept by operator" -> keep passive, do NOT create a cleanup card
          makePersistedWorkSession("w-kept", {
            state: "done",
            worktreePath: existingKeptWt,
            cleanupBlockedReason: "Kept by operator",
            doneAt: "2026-12-08T09:41:00Z",
          }),
          // 3. Local done helper with unacknowledged dirty reason and NO pending card -> re-materialize live card!
          makePersistedWorkSession("w-remat-dirty", {
            state: "done",
            worktreePath: existingDirtyWt,
            cleanupBlockedReason: "uncommitted changes",
            doneAt: "2026-12-08T09:42:00Z",
          }),
          // 4. Local done helper with unmerged-only reason and NO pending card -> re-materialize with dirty=false, unmerged=true
          makePersistedWorkSession("w-remat-unmerged", {
            state: "done",
            worktreePath: existingUnmergedWt,
            cleanupBlockedReason: "2 commits ahead of main (unmerged only)",
            doneAt: "2026-12-08T09:43:00Z",
          }),
          // 5. Local valid done helper with duplicate pending cards -> deduplicate to 1
          makePersistedWorkSession("w-valid", {
            state: "done",
            worktreePath: existingValidWt,
            cleanupBlockedReason: "uncommitted changes",
            doneAt: "2026-12-08T09:44:00Z",
          }),
          // 6. Local non-done helper referenced by stale pending card -> drop card & clear cleanupBlockedReason
          makePersistedWorkSession("w-running", {
            state: "running",
            worktreePath: existingRunningWt,
            cleanupBlockedReason: "stale reason",
          }),
          // 7. Remote done helper with non-existent local path -> NEVER touch!
          makePersistedWorkSession("w-remote-sess", {
            host: "mac-mini",
            state: "done",
            worktreePath: remoteGoneWt,
            cleanupBlockedReason: "uncommitted changes",
            doneAt: "2026-12-08T09:45:00Z",
          }),
        ],
        pendingWorkCleanups: [
          {
            id: "work-cleanup-w-gone",
            workId: "w-gone",
            workSessionId: "w-gone",
            workTitle: "Title w-gone",
            ownerSessionId: "sess-owner",
            ownerName: "neon",
            host: "local",
            worktreePath: goneWt,
            branch: "hq2-work/w-gone",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "uncommitted changes",
            requestedAt: "2026-12-08T09:40:00Z",
          },
          {
            id: "work-cleanup-w-missing",
            workId: "w-missing",
            workSessionId: "w-missing",
            workTitle: "Missing session",
            ownerSessionId: "sess-owner",
            ownerName: "neon",
            host: "local",
            worktreePath: existingValidWt,
            branch: "hq2-work/w-missing",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "uncommitted changes",
            requestedAt: "2026-12-08T09:40:00Z",
          },
          {
            id: "work-cleanup-w-running",
            workId: "w-running",
            workSessionId: "w-running",
            workTitle: "Title w-running",
            ownerSessionId: "sess-owner",
            ownerName: "neon",
            host: "local",
            worktreePath: existingRunningWt,
            branch: "hq2-work/w-running",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "stale reason",
            requestedAt: "2026-12-08T09:40:00Z",
          },
          {
            id: "work-cleanup-w-valid",
            workId: "w-valid",
            workSessionId: "w-valid",
            workTitle: "Title w-valid",
            ownerSessionId: "sess-owner",
            ownerName: "neon",
            host: "local",
            worktreePath: existingValidWt,
            branch: "hq2-work/w-valid",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "uncommitted changes",
            requestedAt: "2026-12-08T09:44:00Z",
          },
          {
            id: "work-cleanup-w-valid-dup",
            workId: "w-valid",
            workSessionId: "w-valid",
            workTitle: "Title w-valid",
            ownerSessionId: "sess-owner",
            ownerName: "neon",
            host: "local",
            worktreePath: existingValidWt,
            branch: "hq2-work/w-valid",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "uncommitted changes",
            requestedAt: "2026-12-08T09:44:00Z",
          },
          // Remote cleanup entry whose path does NOT exist locally -> MUST be preserved untouched!
          {
            id: "work-cleanup-w-remote-card",
            workId: "w-remote-card",
            workSessionId: "w-remote-card",
            workTitle: "Remote helper",
            ownerSessionId: "sess-remote-owner",
            ownerName: "astra",
            host: "mac-mini",
            worktreePath: "/remote/path/that/does/not/exist/locally",
            branch: "hq2-work/w-remote-card",
            baseRef: "main",
            dirty: true,
            unmerged: false,
            reason: "uncommitted changes",
            requestedAt: "2026-12-08T09:46:00Z",
          },
        ],
      };
      writeFileSync(join(hq2Home, "state.json"), JSON.stringify(persistedState, null, 2), "utf8");

      const { spawnProcess } = createFakeClaudeSpawner();
      const daemon = createTestDaemon({ hq2Home, spawnProcess });
      await daemon.start({ listenSocket: false });

      const snap = daemon.getSnapshot();
      const byId = new Map(snap.sessions.map((s) => [s.id, s]));
      const cleanupsList = snap.pendingWorkCleanups ?? [];

      // 1. Stale gone worktree: card dropped, cleanupBlockedReason cleared
      expect(cleanupsList.some((c) => c.workId === "w-gone")).toBe(false);
      expect(byId.get("w-gone")?.work?.cleanupBlockedReason).toBeUndefined();

      // 2. Missing session & non-done session cards dropped; running session's cleanupBlockedReason cleared
      expect(cleanupsList.some((c) => c.workId === "w-missing")).toBe(false);
      expect(cleanupsList.some((c) => c.workId === "w-running")).toBe(false);
      expect(byId.get("w-running")?.work?.cleanupBlockedReason).toBeUndefined();

      // 3. "Kept by operator" stays passive (kept reason, NO cleanup card)
      expect(byId.get("w-kept")?.work?.cleanupBlockedReason).toBe("Kept by operator");
      expect(cleanupsList.some((c) => c.workId === "w-kept")).toBe(false);

      // 4. Unacknowledged dirty/unmerged worktrees re-materialized as live pending cards
      const rematDirty = cleanupsList.find((c) => c.workId === "w-remat-dirty");
      expect(rematDirty).toMatchObject({
        id: "work-cleanup-w-remat-dirty",
        workId: "w-remat-dirty",
        workSessionId: "w-remat-dirty",
        dirty: true,
        unmerged: false,
        reason: "uncommitted changes",
        requestedAt: "2026-12-08T09:42:00Z",
      });
      const rematUnmerged = cleanupsList.find((c) => c.workId === "w-remat-unmerged");
      expect(rematUnmerged).toMatchObject({
        id: "work-cleanup-w-remat-unmerged",
        workId: "w-remat-unmerged",
        workSessionId: "w-remat-unmerged",
        dirty: false,
        unmerged: true,
        reason: "2 commits ahead of main (unmerged only)",
        requestedAt: "2026-12-08T09:43:00Z",
      });

      // 5. Duplicate w-valid deduplicated to exactly 1 entry
      expect(cleanupsList.filter((c) => c.workId === "w-valid")).toHaveLength(1);

      // 6. Remote-host entries untouched (card preserved, remote session reason preserved, no local card synthesized)
      expect(cleanupsList.find((c) => c.workId === "w-remote-card")).toMatchObject({
        id: "work-cleanup-w-remote-card",
        host: "mac-mini",
      });
      expect(byId.get("w-remote-sess")?.work?.cleanupBlockedReason).toBe("uncommitted changes");
      expect(cleanupsList.some((c) => c.workId === "w-remote-sess")).toBe(false);

      // 7. Persisted state.json on disk reflects reconciled cleanups
      const onDisk = JSON.parse(readFileSync(join(hq2Home, "state.json"), "utf8")) as {
        pendingWorkCleanups?: Array<{ workId: string }>;
      };
      expect((onDisk.pendingWorkCleanups ?? []).map((c) => c.workId).sort()).toEqual([
        "w-remat-dirty",
        "w-remat-unmerged",
        "w-remote-card",
        "w-valid",
      ]);
    });

    it("11. Astra A41@1: preserves card on failed Remove, routes same-workId local/remote cleanups strictly by host, and recovers real inspectWorktreeState flags", async () => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-a41-cleanup-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

      const localWt = join(hq2Home, "worktrees", "w100001");
      mkdirSync(localWt, { recursive: true });

      const localSession: AgentSession = {
        id: "helper-local",
        name: "helper-local",
        kind: "work",
        title: "Fix cleanup",
        teamId: "team-1",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: localWt,
        branch: "topic",
        tmuxSession: "hq2-work-w100001",
        runtimeMode: "protocol",
        desiredState: "stopped",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: "2026-12-08T09:00:00Z",
        lastActivityAt: "2026-12-08T09:30:00Z",
        work: {
          workId: "w100001",
          ownerSessionId: "starter",
          ownerName: "starter",
          title: "Fix cleanup",
          brief: "Fix cleanup",
          worktreePath: localWt,
          branch: "topic",
          baseRef: "main",
          state: "done",
          subagentsAllowed: true,
          passSeq: 1,
          cleanupBlockedReason: "1 uncommitted change",
          doneAt: "2026-12-08T09:35:00Z",
        },
      };
      const localReq = {
        id: "work-cleanup-w100001",
        workId: "w100001",
        workSessionId: localSession.id,
        workTitle: "Fix cleanup",
        ownerSessionId: "starter",
        ownerName: "starter",
        teamId: "team-1",
        host: "local",
        worktreePath: localWt,
        branch: "topic",
        baseRef: "main",
        dirty: true,
        unmerged: false,
        reason: "1 uncommitted change",
        requestedAt: "2026-12-08T09:35:00Z",
      };
      const remoteReq = {
        ...localReq,
        host: "satellite",
        workSessionId: "helper-remote",
        worktreePath: "/remote/worktrees/w100001",
      };

      const bootWith = (sessions: AgentSession[], pending: object[]) => {
        writeFileSync(
          join(hq2Home, "state.json"),
          JSON.stringify({ version: 1, sessions, pendingWorkCleanups: pending, teams: [], hosts: [] }, null, 2),
          "utf8",
        );
        return createTestDaemon({ hq2Home, spawnProcess: createFakeClaudeSpawner().spawnProcess });
      };

      // (a) Restores BOTH local and remote cards sharing the same workId & id
      const d1 = bootWith([localSession], [localReq, remoteReq]);
      expect(d1.getSnapshot().pendingWorkCleanups?.map((r) => r.host).sort()).toEqual([
        "local",
        "satellite",
      ]);

      // (b) Answering for offline remote host routes strictly to "satellite" and NEVER resolves the local card
      const offlineRemoteRes = await d1.respondWorkCleanup({
        requestId: "work-cleanup-w100001",
        action: "keep",
        host: "satellite",
      });
      expect(offlineRemoteRes.ok).toBe(false);
      expect(offlineRemoteRes.removed).toBe(false);
      expect(offlineRemoteRes.reason).toMatch(/Remote host "satellite" is offline/i);
      expect(d1.getSnapshot().pendingWorkCleanups?.map((r) => r.host).sort()).toEqual([
        "local",
        "satellite",
      ]);

      // (c) Failed Git remove on local card returns { ok: false, removed: false } and keeps BOTH cards pending
      const failRemoveRes = await d1.respondWorkCleanup({
        requestId: "work-cleanup-w100001",
        action: "remove",
        host: "local",
      });
      expect(failRemoveRes.ok).toBe(false);
      expect(failRemoveRes.removed).toBe(false);
      expect(failRemoveRes.reason).toBeTruthy();
      expect(d1.getSnapshot().pendingWorkCleanups?.map((r) => r.host).sort()).toEqual([
        "local",
        "satellite",
      ]);

      // (d) Answering Keep for host: "local" resolves ONLY the local card and preserves the remote card
      const keepLocalRes = await d1.respondWorkCleanup({
        requestId: "work-cleanup-w100001",
        action: "keep",
        host: "local",
      });
      expect(keepLocalRes).toMatchObject({ ok: true, removed: false, workId: "w100001" });
      expect(d1.getSnapshot().pendingWorkCleanups?.map((r) => r.host)).toEqual(["satellite"]);
      expect(d1.getSnapshot().sessions[0]?.work?.cleanupBlockedReason).toBe("Kept by operator");

      // Reload confirms local Keep stays resolved while remote card stays intact
      const d2 = createTestDaemon({ hq2Home, spawnProcess: createFakeClaudeSpawner().spawnProcess });
      expect(d2.getSnapshot().pendingWorkCleanups?.map((r) => r.host)).toEqual(["satellite"]);
      expect(d2.getSnapshot().sessions[0]?.work?.cleanupBlockedReason).toBe("Kept by operator");

      // (e) Removing the local worktree on disk drops ONLY the local card on reload, never the remote card with same workId
      const localUnack: AgentSession = {
        ...localSession,
        work: { ...localSession.work!, cleanupBlockedReason: "1 uncommitted change" },
      };
      rmSync(localWt, { recursive: true, force: true });
      const d3 = bootWith([localUnack], [localReq, remoteReq]);
      expect(d3.getSnapshot().pendingWorkCleanups?.map((r) => r.host)).toEqual(["satellite"]);
      expect(d3.getSnapshot().sessions[0]?.work?.cleanupBlockedReason).toBeUndefined();

      // (f) Real inspectWorktreeState reason formats recover accurate dirty/unmerged flags
      const gitWt = join(hq2Home, "worktrees", "w-git-unmerged");
      mkdirSync(gitWt, { recursive: true });
      const runGit = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-C",
            gitWt,
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "user.name=Test",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
          { stdio: "pipe" },
        );
      runGit("init", "-b", "main");
      runGit("commit", "--allow-empty", "-m", "base");
      runGit("checkout", "-b", "topic");
      runGit("commit", "--allow-empty", "-m", "unmerged helper work");
      const inspected = await inspectWorktreeState({
        repoRoot: gitWt,
        worktreePath: gitWt,
        branch: "topic",
        baseRef: "main",
      });
      expect(inspected).toMatchObject({ dirty: false, merged: false });

      const unmergedOnlySession: AgentSession = {
        ...localSession,
        id: "helper-unmerged",
        cwd: gitWt,
        work: {
          ...localSession.work!,
          workId: "w-git-unmerged",
          worktreePath: gitWt,
          cleanupBlockedReason: inspected.reason!,
        },
      };
      const dirtyAndUnmergedWt = join(hq2Home, "worktrees", "w-both");
      const unknownErrWt = join(hq2Home, "worktrees", "w-unknown");
      mkdirSync(dirtyAndUnmergedWt, { recursive: true });
      mkdirSync(unknownErrWt, { recursive: true });
      const bothSession: AgentSession = {
        ...localSession,
        id: "helper-both",
        cwd: dirtyAndUnmergedWt,
        work: {
          ...localSession.work!,
          workId: "w-both",
          worktreePath: dirtyAndUnmergedWt,
          cleanupBlockedReason: "2 uncommitted changes; branch topic is not merged into main",
        },
      };
      const unknownSession: AgentSession = {
        ...localSession,
        id: "helper-unknown",
        cwd: unknownErrWt,
        work: {
          ...localSession.work!,
          workId: "w-unknown",
          worktreePath: unknownErrWt,
          cleanupBlockedReason: "git worktree remove failed",
        },
      };

      const d4 = bootWith([unmergedOnlySession, bothSession, unknownSession], []);
      const cleanups4 = d4.getSnapshot().pendingWorkCleanups ?? [];
      expect(cleanups4.find((r) => r.workId === "w-git-unmerged")).toMatchObject({
        reason: inspected.reason,
        dirty: false,
        unmerged: true,
      });
      expect(cleanups4.find((r) => r.workId === "w-both")).toMatchObject({
        dirty: true,
        unmerged: true,
      });
      expect(cleanups4.find((r) => r.workId === "w-unknown")).toMatchObject({
        dirty: true,
        unmerged: false,
      });
    });

    it("12. Astra A41@2: concurrent remote+local Keep never resurrects local card, and hub forwards host: 'local' to remote daemon whose own alias is 'local'", async () => {
      const makeCleanupFixture = () => {
        const home = mkdtempSync(join(tmpdir(), "hq2-a41v2-"));
        cleanups.push(() => rmSync(home, { recursive: true, force: true }));
        const wtPath = join(home, "worktrees", "w100001");
        mkdirSync(wtPath, { recursive: true });
        const session: AgentSession = {
          id: "helper-session",
          name: "helper",
          kind: "work",
          title: "Fix",
          teamId: "team-1",
          host: "local",
          harness: "claude",
          settings: {},
          cwd: wtPath,
          branch: "topic",
          tmuxSession: "hq2-work-w100001",
          runtimeMode: "protocol",
          desiredState: "stopped",
          status: "completed",
          attachedClients: 0,
          queuedWakeups: [],
          restartCountWindow: [],
          createdAt: "2026-12-08T09:00:00Z",
          lastActivityAt: "2026-12-08T09:30:00Z",
          work: {
            workId: "w100001",
            ownerSessionId: "starter",
            ownerName: "starter",
            title: "Fix",
            brief: "Fix",
            worktreePath: wtPath,
            branch: "topic",
            baseRef: "main",
            state: "done",
            subagentsAllowed: true,
            passSeq: 1,
            cleanupBlockedReason: "1 uncommitted change",
            doneAt: "2026-12-08T09:35:00Z",
          },
        };
        const req = {
          id: "work-cleanup-w100001",
          workId: "w100001",
          workSessionId: session.id,
          workTitle: "Fix",
          ownerSessionId: "starter",
          ownerName: "starter",
          teamId: "team-1",
          host: "local",
          worktreePath: wtPath,
          branch: "topic",
          baseRef: "main",
          dirty: true,
          unmerged: false,
          reason: "1 uncommitted change",
          requestedAt: "2026-12-08T09:35:00Z",
        };
        const boot = (pending: object[]) => {
          writeFileSync(
            join(home, "state.json"),
            JSON.stringify({ version: 1, sessions: [session], pendingWorkCleanups: pending, teams: [], hosts: [] }),
            "utf8",
          );
          return createTestDaemon({ hq2Home: home, spawnProcess: createFakeClaudeSpawner().spawnProcess });
        };
        return { req, boot };
      };

      // (a) Concurrent remote Keep (deferred ack) + local Keep -> late remote ack MUST NOT resurrect local card!
      const f1 = makeCleanupFixture();
      const remoteCopy = {
        ...f1.req,
        host: "satellite",
        workSessionId: "remote-session",
        worktreePath: "/remote/worktrees/w100001",
      };
      const daemon = f1.boot([f1.req, remoteCopy]);
      let resolveRemoteAck!: (value: { ok: boolean; removed: boolean; workId?: string }) => void;
      const remoteReply = new Promise<{ ok: boolean; removed: boolean; workId?: string }>((r) => {
        resolveRemoteAck = r;
      });
      const fakeProxy = {
        state: { status: "connected" },
        dispose: () => {},
        call: (method: string) =>
          method === "work.cleanupAnswer"
            ? remoteReply
            : Promise.resolve({ sessions: [], teams: [], hosts: [], pendingWorkCleanups: [] }),
      };
      (daemon as unknown as { remoteProxies: Map<string, typeof fakeProxy> }).remoteProxies.set(
        "satellite",
        fakeProxy,
      );

      const pendingRemoteCall = daemon.respondWorkCleanup({
        host: "satellite",
        requestId: f1.req.id,
        action: "keep",
      });
      expect(
        await daemon.respondWorkCleanup({ host: "local", requestId: f1.req.id, action: "keep" }),
      ).toMatchObject({ ok: true, removed: false });
      expect(daemon.getSnapshot().pendingWorkCleanups?.map((r) => r.host)).toEqual(["satellite"]);

      resolveRemoteAck({ ok: true, removed: false, workId: f1.req.workId });
      expect(await pendingRemoteCall).toMatchObject({ ok: true });
      expect(daemon.getSnapshot().pendingWorkCleanups ?? []).toEqual([]);

      // (b) Hub forwards `host: "local"` to remote daemon whose own alias is `"local"`, preserving hub's local card
      const hub = makeCleanupFixture();
      const peer = makeCleanupFixture();
      const destination = peer.boot([peer.req]);
      const origin = hub.boot([hub.req, { ...peer.req, host: "satellite" }]);
      const forwardedHosts: Array<string | undefined> = [];
      const peerProxy = {
        state: { status: "connected" },
        dispose: () => {},
        call: (method: string, params: Parameters<typeof destination.respondWorkCleanup>[0]) => {
          if (method === "work.cleanupAnswer") {
            forwardedHosts.push(params.host);
            return destination.respondWorkCleanup(params);
          }
          return Promise.resolve(destination.getSnapshot());
        },
      };
      (origin as unknown as { remoteProxies: Map<string, typeof peerProxy> }).remoteProxies.set(
        "satellite",
        peerProxy,
      );

      const fwdRes = await origin.respondWorkCleanup({
        requestId: peer.req.id,
        host: "satellite",
        action: "keep",
      });
      expect(fwdRes).toMatchObject({ ok: true, removed: false });
      expect(forwardedHosts).toEqual(["local"]);
      expect(destination.getSnapshot().pendingWorkCleanups ?? []).toHaveLength(0);
      expect(origin.getSnapshot().pendingWorkCleanups?.map((r) => r.host)).toEqual(["local"]);
    });
  });

  describe("Board 10,000-character message limit handling for helper threads", () => {
    function makeParagraphBrief(targetChars: number, tag: string): string {
      const lines: string[] = [];
      let total = 0;
      let idx = 1;
      while (total < targetChars) {
        const line = `[${tag}-line-${String(idx).padStart(4, "0")}] Implement and verify helper thread chunking with clean newline boundaries and preserved payload text.`;
        lines.push(line);
        total += line.length + 1;
        idx += 1;
      }
      return lines.join("\n");
    }

    it("pure helpers preserve short messages unchanged and bound/chunk oversized roots and replies cleanly", () => {
      const shortRes = formatHelperRootThreadMessages({
        workId: "w100001",
        title: "Short task",
        brief: "Short brief under the limit.",
        branch: "hq2-work/w100001",
        startedBy: "neon",
      });
      expect(shortRes.continuationReplies).toEqual([]);
      expect(shortRes.rootText).toBe(shortRes.fullRootText);
      expect(chunkBoardMessage("short reply")).toEqual(["short reply"]);

      const hugeTitleRes = formatHelperRootThreadMessages({
        workId: "w100002",
        title: "T".repeat(12_000),
        brief: "Brief body",
        branch: "hq2-work/w100002",
        startedBy: "neon",
      });
      expect(hugeTitleRes.rootText.length).toBeLessThanOrEqual(BOARD_MAX_MESSAGE_CHARS);
      expect(hugeTitleRes.continuationReplies).toEqual([]);

      const longBrief = makeParagraphBrief(25_500, "pure");
      const longRes = formatHelperRootThreadMessages({
        workId: "w100003",
        title: "Long multi-chunk brief",
        brief: longBrief,
        branch: "hq2-work/w100003",
        startedBy: "neon",
      });
      expect(longRes.rootText.length).toBeLessThanOrEqual(BOARD_MAX_MESSAGE_CHARS);
      expect(longRes.rootText).toContain("Long multi-chunk brief");
      expect(longRes.rootText).toContain("brief truncated");
      expect(longRes.continuationReplies.length).toBeGreaterThanOrEqual(3);
      for (const reply of longRes.continuationReplies) {
        expect(reply.length).toBeLessThanOrEqual(BOARD_MAX_MESSAGE_CHARS);
      }
      // Every marker line from the brief appears either in the root preview or in a continuation reply.
      expect(longRes.rootText).toContain("[pure-line-0001]");
      expect(longRes.continuationReplies.at(-1)).toContain("[pure-line-");
      const lastLine = longBrief.split("\n").at(-1)!;
      expect(longRes.continuationReplies.at(-1)).toContain(lastLine);
    });

    it("short brief (<= 9500 chars) posts a single root message with zero continuation replies", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-board-limit-short-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const sp = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess: sp.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "limit-short",
        cwd: repoDir,
        slots: [{ name: "neon", harness: "claude" }],
      });
      const neon = sessions[0]!;
      const brief = "Fix the small bug in the parser and add one unit test.";
      const w = await daemon.spawnWork({ callerSessionId: neon.id, title: "Small parser fix", brief });

      expect(w.helperThreadId).toMatch(/^msg_/);
      expect(w.helperThreadId).not.toMatch(/^local_/);
      const roots = board.getChannelRoots(helperChannelForTeam(team));
      expect(roots).toHaveLength(1);
      expect(roots[0]!.id).toBe(w.helperThreadId);
      expect(roots[0]!.text).toContain(brief);
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(0);
    });

    it("spawning a helper with an 11,000+ char brief and a 25,000+ char multi-chunk brief creates real Board msg_ threads with bounded roots, ordered continuation replies, and zero duplicate passes on re-poll", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-board-limit-briefs-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const sp = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess: sp.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "limit-briefs",
        cwd: repoDir,
        slots: [{ name: "neon", harness: "claude" }],
      });
      const neon = sessions[0]!;

      // 1) 11,500+ char brief (single continuation reply)
      const brief11k = makeParagraphBrief(11_500, "b11k");
      expect(brief11k.length).toBeGreaterThan(11_000);
      const w1 = await daemon.spawnWork({
        callerSessionId: neon.id,
        title: "Refactor 11k brief workflow",
        brief: brief11k,
      });
      expect(w1.helperThreadId).toMatch(/^msg_/);
      expect(w1.helperThreadId).not.toMatch(/^local_/);

      const root1 = board.messages.find((m) => m.id === w1.helperThreadId)!;
      expect(root1.text.length).toBeLessThanOrEqual(10_000);
      expect(root1.text.length).toBeLessThanOrEqual(BOARD_MAX_MESSAGE_CHARS);
      expect(root1.text).toContain("Refactor 11k brief workflow");
      expect(root1.text).toContain("[b11k-line-0001]");
      expect(root1.text.length).toBeGreaterThanOrEqual(ROOT_BRIEF_PREVIEW_CHARS - 250);
      expect(root1.text).toContain("brief truncated");

      const replies1 = board.getThreadReplies(w1.helperThreadId!);
      expect(replies1.length).toBeGreaterThanOrEqual(1);
      for (const r of replies1) {
        expect(r.text.length).toBeLessThanOrEqual(10_000);
        expect(r.by?.profile).toBe("hq2");
        expect(r.labels).toMatchObject({ work: w1.workId, kind: "helper_brief" });
      }
      expect(replies1[0]!.text).toContain("Brief (continued, part 1/");
      expect(replies1.at(-1)!.text).toContain(brief11k.split("\n").at(-1)!);

      // Polling continuation replies back must trigger zero extra passes
      await daemon.handleHelperThreadMessages(replies1);
      expect(daemon.getSnapshot().sessions.find((s) => s.id === w1.sessionId)?.work?.passSeq).toBe(1);

      // 2) 25,500+ char brief (multiple ordered continuation replies)
      const brief25k = makeParagraphBrief(25_500, "b25k");
      expect(brief25k.length).toBeGreaterThan(25_000);
      const w2 = await daemon.spawnWork({
        callerSessionId: neon.id,
        title: "Deep 25k architecture spec",
        brief: brief25k,
      });
      expect(w2.helperThreadId).toMatch(/^msg_/);
      expect(w2.helperThreadId).not.toMatch(/^local_/);

      const root2 = board.messages.find((m) => m.id === w2.helperThreadId)!;
      expect(root2.text.length).toBeLessThanOrEqual(10_000);
      expect(root2.text).toContain("Deep 25k architecture spec");
      expect(root2.text).toContain("[b25k-line-0001]");

      const replies2 = board.getThreadReplies(w2.helperThreadId!);
      expect(replies2.length).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < replies2.length; i++) {
        const r = replies2[i]!;
        expect(r.text.length).toBeLessThanOrEqual(10_000);
        expect(r.by?.profile).toBe("hq2");
        expect(r.labels).toMatchObject({ work: w2.workId, kind: "helper_brief" });
        expect(r.text).toContain(`Brief (continued, part ${i + 1}/${replies2.length}):`);
      }
      expect(replies2.at(-1)!.text).toContain(brief25k.split("\n").at(-1)!);

      // Polling all continuation replies back triggers zero extra passes
      await daemon.handleHelperThreadMessages(replies2);
      expect(daemon.getSnapshot().sessions.find((s) => s.id === w2.sessionId)?.work?.passSeq).toBe(1);

      // Both threads landed in the companion channel
      expect(board.getChannelRoots(helperChannelForTeam(team))).toHaveLength(2);
    });

    it("keeps the real Board helperThreadId if a brief continuation reply fails after root succeeds", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-board-limit-cont-fail-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      board.onReplyError = () => {
        throw new Error("simulated transient Board reply failure");
      };
      const sp = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess: sp.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });

      const { sessions } = await daemon.createTeam({
        name: "limit-cont-fail",
        cwd: repoDir,
        slots: [{ name: "neon", harness: "claude" }],
      });
      const neon = sessions[0]!;
      const brief11k = makeParagraphBrief(11_500, "failcont");
      const w = await daemon.spawnWork({
        callerSessionId: neon.id,
        title: "Keep root on continuation failure",
        brief: brief11k,
      });

      expect(w.helperThreadId).toMatch(/^msg_/);
      expect(w.helperThreadId).not.toMatch(/^local_/);
      expect(board.getThreadReplies(w.helperThreadId!)).toHaveLength(0);
    });

    it("work.send with 11,000+ char follow-up and completeWork with 11,000+ char summary chunk cleanly under 10,000 chars with zero duplicate passes on re-poll", async () => {
      const repoDir = makeTempGitRepo();
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-board-limit-send-complete-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const board = new InMemoryBoard();
      const sp = createFakeClaudeSpawner();
      const daemon = createTestDaemon({
        hq2Home,
        spawnProcess: sp.spawnProcess,
        boardRouter: board.createRouter(),
      });
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "limit-send",
        cwd: repoDir,
        slots: [
          { name: "neon", harness: "claude" },
          { name: "astra", harness: "claude" },
        ],
      });
      const neon = sessions.find((s) => s.name === "neon")!;
      const astra = sessions.find((s) => s.name === "astra")!;

      const issueRoot = board.seed({
        channel: team.boardChannel,
        text: "Track long work.send and completeWork replies",
        by: { handle: "meir" },
      });
      neon.status = "working";
      neon.activeBoardThreadId = issueRoot.id;
      neon.activeBoardThreadIds = [issueRoot.id];
      neon.activeBoardChannel = team.boardChannel;

      const w = await daemon.spawnWork({
        callerSessionId: neon.id,
        title: "Long reply test",
        brief: "Short initial brief",
      });
      expect(w.helperThreadId).toMatch(/^msg_/);

      // Complete pass 1 with a short summary so helper moves to `review`
      await waitFor(() => sp.spawned.some((s) => s.env.HQ2_SESSION_ID === w.sessionId));
      const helperProc = sp.spawned.find((s) => s.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      helperProc.emitStdout({ type: "system", subtype: "init", session_id: "claude-helper-limit" });
      helperProc.emitStdout({
        type: "assistant",
        message: { content: [{ type: "text", text: "Pass 1 done." }] },
      });
      helperProc.emitStdout({ type: "result", subtype: "success", is_error: false });
      await waitFor(
        () =>
          Boolean(
            daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passes?.[1]
              ?.resultPostedAt,
          ),
      );

      // Send an 11,500+ char follow-up from Astra (put an explicit @hq2/<workId> mention near the end
      // so chunk 2 would trigger a duplicate pass if asProfile were not "hq2" or id not recorded!)
      const longFollowUp = `${makeParagraphBrief(11_500, "send2")}\n@hq2/${w.workId} final marker line`;
      expect(longFollowUp.length).toBeGreaterThan(11_000);
      const repliesBeforeSend2 = board.getThreadReplies(w.helperThreadId!).length;

      const sendRes = await daemon.sendToWork({
        callerSessionId: astra.id,
        workId: w.workId,
        message: longFollowUp,
      });
      expect(sendRes.state).toBe("running");

      const send2Replies = board.getThreadReplies(w.helperThreadId!).slice(repliesBeforeSend2);
      expect(send2Replies.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < send2Replies.length; i++) {
        const r = send2Replies[i]!;
        expect(r.text.length).toBeLessThanOrEqual(10_000);
        expect(r.text).toContain(`(part ${i + 1}/${send2Replies.length})`);
      }
      expect(send2Replies[0]!.by?.profile).toBe(astra.boardProfile);
      for (const cont of send2Replies.slice(1)) {
        expect(cont.by?.profile).toBe("hq2");
      }

      const workAfterSend2 = daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      for (const r of send2Replies) {
        expect(workAfterSend2.acceptedBoardMessageIds).toContain(r.id);
      }

      // Now complete pass 2 with a large diff stat + 11,500+ char assistant output so
      // `completeWork`'s full pass report (`passRecord.resultMessage`) exceeds 10,000 chars!
      const diffDir = join(w.worktreePath, "generated-wide-diff-files-for-board-chunking-test");
      mkdirSync(diffDir, { recursive: true });
      for (let f = 0; f < 160; f++) {
        writeFileSync(
          join(diffDir, `module-${String(f).padStart(3, "0")}-with-long-descriptive-filename.ts`),
          `export const v${f} = ${f};\n`,
          "utf8",
        );
      }
      execFileSync("git", ["add", "."], { cwd: w.worktreePath, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add wide diff"], { cwd: w.worktreePath, stdio: "ignore" });

      const repliesBeforeComplete2 = board.getThreadReplies(w.helperThreadId!).length;
      const longSummary = makeParagraphBrief(11_500, "summary2");
      expect(longSummary.length).toBeGreaterThan(11_000);

      helperProc.emitStdout({
        type: "assistant",
        message: { content: [{ type: "text", text: longSummary }] },
      });
      helperProc.emitStdout({ type: "result", subtype: "success", is_error: false });
      await waitFor(
        () =>
          Boolean(
            daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passes?.[2]
              ?.resultPostedAt,
          ),
      );

      const complete2Replies = board.getThreadReplies(w.helperThreadId!).slice(repliesBeforeComplete2);
      expect(complete2Replies.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < complete2Replies.length; i++) {
        const r = complete2Replies[i]!;
        expect(r.text.length).toBeLessThanOrEqual(10_000);
        expect(r.by?.profile).toBe("hq2");
        expect(r.text).toContain(`(part ${i + 1}/${complete2Replies.length})`);
      }
      expect(complete2Replies[0]!.text).toContain(`[Work result: ${w.workId}`);
      expect(complete2Replies.at(-1)!.text).toContain("Summary:");

      const workAfterComplete2 = daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      expect(workAfterComplete2.passes?.[2]?.resultPostedAt).toBeTruthy();

      // Polling EVERY reply (pass 2 send chunks + pass 2 completion chunks) while helper is idle (`review`)
      // MUST trigger ZERO duplicate passes!
      await daemon.handleHelperThreadMessages([...send2Replies, ...complete2Replies]);
      expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.passSeq).toBe(2);
      expect(daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)?.work?.state).toBe("review");

      // Also verify postIssueThreadNote safely chunks an >10,000-char note
      const longIssueNote = makeParagraphBrief(11_500, "issuenote");
      const issueRepliesBefore = board.getThreadReplies(issueRoot.id).length;
      const internalDaemon = daemon as unknown as {
        postIssueThreadNote: (
          issueThreadId: string,
          text: string,
          options?: { idempotencyKey?: string; labels?: Record<string, string> },
        ) => Promise<BoardMessage | null>;
      };
      const firstIssueNote = await internalDaemon.postIssueThreadNote(issueRoot.id, longIssueNote, {
        idempotencyKey: "test:issue-note-long",
      });
      expect(firstIssueNote?.id).toMatch(/^msg_/);
      const issueNoteReplies = board.getThreadReplies(issueRoot.id).slice(issueRepliesBefore);
      expect(issueNoteReplies.length).toBeGreaterThanOrEqual(2);
      for (const r of issueNoteReplies) {
        expect(r.text.length).toBeLessThanOrEqual(10_000);
        expect(r.by?.profile).toBe("hq2");
      }
      expect(issueNoteReplies.at(-1)!.text).toContain(longIssueNote.split("\n").at(-1)!);
    });

    it("A108@1: multi-part helper and issue delivery only marks posted once all parts land, and reconciles missing parts in order without duplicates", async () => {
      const { chunkBoardMessage } = await import("../src/daemon/board-message-chunking.js");
      const report = `${"A".repeat(11_000)}FINAL FINDING`;
      const parts = chunkBoardMessage(report);
      expect(parts.length).toBe(2);

      for (const destination of ["helper", "issue"] as const) {
        for (const mode of ["healthy", "null", "throw", "restart-after-first"] as const) {
          const daemon = Object.create(Hq2Daemon.prototype) as unknown as {
            inFlightWorkDeliveryLegs: Set<string>;
            broadcast: () => void;
            saveState: () => void;
            log: () => void;
            boardRouter: {
              getResolvedTarget: () => { configured: boolean };
              readThread: () => Promise<{ replies: typeof replies; authoritative: boolean }>;
              replyToThread: (p: {
                text: string;
                labels?: Record<string, string>;
                idempotencyKey?: string;
              }) => Promise<(typeof replies)[number] | null>;
            };
            workBoardDeliveryKey: (
              workId: string,
              passSeq: number,
              dest: "helper" | "issue",
            ) => string;
            deliverDaemonWorkBoardLeg: (
              ws: unknown,
              pass: Record<string, unknown>,
              dest: "helper" | "issue",
              threadId: string,
              text: string,
            ) => Promise<boolean>;
          };
          const session = {
            id: "example-helper",
            work: { workId: "w-example", helperThreadId: "board-example" },
          };
          const pass: Record<string, unknown> = { passSeq: 1 };
          const deliveryKey = daemon.workBoardDeliveryKey(session.work.workId, 1, destination);
          const completionField = destination === "helper" ? "resultPostedAt" : "issueNotePostedAt";
          const attemptedField =
            destination === "helper" ? "resultPostAttemptedAt" : "issueNoteAttemptedAt";
          const replies: Array<{
            id: string;
            text: string;
            labels?: Record<string, string>;
            by: { profile: string };
            channel: string;
          }> = [];
          const byKey = new Map<string, (typeof replies)[number]>();
          let attempts = 0;

          const accept = (
            text: string,
            labels?: Record<string, string>,
            key?: string,
          ) => {
            if (key && byKey.has(key)) return byKey.get(key)!;
            const msg = {
              id: `msg-${replies.length + 1}`,
              text,
              labels,
              by: { profile: "hq2" },
              channel: "team-helpers",
            };
            replies.push(msg);
            if (key) byKey.set(key, msg);
            return msg;
          };

          Object.assign(daemon, {
            inFlightWorkDeliveryLegs: new Set<string>(),
            broadcast() {},
            saveState() {},
            log() {},
            boardRouter: {
              getResolvedTarget: () => ({ configured: true }),
              readThread: async () => ({ replies, authoritative: true }),
              replyToThread: async ({
                text,
                labels,
                idempotencyKey,
              }: {
                text: string;
                labels?: Record<string, string>;
                idempotencyKey?: string;
              }) => {
                attempts += 1;
                if (attempts === 2 && mode === "null") return null;
                if (attempts === 2 && mode === "throw") {
                  throw new Error("simulated service outage");
                }
                return accept(text, labels, idempotencyKey);
              },
            },
          });

          if (mode === "restart-after-first") {
            accept(parts[0]!, { work_delivery: deliveryKey }, deliveryKey);
            pass[attemptedField] = new Date().toISOString();
          }

          await daemon.deliverDaemonWorkBoardLeg(session, pass, destination, "board-example", report);
          if (mode === "null" || mode === "throw") {
            expect(pass[completionField]).toBeUndefined();
            expect(replies).toHaveLength(1);
          }

          await daemon.deliverDaemonWorkBoardLeg(session, pass, destination, "board-example", report);
          expect(pass[completionField]).toBeTruthy();
          expect(replies).toHaveLength(parts.length);
          expect(replies.map((r) => r.text)).toEqual(parts);
          expect(replies[0]!.labels?.work_delivery).toBe(deliveryKey);
          expect(replies[1]!.labels?.work_delivery).toBe(`${deliveryKey}:part2`);
        }
      }

      // 3-part report: failure on part 2 stops immediately so part 3 is never posted before part 2
      const report3 = `${"B".repeat(20_500)}TAIL-3`;
      const parts3 = chunkBoardMessage(report3);
      expect(parts3.length).toBeGreaterThanOrEqual(3);
      const daemon3 = Object.create(Hq2Daemon.prototype) as unknown as {
        inFlightWorkDeliveryLegs: Set<string>;
        broadcast: () => void;
        saveState: () => void;
        log: () => void;
        boardRouter: unknown;
        deliverDaemonWorkBoardLeg: (
          ws: unknown,
          pass: Record<string, unknown>,
          dest: "helper" | "issue",
          threadId: string,
          text: string,
        ) => Promise<boolean>;
      };
      const replies3: Array<{
        id: string;
        text: string;
        labels?: Record<string, string>;
        by: { profile: string };
        channel: string;
      }> = [];
      let attempts3 = 0;
      Object.assign(daemon3, {
        inFlightWorkDeliveryLegs: new Set<string>(),
        broadcast() {},
        saveState() {},
        log() {},
        boardRouter: {
          getResolvedTarget: () => ({ configured: true }),
          readThread: async () => ({ replies: replies3, authoritative: true }),
          replyToThread: async ({
            text,
            labels,
          }: {
            text: string;
            labels?: Record<string, string>;
          }) => {
            attempts3 += 1;
            if (attempts3 === 2) return null;
            const msg = {
              id: `msg3-${replies3.length + 1}`,
              text,
              labels,
              by: { profile: "hq2" },
              channel: "team-helpers",
            };
            replies3.push(msg);
            return msg;
          },
        },
      });
      const pass3: Record<string, unknown> = { passSeq: 1 };
      const sess3 = { id: "h3", work: { workId: "w3", helperThreadId: "board-3" } };
      await daemon3.deliverDaemonWorkBoardLeg(sess3, pass3, "helper", "board-3", report3);
      expect(pass3.resultPostedAt).toBeUndefined();
      expect(replies3).toHaveLength(1);
      await daemon3.deliverDaemonWorkBoardLeg(sess3, pass3, "helper", "board-3", report3);
      expect(pass3.resultPostedAt).toBeTruthy();
      expect(replies3.map((r) => r.text)).toEqual(parts3);
    });

    it("A108@2: production BoardRouter receipt lookup matches work_delivery strictly when consecutive passes share identical tail text", async () => {
      const { chunkBoardMessage } = await import("../src/daemon/board-message-chunking.js");
      const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const threadId = `msg_${uuid}_1`;
      const makeReport = (passNum: number) =>
        `Helper report for pass ${passNum}\n${"x".repeat(10_200)}\nAll checks passed.`;
      const previous = chunkBoardMessage(makeReport(1));
      const current = chunkBoardMessage(makeReport(2));
      expect(current.length).toBe(2);
      expect(current[1]).toBe(previous[1]);
      expect(current[0]).not.toBe(previous[0]);

      for (const mode of ["healthy", "unwritten", "written-ack-lost"] as const) {
        const d = Object.create(Hq2Daemon.prototype) as unknown as {
          boardRouter: BoardRouter;
          inFlightWorkDeliveryLegs: Set<string>;
          log: () => void;
          broadcast: () => void;
          saveState: () => void;
          workBoardDeliveryKey: (
            workId: string,
            passSeq: number,
            dest: "helper" | "issue",
          ) => string;
          deliverDaemonWorkBoardLeg: (
            ws: unknown,
            pass: Record<string, unknown>,
            dest: "helper" | "issue",
            tId: string,
            text: string,
          ) => Promise<boolean>;
        };
        const key = d.workBoardDeliveryKey("w-demo", 2, "helper");
        const oldKey = d.workBoardDeliveryKey("w-demo", 1, "helper");
        const rows: Array<{
          id: string;
          sequence: number;
          text: string;
          channel: string;
          by: { profile: string };
          createdAt: string;
          labels: Record<string, string>;
          threadId?: string;
          parentId?: string;
        }> = [];
        const add = (text: string, label?: string) => {
          const sequence = rows.length + 1;
          const row = {
            id: `msg_${uuid}_${sequence}`,
            sequence,
            text,
            channel: "hq/demo",
            by: { profile: "hq2" },
            createdAt: new Date(1_700_000_000_000 + 1_000 * sequence).toISOString(),
            labels: (label ? { work_delivery: label } : {}) as Record<string, string>,
            ...(sequence > 1 ? { threadId, parentId: threadId } : {}),
          };
          rows.push(row);
          return row;
        };
        add("Demo helper thread");
        add(previous[0]!, oldKey);
        add(previous[1]!, `${oldKey}:part2`);

        const router = new BoardRouter({
          boardConfig: {
            url: "https://api.vercel.com/v1/messageboard/boards/brd_11111111-1111-1111-1111-111111111111?teamId=team_fixture",
          },
          useDirectHttp: true,
          tokenProvider: () => "fixture",
          fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            const path = new URL(String(input)).pathname;
            if (init?.method === "POST") {
              const { text, labels } = JSON.parse(String(init.body)) as {
                text: string;
                labels: Record<string, string>;
              };
              const isLast = labels.work_delivery === `${key}:part2`;
              if (isLast && mode === "unwritten") return new Response("{}", { status: 503 });
              const row = add(text, labels.work_delivery);
              if (isLast && mode === "written-ack-lost") return new Response("{}", { status: 503 });
              return Response.json({ message: row });
            }
            if (path.endsWith("/messages")) return Response.json({ messages: rows, cursor: null });
            if (path.endsWith("/channels")) {
              return Response.json({ channels: [{ id: "C", name: "hq/demo" }] });
            }
            return Response.json({ thread: { channelId: "C", messageCount: rows.length } });
          }) as typeof fetch,
          runner: async (_cmd, args) => {
            if (args[1] !== "reply") throw new Error("unexpected CLI call");
            const label = args[args.indexOf("--label") + 1]!.split("=")[1]!;
            const found = rows.find((r) => r.labels.work_delivery === label);
            return { stdout: JSON.stringify({ message: found ?? add(args[3]!, label) }), stderr: "" };
          },
        });
        Object.assign(d, {
          boardRouter: router,
          inFlightWorkDeliveryLegs: new Set<string>(),
          log() {},
          broadcast() {},
          saveState() {},
        });
        const session = { id: "example", work: { workId: "w-demo", helperThreadId: threadId } };
        const pass: Record<string, unknown> = { passSeq: 2 };
        for (let i = 0; i < 2; i++) {
          await d.deliverDaemonWorkBoardLeg(session, pass, "helper", threadId, makeReport(2));
        }
        const posted = rows.filter(
          (r) => r.labels.work_delivery === key || r.labels.work_delivery === `${key}:part2`,
        );
        expect(pass.resultPostedAt).toBeTruthy();
        expect(posted).toHaveLength(current.length);
        expect(posted.map((r) => r.text)).toEqual(current);
      }
    });

    it("A108@3: ignores unlabelled work.send continuations on multi-part reconcile and rejects mismatching explicit labels on local reconcile", async () => {
      const { chunkBoardMessage } = await import("../src/daemon/board-message-chunking.js");
      const makeText = (line: string) => `${line}\n${"a".repeat(11_000)}\nPlease verify the result.`;
      const report = makeText("Report from pass 2");
      const ask = makeText("Pass 2 (operator):");
      const parts = chunkBoardMessage(report);
      expect(parts.length).toBe(2);
      expect(chunkBoardMessage(ask)[1]).toBe(parts[1]);

      for (const priorMirror of [false, true]) {
        const daemon = Object.create(Hq2Daemon.prototype) as unknown as {
          boardRouter: unknown;
          inFlightWorkDeliveryLegs: Set<string>;
          broadcast: () => void;
          saveState: () => void;
          log: () => void;
          workBoardDeliveryKey: (
            workId: string,
            passSeq: number,
            dest: "helper" | "issue",
          ) => string;
          postHelperThreadReply: (
            ws: unknown,
            text: string,
            opts?: { asProfile?: string },
          ) => Promise<BoardMessage | null>;
          deliverDaemonWorkBoardLeg: (
            ws: unknown,
            pass: Record<string, unknown>,
            dest: "helper" | "issue",
            tId: string,
            text: string,
          ) => Promise<boolean>;
        };
        const work = { workId: "example", helperThreadId: "board-example" };
        const session = { id: "example-session", work };
        const key = daemon.workBoardDeliveryKey(work.workId, 2, "helper");
        const rows: Array<{
          id: string;
          text: string;
          labels?: Record<string, string>;
          by: { profile: string };
          channel: string;
        }> = [];
        let refused = false;
        const board = {
          getResolvedTarget: () => ({ configured: true }),
          readThread: async () => ({ replies: rows, authoritative: true }),
          replyToThread: async ({
            text,
            labels,
            asProfile,
          }: {
            text: string;
            labels?: Record<string, string>;
            asProfile: string;
          }) => {
            if (labels?.work_delivery === `${key}:part2` && !refused) {
              refused = true;
              return null;
            }
            const row = {
              id: `r${rows.length}`,
              text,
              labels,
              by: { profile: asProfile },
              channel: "helpers",
            };
            rows.push(row);
            return row;
          },
        };
        Object.assign(daemon, {
          boardRouter: board,
          inFlightWorkDeliveryLegs: new Set<string>(),
          broadcast() {},
          saveState() {},
          log() {},
        });
        if (priorMirror) {
          await daemon.postHelperThreadReply(session, ask, { asProfile: "operator" });
        }
        const pass: Record<string, unknown> = { passSeq: 2 };
        for (let i = 0; i < 2; i++) {
          await daemon.deliverDaemonWorkBoardLeg(
            session,
            pass,
            "helper",
            work.helperThreadId,
            report,
          );
        }
        const actual = rows.filter(
          (r) => r.labels?.work_delivery === key || r.labels?.work_delivery === `${key}:part2`,
        );
        expect(pass.resultPostedAt).toBeTruthy();
        expect(actual).toHaveLength(2);
        expect(actual.map((r) => r.text)).toEqual(parts);
      }

      for (const [text, label, expected] of [
        [makeText("Report from pass 1"), "prior", "missing"],
        [report, "prior", "missing"],
        [report, "current", "found"],
      ] as const) {
        const daemon = Object.create(Hq2Daemon.prototype) as unknown as {
          workspaceStore: unknown;
          reconcileDaemonThreadDelivery: (
            tId: string,
            txt: string,
            k: string,
          ) => Promise<{ status: string }>;
        };
        const row = { by: { profile: "hq2" }, text, labels: { work_delivery: label } };
        daemon.workspaceStore = {
          findLocalThread: () => ({ thread: { replies: [row] } }),
        };
        const { status } = await daemon.reconcileDaemonThreadDelivery(
          "local_example",
          report,
          "current",
        );
        expect(status).toBe(expected);
      }
    });

    it("A108@4: bare pass-key receipts on multi-part reconcile must match chunk text for every part including part 1", async () => {
      const { chunkBoardMessage } = await import("../src/daemon/board-message-chunking.js");
      const key = "hq2:work:w-test:pass:2:helper";
      const report = `Pass 2\n${"x".repeat(11_000)}\nFinal finding.`;
      const parts = chunkBoardMessage(report);
      expect(parts).toHaveLength(2);

      for (const { present, keys } of [
        { present: [0], keys: [key] },
        { present: [1], keys: [key] },
        { present: [0, 1], keys: [key, key] },
        { present: [1], keys: [`${key}:part2`] },
      ]) {
        const replies = present.map((i, n) => ({
          id: `msg-${i}`,
          text: parts[i]!,
          by: { profile: "hq2" },
          labels: { work_delivery: keys[n]! },
        }));
        const daemon = Object.create(Hq2Daemon.prototype) as unknown as {
          boardRouter: unknown;
          reconcileDaemonThreadDelivery: (
            tId: string,
            txt: string,
            k: string,
          ) => Promise<{ status: string; presentPartIndices?: Set<number> }>;
        };
        daemon.boardRouter = {
          getResolvedTarget: () => ({ configured: true }),
          readThread: async () => ({ authoritative: true, replies }),
        };
        const result = await daemon.reconcileDaemonThreadDelivery("board-example", report, key);
        const matched =
          result.status === "found" ? [0, 1] : Array.from(result.presentPartIndices ?? []);
        expect(result.status).toBe(present.length === parts.length ? "found" : "missing");
        expect(matched).toEqual(present);
      }
    });

    it("A108@5: BoardRouter post-503 receipt lookup requires matching chunk text alongside bare work_delivery label when repairing missing part 1", async () => {
      const { chunkBoardMessage } = await import("../src/daemon/board-message-chunking.js");
      const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const threadId = `msg_${uuid}_1`;
      const makeReport = (passNum: number) =>
        `Helper report for pass ${passNum}\n${"x".repeat(10_200)}\nAll checks passed.`;
      const current = chunkBoardMessage(makeReport(2));
      expect(current).toHaveLength(2);

      for (const mode of ["healthy", "unwritten", "written-ack-lost"] as const) {
        const d = Object.create(Hq2Daemon.prototype) as unknown as {
          boardRouter: BoardRouter;
          inFlightWorkDeliveryLegs: Set<string>;
          log: () => void;
          broadcast: () => void;
          saveState: () => void;
          workBoardDeliveryKey: (
            workId: string,
            passSeq: number,
            dest: "helper" | "issue",
          ) => string;
          deliverDaemonWorkBoardLeg: (
            ws: unknown,
            pass: Record<string, unknown>,
            dest: "helper" | "issue",
            tId: string,
            text: string,
          ) => Promise<boolean>;
        };
        const key = d.workBoardDeliveryKey("w-demo", 2, "helper");
        const rows: Array<{
          id: string;
          sequence: number;
          text: string;
          channel: string;
          by: { profile: string };
          createdAt: string;
          labels: Record<string, string>;
          threadId?: string;
          parentId?: string;
        }> = [];
        const add = (text: string, label?: string) => {
          const sequence = rows.length + 1;
          const row = {
            id: `msg_${uuid}_${sequence}`,
            sequence,
            text,
            channel: "hq/demo",
            by: { profile: "hq2" },
            createdAt: new Date(1_700_000_000_000 + 1_000 * sequence).toISOString(),
            labels: (label ? { work_delivery: label } : {}) as Record<string, string>,
            ...(sequence > 1 ? { threadId, parentId: threadId } : {}),
          };
          rows.push(row);
          return row;
        };
        add("Demo helper thread");
        add(current[1]!, key); // Legacy part 2 with bare pass key
        const writes = new Map<string, (typeof rows)[number]>();

        const router = new BoardRouter({
          boardConfig: {
            url: "https://api.vercel.com/v1/messageboard/boards/brd_11111111-1111-1111-1111-111111111111?teamId=team_fixture",
          },
          useDirectHttp: true,
          tokenProvider: () => "fixture",
          fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            const path = new URL(String(input)).pathname;
            if (init?.method === "POST") {
              const { text, labels, idempotencyKey } = JSON.parse(String(init.body)) as {
                text: string;
                labels: Record<string, string>;
                idempotencyKey: string;
              };
              const isFirstPart = labels.work_delivery === key;
              if (isFirstPart && mode === "unwritten") return new Response("{}", { status: 503 });
              const row = add(text, labels.work_delivery);
              writes.set(idempotencyKey, row);
              if (isFirstPart && mode === "written-ack-lost") {
                return new Response("{}", { status: 503 });
              }
              return Response.json({ message: row });
            }
            if (path.endsWith("/messages")) return Response.json({ messages: rows, cursor: null });
            if (path.endsWith("/channels")) {
              return Response.json({ channels: [{ id: "C", name: "hq/demo" }] });
            }
            return Response.json({ thread: { channelId: "C", messageCount: rows.length } });
          }) as typeof fetch,
          runner: async (_cmd, args) => {
            if (args[1] !== "reply") throw new Error("unexpected CLI call");
            const label = args[args.indexOf("--label") + 1]!.split("=")[1]!;
            const idempotencyKey = args[args.indexOf("--idempotency-key") + 1]!;
            const message = writes.get(idempotencyKey) ?? add(args[3]!, label);
            writes.set(idempotencyKey, message);
            return { stdout: JSON.stringify({ message }), stderr: "" };
          },
        });
        Object.assign(d, {
          boardRouter: router,
          inFlightWorkDeliveryLegs: new Set<string>(),
          log() {},
          broadcast() {},
          saveState() {},
        });
        const session = { id: "example", work: { workId: "w-demo", helperThreadId: threadId } };
        const pass: Record<string, unknown> = {
          passSeq: 2,
          resultPostAttemptedAt: new Date().toISOString(),
        };
        let premature = false;
        for (let i = 0; i < 2; i++) {
          await d.deliverDaemonWorkBoardLeg(session, pass, "helper", threadId, makeReport(2));
          if (pass.resultPostedAt && !current.every((part) => rows.some((r) => r.text === part))) {
            premature = true;
          }
        }
        const posted = rows.filter(
          (r) => r.labels.work_delivery === key || r.labels.work_delivery === `${key}:part2`,
        );
        expect(premature).toBe(false);
        expect(pass.resultPostedAt).toBeTruthy();
        expect(posted).toHaveLength(current.length);
        expect(current.every((part) => posted.some((r) => r.text === part))).toBe(true);
      }
    });
  });
});
