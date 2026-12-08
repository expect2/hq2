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
import { resolveComposerAudience } from "../src/tui/redesign/model.js";
import { emptyReadState } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package F: five small defects seen on rendered screens of the new UI — the team row's name gives way to "asks you",
 * the decision thread's box names who receives the answer, a busy agent is said in words, a dialog's frame and the
 * footer strip say nothing about the screen behind, and the signed-in human's replies read "you".
 */

const ESC = "\x1b";
const DOWN = "\x1b[B";
const ENTER = "\r";
const CTRL_RBRACKET = "\x1d";
const CTRL_K = "\x0b";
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
    boardAuth: {
      state: "ready",
      vercelCliAvailable: true,
      vercelUser: "sam",
      availableTeams: [],
      checkedAt: "2026-12-06T10:00:00Z",
    },
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    ...overrides,
  } as DaemonSnapshot;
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

const E2E = { id: "t_e2e", name: "web-e2e-tests", boardChannel: "hq/web-e2e-tests", createdAt: "2026-12-01T10:00:00Z" };
const WEB = { id: "t_web", name: "web", boardChannel: "hq/web", createdAt: "2026-12-01T10:00:00Z" };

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

/** The list on the left: the part of every line before the first divider. */
function sideOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│")[0] ?? "")
    .join("\n");
}

/** The message box's label line (the line with the rail and the destination). */
function boxLabel(frame: string): string {
  const line = frame.split("\n").find((l) => /▎ (New thread in|Reply in this thread|Message )/.test(l)) ?? "";
  return line.split("▎").at(-1)!.trim();
}

function decisionThread(channel: string, asker: string): { summ: BoardThreadSummary; thread: BoardThread } {
  const summ = summary({
    id: "th_dec",
    channel,
    rootText: "Which option do you want?",
    authorLabel: `@${asker}`,
    labels: { status: "open", request: "decision" },
    replyCount: 1,
    createdAt: "2026-12-06T10:00:00Z",
    updatedAt: "2026-12-06T10:10:00Z",
  });
  return {
    summ,
    thread: {
      root: {
        id: "th_dec",
        channel,
        text: "Which option do you want?",
        createdAt: "2026-12-06T10:00:00Z",
        by: { profile: asker },
        labels: { status: "open", request: "decision" },
      },
      replies: [
        {
          id: "th_dec_r1",
          channel,
          threadId: "th_dec",
          text: "I agree with option 2.",
          createdAt: "2026-12-06T10:10:00Z",
          by: { profile: "e2e-monk" },
        },
      ],
    },
  };
}

describe("the team row in the list gives its name priority", () => {
  it.each([
    [120, 28],
    [160, 30],
  ])("at %i columns (list %i wide) the row reads '#web-e2e-tests  asks you' in full, '2 ask you' for two, and '12 new'; Activity keeps 'need you'", async (columns) => {
    const monk = makeAgent("s_monk", "monk", { teamId: E2E.id, boardProfile: "e2e-monk" });
    const mingus = makeAgent("s_mingus", "mingus", { teamId: E2E.id, boardProfile: "e2e-mingus" });
    const keith = makeAgent("s_keith", "keith", { teamId: WEB.id, boardProfile: "web-keith" });
    const { summ } = decisionThread(E2E.boardChannel, "e2e-mingus");
    const second = { ...summ, id: "th_dec2", title: "Second question?", rootText: "Second question?" };
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";

    // One request in the team's threads.
    const snap = makeSnapshot({ teams: [E2E, WEB], sessions: [monk, mingus, keith], workspace: ws });
    let tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap, { listBoardThreads: async () => [summ] })} cwd="/repo" />,
      { columns, rows: 36 },
    );
    try {
      await tui.settle();
      await tui.settle();
      const side = sideOf(tui.lastFrame());
      expect(side).toMatch(/#web-e2e-tests\s+asks you/);
      expect(side).not.toContain("#web-e2e-te…");
      expect(side).not.toMatch(/#web-e2e-tests\s+1 needs you/);
      expect(side).toMatch(/Activity\s+1 needs you/);
    } finally {
      tui.unmount();
    }

    // Two requests.
    tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={snap}
        backend={makeBackend(snap, { listBoardThreads: async () => [summ, second] })}
        cwd="/repo"
      />,
      { columns, rows: 36 },
    );
    try {
      await tui.settle();
      await tui.settle();
      const side = sideOf(tui.lastFrame());
      expect(side).toMatch(/#web-e2e-tests\s+2 ask you/);
      expect(side).toMatch(/Activity\s+2 need you/);
    } finally {
      tui.unmount();
    }

    // Twelve new replies in a thread the human started.
    const human = summary({
      id: "th_human",
      channel: E2E.boardChannel,
      isHuman: true,
      authorLabel: "sam",
      rootText: "Good morning, what did you get done?",
      replyCount: 12,
      createdAt: "2026-12-06T06:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z",
    });
    const store = createMemoryReadStateStore(emptyReadState(LONG_AGO));
    tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={snap}
        backend={makeBackend(snap, { listBoardThreads: async () => [human] })}
        cwd="/repo"
        readStateStore={store}
      />,
      { columns, rows: 36 },
    );
    try {
      await tui.settle();
      await tui.settle();
      const side = sideOf(tui.lastFrame());
      expect(side).toMatch(/#web-e2e-tests\s+12 new/);
      expect(side).not.toContain("#web-e2e-te…");
    } finally {
      tui.unmount();
    }
  });
});

