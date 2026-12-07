import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { runCli } from "../src/cli/index.js";
import { createEmptyWorkspaceState, teamConversationId } from "../src/shared/workspace.js";
import { resolveComposerAudience } from "../src/tui/redesign/model.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

/**
 * Controllable protocol child so tests can hold a turn open (keeping `activeBoardThreadIds` live
 * while the agent calls `hq2 send`) or complete turns immediately on demand.
 */
class ControllableProtocolChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly receivedMessages: string[] = [];
  private autoComplete: boolean;
  private pendingCompleters: Array<() => void> = [];

  constructor(options?: { autoComplete?: boolean }) {
    super();
    this.autoComplete = options?.autoComplete ?? true;
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { message?: { content?: string } };
          if (parsed.message?.content) {
            this.receivedMessages.push(parsed.message.content);
          }
        } catch {
          // ignore
        }
        const finish = () => {
          this.stdout.write(
            `${JSON.stringify({
              type: "result",
              subtype: "success",
              session_id: "claude-sid-test",
              result: "ack",
            })}\n`,
          );
        };
        if (this.autoComplete) {
          queueMicrotask(finish);
        } else {
          this.pendingCompleters.push(finish);
        }
      }
    });
  }

  setAutoComplete(value: boolean): void {
    this.autoComplete = value;
  }

  completeOne(): void {
    const fn = this.pendingCompleters.shift();
    if (fn) fn();
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("close", 0, null);
    return true;
  }
}

interface MockBoardRecord {
  id: string;
  kind: "post" | "reply";
  channel: string;
  threadId?: string;
  text: string;
  asProfile?: string;
}

function createFakeTmux(hq2Home: string): TmuxController {
  return {
    ensureConfig: () => join(hq2Home, "tmux.conf"),
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    capturePane: async () => "",
    sendText: async () => {},
    sendKey: async () => {},
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
  } as unknown as TmuxController;
}

function createHarness(options?: {
  holdReply?: () => Promise<void>;
  boardConfigured?: boolean;
  failBoardWrites?: boolean | ((op: "post" | "reply") => boolean);
  chatterMaxWakeups?: number;
}) {
  const hq2Home = mkdtempSync(join(tmpdir(), "hq2-send-threads-"));
  cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));

  const holdSessionIds = new Set<string>();
  const boardRecords: MockBoardRecord[] = [];
  const threadChannels = new Map<string, string>();
  let nextNum = 1;

  const shouldFail = (op: "post" | "reply") =>
    typeof options?.failBoardWrites === "function"
      ? options.failBoardWrites(op)
      : Boolean(options?.failBoardWrites);

  const boardRouter = new BoardRouter({
    boardConfig:
      options?.boardConfigured === false ? {} : { scope: "acme", name: "eng" },
    chatterMaxWakeups: options?.chatterMaxWakeups ?? 20,
    chatterWindowMs: 60_000,
    runner: async (_cmd, args) => {
      const sub = args[1];
      if (sub === "post") {
        if (shouldFail("post")) {
          throw new Error("Board offline: post failed (503)");
        }
        const channel = args[2]!;
        const text = args[3]!;
        const asIdx = args.indexOf("--as");
        const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
        const id = `msg_post_${nextNum++}`;
        threadChannels.set(id, channel);
        boardRecords.push({ id, kind: "post", channel, text, asProfile });
        return {
          stdout: JSON.stringify({
            id,
            channel,
            text,
            createdAt: new Date().toISOString(),
            by: asProfile ? { profile: asProfile } : { handle: "operator" },
          }),
          stderr: "",
        };
      }
      if (sub === "reply") {
        if (shouldFail("reply")) {
          throw new Error("Board offline: reply failed (503)");
        }
        const threadId = args[2]!;
        const text = args[3]!;
        const asIdx = args.indexOf("--as");
        const asProfile = asIdx >= 0 ? args[asIdx + 1] : undefined;
        const id = `msg_reply_${nextNum++}`;
        const channel = threadChannels.get(threadId) ?? "hq/core";
        boardRecords.push({ id, kind: "reply", channel, threadId, text, asProfile });
        await options?.holdReply?.();
        return {
          stdout: JSON.stringify({
            id,
            channel,
            threadId,
            parentId: threadId,
            text,
            createdAt: new Date().toISOString(),
            by: asProfile ? { profile: asProfile } : { handle: "operator" },
          }),
          stderr: "",
        };
      }
      // board read / poll
      return {
        stdout: JSON.stringify({
          messages: boardRecords.map((r) => ({
            id: r.id,
            channel: r.channel,
            ...(r.threadId ? { threadId: r.threadId, parentId: r.threadId } : {}),
            text: r.text,
            createdAt: new Date().toISOString(),
            by: r.asProfile ? { profile: r.asProfile } : { handle: "operator" },
          })),
          cursor: `c_${boardRecords.length}`,
        }),
        stderr: "",
      };
    },
  });
  boardRouter.setCursor("c_0");

  const childrenBySession = new Map<string, ControllableProtocolChild>();
  const spawnProtocolProcess: SpawnProcessFn = (_cmd, _args, opts) => {
    const sid = opts.env.HQ2_SESSION_ID ?? "unknown";
    const child = new ControllableProtocolChild({ autoComplete: !holdSessionIds.has(sid) });
    childrenBySession.set(sid, child);
    return child as unknown as ChildProcess;
  };

  const daemon = new Hq2Daemon({
    hq2Home,
    tmux: createFakeTmux(hq2Home),
    boardRouter,
    enableBoardPolling: false,
    enablePlugins: false,
    installGlobalHooks: false,
    watchdogIntervalMs: 60_000,
    spawnProtocolProcess,
  });
  cleanups.push(() => daemon.shutdown({ stopSessions: true }));

  return {
    hq2Home,
    daemon,
    boardRouter,
    boardRecords,
    threadChannels,
    childrenBySession,
    holdSessionIds,
  };
}

