import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  ExternalSessionCandidate,
  HostRuntimeState,
  PendingInteraction,
  Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { AddTeammateModal } from "../src/tui/modals/AddTeammateModal.js";
import { ImportSessionModal } from "../src/tui/modals/ImportSessionModal.js";
import { NewTeamModal } from "../src/tui/modals/NewTeamModal.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package G: dialogs answer or create exactly once. A request card cannot answer the same request twice when Enter
 * repeats in one burst, says "Sending your answer…" while it waits, and lets the human try again after a failure; a
 * long request scrolls inside the card with the choices fixed below it; creation dialogs (new team, new agent, add
 * teammate, import) create once and release their guard after a failure.
 */

const LEFT = "\x1b[D";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const ENTER = "\r";
const CTRL_RBRACKET = "\x1d";
const PGDN = "\x1b[6~";
const PGUP = "\x1b[5~";
const END = "\x1b[F";
const HOME = "\x1b[H";

async function keys(tui: RenderedTui, ...seq: string[]) {
  for (const s of seq) {
    tui.stdin.write(s);
    await tui.settle();
  }
}

/** Resolves on the next microtasks so a rejected backend call reaches the dialog. */
async function flush(tui: RenderedTui) {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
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

/** A promise that stays pending until `release()`; the mock resolves with `value` afterwards. */
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
}

const ALPHA = { id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" };

function permissionAgent(detail = "rm -rf build && make all"): AgentSession {
  const interaction: PendingInteraction = {
    id: "perm_ella",
    kind: "permission",
    toolName: "Bash",
    title: "Allow Bash?",
    detail,
    options: [
      { id: "allow", label: "Allow once", decision: "allow" },
      { id: "allow_session", label: "Allow Bash", decision: "allow_session" },
      { id: "deny", label: "Deny", decision: "deny" },
    ],
    requestedAt: "2026-12-06T10:20:00Z",
  };
  return makeAgent("s_ella", "ella", {
    teamId: "t1",
    boardProfile: "alpha-ella",
    status: "waiting_for_input",
    pendingInteraction: interaction,
  });
}

function questionAgent(interaction: Partial<PendingInteraction> = {}): AgentSession {
  const agent = permissionAgent();
  agent.pendingInteraction = {
    id: "q1",
    kind: "question",
    title: "Choose a date",
    questions: [{ id: "date", question: "Which date?", options: [{ label: "Monday" }, { label: "Friday" }] }],
    requestedAt: "2026-12-06T10:20:00Z",
    ...interaction,
  } as PendingInteraction;
  return agent;
}

async function openRequest(agent: AgentSession, respondInteraction: WorkspaceRedesignBackend["respondInteraction"]) {
  const snap = makeSnapshot({ teams: [ALPHA], sessions: [agent] });
  const tui = await renderTui(
    <WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap, { respondInteraction })} cwd="/repo" />,
    { columns: 80, rows: 24 },
  );
  await tui.settle();
  await keys(tui, CTRL_RBRACKET);
  return tui;
}

/** The lines of the open card, from its titled top border to its bottom border. */
function cardLines(frame: string, titleFragment: string): string[] {
  const lines = frame.split("\n");
  const start = lines.findIndex((l) => l.includes("╭") && l.includes(titleFragment));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start; i < lines.length; i++) {
    out.push(lines[i]!);
    if (i > start && lines[i]!.includes("╰")) break;
  }
  return out;
}

