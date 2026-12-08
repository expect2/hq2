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
import { emptyReadState } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package I, rendered: in a thread, the signed-in human's replies (handle = the account id the sign-in reports) read
 * "you"; a colleague's read their display name or "someone"; the opaque ids never show.
 */

const DOWN = "\x1b[B";
const ENTER = "\r";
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

const WEB = { id: "t_web", name: "web", boardChannel: "hq/web", createdAt: "2026-12-01T10:00:00Z" };
const MY_ID = "Aa12Bb34Cc56Dd78Ee90Ff12";
const OTHER_ID = "Gg12Hh34Ii56Jj78Kk90Ll12";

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

async function openThread(vercelUserId: string | undefined) {
  const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = "team:t_web";
  const base = makeSnapshot();
  const snap = makeSnapshot({
    teams: [WEB],
    sessions: [monk],
    workspace: ws,
    boardAuth: { ...base.boardAuth!, ...(vercelUserId ? { vercelUserId } : {}) },
  });
  const summ = summary({ id: "th_k", rootText: "Kickoff plan", replyCount: 4, updatedAt: "2026-12-06T12:00:00.000Z" });
  const r = (id: string, text: string, at: string, by: BoardMessage["by"]): BoardMessage => ({
    id,
    channel: "hq/web",
    threadId: "th_k",
    text,
    createdAt: `2026-12-06T${at}:00Z`,
    by,
  });
  const thread: BoardThread = {
    root: { id: "th_k", channel: "hq/web", text: "Kickoff plan", createdAt: summ.createdAt, by: { profile: "web-monk" } },
    replies: [
      r("r1", "MINE_ONE ship it", "11:00", { handle: MY_ID }),
      r("r2", "AGENT_TWO understood", "11:10", { profile: "web-monk" }),
      r("r3", "NAMED_THREE looks fine to me", "11:20", { handle: OTHER_ID, name: "Dana" }),
      r("r4", "UNNAMED_FOUR what about Friday?", "11:30", { handle: OTHER_ID }),
    ],
  };
  const tui = await renderTui(
    <WorkspaceApp
      initialSnapshot={snap}
      backend={makeBackend(snap, { listBoardThreads: async () => [summ], readBoardThread: async () => thread })}
      readStateStore={createMemoryReadStateStore(emptyReadState(LONG_AGO))}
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
  expect(at).toBeGreaterThan(0);
  return (lines[at - 1] ?? "").trim();
}

describe("who wrote each reply in a thread", () => {
  it("with the account id known: my reply reads 'you', the colleague's their name or 'someone'", async () => {
    const tui = await openThread(MY_ID);
    try {
      const frame = tui.lastFrame();
      expect(authorAbove(frame, "MINE_ONE")).toMatch(/^▌\s+You\s/);
      expect(authorAbove(frame, "AGENT_TWO")).toMatch(/^monk\s+agent\s/);
      expect(authorAbove(frame, "NAMED_THREE")).toMatch(/^Dana\s/);
      expect(authorAbove(frame, "UNNAMED_FOUR")).toMatch(/^someone\s/);
      expect(frame).not.toContain(MY_ID);
      expect(frame).not.toContain(OTHER_ID);
    } finally {
      tui.unmount();
    }
  });

  it("with the account id unknown: no reply is taken as mine, and the ids still never show", async () => {
    const tui = await openThread(undefined);
    try {
      const frame = tui.lastFrame();
      expect(authorAbove(frame, "MINE_ONE")).toMatch(/^someone\s/);
      expect(authorAbove(frame, "NAMED_THREE")).toMatch(/^Dana\s/);
      expect(authorAbove(frame, "UNNAMED_FOUR")).toMatch(/^someone\s/);
      expect(frame).not.toMatch(/^\s*(?:▌\s+)?[Yy]ou\s/m);
      expect(frame).not.toContain(MY_ID);
      expect(frame).not.toContain(OTHER_ID);
    } finally {
      tui.unmount();
    }
  });
});
