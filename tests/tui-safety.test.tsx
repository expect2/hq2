import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  SessionTranscriptSnapshot,
  Team,
} from "../src/shared/protocol.js";
import { APPROVAL_ARM_MS, Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import { formatLogArgs } from "../src/tui/session.js";
import { getAttentionItems } from "../src/tui/shell/attention.js";
import { renderTui } from "./helpers/tui.js";

const ARM_WAIT_MS = APPROVAL_ARM_MS + 60;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function agent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-11-28T10:00:00Z",
    lastActivityAt: "2026-11-28T10:00:00Z",
    ...opts,
  } as AgentSession;
}

function baseSnapshot(sessions: AgentSession[], extra: Partial<DaemonSnapshot> = {}, teams: Team[] = []): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams,
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng-board",
    pluginViews: [],
    plugins: [],
    ...extra,
  } as DaemonSnapshot;
}

function makeBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<Hq2TuiBackend> = {},
): Hq2TuiBackend & { emit(evt: DaemonEvent): void } {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  return {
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
    sendInput: vi.fn(async () => {}),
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
    ...overrides,
  };
}

const assistantSession = agent("asst-1", "assistant", { kind: "assistant" } as Partial<AgentSession>);

function assistantSnapshot(kind: "code-edit" | "bug"): DaemonSnapshot {
  return baseSnapshot([agent("s-1", "atlas")], {
    assistant: {
      config: { harness: "claude", enabled: true },
      bugReportRepo: "expect2/hq2",
      session: assistantSession,
      ...(kind === "code-edit"
        ? {
            pendingCodeEditRequest: {
              id: "req-1",
              reason: "Add quick filter hotkey",
              requestedAt: new Date().toISOString(),
              sourceRepoPath: "/repo/hq2",
            },
          }
        : {
            pendingBugReportRequest: {
              id: "bug-1",
              repo: "expect2/hq2",
              title: "Board poller stalls",
              body: "## Summary",
              filePath: "/tmp/bug-1.md",
              labels: ["bug"],
              requestedAt: new Date().toISOString(),
            },
          }),
    },
  });
}

const permissionTranscript = (sessionId: string): SessionTranscriptSnapshot => ({
  sessionId,
  items: [{ id: "a-1", kind: "assistant", text: "I need to run the tests." }],
  queuedMessages: [],
  pendingInteraction: {
    id: "int-1",
    kind: "permission",
    toolName: "Bash",
    title: "Approve command execution?",
    detail: "bun test",
    options: [
      { id: "allow", label: "Allow once", decision: "allow" },
      { id: "deny", label: "Deny", decision: "deny" },
    ],
    allowComment: true,
    requestedAt: new Date().toISOString(),
  },
});