describe("request card answers once", () => {
  // Ported from the reviewer's failing case: Enter on arrival does nothing; two Enters after a choice answer once.
  it.each(["permission", "question"] as const)("Enter on arrival and repeated Enter after a choice, %s", async (kind) => {
    const ella = kind === "permission" ? permissionAgent() : questionAgent();
    const g = gate();
    const respondInteraction = vi.fn(async () => {
      await g.wait;
      return { ok: true };
    });
    const tui = await openRequest(ella, respondInteraction as never);
    try {
      await keys(tui, ENTER + ENTER);
      expect(respondInteraction).toHaveBeenCalledTimes(0);
      await keys(tui, kind === "permission" ? RIGHT : DOWN);
      expect(tui.lastFrame()).toContain(kind === "permission" ? "Approve once" : "Monday");
      await keys(tui, ENTER + ENTER);
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      // While pending, the card says so in words, and a later Enter does nothing either.
      expect(tui.lastFrame()).toContain("Sending your answer…");
      await keys(tui, ENTER);
      expect(respondInteraction).toHaveBeenCalledTimes(1);
    } finally {
      g.release();
      await tui.settle();
      await tui.unmount();
    }
  });

  it("a typed answer on the last of several questions is sent once", async () => {
    const ella = questionAgent({
      title: "Two questions",
      questions: [
        { id: "date", question: "Which date?" },
        { id: "place", question: "Which place?" },
      ],
    } as Partial<PendingInteraction>);
    const g = gate();
    const respondInteraction = vi.fn(async () => {
      await g.wait;
      return { ok: true };
    });
    const tui = await openRequest(ella, respondInteraction as never);
    try {
      await keys(tui, "Monday", ENTER);
      expect(tui.lastFrame()).toContain("(2 of 2)");
      await keys(tui, "Paris", ENTER + ENTER);
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect((respondInteraction.mock.calls[0] as unknown[])[0]).toMatchObject({
        answers: { date: ["Monday"], place: ["Paris"] },
      });
      expect(tui.lastFrame()).toContain("Sending your answer…");
    } finally {
      g.release();
      await tui.settle();
      await tui.unmount();
    }
  });

  it.each(["permission", "question"] as const)("a failed answer releases the guard so the human can try again, %s", async (kind) => {
    const ella = kind === "permission" ? permissionAgent() : questionAgent();
    let calls = 0;
    const respondInteraction = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("daemon unreachable");
      return { ok: true };
    });
    const tui = await openRequest(ella, respondInteraction as never);
    try {
      await keys(tui, kind === "permission" ? RIGHT : DOWN, ENTER);
      await flush(tui);
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("not sent");
      expect(tui.lastFrame()).not.toContain("Sending your answer…");
      await keys(tui, ENTER);
      await flush(tui);
      expect(respondInteraction).toHaveBeenCalledTimes(2);
    } finally {
      await tui.unmount();
    }
  });
});

describe("a long request scrolls inside the card", () => {
  const LONG = Array.from({ length: 42 }, (_, i) => `Inspect document ${i + 1}`).join("\n");

  // Ported from the reviewer's failing case.
  it("lets a keyboard reader inspect the last line of a long request before choosing", async () => {
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const tui = await openRequest(permissionAgent(LONG), respondInteraction as never);
    try {
      expect(tui.lastFrame()).toContain("Inspect document 1");
      expect(tui.lastFrame()).not.toContain("Inspect document 42");
      for (let i = 0; i < 8; i++) await keys(tui, PGDN);
      await keys(tui, END);
      expect(respondInteraction).not.toHaveBeenCalled();
      expect(tui.lastFrame()).toContain("Inspect document 42");
    } finally {
      await tui.unmount();
    }
  });

  it("keeps the choices and the hint row in the card while the text scrolls; arrows still choose", async () => {
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const tui = await openRequest(permissionAgent(LONG), respondInteraction as never);
    try {
      const check = () => {
        const card = cardLines(tui.lastFrame(), "asks permission").join("\n");
        expect(card).toContain("Approve once");
        expect(card).toContain("Refuse");
        expect(card).toContain("PgUp/PgDn read the rest");
        expect(card).toContain("╰");
      };
      check();
      await keys(tui, PGDN);
      expect(tui.lastFrame()).not.toMatch(/Inspect document 1\s/);
      expect(tui.lastFrame()).toContain("Inspect document 12");
      expect(tui.lastFrame()).not.toContain("Inspect document 42");
      check();
      await keys(tui, END);
      expect(tui.lastFrame()).toContain("Inspect document 42");
      check();
      await keys(tui, PGUP);
      expect(tui.lastFrame()).not.toContain("Inspect document 42");
      expect(tui.lastFrame()).toContain("Inspect document 32");
      await keys(tui, HOME);
      expect(tui.lastFrame()).toMatch(/Inspect document 1\s/);
      expect(tui.lastFrame()).not.toContain("Inspect document 42");
      check();
      // Arrow keys choose; they do not scroll.
      await keys(tui, RIGHT);
      expect(tui.lastFrame()).toContain("Enter confirms your choice: Approve once.");
      expect(tui.lastFrame()).toMatch(/Inspect document 1\s/);
    } finally {
      await tui.unmount();
    }
  });

  it("a request that fits shows no read-the-rest hint", async () => {
    const tui = await openRequest(permissionAgent(), vi.fn(async () => ({ ok: true })) as never);
    try {
      expect(tui.lastFrame()).toContain("rm -rf build");
      expect(tui.lastFrame()).not.toContain("PgUp/PgDn");
    } finally {
      await tui.unmount();
    }
  });

  it("a long question scrolls the same way", async () => {
    const ella = questionAgent({
      questions: [{ id: "date", question: LONG, options: [{ label: "Monday" }, { label: "Friday" }] }],
    } as Partial<PendingInteraction>);
    const tui = await openRequest(ella, vi.fn(async () => ({ ok: true })) as never);
    try {
      expect(tui.lastFrame()).not.toContain("Inspect document 42");
      expect(tui.lastFrame()).toContain("PgUp/PgDn read the rest");
      await keys(tui, END);
      expect(tui.lastFrame()).toContain("Inspect document 42");
      expect(tui.lastFrame()).toContain("Monday");
      expect(tui.lastFrame()).toContain("Leave it waiting");
    } finally {
      await tui.unmount();
    }
  });
});