describe("the decision thread's box says who receives the answer", () => {
  async function openDecision(mingusOpts: Partial<AgentSession> = {}) {
    // monk ranks first, so monk is the team's point person; mingus asked.
    const monk = makeAgent("s_monk", "monk", { teamId: E2E.id, boardProfile: "e2e-monk" });
    const mingus = makeAgent("s_mingus", "mingus", { teamId: E2E.id, boardProfile: "e2e-mingus", ...mingusOpts });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_e2e";
    const snap = makeSnapshot({ teams: [E2E], sessions: [monk, mingus], workspace: ws });
    const { summ, thread } = decisionThread(E2E.boardChannel, "e2e-mingus");
    const tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={snap}
        backend={makeBackend(snap, {
          listBoardThreads: async () => [summ],
          readBoardThread: async () => thread,
        })}
        cwd="/repo"
      />,
      { columns: 140, rows: 36 },
    );
    await tui.settle();
    await tui.settle();
    if (!tui.lastFrame().includes("#web-e2e-tests  /  Which option")) {
      await keys(tui, DOWN, ENTER);
      await tui.settle();
    }
    expect(tui.lastFrame()).toContain("#web-e2e-tests  /  Which option do you want?");
    expect(tui.lastFrame()).toContain("mingus asks you for a decision. Your reply here is the answer.");
    return tui;
  }

  it("names the asker, not the point person; an explicit mention in the draft changes the label", async () => {
    // What the daemon does for the same thread: the shared rule delivers an unmentioned reply to the asker.
    const tui = await openDecision();
    try {
      const label = boxLabel(tui.lastFrame());
      expect(label).toContain("Reply in this thread · #web-e2e-tests · your answer goes to mingus");
      expect(label).not.toContain("monk answers");
      for (const ch of "@monk ") await keys(tui, ch);
      const mentioned = boxLabel(tui.lastFrame());
      expect(mentioned).toContain("→ monk");
      expect(mentioned).not.toContain("your answer goes to");
    } finally {
      tui.unmount();
    }
  });

  it("says in words when the asker is busy (after it finishes on another thread, after its current step on the active thread)", async () => {
    const tui = await openDecision({ status: "working" });
    try {
      // Asker is busy elsewhere (not actively running this decision thread): waits until it finishes.
      expect(boxLabel(tui.lastFrame())).toBe(
        "Reply in this thread · your answer goes to mingus · mingus is busy and reads it after it finishes",
      );
    } finally {
      tui.unmount();
    }
    const tuiActive = await openDecision({
      status: "working",
      runtimeMode: "protocol",
      harness: "claude",
      activeBoardThreadId: "th_dec",
      activeBoardThreadIds: ["th_dec"],
    });
    try {
      // Asker is actively working on this exact thread in protocol mode: reads it after its current step.
      expect(boxLabel(tuiActive.lastFrame())).toBe(
        "Reply in this thread · your answer goes to mingus · mingus is busy and reads it after its current step",
      );
    } finally {
      tuiActive.unmount();
    }
  });

  it("matches the shared delivery rule from the persisted asker when the thread carries no labels", () => {
    const monk = makeAgent("s_monk", "monk", { teamId: E2E.id, boardProfile: "e2e-monk" });
    const mingus = makeAgent("s_mingus", "mingus", { teamId: E2E.id, boardProfile: "e2e-mingus" });
    const snap = makeSnapshot({ teams: [E2E], sessions: [monk, mingus] });
    const ws = createEmptyWorkspaceState();
    const base = { target: { kind: "team" as const, teamId: E2E.id }, draft: "2", snapshot: snap, workspace: ws };
    expect(resolveComposerAudience({ ...base, isThread: true, decisionAuthorProfile: "e2e-mingus" }).label).toBe(
      "Reply in this thread · #web-e2e-tests · your answer goes to mingus",
    );
    // A new thread is never an answer.
    expect(resolveComposerAudience({ ...base, isThread: false, decisionAuthorProfile: "e2e-mingus" }).label).toContain(
      "monk answers unless you @mention someone",
    );
  });
});

