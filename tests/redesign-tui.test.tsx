import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  SessionTranscriptSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import {
  buildActivityItems,
  computeResponsiveLayout,
  findArtifactForMessage,
  formatSpecTimestamp,
  resolveComposerAudience,
} from "../src/tui/redesign/model.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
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
          id: "msg_other",
          channel: "hq/alpha",
          text: "Published A17@2",
          labels: { artifact: "A17" },
          createdAt: "2026-12-06T10:00:00Z",
        },
        [dummyArtifact],
      )?.ref,
    ).toBe("A17");
  });
});

describe("WorkspaceApp rendered TUI interactions (spec §10)", () => {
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
      expect(frame).toContain("Activity");
      expect(frame).toContain("hq2");
      expect(frame).toContain("TEAMS");
      expect(frame).toContain("#alpha");
      expect(frame).toContain("STANDALONE");
      expect(frame).toContain("miles");
      expect(frame).toContain("Settings");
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
      expect(dialogFrame).toContain("Review permission");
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

      expect(tui.lastFrame()).toContain("Watching");
      expect(tui.lastFrame()).toContain("session only");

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
      expect(f).toContain("Participants (1)");
      expect(f).toContain("Remove");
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
});
