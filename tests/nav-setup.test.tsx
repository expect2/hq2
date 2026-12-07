import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package E: setting things up from what is on screen. A new team starts with its agents and its page opens; an
 * agent can be added to a team from Ctrl+K or with `a` in the list; a thread's guest can be removed by keyboard; the
 * point person can be chosen from Ctrl+K.
 */

const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const ENTER = "\r";
const CTRL_K = "\x0b";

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

const WEB: Team = { id: "t_web", name: "web", boardChannel: "hq/web", cwd: "/repo", createdAt: "2026-12-01T10:00:00Z" };
const RED: Team = { id: "t_red", name: "red", boardChannel: "hq/red", cwd: "/repo", createdAt: "2026-12-01T10:00:00Z" };

function webSnapshot(extra: Partial<DaemonSnapshot> = {}) {
  const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
  const dizzy = makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy" });
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = "team:t_web";
  return makeSnapshot({ teams: [WEB], sessions: [monk, dizzy], workspace: ws, ...extra });
}

/** The list on the left: each line up to the first vertical rule. */
function sideOf(frame: string): string {
  return frame
    .split("\n")
    .map((l) => l.split("│")[0] ?? "")
    .join("\n");
}

/** The footer: the last non-empty line. */
function footerOf(frame: string): string {
  return frame.split("\n").filter((l) => l.trim()).at(-1) ?? "";
}

