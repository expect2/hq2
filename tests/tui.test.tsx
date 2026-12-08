import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonSnapshot,
  ExternalSessionCandidate,
  Team,
} from "../src/shared/protocol.js";
import { loadAllTemplates, loadAllTemplatesAndPrompts } from "../src/shared/templates.js";
import { Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import {
  BOARD_CHANNEL_ALL,
  formatTypingIndicator,
  resolveTypingAgentsForBoard,
} from "../src/tui/BoardView.js";
import { compareSessionsForSidebar, formatCompactModel } from "../src/tui/tokens.js";
import { renderTui } from "./helpers/tui.js";

function createFixtureState(): {
  snapshot: DaemonSnapshot;
  team: Team;
  agentWorking: AgentSession;
  agentWaiting: AgentSession;
  threads: BoardThreadSummary[];
  threadDetail: BoardThread;
  externalCandidates: ExternalSessionCandidate[];
} {
  const team: Team = {
    id: "team-1",
    name: "billing-v2",
    templateName: "feature",
    task: "Add metered Stripe billing",
    boardChannel: "hq/billing-v2",
    createdAt: "2026-11-28T10:00:00Z",
  };
  const agentWorking: AgentSession = {
    id: "sess-1",
    name: "lead",
    teamId: team.id,
    boardProfile: "billing-v2-lead",
    host: "local",
    harness: "claude",
    settings: { model: "opus", effort: "high" },
    cwd: "/repo/wt/lead",
    branch: "hq/billing-v2/lead",
    tmuxSession: "hq2-billing-lead",
    desiredState: "running",
    status: "working",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-28T10:00:00Z",
    lastActivityAt: "2026-11-28T10:05:00Z",
  };
  const agentWaiting: AgentSession = {
    id: "sess-2",
    name: "miles",
    teamId: team.id,
    boardProfile: "billing-v2-miles",
    host: "mini",
    harness: "codex",
    settings: { model: "gpt-5.4" },
    cwd: "/repo/wt/miles",
    branch: "hq/billing-v2/miles",
    tmuxSession: "hq2-billing-miles",
    desiredState: "running",
    status: "waiting_for_input",
    statusDetail: "git push -u origin hq/billing-v2/miles",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-28T10:01:00Z",
    lastActivityAt: "2026-11-28T10:06:00Z",
  };

  const threads: BoardThreadSummary[] = [
    {
      id: "msg_dec1",
      channel: "hq/billing-v2",
      title: "Should metered usage aggregate hourly or daily?",
      preview: "@billing-v2-lead proposes hourly rollup for Stripe.",
      authorLabel: "@billing-v2-lead",
      isHuman: false,
      labels: { status: "open" },
      replyCount: 1,
      createdAt: "2026-11-28T10:02:00Z",
      updatedAt: "2026-11-28T10:04:00Z",
    },
  ];
  const threadDetail: BoardThread = {
    root: {
      id: "msg_dec1",
      channel: "hq/billing-v2",
      text: "Should metered usage aggregate hourly or daily?",
      createdAt: "2026-11-28T10:02:00Z",
      by: { profile: "billing-v2-lead" },
      labels: { status: "open" },
    },
    replies: [
      {
        id: "msg_rep1",
        channel: "hq/billing-v2",
        threadId: "msg_dec1",
        text: "Hourly matches our webhook cadence.",
        createdAt: "2026-11-28T10:04:00Z",
        by: { profile: "billing-v2-miles" },
      },
    ],
  };

  const externalCandidates: ExternalSessionCandidate[] = [
    {
      harness: "claude",
      host: "local",
      sessionId: "ext-uuid-999",
      cwd: "/work/existing",
      title: "Existing architecture chat",
      updatedAt: "2026-11-28T09:50:00Z",
      isLiveElsewhere: true,
      supportsFork: true,
    },
    ...Array.from({ length: 24 }, (_, idx) => ({
      harness: "codex" as const,
      host: "local",
      sessionId: `ext-scroll-${idx + 1}`,
      cwd: "/work/existing",
      title: `Session item #${idx + 2}`,
      updatedAt: "2026-11-28T09:00:00Z",
      isLiveElsewhere: false,
      supportsFork: true,
    })),
  ];

  const snapshot: DaemonSnapshot = {
    daemonPid: 1234,
    hostAlias: "local",
    sessions: [agentWorking, agentWaiting],
    teams: [team],
    hosts: [
      { alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] },
      { alias: "mini", target: "dev@mini", status: "connected", rttMs: 14, harnesses: [] },
    ],
    harnesses: [
      { id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" },
      { id: "codex", name: "Codex CLI", available: true, binary: "codex", source: "builtin" },
    ],
    boardConfigured: true,
    boardStatus: "eng-board",
    pluginViews: [],
    plugins: [],
  };

  return { snapshot, team, agentWorking, agentWaiting, threads, threadDetail, externalCandidates };
}

describe("Pure-black OpenTUI cockpit", () => {
  it("renders Team Row Board Peek, Agent terminal preview, permission key passthrough, Board inline reply, and modals", async () => {
    const fx = createFixtureState();
    const sendInput = vi.fn(async () => {});
    const replyBoardThread = vi.fn(async () => {});
    const postBoardMessage = vi.fn(async () => {});
    const attachSession = vi.fn(async () => {});
    const openInIde2 = vi.fn(async () => {});

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async (id) =>
        id === "sess-2"
          ? "\x1b[33mAllow command: git push -u origin hq/billing-v2/miles?\x1b[0m\n1. Yes, allow once"
          : "\x1b[32m● Running vitest suite...\x1b[0m",
      sendInput,
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [fx.agentWorking] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => fx.externalCandidates,
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      listBoardChannels: async () => ["decisions", "hq/billing-v2", "general"],
      listBoardThreads: async () => fx.threads,
      readBoardThread: async () => fx.threadDetail,
      replyBoardThread,
      postBoardMessage,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession,
      openInIde2,
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={fx.snapshot} captureIntervalMs={60_000} />,
    );

    // 1. Row 0 is the waiting agent in the transient "Needs you" group (compact 1-row header —
    // the pixel masthead is retired); row 1 is the Team header -> Team Row Board Peek & pure-black surface!
    const initialFrame = tui.lastFrame();
    expect(initialFrame).toContain("hq2");
    expect(initialFrame).not.toContain("█▀▀▀█▄");
    expect(initialFrame).toContain("WAITING FOR INPUT");
    tui.stdin.write("\x1b[B");
    await tui.settle();
    const teamFrame = tui.lastFrame();
    expect(teamFrame).toContain("billing-v2  #hq/billing-v2");
    expect(teamFrame).toContain("TEAM BOARD");
    expect(teamFrame).toContain("Should metered usage aggregate hourly or daily?");
    expect(teamFrame.split("\n")[0]).toContain("▲ 1 need you");

    // Verify pure-black ground token (`paper` / `pane`) is used
    const allBgs = new Set(tui.spans().flat().map((s) => s.bg).filter(Boolean));
    expect(allBgs.has("paper") || allBgs.has("pane")).toBe(true);

    // 2. Waiting-for-input agents sort FIRST (`miles` is in "Needs you" row 0; `lead` stays under the team)
    // Arrow keys navigate the left sidebar directly.
    tui.stdin.write("\x1b[A");
    await tui.settle();
    expect(tui.lastFrame()).toContain("WAITING FOR INPUT");
    expect(tui.lastFrame()).toContain("git push -u origin hq/billing-v2/miles");

    // Direct permission key passthrough `1` works in keys mode once the request has been on screen
    // for the approval arming delay (400 ms).
    await new Promise((r) => setTimeout(r, 450));
    tui.stdin.write("1");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith("sess-2", "1", { literal: true, enter: true });

    // Empty Enter on agent row -> opens full-screen ConversationView with composer already open; Esc -> Esc returns
    tui.stdin.write("\r");
    await tui.settle();
    expect(attachSession).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("FOLLOW");
    expect(tui.lastFrame()).toContain("Message miles");
    tui.stdin.write("\x1b"); // Hotkey mode
    await tui.settle();
    tui.stdin.write("\x1b"); // Back to Agents 2-pane
    await tui.settle();

    tui.stdin.write("\x1b"); // Hotkey mode
    await tui.settle();
    tui.stdin.write("t");
    await tui.settle();
    expect(attachSession).toHaveBeenCalledWith(fx.agentWaiting);

    // Move down past the team header to `lead` (working, row 2) -> live ANSI capture + `i` opens in ide2
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Running vitest suite...");
    tui.stdin.write("i");
    await tui.settle();
    expect(openInIde2).toHaveBeenCalledWith(fx.agentWorking);

    // 3. Switch to Slack-style 2-pane Board (`b`): Channels | Wide Channel Feed (Thread Drawer closed by default!)
    tui.stdin.write("b");
    await tui.settle();
    const boardFrame = tui.lastFrame();
    expect(boardFrame).toContain("Channels");
    expect(boardFrame).toContain("All activity");
    expect(boardFrame).toContain("Open decisions");
    expect(boardFrame).toContain("Message #hq/billing-v2");
    expect(boardFrame).not.toContain("Thread · #hq/billing-v2");

    // Switch focus left to Channels (`←`), move down to Open decisions (`↓`), back to Feed (`→`)
    tui.stdin.write("\x1b[D");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Open decisions (1 message)");
    tui.stdin.write("\x1b[C");
    await tui.settle();

    // Press empty Enter to open the Slack Thread Drawer (auto-collapses Channels sidebar!)
    tui.stdin.write("\r");
    await tui.settle();
    const threadOpenFrame = tui.lastFrame();
    expect(threadOpenFrame).toContain("Thread · #hq/billing-v2");
    expect(threadOpenFrame).toContain("Hourly matches our webhook cadence.");
    expect(threadOpenFrame).toContain("Reply in thread · #hq/billing-v2");
    expect(threadOpenFrame).not.toContain("All activity");

    // Type reply immediately inside the open Thread Drawer!
    tui.stdin.write("Go with hourly");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(replyBoardThread).toHaveBeenCalledWith("msg_dec1", "Go with hourly");

    // Close Thread Drawer (`Esc` to Reader -> `q` closes drawer) -> returns cleanly to 2-pane Channel View!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("q");
    await tui.settle();
    expect(tui.lastFrame()).toContain("All activity");
    expect(tui.lastFrame()).toContain("Message #");
    tui.stdin.write("New decision topic");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(postBoardMessage).toHaveBeenCalledWith("decisions", "New decision topic");

    // 4. Enter hotkey mode (`Esc`), open New Team modal (`n`), close (`Esc`), then open Import modal (`m`)
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("n");
    await tui.settle();
    expect(tui.lastFrame()).toContain("New Team");
    tui.stdin.write("\x1b");
    await tui.settle();

    tui.stdin.write("m");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Import Existing Session");
    expect(tui.lastFrame()).toContain("(1/25)");
    expect(tui.lastFrame()).toContain("Existing architecture chat");
    expect(tui.lastFrame()).toContain("[live→fork]");
    expect(tui.lastFrame()).toContain("more below");

    // Scroll down past the bottom of the visible window -> list scrolls smoothly!
    for (let k = 0; k < 22; k++) {
      tui.stdin.write("j");
    }
    await tui.settle();
    const scrolledFrame = tui.lastFrame();
    expect(scrolledFrame).toContain("(23/25)");
    expect(scrolledFrame).toContain("Session item #23");
    expect(scrolledFrame).toContain("more above");
    expect(scrolledFrame).not.toContain("Existing architecture chat");

    // Close Import modal, switch to Agents (`a`), Esc to hotkey mode, and press + -> opens Add Teammate modal
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("a");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("+");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Add Teammate");
    tui.stdin.write("\x1b");
    await tui.settle();

    // Press B -> opens Connect Vercel Board modal
    tui.stdin.write("B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Connect Vercel Board");

    await tui.unmount();
  });

  it("opens Connect Vercel Board automatically on launch when Board is not configured yet", async () => {
    const fx = createFixtureState();
    const unconfiguredSnapshot: DaemonSnapshot = {
      ...fx.snapshot,
      boardConfigured: false,
      boardStatus: undefined,
      boardAuth: {
        state: "unconfigured",
        vercelCliAvailable: true,
        vercelUser: "alice",
        availableTeams: [{ slug: "acme", name: "Acme" }],
        checkedAt: "2026-11-29T08:00:00Z",
      },
    };

    const configureBoard = vi.fn(async (p) => ({
      state: "ready" as const,
      vercelCliAvailable: true,
      vercelUser: "alice",
      scope: p.scope,
      boardName: p.name,
      availableTeams: [{ slug: "acme", name: "Acme" }],
      checkedAt: "2026-11-29T08:01:00Z",
    }));

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => unconfiguredSnapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [fx.agentWorking] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      checkBoardStatus: async () => unconfiguredSnapshot.boardAuth!,
      configureBoard,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/repo"
        initialSnapshot={unconfiguredSnapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Board setup modal opens immediately on launch and suggests creating a new board automatically
    expect(tui.lastFrame()).toContain("Connect Vercel Board");
    expect(tui.lastFrame()).toContain("Quick start:");
    expect(tui.lastFrame()).toContain("Ctrl+N");
    expect(tui.lastFrame()).toContain("acme/repo");

    // Pressing Ctrl+N creates & connects the suggested board automatically with ensure: true
    tui.stdin.write("\x0e");
    await tui.settle();
    expect(configureBoard).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "acme",
        name: "repo",
        ensure: true,
      }),
    );

    // Re-open with B and verify Esc dismisses cleanly without re-opening
    tui.stdin.write("B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Connect Vercel Board");
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Connect Vercel Board");
    expect(tui.lastFrame().split("\n")[0]).toContain("board setup  B");

    await tui.unmount();
  });

  it("supports less keybindings in Thread reader: counts (10j, 50%), / and ? search, &filter, F follow, h/? Help, and q back", async () => {
    const fx = createFixtureState();
    let listeners: Array<(evt: import("../src/shared/protocol.js").DaemonEvent) => void> = [];
    let currentThread: BoardThread = {
      root: {
        id: "msg_long",
        channel: "decisions",
        text: "ALPHA_START root decision message",
        createdAt: "2026-11-28T10:00:00Z",
        by: { profile: "lead" },
        labels: { status: "open" },
      },
      replies: Array.from({ length: 30 }, (_, idx) => ({
        id: `msg_r_${idx + 1}`,
        channel: "decisions",
        threadId: "msg_long",
        text:
          idx === 14
            ? "MIDDLE_NEEDLE critical finding here"
            : idx === 29
              ? "OMEGA_END final reply in thread"
              : `Reply number ${idx + 1} discussing rollout step`,
        createdAt: `2026-11-28T10:${String(idx + 1).padStart(2, "0")}:00Z`,
        by: { profile: idx % 2 === 0 ? "miles" : "jerry" },
      })),
    };

    const longSummary: BoardThreadSummary = {
      id: "msg_long",
      channel: "decisions",
      title: "ALPHA_START root decision message",
      preview: "OMEGA_END final reply in thread",
      authorLabel: "@lead",
      isHuman: false,
      labels: { status: "open" },
      replyCount: 30,
      createdAt: "2026-11-28T10:00:00Z",
      updatedAt: "2026-11-28T10:30:00Z",
    };

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: (cb) => {
        listeners.push(cb);
        return () => {
          listeners = listeners.filter((l) => l !== cb);
        };
      },
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [fx.agentWorking] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      listBoardChannels: async () => ["decisions"],
      listBoardThreads: async () => [longSummary],
      readBoardThread: async () => currentThread,
      replyBoardThread: async () => {},
      postBoardMessage: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={fx.snapshot} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    // Enter Hotkey mode (`Esc`), then `?` outside Thread reader opens full hq2 Help summary
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("?");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hq2 Help — Keybindings Summary");
    // (Help is a scrollable two-column dialog now; the READER mode is documented on its first page)
    expect(tui.lastFrame()).toContain("READER");
    tui.stdin.write("\x1b");
    await tui.settle();

    // Switch to Board (`b`), Enter into Thread reader, then `Esc` to enter `less` hotkey mode
    // Opening a thread automatically scrolls to the newest messages (100% / bottom)!
    tui.stdin.write("b");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Reply number 29");
    expect(tui.lastFrame()).toContain("OMEGA_END");
    expect(tui.lastFrame()).toContain("(100%)");
    expect(tui.lastFrame()).not.toContain("Reply number 1 discussing");

    // `k` scrolls up by 1 immediately (unpinning from 100%), then `G` jumps back to bottom (100%)
    tui.stdin.write("k");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("(100%)");
    tui.stdin.write("G");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Reply number 29");
    expect(tui.lastFrame()).toContain("(100%)");

    // `g` jumps back to top (0%), `50%` jumps to middle, `10j` scrolls 10 lines
    tui.stdin.write("g");
    await tui.settle();
    expect(tui.lastFrame()).toContain("ALPHA_START");
    expect(tui.lastFrame()).toContain("(0%)");
    tui.stdin.write("50%");
    await tui.settle();
    expect(tui.lastFrame()).toMatch(/\(5[01]%\)/);
    tui.stdin.write("g");
    await tui.settle();
    tui.stdin.write("10j");
    await tui.settle();
    expect(tui.lastFrame()).toContain("11-");

    // Forward search `/` finds MIDDLE_NEEDLE
    tui.stdin.write("g");
    await tui.settle();
    tui.stdin.write("/MIDDLE_NEEDLE\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("MIDDLE_NEEDLE");
    expect(tui.lastFrame()).toContain("match 1/1");

    // Backward search `?` from bottom finds MIDDLE_NEEDLE going upward
    tui.stdin.write("G");
    await tui.settle();
    tui.stdin.write("?MIDDLE_NEEDLE\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("MIDDLE_NEEDLE");
    expect(tui.lastFrame()).toContain("?MIDDLE_NEEDLE");

    // `&pattern` filters thread to only matching lines, `&` + Enter clears filter (exact `man less` behavior)
    tui.stdin.write("&MIDDLE_NEEDLE\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("& Thread · #decisions");
    expect(tui.lastFrame()).toContain("1-1/1/95");
    expect(tui.lastFrame()).toContain("MIDDLE_NEEDLE");
    expect(tui.lastFrame()).not.toContain("Reply number 1");
    tui.stdin.write("&\r");
    await tui.settle();
    tui.stdin.write("g");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Reply number 1");

    // `F` Follow mode auto-scrolls when a new reply arrives via `board.activity`
    tui.stdin.write("F");
    await tui.settle();
    expect(tui.lastFrame()).toContain("FOLLOW");
    currentThread = {
      ...currentThread,
      replies: [
        ...currentThread.replies,
        {
          id: "msg_r_live",
          channel: "decisions",
          threadId: "msg_long",
          text: "LIVE_FOLLOW_REPLY just landed!",
          createdAt: "2026-11-28T11:00:00Z",
          by: { profile: "lead" },
        },
      ],
    };
    for (const cb of listeners) {
      cb({ type: "board.activity", channel: "decisions", threadId: "msg_long" });
    }
    await tui.settle();
    expect(tui.lastFrame()).toContain("LIVE_FOLLOW_REPLY");

    // `q` stops Follow mode first, second `q` returns to Conversations (does NOT quit hq2!)
    tui.stdin.write("q");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Follow mode stopped");
    expect(tui.lastFrame()).not.toContain("#decisions FOLLOW");
    // `h` inside Thread reader opens full hq2 Help summary
    tui.stdin.write("h");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hq2 Help — Keybindings Summary");
    tui.stdin.write("q");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("hq2 Help — Keybindings Summary");

    // `q` in Thread reader closes Thread Drawer back to 2-pane Slack Channel Feed without closing hq2!
    tui.stdin.write("q");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Channels");
    expect(tui.lastFrame()).not.toContain("Thread · #decisions");

    await tui.unmount();
  });

  it("formats and resolves Board typing indicators and renders them in channel & thread views", async () => {
    // 1. Unit checks for formatTypingIndicator
    expect(formatTypingIndicator([], 0)).toBeNull();
    expect(formatTypingIndicator(["lead"], 0)).toContain("lead is typing…");
    expect(formatTypingIndicator(["lead", "miles"], 0)).toContain("lead and miles are typing…");
    expect(formatTypingIndicator(["a", "b", "c"], 0)).toContain("a, b, and c are typing…");
    expect(formatTypingIndicator(["a", "b", "c", "d"], 0)).toContain("a, b, and 2 others are typing…");

    // 2. Unit checks for resolveTypingAgentsForBoard (exact thread tracking + cross-thread exclusion + fallback)
    const fx = createFixtureState();
    const workingOnT1: AgentSession = {
      ...fx.agentWorking,
      id: "s-lead",
      name: "lead",
      status: "working",
      activeBoardThreadId: "msg_dec1",
      activeBoardChannel: "hq/billing-v2",
    };
    const workingOnT2: AgentSession = {
      ...fx.agentWaiting,
      id: "s-miles",
      name: "miles",
      boardProfile: "billing-v2-miles",
      status: "working",
      activeBoardThreadId: "msg_other",
      activeBoardChannel: "hq/billing-v2",
    };
    const workingFallback: AgentSession = {
      ...fx.agentWaiting,
      id: "s-qa",
      name: "qa",
      boardProfile: "billing-v2-qa",
      status: "working",
      activeBoardThreadId: undefined,
      activeBoardChannel: undefined,
    };

    const resolved = resolveTypingAgentsForBoard({
      sessions: [workingOnT1, workingOnT2, workingFallback],
      teams: [fx.team],
      selectedChannelKey: "hq/billing-v2",
      visibleThreads: fx.threads,
      activeThread: fx.threadDetail, // root.id = "msg_dec1", channel = "hq/billing-v2"
    });
    expect(resolved.threadTypers).toEqual(["lead", "qa"]); // miles is explicitly on msg_other -> excluded!
    expect(resolved.channelTypers).toEqual(["lead", "miles", "qa"]);
    expect(resolved.typingThreadIds.has("msg_dec1")).toBe(true);
    expect(resolved.typingThreadIds.has("msg_other")).toBe(true);
    expect(resolved.typingChannels.has("hq/billing-v2")).toBe(true);

    // In All activity view, labels include team prefix (`billing-v2/lead`)
    const resolvedAll = resolveTypingAgentsForBoard({
      sessions: [workingOnT1],
      teams: [fx.team],
      selectedChannelKey: BOARD_CHANNEL_ALL,
      visibleThreads: fx.threads,
      activeThread: null,
    });
    expect(resolvedAll.channelTypers).toEqual(["billing-v2/lead"]);

    // 3. End-to-end Board TUI rendering: typing in Channel Feed + thread pill + Thread Drawer + auto-scroll on live reply
    let listeners: Array<(evt: import("../src/shared/protocol.js").DaemonEvent) => void> = [];
    let currentThread: BoardThread = {
      root: {
        id: "msg_dec1",
        channel: "hq/billing-v2",
        text: "ROOT_TOP billing migration plan",
        createdAt: "2026-11-28T10:00:00Z",
        by: { profile: "billing-v2-lead" },
        labels: {},
      },
      replies: Array.from({ length: 24 }, (_, idx) => ({
        id: `msg_r_${idx + 1}`,
        channel: "hq/billing-v2",
        threadId: "msg_dec1",
        text: `Billing step ${idx + 1}`,
        createdAt: `2026-11-28T10:${String(idx + 1).padStart(2, "0")}:00Z`,
        by: { profile: "billing-v2-lead" },
      })),
    };
    const snapshotWithTypers: DaemonSnapshot = {
      ...fx.snapshot,
      sessions: [workingOnT1, fx.agentWaiting],
    };
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snapshotWithTypers,
      subscribe: (cb) => {
        listeners.push(cb);
        return () => {
          listeners = listeners.filter((l) => l !== cb);
        };
      },
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => workingOnT1,
      createTeam: async () => ({ team: fx.team, sessions: [workingOnT1] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => workingOnT1,
      listTemplates: async () => loadAllTemplates(),
      listBoardChannels: async () => ["hq/billing-v2"],
      listBoardThreads: async () => [fx.threads[0]!],
      readBoardThread: async () => currentThread,
      replyBoardThread: async () => {},
      postBoardMessage: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshotWithTypers} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    // Switch to Board (`Esc` -> `b`): Channel Feed shows typing indicator & thread card pill
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("billing-v2/lead is typing…");
    expect(tui.lastFrame()).toContain("typing…");

    // Open thread (`Enter`): lands scrolled at bottom (newest message visible) AND shows `lead is typing…`
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Billing step 24");
    expect(tui.lastFrame()).toContain("(100%)");
    expect(tui.lastFrame()).toContain("lead is typing…");

    // New live reply arrives while pinned at bottom (no `F` follow mode required!) -> auto-scrolls to newest reply!
    currentThread = {
      ...currentThread,
      replies: [
        ...currentThread.replies,
        {
          id: "msg_r_25",
          channel: "hq/billing-v2",
          threadId: "msg_dec1",
          text: "AUTO_SCROLLED_NEWEST_REPLY",
          createdAt: "2026-11-28T10:30:00Z",
          by: { profile: "billing-v2-lead" },
        },
      ],
    };
    for (const cb of listeners) {
      cb({ type: "board.activity", channel: "hq/billing-v2", threadId: "msg_dec1" });
    }
    await tui.settle();
    expect(tui.lastFrame()).toContain("AUTO_SCROLLED_NEWEST_REPLY");
    expect(tui.lastFrame()).toContain("(100%)");

    // When user scrolls up to top (`Esc` -> `g`) and another reply arrives, stay at user's scroll position
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("g");
    await tui.settle();
    expect(tui.lastFrame()).toContain("ROOT_TOP");
    currentThread = {
      ...currentThread,
      replies: [
        ...currentThread.replies,
        {
          id: "msg_r_26",
          channel: "hq/billing-v2",
          threadId: "msg_dec1",
          text: "SHOULD_NOT_JUMP_AWAY_REPLY",
          createdAt: "2026-11-28T10:31:00Z",
          by: { profile: "billing-v2-lead" },
        },
      ],
    };
    for (const cb of listeners) {
      cb({ type: "board.activity", channel: "hq/billing-v2", threadId: "msg_dec1" });
    }
    await tui.settle();
    expect(tui.lastFrame()).toContain("ROOT_TOP");
    expect(tui.lastFrame()).not.toContain("SHOULD_NOT_JUMP_AWAY_REPLY");

    // Once agent completes its turn, typing indicator disappears
    for (const cb of listeners) {
      cb({
        type: "session.updated",
        session: {
          ...workingOnT1,
          status: "completed",
          activeBoardThreadId: undefined,
          activeBoardChannel: undefined,
        },
      });
    }
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("is typing…");

    await tui.unmount();
  });

  it("supports inline arrow-based Move Mode (M + arrows) and opening ide2 on Team rows", async () => {
    const fx = createFixtureState();
    const teamWithRepo: Team = { ...fx.team, repoRoot: "/repo" };
    const snapshot: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [teamWithRepo],
    };
    const moveSession = vi.fn(async (params) => ({
      ...fx.agentWorking,
      teamId: params.intoTeamId ?? undefined,
    }));
    const openInIde2 = vi.fn(async () => {});

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: teamWithRepo, sessions: [fx.agentWorking] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      moveSession,
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2,
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/repo"
        initialSnapshot={snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Row 0 is `miles` (waiting → transient "Needs you" group); row 1 is the team row `billing-v2`;
    // pressing `i` there opens team.repoRoot in ide2
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("i");
    await tui.settle();
    expect(openInIde2).toHaveBeenCalledWith({
      host: "local",
      cwd: "/repo",
      repoRoot: "/repo",
    });

    // Move back up to `miles` (already in hotkey/list mode), then `M` to enter inline Move Mode
    // (the moving agent is shown at its target position instead of the "Needs you" group)
    tui.stdin.write("\x1b[A");
    await tui.settle();
    tui.stdin.write("M");
    await tui.settle();
    expect(tui.lastFrame()).toMatch(/MOVE .*↑↓ target/);
    expect(tui.lastFrame()).toContain("↕");

    // Press Left arrow (`h`) to pull out to Standalone -> shows `→ solo` and `restart:off`
    tui.stdin.write("h");
    await tui.settle();
    expect(tui.lastFrame()).toContain("→ solo");
    expect(tui.lastFrame()).toContain("r restart off");

    // Confirm with Enter
    tui.stdin.write("\r");
    await tui.settle();
    expect(moveSession).toHaveBeenCalledWith({
      target: "sess-2",
      intoTeamId: null,
      restart: undefined,
    });

    await tui.unmount();
  });

  it("opens Templates & System Prompts modal via [T] and supports editing & resetting overrides", async () => {
    const fx = createFixtureState();
    const prepareTemplateForEdit = vi.fn(async (params: { name: string }) => ({
      filePath: `/tmp/${params.name}.md`,
      created: true,
    }));
    const openInEditor = vi.fn(async () => {});
    const resetTemplateOverride = vi.fn(async (params: { name: string }) => ({
      deleted: true,
      filePath: `/tmp/${params.name}.md`,
    }));

    const all = loadAllTemplatesAndPrompts();
    const customizedSystem = all.system.map((s) =>
      s.name === "board-wakeup" ? { ...s, source: "user" as const } : s,
    );

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => all.team,
      listAllTemplates: async () => ({ team: all.team, system: customizedSystem }),
      prepareTemplateForEdit,
      resetTemplateOverride,
      openInEditor,
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/repo"
        initialSnapshot={fx.snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Press `T` to open Templates & System Prompts modal
    tui.stdin.write("T");
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Templates & System Prompts");
    expect(frame).toContain("COOPERATION TEMPLATES");
    expect(frame).toContain("AGENT SYSTEM PROMPT");
    expect(frame).toContain("MESSAGES SENT TO AGENTS");
    expect(frame).toContain("BOARD NOTICES");
    expect(frame).toContain("jam");
    expect(frame).toContain("spotlight");

    // Press `e` on selected team template -> prepares edit & opens editor
    tui.stdin.write("e");
    await tui.settle();
    expect(prepareTemplateForEdit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "team", name: all.team[0]!.name, scope: "user" }),
    );
    expect(openInEditor).toHaveBeenCalledWith(`/tmp/${all.team[0]!.name}.md`);

    await tui.unmount();
  });

  it("opens Ide2 Repo Picker modal on [i] when a multi-repo folder has multiple repos and supports [d] diff", async () => {
    const fx = createFixtureState();
    const openInIde2 = vi.fn(async () => {});
    const resolveIde2Targets = vi.fn(async () => [
      { host: "local", path: "/workspace/api", name: "api", branch: "feat/pay", dirtyCount: 3 },
      { host: "local", path: "/workspace/web", name: "web", branch: "main", dirtyCount: 0 },
    ]);

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      resolveIde2Targets,
      openInIde2,
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/workspace"
        initialSnapshot={fx.snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Press `i` on Team row -> opens Repo Picker modal sorted dirty-first
    tui.stdin.write("i");
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Open in ide2");
    expect(frame).toContain("api");
    expect(frame).toContain("● 3 modified");
    expect(frame).toContain("web");

    // Press `d` -> launches ide2 in --diff mode on selected repo (`api`)
    tui.stdin.write("d");
    await tui.settle();
    expect(openInIde2).toHaveBeenCalledWith({
      host: "local",
      cwd: "/workspace/api",
      repoRoot: "/workspace/api",
      diff: true,
    });

    await tui.unmount();
  });

  it("creates a blank team with shared context via [n] modal and edits team context via [e]", async () => {
    const fx = createFixtureState();
    fx.snapshot.teams.push({
      id: "team-blank",
      name: "infra",
      context: "Use Terraform 1.9 modules only.",
      boardChannel: "hq/infra",
      cwd: "/workspace",
      createdAt: new Date().toISOString(),
    });
    const createTeam = vi.fn(async () => ({ team: fx.team, sessions: [] }));
    const updateTeamContext = vi.fn(async (_target: string, context?: string) => ({
      ...fx.team,
      context,
    }));
    const editTextInEditor = vi.fn(async () => "Updated team brief from $EDITOR");

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam,
      updateTeamContext,
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates(),
      editTextInEditor,
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/workspace"
        initialSnapshot={fx.snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Template-free team row renders cleanly without "undefined"
    expect(tui.lastFrame()).toContain("infra");
    expect(tui.lastFrame()).not.toContain("undefined");

    // Pressing `e` on the Team row (row 1, below the "Needs you" agent) opens editor & saves updated shared context
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("e");
    await tui.settle();
    expect(editTextInEditor).toHaveBeenCalledWith("", "team-billing-v2-context");
    expect(updateTeamContext).toHaveBeenCalledWith("team-1", "Updated team brief from $EDITOR");

    // Press `n` -> opens New Team modal defaulting to `none` (no template) with Context field
    tui.stdin.write("n");
    await tui.settle();
    const modalFrame = tui.lastFrame();
    expect(modalFrame).toContain("New Team");
    expect(modalFrame).toContain("none");
    expect(modalFrame).toContain("(no template)");
    expect(modalFrame).toContain("Context");
    expect(modalFrame).toContain("optional shared context");

    // Type team name `core-api`, advance to Context, type inline shared context, and submit
    tui.stdin.write("core-api");
    await tui.settle();
    tui.stdin.write("\r"); // -> Template (none)
    await tui.settle();
    tui.stdin.write("\r"); // -> Directory
    await tui.settle();
    tui.stdin.write("\r"); // -> Context (optional)
    await tui.settle();
    tui.stdin.write("Do not break v1 REST contracts");
    await tui.settle();
    tui.stdin.write("\r"); // -> submit!
    await tui.settle();

    expect(createTeam).toHaveBeenCalledWith({
      name: "core-api",
      templateName: undefined,
      task: undefined,
      context: "Do not break v1 REST contracts",
      cwd: "/workspace",
      slots: [],
    });

    // Open New Team modal again and copy shared context from existing team `infra`
    createTeam.mockClear();
    tui.stdin.write("n");
    await tui.settle();
    tui.stdin.write("infra-eu");
    await tui.settle();
    tui.stdin.write("\r"); // -> Start From (`none`)
    await tui.settle();
    tui.stdin.write(" "); // -> cycles to `copy: infra`
    await tui.settle();
    const copyFrame = tui.lastFrame();
    expect(copyFrame).toContain("copy: infra");
    expect(copyFrame).toContain("Use Terraform 1.9 modules only.");
    tui.stdin.write("\r"); // -> Directory
    await tui.settle();
    tui.stdin.write("\r"); // -> Context (pre-filled)
    await tui.settle();
    tui.stdin.write("\r"); // -> submit!
    await tui.settle();

    expect(createTeam).toHaveBeenCalledWith({
      name: "infra-eu",
      templateName: undefined,
      task: undefined,
      context: "Use Terraform 1.9 modules only.",
      cwd: "/workspace",
      slots: [],
    });

    await tui.unmount();
  });

  it("displays compact model badges in the session header and sorts agents by waiting status then recent message time", async () => {
    expect(formatCompactModel("claude-opus-5-5", "claude")).toBe("opus-5.5");
    expect(formatCompactModel("claude-sonnet-4-6-20260101", "claude")).toBe("sonnet-4.6");
    expect(formatCompactModel("Gemini 4 Neon", "agy")).toBe("gemini-4-neon");
    expect(formatCompactModel("GPT-6.2-Astra", "codex")).toBe("gpt-6.2-astra");
    expect(formatCompactModel(undefined, "claude")).toBe("claude");

    const mk = (overrides: Partial<AgentSession>): AgentSession => ({
      id: overrides.id ?? "s",
      name: overrides.name ?? "s",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: "/workspace",
      tmuxSession: "hq2-s",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-11-30T08:00:00.000Z",
      lastActivityAt: "2026-11-30T08:00:00.000Z",
      ...overrides,
    });

    const olderCompleted = mk({
      id: "solo-old",
      name: "older-agent",
      title: "Older Agent",
      model: "claude-sonnet-4-6",
      status: "completed",
      lastMessageAt: "2026-11-30T09:00:00.000Z",
    });
    const newerCompleted = mk({
      id: "solo-new",
      name: "newer-agent",
      title: "Newer Agent",
      harness: "agy",
      model: "Gemini 4 Neon",
      status: "completed",
      lastMessageAt: "2026-11-30T12:00:00.000Z",
    });
    const workingAgent = mk({
      id: "solo-work",
      name: "working-agent",
      title: "Working Agent",
      harness: "codex",
      model: "GPT-6.2-Astra",
      status: "working",
      lastMessageAt: "2026-11-30T10:00:00.000Z",
    });
    const waitingAgent = mk({
      id: "solo-wait",
      name: "waiting-agent",
      title: "Waiting Agent",
      model: "claude-opus-5-5",
      status: "waiting_for_input",
      lastMessageAt: "2026-11-30T08:30:00.000Z",
    });

    const sorted = [olderCompleted, newerCompleted, workingAgent, waitingAgent].sort(
      compareSessionsForSidebar,
    );
    expect(sorted.map((s) => s.id)).toEqual([
      "solo-wait",
      "solo-work",
      "solo-new",
      "solo-old",
    ]);

    const snapshot: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      teams: [],
      sessions: [olderCompleted, newerCompleted, workingAgent, waitingAgent],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      boardConfigured: true,
      pluginViews: [],
      plugins: [],
    };

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => waitingAgent,
      createTeam: async () => ({
        team: { id: "t", name: "t", boardChannel: "hq/t", createdAt: "" },
        sessions: [],
      }),
      addTeamMember: async () => waitingAgent,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => waitingAgent,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/workspace" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    const frame = tui.lastFrame();
    // The model badge lives in the selected agent's session header (the waiting agent is selected);
    // sidebar rows show activity + age instead of the model.
    expect(frame).toContain("opus-5.5");
    expect(frame).not.toContain("gpt-6.2-astra");
    expect(frame).not.toContain("gemini-4-neon");
    expect(frame).not.toContain("sonnet-4.6");

    // Verify rendered order in left pane: Waiting -> Working -> Newer Completed -> Older Completed
    const iWait = frame.indexOf("Waiting Agent");
    const iWork = frame.indexOf("Working Agent");
    const iNew = frame.indexOf("Newer Agent");
    const iOld = frame.indexOf("Older Agent");
    expect(iWait).toBeGreaterThan(-1);
    expect(iWait).toBeLessThan(iWork);
    expect(iWork).toBeLessThan(iNew);
    expect(iNew).toBeLessThan(iOld);

    await tui.unmount();
  });

  it("enforces 2-step stop-then-delete with confirmation on [d] in Agents view", async () => {
    const fx = createFixtureState();
    const stoppedSolo: AgentSession = {
      ...fx.agentWorking,
      id: "sess-stopped",
      name: "barlow",
      title: "Barlow",
      teamId: undefined,
      desiredState: "stopped",
      status: "stopped",
    };
    fx.snapshot.sessions.push(stoppedSolo);

    const removeSession = vi.fn(async () => {});
    const removeTeam = vi.fn(async () => {});

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      removeSession,
      stopTeam: async () => {},
      startTeam: async () => {},
      removeTeam,
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/workspace"
        initialSnapshot={fx.snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // Row 0 is running agent `miles` ("Needs you" group) -> pressing `d` (list/hotkey mode) warns to stop first with [x]
    tui.stdin.write("d");
    await tui.settle();
    expect(tui.lastFrame()).toContain('Stop "miles" first (x)');
    expect(removeSession).not.toHaveBeenCalled();

    // Move down to stopped agent `Barlow` (row 3: miles -> team -> lead -> Barlow)
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("j");
    await tui.settle();

    // Pressing `d` on stopped agent asks for confirmation in a dialog; Enter does nothing; `n` cancels
    tui.stdin.write("d");
    await tui.settle();
    expect(tui.lastFrame()).toContain('Delete agent "Barlow"?');
    tui.stdin.write("\r");
    await tui.settle();
    expect(removeSession).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain('Delete agent "Barlow"?');
    tui.stdin.write("n");
    await tui.settle();
    expect(removeSession).not.toHaveBeenCalled();

    // Pressing `d` then `y` confirms and calls removeSession
    tui.stdin.write("d");
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    expect(removeSession).toHaveBeenCalledWith("sess-stopped");

    await tui.unmount();
  });

  it("supports human messaging: team channel post from Agents view, channel cycling/custom channel & $EDITOR in Board post, and thread replies", async () => {
    const fx = createFixtureState();
    const postBoardMessage = vi.fn(async () => {});
    const replyBoardThread = vi.fn(async () => {});
    const editTextInEditor = vi.fn(async (initial: string) => `${initial}\nSecond line from editor`);

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => fx.snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => [],
      listBoardChannels: async () => ["general", "decisions", "hq/billing-v2"],
      listBoardThreads: async () => fx.threads,
      readBoardThread: async () => fx.threadDetail,
      replyBoardThread,
      postBoardMessage,
      editTextInEditor,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App
        backend={backend}
        cwd="/workspace"
        initialSnapshot={fx.snapshot}
        captureIntervalMs={60_000}
      />,
    );
    await tui.settle();

    // 1. Row 1 is Team `billing-v2` (row 0 is the "Needs you" agent): press `→` to focus right pane (`Post to #hq/billing-v2` auto-focused!) and post
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Post to #hq/billing-v2");
    tui.stdin.write("\x1b[C"); // Right arrow focuses Team composer
    await tui.settle();
    tui.stdin.write("Heads up @all — deploy window at 5pm");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(postBoardMessage).toHaveBeenCalledWith(
      "hq/billing-v2",
      "Heads up @all — deploy window at 5pm",
    );

    // 2. Empty Enter on Team row -> opens Slack 2-pane Board directly on `#hq/billing-v2` with `Message #hq/billing-v2` composer ready!
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message #hq/billing-v2");

    // 3. Ctrl+K edits channel directly, Ctrl+U clears it, type custom channel `ops/alerts`, Enter confirms channel
    tui.stdin.write("\x0b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Channel → #hq/billing-v2");
    tui.stdin.write("\x15");
    await tui.settle();
    tui.stdin.write("ops/alerts");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message #ops/alerts");

    // Type first line, press Ctrl+E to append multi-line text via $EDITOR, then Enter to post
    tui.stdin.write("First line");
    await tui.settle();
    tui.stdin.write("\x05");
    await tui.settle();
    expect(editTextInEditor).toHaveBeenCalledWith("First line", "board-post-ops-alerts");
    expect(tui.lastFrame()).toContain("2 lines");
    tui.stdin.write("\r");
    await tui.settle();
    expect(postBoardMessage).toHaveBeenCalledWith(
      "ops/alerts",
      "First line\nSecond line from editor",
    );

    // 4. Switch to All activity with arrow keys, then press empty Enter to open Thread Drawer and reply!
    tui.stdin.write("\x1b[D");
    await tui.settle();
    tui.stdin.write("\x1b[A");
    await tui.settle();
    tui.stdin.write("\x1b[A");
    await tui.settle();
    tui.stdin.write("\x1b[A");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Reply in thread · #hq/billing-v2");
    const longReply =
      "This is a very long reply message that spans many lines inside the narrow Board thread pane so we can verify wrapping and automatic tail scrolling (with a hidden-lines-above marker) all the way to the very end where the user is typing TAIL_END_VISIBLE";
    tui.stdin.write(longReply);
    await tui.settle();
    const longFrame = tui.lastFrame();
    expect(longFrame).toContain("TAIL_END_VISIBLE");
    expect(longFrame).toMatch(/↑\d/);
    tui.stdin.write("\r");
    await tui.settle();
    expect(replyBoardThread).toHaveBeenCalledWith("msg_dec1", longReply);

    await tui.unmount();
  });

  it("opens full-screen Native Session Stream View on Enter for protocol sessions and guards tmux handoff with [t] / [w] / [!]", async () => {
    const fx = createFixtureState();
    const busyStream: AgentSession = {
      ...fx.agentWorking,
      id: "sess-stream-busy",
      name: "keith",
      title: "Keith",
      teamId: undefined,
      runtimeMode: "protocol",
      status: "working",
      queuedMessagesCount: 0,
    };
    const idleStream: AgentSession = {
      ...fx.agentWorking,
      id: "sess-stream-idle",
      name: "donna",
      title: "Donna",
      teamId: undefined,
      runtimeMode: "protocol",
      status: "completed",
      lastMessageAt: "2026-11-28T09:00:00Z",
    };

    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [busyStream, idleStream],
    };

    let listeners: Array<(evt: import("../src/shared/protocol.js").DaemonEvent) => void> = [];
    const sendInput = vi.fn(async () => {});
    const attachSession = vi.fn(async () => {});

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: (listener) => {
        listeners.push(listener);
        return () => {
          listeners = listeners.filter((l) => l !== listener);
        };
      },
      capturePane: async (id) =>
        id === busyStream.id
          ? "Running tests...\n\x1b[32m✓ step 1 complete\x1b[0m\nAnalyzing next file..."
          : "Idle stream output",
      sendInput,
      createSession: async () => busyStream,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => busyStream,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => busyStream,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession,
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 110, rows: 36 },
    );
    await tui.settle();

    // 1. Row 0 is `keith` (working, protocol mode). Pressing Enter opens full-screen Native Session View WITHOUT calling attachSession!
    tui.stdin.write("\r");
    await tui.settle();
    expect(attachSession).not.toHaveBeenCalled();
    const streamFrame = tui.lastFrame();
    expect(streamFrame).toContain("Analyzing next file...");
    expect(streamFrame).toContain("FOLLOW");

    // 2. Inside SessionView, the Queue composer is ALREADY open & focused — just type and hit Enter!
    expect(tui.lastFrame()).toContain("Queue → keith");
    tui.stdin.write("Also check edge cases");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith("sess-stream-busy", "Also check edge cases", {
      literal: true,
      enter: true,
    });

    // 3. Pressing `Esc` -> `t` while working triggers Guarded Handoff (does NOT interrupt!)
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("t");
    await tui.settle();
    expect(attachSession).not.toHaveBeenCalled();
    // (the handoff choice is an overlay dialog listing each key)
    expect(tui.lastFrame()).toContain("Working in stream mode");
    expect(tui.lastFrame()).toContain("attach automatically once the turn finishes");

    // 4. Pressing `w` arms ATTACH QUEUED; when session finishes turn -> auto-attaches cleanly!
    tui.stdin.write("w");
    await tui.settle();
    expect(tui.lastFrame()).toContain("ATTACH QUEUED");
    expect(attachSession).not.toHaveBeenCalled();

    const finishedKeith: AgentSession = { ...busyStream, status: "completed" };
    for (const l of listeners) {
      l({ type: "session.updated", session: finishedKeith });
    }
    await tui.settle();
    expect(attachSession).toHaveBeenCalledWith(finishedKeith);
    attachSession.mockClear();

    // 5. Mark Keith working again, press `t` then `!` -> explicitly interrupts with allowInterrupt: true
    for (const l of listeners) {
      l({ type: "session.updated", session: busyStream });
    }
    await tui.settle();
    tui.stdin.write("t");
    await tui.settle();
    expect(attachSession).not.toHaveBeenCalled();
    tui.stdin.write("!");
    await tui.settle();
    expect(attachSession).toHaveBeenCalledWith(busyStream, { allowInterrupt: true });
    attachSession.mockClear();

    // 6. Move down to idle protocol session `donna` -> pressing `t` attaches immediately with no prompt!
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("t");
    await tui.settle();
    expect(attachSession).toHaveBeenCalledWith(idleStream);

    await tui.unmount();
  });

  it("renders Claude-Code-style ConversationView in right preview and full-screen view with tool trees, diffs, Markdown, and [v] verbose toggle", async () => {
    const fx = createFixtureState();
    const interactiveAgent: AgentSession = {
      ...fx.agentWorking,
      id: "sess-rich-1",
      name: "keith",
      title: "Keith",
      teamId: undefined,
      runtimeMode: "interactive",
      status: "working",
      model: "claude-opus-5-5",
    };

    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [interactiveAgent],
    };

    const richTranscript: import("../src/shared/protocol.js").SessionTranscriptSnapshot = {
      sessionId: interactiveAgent.id,
      activeAction: "Running Bash(bun test)",
      turnStartedAt: new Date(Date.now() - 2500).toISOString(),
      queuedMessages: ["Check lint after tests"],
      items: [
        { id: "u-1", kind: "user", text: "Fix the polling cadence in BoardRouter" },
        {
          id: "th-1",
          kind: "thinking",
          text: "Line one of deep reasoning\nSECRET_VERBOSE_THOUGHT_LINE",
          durationMs: 1400,
        },
        {
          id: "t-1",
          kind: "tool",
          name: "Edit",
          category: "edit",
          target: "src/daemon/board-router.ts",
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
          diff: {
            added: 2,
            removed: 1,
            lines: [
              { kind: "del", text: "const interval = 30_000;" },
              { kind: "add", text: "const interval = 2_000;" },
              { kind: "add", text: "const fullSync = 300_000;" },
            ],
          },
        },
        {
          id: "t-2",
          kind: "tool",
          name: "Bash",
          category: "bash",
          target: "bun --bun vitest run",
          status: "ok",
          outputLines: ["line 1", "line 2", "line 3", "HIDDEN_COMPACT_LINE_4"],
          totalOutputLines: 4,
        },
        {
          id: "a-1",
          kind: "assistant",
          text: "Updated **BoardRouter** to poll every `2s`.\n```ts\nconst pollMs = 2_000;\n```",
        },
      ],
    };

    const attachSession = vi.fn(async () => {});
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "RAW_PTY_SHOULD_NEVER_APPEAR",
      getTranscript: async () => richTranscript,
      sendInput: async () => {},
      createSession: async () => interactiveAgent,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => interactiveAgent,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => interactiveAgent,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession,
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 110, rows: 36 },
    );
    await tui.settle();

    // 1. Right-hand preview renders unified ConversationView (even for interactive tmux session!), NEVER raw PTY!
    const preview = tui.lastFrame();
    expect(preview).not.toContain("RAW_PTY_SHOULD_NEVER_APPEAR");
    expect(preview).toContain("Edit(src/daemon/board-router.ts)");
    expect(preview).toContain("+2 -1 lines");
    expect(preview).toContain("Bash(bun --bun vitest run)");
    expect(preview).toContain("⎿");
    expect(preview).toContain("+1 lines · v expand");
    expect(preview).not.toContain("HIDDEN_COMPACT_LINE_4");
    expect(preview).toContain("const pollMs = 2_000;");
    expect(preview).toContain("queued 1");
    expect(preview).toContain("Running Bash(bun test)");

    // 2. Pressing Enter on an interactive session opens full-screen ConversationView (NOT tmux attach!)
    tui.stdin.write("\r");
    await tui.settle();
    expect(attachSession).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("FOLLOW");

    // 3. Pressing `Esc` (hotkey mode) then `v` expands verbose mode -> reveals hidden tool output line & full thinking text!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("v");
    await tui.settle();
    const verboseFrame = tui.lastFrame();
    expect(verboseFrame).toContain("verbose");
    expect(verboseFrame).toContain("HIDDEN_COMPACT_LINE_4");

    // 4. Pressing `t` opens native CLI in tmux
    tui.stdin.write("t");
    await tui.settle();
    expect(attachSession).toHaveBeenCalledWith(interactiveAgent);

    await tui.unmount();
  });

  it("supports @mention autocomplete (teams & agents) and optimistic eventually-consistent Board replies & posts", async () => {
    const fx = createFixtureState();
    const qaTeam: Team = {
      id: "team-qa",
      name: "web-e2e-tests",
      boardChannel: "hq/web-e2e-tests",
      createdAt: "2026-11-28T10:00:00Z",
    };
    const snapshot: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [fx.team, qaTeam],
      sessions: [fx.agentWorking, fx.agentWaiting],
    };

    const baseRoot: BoardMessage = {
      id: "msg_opt_1",
      channel: "hq/billing-v2",
      text: "Initial billing rollout discussion",
      createdAt: "2026-11-28T10:00:00Z",
      by: { profile: "billing-v2-miles" },
    };
    let serverThreads: BoardThreadSummary[] = [
      {
        id: "msg_opt_1",
        channel: "hq/billing-v2",
        title: "Initial billing rollout discussion",
        preview: "Initial billing rollout discussion",
        authorLabel: "@billing-v2-miles",
        isHuman: false,
        labels: {},
        replyCount: 0,
        createdAt: "2026-11-28T10:00:00Z",
        updatedAt: "2026-11-28T10:00:00Z",
      },
    ];
    let serverThreadDetail: BoardThread = { root: baseRoot, replies: [] };

    let resolveReply!: (msg: BoardMessage) => void;
    const replyBoardThread = vi.fn(
      (_threadId: string, text: string) =>
        new Promise<BoardMessage>((resolve) => {
          resolveReply = (msg) => {
            serverThreadDetail = {
              ...serverThreadDetail,
              replies: [...serverThreadDetail.replies, msg],
            };
            serverThreads = serverThreads.map((t) =>
              t.id === "msg_opt_1" ? { ...t, replyCount: 1, preview: text } : t,
            );
            resolve(msg);
          };
        }),
    );

    let resolvePost!: (msg: BoardMessage) => void;
    const postBoardMessage = vi.fn(
      (channel: string, text: string) =>
        new Promise<BoardMessage>((resolve) => {
          resolvePost = (msg) => {
            serverThreads = [
              {
                id: msg.id,
                channel,
                title: text,
                preview: text,
                authorLabel: "you",
                isHuman: true,
                labels: {},
                replyCount: 0,
                createdAt: msg.createdAt,
                updatedAt: msg.createdAt,
              },
              ...serverThreads,
            ];
            resolve(msg);
          };
        }),
    );

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [fx.agentWorking] }),
      addTeamMember: async () => fx.agentWaiting,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => [],
      listBoardChannels: async () => ["hq/billing-v2", "general"],
      listBoardThreads: async () => serverThreads,
      readBoardThread: async (id) => (id === "msg_opt_1" ? serverThreadDetail : null),
      replyBoardThread,
      postBoardMessage,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    // Switch to Board (`Esc` -> `b`) and press empty Enter to open the Slack Thread Drawer for `msg_opt_1`!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("b");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();

    // 1. Typing `@` opens the autocomplete popup listing teams (@all, @billing-v2, @web-e2e-tests) & agents!
    tui.stdin.write("Hey @");
    await tui.settle();
    const popupFrame = tui.lastFrame();
    expect(popupFrame).toContain("Tag team or agent");
    expect(popupFrame).toContain("@all");
    expect(popupFrame).toContain("@billing-v2");
    expect(popupFrame).toContain("@web-e2e-tests");

    // 2. Filter to `@web` -> highlights `@web-e2e-tests`, Tab inserts `@web-e2e-tests `!
    tui.stdin.write("web");
    await tui.settle();
    expect(tui.lastFrame()).toContain("@web-e2e-tests");
    tui.stdin.write("\t");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Hey @web-e2e-tests ");
    expect(tui.lastFrame()).not.toContain("Tag team or agent");

    // 3. Finish typing and submit (`Enter`): reply appears IMMEDIATELY with `sending…` BEFORE backend resolves!
    tui.stdin.write("please run smoke tests");
    tui.stdin.write("\r");
    await tui.settle();
    expect(replyBoardThread).toHaveBeenCalledWith(
      "msg_opt_1",
      "Hey @web-e2e-tests please run smoke tests",
    );
    const optimisticReplyFrame = tui.lastFrame();
    expect(optimisticReplyFrame).toContain("Hey @web-e2e-tests please run smoke tests");
    expect(optimisticReplyFrame).toContain("sending");

    // 4. Resolve backend reply -> reconciles cleanly (message stays visible, `sending` indicator clears!)
    resolveReply({
      id: "msg_rep_confirmed",
      channel: "hq/billing-v2",
      threadId: "msg_opt_1",
      text: "Hey @web-e2e-tests please run smoke tests",
      createdAt: "2026-11-28T10:05:00Z",
      by: { handle: "meir" },
    });
    await tui.settle();
    const confirmedReplyFrame = tui.lastFrame();
    expect(confirmedReplyFrame).toContain("Hey @web-e2e-tests please run smoke tests");
    expect(confirmedReplyFrame).not.toContain("sending…");

    // 5. Enter hotkey mode (`Esc`), switch to new post (`p`), tag `@billing-v2` via arrow + Tab, and submit -> appears IMMEDIATELY before resolve!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("p");
    await tui.settle();
    tui.stdin.write("@");
    await tui.settle();
    // Move down from `@all` to `@billing-v2` and insert via Tab
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\t");
    tui.stdin.write("deploying now");
    tui.stdin.write("\r");
    await tui.settle();
    expect(postBoardMessage).toHaveBeenCalledWith("hq/billing-v2", "@billing-v2 deploying now");
    const optimisticPostFrame = tui.lastFrame();
    expect(optimisticPostFrame).toContain("@billing-v2 deploying now");
    expect(optimisticPostFrame).toContain("sending");

    // 6. Resolve backend post -> stays visible cleanly without `sending`
    resolvePost({
      id: "msg_post_confirmed",
      channel: "hq/billing-v2",
      text: "@billing-v2 deploying now",
      createdAt: "2026-11-28T10:10:00Z",
      by: { handle: "meir" },
    });
    await tui.settle();
    expect(tui.lastFrame()).toContain("@billing-v2 deploying now");
    expect(tui.lastFrame()).not.toContain("sending…");

    await tui.unmount();
  });

  it("switches a team's cooperation model with [c] and supports decoupled role selection in Add Teammate [+]", async () => {
    const fx = createFixtureState();
    const standingTeam: Team = {
      ...fx.team,
      name: "formal-verification",
      templateName: "jam",
      boardChannel: "hq/formal-verification",
    };
    const snapshot: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [standingTeam],
      sessions: [],
    };
    const updateTeamTemplate = vi.fn(async (_target: string, templateName: string | null) => ({
      ...standingTeam,
      templateName: templateName ?? undefined,
    }));
    const addTeamMember = vi.fn(async () => ({
      ...fx.agentWorking,
      name: "hunter",
      role: "driver",
      teamId: standingTeam.id,
    }));

    const builtinTemplates = loadAllTemplates({ hq2Home: "/tmp/nonexistent-hq2-home" });
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: standingTeam, sessions: [] }),
      updateTeamTemplate,
      addTeamMember,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => builtinTemplates,
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snapshot} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    // Team header band shows the current cooperation model (`jam`) as a chip (no hint text in panes)
    expect(tui.lastFrame()).toContain("formal-verification");
    expect(tui.lastFrame()).toContain("jam");
    expect(tui.lastFrame()).not.toContain("[c] mode");

    // 1. Press `c` on the team row -> opens Cooperation Model switcher modal
    tui.stdin.write("c");
    await tui.settle();
    const modeFrame = tui.lastFrame();
    expect(modeFrame).toContain("Cooperation Model → formal-verification");
    expect(modeFrame).toContain("jam");
    expect(modeFrame).toContain("spotlight");
    expect(modeFrame).toContain("red-team");
    expect(modeFrame).toContain("delivery");
    expect(modeFrame).toContain("investigate");

    // Current selection is `jam`; navigate to `spotlight` and press Enter
    const jamPos = builtinTemplates.findIndex((t) => t.name === "jam");
    const spotlightPos = builtinTemplates.findIndex((t) => t.name === "spotlight");
    const steps = spotlightPos - jamPos;
    for (let i = 0; i < Math.abs(steps); i++) {
      tui.stdin.write(steps > 0 ? "\x1b[B" : "\x1b[A");
    }
    tui.stdin.write("\r");
    await tui.settle();
    expect(updateTeamTemplate).toHaveBeenCalledWith(standingTeam.id, "spotlight");

    // 2. Update snapshot to spotlight team and press `+` -> AddTeammateModal offers decoupled Role cycler (`driver`)
    standingTeam.templateName = "spotlight";
    tui.stdin.write("+");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Role");
    expect(tui.lastFrame()).toContain("none (fluid)");

    // Move down to Role field, select `driver` (first suggested role), leave Name blank for callsign, press Enter!
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("driver");
    tui.stdin.write("\r");
    await tui.settle();
    expect(addTeamMember).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: standingTeam.id,
        name: undefined,
        role: "driver",
      }),
    );

    await tui.unmount();
  });

  it("supports unified [S] Settings modal and [s] Assistant tab with inline harness setup, chat, and code-edit approval", async () => {
    const fx = createFixtureState();
    let currentSnapshot: DaemonSnapshot = {
      ...fx.snapshot,
      harnesses: [
        { id: "claude", name: "Claude Code", available: true, binary: "claude", version: "2.1.0", source: "builtin" },
        { id: "codex", name: "Codex", available: true, binary: "codex", version: "0.9.0", source: "builtin" },
        { id: "grok", name: "Grok CLI", available: false, binary: "grok", source: "builtin" },
      ],
      assistant: {
        config: { enabled: false, codeEditPolicy: "ask" },
        sourceRepoPath: "/repo/hq2",
        bugReportRepo: "expect2/hq2",
        codeEditGrant: null,
        pendingCodeEditRequest: null,
        pendingBugReportRequest: null,
      },
    };

    const updateConfig = vi.fn(async (params: import("../src/shared/protocol.js").UpdateHq2ConfigParams) => {
      const nextAssistantCfg = {
        ...(currentSnapshot.assistant?.config ?? {}),
        ...(params.assistant ?? {}),
      };
      currentSnapshot = {
        ...currentSnapshot,
        defaultHarness: params.defaultHarness ?? currentSnapshot.defaultHarness,
        assistant: {
          ...currentSnapshot.assistant!,
          config: nextAssistantCfg,
        },
      };
      return currentSnapshot;
    });
    const sendAssistantMessage = vi.fn(async () => ({
      ...fx.agentWorking,
      id: "asst-1",
      name: "hq2-assistant",
      kind: "assistant" as const,
      harness: "codex",
    }));
    const respondAssistantCodeEdit = vi.fn(async (decision: "once" | "session" | "deny") => ({
      ...currentSnapshot.assistant!,
      pendingCodeEditRequest: null,
      codeEditGrant:
        decision === "deny"
          ? null
          : { scope: decision, grantedAt: new Date().toISOString(), reason: "Add feature" },
    }));

    const respondAssistantBugReport = vi.fn(async (decision: "submit" | "cancel") => ({
      snapshot: { ...currentSnapshot.assistant!, pendingBugReportRequest: null },
      result:
        decision === "submit"
          ? {
              ok: true,
              method: "gh" as const,
              url: "https://github.com/expect2/hq2/issues/7",
              message: "Created GitHub issue: https://github.com/expect2/hq2/issues/7",
            }
          : undefined,
    }));

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => currentSnapshot,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      updateConfig,
      sendAssistantMessage,
      getAssistantTranscript: async () => ({
        sessionId: "asst-1",
        items: [
          { id: "u1", kind: "user", text: "Why did board polling stall?" },
          { id: "a1", kind: "assistant", text: "Checked hq2d.log: Vercel Board returned HTTP 502 once." },
        ],
        queuedMessages: [],
      }),
      respondAssistantCodeEdit,
      revokeAssistantCodeEdit: async () => currentSnapshot.assistant!,
      respondAssistantBugReport,
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => [],
      listAllTemplates: async () => ({ team: [], system: [] }),
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={currentSnapshot} captureIntervalMs={60_000} />,
    );
    await tui.settle();

    // 1. Top bar (always the compact 1-row header now — the masthead's `[S] settings` row is retired) shows `s Assistant`
    expect(tui.lastFrame().split("\n")[0]).toContain("s Assistant");

    // 2. Press `s` -> opens Assistant tab showing inline installed-harness setup picker (excludes unavailable `grok`)
    tui.stdin.write("s");
    await tui.settle();
    const setupFrame = tui.lastFrame();
    expect(setupFrame).toContain("Set Up hq2 Assistant");
    expect(setupFrame).toContain("claude");
    expect(setupFrame).toContain("codex");
    expect(setupFrame).not.toContain("Grok CLI");

    // Select `codex` (down + Enter) -> saves config and activates Assistant view!
    tui.stdin.write("\x1b[B");
    tui.stdin.write("\r");
    await tui.settle();
    expect(updateConfig).toHaveBeenCalledWith({
      assistant: { enabled: true, harness: "codex" },
    });
    expect(tui.lastFrame()).toContain("hq2 Assistant");
    expect(tui.lastFrame()).toContain("codex");
    expect(tui.lastFrame()).toContain("Checked hq2d.log");

    // 3. Composer is ALREADY open & focused -> type question directly and hit Enter!
    expect(tui.lastFrame()).toContain("Message hq2 Assistant");
    tui.stdin.write("Inspect board logs");
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendAssistantMessage).toHaveBeenCalledWith("Inspect board logs");

    // 4. Press `Esc` (hotkey mode) -> `S` -> opens unified 2-pane Settings modal with Assistant, Board, Templates, Plugins, Hosts
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("S");
    await tui.settle();
    const settingsFrame = tui.lastFrame();
    expect(settingsFrame).toContain("hq2 Settings");
    expect(settingsFrame).toContain("Assistant & General Settings");
    expect(settingsFrame).toContain("Board");
    expect(settingsFrame).toContain("Templates");
    expect(settingsFrame).toContain("Plugins");
    expect(settingsFrame).toContain("Hosts");

    // Cycle code-edit policy or harness and press Enter to save, then Esc twice to close Settings
    tui.stdin.write("\x1b"); // back to nav
    tui.stdin.write("\x1b"); // close Settings
    await tui.settle();

    // 5. Simulate pending code-edit authorization request -> amber banner appears, `y` approves once!
    currentSnapshot = {
      ...currentSnapshot,
      assistant: {
        ...currentSnapshot.assistant!,
        pendingCodeEditRequest: {
          id: "req-1",
          reason: "Add quick filter hotkey",
          requestedAt: new Date().toISOString(),
          sourceRepoPath: "/repo/hq2",
        },
      },
    };
    // Trigger snapshot update via Settings save or re-render via `S` -> `Esc` -> `Esc`
    const tui2 = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={currentSnapshot} captureIntervalMs={60_000} />,
    );
    await tui2.settle();
    tui2.stdin.write("s");
    await tui2.settle();
    expect(tui2.lastFrame()).toContain("CODE EDIT AUTHORIZATION REQUESTED");
    expect(tui2.lastFrame()).toContain("Add quick filter hotkey");
    // Approval keys never go to the focused composer: Esc → keys mode, then (≥400 ms on screen) `y`
    tui2.stdin.write("\x1b");
    await tui2.settle();
    await new Promise((r) => setTimeout(r, 450));
    tui2.stdin.write("y");
    await tui2.settle();
    expect(respondAssistantCodeEdit).toHaveBeenCalledWith("once");

    // 6. Pending bug report review banner appears -> pressing `y` submits to expect2/hq2!
    currentSnapshot = {
      ...currentSnapshot,
      assistant: {
        ...currentSnapshot.assistant!,
        pendingCodeEditRequest: null,
        pendingBugReportRequest: {
          id: "bug-1",
          repo: "expect2/hq2",
          title: "Board poller stalls on 502",
          body: "## Summary\nRedacted",
          filePath: "/tmp/bug-1.md",
          labels: ["bug"],
          requestedAt: new Date().toISOString(),
        },
      },
    };
    const tui3 = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={currentSnapshot} captureIntervalMs={60_000} />,
    );
    await tui3.settle();
    tui3.stdin.write("s");
    await tui3.settle();
    expect(tui3.lastFrame()).toContain("BUG REPORT READY → github.com/expect2/hq2");
    expect(tui3.lastFrame()).toContain("Board poller stalls on 502");
    // Approval keys never go to the focused composer: Esc → keys mode, then (≥400 ms on screen) `y`
    tui3.stdin.write("\x1b");
    await tui3.settle();
    await new Promise((r) => setTimeout(r, 450));
    tui3.stdin.write("y");
    await tui3.settle();
    expect(respondAssistantBugReport).toHaveBeenCalledWith("submit");

    await tui.unmount();
    await tui2.unmount();
    await tui3.unmount();
  });

  it("supports universal copy/paste across composers, Board threads, Assistant, and modals", async () => {
    const fx = createFixtureState();
    const agent: AgentSession = {
      ...fx.agentWorking,
      id: "sess-cp-1",
      name: "miles",
      title: "Miles",
      teamId: undefined,
      status: "completed",
    };
    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [agent],
      boardConfigured: true,
      boardAuth: {
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        boardName: "hq2",
        checkedAt: "2026-12-01T12:00:00.000Z",
      },
    };

    const transcript: import("../src/shared/protocol.js").SessionTranscriptSnapshot = {
      sessionId: agent.id,
      items: [
        { id: "u-1", kind: "user", text: "Summarize the diff" },
        { id: "a-1", kind: "assistant", text: "Clean summary without borders.\nSecond line." },
      ],
      queuedMessages: [],
    };

    const sendInput = vi.fn(async () => {});
    const createTeam = vi.fn(async () => ({ team: fx.team, sessions: [] }));
    let clipboardBuf = "pasted-from-ctrl-v";
    const clipboard = {
      write: vi.fn((text: string) => {
        clipboardBuf = text;
        return true;
      }),
      read: vi.fn(() => clipboardBuf),
    };

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: async () => transcript,
      sendInput,
      createSession: async () => agent,
      createTeam,
      addTeamMember: async () => agent,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => agent,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 110, rows: 34, clipboard },
    );
    await tui.settle();

    // 1. Ctrl+Y copies latest assistant response cleanly even while typing mode is active
    tui.stdin.write("\x19"); // Ctrl+Y
    await tui.settle();
    expect(clipboard.write).toHaveBeenCalledWith("Clean summary without borders.\nSecond line.");

    // 2. Native bracketed paste (Cmd+V) inserts multi-line text directly into the composer
    tui.paste("first pasted line\nsecond pasted line");
    await tui.settle();
    expect(tui.lastFrame()).toContain("first pasted line");
    expect(tui.lastFrame()).toContain("second pasted line");
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(
      agent.id,
      "first pasted line\nsecond pasted line",
      { literal: true, enter: true },
    );
    sendInput.mockClear();

    // 3. Ctrl+V fallback reads system clipboard and inserts into composer
    clipboardBuf = "fallback-clip-text";
    tui.stdin.write("\x16"); // Ctrl+V
    await tui.settle();
    expect(tui.lastFrame()).toContain("fallback-clip-text");
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(agent.id, "fallback-clip-text", {
      literal: true,
      enter: true,
    });

    // 4. Esc -> Hotkey mode -> Y copies full formatted conversation
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("Y");
    await tui.settle();
    expect(clipboardBuf).toContain("> Summarize the diff");
    expect(clipboardBuf).toContain("Clean summary without borders.\nSecond line.");

    // 5. Bracketed paste while in Hotkey mode auto-focuses composer and inserts text
    tui.paste("auto-focused-paste");
    await tui.settle();
    expect(tui.lastFrame()).toContain("auto-focused-paste");

    // 6. Return to Agent List (Esc -> Esc from preview composer) -> open NewTeamModal (`n`) and paste into Team Name field (single-line sanitized)
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("n");
    await tui.settle();
    expect(tui.lastFrame()).toContain("New Team");
    tui.paste("alpha\nteam");
    await tui.settle();
    expect(tui.lastFrame()).toContain("alpha team");

    await tui.unmount();
  });

  it("persists composer draft text strictly per conversation context across agents, tabs, and Board threads", async () => {
    const fx = createFixtureState();
    const agentX: AgentSession = {
      ...fx.agentWorking,
      id: "sess-draft-x",
      name: "miles",
      title: "Miles",
      teamId: undefined,
      status: "completed",
      lastActivityAt: "2026-12-01T12:00:00.000Z",
    };
    const agentY: AgentSession = {
      ...fx.agentWaiting,
      id: "sess-draft-y",
      name: "coltrane",
      title: "Coltrane",
      teamId: undefined,
      status: "completed",
      lastActivityAt: "2026-12-01T11:00:00.000Z",
    };
    const thread1: BoardThreadSummary = {
      id: "th-draft-1",
      channel: "general",
      authorLabel: "miles",
      isHuman: false,
      labels: {},
      title: "First board topic",
      preview: "Topic one preview",
      replyCount: 0,
      createdAt: "2026-12-01T12:00:00.000Z",
      updatedAt: "2026-12-01T12:00:00.000Z",
    };
    const thread2: BoardThreadSummary = {
      id: "th-draft-2",
      channel: "general",
      authorLabel: "coltrane",
      isHuman: false,
      labels: {},
      title: "Second board topic",
      preview: "Topic two preview",
      replyCount: 0,
      createdAt: "2026-12-01T11:00:00.000Z",
      updatedAt: "2026-12-01T11:00:00.000Z",
    };
    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [agentX, agentY],
      boardConfigured: true,
      boardAuth: {
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        boardName: "hq2",
        checkedAt: "2026-12-01T12:00:00.000Z",
      },
      assistant: {
        config: { harness: "claude", enabled: true },
        bugReportRepo: "expect2/hq2",
      },
    };

    const sendInput = vi.fn(async () => {});
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: async (sessionId) => ({ sessionId, items: [], queuedMessages: [] }),
      getAssistantTranscript: async () => ({ sessionId: "asst-1", items: [], queuedMessages: [] }),
      sendAssistantMessage: async () => agentX,
      sendInput,
      createSession: async () => agentX,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => agentX,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => agentX,
      listTemplates: async () => [],
      listBoardChannels: async () => ["general"],
      listBoardThreads: async () => [thread1, thread2],
      readBoardThread: async (id) => ({
        root: {
          id,
          threadId: id,
          channel: "general",
          author: "miles",
          text: id === thread1.id ? "First board topic" : "Second board topic",
          createdAt: "2026-12-01T12:00:00.000Z",
        },
        replies: [],
      }),
      replyBoardThread: async () => {},
      postBoardMessage: async () => undefined,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 110, rows: 34 },
    );
    await tui.settle();

    // 1. Press `→` to enter Agent X (miles) conversation (auto-focuses composer), type draft, return to list with Esc -> Esc
    tui.stdin.write("\x1b[C"); // Right arrow -> Conversation (composer auto-focused)
    await tui.settle();
    tui.stdin.write("draft for miles");
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft for miles");

    // 2. Return to Agent List (Esc -> Esc) and switch to Agent Y (coltrane) -> draft for miles must NOT bleed over!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b[B"); // Down arrow
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("draft for miles");

    // 3. Press `→` into Agent Y (coltrane) and type draft
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("draft for coltrane");
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft for coltrane");

    // 4. Return to Agent List and switch back to Agent X -> miles's draft is restored!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b[A"); // Up arrow
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft for miles");
    expect(tui.lastFrame()).not.toContain("draft for coltrane");

    // 5. Press `→` into Agent X and Send -> clears ONLY Agent X's draft
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(agentX.id, "draft for miles", {
      literal: true,
      enter: true,
    });
    expect(tui.lastFrame()).not.toContain("draft for miles");

    // 6. Press `←` (composer is empty!) to return to Agent List and switch back to Agent Y -> coltrane's draft is STILL preserved!
    tui.stdin.write("\x1b[D"); // Left arrow returns to Agent List
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft for coltrane");

    // 7. Switch to Assistant tab (`s` directly from Agent List!) -> composer is empty, type assistant draft
    tui.stdin.write("s");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("draft for coltrane");
    tui.stdin.write("assistant question draft");
    await tui.settle();
    expect(tui.lastFrame()).toContain("assistant question draft");

    // 8. Switch to Board tab (Esc -> b) -> verify BOTH channel draft AND per-thread reply draft isolation!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("b");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("assistant question draft");
    // Channel composer (`Message #general`) holds its own channel draft
    tui.stdin.write("channel post draft");
    await tui.settle();
    expect(tui.lastFrame()).toContain("channel post draft");
    // Clear temporarily? No — let's keep it! Switch to Hotkey mode -> `r` opens Thread Drawer on newest thread (`thread1`, 12:00)
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("r");
    await tui.settle();
    // Thread Drawer composer is EMPTY (does NOT bleed `channel post draft`!)
    expect(tui.lastFrame()).not.toContain("channel post draft");
    tui.stdin.write("reply for thread one");
    await tui.settle();
    expect(tui.lastFrame()).toContain("reply for thread one");

    // Close Thread Drawer (`Esc` -> `q`), arrow up to older thread (`thread2`, 11:00), press `r` -> empty thread composer!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("q");
    await tui.settle();
    // Channel draft `channel post draft` reappeared cleanly in the channel feed!
    expect(tui.lastFrame()).toContain("channel post draft");
    tui.stdin.write("\x1b[A"); // Select older message (`thread2`)
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("r");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("reply for thread one");
    tui.stdin.write("reply for thread two");
    await tui.settle();
    expect(tui.lastFrame()).toContain("reply for thread two");

    // Close Thread Drawer (`Esc` -> `q`), arrow down back to `thread1`, press `r` -> `reply for thread one` reappears!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("q");
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("reply for thread one");

    // 9. Return to Assistant (Esc -> s) and Agents (Esc -> a) -> both drafts still intact!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("s");
    await tui.settle();
    expect(tui.lastFrame()).toContain("assistant question draft");

    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("a");
    await tui.settle();
    expect(tui.lastFrame()).toContain("draft for coltrane");

    await tui.unmount();
  });

  it("renders Paseo-inspired conversation UI: tool-burst grouping, pinned plan, compaction & context %, provenance dividers, interactive permission/question cards, queue controls, and / + @file autocomplete", async () => {
    const fx = createFixtureState();
    const agent: AgentSession = {
      ...fx.agentWorking,
      id: "sess-paseo-ui",
      name: "miles",
      title: "Miles",
      teamId: undefined,
      cwd: "/Users/meir/git/hq",
      status: "working",
      queuedMessagesCount: 1,
    };
    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [agent],
      boardConfigured: true,
      boardAuth: {
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        boardName: "hq2",
        checkedAt: "2026-12-01T12:00:00.000Z",
      },
    };

    const richTranscript: import("../src/shared/protocol.js").SessionTranscriptSnapshot = {
      sessionId: agent.id,
      activeAction: "Running Bash(bun test)",
      turnStartedAt: new Date(Date.now() - 2000).toISOString(),
      queuedMessages: ["queued follow-up task"],
      plan: {
        explanation: "Refactor protocol layer",
        steps: [
          { step: "Build ACP driver", status: "completed" },
          { step: "Wire interaction card", status: "in_progress" },
          { step: "Run test suite", status: "pending" },
        ],
      },
      contextUsage: { usedTokens: 164_000, contextWindow: 200_000, percentUsed: 82 },
      availableCommands: [
        { name: "compact", description: "Compact context window" },
        { name: "review", description: "Review staged git diff" },
      ],
      pendingInteraction: {
        id: "int-1",
        kind: "permission",
        toolName: "Bash",
        title: "Approve command execution?",
        detail: "bun --bun vitest run tests/tui.test.tsx",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "allow_session", label: "Allow for session", decision: "allow_session" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        allowComment: true,
        requestedAt: "2026-12-01T12:00:00.000Z",
      },
      items: [
        {
          id: "u-peer",
          kind: "user",
          text: "Please verify the ACP handshake",
          source: { kind: "peer", label: "coltrane" },
        },
        {
          id: "t-r1",
          kind: "tool",
          name: "Read",
          category: "read",
          target: "src/daemon/protocol/acp-driver.ts",
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
        },
        {
          id: "t-r2",
          kind: "tool",
          name: "Grep",
          category: "search",
          target: "session/request_permission",
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
        },
        {
          id: "t-r3",
          kind: "tool",
          name: "Read",
          category: "read",
          target: "src/daemon/protocol-runner.ts",
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
        },
        {
          id: "cmp-1",
          kind: "compaction",
          preTokens: 164_000,
          postTokens: 28_000,
          trigger: "auto",
        },
        {
          id: "t-sub",
          kind: "tool",
          name: "Agent",
          category: "agent",
          target: "Audit protocol tests",
          status: "ok",
          outputLines: [],
          totalOutputLines: 0,
          subagent: { role: "Codebase Researcher", description: "Audit protocol tests", toolCount: 5 },
        },
      ],
    };

    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const setAutoApprove = vi.fn(async (_id: string, enabled: boolean) => ({ enabled }));
    const interruptSession = vi.fn(async () => ({ interrupted: true }));
    const steerSession = vi.fn(async () => ({ steered: true, queued: false }));
    const manageQueue = vi.fn(async (_id: string, action: "pop" | "clear") =>
      action === "pop"
        ? { popped: "queued follow-up task", remaining: 0 }
        : { cleared: 1, remaining: 0 },
    );

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: async () => richTranscript,
      sendInput: async () => {},
      interruptSession,
      steerSession,
      respondInteraction,
      setAutoApprove,
      manageQueue,
      createSession: async () => agent,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => agent,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => agent,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/Users/meir/git/hq" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 116, rows: 38 },
    );
    await tui.settle();

    const frame = tui.lastFrame();
    // 1. Header shows ctx 82% badge
    expect(frame).toContain("ctx 82%");
    // 2. Peer provenance divider, collapsed exploration burst, compaction divider, and subagent row
    expect(frame).toContain("From @coltrane");
    expect(frame).toContain("Explored 3 steps");
    expect(frame).toContain("Context compacted");
    expect(frame).toContain("Subagent (Codebase Researcher)");
    // 3. Pinned Plan strip & Interactive Permission Card visible
    expect(frame).toContain("Plan 1/3");
    expect(frame).toContain("Wire interaction card");
    expect(frame).toContain("PERMISSION REQUIRED");
    expect(frame).toContain("bun --bun vitest run tests/tui.test.tsx");
    expect(frame).toContain("1 Allow once");

    // 4. Press `→` to focus Conversation composer -> typing text + Enter while permission card is active submits deny-with-comment!
    tui.stdin.write("\x1b[C"); // Right arrow focuses Conversation composer
    await tui.settle();
    tui.stdin.write("use targeted test");
    await tui.settle();
    // The note answers the card only once it has been on screen for APPROVAL_ARM_MS.
    await new Promise((r) => setTimeout(r, 450));
    tui.stdin.write("\r");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: agent.id,
      interactionId: "int-1",
      decision: "deny",
      comment: "use targeted test",
    });
    respondInteraction.mockClear();

    // 5. Answer keys never go to a focused composer: `Esc` drops into reader/keys mode, then (once
    // the card has been on screen ≥400 ms) [2] picks option #2 (Allow for session) and [a] triggers Allow always!
    tui.stdin.write("\x1b");
    await tui.settle();
    await new Promise((r) => setTimeout(r, 450));
    tui.stdin.write("2");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: agent.id,
      interactionId: "int-1",
      optionId: "allow_session",
      decision: "allow_session",
    });
    respondInteraction.mockClear();

    tui.stdin.write("a");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith({
      sessionId: agent.id,
      interactionId: "int-1",
      decision: "allow_always",
    });
    respondInteraction.mockClear();

    // 5b. `r` re-focuses the composer; typing `/auto-approve off` revokes auto-approve even if a permission card is visible
    tui.stdin.write("r");
    await tui.settle();
    tui.stdin.write("/auto-approve off\r");
    await tui.settle();
    expect(setAutoApprove).toHaveBeenCalledWith(agent.id, false);

    // 6. Ctrl+P pops queued message into composer; Ctrl+G steers immediately!
    tui.stdin.write("\x10"); // Ctrl+P
    await tui.settle();
    expect(manageQueue).toHaveBeenCalledWith(agent.id, "pop");
    expect(tui.lastFrame()).toContain("queued follow-up task");
    tui.stdin.write("\x07"); // Ctrl+G
    await tui.settle();
    expect(steerSession).toHaveBeenCalledWith(agent.id, "queued follow-up task");

    // 7. Ctrl+C while working & composer empty triggers graceful interrupt (NOT exit!)
    tui.stdin.write("\x03"); // Ctrl+C
    await tui.settle();
    expect(interruptSession).toHaveBeenCalledWith(agent.id);

    // 8. Typing `/re` opens Slash Command autocomplete popup (with discovered `/review`)
    tui.stdin.write("/re");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Slash commands");
    expect(tui.lastFrame()).toContain("/review");
    tui.stdin.write("\t"); // Tab completes `/review `
    await tui.settle();
    expect(tui.lastFrame()).toContain("/review");

    await tui.unmount();
  });

  it("defaults Agents focus to list, switches to Conversation with →/← (auto-focusing composer), and supports less navigation in both Conversation Preview and Full-Screen SessionView", async () => {
    const fx = createFixtureState();
    const agent1: AgentSession = {
      ...fx.agentWorking,
      id: "sess-less-1",
      name: "miles",
      title: "Miles",
      teamId: undefined,
      status: "completed",
      lastActivityAt: "2026-12-02T09:00:00.000Z",
    };
    const agent2: AgentSession = {
      ...fx.agentWaiting,
      id: "sess-less-2",
      name: "coltrane",
      title: "Coltrane",
      teamId: undefined,
      status: "completed",
      lastActivityAt: "2026-12-02T08:00:00.000Z",
    };
    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [agent1, agent2],
      boardConfigured: true,
      boardAuth: {
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        boardName: "hq2",
        checkedAt: "2026-12-02T09:00:00.000Z",
      },
    };

    const longLines = Array.from({ length: 45 }, (_, i) =>
      i === 5
        ? "Line 06: alpha-needle-first match here"
        : i === 24
          ? "Line 25: middle-checkpoint-marker"
          : i === 38
            ? "Line 39: alpha-needle-second match here"
            : `Line ${String(i + 1).padStart(2, "0")}: steady agent trace output`,
    ).join("\n");

    const transcript: import("../src/shared/protocol.js").SessionTranscriptSnapshot = {
      sessionId: agent1.id,
      items: [
        { id: "u1", kind: "user", text: "Run full trace" },
        { id: "a1", kind: "assistant", text: longLines },
      ],
      queuedMessages: [],
    };

    const sendInput = vi.fn(async () => {});
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: async (id) =>
        id === agent1.id ? transcript : { sessionId: id, items: [], queuedMessages: [] },
      sendInput,
      createSession: async () => agent1,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => agent1,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => agent1,
      listTemplates: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      attachSession: async () => {},
      openInIde2: async () => {},
    };

    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { columns: 112, rows: 32 },
    );
    await tui.settle();

    // 1. Default launch focus is on the Agent List (KEYS pill, NOT typing into composer!)
    expect(tui.lastFrame()).toContain(" KEYS ");
    expect(tui.lastFrame()).toContain("Message miles…");
    // `j` moves selection down to Coltrane, `k` moves back up to Miles
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message coltrane");
    tui.stdin.write("k");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message miles");

    // 2. Press `→` to switch focus from Agent List -> Conversation Preview (composer auto-focused!)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TYPING");
    tui.stdin.write("hello preview");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hello preview");
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(agent1.id, "hello preview", {
      literal: true,
      enter: true,
    });

    // 3. Press `Esc` inside Conversation Preview -> enters `less` Conversation Reader (`READER` pill)!
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("READER");

    // 3a. `g` jumps to top; `10j` scrolls down 10 lines; `50%` jumps to middle
    tui.stdin.write("g");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Run full trace");
    tui.stdin.write("10j");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Run full trace");
    tui.stdin.write("50%");
    await tui.settle();
    expect(tui.lastFrame()).toContain("middle-checkpoint-marker");

    // 3b. `/alpha-needle` searches forward, `n` jumps to match 2/2
    tui.stdin.write("g");
    await tui.settle();
    tui.stdin.write("/alpha-needle\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("match 1/2");
    expect(tui.lastFrame()).toContain("alpha-needle-first");
    tui.stdin.write("n");
    await tui.settle();
    expect(tui.lastFrame()).toContain("match 2/2");
    expect(tui.lastFrame()).toContain("alpha-needle-second");

    // 3c. `&alpha-needle` filters Preview to ONLY matching lines; `&` + Enter clears filter!
    tui.stdin.write("&alpha-needle\r");
    await tui.settle();
    const filteredPreview = tui.lastFrame();
    expect(filteredPreview).toContain("alpha-needle-first");
    expect(filteredPreview).toContain("alpha-needle-second");
    expect(filteredPreview).not.toContain("middle-checkpoint-marker");
    tui.stdin.write("&\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Filter cleared");

    // 3d. `F` activates Follow mode; `r` focuses composer again; `←` (when empty) returns cleanly to Agent List!
    tui.stdin.write("F");
    await tui.settle();
    expect(tui.lastFrame()).toContain("FOLLOW");
    tui.stdin.write("r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TYPING");
    tui.stdin.write("\x1b[D"); // Left arrow returns to Agent List
    await tui.settle();
    expect(tui.lastFrame()).toContain(" KEYS ");

    // 4. Press `Enter` on Agent List -> Full-Screen SessionView with composer AUTO-FOCUSED!
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TYPING");
    expect(tui.lastFrame()).toContain("Miles");

    // 4a. Press `Esc` -> Full-Screen `less` Conversation Reader (`g`, `/middle-checkpoint`, `&alpha-needle`, `h` Help, `q` back!)
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("READER");
    tui.stdin.write("g");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Run full trace");
    tui.stdin.write("/middle-checkpoint\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("match 1/1");
    expect(tui.lastFrame()).toContain("middle-checkpoint-marker");
    tui.stdin.write("&alpha-needle\r");
    await tui.settle();
    expect(tui.lastFrame()).toContain("alpha-needle-first");
    expect(tui.lastFrame()).not.toContain("middle-checkpoint-marker");
    tui.stdin.write("&\r");
    await tui.settle();

    // `h` opens Help modal with Conversation & Thread Reader docs, Esc closes Help
    tui.stdin.write("h");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hq2 Help");
    expect(tui.lastFrame()).toContain("READER");
    tui.stdin.write("\x1b");
    await tui.settle();

    // `q` exits Full-Screen back to Agent List
    tui.stdin.write("q");
    await tui.settle();
    expect(tui.lastFrame()).toContain(" KEYS ");
    expect(tui.lastFrame()).toContain("Coltrane");

    await tui.unmount();
  });

  it("supports iTerm2/Emacs native OpenTUI text editing (arrows, Option/Alt word jump, Ctrl+A/E/W/U/K, multiline up/down, paste at cursor, and modal inputs)", async () => {
    const fx = createFixtureState();
    const sendInput = vi.fn(async () => {});
    const editTextInEditor = vi.fn(async (initial: string) => `${initial} [edited]`);
    const createTeam = vi.fn(async () => ({
      team: fx.team,
      sessions: [],
    }));
    const agent: AgentSession = {
      ...fx.agentWorking,
      id: "sess-edit",
      name: "miles",
      title: "Miles",
      teamId: undefined,
      status: "completed",
      runtimeMode: "protocol",
    };

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => ({ ...fx.snapshot, teams: [], sessions: [agent] }),
      subscribe: () => () => {},
      capturePane: async () => "",
      getTranscript: async () => ({
        sessionId: agent.id,
        runtimeMode: "protocol" as const,
        items: [
          {
            id: "e1",
            kind: "assistant" as const,
            timestamp: "2026-11-28T10:00:00Z",
            text: "Ready for edits.",
          },
        ],
        queuedMessages: [],
      }),
      sendInput,
      attachSession: async () => {},
      createSession: async () => agent,
      createTeam,
      addTeamMember: async () => agent,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => agent,
      listTemplates: async () => loadAllTemplates({ repoRoot: "/repo" }),
      listAllTemplates: async () => loadAllTemplatesAndPrompts({ repoRoot: "/repo" }),
      resetTemplateOverride: async () => ({ deleted: false, filePath: "" }),
      listBoardChannels: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => fx.threadDetail,
      replyBoardThread: async () => fx.threadDetail.root,
      postBoardMessage: async () => fx.threadDetail.root,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      editTextInEditor,
      openInIde2: async () => {},
    };

    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" />);

    // 1. Focus Conversation composer with Right arrow
    tui.stdin.write("\x1b[C");
    await tui.settle();

    // 2. Type "hello world", jump back a word with Option+Left (\x1b[1;3D), insert "big "
    tui.stdin.write("hello world");
    await tui.settle();
    tui.stdin.write("\x1b[1;3D");
    await tui.settle();
    tui.stdin.write("big ");
    await tui.settle();
    expect(tui.lastFrame()).toContain("hello big world");

    // 3. Ctrl+A jumps to line start -> insert "say "; Ctrl+E mid-line jumps to EOL (does NOT open $EDITOR!) -> insert "!"
    tui.stdin.write("\x01");
    await tui.settle();
    tui.stdin.write("say ");
    await tui.settle();
    tui.stdin.write("\x05");
    await tui.settle();
    expect(editTextInEditor).not.toHaveBeenCalled();
    tui.stdin.write("!");
    await tui.settle();
    expect(tui.lastFrame()).toContain("say hello big world!");

    // 4. Option+Left + Option+Backspace deletes "big " -> "say hello world!"
    tui.stdin.write("\x1bb"); // iTerm2 Alt+b word-backward -> before "world!"
    await tui.settle();
    tui.stdin.write("\x1b\x7f"); // Option+Backspace delete-word-backward
    await tui.settle();
    expect(tui.lastFrame()).toContain("say hello world!");

    // 5. Left arrow moves 1 char back (before "!") + bracketed paste inserts ONCE at cursor (no double paste!)
    tui.stdin.write("\x05"); // EOL (after "!")
    await tui.settle();
    tui.stdin.write("\x1b[D"); // Left -> before "!"
    await tui.settle();
    tui.paste(" now");
    await tui.settle();
    expect(tui.lastFrame()).toContain("say hello world now!");
    expect(tui.lastFrame()).not.toContain("now now");

    // 6. Ctrl+J inserts newline + type line 2, then Up arrow moves cursor to line 1 + Ctrl+E opens $EDITOR when already at EOL!
    tui.stdin.write("\x05"); // EOL
    await tui.settle();
    tui.stdin.write("\x0a"); // Ctrl+J newline
    await tui.settle();
    tui.stdin.write("second line");
    await tui.settle();
    tui.stdin.write("\x1b[A"); // Up arrow moves inside multiline composer to line 1
    await tui.settle();
    tui.stdin.write("\x05"); // Move to EOL of line 1
    await tui.settle();
    tui.stdin.write(" [L1]");
    await tui.settle();
    tui.stdin.write("\x05"); // Already at EOL -> opens $EDITOR!
    await tui.settle();
    expect(editTextInEditor).toHaveBeenCalledTimes(1);

    // Submit edited message and verify full multiline content!
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(
      agent.id,
      "say hello world now! [L1]\nsecond line [edited]",
      { literal: true, enter: true },
    );

    // 7. Also verify Ctrl+K (delete-to-line-end) and Ctrl+U (delete-to-line-start)
    tui.stdin.write("keep drop");
    await tui.settle();
    tui.stdin.write("\x1bb"); // before "drop"
    await tui.settle();
    tui.stdin.write("\x0b"); // Ctrl+K kills "drop"
    await tui.settle();
    tui.stdin.write("this");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenLastCalledWith(agent.id, "keep this", {
      literal: true,
      enter: true,
    });

    // 8. Return to list (`←`), open New Team modal (`n`), test Alt+b word jump + mid-string edit in SingleLineInput!
    tui.stdin.write("\x1b[D");
    await tui.settle();
    tui.stdin.write("n");
    await tui.settle();
    tui.stdin.write("alpha gamma");
    await tui.settle();
    tui.stdin.write("\x1bb"); // Alt+b -> before "gamma"
    await tui.settle();
    tui.stdin.write("beta ");
    await tui.settle();
    expect(tui.lastFrame()).toContain("alpha beta gamma");

    // Ctrl+W deletes "beta " -> "alpha gamma"
    tui.stdin.write("\x17");
    await tui.settle();
    expect(tui.lastFrame()).toContain("alpha gamma");

    await tui.unmount();
  });

  it("keeps Up/Down inside the Team right pane instead of jumping to the agent above the team", async () => {
    const fx = createFixtureState();
    const secondTeam: Team = {
      ...fx.team,
      id: "team-2",
      name: "zeta-team",
      boardChannel: "hq/zeta-team",
    };

    const backend: Hq2TuiBackend = {
      getSnapshot: async () => ({
        ...fx.snapshot,
        teams: [fx.team, secondTeam],
        sessions: [fx.agentWorking],
      }),
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput: async () => {},
      attachSession: async () => {},
      createSession: async () => fx.agentWorking,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => fx.agentWorking,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => fx.agentWorking,
      listTemplates: async () => loadAllTemplates({ repoRoot: "/repo" }),
      listBoardChannels: async () => [fx.team.boardChannel, secondTeam.boardChannel],
      listBoardThreads: async () => fx.threads,
      readBoardThread: async () => fx.threadDetail,
      replyBoardThread: async () => fx.threadDetail.root,
      postBoardMessage: async () => fx.threadDetail.root,
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      openInIde2: async () => {},
    };

    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" />);

    // Left list order: [0] billing-v2 (team), [1] lead (agent), [2] zeta-team (team)
    // Move down twice to land on `zeta-team` right below agent `lead`!
    tui.stdin.write("\x1b[B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message lead");
    tui.stdin.write("\x1b[B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TEAM BOARD");
    expect(tui.lastFrame()).toContain("Post to #hq/zeta-team");

    // Press Right arrow to move focus from Agent List into `zeta-team`'s right pane (auto-focusing composer)
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TYPING");
    expect(tui.lastFrame()).toContain("Post to #hq/zeta-team");

    // Pressing Up or Down while focused in the Team right pane must NOT jump to `lead` above!
    tui.stdin.write("\x1b[A");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TEAM BOARD");
    expect(tui.lastFrame()).toContain("Post to #hq/zeta-team");
    expect(tui.lastFrame()).not.toContain("Message lead");

    tui.stdin.write("\x1b[B");
    await tui.settle();
    expect(tui.lastFrame()).toContain("TEAM BOARD");
    expect(tui.lastFrame()).toContain("Post to #hq/zeta-team");

    // Left arrow returns to the Agent List, where Up arrow now navigates back to `lead`
    tui.stdin.write("\x1b[D");
    await tui.settle();
    expect(tui.lastFrame()).toContain(" KEYS ");
    tui.stdin.write("\x1b[A");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Message lead");

    await tui.unmount();
  });

  it("shows quota-paused banner and supports [U], /quota clear, and human probe messages", async () => {
    const pausedFable: AgentSession = {
      id: "sess-fable-paused",
      name: "phil",
      host: "local",
      harness: "claude",
      model: "claude-fable-5-2",
      settings: { permissions: "auto" },
      cwd: "/repo",
      tmuxSession: "hq2-solo-phil",
      runtimeMode: "protocol",
      desiredState: "running",
      status: "quota_limited",
      statusDetail: "Quota resets in 4h (03:00)",
      quotaLimitedUntil: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-03T00:00:00Z",
      lastActivityAt: "2026-12-03T00:00:00Z",
    };
    const clearQuota = vi.fn(async (params: { harness: string; host?: string; bucket?: string; resume?: boolean }) => ({
      cleared: true,
      host: params.host ?? "local",
      harness: params.harness as "claude",
      bucket: params.bucket,
      resumedSessionIds: [pausedFable.id],
    }));
    const sendInput = vi.fn(async () => {});

    const fx = createFixtureState();
    const snap: DaemonSnapshot = {
      ...fx.snapshot,
      teams: [],
      sessions: [pausedFable],
      harnessQuotas: {
        "local:claude:fable": {
          host: "local",
          harness: "claude",
          bucket: "fable",
          state: "exhausted",
          utilizationPct: 100,
          window: "seven_day_overage_included",
          resetsAt: pausedFable.quotaLimitedUntil,
          detectedAt: "2026-12-03T00:00:00Z",
        },
      },
    };
    const backend: Hq2TuiBackend = {
      getSnapshot: async () => snap,
      subscribe: () => () => {},
      capturePane: async () => "",
      sendInput,
      clearQuota,
      attachSession: async () => {},
      createSession: async () => pausedFable,
      createTeam: async () => ({ team: fx.team, sessions: [] }),
      addTeamMember: async () => pausedFable,
      stopSession: async () => {},
      startSession: async () => {},
      stopTeam: async () => {},
      startTeam: async () => {},
      discoverExternalSessions: async () => [],
      importSession: async () => pausedFable,
      listTemplates: async () => loadAllTemplates({ repoRoot: "/repo" }),
      listBoardChannels: async () => [],
      listBoardThreads: async () => [],
      readBoardThread: async () => null,
      replyBoardThread: async () => {},
      postBoardMessage: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      togglePlugin: async () => {},
      removePlugin: async () => {},
      installPlugin: async () => {},
      invokePluginRpc: async () => ({}),
      openInIde2: async () => {},
    };

    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" />);

    expect(tui.lastFrame()).toContain("QUOTA PAUSED (claude/fable)");

    // Press Shift+U in list view -> clears claude/fable quota immediately
    tui.stdin.write("U");
    await tui.settle();
    expect(clearQuota).toHaveBeenCalledWith({
      harness: "claude",
      host: "local",
      bucket: "fable",
      resume: true,
    });

    // Focus composer via Right arrow and send a human probe message
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("upgraded, try again");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith(pausedFable.id, "upgraded, try again", {
      literal: true,
      enter: true,
      source: { kind: "human" },
    });

    // Type `/quota clear` in composer -> invokes clearQuota directly
    tui.stdin.write("/quota clear");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(clearQuota).toHaveBeenCalledTimes(2);

    await tui.unmount();
  });
});