describe("approval keys never consume keystrokes from a focused text input", () => {
  it("assistant code-edit: `a` typed into the focused composer is text, not a session-wide grant; keys mode answers", async () => {
    const respondAssistantCodeEdit = vi.fn(async () => assistantSnapshot("code-edit").assistant!);
    const backend = makeBackend(assistantSnapshot("code-edit"), { respondAssistantCodeEdit });
    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={assistantSnapshot("code-edit")} captureIntervalMs={60_000} />,
    );
    tui.stdin.write("s"); // Assistant tab, composer focused
    await tui.settle();
    expect(tui.lastFrame()).toContain("CODE EDIT AUTHORIZATION REQUESTED");
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("a");
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    tui.stdin.write("n");
    await tui.settle();
    expect(respondAssistantCodeEdit).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("ayn");

    // Esc → keys mode (draft kept), then `a` grants for the session.
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("a");
    await tui.settle();
    expect(respondAssistantCodeEdit).toHaveBeenCalledWith("session");
    await tui.unmount();
  });

  it("assistant bug report: `y` in the focused composer does not submit to GitHub; keys mode does", async () => {
    const respondAssistantBugReport = vi.fn(async () => ({ snapshot: assistantSnapshot("bug").assistant! }));
    const backend = makeBackend(assistantSnapshot("bug"), { respondAssistantBugReport });
    const tui = await renderTui(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={assistantSnapshot("bug")} captureIntervalMs={60_000} />,
    );
    tui.stdin.write("s");
    await tui.settle();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondAssistantBugReport).not.toHaveBeenCalled();
    tui.stdin.write("\x7f"); // clear the typed `y` again
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    expect(respondAssistantBugReport).toHaveBeenCalledWith("submit");
    await tui.unmount();
  });

  it("agent interaction card: `y` / digits typed into the focused composer stay text; Esc then `1` answers", async () => {
    const atlas = agent("s-1", "atlas", { status: "working", runtimeMode: "protocol" } as Partial<AgentSession>);
    const snap = baseSnapshot([atlas]);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, {
      respondInteraction,
      getTranscript: async (id) => permissionTranscript(id),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    tui.stdin.write("\x1b[C"); // → conversation, composer focused
    await tui.settle();
    expect(tui.lastFrame()).toContain("Allow once");
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y1a");
    await tui.settle();
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("y1a");

    tui.stdin.write("\x1b"); // reader / keys mode
    await tui.settle();
    tui.stdin.write("1");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-1", interactionId: "int-1", optionId: "allow", decision: "allow" }),
    );
    await tui.unmount();
  });

  it("notification auth: `y` in the focused composer is text; in keys mode it authorizes", async () => {
    const atlas = agent("s-1", "atlas");
    const snap = baseSnapshot([atlas], {
      pendingNotificationAuthRequests: [
        {
          id: "na-1",
          sessionId: "s-1",
          agentLabel: "atlas",
          agentName: "atlas",
          message: "Build finished",
          priority: "normal",
          requestedAt: new Date().toISOString(),
        },
      ],
    } as Partial<DaemonSnapshot>);
    const respondNotificationAuth = vi.fn(async () => ({ ok: true, decision: "allow" as const }));
    const backend = makeBackend(snap, { respondNotificationAuth });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    tui.stdin.write("\x1b[C");
    await tui.settle();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondNotificationAuth).not.toHaveBeenCalled();
    tui.stdin.write("\x7f");
    await tui.settle();
    tui.stdin.write("\x1b[D"); // ← back to the list (keys mode)
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    expect(respondNotificationAuth).toHaveBeenCalledWith({ requestId: "na-1", decision: "allow" });
    await tui.unmount();
  });

  it(`ignores an approval key pressed < ${APPROVAL_ARM_MS} ms after the request first appears`, async () => {
    const atlas = agent("s-1", "atlas");
    const snap = baseSnapshot([atlas]);
    const sendInput = vi.fn(async () => {});
    const backend = makeBackend(snap, { sendInput });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await sleep(ARM_WAIT_MS);

    // The agent starts waiting for input while the human is in keys mode on its row…
    backend.emit({
      type: "session.updated",
      session: { ...atlas, status: "waiting_for_input", statusDetail: "Allow rm -rf build?" },
    });
    await tui.settle();
    expect(tui.lastFrame()).toContain("Allow rm -rf build?");
    // …and a key pressed right away is NOT forwarded.
    tui.stdin.write("y");
    await tui.settle();
    expect(sendInput).not.toHaveBeenCalled();

    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith("s-1", "y", { literal: true, enter: true });
    await tui.unmount();
  });
});

describe("Esc is never forwarded to an agent", () => {
  it("Esc in list mode on a waiting agent does not send keys to it (even long after it appeared)", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", statusDetail: "Allow git push?" });
    const snap = baseSnapshot([atlas]);
    const sendInput = vi.fn(async () => {});
    const backend = makeBackend(snap, { sendInput });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    expect(tui.lastFrame()).toContain("Allow git push?"); // selected at row 0 ("Needs you")
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(sendInput).not.toHaveBeenCalled();

    // Reader mode: Esc leaves the reader (back to the list) — still nothing forwarded.
    tui.stdin.write("\x1b[C"); // → conversation (typing)
    await tui.settle();
    tui.stdin.write("\x1b"); // typing → reader
    await tui.settle();
    tui.stdin.write("\x1b"); // reader → list
    await tui.settle();
    expect(sendInput).not.toHaveBeenCalled();

    // The deliberate deny path still works: `n` in keys mode.
    tui.stdin.write("n");
    await tui.settle();
    expect(sendInput).toHaveBeenCalledWith("s-1", "n", { literal: true, enter: true });
    await tui.unmount();
  });
});

