import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRouter, type CommandRunner } from "../src/daemon/board-router.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  PendingWorkCleanupRequest,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { SettingsModal } from "../src/tui/modals/SettingsModal.js";
import { TeamSettingsModal } from "../src/tui/modals/TeamSettingsModal.js";
import { AgentSessionPane } from "../src/tui/redesign/AgentSessionPane.js";
import { buildActivityItems, computeResponsiveLayout } from "../src/tui/redesign/model.js";
import { Sidebar, sidebarItemMatchesTarget, type SidebarItem } from "../src/tui/redesign/Sidebar.js";
import { ThreadDrawer } from "../src/tui/redesign/SidePanels.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const TEAM: Team = {
  id: "team-hq2",
  name: "hq2-improve",
  boardChannel: "hq/hq2-improve",
  subagents: "on",
  ephemeralSubagents: "inherit",
  createdAt: "2026-12-08T09:00:00Z",
};

const FABLE: AgentSession = {
  id: "sess-fable",
  name: "fable",
  teamId: TEAM.id,
  boardProfile: "hq2-improve-fable",
  host: "local",
  harness: "claude",
  model: "claude-opus-5-5",
  settings: {},
  cwd: "/repo/hq",
  tmuxSession: "hq2-fable",
  runtimeMode: "protocol",
  desiredState: "running",
  status: "working",
  attachedClients: 0,
  queuedWakeups: [],
  restartCountWindow: [],
  createdAt: "2026-12-08T09:00:00Z",
  lastActivityAt: "2026-12-08T10:00:00Z",
};

const ASTRA: AgentSession = {
  ...FABLE,
  id: "sess-astra",
  name: "astra",
  boardProfile: "hq2-improve-astra",
  harness: "codex",
  model: "gpt-6.2-astra",
  tmuxSession: "hq2-astra",
  status: "completed",
};

const SOLO: AgentSession = {
  ...FABLE,
  id: "sess-solo",
  name: "solo",
  teamId: undefined,
  boardProfile: "solo",
  tmuxSession: "hq2-solo",
  status: "working",
};

const PERM_REQ: PendingInteraction = {
  id: "perm-w1",
  kind: "permission",
  toolName: "Bash",
  title: "Allow Bash?",
  detail: "bun test tests/team-helpers-ui.test.tsx",
  options: [
    { id: "allow", label: "Approve once", decision: "allow" },
    { id: "deny", label: "Refuse", decision: "deny" },
  ],
  requestedAt: "2026-12-08T10:05:00Z",
};

