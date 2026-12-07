import { describe, expect, it } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { emptyReadState, markThreadSeen, type ReadState } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { T } from "../src/tui/tokens.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Activity as two lists that say only what is true (UX rework, package B): NEEDS YOU (stays until answered) and
 * NEW FOR YOU (the human's own threads with replies they have not read; leaves once read).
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

/** Package H: the signed-in Board account, and a thread whose agent replies each name it (so they are for him). */
const ME_AUTH = {
  boardAuth: {
    state: "ready" as const,
    vercelCliAvailable: true,
    vercelUser: "meir-amsellem",
    availableTeams: [],
    checkedAt: "2026-12-06T10:00:00Z",
  },
};
function addressedThreadOf(s: BoardThreadSummary): BoardThread {
  const th = threadOf(s);
  return { ...th, replies: th.replies.map((r) => ({ ...r, text: `@meir-amsellem ${r.text}` })) };
}

/** The list part of each line (left of the first divider). */
function sideOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│")[0] ?? "")
    .join("\n");
}

/** The right side of each line. */
function mainOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│").slice(1).join("│"))
    .join("\n");
}

function activitySnapshot(extra: Partial<DaemonSnapshot> = {}) {
  const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = "activity";
  return makeSnapshot({ teams: [WEB], sessions: [monk], workspace: ws, ...extra });
}

async function mount(
  snap: DaemonSnapshot,
  threads: BoardThreadSummary[],
  rs: ReadState,
  size = { columns: 140, rows: 36 },
  build: (s: BoardThreadSummary) => BoardThread = threadOf,
) {
  const store = createMemoryReadStateStore(rs);
  const backend = makeBackend(snap, {
    listBoardThreads: async () => threads,
    readBoardThread: async (id: string) => {
      const s = threads.find((t) => t.id === id);
      return s ? build(s) : null;
    },
  });
  const tui = await renderTui(
    <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
    size,
  );
  await tui.settle();
  await tui.settle();
  return { tui, store };
}

const CTRL_K = "\x0b";

/** The token name the test renderer reports for a colour (the first key of `T` with that hex). */
function tokenName(hex: string): string {
  return Object.entries(T).find(([, v]) => v.toLowerCase().slice(0, 7) === hex.toLowerCase().slice(0, 7))![0];
}

/** Colour of the Activity row's words on the right of the list. */
function activityWordsColor(tui: RenderedTui, words: string): string | undefined {
  for (const row of tui.spans()) {
    if (!row.some((sp) => sp.text.includes("Activity"))) continue;
    const span = row.find((sp) => sp.text.includes(words));
    if (span) return span.fg;
  }
  return undefined;
}

async function openActivity(tui: RenderedTui) {
  await keys(tui, CTRL_K);
  for (const ch of "Activity") await keys(tui, ch);
  await keys(tui, ENTER);
  await tui.settle();
}

function waitingAgent(id: string, name: string, title: string, at: string) {
  return makeAgent(id, name, {
    teamId: WEB.id,
    boardProfile: `web-${name}`,
    status: "waiting_for_input",
    pendingInteraction: {
      id: `int_${name}`,
      kind: "permission",
      toolName: "Bash",
      title,
      detail: `${name}: npm run test -- --filter payments`,
      options: [{ id: "allow", label: "Allow", decision: "allow" }],
      requestedAt: at,
    },
  });
}