const WEB: Team = { id: "t_web", name: "web", boardChannel: "hq/web", cwd: "/repo", createdAt: "2026-12-01T10:00:00Z" };

function webSnapshot() {
  const monk = makeAgent("s_monk", "monk", { teamId: WEB.id, boardProfile: "web-monk" });
  const dizzy = makeAgent("s_dizzy", "dizzy", { teamId: WEB.id, boardProfile: "web-dizzy" });
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = "team:t_web";
  return makeSnapshot({ teams: [WEB], sessions: [monk, dizzy], workspace: ws });
}

describe("new team is created once", () => {
  const draftTeam: Team = { ...WEB, id: "new-team", name: "release", boardChannel: "hq/release" };

  // Ported from the reviewer's failing case.
  it("creates one team with the selected agents when Enter repeats during creation", async () => {
    const snap = webSnapshot();
    const g = gate();
    const createTeam = vi.fn(async () => {
      await g.wait;
      return { team: draftTeam, sessions: [] };
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap, { createTeam })} cwd="/repo" />, {
      columns: 80,
      rows: 24,
    });
    try {
      await tui.settle();
      await keys(tui, LEFT, "n", "release", ENTER, ENTER, ENTER, ENTER, ENTER);
      expect(createTeam).not.toHaveBeenCalled();
      await keys(tui, ENTER + ENTER);
      expect(createTeam).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("Creating the team…");
      await keys(tui, ENTER);
      expect(createTeam).toHaveBeenCalledTimes(1);
    } finally {
      g.release();
      await tui.settle();
      await tui.unmount();
    }
  });

  it("a failed creation shows the error and releases the guard", async () => {
    const snap = webSnapshot();
    let calls = 0;
    const createTeam = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("name already taken");
      return { team: draftTeam, sessions: [] };
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap, { createTeam })} cwd="/repo" />, {
      columns: 80,
      rows: 24,
    });
    try {
      await tui.settle();
      await keys(tui, LEFT, "n", "release", ENTER, ENTER, ENTER, ENTER, ENTER, ENTER);
      await flush(tui);
      expect(createTeam).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("name already taken");
      expect(tui.lastFrame()).not.toContain("Creating the team…");
      await keys(tui, ENTER);
      await flush(tui);
      expect(createTeam).toHaveBeenCalledTimes(2);
    } finally {
      await tui.unmount();
    }
  });
});

const hosts: HostRuntimeState[] = [{ alias: "local", target: "localhost", status: "connected", harnesses: [] }];

describe("new standalone agent is started once", () => {
  const render = (onCreateSession: () => Promise<void>) =>
    renderTui(
      <NewTeamModal
        cwd="/workspace"
        initialMode="solo"
        templates={[]}
        teams={[]}
        hosts={hosts}
        availableHarnesses={["claude"]}
        onCreateTeam={vi.fn(async () => {})}
        onCreateSession={onCreateSession}
        onClose={vi.fn()}
      />,
      { columns: 80, rows: 24 },
    );

  it("two Enters on the last field start one agent", async () => {
    const g = gate();
    const onCreateSession = vi.fn(async () => {
      await g.wait;
    });
    const tui = await render(onCreateSession);
    try {
      await tui.settle();
      await keys(tui, UP, ENTER + ENTER);
      expect(onCreateSession).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("Starting the agent…");
    } finally {
      g.release();
      await tui.settle();
      await tui.unmount();
    }
  });

  it("a failure releases the guard", async () => {
    let calls = 0;
    const onCreateSession = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("host offline");
    });
    const tui = await render(onCreateSession);
    try {
      await tui.settle();
      await keys(tui, UP, ENTER);
      await flush(tui);
      expect(tui.lastFrame()).toContain("host offline");
      await keys(tui, ENTER);
      await flush(tui);
      expect(onCreateSession).toHaveBeenCalledTimes(2);
    } finally {
      await tui.unmount();
    }
  });
});