describe("setting things up from what is on screen", () => {
  it("New Team starts the team with two agents by default, then shows the team's page with its agents listed under it", async () => {
    const snap = webSnapshot();
    const API: Team = { id: "t_api", name: "api", boardChannel: "hq/api", cwd: "/repo", createdAt: "2026-12-07T10:00:00Z" };
    const created = [
      makeAgent("s_bird", "bird", { teamId: API.id, boardProfile: "api-bird", status: "working" }),
      makeAgent("s_trane", "trane", { teamId: API.id, boardProfile: "api-trane", status: "working" }),
    ];
    const createTeam = vi.fn(async () => ({ team: API, sessions: created }));
    const backend = makeBackend(snap, { createTeam });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      // The list, then n: the dialog shows how many agents the team starts with, before anything else is chosen
      await keys(tui, LEFT, "n");
      const dialog = tui.lastFrame();
      expect(dialog).toContain("New Team");
      expect(dialog).toMatch(/Agents\s+.*2 agents/);
      expect(dialog).toContain("Agent kind");
      await keys(tui, ..."api");
      // name → agents → kind → cooperation → directory → context, Enter on the last field creates
      await keys(tui, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER);
      await tui.settle();
      expect(createTeam).toHaveBeenCalledTimes(1);
      const params = (createTeam.mock.calls[0] as unknown as [{ name: string; slots: Array<{ harness: string }> }])[0];
      expect(params.name).toBe("api");
      expect(params.slots).toEqual([{ harness: "claude" }, { harness: "claude" }]);

      const frame = tui.lastFrame();
      expect(frame).not.toContain("New Team");
      // The new team's page is open (its top line counts its agents) and it is the lit row of the list
      expect(frame).toMatch(/#api\s+2 agents · (bird|trane) answers first/);
      expect(frame).toContain("New thread in #api");
      const side = sideOf(frame);
      expect(side).toMatch(/▎ #api/);
      const iApi = side.indexOf("#api");
      expect(side.indexOf("bird", iApi)).toBeGreaterThan(iApi);
      expect(side.indexOf("trane", iApi)).toBeGreaterThan(iApi);
    } finally {
      tui.unmount();
    }
  });

  it("Ctrl+K 'Add an agent to #web' and `a` on the team's rows in the list open Add Teammate for that team", async () => {
    const snap = webSnapshot({ teams: [WEB, RED], sessions: [...webSnapshot().sessions, makeAgent("s_keith", "keith", { teamId: RED.id, boardProfile: "red-keith" })] });
    const added = makeAgent("s_new", "newbie", { teamId: WEB.id, boardProfile: "web-newbie" });
    const addTeamMember = vi.fn(async () => added);
    const backend = makeBackend(snap, { addTeamMember });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      // Ctrl+K, a few words, Enter
      await keys(tui, CTRL_K, ..."add an agent");
      expect(tui.lastFrame()).toContain("Add an agent to #web");
      await keys(tui, ENTER);
      expect(tui.lastFrame()).toContain("Add Teammate → web");
      await keys(tui, ENTER);
      await tui.settle();
      expect(addTeamMember).toHaveBeenCalledTimes(1);
      expect((addTeamMember.mock.calls[0] as unknown as [{ teamId: string }])[0].teamId).toBe("t_web");
      expect(tui.lastFrame()).not.toContain("Add Teammate");
      // The new agent is listed under its team at once
      expect(sideOf(tui.lastFrame())).toMatch(/newbie/);

      // In the list: on Activity the footer offers "? all keys" and `a` does nothing
      await keys(tui, LEFT, "g");
      expect(footerOf(tui.lastFrame())).toContain("all keys");
      expect(footerOf(tui.lastFrame())).not.toContain("add agent");
      await keys(tui, "a");
      expect(tui.lastFrame()).not.toContain("Add Teammate");
      // On #red's agent: the footer says "a add agent" and `a` opens the dialog for #red
      await keys(tui, "G", UP);
      expect(sideOf(tui.lastFrame())).toMatch(/▸ {3}keith/);
      expect(footerOf(tui.lastFrame())).toMatch(/a add agent/);
      await keys(tui, "a");
      expect(tui.lastFrame()).toContain("Add Teammate → red");
      await keys(tui, ESC);
      // On the #web team row as well
      await keys(tui, "g", DOWN, DOWN);
      expect(sideOf(tui.lastFrame())).toMatch(/▸ #web/);
      await keys(tui, "a");
      expect(tui.lastFrame()).toContain("Add Teammate → web");
    } finally {
      tui.unmount();
    }
  });

  function guestThread(text: string) {
    const root: BoardMessage = {
      id: "th_g",
      channel: "hq/web",
      by: { name: "you" },
      createdAt: "2026-12-06T10:00:00.000Z",
      text,
    };
    const sum: BoardThreadSummary = {
      id: root.id,
      channel: "hq/web",
      title: text,
      rootText: text,
      preview: text,
      authorLabel: "meir",
      isHuman: true,
      labels: {},
      replyCount: 0,
      createdAt: root.createdAt,
      updatedAt: root.createdAt,
    };
    return { root, sum };
  }

  function guestSnapshot() {
    const keith = makeAgent("s_keith", "keith", { teamId: RED.id, boardProfile: "red-keith" });
    const bird = makeAgent("s_bird", "bird", { teamId: RED.id, boardProfile: "red-bird" });
    const base = webSnapshot();
    return makeSnapshot({ ...base, teams: [WEB, RED], sessions: [...base.sessions, keith, bird] });
  }

  it("guest strip: p opens it, Down chooses, x asks once and x again removes that guest; Esc closes it", async () => {
    const snap = guestSnapshot();
    const { root, sum } = guestThread("@hq2/red-keith @hq2/red-bird please look at this");
    const removeThreadGuest = vi.fn(async () => {});
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [sum],
      readBoardThread: async () => ({ root, replies: [] }),
      removeThreadGuest,
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread is open, keyboard in its box
      expect(tui.lastFrame()).toContain("2 guests");
      expect(tui.lastFrame()).toContain("Esc, then p shows the guests");
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).toContain("p shows the guests");
      // With the strip closed, ↓ keeps its meaning in the thread and does not choose a guest
      await keys(tui, DOWN);
      await keys(tui, "p");
      expect(tui.lastFrame()).toContain("p hides them · ↑↓ choose · x remove");
      expect(tui.lastFrame()).toMatch(/▸ keith · guest from #red/);
      await keys(tui, DOWN);
      expect(tui.lastFrame()).toMatch(/▸ bird · guest from #red/);
      await keys(tui, "x");
      expect(tui.lastFrame()).toContain("x again to remove bird");
      expect(removeThreadGuest).not.toHaveBeenCalled();
      await keys(tui, "x");
      expect(removeThreadGuest).toHaveBeenCalledTimes(1);
      expect(removeThreadGuest).toHaveBeenCalledWith("th_g", "red-bird");

      // Another key drops a waiting removal; Esc closes the strip and leaves the thread open
      await keys(tui, UP, "x", "j");
      expect(tui.lastFrame()).not.toContain("x again to remove");
      await keys(tui, "x");
      expect(removeThreadGuest).toHaveBeenCalledTimes(1);
      await keys(tui, ESC); // drops the waiting removal
      await keys(tui, ESC); // closes the strip
      expect(tui.lastFrame()).toContain("p shows the guests");
      expect(tui.lastFrame()).toContain("please look at this");
      // With the strip closed, x does nothing
      await keys(tui, "x", "x");
      expect(removeThreadGuest).toHaveBeenCalledTimes(1);
    } finally {
      tui.unmount();
    }
  });

  it("a single guest: the strip says who and that x removes; one x asks, the second removes", async () => {
    const snap = guestSnapshot();
    const { root, sum } = guestThread("@hq2/red-keith please look at this");
    const removeThreadGuest = vi.fn(async () => {});
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [sum],
      readBoardThread: async () => ({ root, replies: [] }),
      removeThreadGuest,
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      await tui.settle();
      await keys(tui, ESC);
      expect(tui.lastFrame()).toMatch(/keith · guest from #red · local\s+x removes/);
      await keys(tui, "x");
      expect(tui.lastFrame()).toContain("x again to remove keith");
      expect(removeThreadGuest).not.toHaveBeenCalled();
      await keys(tui, "x");
      expect(removeThreadGuest).toHaveBeenCalledTimes(1);
      expect(removeThreadGuest).toHaveBeenCalledWith("th_g", "red-keith");
    } finally {
      tui.unmount();
    }
  });

  it("Ctrl+K 'Point person for #web: dizzy' sets dizzy, and the team page's top line follows the snapshot", async () => {
    const snap = webSnapshot();
    const setPointPerson = vi.fn(async () => {});
    const backend = makeBackend(snap, { setPointPerson });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 140,
      rows: 36,
    });
    try {
      await tui.settle();
      expect(tui.lastFrame()).toContain("monk answers first");
      await keys(tui, CTRL_K, ..."point person");
      const palette = tui.lastFrame();
      expect(palette).toMatch(/Point person for #web: monk\s+current/);
      expect(palette).toContain("Point person for #web: dizzy");
      await keys(tui, ..." dizzy", ENTER);
      expect(setPointPerson).toHaveBeenCalledTimes(1);
      expect(setPointPerson).toHaveBeenCalledWith("team:t_web", "s_dizzy");

      const ws = createEmptyWorkspaceState();
      ws.lastConversationId = "team:t_web";
      ws.pointPersonByConversation = { "team:t_web": "s_dizzy" };
      backend.emit({ type: "snapshot", snapshot: { ...snap, workspace: ws } });
      await tui.settle();
      expect(tui.lastFrame()).toContain("dizzy answers first");
      expect(tui.lastFrame()).not.toContain("monk answers first");
    } finally {
      tui.unmount();
    }
  });
});
