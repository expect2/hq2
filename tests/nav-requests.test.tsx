import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package C: a request from an agent is a card that states it in full, in plain words, wherever it appears:
 * the request dialog (permission or question), the banner of an agent's own view, and the line above a decision
 * thread's box.
 */

const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const ENTER = "\r";
const CTRL_RBRACKET = "\x1d";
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

const ALPHA = { id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" };

/** The lines of the open dialog (from its titled top border to its bottom border), inner text only. */
function dialogLines(frame: string, titleFragment: string): string[] {
  const lines = frame.split("\n");
  const start = lines.findIndex((l) => l.includes("╭") && l.includes(titleFragment));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]!;
    out.push(l);
    if (i > start && l.includes("╰")) break;
  }
  return out.map((l) => {
    const a = l.indexOf("│");
    const b = l.lastIndexOf("│");
    return a >= 0 && b > a ? l.slice(a + 1, b).trim() : l.trim();
  });
}

const LONG_COMMAND =
  "psql postgres://deploy@db.internal:5432/payments --single-transaction --set ON_ERROR_STOP=1 " +
  "-c 'ALTER TABLE invoices ADD COLUMN settled_at timestamptz; UPDATE invoices SET settled_at = now() " +
  "WHERE status = ''paid'' AND settled_at IS NULL; CREATE INDEX CONCURRENTLY invoices_settled_at_idx ON invoices (settled_at);'";

function permissionAgent(name = "ella", id = "s_ella"): AgentSession {
  const interaction: PendingInteraction = {
    id: `perm_${name}`,
    kind: "permission",
    toolName: "Bash",
    title: "Allow Bash?",
    detail: LONG_COMMAND,
    options: [
      { id: "allow", label: "Allow once", decision: "allow" },
      { id: "allow_session", label: "Allow Bash", decision: "allow_session" },
      { id: "deny", label: "Deny", decision: "deny" },
    ],
    requestedAt: "2026-12-06T10:20:00Z",
  };
  return makeAgent(id, name, {
    teamId: "t1",
    boardProfile: `alpha-${name}`,
    status: "waiting_for_input",
    pendingInteraction: interaction,
  });
}

