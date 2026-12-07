import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import {
  filterUnmatchedOptimisticEntries,
  findServerEchoForEntry,
} from "../src/tui/redesign/optimistic-send.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

const ESC = "\x1b";
const DOWN = "\x1b[B";
const WHEN = "2026-11-20T08:01:00Z";
const TEAM = { id: "t", name: "atlas", boardChannel: "hq/atlas", createdAt: WHEN };
const TEAM_B = { id: "b", name: "zeta", boardChannel: "hq/zeta", createdAt: WHEN };
const HOST: BoardMessage = {
  id: "root",
  text: "Initial root",
  channel: TEAM.boardChannel,
  by: { profile: "atlas-ella" },
  createdAt: WHEN,
};

async function keys(tui: RenderedTui, ...seq: string[]) {
  for (const s of seq) {
    tui.stdin.write(s);
    await tui.settle();
  }
}

function makeAgent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    model: "claude-sonnet-4-6",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: WHEN,
    lastActivityAt: WHEN,
    ...opts,
  };
}

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  const ws = createEmptyWorkspaceState();
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [],
    teams: [],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    pluginViews: [],
    plugins: [],
    workspace: ws,
    artifacts: [],
    ...overrides,
  };
}

function mkSummary(m: BoardMessage): BoardThreadSummary {
  return {
    id: m.id,
    title: m.text,
    rootText: m.text,
    preview: m.text,
    channel: m.channel,
    authorLabel: m.by?.name || "ella",
    isHuman: !m.by?.profile,
    createdAt: m.createdAt ?? WHEN,
    updatedAt: m.createdAt ?? WHEN,
    labels: m.labels ?? {},
    replyCount: 0,
  };
}

