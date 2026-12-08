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
import { emptyReadState, markThreadSeen } from "../src/tui/redesign/nav-model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Package D: in a thread's reading mode `m` shows only the replies by the human or to him, with one line for
 * each run of replies left out, and `m` again brings back the whole thread at the reply that was at the top.
 */

const ESC = "\x1b";
const UP = "\x1b[A";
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

function summary(over: Partial<BoardThreadSummary> & { id: string }): BoardThreadSummary {
  const text = over.rootText ?? over.title ?? over.id;
  return {
    channel: "hq/web",
    title: text.split("\n")[0]!,
    rootText: text,
    preview: text,
    authorLabel: SAM_ID,
    isHuman: true,
    labels: {},
    replyCount: 0,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...over,
  };
}

// 60 replies: 6 by the human (10, 20, 30, 40, 50, 58), each answered by the next one, 4 naming him
// (5, 25, 35, 45), one naming him only inside code (15). Everything else is agents talking to each other.
// (Package H: his handle is the signed-in account, mentions use it exactly, and the answers address no one else.)
// As the Board sends it, his messages carry only his opaque account id, which the sign-in reports (`vercelUserId`).
const SAM_ID = "Sm1aLo2pEz3xYy4zZz5wWw6v";
const HUMAN_AT = new Set([10, 20, 30, 40, 50, 58]);
const NAMING: Record<number, string> = {
  5: "@sam-lopez can you look at the deploy",
  25: "Sam, the canary is green",
  35: "@hq2/sam-lopez the build is red",
  45: "sam: one question about the cache",
};
const SELECTED = new Set<number>([...HUMAN_AT, ...[...HUMAN_AT].map((n) => n + 1), 5, 25, 35, 45]);

function mainThread(s: BoardThreadSummary): BoardThread {
  const replies: BoardMessage[] = [];
  for (let n = 1; n <= 60; n++) {
    const tag = `tag ${String(n).padStart(3, "0")}`;
    const human = HUMAN_AT.has(n);
    const text = human
      ? `${tag} what is the status here`
      : NAMING[n]
        ? `${NAMING[n]} (${tag})`
        : n === 15
          ? `${tag} run \`notify @sam-lopez\` when done`
          : HUMAN_AT.has(n - 1)
            ? `${tag} here is the answer`
            : `${tag} @hq2/web-dizzy agent talk`;
    replies.push({
      id: `${s.id}_r${n}`,
      channel: s.channel,
      threadId: s.id,
      text,
      createdAt: new Date(Date.parse(s.createdAt) + n * 60_000).toISOString(),
      by: human ? { handle: SAM_ID } : { profile: n % 2 ? "web-monk" : "web-dizzy" },
    });
  }
  return {
    root: { id: s.id, channel: s.channel, text: s.rootText ?? s.title, createdAt: s.createdAt, by: { handle: SAM_ID } },
    replies,
  };
}

function tagsOnScreen(frame: string): number[] {
  return [...frame.matchAll(/tag (\d{3})/g)].map((m) => Number(m[1]));
}

async function openApp(): Promise<RenderedTui> {
    const main = summary({
      id: "th_main",
      rootText: "Main thread",
      replyCount: 60,
      createdAt: "2026-12-06T11:00:00.000Z",
      updatedAt: "2026-12-06T12:00:00.000Z",
    });
    const second = summary({
      id: "th_second",
      rootText: "Second thread",
      replyCount: 1,
      createdAt: "2026-12-05T11:00:00.000Z",
      updatedAt: "2026-12-05T12:00:00.000Z",
    });
    const secondThread: BoardThread = {
      root: { id: "th_second", channel: "hq/web", text: "Second thread", createdAt: second.createdAt, by: { handle: SAM_ID } },
      replies: [
        { id: "th_second_r1", channel: "hq/web", threadId: "th_second", text: "second agent talk", createdAt: second.updatedAt, by: { profile: "web-monk" } },
      ],
    };
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_web";
    const snap: DaemonSnapshot = {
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
        vercelUser: "sam-lopez",
        vercelUserId: SAM_ID,
        availableTeams: [],
        checkedAt: "2026-12-06T10:00:00Z",
      },
      pluginViews: [],
      plugins: [],
      workspace: ws,
      artifacts: [],
    } as DaemonSnapshot;
    const backend = makeBackend(snap, {
      listBoardThreads: async () => [main, second],
      readBoardThread: async (id: string) => (id === "th_main" ? mainThread(main) : secondThread),
    });
    let seeded = emptyReadState(LONG_AGO);
    seeded = markThreadSeen(seeded, "th_main", 60, "2026-12-06T13:00:00.000Z");
    seeded = markThreadSeen(seeded, "th_second", 1, "2026-12-06T13:00:00.000Z");
    const store = createMemoryReadStateStore(seeded);
    return renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
      { columns: 150, rows: 50 },
    );
}

