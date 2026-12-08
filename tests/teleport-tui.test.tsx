import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  HarnessProbeResult,
  HostRuntimeState,
  Team,
  TeleportSessionParams,
  TeleportSessionResult,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { TeleportModal } from "../src/tui/modals/TeleportModal.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const NOW = "2026-12-08T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
});

function probe(id: string, available = true): HarnessProbeResult {
  return {
    id,
    name: id,
    available,
    binary: id,
    source: "builtin",
  };
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "sess-miles",
    name: "miles",
    host: "local",
    harness: "claude",
    model: "claude-opus-5-5",
    settings: {},
    cwd: "/Users/alice/git/hq",
    repoOriginUrl: "git@github.com:expect2/hq2.git",
    tmuxSession: "hq2-miles",
    runtimeMode: "protocol",
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: NOW,
    lastActivityAt: NOW,
    ...overrides,
  };
}

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "team-billing",
    name: "billing",
    boardChannel: "hq/billing",
    cwd: "/Users/alice/git/billing",
    repoOriginUrl: "git@github.com:expect2/billing.git",
    createdAt: NOW,
    ...overrides,
  };
}

const DEFAULT_HOSTS: HostRuntimeState[] = [
  {
    alias: "local",
    target: "local",
    status: "connected",
    rttMs: 0,
    harnesses: [probe("claude", true), probe("codex", true)],
  },
  {
    alias: "garcia",
    target: "alice@garcia.tailnet",
    status: "connected",
    rttMs: 12,
    harnesses: [probe("claude", true), probe("codex", true)],
  },
  {
    alias: "gpu-box",
    target: "alice@gpu-box.tailnet",
    status: "offline",
    lastError: "connection refused",
    harnesses: [probe("claude", true)],
  },
  {
    alias: "codex-only",
    target: "alice@codex.tailnet",
    status: "connected",
    rttMs: 28,
    harnesses: [probe("claude", false), probe("codex", true)],
  },
];

function makeBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<WorkspaceRedesignBackend> = {},
): WorkspaceRedesignBackend {
  const firstSession = snapshot.sessions[0] ?? makeSession();
  return {
    getSnapshot: vi.fn(async () => snapshot),
    subscribe: (_listener: (evt: DaemonEvent) => void) => () => {},
    capturePane: async () => "",
    getTranscript: async (sessionId) => ({
      sessionId,
      items: [],
      queuedMessages: [],
    }),
    sendInput: async () => undefined,
    createSession: async () => firstSession,
    createTeam: async () => ({ team: makeTeam(), sessions: [firstSession] }),
    addTeamMember: async () => firstSession,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => firstSession,
    listTemplates: async () => [],
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    replyBoardThread: async () => null,
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    invokePluginRpc: async () => ({}),
    openInIde2: async () => {},
    attachSession: async () => {},
    ...overrides,
  };
}