function makeBackend(
  snap: DaemonSnapshot,
  overrides: Partial<WorkspaceRedesignBackend> = {},
): WorkspaceRedesignBackend & { emit: (event: DaemonEvent) => void } {
  const listeners = new Set<(event: DaemonEvent) => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (event: DaemonEvent) => {
      for (const l of listeners) l(event);
    },
    getSnapshot: async () => snap,
    capturePane: async () => "",
    getTranscript: async (sessionId) => ({
      sessionId,
      items: [],
      queuedMessages: [],
    }),
    sendInput: async () => {},
    respondInteraction: async () => ({ ok: true }),
    createSession: async () => snap.sessions[0]!,
    createTeam: async () => ({ team: snap.teams[0]!, sessions: [] }),
    addTeamMember: async () => snap.sessions[0]!,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => snap.sessions[0]!,
    attachSession: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    setLastConversation: async () => {},
    markActivityRead: async () => {},
    listBoardChannels: async () => [],
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    postBoardMessage: async () => null,
    replyBoardThread: async () => null,
    listTemplates: async () => [],
    listAllTemplates: async () => ({ team: [], system: [] }),
    ...overrides,
  } as WorkspaceRedesignBackend & { emit: (event: DaemonEvent) => void };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (v: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("optimistic send receipt reservation, uncached echo check & thread decision retry", () => {
  it("excludes reserved receipt IDs from pending correlation and null-receipt echo lookup", () => {
    const entry = {
      message: {
        id: "__optimistic__:2",
        channel: TEAM.boardChannel,
        text: "MINTPEAR",
        by: { name: "you" },
        createdAt: WHEN,
      },
      pending: true,
      baselineServerIds: new Set(["root"]),
    };
    const server = [
      { id: "root", text: "Initial root", isHuman: false },
      { id: "msg-first", text: "MINTPEAR", isHuman: true, authorHandle: "reader-one" },
    ];
    const reserved = new Set(["msg-first"]);

    expect(filterUnmatchedOptimisticEntries([entry], server, reserved, "reader-one")).toHaveLength(1);
    expect(findServerEchoForEntry(entry, server, reserved, "reader-one")).toBeNull();

    // A genuinely new second server message from the verified author matches cleanly
    const withSecond = [
      ...server,
      { id: "msg-second", text: "MINTPEAR", isHuman: true, authorHandle: "reader-one" },
    ];
    expect(filterUnmatchedOptimisticEntries([entry], withSecond, reserved, "reader-one")).toHaveLength(0);
    expect(findServerEchoForEntry(entry, withSecond, reserved, "reader-one")?.id).toBe("msg-second");

    // Unknown signed-in author, colleague author, generic author, or ambiguous 2+ matches MUST return null (astra 919)
    expect(findServerEchoForEntry(entry, withSecond, reserved, null)).toBeNull();
    expect(findServerEchoForEntry(entry, withSecond, reserved, "reader-two")).toBeNull();
    expect(
      findServerEchoForEntry(
        entry,
        [{ id: "msg-anon", text: "MINTPEAR", isHuman: true, authorHandle: "human" }],
        reserved,
        "reader-one",
      ),
    ).toBeNull();
    expect(
      findServerEchoForEntry(
        entry,
        [
          ...withSecond,
          { id: "msg-third", text: "MINTPEAR", isHuman: true, authorHandle: "reader-one" },
        ],
        reserved,
        "reader-one",
      ),
    ).toBeNull();
  });

  it("pre-claims server IDs for confirmed entries regardless of order in entries", () => {
    const pendingFirst = {
      message: {
        id: "__optimistic__:1",
        channel: TEAM.boardChannel,
        text: "DUP",
        by: { name: "you" },
        createdAt: WHEN,
      },
      pending: true,
      baselineServerIds: new Set(["root"]),
    };
    const confirmedSecond = {
      message: {
        id: "msg-b",
        channel: TEAM.boardChannel,
        text: "DUP",
        by: { name: "you" },
        createdAt: WHEN,
      },
      pending: false,
      confirmedId: "msg-b",
      baselineServerIds: new Set(["root"]),
    };
    const server = [
      { id: "root", text: "Initial root", isHuman: false },
      { id: "msg-b", text: "DUP", isHuman: true },
    ];

    const unmatched = filterUnmatchedOptimisticEntries([pendingFirst, confirmedSecond], server);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.message.id).toBe("__optimistic__:1");
  });

  it.each(["channel", "thread"] as const)(
    "distinguishes a late echo of send #1 from an unconfirmed second identical send in %s",
    async (where) => {
      const sent = "MINTPEAR";
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      // Two roots in the channel case so the team page opens on the list rather than auto-entering a lone thread.
      const secondHost: BoardMessage = {
        ...HOST,
        id: "root-2",
        text: "Second root",
        createdAt: "2026-11-20T08:02:00Z",
      };
      const roots: BoardMessage[] = where === "channel" ? [HOST, secondHost] : [HOST];
      const replies: BoardMessage[] = [];
      const firstAck: BoardMessage = {
        id: "msg-first-ack",
        threadId: where === "thread" ? HOST.id : undefined,
        channel: TEAM.boardChannel,
        text: sent,
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:00Z",
      };
      const secondWrite = deferred<BoardMessage | null>();
      let writes = 0;
      const send = vi.fn(async () => (++writes === 1 ? firstAck : await secondWrite.promise));
      const backend = makeBackend(snap, {
        listBoardThreads: async () => roots.map(mkSummary),
        readBoardThread: async () => ({ root: HOST, replies: [...replies] }),
        postBoardMessage: send,
        replyBoardThread: send,
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, `${sent}\r`);
        expect(tui.lastFrame().split(sent).length - 1).toBe(1);

        await keys(tui, `${sent}\r`);
        expect(send).toHaveBeenCalledTimes(2);
        expect(tui.lastFrame().split(sent).length - 1).toBe(2);

        // First send's server row finally lands right as the second send resolves to null
        (where === "channel" ? roots : replies).push(firstAck);
        secondWrite.resolve(null);
        await tui.settle();
        await tui.settle();

        expect(tui.lastFrame()).toContain("unconfirmed");
        expect(tui.lastFrame().split(sent).length - 1).toBe(2);
      } finally {
        await tui.unmount();
      }
    },
  );

  it("uses uncached BoardRouter channel check on null-receipt new thread post and warns if read fails (astra 904)", async () => {
    const { BoardRouter } = await import("../src/daemon/board-router.js");
    const sent = "FRESH_THREAD_CHECK";
    const secondHost: BoardMessage = {
      ...HOST,
      id: "root-2",
      text: "Second root",
      createdAt: "2026-11-20T08:02:00Z",
    };

    // Case 1: 3s channel cache is warm; postBoardMessage stores thread and returns null ->
    // fresh:true check sees the stored thread from the signed-in author and does NOT falsely warn or restore the draft.
    {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "reader-one",
          vercelUserId: "Aa12Bb34Cc56Dd78Ee90Ff12",
          availableTeams: [],
          checkedAt: WHEN,
        },
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const roots: BoardMessage[] = [HOST, secondHost];
      let reads = 0;
      const router = new BoardRouter({
        runner: async (_cmd, args) => {
          if (args[1] === "read") {
            reads += 1;
            return { stdout: JSON.stringify(roots), stderr: "" };
          }
          if (args[1] === "post") {
            roots.push({
              id: "stored-thread-1",
              channel: TEAM.boardChannel,
              text: sent,
              by: { handle: "Aa12Bb34Cc56Dd78Ee90Ff12", name: "reader-one" },
              createdAt: "2026-12-07T11:31:00Z",
            });
            return { stdout: "{}", stderr: "" };
          }
          throw new Error(`unexpected Board op ${args[1]}`);
        },
      });
      // Pre-warm the target channel's 3s cache
      await router.listThreads({ channel: TEAM.boardChannel });
      const cachedReads = reads;
      await router.listThreads({ channel: TEAM.boardChannel });
      expect(reads).toBe(cachedReads);

      const backend = makeBackend(snap, {
        listBoardThreads: (channel, opts) =>
          router.listThreads({ channel, fresh: opts?.fresh, throwOnError: opts?.throwOnError }),
        postBoardMessage: (channel, text) => router.postMessage({ channel, text }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        const readsBeforePost = reads;
        await keys(tui, `${sent}\r`);
        await tui.settle();
        expect(reads).toBeGreaterThan(readsBeforePost);
        expect(tui.lastFrame()).toContain(sent);
        expect(tui.lastFrame()).not.toContain("Delivery unconfirmed");
      } finally {
        await tui.unmount();
      }
    }

    // Case 2: Uncached channel check throws -> distinguishes failed read from stored thread,
    // restores draft, and warns Delivery unconfirmed.
    {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const roots: BoardMessage[] = [HOST, secondHost];
      let failFreshRead = false;
      const router = new BoardRouter({
        runner: async (_cmd, args) => {
          if (args[1] === "read") {
            if (failFreshRead && args[2] === TEAM.boardChannel) {
              throw new Error("board offline");
            }
            return { stdout: JSON.stringify(roots), stderr: "" };
          }
          if (args[1] === "post") {
            failFreshRead = true;
            return { stdout: "{}", stderr: "" };
          }
          throw new Error(`unexpected Board op ${args[1]}`);
        },
      });
      const backend = makeBackend(snap, {
        listBoardThreads: (channel, opts) =>
          router.listThreads({ channel, fresh: opts?.fresh, throwOnError: opts?.throwOnError }),
        postBoardMessage: (channel, text) => router.postMessage({ channel, text }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, `${sent}\r`);
        await tui.settle();
        expect(tui.lastFrame()).toContain("Delivery unconfirmed");
        expect(tui.lastFrame()).toContain(sent);
      } finally {
        await tui.unmount();
      }
    }
  });

  it("keeps failed thread decision settlement scoped to its decision thread when switching to another team (review 486, astra 883)", async () => {
    const decisionRoot: BoardMessage = {
      ...HOST,
      id: "dec_thread_1",
      text: "Ship release 2.0?",
      labels: { status: "open", request: "decision" },
    };
    const zetaRoot1: BoardMessage = {
      id: "zeta_1",
      channel: TEAM_B.boardChannel,
      text: "Zeta thread one",
      by: { profile: "zeta-wayne" },
      createdAt: WHEN,
    };
    const zetaRoot2: BoardMessage = {
      id: "zeta_2",
      channel: TEAM_B.boardChannel,
      text: "Zeta thread two",
      by: { profile: "zeta-wayne" },
      createdAt: "2026-11-20T08:02:00Z",
    };
    const snap = makeSnapshot({
      teams: [TEAM, TEAM_B],
      sessions: [
        makeAgent("s1", "ella", { teamId: TEAM.id, boardProfile: "atlas-ella" }),
        makeAgent("s2", "wayne", { teamId: TEAM_B.id, boardProfile: "zeta-wayne" }),
      ],
    });
    snap.workspace!.lastConversationId = `team:${TEAM.id}`;

    const settleAttempt1 = deferred<void>();
    const settleAttempt2 = deferred<void>();
    let settleCalls = 0;
    const markDecisionSettled = vi.fn(async () => {
      settleCalls += 1;
      if (settleCalls === 1) return settleAttempt1.promise;
      if (settleCalls === 2) return settleAttempt2.promise;
    });
    const replies: BoardMessage[] = [];
    const replyBoardThread = vi.fn(async (tid: string, text: string) => {
      const msg: BoardMessage = {
        id: "dec_reply_1",
        threadId: tid,
        channel: TEAM.boardChannel,
        text,
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:00Z",
      };
      replies.push(msg);
      return msg;
    });
    const postBoardMessage = vi.fn(async (ch: string, text: string) => ({
      id: "zeta_post_1",
      channel: ch,
      text,
      by: { name: "you" },
      createdAt: "2026-12-07T11:32:00Z",
    }));

    const backend = makeBackend(snap, {
      listBoardThreads: async (ch) => {
        const all = [decisionRoot, zetaRoot1, zetaRoot2].map(mkSummary);
        return ch ? all.filter((t) => t.channel === ch) : all;
      },
      readBoardThread: async (tid) =>
        tid === decisionRoot.id ? { root: decisionRoot, replies: [...replies] } : null,
      replyBoardThread,
      markDecisionSettled,
      postBoardMessage,
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 156, rows: 38 },
    );
    try {
      await tui.settle();
      // #atlas has one thread (the open decision), so it lands directly in the decision thread
      await keys(tui, "Approved\r");
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(markDecisionSettled).toHaveBeenCalledTimes(1);

      // Navigate back to sidebar and open #zeta BEFORE settlement fails (Esc -> team page -> Esc -> sidebar -> Down to #zeta -> Enter)
      await keys(tui, ESC, ESC, ESC);
      // Move down past ella (agent under #atlas) to #zeta
      await keys(tui, DOWN, DOWN, "\r");
      await keys(tui, "ZETA_DRAFT");
      expect(tui.lastFrame()).toContain("ZETA_DRAFT");

      // Now fail both automatic settlement attempts for #atlas's decision
      settleAttempt1.reject(new Error("settle down"));
      await tui.settle();
      settleAttempt2.reject(new Error("settle still down"));
      await tui.settle();

      // #zeta draft MUST stay intact and Enter posts ZETA_DRAFT to #zeta (never hijacked!)
      expect(tui.lastFrame()).toContain("ZETA_DRAFT");
      await keys(tui, "\r");
      await tui.settle();
      expect(postBoardMessage).toHaveBeenCalledWith(TEAM_B.boardChannel, "ZETA_DRAFT");

      // Return to #atlas (which reopens its lone decision thread) -> shows retry prompt, and Enter retries ONLY settlement!
      await keys(tui, ESC, ESC, "\x1b[A", "\x1b[A", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("retry marking as answered");
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(markDecisionSettled).toHaveBeenCalledTimes(3);
      expect(tui.lastFrame()).not.toContain("needs you");
    } finally {
      await tui.unmount();
    }
  });

  it("requires verified signed-in Board author attribution on null receipts for decision replies and new threads (astra 919)", async () => {
    const decisionRoot: BoardMessage = {
      ...HOST,
      id: "dec_attr_1",
      text: "Proceed with review?",
      labels: { status: "open", request: "decision" },
    };
    const otherRoot: BoardMessage = {
      ...HOST,
      id: "ordinary_attr_1",
      text: "Ordinary thread",
      createdAt: "2026-11-20T08:02:00Z",
    };

    // 1. Decision reply: colleague's identical "Yes" must NOT confirm reader-one's null-receipt send or settle decision
    const legacyIdFor = (w: "reader-one" | "reader-two") =>
      w === "reader-one" ? "Aa12Bb34Cc56Dd78Ee90Ff12" : "Gg12Hh34Ii56Jj78Kk90Ll12";
    for (const writer of ["reader-one", "reader-two"] as const) {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id, boardProfile: "atlas-ella" })],
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "reader-one",
          vercelUserId: legacyIdFor("reader-one"),
          availableTeams: [],
          checkedAt: WHEN,
        },
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const replies: BoardMessage[] = [];
      const replyBoardThread = vi.fn(async (tid: string, text: string) => {
        replies.push({
          id: `persisted-${writer}`,
          threadId: tid,
          channel: TEAM.boardChannel,
          text,
          createdAt: "2026-12-07T13:00:00Z",
          by: { handle: legacyIdFor(writer), name: writer },
        });
        return null;
      });
      const markDecisionSettled = vi.fn(async () => {});
      const backend = makeBackend(snap, {
        listBoardThreads: async () => [mkSummary(decisionRoot)],
        readBoardThread: async () => ({ root: decisionRoot, replies: [...replies] }),
        replyBoardThread,
        markDecisionSettled,
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 140, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, "Yes\r");
        await tui.settle();
        if (writer === "reader-one") {
          expect(markDecisionSettled).toHaveBeenCalledTimes(1);
          expect(tui.lastFrame()).not.toContain("unconfirmed");
        } else {
          expect(markDecisionSettled).toHaveBeenCalledTimes(0);
          expect(tui.lastFrame()).toContain("unconfirmed");
          expect(tui.lastFrame()).toMatch(/needs you/);
        }
      } finally {
        await tui.unmount();
      }
    }

    // 2. New thread: colleague's identical "Daily update" must NOT clear reader-one's draft
    for (const writer of ["reader-one", "reader-two"] as const) {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id, boardProfile: "atlas-ella" })],
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "reader-one",
          vercelUserId: legacyIdFor("reader-one"),
          availableTeams: [],
          checkedAt: WHEN,
        },
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const list: BoardThreadSummary[] = [mkSummary(decisionRoot), mkSummary(otherRoot)];
      const postBoardMessage = vi.fn(async (_ch: string, text: string) => {
        list.push({
          ...mkSummary({
            id: `new-${writer}`,
            channel: TEAM.boardChannel,
            text,
            createdAt: new Date().toISOString(),
            by: { handle: legacyIdFor(writer), name: writer },
          }),
          authorLabel: legacyIdFor(writer),
          isHuman: true,
        });
        return null;
      });
      const backend = makeBackend(snap, {
        listBoardThreads: async () => list.slice(),
        postBoardMessage,
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 140, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, "Daily update\r");
        await tui.settle();
        expect(tui.lastFrame().includes("unconfirmed")).toBe(writer !== "reader-one");
      } finally {
        await tui.unmount();
      }
    }
  });

  it("matches exact opaque Vercel account IDs via boardAuth.vercelUserId on null receipts (astra 946, fable 949)", async () => {
    const idFor = (name: "reader-one" | "reader-two") =>
      name === "reader-one" ? "Aa12Bb34Cc56Dd78Ee90Ff12" : "Gg12Hh34Ii56Jj78Kk90Ll12";
    const decisionRoot: BoardMessage = {
      ...HOST,
      id: "dec_uid_1",
      text: "Proceed with review?",
      labels: { status: "open", request: "decision" },
    };
    const otherRoot: BoardMessage = {
      ...HOST,
      id: "ordinary_uid_1",
      text: "Ordinary thread",
      createdAt: "2026-11-20T08:02:00Z",
    };

    // Unit check: byte-for-byte match on userId, rejects colleague ID and case-mismatched ID
    const pendingEntry = {
      message: {
        id: "__optimistic_uid",
        channel: TEAM.boardChannel,
        text: "Yes",
        createdAt: WHEN,
      },
      baselineServerIds: new Set<string>(),
    };
    expect(
      findServerEchoForEntry(
        pendingEntry,
        [{ id: "s_me", text: "Yes", isHuman: true, authorHandle: idFor("reader-one") }],
        undefined,
        { userId: idFor("reader-one"), username: "reader-one" },
      )?.id,
    ).toBe("s_me");
    expect(
      findServerEchoForEntry(
        pendingEntry,
        [{ id: "s_other", text: "Yes", isHuman: true, authorHandle: idFor("reader-two") }],
        undefined,
        { userId: idFor("reader-one"), username: "reader-one" },
      ),
    ).toBeNull();
    expect(
      findServerEchoForEntry(
        pendingEntry,
        [{ id: "s_wrong_case", text: "Yes", isHuman: true, authorHandle: idFor("reader-one").toLowerCase() }],
        undefined,
        { userId: idFor("reader-one"), username: "reader-one" },
      ),
    ).toBeNull();
    expect(
      findServerEchoForEntry(
        pendingEntry,
        [{ id: "s_no_uid", text: "Yes", isHuman: true, authorHandle: idFor("reader-one") }],
        undefined,
        { userId: null, username: "reader-one" },
      ),
    ).toBeNull();
    // Username fallback is disabled when an exact account ID is present (astra 953)
    expect(
      findServerEchoForEntry(
        pendingEntry,
        [{ id: "s_username_only", text: "Yes", isHuman: true, authorHandle: "reader-one" }],
        undefined,
        { userId: idFor("reader-one"), username: "reader-one" },
      ),
    ).toBeNull();

    // 1. Rendered decision reply with exact boardAuth.vercelUserId (and username-only / different-id+same-username controls)
    for (const writer of ["reader-one", "reader-two", "username-only", "other-id-same-username"] as const) {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id, boardProfile: "atlas-ella" })],
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "reader-one",
          ...(writer === "username-only" ? {} : { vercelUserId: idFor("reader-one") }),
          availableTeams: [],
          checkedAt: WHEN,
        },
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const replies: BoardMessage[] = [];
      const replyBoardThread = vi.fn(async (tid: string, text: string) => {
        replies.push({
          id: `persisted-${writer}`,
          threadId: tid,
          channel: TEAM.boardChannel,
          text,
          createdAt: "2026-12-07T13:00:00Z",
          by:
            writer === "username-only"
              ? { handle: "reader-one", name: "reader-one" }
              : writer === "other-id-same-username"
                ? { handle: idFor("reader-two"), name: "reader-one" }
                : { handle: idFor(writer) },
        });
        return null;
      });
      const markDecisionSettled = vi.fn(async () => {});
      const backend = makeBackend(snap, {
        listBoardThreads: async () => [mkSummary(decisionRoot)],
        readBoardThread: async () => ({ root: decisionRoot, replies: [...replies] }),
        replyBoardThread,
        markDecisionSettled,
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 140, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, "Yes\r");
        await tui.settle();
        if (writer === "reader-one") {
          expect(markDecisionSettled).toHaveBeenCalledTimes(1);
          expect(tui.lastFrame()).not.toContain("unconfirmed");
        } else {
          expect(markDecisionSettled).toHaveBeenCalledTimes(0);
          expect(tui.lastFrame()).toContain("unconfirmed");
          expect(tui.lastFrame()).toMatch(/needs you/);
        }
      } finally {
        await tui.unmount();
      }
    }

    // 2. Rendered new thread with exact boardAuth.vercelUserId
    for (const writer of ["reader-one", "reader-two"] as const) {
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id, boardProfile: "atlas-ella" })],
        boardAuth: {
          state: "ready",
          vercelCliAvailable: true,
          vercelUser: "reader-one",
          vercelUserId: idFor("reader-one"),
          availableTeams: [],
          checkedAt: WHEN,
        },
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const list: BoardThreadSummary[] = [mkSummary(decisionRoot), mkSummary(otherRoot)];
      const postBoardMessage = vi.fn(async (_ch: string, text: string) => {
        list.push({
          ...mkSummary({
            id: `new-${writer}`,
            channel: TEAM.boardChannel,
            text,
            createdAt: new Date().toISOString(),
            by: { handle: idFor(writer) },
          }),
          authorLabel: idFor(writer),
          isHuman: true,
        });
        return null;
      });
      const backend = makeBackend(snap, {
        listBoardThreads: async () => list.slice(),
        postBoardMessage,
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 140, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, "Daily update\r");
        await tui.settle();
        expect(tui.lastFrame().includes("unconfirmed")).toBe(writer !== "reader-one");
      } finally {
        await tui.unmount();
      }
    }
  });
});
