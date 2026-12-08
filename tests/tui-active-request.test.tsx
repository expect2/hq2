import { createTestRenderer } from "@opentui/core/testing";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  DaemonEvent,
  DaemonSnapshot,
  PendingInteraction,
  PendingNotificationAuthRequest,
  SessionTranscriptSnapshot,
} from "../src/shared/protocol.js";
import { APPROVAL_ARM_MS, Hq2App, type Hq2TuiBackend } from "../src/tui/App.js";
import {
  type ActiveRequestInput,
  isRequestAnswerKey,
  resolveActiveRequest,
  resolveDisplayedRequest,
} from "../src/tui/shell/active-request.js";
import { mount } from "../src/tui/session.js";
import { resolveAgentPreviewCard } from "../src/tui/shell/AgentPreviewPane.js";
import { overlayDimOpacity } from "../src/tui/ui/ModalOverlay.js";
import { renderTui } from "./helpers/tui.js";

const ARM_WAIT_MS = APPROVAL_ARM_MS + 80;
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

function baseSnapshot(sessions: AgentSession[], extra: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions,
    teams: [],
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

const permission = (id = "int-1"): PendingInteraction => ({
  id,
  kind: "permission",
  toolName: "Bash",
  title: "Approve command execution?",
  detail: "bun test",
  options: [
    { id: "allow", label: "Allow once", decision: "allow" },
    { id: "deny", label: "Deny", decision: "deny" },
  ],
  allowComment: true,
  requestedAt: "2026-11-28T10:00:00Z",
});

const transcriptWith = (sessionId: string, interaction: PendingInteraction | null): SessionTranscriptSnapshot => ({
  sessionId,
  items: [{ id: "a-1", kind: "assistant", text: `transcript of ${sessionId}` }],
  queuedMessages: [],
  ...(interaction ? { pendingInteraction: interaction } : {}),
});

const notifyReq = (sessionId: string, id = "na-1"): PendingNotificationAuthRequest => ({
  id,
  sessionId,
  agentLabel: "atlas",
  agentName: "atlas",
  message: "Build finished",
  priority: "normal",
  requestedAt: "2026-11-28T10:00:00Z",
});

// ─── Pure resolver ──────────────────────────────────────────────────────────────────────────────

describe("resolveActiveRequest (pure)", () => {
  const waiting = agent("s-w", "atlas", { status: "waiting_for_input", statusDetail: "Push?" });
  const idle = agent("s-i", "birch");
  const asstSession = agent("asst", "assistant");
  const codeEdit = { id: "ce-1", reason: "fix", requestedAt: "2026-11-28T10:00:00Z", sourceRepoPath: "/r" };
  const bug = {
    id: "bug-1",
    repo: "x/y",
    title: "t",
    body: "b",
    filePath: "/tmp/b.md",
    labels: [],
    requestedAt: "2026-11-28T10:00:00Z",
  };

  const agentsInput = (o: Partial<NonNullable<ActiveRequestInput["agents"]>> = {}): ActiveRequestInput => ({
    activeTab: "agents",
    overlayOpen: false,
    agents: {
      fullScreenSession: null,
      selectedSession: waiting,
      narrowLayout: false,
      paneFocus: "list",
      welcomeShown: false,
      attachQueued: false,
      interaction: permission(),
      interactionSessionId: waiting.id,
      notificationAuthRequests: [notifyReq(waiting.id)],
      ...o,
    },
  });
  const assistantInput = (o: Partial<NonNullable<ActiveRequestInput["assistant"]>> = {}): ActiveRequestInput => ({
    activeTab: "assistant",
    overlayOpen: false,
    assistant: {
      configured: true,
      session: asstSession,
      codeEdit,
      bugReport: bug,
      interaction: permission("asst-int"),
      interactionSessionId: asstSession.id,
      ...o,
    },
  });

  it("agents priority: notification-auth → interaction → raw waiting", () => {
    expect(resolveActiveRequest(agentsInput())?.kind).toBe("notification-auth");
    expect(resolveActiveRequest(agentsInput({ notificationAuthRequests: [] }))?.kind).toBe("interaction");
    expect(resolveActiveRequest(agentsInput({ notificationAuthRequests: [], interaction: null }))?.kind).toBe(
      "raw-waiting",
    );
    expect(
      resolveActiveRequest(agentsInput({ notificationAuthRequests: [], interaction: null, selectedSession: idle })),
    ).toBeNull();
  });

  it("notification auth for a DIFFERENT agent never shows for the rendered one", () => {
    const r = resolveActiveRequest(agentsInput({ notificationAuthRequests: [notifyReq("other")] }));
    expect(r?.kind).toBe("interaction");
  });

  it("assistant priority: code-edit → bug report → interaction; unconfigured → none", () => {
    expect(resolveActiveRequest(assistantInput())?.kind).toBe("assistant-code-edit");
    expect(resolveActiveRequest(assistantInput({ codeEdit: null }))?.kind).toBe("assistant-bug-report");
    const i = resolveActiveRequest(assistantInput({ codeEdit: null, bugReport: null }));
    expect(i?.kind === "interaction" && i.scope).toBe("assistant");
    expect(resolveActiveRequest(assistantInput({ configured: false }))).toBeNull();
  });

  it("any overlay → nothing answerable, but the card is still displayed beneath it", () => {
    for (const input of [agentsInput(), assistantInput()]) {
      expect(resolveActiveRequest({ ...input, overlayOpen: true })).toBeNull();
      expect(resolveDisplayedRequest({ ...input, overlayOpen: true })).not.toBeNull();
    }
  });

  it("narrow layout: only when the conversation pane is the one showing", () => {
    expect(resolveActiveRequest(agentsInput({ narrowLayout: true, paneFocus: "list" }))).toBeNull();
    expect(resolveActiveRequest(agentsInput({ narrowLayout: true, paneFocus: "conversation" }))?.kind).toBe(
      "notification-auth",
    );
    // Wide layout: the preview is beside the list, so list focus still shows the card.
    expect(resolveActiveRequest(agentsInput({ narrowLayout: false, paneFocus: "list" }))).not.toBeNull();
  });

  it("full-screen session wins over the selection; its attach-queued card hides requests", () => {
    const fs = agent("s-fs", "coltrane", { status: "waiting_for_input" });
    const r = resolveActiveRequest(
      agentsInput({
        fullScreenSession: fs,
        narrowLayout: true,
        paneFocus: "list",
        notificationAuthRequests: [],
        interactionSessionId: "s-fs",
      }),
    );
    expect(r?.kind === "interaction" && r.sessionId).toBe("s-fs");
    // The selection's transcript (another session) is never paired with the full-screen agent.
    expect(
      resolveActiveRequest(agentsInput({ fullScreenSession: fs, notificationAuthRequests: [] }))?.kind,
    ).toBe("raw-waiting");
    expect(resolveActiveRequest(agentsInput({ fullScreenSession: fs, attachQueued: true }))).toBeNull();
  });

  it("nothing on the welcome pane, with a team / no row selected, or on Board / plugin tabs", () => {
    expect(resolveActiveRequest(agentsInput({ welcomeShown: true }))).toBeNull();
    expect(resolveActiveRequest(agentsInput({ selectedSession: null }))).toBeNull();
    expect(resolveActiveRequest({ ...agentsInput(), activeTab: "board" })).toBeNull();
    expect(resolveActiveRequest({ ...assistantInput(), activeTab: "plugin" })).toBeNull();
  });

  it("keys are stable per request and differ across requests / sessions", () => {
    const a = resolveActiveRequest(agentsInput())!.key;
    expect(resolveActiveRequest(agentsInput())!.key).toBe(a);
    expect(resolveActiveRequest(agentsInput({ notificationAuthRequests: [] }))!.key).not.toBe(a);
    const w1 = resolveActiveRequest(agentsInput({ notificationAuthRequests: [], interaction: null }))!.key;
    const w2 = resolveActiveRequest(
      agentsInput({
        notificationAuthRequests: [],
        interaction: null,
        selectedSession: agent("s-x", "x", { status: "waiting_for_input", statusDetail: "Push?" }),
      }),
    )!.key;
    expect(w1).not.toBe(w2);
  });

  it("notes: permission cards (allowComment) and questions accept a typed note; answer keys per kind", () => {
    const r = resolveActiveRequest(agentsInput({ notificationAuthRequests: [] }))!;
    expect(r.kind === "interaction" && r.acceptsNote).toBe(true);
    const noNote = resolveActiveRequest(
      agentsInput({ notificationAuthRequests: [], interaction: { ...permission(), allowComment: false } }),
    )!;
    expect(noNote.kind === "interaction" && noNote.acceptsNote).toBe(false);
    expect(isRequestAnswerKey(r, "1")).toBe(true);
    expect(isRequestAnswerKey(r, "3")).toBe(false); // only 2 options
    expect(isRequestAnswerKey(r, "y")).toBe(true);
    expect(isRequestAnswerKey(r, undefined, "escape")).toBe(false); // Esc never answers an agent
    const n = resolveActiveRequest(agentsInput())!;
    expect(isRequestAnswerKey(n, "a")).toBe(false);
    const w = resolveActiveRequest(agentsInput({ notificationAuthRequests: [], interaction: null }))!;
    expect(["1", "y", "a", "n"].every((k) => isRequestAnswerKey(w, k))).toBe(true);
    expect(isRequestAnswerKey(w, undefined, "escape")).toBe(false);
  });

  it("render cannot diverge from dispatch: the agent card drawn is always the displayed request's kind", () => {
    const statuses = ["waiting_for_input", "working", "quota_limited", "completed"] as const;
    for (const status of statuses) {
      for (const notify of [true, false]) {
        for (const interaction of [permission(), null]) {
          for (const overlayOpen of [false, true]) {
            const sel = agent("s-m", "m", { status });
            const input = agentsInput({
              selectedSession: sel,
              interaction,
              notificationAuthRequests: notify ? [notifyReq("s-m")] : [],
            });
            const displayed = resolveDisplayedRequest({ ...input, overlayOpen });
            const active = resolveActiveRequest({ ...input, overlayOpen });
            const card = resolveAgentPreviewCard(displayed, status);
            const expected =
              displayed?.kind === "raw-waiting" ? "waiting" : (displayed?.kind ?? (status === "quota_limited" ? "quota" : null));
            expect(card).toBe(expected);
            // When keys may answer anything, it is exactly the drawn request.
            if (active) expect(active).toEqual(displayed);
            else expect(overlayOpen || displayed === null).toBe(true);
          }
        }
      }
    }
  });
});

// ─── Integrated behaviour ───────────────────────────────────────────────────────────────────────

describe("one active request: what is drawn is what a key answers", () => {
  it("explains y on an ACP card with only a persistent grant", async () => {
    const atlas = agent("s-1", "atlas", { harness: "agy", status: "waiting_for_input", runtimeMode: "protocol" });
    const snap = baseSnapshot([atlas]);
    const req = permission();
    req.options = [{ id: "here", label: "Always allow here", decision: "allow_session" }];
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, { respondInteraction, getTranscript: async id => transcriptWith(id, req) });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} />);
    try {
      await tui.settle();
      expect(tui.lastFrame()).toContain("Always allow here");
      expect(tui.lastFrame()).not.toContain("y allow");
      await sleep(ARM_WAIT_MS);
      tui.stdin.write("y");
      await tui.settle();
      expect(tui.lastFrame()).toContain("No one-time approval is offered");
      expect(respondInteraction).not.toHaveBeenCalled();
    } finally {
      await tui.unmount();
    }
  });

  it("notification-auth + interaction for the same agent: `y` answers the drawn notification card; the interaction then needs its own fresh arm", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", runtimeMode: "protocol" } as Partial<AgentSession>);
    const snap = baseSnapshot([atlas], { pendingNotificationAuthRequests: [notifyReq("s-1")] } as Partial<DaemonSnapshot>);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const respondNotificationAuth = vi.fn(async () => ({ ok: true, decision: "allow" as const }));
    const backend = makeBackend(snap, {
      respondInteraction,
      respondNotificationAuth,
      getTranscript: async (id) => transcriptWith(id, permission()),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    await tui.settle();
    const frame = tui.lastFrame();
    expect(frame).toContain("Build finished"); // notification-auth card drawn…
    expect(frame).not.toContain("Allow once"); // …and NOT the interaction card
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondNotificationAuth).toHaveBeenCalledWith({ requestId: "na-1", decision: "allow" });
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(backend.sendInput).not.toHaveBeenCalled();

    // The daemon resolves the notification request → the interaction card is now the active one.
    backend.emit({ type: "snapshot", snapshot: { ...snap, pendingNotificationAuthRequests: [] } });
    await tui.settle();
    expect(tui.lastFrame()).toContain("Allow once");
    tui.stdin.write("y"); // immediately: not armed for THIS request
    await tui.settle();
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(respondNotificationAuth).toHaveBeenCalledTimes(1);
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-1", interactionId: "int-1", decision: "allow" }),
    );
    expect(backend.sendInput).not.toHaveBeenCalled();
    await tui.unmount();
  });

  it("narrow 80x24 with the LIST showing: approval keys answer nothing (card not rendered); in the conversation pane they answer", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", runtimeMode: "protocol" } as Partial<AgentSession>);
    const snap = baseSnapshot([atlas]);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, {
      respondInteraction,
      getTranscript: async (id) => transcriptWith(id, permission()),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 80,
      rows: 24,
    });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("Allow once"); // list only — card is not on screen
    await sleep(ARM_WAIT_MS);
    for (const k of ["1", "y", "a"]) {
      tui.stdin.write(k);
      await tui.settle();
    }
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(backend.sendInput).not.toHaveBeenCalled();
    // `n` keeps its list meaning: the New-agent dialog opens (and nothing is answered).
    tui.stdin.write("n");
    await tui.settle();
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(backend.sendInput).not.toHaveBeenCalled();
    tui.stdin.write("\x1b"); // close the dialog
    await tui.settle();

    // → conversation pane (composer focused), Esc → reader keys; the card is now visible.
    tui.stdin.write("\x1b[C");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    expect(tui.lastFrame()).toContain("Allow once");
    tui.stdin.write("y"); // the arm started only when the pane became visible
    await tui.settle();
    expect(respondInteraction).not.toHaveBeenCalled();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondInteraction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-1", interactionId: "int-1", decision: "allow" }),
    );
    await tui.unmount();
  });

  it("narrow 80x24, raw waiting agent with the list showing: `y` / `1` / `a` are never forwarded", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", statusDetail: "Allow git push?" });
    const snap = baseSnapshot([atlas]);
    const backend = makeBackend(snap);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 80,
      rows: 24,
    });
    await sleep(ARM_WAIT_MS);
    for (const k of ["y", "1", "a"]) {
      tui.stdin.write(k);
      await tui.settle();
    }
    expect(backend.sendInput).not.toHaveBeenCalled();
    await tui.unmount();
  });

  for (const overlay of [
    { name: "Help", open: "?", close: "\x1b" },
    { name: "command palette", open: "\x0f", close: "\x1b" },
  ]) {
    it(`time under ${overlay.name} does not count: the first key after closing it is ignored`, async () => {
      const atlas = agent("s-1", "atlas", { status: "waiting_for_input", statusDetail: "Allow git push?" });
      const snap = baseSnapshot([atlas]);
      const backend = makeBackend(snap);
      const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
      expect(tui.lastFrame()).toContain("Allow git push?");
      await sleep(ARM_WAIT_MS);
      tui.stdin.write(overlay.open);
      await tui.settle();
      await sleep(ARM_WAIT_MS);
      tui.stdin.write("y"); // goes to the overlay, never to the agent
      await tui.settle();
      tui.stdin.write(overlay.close);
      await tui.settle();
      expect(tui.lastFrame()).toContain("Allow git push?");
      tui.stdin.write("y");
      await tui.settle();
      expect(backend.sendInput).not.toHaveBeenCalled();
      await sleep(ARM_WAIT_MS);
      tui.stdin.write("y");
      await tui.settle();
      expect(backend.sendInput).toHaveBeenCalledWith("s-1", "y", { literal: true, enter: true });
      expect(backend.sendInput).toHaveBeenCalledTimes(1);
      await tui.unmount();
    });
  }

  it("switching selection from agent A (card) to agent B (card): B needs its own fresh arm", async () => {
    const a = agent("s-a", "atlas", { status: "waiting_for_input", statusDetail: "A: push?", lastActivityAt: "2026-11-28T10:00:00Z" });
    const b = agent("s-b", "birch", { status: "waiting_for_input", statusDetail: "B: deploy?", lastActivityAt: "2026-11-28T10:00:01Z" });
    const snap = baseSnapshot([a, b]);
    const backend = makeBackend(snap);
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    const first = tui.lastFrame().includes("A: push?") ? "s-a" : "s-b";
    const second = first === "s-a" ? "s-b" : "s-a";
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("j");
    await tui.settle();
    expect(tui.lastFrame()).toContain(second === "s-a" ? "A: push?" : "B: deploy?");
    tui.stdin.write("y");
    await tui.settle();
    expect(backend.sendInput).not.toHaveBeenCalled();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(backend.sendInput).toHaveBeenCalledTimes(1);
    expect(backend.sendInput).toHaveBeenCalledWith(second, "y", { literal: true, enter: true });
    await tui.unmount();
  });

  it("full-screen SessionView honours the same rules (overlay resets the arm; it answers the drawn card)", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", runtimeMode: "protocol" } as Partial<AgentSession>);
    const snap = baseSnapshot([atlas], { pendingNotificationAuthRequests: [notifyReq("s-1")] } as Partial<DaemonSnapshot>);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const respondNotificationAuth = vi.fn(async () => ({ ok: true, decision: "deny" as const }));
    const backend = makeBackend(snap, {
      respondInteraction,
      respondNotificationAuth,
      getTranscript: async (id) => transcriptWith(id, permission()),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />, {
      columns: 80,
      rows: 24,
    });
    tui.stdin.write("\r"); // full view
    await tui.settle();
    tui.stdin.write("\x1b"); // composer → reader keys
    await tui.settle();
    expect(tui.lastFrame()).toContain("Build finished");
    expect(tui.lastFrame()).not.toContain("Allow once");
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("\x0f"); // palette
    await tui.settle();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("n");
    await tui.settle();
    expect(respondNotificationAuth).not.toHaveBeenCalled();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("n");
    await tui.settle();
    expect(respondNotificationAuth).toHaveBeenCalledWith({ requestId: "na-1", decision: "deny" });
    expect(respondInteraction).not.toHaveBeenCalled();
    await tui.unmount();
  });

  it("Assistant tab: with code-edit AND bug report pending only the code-edit card is drawn and answered; overlays reset its arm", async () => {
    const asst = agent("asst-1", "assistant", { kind: "assistant" } as Partial<AgentSession>);
    const snap = baseSnapshot([agent("s-1", "atlas")], {
      assistant: {
        config: { harness: "claude", enabled: true },
        bugReportRepo: "expect2/hq2",
        session: asst,
        pendingCodeEditRequest: {
          id: "req-1",
          reason: "Add quick filter hotkey",
          requestedAt: "2026-11-28T10:00:00Z",
          sourceRepoPath: "/repo/hq2",
        },
        pendingBugReportRequest: {
          id: "bug-1",
          repo: "expect2/hq2",
          title: "Board poller stalls",
          body: "## Summary",
          filePath: "/tmp/bug-1.md",
          labels: ["bug"],
          requestedAt: "2026-11-28T10:00:00Z",
        },
      },
    } as Partial<DaemonSnapshot>);
    const respondAssistantCodeEdit = vi.fn(async () => snap.assistant!);
    const respondAssistantBugReport = vi.fn(async () => ({ snapshot: snap.assistant! }));
    const backend = makeBackend(snap, { respondAssistantCodeEdit, respondAssistantBugReport });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    tui.stdin.write("s");
    await tui.settle();
    tui.stdin.write("\x1b"); // keys mode
    await tui.settle();
    expect(tui.lastFrame()).toContain("CODE EDIT AUTHORIZATION REQUESTED");
    expect(tui.lastFrame()).not.toContain("BUG REPORT READY");
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("?");
    await tui.settle();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("y");
    await tui.settle();
    expect(respondAssistantCodeEdit).not.toHaveBeenCalled();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("y");
    await tui.settle();
    expect(respondAssistantCodeEdit).toHaveBeenCalledWith("once");
    expect(respondAssistantBugReport).not.toHaveBeenCalled();
    await tui.unmount();
  });

  it("typed note + Enter answers only the ACTIVE interaction (not one hidden behind a notification-auth card)", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", runtimeMode: "protocol" } as Partial<AgentSession>);
    const snap = baseSnapshot([atlas], { pendingNotificationAuthRequests: [notifyReq("s-1")] } as Partial<DaemonSnapshot>);
    const respondInteraction = vi.fn(async () => ({ ok: true }));
    const backend = makeBackend(snap, {
      respondInteraction,
      respondNotificationAuth: vi.fn(async () => ({ ok: true, decision: "allow" as const })),
      getTranscript: async (id) => transcriptWith(id, permission()),
    });
    const tui = await renderTui(<Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />);
    tui.stdin.write("\x1b[C"); // composer
    await tui.settle();
    await sleep(ARM_WAIT_MS);
    tui.stdin.write("please use bun");
    await tui.settle();
    tui.stdin.write("\r");
    await tui.settle();
    expect(respondInteraction).not.toHaveBeenCalled();
    await tui.unmount();
  });
});

