import { describe, expect, it, vi } from "vitest";
import type { AgentSession, BoardMessage, DaemonEvent, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { buildThreadSummaries } from "../src/daemon/board-router.js";
import { emptyReadState, type ReadState } from "../src/tui/redesign/nav-model.js";
import type { ReadStateStore } from "../src/tui/redesign/read-state.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Review fixes, package A: in a thread's reading mode the lit artifact-card action is always on screen before Enter
 * opens it, and a lit action uses the neutral selection surface with a focus-coloured marker.
 */

const ESC = "\x1b";
const DOWN = "\x1b[B";
const ENTER = "\r";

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
    sendInput: vi.fn(async () => {}),
    respondInteraction: vi.fn(async () => ({ ok: true })),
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
    postBoardMessage: vi.fn(async () => null),
    replyBoardThread: vi.fn(async () => null),
    attachSession: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    setLastConversation: async () => {},
    markActivityRead: async () => {},
    ...overrides,
  } as WorkspaceRedesignBackend;
}

const artifact17 = {
  ref: "A17",
  latestRevisionRef: "A17@2",
  latestRevisionNumber: 2,
  title: "Webhook retries",
  author: "wayne",
  conversationId: "team:t1",
  channel: "hq/payments",
  threadId: "th_art_17",
  summary: "Capped retries at 60s",
  parts: [
    { name: "notes.md", kind: "markdown" as const },
    { name: "demo.html", kind: "html" as const },
  ],
  changeFileCount: 3,
  walkthroughStopCount: 4,
  annotationCount: 2,
  updatedAt: "2026-12-06T10:05:00Z",
};

