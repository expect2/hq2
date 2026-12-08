import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { emptyReadState, markThreadSeen } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * The "threads first" navigation (UX rework, steps 1 and 2): the list with agents under their team, the team's
 * page of threads with agent-to-agent posts folded, the thread over the whole right side, and the key rules
 * (Enter opens or sends, Esc one step back, arrows choose, Tab only completes).
 */

const ESC = "\x1b";
const TAB = "\t";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const PGDN = "\x1b[6~";
const ENTER = "\r";

/** Posts older than this are "already seen" for a store created with it as baseline. */
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const SAM_ID = "Sm1aLo2pEz3xYy4zZz5wWw6v";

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

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [],
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    ...overrides,
  };
}

function makeBackend(snapshot: DaemonSnapshot, overrides: Partial<WorkspaceRedesignBackend> = {}) {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  const backend = {
    getSnapshot: async () => snapshot,
    subscribe: (l: (evt: DaemonEvent) => void) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    emit(evt: DaemonEvent) {
      for (const l of listeners) l(evt);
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
  } as unknown as WorkspaceRedesignBackend & { emit(evt: DaemonEvent): void };
  return backend;
}

const WEB = { id: "t_web", name: "web", boardChannel: "hq/web", createdAt: "2026-12-01T10:00:00Z" };
const RED = { id: "t_red", name: "red", boardChannel: "hq/red", createdAt: "2026-12-01T10:00:00Z" };

function summary(over: Partial<BoardThreadSummary> & { id: string }): BoardThreadSummary {
  const text = over.rootText ?? over.title ?? over.id;
  return {
    channel: "hq/web",
    title: text.split("\n")[0]!,
    rootText: text,
    preview: text,
    authorLabel: "@web-monk",
    isHuman: false,
    labels: {},
    replyCount: 0,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...over,
  };
}

function threadOf(s: BoardThreadSummary, replyCount = s.replyCount, by: BoardMessage["by"] = { profile: "web-monk" }): BoardThread {
  return {
    root: {
      id: s.id,
      channel: s.channel,
      text: s.rootText ?? s.title,
      createdAt: s.createdAt,
      by: s.isHuman ? { name: "you" } : by,
      labels: s.labels,
    },
    replies: Array.from({ length: replyCount }, (_, i) => ({
      id: `${s.id}_r${i + 1}`,
      channel: s.channel,
      threadId: s.id,
      text: `${s.id} reply ${String(i + 1).padStart(3, "0")}`,
      createdAt: new Date(Date.parse(s.createdAt) + (i + 1) * 60_000).toISOString(),
      by,
    })),
  };
}

/** Two ordinary threads in #web: "Main thread" (newer, 3 replies) and "Second thread" (older, 1 reply). */
function twoThreads() {
  const main = summary({
    id: "th_main",
    isHuman: true,
    authorLabel: "sam",
    rootText: "Main thread",
    replyCount: 3,
    preview: "th_main reply 003",
    createdAt: "2026-12-06T11:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
  });
  const second = summary({
    id: "th_second",
    isHuman: true,
    authorLabel: "sam",
    rootText: "Second thread",
    replyCount: 1,
    preview: "th_second reply 001",
    createdAt: "2026-12-05T11:00:00.000Z",
    updatedAt: "2026-12-05T12:00:00.000Z",
  });
  return { main, second };
}

function webSnapshot(extra: Partial<DaemonSnapshot> = {}) {
  const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
  const dizzy = makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy" });
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = "team:t_web";
  return makeSnapshot({ teams: [WEB], sessions: [monk, dizzy], workspace: ws, ...extra });
}

/** Text in the message box: the line under the box's label, without the rail. */
function boxText(tui: RenderedTui): string {
  const lines = tui.lastFrame().split("\n");
  let label = -1;
  lines.forEach((l, i) => {
    if (/▎ (New thread in|Reply in this thread|Message )/.test(l)) label = i;
  });
  if (label < 0) return "";
  return (lines[label + 1] ?? "").split("▎").at(-1)!.trim();
}

describe("threads-first navigation", () => {
  it("lists every team's agents under it with a state in words, lights the agent whose view is open, and Enter on an agent opens its view with a box for that agent only", async () => {
    const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
    const dizzy = makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy", status: "working" });
    const mingus = makeAgent("s_mingus", "mingus", {
      teamId: WEB.id,
      boardProfile: "web-mingus",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "int_1",
        kind: "permission",
        toolName: "Bash",
        title: "mingus wants to run rm",
        options: [{ id: "allow", label: "Allow", decision: "allow" }],
        requestedAt: "2026-12-06T12:01:00Z",
      },
    });
    const keith = makeAgent("s_keith", "keith", { teamId: RED.id, boardProfile: "red-keith" });
    const jerry = makeAgent("s_jerry", "jerry", { desiredState: "stopped", status: "stopped" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";
    const snap = makeSnapshot({ teams: [WEB, RED], sessions: [monk, dizzy, mingus, keith, jerry], workspace: ws });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap)} cwd="/repo" />,
      { columns: 140, rows: 36 },
    );
    try {
      await tui.settle();
      const frame = tui.lastFrame();
      const order = [
        "Activity",
        "hq2 assistant",
        "TEAMS",
        "#web",
        "monk",
        "dizzy",
        "mingus",
        "#red",
        "keith",
        "AGENTS WITHOUT A TEAM",
        "jerry",
        "Settings",
      ];
      const side = frame
        .split("\n")
        .map((l) => l.split("│")[0] ?? "")
        .join("\n");
      let cursor = -1;
      for (const label of order) {
        const at = side.indexOf(label, cursor + 1);
        expect(at, `"${label}" comes after the previous row`).toBeGreaterThan(cursor);
        cursor = at;
      }
      expect(side).toMatch(/ {4}monk\s+idle/);
      expect(side).toMatch(/ {4}dizzy\s+working…/);
      expect(side).toMatch(/ {4}mingus\s+permission/);
      expect(side).toMatch(/ {4}keith\s+idle/);
      expect(side).toMatch(/ {4}jerry\s+stopped/);
      // An agent waiting for you is counted by Activity and shown on its own row; its team's row is not doubled
      expect(side).toMatch(/Activity\s+1 needs you/);
      expect(side).not.toMatch(/#web\s+(1 needs you|asks you)/);
      // The team on screen is the lit row
      expect(side).toMatch(/▎ #web/);

      // ← from the empty box: the list, cursor on #web. Down: monk. Enter: monk's own view.
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toMatch(/▸ #web/);
      await keys(tui, DOWN, ENTER);
      await tui.settle();
      const agentFrame = tui.lastFrame();
      const agentSide = agentFrame
        .split("\n")
        .map((l) => l.split("│")[0] ?? "")
        .join("\n");
      expect(agentSide).toMatch(/▎ {3}monk\s+idle/);
      expect(agentSide).not.toMatch(/▎ #web/);
      expect(agentFrame).toContain("Message monk privately · only monk sees this");
      expect(agentFrame).toContain("TYPING");
      // Esc, Esc ends in the list with the cursor on monk's row; Enter returns to monk's box
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toContain("LIST");
      expect(tui.lastFrame()).toMatch(/▸ {3}monk\s+idle/);
      await keys(tui, ENTER);
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("Message monk privately · only monk sees this");
    } finally {
      tui.unmount();
    }
  });

  it("lists a real-shaped channel as its 2 threads, newest activity first, with 30 agent-to-agent posts and 1 notice folded into one line that Enter unfolds and folds; agent posts never count as new", async () => {
    const human = summary({
      id: "th_human",
      isHuman: true,
      // As the Board lists it: a human's thread is labelled with the opaque account id, never a name.
      authorLabel: SAM_ID,
      rootText: "Good morning, what did you get done?",
      replyCount: 5,
      preview: "latest answer to the morning question",
      createdAt: "2026-12-04T06:00:00.000Z",
      updatedAt: "2026-12-06T23:00:00.000Z",
    });
    const kickoff = summary({
      id: "th_kick",
      rootText: "Kickoff plan for the week",
      replyCount: 2,
      preview: "second reply to the kickoff",
      createdAt: "2026-12-04T05:00:00.000Z",
      updatedAt: "2026-12-05T09:00:00.000Z",
    });
    const agentPosts = Array.from({ length: 30 }, (_, i) =>
      summary({
        id: `th_agent_${i}`,
        authorLabel: i % 2 === 0 ? "@web-monk" : "@web-dizzy",
        rootText: `@hq2/${i % 2 === 0 ? "web-dizzy" : "web-monk"}: AGENT_NOTE_${String(i).padStart(2, "0")} please check`,
        // some of them were answered by the other agent on the Board: still agent-to-agent
        replyCount: i % 10 === 0 ? 1 : 0,
        createdAt: new Date(Date.UTC(2026, 11, 6, 8, i, 0)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 11, 6, 8, i, 0)).toISOString(),
      }),
    );
    const notice = summary({
      id: "th_notice",
      authorLabel: "@hq2",
      rootText: "[quota warning] @hq2/web-monk (claude) is at 75%",
      createdAt: "2026-12-06T07:00:00.000Z",
      updatedAt: "2026-12-06T07:00:00.000Z",
    });
    const list = [human, kickoff, ...agentPosts, notice];
    // "started by you" needs the signed-in account: the human thread's handle is the account id the sign-in
    // reports (`vercelUserId`), compared exactly (nav-identity).
    const snap = {
      ...webSnapshot(),
      boardAuth: { state: "ready", vercelCliAvailable: true, vercelUser: "sam", vercelUserId: SAM_ID, availableTeams: [], checkedAt: LONG_AGO },
    } as DaemonSnapshot;
    const backend = makeBackend(snap, { listBoardThreads: async () => list.slice() });
    // Everything here was posted after tracking began, so every reply in a thread is new and nothing was seen yet.
    const store = createMemoryReadStateStore(emptyReadState(LONG_AGO));
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
      { columns: 150, rows: 36 },
    );
    try {
      await tui.settle();
      await tui.settle();
      const page = tui.lastFrame();
      // Threads sorted by start time ascending (kickoff 05:00 above human 06:00), with folded agent posts above them
      const iFold = page.indexOf("30 single posts between agents and 1 notice from hq2");
      const iKick = page.indexOf("Kickoff plan for the week");
      const iHuman = page.indexOf("Good morning, what did you get done?");
      expect(iFold).toBeGreaterThan(0);
      expect(iKick).toBeGreaterThan(iFold);
      expect(iHuman).toBeGreaterThan(iKick);
      expect(page).toContain("latest answer to the morning question");
      expect(page).toMatch(/You · \S+.* · 5 replies/);
      expect(page).toMatch(/monk · \S+.* · 2 replies/);
      expect(page).toContain("Enter to read them");
      expect(page).not.toContain("AGENT_NOTE_");
      expect(page).not.toContain("[quota warning]");
      // New counts: 5 replies to the human's thread, and the kickoff with its 2 replies (3). The 31 folded posts,
      // all just as recent, add nothing: on the rows (`● new`) and next to the team in the list.
      expect(page).toContain("● new");
      expect(page).toMatch(/#web\s+8 new/);

      // Starting on the latest-started thread (human), Up, Up from the box reaches the folded line; Enter unfolds it,
      // newest first, saying who wrote to whom
      await keys(tui, UP, UP);
      expect(tui.lastFrame()).toContain("▸ 30 single posts between agents");
      await keys(tui, ENTER);
      const open = tui.lastFrame();
      expect(open).toContain("Enter to fold them");
      expect(open).toContain("AGENT_NOTE_29 please check");
      expect(open).toContain("dizzy to monk");
      expect(open).toContain("monk to dizzy");
      expect(open.indexOf("AGENT_NOTE_29")).toBeLessThan(open.indexOf("AGENT_NOTE_28"));
      expect(open).toMatch(/#web\s+8 new/);
      // Enter on the same line folds them again
      await keys(tui, ENTER);
      expect(tui.lastFrame()).toContain("Enter to read them");
      expect(tui.lastFrame()).not.toContain("AGENT_NOTE_");

      // One more agent-to-agent post arrives: the fold counts it, nothing becomes "new"
      list.push(
        summary({
          id: "th_agent_late",
          authorLabel: "@web-monk",
          rootText: "@hq2/web-dizzy: AGENT_NOTE_LATE",
          createdAt: "2026-12-07T09:00:00.000Z",
          updatedAt: "2026-12-07T09:00:00.000Z",
        }),
      );
      backend.emit({ type: "board.activity", channel: "hq/web", threadId: "th_agent_late" });
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("31 single posts between agents and 1 notice from hq2");
      expect(tui.lastFrame()).toMatch(/#web\s+8 new/);
    } finally {
      tui.unmount();
    }
  });

  it("from the team page's empty box, Down then Enter opens the second thread; typed text plus Enter starts a new thread instead", async () => {
    const { main, second } = twoThreads();
    const snap = webSnapshot();
    const postBoardMessage = vi.fn(async () => null);
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second],
      readBoardThread: async (id: string) => threadOf(id === "th_main" ? main : second),
      postBoardMessage,
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // Two threads: the page is shown (a single thread would have opened), the latest-started is lit at the bottom
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("▸ Main thread");
      expect(tui.lastFrame()).toContain("New thread in #web");

      await keys(tui, UP);
      expect(tui.lastFrame()).toContain("▸ Second thread");
      expect(tui.lastFrame()).toContain("TYPING");
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Second thread");
      expect(tui.lastFrame()).toContain("th_second reply 001");
      expect(tui.lastFrame()).toContain("Reply in this thread · #web");
      expect(postBoardMessage).not.toHaveBeenCalled();

      // Back with ← (empty box); → opens the lit thread just like Enter
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("▸ Second thread");
      await keys(tui, DOWN, RIGHT);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      await keys(tui, LEFT);

      // With text in the box, Enter sends it as a new thread and opens nothing
      for (const ch of "new topic") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      expect(postBoardMessage).toHaveBeenCalledTimes(1);
      expect(postBoardMessage).toHaveBeenCalledWith("hq/web", "new topic");
      expect(tui.lastFrame()).toContain("New thread in #web");
      expect(tui.lastFrame()).not.toContain("Reply in this thread");
    } finally {
      tui.unmount();
    }
  });

  it("steps back with Esc (stop typing, the team's threads, the list) and with ← from an empty box, keeps the thread's draft, and Esc in the list changes nothing", async () => {
    const { main, second } = twoThreads();
    const snap = webSnapshot();
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second],
      readBoardThread: async (id: string) => {
        const th = threadOf(id === "th_main" ? main : second);
        if (id === "th_main") {
          // Alternate speakers across replies so the 12 unseen replies span multiple speaker turns and exceed one viewport.
          th.replies = th.replies.map((r, i) => ({
            ...r,
            by: { profile: i % 2 === 0 ? "web-monk" : "web-dizzy" },
          }));
        }
        return th;
      },
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      for (const ch of "keep me") await keys(tui, ch);
      expect(boxText(tui)).toBe("keep me");

      // Esc 1: stop typing. Same thread, reading keys, the draft still in the box.
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).toContain("Esc threads of #web");
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      expect(boxText(tui)).toBe("keep me");
      // Esc 2: the team's threads, still reading, the thread just left lit.
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).toContain("▸ Main thread");
      expect(tui.lastFrame()).toContain("New thread in #web");
      expect(tui.lastFrame()).toContain("Esc the list");
      // Esc 3: the list, cursor on the team.
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("LIST");
      expect(tui.lastFrame()).toMatch(/▸ #web/);
      // Esc 4, 5: the list is where it ends.
      const inList = tui.lastFrame();
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toBe(inList);

      // Enter on the lit active row returns to where we were (the team's page); Enter opens the lit thread: the
      // draft is still in its box
      await keys(tui, ENTER);
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("▸ Main thread");
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      expect(boxText(tui)).toBe("keep me");
      // ← inside text moves the cursor, it does not leave
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("#web  /  Main thread");

      // The other thread has an empty box: ← there is one step back, to the team's page with that thread lit
      await keys(tui, ESC, ESC, UP, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Second thread");
      expect(boxText(tui)).toBe("");
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("▸ Second thread");
      expect(tui.lastFrame()).toContain("New thread in #web");
      // and ← again, from the page's empty box, is the list
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("LIST");
    } finally {
      tui.unmount();
    }
  });

  it("Tab only completes: it inserts the suggested name after @, and with nothing to complete it changes neither focus nor text", async () => {
    const { main, second } = twoThreads();
    const snap = webSnapshot();
    const backend = makeBackend(snap, { listBoardThreads: async () => [main, second] });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      for (const ch of "hi @mo") await keys(tui, ch);
      expect(tui.lastFrame()).toContain("Suggestions");
      expect(tui.lastFrame()).toContain("▸ @monk");
      await keys(tui, TAB);
      expect(boxText(tui)).toBe("hi @hq2/web-monk");
      expect(tui.lastFrame()).not.toContain("Suggestions");
      expect(tui.lastFrame()).toContain("TYPING");

      // Nothing to complete: Tab and Shift+Tab leave the screen exactly as it was
      for (const ch of "ok") await keys(tui, ch);
      const before = tui.lastFrame();
      await keys(tui, TAB, "\x1b[Z", TAB);
      expect(tui.lastFrame()).toBe(before);
      expect(boxText(tui)).toBe("hi @hq2/web-monk ok");

      // In reading mode and in the list Tab moves nothing either
      await keys(tui, ESC);
      const reading = tui.lastFrame();
      expect(reading).toContain("READING");
      await keys(tui, TAB);
      expect(tui.lastFrame()).toBe(reading);
      await keys(tui, ESC);
      const list = tui.lastFrame();
      expect(list).toContain("LIST");
      await keys(tui, TAB, "\x1b[Z");
      expect(tui.lastFrame()).toBe(list);
    } finally {
      tui.unmount();
    }
  });

  it("counts what is new from the read marks (12 of 392), draws 'new since you left (12)' on opening, and records the thread as read once its end has been on screen", async () => {
    const main = summary({
      id: "th_main",
      isHuman: true,
      authorLabel: "sam",
      rootText: "Main thread",
      replyCount: 392,
      preview: "th_main reply 392",
      createdAt: "2026-12-06T06:00:00.000Z",
      updatedAt: "2026-12-06T23:00:00.000Z",
    });
    const second = twoThreads().second;
    const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
    const keith = makeAgent("s_keith", "keith", { teamId: RED.id, boardProfile: "red-keith" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_red";
    const snap = makeSnapshot({ teams: [RED, WEB], sessions: [keith, monk], workspace: ws });
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second],
      readBoardThread: async (id: string) => {
        const th = threadOf(id === "th_main" ? main : second);
        if (id === "th_main") {
          // Alternate speakers across replies so the 12 unseen replies span multiple speaker turns and exceed one viewport.
          th.replies = th.replies.map((r, i) => ({
            ...r,
            by: { profile: i % 2 === 0 ? "web-monk" : "web-dizzy" },
          }));
        }
        return th;
      },
    });
    let seeded = emptyReadState(LONG_AGO);
    seeded = markThreadSeen(seeded, "th_main", 380, "2026-12-06T12:00:00.000Z");
    seeded = markThreadSeen(seeded, "th_second", 1, "2026-12-06T12:00:00.000Z");
    const store = createMemoryReadStateStore(seeded);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
      { columns: 140, rows: 36 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // #red is on screen; #web, which is not, shows what is new there
      expect(tui.lastFrame()).toContain("New thread in #red");
      expect(tui.lastFrame()).toMatch(/#web\s+12 new/);
      expect(tui.lastFrame()).not.toMatch(/#red\s+\d+ new/);

      // The list: #red, keith, #web. Open #web: its page, latest-started thread lit with ● new.
      await keys(tui, LEFT, DOWN, DOWN, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("New thread in #web");
      expect(tui.lastFrame()).toContain("392 replies");
      expect(tui.lastFrame()).toContain("● new");
      expect(tui.lastFrame()).toContain("▸ Main thread");

      // Opening it lands on the line before the first unseen reply (381), with the last seen one (380) above it
      await keys(tui, ENTER);
      await tui.settle();
      await tui.settle();
      const lines = tui.lastFrame().split("\n");
      const marker = lines.findIndex((l) => l.includes("new since you left (12)"));
      expect(marker).toBeGreaterThan(0);
      const firstNew = lines.findIndex((l) => l.includes("th_main reply 381"));
      expect(firstNew).toBeGreaterThan(marker);
      expect(lines.findIndex((l) => l.includes("th_main reply 380"))).toBeLessThan(marker);
      // Not at the end yet. The replies whose end is on screen are read, the ones below the view are not: the
      // count in the list goes down by exactly what has been shown.
      const beforeEnd = tui.lastFrame();
      expect(beforeEnd).not.toContain("th_main reply 392");
      let lastShown = 380;
      for (let n = 381; n <= 392; n++) if (beforeEnd.includes(`th_main reply ${n}`)) lastShown = n;
      expect(lastShown).toBeGreaterThan(380);
      expect(lastShown).toBeLessThan(392);
      await new Promise((r) => setTimeout(r, 1300));
      await tui.settle();
      const seenSoFar = store.load().threads.th_main?.seen ?? -1;
      // the reply cut by the bottom edge may or may not count, never one that is not on screen at all
      expect(seenSoFar).toBeGreaterThanOrEqual(lastShown - 1);
      expect(seenSoFar).toBeLessThanOrEqual(lastShown);
      expect(tui.lastFrame()).toMatch(new RegExp(`#web\\s+${392 - seenSoFar} new`));

      // Read on to the end (PgDn, without leaving the box) and stay there for over a second
      await keys(tui, PGDN, PGDN, PGDN);
      expect(tui.lastFrame()).toContain("th_main reply 392");
      expect(tui.lastFrame()).toContain("TYPING");
      await new Promise((r) => setTimeout(r, 1500));
      await tui.settle();
      expect(store.load().threads.th_main?.seen).toBe(392);
      expect(store.load().lastThreadByConv["team:t_web"]).toBe("th_main");
      expect(tui.lastFrame()).not.toMatch(/#web\s+\d+ new/);
      // The line stays where it was while the thread is open
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toContain("▸ Main thread");
      expect(tui.lastFrame()).not.toContain("● new");
      expect(tui.lastFrame()).toContain("392 replies");
    } finally {
      tui.unmount();
    }
  }, 20_000);

  it("shows a team's thread that the board-wide listing no longer holds, from that team's own listing", async () => {
    const { main, second } = twoThreads();
    const snap = webSnapshot();
    const listBoardThreads = vi.fn(async (channel?: string) => (channel === "hq/web" ? [main, second] : []));
    const backend = makeBackend(snap, { listBoardThreads });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      expect(listBoardThreads).toHaveBeenCalledWith("hq/web");
      expect(listBoardThreads).toHaveBeenCalledWith();
      expect(tui.lastFrame()).toContain("▸ Main thread");
      expect(tui.lastFrame()).toContain("Second thread");
      expect(tui.lastFrame()).not.toContain("No threads yet");
    } finally {
      tui.unmount();
    }
  });

  it("Ctrl+K finds a thread by words of its first line, lists it as '#team / title', and Enter opens that thread", async () => {
    const { main, second } = twoThreads();
    const agentPost = summary({ id: "th_agent", rootText: "@hq2/web-dizzy: Second opinion wanted", authorLabel: "@web-monk" });
    const snap = webSnapshot();
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second, agentPost],
      readBoardThread: async (id: string) => threadOf(id === "th_second" ? second : main),
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("▸ Main thread");
      await keys(tui, "\x0b", ..."second");
      const palette = tui.lastFrame();
      expect(palette).toContain("#web / Second thread");
      expect(palette).toContain("1 reply");
      // a single post between agents is not a thread and is not offered as one
      expect(palette).not.toContain("Second opinion wanted");
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Second thread");
      expect(tui.lastFrame()).toContain("Reply in this thread · #web");
    } finally {
      tui.unmount();
    }
  });

  it("keeps keys typed in the same burst as a mode switch: 'rhello' in a thread's reading mode types hello, and Enter-then-text from the team page ends in the opened thread's box", async () => {
    const { main, second } = twoThreads();
    const snap = webSnapshot();
    const replyBoardThread = vi.fn(async () => null);
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second],
      readBoardThread: async (id: string) => threadOf(id === "th_main" ? main : second),
      replyBoardThread,
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // (a) Enter and "hi" in ONE write, from the team page: the thread view does not exist yet when "h" and "i" arrive
      expect(tui.lastFrame()).toContain("▸ Main thread");
      tui.stdin.write("\rhi");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      expect(tui.lastFrame()).toContain("TYPING");
      expect(boxText(tui)).toBe("hi");
      // nothing was run or sent on the way
      expect(tui.lastFrame()).not.toContain("hq2 shortcuts");
      expect(replyBoardThread).not.toHaveBeenCalled();

      // (b) In the thread's reading mode, "r" and "hello" in ONE write: r returns to the box and the rest is text.
      //     Run as reading keys, h would open help, e and l would scroll and o would zoom.
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      tui.stdin.write("rhello");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("TYPING");
      expect(boxText(tui)).toBe("hihello");
      expect(tui.lastFrame()).not.toContain("hq2 shortcuts");
      expect(tui.lastFrame()).not.toContain("ZOOM");
      expect(tui.lastFrame()).toContain("th_main reply 003");
    } finally {
      tui.unmount();
    }
  });

  it("answers a decision by replying in its thread: it is recorded as settled once and the thread's row loses 'asks you'", async () => {
    const { main } = twoThreads();
    const decision = summary({
      id: "th_dec",
      rootText: "Ship the canary today?",
      labels: { status: "open", request: "decision" },
      createdAt: "2026-12-06T13:00:00.000Z",
      updatedAt: "2026-12-06T13:00:00.000Z",
    });
    const snap = webSnapshot();
    const replies: BoardMessage[] = [];
    const markDecisionSettled = vi.fn(async () => {});
    const replyBoardThread = vi.fn(async (threadId: string, text: string) => {
      const posted: BoardMessage = {
        id: "rep_dec_1",
        channel: "hq/web",
        threadId,
        text,
        createdAt: "2026-12-06T13:05:00.000Z",
        by: { handle: "sam" },
      };
      replies.push(posted);
      return posted;
    });
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [decision, main],
      readBoardThread: async (id: string) =>
        id === "th_dec" ? { ...threadOf(decision), replies: [...replies] } : threadOf(main),
      replyBoardThread: replyBoardThread as unknown as WorkspaceRedesignBackend["replyBoardThread"],
      markDecisionSettled,
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The decision is the latest-started thread: lit at bottom, marked "asks you" on its meta line; the list counts it
      const frameLines = tui.lastFrame().split("\n");
      const titleIdx = frameLines.findIndex((l) => l.includes("▸ Ship the canary today?"));
      expect(titleIdx).toBeGreaterThan(-1);
      expect(frameLines[titleIdx + 1]).toContain("asks you");
      expect(tui.lastFrame()).toMatch(/Activity\s+1 needs you/);
      expect(tui.lastFrame()).toMatch(/#web\s+asks you/);

      // Open it and answer in its box
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Ship the canary today?");
      for (const ch of "Yes") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(replyBoardThread).toHaveBeenCalledWith("th_dec", "Yes");
      expect(markDecisionSettled).toHaveBeenCalledTimes(1);
      expect(markDecisionSettled).toHaveBeenCalledWith("th_dec");
      expect(tui.lastFrame()).not.toContain("needs you");

      // Back on the page the row no longer asks
      await keys(tui, LEFT);
      const after = tui.lastFrame().split("\n").find((l) => l.includes("▸ Ship the canary today?"));
      expect(after).toBeDefined();
      expect(after).not.toContain("asks you");
      expect(tui.lastFrame()).not.toContain("asks you");

      // A reply in an ordinary thread settles nothing
      await keys(tui, UP, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      for (const ch of "ok") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(2);
      expect(markDecisionSettled).toHaveBeenCalledTimes(1);
    } finally {
      tui.unmount();
    }
  });
});
