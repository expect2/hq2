import { describe, expect, it } from "vitest";
import type {
  AgentSession,
  BoardActor,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { emptyReadState, markThreadSeen, type ReadState } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package H: one rule for "this reply is addressed to me", used by NEW FOR YOU in Activity and by "only mine" (m)
 * in a thread. A shared Board with TWO human accounts: me (reader-one, signed in) and a colleague (reader-two).
 */

const ESC = "\x1b";
const ENTER = "\r";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
// As the Board sends them: a human's message carries only the opaque account id; the sign-in reports mine.
const ME_ID = "Rd1aOn2eXx3yYy4zZz5wWw6v";
const COLLEAGUE_ID = "Rd2bTw3oQq4rRr5sSs6tTt7u";
const ME: BoardActor = { handle: ME_ID };
const COLLEAGUE: BoardActor = { handle: COLLEAGUE_ID };
const MONK: BoardActor = { profile: "web-monk" };
const DIZZY: BoardActor = { profile: "web-dizzy" };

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
    createdAt: "2026-12-06T10:00:00Z",
    lastActivityAt: "2026-12-06T10:00:00Z",
    ...opts,
  };
}

function makeBackend(snapshot: DaemonSnapshot, overrides: Partial<WorkspaceRedesignBackend> = {}) {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  return {
    getSnapshot: async () => snapshot,
    subscribe: (l: (evt: DaemonEvent) => void) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    capturePane: async () => "",
    getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
    sendInput: async () => {},
    respondInteraction: async () => ({ ok: true }),
    createSession: async () => snapshot.sessions[0]!,
    createTeam: async () => ({ team: snapshot.teams[0]!, sessions: [] }),
    addTeamMember: async () => snapshot.sessions[0]!,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => snapshot.sessions[0]!,
    listTemplates: async () => [],
    listAllTemplates: async () => ({ team: [], system: [] }),
    listBoardChannels: async () => [],
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    postBoardMessage: async () => null,
    replyBoardThread: async () => null,
    attachSession: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    setLastConversation: async () => {},
    markActivityRead: async () => {},
    ...overrides,
  } as unknown as WorkspaceRedesignBackend;
}

const WEB = { id: "t_web", name: "web", boardChannel: "hq/web", createdAt: "2026-12-01T10:00:00Z" };

function snapshotWith(lastConversationId: string): DaemonSnapshot {
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = lastConversationId;
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [
      makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" }),
      makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy" }),
    ],
    teams: [WEB],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    boardAuth: {
      state: "ready",
      vercelCliAvailable: true,
      vercelUser: "reader-one",
      vercelUserId: ME_ID,
      availableTeams: [],
      checkedAt: "2026-12-06T10:00:00Z",
    },
    pluginViews: [],
    plugins: [],
    workspace: ws,
    artifacts: [],
  } as DaemonSnapshot;
}

/** A thread: its first post by `rootBy`, then the replies `[by, text, parentIndex?]` one minute apart. */
function makeThread(
  id: string,
  title: string,
  rootBy: BoardActor,
  replies: Array<[BoardActor, string, number?]>,
): { summary: BoardThreadSummary; thread: BoardThread } {
  const createdAt = "2026-12-06T09:00:00.000Z";
  const msgs: BoardMessage[] = replies.map(([by, text, parent], i) => ({
    id: `${id}_r${i + 1}`,
    channel: "hq/web",
    threadId: id,
    parentId: parent !== undefined ? `${id}_r${parent}` : id,
    text,
    by,
    createdAt: new Date(Date.parse(createdAt) + (i + 1) * 60_000).toISOString(),
  }));
  const isHuman = !rootBy.profile;
  return {
    summary: {
      id,
      channel: "hq/web",
      title,
      rootText: title,
      preview: msgs.at(-1)?.text ?? title,
      authorLabel: isHuman ? rootBy.handle! : `@${rootBy.profile}`,
      isHuman,
      labels: {},
      replyCount: msgs.length,
      createdAt,
      updatedAt: msgs.at(-1)?.createdAt ?? createdAt,
    },
    thread: { root: { id, channel: "hq/web", text: title, by: rootBy, createdAt }, replies: msgs },
  };
}

async function mount(
  lastConversationId: string,
  items: Array<{ summary: BoardThreadSummary; thread: BoardThread }>,
  rs: ReadState,
) {
  const snap = snapshotWith(lastConversationId);
  const store = createMemoryReadStateStore(rs);
  const backend = makeBackend(snap, {
    listBoardThreads: async () => items.map((i) => i.summary),
    readBoardThread: async (id: string) => items.find((i) => i.summary.id === id)?.thread ?? null,
  });
  const tui = await renderTui(
    <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
    { columns: 150, rows: 40 },
  );
  await tui.settle();
  await tui.settle();
  await tui.settle();
  return { tui, store };
}

function sideOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│")[0] ?? "")
    .join("\n");
}
function mainOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│").slice(1).join("│"))
    .join("\n");
}