/** The reviewer's fixture: a team whose newest thread is an artifact post with `replyCount` replies. */
async function renderArtifactThread(columns: number, rows: number, replyCount: number, readStateStore?: ReadStateStore) {
  const wayne = makeAgent("s_wayne", "wayne", { teamId: "t1", boardProfile: "payments-wayne" });
  const snap = makeSnapshot({
    teams: [{ id: "t1", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-06T10:00:00Z" }],
    sessions: [wayne],
    artifacts: [artifact17],
  });
  const root: BoardMessage = {
    id: "th_art_17",
    channel: "hq/payments",
    text: "Published A17@2 — Webhook retries",
    createdAt: "2026-12-06T10:05:00Z",
    by: { profile: "payments-wayne" },
    labels: { artifact: "A17" },
  };
  const openArtifactUrl = vi.fn(async (ref: string, _rev?: number, _opts?: { view?: string; target?: string }) => ({
    url: `http://127.0.0.1:1/a/${ref}`,
    ref,
  }));
  const backend = makeBackend(snap, {
    listBoardThreads: async () => buildThreadSummaries([root]),
    readBoardThread: async () => ({
      root,
      replies: Array.from({ length: replyCount }, (_, i) => ({
        id: `reply-${i}`,
        text: `Reply example ${i}`,
        threadId: root.id,
        channel: root.channel,
        by: { profile: "payments-wayne" },
        createdAt: root.createdAt,
      })),
    }),
    openArtifactUrl,
    openUrlInBrowser: vi.fn(() => true),
  });
  const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={readStateStore} />, { columns, rows });
  await tui.settle();
  await tui.settle();
  await keys(tui, ESC); // out of the thread's message box: READING
  return { tui, openArtifactUrl };
}

describe("thread artifact card: the lit action is on screen before Enter opens it", () => {
  it.each([
    [80, 24],
    [140, 40],
  ])("short thread at %i x %i: Enter opens each action in turn", async (columns, rows) => {
    const { tui, openArtifactUrl } = await renderArtifactThread(columns, rows, 0);
    try {
      const expected: Array<[string, string | undefined]> = [
        ["walkthrough", undefined],
        ["diff", undefined],
        ["read", "notes.md"],
        ["preview", "demo.html"],
      ];
      for (const [i, [view, target]] of expected.entries()) {
        if (i > 0) await keys(tui, DOWN);
        await keys(tui, ENTER);
        const call = openArtifactUrl.mock.calls.at(-1);
        expect(call?.[0]).toBe("A17");
        expect(call?.[1]).toBe(2);
        expect(call?.[2]).toMatchObject({ view, target });
      }
    } finally {
      await tui.unmount();
    }
  });

  it.each([
    [80, 24],
    [140, 40],
  ])("75 replies at %i x %i: Down from the newest reply brings the card into view, then Enter opens Diff", async (columns, rows) => {
    const { tui, openArtifactUrl } = await renderArtifactThread(columns, rows, 75);
    try {
      await keys(tui, "G");
      expect(tui.lastFrame()).toContain("Reply example 74");
      expect(tui.lastFrame()).not.toContain("Capped retries at 60s");
      await keys(tui, DOWN);
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).toContain("Capped retries at 60s");
      expect(frame).toContain("↑↓ choose");
      await keys(tui, ENTER);
      expect(openArtifactUrl).toHaveBeenCalledTimes(1);
      expect(openArtifactUrl.mock.calls[0]?.[2]).toMatchObject({ view: "diff" });
    } finally {
      await tui.unmount();
    }
  });

  it("Enter on a lit action that is scrolled out of view opens nothing and moves to the message box", async () => {
    const { tui, openArtifactUrl } = await renderArtifactThread(80, 24, 75);
    try {
      await keys(tui, "G", DOWN); // Diff lit, card shown
      expect(tui.lastFrame()).toContain("Capped retries at 60s");
      await keys(tui, "G"); // back to the newest reply: the card is far above
      await tui.settle();
      expect(tui.lastFrame()).not.toContain("Capped retries at 60s");
      await keys(tui, ENTER);
      expect(openArtifactUrl).not.toHaveBeenCalled();
      expect(tui.lastFrame()).toContain("TYPING");
    } finally {
      await tui.unmount();
    }
  });

  it("draws the lit action on the selection surface with a focus marker; unlit actions keep their colours", async () => {
    const { tui } = await renderArtifactThread(140, 40, 0);
    try {
      // `focus` shares its hex with the legacy `accent` token, so the span helper may report either name.
      const FOCUS = ["focus", "accent"];
      const lines = tui.spans();
      const actionLine = lines.find((l) => l.some((s) => s.text.includes("Diff")) && l.some((s) => s.text.includes("Walkthrough")));
      expect(actionLine).toBeDefined();
      const marker = actionLine!.find((s) => s.text.includes("▸"));
      expect(FOCUS).toContain(marker?.fg);
      expect(marker?.bg).toBe("selection");
      const lit = actionLine!.find((s) => s.text.includes("Walkthrough"));
      expect(lit?.fg).toBe("ink");
      expect(lit?.bg).toBe("selection");
      const unlit = actionLine!.find((s) => s.text.includes("Diff"));
      expect(FOCUS).toContain(unlit?.fg);
      expect(unlit?.bg).not.toBe("selection");
      expect(FOCUS).not.toContain(unlit?.bg);
      for (const line of lines) for (const s of line) expect(FOCUS).not.toContain(s.bg);
    } finally {
      await tui.unmount();
    }
  });
});

describe("read marks: a deferred save is tried again", () => {
  it("retries about a second after the store reports the save as deferred, then stops once written", async () => {
    const saves: Array<{ state: ReadState; written: boolean }> = [];
    let deferNext = 0;
    const store: ReadStateStore = {
      load: () => emptyReadState("2026-01-01T00:00:00.000Z"),
      save: (state) => {
        const written = deferNext > 0 ? (deferNext--, false) : true;
        saves.push({ state, written });
        return written;
      },
    };
    const { tui } = await renderArtifactThread(80, 24, 3, store);
    try {
      await new Promise((r) => setTimeout(r, 1_600)); // the thread's read marks settle and are written
      const before = saves.length;
      deferNext = 1;
      await keys(tui, ESC); // back to the team's page: "where was I" changes once
      await new Promise((r) => setTimeout(r, 500));
      expect(saves.slice(before).map((s) => s.written)).toEqual([false]);
      const deferred = saves.at(-1)!.state;
      expect(deferred.lastThreadByConv["team:t1"]).toBe("");
      await new Promise((r) => setTimeout(r, 1_300));
      expect(saves.slice(before).map((s) => s.written)).toEqual([false, true]);
      expect(saves.at(-1)!.state).toBe(deferred); // the same unsaved state, tried again
      await new Promise((r) => setTimeout(r, 1_300));
      expect(saves.length).toBe(before + 2); // nothing left to retry
    } finally {
      await tui.unmount();
    }
  });
});
