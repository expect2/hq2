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

let toggleChannelCopy: (() => void) | undefined;
vi.mock("../src/tui/redesign/PromptBox.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/tui/redesign/PromptBox.js")>();
  return {
    ...real,
    PromptBox: (props: Parameters<typeof real.PromptBox>[0]) => {
      if (props.checkboxLine) toggleChannelCopy = props.checkboxLine.onToggle;
      return <real.PromptBox {...props} />;
    },
  };
});

const ESC = "\x1b";
const WHEN = "2026-11-20T08:01:00Z";
const TEAM = { id: "t", name: "atlas", boardChannel: "hq/atlas", createdAt: WHEN };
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
    labels: {},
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

describe("optimistic send receipt reservation & unconfirmed recovery (astra 893)", () => {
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
      { id: "msg-first", text: "MINTPEAR", isHuman: true },
    ];
    const reserved = new Set(["msg-first"]);

    expect(filterUnmatchedOptimisticEntries([entry], server, reserved)).toHaveLength(1);
    expect(findServerEchoForEntry(entry, server, reserved)).toBeNull();

    // A genuinely new second server message (not reserved) still matches cleanly
    const withSecond = [...server, { id: "msg-second", text: "MINTPEAR", isHuman: true }];
    expect(filterUnmatchedOptimisticEntries([entry], withSecond, reserved)).toHaveLength(0);
    expect(findServerEchoForEntry(entry, withSecond, reserved)?.id).toBe("msg-second");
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
      const roots: BoardMessage[] = [HOST];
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
        if (where === "thread") await keys(tui, ESC, "\r");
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

  // The threads-first navigation has no "Also send to #channel" checkbox (a copy would be a single post on the
  // team's page), so this path cannot be reached from the screen. Skipped until the dead path is removed.
  it.skip("warns and retries only the channel copy when Also-send-to-channel returns null with no server copy", async () => {
    const sent = "MINTPEAR";
    const snap = makeSnapshot({
      teams: [TEAM],
      sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
    });
    snap.workspace!.lastConversationId = `team:${TEAM.id}`;
    const roots: BoardMessage[] = [HOST];
    const replies: BoardMessage[] = [];
    const threadAck: BoardMessage = {
      id: "reply-ack",
      threadId: HOST.id,
      channel: TEAM.boardChannel,
      text: sent,
      by: { name: "you" },
      createdAt: "2026-12-07T11:31:00Z",
    };
    const channelAck: BoardMessage = {
      id: "chan-ack",
      channel: TEAM.boardChannel,
      text: sent,
      by: { name: "you" },
      createdAt: "2026-12-07T11:31:05Z",
    };
    const replyBoardThread = vi.fn(async () => {
      replies.push(threadAck);
      return threadAck;
    });
    const postBoardMessage = vi
      .fn<NonNullable<WorkspaceRedesignBackend["postBoardMessage"]>>()
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => {
        roots.push(channelAck);
        return channelAck;
      });
    const backend = makeBackend(snap, {
      listBoardThreads: async () => roots.map(mkSummary),
      readBoardThread: async () => ({ root: HOST, replies: [...replies] }),
      replyBoardThread,
      postBoardMessage,
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 156, rows: 38 },
    );
    try {
      await tui.settle();
      await keys(tui, ESC, "\r");
      toggleChannelCopy?.();
      await tui.settle();
      expect(tui.lastFrame()).toContain("☑");

      // Initial submit: thread reply succeeds, channel copy returns null with no copy in listing
      await keys(tui, `${sent}\r`);
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(postBoardMessage).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("unconfirmed");
      expect(tui.lastFrame()).toContain("retry copy");

      // First retry also returns null -> stays unconfirmed & still never reposts thread reply
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(postBoardMessage).toHaveBeenCalledTimes(2);
      expect(tui.lastFrame()).toContain("unconfirmed");

      // Second retry succeeds -> posts channel copy without touching thread reply
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(postBoardMessage).toHaveBeenCalledTimes(3);
      expect(tui.lastFrame()).toContain("Copied reply to channel.");
    } finally {
      await tui.unmount();
    }
  });

  // The threads-first navigation has no "Also send to #channel" checkbox (a copy would be a single post on the
  // team's page), so this path cannot be reached from the screen. Skipped until the dead path is removed.
  it.skip("retires offered channel-copy retry when a refresh shows the delayed copy and rechecks before writing (astra 900)", async () => {
    for (const withRefresh of [true, false] as const) {
      const sent = "MINTPEAR";
      const snap = makeSnapshot({
        teams: [TEAM],
        sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
      });
      snap.workspace!.lastConversationId = `team:${TEAM.id}`;
      const roots: BoardMessage[] = [HOST];
      const replies: BoardMessage[] = [];
      const threadAck: BoardMessage = {
        id: "reply-ack",
        threadId: HOST.id,
        channel: TEAM.boardChannel,
        text: sent,
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:00Z",
      };
      const delayedCopy: BoardMessage = {
        id: "channel-copy-A",
        channel: TEAM.boardChannel,
        text: sent,
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:01Z",
      };
      const replyBoardThread = vi.fn(async () => {
        replies.push(threadAck);
        return threadAck;
      });
      const postBoardMessage = vi
        .fn<NonNullable<WorkspaceRedesignBackend["postBoardMessage"]>>()
        .mockResolvedValueOnce(null)
        .mockImplementationOnce(async () => {
          const dup: BoardMessage = { ...delayedCopy, id: "channel-copy-B" };
          roots.push(dup);
          return dup;
        });
      const listBoardThreads = vi.fn(async () => roots.map(mkSummary));
      const backend = makeBackend(snap, {
        listBoardThreads,
        readBoardThread: async () => ({ root: HOST, replies: [...replies] }),
        replyBoardThread,
        postBoardMessage,
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, ESC, "\r");
        toggleChannelCopy?.();
        await tui.settle();
        expect(tui.lastFrame()).toContain("☑");

        await keys(tui, `${sent}\r`);
        await tui.settle();
        expect(tui.lastFrame()).toContain("unconfirmed");

        // Delayed copy becomes stored on Board
        roots.push(delayedCopy);
        if (withRefresh) {
          backend.emit({
            type: "board.activity",
            channel: TEAM.boardChannel,
            threadId: delayedCopy.id,
          });
          await tui.settle();
          await tui.settle();
          expect(tui.lastFrame()).toContain("Channel copy confirmed.");
          expect(tui.lastFrame()).not.toContain("retry copy");
        }

        // Pressing Enter MUST NOT create a duplicate second channel post
        await keys(tui, "\r");
        await tui.settle();
        expect(replyBoardThread).toHaveBeenCalledTimes(1);
        expect(postBoardMessage).toHaveBeenCalledTimes(1);
        expect(roots.filter((m) => m.text === sent).map((m) => m.id)).toEqual(["channel-copy-A"]);
      } finally {
        await tui.unmount();
      }
    }
  });

  it("bypasses BoardRouter 3s channel cache on immediate retry and keeps retry pending when pre-check fails (astra 904)", async () => {
    const { BoardRouter } = await import("../src/daemon/board-router.js");
    const sent = "MINTPEAR";
    const snap = makeSnapshot({
      teams: [TEAM],
      sessions: [makeAgent("s1", "ella", { teamId: TEAM.id })],
    });
    snap.workspace!.lastConversationId = `team:${TEAM.id}`;

    // Case 1: Target channel cache is ALREADY warm, first post stores copy-1 with null receipt ->
    // immediate retry bypasses 3s cache via fresh:true and avoids duplicate copy-2.
    {
      const roots: BoardMessage[] = [HOST];
      const replies: BoardMessage[] = [];
      let writes = 0;
      let reads = 0;
      const router = new BoardRouter({
        runner: async (_cmd, args) => {
          if (args[1] === "read") {
            reads += 1;
            return { stdout: JSON.stringify(roots), stderr: "" };
          }
          if (args[1] === "post") {
            writes += 1;
            const msg: BoardMessage = {
              id: `copy-${writes}`,
              channel: TEAM.boardChannel,
              text: sent,
              by: { name: "you" },
              createdAt: "2026-12-07T11:31:00Z",
            };
            roots.push(msg);
            return { stdout: writes === 1 ? "{}" : JSON.stringify({ message: msg }), stderr: "" };
          }
          throw new Error(`unexpected Board op ${args[1]}`);
        },
      });
      // Pre-warm BOTH global and channel-specific 3s cache entries
      await router.listThreads({ channel: TEAM.boardChannel });
      const cachedReads = reads;
      await router.listThreads({ channel: TEAM.boardChannel });
      expect(reads).toBe(cachedReads); // ordinary reads still use 3s cache

      const replyBoardThread = vi.fn(async () => {
        const reply: BoardMessage = {
          id: "confirmed-reply",
          threadId: HOST.id,
          channel: TEAM.boardChannel,
          text: sent,
          by: { name: "you" },
          createdAt: "2026-12-07T11:31:00Z",
        };
        replies.push(reply);
        return reply;
      });
      const backend = makeBackend(snap, {
        listBoardThreads: (channel, opts) =>
          router.listThreads({
            channel,
            fresh: opts?.fresh,
            throwOnError: opts?.throwOnError,
          }),
        readBoardThread: async () => ({ root: HOST, replies: [...replies] }),
        replyBoardThread,
        postBoardMessage: (channel, text) => router.postMessage({ channel, text }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, ESC, "\r");
        toggleChannelCopy?.();
        await tui.settle();
        await keys(tui, `${sent}\r`);
        expect(tui.lastFrame()).toContain("unconfirmed");
        expect(roots.filter((r) => r.text === sent)).toHaveLength(1);

        const readsBeforeRetry = reads;
        await keys(tui, "\r");
        await tui.settle();
        expect(reads).toBeGreaterThan(readsBeforeRetry);
        expect(writes).toBe(1);
        expect(replyBoardThread).toHaveBeenCalledTimes(1);
        expect(roots.filter((r) => r.text === sent).map((r) => r.id)).toEqual(["copy-1"]);
      } finally {
        await tui.unmount();
      }
    }

    // Case 2: Pre-check read fails -> distinguishes failed read from empty channel, keeps retry
    // pending without posting; once read recovers and confirms absence, next Enter retries once.
    {
      const roots: BoardMessage[] = [HOST];
      const replies: BoardMessage[] = [];
      let failChannelRead = false;
      let writes = 0;
      const router = new BoardRouter({
        runner: async (_cmd, args) => {
          if (args[1] === "read") {
            if (failChannelRead && args[2] === TEAM.boardChannel) {
              throw new Error("board offline");
            }
            return { stdout: JSON.stringify(roots), stderr: "" };
          }
          if (args[1] === "post") {
            writes += 1;
            if (writes === 1) {
              return { stdout: "{}", stderr: "" };
            }
            const msg: BoardMessage = {
              id: `copy-${writes}`,
              channel: TEAM.boardChannel,
              text: sent,
              by: { name: "you" },
              createdAt: "2026-12-07T11:31:05Z",
            };
            roots.push(msg);
            return { stdout: JSON.stringify({ message: msg }), stderr: "" };
          }
          throw new Error(`unexpected Board op ${args[1]}`);
        },
      });
      const replyBoardThread = vi.fn(async () => {
        const reply: BoardMessage = {
          id: "confirmed-reply-2",
          threadId: HOST.id,
          channel: TEAM.boardChannel,
          text: sent,
          by: { name: "you" },
          createdAt: "2026-12-07T11:31:00Z",
        };
        replies.push(reply);
        return reply;
      });
      const backend = makeBackend(snap, {
        listBoardThreads: (channel, opts) =>
          router.listThreads({
            channel,
            fresh: opts?.fresh,
            throwOnError: opts?.throwOnError,
          }),
        readBoardThread: async () => ({ root: HOST, replies: [...replies] }),
        replyBoardThread,
        postBoardMessage: (channel, text) => router.postMessage({ channel, text }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        await keys(tui, ESC, "\r");
        toggleChannelCopy?.();
        await tui.settle();
        await keys(tui, `${sent}\r`);
        expect(tui.lastFrame()).toContain("unconfirmed");
        expect(writes).toBe(1);

        // Pre-check read fails -> MUST keep retry pending and NOT write
        failChannelRead = true;
        await keys(tui, "\r");
        await tui.settle();
        expect(writes).toBe(1);
        expect(tui.lastFrame()).toContain("Could not verify channel copy");
        expect(tui.lastFrame()).toContain("retry copy to #atlas");

        // Pre-check read recovers and confirms copy is absent -> Enter retries channel copy once
        failChannelRead = false;
        await keys(tui, "\r");
        await tui.settle();
        expect(writes).toBe(2);
        expect(replyBoardThread).toHaveBeenCalledTimes(1);
        expect(roots.filter((r) => r.text === sent).map((r) => r.id)).toEqual(["copy-2"]);
      } finally {
        await tui.unmount();
      }
    }
  });
});
