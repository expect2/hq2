import type { ScrollBoxRenderable } from "@opentui/core";
import { useState } from "react";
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
import { buildThreadSummaries } from "../src/daemon/board-router.js";
import { T, type Token } from "../src/tui/tokens.js";
import {
  buildTeamPage,
  calendarDayKey,
  canGroupSpeakerTurn,
  emptyReadState,
  formatDayBreakLabel,
  formatMessageClockTime,
  markThreadSeen,
  speakerTurnKey,
  type TeamPageItem,
  type TeamRequestRow,
} from "../src/tui/redesign/nav-model.js";
import { isAgentMessage } from "../src/tui/redesign/model.js";
import { createMemoryReadStateStore } from "../src/tui/redesign/read-state.js";
import { ConversationPane, type StreamPostItem } from "../src/tui/redesign/ConversationPane.js";
import { ThreadDrawer } from "../src/tui/redesign/SidePanels.js";
import { TeamPage } from "../src/tui/redesign/TeamPage.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

/**
 * Conversation UI redesign tests (A30): Slack-style thread order and speaker turns.
 * Covers every item in A30 `## Tests` rendered at both 80×24 and 120×36, plus pure helper unit tests.
 */

const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";

const MY_ID = "Me1Ir2Ac3Co4Un5Ti6D7xY8z";
const OTHER_ID = "Ot1He2Rh3Um4An5Id6Xy7Za8b";

/** Helper to construct local-timezone ISO timestamps deterministically regardless of host TZ. */
function localIso(year: number, month1: number, day: number, hour: number, min: number): string {
  return new Date(year, month1 - 1, day, hour, min, 0, 0).toISOString();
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
    createdAt: localIso(2026, 12, 8, 8, 0),
    lastActivityAt: localIso(2026, 12, 8, 8, 0),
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
      vercelUser: "meir",
      vercelUserId: MY_ID,
      availableTeams: [],
      checkedAt: localIso(2026, 12, 8, 8, 0),
    },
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

async function keys(tui: RenderedTui, ...seq: string[]) {
  for (const s of seq) {
    tui.stdin.write(s);
    await tui.settle();
  }
}

/** Matches any token alias sharing the same hex (e.g. `focus` / `accent` / `link`). */
function tokenMatches(actual: Token | undefined, expected: Token): boolean {
  if (!actual) return false;
  return T[actual].toLowerCase() === T[expected].toLowerCase();
}

describe("A30 pure helpers: clock time, day breaks, speaker turn grouping, latest reply author", () => {
  // Reference clock: Tue 8 Dec 2026 15:00 local time
  const NOW = new Date(2026, 11, 8, 15, 0, 0, 0).getTime();

  it("formats day breaks as Today, Yesterday, and Weekday D Mon", () => {
    expect(formatDayBreakLabel(localIso(2026, 12, 8, 9, 0), NOW)).toBe("Today");
    expect(formatDayBreakLabel(localIso(2026, 12, 7, 23, 59), NOW)).toBe("Yesterday");
    expect(formatDayBreakLabel(localIso(2026, 12, 6, 10, 0), NOW)).toBe("Sun 6 Dec");
    expect(formatDayBreakLabel(localIso(2026, 11, 30, 8, 15), NOW)).toBe("Mon 30 Nov");
    // Dec 7 relative to Wed Dec 9 is "Mon 7 Dec"
    const WED = new Date(2026, 11, 9, 15, 0, 0, 0).getTime();
    expect(formatDayBreakLabel(localIso(2026, 12, 7, 9, 0), WED)).toBe("Mon 7 Dec");
  });

  it("formats clock times as HH:MM today, Weekday HH:MM within 6 days, and D Mon HH:MM older", () => {
    expect(formatMessageClockTime(localIso(2026, 12, 8, 9, 5), NOW)).toBe("09:05");
    expect(formatMessageClockTime(localIso(2026, 12, 8, 0, 0), NOW)).toBe("00:00");
    expect(formatMessageClockTime(localIso(2026, 12, 7, 9, 5), NOW)).toBe("Mon 09:05");
    expect(formatMessageClockTime(localIso(2026, 12, 2, 18, 45), NOW)).toBe("Wed 18:45");
    expect(formatMessageClockTime(localIso(2026, 12, 1, 9, 5), NOW)).toBe("1 Dec 09:05");
    expect(formatMessageClockTime(localIso(2026, 11, 7, 9, 5), NOW)).toBe("7 Nov 09:05");
  });

  it("groups same-speaker messages within 5 minutes on the same day, and breaks on >5 min or across days", () => {
    const ella = speakerTurnKey({ isMe: false, by: { profile: "alpha-ella" } });
    const neon = speakerTurnKey({ isMe: false, by: { profile: "alpha-neon" } });
    const designRobin = speakerTurnKey({ isMe: false, by: { profile: "design-robin" } });
    const engineRobin = speakerTurnKey({ isMe: false, by: { profile: "engine-robin" } });
    const humanElla = speakerTurnKey({ isMe: false, by: { handle: OTHER_ID, name: "ella" } });
    const unknown1 = speakerTurnKey({ isMe: false, by: undefined });
    const unknown2 = speakerTurnKey({ isMe: false, by: {} });
    expect(ella).toBe("profile:alpha-ella");
    expect(designRobin).not.toBe(engineRobin);
    expect(humanElla).toBe(`handle:${OTHER_ID}`);
    expect(unknown1).toBeNull();
    expect(unknown2).toBeNull();

    expect(
      canGroupSpeakerTurn(
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 10) },
      ),
    ).toBe(true); // exact 5m boundary groups
    expect(
      canGroupSpeakerTurn(
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 11) },
      ),
    ).toBe(false); // 6m gap starts new turn
    expect(
      canGroupSpeakerTurn(
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: neon, createdAt: localIso(2026, 12, 8, 9, 6) },
      ),
    ).toBe(false); // different speaker
    expect(
      canGroupSpeakerTurn(
        { speakerKey: designRobin, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: engineRobin, createdAt: localIso(2026, 12, 8, 9, 6) },
      ),
    ).toBe(false); // two distinct agents sharing display name "robin"
    expect(
      canGroupSpeakerTurn(
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: humanElla, createdAt: localIso(2026, 12, 8, 9, 6) },
      ),
    ).toBe(false); // agent ella vs human ella
    expect(
      canGroupSpeakerTurn(
        { speakerKey: unknown1, createdAt: localIso(2026, 12, 8, 9, 5) },
        { speakerKey: unknown2, createdAt: localIso(2026, 12, 8, 9, 6) },
      ),
    ).toBe(false); // two unidentified authors never collapse
    expect(
      canGroupSpeakerTurn(
        { speakerKey: ella, createdAt: localIso(2026, 12, 7, 23, 59) },
        { speakerKey: ella, createdAt: localIso(2026, 12, 8, 0, 1) },
      ),
    ).toBe(false); // across calendar day break (2 min elapsed, different day)
    expect(calendarDayKey(localIso(2026, 12, 7, 23, 59))).not.toBe(
      calendarDayKey(localIso(2026, 12, 8, 0, 1)),
    );
  });

  it("classifies agent vs human speakers accurately via isAgentMessage (human handle takes precedence over agent names)", () => {
    const ella = makeAgent("s_ella", "ella", { boardProfile: "alpha-ella" });
    expect(isAgentMessage({ profile: "alpha-ella" }, [MY_ID])).toBe(true);
    expect(isAgentMessage({ profile: "hq2" }, [MY_ID])).toBe(true);
    // Explicit local authorSession with no profile/handle -> agent
    expect(isAgentMessage({ name: "ella" }, [MY_ID], ella)).toBe(true);
    // Human handle ALWAYS takes precedence over agent display names, even if authorSession is passed!
    expect(isAgentMessage({ handle: OTHER_ID, name: "ella" }, [MY_ID], ella)).toBe(false);
    expect(isAgentMessage({ handle: OTHER_ID, name: "Dana" }, [MY_ID])).toBe(false);
    expect(isAgentMessage({ handle: OTHER_ID }, [MY_ID])).toBe(false);
    // Signed-in human is never an agent
    expect(isAgentMessage({ handle: MY_ID }, [MY_ID])).toBe(false);
    expect(isAgentMessage({ name: "you" }, [MY_ID])).toBe(false);
    // Unresolved / authorless or name-only without handle/profile/authorSession -> not an agent
    expect(isAgentMessage(undefined, [MY_ID])).toBe(false);
    expect(isAgentMessage({}, [MY_ID])).toBe(false);
    expect(isAgentMessage({ name: "ella" }, [MY_ID])).toBe(false);
  });

  it("populates latestAuthorLabel and latestAuthorBy in buildThreadSummaries and resolves name: text in buildTeamPage", () => {
    const ella = makeAgent("s_ella", "ella", { boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { boardProfile: "alpha-neon" });
    const summaries = buildThreadSummaries([
      {
        id: "t1",
        channel: "hq/alpha",
        text: "Plan for the sync rewrite",
        createdAt: localIso(2026, 12, 8, 9, 0),
        by: { handle: MY_ID },
      },
      {
        id: "r1",
        channel: "hq/alpha",
        threadId: "t1",
        text: "Found one: 502 after compaction replays 2 frames.",
        createdAt: localIso(2026, 12, 8, 11, 0),
        by: { profile: "alpha-neon" },
      },
      {
        id: "t2",
        channel: "hq/alpha",
        text: "Release notes draft for v0.4",
        createdAt: localIso(2026, 12, 8, 10, 0),
        by: { profile: "alpha-ella" },
      },
    ]);
    const t1 = summaries.find((s) => s.id === "t1")!;
    expect(t1.latestAuthorLabel).toBe("@alpha-neon");
    expect(t1.latestAuthorBy).toEqual({ profile: "alpha-neon" });

    const page = buildTeamPage({
      threads: summaries,
      channel: "hq/alpha",
      readState: emptyReadState(localIso(2026, 12, 8, 0, 0)),
      sessions: [ella, neon],
      myAccountIds: [MY_ID],
    });
    // Ascending by createdAt: t1 (09:00) before t2 (10:00) even though t1 has newer updatedAt (11:00)
    expect(page.rows.map((r) => r.id)).toEqual(["t1", "t2"]);
    const row1 = page.rows[0]!;
    expect(row1.kind).toBe("thread");
    if (row1.kind === "thread") {
      expect(row1.startedBy).toBe("You");
      expect(row1.latestAuthor).toBe("neon");
      expect(row1.latestText).toBe("Found one: 502 after compaction replays 2 frames.");
    }
  });
});

