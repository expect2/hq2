import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { createRef, useState } from "react";
import { deriveArtifactCardActions } from "../src/shared/artifacts.js";
import { describe, expect, it, vi } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import { ProtocolSessionManager } from "../src/daemon/protocol-runner.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import {
  createEmptyWorkspaceState,
  type LocalConversationMessage,
} from "../src/shared/workspace.js";
import { buildThreadSummaries } from "../src/daemon/board-router.js";
import {
  buildActivityItems,
  computeResponsiveLayout,
  findArtifactForMessage,
  formatHumanStatus,
  formatSpecTimestamp,
  resolveComposerAudience,
  resolveDisplayAuthorName,
  stripInlineMarkdown,
} from "../src/tui/redesign/model.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { ThreadDrawer } from "../src/tui/redesign/SidePanels.js";
import { PromptBox, type PromptBoxHandle } from "../src/tui/redesign/PromptBox.js";
import { afterSettledLayout } from "../src/tui/redesign/native-list.js";
import { filterUnmatchedOptimisticEntries } from "../src/tui/redesign/optimistic-send.js";
import { loadTuiPrefs } from "../src/tui/prefs.js";
import { T } from "../src/tui/tokens.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

const ESC = "\x1b";
const TAB = "\t";
const CTRL_K = "\x0b";
const DOWN = "\x1b[B";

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
  const ws = createEmptyWorkspaceState();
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
    workspace: ws,
    artifacts: [],
    ...overrides,
  };
}

function makeBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<WorkspaceRedesignBackend> = {},
) {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  const sendInput = vi.fn(async () => {});
  const postBoardMessage = vi.fn(async () => null);
  const replyBoardThread = vi.fn(async () => null);
  const respondInteraction = vi.fn(async () => ({ ok: true }));

  const backend: WorkspaceRedesignBackend & {
    emit(evt: DaemonEvent): void;
  } = {
    getSnapshot: async () => snapshot,
    subscribe: (l) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    emit(evt: DaemonEvent) {
      for (const l of listeners) l(evt);
    },
    capturePane: async () => "",
    getTranscript: async (sessionId) => ({
      sessionId,
      items: [],
      queuedMessages: [],
    }),
    sendInput,
    respondInteraction,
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
    postBoardMessage,
    replyBoardThread,
    attachSession: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    setLastConversation: async () => {},
    markActivityRead: async () => {},
    ...overrides,
  } as WorkspaceRedesignBackend & { emit(evt: DaemonEvent): void };
  return { backend, sendInput, postBoardMessage, replyBoardThread, respondInteraction };
}

describe("Redesign model: responsive layout, Activity split & live composer audience", () => {
  it("computes exact responsive breakpoints for 160x45, 120x32, 80x24 and <80x24", () => {
    expect(computeResponsiveLayout(79, 24, false, false).tooSmall).toBe(true);
    expect(computeResponsiveLayout(80, 23, false, false).tooSmall).toBe(true);

    const wide = computeResponsiveLayout(160, 45, true, false);
    expect(wide.tooSmall).toBe(false);
    expect(wide.showSidebar).toBe(true);
    expect(wide.showMain).toBe(true);
    expect(wide.showPanel).toBe(true);

    // Wide terminal (238x53): an open thread is the one thing on the right (list 30 + divider + thread), while the
    // Agents/Artifacts drawers stay compact beside the conversation (756 #3, 757; UX rework step 1)
    const wideThread = computeResponsiveLayout(238, 53, true, false, "thread");
    expect(wideThread.sidebarWidth).toBe(30);
    expect(wideThread.showSidebar).toBe(true);
    expect(wideThread.showMain).toBe(false);
    expect(wideThread.mainWidth).toBe(0);
    expect(wideThread.panelWidth).toBe(238 - 30 - 1);
    const wideAgents = computeResponsiveLayout(238, 53, true, false, "agents");
    expect(wideAgents.sidebarWidth).toBe(30);
    expect(wideAgents.panelWidth).toBe(54);
    expect(wideAgents.mainWidth).toBe(238 - 30 - 2 - 54);
    const wideArtifacts = computeResponsiveLayout(238, 53, true, false, "artifacts");
    expect(wideArtifacts.panelWidth).toBe(54);

    // 120–159 columns: the list (28) stays next to an open thread; it folds only for the compact drawers
    const stdThread = computeResponsiveLayout(120, 32, true, false, "thread");
    expect(stdThread.showSidebar).toBe(true);
    expect(stdThread.sidebarWidth).toBe(28);
    expect(stdThread.showMain).toBe(false);
    expect(stdThread.panelWidth).toBe(120 - 28 - 1);
    expect(computeResponsiveLayout(120, 32, false, false).sidebarWidth).toBe(28);
    // 80–119 columns: the thread takes the single column
    const narrowThread = computeResponsiveLayout(80, 24, true, false, "thread");
    expect(narrowThread.showSidebar).toBe(false);
    expect(narrowThread.showMain).toBe(false);
    expect(narrowThread.panelWidth).toBe(80);

    // At 120x32 with no panel: Sidebar + Main; with panel open: Sidebar folds cleanly (spec §3.14)
    const stdNoPanel = computeResponsiveLayout(120, 32, false, false);
    expect(stdNoPanel.showSidebar).toBe(true);
    expect(stdNoPanel.showMain).toBe(true);
    expect(stdNoPanel.showPanel).toBe(false);

    const stdWithPanel = computeResponsiveLayout(120, 32, true, false);
    expect(stdWithPanel.showSidebar).toBe(false);
    expect(stdWithPanel.showMain).toBe(true);
    expect(stdWithPanel.showPanel).toBe(true);

    const narrow = computeResponsiveLayout(80, 24, false, false);
    expect(narrow.tooSmall).toBe(false);
    expect(narrow.narrowMode).toBe(true);
    expect(narrow.showSidebar).toBe(false);
    expect(narrow.showMain).toBe(true);

    // Narrow with panel open takes full width cleanly
    const narrowPanel = computeResponsiveLayout(80, 24, true, false);
    expect(narrowPanel.showMain).toBe(false);
    expect(narrowPanel.showPanel).toBe(true);
  });

  it("shows live point-person, @all, @mention, and outside-guest invite labels in composer", () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      model: "claude-haiku-4-5",
      settings: { effort: "low" },
    });
    const neon = makeAgent("s_neon", "neon", {
      teamId: "t1",
      boardProfile: "alpha-neon",
      model: "gemini-3-pro",
    });
    const outsider = makeAgent("s_out", "dizzy", {
      teamId: "t2",
      boardProfile: "beta-dizzy",
    });
    const snap = makeSnapshot({
      teams: [
        { id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" },
        { id: "t2", name: "beta", boardChannel: "hq/beta", createdAt: "2026-12-06T10:00:00Z" },
      ],
      sessions: [ella, neon, outsider],
    });
    const ws = createEmptyWorkspaceState();
    const target = { kind: "team" as const, teamId: "t1" };

    const plain = resolveComposerAudience({
      target,
      draft: "What did we decide?",
      isThread: false,
      snapshot: snap,
      workspace: ws,
    });
    expect(plain.label).toContain("ella answers unless you @mention someone");

    const all = resolveComposerAudience({
      target,
      draft: "@all please review",
      isThread: false,
      snapshot: snap,
      workspace: ws,
    });
    expect(all.label).toContain("everyone");

    const invite = resolveComposerAudience({
      target,
      draft: "@hq2/beta-dizzy quick check",
      isThread: false,
      snapshot: snap,
      workspace: ws,
    });
    expect(invite.guestInvites).toHaveLength(1);
    expect(invite.label).toContain("Invite dizzy");
  });

  it("separates Awaiting your response (live permissions/decisions) from For you", () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      status: "waiting_for_input",
    });
    const interaction: PendingInteraction = {
      id: "perm_1",
      kind: "permission",
      title: "Run bash command",
      detail: "rm -rf build && bun run build",
      options: [
        { id: "allow", label: "Allow once", decision: "allow" },
        { id: "deny", label: "Deny", decision: "deny" },
      ],
      requestedAt: "2026-12-06T10:15:00Z",
    };
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const threads: BoardThreadSummary[] = [
      {
        id: "msg_for_you",
        channel: "hq/alpha",
        title: "Published A1@1",
        preview: "@you ready for review",
        authorLabel: "alpha-ella",
        isHuman: false,
        labels: { artifact: "A1" },
        replyCount: 0,
        createdAt: "2026-12-06T10:14:00Z",
        updatedAt: "2026-12-06T10:14:00Z",
      },
    ];
    const transcripts = new Map<string, SessionTranscriptSnapshot>([
      ["s_ella", { sessionId: "s_ella", items: [], queuedMessages: [], pendingInteraction: interaction }],
    ]);

    const { awaiting, forYou } = buildActivityItems({
      snapshot: snap,
      workspace: createEmptyWorkspaceState(),
      threads,
      transcriptsBySession: transcripts,
    });
    expect(awaiting).toHaveLength(1);
    expect(awaiting[0]!.interaction?.id).toBe("perm_1");
    expect(forYou).toHaveLength(1);
    expect(forYou[0]!.unread).toBe(true);

    // Review 456 #2, #3, #4, #5, #6 + 459:
    // - 25-agent roster with pendingInteraction on agent #25 appears immediately via snapshot!
    const agents25 = Array.from({ length: 25 }, (_, i) =>
      makeAgent(`s_${i + 1}`, `agent${i + 1}`, {
        teamId: "t1",
        status: i === 24 ? "waiting_for_input" : "completed",
        pendingInteraction: i === 24 ? interaction : undefined,
      }),
    );
    const act25 = buildActivityItems({
      snapshot: makeSnapshot({
        teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
        sessions: agents25,
      }),
      workspace: createEmptyWorkspaceState(),
      threads: [
        // Ordinary unread thread without user mention MUST NOT clutter "For you"!
        {
          id: "msg_chatter",
          channel: "hq/alpha",
          title: "Routine test pass",
          preview: "Tests green",
          authorLabel: "alpha-ella",
          isHuman: false,
          labels: {},
          replyCount: 0,
          unread: true,
          createdAt: "2026-12-06T10:10:00Z",
          updatedAt: "2026-12-06T10:10:00Z",
        },
        // Unmapped channel thread MUST NOT fall back to teams[0]!
        {
          id: "msg_other_chan",
          channel: "random-unmapped",
          title: "@you check this",
          preview: "ping @you",
          authorLabel: "ext-bot",
          isHuman: false,
          labels: {},
          replyCount: 0,
          createdAt: "2026-12-06T10:12:00Z",
          updatedAt: "2026-12-06T10:12:00Z",
        },
      ],
      transcriptsBySession: new Map(),
    });
    expect(act25.awaiting.map((a) => a.sessionId)).toEqual(["s_25"]);
    expect(act25.forYou).toHaveLength(1);
    expect(act25.forYou[0]!.target.kind).toBe("activity");

    // Timestamps: hours up to 24h, then date
    const now = Date.parse("2026-12-06T12:00:00Z");
    expect(formatSpecTimestamp("2026-12-06T10:00:00Z", now)).toBe("2h");
    expect(formatSpecTimestamp("2026-12-05T08:00:00Z", now)).toBe("Dec 5");

    // Ordinary prose citing A17@2 is NOT matched as an Artifact card (only labels.artifact or threadId)
    const dummyArtifact = {
      ref: "A17",
      title: "Plan",
      author: "ella",
      conversationId: "team:t1",
      channel: "hq/alpha",
      threadId: "msg_card_root",
      latestRevisionNumber: 2,
      latestRevisionRef: "A17@2",
      summary: "s",
      updatedAt: "2026-12-06T10:00:00Z",
      parts: [],
      annotationCount: 0,
    };
    expect(
      findArtifactForMessage(
        { id: "msg_reply", channel: "hq/alpha", text: "See A17@2 for details", createdAt: "2026-12-06T10:00:00Z" },
        [dummyArtifact],
      ),
    ).toBeUndefined();
    expect(
      findArtifactForMessage(
        {
          id: "msg_card_root",
          channel: "hq/alpha",
          text: "Published A17@2",
          labels: { artifact: "A17" },
          createdAt: "2026-12-06T10:00:00Z",
        },
        [dummyArtifact],
      )?.ref,
    ).toBe("A17");
    expect(
      findArtifactForMessage(
        {
          id: "msg_other",
          channel: "hq/alpha",
          text: "Published A17@2",
          labels: { artifact: "A17" },
          createdAt: "2026-12-06T10:00:00Z",
        },
        [{ ...dummyArtifact, threadId: undefined }],
      )?.ref,
    ).toBe("A17");
    // Conflicting known threadId MUST NOT match (review 500 #2)
    expect(
      findArtifactForMessage(
        {
          id: "msg_other",
          channel: "hq/alpha",
          text: "Published A17@2",
          labels: { artifact: "A17" },
          createdAt: "2026-12-06T10:00:00Z",
        },
        [dummyArtifact],
      ),
    ).toBeUndefined();
  });
});