describe("requests are cards that say what is asked, in full and in plain words", () => {
  it("permission card: the full long command wrapped, three choices none lit, Enter waits for a choice, then answers once", async () => {
    const ella = permissionAgent();
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella] });
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, { respondInteraction });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 40,
    });
    try {
      await tui.settle();
      // Ctrl+] with exactly one waiting request opens it.
      await keys(tui, CTRL_RBRACKET);
      const frame = tui.lastFrame();
      const dlg = dialogLines(frame, "ella asks permission");
      expect(dlg.length).toBeGreaterThan(0);
      const text = dlg.join("\n");
      expect(text).toContain("Run:");
      // The whole command is there, wrapped over several lines and never cut.
      const runIdx = dlg.findIndex((l) => l === "Run:");
      const inIdx = dlg.findIndex((l) => l.startsWith("in /repo/ella"));
      expect(runIdx).toBeGreaterThanOrEqual(0);
      expect(inIdx).toBeGreaterThan(runIdx + 2);
      const commandLines = dlg.slice(runIdx + 1, inIdx);
      expect(commandLines.length).toBeGreaterThan(1);
      expect(commandLines.join(" ").replace(/\s+/g, " ")).toBe(LONG_COMMAND.replace(/\s+/g, " "));
      expect(text).not.toContain("…");

      // Three choices in words, none lit.
      expect(text).toContain("Approve once");
      expect(text).toContain("Approve for this session");
      expect(text).toContain("Refuse");
      expect(text).not.toContain("▸");
      expect(text).toContain("Nothing is chosen yet. Choose with ← →, then press Enter.");
      // Hints in words; Tab is never advertised.
      expect(text).toContain("Esc leave it waiting");
      expect(text).toContain("Enter confirm your choice");
      expect(text).not.toMatch(/Tab/);

      // Enter with nothing chosen does nothing.
      await keys(tui, ENTER);
      expect(respondInteraction).not.toHaveBeenCalled();
      expect(tui.lastFrame()).toContain("ella asks permission");

      // → lights the first choice; Enter answers once with that choice.
      await keys(tui, RIGHT);
      const lit = dialogLines(tui.lastFrame(), "ella asks permission").join("\n");
      expect(lit).toContain("▸ Approve once");
      expect(lit).not.toContain("Nothing is chosen yet");
      await keys(tui, ENTER);
      await tui.settle();
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect(respondInteraction).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "s_ella", interactionId: "perm_ella", optionId: "allow", decision: "allow" }),
      );
    } finally {
      tui.unmount();
    }
  });

  it("Esc closes the permission card and the request is still waiting", async () => {
    const ella = permissionAgent();
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella] });
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, { respondInteraction });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 40,
    });
    try {
      await tui.settle();
      await keys(tui, CTRL_RBRACKET);
      expect(tui.lastFrame()).toContain("ella asks permission");
      await keys(tui, RIGHT, ESC);
      expect(tui.lastFrame()).not.toContain("ella asks permission");
      expect(respondInteraction).not.toHaveBeenCalled();
      // Still waiting: the team page still lists it and Ctrl+] opens it again.
      expect(tui.lastFrame()).toContain("ella asks your permission");
      await keys(tui, CTRL_RBRACKET);
      expect(tui.lastFrame()).toContain("ella asks permission");
      expect(dialogLines(tui.lastFrame(), "ella asks permission").join("\n")).not.toContain("▸");
    } finally {
      tui.unmount();
    }
  });

  it("question card: the full question, its options, who gets the answer; ↑ ↓ reach the options and the box", async () => {
    const longQuestion =
      "Which region should the new payments cluster run in, given that the largest customers are in Frankfurt " +
      "and Dublin and the existing database replicas live in us-east-1 and eu-west-1?";
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "q_region",
        kind: "question",
        title: "Clarifying question",
        options: [],
        questions: [
          {
            id: "q1",
            question: longQuestion,
            options: [{ label: "eu-west-1" }, { label: "eu-central-1" }, { label: "us-east-1" }],
          },
        ],
        requestedAt: "2026-12-06T10:20:00Z",
      },
    });
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella] });
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, { respondInteraction });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 40,
    });
    try {
      await tui.settle();
      await keys(tui, CTRL_RBRACKET);
      const dlg = dialogLines(tui.lastFrame(), "ella asks you a question");
      expect(dlg.length).toBeGreaterThan(0);
      const text = dlg.join("\n");
      expect(dlg.join(" ").replace(/\s+/g, " ")).toContain(longQuestion);
      expect(text).toContain("eu-west-1");
      expect(text).toContain("eu-central-1");
      expect(text).toContain("Your answer goes to ella only");
      expect(text).toContain("Esc leave it waiting");
      expect(text).not.toMatch(/Tab/);
      expect(text).not.toContain("▸");

      // Enter on the empty box sends nothing.
      await keys(tui, ENTER);
      expect(respondInteraction).not.toHaveBeenCalled();

      // Down from the box goes to the first option, Down again to the second, Up back to the first.
      await keys(tui, DOWN, DOWN);
      expect(dialogLines(tui.lastFrame(), "ella asks you a question").join("\n")).toContain("▸ eu-central-1");
      await keys(tui, UP);
      expect(dialogLines(tui.lastFrame(), "ella asks you a question").join("\n")).toContain("▸ eu-west-1");
      await keys(tui, ENTER);
      await tui.settle();
      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect(respondInteraction).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "s_ella", interactionId: "q_region", answers: { q1: ["eu-west-1"] } }),
      );
    } finally {
      tui.unmount();
    }
  });

  it("the agent view announces a waiting request in words and says what opens it", async () => {
    const ella = permissionAgent();
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella] });
    const backend = makeBackend(snap);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 40,
    });
    try {
      await tui.settle();
      await keys(tui, CTRL_K);
      for (const ch of "ella") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      const frame = tui.lastFrame();
      const banner = frame.split("\n").find((l) => l.includes("ella asks your permission"));
      expect(banner).toBeDefined();
      // The agent view opens with the keyboard in its message box, so the hint names Ctrl+].
      expect(banner).toContain("Ctrl+] opens the request");
      expect(frame).not.toContain("Esc → ↵");
      expect(frame).not.toContain("/review ·");
    } finally {
      tui.unmount();
    }
  });

  it("with several waiting requests the agent view's hint says Ctrl+] shows them all", async () => {
    const ella = permissionAgent("ella", "s_ella");
    const wayne = permissionAgent("wayne", "s_wayne");
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella, wayne] });
    const backend = makeBackend(snap);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 40,
    });
    try {
      await tui.settle();
      await keys(tui, CTRL_K);
      for (const ch of "ella") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      const banner = tui
        .lastFrame()
        .split("\n")
        .find((l) => l.includes("ella asks your permission"));
      expect(banner).toBeDefined();
      expect(banner).toContain("Ctrl+] shows the 2 waiting requests");
      expect(banner).not.toContain("opens the request");
    } finally {
      tui.unmount();
    }
  });

  it("a decision thread says above its box that the reply is the answer, until the reply is settled", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const decThread: BoardThreadSummary = {
      id: "th_dec",
      channel: "hq/alpha",
      title: "Approve migration?",
      rootText: "Approve migration?",
      preview: "Approve migration?",
      authorLabel: "@alpha-ella",
      isHuman: false,
      labels: { status: "open", request: "decision" },
      replyCount: 0,
      createdAt: "2026-12-06T10:00:00Z",
      updatedAt: "2026-12-06T10:00:00Z",
    };
    const snap = makeSnapshot({ teams: [ALPHA], sessions: [ella] });
    const replyBoardThread = vi.fn(async (tid: string, text: string) => ({
      id: "rep_1",
      channel: "hq/alpha",
      threadId: tid,
      text,
      createdAt: "2026-12-06T10:05:00Z",
      by: { handle: "meir" },
    }));
    const markDecisionSettled = vi.fn(async () => {});
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [decThread],
      readBoardThread: async () => ({
        root: {
          id: "th_dec",
          channel: "hq/alpha",
          text: "Approve migration?",
          createdAt: "2026-12-06T10:00:00Z",
          by: { profile: "alpha-ella" },
          labels: { status: "open", request: "decision" },
        },
        replies: [] as BoardMessage[],
      }),
      replyBoardThread,
      markDecisionSettled,
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120,
      rows: 32,
    });
    const LINE = "ella asks you for a decision. Your reply here is the answer.";
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread, the decision, is open with its box focused.
      const frame = tui.lastFrame();
      expect(frame).toContain("#alpha  /  Approve migration?");
      const lines = frame.split("\n");
      const at = lines.findIndex((l) => l.includes(LINE));
      expect(at).toBeGreaterThan(0);
      // Directly above the message box: the next line is the box's top edge.
      expect(lines[at + 1]).toMatch(/[╭┌─]/);

      for (const ch of "Approved") await keys(tui, ch);
      await keys(tui, ENTER);
      await tui.settle();
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(markDecisionSettled).toHaveBeenCalled();
      expect(tui.lastFrame()).not.toContain("asks you for a decision");
    } finally {
      tui.unmount();
    }
  });
});