describe("only mine in a thread", () => {
  it("m shows the first post and the replies by or to the human with 'not shown' lines, m again shows all at the same reply, typing and help are unaffected, and another thread opens with all replies", async () => {
    const tui = await openApp();
    try {
      await tui.settle();
      await tui.settle();
      await keys(tui, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      expect(tui.lastFrame()).toContain("tag 060");

      // Esc then m: only the selected replies, a line where replies were left out, and the counts
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      await keys(tui, "m");
      await tui.settle();
      let frame = tui.lastFrame();
      expect(SELECTED.size).toBe(16);
      expect(frame).toContain("showing 16 of 60 replies: by you or to you · m shows all");
      const shown = tagsOnScreen(frame);
      expect(shown.length).toBeGreaterThan(3);
      expect(shown.filter((n) => !SELECTED.has(n))).toEqual([]);
      // At the end: 58 (his), 59 (the answer), then reply 60 left out
      expect(shown).toContain(59);
      expect(frame).toContain("… 1 reply not for you, not shown");
      expect(frame).toContain("… 6 replies not for you, not shown"); // 52..57
      // The footer gains nothing
      expect(frame).not.toContain("m only mine");

      // From the top: the first post, then the 4 agent replies before the first selected one
      await keys(tui, "g");
      await tui.settle();
      frame = tui.lastFrame();
      expect(frame).toContain("Main thread");
      expect(frame).toContain("… 4 replies not for you, not shown");
      expect(tagsOnScreen(frame)[0]).toBe(5);
      expect(frame).toContain("… 8 replies not for you, not shown"); // 12..19 (15 names him only in code)
      expect(tagsOnScreen(frame).filter((n) => !SELECTED.has(n))).toEqual([]);

      // Move down so that a reply in the middle is at the top, then back to the whole thread: the same reply on top
      await keys(tui, "d");
      await tui.settle();
      const topInMine = tagsOnScreen(tui.lastFrame())[0]!;
      expect(topInMine).toBeGreaterThan(5);
      expect(SELECTED.has(topInMine)).toBe(true);
      await keys(tui, "m");
      await tui.settle();
      await tui.settle();
      frame = tui.lastFrame();
      expect(frame).not.toContain("showing 16 of 60");
      expect(frame).not.toContain("not shown");
      expect(tagsOnScreen(frame)[0]).toBe(topInMine);
      // and the replies around it are back
      expect(tagsOnScreen(frame)).toContain(topInMine + 2);

      // Typing is unaffected: after r the letter m is text, the view stays whole
      await keys(tui, "r", "m");
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).not.toContain("showing 16 of 60");
      expect(tui.lastFrame()).toMatch(/▎ m\s*$/m);

      // h lists the key
      await keys(tui, ESC, "h");
      expect(tui.lastFrame()).toContain("show only the replies by you or to you");
      await keys(tui, ESC);
      expect(tui.lastFrame()).not.toContain("hq2 shortcuts");

      // Only mine on, then another thread: it opens with all its replies, and so does this one again
      await keys(tui, "m");
      await tui.settle();
      expect(tui.lastFrame()).toContain("showing 16 of 60");
      await keys(tui, ESC, UP, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Second thread");
      expect(tui.lastFrame()).toContain("second agent talk");
      expect(tui.lastFrame()).not.toContain("showing");
      await keys(tui, ESC, ESC, DOWN, ENTER);
      await tui.settle();
      expect(tui.lastFrame()).toContain("#web  /  Main thread");
      expect(tui.lastFrame()).not.toContain("showing 16 of 60");
      expect(tui.lastFrame()).not.toContain("not shown");
      // (it returns to where it was left; the replies between agents are there again)
      const back = tagsOnScreen(tui.lastFrame());
      expect(back.length).toBeGreaterThan(3);
      expect(back.some((n) => !SELECTED.has(n))).toBe(true);
    } finally {
      tui.unmount();
    }
  }, 20_000);

  it("switching on with an agent reply at the top puts the nearest shown reply after it at the top, and & switches the short view off and says so", async () => {
    const tui = await openApp();
    try {
      await tui.settle();
      await tui.settle();
      await keys(tui, ENTER);
      await tui.settle();
      await keys(tui, ESC, "g");
      await tui.settle();
      // Down to an agent reply that is not shown in the short view
      let top = tagsOnScreen(tui.lastFrame())[0]!;
      for (let i = 0; i < 40 && (SELECTED.has(top) || top < 2); i++) {
        await keys(tui, "j", "j", "j");
        top = tagsOnScreen(tui.lastFrame())[0]!;
      }
      expect(SELECTED.has(top)).toBe(false);
      const expected = [...SELECTED].sort((a, b) => a - b).find((n) => n > top)!;
      await keys(tui, "m");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("showing 16 of 60");
      expect(tagsOnScreen(tui.lastFrame())[0]).toBe(expected);

      // The line filter reads the whole thread: it switches the short view off, and the status line says so
      await keys(tui, "&", "a", "g", "e", "n", "t", ENTER);
      await tui.settle();
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).not.toContain("showing 16 of 60");
      expect(frame).toContain("the filter reads the whole thread · m shows only yours");
      expect(frame).not.toContain("not shown");
      // m now clears the filter and shows the short view again
      await keys(tui, "m");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("line filter cleared · showing 16 of 60 replies");
      expect(tagsOnScreen(tui.lastFrame()).filter((n) => !SELECTED.has(n))).toEqual([]);
    } finally {
      tui.unmount();
    }
  }, 20_000);
});