// ─── Overlays make the content behind them recede ───────────────────────────────────────────────

describe("overlay backdrop dims the content behind it (foreground included)", () => {
  it("overlayDimOpacity derives from the theme backdrop alpha", () => {
    const d = overlayDimOpacity("#000000b0");
    expect(d.content).toBeCloseTo(1 - 0xb0 / 255, 2);
    expect(d.chrome).toBeGreaterThan(d.content);
    expect(d.chrome).toBeLessThanOrEqual(1);
  });

  it("opening Help at 80x24 darkens text outside the dialog; header / footer stay legible", async () => {
    const atlas = agent("s-1", "atlas", { status: "waiting_for_input", statusDetail: "Allow git push?" });
    const snap = baseSnapshot([atlas, agent("s-2", "birch")]);
    const backend = makeBackend(snap);
    const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
    const mounted = await mount(
      <Hq2App backend={backend} cwd="/repo" initialSnapshot={snap} captureIntervalMs={60_000} />,
      { renderer: async () => setup.renderer },
    );
    const settle = async () => {
      for (let i = 0; i < 2; i++) {
        await sleep(15);
        await setup.flush();
      }
    };
    await settle();
    const luma = (c: { toInts(): number[] }) => {
      const [r, g, b] = c.toInts();
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    // Brightest foreground among visible glyphs in a row, restricted to columns [from, to).
    const rowMaxFg = (row: number, from = 0, to = 80): number => {
      const line = setup.captureSpans().lines[row]!;
      let col = 0;
      let max = 0;
      for (const span of line.spans) {
        for (const ch of span.text) {
          if (col >= from && col < to && ch.trim()) max = Math.max(max, luma(span.fg));
          col += 1;
        }
      }
      return max;
    };
    const headerBefore = rowMaxFg(0);
    const footerBefore = rowMaxFg(23);
    const leftColBefore = Math.max(...Array.from({ length: 18 }, (_, i) => rowMaxFg(3 + i, 0, 1)));
    expect(leftColBefore).toBeGreaterThan(0); // the sidebar draws glyphs in column 0

    setup.renderer.stdin.emit("data", Buffer.from("?"));
    await settle();
    expect(setup.captureCharFrame()).toContain("Help");
    const headerAfter = rowMaxFg(0);
    const footerAfter = rowMaxFg(23);
    const leftColAfter = Math.max(...Array.from({ length: 18 }, (_, i) => rowMaxFg(3 + i, 0, 1)));
    // Content behind the dialog recedes strongly; chrome dims but stays readable.
    expect(leftColAfter).toBeLessThan(leftColBefore * 0.5);
    expect(headerAfter).toBeLessThan(headerBefore);
    expect(footerAfter).toBeLessThan(footerBefore);
    expect(headerAfter).toBeGreaterThan(headerBefore * 0.4);

    // Closing it restores full brightness.
    setup.renderer.stdin.emit("data", Buffer.from("\x1b"));
    await sleep(60);
    await settle();
    expect(rowMaxFg(0)).toBeCloseTo(headerBefore, 0);
    mounted.unmount();
    await mounted.waitUntilExit();
    setup.renderer.destroy();
  });
});