describe("destructive delete confirm", () => {
  it("Enter does nothing, `n` cancels, only `y` deletes (and the App ignores keys while the dialog is open)", async () => {
    const barlow = agent("s-stop", "barlow", { status: "stopped", desiredState: "stopped" });
    const snap = baseSnapshot([barlow]);
    const removeSession = vi.fn(async () => {});
    const backend = makeBackend(snap, { removeSession });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);

    tui.stdin.write("d");
    await tui.settle();
    expect(tui.lastFrame()).toContain('Delete agent "barlow"?');
    tui.stdin.write("\r");
    await tui.settle();
    // Global keys (`b` = Board tab) are not processed underneath the dialog either.
    tui.stdin.write("b");
    await tui.settle();
    expect(removeSession).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain('Delete agent "barlow"?');
    expect(tui.lastFrame()).not.toContain("Channels");

    tui.stdin.write("n");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain('Delete agent "barlow"?');
    expect(removeSession).not.toHaveBeenCalled();

    tui.stdin.write("d");
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    expect(removeSession).toHaveBeenCalledWith("s-stop");
    await tui.unmount();
  });
});

describe("one attention set for count, Ctrl+] jump and reveal", () => {
  const atlas = agent("s-atlas", "Atlas", { status: "waiting_for_input", statusDetail: "Review deployment" });
  const birch = agent("s-birch", "Birch", { status: "completed" });

  it("Ctrl+] reveals the waiting agent hidden by the `/` filter without clearing the filter", async () => {
    const snap = baseSnapshot([atlas, birch]);
    const backend = makeBackend(snap);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    expect(tui.lastFrame()).toContain("▲ 1 need you");

    tui.stdin.write("/");
    await tui.settle();
    tui.stdin.write("Birch");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Review deployment");

    tui.stdin.write("\x1d"); // Ctrl+]
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Atlas");
    expect(frame).toContain("Review deployment"); // Atlas is the selected row (preview shows its status)
    expect(frame).toContain("▲ 1 need you"); // header count unchanged
    expect(frame).toContain("Birch"); // filter still "Birch"

    // Moving the selection away drops the reveal; the filter is still active.
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Review deployment");
    expect(tui.lastFrame()).toContain("Birch");
    await tui.unmount();
  });

  it("keeps the selection anchored to the same agent while it moves into and out of the Needs-you group", async () => {
    const lead = agent("s-lead", "lead", { teamId: "t-1", status: "working" });
    const miles = agent("s-miles", "miles", { teamId: "t-1", status: "completed" });
    const team: Team = { id: "t-1", name: "billing", task: "", boardChannel: "hq/billing", createdAt: "2026-11-28T10:00:00Z" } as Team;
    const snap = baseSnapshot([lead, miles], {}, [team]);
    const backend = makeBackend(snap, { capturePane: async (id) => (id === "s-miles" ? "MILES_PANE" : "LEAD_PANE") });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    // rows: team, lead, miles → select miles
    tui.stdin.write("j");
    await tui.settle();
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).toContain("MILES_PANE");

    backend.emit({ type: "session.updated", session: { ...miles, status: "waiting_for_input", statusDetail: "Push?" } });
    await tui.settle();
    expect(tui.lastFrame()).toContain("MILES_PANE");
    expect(tui.lastFrame()).toContain("Push?");

    backend.emit({ type: "session.updated", session: { ...miles, status: "completed" } });
    await tui.settle();
    expect(tui.lastFrame()).toContain("MILES_PANE");
    await tui.unmount();
  });

  it("getAttentionItems: assistant first, sessions oldest first, de-duplicated", () => {
    const old = agent("a", "a", { status: "waiting_for_input", lastActivityAt: "2026-11-01T00:00:00Z" });
    const newer = agent("b", "b", { status: "waiting_for_input", lastActivityAt: "2026-11-05T00:00:00Z" });
    const items = getAttentionItems({
      sessions: [newer, old],
      assistant: {
        config: {},
        bugReportRepo: "x/y",
        pendingCodeEditRequest: { id: "r", reason: "", requestedAt: "2026-11-02T00:00:00Z", sourceRepoPath: "/r" },
      },
      pendingNotificationAuthRequests: [
        { id: "n1", sessionId: "b", agentLabel: "b", agentName: "b", message: "", priority: "normal", requestedAt: "2026-11-03T00:00:00Z" },
      ] as DaemonSnapshot["pendingNotificationAuthRequests"],
    });
    expect(items.map((i) => (i.kind === "assistant" ? "assistant" : `${i.sessionId}:${i.reason}`))).toEqual([
      "assistant",
      "a:waiting",
      "b:notify-auth",
    ]);
  });
});

