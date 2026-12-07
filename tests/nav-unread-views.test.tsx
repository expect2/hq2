// Three cases written by astra in review 928: what is read advances only through replies that were on screen
// (a new thread, a thread with a mark, and a filtered view that shows nothing).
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
    authorLabel: "meir",
    rootText: "Main thread",
    replyCount: 3,
    preview: "th_main reply 003",
    updatedAt: "2026-12-06T12:00:00.000Z",
  });
  const second = summary({
    id: "th_second",
    isHuman: true,
    authorLabel: "meir",
    rootText: "Second thread",
    replyCount: 1,
    preview: "th_second reply 001",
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
it.each(['new', 'seeded', 'filtered'])('advances read marks through visible replies only (%s)', async kind => {
  const {main: base, second} = twoThreads();
  const main = {...base, replyCount:75, createdAt:'2026-12-07T12:00:00.000Z', updatedAt:'2026-12-07T14:00:00.000Z'};
  const start = emptyReadState('2026-12-07T11:00:00.000Z');
  const store = createMemoryReadStateStore(kind === 'new' ? start : markThreadSeen(start,main.id,3,start.baselineAt));
  const snap = webSnapshot();
  const backend = makeBackend(snap,{listBoardThreads:async()=>[main,second], readBoardThread:async id=>threadOf(id===main.id?main:second)});
  const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} readStateStore={store} cwd="/repo"/>, {columns:80,rows:24});
  try {
    await tui.settle();
    await keys(tui, ENTER);
    await tui.settle();
    const visible=()=>Array.from(tui.lastFrame().matchAll(/th_main reply (\d+)/g),m=>Number(m[1]));
    console.log('Opened',kind,visible());
    expect(visible().length).toBeGreaterThan(0);
    expect(visible()).not.toContain(75);
    if (kind === 'filtered') {
      await keys(tui, ESC,'&nothing-matches-this\r');
      await tui.settle();
      expect(tui.lastFrame()).toContain('No lines match');
    }
    await new Promise(r=>setTimeout(r,1500));
    await tui.settle();
    const seen=store.load().threads[main.id]?.seen ?? 0;
    console.log('After dwell',kind,visible(),seen);
    expect(seen).toBeLessThan(75);
    if (kind !== 'filtered') expect(seen).toBeGreaterThan(0);
  } finally { tui.unmount(); }
});