describe.each([
  [80, 24],
  [120, 36],
])("A30 rendered UI at %ix%i", (columns, rows) => {
  // Reference clock: Wed 9 Dec 2026 15:00 local time so:
  // - Dec 9 = Today
  // - Dec 8 = Yesterday
  // - Dec 7 = Mon 7 Dec
  // - Nov 30 = Mon 30 Nov (clock: 30 Nov 09:05)
  const NOW = new Date(2026, 11, 9, 15, 0, 0, 0).getTime();

  it("renders TeamPage in start-time ascending order with day breaks, ● new, name: text preview, and no off-screen hint when all fit", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { teamId: "t_a", boardProfile: "alpha-neon" });
    const threads: BoardThreadSummary[] = [
      // Started Mon 7 Dec (oldest) — has NEWEST reply today (11:00), must STAY at top!
      {
        id: "t_old",
        channel: "hq/alpha",
        title: "Plan for the sync rewrite",
        rootText: "Plan for the sync rewrite",
        preview: "Found one: 502 after compaction.",
        authorLabel: MY_ID,
        latestAuthorLabel: "@alpha-neon",
        latestAuthorBy: { profile: "alpha-neon" },
        isHuman: true,
        labels: {},
        replyCount: 5,
        createdAt: localIso(2026, 12, 7, 9, 0),
        updatedAt: localIso(2026, 12, 9, 11, 0),
      },
      // Started Yesterday (Tue 8 Dec)
      {
        id: "t_yest",
        channel: "hq/alpha",
        title: "Release notes draft for v0.4",
        rootText: "Release notes draft for v0.4",
        preview: "Release notes draft for v0.4",
        authorLabel: "@alpha-ella",
        isHuman: false,
        labels: {},
        replyCount: 0,
        createdAt: localIso(2026, 12, 8, 10, 0),
        updatedAt: localIso(2026, 12, 8, 10, 0),
      },
      // Started Today (latest-started — selected at bottom right above composer)
      {
        id: "t_today",
        channel: "hq/alpha",
        title: "Can we drop Node 18?",
        rootText: "Can we drop Node 18?",
        preview: "Yes, nothing depends on it.",
        authorLabel: MY_ID,
        latestAuthorLabel: "@alpha-neon",
        latestAuthorBy: { profile: "alpha-neon" },
        isHuman: true,
        labels: {},
        replyCount: 1,
        createdAt: localIso(2026, 12, 9, 10, 30),
        updatedAt: localIso(2026, 12, 9, 10, 31),
      },
    ];

    let rs = emptyReadState(localIso(2026, 12, 1, 0, 0));
    rs = markThreadSeen(rs, "t_old", 3, localIso(2026, 12, 8, 12, 0)); // 2 new replies -> ● new
    rs = markThreadSeen(rs, "t_yest", 0, localIso(2026, 12, 8, 12, 0));
    rs = markThreadSeen(rs, "t_today", 1, localIso(2026, 12, 9, 11, 0));
    const page = buildTeamPage({
      threads,
      channel: "hq/alpha",
      readState: rs,
      sessions: [ella, neon],
      myAccountIds: [MY_ID],
    });
    const draftsRef = { current: {} };

    const tui = await renderTui(
      <TeamPage
        width={columns}
        height={rows}
        title="#alpha"
        subtitle="2 agents · ella answers first"
        items={page.rows}
        selectedIndex={page.rows.length - 1}
        listFocused={false}
        boxFocused={true}
        narrowMode={columns < 120}
        awaitingTotal={0}
        nowMs={NOW}
        draftKey="conv:team:t_a"
        draftsRef={draftsRef}
        resolveAudience={() => ({
          label: "New thread in #alpha · ella answers unless you @mention someone",
          compactLabel: "New thread in #alpha",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenItem={() => {}}
      />,
      { columns, rows },
    );

    try {
      const frame = tui.lastFrame();
      // Start-time ascending order: Mon 7 Dec -> Yesterday -> Today
      const iOld = frame.indexOf("Plan for the sync rewrite");
      const iYest = frame.indexOf("Release notes draft for v0.4");
      const iToday = frame.indexOf("▸ Can we drop Node 18?");
      expect(iOld).toBeGreaterThan(0);
      expect(iYest).toBeGreaterThan(iOld);
      expect(iToday).toBeGreaterThan(iYest);

      // Day breaks rendered
      expect(frame).toContain("── Mon 7 Dec ──");
      expect(frame).toContain("── Yesterday ──");
      expect(frame).toContain("── Today ──");

      // Latest reply `name: text`, clock times, You capitalized, ● new badge
      expect(frame).toContain("neon: Found one: 502 after compaction.");
      expect(frame).toContain("neon: Yes, nothing depends on it.");
      expect(frame).toContain("You · 10:30 · 1 reply · last 10:31");
      expect(frame).toContain("● new");

      // Verify ● new is rendered in focus token (bold)
      const allSpans = tui.spans().flat();
      const newSpan = allSpans.find((s) => s.text.includes("● new"));
      expect(newSpan).toBeDefined();
      expect(tokenMatches(newSpan!.fg, "focus")).toBe(true);
      expect(newSpan!.bold).toBe(true);

      // Everything fits on screen -> NO off-screen unread hint!
      expect(frame).not.toContain("with new replies");
    } finally {
      await tui.unmount();
    }
  });

  it("shows '↑ N with new replies' ONLY when unread threads are scrolled out of view above, and '[' jumps to them", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
    const team = { id: "t_a", name: "alpha", boardChannel: "hq/alpha", createdAt: localIso(2026, 12, 1, 0, 0) };
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "team:t_a";
    const snap = makeSnapshot({ teams: [team], sessions: [ella], workspace: ws });

    // 18 threads so the top ones are guaranteed to scroll out of view above at both 80×24 and 120×36
    const threads: BoardThreadSummary[] = Array.from({ length: 18 }, (_, i) => {
      const n = String(i + 1).padStart(2, "0");
      return {
        id: `th_${n}`,
        channel: "hq/alpha",
        title: `Topic ${n} discussion`,
        rootText: `Topic ${n} discussion`,
        preview: `Latest reply on ${n}`,
        authorLabel: "@alpha-ella",
        latestAuthorLabel: "@alpha-ella",
        latestAuthorBy: { profile: "alpha-ella" },
        isHuman: false,
        labels: {},
        replyCount: 2,
        createdAt: new Date(Date.now() - (20 - i) * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - (20 - i) * 30_000).toISOString(),
      };
    });

    // Only Topic 01 and Topic 02 have unread replies (both far above the viewport when scrolled to bottom at Topic 18!)
    let rs = emptyReadState(new Date(Date.now() - 86_400_000).toISOString());
    for (const th of threads) {
      rs = markThreadSeen(
        rs,
        th.id,
        th.id === "th_01" || th.id === "th_02" ? 0 : 2,
        new Date(Date.now() - 3_600_000).toISOString(),
      );
    }
    const store = createMemoryReadStateStore(rs);
    const backend = makeBackend(snap, {
      listBoardThreads: async () => threads,
    });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" readStateStore={store} />,
      { columns, rows },
    );

    try {
      await tui.settle();
      await tui.settle();
      await tui.settle();
      const initial = tui.lastFrame();
      // Latest-started thread (Topic 18) is selected & visible right above the composer
      expect(initial).toContain("▸ Topic 18 discussion");
      expect(initial).not.toContain("Topic 01 discussion");
      // Off-screen unread hint appears on the THREADS header!
      expect(initial).toContain("↑ 2 with new replies");

      // Enter reading mode (`Esc`) and press `[` to jump to the nearest unread thread above (Topic 02)
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      await keys(tui, "[");
      await tui.settle();
      const afterFirstJump = tui.lastFrame();
      expect(afterFirstJump).toContain("▸ Topic 02 discussion");

      // If Topic 01 is still above viewport, press `[` again; once Topic 01 is visible, the hint disappears!
      if (afterFirstJump.includes("with new replies")) {
        await keys(tui, "[");
        await tui.settle();
      }
      const afterAllVisible = tui.lastFrame();
      expect(afterAllVisible).toContain("Topic 01 discussion");
      expect(afterAllVisible).not.toContain("with new replies");
    } finally {
      await tui.unmount();
    }
  });

  it("renders ThreadDrawer with day breaks, 5-min grouping, agent tag, clock times, and your neutral raised band", async () => {
    const ella = makeAgent("s_ella", "ella", { boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { boardProfile: "alpha-neon" });
    const thread: BoardThread = {
      root: {
        id: "root_1",
        channel: "hq/alpha",
        text: "Plan for the sync rewrite: cursor compaction first.",
        createdAt: localIso(2026, 12, 9, 9, 0),
        by: { handle: MY_ID },
      },
      replies: [
        // 2 grouped replies from ella within 5 minutes (09:05 & 09:08)
        {
          id: "r1",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "Agreed. I will take cursor compaction.",
          createdAt: localIso(2026, 12, 9, 9, 5),
          by: { profile: "alpha-ella" },
        },
        {
          id: "r2",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "Branch is feat/cursor. First test is green.",
          createdAt: localIso(2026, 12, 9, 9, 8),
          by: { profile: "alpha-ella" },
        },
        // 2 grouped replies from You within 5 minutes (09:10 & 09:12) — both get your raised band!
        {
          id: "r3",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "Great. Keep the old format readable.",
          createdAt: localIso(2026, 12, 9, 9, 10),
          by: { handle: MY_ID },
        },
        {
          id: "r4",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "And add a migration note.",
          createdAt: localIso(2026, 12, 9, 9, 12),
          by: { handle: MY_ID },
        },
        // Human colleague (no agent tag, no raised band)
        {
          id: "r5",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "Colleague note from Dana.",
          createdAt: localIso(2026, 12, 9, 9, 14),
          by: { handle: OTHER_ID, name: "Dana" },
        },
        // Same agent > 5 minutes apart -> TWO separate headers (09:15 & 11:00)
        {
          id: "r6",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "First neon pass.",
          createdAt: localIso(2026, 12, 9, 9, 15),
          by: { profile: "alpha-neon" },
        },
        {
          id: "r7",
          channel: "hq/alpha",
          threadId: "root_1",
          text: "Second neon pass after long gap.",
          createdAt: localIso(2026, 12, 9, 11, 0),
          by: { profile: "alpha-neon" },
        },
      ],
    };
    const draftsRef = { current: {} };

    const tui = await renderTui(
      <ThreadDrawer
        width={columns}
        height={rows}
        channelTitle="#alpha"
        threadTitle="Plan for the sync rewrite: cursor compaction first."
        thread={thread}
        sessions={[ella, neon]}
        guests={[]}
        narrowMode={columns < 120}
        focusedRegion="panel"
        ground={T.paper}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        draftKey="thread:a:root_1"
        draftsRef={draftsRef}
        resolveAudience={() => ({
          label: "Reply in this thread · #alpha",
          compactLabel: "Reply in this thread",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
      />,
      { columns, rows },
    );

    try {
      const frame = tui.lastFrame();
      const lines = frame.split("\n");
      const spanLines = tui.spans();

      // At 120×36 the whole thread fits; at 80×24 scrollbox starts at bottom (showing r3..r7).
      // Verify the visible turns in both sizes:
      expect(frame).toContain("▌ You  09:10");
      expect(frame).toContain("Great. Keep the old format readable.");
      expect(frame).toContain("And add a migration note.");
      // Continuation r4 sits IMMEDIATELY below r3 with NO blank line and NO second "You" header!
      const r3Idx = lines.findIndex((l) => l.includes("Great. Keep the old format readable."));
      const r4Idx = lines.findIndex((l) => l.includes("And add a migration note."));
      expect(r3Idx).toBeGreaterThan(0);
      expect(r4Idx).toBe(r3Idx + 1);
      expect(lines[r4Idx]).toContain("▌");

      // Verify your raised band tokens: `▌` in `borderStrong` on `pane`, body on `pane`, NEVER blue/mint/gold/coral!
      const headerRowSpans = spanLines[r3Idx - 1]!;
      expect(headerRowSpans[0]!.text).toContain("▌");
      expect(tokenMatches(headerRowSpans[0]!.fg, "borderStrong")).toBe(true);
      expect(tokenMatches(headerRowSpans[0]!.bg, "pane")).toBe(true);
      // Your header NEVER has an `agent` tag
      expect(lines[r3Idx - 1]).not.toContain("agent");

      // Both r3 and grouped continuation r4 sit on neutral `pane` band with `▌` in `borderStrong`
      for (const rowIdx of [r3Idx, r4Idx]) {
        const s = spanLines[rowIdx]!;
        expect(s[0]!.text).toContain("▌");
        expect(tokenMatches(s[0]!.fg, "borderStrong")).toBe(true);
        expect(tokenMatches(s[0]!.bg, "pane")).toBe(true);
        expect(s.some((sp) => sp.bg && tokenMatches(sp.bg, "pane"))).toBe(true);
      }

      // Human colleague Dana: no `agent` tag, no raised band (`paper` background)
      const danaHeaderIdx = lines.findIndex((l) => l.includes("Dana  09:14"));
      expect(danaHeaderIdx).toBeGreaterThan(0);
      expect(lines[danaHeaderIdx]).not.toContain("agent");
      expect(lines[danaHeaderIdx]).not.toContain("▌");
      expect(tokenMatches(spanLines[danaHeaderIdx]![0]!.bg, "paper")).toBe(true);

      // Agent neon > 5 min apart: TWO separate headers, BOTH with dim `agent` tag and `paper` ground (no band)
      const neon1Idx = lines.findIndex((l) => l.includes("neon  agent  09:15"));
      const neon2Idx = lines.findIndex((l) => l.includes("neon  agent  11:00"));
      expect(neon1Idx).toBeGreaterThan(0);
      expect(neon2Idx).toBeGreaterThan(neon1Idx);
      expect(lines[neon1Idx]).not.toContain("▌");
      const agentTagSpan = spanLines[neon1Idx]!.find((sp) => sp.text.includes("agent"));
      expect(agentTagSpan).toBeDefined();
      expect(tokenMatches(agentTagSpan!.fg, "muted")).toBe(true);
      expect(tokenMatches(spanLines[neon1Idx]![0]!.bg, "paper")).toBe(true);

      // At 120×36, also verify root day break, replies rule, and ella's 5-min grouped turn
      if (rows >= 36) {
        expect(frame).toContain("── Today ──");
        expect(frame).toContain("7 replies ──");
        const ella1Idx = lines.findIndex((l) => l.includes("Agreed. I will take cursor compaction."));
        const ella2Idx = lines.findIndex((l) => l.includes("Branch is feat/cursor. First test is green."));
        expect(ella1Idx).toBeGreaterThan(0);
        expect(ella2Idx).toBe(ella1Idx + 1); // grouped under one header with no blank line
        expect(lines[ella1Idx - 1]).toContain("ella  agent  09:05");
      }
    } finally {
      await tui.unmount();
    }
  });

  it("renders ConversationPane with day breaks, clock-time formats, 5-min grouping, raised band, and selection drawn OVER your band", async () => {
    const ella = makeAgent("s_ella", "ella", { boardProfile: "alpha-ella" });
    const posts: StreamPostItem[] = [
      // Older (>6 days ago): 30 Nov 09:05 -> "Mon 30 Nov" day break + "30 Nov 09:05" clock time
      {
        id: "p0",
        message: {
          id: "p0",
          channel: "conv",
          text: "Older check-in from November.",
          createdAt: localIso(2026, 11, 30, 9, 5),
          by: { profile: "alpha-ella" },
        },
        authorName: "ella",
        authorSession: ella,
        isMe: false,
        isAgent: true,
        replyCount: 0,
      },
      // Earlier this week (Mon 7 Dec): "Mon 7 Dec" day break + "Mon 09:05" clock time
      {
        id: "p1",
        message: {
          id: "p1",
          channel: "conv",
          text: "Earlier this week message.",
          createdAt: localIso(2026, 12, 7, 9, 5),
          by: { profile: "alpha-ella" },
        },
        authorName: "ella",
        authorSession: ella,
        isMe: false,
        isAgent: true,
        replyCount: 0,
      },
      // Today: Your turn with 2 grouped messages (09:00 & 09:03); p2 selected, p3 unselected!
      {
        id: "p2",
        message: {
          id: "p2",
          channel: "conv",
          text: "My first message today (selected).",
          createdAt: localIso(2026, 12, 9, 9, 0),
          by: { handle: MY_ID },
        },
        authorName: "You",
        isMe: true,
        isAgent: false,
        replyCount: 0,
      },
      {
        id: "p3",
        message: {
          id: "p3",
          channel: "conv",
          text: "My follow-up within 5 min (unselected band).",
          createdAt: localIso(2026, 12, 9, 9, 3),
          by: { handle: MY_ID },
        },
        authorName: "You",
        isMe: true,
        isAgent: false,
        replyCount: 0,
      },
    ];
    const draftsRef = { current: {} };

    const tui = await renderTui(
      <ConversationPane
        width={columns}
        height={rows}
        target={{ kind: "standalone", sessionId: "s_ella" }}
        conversationId="standalone:s_ella"
        title="ella"
        headerDoors={{ showOpenSession: true, artifactsCount: 0 }}
        narrowMode={columns < 120}
        awaitingTotal={0}
        posts={posts}
        artifacts={[]}
        sessions={[ella]}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        focusedRegion="main"
        selectedPostIndex={2} // p2 (your turn) is SELECTED!
        unreadBelowCount={0}
        draftKey="conv:standalone:s_ella"
        draftsRef={draftsRef}
        resolveAudience={() => ({
          label: "Message ella",
          compactLabel: "Message ella",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenThread={() => {}}
        onOpenArtifactBrowser={() => {}}
        onReviewPermission={() => {}}
        onAnswerRequest={() => {}}
      />,
      { columns, rows },
    );

    try {
      const frame = tui.lastFrame();
      const lines = frame.split("\n");
      const spanLines = tui.spans();

      // Day breaks and clock-time formats across >6d, this week, and today
      expect(frame).toContain("── Mon 30 Nov ──");
      expect(frame).toContain("ella  agent  30 Nov 09:05");
      expect(frame).toContain("── Mon 7 Dec ──");
      expect(frame).toContain("ella  agent  Mon 09:05");
      expect(frame).toContain("── Today ──");

      // Selected p2 (your message): selection `▎` in `focus` + `selection` background drawn OVER your band!
      const p2HeaderIdx = lines.findIndex((l) => l.includes("You  09:00"));
      const p2BodyIdx = lines.findIndex((l) => l.includes("My first message today (selected)."));
      const p3BodyIdx = lines.findIndex((l) => l.includes("My follow-up within 5 min (unselected band)."));
      expect(p2HeaderIdx).toBeGreaterThan(0);
      expect(p2BodyIdx).toBe(p2HeaderIdx + 1);
      // p3 grouped directly under p2 with zero blank line and no repeated "You" header!
      expect(p3BodyIdx).toBe(p2BodyIdx + 1);

      // Selected p2 rows carry `▎` in `focus` and `selection` background
      for (const idx of [p2HeaderIdx, p2BodyIdx]) {
        const s = spanLines[idx]!;
        expect(s[0]!.text).toContain("▎");
        expect(tokenMatches(s[0]!.fg, "focus")).toBe(true);
        expect(tokenMatches(s[0]!.bg, "selection")).toBe(true);
      }
      // Unselected grouped continuation p3 still carries your neutral `▌` in `borderStrong` on `pane`!
      const p3Spans = spanLines[p3BodyIdx]!;
      expect(p3Spans[0]!.text).toContain("▌");
      expect(tokenMatches(p3Spans[0]!.fg, "borderStrong")).toBe(true);
      expect(tokenMatches(p3Spans[0]!.bg, "pane")).toBe(true);
    } finally {
      await tui.unmount();
    }
  });
});

describe("Fable & Astra A30 review fixes", () => {
  const NOW = new Date(2026, 11, 9, 15, 0, 0, 0).getTime();

  it("bottom-anchors short content directly above the composer rule in TeamPage (3 threads at 120×34), ThreadDrawer, and ConversationPane", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { teamId: "t_a", boardProfile: "alpha-neon" });
    const threads: BoardThreadSummary[] = [
      {
        id: "t1",
        channel: "hq/alpha",
        title: "Plan for the sync rewrite",
        rootText: "Plan for the sync rewrite",
        preview: "Found one: 502 after compaction.",
        authorLabel: MY_ID,
        latestAuthorLabel: "@alpha-neon",
        latestAuthorBy: { profile: "alpha-neon" },
        isHuman: true,
        labels: {},
        replyCount: 5,
        createdAt: localIso(2026, 12, 9, 9, 0),
        updatedAt: localIso(2026, 12, 9, 11, 0),
      },
      {
        id: "t2",
        channel: "hq/alpha",
        title: "Release notes draft for v0.4",
        rootText: "Release notes draft for v0.4",
        preview: "Release notes draft for v0.4",
        authorLabel: "@alpha-ella",
        isHuman: false,
        labels: {},
        replyCount: 0,
        createdAt: localIso(2026, 12, 9, 10, 0),
        updatedAt: localIso(2026, 12, 9, 10, 0),
      },
      {
        id: "t3",
        channel: "hq/alpha",
        title: "Can we drop Node 18?",
        rootText: "Can we drop Node 18?",
        preview: "Yes, nothing depends on it.",
        authorLabel: MY_ID,
        latestAuthorLabel: "@alpha-neon",
        latestAuthorBy: { profile: "alpha-neon" },
        isHuman: true,
        labels: {},
        replyCount: 1,
        createdAt: localIso(2026, 12, 9, 10, 30),
        updatedAt: localIso(2026, 12, 9, 10, 31),
      },
    ];
    const page = buildTeamPage({
      threads,
      channel: "hq/alpha",
      readState: emptyReadState(localIso(2026, 12, 9, 12, 0)),
      sessions: [ella, neon],
      myAccountIds: [MY_ID],
    });

    // (a) TeamPage: 3 threads at 120×34 -> last thread's bottom line sits directly above composer rule (`─`)
    const tp = await renderTui(
      <TeamPage
        width={120}
        height={34}
        title="#alpha"
        subtitle="2 agents · ella answers first"
        items={page.rows}
        selectedIndex={page.rows.length - 1}
        listFocused={false}
        boxFocused={true}
        narrowMode={false}
        awaitingTotal={0}
        nowMs={NOW}
        draftKey="conv:a"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "New thread in #alpha · ella answers unless you @mention someone",
          compactLabel: "New thread in #alpha",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenItem={() => {}}
      />,
      { columns: 120, rows: 34 },
    );
    try {
      const lines = tp.lastFrame().split("\n");
      const composerIdx = lines.findIndex((l) => l.includes("New thread in #alpha"));
      expect(composerIdx).toBeGreaterThan(2);
      // Composer rule `─` sits at `composerIdx - 1`; the last thread's bottom line sits directly above it!
      expect(lines[composerIdx - 1]).toMatch(/^─{40,}/);
      expect(lines[composerIdx - 2]).toContain("neon: Yes, nothing depends on it.");
    } finally {
      await tp.unmount();
    }

    // (b) ThreadDrawer: short thread at 120×34 -> last message sits directly above composer rule (`─`)
    const shortThread: BoardThread = {
      root: {
        id: "t3",
        channel: "hq/alpha",
        text: "Can we drop Node 18?",
        createdAt: localIso(2026, 12, 9, 10, 30),
        by: { handle: MY_ID },
      },
      replies: [
        {
          id: "r1",
          channel: "hq/alpha",
          threadId: "t3",
          text: "Yes, nothing depends on it.",
          createdAt: localIso(2026, 12, 9, 10, 31),
          by: { profile: "alpha-neon" },
        },
      ],
    };
    const td = await renderTui(
      <ThreadDrawer
        width={120}
        height={34}
        channelTitle="#alpha"
        threadTitle="Can we drop Node 18?"
        thread={shortThread}
        sessions={[ella, neon]}
        guests={[]}
        narrowMode={false}
        focusedRegion="panel"
        ground={T.paper}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        draftKey="th:t3"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Reply in this thread · #alpha",
          compactLabel: "Reply in this thread",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
      />,
      { columns: 120, rows: 34 },
    );
    try {
      const lines = td.lastFrame().split("\n");
      const composerIdx = lines.findIndex((l) => l.includes("Reply in this thread · #alpha"));
      expect(composerIdx).toBeGreaterThan(2);
      expect(lines[composerIdx - 1]).toMatch(/^─{40,}/);
      expect(lines[composerIdx - 2]).toContain("Yes, nothing depends on it.");
    } finally {
      await td.unmount();
    }

    // (c) ConversationPane: short stream at 120×34 -> last post sits directly above composer rule (`─`)
    const cp = await renderTui(
      <ConversationPane
        width={120}
        height={34}
        target={{ kind: "standalone", sessionId: "s_ella" }}
        conversationId="standalone:s_ella"
        title="ella"
        headerDoors={{ showOpenSession: true, artifactsCount: 0 }}
        narrowMode={false}
        awaitingTotal={0}
        posts={[
          {
            id: "p1",
            message: {
              id: "p1",
              channel: "standalone:s_ella",
              text: "Short standalone ping.",
              createdAt: localIso(2026, 12, 9, 10, 30),
              by: { handle: MY_ID },
            },
            authorName: "You",
            replyCount: 0,
          },
          {
            id: "p2",
            message: {
              id: "p2",
              channel: "standalone:s_ella",
              text: "Standalone reply right above composer.",
              createdAt: localIso(2026, 12, 9, 10, 31),
              by: { profile: "alpha-ella" },
            },
            authorName: "ella",
            authorSession: ella,
            replyCount: 0,
          },
        ]}
        artifacts={[]}
        sessions={[ella]}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        focusedRegion="composer"
        selectedPostIndex={0}
        unreadBelowCount={0}
        draftKey="conv:standalone:s_ella"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Message ella",
          compactLabel: "Message ella",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenThread={() => {}}
        onOpenArtifactBrowser={() => {}}
        onReviewPermission={() => {}}
        onAnswerRequest={() => {}}
      />,
      { columns: 120, rows: 34 },
    );
    try {
      const lines = cp.lastFrame().split("\n");
      const composerIdx = lines.findIndex((l) => l.includes("Message ella"));
      expect(composerIdx).toBeGreaterThan(2);
      expect(lines[composerIdx - 1]).toMatch(/^─{40,}/);
      expect(lines[composerIdx - 2]).toContain("Standalone reply right above composer.");
    } finally {
      await cp.unmount();
    }
  });

  it("keeps distinct speakers apart in BOTH ThreadDrawer and ConversationPane: two agents named robin, a human named ella, and two unidentified authors (A34@1)", async () => {
    const designRobin = makeAgent("s_r1", "robin", { teamId: "t_d", boardProfile: "design-robin" });
    const engineRobin = makeAgent("s_r2", "robin", { teamId: "t_e", boardProfile: "engine-robin" });
    const agentElla = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
    const sessions = [designRobin, engineRobin, agentElla];

    const messages: BoardMessage[] = [
      // Case 1: two agents with one display name ("robin") 1 minute apart -> MUST NOT collapse!
      {
        id: "m1",
        channel: "hq/alpha",
        threadId: "root",
        text: "DESIGN_ROBIN_MSG",
        createdAt: localIso(2026, 12, 9, 9, 1),
        by: { profile: "design-robin" },
      },
      {
        id: "m2",
        channel: "hq/alpha",
        threadId: "root",
        text: "ENGINE_ROBIN_MSG",
        createdAt: localIso(2026, 12, 9, 9, 2),
        by: { profile: "engine-robin" },
      },
      // Case 2: agent "ella" vs human "ella" (with handle) 1 minute apart -> human gets NO agent tag & MUST NOT collapse!
      {
        id: "m3",
        channel: "hq/alpha",
        threadId: "root",
        text: "AGENT_ELLA_MSG",
        createdAt: localIso(2026, 12, 9, 9, 3),
        by: { profile: "alpha-ella" },
      },
      {
        id: "m4",
        channel: "hq/alpha",
        threadId: "root",
        text: "HUMAN_ELLA_MSG",
        createdAt: localIso(2026, 12, 9, 9, 4),
        by: { handle: OTHER_ID, name: "ella" },
      },
      // Case 3: two unidentified / authorless authors 1 minute apart -> MUST NOT collapse!
      {
        id: "m5",
        channel: "hq/alpha",
        threadId: "root",
        text: "UNKNOWN_FIRST_MSG",
        createdAt: localIso(2026, 12, 9, 9, 5),
        by: undefined,
      },
      {
        id: "m6",
        channel: "hq/alpha",
        threadId: "root",
        text: "UNKNOWN_SECOND_MSG",
        createdAt: localIso(2026, 12, 9, 9, 6),
        by: {},
      },
    ];

    const assertCases = (frame: string) => {
      const lines = frame.split("\n");
      const headerAbove = (marker: string) => {
        const idx = lines.findIndex((l) => l.includes(marker));
        expect(idx).toBeGreaterThan(0);
        return lines[idx - 1]!.trim();
      };
      // Case 1: both robins have their own `robin  agent` header (not collapsed!)
      expect(headerAbove("DESIGN_ROBIN_MSG")).toBe("robin  agent  09:01");
      expect(headerAbove("ENGINE_ROBIN_MSG")).toBe("robin  agent  09:02");
      // Case 2: agent ella has `agent` tag; human ella has NO `agent` tag and her own header!
      expect(headerAbove("AGENT_ELLA_MSG")).toBe("ella  agent  09:03");
      expect(headerAbove("HUMAN_ELLA_MSG")).toBe("ella  09:04");
      expect(headerAbove("HUMAN_ELLA_MSG")).not.toContain("agent");
      // Case 3: both unidentified messages keep their own `someone` header (no `agent` tag, never collapsed!)
      expect(headerAbove("UNKNOWN_FIRST_MSG")).toBe("someone  09:05");
      expect(headerAbove("UNKNOWN_SECOND_MSG")).toBe("someone  09:06");
    };

    // (a) Verify in ThreadDrawer
    const td = await renderTui(
      <ThreadDrawer
        width={120}
        height={36}
        channelTitle="#alpha"
        threadTitle="Identity check"
        thread={{
          root: {
            id: "root",
            channel: "hq/alpha",
            text: "Identity check",
            createdAt: localIso(2026, 12, 9, 9, 0),
            by: { handle: MY_ID },
          },
          replies: messages,
        }}
        sessions={sessions}
        guests={[]}
        narrowMode={false}
        focusedRegion="panel"
        ground={T.paper}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        draftKey="th:id"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Reply in this thread · #alpha",
          compactLabel: "Reply",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
      />,
      { columns: 120, rows: 36 },
    );
    try {
      assertCases(td.lastFrame());
    } finally {
      await td.unmount();
    }

    // (b) Verify in ConversationPane
    const posts: StreamPostItem[] = [
      { id: "m1", message: messages[0]!, authorName: "robin", authorSession: designRobin, replyCount: 0 },
      { id: "m2", message: messages[1]!, authorName: "robin", authorSession: engineRobin, replyCount: 0 },
      { id: "m3", message: messages[2]!, authorName: "ella", authorSession: agentElla, replyCount: 0 },
      // Even if a caller accidentally passes nothing (or even sessions with "ella"), human handle takes precedence!
      { id: "m4", message: messages[3]!, authorName: "ella", replyCount: 0 },
      { id: "m5", message: messages[4]!, authorName: "someone", replyCount: 0 },
      { id: "m6", message: messages[5]!, authorName: "someone", replyCount: 0 },
    ];
    const cp = await renderTui(
      <ConversationPane
        width={120}
        height={36}
        target={{ kind: "standalone", sessionId: "s_ella" }}
        conversationId="standalone:s_ella"
        title="ella"
        headerDoors={{ showOpenSession: true, artifactsCount: 0 }}
        narrowMode={false}
        awaitingTotal={0}
        posts={posts}
        artifacts={[]}
        sessions={sessions}
        myAccountIds={[MY_ID]}
        nowMs={NOW}
        focusedRegion="composer"
        selectedPostIndex={0}
        unreadBelowCount={0}
        draftKey="conv:id"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Message ella",
          compactLabel: "Message ella",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onOpenThread={() => {}}
        onOpenArtifactBrowser={() => {}}
        onReviewPermission={() => {}}
        onAnswerRequest={() => {}}
      />,
      { columns: 120, rows: 36 },
    );
    try {
      assertCases(cp.lastFrame());
    } finally {
      await cp.unmount();
    }
  });

  it("preserves TeamPage scroll position on live refresh when scrolled up, and updates '↑ 1 with new replies' (A34@1)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
    const makeThreads = (replyOnThread2: boolean): BoardThreadSummary[] =>
      Array.from({ length: 24 }, (_, i) => {
        const n = i + 1;
        const pad = String(n).padStart(2, "0");
        const hasNew = replyOnThread2 && n === 2;
        return {
          id: `th_${pad}`,
          channel: "hq/alpha",
          title: `Thread ${pad} topic`,
          rootText: `Thread ${pad} topic`,
          preview: hasNew ? "Brand new reply arrived" : `Latest reply ${pad}`,
          authorLabel: "@alpha-ella",
          latestAuthorLabel: "@alpha-ella",
          latestAuthorBy: { profile: "alpha-ella" },
          isHuman: false,
          labels: {},
          replyCount: hasNew ? 3 : 2,
          createdAt: localIso(2026, 12, 9, 9, n),
          updatedAt: hasNew ? localIso(2026, 12, 9, 14, 0) : localIso(2026, 12, 9, 9, n + 1),
        };
      });

    let rs = emptyReadState(localIso(2026, 12, 8, 0, 0));
    for (let n = 1; n <= 24; n++) {
      rs = markThreadSeen(rs, `th_${String(n).padStart(2, "0")}`, 2, localIso(2026, 12, 9, 12, 0));
    }
    const scrollboxRef: { current: ScrollBoxRenderable | null } = { current: null };
    let triggerLiveReply!: () => void;

    function LiveTeamPageHarness() {
      const [hasReply, setHasReply] = useState(false);
      triggerLiveReply = () => setHasReply(true);
      const page = buildTeamPage({
        threads: makeThreads(hasReply),
        channel: "hq/alpha",
        readState: rs,
        sessions: [ella],
        myAccountIds: [MY_ID],
      });
      return (
        <TeamPage
          width={80}
          height={24}
          title="#alpha"
          subtitle="1 agent · ella answers first"
          items={page.rows}
          selectedIndex={page.rows.length - 1}
          listFocused={true}
          boxFocused={false}
          narrowMode={true}
          awaitingTotal={0}
          nowMs={NOW}
          scrollboxRef={scrollboxRef}
          draftKey="conv:team:t_a"
          draftsRef={{ current: {} }}
          resolveAudience={() => ({
            label: "New thread in #alpha",
            compactLabel: "New thread in #alpha",
            guestInvites: [],
            tone: "default",
          })}
          onSubmitDraft={() => {}}
          onFocusComposer={() => {}}
          onOpenItem={() => {}}
        />
      );
    }

    const tui = await renderTui(<LiveTeamPageHarness />, { columns: 80, rows: 24 });
    try {
      await tui.settle();
      const sb = scrollboxRef.current!;
      expect(sb).toBeTruthy();
      // Initially scrolled to the bottom (showing Thread 24 right above the composer)
      expect(sb.scrollTop).toBeGreaterThan(20);
      expect(tui.lastFrame()).toContain("▸ Thread 24 topic");
      expect(tui.lastFrame()).not.toContain("with new replies");

      // Scroll up to offset 12 (thread 2 is still wholly above offset 12)
      sb.scrollTo(12);
      await tui.settle();
      expect(Math.round(sb.scrollTop)).toBe(12);

      // Live refresh: thread 2 receives a new reply while user is reading at offset 12
      triggerLiveReply();
      await tui.settle();
      await tui.settle();

      // Viewport MUST stay at offset 12 (no snap back to bottom!), AND header now reports `↑ 1 with new replies`!
      expect(Math.round(sb.scrollTop)).toBe(12);
      expect(tui.lastFrame()).toContain("↑ 1 with new replies");
    } finally {
      await tui.unmount();
    }
  });

  it.each(["permission", "older thread"] as const)(
    "preserves TeamPage scroll position at 80×24 when a %s is prepended above 24 threads (shifting selectedIndex while selectedId stays the same, A34@2)",
    async (prependKind) => {
      const ella = makeAgent("s_ella", "ella", { teamId: "t_a", boardProfile: "alpha-ella" });
      const baseThreads: BoardThreadSummary[] = Array.from({ length: 24 }, (_, i) => {
        const n = i + 1;
        const pad = String(n).padStart(2, "0");
        return {
          id: `thread-${i}`,
          channel: "hq/alpha",
          title: `Thread ${pad} topic`,
          rootText: `Thread ${pad} topic`,
          preview: `Latest reply ${pad}`,
          authorLabel: "@alpha-ella",
          latestAuthorLabel: "@alpha-ella",
          latestAuthorBy: { profile: "alpha-ella" },
          isHuman: false,
          labels: {},
          replyCount: 2,
          createdAt: localIso(2026, 12, 9, 9, n),
          updatedAt: localIso(2026, 12, 9, 9, n + 1),
        };
      });
      const olderThread: BoardThreadSummary = {
        id: "thread-older-synced",
        channel: "hq/alpha",
        title: "Older synced thread from earlier",
        rootText: "Older synced thread from earlier",
        preview: "Earlier summary",
        authorLabel: "@alpha-ella",
        latestAuthorLabel: "@alpha-ella",
        latestAuthorBy: { profile: "alpha-ella" },
        isHuman: false,
        labels: {},
        replyCount: 1,
        createdAt: localIso(2026, 12, 9, 8, 0),
        updatedAt: localIso(2026, 12, 9, 8, 5),
      };
      const permRequest: TeamRequestRow = {
        kind: "request",
        id: "perm:s_ella:req1",
        sessionId: "s_ella",
        interactionId: "req1",
        agentName: "ella",
        requestKind: "permission",
        text: "wants to run: bun test",
        requestedAt: localIso(2026, 12, 9, 14, 55),
      };

      const rs = emptyReadState(localIso(2026, 12, 9, 12, 0));
      const scrollboxRef: { current: ScrollBoxRenderable | null } = { current: null };
      let triggerPrepend!: () => void;

      function PrependHarness() {
        const [prepended, setPrepended] = useState(false);
        triggerPrepend = () => setPrepended(true);
        const threads =
          prepended && prependKind === "older thread" ? [olderThread, ...baseThreads] : baseThreads;
        const page = buildTeamPage({
          threads,
          channel: "hq/alpha",
          readState: rs,
          sessions: [ella],
          myAccountIds: [MY_ID],
        });
        const items: TeamPageItem[] =
          prepended && prependKind === "permission" ? [permRequest, ...page.rows] : page.rows;
        // Same selectedId ("thread-23") stays pinned, shifting selectedIndex from 23 -> 24 on prepend!
        const selectedIndex = items.findIndex((it) => it.id === "thread-23");
        return (
          <TeamPage
            width={80}
            height={24}
            title="#alpha"
            subtitle="1 agent · ella answers first"
            items={items}
            selectedIndex={selectedIndex}
            listFocused={true}
            boxFocused={false}
            narrowMode={true}
            awaitingTotal={prepended && prependKind === "permission" ? 1 : 0}
            nowMs={NOW}
            scrollboxRef={scrollboxRef}
            draftKey="conv:team:t_a"
            draftsRef={{ current: {} }}
            resolveAudience={() => ({
              label: "New thread in #alpha",
              compactLabel: "New thread in #alpha",
              guestInvites: [],
              tone: "default",
            })}
            onSubmitDraft={() => {}}
            onFocusComposer={() => {}}
            onOpenItem={() => {}}
          />
        );
      }

      const tui = await renderTui(<PrependHarness />, { columns: 80, rows: 24 });
      try {
        await tui.settle();
        const sb = scrollboxRef.current!;
        expect(sb).toBeTruthy();
        const endBefore = Math.round(sb.scrollTop);
        expect(endBefore).toBeGreaterThan(40);
        expect(tui.lastFrame()).toContain("▸ Thread 24 topic");

        // User scrolls up to offset 12 while leaving thread-23 selected
        sb.scrollTo(12);
        await tui.settle();
        expect(Math.round(sb.scrollTop)).toBe(12);

        // Prepend permission request or older synced thread above (shifts selectedIndex 23 -> 24, selectedId unchanged)
        triggerPrepend();
        await tui.settle();
        await tui.settle();

        const after = Math.round(sb.scrollTop);
        const endAfter = Math.max(0, sb.scrollHeight - sb.viewport.height);
        expect(after).toBeLessThan(endAfter - 20);
        expect(tui.lastFrame()).not.toContain("▸ Thread 24 topic");
      } finally {
        await tui.unmount();
      }
    },
  );
});