describe("narrow layout", () => {
  it("shows one Agents pane at a time below 96 columns", async () => {
    const atlas = agent("s-1", "atlas");
    const snap = baseSnapshot([atlas]);
    const backend = makeBackend(snap, { capturePane: async () => "ATLAS_OUTPUT_LINE" });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 80,
      rows: 24,
    });
    expect(tui.lastFrame()).toContain("atlas");
    expect(tui.lastFrame()).not.toContain("ATLAS_OUTPUT_LINE");
    tui.stdin.write("\x1b[C");
    await tui.settle();
    expect(tui.lastFrame()).toContain("ATLAS_OUTPUT_LINE");
    tui.stdin.write("\x1b[D");
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("ATLAS_OUTPUT_LINE");
    await tui.unmount();
  });

  it("Board: focus never moves to a pane hidden at 80x24 (thread drawer open hides the feed)", async () => {
    const snap = baseSnapshot([agent("s-1", "atlas")]);
    const thread = {
      id: "m1",
      channel: "general",
      title: "Deploy plan",
      preview: "Deploy plan",
      authorLabel: "@lead",
      isHuman: false,
      labels: {},
      replyCount: 0,
      createdAt: "2026-11-28T10:00:00Z",
      updatedAt: "2026-11-28T10:00:00Z",
    };
    const backend = makeBackend(snap, {
      listBoardChannels: async () => ["general"],
      listBoardThreads: async () => [thread],
      readBoardThread: async () => ({
        root: { id: "m1", channel: "general", text: "Deploy plan", createdAt: "2026-11-28T10:00:00Z", by: { profile: "lead" } },
        replies: [],
      }),
      postBoardMessage: async () => {},
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 80,
      rows: 24,
    });
    tui.stdin.write("b");
    await tui.settle();
    tui.stdin.write("\x1b"); // keys mode
    await tui.settle();
    tui.stdin.write("\r"); // open the drawer (reader)
    await tui.settle();
    expect(tui.lastFrame()).toContain("Thread");
    tui.stdin.write("\t"); // Tab would focus channels → hidden; must close the drawer and show a visible pane
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Deploy plan");
    expect(frame).toMatch(/All activity|general/);
    await tui.unmount();
  });
});

describe("TUI log formatting", () => {
  it("formatLogArgs never throws on circular objects (React error-boundary info) or BigInt", () => {
    const boundary: Record<string, unknown> = { name: "Boundary" };
    boundary.self = boundary;
    const info = { errorBoundary: boundary, componentStack: "at X" };
    const out = formatLogArgs(["The above error occurred", info, 10n, new Error("boom")]);
    expect(out).toContain("The above error occurred");
    expect(out).toContain("[Circular]");
    expect(out).toContain("10");
    expect(out).toContain("boom");
  });
});