describe("TeleportModal", () => {
  it("shows real resolved destination folder, clone note, plain wording for all options, consequence line, and submits exact params", async () => {
    const busySession = makeSession({ status: "working" });
    const onSubmit = vi.fn(async (params: TeleportSessionParams): Promise<TeleportSessionResult> => ({
      ok: true,
      kind: "session",
      targetName: busySession.name,
      toHost: params.toHost,
      moved: [
        {
          sessionId: busySession.id,
          sessionName: busySession.name,
          harness: busySession.harness,
          fromHost: busySession.host,
          toHost: params.toHost,
          fromCwd: busySession.cwd,
          toCwd: params.toCwd ?? "/home/alice/git/hq",
          gitMode: params.gitMode ?? "patch",
          resumeMode: "native",
          generation: 1,
          moveId: "mv-1",
          session: { ...busySession, host: params.toHost },
        },
      ],
    }));
    const onClose = vi.fn();

    const tui = await renderTui(
      <TeleportModal
        target={{ kind: "session", session: busySession }}
        hosts={DEFAULT_HOSTS}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
      { columns: 104, rows: 30 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const initialFrame = tui.lastFrame();
    expect(initialFrame).toContain("Teleport → miles");
    expect(initialFrame).toContain("miles · claude (claude-opus-5-5) · local · /Users/alice/git/hq");
    expect(initialFrame).toContain("garcia · connected · 12ms");

    // Item 1: real resolved destination folder + clone note (not "auto-mapped from $HOME")
    expect(initialFrame).toContain("Folder on garcia");
    expect(initialFrame).toContain("~/git/hq");
    expect(initialFrame).toContain("(will clone from origin if missing)");
    expect(initialFrame).not.toContain("auto-mapped from $HOME");

    // Item 2: plain human-readable option labels and values
    expect(initialFrame).toContain("Uncommitted changes");
    expect(initialFrame).toContain("bring them as they are");
    expect(initialFrame).toContain("If it's working");
    expect(initialFrame).toContain("wait for this step to finish");
    expect(initialFrame).toContain("Bring Claude's memory");
    expect(initialFrame).toContain("‹ yes ›");
    expect(initialFrame).toContain("If the session can't move");
    expect(initialFrame).toContain("stop and tell me");
    expect(initialFrame).not.toContain("never silently starts over");

    // Item 3: consequence line above footer (busy + wait)
    expect(initialFrame).toContain("miles stops here after this step, continues on garcia with the same conversation");
    expect(initialFrame).toContain("retired once garcia confirms.");

    // Cycle host -> gpu-box (offline warning)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("gpu-box · offline");
    expect(tui.lastFrame()).toContain("Target host gpu-box is offline");
    expect(tui.lastFrame()).toContain("Folder on gpu-box");

    // Cycle host -> codex-only (missing required claude harness warning)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("codex-only · connected · 28ms");
    expect(tui.lastFrame()).toContain("missing required harness: claude");

    // Cycle back to garcia
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("garcia · connected · 12ms");

    // Move down to Folder on garcia, edit inline by appending "-work"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("-work");
    await tui.settle();
    expect(tui.lastFrame()).toContain("~/git/hq-work");

    // Move down to Uncommitted changes and verify all 4 plain-English labels via cycling
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("commit them as WIP and push");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("push the branch only");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("leave the repo alone");
    // Cycle back left twice to "commit them as WIP and push" (wip-commit)
    tui.stdin.write("\x1b[D");
    await tui.settle();
    tui.stdin.write("\x1b[D");
    await tui.settle();
    expect(tui.lastFrame()).toContain("commit them as WIP and push");

    // Move down to If it's working -> toggle to "interrupt it" and verify consequence line updates to "right away"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();
    expect(tui.lastFrame()).toContain("interrupt it");
    expect(tui.lastFrame()).toContain("miles stops here right away, continues on garcia");

    // Move down to Bring Claude's memory -> toggle to "no"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();
    expect(tui.lastFrame()).toContain("‹ no ›");

    // Move down to If the session can't move -> toggle to "start fresh there with a summary"
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();
    expect(tui.lastFrame()).toContain("start fresh there with a summary");

    // Submit
    tui.stdin.write("\r");
    await tui.settle();

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({
      target: "sess-miles",
      targetKind: "session",
      toHost: "garcia",
      toCwd: "~/git/hq-work",
      gitMode: "wip-commit",
      interruptIfBusy: true,
      syncMemory: false,
      allowContextHandoffFallback: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("applies per-host pathMappings in Folder preview and renders idle consequence line", async () => {
    const idleSession = makeSession({ status: "completed", repoOriginUrl: undefined });
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    const tui = await renderTui(
      <TeleportModal
        target={{ kind: "session", session: idleSession }}
        hosts={DEFAULT_HOSTS}
        hostPathMappings={{ garcia: { "~/git": "/Volumes/work/git" } }}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
      { columns: 104, rows: 26 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).toContain("Folder on garcia");
    expect(frame).toContain("/Volumes/work/git/hq");
    expect(frame).not.toContain("(will clone from origin if missing)");
    expect(frame).not.toContain("If it's working");
    expect(frame).toContain("miles stops here, continues on garcia with the same conversation");
  });

  it("enforces single-submit lock while Teleporting… and displays inline error without losing selections", async () => {
    const session = makeSession({ harness: "codex", model: "gpt-6.2" });
    let resolvePending: ((value: TeleportSessionResult) => void) | null = null;
    let rejectPending: ((err: Error) => void) | null = null;

    const onSubmit = vi.fn(
      () =>
        new Promise<TeleportSessionResult>((resolve, reject) => {
          resolvePending = resolve;
          rejectPending = reject;
        }),
    );
    const onClose = vi.fn();

    const tui = await renderTui(
      <TeleportModal
        target={{ kind: "session", session }}
        hosts={DEFAULT_HOSTS}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
      { columns: 104, rows: 26 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Non-Claude harness hides Bring Claude's memory row
    expect(tui.lastFrame()).not.toContain("Bring Claude's memory");

    // Cycle Uncommitted changes to "push the branch only" (branch)
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("push the branch only");

    // Press Enter 3 times rapidly while in flight -> single-submit lock holds
    tui.stdin.write("\r");
    tui.stdin.write("\r");
    tui.stdin.write("\r");
    await tui.settle();

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(tui.lastFrame()).toContain("Teleporting…");
    expect(onClose).not.toHaveBeenCalled();

    // Reject first attempt -> displays inline error, stays open, preserves "push the branch only" selection
    rejectPending!(new Error("Target working tree has uncommitted changes"));
    await tui.settle();

    const errFrame = tui.lastFrame();
    expect(errFrame).toContain("✕ Target working tree has uncommitted changes");
    expect(errFrame).toContain("push the branch only");
    expect(onClose).not.toHaveBeenCalled();

    // Retry submit succeeds and closes
    tui.stdin.write("\r");
    await tui.settle();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: session.id,
        toHost: "garcia",
        gitMode: "branch",
        allowContextHandoffFallback: false,
      }),
    );
    resolvePending!({
      ok: true,
      kind: "session",
      targetName: session.name,
      toHost: "garcia",
      moved: [],
    });
    await tui.settle();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes cleanly on Esc without submitting", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const tui = await renderTui(
      <TeleportModal
        target={{ kind: "session", session: makeSession() }}
        hosts={DEFAULT_HOSTS}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
      { columns: 100, rows: 26 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    tui.stdin.write("\x1b");
    await tui.settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("WorkspaceApp /teleport slash command & Ctrl+K palette", () => {
  it("immediately updates AgentSessionPane host label to garcia and shows plain native-move toast", async () => {
    const solo = makeSession({ id: "solo-1", name: "Miles", host: "local" });
    let currentSnapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [solo],
      teams: [],
      hosts: DEFAULT_HOSTS,
      harnesses: [probe("claude"), probe("codex")],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "standalone:solo-1",
      },
      artifacts: [],
    };

    const teleportSession = vi.fn(async (params: TeleportSessionParams): Promise<TeleportSessionResult> => {
      const movedSession: AgentSession = {
        ...solo,
        host: params.toHost,
        cwd: params.toCwd ?? "/home/alice/git/hq",
        teleport: {
          fromHost: "local",
          fromCwd: solo.cwd,
          teleportedAt: NOW,
          generation: 1,
          moveId: "mv-solo-1",
          resumeMode: "native",
        },
      };
      currentSnapshot = { ...currentSnapshot, sessions: [movedSession] };
      return {
        ok: true,
        kind: "session",
        targetName: solo.name,
        toHost: params.toHost,
        moved: [
          {
            sessionId: solo.id,
            sessionName: solo.name,
            harness: solo.harness,
            fromHost: "local",
            toHost: params.toHost,
            fromCwd: solo.cwd,
            toCwd: movedSession.cwd,
            gitMode: params.gitMode ?? "patch",
            resumeMode: "native",
            generation: 1,
            moveId: "mv-solo-1",
            session: movedSession,
          },
        ],
      };
    });
    const getSnapshot = vi.fn(async () => currentSnapshot);
    const backend = makeBackend(currentSnapshot, { teleportSession, getSnapshot });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={currentSnapshot} backend={backend} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Open Watching view (AgentSessionPane) via /watch and verify header shows "local" before move
    tui.stdin.write("/watch\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Miles");
    expect(tui.lastFrame()).toContain("local");

    // Run `/teleport garcia` from AgentSessionPane composer
    tui.stdin.write("/teleport garcia\r");
    await tui.settle();

    const modalFrame = tui.lastFrame();
    expect(modalFrame).toContain("Teleport → Miles");
    expect(modalFrame).toContain("Folder on garcia");
    expect(modalFrame).toContain("~/git/hq");

    // Press Enter to confirm teleport
    tui.stdin.write("\r");
    await tui.settle();

    expect(teleportSession).toHaveBeenCalledTimes(1);
    expect(teleportSession).toHaveBeenCalledWith({
      target: "solo-1",
      targetKind: "session",
      toHost: "garcia",
      gitMode: "patch",
      syncMemory: true,
      allowContextHandoffFallback: false,
    });
    expect(getSnapshot).toHaveBeenCalled();

    // Item 4 & 5: AgentSessionPane header immediately updates to garcia + plain toast shown!
    const afterFrame = tui.lastFrame();
    expect(afterFrame).toContain("Miles moved to garcia, with its conversation");
    expect(afterFrame).toMatch(/Miles.*garcia/);
    expect(afterFrame).not.toContain("Miles · claude-opus-5-5 · local");
    expect(afterFrame).not.toContain("Message Miles · local");
  });

  it("opens TeleportModal for a team via Ctrl+K palette, shows team consequence line, and displays plain team & partial-failure toasts", async () => {
    const team = makeTeam({ id: "team-billing", name: "billing" });
    const m1 = makeSession({ id: "s1", name: "fable", teamId: team.id, harness: "claude" });
    const m2 = makeSession({ id: "s2", name: "astra", teamId: team.id, harness: "codex" });
    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [m1, m2],
      teams: [team],
      hosts: DEFAULT_HOSTS,
      harnesses: [probe("claude"), probe("codex")],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: `team:${team.id}`,
      },
      artifacts: [],
    };

    const teleportSession = vi.fn(async (params: TeleportSessionParams): Promise<TeleportSessionResult> => ({
      ok: true,
      kind: "team",
      targetName: team.name,
      toHost: params.toHost,
      moved: [
        {
          sessionId: m1.id,
          sessionName: m1.name,
          harness: m1.harness,
          fromHost: "local",
          toHost: params.toHost,
          fromCwd: m1.cwd,
          toCwd: "/home/alice/git/billing",
          gitMode: params.gitMode ?? "patch",
          resumeMode: "native",
          generation: 1,
          moveId: "mv-t1",
          session: { ...m1, host: params.toHost },
        },
        {
          sessionId: m2.id,
          sessionName: m2.name,
          harness: m2.harness,
          fromHost: "local",
          toHost: params.toHost,
          fromCwd: m2.cwd,
          toCwd: "/home/alice/git/billing",
          gitMode: params.gitMode ?? "patch",
          resumeMode: "native",
          generation: 1,
          moveId: "mv-t2",
          session: { ...m2, host: params.toHost },
        },
      ],
    }));

    const backend = makeBackend(snapshot, { teleportSession });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Open Ctrl+K command palette and filter for Teleport
    tui.stdin.write("\x0b");
    await tui.settle();
    tui.stdin.write("teleport");
    await tui.settle();

    expect(tui.lastFrame()).toContain("Teleport #billing…");

    // Run the palette command -> opens TeleportModal for #billing
    tui.stdin.write("\r");
    await tui.settle();

    const modalFrame = tui.lastFrame();
    expect(modalFrame).toContain("Teleport → #billing");
    expect(modalFrame).toContain("#billing · 2 agents");
    expect(modalFrame).toContain("Folder on garcia");
    expect(modalFrame).toContain("~/git/billing");
    expect(modalFrame).toContain(
      "#billing (2 agents) stop here, continue on garcia with their conversations",
    );

    // Submit teleport
    tui.stdin.write("\r");
    await tui.settle();

    expect(teleportSession).toHaveBeenCalledTimes(1);
    expect(teleportSession).toHaveBeenCalledWith({
      target: "team-billing",
      targetKind: "team",
      toHost: "garcia",
      gitMode: "patch",
      syncMemory: true,
      allowContextHandoffFallback: false,
    });
    expect(tui.lastFrame()).toContain("#billing (2 agents) moved to garcia");

    // Partial team failure toast check
    const partialTeleport = vi.fn(async (params: TeleportSessionParams): Promise<TeleportSessionResult> => ({
      ok: false,
      kind: "team",
      targetName: team.name,
      toHost: params.toHost,
      moved: [
        {
          sessionId: m1.id,
          sessionName: m1.name,
          harness: m1.harness,
          fromHost: "local",
          toHost: params.toHost,
          fromCwd: m1.cwd,
          toCwd: "/home/alice/git/billing",
          gitMode: params.gitMode ?? "patch",
          resumeMode: "native",
          generation: 1,
          moveId: "mv-p1",
          session: { ...m1, host: params.toHost },
        },
      ],
      failed: [{ sessionId: m2.id, sessionName: m2.name, error: "target repo dirty" }],
    }));
    const partialTui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={makeBackend(snapshot, { teleportSession: partialTeleport })} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => partialTui.unmount());
    await partialTui.settle();
    partialTui.stdin.write("/teleport garcia\r");
    await partialTui.settle();
    partialTui.stdin.write("\r");
    await partialTui.settle();
    expect(partialTui.lastFrame()).toContain("#billing: 1 moved to garcia, 1 failed (astra)");
  });

  it("refuses /teleport with an informative toast on hq2 Assistant or when no remote hosts are configured", async () => {
    const solo = makeSession({ id: "solo-local", name: "Miles", host: "local" });
    const localOnlyHosts: HostRuntimeState[] = [DEFAULT_HOSTS[0]!];
    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [solo],
      teams: [],
      hosts: localOnlyHosts,
      harnesses: [probe("claude")],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "standalone:solo-local",
      },
      artifacts: [],
    };
    const teleportSession = vi.fn();
    const backend = makeBackend(snapshot, { teleportSession });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Local session with no remote hosts -> toast refusal
    tui.stdin.write("/teleport\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("No remote SSH hosts configured");
    expect(tui.lastFrame()).not.toContain("Teleport → Miles");
    expect(teleportSession).not.toHaveBeenCalled();

    // hq2 Assistant -> toast refusal
    const assistantSnap: DaemonSnapshot = {
      ...snapshot,
      hosts: DEFAULT_HOSTS,
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "assistant",
      },
    };
    const asstTui = await renderTui(
      <WorkspaceApp initialSnapshot={assistantSnap} backend={makeBackend(assistantSnap, { teleportSession })} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => asstTui.unmount());
    await asstTui.settle();

    asstTui.stdin.write("/teleport\r");
    await asstTui.settle();
    expect(asstTui.lastFrame()).toContain("Assistant stays local");
    expect(teleportSession).not.toHaveBeenCalled();

    // Non-agent / non-team view (Activity) -> Ctrl+K does not offer Teleport
    const activitySnap: DaemonSnapshot = {
      ...snapshot,
      hosts: DEFAULT_HOSTS,
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "activity",
      },
    };
    const actTui = await renderTui(
      <WorkspaceApp initialSnapshot={activitySnap} backend={makeBackend(activitySnap, { teleportSession })} />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => actTui.unmount());
    await actTui.settle();

    actTui.stdin.write("\x0b");
    await actTui.settle();
    actTui.stdin.write("teleport");
    await actTui.settle();
    expect(actTui.lastFrame()).not.toContain("Teleport Miles");
    expect(teleportSession).not.toHaveBeenCalled();
  });

  it("shows plain context-handoff toast and immediately updates host label when resumeMode is context-handoff", async () => {
    const solo = makeSession({ id: "solo-grok", name: "Coltrane", harness: "grok", model: "grok-4" });
    let snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      sessions: [solo],
      teams: [],
      hosts: DEFAULT_HOSTS,
      harnesses: [probe("grok")],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
      workspace: {
        ...createEmptyWorkspaceState(),
        lastConversationId: "standalone:solo-grok",
      },
      artifacts: [],
    };
    const teleportSession = vi.fn(async (params: TeleportSessionParams): Promise<TeleportSessionResult> => {
      const movedSession: AgentSession = { ...solo, host: params.toHost };
      snap = { ...snap, sessions: [movedSession] };
      return {
        ok: true,
        kind: "session",
        targetName: solo.name,
        toHost: params.toHost,
        moved: [
          {
            sessionId: solo.id,
            sessionName: solo.name,
            harness: solo.harness,
            fromHost: "local",
            toHost: params.toHost,
            fromCwd: solo.cwd,
            toCwd: "/home/alice/git/hq",
            gitMode: params.gitMode ?? "patch",
            resumeMode: "context-handoff",
            generation: 1,
            moveId: "mv-grok",
            session: movedSession,
          },
        ],
      };
    });

    const tui = await renderTui(
      <WorkspaceApp
        initialSnapshot={snap}
        backend={makeBackend(snap, { teleportSession, getSnapshot: async () => snap })}
      />,
      { columns: 130, rows: 34 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    tui.stdin.write("/teleport garcia\r");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).toContain("Coltrane moved to garcia, starting fresh with a summary");
    expect(frame).toContain("Coltrane @garcia");
    expect(frame).not.toContain("Coltrane  local");
  });
});