describe("a teammate is added once", () => {
  const render = (onAdd: () => Promise<void>) =>
    renderTui(<AddTeammateModal team={WEB} hosts={hosts} availableHarnesses={["claude"]} onAdd={onAdd} onClose={vi.fn()} />, {
      columns: 80,
      rows: 24,
    });

  it("two Enters add one teammate", async () => {
    const g = gate();
    const onAdd = vi.fn(async () => {
      await g.wait;
    });
    const tui = await render(onAdd);
    try {
      await tui.settle();
      await keys(tui, ENTER + ENTER);
      expect(onAdd).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("Adding the teammate…");
    } finally {
      g.release();
      await tui.settle();
      await tui.unmount();
    }
  });

  it("a failure releases the guard", async () => {
    let calls = 0;
    const onAdd = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("no capacity");
    });
    const tui = await render(onAdd);
    try {
      await tui.settle();
      await keys(tui, ENTER);
      await flush(tui);
      expect(tui.lastFrame()).toContain("no capacity");
      await keys(tui, ENTER);
      await flush(tui);
      expect(onAdd).toHaveBeenCalledTimes(2);
    } finally {
      await tui.unmount();
    }
  });
});

describe("a session is imported once", () => {
  const candidates: ExternalSessionCandidate[] = [
    {
      harness: "claude",
      host: "local",
      sessionId: "sess-1",
      cwd: "/workspace/project",
      title: "An earlier conversation",
      updatedAt: "2026-12-01T12:00:00.000Z",
      isLiveElsewhere: false,
      supportsFork: true,
    },
  ];
  const render = (onImport: () => Promise<void>) =>
    renderTui(<ImportSessionModal teams={[WEB]} loadCandidates={async () => candidates} onImport={onImport} onClose={vi.fn()} />, {
      columns: 80,
      rows: 24,
    });

  it("two Enters import once, and a failure releases the guard", async () => {
    let calls = 0;
    const g = gate();
    const onImport = vi.fn(async () => {
      calls += 1;
      await g.wait;
      if (calls === 1) throw new Error("session locked");
    });
    const tui = await render(onImport);
    try {
      await flush(tui);
      expect(tui.lastFrame()).toContain("An earlier conversation");
      await keys(tui, ENTER + ENTER);
      expect(onImport).toHaveBeenCalledTimes(1);
      g.release();
      await flush(tui);
      expect(tui.lastFrame()).toContain("session locked");
      await keys(tui, ENTER);
      await flush(tui);
      expect(onImport).toHaveBeenCalledTimes(2);
    } finally {
      g.release();
      await tui.unmount();
    }
  });
});

describe("Settings → Teams opens Team Settings", () => {
  it.each([
    [80, 24],
    [140, 36],
  ])("↵ on a team row closes Settings and opens that team's Team Settings at %ix%i", async (columns, rows) => {
    const team: Team = { ...ALPHA, ephemeralMaxPerAgent: 3, ephemeralEffort: "low" };
    const snap = makeSnapshot({ teams: [team] });
    const updateTeamSettings = vi.fn(async () => team);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={makeBackend(snap, { updateTeamSettings })} cwd="/repo" />,
      { columns, rows },
    );
    try {
      await tui.settle();
      await keys(tui, "/settings", ENTER);
      expect(tui.lastFrame()).toContain("hq2 Settings");
      // Settings opens on Appearance: esc to the section list, then Quota → Notifications → Board → Teams.
      await keys(tui, "\x1b", DOWN, DOWN, DOWN, DOWN);
      expect(tui.lastFrame()).toContain("hq2 Settings · Teams");
      expect(tui.lastFrame()).toContain("#alpha");
      expect(tui.lastFrame()).toContain("Helpers 0 of 3 active · ");
      await keys(tui, ENTER, ENTER);
      const frame = tui.lastFrame();
      expect(frame).not.toContain("hq2 Settings");
      expect(frame).toContain("Team Settings → #alpha");
      expect(frame).toContain("‹ 3 ›");
      expect(updateTeamSettings).not.toHaveBeenCalled();
      // Esc closes it; /team-settings opens the same dialog on screen.
      await keys(tui, "\x1b");
      expect(tui.lastFrame()).not.toContain("Team Settings → #alpha");
      await keys(tui, "/team-settings", ENTER);
      expect(tui.lastFrame()).toContain("Team Settings → #alpha");
    } finally {
      await tui.unmount();
    }
  });
});