describe("WorkspaceApp rendered TUI interactions (spec §10)", () => {
  it("copies only the selected thread text on mouse release, and Ctrl+C keeps the thread open", async () => {
    const root: BoardMessage = {
      id: "copy-thread", channel: "hq/alpha", text: "Clipboard review",
      createdAt: "2026-12-06T10:00:00Z", by: { profile: "alpha-ella" },
    };
    const reply = { ...root, id: "copy-reply", threadId: root.id, text: "Before café notes after." };
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: root.channel, createdAt: root.createdAt }],
    });
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => buildThreadSummaries([root, reply]),
      readBoardThread: async () => ({ root, replies: [reply] }),
    });
    const write = vi.fn(() => true);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120, rows: 32, clipboard: { write },
    });
    await tui.settle();
    const lines = tui.lastFrame().split("\n");
    const row = lines.findIndex(line => line.includes(reply.text));
    expect(row).toBeGreaterThan(0);
    const selected = "café notes";
    const col = lines[row]!.indexOf(selected);
    // SGR mouse reports use one-based terminal cells.
    const mouse = (y: number, button: number, x: number, released = false) =>
      tui.stdin.write(`\x1b[<${button};${x + 1};${y + 1}${released ? "m" : "M"}`);
    mouse(row, 0, col - 3);
    mouse(row, 0, col - 3, true);
    expect(write).not.toHaveBeenCalled();
    mouse(row, 0, col);
    mouse(row, 32, col + selected.length - 1);
    expect(write).not.toHaveBeenCalled();
    mouse(row, 0, col + selected.length - 1, true);
    await tui.settle();
    expect(write.mock.calls).toEqual([[selected]]);
    await keys(tui, "\x03");
    expect(write.mock.calls).toEqual([[selected], [selected]]);
    await keys(tui, ESC, ESC);
    const page = tui.lastFrame().split("\n");
    const titleRow = page.findIndex(line => line.includes("▸ Clipboard review"));
    expect(titleRow).toBeGreaterThan(0);
    const title = page[titleRow]!.indexOf("Clipboard");
    mouse(titleRow, 0, title);
    mouse(titleRow, 32, title + 8);
    mouse(titleRow, 0, title + 8, true);
    await tui.settle();
    expect(write).toHaveBeenLastCalledWith("Clipboard");
    expect(tui.lastFrame()).toContain("▸ Clipboard review");
    mouse(titleRow, 0, title + 4);
    mouse(titleRow, 0, title + 4, true);
    await tui.settle();
    expect(tui.lastFrame()).toContain("Reply in this thread");
  });

  it("copies keyboard-selected draft text and keeps it editable when clipboard access fails", async () => {
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
    });
    const { backend } = makeBackend(snap);
    const write = vi.fn(() => false);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />, {
      columns: 120, rows: 32, clipboard: { write },
    });
    tui.paste("Keep draft");
    await tui.settle();
    await keys(tui, "\x1b[1;2D", "\x1b[1;2D", "\x03");
    expect(write.mock.calls).toEqual([["ft"]]);
    expect(tui.lastFrame()).toContain("Couldn't copy the selection");
    expect(tui.lastFrame()).toContain("Keep draft");
  });

  it("preserves pure-black token ground, fixed sidebar order, and omits GROUPS when none exist", async () => {
    expect(T.paper).toBe("#0a0a0c");

    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const solo = makeAgent("s_solo", "miles", { boardProfile: "solo-miles" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella, solo],
    });
    const { backend, sendInput, postBoardMessage, replyBoardThread } = makeBackend(snap);

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      const frame = tui.lastFrame();
      // Fixed order of the list: Activity, the assistant, each team with its agents under it, agents without a
      // team, Settings (UX rework step 1)
      const order = ["Activity", "hq2 assistant", "TEAMS", "#alpha", "ella", "AGENTS WITHOUT A TEAM", "miles", "Settings"];
      let cursor = -1;
      for (const label of order) {
        const at = frame.indexOf(label, cursor + 1);
        expect(at, `"${label}" after the previous row`).toBeGreaterThan(cursor);
        cursor = at;
      }
      // Each agent row says its state in words
      expect(frame).toMatch(/ella\s+idle/);
      expect(frame).toMatch(/miles\s+idle/);
      expect(frame).not.toContain("GROUPS");
      // Regular team conversation MUST NOT show a Remove door
      expect(frame).not.toContain("Remove");
    } finally {
      tui.unmount();
    }
  });

  it("never hijacks plain-letter typing in composer, and Ctrl+K opens Quick Switcher from composer", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, sendInput, postBoardMessage, replyBoardThread } = makeBackend(snap);

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      // Type former legacy single-key shortcuts (`n`, `b`, `s`, `a`, `q`) directly
      await keys(tui, "n", "b", "s", "a", "q");
      expect(tui.lastFrame()).toContain("nbsaq");

      // Ctrl+K ALWAYS opens Quick Switcher even from composer, and Esc closes without losing draft!
      await keys(tui, CTRL_K);
      expect(tui.lastFrame()).toContain("Commands");
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("nbsaq");

      // Draft survives detours to Activity and back to #alpha (spec §4 Rule 5)
      await keys(tui, CTRL_K);
      for (const ch of "Activity") await keys(tui, ch);
      await keys(tui, "\r");
      expect(tui.lastFrame()).toContain("Activity");
      await keys(tui, CTRL_K);
      for (const ch of "#alpha") await keys(tui, ch);
      await keys(tui, "\r");
      expect(tui.lastFrame()).toContain("nbsaq");
    } finally {
      tui.unmount();
    }
  });

  it("renders cleanly at 80x24 and shows resize notice below 80x24 while preserving state", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, sendInput, postBoardMessage, replyBoardThread } = makeBackend(snap);

    const narrow = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 80, rows: 24 },
    );
    try {
      const f = narrow.lastFrame();
      expect(f).toContain("#alpha");
      expect(f).toContain("☰");
    } finally {
      narrow.unmount();
    }

    const tiny = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 70, rows: 20 },
    );
    try {
      expect(tiny.lastFrame()).toContain("Resize terminal to at least 80×24");
    } finally {
      tiny.unmount();
    }
  });

  it.each(["allow", "deny", "expired", "rejected"] as const)(
    "reviews desktop notification permission in Activity (%s)", async (outcome) => {
      const agent = makeAgent("agent-id", "atlas");
      const request = {
        id: "newer", sessionId: agent.id, agentName: agent.name, agentLabel: "team/atlas",
        title: "Build finished", message: "Ready for review", priority: "normal" as const,
        requestedAt: "2026-12-06T11:00:00Z",
      };
      const older = { ...request, id: "older", requestedAt: "2026-12-06T10:00:00Z" };
      const snap = makeSnapshot({ sessions: [agent], pendingNotificationAuthRequests: [older, request] });
      const respondNotificationAuth = vi.fn(async ({ decision }: { decision: "allow" | "deny" }) => ({
        ok: outcome !== "rejected", decision,
      }));
      const { backend, respondInteraction } = makeBackend(snap, { respondNotificationAuth });
      const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
        { columns: 120, rows: 32 });
      try {
        await keys(tui, CTRL_K, ..."Activity", "\r", "\r");
        expect(tui.lastFrame()).toContain("Review desktop notifications");
        expect(tui.lastFrame()).toContain("team/atlas");
        expect(tui.lastFrame()).toContain("Build finished");
        expect(tui.lastFrame()).toContain("Ready for review");
        expect(tui.lastFrame()).toContain("Allow permanently");

        await keys(tui, "\r", ESC);
        expect(respondNotificationAuth).not.toHaveBeenCalled();
        await keys(tui, "\r");
        if (outcome === "expired") {
          backend.emit({ type: "snapshot", snapshot: { ...snap, pendingNotificationAuthRequests: [older] } });
          await tui.settle();
          expect(tui.lastFrame()).toContain("expired");
          await keys(tui, "y");
          expect(respondNotificationAuth).not.toHaveBeenCalled();
        } else {
          const decision = outcome === "deny" ? "deny" : "allow";
          await keys(tui, decision === "allow" ? "y" : "n");
          expect(respondNotificationAuth.mock.calls).toEqual([[{ requestId: request.id, decision }]]);
          if (outcome === "rejected") expect(tui.lastFrame()).toContain("already answered or expired");
        }
        expect(respondInteraction).not.toHaveBeenCalled();
      } finally {
        tui.unmount();
      }
    },
  );

  const consentSnapshot = () => {
    const requestedAt = "2026-12-06T10:00:00Z";
    return makeSnapshot({ assistant: {
      config: { harness: "claude" }, bugReportRepo: "test/issues",
      pendingCodeEditRequest: { id: "edit-1", requestedAt, reason: "Fix navigation", sourceRepoPath: "/src/hq2" },
      pendingBugReportRequest: {
        id: "bug-1", requestedAt, repo: "test/issues", title: "Navigation freezes",
        body: "Steps to reproduce", filePath: "/draft/bug.md", labels: ["bug"],
      },
    } });
  };

  it.each([
    ["code edit", "y", "once"], ["code edit", "a", "session"], ["code edit", "n", "deny"],
    ["bug report", "y", "submit"], ["bug report", "n", "cancel"],
  ])("reviews the assistant %s in Activity and routes %s only to %s", async (kind, key, decision) => {
    const snap = consentSnapshot();
    const assistant = snap.assistant!;
    const codeEdit = vi.fn(async () => assistant);
    const bugReport = vi.fn(async () => ({ snapshot: assistant, result: {
      ok: true, method: "browser" as const, url: "", message: "Opened GitHub issue form",
    } }));
    const openInEditor = vi.fn(async () => {});
    const { backend, respondInteraction } = makeBackend(snap, {
      respondAssistantCodeEdit: codeEdit, respondAssistantBugReport: bugReport, openInEditor,
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />);
    try {
      await keys(tui, CTRL_K, ..."Activity", "\r");
      if (kind === "bug report") await keys(tui, DOWN);
      await keys(tui, "\r", "\r");
      expect(tui.lastFrame()).toContain(`Review assistant ${kind}`);
      expect(codeEdit).not.toHaveBeenCalled();
      expect(bugReport).not.toHaveBeenCalled();
      if (kind === "code edit") {
        expect(tui.lastFrame()).toContain("/src/hq2");
        expect(tui.lastFrame()).toContain("Approve for session");
        await keys(tui, key);
        expect(codeEdit.mock.calls).toEqual([[decision, undefined, "edit-1"]]);
        expect(bugReport).not.toHaveBeenCalled();
      } else {
        expect(tui.lastFrame()).toContain("test/issues");
        expect(tui.lastFrame()).toContain("Steps to reproduce");
        await keys(tui, "e");
        expect(openInEditor).toHaveBeenCalledWith("/draft/bug.md");
        expect(bugReport).not.toHaveBeenCalled();
        await keys(tui, key);
        expect(bugReport.mock.calls).toEqual([[decision, "bug-1"]]);
        expect(codeEdit).not.toHaveBeenCalled();
      }
      expect(respondInteraction).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it.each(["code edit", "bug report"])("leaves a replacement assistant %s pending", async (kind) => {
    const snap = consentSnapshot();
    const assistant = snap.assistant!;
    const codeEdit = vi.fn(async () => assistant);
    const bugReport = vi.fn(async () => ({ snapshot: assistant }));
    const { backend } = makeBackend(snap, { respondAssistantCodeEdit: codeEdit, respondAssistantBugReport: bugReport });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />);
    try {
      await keys(tui, CTRL_K, ..."Activity", "\r");
      if (kind === "bug report") await keys(tui, DOWN);
      await keys(tui, "\r");
      backend.emit({ type: "snapshot", snapshot: { ...snap, assistant: {
        ...assistant,
        pendingCodeEditRequest: { ...assistant.pendingCodeEditRequest!, id: "new-edit" },
        pendingBugReportRequest: { ...assistant.pendingBugReportRequest!, id: "new-report" },
      } } });
      await tui.settle();
      expect(tui.lastFrame()).toContain("expired or was replaced");
      await keys(tui, "y", ESC);
      expect(codeEdit).not.toHaveBeenCalled();
      expect(bugReport).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it("reviews concurrent assistant harness requests from Activity and expires the exact open request", async () => {
    const permission: PendingInteraction = {
      id: "p1", kind: "permission", title: "Run command", detail: "git status",
      options: [{ id: "allow", label: "Allow once", decision: "allow" }],
      requestedAt: "2026-12-06T10:00:00Z",
    };
    const question: PendingInteraction = {
      id: "q2", kind: "question", title: "Which branch?",
      options: [{ id: "main", label: "main" }],
      requestedAt: "2026-12-06T10:01:00Z",
    };
    const session = makeAgent("asst", "hq2-assistant", {
      kind: "assistant", harness: "codex", status: "waiting_for_input", pendingInteraction: permission,
      pendingInteractions: [permission, question],
    });
    const snap = makeSnapshot({ assistant: { config: { harness: "codex" }, bugReportRepo: "a/b", session } });
    const { backend, respondInteraction } = makeBackend(snap);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 });
    try {
      await keys(tui, CTRL_K, ..."Activity", "\r");
      expect(tui.lastFrame()).toContain("Which branch?");
      expect(tui.lastFrame()).toContain("git status");

      // The newest row is the question, even though the permission is first in the harness queue.
      await keys(tui, "\r", TAB, "\r");
      expect(respondInteraction).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: session.id, interactionId: question.id, optionId: "main",
      }));
      backend.emit({ type: "session.updated", session: { ...session, pendingInteractions: [permission] } });
      await tui.settle();
      expect(tui.lastFrame()).not.toContain("Which branch?");
      await keys(tui, "\r");
      expect(tui.lastFrame()).toContain("hq2-assistant asks permission");

      const replacement = { ...permission, id: "p3", detail: "git diff" };
      backend.emit({ type: "session.updated", session: { ...session, pendingInteraction: replacement, pendingInteractions: [replacement] } });
      await tui.settle();
      expect(tui.lastFrame()).toContain("already answered or withdrawn");
      await keys(tui, TAB, "\r");
      expect(respondInteraction).toHaveBeenCalledTimes(1);

      await keys(tui, "\r", TAB, "\r");
      expect(respondInteraction).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: session.id, interactionId: replacement.id, decision: "allow",
      }));
    } finally {
      tui.unmount();
    }
  });

  it("opens RequestReviewDialog with NO button pre-focused so stray Enter cannot approve", async () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      status: "waiting_for_input",
    });
    const interaction: PendingInteraction = {
      id: "perm_danger",
      kind: "permission",
      title: "Run shell command",
      detail: "git push --force origin main",
      options: [
        { id: "allow", label: "Allow once", decision: "allow" },
        { id: "deny", label: "Deny", decision: "deny" },
      ],
      requestedAt: "2026-12-06T10:20:00Z",
    };
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, respondInteraction } = makeBackend(snap, {
      getTranscript: async () => ({
        sessionId: "s_ella",
        items: [],
        queuedMessages: [],
        pendingInteraction: interaction,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      // Switch to Activity via Ctrl+K, open the awaiting permission review
      await keys(tui, CTRL_K);
      for (const ch of "Activity") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      // Activity is focused on main; press Enter to open Review permission dialog
      await keys(tui, "\r");
      await tui.settle();

      const dialogFrame = tui.lastFrame();
      expect(dialogFrame).toContain("ella asks permission");
      expect(dialogFrame).toContain("git push --force origin main");

      // Immediate Enter MUST NOT send any decision because no button is pre-focused!
      await keys(tui, "\r");
      expect(respondInteraction).not.toHaveBeenCalled();

      // Esc leaves it pending cleanly
      await keys(tui, ESC);
      expect(respondInteraction).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it("keeps Tier-2 direct session input strictly private (zero Board posts)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, sendInput, postBoardMessage, replyBoardThread } = makeBackend(snap);

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      // Jump straight to ella's Tier-2 Watching session via Ctrl+K
      await keys(tui, CTRL_K);
      for (const ch of "ella") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      expect(tui.lastFrame()).toContain("What ella does appears here");
      expect(tui.lastFrame()).toContain("privately · only ella sees this");

      for (const ch of "check logs") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      expect(sendInput).toHaveBeenCalledWith(
        "s_ella",
        "check logs",
        expect.objectContaining({
          source: expect.objectContaining({ kind: "human", label: "session" }),
        }),
      );
      expect(postBoardMessage).not.toHaveBeenCalled();
      expect(replyBoardThread).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it("shows GROUPS only when present and opens RemoveGroupConfirm with nothing pre-selected", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const ws = createEmptyWorkspaceState();
    ws.groups.push({
      id: "g_launch",
      name: "Launch Sync",
      boardChannel: "hq/group-g_launch",
      memberTeamIds: ["t1"],
      memberSessionIds: [],
      includesAssistant: false,
      createdAt: "2026-12-06T10:00:00Z",
    });
    ws.lastConversationId = "group:g_launch";
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
      workspace: ws,
    });
    const removeGroup = vi.fn(async () => ({ ok: true as const, removedId: "g_launch" }));
    const { backend } = makeBackend(snap, { removeGroup });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      const f = tui.lastFrame();
      expect(f).toContain("GROUPS");
      expect(f).toContain("Launch Sync");
      // The group's page names its participants and who answers first in words (the header doors are gone)
      expect(f).toContain("1 agent · ella answers first");
      expect(f).toContain("New thread in Launch Sync");

      // Removing the group is a named command in Ctrl+K; its confirmation arrives with nothing selected, so a
      // stray Enter removes nothing
      await keys(tui, CTRL_K);
      for (const ch of "Remove group") await keys(tui, ch);
      expect(tui.lastFrame()).toContain('Remove group "Launch Sync"');
      await keys(tui, "\r");
      await tui.settle();
      const confirm = tui.lastFrame();
      expect(confirm).toContain("Cancel");
      expect(confirm).toContain("Tab / ←→");
      await keys(tui, "\r");
      await tui.settle();
      expect(removeGroup).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it("displays PREVIEW badge when previewMode is enabled", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
      previewMode: true,
    });
    const { backend } = makeBackend(snap);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      expect(tui.lastFrame()).toContain("PREVIEW");
    } finally {
      tui.unmount();
    }
  });

  it("shows real rootText under root author and never concatenates latest reply preview (review 469 #1)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const summaries = buildThreadSummaries([
      {
        id: "th_root_1",
        channel: "hq/alpha",
        text: "Root proposal line one.\nRoot proposal line two.",
        createdAt: "2026-12-06T10:00:00Z",
        by: { profile: "alpha-ella" },
      },
      {
        id: "th_rep_1",
        channel: "hq/alpha",
        threadId: "th_root_1",
        text: "Reply from another agent that MUST NOT appear under ella's root post",
        createdAt: "2026-12-06T10:05:00Z",
        by: { profile: "alpha-neon" },
      },
    ]);
    expect(summaries[0]!.rootText).toBe("Root proposal line one.\nRoot proposal line two.");

    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => summaries,
      readBoardThread: async () => ({
        root: {
          id: "th_root_1",
          channel: "hq/alpha",
          text: "Root proposal line one.\nRoot proposal line two.",
          createdAt: "2026-12-06T10:00:00Z",
          by: { profile: "alpha-ella" },
        },
        replies: [
          {
            id: "th_rep_1",
            channel: "hq/alpha",
            threadId: "th_root_1",
            text: "Reply from another agent that MUST NOT appear under ella's root post",
            createdAt: "2026-12-06T10:05:00Z",
            by: { profile: "alpha-neon" },
          },
        ],
      }),
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread opens directly. The first post keeps its own full text under its author, and the
      // reply is a separate message under the reply's author, below the "1 reply" rule.
      const lines = tui.lastFrame().split("\n");
      const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
      expect(at("#alpha  /  Root proposal line one.")).toBeGreaterThanOrEqual(0);
      const rootAuthor = lines.findIndex((l, i) => i > 1 && /│\s+ella\s/.test(l));
      const rule = at("1 reply ─");
      const replyAuthor = at("alpha-neon");
      expect(rootAuthor).toBeGreaterThan(0);
      expect(at("Root proposal line two.")).toBeGreaterThan(rootAuthor);
      expect(at("Root proposal line two.")).toBeLessThan(rule);
      expect(replyAuthor).toBeGreaterThan(rule);
      expect(at("MUST NOT appear under ella's root post")).toBeGreaterThan(replyAuthor);

      // Back on the team's page, the thread's row is titled by the first post's first line only; the meta line carries
      // author + reply count, and the latest reply sits on its own dim line under it (never appended to the title).
      await keys(tui, ESC, ESC);
      const page = tui.lastFrame().split("\n");
      const titleIdx = page.findIndex((l) => l.includes("▸ Root proposal line one."));
      expect(titleIdx).toBeGreaterThan(-1);
      expect(page[titleIdx]).not.toContain("MUST NOT");
      expect(page[titleIdx + 1]).toContain("ella ·");
      expect(page[titleIdx + 1]).toContain("1 reply");
    } finally {
      tui.unmount();
    }
  });

  it("lets keyboard Enter on an open decision answer & settle it out of AWAITING (review 469 #2)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const decThread: BoardThreadSummary = {
      id: "th_dec_42",
      channel: "hq/alpha",
      title: "Ship canary today?",
      rootText: "Ship canary today?",
      preview: "Ship canary today?",
      authorLabel: "@alpha-ella",
      isHuman: false,
      labels: { status: "open", request: "decision" },
      replyCount: 0,
      createdAt: "2026-12-06T10:00:00Z",
      updatedAt: "2026-12-06T10:00:00Z",
    };
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const markDecisionSettled = vi.fn(async () => {});
    const replyBoardThread = vi.fn(async (threadId: string, text: string) => ({
      id: "rep_dec_42",
      channel: "hq/alpha",
      threadId,
      text,
      createdAt: "2026-12-06T10:05:00Z",
      by: { handle: "meir" },
    }));
    const replies: BoardMessage[] = [];
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [decThread],
      readBoardThread: async () => ({
        root: {
          id: "th_dec_42",
          channel: "hq/alpha",
          text: "Ship canary today?",
          createdAt: "2026-12-06T10:00:00Z",
          by: { profile: "alpha-ella" },
          labels: { status: "open", request: "decision" },
        },
        replies,
      }),
      replyBoardThread: (async (threadId: string, text: string) => {
        const posted = await replyBoardThread(threadId, text);
        replies.push(posted);
        return posted;
      }) as WorkspaceRedesignBackend["replyBoardThread"],
      markDecisionSettled,
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The list says in words that something needs you; the team's only thread (the decision) is already open
      expect(tui.lastFrame()).toMatch(/Activity\s+1 needs you/);
      expect(tui.lastFrame()).toContain("#alpha  /  Ship canary today?");
      expect(tui.lastFrame()).toContain("Reply in this thread · #alpha");

      // A decision is answered where it is read: type the reply in the thread's box and press Enter
      for (const ch of "Yes, ship it") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();

      expect(replyBoardThread).toHaveBeenCalledWith("th_dec_42", "Yes, ship it");
      expect(markDecisionSettled).toHaveBeenCalledTimes(1);
      expect(markDecisionSettled).toHaveBeenCalledWith("th_dec_42");
      // Settled at once: nothing "needs you" any more, in Activity or on the team's row
      expect(tui.lastFrame()).not.toContain("needs you");
      // and on the team's page the thread no longer carries "asks you"
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toContain("▸ Ship canary today?");
      expect(tui.lastFrame()).not.toContain("asks you");
    } finally {
      tui.unmount();
    }
  });

  it("runs known slash commands typed in a thread reply box instead of posting them; other /text still posts", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const decThread: BoardThreadSummary = {
      id: "th_dec_42",
      channel: "hq/alpha",
      title: "Ship canary today?",
      rootText: "Ship canary today?",
      preview: "Ship canary today?",
      authorLabel: "@alpha-ella",
      isHuman: false,
      labels: { status: "open", request: "decision" },
      replyCount: 0,
      createdAt: "2026-12-06T10:00:00Z",
      updatedAt: "2026-12-06T10:00:00Z",
    };
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const markDecisionSettled = vi.fn(async () => {});
    const replyBoardThread = vi.fn(async (threadId: string, text: string) => ({
      id: "rep_dec_42",
      channel: "hq/alpha",
      threadId,
      text,
      createdAt: "2026-12-06T10:05:00Z",
      by: { handle: "meir" },
    }));
    const replies: BoardMessage[] = [];
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [decThread],
      readBoardThread: async () => ({
        root: {
          id: "th_dec_42",
          channel: "hq/alpha",
          text: "Ship canary today?",
          createdAt: "2026-12-06T10:00:00Z",
          by: { profile: "alpha-ella" },
          labels: { status: "open", request: "decision" },
        },
        replies,
      }),
      replyBoardThread: (async (threadId: string, text: string) => {
        const posted = await replyBoardThread(threadId, text);
        replies.push(posted);
        return posted;
      }) as WorkspaceRedesignBackend["replyBoardThread"],
      markDecisionSettled,
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The list says in words that something needs you; the team's only thread (the decision) is already open
      expect(tui.lastFrame()).toMatch(/Activity\s+1 needs you/);
      expect(tui.lastFrame()).toContain("#alpha  /  Ship canary today?");
      expect(tui.lastFrame()).toContain("Reply in this thread · #alpha");

      // Text that only starts with "/" (a path) is a normal reply
      for (const ch of "/tmp/build.log has the trace") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledWith("th_dec_42", "/tmp/build.log has the trace");
      expect(replyBoardThread).toHaveBeenCalledTimes(1);

      // A known command typed in the thread's box runs; it is not posted to the Board
      for (const ch of "/artifacts") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect(tui.lastFrame()).toContain("Artifacts (");

      // An alias the completion menu doesn't list (/settings) is a command too: never posted
      await keys(tui, ESC);
      await tui.settle();
      for (const ch of "/settings") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
    } finally {
      tui.unmount();
    }
  });

  it("never leaks private Tier-2 session transcript items into Standalone Tier-1 conversation (review 469 #3)", async () => {
    const solo = makeAgent("s_solo", "miles", { title: "Long raw prompt title that should not appear in sidebar" });
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = "standalone:s_solo";
    const snap = makeSnapshot({
      sessions: [solo],
      workspace: ws,
    });
    const { backend } = makeBackend(snap, {
      getLocalMessages: async () => [
        {
          id: "local_1",
          channel: "standalone:s_solo",
          text: "Explicit conversation note",
          createdAt: "2026-12-06T10:00:00Z",
          by: { name: "you" },
        },
      ],
      getTranscript: async () => ({
        sessionId: "s_solo",
        items: [
          { id: "u1", kind: "user", text: "PRIVATE_SESSION_ONLY_NOTE", source: { kind: "human", label: "session" } },
          { id: "a1", kind: "assistant", text: "PRIVATE_ASSISTANT_TRANSCRIPT_LEAK" },
        ],
        queuedMessages: [],
      }),
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).toContain("Explicit conversation note");
      expect(frame).not.toContain("PRIVATE_SESSION_ONLY_NOTE");
      expect(frame).not.toContain("PRIVATE_ASSISTANT_TRANSCRIPT_LEAK");
      // Sidebar and header both show `miles` cleanly (not raw prompt title; review 469 #7)
      expect(frame).toContain("miles");
      expect(frame).not.toContain("Long raw prompt title");
    } finally {
      tui.unmount();
    }
  });

  it("opens Answer question dialog for question interactions and submits answers payload (review 471)", async () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "q_env",
        kind: "question",
        title: "Clarifying question",
        options: [],
        questions: [{ id: "q1", question: "Which region should we target?" }],
        requestedAt: "2026-12-06T10:20:00Z",
      },
    });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, respondInteraction } = makeBackend(snap);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await keys(tui, CTRL_K);
      for (const ch of "Activity") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await keys(tui, "\r");
      await tui.settle();

      const frame = tui.lastFrame();
      expect(frame).toContain("ella asks you a question");
      expect(frame).toContain("Which region should we target?");
      expect(frame).not.toContain("asks permission");

      for (const ch of "us-east-1") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      expect(respondInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s_ella",
          interactionId: "q_env",
          comment: "us-east-1",
          answers: { q1: ["us-east-1"] },
        }),
      );
    } finally {
      tui.unmount();
    }
  });

  it("preserves text typed while a send is in flight (review 468 #1) and reports expired respondInteraction honestly (review 468 #2)", async () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      pendingInteraction: {
        id: "perm_race",
        kind: "permission",
        title: "Run deploy",
        detail: "npm run deploy",
        options: [{ id: "allow", label: "Allow once", decision: "allow" }],
        requestedAt: "2026-12-06T10:20:00Z",
      },
    });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    let resolveSend!: () => void;
    const postBoardMessage = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveSend = res;
        }),
    );
    const respondInteraction = vi.fn(async () => ({ ok: false }));
    const { backend } = makeBackend(snap, { postBoardMessage, respondInteraction });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      // Type first message and press Enter -> send is now in flight
      for (const ch of "first message") await keys(tui, ch);
      await keys(tui, "\r");
      expect(postBoardMessage).toHaveBeenCalledWith("hq/alpha", "first message");

      // User starts typing next message BEFORE first send resolves
      for (const ch of "next thought") await keys(tui, ch);
      resolveSend();
      await tui.settle();

      // Next thought MUST still be in the composer!
      expect(tui.lastFrame()).toContain("next thought");

      // Now open the permission dialog and confirm Allow when daemon returns { ok: false }
      await keys(tui, CTRL_K);
      for (const ch of "Activity") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await keys(tui, "\r");
      await tui.settle();
      await keys(tui, TAB, "\r");
      await tui.settle();

      const afterFrame = tui.lastFrame();
      expect(respondInteraction).toHaveBeenCalled();
      expect(afterFrame).toContain("Already answered or expired elsewhere");
      expect(afterFrame).not.toContain("Authorized ella's command");
    } finally {
      tui.unmount();
    }
  });

  it("normalizes names/statuses/markdown previews and surfaces ThreadDrawer load errors (review 469 #4–#9)", async () => {
    const wayne = makeAgent("s_wayne", "wayne", { teamId: "t1", boardProfile: "payments-wayne" });
    expect(resolveDisplayAuthorName("@hq2/payments-wayne", [wayne])).toBe("wayne");
    expect(formatHumanStatus("needs_permission")).toBe("awaiting permission");
    expect(formatHumanStatus("completed")).toBe("idle");
    expect(stripInlineMarkdown("**Bold** and *italic* `code`")).toBe("Bold and italic code");

    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [wayne],
    });
    const brokenThread: BoardThreadSummary = {
      id: "th_broken",
      channel: "hq/payments",
      title: "Broken thread",
      rootText: "Broken thread",
      preview: "Broken thread",
      authorLabel: "@payments-wayne",
      isHuman: false,
      labels: {},
      replyCount: 1,
      createdAt: "2026-12-06T10:00:00Z",
      updatedAt: "2026-12-06T10:00:00Z",
    };
    const { backend, replyBoardThread } = makeBackend(snap, {
      listBoardThreads: async () => [brokenThread],
      readBoardThread: async () => {
        throw new Error("network timeout");
      },
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 160, rows: 32 },
    );
    try {
      await tui.settle();
      // Open broken thread via Tab -> sidebar -> main -> Enter
      await keys(tui, TAB, TAB, "\r");
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).toContain("Failed to load thread: network timeout");
      expect(frame).toContain("Thread unavailable");
      // Attempting to send while failed MUST be blocked
      for (const ch of "should not send") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).not.toHaveBeenCalled();
    } finally {
      tui.unmount();
    }
  });

  it("survives mounted terminal resize 120x32 -> 80x24 -> 79x23 -> 120x32 keeping draft and PREVIEW badge (reviews 477, 478)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
      previewMode: true,
    });
    const { backend } = makeBackend(snap);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      for (const ch of "keep this draft") await keys(tui, ch);
      expect(tui.lastFrame()).toContain("PREVIEW");
      expect(tui.lastFrame()).toContain("keep this draft");

      // Shrink to 80x24: sidebar collapses, PREVIEW stays visible in header, draft preserved
      await tui.resize(80, 24);
      const frame80 = tui.lastFrame();
      expect(frame80).toContain("PREVIEW");
      expect(frame80).toContain("keep this draft");

      // Shrink to 79x23: MUST NOT crash with React Error #300; shows resize notice + PREVIEW
      await tui.resize(79, 23);
      const frame79 = tui.lastFrame();
      expect(frame79).toContain("Resize terminal to at least 80×24");
      expect(frame79).toContain("PREVIEW");

      // Grow back to 120x32: draft is STILL intact!
      await tui.resize(120, 32);
      expect(tui.lastFrame()).toContain("keep this draft");
      expect(tui.lastFrame()).toContain("PREVIEW");
    } finally {
      tui.unmount();
    }
  });

  it("never interrupts silently on /control when pending permission or stale snapshot (reviews 479 #2, 480 #2)", async () => {
    const waitingAgent = makeAgent("s_wait", "echo", {
      teamId: "t1",
      boardProfile: "alpha-echo",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "p1",
        kind: "permission",
        title: "Run deploy",
        detail: "npm run deploy",
        options: [{ id: "allow", label: "Allow once", decision: "allow" }],
        requestedAt: "2026-12-06T10:00:00Z",
      },
    });
    const idleAgent = makeAgent("s_idle", "miles", {
      teamId: "t1",
      boardProfile: "alpha-miles",
      status: "completed",
    });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [waitingAgent, idleAgent],
    });
    const attachSession = vi.fn(async (_s, opts?: { allowInterrupt?: boolean }) => {
      if (!opts?.allowInterrupt) {
        throw new Error("Session is mid-turn / busy — pass allowInterrupt to force.");
      }
    });
    const { backend } = makeBackend(snap, { attachSession });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      // 1. Open waitingAgent's session and run /control -> opens 3-choice guard WITHOUT calling attachSession!
      await keys(tui, CTRL_K);
      for (const ch of "echo") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      for (const ch of "/control") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("Interrupt & attach");
      expect(attachSession).not.toHaveBeenCalled();

      // Dismiss guard via Esc, jump to idleAgent whose daemon state raced to busy
      await keys(tui, ESC);
      await keys(tui, CTRL_K);
      for (const ch of "miles") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      for (const ch of "/control") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      // MUST have tried allowInterrupt: false first (never true!) and opened the 3-choice guard on busy error!
      expect(attachSession).toHaveBeenCalledWith(idleAgent, { allowInterrupt: false });
      expect(tui.lastFrame()).toContain("Interrupt & attach");
    } finally {
      tui.unmount();
    }
  });

  it("preserves independent answers per question in a multi-question interaction (review 482)", async () => {
    const ella = makeAgent("s_ella", "ella", {
      teamId: "t1",
      boardProfile: "alpha-ella",
      status: "waiting_for_input",
      pendingInteraction: {
        id: "q_multi",
        kind: "question",
        title: "Report settings",
        options: [],
        questions: [
          { id: "report-date", header: "Start date", question: "Start date?" },
          { id: "report-zone", header: "Timezone", question: "Timezone?" },
        ],
        requestedAt: "2026-12-06T10:20:00Z",
      },
    });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const { backend, respondInteraction } = makeBackend(snap);
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await keys(tui, CTRL_K);
      for (const ch of "Activity") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await keys(tui, "\r");
      await tui.settle();

      // Step 1: Start date?
      expect(tui.lastFrame()).toContain("ella asks you a question (1 of 2)");
      expect(tui.lastFrame()).toContain("Start date?");
      for (const ch of "Monday") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      // MUST NOT have submitted yet or copied "Monday" into report-zone!
      expect(respondInteraction).not.toHaveBeenCalled();
      expect(tui.lastFrame()).toContain("ella asks you a question (2 of 2)");
      expect(tui.lastFrame()).toContain("Timezone?");

      // Step 2: Timezone?
      for (const ch of "UTC") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();

      expect(respondInteraction).toHaveBeenCalledTimes(1);
      expect(respondInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s_ella",
          interactionId: "q_multi",
          answers: {
            "report-date": ["Monday"],
            "report-zone": ["UTC"],
          },
        }),
      );
    } finally {
      tui.unmount();
    }
  });

  // Review 486 on the new path. A decision is now answered by replying in its thread (the answer mode of the page's
  // box can no longer be entered from a team page), so these go through `submitThreadDraft` + `settleAnsweredThread`.
  const decision486 = () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const decThread: BoardThreadSummary = {
      id: "th_dec_noack",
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
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
    });
    const readBoardThread = async () => ({
      root: {
        id: "th_dec_noack",
        channel: "hq/alpha",
        text: "Approve migration?",
        createdAt: "2026-12-06T10:00:00Z",
        by: { profile: "alpha-ella" },
        labels: { status: "open", request: "decision" },
      },
      replies: [] as BoardMessage[],
    });
    const replyOk = () =>
      vi.fn(async (tid: string, text: string) => ({
        id: "rep_ack_1",
        channel: "hq/alpha",
        threadId: tid,
        text,
        createdAt: "2026-12-06T10:05:00Z",
        by: { handle: "meir" },
      }));
    const flakySettle = () => {
      let attempts = 0;
      return vi.fn(async () => {
        attempts += 1;
        if (attempts <= 2) throw new Error("disk busy");
      });
    };
    const mountDecision = async (overrides: Partial<WorkspaceRedesignBackend>) => {
      const { backend } = makeBackend(snap, {
        listBoardThreads: async () => [decThread],
        readBoardThread,
        ...overrides,
      });
      const tui = await renderTui(
        <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      await tui.settle();
      await tui.settle();
      // The team's only thread, the decision, opens directly with its box focused
      expect(tui.lastFrame()).toContain("#alpha  /  Approve migration?");
      return tui;
    };
    return { mountDecision, replyOk, flakySettle };
  };

  it("refuses to settle a decision when board.reply returns null, and reports a failed settlement without reposting (review 486)", async () => {
    const { mountDecision, replyOk, flakySettle } = decision486();

    // Case A: replyBoardThread returns null (unacknowledged) -> MUST NOT settle; the request stays open
    const markSettledNull = vi.fn(async () => {});
    const replyNull = vi.fn(async () => null);
    const tuiNull = await mountDecision({ replyBoardThread: replyNull, markDecisionSettled: markSettledNull });
    try {
      for (const ch of "Ship it") await keys(tuiNull, ch);
      await keys(tuiNull, "\r");
      await tuiNull.settle();
      await tuiNull.settle();

      expect(replyNull).toHaveBeenCalledTimes(1);
      expect(markSettledNull).not.toHaveBeenCalled();
      expect(tuiNull.lastFrame()).toMatch(/Activity\s+1 needs you/);
    } finally {
      tuiNull.unmount();
    }

    // Case B: the reply is stored, markDecisionSettled fails twice -> the reply is posted ONCE, settlement is tried
    // twice, the request stays listed, and the screen says in words that the answer was sent but not recorded
    const reply = replyOk();
    const markSettledFlaky = flakySettle();
    const tuiFlaky = await mountDecision({ replyBoardThread: reply, markDecisionSettled: markSettledFlaky });
    try {
      for (const ch of "Approved") await keys(tuiFlaky, ch);
      await keys(tuiFlaky, "\r");
      await tuiFlaky.settle();
      await tuiFlaky.settle();

      expect(reply).toHaveBeenCalledTimes(1);
      expect(markSettledFlaky).toHaveBeenCalledTimes(2);
      expect(tuiFlaky.lastFrame()).toMatch(/Activity\s+1 needs you/);
      expect(tuiFlaky.lastFrame()).toContain("Your answer was sent, but hq2 could not record");
      // The stored answer stays in the thread, exactly once, and the human's own reply is not announced as unread
      expect(tuiFlaky.lastFrame().split("Approved").length - 1).toBe(1);
      expect(tuiFlaky.lastFrame()).not.toContain("not read yet");
      expect(tuiFlaky.lastFrame()).not.toContain("new since you left");
    } finally {
      tuiFlaky.unmount();
    }
  });

  // TODO(review 486, thread path): two guarantees of the old answer mode do not hold yet when a decision is answered
  // in its thread. They are written here as they should behave and marked `fails`, so the suite turns red the day
  // src provides them and this marker must be removed.
  // 1. Missing in `submitThreadDraft` (src/tui/redesign/WorkspaceApp.tsx, the branch where `replyBoardThread`
  //    returns no id): the typed text is dropped instead of being put back in the thread's box with a notice
  //    (also astra 881 #3).
  it("review 486 on the thread path: an unacknowledged answer is put back in the box", async () => {
    const { mountDecision } = decision486();
    const tui = await mountDecision({
      replyBoardThread: vi.fn(async () => null),
      markDecisionSettled: vi.fn(async () => {}),
    });
    try {
      for (const ch of "Ship it") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("Ship it");
    } finally {
      tui.unmount();
    }
  });

  // 2. When `settleAnsweredThread` exhausts its automatic retry, `unsettledDecisionRetries` keeps a
  //    thread-scoped "press Enter to retry marking as answered" state so empty Enter retries ONLY
  //    `markDecisionSettled` without posting a duplicate reply (review 486, fable 910).
  it("review 486 on the thread path: a failed settlement can be retried without posting again", async () => {
    const { mountDecision, replyOk, flakySettle } = decision486();
    const reply = replyOk();
    const markSettledFlaky = flakySettle();
    const tui = await mountDecision({ replyBoardThread: reply, markDecisionSettled: markSettledFlaky });
    try {
      for (const ch of "Approved") await keys(tui, ch);
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(markSettledFlaky).toHaveBeenCalledTimes(2);

      await keys(tui, "\r");
      await tui.settle();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(markSettledFlaky).toHaveBeenCalledTimes(3);
      expect(tui.lastFrame()).not.toContain("needs you");
    } finally {
      tui.unmount();
    }
  });

  it("matches artifact cards strictly by originHost so Builder A1 never opens Desk A1 (review 484 #3)", () => {
    const deskArt = {
      ref: "A1",
      latestRevisionRef: "A1@1",
      latestRevisionNumber: 1,
      title: "Desk study",
      author: "ella",
      conversationId: "team:t1",
      channel: "hq/alpha",
      originHost: "local",
      summary: "Desk summary",
      parts: [],
      annotationCount: 0,
      updatedAt: "2026-12-06T10:00:00Z",
    };
    const builderArt = {
      ref: "builder:A1",
      latestRevisionRef: "builder:A1@1",
      latestRevisionNumber: 1,
      title: "Builder study",
      author: "parker",
      conversationId: "team:t1",
      channel: "hq/alpha",
      originHost: "builder",
      summary: "Builder summary",
      parts: [],
      annotationCount: 0,
      updatedAt: "2026-12-06T10:01:00Z",
    };
    const builderCardMsg = {
      id: "m_builder_card",
      channel: "hq/alpha",
      text: "Published A1@1 — Builder study",
      createdAt: "2026-12-06T10:01:00Z",
      labels: { artifact: "A1", artifact_host: "builder" },
    };
    const matched = findArtifactForMessage(builderCardMsg, [deskArt, builderArt]);
    expect(matched?.title).toBe("Builder study");
    expect(matched?.ref).toBe("builder:A1");

    // Even when BOTH daemons use default `hostAlias === "local"` (so both cards say artifact_host="local"),
    // matching by globally unique Board threadId MUST select Builder's study (review 492 #3)!
    const defaultHostCard = {
      id: "msg_board_builder_thread",
      channel: "hq/alpha",
      text: "Published A1@1 — Builder study",
      createdAt: "2026-12-06T10:01:00Z",
      labels: { artifact: "A1", artifact_host: "local" },
    };
    const matchedByThread = findArtifactForMessage(defaultHostCard, [
      { ...deskArt, threadId: "msg_board_desk_thread" },
      { ...builderArt, threadId: "msg_board_builder_thread" },
    ]);
    expect(matchedByThread?.title).toBe("Builder study");
    expect(matchedByThread?.ref).toBe("builder:A1");

    // When Builder is removed from Settings so ONLY Desk's A1 (threadId="board_1") remains,
    // revisiting Builder's Board post (id="board_2") MUST NOT fall back to Desk's unrelated A1 (review 500 #2)!
    const removedHostCard = {
      id: "board_2",
      channel: "hq/alpha",
      text: "Published A1@1 — Builder study",
      createdAt: "2026-12-06T10:01:00Z",
      labels: { artifact: "A1", artifact_host: "local" },
    };
    const afterHostRemoved = findArtifactForMessage(removedHostCard, [
      { ...deskArt, threadId: "board_1" },
    ]);
    expect(afterHostRemoved).toBeUndefined();
  });

  // The artifact card (with its direct actions) is drawn by the conversation stream, which now exists only for a
  // standalone agent and the hq2 assistant; a team's page lists threads instead. The card itself is exercised here
  // in a standalone conversation; the team case is the TODO below.
  const artifact17 = (conversationId: string, channel: string) => ({
    ref: "A17",
    latestRevisionRef: "A17@2",
    latestRevisionNumber: 2,
    title: "Webhook retries",
    author: "wayne",
    conversationId,
    channel,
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
  });

  it("renders direct independent artifact card actions (Walkthrough, Diff, Read, Preview) and selects with Left/Right + Enter", async () => {
    const wayne = makeAgent("s_wayne", "wayne", { boardProfile: "solo-wayne" });
    const ws = createEmptyWorkspaceState();
    ws.localConversations["standalone:s_wayne"] = {
      conversationId: "standalone:s_wayne",
      messages: [
        {
          id: "th_art_17",
          channel: "standalone:s_wayne",
          text: "Published A17@2 — Webhook retries",
          createdAt: "2026-12-06T10:05:00Z",
          by: { profile: "solo-wayne", name: "wayne" },
          labels: { artifact: "A17" },
          localOnly: true,
        },
      ],
      updatedAt: "2026-12-06T10:05:00Z",
    };
    const snap = makeSnapshot({
      sessions: [wayne],
      workspace: ws,
      artifacts: [artifact17("standalone:s_wayne", "standalone:s_wayne")],
    });
    const openArtifactUrl = vi.fn(async (ref: string, _rev?: number, opts?: { view?: string; target?: string }) => ({
      url: `http://127.0.0.1:41000/review/${opts?.view ?? "doc"}/${ref}/2`,
      ref: `${ref}@2`,
      usedIde2: true,
      reusedTab: false,
    }));
    const openUrlInBrowser = vi.fn(() => true);
    const { backend } = makeBackend(snap, { openArtifactUrl, openUrlInBrowser });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      const frame = tui.lastFrame();
      expect(frame).toContain("Walkthrough · 4 stops");
      expect(frame).toContain("Diff · 3 files");
      expect(frame).toContain("Read · notes.md");
      expect(frame).toContain("Preview · demo.html");
      expect(frame).not.toContain("Open in browser");

      // Esc stops typing (the card's message is lit), Right moves from Walkthrough to Diff, Enter opens it
      await keys(tui, ESC, "\x1b[C", "\r");
      await tui.settle();
      // Must pass the displayed revision (2) and chosen view ("diff")! (review 605)
      expect(openArtifactUrl).toHaveBeenCalledWith("A17", 2, {
        view: "diff",
        target: undefined,
      });
      expect(openUrlInBrowser).toHaveBeenCalled();

      // At 80x24 narrow width, action strip uses crisp short verbs without clipped "Read ·" / "Preview ·"
      await tui.resize(80, 24);
      const narrowFrame = tui.lastFrame();
      expect(narrowFrame).toContain("Walkthrough");
      expect(narrowFrame).toContain("Diff");
      expect(narrowFrame).toContain("Read");
      expect(narrowFrame).not.toContain("Read · ");
    } finally {
      tui.unmount();
    }
  });

  // TODO(UX rework): an artifact published in a team channel has lost its card. The team page lists it as a thread
  // row ("artifact A17") and the thread view draws the first post as plain text, so Walkthrough / Diff / Read /
  // Preview can no longer be chosen there; only the /artifacts drawer and Ctrl+K open it, both in the default view.
  // Missing in src: the card (ConversationPostRow's artifact block in ConversationPane.tsx) on the thread's first
  // post in ThreadDrawer, with ←/→ + Enter in the thread's reading mode. Marked `fails` until it exists.
  it("a team's artifact thread shows the card on its first post; in reading mode ↑ ↓ choose an action and Enter opens it", async () => {
    const wayne = makeAgent("s_wayne", "wayne", { teamId: "t1", boardProfile: "payments-wayne" });
    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [wayne],
      artifacts: [artifact17("team:t1", "hq/payments")],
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
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => buildThreadSummaries([root]),
      readBoardThread: async () => ({ root, replies: [] }),
      openArtifactUrl,
      openUrlInBrowser: vi.fn(() => true),
    });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#payments  /  Published A17@2");
      expect(tui.lastFrame()).toContain("Diff · 3 files");
      // Typing: no action is lit. Esc (reading): the first action is lit and the keys are named.
      expect(tui.lastFrame()).not.toContain("↑↓ choose  ↵ open");
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("↑↓ choose  ↵ open");
      const litBefore = tui.lastFrame();
      await keys(tui, DOWN);
      expect(tui.lastFrame()).not.toBe(litBefore);
      const firstView = deriveArtifactCardActions(artifact17("team:t1", "hq/payments"))[0]!.kind;
      await keys(tui, "\r");
      await tui.settle();
      expect(openArtifactUrl).toHaveBeenCalledTimes(1);
      expect(openArtifactUrl.mock.calls[0]![0]).toBe("A17");
      expect(openArtifactUrl.mock.calls[0]![2]?.view).not.toBe(firstView);
    } finally {
      tui.unmount();
    }
  });

  it("keeps initial focus in the message box on the empty screen (so paste, emoji, digits, and /agent work natively) while Up / Esc reach setup actions (reviews 639-655)", async () => {
    const emptySnap = makeSnapshot({
      daemonPid: 4242,
      teams: [],
      sessions: [],
      previewMode: true,
      daemonBuildId: undefined, // simulates older running background daemon (e.g. Meir's 16:05 preview daemon)
    });
    const { backend } = makeBackend(emptySnap);

    const tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={emptySnap}
        backend={backend}
        cwd="/repo"
        clientBuildId="831dbaf-999"
      />,
      { columns: 80, rows: 24 },
    );
    try {
      await tui.settle();
      const initial = tui.lastFrame();
      // 1. Mismatch banner puts action first (R20), uses R12 neutral equality-only wording, and NEVER instructs `kill <pid>` (review 644, R5, R12, R20)
      expect(initial).toContain("▲ Run `hq2 restart` when idle (preview builds differ:");
      expect(initial).not.toContain("Older preview daemon");
      expect(initial).not.toContain("kill 4242");
      expect(initial).not.toContain("~/.hq2-preview");
      // 2. Empty welcome screen shows the retrofuture hq2 branding (wordmark + 80-col compact trail badge) & neutral controls (reviews 654, 655, 666)
      expect(initial).toContain("hq2▌▌▌▌");
      expect(initial).toContain("Welcome to hq2.");
      expect(initial).toContain("New team");
      expect(initial).toContain("New agent");
      expect(initial).toContain("Connect Board");
      expect(initial).toContain("↑ setup actions");
      expect(initial).not.toContain("Tab");
      expect(initial).not.toContain("1–3 jump");

      // 3. Up arrow from empty box reaches setup actions; Arrow Right + Enter opens New agent (Solo mode) directly!
      await keys(tui, "\x1b[A", "\x1b[C", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toMatch(/Standalone|Solo/i);

      // Esc closes the modal; Down returns from the setup actions to the message box
      await keys(tui, "\x1b");
      await tui.settle();
      expect(tui.lastFrame()).toContain("↓ message box");
      await keys(tui, DOWN);
      await tui.settle();
      expect(tui.lastFrame()).toContain("TYPING");
    } finally {
      tui.unmount();
    }

    // 4. First input on a fresh empty screen: bracketed paste works natively! (reviews 654, 655)
    const tuiPaste = await renderTui(
      <WorkspaceApp initialSnapshot={emptySnap} backend={makeBackend(emptySnap).backend} cwd="/repo" />,
      { columns: 100, rows: 28 },
    );
    try {
      await tuiPaste.settle();
      await keys(tuiPaste, "\x1b[200~pasted welcome sentence\x1b[201~");
      await tuiPaste.settle();
      expect(tuiPaste.lastFrame()).toContain("pasted welcome sentence");
    } finally {
      tuiPaste.unmount();
    }

    // 5. First input on a fresh empty screen: surrogate-pair emoji ("🧩 notes") + Shift+Tab draft preservation + exact `/agent` (reviews 648, 654, 655)
    const tuiEmoji = await renderTui(
      <WorkspaceApp initialSnapshot={emptySnap} backend={makeBackend(emptySnap).backend} cwd="/repo" />,
      { columns: 100, rows: 28 },
    );
    try {
      await tuiEmoji.settle();
      await keys(tuiEmoji, "🧩", " ", "n", "o", "t", "e", "s");
      await tuiEmoji.settle();
      expect(tuiEmoji.lastFrame()).toContain("🧩 notes");

      // Tab moves nowhere and types nothing; Esc (stop typing) reaches the setup actions while keeping the draft
      // intact, and Down returns to the draft
      await keys(tuiEmoji, TAB);
      await tuiEmoji.settle();
      expect(tuiEmoji.lastFrame()).toContain("TYPING");
      expect(tuiEmoji.lastFrame()).toContain("🧩 notes");
      await keys(tuiEmoji, ESC);
      await tuiEmoji.settle();
      expect(tuiEmoji.lastFrame()).toContain("←/→ choose");
      expect(tuiEmoji.lastFrame()).toContain("🧩 notes");
      await keys(tuiEmoji, DOWN);
      await tuiEmoji.settle();
      expect(tuiEmoji.lastFrame()).toContain("TYPING");
      expect(tuiEmoji.lastFrame()).toContain("🧩 notes");
    } finally {
      tuiEmoji.unmount();
    }

    // 6. Exact `/agent` + Enter from fresh empty screen opens Standalone modal instead of expanding to `/agents` (review 648 #1)
    const tuiSlash = await renderTui(
      <WorkspaceApp initialSnapshot={emptySnap} backend={makeBackend(emptySnap).backend} cwd="/repo" />,
      { columns: 100, rows: 28 },
    );
    try {
      await tuiSlash.settle();
      await keys(tuiSlash, "/", "a", "g", "e", "n", "t", "\r");
      await tuiSlash.settle();
      expect(tuiSlash.lastFrame()).toMatch(/Standalone|Solo/i);
    } finally {
      tuiSlash.unmount();
    }

    // 5b. R12 (+R5, R20): daemon build mismatch banner puts action first, fits cleanly at 120 cols without truncation, compares equality ONLY, never instructs `kill <pid>`
    const newerSnap = makeSnapshot({
      daemonPid: 5150,
      daemonBuildId: "bbb2222-2000",
      teams: [],
      sessions: [],
    });
    const tuiNewer = await renderTui(
      <WorkspaceApp
        initialSnapshot={newerSnap}
        backend={makeBackend(newerSnap).backend}
        cwd="/repo"
        clientBuildId="aaa1111-1000"
      />,
      { columns: 120, rows: 24 },
    );
    try {
      await tuiNewer.settle();
      const frame = tuiNewer.lastFrame();
      expect(frame).toContain(
        "▲ Run `hq2 restart` when idle (builds differ: daemon bbb2222-2000, TUI aaa1111-1000)",
      );
      expect(frame).not.toContain("Older daemon");
      expect(frame).not.toContain("Daemon updated");
      expect(frame).not.toContain("kill 5150");
      expect(frame).not.toMatch(/▲ Run `hq2 restart`[^\n]*…/);
    } finally {
      tuiNewer.unmount();
    }

    const missingBuildSnap = makeSnapshot({
      daemonPid: 6160,
      daemonBuildId: undefined,
      teams: [],
      sessions: [],
    });
    const { backend: missingBackend } = makeBackend(missingBuildSnap);
    const tuiMissing = await renderTui(
      <WorkspaceApp
        initialSnapshot={missingBuildSnap}
        backend={missingBackend}
        cwd="/repo"
        clientBuildId="aaa1111-1000"
      />,
      { columns: 120, rows: 24 },
    );
    try {
      await tuiMissing.settle();
      const frame = tuiMissing.lastFrame();
      expect(frame).toContain(
        "▲ Run `hq2 restart` when idle (builds differ: daemon unknown, TUI aaa1111-1000)",
      );
      expect(frame).not.toContain("kill 6160");
      expect(frame).not.toMatch(/▲ Run `hq2 restart`[^\n]*…/);
      // Once snapshot reports matching buildId, banner hides immediately
      missingBackend.emit({
        type: "snapshot",
        snapshot: { ...missingBuildSnap, daemonBuildId: "aaa1111-1000" },
      });
      await tuiMissing.settle();
      expect(tuiMissing.lastFrame()).not.toContain("builds differ");
    } finally {
      tuiMissing.unmount();
    }

    // 6. Ctrl+K registers Remove group & Interrupt; standalone /watch opens Watching WITHOUT attachSession (review 646)
    const attachSpy = vi.fn(async () => {});
    const interruptSpy = vi.fn(async () => ({ interrupted: true }));
    const soloSnap = makeSnapshot({
      daemonPid: 4242,
      daemonBuildId: "831dbaf-999",
      teams: [],
      sessions: [
        makeAgent("sess_solo_1", "solo-ella", {
          teamId: undefined,
          status: "working",
        }),
      ],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "standalone:sess_solo_1",
        groups: [
          {
            id: "grp_1",
            name: "Launch Sync",
            boardChannel: "hq/launch-sync",
            memberTeamIds: [],
            memberSessionIds: ["sess_solo_1"],
            createdAt: "2026-12-06T10:00:00Z",
          },
        ],
      },
    });
    const soloBackend = makeBackend(soloSnap);
    soloBackend.backend.attachSession = attachSpy;
    soloBackend.backend.interruptSession = interruptSpy;

    const tuiSolo = await renderTui(
      <WorkspaceApp
        initialSnapshot={soloSnap}
        backend={soloBackend.backend}
        cwd="/repo"
        clientBuildId="831dbaf-999"
      />,
      { columns: 120, rows: 32 },
    );
    try {
      await tuiSolo.settle();
      expect(tuiSolo.lastFrame()).not.toContain("Older preview daemon");
      expect(tuiSolo.lastFrame()).toContain("/watch session");

      // Typing `/watch` opens Tier-2 Watching view WITHOUT calling attachSession!
      await keys(tuiSolo, "/", "w", "a", "t", "c", "h", "\r");
      await tuiSolo.settle();
      expect(attachSpy).not.toHaveBeenCalled();
      expect(tuiSolo.lastFrame()).toContain("/control its terminal");

      // Ctrl+K -> "interrupt" matches and triggers interruptSession
      await keys(tuiSolo, "\x0b", "i", "n", "t", "e", "r", "r", "u", "p", "t", "\r");
      await tuiSolo.settle();
      expect(interruptSpy).toHaveBeenCalledWith("sess_solo_1");
    } finally {
      tuiSolo.unmount();
    }

    // 7. Team with two waiting agents (ella & wayne): highlighting wayne then typing /review opens wayne, and /review ella opens ella (review 656)
    const twoWaitSnap = makeSnapshot({
      teams: [{ id: "t_pay", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [
        makeAgent("s_ella", "ella", {
          teamId: "t_pay",
          status: "waiting_for_input",
          pendingInteraction: {
            id: "int_ella",
            kind: "permission",
            toolName: "Bash",
            title: "Ella wants to run tests",
            options: [{ id: "allow", label: "Allow", decision: "allow" }],
            requestedAt: "2026-12-06T12:00:00Z",
          },
        }),
        makeAgent("s_wayne", "wayne", {
          teamId: "t_pay",
          status: "waiting_for_input",
          pendingInteraction: {
            id: "int_wayne",
            kind: "permission",
            toolName: "Edit",
            title: "Wayne wants to edit retry.ts",
            options: [{ id: "allow", label: "Allow", decision: "allow" }],
            requestedAt: "2026-12-06T12:01:00Z",
          },
        }),
      ],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "team:t_pay",
      },
    });
    const twoWaitBackend = makeBackend(twoWaitSnap);
    const tuiTwoWait = await renderTui(
      <WorkspaceApp
        initialSnapshot={twoWaitSnap}
        backend={twoWaitBackend.backend}
        cwd="/repo"
      />,
      { columns: 120, rows: 32 },
    );
    try {
      await tuiTwoWait.settle();
      // (a) Fresh team box with NO post deliberately selected -> `/review` opens Activity chooser instead of blindly picking Ella! (review 660 #1)
      await keys(tuiTwoWait, "/", "r", "e", "v", "i", "e", "w", "\r");
      await tuiTwoWait.settle();
      expect(tuiTwoWait.lastFrame()).toContain("Multiple waiting (ella, wayne)");
      // Activity now shows each request's own words, so check that no review dialog opened for Ella
      expect(tuiTwoWait.lastFrame()).not.toContain("Review permission");
      expect(tuiTwoWait.lastFrame()).toContain("NEEDS YOU (2)");

      // Return to #payments through the list (Esc from Activity -> the list, Down to #payments, Enter)
      await keys(tuiTwoWait, ESC, "\x1b[B", "\x1b[B", "\r");
      await tuiTwoWait.settle();
      expect(tuiTwoWait.lastFrame()).toContain("NEEDS YOU");
      expect(tuiTwoWait.lastFrame()).toContain("New thread in #payments");

      // (b) Move the highlight to Wayne's request (second row) without leaving the box, THEN Ella clears & Miles starts waiting (shifting Wayne to index 0 and Miles to index 1); `/review` STILL opens Wayne! (review 660 #2)
      await keys(tuiTwoWait, "\x1b[B");
      await tuiTwoWait.settle();
      expect(tuiTwoWait.lastFrame()).toContain("▸ wayne asks your permission");
      twoWaitBackend.backend.emit({
        type: "snapshot",
        snapshot: {
          ...twoWaitSnap,
          sessions: [
            makeAgent("s_ella", "ella", { teamId: "t_pay" }),
            twoWaitSnap.sessions[1]!, // wayne still pending (now at index 0!)
            makeAgent("s_miles", "miles", {
              teamId: "t_pay",
              status: "waiting_for_input",
              pendingInteraction: {
                id: "int_miles",
                kind: "permission",
                toolName: "Bash",
                title: "Miles wants to run migrate",
                options: [{ id: "allow", label: "Allow", decision: "allow" }],
                requestedAt: "2026-12-06T12:02:00Z",
              },
            }),
          ],
        },
      });
      await tuiTwoWait.settle();
      await keys(tuiTwoWait, "/", "r", "e", "v", "i", "e", "w", "\r");
      await tuiTwoWait.settle();
      expect(tuiTwoWait.lastFrame()).toContain("Wayne wants to edit retry.ts");
      // The dialog is Wayne's: its title names him, and no dialog for Miles is open.
      expect(tuiTwoWait.lastFrame()).toContain("wayne asks permission");
      expect(tuiTwoWait.lastFrame()).not.toContain("miles asks permission");

      // Esc dismisses Wayne's dialog; `/review miles` explicitly opens Miles's dialog
      await keys(tuiTwoWait, "\x1b", "/", "r", "e", "v", "i", "e", "w", " ", "m", "i", "l", "e", "s", "\r");
      await tuiTwoWait.settle();
      expect(tuiTwoWait.lastFrame()).toContain("Miles wants to run migrate");
      expect(tuiTwoWait.lastFrame()).toContain("miles asks permission");
    } finally {
      tuiTwoWait.unmount();
    }
  });

  it("handles rapid typing and same-burst Enter without losing keys even with 700 thread replies and 80 channel posts", async () => {
    const teamSessions = Array.from({ length: 25 }, (_, i) =>
      makeAgent(`s_${i}`, `agent${i}`, {
        teamId: "t1",
        boardProfile: `alpha-agent${i}`,
      }),
    );
    const channelThreads: BoardThreadSummary[] = Array.from({ length: 80 }, (_, i) => {
      const num = String(i + 1).padStart(2, "0");
      return {
        id: `th_ch_${num}`,
        channel: "hq/alpha",
        title: `Channel post ${num}`,
        rootText: `Channel post ${num} body text`,
        preview: `Channel post ${num}`,
        authorLabel: `agent${i % 25}`,
        isHuman: false,
        labels: {},
        replyCount: i === 79 ? 700 : 0,
        createdAt: new Date(Date.UTC(2026, 11, 6, 10, 0, i * 10)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 11, 6, 10, 0, i * 10)).toISOString(),
      };
    });
    const replies700 = Array.from({ length: 700 }, (_, i) => {
      const num = String(i + 1).padStart(3, "0");
      return {
        id: `rep_${num}`,
        channel: "hq/alpha",
        threadId: "th_ch_80",
        text: i % 10 === 0
          ? `**Reply ${num}** with \`inline_code\`\n- bullet A for ${num}\n- bullet B for ${num}`
          : `Reply ${num} concise status update on branch`,
        createdAt: new Date(Date.UTC(2026, 11, 6, 11, 0, i)).toISOString(),
        by: { profile: `alpha-agent${i % 25}` },
      };
    });
    const bigThread = {
      root: {
        id: "th_ch_80",
        channel: "hq/alpha",
        text: "Thread root 80 — long discussion",
        createdAt: new Date(Date.UTC(2026, 11, 6, 10, 15, 0)).toISOString(),
        by: { profile: "alpha-agent0" },
      },
      replies: replies700,
    };

    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: teamSessions,
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "team:t1" },
    });
    const postBoardMessage = vi.fn(async (channel: string, text: string) => ({
      id: "th_sent_main",
      channel,
      text,
      by: { name: "you" },
      createdAt: "2026-12-06T12:00:00Z",
    }));
    const replyBoardThread = vi.fn(async () => ({
      id: "rep_new",
      channel: "hq/alpha",
      threadId: "th_ch_80",
      text: "ok",
      createdAt: "2026-12-06T12:00:00Z",
      by: { handle: "meir" },
    }));
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => channelThreads,
      readBoardThread: async (tid) => (tid === "th_ch_80" ? bigThread : null),
      postBoardMessage,
      replyBoardThread,
    });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // (a) Main channel composer: same-burst trailing text + Enter delivers every character
      await keys(tui, "m", "a", "i", "n", "0", "-");
      expect(tui.lastFrame()).toContain("main0-");
      tui.stdin.write("quick green train\r");
      await tui.settle();
      expect(postBoardMessage).toHaveBeenCalledWith("hq/alpha", "main0-quick green train");

      // Slack-style order: the newly started thread appears at the bottom right above the box (lit),
      // with the 700-reply thread (#80) directly above it. Up + Enter opens #80 (no mode switch, no 79 presses).
      expect(tui.lastFrame()).toContain("▸ main0-quick green train");
      expect(tui.lastFrame()).toContain("Channel post 80");
      expect(tui.lastFrame()).toContain("700 replies");
      await keys(tui, "\x1b[A");
      expect(tui.lastFrame()).toContain("▸ Channel post 80");
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#alpha  /  Thread root 80");
      expect(tui.lastFrame()).toContain("Reply 700 concise status update");

      // (b) Rapid typing inside 700-reply ThreadDrawer: zero lost keys, fast render!
      const phrase = "code-review-exact-2026";
      const t0 = performance.now();
      for (const ch of phrase) {
        tui.stdin.write(ch);
      }
      await tui.settle();
      const elapsedMs = performance.now() - t0;
      expect(tui.lastFrame()).toContain(phrase);
      // Virtualized + memoized body should keep the entire 22-char burst far below 147ms/key (~3200ms)
      expect(elapsedMs).toBeLessThan(1200);

      // Submit the complete visible draft and verify exact payload
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledWith("th_ch_80", phrase);

      // (c) ThreadDrawer same-burst trailing text + Enter (Astra 713 repro)
      await keys(tui, "l", "i", "n", "e", "0", "-");
      expect(tui.lastFrame()).toContain("line0-");
      tui.stdin.write("quick green train\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenLastCalledWith("th_ch_80", "line0-quick green train");
    } finally {
      tui.unmount();
    }
  });

  it("routes PgUp/PgDn and less-style reading keys independently to the team's threads, the open thread, and an agent's view without snap-back", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const channelThreads: BoardThreadSummary[] = Array.from({ length: 60 }, (_, i) => {
      const num = String(i + 1).padStart(2, "0");
      return {
        id: `th_sc_${num}`,
        channel: "hq/alpha",
        title: `StreamMsg-${num}`,
        rootText: `StreamMsg-${num} content line`,
        preview: `StreamMsg-${num}`,
        authorLabel: "ella",
        isHuman: false,
        labels: {},
        replyCount: i === 59 ? 100 : 0,
        createdAt: new Date(Date.UTC(2026, 11, 6, 10, i, 0)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 11, 6, 10, i, 0)).toISOString(),
      };
    });
    const thread100 = {
      root: {
        id: "th_sc_60",
        channel: "hq/alpha",
        text: "ThreadRoot-60 opening message",
        createdAt: new Date(Date.UTC(2026, 11, 6, 10, 59, 0)).toISOString(),
        by: { profile: "alpha-ella" },
      },
      replies: Array.from({ length: 100 }, (_, i) => {
        const num = String(i + 1).padStart(3, "0");
        return {
          id: `th_rep_${num}`,
          channel: "hq/alpha",
          threadId: "th_sc_60",
          text: `ThreadReply-${num} detail`,
          createdAt: new Date(Date.UTC(2026, 11, 6, 11, 0, i)).toISOString(),
          by: { profile: "alpha-ella" },
        };
      }),
    };
    const transcript60: SessionTranscriptSnapshot = {
      sessionId: "s_ella",
      queuedMessages: [],
      items: Array.from({ length: 60 }, (_, i) => ({
        id: `tr_${i + 1}`,
        kind: "assistant" as const,
        text: `WatchTurn-${String(i + 1).padStart(2, "0")} output`,
        timestamp: new Date(Date.UTC(2026, 11, 6, 12, i, 0)).toISOString(),
      })),
    };

    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: [ella],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "team:t1" },
    });
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => channelThreads,
      readBoardThread: async (tid) => (tid === "th_sc_60" ? thread100 : null),
      getTranscript: async () => transcript60,
    });

    const PGUP = "\x1b[5~";
    const PGDN = "\x1b[6~";
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // Slack-style order: latest-started StreamMsg-60 is at the bottom and lit, StreamMsg-01 far above
      expect(tui.lastFrame()).toContain("▸ StreamMsg-60");
      expect(tui.lastFrame()).not.toContain("StreamMsg-01");

      // (a) PgUp while TYPING scrolls the list of threads up and DOES NOT snap back!
      await keys(tui, PGUP, PGUP);
      await tui.settle();
      expect(tui.lastFrame()).not.toContain("StreamMsg-60");
      expect(tui.lastFrame()).toContain("TYPING");

      // Esc stops typing (`READING` pill); `g` goes to the first thread (oldest), `G` back to the last (latest-started)
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      await keys(tui, "g");
      expect(tui.lastFrame()).toContain("▸ StreamMsg-01");
      expect(tui.lastFrame()).not.toContain("StreamMsg-60");
      await keys(tui, "G");
      expect(tui.lastFrame()).toContain("▸ StreamMsg-60");
      expect(tui.lastFrame()).not.toContain("StreamMsg-01");

      // (b) Enter opens the lit thread over the whole right side; PgUp / Esc -> g scroll the thread
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#alpha  /  ThreadRoot-60 opening message");
      expect(tui.lastFrame()).toContain("ThreadReply-100");
      expect(tui.lastFrame()).not.toContain("StreamMsg-59");
      expect(tui.lastFrame()).toContain("TYPING");

      await keys(tui, PGUP, PGUP);
      await tui.settle();
      // Thread scrolled up (Reply-100 left the viewport) and stays there
      expect(tui.lastFrame()).not.toContain("ThreadReply-100");

      // Esc stops typing -> the thread's reading mode; `g` shows root + Reply-001; `G` returns to Reply-100
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).toContain("Esc threads of #alpha");
      await keys(tui, "g");
      expect(tui.lastFrame()).toContain("ThreadRoot-60");
      expect(tui.lastFrame()).toContain("ThreadReply-001");
      await keys(tui, "G");
      expect(tui.lastFrame()).toContain("ThreadReply-100");

      // Second Esc goes one step back: the team's threads, still reading, with the thread just left lit and the
      // list where it was; `r` returns to TYPING
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).toContain("▸ StreamMsg-60");
      expect(tui.lastFrame()).not.toContain("ThreadReply-100");
      await keys(tui, "r");
      expect(tui.lastFrame()).toContain("TYPING");

      // (c) An agent's view (`AgentSessionPane`): Esc, Esc to the list, Down to ella under #alpha, Enter;
      // then Esc -> reading -> g / G scroll its transcript
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toContain("LIST");
      await keys(tui, DOWN, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("WatchTurn-60");
      expect(tui.lastFrame()).not.toContain("WatchTurn-01");
      await keys(tui, ESC, "g");
      await tui.settle();
      expect(tui.lastFrame()).toContain("WatchTurn-01");
      expect(tui.lastFrame()).not.toContain("WatchTurn-60");
      await keys(tui, "G");
      expect(tui.lastFrame()).toContain("WatchTurn-60");
      await keys(tui, PGDN);
    } finally {
      tui.unmount();
    }
  });

  it("supports the mode pill (TYPING/READING/LIST) and Esc/←/→/r navigation without breaking multiline drafts; Tab and Esc-in-the-list move nothing", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { teamId: "t2", boardProfile: "beta-neon" });
    const snap = makeSnapshot({
      teams: [
        { id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" },
        { id: "t2", name: "beta", boardChannel: "hq/beta", createdAt: "2026-12-06T10:01:00Z" },
      ],
      sessions: [ella, neon],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "team:t1" },
    });
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [
        {
          id: "th_a1",
          channel: "hq/alpha",
          title: "Alpha hello",
          rootText: "Alpha hello",
          preview: "Alpha hello",
          authorLabel: "ella",
          isHuman: false,
          labels: {},
          replyCount: 0,
          createdAt: "2026-12-06T10:05:00Z",
          updatedAt: "2026-12-06T10:05:00Z",
        },
        {
          id: "th_b1",
          channel: "hq/beta",
          title: "Beta hello",
          rootText: "Beta hello",
          preview: "Beta hello",
          authorLabel: "neon",
          isHuman: false,
          labels: {},
          replyCount: 0,
          createdAt: "2026-12-06T10:06:00Z",
          updatedAt: "2026-12-06T10:06:00Z",
        },
        // A second thread in each team, so each team opens on its list of threads (a single thread would open directly)
        ...(["alpha", "beta"] as const).map((team) => ({
          id: `th_${team}_2`,
          channel: `hq/${team}`,
          title: `${team} second thread`,
          rootText: `${team} second thread`,
          preview: `${team} second thread`,
          authorLabel: team === "alpha" ? "ella" : "neon",
          isHuman: false,
          labels: {},
          replyCount: 0,
          createdAt: "2026-12-06T09:00:00Z",
          updatedAt: "2026-12-06T09:00:00Z",
        })),
      ],
    });

    const LEFT = "\x1b[D";
    const RIGHT = "\x1b[C";
    const UP = "\x1b[A";
    const CTRL_J = "\x0a";

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // Starts in TYPING mode on #alpha
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("Alpha hello");

      // Multiline draft: Ctrl+J inserts newline; Up arrow moves the cursor inside the draft (stays TYPING, and the
      // lit thread does not move while the cursor still can)
      await keys(tui, "l", "1", CTRL_J, "l", "2", UP);
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("l1");
      expect(tui.lastFrame()).toContain("l2");
      expect(tui.lastFrame()).toContain("▸ Alpha hello");

      // Tab completes only: with nothing to complete it moves nowhere and types nothing
      const beforeTab = tui.lastFrame();
      await keys(tui, TAB, "\x1b[Z");
      expect(tui.lastFrame()).toBe(beforeTab);

      // Esc stops typing (READING) while preserving the multiline draft!
      await keys(tui, ESC);
      expect(tui.lastFrame()).toContain("READING");
      expect(tui.lastFrame()).not.toContain("TYPING");
      expect(tui.lastFrame()).toContain("l1");
      expect(tui.lastFrame()).toContain("l2");

      // ← from reading is one step back: the list (LIST mode), cursor on the active #alpha
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("LIST");
      expect(tui.lastFrame()).toContain("▸ #alpha");
      // The list is where Esc ends: pressing it again changes nothing
      const inList = tui.lastFrame();
      await keys(tui, ESC, ESC);
      expect(tui.lastFrame()).toBe(inList);

      // List order: Activity, hq2 assistant, #alpha, ella, #beta, neon, Settings — Down twice reaches #beta, → opens it
      await keys(tui, DOWN, DOWN, RIGHT);
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("Beta hello");
      expect(tui.lastFrame()).toContain("New thread in #beta");

      // ← on the empty box is one step back, straight to the list; `r` returns to TYPING where we were
      await keys(tui, LEFT);
      expect(tui.lastFrame()).toContain("LIST");
      await keys(tui, "r");
      expect(tui.lastFrame()).toContain("TYPING");
      expect(tui.lastFrame()).toContain("New thread in #beta");

      // Back in #alpha (list, Up twice, Enter) the multiline draft is still in its box
      await keys(tui, LEFT, UP, UP, "\r");
      expect(tui.lastFrame()).toContain("New thread in #alpha");
      expect(tui.lastFrame()).toContain("l1");
      expect(tui.lastFrame()).toContain("l2");
    } finally {
      tui.unmount();
    }
  });

  it("isolates failed-send draft recovery strictly to its original team (never overwrites #beta after switching away from #alpha)", async () => {
    const ella = makeAgent("s_ella", "ella", { teamId: "t1", boardProfile: "alpha-ella" });
    const neon = makeAgent("s_neon", "neon", { teamId: "t2", boardProfile: "beta-neon" });
    const snap = makeSnapshot({
      teams: [
        { id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" },
        { id: "t2", name: "beta", boardChannel: "hq/beta", createdAt: "2026-12-06T10:01:00Z" },
      ],
      sessions: [ella, neon],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "team:t1" },
    });

    let rejectAlpha!: (err: Error) => void;
    const alphaPending = new Promise<null>((_resolve, reject) => {
      rejectAlpha = reject;
    });
    const postBoardMessage = vi.fn(async (channel: string, text: string) => {
      if (channel === "hq/alpha") return alphaPending;
      return {
        id: "beta-ack-1",
        channel,
        text,
        createdAt: "2026-12-06T10:05:00Z",
        by: { name: "you" },
      };
    });
    const { backend } = makeBackend(snap, { postBoardMessage });

    const LEFT = "\x1b[D";
    const RIGHT = "\x1b[C";
    const UP = "\x1b[A";

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // 1. Send "alpha draft" in #alpha (held in flight)
      tui.stdin.write("alpha draft\r");
      await tui.settle();
      expect(postBoardMessage).toHaveBeenCalledWith("hq/alpha", "alpha draft");

      // 2. Switch to #beta while #alpha's send is still in flight, and type "beta draft" (the list's cursor starts on
      //    #alpha; ella's row sits between the two teams)
      await keys(tui, LEFT, DOWN, DOWN, RIGHT);
      expect(tui.lastFrame()).toContain("New thread in #beta");
      tui.stdin.write("beta draft");
      await tui.settle();
      expect(tui.lastFrame()).toContain("beta draft");

      // 3. Let #alpha's send FAIL -> #beta's composer MUST stay "beta draft", NOT "alpha draft"!
      rejectAlpha(new Error("alpha network timeout"));
      await tui.settle();
      const betaFrame = tui.lastFrame();
      expect(betaFrame).toContain("New thread in #beta");
      expect(betaFrame).toContain("beta draft");
      expect(betaFrame).not.toContain("alpha draft");

      // 4. Pressing Enter in #beta MUST deliver "beta draft" to hq/beta (never "alpha draft"!)
      await keys(tui, "\r");
      await tui.settle();
      expect(postBoardMessage).toHaveBeenLastCalledWith("hq/beta", "beta draft");

      // 5. Switching back to #alpha MUST recover "alpha draft" cleanly in #alpha's composer!
      await keys(tui, LEFT, UP, UP, RIGHT);
      await tui.settle();
      expect(tui.lastFrame()).toContain("New thread in #alpha");
      expect(tui.lastFrame()).toContain("alpha draft");
    } finally {
      tui.unmount();
    }
  });

  it("scrolls Activity at 80x24 via PgDn/End and keeps below-the-fold Down selection visible before Enter (astra 734)", async () => {
    const waitingAgents = Array.from({ length: 20 }, (_, i) => {
      const n = String(i + 1).padStart(2, "0");
      return makeAgent(`s_act_${n}`, `actagent${n}`, {
        teamId: "t1",
        boardProfile: `alpha-actagent${n}`,
        status: "waiting_for_input",
        pendingInteraction: {
          id: `perm_act_${n}`,
          kind: "permission",
          toolName: "Bash",
          title: `Approve task ${n}`,
          detail: `run step ${n}`,
          options: [
            { id: "allow", label: "Allow once", decision: "allow" },
            { id: "deny", label: "Deny", decision: "deny" },
          ],
          requestedAt: new Date(Date.UTC(2026, 11, 6, 12, i, 0)).toISOString(),
        },
      });
    });

    const snap = makeSnapshot({
      teams: [{ id: "t1", name: "alpha", boardChannel: "hq/alpha", createdAt: "2026-12-06T10:00:00Z" }],
      sessions: waitingAgents,
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "team:t1" },
    });
    const { backend } = makeBackend(snap);
    const PGDN = "\x1b[6~";
    const END = "\x1b[F";
    const HOME = "\x1b[H";

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snap} backend={backend} cwd="/repo" />,
      { columns: 80, rows: 24 },
    );
    try {
      await tui.settle();
      // Open Activity directly via /activity
      tui.stdin.write("/activity\r");
      await tui.settle();
      const topFrame = tui.lastFrame();
      // Newest first: actagent20 is at top, actagent01 is below the fold!
      expect(topFrame).toContain("actagent20");
      expect(topFrame).not.toContain("actagent01");

      // PgDn moves the Activity viewport AND moves selection onto a visible item on that page (astra 751/754)!
      await keys(tui, PGDN);
      const pagedFrame = tui.lastFrame();
      expect(pagedFrame).not.toContain("actagent20");
      const visibleOnPage = pagedFrame
        .split("\n")
        .map((line) => line.match(/actagent\d+/)?.[0])
        .filter((x): x is string => Boolean(x));
      expect(visibleOnPage.length).toBeGreaterThan(0);

      await keys(tui, "\r");
      await tui.settle();
      const pagedDialog = tui.lastFrame();
      const openedAgent = pagedDialog
        .split("\n")
        .find((line) => line.includes("asks permission"))
        ?.match(/actagent\d+/)?.[0];
      expect(openedAgent).toBeDefined();
      expect(visibleOnPage).toContain(openedAgent!);
      expect(openedAgent).not.toBe("actagent20");

      // Dismiss dialog, then End jumps to bottom (actagent01) and Home returns to top (actagent20)
      await keys(tui, ESC, END);
      expect(tui.lastFrame()).toContain("actagent01");
      await keys(tui, HOME);
      expect(tui.lastFrame()).toContain("actagent20");

      // 12 Down presses bring the 13th item (actagent08) into view before Enter opens its dialog!
      for (let i = 0; i < 12; i++) {
        tui.stdin.write(DOWN);
      }
      await tui.settle();
      expect(tui.lastFrame()).toContain("actagent08");
      await keys(tui, "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("actagent08 asks permission");
      expect(tui.lastFrame()).toContain("run step 08");
    } finally {
      tui.unmount();
    }
  });

  it("pins the mounted history start while reading scrolled-up history so arriving replies never shift the viewport (astra 748)", async () => {
    const scroll = createRef<ScrollBoxRenderable | null>();
    const makeReply = (i: number): BoardMessage => ({
      id: `row-${i}`,
      channel: "hq/test",
      by: { name: "Test" },
      createdAt: new Date(1800000000000 + i * 1000).toISOString(),
      text: `REFERENCE ${String(i).padStart(4, "0")} — read me`,
    });
    let addReplies = (_n: number) => {};
    function Fixture() {
      const [count, setCount] = useState(120);
      addReplies = (n) => setCount((c) => c + n);
      return (
        <ThreadDrawer
          width={80}
          height={24}
          channelTitle="Topic"
          thread={{
            root: makeReply(0),
            replies: Array.from({ length: count }, (_, i) => makeReply(i + 1)),
          }}
          guests={[]}
          narrowMode
          focusedRegion="panel"
          scrollboxRef={scroll}
          draftKey="thread-anchor"
          draftsRef={{ current: {} }}
          resolveAudience={() => ({
            label: "thread",
            compactLabel: "thread",
            guestInvites: [],
            tone: "default",
          })}
          onSubmitDraft={() => {}}
          onFocusComposer={() => {}}
          onRemoveGuest={() => {}}
          onClose={() => {}}
        />
      );
    }

    const tui = await renderTui(<Fixture />, { columns: 80, rows: 24 });
    const visibleRefs = () =>
      tui
        .lastFrame()
        .split("\n")
        .filter((row) => row.includes("REFERENCE"))
        .map((row) => row.replace(/[█▀▄▌▐┃│\s]+$/, "").trim());
    try {
      const sb = scroll.current!;
      // Scroll up to mid-history and record the exact visible passage and scrollTop
      sb.scrollTo({ x: 0, y: Math.floor(sb.scrollHeight / 2) });
      await tui.settle();
      const before = visibleRefs();
      const topBefore = sb.scrollTop;
      expect(before.length).toBeGreaterThan(0);

      // +1 arriving reply: visible passage & scrollTop stay identical
      addReplies(1);
      await tui.settle();
      expect(visibleRefs()).toEqual(before);
      expect(sb.scrollTop).toBe(topBefore);

      // +10 more arriving replies: visible passage & scrollTop STILL identical!
      addReplies(10);
      await tui.settle();
      expect(visibleRefs()).toEqual(before);
      expect(sb.scrollTop).toBe(topBefore);

      // Return to bottom: sticky follow resumes and shows new arrivals cleanly
      sb.scrollTo(Infinity);
      await tui.settle();
      addReplies(1);
      await tui.settle();
      expect(tui.lastFrame()).toContain("REFERENCE 0132");
    } finally {
      tui.unmount();
    }
  });

  it("jumps to message 1 in one g press, syncs the list's cursor to the active conversation, and never clips the thread header at 120 cols (fable 756)", async () => {
    const t1 = {
      id: "team-alpha",
      name: "alpha",
      mode: "jam",
      boardChannel: "hq/alpha",
      cwd: "/repo/alpha",
      memberIds: ["s1"],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const t2 = {
      id: "team-beta",
      name: "beta",
      mode: "jam",
      boardChannel: "hq/beta",
      cwd: "/repo/beta",
      memberIds: ["s2"],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const grp = {
      id: "grp-improve",
      name: "improve-copy",
      boardChannel: "hq/improve-copy",
      memberSessionIds: [],
      memberTeamIds: [],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const s1 = makeAgent("s1", "Fable", { teamId: t1.id });
    const s2 = makeAgent("s2", "Astra", { teamId: t2.id });
    const snap = makeSnapshot({
      teams: [t1, t2],
      sessions: [s1, s2],
    });
    snap.workspace!.groups = [grp];
    snap.workspace!.lastConversationId = "group:grp-improve";

    const rootPost: BoardMessage = {
      id: "root-improve",
      channel: "hq/improve-copy",
      by: { name: "hq2-assistant" },
      createdAt: "2026-12-04T10:00:00Z",
      text: "Kickoff — hq2 Visual Assessment",
    };
    const threadReplies: BoardMessage[] = Array.from({ length: 220 }, (_, i) => ({
      id: `rep-${i + 1}`,
      channel: "hq/improve-copy",
      by: { name: "meir" },
      createdAt: new Date(1800000000000 + i * 1000).toISOString(),
      text: `THREAD_REPLY_${String(i + 1).padStart(4, "0")}`,
    }));

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [
        {
          id: rootPost.id,
          channel: "hq/improve-copy",
          title: rootPost.text,
          author: "hq2-assistant",
          authorLabel: "hq2-assistant",
          isHuman: false,
          labels: {},
          createdAt: rootPost.createdAt,
          updatedAt: threadReplies[threadReplies.length - 1]!.createdAt,
          preview: rootPost.text,
          rootText: rootPost.text,
          replyCount: threadReplies.length,
        },
      ],
      readBoardThread: async () => ({
        root: rootPost,
        replies: threadReplies,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 38 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // 1. The group's only thread (220 replies) opens directly and fills the right side at 120x38. Its header
      //    names the conversation, the thread and the number of replies, and nothing in it is clipped (the header
      //    doors of the old stream are gone; this is the rule that replaced "never clip /panes").
      const threadFrame = tui.lastFrame();
      const topLine = threadFrame.split("\n")[0] ?? "";
      expect(threadFrame).toContain("THREAD_REPLY_0220");
      expect(topLine).toContain("improve-copy  /  Kickoff — hq2 Visual Assessment");
      expect(topLine.trimEnd().endsWith("220 replies")).toBe(true);
      expect(topLine).not.toContain("…");
      expect(threadFrame).toContain("Reply in this thread · improve-copy");

      // 2. Single 'g' press in the thread's reading mode lands directly on reply #1 (not 4+ presses!)
      await keys(tui, ESC, "g");
      await tui.settle();
      const afterSingleG = tui.lastFrame();
      expect(afterSingleG).toContain("THREAD_REPLY_0001");

      // 3. q leaves the thread for the group's list of threads (the thread stays lit), ← goes on to the list: its
      //    cursor starts on the active conversation (improve-copy), NOT on Activity — so Up twice (past Astra, the
      //    agent under #beta) reaches the neighbouring team `beta`!
      await keys(tui, "q");
      await tui.settle();
      expect(tui.lastFrame()).toContain("▸ Kickoff — hq2 Visual Assessment");
      await keys(tui, "\x1b[D");
      await tui.settle();
      expect(tui.lastFrame()).toContain("▸ improve-copy");
      await keys(tui, "\x1b[A");
      expect(tui.lastFrame()).toMatch(/▸\s+Astra\s+idle/);
      await keys(tui, "\x1b[A", "\r");
      await tui.settle();
      const switchedHeader = tui.lastFrame().split("\n")[0] ?? "";
      expect(switchedHeader).toContain("#beta");
    } finally {
      tui.unmount();
    }
  });

  it("derives thread guests from invitations (not uninvited posters), shows accurate Esc p/p hints, and keeps 80-col preview header unclipped (fable 756 #5, astra 761/762)", async () => {
    const grp = {
      id: "grp-guests",
      name: "improve-copy",
      boardChannel: "hq/improve-copy",
      memberSessionIds: [],
      memberTeamIds: [],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const invitedSessions = ["guest1", "guest2", "guest3", "guest4", "guest5", "guest6", "guest7"].map(
      (name, i) => makeAgent(`sg-${i}`, name, { boardProfile: name }),
    );
    const uninvited = makeAgent("sg-uninv", "uninvited-outsider", {
      boardProfile: "uninvited-outsider",
    });
    const snap = makeSnapshot({ sessions: [...invitedSessions, uninvited], previewMode: true });
    snap.workspace!.groups = [grp];
    snap.workspace!.lastConversationId = "group:grp-guests";

    const rootPost: BoardMessage = {
      id: "root-guests",
      channel: "hq/improve-copy",
      by: { name: "Human" },
      createdAt: "2026-12-04T10:00:00Z",
      text: "@hq2/guest1 @hq2/guest2 @hq2/guest3 @hq2/guest4 @hq2/guest5 @hq2/guest6 @hq2/guest7 please review",
    };
    const replies: BoardMessage[] = [
      {
        id: "rep-uninv",
        channel: "hq/improve-copy",
        by: { name: "uninvited-outsider", profile: "uninvited-outsider" },
        createdAt: "2026-12-04T10:01:00Z",
        text: "Prior outside post without invitation",
      },
    ];

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [
        {
          id: rootPost.id,
          channel: "hq/improve-copy",
          title: rootPost.text,
          author: "Human",
          authorLabel: "Human",
          isHuman: true,
          labels: {},
          createdAt: rootPost.createdAt,
          updatedAt: replies[0]!.createdAt,
          preview: rootPost.text,
          rootText: rootPost.text,
          replyCount: replies.length,
        },
      ],
      readBoardThread: async () => ({
        root: rootPost,
        replies,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 80, rows: 24 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The group's only thread opens directly and is the whole screen at 80 columns. Its header still says
      // PREVIEW (the list that carries the badge is not on screen), whole and apart from its neighbours, and
      // keeps the way back and the reply count (astra 761)
      const narrowHeader = tui.lastFrame().split("\n")[0] ?? "";
      expect(narrowHeader).toContain("‹ improve-copy  /  ");
      expect(narrowHeader).toMatch(/\s{2}PREVIEW\s{2,}/);
      expect(narrowHeader.trimEnd().endsWith("  1 reply")).toBe(true);

      // The thread is in TYPING mode; invited guests appear before their first reply,
      // uninvited poster is excluded, and the hint says in words that Esc comes first (not a bare "p shows the guests")
      expect(tui.lastFrame()).toContain("TYPING");
      const collapsedTyping = tui.lastFrame();
      expect(collapsedTyping).toContain("7 guests:");
      expect(collapsedTyping).toContain("Esc, then p shows the guests");
      expect(collapsedTyping).not.toContain("· guest, no team");

      // Drop to Thread READER -> hint switches to "p shows the guests"; pressing 'p' expands invited guests (excluding uninvited)
      await keys(tui, ESC);
      await tui.settle();
      expect(tui.lastFrame()).toContain("p shows the guests");
      expect(tui.lastFrame()).not.toContain("Esc, then p");
      await keys(tui, "p");
      await tui.settle();
      const expanded = tui.lastFrame();
      expect(expanded).toContain("p hides them");
      expect(expanded).toContain("guest1 · guest, no team · local");
      expect(expanded).toContain("Remove");
      expect(expanded).not.toContain("uninvited-outsider · guest");

      // Press 'p' again to collapse back to 1 compact row
      await keys(tui, "p");
      await tui.settle();
      const recollapsed = tui.lastFrame();
      expect(recollapsed).toContain("p shows the guests");
      expect(recollapsed).not.toContain("· guest, no team");
    } finally {
      tui.unmount();
    }
  });

  it("supports Commit (a) full less READER counts, 50%, 20G, 3f, bare %, F follow, o zoom, generated help, and position indicator across 751 replies (fable 767/773, astra 768/770/772)", async () => {
    const team = {
      id: "team-less",
      name: "less-team",
      mode: "jam",
      boardChannel: "hq/less-team",
      cwd: "/repo/less-team",
      memberIds: ["s-less"],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const agent = makeAgent("s-less", "Fable", { teamId: team.id, boardProfile: "less-fable" });
    const snap = makeSnapshot({ teams: [team], sessions: [agent] });
    snap.workspace!.lastConversationId = "team:team-less";

    const rootPost: BoardMessage = {
      id: "root-751",
      channel: team.boardChannel,
      by: { name: "Human" },
      createdAt: "2026-12-04T10:00:00Z",
      text: "Kickoff 751-reply thread",
    };
    const replies: BoardMessage[] = Array.from({ length: 751 }, (_, i) => ({
      id: `r751-${i + 1}`,
      channel: team.boardChannel,
      by: { name: "Fable", profile: "less-fable" },
      createdAt: new Date(1800000000000 + i * 1000).toISOString(),
      // Include a giant early wrapped paragraph + CJK + bold table in reply #5 (astra 776/780)
      text:
        i === 4
          ? `${"Long early paragraph with wide CJK 中文测试内容 ".repeat(60)}\n\n| Col | Val |\n|---|---|\n| **alpha** | beta |`
          : `Reply ${String(i + 1).padStart(3, "0")}: **bold detail** for testing wrapped lines and counts.`,
    }));

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [
        {
          id: rootPost.id,
          channel: team.boardChannel,
          title: rootPost.text,
          author: "Human",
          authorLabel: "Human",
          isHuman: true,
          labels: {},
          createdAt: rootPost.createdAt,
          updatedAt: replies[replies.length - 1]!.createdAt,
          preview: rootPost.text,
          rootText: rootPost.text,
          replyCount: replies.length,
        },
      ],
      readBoardThread: async () => ({
        root: rootPost,
        replies,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 38 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread (751 replies) is open; Esc stops typing and enters its reading mode
      expect(tui.lastFrame()).toContain("#less-team  /  Kickoff 751-reply thread");
      await keys(tui, ESC);
      await tui.settle();

      const extractLine = (frame: string): number | null => {
        const m = frame.match(/(?:~?line |~?L)(\d+)\/(\d+)\s+\((\d+)%\)/);
        return m ? Number(m[1]) : null;
      };
      const extractPct = (frame: string): number | null => {
        const m = frame.match(/(?:~?line |~?L)(\d+)\/(\d+)\s+\((\d+)%\)/);
        return m ? Number(m[3]) : null;
      };

      const readerStart = tui.lastFrame();
      expect(readerStart).toContain("READING");
      // Five hints, no more: move, find, write, where Esc leads, and the key that lists the rest
      expect(readerStart).toContain("READING  j/k scroll  / ? search  r/→ write  Esc threads of #less-team  h all keys");
      expect(readerStart).toContain("/751");
      // Initial 40-reply window marks line numbers with `~` until natively expanded (fable 781)
      expect(readerStart).toMatch(/~(?:line |L)\d+\/\d+/);
      expect(extractPct(readerStart)).toBe(100);

      // 50% from initial 40-reply window mounts natively (drops `~`) and lands on the EXACT same line as a pre-expanded 50% (astra 780)
      await keys(tui, "5", "0", "%");
      await tui.settle();
      const at50 = tui.lastFrame();
      expect(at50).not.toMatch(/~(?:line |L)\d+\/\d+/);
      const line50 = extractLine(at50);
      const pct50 = extractPct(at50);
      expect(pct50).toBe(50);
      expect(line50).not.toBeNull();
      // Jump to top then 50% again (fully expanded reference) -> MUST land on the exact same native line!
      await keys(tui, "g", "5", "0", "%");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(line50);

      // 20G lands on exact displayed line 20
      await keys(tui, "2", "0", "G");
      await tui.settle();
      const at20 = tui.lastFrame();
      expect(extractLine(at20)).toBe(20);

      // 3f moves 3 lines (20 -> 23), 10j moves 10 lines (23 -> 33), 5k moves 5 lines up (33 -> 28)
      await keys(tui, "3", "f");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(23);
      await keys(tui, "1", "0", "j");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(33);
      await keys(tui, "5", "k");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(28);

      // Bare % jumps to top (line 1, 0%)
      await keys(tui, "%");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(1);
      expect(extractPct(tui.lastFrame())).toBe(0);

      // Explicit F follow locks to bottom (100%); Esc stops follow while keeping READER open!
      await keys(tui, "F");
      await tui.settle();
      const followingFrame = tui.lastFrame();
      expect(followingFrame).toContain("FOLLOW");
      expect(extractPct(followingFrame)).toBe(100);
      await keys(tui, ESC);
      await tui.settle();
      const stoppedFollow = tui.lastFrame();
      expect(stoppedFollow).toContain("Follow mode stopped");
      expect(stoppedFollow).toContain("#less-team  /  Kickoff 751-reply thread");
      expect(stoppedFollow).toContain("READING");

      // Re-enter F follow and wheel UP inside ThreadDrawer -> cancels follow while staying scrolled up (astra 782)!
      await keys(tui, "F");
      await tui.settle();
      const followAtBottom = tui.lastFrame();
      expect(followAtBottom).toContain("FOLLOW");
      const bottomLine = extractLine(followAtBottom)!;
      // SGR mouse wheel-up (button 64) at col 90, row 15 (inside the thread on 120x38)
      await keys(tui, "\x1b[<64;90;15M", "\x1b[<64;90;15M", "\x1b[<64;90;15M");
      await tui.settle();
      expect(tui.lastFrame()).toContain("Follow mode stopped");
      expect(extractLine(tui.lastFrame())!).toBeLessThan(bottomLine);

      // Re-enter F follow and stop via q -> still keeps ThreadDrawer READER open!
      await keys(tui, "F", "q");
      await tui.settle();
      expect(tui.lastFrame()).toContain("Follow mode stopped");
      expect(tui.lastFrame()).toContain("#less-team  /  Kickoff 751-reply thread");
      expect(tui.lastFrame()).toContain("READING");

      // `o` zooms the thread to the full terminal width (the list is hidden), `o` brings the list back
      expect(tui.lastFrame()).toContain("TEAMS");
      await keys(tui, "o");
      await tui.settle();
      const zoomed = tui.lastFrame();
      expect(zoomed).toContain("ZOOM");
      expect(zoomed).not.toContain("TEAMS");
      expect(zoomed.split("\n")[0]!.startsWith("  #less-team  /  Kickoff")).toBe(true);
      await keys(tui, "o");
      await tui.settle();
      expect(tui.lastFrame()).toContain("TEAMS");
      expect(tui.lastFrame()).not.toContain("ZOOM");

      // `h` opens Help modal generated from READER_COMMANDS with wrapped descriptions (zero ellipsis clipping, fable 781)
      await keys(tui, "h");
      await tui.settle();
      const helpFrame = tui.lastFrame();
      expect(helpFrame).toContain("hq2 shortcuts");
      expect(helpFrame).toContain("N% / %");
      expect(helpFrame).toContain("while staying in READER");
      await keys(tui, "h");
      await tui.settle();

      // Returning to TYPING (`r`): digits and `/` type normally into the draft (zero hijack!)
      await keys(tui, "r");
      tui.stdin.write("10j 50% /test");
      await tui.settle();
      expect(tui.lastFrame()).toContain("10j 50% /test");
    } finally {
      tui.unmount();
    }
  });

  it("supports Commit (b) whole-history native /pat, ?pat, n/N with counts & wrap, Alt+u highlight toggle, rich Markdown/code/table matches, and two hits 60 lines apart (fable 773/785, astra 768/770/772)", async () => {
    const team = {
      id: "team-search",
      name: "search-team",
      mode: "jam",
      boardChannel: "hq/search-team",
      cwd: "/repo/search-team",
      memberIds: ["s-srch"],
      createdAt: "2026-12-06T10:00:00Z",
    };
    const agent = makeAgent("s-srch", "Astra", { teamId: team.id, boardProfile: "search-astra" });
    const snap = makeSnapshot({ teams: [team], sessions: [agent] });
    snap.workspace!.lastConversationId = "team:team-search";

    const fillerLines = Array.from({ length: 62 }, (_, idx) => `filler line ${idx + 1}`).join("\n");
    const richOldReply = [
      "First **alpha** bravo across bold boundary.",
      "See [targetlink](https://hidden-url.example/secret) and `inline_token`.",
      "",
      "| Col | Val |",
      "|---|---|",
      "| **tablehit** | row1 |",
      "",
      "```ts",
      "const codehit = 42;",
      "```",
      "",
      "twopart_needle top occurrence",
      fillerLines,
      "twopart_needle bottom occurrence sixty lines later",
      "Literal [unclosed bracket test",
    ].join("\n");

    const rootPost: BoardMessage = {
      id: "root-srch",
      channel: team.boardChannel,
      by: { name: "Human" },
      createdAt: "2026-12-04T10:00:00Z",
      text: "Kickoff search thread",
    };
    const replies: BoardMessage[] = Array.from({ length: 220 }, (_, i) => ({
      id: `rs-${i + 1}`,
      channel: team.boardChannel,
      by: { name: "Astra", profile: "search-astra" },
      createdAt: new Date(1800000000000 + i * 1000).toISOString(),
      text: i === 4 ? richOldReply : `Routine reply ${String(i + 1).padStart(3, "0")} without special tokens.`,
    }));

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [
        {
          id: rootPost.id,
          channel: team.boardChannel,
          title: rootPost.text,
          author: "Human",
          authorLabel: "Human",
          isHuman: true,
          labels: {},
          createdAt: rootPost.createdAt,
          updatedAt: replies[replies.length - 1]!.createdAt,
          preview: rootPost.text,
          rootText: rootPost.text,
          replyCount: replies.length,
        },
      ],
      readBoardThread: async () => ({
        root: rootPost,
        replies,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 34 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread is open; Esc enters its reading mode (initially only the last 40 of 220 replies are mounted!)
      expect(tui.lastFrame()).toContain("#search-team  /  Kickoff search thread");
      await keys(tui, ESC);
      await tui.settle();
      expect(tui.lastFrame()).toContain("READING");

      const extractLine = (frame: string): number | null => {
        const m = frame.match(/(?:~?line |~?L)(\d+)\/(\d+)\s+\((\d+)%\)/);
        return m ? Number(m[1]) : null;
      };

      // 1. Search across bold/normal boundary in an INITIALLY UNMOUNTED old reply (#5)
      await keys(tui, "/", "a", "l", "p", "h", "a", " ", "b", "r", "a", "v", "o", "\r");
      await tui.settle();
      const boldHit = tui.lastFrame();
      expect(boldHit).toContain("match 1/1");
      expect(boldHit).toContain("alpha bravo");
      expect(boldHit).toContain("▸");

      // 2. Concealed Markdown syntax (`**alpha**` asterisks) is NOT matched (single native rendered-text basis!),
      // while the rendered link text (`targetlink`) IS matched
      await keys(tui, "/", "\\", "*", "\\", "*", "a", "l", "p", "h", "a", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("Pattern not found");

      await keys(tui, "/", "t", "a", "r", "g", "e", "t", "l", "i", "n", "k", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");
      expect(tui.lastFrame()).toContain("targetlink");

      // 3. Inline code, bold table cell, and fenced code block all match natively
      await keys(tui, "/", "i", "n", "l", "i", "n", "e", "_", "t", "o", "k", "e", "n", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");

      await keys(tui, "/", "t", "a", "b", "l", "e", "h", "i", "t", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");
      expect(tui.lastFrame()).toContain("tablehit");

      await keys(tui, "/", "c", "o", "d", "e", "h", "i", "t", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");
      expect(tui.lastFrame()).toContain("codehit");

      // 4. Two hits 60+ lines apart inside ONE old reply: /twopart_needle -> hit 1 -> n -> hit 2 (60+ lines down!) -> n wraps -> N reverses
      await keys(tui, "g"); // start from top
      await tui.settle();
      await keys(tui, "/", "t", "w", "o", "p", "a", "r", "t", "_", "n", "e", "e", "d", "l", "e", "\r");
      await tui.settle();
      const hit1Frame = tui.lastFrame();
      expect(hit1Frame).toContain("match 1/2");
      expect(hit1Frame).toContain("top occurrence");
      const hit1Line = extractLine(hit1Frame)!;

      await keys(tui, "n");
      await tui.settle();
      const hit2Frame = tui.lastFrame();
      expect(hit2Frame).toContain("match 2/2");
      expect(hit2Frame).toContain("sixty lines later");
      const hit2Line = extractLine(hit2Frame)!;
      expect(hit2Line - hit1Line).toBeGreaterThanOrEqual(60);

      // Wrap forward (`n`) -> match 1/2 (wrapped), reverse (`N`) -> match 2/2 (wrapped) keeping original `/` direction (fable 792)
      await keys(tui, "n");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/2 (wrapped)");
      await keys(tui, "N");
      await tui.settle();
      const afterReverseN = tui.lastFrame();
      expect(afterReverseN).toContain("match 2/2 (wrapped)");
      expect(afterReverseN).toContain("/twop");
      expect(afterReverseN).not.toContain("?twop");
      await keys(tui, "2", "n");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 2/2");

      // 5. Alt+u toggles highlight off & back on while retaining BOTH pattern AND `▸` active match marker (astra 791 #2)
      await keys(tui, "\x1bu");
      await tui.settle();
      const clearedHl = tui.lastFrame();
      expect(clearedHl).toContain("Search highlight cleared");
      expect(clearedHl.split("\n").some((l) => l.includes("▸ twopart_needle"))).toBe(false);
      await keys(tui, "\x1bu");
      await tui.settle();
      const restoredHl = tui.lastFrame();
      expect(restoredHl).toContain("Search highlight restored");
      expect(restoredHl).toContain("▸");
      expect(restoredHl.split("\n").some((l) => l.includes("▸") && l.includes("twopart_needle"))).toBe(true);

      // 6. Bracketed paste at `/` prompt via native `<SingleLineInput>` (astra 791 #1)
      await keys(tui, "/");
      tui.stdin.write("\x1b[200~codehit\x1b[201~");
      await tui.settle();
      await keys(tui, "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");
      expect(tui.lastFrame()).toContain("codehit");

      // 7. Same-burst `"/zoom here\r"` NEVER runs `o` (zoom) or `r` (TYPING), and same-burst `"10j"` moves 10 lines (fable 792)
      tui.stdin.write("/zoom here\r");
      await tui.settle();
      const afterBurstSearch = tui.lastFrame();
      expect(afterBurstSearch).toContain("Pattern not found: zoom here");
      expect(afterBurstSearch).toContain("READING");
      expect(afterBurstSearch).not.toContain("TYPING");
      expect(afterBurstSearch).not.toContain("ZOOM");
      await keys(tui, "g");
      await tui.settle();
      const lineBeforeBurstJ = extractLine(tui.lastFrame())!;
      tui.stdin.write("10j");
      await tui.settle();
      expect(extractLine(tui.lastFrame())).toBe(lineBeforeBurstJ + 10);

      // 8. Resize 120->85 preserves active match anchor (`▸` stays on hit #2, and `n` advances to hit #3, astra 791 #3)
      await keys(tui, "g");
      await tui.settle();
      tui.stdin.write("/Routine reply\r");
      await tui.settle();
      await keys(tui, "n");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 2/219");
      expect(tui.lastFrame().split("\n").some((l) => l.includes("▸") && l.includes("Routine reply 002"))).toBe(true);
      await tui.resize(85, 34);
      await tui.settle();
      const afterResize = tui.lastFrame();
      expect(afterResize.split("\n").some((l) => l.includes("▸") && l.includes("Routine reply 002"))).toBe(true);
      await keys(tui, "n");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 3/219");
      expect(tui.lastFrame().split("\n").some((l) => l.includes("▸") && l.includes("Routine reply 003"))).toBe(true);
      await tui.resize(120, 34);
      await tui.settle();

      // 9. Invalid regex falls back safely to literal match (`/[unclosed`)
      await keys(tui, "/", "[", "u", "n", "c", "l", "o", "s", "e", "d", "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");
      expect(tui.lastFrame()).toContain("[unclosed");

      // 10. Backward search (`?`) from bottom finds latest matching reply first, then `n` goes backward!
      await keys(tui, "G");
      await tui.settle();
      await keys(tui, "?", "R", "o", "u", "t", "i", "n", "e", " ", "r", "e", "p", "l", "y", "\r");
      await tui.settle();
      const bwdFrame = tui.lastFrame();
      expect(bwdFrame).toContain("?Routine");
      expect(bwdFrame).toContain("match 219/219");
      expect(bwdFrame).toContain("▸");
      await keys(tui, "n");
      await tui.settle();
      expect(tui.lastFrame()).toContain("218/219");

      // 11. Return to TYPING (`r`): `/` and `?` type literally into draft!
      await keys(tui, "r");
      tui.stdin.write("/slash ?question");
      await tui.settle();
      expect(tui.lastFrame()).toContain("/slash ?question");
    } finally {
      tui.unmount();
    }
  });

  it("fetches older retained ProtocolSessionManager transcript turns on demand for Watching search & g, and keeps them across live refreshes (astra 793)", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "hq2-watching-proto-"));
    try {
      const streamsDir = join(tmpHome, "streams");
      mkdirSync(streamsDir, { recursive: true });
      const sessionId = "sess_proto_150";
      const rows = Array.from({ length: 150 }, (_, idx) => {
        const turnNum = idx + 1;
        return JSON.stringify({
          id: `t_${turnNum}`,
          kind: "assistant",
          text:
            turnNum === 9
              ? "UNIQUE_TURN_009_NEEDLE found in older protocol history"
              : `Protocol turn ${String(turnNum).padStart(3, "0")} standard output`,
          timestamp: new Date(1800000000000 + idx * 1000).toISOString(),
        });
      });
      writeFileSync(join(streamsDir, `${sessionId}.items.jsonl`), `${rows.join("\n")}\n`, "utf8");

      const manager = new ProtocolSessionManager(
        {
          buildCommand: async () => {
            throw new Error("not used in read-only transcript test");
          },
          onSessionIdDiscovered: () => {},
          onSessionPersisted: () => {},
          onStatusChange: () => {},
          onQueueChanged: () => {},
          onTurnCompleted: () => {},
        },
        { hq2Home: tmpHome },
      );

      const session = makeAgent(sessionId, "ProtoAgent", { runtimeMode: "protocol" });
      const snap = makeSnapshot({ sessions: [session] });
      snap.workspace!.lastConversationId = `standalone:${sessionId}`;

      const requestedLimits: number[] = [];
      const { backend } = makeBackend(snap, {
        getTranscript: async (_sid, maxItems) => {
          requestedLimits.push(maxItems ?? 120);
          return manager.getTranscript(session, maxItems);
        },
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      try {
        await tui.settle();
        // Open Watching view via /watch
        tui.stdin.write("/watch\r");
        await tui.settle();
        await keys(tui, ESC);
        await tui.settle();

        // Initial background fetch stays lean (80 items)
        expect(requestedLimits.some((n) => n === 80)).toBe(true);
        expect(tui.lastFrame()).toContain("/80");

        // Search for turn 9 (older than the 80-turn tail!) -> fetches 240 from real ProtocolSessionManager and lands on turn 9!
        tui.stdin.write("/UNIQUE_TURN_009_NEEDLE\r");
        await tui.settle();
        await tui.settle();
        const foundFrame = tui.lastFrame();
        expect(requestedLimits.some((n) => n >= 240)).toBe(true);
        expect(foundFrame).toContain("match 1/1");
        expect(foundFrame).toContain("UNIQUE_TURN_009_NEEDLE");
        expect(foundFrame).toContain("/150");
        expect(foundFrame).toContain("▸");

        // Append a new live item (151st) and let a subsequent live refresh fire -> MUST request 240 (NOT drop back to 80!)
        manager.appendNotice(sessionId, "Live notice 151 arrived");
        const countBeforeRefresh = requestedLimits.length;
        // Wait for the 1.2s background transcript refresh tick
        await new Promise((r) => setTimeout(r, 1350));
        await tui.settle();
        expect(requestedLimits.length).toBeGreaterThan(countBeforeRefresh);
        expect(requestedLimits[requestedLimits.length - 1]).toBe(240);
        expect(tui.lastFrame()).toContain("/151");
      } finally {
        tui.unmount();
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("preserves viewport passage on first whole-history search (forward, backward, miss) across Conversation, Thread, and Watching (astra 797 #1)", async () => {
    for (const surface of ["Conversation", "Thread", "Watching"] as const) {
      for (const query of ["/neveroccurs", "/orbit", "?orbit"] as const) {
        const team = {
          id: "t-origin",
          name: "atlas",
          boardChannel: "hq/atlas",
          createdAt: "2026-11-20T08:00:00Z",
        };
        const solo = makeAgent("solo-origin", "larkin");
        // A team no longer has a post stream: "Conversation" is the stream of a standalone agent's conversation
        // (the reader also serves the hq2 assistant), "Thread" is a team's thread, "Watching" the agent's own view.
        const inTeam = surface === "Thread";
        const snap = makeSnapshot({
          teams: inTeam ? [team] : [],
          sessions: inTeam ? [] : [solo],
        });
        snap.workspace!.lastConversationId = inTeam ? "team:t-origin" : "standalone:solo-origin";

        const posts = Array.from({ length: 110 }, (_, i) => ({
          id: `item${i}`,
          channel: "hq/atlas",
          by: { profile: "writer" },
          createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
          text: [5, 80, 106].includes(i)
            ? `ordinary message ${1000 + i} unique orbit`
            : `ordinary message ${1000 + i}`,
        }));
        const summaries = posts.map((p) => ({
          id: p.id,
          channel: p.channel,
          authorLabel: "writer",
          isHuman: false,
          title: p.id,
          preview: p.id,
          rootText: p.text,
          replyCount: 1,
          labels: {},
          createdAt: p.createdAt,
          updatedAt: p.createdAt,
        }));
        if (surface === "Conversation") {
          snap.workspace!.localConversations["standalone:solo-origin"] = {
            conversationId: "standalone:solo-origin",
            messages: posts.map((p) => ({ ...p, channel: "standalone:solo-origin", localOnly: true as const })),
            updatedAt: posts[posts.length - 1]!.createdAt,
          };
        }
        const { backend } = makeBackend(snap, {
          listBoardThreads: async () => (surface === "Thread" ? [summaries[summaries.length - 1]!] : []),
          readBoardThread: async (id) => ({
            root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
            replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
          }),
          getTranscript: async (_sid, maxItems) => ({
            sessionId: "solo-origin",
            items: posts
              .slice(-(maxItems ?? 120))
              .map((p) => ({ id: p.id, kind: "assistant" as const, text: p.text, timestamp: p.createdAt })),
            queuedMessages: [],
          }),
        });

        const tui = await renderTui(
          <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
          { columns: 120, rows: 32 },
        );
        try {
          await tui.settle();
          await tui.settle();
          if (surface === "Thread") {
            // The team's only thread is already open; Esc enters its reading mode
            expect(tui.lastFrame()).toContain("#atlas  /  Thread introduction");
            await keys(tui, ESC);
          } else if (surface === "Watching") {
            tui.stdin.write("/watch\r");
            await tui.settle();
            await keys(tui, ESC);
          } else {
            await keys(tui, ESC);
          }
          await tui.settle();

          // Scroll up into 95..102 while history is still windowed (items 0..69 unmounted)
          await keys(tui, "2", "5", "k");
          await tui.settle();
          const extractVisible = () =>
            tui
              .lastFrame()
              .split("\n")
              .map((l) => (surface === "Thread" ? (l.split("│").at(-1) ?? "") : l))
              .flatMap((l) => [...l.matchAll(/ordinary message (\d+)/g)].map((m) => Number(m[1]) - 1000));
          const before = extractVisible();
          expect(before.length).toBeGreaterThan(1);

          tui.stdin.write(`${query}\r`);
          await tui.settle();
          await tui.settle();
          const after = extractVisible();

          if (query === "/neveroccurs") {
            expect(tui.lastFrame()).toContain("Pattern not found: neveroccurs");
            expect(after).toEqual(before);
          } else {
            const matches = [5, 80, 106];
            const expected = query.startsWith("/")
              ? (matches.find((i) => i >= before[0]!) ?? 5)
              : ([...matches].reverse().find((i) => i <= before[before.length - 1]!) ?? 106);
            expect(
              tui
                .lastFrame()
                .split("\n")
                .some(
                  (l) =>
                    l.includes("▸") && l.includes(`ordinary message ${1000 + expected} unique orbit`),
                ),
            ).toBe(true);
          }
        } finally {
          tui.unmount();
        }
      }
    }
  });

  it("re-indexes newly streamed text appended onto an existing displayed line in Watching (astra 797 #2)", async () => {
    const solo = makeAgent("solo-stream", "larkin");
    const snap = makeSnapshot({ sessions: [solo] });
    snap.workspace!.lastConversationId = "standalone:solo-stream";

    const items = Array.from({ length: 30 }, (_, i) => ({
      id: `item${i}`,
      kind: "assistant" as const,
      text: `ordinary message ${1000 + i}`,
      timestamp: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
    }));
    const { backend } = makeBackend(snap, {
      getTranscript: async () => ({
        sessionId: "solo-stream",
        items: items.map((it) => ({ ...it })),
        queuedMessages: [],
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      tui.stdin.write("/watch\r");
      await tui.settle();
      await keys(tui, ESC);
      await tui.settle();

      // Search once to populate display index cache
      tui.stdin.write("/ordinary message 1029\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("match 1/1");

      // Stream freshneedle onto the existing line (same scrollHeight, width, and child count!)
      items[items.length - 1]!.text = "ordinary message 1029 now contains freshneedle";
      await new Promise((r) => setTimeout(r, 1320));
      await tui.settle();
      expect(tui.lastFrame()).toContain("now contains freshneedle");

      // Searching for freshneedle MUST find it instead of using stale cached index
      tui.stdin.write("/freshneedle\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("/freshneedle · match 1/1");
      expect(tui.lastFrame()).toContain("▸");
    } finally {
      tui.unmount();
    }
  });

  it("discards stale in-flight 80-item poll after Watching 240-item search and reports exact turn 9/150 position label (astra 799)", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "hq2-watching-race-"));
    try {
      const streamsDir = join(tmpHome, "streams");
      mkdirSync(streamsDir, { recursive: true });
      const sessionId = "sess_race_150";
      const lines = Array.from({ length: 120 }, (_, i) => `r${String(i).padStart(3, "0")} filler`);
      lines[12] = "r012 Prism FIRST_SENTINEL";
      const codeBlock = `\`\`\`text\n${lines.join("\n")}\n\`\`\``;
      const cjkParagraph = Array.from({ length: 2900 }, (_, i) => `wrap${String(i).padStart(4, "0")}界`).join(" ");
      const rows = Array.from({ length: 150 }, (_, idx) =>
        JSON.stringify({
          id: `item${idx}`,
          kind: "assistant",
          text: idx === 3 ? cjkParagraph : idx === 8 ? codeBlock : `ordinary message ${1000 + idx}`,
          timestamp: new Date(1800000000000 + idx * 1000).toISOString(),
        }),
      );
      writeFileSync(join(streamsDir, `${sessionId}.items.jsonl`), `${rows.join("\n")}\n`, "utf8");

      const manager = new ProtocolSessionManager(
        {
          buildCommand: async () => {
            throw new Error("not used");
          },
          onSessionIdDiscovered: () => {},
          onSessionPersisted: () => {},
          onStatusChange: () => {},
          onQueueChanged: () => {},
          onTurnCompleted: () => {},
        },
        { hq2Home: tmpHome },
      );

      const session = makeAgent(sessionId, "RaceAgent", { runtimeMode: "protocol" });
      const snap = makeSnapshot({ sessions: [session] });
      snap.workspace!.lastConversationId = `standalone:${sessionId}`;

      let holdNextShort = false;
      let markStarted: (() => void) | undefined;
      const shortStarted = new Promise<void>((res) => {
        markStarted = res;
      });
      let releaseShort: () => void = () => {};
      const shortGate = new Promise<void>((res) => {
        releaseShort = res;
      });

      const { backend } = makeBackend(snap, {
        getTranscript: async (_sid, maxItems) => {
          const result = manager.getTranscript(session, maxItems);
          if (holdNextShort && maxItems === 80) {
            holdNextShort = false;
            markStarted?.();
            await shortGate;
          }
          return result;
        },
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      try {
        await tui.settle();
        tui.stdin.write("/watch\r");
        await tui.settle();
        await keys(tui, ESC);
        await tui.settle();

        // Hold an ordinary 80-item background poll in flight
        holdNextShort = true;
        await shortStarted;

        // While the 80-item poll is in flight, search for turn 9 (triggers 240-item fetch)
        tui.stdin.write("/FIRST_SENTINEL\r");
        await tui.settle();
        await tui.settle();
        const foundFrame = tui.lastFrame();
        expect(foundFrame).toContain("r012 Prism FIRST_SENTINEL");
        expect(foundFrame).toContain("match 1/1");
        expect(foundFrame).toContain("▸");
        // Footer position label MUST read turn 9/150 (never stale turn 150/150!)
        expect(foundFrame).toContain("turn 9/150");

        // Now let the stale 80-item poll finish -> MUST be discarded!
        releaseShort();
        await tui.settle();
        await tui.settle();
        const afterRaceFrame = tui.lastFrame();
        expect(afterRaceFrame).toContain("r012 Prism FIRST_SENTINEL");
        expect(afterRaceFrame).toContain("turn 9/150");
        expect(afterRaceFrame).not.toContain("/80");
      } finally {
        releaseShort();
        tui.unmount();
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("supports Commit (c) whole-history &pat / &!pat line filter, search on top of filtered rows, live updates, resize, burst/paste, and empty-& restore across Conversation, Thread, and Watching (fable 767/773, astra 768/770/772)", async () => {
    for (const surface of ["Conversation", "Thread", "Watching"] as const) {
      const team = {
        id: "t-filt",
        name: "atlas",
        boardChannel: "hq/atlas",
        createdAt: "2026-11-20T08:00:00Z",
      };
      const solo = makeAgent("solo-filt", "larkin");
      // A team no longer has a post stream: "Conversation" is a standalone agent's conversation stream, "Thread" a
      // team's thread, "Watching" the agent's own view.
      const inTeam = surface === "Thread";
      const snap = makeSnapshot({
        teams: inTeam ? [team] : [],
        sessions: inTeam ? [] : [solo],
      });
      snap.workspace!.lastConversationId = inTeam ? "team:t-filt" : "standalone:solo-filt";

      const codeLines = Array.from({ length: 80 }, (_, i) => `r${String(i).padStart(3, "0")} filler`);
      codeLines[10] = "r010 Prism FIRST_SENTINEL";
      codeLines[55] = "r055 PRISM SECOND_SENTINEL";
      const codeBlock = `\`\`\`text\n${codeLines.join("\n")}\n\`\`\``;
      const posts = Array.from({ length: 110 }, (_, i) => ({
        id: `item${i}`,
        channel: "hq/atlas",
        by: { profile: "writer" },
        createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
        text:
          i === 6
            ? codeBlock
            : i === 85
              ? "PRISM THIRD_SENTINEL"
              : i === 104
                ? "A *quiet* **signal** returns with `invalid[`."
                : `ordinary message ${1000 + i}`,
      }));
      const summaries = posts.map((p) => ({
        id: p.id,
        channel: p.channel,
        authorLabel: "writer",
        isHuman: false,
        title: p.id,
        preview: p.id,
        rootText: p.text,
        replyCount: 1,
        labels: {},
        createdAt: p.createdAt,
        updatedAt: p.createdAt,
      }));
      const { backend } = makeBackend(snap, {
        listBoardThreads: async () => (surface === "Thread" ? [summaries[0]!] : []),
        getLocalMessages:
          surface === "Conversation"
            ? async () => posts.map((p) => ({ ...p, channel: "standalone:solo-filt", localOnly: true as const }))
            : undefined,
        readBoardThread: async (id) => ({
          root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
          replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
        }),
        getTranscript: async (_sid, maxItems) => ({
          sessionId: "solo-filt",
          items: posts
            .slice(-(maxItems ?? 120))
            .map((p) => ({ id: p.id, kind: "assistant" as const, text: p.text, timestamp: p.createdAt })),
          queuedMessages: [],
        }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      try {
        await tui.settle();
        await tui.settle();
        if (surface === "Thread") {
          // The team's only thread is already open; Esc enters its reading mode
          expect(tui.lastFrame()).toContain("#atlas  /  Thread introduction");
          await keys(tui, ESC);
        } else if (surface === "Watching") {
          tui.stdin.write("/watch\r");
          await tui.settle();
          await keys(tui, ESC);
        } else {
          await keys(tui, ESC);
        }
        await tui.settle();

        // Helper scoping assertions to the active pane (right half when Thread split is open)
        const paneFrame = () =>
          surface === "Thread"
            ? tui
                .lastFrame()
                .split("\n")
                .map((l) => l.split("│").at(-1) ?? l)
                .join("\n")
            : tui.lastFrame();

        // 1. Same-burst whole-history smart-case `&PRISM\r` (case-sensitive because uppercase!)
        tui.stdin.write("&PRISM\r");
        await tui.settle();
        await tui.settle();
        const upperFrame = paneFrame();
        expect(upperFrame).toContain("r055 PRISM SECOND_SENTINEL");
        expect(upperFrame).toContain("PRISM THIRD_SENTINEL");
        expect(upperFrame).not.toContain("r010 Prism FIRST_SENTINEL");
        expect(upperFrame).not.toContain("ordinary message 1109");
        expect(upperFrame).toContain("Filtered: &PRISM (2/");
        expect(upperFrame).toContain("line 1/2 (100%)");

        // 2. Search `/` on top of filtered rows ONLY matches remaining filtered lines!
        tui.stdin.write("/ordinary\r");
        await tui.settle();
        expect(paneFrame()).toContain("Pattern not found: ordinary");

        tui.stdin.write("/THIRD_SENTINEL\r");
        await tui.settle();
        const searchFiltered = paneFrame();
        expect(searchFiltered).toContain("/THIRD_SENTINEL · match 1/1");
        expect(
          searchFiltered
            .split("\n")
            .some((l) => l.includes("▸") && l.includes("PRISM THIRD_SENTINEL")),
        ).toBe(true);

        // 2b. Alt+u twice while filtered hides and restores `▸` cleanly
        await keys(tui, "\x1bu");
        await tui.settle();
        expect(paneFrame()).not.toContain("▸");
        await keys(tui, "\x1bu");
        await tui.settle();
        expect(
          paneFrame()
            .split("\n")
            .some((l) => l.includes("▸") && l.includes("PRISM THIRD_SENTINEL")),
        ).toBe(true);

        // 3. Bracketed paste at `&` prompt refilters full history (lowercase `prism` -> all 3 matches!)
        await keys(tui, "&");
        await tui.settle();
        tui.stdin.write("\x1b[200~prism\x1b[201~");
        await tui.settle();
        await keys(tui, "\r");
        await tui.settle();
        const lowerFrame = paneFrame();
        expect(lowerFrame).toContain("r010 Prism FIRST_SENTINEL");
        expect(lowerFrame).toContain("r055 PRISM SECOND_SENTINEL");
        expect(lowerFrame).toContain("PRISM THIRD_SENTINEL");
        expect(lowerFrame).toContain("Filtered: &prism (3/");

        // 3b. Terminal resize 120 -> 85 while filtered preserves active `&prism` filter!
        tui.resize(85, 32);
        await tui.settle();
        await tui.settle();
        const resizedFrame = paneFrame();
        expect(resizedFrame).toContain("r010 Prism FIRST_SENTINEL");
        expect(resizedFrame).toContain("PRISM THIRD_SENTINEL");
        tui.resize(120, 32);
        await tui.settle();
        await tui.settle();

        // 4. Rendered-text basis (`quiet signal` matches concealed Markdown; `**signal**` yields 0-match empty state)
        tui.stdin.write("&quiet signal\r");
        await tui.settle();
        expect(paneFrame()).toContain("A quiet signal returns with invalid[.");

        // 5. Invalid-regex literal fallback `&invalid[` works cleanly
        tui.stdin.write("&invalid[\r");
        await tui.settle();
        expect(paneFrame()).toContain("A quiet signal returns with invalid[.");

        // 6. Zero-match filter shows calm empty state AND `/` never matches the empty-state chrome text!
        tui.stdin.write("&**signal**\r");
        await tui.settle();
        expect(paneFrame()).toContain("No lines match filter &**signal**");
        tui.stdin.write("/No lines match\r");
        await tui.settle();
        expect(paneFrame()).toContain("Pattern not found: No lines match");

        // 7. Negated filter `&!ordinary` keeps non-ordinary lines and hides ordinary messages
        tui.stdin.write("&!ordinary\r");
        await tui.settle();
        const negFrame = paneFrame();
        expect(negFrame).not.toContain("ordinary message 1109");
        expect(negFrame).toContain("r000 filler");

        // 8. Live arrival updates active `&PRISM` filter automatically!
        tui.stdin.write("&PRISM\r");
        await tui.settle();
        const arrival = {
          id: "arrival-prism",
          channel: "hq/atlas",
          by: { profile: "writer" },
          createdAt: new Date(Date.UTC(2026, 10, 20, 9, 0, 0)).toISOString(),
          text: "PRISM FOURTH_LIVE_ARRIVAL",
        };
        posts.push(arrival);
        backend.emit({
          type: "board.activity",
          channel: "hq/atlas",
          threadId: summaries[0]!.id,
        });
        if (surface === "Watching") {
          await new Promise((r) => setTimeout(r, 1300));
        }
        await tui.settle();
        await tui.settle();
        expect(paneFrame()).toContain("PRISM FOURTH_LIVE_ARRIVAL");

        // 9. Empty `&` + Enter clears filter and restores full native `<markdown>` view!
        tui.stdin.write("&\r");
        await tui.settle();
        await tui.settle();
        const restoredFrame = paneFrame();
        expect(restoredFrame).toContain("Filter cleared");
        expect(restoredFrame).toContain("ordinary message");
        expect(restoredFrame).not.toContain("No lines match filter");

        // 10. Typing `&` in TYPING mode inserts literal `&` into draft (never opens filter prompt!)
        await keys(tui, "r");
        await tui.settle();
        tui.stdin.write("a & b");
        await tui.settle();
        expect(tui.lastFrame()).toContain("a & b");
        expect(tui.lastFrame()).toContain("TYPING");
      } finally {
        tui.unmount();
      }
    }
  });

  it("lands 20G on the exact 20th matching filtered row (not padding) and clears a multi-page filter from top back to newest message (astra 805)", async () => {
    for (const surface of ["Conversation", "Thread", "Watching"] as const) {
      const team = {
        id: "t-filt-pos",
        name: "atlas",
        boardChannel: "hq/atlas",
        createdAt: "2026-11-20T08:00:00Z",
      };
      const solo = makeAgent("solo-filt-pos", "larkin");
      // A team no longer has a post stream: "Conversation" is a standalone agent's conversation stream,
      // "Thread" a team's thread, "Watching" the agent's own view.
      const inTeam = surface === "Thread";
      const snap = makeSnapshot({
        teams: inTeam ? [team] : [],
        sessions: inTeam ? [] : [solo],
      });
      snap.workspace!.lastConversationId = inTeam ? "team:t-filt-pos" : "standalone:solo-filt-pos";

      const codeLines = Array.from({ length: 120 }, (_, i) => `r${String(i).padStart(3, "0")} filler`);
      const codeBlock = `\`\`\`text\n${codeLines.join("\n")}\n\`\`\``;
      const posts = Array.from({ length: 110 }, (_, i) => ({
        id: `item${i}`,
        channel: "hq/atlas",
        by: { profile: "writer" },
        createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
        text: i === 8 ? codeBlock : `ordinary message ${1000 + i}`,
      }));
      const summaries = posts.map((p) => ({
        id: p.id,
        channel: p.channel,
        authorLabel: "writer",
        isHuman: false,
        title: p.id,
        preview: p.id,
        rootText: p.text,
        replyCount: 1,
        labels: {},
        createdAt: p.createdAt,
        updatedAt: p.createdAt,
      }));
      const { backend } = makeBackend(snap, {
        listBoardThreads: async () => (surface === "Thread" ? [summaries[summaries.length - 1]!] : []),
        getLocalMessages:
          surface === "Conversation"
            ? async () => posts.map((p) => ({ ...p, channel: "standalone:solo-filt-pos", localOnly: true as const }))
            : undefined,
        readBoardThread: async (id) => ({
          root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
          replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
        }),
        getTranscript: async (_sid, maxItems) => ({
          sessionId: "solo-filt-pos",
          items: posts
            .slice(-(maxItems ?? 120))
            .map((p) => ({ id: p.id, kind: "assistant" as const, text: p.text, timestamp: p.createdAt })),
          queuedMessages: [],
        }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      try {
        await tui.settle();
        if (surface === "Thread") {
          // The team's only thread is already open; Esc enters its reading mode
          await tui.settle();
          expect(tui.lastFrame()).toContain("#atlas  /  Thread introduction");
          await keys(tui, ESC);
        } else if (surface === "Watching") {
          tui.stdin.write("/watch\r");
          await tui.settle();
          await keys(tui, ESC);
        } else {
          await keys(tui, ESC);
        }
        await tui.settle();

        const paneFrame = () =>
          surface === "Thread"
            ? tui
                .lastFrame()
                .split("\n")
                .map((l) => l.split("│").at(-1) ?? l)
                .join("\n")
            : tui.lastFrame();

        // Filter 120 multi-page rows r000..r119
        tui.stdin.write("&^r[0-9]{3}\\b\r");
        await tui.settle();
        await tui.settle();

        const visibleRowNums = () =>
          paneFrame()
            .split("\n")
            .filter((l) => !l.includes("Filtered: &") && !l.includes(" · &"))
            .flatMap((l) => [...l.matchAll(/\br(\d{3})\b/g)].map((m) => Number(m[1])));

        await keys(tui, "g");
        await tui.settle();
        expect(visibleRowNums()[0]).toBe(0);
        expect(paneFrame()).toContain("line 1/120");

        // 20G must land on r019 (the 20th matching row) as the first visible body row AND show line 20/120!
        await keys(tui, "2", "0", "G");
        await tui.settle();
        expect(visibleRowNums()[0]).toBe(19);
        expect(paneFrame()).toContain("line 20/120");

        // Go back to top of multi-page filtered result, then clear with empty `&` + Enter -> MUST return to newest message!
        await keys(tui, "g");
        await tui.settle();
        expect(paneFrame()).toContain("r001 filler");
        tui.stdin.write("&\r");
        await tui.settle();
        await tui.settle();
        const clearedFrame = paneFrame();
        expect(clearedFrame).toContain("Filter cleared");
        expect(clearedFrame).toContain("ordinary message 1109");

        // In Watching, clearing filter also resumes following new live output!
        if (surface === "Watching") {
          posts.push({
            id: "item-follow-after-clear",
            channel: "hq/atlas",
            by: { profile: "writer" },
            createdAt: new Date(Date.UTC(2026, 10, 20, 9, 0, 0)).toISOString(),
            text: "FOLLOW_AFTER_FILTER_CLEAR_SENTINEL",
          });
          await new Promise((r) => setTimeout(r, 1300));
          await tui.settle();
          expect(paneFrame()).toContain("FOLLOW_AFTER_FILTER_CLEAR_SENTINEL");
        }
      } finally {
        tui.unmount();
      }
    }
  });

  // Note: headless TestRenderer settles TableRenderable eagerly on pass 1, so this test verifies
  // wrapped-table filtering consistency + zero-flash live rebuilds (astra 806); the two-pass CliRenderer
  // offscreen-table settle requirement (fable 807/810/820) is guarded directly by the `afterSettledLayout`
  // unit test immediately below and verified end-to-end in a real terminal with `synthetic-table.py`.
  it("filters wrapped Markdown table rows consistently and never flashes excluded rows during live updates (astra 806)", async () => {
    const team = {
      id: "t-tables",
      name: "atlas",
      boardChannel: "hq/atlas",
      createdAt: "2026-11-20T08:00:00Z",
    };
    const snap = makeSnapshot({ teams: [team] });
    snap.workspace!.lastConversationId = "team:t-tables";

    const wrappedCell = Array.from({ length: 30 }, () => "TBLWRAP abcdefghijklmnop").join(" ");
    const richTable = [
      "| First column | Second column |",
      "|---|---|",
      `| narrow | ${wrappedCell} |`,
      `| next | ${wrappedCell} |`,
    ].join("\n");

    const posts = Array.from({ length: 70 }, (_, i) => ({
      id: `item${i}`,
      channel: "hq/atlas",
      by: { profile: "writer" },
      createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
      text:
        i === 3
          ? `Table section ${i}\n\n${richTable}`
          : i === 55
            ? "PRISM9 initial"
            : `ordinary message ${1000 + i}`,
    }));
    const summaries = posts.map((p) => ({
      id: p.id,
      channel: p.channel,
      authorLabel: "writer",
      isHuman: false,
      title: p.id,
      preview: p.id,
      rootText: p.text,
      replyCount: 1,
      labels: {},
      createdAt: p.createdAt,
      updatedAt: p.createdAt,
    }));
    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [summaries[summaries.length - 1]!],
      readBoardThread: async (id) => ({
        root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
        replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // Open ThreadDrawer (replies 0..69 including all 10 tables are initially unmounted!)
      await keys(tui, ESC, "\r", ESC);
      await tui.settle();

      const threadPane = () =>
        tui
          .lastFrame()
          .split("\n")
          .map((l) => l.split("│").at(-1) ?? l)
          .join("\n");

      // First `&` filter immediately after opening (reply 3 table is initially unmounted/offscreen!):
      // With settled layout, the two 30-rep cells wrap into many lines (>> 2); without settled layout,
      // offscreen table cells stay unwrapped and collapse to just 2 lines (fable 807/813/818, astra 808/816).
      tui.stdin.write("&TBLWRAP\r");
      await tui.settle();
      await tui.settle();
      const m1 = threadPane().match(/Filtered: &TBLWRAP \((\d+)\/(\d+) lines\)/);
      expect(m1).toBeTruthy();
      const firstKept = Number(m1![1]);
      const firstTotal = Number(m1![2]);
      expect(firstKept).toBeGreaterThanOrEqual(20);

      // Clear filter, jump to top (`g`) so reply 3's table actually paints on screen, then re-filter -> kept & total MUST match!
      tui.stdin.write("&\r");
      await tui.settle();
      await tui.settle();
      await keys(tui, "g");
      await tui.settle();
      tui.stdin.write("&TBLWRAP\r");
      await tui.settle();
      await tui.settle();
      const m2 = threadPane().match(/Filtered: &TBLWRAP \((\d+)\/(\d+) lines\)/);
      expect(m2).toBeTruthy();
      expect(Number(m2![1])).toBe(firstKept);
      expect(Number(m2![2])).toBe(firstTotal);

      // Live arrival while `&PRISM9` is active: never flash excluded messages in ANY painted frame during rebuild!
      tui.stdin.write("&PRISM9\r");
      await tui.settle();
      const frameIdxBefore = tui.frames.length;
      posts.push({
        id: "arrival-live-prism",
        channel: "hq/atlas",
        by: { profile: "writer" },
        createdAt: new Date(Date.UTC(2026, 10, 20, 9, 0, 0)).toISOString(),
        text: "PRISM9 second arrival",
      });
      backend.emit({
        type: "board.activity",
        channel: "hq/atlas",
        threadId: summaries[summaries.length - 1]!.id,
      });
      await tui.settle();
      await tui.settle();
      const paintedFrames = [...tui.frames.slice(frameIdxBefore), tui.lastFrame()].map((raw) =>
        raw
          .split("\n")
          .map((l) => l.split("│").at(-1) ?? l)
          .join("\n"),
      );
      // None of the painted frames during live-update rebuild should flash excluded `ordinary message` rows!
      for (const f of paintedFrames) {
        expect(f).not.toContain("ordinary message 1069");
      }
      expect(threadPane()).toContain("PRISM9 second arrival");
    } finally {
      tui.unmount();
    }
  });

  it("afterSettledLayout waits for two consecutive agreeing afterLayout passes (even with constant scrollHeight) and caps at maxPasses (fable 810/818, astra 811/816)", () => {
    // Case 1: constant scrollHeight (e.g. offscreen Markdown table whose height is known on pass 1
    // while cells still finish wrapping on pass 2) -> MUST require 2 passes, NOT fire on pass 1!
    const q1: Array<() => void> = [];
    let fired1 = 0;
    const sb1 = {
      isDestroyed: false,
      scrollHeight: 16235,
      afterLayout: (cb: () => void) => {
        q1.push(cb);
      },
    } as unknown as ScrollBoxRenderable;
    afterSettledLayout(sb1, () => {
      fired1 += 1;
    });
    expect(q1.length).toBe(1);
    q1.shift()!();
    expect(fired1).toBe(0);
    expect(q1.length).toBe(1);
    q1.shift()!();
    expect(fired1).toBe(1);
    expect(q1.length).toBe(0);

    // Case 2: scrollHeight grows on pass 2 (135 -> 175 -> 175) -> fires on pass 3 once two consecutive heights agree
    const q2: Array<() => void> = [];
    const heights2 = [135, 175, 175];
    let idx2 = 0;
    let fired2 = 0;
    const sb2 = {
      isDestroyed: false,
      get scrollHeight() {
        return heights2[Math.min(idx2, heights2.length - 1)]!;
      },
      afterLayout: (cb: () => void) => {
        q2.push(cb);
      },
    } as unknown as ScrollBoxRenderable;
    afterSettledLayout(sb2, () => {
      fired2 += 1;
    });
    q2.shift()!(); // pass 1: 135
    expect(fired2).toBe(0);
    idx2 = 1;
    q2.shift()!(); // pass 2: 175 (differs from 135)
    expect(fired2).toBe(0);
    idx2 = 2;
    q2.shift()!(); // pass 3: 175 (matches pass 2 -> settled!)
    expect(fired2).toBe(1);

    // Case 3: continuously changing scrollHeight caps at maxPasses (4) so it can never spin
    const q3: Array<() => void> = [];
    let h3 = 100;
    let fired3 = 0;
    const sb3 = {
      isDestroyed: false,
      get scrollHeight() {
        return h3;
      },
      afterLayout: (cb: () => void) => {
        q3.push(cb);
      },
    } as unknown as ScrollBoxRenderable;
    afterSettledLayout(
      sb3,
      () => {
        fired3 += 1;
      },
      4,
    );
    for (let pass = 1; pass <= 3; pass++) {
      h3 += 10;
      q3.shift()!();
      expect(fired3).toBe(0);
    }
    h3 += 10;
    q3.shift()!();
    expect(fired3).toBe(1);
    expect(q3.length).toBe(0);
  });

  it("keeps the active ▸ search marker visible after widening the terminal (120 -> 123) inside a filtered view across Conversation, Thread, and Watching (astra 814)", async () => {
    for (const surface of ["Conversation", "Thread", "Watching"] as const) {
      const team = {
        id: "t-resize-marker",
        name: "atlas",
        boardChannel: "hq/atlas",
        createdAt: "2026-11-20T08:00:00Z",
      };
      const solo = makeAgent("solo-resize-marker", "larkin");
      // A team no longer has a post stream: "Conversation" is a standalone agent's conversation stream,
      // "Thread" a team's thread, "Watching" the agent's own view.
      const inTeam = surface === "Thread";
      const snap = makeSnapshot({
        teams: inTeam ? [team] : [],
        sessions: inTeam ? [] : [solo],
      });
      snap.workspace!.lastConversationId = inTeam ? "team:t-resize-marker" : "standalone:solo-resize-marker";

      const codeLines = Array.from({ length: 120 }, (_, i) => `r${String(i).padStart(3, "0")} filler`);
      codeLines[72] = "r072 PRISM SECOND_SENTINEL";
      const codeBlock = `\`\`\`text\n${codeLines.join("\n")}\n\`\`\``;
      const posts = Array.from({ length: 110 }, (_, i) => ({
        id: `item${i}`,
        channel: "hq/atlas",
        by: { profile: "writer" },
        createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
        text: i === 8 ? codeBlock : `ordinary message ${1000 + i}`,
      }));
      const summaries = posts.map((p) => ({
        id: p.id,
        channel: p.channel,
        authorLabel: "writer",
        isHuman: false,
        title: p.id,
        preview: p.id,
        rootText: p.text,
        replyCount: 1,
        labels: {},
        createdAt: p.createdAt,
        updatedAt: p.createdAt,
      }));
      const { backend } = makeBackend(snap, {
        listBoardThreads: async () => (surface === "Thread" ? [summaries[summaries.length - 1]!] : []),
        getLocalMessages:
          surface === "Conversation"
            ? async () => posts.map((p) => ({ ...p, channel: "standalone:solo-resize-marker", localOnly: true as const }))
            : undefined,
        readBoardThread: async (id) => ({
          root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
          replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
        }),
        getTranscript: async (_sid, maxItems) => ({
          sessionId: "solo-resize-marker",
          items: posts
            .slice(-(maxItems ?? 120))
            .map((p) => ({ id: p.id, kind: "assistant" as const, text: p.text, timestamp: p.createdAt })),
          queuedMessages: [],
        }),
      });

      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 120, rows: 32 },
      );
      try {
        await tui.settle();
        if (surface === "Thread") {
          // The team's only thread is already open; Esc enters its reading mode
          await tui.settle();
          expect(tui.lastFrame()).toContain("#atlas  /  Thread introduction");
          await keys(tui, ESC);
        } else if (surface === "Watching") {
          tui.stdin.write("/watch\r");
          await tui.settle();
          await keys(tui, ESC);
        } else {
          await keys(tui, ESC);
        }
        await tui.settle();

        const paneFrame = () =>
          surface === "Thread"
            ? tui
                .lastFrame()
                .split("\n")
                .map((l) => l.split("│").at(-1) ?? l)
                .join("\n")
            : tui.lastFrame();

        // Filter to numbered rows, search for r072, confirm ▸ is on r072
        tui.stdin.write("&^r[0-9]{3}\\b\r");
        await tui.settle();
        await tui.settle();
        tui.stdin.write("/r072\r");
        await tui.settle();
        expect(paneFrame()).toContain("match 1/1");
        expect(
          paneFrame()
            .split("\n")
            .some((l) => l.includes("▸") && l.includes("r072 PRISM SECOND_SENTINEL")),
        ).toBe(true);

        // Widen terminal 120 -> 123 (triggers filter rebuild with NO live arrival!)
        tui.resize(123, 32);
        await new Promise((r) => setTimeout(r, 150));
        await tui.settle();
        await tui.settle();

        const afterResize = paneFrame();
        expect(afterResize).toContain("match 1/1");
        expect(
          afterResize
            .split("\n")
            .some((l) => l.includes("▸") && l.includes("r072 PRISM SECOND_SENTINEL")),
        ).toBe(true);
      } finally {
        tui.unmount();
      }
    }
  });

  it("holds the reader's chosen filtered row (80G) during live arrivals after prior g or prior search across Conversation, Thread, and Watching (astra 821)", async () => {
    for (const surface of ["Conversation", "Thread", "Watching"] as const) {
      for (const priorAction of ["g", "search"] as const) {
        const team = {
          id: `t-hold-${priorAction}`,
          name: "atlas",
          boardChannel: "hq/atlas",
          createdAt: "2026-11-20T08:00:00Z",
        };
        const solo = makeAgent(`solo-hold-${priorAction}`, "larkin");
        // A team no longer has a post stream: "Conversation" is a standalone agent's conversation stream,
        // "Thread" a team's thread, "Watching" the agent's own view.
        const inTeam = surface === "Thread";
        const snap = makeSnapshot({
          teams: inTeam ? [team] : [],
          sessions: inTeam ? [] : [solo],
        });
        snap.workspace!.lastConversationId = inTeam ? `team:t-hold-${priorAction}` : `standalone:solo-hold-${priorAction}`;

        const codeLines = Array.from({ length: 120 }, (_, i) => `r${String(i).padStart(3, "0")} filler`);
        const codeBlock = `\`\`\`text\n${codeLines.join("\n")}\n\`\`\``;
        const posts = Array.from({ length: 110 }, (_, i) => ({
          id: `item${i}`,
          channel: "hq/atlas",
          by: { profile: "writer" },
          createdAt: new Date(Date.UTC(2026, 10, 20, 8, 0, i)).toISOString(),
          text: i === 8 ? codeBlock : `ordinary message ${1000 + i}`,
        }));
        const summaries = posts.map((p) => ({
          id: p.id,
          channel: p.channel,
          authorLabel: "writer",
          isHuman: false,
          title: p.id,
          preview: p.id,
          rootText: p.text,
          replyCount: 1,
          labels: {},
          createdAt: p.createdAt,
          updatedAt: p.createdAt,
        }));
        const { backend } = makeBackend(snap, {
          listBoardThreads: async () => (surface === "Thread" ? [summaries[summaries.length - 1]!] : []),
          getLocalMessages:
            surface === "Conversation"
              ? async () => posts.map((p) => ({ ...p, channel: `standalone:solo-hold-${priorAction}`, localOnly: true as const }))
              : undefined,
          readBoardThread: async (id) => ({
            root: { ...posts[posts.length - 1]!, id, text: "Thread introduction" },
            replies: posts.map((p) => ({ ...p, id: `reply-${p.id}`, threadId: id })),
          }),
          getTranscript: async (_sid, maxItems) => ({
            sessionId: solo.id,
            items: posts
              .slice(-(maxItems ?? 120))
              .map((p) => ({ id: p.id, kind: "assistant" as const, text: p.text, timestamp: p.createdAt })),
            queuedMessages: [],
          }),
        });

        const tui = await renderTui(
          <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
          { columns: 120, rows: 32 },
        );
        try {
          await tui.settle();
          if (surface === "Thread") {
            // The team's only thread is already open; Esc enters its reading mode
            await tui.settle();
            expect(tui.lastFrame()).toContain("#atlas  /  Thread introduction");
            await keys(tui, ESC);
          } else if (surface === "Watching") {
            tui.stdin.write("/watch\r");
            await tui.settle();
            await keys(tui, ESC);
          } else {
            await keys(tui, ESC);
          }
          await tui.settle();

          const paneFrame = () =>
            surface === "Thread"
              ? tui
                  .lastFrame()
                  .split("\n")
                  .map((l) => l.split("│").at(-1) ?? l)
                  .join("\n")
              : tui.lastFrame();

          const visibleRowNums = () =>
            paneFrame()
              .split("\n")
              .filter((l) => !l.includes("Filtered: &") && !l.includes(" · &") && !l.includes("/r012"))
              .flatMap((l) => [...l.matchAll(/\br(\d{3})\b/g)].map((m) => Number(m[1])));

          tui.stdin.write("&^r[0-9]{3}\\b\r");
          await tui.settle();
          await tui.settle();

          if (priorAction === "g") {
            await keys(tui, "g");
            await tui.settle();
            expect(visibleRowNums()[0]).toBe(0);
          } else {
            tui.stdin.write("/r012\r");
            await tui.settle();
            expect(paneFrame()).toContain("match 1/1");
          }

          // Jump to row 80 (`r079`) and verify we are reading r079
          await keys(tui, "8", "0", "G");
          await tui.settle();
          expect(visibleRowNums()[0]).toBe(79);

          // Now deliver a new matching message (`r120`) while reading row 80 -> MUST stay on r079!
          const arrival = {
            id: `arrival-r120-${priorAction}`,
            channel: "hq/atlas",
            by: { profile: "writer" },
            createdAt: new Date(Date.UTC(2026, 10, 20, 9, 0, 0)).toISOString(),
            text: "r120 live arrival",
          };
          posts.push(arrival);
          backend.emit({
            type: "board.activity",
            channel: "hq/atlas",
            threadId: summaries[summaries.length - 1]!.id,
          });
          if (surface === "Watching") {
            await new Promise((r) => setTimeout(r, 1320));
          }
          await tui.settle();
          await tui.settle();

          expect(visibleRowNums()[0]).toBe(79);
        } finally {
          tui.unmount();
        }
      }
    }
  });

  it("grows the thread composer vertically for long single-paragraph wrapped text and lets Up scroll back to the beginning when overflowing maxLines (meir 843)", async () => {
    const team = {
      id: "t-wrap-box",
      name: "atlas",
      boardChannel: "hq/atlas",
      createdAt: "2026-11-20T08:00:00Z",
    };
    const snap = makeSnapshot({ teams: [team] });
    snap.workspace!.lastConversationId = "team:t-wrap-box";
    const rootMsg: BoardMessage = {
      id: "th_wrap",
      channel: "hq/atlas",
      by: { profile: "writer" },
      createdAt: "2026-11-20T08:00:00Z",
      text: "Thread root message for long composer test",
    };
    const summary: BoardThreadSummary = {
      id: rootMsg.id,
      channel: rootMsg.channel,
      authorLabel: "writer",
      isHuman: false,
      title: "Thread root message",
      preview: rootMsg.text,
      rootText: rootMsg.text,
      replyCount: 1,
      labels: {},
      createdAt: rootMsg.createdAt,
      updatedAt: rootMsg.createdAt,
    };
    const { backend, replyBoardThread } = makeBackend(snap, {
      listBoardThreads: async () => [summary],
      readBoardThread: async () => ({
        root: rootMsg,
        replies: [
          {
            id: "r1",
            threadId: rootMsg.id,
            channel: rootMsg.channel,
            by: { profile: "writer" },
            createdAt: "2026-11-20T08:01:00Z",
            text: "VISIBLE_THREAD_REPLY_ABOVE_COMPOSER",
          },
        ],
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 120, rows: 32 },
    );
    try {
      await tui.settle();
      // Open ThreadDrawer (starts in TYPING inside panel-composer)
      await keys(tui, ESC, "\r");
      await tui.settle();

      // 1. Medium-long single paragraph (~220 chars, NO newlines) -> grows vertically so BOTH start & end are visible!
      const medium =
        "START_OF_LONG_THREAD_REPLY " +
        Array.from({ length: 18 }, (_, i) => `word${i}`).join(" ") +
        " END_OF_MEDIUM_REPLY";
      tui.stdin.write(medium);
      await tui.settle();
      const midFrame = tui.lastFrame();
      expect(midFrame).toContain("START_OF_LONG_THREAD_REPLY");
      expect(midFrame).toContain("END_OF_MEDIUM_REPLY");

      // 2. Very long single paragraph (~550 chars, exceeding maxLines=6) -> shows ↑↓ overflow badge,
      //    and pressing Up scrolls back to START_OF_LONG_THREAD_REPLY inside the textarea!
      const extra =
        " " +
        Array.from({ length: 50 }, (_, i) => `overflow${i}`).join(" ") +
        " TAIL_OF_VERY_LONG_REPLY";
      tui.stdin.write(extra);
      await tui.settle();
      const overflowFrame = tui.lastFrame();
      expect(overflowFrame).toContain("TAIL_OF_VERY_LONG_REPLY");
      expect(overflowFrame).toMatch(/↑↓ \d+L/);

      // Press Up enough times to reach visual row 0 inside the composer
      for (let i = 0; i < 16; i++) {
        tui.stdin.write("\x1b[A");
        await tui.settle();
      }
      expect(tui.lastFrame()).toContain("START_OF_LONG_THREAD_REPLY");

      // 3. Submit with Enter sends the complete unmodified long paragraph
      await keys(tui, "\r");
      await tui.settle();
      expect(replyBoardThread).toHaveBeenCalledTimes(1);
      expect((replyBoardThread.mock.calls[0] as unknown[] | undefined)?.[1]).toBe(medium + extra);

      // 4. Saved draft restores full wrapped height across resize (120x32 -> 80x24) and thread close/reopen without typing (astra)
      tui.paste(medium);
      await tui.settle();
      expect(tui.lastFrame()).toContain("START_OF_LONG_THREAD_REPLY");
      expect(tui.lastFrame()).toContain("END_OF_MEDIUM_REPLY");
      await tui.resize(80, 24);
      await tui.settle();
      expect(tui.lastFrame()).toContain("START_OF_LONG_THREAD_REPLY");
      expect(tui.lastFrame()).toContain("END_OF_MEDIUM_REPLY");
      await keys(tui, ESC, ESC);
      await tui.settle();
      await keys(tui, "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("START_OF_LONG_THREAD_REPLY");
      expect(tui.lastFrame()).toContain("END_OF_MEDIUM_REPLY");

      // 5. Compact 80x24 terminal caps overflow composer at 4 lines so thread reply above stays visible
      tui.stdin.write(extra);
      await tui.settle();
      expect(tui.lastFrame()).toContain("VISIBLE_THREAD_REPLY_ABOVE_COMPOSER");
    } finally {
      tui.unmount();
    }
  });

  it("aligns textarea flex width to PromptBox measurement budget across wrap and maxLines boundaries (astra 895)", async () => {
    const editor = { current: null as TextareaRenderable | null };
    const handle = { current: null as PromptBoxHandle | null };
    const drafts = { current: {} as Record<string, string> };
    const ui = await renderTui(
      <PromptBox
        width={52}
        maxLines={6}
        draftKey="wrap-check"
        focused
        draftsRef={drafts}
        resolveAudience={() => ({
          label: "Reply",
          compactLabel: "Reply",
          guestInvites: [],
          tone: "default",
        })}
        onSubmit={() => {}}
        textareaRef={editor}
        controlRef={handle}
      />,
      { columns: 80, rows: 24 },
    );
    try {
      await ui.settle();
      const node = editor.current!;
      expect(node.width).toBe(47);

      // 47 chars fit on 1 row; 48 chars wrap to 2 rows (drawn cells agree with allocated height)
      handle.current!.setText("x".repeat(47));
      await ui.settle();
      expect(node.height).toBe(1);
      expect(ui.lastFrame()).not.toMatch(/↑↓ \d+L/);

      handle.current!.setText("x".repeat(48));
      await ui.settle();
      expect(node.height).toBe(2);
      expect(ui.lastFrame()).not.toMatch(/↑↓ \d+L/);

      // 6 * 47 = 282 chars fit in 6 rows with NO overflow badge; 283 chars show ↑↓ 7L
      handle.current!.setText("x".repeat(282));
      await ui.settle();
      expect(node.height).toBe(6);
      expect(ui.lastFrame()).not.toMatch(/↑↓ \d+L/);

      handle.current!.setText("x".repeat(283));
      await ui.settle();
      expect(node.height).toBe(6);
      expect(ui.lastFrame()).toContain("↑↓ 7L");
    } finally {
      await ui.unmount();
    }
  });

  it("shows live thread-scoped and channel-scoped 'who is typing…' indicators and clears them when idle (meir 843, astra 854)", async () => {
    const team = {
      id: "t-typing",
      name: "atlas",
      boardChannel: "hq/atlas",
      createdAt: "2026-11-20T08:00:00Z",
    };
    const ella = makeAgent("s-ella", "ella", {
      teamId: team.id,
      boardProfile: "atlas-ella",
      status: "working",
      activeBoardChannel: "hq/atlas",
      activeBoardThreadId: "th_open",
    });
    const wayne = makeAgent("s-wayne", "wayne", {
      teamId: team.id,
      boardProfile: "atlas-wayne",
      status: "working",
      activeBoardChannel: "hq/atlas",
      activeBoardThreadId: "th_other",
    });
    const miles = makeAgent("s-miles", "miles", {
      teamId: team.id,
      boardProfile: "atlas-miles",
      status: "completed",
      activeBoardChannel: "hq/atlas",
    });
    const coltrane = makeAgent("s-coltrane", "coltrane", {
      teamId: team.id,
      boardProfile: "atlas-coltrane",
      status: "completed",
      activeBoardChannel: "hq/atlas",
    });

    const snap = makeSnapshot({ teams: [team], sessions: [ella, wayne, miles, coltrane] });
    snap.workspace!.lastConversationId = "team:t-typing";

    const openRoot: BoardMessage = {
      id: "th_open",
      channel: "hq/atlas",
      by: { profile: "atlas-ella" },
      createdAt: "2026-11-20T08:00:00Z",
      text: "Open thread for typing test",
    };
    const otherRoot: BoardMessage = {
      id: "th_other",
      channel: "hq/atlas",
      by: { profile: "atlas-wayne" },
      createdAt: "2026-11-20T07:55:00Z",
      text: "Other thread where wayne is working",
    };
    const summaries: BoardThreadSummary[] = [
      {
        id: otherRoot.id,
        channel: otherRoot.channel,
        authorLabel: "atlas-wayne",
        isHuman: false,
        title: "Other thread",
        preview: otherRoot.text,
        rootText: otherRoot.text,
        replyCount: 1,
        labels: {},
        createdAt: otherRoot.createdAt,
        updatedAt: otherRoot.createdAt,
      },
      {
        id: openRoot.id,
        channel: openRoot.channel,
        authorLabel: "atlas-ella",
        isHuman: false,
        title: "Open thread",
        preview: openRoot.text,
        rootText: openRoot.text,
        replyCount: 1,
        labels: {},
        createdAt: openRoot.createdAt,
        updatedAt: openRoot.createdAt,
      },
    ];

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => summaries,
      readBoardThread: async (tid) => ({
        root: tid === "th_open" ? openRoot : otherRoot,
        replies: [
          {
            id: `r-${tid}`,
            threadId: tid,
            channel: "hq/atlas",
            by: { profile: "atlas-ella" },
            createdAt: "2026-11-20T08:01:00Z",
            text: `Reply inside ${tid}`,
          },
        ],
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();

      // 1. The team's page names BOTH typers of the channel ("ella and wayne are typing…"), each of the two
      //    thread rows says in words that someone is typing in it, and the team's row in the list says "typing…"
      const channelFrame = tui.lastFrame();
      expect(channelFrame).toContain("ella and wayne are typing…");
      const typingRows = channelFrame.split("\n").filter((l) => l.includes("someone is typing…"));
      expect(typingRows).toHaveLength(2);
      expect(channelFrame).toMatch(/#atlas\s+typing…/);
      // Start-time ascending: "Other thread" (07:55) above "Open thread" (08:00, latest-started & lit at bottom)
      expect(channelFrame.indexOf("Other thread")).toBeGreaterThan(0);
      expect(channelFrame.indexOf("▸ Open thread")).toBeGreaterThan(channelFrame.indexOf("Other thread"));

      // 2. Open th_other (row above: Up, Enter from the box) -> its thread MUST attribute ONLY wayne (not ella, who is on th_open!)
      await keys(tui, "\x1b[A", "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#atlas  /  Other thread where wayne is working");
      const splitRight = () =>
        tui
          .lastFrame()
          .split("\n")
          .map((l) => l.split("│").at(-1) ?? l)
          .join("\n");
      expect(splitRight()).toContain("wayne is typing…");
      expect(splitRight()).not.toContain("ella is typing…");

      // 3. ← from the empty box goes back to the team's threads; Down, Enter opens th_open -> its thread MUST attribute ONLY ella (not wayne!)
      await keys(tui, "\x1b[D", DOWN, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#atlas  /  Open thread for typing test");
      expect(splitRight()).toContain("ella is typing…");
      expect(splitRight()).not.toContain("wayne is typing…");

      // 4. Two, three, and four typers on th_open format cleanly
      backend.emit({
        type: "snapshot",
        snapshot: {
          ...snap,
          sessions: [
            ella,
            { ...wayne, activeBoardThreadId: "th_open" },
            miles,
            coltrane,
          ],
        },
      });
      await tui.settle();
      expect(splitRight()).toContain("ella and wayne are typing…");

      backend.emit({
        type: "snapshot",
        snapshot: {
          ...snap,
          sessions: [
            ella,
            { ...wayne, activeBoardThreadId: "th_open" },
            { ...miles, status: "working", activeBoardThreadId: "th_open" },
            coltrane,
          ],
        },
      });
      await tui.settle();
      expect(splitRight()).toContain("ella, miles, and wayne are typing…");

      backend.emit({
        type: "snapshot",
        snapshot: {
          ...snap,
          sessions: [
            ella,
            { ...wayne, activeBoardThreadId: "th_open" },
            { ...miles, status: "working", activeBoardThreadId: "th_open" },
            { ...coltrane, status: "working", activeBoardThreadId: "th_open" },
          ],
        },
      });
      await tui.settle();
      expect(splitRight()).toContain("coltrane, ella, and 2 others are typing…");

      // 4. All agents return to completed -> typing indicators disappear completely
      backend.emit({
        type: "snapshot",
        snapshot: {
          ...snap,
          sessions: [ella, wayne, miles, coltrane].map((s) => ({
            ...s,
            status: "completed" as const,
            activeBoardThreadId: undefined,
            activeBoardChannel: undefined,
          })),
        },
      });
      await tui.settle();
      expect(tui.lastFrame()).not.toContain("is typing…");
      expect(tui.lastFrame()).not.toContain("are typing…");
      expect(tui.lastFrame()).not.toContain("● typing…");

      // 5. Private unscoped turn (status working, NO activeBoardThreadId/activeBoardChannel) MUST NOT show typing in team thread (astra 872/875)
      backend.emit({
        type: "session.updated",
        session: {
          ...ella,
          status: "working",
          activeBoardThreadId: undefined,
          activeBoardChannel: undefined,
        },
      });
      await tui.settle();
      expect(splitRight()).not.toContain("is typing…");
      expect(tui.lastFrame()).not.toContain("ella is typing…");
      // nor on the thread rows of the team's page, nor on the team's row in the list
      await keys(tui, "\x1b[D");
      await tui.settle();
      expect(tui.lastFrame()).toContain("▸ Open thread");
      expect(tui.lastFrame()).not.toContain("typing…");
    } finally {
      tui.unmount();
    }

    // 6. Group assistant (hq2) carried on snapshot.assistant.session shows "hq2 is typing…" when targeting group thread & clears on session.updated (astra 872/875)
    const group = {
      id: "g-launch",
      name: "Launch Group",
      boardChannel: "hq/launch-group",
      memberSessionIds: [ella.id],
      memberTeamIds: [],
      includesAssistant: true,
      pointPersonId: "assistant",
      createdAt: "2026-11-20T08:00:00Z",
    };
    const asst = makeAgent("assistant", "hq2", {
      kind: "assistant",
      boardProfile: "hq2",
      status: "working",
      activeBoardThreadId: "th_launch",
      activeBoardChannel: group.boardChannel,
    });
    const gSnap = makeSnapshot({
      teams: [team],
      sessions: [{ ...ella, status: "completed", activeBoardThreadId: undefined, activeBoardChannel: undefined }],
      workspace: {
        ...createEmptyWorkspaceState(),
        groups: [group],
        pointPersonByConversation: { "group:g-launch": "assistant" },
        lastConversationId: "group:g-launch",
      },
      assistant: { config: { enabled: true } as never, session: asst, bugReportRepo: "fixture" },
    });
    const launchRoot: BoardMessage = {
      id: "th_launch",
      channel: group.boardChannel,
      by: { profile: "atlas-ella" },
      createdAt: "2026-11-20T08:00:00Z",
      text: "Launch plan thread",
    };
    const { backend: gBackend } = makeBackend(gSnap, {
      listBoardThreads: async () => buildThreadSummaries([launchRoot]),
      readBoardThread: async () => ({ root: launchRoot, replies: [] }),
    });
    const gTui = await renderTui(
      <WorkspaceApp backend={gBackend} initialSnapshot={gSnap} cwd="/repo" />,
      { columns: 80, rows: 24 },
    );
    try {
      await gTui.settle();
      expect(gTui.lastFrame()).toContain("hq2 is typing…");
      await keys(gTui, ESC, "\r");
      await gTui.settle();
      expect(gTui.lastFrame()).toContain("hq2 is typing…");
      gBackend.emit({
        type: "session.updated",
        session: {
          ...asst,
          status: "completed",
          activeBoardThreadId: undefined,
          activeBoardChannel: undefined,
        },
      });
      await gTui.settle();
      expect(gTui.lastFrame()).not.toContain("hq2 is typing…");
    } finally {
      await gTui.unmount();
    }
  });

  it("shows optimistic posts and thread replies immediately with sending…, reconciles without duplicates, and rolls back on error (meir 845, astra 854)", async () => {
    const team = {
      id: "t-opt",
      name: "atlas",
      boardChannel: "hq/atlas",
      createdAt: "2026-11-20T08:00:00Z",
    };
    const ella = makeAgent("s-ella", "ella", {
      teamId: team.id,
      boardProfile: "atlas-ella",
      status: "completed",
    });
    const snap = makeSnapshot({ teams: [team], sessions: [ella] });
    snap.workspace!.lastConversationId = "team:t-opt";

    const rootMsg: BoardMessage = {
      id: "th_opt_root",
      channel: "hq/atlas",
      by: { profile: "atlas-ella" },
      createdAt: "2026-11-20T08:00:00Z",
      text: "Existing kickoff post",
    };
    const summaries: BoardThreadSummary[] = [
      {
        id: rootMsg.id,
        channel: rootMsg.channel,
        authorLabel: "atlas-ella",
        isHuman: false,
        title: "Existing kickoff post",
        preview: rootMsg.text,
        rootText: rootMsg.text,
        replyCount: 1,
        labels: {},
        createdAt: rootMsg.createdAt,
        updatedAt: rootMsg.createdAt,
      },
    ];
    const replies: BoardMessage[] = [
      {
        id: "r-initial",
        threadId: rootMsg.id,
        channel: rootMsg.channel,
        by: { profile: "atlas-ella" },
        createdAt: "2026-11-20T08:01:00Z",
        text: "Initial reply in thread",
      },
    ];

    let resolvePost!: (m: BoardMessage) => void;
    let resolveReply!: (m: BoardMessage) => void;
    let rejectNextReply = false;
    const readBoardThread = vi.fn(async (tid: string) => {
      expect(tid.startsWith("optimistic:")).toBe(false);
      return { root: rootMsg, replies: [...replies] };
    });

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => [...summaries],
      readBoardThread,
      postBoardMessage: vi.fn(
        () =>
          new Promise<BoardMessage>((res) => {
            resolvePost = res;
          }),
      ),
      replyBoardThread: vi.fn((_tid: string, _text: string) => {
        if (rejectNextReply) {
          return Promise.reject(new Error("network offline"));
        }
        return new Promise<BoardMessage>((res) => {
          resolveReply = res;
        });
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();
      // The team's only thread opened directly; ← from its empty box goes back to the team's page
      expect(tui.lastFrame()).toContain("#atlas  /  Existing kickoff post");
      await keys(tui, "\x1b[D");
      expect(tui.lastFrame()).toContain("New thread in #atlas");
      expect(tui.lastFrame()).toContain("▸ Existing kickoff post");

      // 1. A new thread started from the page's box appears IMMEDIATELY at the bottom right above the box (lit), marked sending…, while the RPC is still held
      tui.stdin.write("OPTIMISTIC_CHANNEL_POST\r");
      await tui.settle();
      const pendingPostFrame = tui.lastFrame();
      const pendingLines = pendingPostFrame.split("\n");
      const pendingRow = pendingLines.findIndex((l) => l.includes("OPTIMISTIC_CHANNEL_POST"));
      expect(pendingRow).toBeGreaterThan(0);
      expect(pendingRow).toBeGreaterThan(pendingLines.findIndex((l) => l.includes("Existing kickoff post")));
      expect(pendingLines[pendingRow + 1]).toContain("sending…");

      // Trying to open the still-sending thread (already lit, Enter) says so calmly & never reads a thread
      const readsBefore = readBoardThread.mock.calls.length;
      await keys(tui, "\r");
      await tui.settle();
      expect(tui.lastFrame()).toContain("That message is still being sent");
      expect(tui.lastFrame()).toContain("New thread in #atlas");
      expect(readBoardThread.mock.calls.length).toBe(readsBefore);
      expect(readBoardThread.mock.calls.some(([tid]) => String(tid).startsWith("optimistic:"))).toBe(false);

      // Deliver confirmed post -> sending… clears and post appears exactly once
      const confirmedPost: BoardMessage = {
        id: "msg_real_post",
        channel: "hq/atlas",
        by: { name: "you" },
        createdAt: "2026-11-20T08:05:00Z",
        text: "OPTIMISTIC_CHANNEL_POST",
      };
      summaries.push({
        id: confirmedPost.id,
        channel: confirmedPost.channel,
        authorLabel: "you",
        isHuman: true,
        title: confirmedPost.text,
        preview: confirmedPost.text,
        rootText: confirmedPost.text,
        replyCount: 0,
        labels: {},
        createdAt: confirmedPost.createdAt,
        updatedAt: confirmedPost.createdAt,
      });
      resolvePost(confirmedPost);
      await tui.settle();
      await tui.settle();
      const confirmedPostFrame = tui.lastFrame();
      expect(confirmedPostFrame).toContain("OPTIMISTIC_CHANNEL_POST");
      expect(confirmedPostFrame).not.toContain("sending…");
      expect(confirmedPostFrame.match(/OPTIMISTIC_CHANNEL_POST/g)?.length).toBe(1);

      // 2. Open th_opt_root (now the second row: Down, Enter) and send a thread reply while RPC is held -> appears immediately with sending…
      expect(tui.lastFrame()).toContain("▸ OPTIMISTIC_CHANNEL_POST");
      await keys(tui, DOWN, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#atlas  /  Existing kickoff post");
      tui.stdin.write("OPTIMISTIC_THREAD_REPLY\r");
      await tui.settle();
      const splitRight = () =>
        tui
          .lastFrame()
          .split("\n")
          .map((l) => l.split("│").at(-1) ?? l)
          .join("\n");
      expect(splitRight()).toContain("OPTIMISTIC_THREAD_REPLY");
      expect(splitRight()).toContain("sending…");

      // Resolve reply even BEFORE server readBoardThread reflects it -> sending… clears, reply stays visible once!
      const confirmedReply: BoardMessage = {
        id: "msg_real_reply",
        threadId: rootMsg.id,
        channel: "hq/atlas",
        by: { name: "you" },
        createdAt: "2026-11-20T08:06:00Z",
        text: "OPTIMISTIC_THREAD_REPLY",
      };
      resolveReply(confirmedReply);
      await tui.settle();
      await tui.settle();
      expect(splitRight()).toContain("OPTIMISTIC_THREAD_REPLY");
      expect(splitRight()).not.toContain("sending…");
      expect(splitRight().match(/OPTIMISTIC_THREAD_REPLY/g)?.length).toBe(1);

      // Now server catches up via board.activity -> STILL exactly one copy (zero duplicates!)
      replies.push(confirmedReply);
      backend.emit({ type: "board.activity", channel: "hq/atlas", threadId: rootMsg.id });
      await tui.settle();
      await tui.settle();
      expect(splitRight().match(/OPTIMISTIC_THREAD_REPLY/g)?.length).toBe(1);

      // 3. Rejected send rolls back optimistic reply, restores draft to composer, and shows error toast
      rejectNextReply = true;
      tui.stdin.write("WILL_FAIL_REPLY\r");
      await tui.settle();
      await tui.settle();
      const afterFail = tui.lastFrame();
      expect(afterFail).toContain("network offline");
      expect(afterFail).not.toContain("sending…");
      // Restored in composer (lines after the composer header), NOT stuck as a message in the thread stream
      const rightLines = splitRight().split("\n");
      const composerRuleIdx = rightLines.findIndex((l) => l.includes("Reply in this thread · #atlas"));
      expect(composerRuleIdx).toBeGreaterThan(0);
      const streamText = rightLines.slice(0, composerRuleIdx).join("\n");
      const composerText = rightLines.slice(composerRuleIdx).join("\n");
      expect(streamText).not.toContain("WILL_FAIL_REPLY");
      expect(composerText).toContain("WILL_FAIL_REPLY");
    } finally {
      tui.unmount();
    }
  });

  it("enables mouse wheel scrolling by default across the team's threads, an open thread and the list, and cancels F follow on wheel-up (meir 846)", async () => {
    // 1. Default pref is mouse: true, and HQ2_MOUSE=0 cleanly opts out
    const savedMouse = process.env.HQ2_MOUSE;
    try {
      delete process.env.HQ2_MOUSE;
      expect(loadTuiPrefs().mouse).toBe(true);
      process.env.HQ2_MOUSE = "0";
      expect(loadTuiPrefs().mouse).toBe(false);
    } finally {
      if (savedMouse === undefined) delete process.env.HQ2_MOUSE;
      else process.env.HQ2_MOUSE = savedMouse;
    }

    // 2. Render 140x32 with 30 teams (overflowing Sidebar), 25 channel posts, and 35 thread replies
    const teams = Array.from({ length: 30 }, (_, i) => ({
      id: `t-wheel-${i}`,
      name: `team-${String(i).padStart(2, "0")}`,
      boardChannel: `hq/team-${String(i).padStart(2, "0")}`,
      createdAt: "2026-11-20T08:00:00Z",
    }));
    const snap = makeSnapshot({ teams });
    snap.workspace!.lastConversationId = "team:t-wheel-0";

    const summaries: BoardThreadSummary[] = Array.from({ length: 35 }, (_, i) => ({
      id: `ch_post_${i}`,
      channel: "hq/team-00",
      authorLabel: i % 2 === 0 ? "alice" : "bob",
      isHuman: false,
      title: `CHAN_MSG_${String(i).padStart(2, "0")}`,
      preview: `CHAN_MSG_${String(i).padStart(2, "0")}`,
      rootText: `CHAN_MSG_${String(i).padStart(2, "0")} body line`,
      replyCount: i === 34 ? 35 : 0,
      labels: {},
      createdAt: new Date(Date.UTC(2026, 10, 20, 8, i, 0)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 10, 20, 8, i, 0)).toISOString(),
    }));
    const replies: BoardMessage[] = Array.from({ length: 35 }, (_, i) => ({
      id: `th_rep_${i}`,
      threadId: "ch_post_34",
      channel: "hq/team-00",
      by: { profile: "writer" },
      createdAt: new Date(Date.UTC(2026, 10, 20, 9, i, 0)).toISOString(),
      text: `THREAD_REP_${String(i).padStart(2, "0")} content`,
    }));

    const { backend } = makeBackend(snap, {
      listBoardThreads: async () => summaries,
      readBoardThread: async (tid) => ({
        root: {
          id: tid,
          channel: "hq/team-00",
          by: { profile: "alice" },
          createdAt: "2026-11-20T08:34:00Z",
          text: "CHAN_MSG_34 body line",
        },
        replies,
      }),
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 160, rows: 32 },
    );
    try {
      await tui.settle();
      await tui.settle();

      // The team's page lists the newest thread (post 34, 35 replies) first and lit; Enter from the empty box opens it
      expect(tui.lastFrame()).toContain("▸ CHAN_MSG_34");
      await keys(tui, "\r");
      await tui.settle();
      await tui.settle();
      expect(tui.lastFrame()).toContain("#team-00  /  CHAN_MSG_34 body line");

      // Enable F follow mode in the thread (Esc to reading, then F)
      await keys(tui, ESC, "F");
      await tui.settle();
      expect(tui.lastFrame()).toContain("FOLLOW");
      expect(tui.lastFrame()).toContain("THREAD_REP_34");

      // Wheel UP over the thread (col 125, row 10) -> scrolls up AND cancels F follow mode!
      for (let i = 0; i < 20; i++) {
        tui.stdin.write("\x1b[<64;125;10M");
      }
      await tui.settle();
      const afterThreadWheel = tui.lastFrame();
      expect(afterThreadWheel).toContain("Follow mode stopped");
      expect(afterThreadWheel).not.toContain("THREAD_REP_34");
      expect(afterThreadWheel).toContain("THREAD_REP_05");

      // Esc: back to the team's threads (reading, latest-started CHAN_MSG_34 at bottom), then wheel UP over that list (col 60, row 10) scrolls up
      await keys(tui, ESC);
      await tui.settle();
      const visibleThreads = () =>
        [...tui.lastFrame().matchAll(/CHAN_MSG_(\d\d)/g)].map((m) => Number(m[1]));
      expect(tui.lastFrame()).toContain("▸ CHAN_MSG_34");
      expect(Math.min(...visibleThreads())).toBeGreaterThan(20);
      for (let i = 0; i < 35; i++) {
        tui.stdin.write("\x1b[<64;60;10M");
      }
      await tui.settle();
      expect(tui.lastFrame()).not.toContain("CHAN_MSG_34");
      expect(Math.min(...visibleThreads())).toBeLessThan(20);
      // and wheel DOWN brings the latest-started thread back
      for (let i = 0; i < 60; i++) {
        tui.stdin.write("\x1b[<65;60;10M");
      }
      await tui.settle();
      expect(tui.lastFrame()).toContain("CHAN_MSG_34");

      // Esc again: the list. Wheel DOWN over it (col 10, row 10) -> reveals #team-29 at the bottom of the 30-team list!
      await keys(tui, ESC);
      await tui.settle();
      expect(tui.lastFrame()).toContain("LIST");
      expect(tui.lastFrame()).not.toContain("#team-29");
      for (let i = 0; i < 25; i++) {
        tui.stdin.write("\x1b[<65;10;10M");
      }
      await tui.settle();
      expect(tui.lastFrame()).toContain("#team-29");
    } finally {
      tui.unmount();
    }
  });

  it("focuses the composer synchronously on r, i, and Right so same-burst typing and bracketed paste never trigger READER commands (fable 867, astra 869)", async () => {
    const team = {
      id: "t-burst",
      name: "alpha",
      boardChannel: "hq/alpha",
      createdAt: "2026-12-06T10:00:00Z",
    };
    const ella = makeAgent("s-ella", "ella", { teamId: team.id, boardProfile: "alpha-ella" });
    const snap = makeSnapshot({ teams: [team], sessions: [ella] });
    snap.workspace!.lastConversationId = "team:t-burst";
    const root: BoardMessage = {
      id: "th_burst",
      channel: team.boardChannel,
      text: "Release thread",
      by: { profile: "alpha-ella" },
      createdAt: "2026-12-06T10:00:00Z",
    };
    const reply: BoardMessage = {
      id: "r_burst",
      threadId: root.id,
      channel: root.channel,
      text: "Context reply",
      by: { profile: "alpha-ella" },
      createdAt: "2026-12-06T10:01:00Z",
    };
    const summaries = buildThreadSummaries([root, reply]);

    for (const place of ["channel", "thread"] as const) {
      for (const trigger of ["r", "i", "\x1b[C"] as const) {
        for (const mode of ["typed", "paste", "pasteThenWait", "settled"] as const) {
          const sent = vi.fn(async () => null);
          const { backend } = makeBackend(snap, {
            listBoardThreads: async () => summaries,
            readBoardThread: async () => ({ root, replies: [reply] }),
            postBoardMessage: sent,
            replyBoardThread: sent,
          });
          const tui = await renderTui(
            <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
            { columns: 120, rows: 32 },
          );
          const body = mode.startsWith("paste") ? "hello עולם /? 20G" : "hello world";
          try {
            await tui.settle();
            await tui.settle();
            // The team has one thread, so it opens straight into it. Esc stops typing (reading the thread);
            // a second Esc steps back to the team's threads with the keyboard on that list.
            expect(tui.lastFrame()).toContain("#alpha  /  Release thread");
            await keys(tui, ESC);
            if (place === "channel") await keys(tui, ESC);
            expect(tui.lastFrame().split("\n").at(-1)).toContain("READING");
            if (place === "channel") expect(tui.lastFrame()).toContain("▸ Release thread");
            if (mode === "settled") {
              await keys(tui, trigger);
              tui.stdin.write(`${body}\r`);
            } else if (mode === "typed") {
              tui.stdin.write(`${trigger}${body}\r`);
            } else {
              tui.stdin.write(trigger);
              tui.paste(body);
              if (mode === "pasteThenWait") await tui.settle();
              tui.stdin.write("\r");
            }
            await tui.settle();
            // On the team's page r and i put the keyboard in the page's box (a new thread), while → opens the lit
            // thread: text typed in the same burst is held and lands in that thread's box.
            const expectedTarget =
              place === "thread" || trigger === "\x1b[C" ? root.id : team.boardChannel;
            expect(sent.mock.calls, `${place} ${JSON.stringify(trigger)} ${mode}`).toEqual([
              [expectedTarget, body],
            ]);
            expect(tui.lastFrame()).not.toContain("hq2 shortcuts");
          } finally {
            await tui.unmount();
          }
        }
      }
    }
  });

  it("hardens optimistic send across stale/early refreshes, intentional duplicates, null receipts, local failures, pending decision answers, and channel-scoped settlement retries (astra 881, 882, 883)", async () => {
    // 0. Unit check: 1-to-1 correlation keeps two intentional identical sends as 2 rows
    const baseIds = new Set(["root"]);
    const dupEntries = [
      {
        message: { id: "optimistic:1", channel: "hq/a", text: "MINTPEAR", createdAt: "2026-12-07T11:00:00Z", by: { name: "you" } },
        pending: true,
        baselineServerIds: baseIds,
      },
      {
        message: { id: "optimistic:2", channel: "hq/a", text: "MINTPEAR", createdAt: "2026-12-07T11:00:01Z", by: { name: "you" } },
        pending: true,
        baselineServerIds: baseIds,
      },
    ];
    expect(
      filterUnmatchedOptimisticEntries(dupEntries, [
        { id: "root", text: "root", isHuman: false },
        { id: "real-1", text: "MINTPEAR", isHuman: true },
      ]),
    ).toHaveLength(1);
    expect(
      filterUnmatchedOptimisticEntries(dupEntries, [
        { id: "root", text: "root", isHuman: false },
        { id: "real-1", text: "MINTPEAR", isHuman: true },
        { id: "real-2", text: "MINTPEAR", isHuman: true },
      ]),
    ).toHaveLength(0);

    const when = "2026-11-20T08:01:00Z";
    const teamA = { id: "t-hard-a", name: "atlas", boardChannel: "hq/atlas", createdAt: when };
    const teamB = { id: "t-hard-b", name: "zeta", boardChannel: "hq/zeta", createdAt: when };
    const hostMsg: BoardMessage = {
      id: "root_hard",
      text: "Initial root",
      channel: teamA.boardChannel,
      by: { profile: "atlas-ella" },
      createdAt: when,
    };
    const mkSummary = (m: BoardMessage): BoardThreadSummary => ({
      id: m.id,
      title: m.text,
      rootText: m.text,
      preview: m.text,
      channel: m.channel,
      authorLabel: m.by?.name ?? m.by?.profile ?? "ella",
      isHuman: !m.by?.profile,
      createdAt: m.createdAt,
      updatedAt: m.createdAt,
      labels: m.labels ?? {},
      replyCount: 0,
    });

    // 1. Receipt -> stale refresh -> fresh refresh (1 -> 1 -> 1) AND early publish -> receipt (1 -> 1 -> 1) in both channel & thread
    for (const where of ["channel", "thread"] as const) {
      for (const order of ["stale-after-receipt", "early-before-receipt"] as const) {
        const snap = makeSnapshot({
          teams: [teamA],
          sessions: [makeAgent("s1", "ella", { teamId: teamA.id, boardProfile: "atlas-ella" })],
        });
        snap.workspace!.lastConversationId = `team:${teamA.id}`;
        const roots: BoardMessage[] = [hostMsg];
        const replies: BoardMessage[] = [];
        let resolveWrite!: (m: BoardMessage | null) => void;
        const confirmed: BoardMessage = {
          id: `real-${where}-${order}`,
          threadId: where === "thread" ? hostMsg.id : undefined,
          channel: teamA.boardChannel,
          text: "MINTPEAR",
          by: { name: "you" },
          createdAt: "2026-12-07T11:31:00Z",
        };
        const writeFn = vi.fn(
          () =>
            new Promise<BoardMessage | null>((res) => {
              resolveWrite = res;
            }),
        );
        const { backend } = makeBackend(snap, {
          listBoardThreads: async () => roots.map(mkSummary),
          readBoardThread: async () => ({ root: hostMsg, replies: [...replies] }),
          postBoardMessage: writeFn,
          replyBoardThread: writeFn,
        });
        const tui = await renderTui(
          <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
          { columns: 156, rows: 38 },
        );
        try {
          await tui.settle();
          if (where === "thread") await keys(tui, ESC, "\r");
          const count = () => tui.lastFrame().split("MINTPEAR").length - 1;
          const refresh = async () => {
            backend.emit({ type: "board.activity", channel: teamA.boardChannel, threadId: hostMsg.id });
            await tui.settle();
            await tui.settle();
          };
          const expose = () => {
            (where === "thread" ? replies : roots).push(confirmed);
          };

          await keys(tui, "MINTPEAR\r");
          expect(count(), `${where} ${order} initial`).toBe(1);
          if (order === "stale-after-receipt") {
            resolveWrite(confirmed);
            await tui.settle();
            expect(count(), `${where} after receipt`).toBe(1);
            await refresh();
            expect(count(), `${where} after stale refresh`).toBe(1);
            expose();
            await refresh();
            expect(count(), `${where} after fresh refresh`).toBe(1);
          } else {
            expose();
            await refresh();
            expect(count(), `${where} early server echo`).toBe(1);
            resolveWrite(confirmed);
            await tui.settle();
            expect(count(), `${where} after late receipt`).toBe(1);
          }
        } finally {
          await tui.unmount();
        }
      }
    }

    // 2. Missing (null) receipt with absent stored message restores draft & shows unconfirmed warning (astra 881 #3)
    for (const where of ["channel", "thread"] as const) {
      const snap = makeSnapshot({
        teams: [teamA],
        sessions: [makeAgent("s1", "ella", { teamId: teamA.id, boardProfile: "atlas-ella" })],
      });
      snap.workspace!.lastConversationId = `team:${teamA.id}`;
      const { backend } = makeBackend(snap, {
        listBoardThreads: async () => [mkSummary(hostMsg)],
        readBoardThread: async () => ({ root: hostMsg, replies: [] }),
        postBoardMessage: vi.fn(async () => null),
        replyBoardThread: vi.fn(async () => null),
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        if (where === "thread") await keys(tui, ESC, "\r");
        await keys(tui, "MINTPEAR\r");
        await tui.settle();
        expect(tui.lastFrame()).toContain("MINTPEAR");
        expect(tui.lastFrame()).toContain("Delivery unconfirmed");
      } finally {
        await tui.unmount();
      }
    }

    // 3. Local write receipt ({ message }) survives a failed follow-up getLocalMessages read (astra 882)
    for (const where of ["channel", "thread"] as const) {
      const localRoot: BoardMessage = { ...hostMsg, id: "local_123", channel: `team:${teamA.id}` };
      const localAck: BoardMessage = {
        id: "local_ack",
        threadId: where === "thread" ? localRoot.id : undefined,
        channel: `team:${teamA.id}`,
        text: "MINTPEAR",
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:00Z",
      };
      const snap = makeSnapshot({
        teams: [teamA],
        sessions: [makeAgent("s1", "ella", { teamId: teamA.id })],
        boardConfigured: false,
      });
      snap.workspace!.lastConversationId = `team:${teamA.id}`;
      let failReads = false;
      const { backend } = makeBackend(snap, {
        getLocalMessages: vi.fn(async () => {
          if (failReads) throw new Error("read not available");
          return [localRoot];
        }),
        sendLocalConversationPost: vi.fn(async () => {
          failReads = true;
          return { message: localAck };
        }),
      });
      const tui = await renderTui(
        <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
        { columns: 156, rows: 38 },
      );
      try {
        await tui.settle();
        if (where === "thread") await keys(tui, ESC, "\r");
        await keys(tui, "MINTPEAR\r");
        await tui.settle();
        expect(tui.lastFrame()).toContain("MINTPEAR");
      } finally {
        await tui.unmount();
      }
    }

    // 4. Pending decision answer shows beneath the question while saving AND failed settlement never hijacks #zeta (astra 882, 883)
    const decisionSummary: BoardThreadSummary = {
      ...mkSummary(hostMsg),
      authorLabel: "atlas-ella",
      isHuman: false,
      labels: { status: "open", request: "decision" },
    };
    const decSnap = makeSnapshot({
      teams: [teamA, teamB],
      sessions: [
        makeAgent("s1", "ella", { teamId: teamA.id, boardProfile: "atlas-ella" }),
        makeAgent("s2", "wayne", { teamId: teamB.id, boardProfile: "zeta-wayne" }),
      ],
    });
    decSnap.workspace!.lastConversationId = `team:${teamA.id}`;
    let resolveAnswer!: (m: BoardMessage) => void;
    let rejectSettle!: (e: Error) => void;
    const replyBoardThread = vi.fn(
      () =>
        new Promise<BoardMessage>((res) => {
          resolveAnswer = res;
        }),
    );
    const markDecisionSettled = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          rejectSettle = rej;
        }),
    );
    const postBoardMessage = vi.fn(async (ch: string, text: string) => ({
      id: "zeta_msg",
      channel: ch,
      text,
      by: { name: "you" },
      createdAt: "2026-12-07T11:32:00Z",
    }));
    const { backend: decBackend } = makeBackend(decSnap, {
      listBoardThreads: async () => [decisionSummary],
      readBoardThread: async () => ({ root: hostMsg, replies: [] }),
      replyBoardThread,
      markDecisionSettled,
      postBoardMessage,
    });
    const decTui = await renderTui(
      <WorkspaceApp backend={decBackend} initialSnapshot={decSnap} cwd="/repo" />,
      { columns: 156, rows: 38 },
    );
    try {
      await decTui.settle();
      await decTui.settle();
      // #atlas has one thread, the decision: it opens straight into it and the reply there is the answer.
      expect(decTui.lastFrame()).toContain("Reply in this thread · #atlas");
      await keys(decTui, "MINTPEAR\r");
      // Pending answer text is visible directly beneath the question while saving (astra 882)
      expect(decTui.lastFrame()).toContain("MINTPEAR");
      expect(decTui.lastFrame()).toContain("sending…");

      // Switch to #zeta and type a draft there BEFORE settlement fails (astra 883)
      // ← from the empty box: the team's threads; ← again: the list; ↓ past ella to #zeta; → opens it.
      await keys(decTui, "\x1b[D", "\x1b[D", DOWN, DOWN, "\x1b[C", "LATERDRAFT");
      expect(decTui.lastFrame()).toContain("New thread in #zeta");
      expect(decTui.lastFrame()).toContain("LATERDRAFT");

      // Resolve reply, then fail BOTH settlement attempts -> #zeta MUST stay focused with LATERDRAFT intact!
      resolveAnswer({
        id: "dec_reply_real",
        threadId: hostMsg.id,
        channel: teamA.boardChannel,
        text: "MINTPEAR",
        by: { name: "you" },
        createdAt: "2026-12-07T11:31:00Z",
      });
      await decTui.settle();
      rejectSettle(new Error("settlement unavailable"));
      await decTui.settle();
      rejectSettle(new Error("settlement unavailable"));
      await decTui.settle();
      expect(decTui.lastFrame()).toContain("New thread in #zeta");
      expect(decTui.lastFrame()).toContain("LATERDRAFT");
      expect(decTui.lastFrame()).not.toContain("Answer posted — press Enter to retry settling decision");

      // Pressing Enter in #zeta delivers LATERDRAFT to #zeta (never hijacked by #atlas settlement!)
      await keys(decTui, "\r");
      await decTui.settle();
      expect(postBoardMessage).toHaveBeenCalledWith(teamB.boardChannel, "LATERDRAFT");
    } finally {
      await decTui.unmount();
    }
  });

  it("R14: pressing Enter with all team agents explicitly stopped confirms save only after persistence, keeps agents stopped, survives reopen, and preserves draft on failure", async () => {
    const team: Team = {
      id: "t_stopped_r14",
      name: "ops",
      boardChannel: "hq/ops",
      cwd: "/repo",
      createdAt: "2026-12-12T10:00:00Z",
    };
    const stoppedA = makeAgent("s_stop_a", "alpha", {
      teamId: team.id,
      desiredState: "stopped",
      status: "stopped",
    });
    const stoppedB = makeAgent("s_stop_b", "beta", {
      teamId: team.id,
      desiredState: "stopped",
      status: "stopped",
    });
    const convId = `team:${team.id}`;
    const snap = makeSnapshot({
      boardConfigured: false,
      teams: [team],
      sessions: [stoppedA, stoppedB],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: convId,
      },
    });

    const startSessionSpy = vi.fn(async () => {});
    let resolveSave!: (val: unknown) => void;
    let rejectSave!: (err: Error) => void;
    let attempt = 0;
    const persistedMessages: LocalConversationMessage[] = [];
    const sendLocalConversationPost = vi.fn(
      (params: { conversationId: string; text: string }) =>
        new Promise<unknown>((resolve, reject) => {
          attempt += 1;
          if (attempt === 1) {
            resolveSave = resolve;
          } else {
            rejectSave = reject;
          }
          void params;
        }),
    );

    const { backend } = makeBackend(snap, {
      sendLocalConversationPost: sendLocalConversationPost as never,
      getLocalMessages: async () => [...persistedMessages],
      startSession: startSessionSpy,
    });

    const tui = await renderTui(
      <WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />,
      { columns: 140, rows: 32 },
    );
    try {
      await tui.settle();
      // Before pressing Enter, composer does NOT falsely claim "message saved"
      expect(tui.lastFrame()).toContain("No agent running · message will be saved");
      expect(tui.lastFrame()).not.toContain("No agent is running — message saved");

      // Type message and press Enter
      await keys(tui, "Save while all stopped", "\r");
      await tui.settle();
      expect(sendLocalConversationPost).toHaveBeenCalledTimes(1);
      // While persistence RPC is still in-flight, NEVER show the "message saved" toast yet!
      expect(tui.lastFrame()).not.toContain("No agent is running — message saved");
      expect(startSessionSpy).not.toHaveBeenCalled();

      // Confirm daemon persisted both workspace message and heldRoleMessages
      const savedMsg: LocalConversationMessage = {
        id: "local_r14_1",
        channel: team.boardChannel,
        text: "Save while all stopped",
        createdAt: "2026-12-12T10:01:00Z",
        by: { name: "you" },
        localOnly: true,
        roleDelivery: { conversationId: convId, channel: team.boardChannel },
      };
      persistedMessages.push(savedMsg);
      const undeliveredReason =
        "No agent is running — message saved; start one with `hq2 start alpha` (or `hq2 team start ops`).";
      const updatedSnap: DaemonSnapshot = {
        ...snap,
        heldRoleMessages: [
          {
            id: "held_r14_1",
            conversationId: convId,
            channel: team.boardChannel,
            threadId: savedMsg.id,
            sourceMessageId: savedMsg.id,
            author: "you",
            summary: savedMsg.text,
            text: savedMsg.text,
            createdAt: savedMsg.createdAt,
            receivedAt: savedMsg.createdAt,
            isHuman: true,
          },
        ],
        workspace: {
          ...snap.workspace!,
          localConversations: {
            [convId]: {
              conversationId: convId,
              messages: [...persistedMessages],
              updatedAt: savedMsg.createdAt,
            },
          },
        },
      };
      backend.emit({ type: "snapshot", snapshot: updatedSnap });
      resolveSave({
        message: {
          ...savedMsg,
          hq2Delivery: {
            deliveredSessionIds: [],
            steeredSessionIds: [],
            queuedSessionIds: [],
            held: true,
            undeliveredReason,
          },
        },
        deliveredSessionIds: [],
        steeredSessionIds: [],
        queuedSessionIds: [],
        stoppedTargetNames: ["alpha"],
        held: true,
        undeliveredReason,
      });
      await tui.settle();

      // Saved toast appears ONLY after persistence confirmed; agents stayed stopped!
      expect(tui.lastFrame()).toContain("No agent is running — message saved");
      expect(startSessionSpy).not.toHaveBeenCalled();

      // Failed persistence MUST preserve composer text and show error (never "saved")!
      await keys(tui, "Must keep on failure", "\r");
      await tui.settle();
      expect(sendLocalConversationPost).toHaveBeenCalledTimes(2);
      rejectSave(new Error("Disk full saving workspace.json"));
      await tui.settle();
      expect(tui.lastFrame()).toContain("Disk full saving workspace.json");
      expect(tui.lastFrame()).toContain("Must keep on failure");

      // Reopening the TUI shows both the saved message in the team AND the undelivered_message Activity item!
      const reopenedSnap: DaemonSnapshot = {
        ...updatedSnap,
        workspace: { ...updatedSnap.workspace!, lastConversationId: "activity" },
      };
      const tuiReopened = await renderTui(
        <WorkspaceApp
          backend={makeBackend(reopenedSnap, { getLocalMessages: async () => [...persistedMessages] }).backend}
          initialSnapshot={reopenedSnap}
          cwd="/repo"
        />,
        { columns: 140, rows: 32 },
      );
      try {
        await tuiReopened.settle();
        expect(tuiReopened.lastFrame()).toContain("Save while all stopped");
        expect(tuiReopened.lastFrame()).toContain("undelivered");
      } finally {
        await tuiReopened.unmount();
      }
    } finally {
      await tui.unmount();
    }
  });

  it("R14 (A102@2): both channel and thread local composers thread idempotencyKey cleanly across normal sends, lost-before-save, lost-after-save retries, intentional duplicates, and edited restores", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "hq2-r14-a102v2-"));
    const team: Team = {
      id: "t_r14_idem",
      name: "ops",
      boardChannel: "hq/ops",
      cwd: "/repo",
      createdAt: "2026-12-12T10:00:00Z",
    };
    const elsewhereTeam: Team = {
      id: "t_r14_elsewhere",
      name: "elsewhere",
      boardChannel: "hq/elsewhere",
      cwd: "/repo",
      createdAt: "2026-12-12T10:00:01Z",
    };
    const convId = `team:${team.id}`;
    const stoppedA = makeAgent("s_idem_a", "alpha", {
      teamId: team.id,
      desiredState: "stopped",
      status: "stopped",
    });
    const stoppedB = makeAgent("s_idem_b", "beta", {
      teamId: team.id,
      desiredState: "stopped",
      status: "stopped",
    });
    writeFileSync(
      join(tmpHome, "state.json"),
      JSON.stringify(
        {
          version: 1,
          teams: [team, elsewhereTeam],
          sessions: [stoppedA, stoppedB],
          hosts: [],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(join(tmpHome, "config.json"), JSON.stringify({}, null, 2), "utf8");

    const daemon = new Hq2Daemon({
      hq2Home: tmpHome,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });

    type FaultMode = "none" | "lost-before-save" | "lost-after-save";
    let nextFault: FaultMode = "none";
    const recordedCalls: Array<{
      conversationId: string;
      threadId?: string;
      text: string;
      idempotencyKey?: string;
    }> = [];

    const makeLiveSnapshot = (): DaemonSnapshot => {
      const s = daemon.getSnapshot();
      return {
        ...s,
        boardConfigured: false,
        workspace: {
          ...(s.workspace ?? createEmptyWorkspaceState()),
          lastConversationId: convId,
        },
      };
    };

    try {
      // Seed two local thread roots so the team stays on the channel view (avoiding single-thread
      // auto-landing) and we genuinely test BOTH the channel composer and the thread composer!
      const seedRoot = daemon.workspaceStore.appendLocalMessage(convId, {
        channel: team.boardChannel,
        text: "Seed thread root",
        by: { name: "you" },
      });
      daemon.workspaceStore.appendLocalMessage(convId, {
        channel: team.boardChannel,
        text: "Second seed thread",
        by: { name: "you" },
      });

      const runComposerCases = async (surface: "channel" | "thread") => {
        recordedCalls.length = 0;
        const beforeMessages = daemon.workspaceStore.getLocalMessages(convId).length;
        const beforeHeld = (daemon.getSnapshot().heldRoleMessages ?? []).length;

        const initSnap = makeLiveSnapshot();
        const { backend } = makeBackend(initSnap, {
          getSnapshot: async () => makeLiveSnapshot(),
          getLocalMessages: async (cid) => daemon.workspaceStore.getLocalMessages(cid),
          sendLocalConversationPost: async (params) => {
            recordedCalls.push({ ...params });
            const mode = nextFault;
            nextFault = "none";
            if (mode === "lost-before-save") {
              throw new Error("RPC dropped before daemon write");
            }
            const res = await daemon.sendLocalConversationPost(params);
            backend.emit({ type: "snapshot", snapshot: makeLiveSnapshot() });
            if (mode === "lost-after-save") {
              throw new Error("RPC response lost after daemon write");
            }
            return res;
          },
        });

        const tui = await renderTui(
          <WorkspaceApp backend={backend} initialSnapshot={initSnap} cwd="/repo" />,
          { columns: 140, rows: 34 },
        );
        try {
          await tui.settle();
          if (surface === "thread") {
            // Open the seeded local thread explicitly via Ctrl+K (focusing panel-composer)
            await keys(tui, CTRL_K, ..."Seed thread root", "\r");
            await tui.settle();
            await tui.settle();
            expect(tui.lastFrame()).toContain("Reply in this thread");
          }

          // 1. Normal send + intentional identical send -> 2 distinct messages, 2 distinct idempotencyKeys
          await keys(tui, "Alpha ping", "\r");
          await tui.settle();
          await keys(tui, "Alpha ping", "\r");
          await tui.settle();

          expect(recordedCalls).toHaveLength(2);
          expect(recordedCalls[0]!.idempotencyKey).toBeTruthy();
          expect(recordedCalls[1]!.idempotencyKey).toBeTruthy();
          expect(recordedCalls[1]!.idempotencyKey).not.toBe(recordedCalls[0]!.idempotencyKey);
          if (surface === "thread") {
            expect(recordedCalls[0]!.threadId).toBe(seedRoot.id);
            expect(recordedCalls[1]!.threadId).toBe(seedRoot.id);
          }
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 2);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 2);

          // 2. Lost-before-save + retry (1 msg, 1 held, reused key) + intentional identical send (2 msgs, fresh key)
          nextFault = "lost-before-save";
          await keys(tui, "Before save msg", "\r");
          await tui.settle();
          expect(tui.lastFrame()).toContain("RPC dropped before daemon write");
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 2);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 2);

          // Press Enter to retry untouched restored draft -> reuses exact same idempotencyKey!
          await keys(tui, "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(4);
          expect(recordedCalls[3]!.idempotencyKey).toBe(recordedCalls[2]!.idempotencyKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 3);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 3);

          // Subsequent intentional identical send -> fresh idempotencyKey, creates another message!
          await keys(tui, "Before save msg", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(5);
          expect(recordedCalls[4]!.idempotencyKey).not.toBe(recordedCalls[3]!.idempotencyKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 4);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 4);

          // 3. Lost-after-save + retry (1 msg, 1 held, reused key) + intentional identical send (2 msgs, fresh key)
          nextFault = "lost-after-save";
          await keys(tui, "After save msg", "\r");
          await tui.settle();
          expect(tui.lastFrame()).toContain("RPC response lost after daemon write");
          // Daemon persisted 1 message + 1 held entry before response dropped
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 5);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 5);

          // Press Enter to retry untouched restored draft -> reuses idempotencyKey -> STILL 1 msg, 1 held!
          await keys(tui, "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(7);
          expect(recordedCalls[6]!.idempotencyKey).toBe(recordedCalls[5]!.idempotencyKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 5);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 5);

          // Subsequent intentional identical send -> fresh idempotencyKey -> creates second message!
          await keys(tui, "After save msg", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(8);
          expect(recordedCalls[7]!.idempotencyKey).not.toBe(recordedCalls[6]!.idempotencyKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 6);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 6);

          // 4. Editing a restored draft (even Backspace + retype same char!) mints a fresh idempotencyKey!
          nextFault = "lost-after-save";
          await keys(tui, "Edit restoreX", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(9);
          const failedKey = recordedCalls[8]!.idempotencyKey;
          // User edits restored draft (Backspace 'X' then retype 'X') -> clears pending submission key!
          await keys(tui, "\x7f", "X", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(10);
          expect(recordedCalls[9]!.text).toBe("Edit restoreX");
          expect(recordedCalls[9]!.idempotencyKey).not.toBe(failedKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 8);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 8);

          // 5. Navigating away via Ctrl+K and returning preserves the retry idempotencyKey for the untouched draft (A102@3)!
          nextFault = "lost-after-save";
          await keys(tui, "Switch retry msg", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(11);
          const navFailedKey = recordedCalls[10]!.idempotencyKey;
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 9);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 9);

          await keys(tui, CTRL_K, ..."elsewhere", "\r");
          await tui.settle();
          expect(tui.lastFrame()).toContain("New thread in #elsewhere");
          await keys(tui, CTRL_K, ...team.name, "\r");
          await tui.settle();
          if (surface === "thread" && !tui.lastFrame().includes("Reply in this thread")) {
            await keys(tui, CTRL_K, ..."Seed thread root", "\r");
            await tui.settle();
          }
          expect(tui.lastFrame()).toContain("Switch retry msg");
          await keys(tui, "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(12);
          expect(recordedCalls[11]!.idempotencyKey).toBe(navFailedKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 9);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 9);

          // Subsequent intentional identical send after navigation retry -> fresh idempotencyKey!
          await keys(tui, "Switch retry msg", "\r");
          await tui.settle();
          expect(recordedCalls).toHaveLength(13);
          expect(recordedCalls[12]!.idempotencyKey).not.toBe(navFailedKey);
          expect(daemon.workspaceStore.getLocalMessages(convId)).toHaveLength(beforeMessages + 10);
          expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(beforeHeld + 10);
        } finally {
          await tui.unmount();
        }
      };

      await runComposerCases("channel");
      await runComposerCases("thread");
    } finally {
      await daemon.shutdown();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("Batch J N12 & R8: Ctrl+K selecting a team opens the channel (not last thread), and Welcome wraps cleanly at 80x24 without mid-word breaks", async () => {
    // 1. N12: Ctrl+K team pick posts channel root; explicit thread pick posts thread reply
    const atlas = {
      id: "t_atlas_n12",
      name: "atlas",
      boardChannel: "hq/atlas",
      cwd: "/repo",
      createdAt: "2026-12-01T12:00:00Z",
    };
    const other = { ...atlas, id: "t_other_n12", name: "other", boardChannel: "hq/other" };
    const conversationId = `team:${atlas.id}`;
    const snap = makeSnapshot({
      teams: [atlas, other],
      boardConfigured: false,
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: conversationId },
    });
    const roots = ["March agenda", "April forecast"].map((text, i) => ({
      id: `local_n12_${i}`,
      text,
      localOnly: true as const,
      by: { name: "you" },
      channel: atlas.boardChannel,
      createdAt: atlas.createdAt,
    }));
    const send = vi.fn<NonNullable<WorkspaceRedesignBackend["sendLocalConversationPost"]>>(
      async (params) => ({
        message: { ...roots[0]!, ...params, id: `local_new_${params.text}` },
        deliveredSessionIds: [],
        queuedSessionIds: [],
      }),
    );
    const { backend } = makeBackend(snap, {
      getLocalMessages: async (cid) => (cid === conversationId ? roots : []),
      sendLocalConversationPost: send,
    });
    const tui = await renderTui(<WorkspaceApp backend={backend} initialSnapshot={snap} cwd="/repo" />, {
      columns: 140,
      rows: 34,
    });
    const select = (query: string) => keys(tui, CTRL_K, ...query, "\r");
    try {
      await tui.settle();
      await select("March agenda");
      expect(tui.lastFrame()).toContain("Reply in this thread");
      await select("#other");
      await select("#atlas");
      await keys(tui, "New channel topic", "\r");
      await select("April forecast");
      await keys(tui, "Reply about April", "\r");
      expect(send.mock.calls.map(([p]) => [p.text, p.conversationId, p.threadId ?? null])).toEqual([
        ["New channel topic", conversationId, null],
        ["Reply about April", conversationId, roots[1]!.id],
      ]);
    } finally {
      await tui.unmount();
    }

    // 2. R8: Welcome screen at 80x24 with no CLIs installed wraps cleanly at word boundaries
    const emptySnap = makeSnapshot({
      teams: [],
      sessions: [],
      boardConfigured: false,
      harnesses: [
        { id: "claude", name: "Claude Code", binary: "claude", available: false, source: "builtin" },
        { id: "codex", name: "Codex CLI", binary: "codex", available: false, source: "builtin" },
      ],
    });
    const { backend: emptyBackend } = makeBackend(emptySnap);
    const smallTui = await renderTui(
      <WorkspaceApp backend={emptyBackend} initialSnapshot={emptySnap} cwd="/repo" />,
      { columns: 80, rows: 24 },
    );
    try {
      await smallTui.settle();
      const frame = smallTui.lastFrame();
      expect(frame).toContain("Welcome to hq2.");
      expect(frame).toContain("@anthropic-ai/claude-code");
      expect(frame).toContain("@openai/codex.");
      expect(frame).toContain("automatically.");
      expect(frame).toContain("New team");
    } finally {
      await smallTui.unmount();
    }
  });
});