describe("NEW FOR YOU: only threads with unread replies that are for me", () => {
  it("leaves out agent chatter in a thread I once wrote in and another human's thread; lists a reply naming me with '1 for you'", async () => {
    // I wrote once (reply 1, read); then ten agents talk to each other.
    const chatter = makeThread("th_chatter", "CHATTER_PLAN for the cache", MONK, [
      [ME, "can we cache the session list?"],
      ...Array.from({ length: 10 }, (_, i) => [DIZZY, `@hq2/web-monk note ${i + 1}`] as [BoardActor, string]),
    ]);
    // A thread I never wrote in: one new reply names me.
    const named = makeThread("th_named", "NAMED_RELEASE notes", MONK, [[DIZZY, "Done, @reader-one: the notes are up."]]);
    // My colleague's thread: an agent answers her right away.
    const theirs = makeThread("th_theirs", "THEIRS_QUESTION about fonts", COLLEAGUE, [
      [MONK, "Inter at 14px."],
      [COLLEAGUE, "thanks"],
    ]);
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_chatter", 1, "2026-12-06T09:00:30.000Z", { joined: true });
    rs = markThreadSeen(rs, "th_named", 0, "2026-12-06T09:00:30.000Z");
    rs = markThreadSeen(rs, "th_theirs", 0, "2026-12-06T09:00:30.000Z");
    const { tui } = await mount("activity", [chatter, named, theirs], rs);
    try {
      await tui.settle();
      const frame = tui.lastFrame();
      const main = mainOf(frame);
      expect(main).toContain("NEW FOR YOU (1)");
      expect(main).toMatch(/#web \/ NAMED_RELEASE notes\s+1 for you of 1 new/);
      expect(main).not.toContain("CHATTER_PLAN");
      expect(main).not.toContain("THEIRS_QUESTION");
      // The team still counts every unread reply: 10 + 1 + 2
      expect(sideOf(frame)).toMatch(/web\s+13 new/);
      expect(sideOf(frame)).toMatch(/Activity\s+1 new for you/);
    } finally {
      tui.unmount();
    }
  });

  it("the chatter thread alone: no row, while the team shows '10 new'", async () => {
    const chatter = makeThread("th_chatter", "CHATTER_PLAN for the cache", MONK, [
      [ME, "can we cache the session list?"],
      ...Array.from({ length: 10 }, (_, i) => [DIZZY, `@hq2/web-monk note ${i + 1}`] as [BoardActor, string]),
    ]);
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_chatter", 1, "2026-12-06T09:00:30.000Z", { joined: true });
    const { tui } = await mount("activity", [chatter], rs);
    try {
      await tui.settle();
      const frame = tui.lastFrame();
      expect(mainOf(frame)).toContain("Nothing new for you.");
      expect(mainOf(frame)).not.toContain("CHATTER_PLAN");
      expect(sideOf(frame)).toMatch(/web\s+10 new/);
    } finally {
      tui.unmount();
    }
  });
});

describe("only mine (m) with two human accounts", () => {
  it("hides the other human's reply, an agent addressing another agent right after my post and a quoted mention; shows the answer to my message; reading to the end marks only up to the last drawn reply", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of the opening report`).join("\n");
    const item = makeThread("th_mine", "Release plan", MONK, [
      [MONK, `tag 001 ${long}`],
      [ME, "tag 002 what is the status?"],
      [DIZZY, "tag 003 @hq2/web-monk: please check the logs first"],
      [COLLEAGUE, "tag 004 I prefer Thursday"],
      [DIZZY, "> @reader-one asked about this yesterday\n\ntag 005 noted"],
      [MONK, "tag 006 the status: green", 2],
      ...Array.from({ length: 30 }, (_, i) => [DIZZY, `tag ${String(i + 7).padStart(3, "0")} chatter\nmore\nmore`] as [BoardActor, string]),
    ]);
    const total = item.thread.replies.length;
    expect(total).toBe(36);
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_mine", 0, "2026-12-06T09:00:30.000Z");
    const { tui, store } = await mount("team:t_web", [item], rs);
    try {
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Release plan");
      await keys(tui, ESC, "m");
      await tui.settle();
      await keys(tui, "g");
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).toContain("showing 2 of 36 replies");
      expect(frame).toContain("tag 002");
      expect(frame).toContain("tag 006");
      for (const hidden of ["tag 001", "tag 003", "tag 004", "tag 005", "tag 007"]) expect(frame).not.toContain(hidden);
      expect(frame).toContain("… 1 reply not for you, not shown");
      expect(frame).toContain("… 3 replies not for you, not shown");
      expect(frame).toContain("… 30 replies not for you, not shown");

      // To the end of the short view, then a second for the mark: read up to reply 6 (the last drawn), not 36.
      await keys(tui, "G");
      await tui.settle();
      await new Promise((r) => setTimeout(r, 1300));
      await tui.settle();
      expect(store.load().threads.th_mine?.seen).toBe(6);
      expect(store.load().threads.th_mine?.seen).not.toBe(total);
    } finally {
      tui.unmount();
    }
  }, 20_000);
});