describe("agent-to-agent `hq2 send` channel thread replies (#912 / #920 / #921)", () => {
  it("inherits a single active wakeup thread, posts a reply (no new root), wakes ONLY the target ONCE, and does not double-wake on poll", async () => {
    const {
      daemon,
      boardRouter,
      boardRecords,
      threadChannels,
      childrenBySession,
      holdSessionIds,
      hq2Home,
    } = createHarness();
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    holdSessionIds.add(alice.id);
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });
    const carol = await daemon.createSession({
      name: "carol",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-carol",
    });

    threadChannels.set("msg_work_1", team.boardChannel);

    // Wake alice on work thread msg_work_1 (alice stays mid-turn with autoComplete=false)
    const wakeAlice = await daemon.sendWakeupToSession(alice.id, {
      id: "w1",
      threadId: "msg_work_1",
      channel: team.boardChannel,
      reason: "human_reply",
      summary: "Investigate flaky parser",
      author: "meir",
      messageId: "msg_work_1",
      receivedAt: new Date().toISOString(),
    });
    expect(wakeAlice.delivered).toBe(true);
    const liveAlice = daemon.getSnapshot().sessions.find((s) => s.id === alice.id)!;
    expect(liveAlice.activeBoardThreadIds).toEqual(["msg_work_1"]);

    // While working in msg_work_1, alice sends to bob without --thread
    const res = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Can you verify the tokenizer edge case?",
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(res.delivered).toBe(true);
    expect(res.boardThreadId).toBe("msg_work_1");
    expect(res.boardMessageId).toBe("msg_reply_1");

    // Zero top-level posts, exactly one reply in msg_work_1 addressed to @hq2/core-bob
    expect(boardRecords.filter((r) => r.kind === "post")).toHaveLength(0);
    expect(boardRecords.filter((r) => r.kind === "reply")).toHaveLength(1);
    expect(boardRecords[0]).toMatchObject({
      kind: "reply",
      threadId: "msg_work_1",
      asProfile: "core-alice",
      text: "@hq2/core-bob Can you verify the tokenizer edge case?",
    });

    // Bob wakes ONCE with standard Board reply instruction (not `hq2 send`)
    const bobChild = childrenBySession.get(bob.id)!;
    expect(bobChild.receivedMessages).toHaveLength(1);
    expect(bobChild.receivedMessages[0]).toContain("msg_work_1");
    expect(bobChild.receivedMessages[0]).toContain("Can you verify the tokenizer edge case?");
    expect(bobChild.receivedMessages[0]).toContain("board reply msg_work_1");
    expect(bobChild.receivedMessages[0]).not.toContain("hq2 send ");

    // Carol (unaddressed idle teammate) is NOT woken at all
    expect(childrenBySession.get(carol.id)).toBeUndefined();

    // Subsequent Board poll sees the reply in seenMessageIds -> MUST NOT wake bob a second time (or carol)
    const poll = await boardRouter.pollOnce(
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
    );
    expect(poll.wakeups).toHaveLength(0);
    expect(bobChild.receivedMessages).toHaveLength(1);
    expect(childrenBySession.get(carol.id)).toBeUndefined();
  });

  it("overrides active wakeup thread when explicit --thread is provided (including via CLI)", async () => {
    const { daemon, boardRecords, threadChannels, childrenBySession, holdSessionIds, hq2Home } =
      createHarness();
    await daemon.start({ listenSocket: true });

    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    holdSessionIds.add(alice.id);
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });

    threadChannels.set("msg_active_1", team.boardChannel);
    threadChannels.set("msg_override_99", team.boardChannel);

    await daemon.sendWakeupToSession(alice.id, {
      id: "w1",
      threadId: "msg_active_1",
      channel: team.boardChannel,
      reason: "mention",
      summary: "Work on active thread",
      receivedAt: new Date().toISOString(),
    });

    // Direct RPC override
    const res = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Posting in explicit thread instead",
      threadId: "msg_override_99",
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(res.delivered).toBe(true);
    expect(res.boardThreadId).toBe("msg_override_99");
    expect(boardRecords).toHaveLength(1);
    expect(boardRecords[0]).toMatchObject({
      kind: "reply",
      threadId: "msg_override_99",
    });

    // CLI `--thread` flag forwards threadId over RPC
    const prevHome = process.env.HQ2_HOME;
    const prevSocket = process.env.HQ2_SOCKET;
    const prevSid = process.env.HQ2_SESSION_ID;
    process.env.HQ2_HOME = hq2Home;
    process.env.HQ2_SOCKET = daemon.socketPath;
    process.env.HQ2_SESSION_ID = alice.id;
    try {
      await runCli(["send", "bob", "CLI explicit thread reply", "--thread", "msg_override_99"]);
    } finally {
      if (prevHome === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHome;
      if (prevSocket === undefined) delete process.env.HQ2_SOCKET;
      else process.env.HQ2_SOCKET = prevSocket;
      if (prevSid === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevSid;
    }
    await new Promise((r) => setTimeout(r, 30));

    expect(boardRecords).toHaveLength(2);
    expect(boardRecords[1]).toMatchObject({
      kind: "reply",
      threadId: "msg_override_99",
      text: "@hq2/core-bob CLI explicit thread reply",
    });
    expect(childrenBySession.get(bob.id)!.receivedMessages).toHaveLength(2);
  });

  it("rejects agentSend when a batched wakeup gave 2+ distinct active threads and --thread is omitted, posting nothing", async () => {
    const { daemon, boardRecords, threadChannels, childrenBySession, holdSessionIds, hq2Home } =
      createHarness({ chatterMaxWakeups: 1 });
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    holdSessionIds.add(alice.id);
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });

    threadChannels.set("msg_initial", team.boardChannel);
    threadChannels.set("msg_alpha", team.boardChannel);
    threadChannels.set("msg_beta", team.boardChannel);

    // Start an initial turn on alice so the next 2 wakeups queue together
    await daemon.sendWakeupToSession(alice.id, {
      id: "w0",
      threadId: "msg_initial",
      channel: team.boardChannel,
      reason: "human_reply",
      summary: "Initial turn",
      receivedAt: new Date().toISOString(),
    });

    // Queue two distinct threads while alice is busy
    const q1 = await daemon.sendWakeupToSession(alice.id, {
      id: "w1",
      threadId: "msg_alpha",
      channel: team.boardChannel,
      reason: "mention",
      summary: "Alpha task",
      receivedAt: new Date().toISOString(),
    });
    const q2 = await daemon.sendWakeupToSession(alice.id, {
      id: "w2",
      threadId: "msg_beta",
      channel: team.boardChannel,
      reason: "mention",
      summary: "Beta task",
      receivedAt: new Date().toISOString(),
    });
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);

    // Complete initial turn -> drain/flush delivers batched wakeups for msg_alpha + msg_beta
    childrenBySession.get(alice.id)!.completeOne();
    await new Promise((r) => setTimeout(r, 30));
    await daemon.flushQueuedWakeups(alice.id);
    await new Promise((r) => setTimeout(r, 20));

    const liveAlice = daemon.getSnapshot().sessions.find((s) => s.id === alice.id)!;
    expect(liveAlice.activeBoardThreadIds).toEqual(["msg_alpha", "msg_beta"]);

    // Sending without --thread MUST reject listing both candidate thread IDs and post NOTHING
    await expect(
      daemon.agentSend({
        senderSessionId: alice.id,
        target: "bob",
        message: "Which thread does this belong to?",
      }),
    ).rejects.toThrow(/Multiple active threads.*msg_alpha.*msg_beta.*--thread/);

    expect(boardRecords).toHaveLength(0);
    expect(childrenBySession.get(bob.id)).toBeUndefined();

    // Passing explicit --thread succeeds (and the rejected call did NOT burn chatter budget!)
    const ok = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Putting this in alpha",
      threadId: "msg_alpha",
    });
    expect(ok.delivered).toBe(true);
    expect(ok.boardThreadId).toBe("msg_alpha");
    expect(boardRecords).toHaveLength(1);
    expect(boardRecords[0]).toMatchObject({ kind: "reply", threadId: "msg_alpha" });
  });

  it("lazily creates ONE standing coordination thread per team when idle and reuses it on all future sends", async () => {
    const { daemon, boardRecords, hq2Home } = createHarness();
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });

    // First send: creates ONE standing root post + 1 reply
    const r1 = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "First idle ping",
    });
    await new Promise((r) => setTimeout(r, 20));

    // Second & third sends: reuse the EXACT same standing thread ID (zero extra posts!)
    const r2 = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Second idle ping",
    });
    await new Promise((r) => setTimeout(r, 20));

    const r3 = await daemon.agentSend({
      senderSessionId: bob.id,
      target: "alice",
      message: "Third idle ping back",
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(r1.boardThreadId).toBeDefined();
    expect(r2.boardThreadId).toBe(r1.boardThreadId);
    expect(r3.boardThreadId).toBe(r1.boardThreadId);

    const posts = boardRecords.filter((r) => r.kind === "post");
    const replies = boardRecords.filter((r) => r.kind === "reply");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toContain("Team coordination thread (#core)");
    expect(replies).toHaveLength(3);
    expect(replies.every((r) => r.threadId === r1.boardThreadId)).toBe(true);

    // Persisted in WorkspaceState so future daemon runs reuse the same thread ID
    expect(daemon.workspaceStore.getStandingThreadId(teamConversationId(team.id))).toBe(
      r1.boardThreadId,
    );
  });

  it("routes cross-team and standalone guest sends to active invited thread when present, else recipient team's standing thread", async () => {
    const { daemon, boardRecords, threadChannels, holdSessionIds, hq2Home } = createHarness();
    await daemon.start({ listenSocket: false });

    const { team: teamA } = await daemon.createTeam({ name: "alpha", cwd: hq2Home, slots: [] });
    const { team: teamB } = await daemon.createTeam({ name: "beta", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: teamA.id,
      boardProfile: "alpha-alice",
    });
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: teamB.id,
      boardProfile: "beta-bob",
    });
    const solo = await daemon.createSession({
      name: "solo",
      harness: "claude",
      cwd: hq2Home,
      boardProfile: "solo-guest",
    });
    holdSessionIds.add(solo.id);

    // 1. Idle cross-team send (alpha/alice -> beta/bob) uses beta's standing coordination thread with alpha-alice attribution
    const crossIdle = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "beta/bob",
      message: "Cross-team idle question",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(crossIdle.delivered).toBe(true);
    expect(boardRecords.filter((r) => r.kind === "post")).toHaveLength(1);
    expect(boardRecords[0]).toMatchObject({
      kind: "post",
      channel: teamB.boardChannel,
      asProfile: "alpha-alice",
    });
    expect(boardRecords[1]).toMatchObject({
      kind: "reply",
      threadId: crossIdle.boardThreadId,
      asProfile: "alpha-alice",
      text: "@hq2/beta-bob Cross-team idle question",
    });

    // 2. Idle standalone guest send (solo -> beta/bob) reuses beta's SAME standing coordination thread (no new root!)
    const soloIdle = await daemon.agentSend({
      senderSessionId: solo.id,
      target: "beta/bob",
      message: "Standalone idle note",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(soloIdle.boardThreadId).toBe(crossIdle.boardThreadId);
    expect(boardRecords.filter((r) => r.kind === "post")).toHaveLength(1);
    expect(boardRecords[2]).toMatchObject({
      kind: "reply",
      threadId: crossIdle.boardThreadId,
      asProfile: "solo-guest",
      text: "@hq2/beta-bob Standalone idle note",
    });

    // 3. Invited guest (solo woken in beta's work thread msg_beta_work) replies back into msg_beta_work!
    threadChannels.set("msg_beta_work", teamB.boardChannel);
    await daemon.sendWakeupToSession(solo.id, {
      id: "w-guest",
      threadId: "msg_beta_work",
      channel: teamB.boardChannel,
      reason: "mention",
      summary: "Please review PR",
      receivedAt: new Date().toISOString(),
    });

    const soloInvited = await daemon.agentSend({
      senderSessionId: solo.id,
      target: "beta/bob",
      message: "LGTM from guest review",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(soloInvited.boardThreadId).toBe("msg_beta_work");
    expect(boardRecords.filter((r) => r.kind === "post")).toHaveLength(1);
    expect(boardRecords[3]).toMatchObject({
      kind: "reply",
      threadId: "msg_beta_work",
      asProfile: "solo-guest",
      text: "@hq2/beta-bob LGTM from guest review",
    });
  });

  it("fails visibly on configured Board write failure and NEVER falls back to a hidden direct DM", async () => {
    const { daemon, childrenBySession, hq2Home } = createHarness({
      boardConfigured: true,
      failBoardWrites: true,
    });
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-alice",
    });
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "core-bob",
    });

    // Failing reply on explicit thread -> throws and NEVER sends hidden DM
    await expect(
      daemon.agentSend({
        senderSessionId: alice.id,
        target: "bob",
        message: "Should fail cleanly",
        threadId: "msg_existing_1",
      }),
    ).rejects.toThrow(/Board offline: reply failed/);
    expect(childrenBySession.get(bob.id)).toBeUndefined();

    // Failing standing-thread creation -> throws and NEVER sends hidden DM or persists bogus standing ID
    await expect(
      daemon.agentSend({
        senderSessionId: alice.id,
        target: "bob",
        message: "Should also fail cleanly",
      }),
    ).rejects.toThrow(/Board offline: post failed/);
    expect(childrenBySession.get(bob.id)).toBeUndefined();
    expect(daemon.workspaceStore.getStandingThreadId(teamConversationId(team.id))).toBeUndefined();
  });

  it("stores replies in shared local team thread when Board is NOT configured and wakes ONLY the addressed recipient once", async () => {
    const { daemon, childrenBySession, hq2Home } = createHarness({
      boardConfigured: false,
    });
    await daemon.start({ listenSocket: false });

    const { team } = await daemon.createTeam({ name: "local-team", cwd: hq2Home, slots: [] });
    const alice = await daemon.createSession({
      name: "alice",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "local-team-alice",
    });
    const bob = await daemon.createSession({
      name: "bob",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "local-team-bob",
    });
    const carol = await daemon.createSession({
      name: "carol",
      harness: "claude",
      cwd: hq2Home,
      teamId: team.id,
      boardProfile: "local-team-carol",
    });

    const convId = teamConversationId(team.id);

    // First send lazily creates ONE local standing coordination root + 1 reply
    const res1 = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Check local build script",
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(res1.delivered).toBe(true);
    expect(res1.boardThreadId).toMatch(/^local_/);
    expect(res1.boardMessageId).toMatch(/^local_/);

    const localMsgs1 = daemon.workspaceStore.getLocalMessages(convId);
    expect(localMsgs1).toHaveLength(2);
    expect(localMsgs1[0]!.id).toBe(res1.boardThreadId);
    expect(localMsgs1[0]!.text).toContain("Team coordination thread (#local-team)");
    expect(localMsgs1[1]).toMatchObject({
      id: res1.boardMessageId,
      threadId: res1.boardThreadId,
      parentId: res1.boardThreadId,
      text: "@hq2/local-team-bob Check local build script",
      by: { profile: "local-team-alice", name: "alice" },
    });

    // Bob wakes ONCE with local conversation `hq2 board reply local_...` instruction
    const bobChild = childrenBySession.get(bob.id)!;
    expect(bobChild.receivedMessages).toHaveLength(1);
    expect(bobChild.receivedMessages[0]).toContain(res1.boardThreadId!);
    expect(bobChild.receivedMessages[0]).toContain("Check local build script");
    expect(bobChild.receivedMessages[0]).toContain(`board reply ${res1.boardThreadId}`);
    expect(bobChild.receivedMessages[0]).not.toContain("hq2 send ");

    // Carol (idle unaddressed teammate) is NOT woken
    expect(childrenBySession.get(carol.id)).toBeUndefined();

    // Second send reuses the SAME local standing root (zero extra roots!)
    const res2 = await daemon.agentSend({
      senderSessionId: alice.id,
      target: "bob",
      message: "Follow-up on local build",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(res2.boardThreadId).toBe(res1.boardThreadId);
    const localMsgs2 = daemon.workspaceStore.getLocalMessages(convId);
    expect(localMsgs2).toHaveLength(3);
    expect(localMsgs2.filter((m) => !m.threadId)).toHaveLength(1);
    expect(bobChild.receivedMessages).toHaveLength(2);
    expect(childrenBySession.get(carol.id)).toBeUndefined();
  });

  it("keeps standalone-to-standalone direct sends (with no team and no thread) working cleanly without creating Board posts", async () => {
    const { daemon, boardRecords, childrenBySession, hq2Home } = createHarness({
      boardConfigured: true,
    });
    await daemon.start({ listenSocket: false });

    const solo1 = await daemon.createSession({
      name: "solo1",
      harness: "claude",
      cwd: hq2Home,
      boardProfile: "solo-one",
    });
    const solo2 = await daemon.createSession({
      name: "solo2",
      harness: "claude",
      cwd: hq2Home,
      boardProfile: "solo-two",
    });

    const res = await daemon.agentSend({
      senderSessionId: solo1.id,
      target: "solo2",
      message: "Direct solo ping",
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(res.delivered).toBe(true);
    expect(boardRecords).toHaveLength(0);
    expect(childrenBySession.get(solo2.id)!.receivedMessages).toHaveLength(1);
    expect(childrenBySession.get(solo2.id)!.receivedMessages[0]).toContain("Direct solo ping");
  });

  it("keeps writer, composer, and router recipient rules identical for quoted targets, extra addressees, and local blockquotes (astra 939)", async () => {
    // 1. Quoted target + additional addressee on hosted Board
    for (const kind of ["quoted-target", "additional-addressee"] as const) {
      const { daemon, hq2Home, boardRecords, childrenBySession } = createHarness({
        boardConfigured: true,
      });
      await daemon.start({ listenSocket: false });
      const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
      const alice = await daemon.createSession({
        name: "alice",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-alice",
      });
      const bob = await daemon.createSession({
        name: "bob",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-bob",
      });
      const carol = await daemon.createSession({
        name: "carol",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-carol",
      });
      const sessions = [alice, bob, carol];

      const body =
        kind === "quoted-target"
          ? "Example only: `@hq2/core-bob`. Is this correct?"
          : "@hq2/core-carol could you check too?";
      const sent = await daemon.agentSend({
        senderSessionId: alice.id,
        target: "bob",
        threadId: "work",
        message: body,
      });
      expect(sent.delivered).toBe(true);
      expect(boardRecords).toHaveLength(1);
      const stored = boardRecords[0]!;

      const freshReader = new BoardRouter();
      const decisions = freshReader.evaluateWakeups(
        [
          {
            id: stored.id,
            threadId: "work",
            channel: team.boardChannel,
            text: stored.text,
            by: { profile: "core-alice" },
            createdAt: new Date().toISOString(),
          },
        ],
        sessions,
        [team],
      );
      const routerNames = sessions
        .filter((s) => decisions.some((d) => d.sessionId === s.id))
        .map((s) => s.name);
      await new Promise((r) => setTimeout(r, 30));
      const deliveredNames = sessions
        .filter((s) => (childrenBySession.get(s.id)?.receivedMessages.length ?? 0) > 0)
        .map((s) => s.name);

      expect(routerNames).toEqual(kind === "quoted-target" ? ["bob"] : ["bob", "carol"]);
      expect(deliveredNames).toEqual(routerNames);
    }

    // 2. Local human post with quoted handle keeps composer preview AND local delivery on point person
    {
      const { daemon, hq2Home } = createHarness({ boardConfigured: false });
      await daemon.start({ listenSocket: false });
      const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
      const alice = await daemon.createSession({
        name: "alice",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-alice",
      });
      const bob = await daemon.createSession({
        name: "bob",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-bob",
      });
      const carol = await daemon.createSession({
        name: "carol",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-carol",
      });
      const sessions = [alice, bob, carol];
      const snapshot = daemon.getSnapshot();
      const workspace = snapshot.workspace ?? createEmptyWorkspaceState();

      const quotedDraft = "Compare the example below.\n\n> @hq2/core-carol";
      const plainPreview = resolveComposerAudience({
        target: { kind: "team", teamId: team.id },
        draft: "Compare the example below.",
        isThread: false,
        snapshot,
        workspace,
      });
      const quotedPreview = resolveComposerAudience({
        target: { kind: "team", teamId: team.id },
        draft: quotedDraft,
        isThread: false,
        snapshot,
        workspace,
      });
      const res = await daemon.sendLocalConversationPost({
        conversationId: teamConversationId(team.id),
        text: quotedDraft,
      });
      const woken = sessions
        .filter(
          (s) =>
            res.deliveredSessionIds.includes(s.id) || res.queuedSessionIds.includes(s.id),
        )
        .map((s) => s.name);
      expect(quotedPreview.compactLabel).toBe(plainPreview.compactLabel);
      expect(woken).toEqual(["alice"]);
    }
  });

  it.each(["poll first", "receipt first"] as const)(
    "delivers exactly once per recipient when Board polling overlaps a delayed send receipt (astra 944): %s",
    async (order) => {
      let release!: () => void;
      let staged!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const ready = new Promise<void>((r) => {
        staged = r;
      });
      const { daemon, hq2Home, boardRouter, boardRecords, childrenBySession } = createHarness({
        holdReply: async () => {
          staged();
          await gate;
        },
      });
      const poll = async () => {
        const s = daemon.getSnapshot();
        const res = await boardRouter.pollOnce(s.sessions, s.teams);
        (daemon as unknown as { dispatchBoardWakeupBatch: (w: typeof res.wakeups) => void }).dispatchBoardWakeupBatch(
          res.wakeups,
        );
      };

      await daemon.start({ listenSocket: false });
      const { team } = await daemon.createTeam({ name: "core", cwd: hq2Home, slots: [] });
      const alice = await daemon.createSession({
        name: "alice",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-alice",
      });
      const bob = await daemon.createSession({
        name: "bob",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-bob",
      });
      const carol = await daemon.createSession({
        name: "carol",
        harness: "claude",
        cwd: hq2Home,
        teamId: team.id,
        boardProfile: "core-carol",
      });
      await poll();

      const send = daemon.agentSend({
        senderSessionId: alice.id,
        target: "bob",
        threadId: "work",
        message: "Check these docs @hq2/core-carol",
      });
      await Promise.race([
        ready,
        send.then((r) => {
          throw new Error(`Unexpected early receipt ${JSON.stringify(r)}`);
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error("no staged reply")), 2000)),
      ]);
      const wait = () => new Promise((r) => setTimeout(r, 50));
      if (order === "poll first") {
        await poll();
        await wait();
      }
      release();
      const res = await send;
      await wait();
      await poll();
      await wait();

      const bobTimes =
        childrenBySession
          .get(bob.id)
          ?.receivedMessages.filter((x) => x.includes("Check these docs")).length ?? 0;
      const carolTimes =
        childrenBySession
          .get(carol.id)
          ?.receivedMessages.filter((x) => x.includes("Check these docs")).length ?? 0;
      expect(boardRecords).toHaveLength(1);
      expect(res.delivered).toBe(true);
      expect(bobTimes).toBe(1);
      expect(carolTimes).toBe(1);
      expect(daemon.getSnapshot().sessions.find((x) => x.id === bob.id)?.queuedWakeups).toHaveLength(0);
      expect(daemon.getSnapshot().sessions.find((x) => x.id === carol.id)?.queuedWakeups).toHaveLength(0);
    },
  );
});