describe("a busy agent is said in words", () => {
  it("the box names the busy point person, and several busy mentioned agents, without 'Queued'", async () => {
    const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk", status: "working" });
    const dizzy = makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy", status: "working" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";
    const snap = makeSnapshot({ teams: [WEB], sessions: [monk, dizzy], workspace: ws });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap)} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      // A new thread never redirects an agent's active run, so the box says "after it finishes".
      expect(boxLabel(tui.lastFrame())).toBe(
        "New thread in #web · monk answers · monk is busy and reads it after it finishes",
      );
      const full = resolveComposerAudience({
        target: { kind: "team", teamId: WEB.id },
        draft: "",
        isThread: false,
        snapshot: snap,
        workspace: ws,
      });
      expect(full.label).toBe(
        "New thread in #web · monk answers unless you @mention someone · monk is busy and reads it after it finishes",
      );
      for (const ch of "@monk @dizzy ") await keys(tui, ch);
      const several = boxLabel(tui.lastFrame());
      expect(several).toContain("monk and dizzy are busy and read it after they finish");
      expect(tui.lastFrame()).not.toContain("Queued");

      // The compact label for narrow screens stays short and claims nothing untrue.
      const compact = resolveComposerAudience({
        target: { kind: "team", teamId: WEB.id },
        draft: "",
        isThread: false,
        snapshot: snap,
        workspace: ws,
      }).compactLabel;
      expect(compact).toBe("New thread in #web · → monk (busy)");
      const solo = makeAgent("s_solo", "fable", { status: "working", runtimeMode: "protocol", harness: "claude" });
      const soloSnap = makeSnapshot({ sessions: [solo] });
      const soloAud = resolveComposerAudience({
        target: { kind: "standalone", sessionId: "s_solo" },
        draft: "",
        isThread: true,
        snapshot: soloSnap,
        workspace: ws,
      });
      expect(soloAud.label).toBe("Reply in thread · fable · fable is busy and reads it after its current step");
      const priv = resolveComposerAudience({
        target: { kind: "session", sessionId: "s_solo", returnTo: { kind: "activity" } },
        draft: "",
        isThread: false,
        snapshot: soloSnap,
        workspace: ws,
      });
      expect(priv.compactLabel).toBe("Message fable · busy");
    } finally {
      tui.unmount();
    }
  });
});

describe("a dialog speaks for itself", () => {
  it("the request card's frame has no 'esc close' and the bottom strip shows no mode or keys while it is open; both return when it closes", async () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: WEB.id,
      boardProfile: "web-ella",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "perm_ella",
        kind: "permission",
        toolName: "Bash",
        title: "Allow Bash?",
        detail: "rm -rf reports/tmp",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: "2026-12-06T10:20:00Z",
      },
    });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";
    const snap = makeSnapshot({ teams: [WEB], sessions: [ella], workspace: ws });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap)} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    const strip = () => tui.lastFrame().split("\n").filter((l) => l.trim()).at(-1) ?? "";
    try {
      await tui.settle();
      expect(strip()).toMatch(/TYPING|READING|LIST/);
      expect(strip()).toContain("jump or help");

      await keys(tui, CTRL_RBRACKET);
      let frame = tui.lastFrame();
      expect(frame).toContain("ella asks permission");
      expect(frame).toContain("Esc leave it waiting");
      expect(frame).not.toContain("esc close");
      const lines = frame.split("\n");
      const last = lines[lines.length - 1] ?? "";
      expect(last).not.toMatch(/TYPING|READING|LIST/);
      expect(last).not.toContain("jump or help");
      expect(last).not.toContain("Esc");

      await keys(tui, ESC);
      frame = tui.lastFrame();
      expect(frame).not.toContain("ella asks permission");
      expect(strip()).toMatch(/TYPING|READING|LIST/);
      expect(strip()).toContain("jump or help");

      // The Ctrl+K list too.
      await keys(tui, CTRL_K);
      const pal = tui.lastFrame().split("\n");
      expect(pal[pal.length - 1] ?? "").not.toMatch(/TYPING|READING|LIST/);
      await keys(tui, ESC);
      expect(strip()).toContain("jump or help");
    } finally {
      tui.unmount();
    }
  });
});