function makeTeamHelper(
  id: string,
  title: string,
  overrides: Partial<AgentSession> = {},
  workOverrides: Partial<NonNullable<AgentSession["work"]>> = {},
): AgentSession {
  return {
    id,
    name: id,
    kind: "work",
    title,
    teamId: TEAM.id,
    host: "local",
    harness: "claude",
    model: "claude-sonnet-4-6",
    settings: { model: "claude-sonnet-4-6", effort: "medium" },
    cwd: `/tmp/wt/${id}`,
    branch: `hq2-work/${id}`,
    tmuxSession: `hq2-work-${id}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "working",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-08T10:00:00Z",
    lastActivityAt: "2026-12-08T10:05:00Z",
    work: {
      workId: id,
      ownerSessionId: FABLE.id,
      ownerName: "fable",
      threadId: "th-issue-1",
      channel: TEAM.boardChannel,
      helperChannel: "hq/hq2-improve-helpers",
      helperThreadId: `th-helper-${id}`,
      title,
      brief: `Work on ${title}`,
      worktreePath: `/tmp/wt/${id}`,
      branch: `hq2-work/${id}`,
      baseRef: "main",
      state: "running",
      subagentsAllowed: true,
      passSeq: 2,
      activePass: {
        passSeq: 2,
        requesterSessionId: ASTRA.id,
        requesterName: "astra",
        requesterKind: "agent",
        issueThreadId: "th-issue-1",
        acceptedAt: "2026-12-08T10:03:00Z",
      },
      ...workOverrides,
    },
    ...overrides,
  };
}

function makeStandaloneHelper(id: string, title: string): AgentSession {
  return {
    id,
    name: id,
    kind: "work",
    title,
    teamId: undefined,
    host: "local",
    harness: "claude",
    model: "claude-sonnet-4-6",
    settings: { effort: "low" },
    cwd: `/tmp/wt/${id}`,
    branch: `hq2-work/${id}`,
    tmuxSession: `hq2-work-${id}`,
    runtimeMode: "protocol",
    desiredState: "running",
    status: "working",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-08T10:00:00Z",
    lastActivityAt: "2026-12-08T10:05:00Z",
    work: {
      workId: id,
      ownerSessionId: SOLO.id,
      ownerName: "solo",
      title,
      brief: `Standalone work: ${title}`,
      worktreePath: `/tmp/wt/${id}`,
      branch: `hq2-work/${id}`,
      baseRef: "main",
      state: "running",
      subagentsAllowed: true,
      passSeq: 1,
    },
  };
}

function makeSnapshot(
  sessions: AgentSession[],
  overrides: Partial<DaemonSnapshot> = {},
): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams: [TEAM],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [
      { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
      { id: "codex", name: "Codex", available: true, binary: "codex", source: "builtin" },
    ],
    boardConfigured: true,
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    ...overrides,
  };
}

function makeBackend(
  snapshot: DaemonSnapshot,
  opts: {
    threads?: BoardThreadSummary[];
    threadsById?: Record<string, BoardThread>;
    transcripts?: Record<string, SessionTranscriptSnapshot>;
    onReplyThread?: (threadId: string, text: string) => void;
    onSendInput?: (sessionId: string, text: string) => void;
    onRespondWorkCleanup?: (params: { requestId: string; action: "remove" | "keep"; host?: string }) => Promise<{ ok: boolean; removed: boolean; workId?: string; reason?: string }>;
    emitRef?: { current: ((evt: DaemonEvent) => void) | null };
  } = {},
): WorkspaceRedesignBackend {
  let currentSnap = snapshot;
  return {
    getSnapshot: async () => currentSnap,
    subscribe: (listener) => {
      if (opts.emitRef) {
        opts.emitRef.current = (evt) => {
          if (evt.type === "snapshot") currentSnap = evt.snapshot;
          listener(evt);
        };
      }
      return () => {
        if (opts.emitRef) opts.emitRef.current = null;
      };
    },
    capturePane: async () => "",
    getTranscript: async (sessionId) =>
      opts.transcripts?.[sessionId] ?? {
        sessionId,
        items: [],
        queuedMessages: [],
      },
    sendInput: async (sessionId, text) => {
      opts.onSendInput?.(sessionId, text);
      return { delivered: true, queued: false, steered: false };
    },
    respondInteraction: async () => ({ ok: true }),
    respondWorkCleanup: async (params) =>
      opts.onRespondWorkCleanup ? opts.onRespondWorkCleanup(params) : { ok: true, removed: false },
    updateTeamSettings: async (params) => ({
      ...TEAM,
      ephemeralMaxPerTeam: params.ephemeralMaxPerTeam ?? undefined,
    }),
    createSession: async () => FABLE,
    createTeam: async () => ({ team: TEAM, sessions: [FABLE] }),
    addTeamMember: async () => FABLE,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => FABLE,
    listTemplates: async () => [],
    listBoardThreads: async () => opts.threads ?? [],
    readBoardThread: async (tid) => opts.threadsById?.[tid] ?? null,
    replyBoardThread: async (tid, text) => {
      opts.onReplyThread?.(tid, text);
      return {
        id: `msg-reply-${Date.now()}`,
        threadId: tid,
        channel: "hq/hq2-improve-helpers",
        text,
        createdAt: new Date().toISOString(),
        by: { name: "you" },
      };
    },
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    invokePluginRpc: async () => ({}),
    openInIde2: async () => {},
    attachSession: async () => {},
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("A32 Part 2: Helpers as a team resource (UI)", () => {
  it("1 & 2. Sidebar Helpers (N) expanded by default, no team-member suffix, collapse preserves gold '1 needs you', done helpers leave", async () => {
    const wPerm = makeTeamHelper(
      "w101",
      "fix auth token",
      {
        status: "waiting_for_input",
        pendingInteraction: PERM_REQ,
        pendingInteractions: [PERM_REQ],
      },
      { state: "running" },
    );
    const wReview = makeTeamHelper(
      "w102",
      "audit docs",
      { status: "completed" },
      { state: "review" },
    );
    const snap = makeSnapshot([FABLE, ASTRA, wPerm, wReview], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const emitRef: { current: ((evt: DaemonEvent) => void) | null } = { current: null };
    const backend = makeBackend(snap, { emitRef });

    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frameExpanded = tui.lastFrame();
    expect(frameExpanded).toContain("#hq2-improve");
    expect(frameExpanded).toContain("Helpers (2)");
    expect(frameExpanded).toContain("fix auth");
    expect(frameExpanded).toContain("audit docs");
    // Helper sidebar row uses consistent "needs you" in T.warn (never "permission" / "question" badges)
    const sidebarCol = frameExpanded
      .split("\n")
      .map((line) => line.split("│")[0] ?? "")
      .join("\n");
    expect(sidebarCol).toContain("needs you");
    expect(sidebarCol).not.toContain("permission");
    expect(sidebarCol).toContain("review");
    const helperRowSpans = tui
      .spans()
      .find((line) => line.map((s) => s.text).join("").includes("fix aut"));
    expect(helperRowSpans?.find((s) => s.text.includes("needs you"))?.fg).toBe("warn");
    // No per-agent `· N helpers` suffix on team members
    expect(frameExpanded).not.toContain("working · 1 helper");
    expect(frameExpanded).not.toContain("working · 2 helpers");

    // Move focus to sidebar (Esc -> Esc on team page), move down to Helpers (2) header, toggle collapse with Space
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    // Currently on #hq2-improve (idx 2): down -> fable (3) -> astra (4) -> Helpers (2) (5)
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();

    const frameCollapsed = tui.lastFrame();
    expect(frameCollapsed).toContain("Helpers (2)");
    expect(frameCollapsed).toContain("1 needs you");
    expect(frameCollapsed).not.toContain("audit docs");

    // Verify "1 needs you" on the collapsed Helpers (2) row renders in gold T.warn
    const helpersLineSpans = tui
      .spans()
      .find((line) => line.map((s) => s.text).join("").includes("Helpers (2)"));
    expect(helpersLineSpans).toBeDefined();
    const warnSpan = helpersLineSpans?.find((s) => s.text.includes("1 needs you"));
    expect(warnSpan?.fg).toBe("warn");

    // Re-expand with Enter
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("audit docs");

    // Mark both helpers done -> Helpers (N) section disappears completely
    const doneSnap = makeSnapshot([
      FABLE,
      ASTRA,
      makeTeamHelper("w101", "fix auth token", { status: "completed", pendingInteraction: null, pendingInteractions: [] }, { state: "done" }),
      makeTeamHelper("w102", "audit docs", { status: "completed" }, { state: "done" }),
    ]);
    emitRef.current?.({ type: "snapshot", snapshot: doneSnap });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Helpers (");
    expect(tui.lastFrame()).not.toContain("audit docs");

    // Also verify sidebarItemMatchesTarget highlights the helper row
    const helperItem: SidebarItem = {
      kind: "helper",
      session: wReview,
      teamId: TEAM.id,
      title: "audit docs",
      awaiting: 0,
      state: { word: "review", tone: "muted" },
    };
    expect(
      sidebarItemMatchesTarget(helperItem, {
        kind: "session",
        sessionId: wReview.id,
        returnTo: { kind: "team", teamId: TEAM.id },
      }),
    ).toBe(true);
  });

  it("3. Selecting a team helper opens companion thread + live session side-by-side at 120x36 and toggles cleanly at 80x24; team member AgentSessionPane has NO Helpers panel", async () => {
    const w1 = makeTeamHelper("w201", "wire team helpers");
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w201",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: wire team helpers in UI",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [
        {
          id: "m-h1",
          threadId: "th-helper-w201",
          channel: "hq/hq2-improve-helpers",
          text: "Pass 2 in progress for astra.",
          createdAt: "2026-12-08T10:03:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
      ],
    };
    const issueThread: BoardThreadSummary = {
      id: "th-issue-1",
      channel: TEAM.boardChannel,
      title: "A32 Helpers as a team resource",
      preview: "Working on Part 2",
      authorLabel: "you",
      isHuman: true,
      labels: {},
      replyCount: 1,
      createdAt: "2026-12-08T09:30:00Z",
      updatedAt: "2026-12-08T10:00:00Z",
    };
    const issueThread2: BoardThreadSummary = {
      id: "th-issue-2",
      channel: TEAM.boardChannel,
      title: "Second team thread",
      preview: "Keeps team page on list",
      authorLabel: "you",
      isHuman: true,
      labels: {},
      replyCount: 0,
      createdAt: "2026-12-08T09:40:00Z",
      updatedAt: "2026-12-08T09:40:00Z",
    };
    const transcripts: Record<string, SessionTranscriptSnapshot> = {
      w201: {
        sessionId: "w201",
        items: [
          {
            id: "ti-1",
            kind: "assistant",
            text: "Running live helper transcript check.",
            timestamp: "2026-12-08T10:04:00Z",
          },
        ],
        queuedMessages: [],
      },
    };
    const replied: Array<{ threadId: string; text: string }> = [];
    const directInputs: Array<{ sessionId: string; text: string }> = [];
    const snap = makeSnapshot([FABLE, ASTRA, w1], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const backend = makeBackend(snap, {
      threads: [issueThread, issueThread2],
      threadsById: { "th-helper-w201": helperThread },
      transcripts,
      onReplyThread: (threadId, text) => replied.push({ threadId, text }),
      onSendInput: (sessionId, text) => directInputs.push({ sessionId, text }),
    });

    // 120x36: select helper from sidebar -> ThreadDrawer + AgentSessionPane side-by-side!
    const layout120 = computeResponsiveLayout(120, 36, true, false, "thread", null, true);
    expect(layout120.showPanel).toBe(true);
    expect(layout120.showMain).toBe(true);
    expect(layout120.panelWidth).toBeGreaterThanOrEqual(48);
    expect(layout120.mainWidth).toBeGreaterThanOrEqual(48);

    const tui120 = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui120.unmount());
    await tui120.settle();

    // Go to sidebar: Esc -> Esc, down to fable -> astra -> Helpers (1) -> wire team helpers -> Enter
    tui120.stdin.write("\x1b");
    await tui120.settle();
    tui120.stdin.write("\x1b");
    await tui120.settle();
    for (let i = 0; i < 4; i++) {
      tui120.stdin.write("\x1b[B");
      await tui120.settle();
    }
    tui120.stdin.write("\r");
    await tui120.settle();
    await tui120.settle();

    const splitFrame = tui120.lastFrame();
    // Companion thread pane content & single reply box (no duplicate composer on AgentSessionPane)
    expect(splitFrame).toContain("Pass 2 in progress for astra.");
    expect(splitFrame).toContain("#hq2-improve-helpers");
    expect(splitFrame).toContain("Reply in helper thread");
    expect(splitFrame).not.toContain("Message helper");
    // Live session pane content + metadata bar: status intact, issue title shown instead of raw ID
    expect(splitFrame).toContain("Running live helper transcript check.");
    expect(splitFrame).toContain("started by fable");
    expect(splitFrame).toContain("pass 2 · for astra");
    expect(splitFrame).toContain('issue "A32 Helpers as a team');
    expect(splitFrame).not.toContain("issue th-issue-1");
    expect(splitFrame).toContain("hq2-work/w201");
    // Status word must NEVER be truncated mid-word on the paired 120x36 header
    const splitHeaderLine = splitFrame.split("\n")[0] ?? "";
    expect(splitHeaderLine).toContain("· working");
    expect(splitHeaderLine).not.toMatch(/·\s+work(?!ing\b)/);
    expect(splitFrame).not.toContain("#hq2-improve/interrupt");

    // Human replies from helper view -> posts into helperThreadId, NEVER sendInput privately!
    tui120.stdin.write("check narrow width too\r");
    await tui120.settle();
    expect(replied).toEqual([{ threadId: "th-helper-w201", text: "check narrow width too" }]);
    expect(directInputs).toEqual([]);

    // Narrow 80x24: one pane at a time with explicit door + Ctrl+\ toggle between thread and live session
    const tui80 = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 80,
      rows: 24,
    });
    cleanups.push(() => tui80.unmount());
    await tui80.settle();

    // Open sidebar at 80x24: Esc -> Esc, then down to helper -> Enter
    tui80.stdin.write("\x1b");
    await tui80.settle();
    tui80.stdin.write("\x1b");
    await tui80.settle();
    for (let i = 0; i < 4; i++) {
      tui80.stdin.write("\x1b[B");
      await tui80.settle();
    }
    tui80.stdin.write("\r");
    await tui80.settle();
    await tui80.settle();

    const narrowThreadFrame = tui80.lastFrame();
    expect(narrowThreadFrame).toContain("Pass 2 in progress for astra.");
    expect(narrowThreadFrame).toContain("Live session →");
    expect(narrowThreadFrame).toContain("Reply in helper thread · #hq2-improve-helpers");

    // Toggle to live session at 80x24 via Ctrl+\ — its composer STILL posts to helperThreadId, NEVER sendInput!
    tui80.stdin.write("\x1c");
    await tui80.settle();
    const narrowSessionFrame = tui80.lastFrame();
    expect(narrowSessionFrame).toContain("Running live helper transcript check.");
    expect(narrowSessionFrame).toContain("started by fable");
    expect(narrowSessionFrame).toContain("← Helper thread");
    expect(narrowSessionFrame).toContain("Reply in helper thread · #hq2-improve-helpers");
    expect(narrowSessionFrame).not.toContain("Message helper");
    const narrowSessionHeader = narrowSessionFrame.split("\n")[0] ?? "";
    expect(narrowSessionHeader).toContain("· working");

    tui80.stdin.write("also run typecheck\r");
    await tui80.settle();
    expect(replied).toEqual([
      { threadId: "th-helper-w201", text: "check narrow width too" },
      { threadId: "th-helper-w201", text: "also run typecheck" },
    ]);
    expect(directInputs).toEqual([]);

    // Esc -> Esc returns to sidebar cleanly
    tui80.stdin.write("\x1b");
    await tui80.settle();
    tui80.stdin.write("\x1b");
    await tui80.settle();
    expect(tui80.lastFrame()).toContain("Helpers (1)");

    // 90-column AgentSessionPane header budgeting: status word MUST NEVER clip mid-word
    const longTitleHelper = makeTeamHelper(
      "w299",
      "investigate websocket reconnection timeout across remote hosts",
    );
    const pane90 = await renderTui(
      <AgentSessionPane
        width={90}
        height={24}
        session={longTitleHelper}
        teamName={TEAM.name}
        issueTitle="A32 Helpers as a team resource"
        returnLabel={`#${TEAM.name}`}
        transcript={null}
        focusedRegion="main"
        draftKey="thread:w299:th-helper-w299"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Reply in helper thread · #hq2-improve-helpers",
          compactLabel: "Reply in helper thread",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 90, rows: 24 },
    );
    cleanups.push(() => pane90.unmount());
    const pane90Frame = pane90.lastFrame();
    const pane90Header = pane90Frame.split("\n")[0] ?? "";
    expect(pane90Header).toContain("· working");
    expect(pane90Header).not.toMatch(/·\s+work(?!ing\b)/);
    expect(pane90Frame).toContain('issue "A32 Helpers as a team resource"');
    expect(pane90Frame).not.toContain("issue th-issue-1");

    // Persistent team member AgentSessionPane MUST NOT render per-agent Helpers panel
    const teamMemberPane = await renderTui(
      <AgentSessionPane
        width={120}
        height={24}
        session={FABLE}
        works={[w1]}
        teamName={TEAM.name}
        returnLabel={`#${TEAM.name}`}
        transcript={null}
        focusedRegion="main"
        draftKey="sess:fable"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message fable", compactLabel: "fable", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 120, rows: 24 },
    );
    cleanups.push(() => teamMemberPane.unmount());
    expect(teamMemberPane.lastFrame()).not.toContain("Helpers (");
  });

  it("4. Standalone agent keeps personal '· 1 helper' suffix and per-agent Helpers panel", async () => {
    const soloWork = makeStandaloneHelper("w-solo-1", "standalone refactor");
    const snap = makeSnapshot([FABLE, SOLO, soloWork], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const backend = makeBackend(snap);

    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("solo");
    expect(frame).toContain("working · 1 helper");

    // Standalone AgentSessionPane keeps its per-agent Helpers (1) panel
    const soloPane = await renderTui(
      <AgentSessionPane
        width={100}
        height={24}
        session={SOLO}
        works={[soloWork]}
        returnLabel="back"
        transcript={null}
        focusedRegion="main"
        draftKey="sess:solo"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message solo", compactLabel: "solo", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => soloPane.unmount());
    expect(soloPane.lastFrame()).toContain("Helpers (1)");
    expect(soloPane.lastFrame()).toContain("standalone refactor");
  });

  it("5. Activity cards show '#<team> · helper \"<title>\"' (while standalone keeps owner wording) and clicking opens the helper", async () => {
    const wTeam = makeTeamHelper(
      "w301",
      "verify board routing",
      {
        status: "waiting_for_input",
        pendingInteraction: PERM_REQ,
        pendingInteractions: [PERM_REQ],
      },
    );
    const wSolo = makeStandaloneHelper("w302", "personal script");
    wSolo.status = "waiting_for_input";
    wSolo.pendingInteraction = { ...PERM_REQ, id: "perm-solo" };
    wSolo.pendingInteractions = [wSolo.pendingInteraction];

    const helperThreadSummary: BoardThreadSummary = {
      id: "th-helper-w301",
      channel: "hq/hq2-improve-helpers",
      title: "verify board routing",
      preview: "@you please check this question",
      authorLabel: "hq2",
      isHuman: false,
      labels: { for_user: "true" },
      replyCount: 1,
      createdAt: "2026-12-08T10:01:00Z",
      updatedAt: "2026-12-08T10:06:00Z",
    };
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w301",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: verify board routing",
        createdAt: "2026-12-08T10:01:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [
        {
          id: "r-301",
          threadId: "th-helper-w301",
          channel: "hq/hq2-improve-helpers",
          text: "@you should we drop the legacy fallback?",
          createdAt: "2026-12-08T10:06:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
      ],
    };

    const snap = makeSnapshot([FABLE, SOLO, wTeam, wSolo], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "activity" },
    });

    const { awaiting, forYou } = buildActivityItems({
      snapshot: snap,
      threads: [helperThreadSummary],
      transcriptsBySession: new Map(),
    });
    const teamPermItem = awaiting.find((a) => a.sessionId === "w301");
    const soloPermItem = awaiting.find((a) => a.sessionId === "w302");
    expect(teamPermItem?.authorLabel).toBe('#hq2-improve · helper "verify board routing"');
    expect(teamPermItem?.target).toEqual({
      kind: "session",
      sessionId: "w301",
      returnTo: { kind: "team", teamId: TEAM.id },
    });
    expect(soloPermItem?.authorLabel).toBe('solo\'s helper "personal script"');
    const teamForYouItem = forYou.find((a) => a.threadId === "th-helper-w301");
    expect(teamForYouItem?.placeLabel).toBe('#hq2-improve · helper "verify board routing"');
    expect(teamForYouItem?.target).toEqual({
      kind: "session",
      sessionId: "w301",
      returnTo: { kind: "team", teamId: TEAM.id },
    });

    // Opening the team helper's Activity card (for_you) navigates directly into the helper's thread + live session!
    const snapNav = makeSnapshot([FABLE, makeTeamHelper("w301", "verify board routing")], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: "activity" },
    });
    const backend = makeBackend(snapNav, {
      threads: [helperThreadSummary],
      threadsById: { "th-helper-w301": helperThread },
      transcripts: {
        w301: {
          sessionId: "w301",
          items: [{ id: "t-301", kind: "assistant", text: "Inspecting board router.", timestamp: "2026-12-08T10:05:00Z" }],
          queuedMessages: [],
        },
      },
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snapNav} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();
    expect(tui.lastFrame()).toContain('#hq2-improve · helper "verify board routing"');

    // Focus Activity list (Esc) and press Enter on the helper Activity card -> opens helper thread + live session side-by-side!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();
    const openedFrame = tui.lastFrame();
    expect(openedFrame).toContain("should we drop the legacy fallback?");
    expect(openedFrame).toContain("Inspecting board router.");
    expect(openedFrame).toContain("started by fable");
  });

  it("6. TeamSettingsModal & SettingsModal display '4 of 10 active' and save ephemeralMaxPerTeam at 80x24 and 120x36", async () => {
    const fourHelpers = [
      makeTeamHelper("w401", "task 1"),
      makeTeamHelper("w402", "task 2"),
      makeTeamHelper("w403", "task 3"),
      makeTeamHelper("w404", "task 4"),
      makeTeamHelper("w405", "done task", { status: "completed" }, { state: "done" }),
    ];

    for (const size of [
      { columns: 80, rows: 24 },
      { columns: 120, rows: 36 },
    ]) {
      let saved: unknown = null;
      const tsModal = await renderTui(
        <TeamSettingsModal
          team={TEAM}
          teamHarnesses={["claude"]}
          activeHelpersCount={4}
          onSave={async (params) => {
            saved = params;
          }}
          onClose={() => {}}
        />,
        size,
      );
      cleanups.push(() => tsModal.unmount());
      const tsFrame = tsModal.lastFrame();
      expect(tsFrame).toContain("Helpers per team");
      expect(tsFrame).toContain("4 of 10 active");
      expect(tsFrame).toContain("inherit (starter)");
      expect(tsFrame).not.toContain("inherit (owner)");

      // Move down twice to "Helpers per team", press right 3 times (null -> 1 -> 2 -> 3), Enter to save
      tsModal.stdin.write("\x1b[B");
      await tsModal.settle();
      tsModal.stdin.write("\x1b[B");
      await tsModal.settle();
      tsModal.stdin.write("\x1b[C");
      await tsModal.settle();
      tsModal.stdin.write("\x1b[C");
      await tsModal.settle();
      tsModal.stdin.write("\x1b[C");
      await tsModal.settle();
      tsModal.stdin.write("\r");
      await tsModal.settle();
      expect(saved).toMatchObject({
        target: TEAM.id,
        ephemeralMaxPerTeam: 3,
      });

      const settingsModal = await renderTui(
        <SettingsModal
          initialSection="teams"
          cwd="/repo"
          harnesses={[]}
          templates={{ team: [], system: [] }}
          plugins={[]}
          hosts={[]}
          teams={[TEAM]}
          sessions={[FABLE, ...fourHelpers]}
          onOpenTeamSettings={() => {}}
          onUpdateConfig={async () => {}}
          loadBoardStatus={async () => ({
            state: "ready",
            vercelCliAvailable: true,
            availableTeams: [],
            checkedAt: "2026-12-08T10:00:00Z",
          })}
          onRunVercelLogin={async () => {}}
          onConfigureBoard={async () => ({
            state: "ready",
            vercelCliAvailable: true,
            availableTeams: [],
            checkedAt: "2026-12-08T10:00:00Z",
          })}
          onEditTemplate={async () => {}}
          onResetTemplate={async () => {}}
          onRefreshTemplates={async () => {}}
          onTogglePlugin={async () => {}}
          onRemovePlugin={async () => {}}
          onInstallPlugin={async () => {}}
          onAddHost={async () => {}}
          onRemoveHost={async () => {}}
          onClose={() => {}}
        />,
        size,
      );
      cleanups.push(() => settingsModal.unmount());
      expect(settingsModal.lastFrame()).toContain("Helpers 4 of 10 active");
    }
  });

  it("7. Agents drawer shows quiet HELPERS subsection and opening one enters the helper thread + live session", async () => {
    const w1 = makeTeamHelper("w501", "inspect drawer helpers");
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w501",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: inspect drawer helpers",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [
        {
          id: "r-501",
          threadId: "th-helper-w501",
          channel: "hq/hq2-improve-helpers",
          text: "Drawer helper thread reply.",
          createdAt: "2026-12-08T10:02:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
      ],
    };
    const snap = makeSnapshot([FABLE, ASTRA, w1], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const backend = makeBackend(snap, {
      threadsById: { "th-helper-w501": helperThread },
      transcripts: {
        w501: {
          sessionId: "w501",
          items: [{ id: "t-501", kind: "assistant", text: "Live drawer helper output.", timestamp: "2026-12-08T10:02:00Z" }],
          queuedMessages: [],
        },
      },
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Open Agents drawer via /agents
    tui.stdin.write("/agents\r");
    await tui.settle();
    const drawerFrame = tui.lastFrame();
    expect(drawerFrame).toContain("Agents (2)");
    expect(drawerFrame).toContain("HELPERS (1)");
    expect(drawerFrame).toContain("inspect drawer helpers");
    expect(drawerFrame).toContain("started by fable");

    // Move down: Open Panes (0) -> fable (1) -> astra (2) -> w501 (3) -> Enter
    for (let i = 0; i < 3; i++) {
      tui.stdin.write("\x1b[B");
      await tui.settle();
    }
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();

    const helperFrame = tui.lastFrame();
    expect(helperFrame).toContain("Drawer helper thread reply.");
    expect(helperFrame).toContain("Live drawer helper output.");
    expect(helperFrame).toContain("started by fable");
  });

  it("8. Resolves local issue thread titles in helper details and preserves direct sendInput only for unbound helpers without helperThreadId", async () => {
    const localIssueId = "local_issue_42";
    const wLocalIssue = makeTeamHelper(
      "w601",
      "fix local thread title",
      {},
      { threadId: localIssueId, activePass: undefined },
    );
    const wUnbound = makeTeamHelper(
      "w602",
      "unbound legacy helper",
      {},
      { helperThreadId: undefined, helperChannel: undefined, threadId: undefined },
    );
    const ws = createEmptyWorkspaceState();
    ws.lastConversationId = `team:${TEAM.id}`;
    ws.localConversations[`team:${TEAM.id}`] = {
      conversationId: `team:${TEAM.id}`,
      updatedAt: "2026-12-08T09:55:00Z",
      messages: [
        {
          id: localIssueId,
          channel: `team:${TEAM.id}`,
          text: "Improve local issue lookup\nMore context here",
          createdAt: "2026-12-08T09:50:00Z",
          by: { name: "you" },
          localOnly: true,
        },
        {
          id: "local_issue_43",
          channel: `team:${TEAM.id}`,
          text: "Second local thread",
          createdAt: "2026-12-08T09:55:00Z",
          by: { name: "you" },
          localOnly: true,
        },
      ],
    };
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w601",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: fix local thread title",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [],
    };
    const directInputs: Array<{ sessionId: string; text: string }> = [];
    const snap = makeSnapshot([FABLE, wLocalIssue, wUnbound], { workspace: ws });
    const backend = makeBackend(snap, {
      threadsById: { "th-helper-w601": helperThread },
      onSendInput: (sessionId, text) => directInputs.push({ sessionId, text }),
    });

    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Open w601 from sidebar (Esc -> Esc, down: fable -> Helpers (2) -> w601 -> Enter)
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    for (let i = 0; i < 3; i++) {
      tui.stdin.write("\x1b[B");
      await tui.settle();
    }
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();

    const localIssueFrame = tui.lastFrame();
    expect(localIssueFrame).toContain('issue "Improve local issue');
    expect(localIssueFrame).not.toContain("issue local_issue_42");

    // Go back to sidebar (Esc -> Esc), move down 1 to unbound w602 -> Enter -> sendInput still works for unbound helper!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    expect(tui.lastFrame()).toContain('Message helper "unbound legacy helper" directly');
    tui.stdin.write("ping unbound\r");
    await tui.settle();
    expect(directInputs).toEqual([{ sessionId: "w602", text: "ping unbound" }]);
  });

  // ── A38@2 daemon + UI integration regressions ─────────────────────────────────────────────────

  class FakeHelperProc extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    readonly writtenLines: string[] = [];

    constructor() {
      super();
      let buf = "";
      this.stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) this.writtenLines.push(line);
        }
      });
    }

    emitStdout(obj: Record<string, unknown>): void {
      this.stdout.write(`${JSON.stringify(obj)}\n`);
    }

    kill(): boolean {
      if (this.exitCode !== null) return true;
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      this.emit("close", 0, null);
      return true;
    }
  }

  function makeFakeTmux(): TmuxController {
    return {
      tmuxBin: "tmux",
      socketName: "hq2-test",
      listSessions: vi.fn(async () => []),
      hasSession: vi.fn(async () => false),
      createSession: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      sendText: vi.fn(async () => {}),
      capturePane: vi.fn(async () => ""),
      switchClient: vi.fn(async () => {}),
      ensureLayoutWindow: vi.fn(async () => {}),
      setWaitingBanner: vi.fn(async () => {}),
    } as unknown as TmuxController;
  }

  function makeTempRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "hq2-helper-ui-repo-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
    return dir;
  }

  async function waitForCond(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for condition");
  }

  function makeMiniBoard(): { messages: BoardMessage[]; router: BoardRouter } {
    const messages: BoardMessage[] = [];
    let seq = 0;
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] !== "board") return { stdout: "{}", stderr: "" };
      const sub = args[1];
      if (sub === "post" || sub === "reply") {
        const target = args[2]!;
        const text = args[3]!;
        let asProfile: string | undefined;
        const labels: Record<string, string> = {};
        for (let i = 4; i < args.length; i++) {
          if (args[i] === "--as" && args[i + 1]) asProfile = args[++i];
          else if (args[i] === "--label" && args[i + 1]) {
            const pair = args[++i]!;
            const eq = pair.indexOf("=");
            if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        }
        seq += 1;
        const root = sub === "reply" ? messages.find((m) => m.id === target) : undefined;
        const created: BoardMessage = {
          id: `msg_${seq}`,
          channel: sub === "reply" ? (root?.channel ?? "general") : target,
          ...(sub === "reply" ? { threadId: target, parentId: target } : {}),
          text,
          createdAt: new Date(Date.now() + seq * 10).toISOString(),
          by: asProfile ? { profile: asProfile } : { handle: "meir" },
          labels,
        };
        messages.push(created);
        return { stdout: JSON.stringify({ message: created }), stderr: "" };
      }
      if (sub === "read") {
        const target = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
        if (target) {
          const root = messages.find((m) => m.id === target);
          if (root) {
            const replies = messages.filter(
              (m) => m.id !== target && (m.threadId === target || m.parentId === target),
            );
            return { stdout: JSON.stringify({ message: root, replies }), stderr: "" };
          }
        }
        return { stdout: JSON.stringify({ messages }), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };
    return {
      messages,
      router: new BoardRouter({
        boardConfig: { scope: "test-scope", name: "test-board" },
        runner,
        useDirectHttp: false,
      }),
    };
  }

  it("9. Offline local helper thread reply via real Hq2Daemon starts pass 2 when idle and posts 'Seen in thread · not started' when busy (A38@2)", async () => {
    const runOfflineScenario = async (finishPass1: boolean, columns: number) => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-offline-helper-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const spawned: Array<{ env: NodeJS.ProcessEnv; proc: FakeHelperProc }> = [];
      const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
        const proc = new FakeHelperProc();
        spawned.push({ env: (opts?.env ?? {}) as NodeJS.ProcessEnv, proc });
        return proc as unknown as ChildProcess;
      };
      const daemon = new Hq2Daemon({
        hq2Home,
        registry: new HarnessRegistry(hq2Home),
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({ boardConfig: {} }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        spawnProtocolProcess: spawnProcess,
      });
      cleanups.push(() => daemon.shutdown());
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "pilot",
        cwd: makeTempRepo(),
        slots: [{ name: "riley", harness: "claude" }],
      });
      const w = await daemon.spawnWork({
        callerSessionId: sessions[0]!.id,
        brief: "Review color contrast",
        title: "contrast",
      });
      expect(w.helperThreadId).toMatch(/^local_/);
      const getWork = () => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      await waitForCond(() => spawned.some((e) => e.env.HQ2_SESSION_ID === w.sessionId));
      const child = spawned.find((e) => e.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      if (finishPass1) {
        child.emitStdout({ type: "assistant", message: { content: [{ type: "text", text: "Pass 1 done" }] } });
        child.emitStdout({ type: "result", subtype: "success", is_error: false });
        await waitForCond(() => Boolean(getWork().passes?.[1]?.deliveredAt));
      }

      const snap = daemon.getSnapshot();
      snap.workspace = { ...snap.workspace!, lastConversationId: `team:${team.id}` };
      const backend = makeBackend(snap);
      backend.getLocalMessages = async (id) => (daemon as unknown as { workspaceStore: { getLocalMessages(convId: string): BoardMessage[] } }).workspaceStore.getLocalMessages(id);
      const errors: string[] = [];
      backend.sendLocalConversationPost = async (params) => {
        try {
          return await daemon.sendLocalConversationPost(params);
        } catch (err) {
          errors.push(String(err));
          throw err;
        }
      };
      const directCalls: string[] = [];
      backend.sendInput = async (id, input, options) => {
        directCalls.push(input);
        return daemon.sendInputToSession(id, input, options);
      };

      const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
        columns,
        rows: columns < 120 ? 24 : 36,
      });
      cleanups.push(() => tui.unmount());
      await tui.settle();
      for (const key of ["\x1b", "\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\r"]) {
        tui.stdin.write(key);
        await tui.settle();
      }
      await tui.settle();
      expect(tui.lastFrame()).toContain("contrast");

      tui.stdin.write("Check the legend\r");
      await tui.settle();
      await tui.settle();

      const localHelperMsgs = (
        daemon as unknown as { workspaceStore: { getLocalMessages(convId: string): BoardMessage[] } }
      ).workspaceStore.getLocalMessages(`team:${team.id}:helpers`);
      return { errors, directCalls, work: getWork(), child, localHelperMsgs };
    };

    // Idle helper at 80x24: starts pass 2 for human, reply appears once, zero errors
    const idle = await runOfflineScenario(true, 80);
    expect(idle.errors).toEqual([]);
    expect(idle.directCalls).toEqual([]);
    expect(idle.work.passSeq).toBe(2);
    expect(idle.work.activePass?.requesterKind).toBe("human");
    expect(idle.localHelperMsgs.filter((m) => m.text === "Check the legend")).toHaveLength(1);

    // Busy helper at 120x36: refused with "Seen in thread · not started, riley's pass is running." and NEVER reaches child stdin
    const busy = await runOfflineScenario(false, 120);
    expect(busy.errors).toEqual([]);
    expect(busy.directCalls).toEqual([]);
    expect(busy.work.passSeq).toBe(1);
    expect(busy.work.activePass?.requesterName).toBe("riley");
    expect(busy.child.writtenLines.some((l) => l.includes("Check the legend"))).toBe(false);
    expect(
      busy.localHelperMsgs.some((m) => m.text.includes("Seen in thread · not started, riley's pass is running.")),
    ).toBe(true);
  });

  it("10. Hosted UI board.reply immediately routes helper thread replies (idle -> pass 2; busy -> Seen in thread · not started) even without polling (A38@2)", async () => {
    const runHostedScenario = async (finishPass1: boolean) => {
      const hq2Home = mkdtempSync(join(tmpdir(), "hq2-hosted-helper-"));
      cleanups.push(() => rmSync(hq2Home, { recursive: true, force: true }));
      const spawned: Array<{ env: NodeJS.ProcessEnv; proc: FakeHelperProc }> = [];
      const spawnProcess: SpawnProcessFn = (_cmd, _args, opts) => {
        const proc = new FakeHelperProc();
        spawned.push({ env: (opts?.env ?? {}) as NodeJS.ProcessEnv, proc });
        return proc as unknown as ChildProcess;
      };
      const board = makeMiniBoard();
      const daemon = new Hq2Daemon({
        hq2Home,
        registry: new HarnessRegistry(hq2Home),
        tmux: makeFakeTmux(),
        boardRouter: board.router,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        spawnProtocolProcess: spawnProcess,
      });
      cleanups.push(() => daemon.shutdown());
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "pilot",
        cwd: makeTempRepo(),
        slots: [{ name: "riley", harness: "claude" }],
      });
      const w = await daemon.spawnWork({
        callerSessionId: sessions[0]!.id,
        brief: "Audit hosted helper reply",
        title: "hosted-audit",
      });
      expect(w.helperThreadId).toMatch(/^msg_/);
      const getWork = () => daemon.getSnapshot().sessions.find((s) => s.id === w.sessionId)!.work!;
      await waitForCond(() => spawned.some((e) => e.env.HQ2_SESSION_ID === w.sessionId));
      const child = spawned.find((e) => e.env.HQ2_SESSION_ID === w.sessionId)!.proc;
      if (finishPass1) {
        child.emitStdout({ type: "assistant", message: { content: [{ type: "text", text: "Pass 1 done" }] } });
        child.emitStdout({ type: "result", subtype: "success", is_error: false });
        await waitForCond(() => Boolean(getWork().passes?.[1]?.deliveredAt));
      }

      const snap = daemon.getSnapshot();
      snap.workspace = { ...snap.workspace!, lastConversationId: `team:${team.id}` };
      const backend = makeBackend(snap);
      backend.readBoardThread = async (tid) => daemon.readBoardThread(tid);
      backend.replyBoardThread = async (tid, text) => daemon.replyBoardThread(tid, text);
      const directCalls: string[] = [];
      backend.sendInput = async (id, input, options) => {
        directCalls.push(input);
        return daemon.sendInputToSession(id, input, options);
      };

      const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
        columns: 120,
        rows: 36,
      });
      cleanups.push(() => tui.unmount());
      await tui.settle();
      for (const key of ["\x1b", "\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\r"]) {
        tui.stdin.write(key);
        await tui.settle();
      }
      await tui.settle();

      tui.stdin.write("Follow up on hosted helper\r");
      await tui.settle();
      await tui.settle();

      return { directCalls, work: getWork(), child, boardMessages: board.messages };
    };

    const idle = await runHostedScenario(true);
    expect(idle.directCalls).toEqual([]);
    expect(idle.work.passSeq).toBe(2);
    expect(idle.work.activePass?.requesterKind).toBe("human");

    const busy = await runHostedScenario(false);
    expect(busy.directCalls).toEqual([]);
    expect(busy.work.passSeq).toBe(1);
    expect(busy.work.activePass?.requesterName).toBe("riley");
    expect(busy.child.writtenLines.some((l) => l.includes("Follow up on hosted helper"))).toBe(false);
    expect(
      busy.boardMessages.some((m) => m.text.includes("Seen in thread · not started, riley's pass is running.")),
    ).toBe(true);
  });

  it("11. Helper details show activePass.issueThreadId title after takeover and fall back to work.threadId when unset (A38@2)", async () => {
    const helper = makeTeamHelper("w811", "contrast", {}, { threadId: "issue-alpha" });
    helper.work!.activePass!.issueThreadId = "issue-beta";
    const tid = helper.work!.helperThreadId!;
    const thread: BoardThread = {
      root: { id: tid, channel: helper.work!.helperChannel!, text: "Review contrast", createdAt: FABLE.createdAt },
      replies: [],
    };
    const summaries: BoardThreadSummary[] = [
      {
        id: "issue-alpha",
        channel: TEAM.boardChannel,
        title: "ALPHA",
        preview: "",
        labels: {},
        authorLabel: "hq2",
        isHuman: false,
        replyCount: 1,
        createdAt: FABLE.createdAt,
        updatedAt: FABLE.createdAt,
      },
      {
        id: "issue-beta",
        channel: TEAM.boardChannel,
        title: "BETA",
        preview: "",
        labels: {},
        authorLabel: "hq2",
        isHuman: false,
        replyCount: 1,
        createdAt: FABLE.createdAt,
        updatedAt: FABLE.createdAt,
      },
    ];
    const snap = makeSnapshot([FABLE, ASTRA, helper], {
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const backend = makeBackend(snap, { threads: summaries, threadsById: { [tid]: thread } });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 160,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();
    for (const key of ["\x1b", "\x1b", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r"]) {
      tui.stdin.write(key);
      await tui.settle();
    }
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("pass 2 · for astra");
    expect(frame).toContain('issue "BETA"');
    expect(frame).not.toContain('issue "ALPHA"');

    // Fallback: older record without activePass.issueThreadId falls back to work.threadId ("ALPHA")
    const legacyHelper = makeTeamHelper("w812", "legacy", {}, { threadId: "issue-alpha", activePass: undefined });
    const legacyPane = await renderTui(
      <AgentSessionPane
        width={100}
        height={24}
        session={legacyHelper}
        teamName={TEAM.name}
        issueTitle="ALPHA"
        returnLabel={`#${TEAM.name}`}
        transcript={null}
        focusedRegion="main"
        draftKey="sess:legacy"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Reply in helper thread", compactLabel: "Reply in helper thread", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => legacyPane.unmount());
    expect(legacyPane.lastFrame()).toContain('issue "ALPHA"');
  });

  it("12. Done helper with 'Kept by operator' or stale orphaned cleanupBlockedReason (no live pendingWorkCleanups) stays out of sidebar/drawer/pane and never shows 'needs you'", async () => {
    const wKept = makeTeamHelper(
      "w901",
      "kept folder work",
      { status: "completed" },
      { state: "done", cleanupBlockedReason: "Kept by operator" },
    );
    const wOrphaned = makeTeamHelper(
      "w902",
      "stale dirty work",
      { status: "completed" },
      { state: "done", cleanupBlockedReason: "uncommitted changes" },
    );
    const snap = makeSnapshot([FABLE, ASTRA, wKept, wOrphaned], {
      pendingWorkCleanups: [],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const backend = makeBackend(snap);
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).not.toContain("Helpers (");
    expect(frame).not.toContain("kept folder work");
    expect(frame).not.toContain("stale dirty work");
    expect(frame).not.toContain("needs you");

    // AgentSessionPane for a done helper with cleanupBlockedReason but no live pendingWorkCleanup does NOT show "needs you" or cleanup banner
    const keptPane = await renderTui(
      <AgentSessionPane
        width={100}
        height={24}
        session={wKept}
        teamName={TEAM.name}
        returnLabel={`#${TEAM.name}`}
        transcript={null}
        focusedRegion="main"
        draftKey="sess:w901"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message helper", compactLabel: "helper", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => keptPane.unmount());
    const keptPaneFrame = keptPane.lastFrame();
    expect(keptPaneFrame).not.toContain("needs you");
    expect(keptPaneFrame).not.toContain("Worktree kept");
  });

  it("13. Live pendingWorkCleanups is actionable from Sidebar click, AgentSessionPane banner click, Enter in main, and standalone Helpers row; 'Keep folder' clears it immediately", async () => {
    const wDirty = makeTeamHelper(
      "w903",
      "dirty worktree task",
      { status: "completed" },
      {
        state: "done",
        cleanupBlockedReason: "uncommitted changes",
        worktreePath: "/tmp/wt/w903",
        branch: "hq2-work/w903",
      },
    );
    const cleanupReq: PendingWorkCleanupRequest = {
      id: "work-cleanup-w903",
      workId: "w903",
      workSessionId: "w903",
      workTitle: "dirty worktree task",
      ownerSessionId: FABLE.id,
      ownerName: "fable",
      teamId: TEAM.id,
      host: "local",
      worktreePath: "/tmp/wt/w903",
      branch: "hq2-work/w903",
      baseRef: "main",
      dirty: true,
      unmerged: false,
      reason: "uncommitted changes",
      requestedAt: "2026-12-08T10:10:00Z",
    };
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w903",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: dirty worktree task",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [],
    };
    const snap = makeSnapshot([FABLE, ASTRA, wDirty], {
      pendingWorkCleanups: [cleanupReq],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const emitRef: { current: ((evt: DaemonEvent) => void) | null } = { current: null };
    const answered: Array<{ requestId: string; action: "remove" | "keep"; host?: string }> = [];
    const backend = makeBackend(snap, {
      emitRef,
      threadsById: { "th-helper-w903": helperThread },
      onRespondWorkCleanup: async (params) => {
        answered.push(params);
        const keptHelper = makeTeamHelper(
          "w903",
          "dirty worktree task",
          { status: "completed" },
          {
            state: "done",
            cleanupBlockedReason: "Kept by operator",
            worktreePath: "/tmp/wt/w903",
            branch: "hq2-work/w903",
          },
        );
        emitRef.current?.({
          type: "snapshot",
          snapshot: makeSnapshot([FABLE, ASTRA, keptHelper], {
            pendingWorkCleanups: [],
            workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
          }),
        });
        return { ok: true, removed: false, workId: "w903" };
      },
    });

    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const initialFrame = tui.lastFrame();
    expect(initialFrame).toContain("Helpers (1)");
    expect(initialFrame).toContain("dirty w");
    expect(initialFrame).toContain("needs you");

    // 1. Click "needs you" on the helper sidebar row -> opens Keep/Remove work-cleanup dialog
    const lines = initialFrame.split("\n");
    const helperRowY = lines.findIndex((line) => line.includes("dirty w") && line.includes("needs you"));
    expect(helperRowY).toBeGreaterThanOrEqual(0);
    const needsYouX = lines[helperRowY]!.indexOf("needs you");
    expect(needsYouX).toBeGreaterThan(0);
    tui.stdin.write(`\x1b[<0;${needsYouX + 2};${helperRowY + 1}M`);
    tui.stdin.write(`\x1b[<0;${needsYouX + 2};${helperRowY + 1}m`);
    await tui.settle();

    expect(tui.lastFrame()).toContain("Worktree cleanup /tmp/wt/w903");
    expect(tui.lastFrame()).toContain("Remove anyway");

    // Leave pending with Esc
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Worktree cleanup /tmp/wt/w903");

    // 2. Open the helper from the sidebar -> AgentSessionPane shows actionable "Worktree kept (uncommitted changes)" banner
    //    AND companion ThreadDrawer renders daemon-posted root as "◇ dirty worktree task  helper"
    const helperTitleX = lines[helperRowY]!.indexOf("dirty w");
    tui.stdin.write(`\x1b[<0;${helperTitleX + 2};${helperRowY + 1}M`);
    tui.stdin.write(`\x1b[<0;${helperTitleX + 2};${helperRowY + 1}m`);
    await tui.settle();
    await tui.settle();

    const openHelperFrame = tui.lastFrame();
    expect(openHelperFrame).toContain("Worktree kept (uncommitted");
    expect(openHelperFrame).toContain("◇ dirty worktree task  helper");

    // 3. Click the "Worktree kept (...)" banner -> opens the Keep/Remove dialog
    const openLines = openHelperFrame.split("\n");
    const bannerY = openLines.findIndex((line) => line.includes("Worktree kept (uncommitted"));
    expect(bannerY).toBeGreaterThanOrEqual(0);
    const bannerX = openLines[bannerY]!.indexOf("Worktree kept");
    tui.stdin.write(`\x1b[<0;${bannerX + 2};${bannerY + 1}M`);
    tui.stdin.write(`\x1b[<0;${bannerX + 2};${bannerY + 1}m`);
    await tui.settle();
    expect(tui.lastFrame()).toContain("Worktree cleanup /tmp/wt/w903");

    // Close with Esc
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Worktree cleanup /tmp/wt/w903");

    // 4. Focus main (AgentSessionPane) via Ctrl+\ and press Enter -> opens the Keep/Remove dialog
    tui.stdin.write("\x1c");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Enter opens the request");
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Worktree cleanup /tmp/wt/w903");

    // 5. Answer "Keep folder" (option 0: Right chooses first option, Enter confirms)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();

    expect(answered).toEqual([{ requestId: "work-cleanup-w903", action: "keep", host: "local" }]);
    const afterKeepFrame = tui.lastFrame();
    expect(afterKeepFrame).not.toContain("Worktree cleanup /tmp/wt/w903");
    expect(afterKeepFrame).not.toContain("Worktree kept (");
    expect(afterKeepFrame).not.toContain("needs you");

    // Navigate back to sidebar/team and confirm the closed helper is gone from the sidebar completely
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    const sidebarAfterKeep = tui
      .lastFrame()
      .split("\n")
      .map((l) => l.split("│")[0] ?? "")
      .join("\n");
    expect(sidebarAfterKeep).not.toContain("Helpers (");
    expect(sidebarAfterKeep).not.toContain("dirty w");

    // 6. Standalone owner AgentSessionPane: clicking a helper row with live cleanup triggers onReviewWorkCleanup
    const soloDone = makeStandaloneHelper("w-solo-clean", "solo dirty branch");
    soloDone.status = "completed";
    soloDone.work!.state = "done";
    soloDone.work!.cleanupBlockedReason = "uncommitted changes";
    const soloCleanup: PendingWorkCleanupRequest = {
      id: "work-cleanup-w-solo-clean",
      workId: "w-solo-clean",
      workSessionId: "w-solo-clean",
      workTitle: "solo dirty branch",
      ownerSessionId: SOLO.id,
      ownerName: "solo",
      host: "local",
      worktreePath: "/tmp/wt/w-solo-clean",
      branch: "hq2-work/w-solo-clean",
      baseRef: "main",
      dirty: true,
      unmerged: false,
      reason: "uncommitted changes",
      requestedAt: "2026-12-08T10:12:00Z",
    };
    const reviewedSolo: PendingWorkCleanupRequest[] = [];
    const soloPane = await renderTui(
      <AgentSessionPane
        width={100}
        height={24}
        session={SOLO}
        works={[soloDone]}
        pendingWorkCleanups={[soloCleanup]}
        onReviewWorkCleanup={(req) => reviewedSolo.push(req)}
        returnLabel="back"
        transcript={null}
        focusedRegion="main"
        draftKey="sess:solo"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Message solo", compactLabel: "solo", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onBack={() => {}}
        onInterrupt={() => {}}
        onTakeControl={() => {}}
        onReviewPermission={() => {}}
      />,
      { columns: 100, rows: 24 },
    );
    cleanups.push(() => soloPane.unmount());
    const soloLines = soloPane.lastFrame().split("\n");
    const soloRowY = soloLines.findIndex((l) => l.includes("solo dirty branch"));
    expect(soloRowY).toBeGreaterThanOrEqual(0);
    expect(soloLines[soloRowY]).toContain("needs you");
    soloPane.stdin.write(`\x1b[<0;6;${soloRowY + 1}M`);
    soloPane.stdin.write(`\x1b[<0;6;${soloRowY + 1}m`);
    await soloPane.settle();
    expect(reviewedSolo).toEqual([soloCleanup]);
  });

  it("14. Helper thread renders daemon-posted (profile: 'hq2') messages as '◇ <title>' + 'helper' badge while preserving teammate and human headers", async () => {
    const helperThread: BoardThread = {
      root: {
        id: "th-helper-w904",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: fix auth refresh race",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [
        {
          id: "r-fable",
          threadId: "th-helper-w904",
          channel: "hq/hq2-improve-helpers",
          text: "Please also cover token expiry.",
          createdAt: "2026-12-08T10:01:00Z",
          by: { profile: FABLE.boardProfile, name: "fable" },
        },
        {
          id: "r-human",
          threadId: "th-helper-w904",
          channel: "hq/hq2-improve-helpers",
          text: "Check retry jitter too.",
          createdAt: "2026-12-08T10:02:00Z",
          by: { handle: "acct-meir", name: "Meir" },
        },
        {
          id: "r-helper-1",
          threadId: "th-helper-w904",
          channel: "hq/hq2-improve-helpers",
          text: "Pass 1 report: fixed refresh mutex.",
          createdAt: "2026-12-08T10:03:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
        {
          id: "r-helper-2",
          threadId: "th-helper-w904",
          channel: "hq/hq2-improve-helpers",
          text: "Added jitter regression test as well.",
          createdAt: "2026-12-08T10:04:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
      ],
    };

    const drawer = await renderTui(
      <ThreadDrawer
        width={90}
        height={32}
        channelTitle="#hq2-improve-helpers"
        threadTitle="fix auth refresh race"
        helperAuthorTitle="fix auth refresh race"
        thread={helperThread}
        sessions={[FABLE, ASTRA]}
        guests={[]}
        narrowMode={false}
        focusedRegion="panel"
        draftKey="thread:w904"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Reply in helper thread",
          compactLabel: "Reply in helper thread",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
        myAccountIds={["acct-meir"]}
        nowMs={Date.parse("2026-12-08T10:10:00Z")}
      />,
      { columns: 90, rows: 32 },
    );
    cleanups.push(() => drawer.unmount());
    await drawer.settle();

    const frame = drawer.lastFrame();
    // Root and helper reply use "◇ fix auth refresh race" + "helper" badge (NOT "hq2  agent")
    expect(frame).toContain("◇ fix auth refresh race  helper");
    expect(frame).not.toContain("hq2  agent");
    // Consecutive helper replies (10:03 and 10:04) group into a single header (1 for root + 1 for the 2 grouped replies = 2)
    const helperHeaders = frame.split("\n").filter((l) => l.includes("◇ fix auth refresh race  helper"));
    expect(helperHeaders).toHaveLength(2);
    // Teammate header keeps "fable  agent", human header keeps "You" (without agent/helper)
    expect(frame).toContain("fable  agent");
    expect(frame).toMatch(/\bYou\b/);
    expect(frame).not.toContain("You  agent");
    expect(frame).not.toContain("You  helper");

    // Verify styling tokens: author is bold T.ink and "  helper" badge is T.muted
    const helperHeaderSpans = drawer
      .spans()
      .find((line) => line.map((s) => s.text).join("").includes("◇ fix auth refresh race  helper"));
    expect(helperHeaderSpans).toBeDefined();
    const authorSpan = helperHeaderSpans?.find((s) => s.text.includes("◇ fix auth refresh race"));
    const badgeSpan = helperHeaderSpans?.find((s) => s.text.includes("helper"));
    expect(authorSpan?.fg).toBe("ink");
    expect(authorSpan?.bold).toBe(true);
    expect(badgeSpan?.fg).toBe("muted");

    // Non-helper thread (no helperAuthorTitle) still renders profile: "hq2" as "hq2  agent"
    const normalDrawer = await renderTui(
      <ThreadDrawer
        width={90}
        height={24}
        channelTitle="#hq2-improve"
        threadTitle="Regular thread"
        thread={{
          root: {
            id: "th-regular",
            channel: "hq/hq2-improve",
            text: "System update from hq2",
            createdAt: "2026-12-08T10:00:00Z",
            by: { profile: "hq2", name: "hq2" },
          },
          replies: [],
        }}
        sessions={[FABLE]}
        guests={[]}
        narrowMode={false}
        focusedRegion="panel"
        draftKey="thread:regular"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({ label: "Reply", compactLabel: "Reply", guestInvites: [], tone: "default" })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
        nowMs={Date.parse("2026-12-08T10:10:00Z")}
      />,
      { columns: 90, rows: 24 },
    );
    cleanups.push(() => normalDrawer.unmount());
    await normalDrawer.settle();
    expect(normalDrawer.lastFrame()).toContain("hq2  agent");
  });

  it("15. Astra A41@1: failed Remove surfaces error toast (never 'Kept worktree'), passes host, and helper thread keeps daemon notices ('Seen in thread', '[quota]', 'Helper ... closed') attributed to hq2 with separate turn headers", async () => {
    // Part A: Failed Remove from work-cleanup dialog passes host and shows exact failure reason (never "Kept worktree")
    const wRemote = makeTeamHelper(
      "w905",
      "remote dirty helper",
      { status: "completed", host: "satellite" },
      {
        state: "done",
        cleanupBlockedReason: "1 uncommitted change",
        worktreePath: "/remote/wt/w905",
        branch: "hq2-work/w905",
      },
    );
    const remoteCleanup: PendingWorkCleanupRequest = {
      id: "work-cleanup-w905",
      workId: "w905",
      workSessionId: "w905",
      workTitle: "remote dirty helper",
      ownerSessionId: FABLE.id,
      ownerName: "fable",
      teamId: TEAM.id,
      host: "satellite",
      worktreePath: "/remote/wt/w905",
      branch: "hq2-work/w905",
      baseRef: "main",
      dirty: true,
      unmerged: false,
      reason: "1 uncommitted change",
      requestedAt: "2026-12-08T10:15:00Z",
    };
    const snap = makeSnapshot([FABLE, ASTRA, wRemote], {
      pendingWorkCleanups: [remoteCleanup],
      workspace: { ...createEmptyWorkspaceState(), lastConversationId: `team:${TEAM.id}` },
    });
    const calls: Array<{ requestId: string; action: "remove" | "keep"; host?: string }> = [];
    const backend = makeBackend(snap, {
      onRespondWorkCleanup: async (params) => {
        calls.push(params);
        return {
          ok: false,
          removed: false,
          workId: "w905",
          reason: 'Remote host "satellite" is offline; cleanup request preserved.',
        };
      },
    });
    const tui = await renderTui(<WorkspaceApp initialSnapshot={snap} backend={backend} />, {
      columns: 120,
      rows: 36,
    });
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Click "needs you" on sidebar helper row -> open work-cleanup dialog
    const lines = tui.lastFrame().split("\n");
    const rowY = lines.findIndex((l) => l.includes("remote") && l.includes("needs you"));
    expect(rowY).toBeGreaterThanOrEqual(0);
    const needsX = lines[rowY]!.indexOf("needs you");
    tui.stdin.write(`\x1b[<0;${needsX + 2};${rowY + 1}M`);
    tui.stdin.write(`\x1b[<0;${needsX + 2};${rowY + 1}m`);
    await tui.settle();
    expect(tui.lastFrame()).toContain("Worktree cleanup /remote/wt/w905");

    // Choose option 1 ("Remove anyway": Right -> Right -> Enter)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    await tui.settle();

    expect(calls).toEqual([
      { requestId: "work-cleanup-w905", action: "remove", host: "satellite" },
    ]);
    const afterFailFrame = tui.lastFrame();
    expect(afterFailFrame).toContain('Remote host "satellite" is offline');
    expect(afterFailFrame).not.toContain("Kept worktree");
    // Card remains actionable in sidebar
    expect(afterFailFrame).toContain("needs you");

    // Part B: Helper thread keeps daemon system notices attributed to hq2 and separated from helper report headers
    const helperThreadWithNotices: BoardThread = {
      root: {
        id: "th-helper-w905",
        channel: "hq/hq2-improve-helpers",
        text: "Helper brief: remote dirty helper",
        createdAt: "2026-12-08T10:00:00Z",
        by: { profile: "hq2", name: "hq2" },
      },
      replies: [
        {
          id: "r-rep1",
          threadId: "th-helper-w905",
          channel: "hq/hq2-improve-helpers",
          text: "Pass 1 completed cleanly.",
          createdAt: "2026-12-08T10:01:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
        {
          id: "r-seen",
          threadId: "th-helper-w905",
          channel: "hq/hq2-improve-helpers",
          text: "Seen in thread · not started, fable's pass is running.",
          createdAt: "2026-12-08T10:02:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
        {
          id: "r-rep2",
          threadId: "th-helper-w905",
          channel: "hq/hq2-improve-helpers",
          text: "Pass 2 finished with tests.",
          createdAt: "2026-12-08T10:03:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
        {
          id: "r-quota",
          threadId: "th-helper-w905",
          channel: "hq/hq2-improve-helpers",
          text: "[quota] Claude hit rate limit; pausing pass.",
          createdAt: "2026-12-08T10:04:00Z",
          by: { profile: "hq2", name: "hq2" },
        },
        {
          id: "r-closed",
          threadId: "th-helper-w905",
          channel: "hq/hq2-improve-helpers",
          text: "Helper w905 closed (worktree removed).",
          createdAt: "2026-12-08T10:04:30Z",
          by: { profile: "hq2", name: "hq2" },
        },
      ],
    };

    const drawer = await renderTui(
      <ThreadDrawer
        width={90}
        height={40}
        channelTitle="#hq2-improve-helpers"
        threadTitle="remote dirty helper"
        helperAuthorTitle="remote dirty helper"
        thread={helperThreadWithNotices}
        sessions={[FABLE, ASTRA]}
        guests={[]}
        narrowMode={false}
        focusedRegion="panel"
        draftKey="thread:w905"
        draftsRef={{ current: {} }}
        resolveAudience={() => ({
          label: "Reply in helper thread",
          compactLabel: "Reply in helper thread",
          guestInvites: [],
          tone: "default",
        })}
        onSubmitDraft={() => {}}
        onFocusComposer={() => {}}
        onRemoveGuest={() => {}}
        onClose={() => {}}
        nowMs={Date.parse("2026-12-08T10:10:00Z")}
      />,
      { columns: 90, rows: 40 },
    );
    cleanups.push(() => drawer.unmount());
    await drawer.settle();

    const drawerLines = drawer.lastFrame().split("\n");
    const seenLineIdx = drawerLines.findIndex((l) =>
      l.includes("Seen in thread · not started, fable's pass is running."),
    );
    expect(seenLineIdx).toBeGreaterThan(0);
    // The line directly above "Seen in thread..." MUST be an "hq2  agent" header, NOT collapsed under "◇ remote dirty helper  helper"!
    expect(drawerLines[seenLineIdx - 1]).toContain("hq2  agent");
    expect(drawerLines[seenLineIdx - 1]).not.toContain("◇ remote dirty helper");

    const rep2LineIdx = drawerLines.findIndex((l) => l.includes("Pass 2 finished with tests."));
    expect(rep2LineIdx).toBeGreaterThan(0);
    expect(drawerLines[rep2LineIdx - 1]).toContain("◇ remote dirty helper  helper");

    const quotaLineIdx = drawerLines.findIndex((l) =>
      l.includes("[quota] Claude hit rate limit; pausing pass."),
    );
    expect(quotaLineIdx).toBeGreaterThan(0);
    expect(drawerLines[quotaLineIdx - 1]).toContain("hq2  agent");

    // Part C: buildActivityItems assigns distinct IDs when local and remote hosts share a cleanup request ID
    const localSameIdCleanup: PendingWorkCleanupRequest = {
      ...remoteCleanup,
      host: "local",
      workSessionId: "w905-local",
      worktreePath: "/tmp/wt/w905",
    };
    const { awaiting: crossHostAwaiting } = buildActivityItems({
      snapshot: makeSnapshot([FABLE, ASTRA, wRemote], {
        pendingWorkCleanups: [localSameIdCleanup, remoteCleanup],
      }),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(crossHostAwaiting.map((a) => a.id).sort()).toEqual([
      "work-cleanup:satellite:work-cleanup-w905",
      "work-cleanup:work-cleanup-w905",
    ]);
  });
});