describe("Activity: needs you, new for you", () => {
  it("lists a thread the human started with 5 unread replies under NEW FOR YOU; Enter opens it on its 'new since you left' line, and once read it leaves the list and the count", async () => {
    const mine = summary({
      id: "th_mine",
      isHuman: true,
      authorLabel: "meir",
      rootText: "Where are we on the login bug?",
      replyCount: 7,
      preview: "th_mine reply 007",
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_mine", 2, "2026-12-05T12:00:00.000Z");
    const { tui, store } = await mount(activitySnapshot(ME_AUTH), [mine], rs, undefined, addressedThreadOf);
    try {
      const frame = tui.lastFrame();
      const main = mainOf(frame);
      expect(main).toContain("NEEDS YOU (0)");
      expect(main).toContain("stays here until it is answered");
      expect(main).toContain("NEW FOR YOU (1)");
      expect(main).toContain("leaves when you have read it");
      expect(main).toMatch(/#web \/ Where are we on the login bug\?\s+5 for you of 5 new/);
      expect(main).toMatch(/th_mine reply 007 · newest \d+ \w+ ago/);
      expect(sideOf(frame)).toMatch(/Activity\s+1 new for you/);
      expect(activityWordsColor(tui, "1 new for you")).toBe(tokenName(T.ink));

      // Esc stops typing; the row is lit with the focus marker on the selection surface
      await keys(tui, ESC);
      expect(mainOf(tui.lastFrame())).toMatch(/▸ #web \/ Where are we/);
      const litRow = tui.spans().find((row) => row.some((sp) => sp.text.includes("▸")));
      expect(litRow?.find((sp) => sp.text.includes("▸"))?.fg).toBe(tokenName(T.focus));
      expect(litRow?.find((sp) => sp.text.includes("Where are we"))?.bg).toBe(tokenName(T.selection));

      // Enter opens the thread on the line before the first unread reply (3), with the last read one (2) above it
      await keys(tui, ENTER);
      await tui.settle();
      await tui.settle();
      const lines = tui.lastFrame().split("\n");
      const marker = lines.findIndex((l) => l.includes("new since you left (5)"));
      expect(marker).toBeGreaterThan(0);
      expect(lines.findIndex((l) => l.includes("th_mine reply 003"))).toBeGreaterThan(marker);
      expect(lines.findIndex((l) => l.includes("th_mine reply 002"))).toBeLessThan(marker);
      expect(lines.some((l) => l.includes("th_mine reply 007"))).toBe(true);

      // The whole thread is on screen: after a second it counts as read
      await new Promise((r) => setTimeout(r, 1300));
      await tui.settle();
      expect(store.load().threads.th_mine?.seen).toBe(7);
      expect(sideOf(tui.lastFrame())).not.toMatch(/Activity\s+\d+ new for you/);

      await openActivity(tui);
      const after = mainOf(tui.lastFrame());
      expect(after).toContain("Nothing needs you. Nothing new for you.");
      expect(after).not.toContain("Where are we on the login bug?");
    } finally {
      tui.unmount();
    }
  });

  it("never lists a thread the human neither started nor wrote in, or an agent-to-agent post, however many unread replies they have", async () => {
    const theirs = summary({
      id: "th_theirs",
      rootText: "Agent plan for the cache layer",
      replyCount: 4,
      preview: "th_theirs reply 004",
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    const a2a = summary({
      id: "th_a2a",
      authorLabel: "@web-monk",
      rootText: "@hq2/web-dizzy: AGENT_TO_AGENT please rerun the suite",
      replyCount: 3,
      preview: "th_a2a reply 003",
      updatedAt: "2026-12-06T13:00:00.000Z",
    });
    const toMe = summary({
      id: "th_to_me",
      rootText: "@you: can I merge the retry change?",
      replyCount: 2,
      preview: "th_to_me reply 002",
      updatedAt: "2026-12-06T11:00:00.000Z",
    });
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_theirs", 0, "2026-12-05T12:00:00.000Z");
    rs = markThreadSeen(rs, "th_a2a", 0, "2026-12-05T12:00:00.000Z");
    rs = markThreadSeen(rs, "th_to_me", 0, "2026-12-05T12:00:00.000Z");
    // Package H: listed because its unread replies name the human; the agent plan's replies do not.
    const { tui } = await mount(activitySnapshot(ME_AUTH), [theirs, a2a, toMe], rs, undefined, (s) =>
      s.id === "th_to_me" ? addressedThreadOf(s) : threadOf(s),
    );
    try {
      const main = mainOf(tui.lastFrame());
      expect(main).toContain("NEW FOR YOU (1)");
      expect(main).toMatch(/#web \/ @you: can I merge the retry change\?\s+2 for you of 2 new/);
      expect(main).not.toContain("Agent plan for the cache layer");
      expect(main).not.toContain("AGENT_TO_AGENT");
      expect(sideOf(tui.lastFrame())).toMatch(/Activity\s+1 new for you/);
    } finally {
      tui.unmount();
    }
  });

  it("shows nothing at all when nothing needs the human and nothing is new for them, and the Activity row has no words", async () => {
    const a2a = summary({
      id: "th_a2a",
      rootText: "@hq2/web-dizzy: AGENT_TO_AGENT please rerun the suite",
      replyCount: 3,
      updatedAt: "2026-12-06T13:00:00.000Z",
    });
    let rs = emptyReadState(LONG_AGO);
    rs = markThreadSeen(rs, "th_a2a", 0, "2026-12-05T12:00:00.000Z");
    const { tui } = await mount(activitySnapshot(), [a2a], rs);
    try {
      const frame = tui.lastFrame();
      expect(mainOf(frame)).toContain("Nothing needs you. Nothing new for you.");
      expect(mainOf(frame)).not.toContain("AGENT_TO_AGENT");
      expect(sideOf(frame)).toMatch(/Activity[ \t]*$/m);
      expect(sideOf(frame)).not.toMatch(/Activity[ \t]+\S/);
    } finally {
      tui.unmount();
    }
  });

  it("lists an open decision under NEEDS YOU with its whole question, leaves out a settled one, and explains Enter under the lit row", async () => {
    const question =
      "Should we move the payment retries onto the shared queue this week, or wait until the new billing provider is live next month?";
    const open = summary({
      id: "th_open",
      authorLabel: "@web-monk",
      rootText: question,
      labels: { request: "decision", status: "open" },
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    const settled = summary({
      id: "th_settled",
      authorLabel: "@web-monk",
      rootText: "SETTLED_DECISION pick the font",
      labels: { request: "decision", status: "open" },
      updatedAt: "2026-12-06T11:00:00.000Z",
    });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "activity";
    ws.settledDecisionIds = ["th_settled"];
    const snap = activitySnapshot({ workspace: ws });
    const { tui } = await mount(snap, [open, settled], emptyReadState(LONG_AGO), { columns: 120, rows: 32 });
    try {
      await keys(tui, ESC);
      const main = mainOf(tui.lastFrame());
      expect(main).toContain("NEEDS YOU (1)");
      expect(main).not.toContain("SETTLED_DECISION");
      expect(main).toMatch(/▸ monk · #web · \d+ \w+ ago\s+decision/);
      // The question over two lines, nothing cut
      const flat = main.replace(/\s+/g, " ");
      expect(question.length).toBeGreaterThan(90);
      expect(flat).toContain(question);
      expect(main).toContain("Enter opens the request. Opening it does not answer it.");
      expect(sideOf(tui.lastFrame())).toMatch(/Activity\s+1 needs you/);
    } finally {
      tui.unmount();
    }
  });

  it("says '2 need you' in gold for two requests, still above '3 new for you', and both headings fit at 80 columns", async () => {
    const snap = activitySnapshot({
      sessions: [
        waitingAgent("s_ella", "ella", "Ella wants to run the payments tests", "2026-12-06T12:00:00Z"),
        waitingAgent("s_wayne", "wayne", "Wayne wants to run the payments tests", "2026-12-06T12:01:00Z"),
      ],
    });
    const mineThreads = [1, 2, 3].map((n) =>
      summary({
        id: `th_m${n}`,
        isHuman: true,
        rootText: `My thread ${n}`,
        replyCount: 2,
        preview: `th_m${n} reply 002`,
        updatedAt: `2026-12-06T0${n}:00:00.000Z`,
      }),
    );
    let rs = emptyReadState(LONG_AGO);
    for (const t of mineThreads) rs = markThreadSeen(rs, t.id, 1, "2026-12-05T12:00:00.000Z");
    const { tui } = await mount({ ...snap, ...ME_AUTH }, mineThreads, rs, undefined, addressedThreadOf);
    try {
      const frame = tui.lastFrame();
      expect(sideOf(frame)).toMatch(/Activity\s+2 need you/);
      expect(activityWordsColor(tui, "2 need you")).toBe(tokenName(T.warn));
      const main = mainOf(frame);
      expect(main).toContain("NEEDS YOU (2)");
      expect(main).toContain("NEW FOR YOU (3)");
      // Newest first: wayne's request, then ella's; the threads newest first
      expect(main.indexOf("wayne · #web")).toBeLessThan(main.indexOf("ella · #web"));
      expect(main).toContain("wayne: npm run test -- --filter payments");
      expect(main).toMatch(/wayne · #web · .+ago\s+permission/);
      expect(main.indexOf("My thread 3")).toBeLessThan(main.indexOf("My thread 2"));
      expect(main.indexOf("My thread 2")).toBeLessThan(main.indexOf("My thread 1"));
      expect(main).toMatch(/#web \/ My thread 3\s+1 for you of 1 new/);

      await tui.resize(80, 30);
      await tui.settle();
      const narrow = tui.lastFrame();
      expect(narrow).toContain("NEEDS YOU (2)");
      expect(narrow).toContain("NEW FOR YOU (3)");
    } finally {
      tui.unmount();
    }
  });

  it("says '3 new for you' in ink when nothing needs the human", async () => {
    const mineThreads = [1, 2, 3].map((n) =>
      summary({ id: `th_m${n}`, isHuman: true, rootText: `My thread ${n}`, replyCount: 2, updatedAt: `2026-12-06T0${n}:00:00.000Z` }),
    );
    let rs = emptyReadState(LONG_AGO);
    for (const t of mineThreads) rs = markThreadSeen(rs, t.id, 0, "2026-12-05T12:00:00.000Z");
    const { tui } = await mount(activitySnapshot(), mineThreads, rs);
    try {
      expect(sideOf(tui.lastFrame())).toMatch(/Activity\s+3 new for you/);
      expect(activityWordsColor(tui, "3 new for you")).toBe(tokenName(T.ink));
    } finally {
      tui.unmount();
    }
  });
});