describe("the signed-in human's replies read 'you'", () => {
  const ID = "Rn4vC9wtbdzYJihW1OW7faWz";
  const OTHER_ID = "Dn5aWq8ePlMk3JhG7fDs2aQz";

  async function openThread(by: BoardMessage["by"], vercelUserId?: string) {
    const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";
    const base = makeSnapshot();
    const snap = makeSnapshot({
      teams: [WEB],
      sessions: [monk],
      workspace: ws,
      ...(vercelUserId ? { boardAuth: { ...base.boardAuth!, vercelUserId } } : {}),
    });
    const summ = summary({ id: "th_k", rootText: "Kickoff plan", replyCount: 3, updatedAt: "2026-12-06T12:00:00.000Z" });
    const thread: BoardThread = {
      root: { id: "th_k", channel: "hq/web", text: "Kickoff plan", createdAt: summ.createdAt, by: { profile: "web-monk" } },
      replies: [
        { id: "r1", channel: "hq/web", threadId: "th_k", text: "HUMAN_ONE ship it", createdAt: "2026-12-06T11:00:00Z", by },
        { id: "r2", channel: "hq/web", threadId: "th_k", text: "AGENT_TWO understood", createdAt: "2026-12-06T11:10:00Z", by: { profile: "web-monk" } },
        { id: "r3", channel: "hq/web", threadId: "th_k", text: "OTHER_THREE looks fine to me", createdAt: "2026-12-06T11:20:00Z", by: { handle: OTHER_ID, name: "Dana" } },
      ],
    };
    const tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={snap}
        backend={makeBackend(snap, { listBoardThreads: async () => [summ], readBoardThread: async () => thread })}
        cwd="/repo"
      />,
      { columns: 140, rows: 40 },
    );
    await tui.settle();
    await tui.settle();
    if (!tui.lastFrame().includes("#web  /  Kickoff plan")) {
      await keys(tui, DOWN, ENTER);
      await tui.settle();
    }
    expect(tui.lastFrame()).toContain("#web  /  Kickoff plan");
    return tui;
  }

  /** The author line right above the line holding `marker`. */
  function authorAbove(frame: string, marker: string): string {
    const lines = frame.split("\n").map((l) => l.split("│").slice(1).join("│"));
    const at = lines.findIndex((l) => l.includes(marker));
    return (lines[at - 1] ?? "").trim();
  }

  it.each([
    // Written in this client's own message box: no handle, author name "you" (local or still being sent).
    ["no handle and the author name 'you'", { name: "you" }, ID],
    // The sign-in reports the account id (`vercelUserId`); without it the id is not taken as mine (nav-identity).
    ["the account id the sign-in reports and no name", { handle: ID }, ID],
  ])("a reply with %s reads 'you'; another person keeps their name; the id never shows", async (_label, by, id) => {
    const tui = await openThread(by, id);
    try {
      const frame = tui.lastFrame();
      expect(authorAbove(frame, "HUMAN_ONE")).toMatch(/^▌\s+You\s/);
      expect(authorAbove(frame, "AGENT_TWO")).toMatch(/^monk\s+agent\s/);
      expect(authorAbove(frame, "OTHER_THREE")).toMatch(/^Dana\s/);
      expect(frame).not.toContain(ID);
      expect(frame).not.toContain(OTHER_ID);
      expect(frame).not.toMatch(/^\s*sam\s/m);
    } finally {
      tui.unmount();
    }
  });

  it("a reply whose handle is the user name does not read 'you' (the Board never puts the user name there)", async () => {
    const tui = await openThread({ handle: "sam" }, ID);
    try {
      const frame = tui.lastFrame();
      expect(authorAbove(frame, "HUMAN_ONE")).toMatch(/^someone\s/);
      expect(authorAbove(frame, "OTHER_THREE")).toMatch(/^Dana\s/);
    } finally {
      tui.unmount();
    }
  });
});
