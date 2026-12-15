import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAnalyticsEvents } from "../src/shared/analytics.js";
import { computeEligibleMentionRosterKey } from "../src/shared/mention-suggest.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
  MentionSuggestionResult,
  SuggestMentionParams,
  Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { loadAllTemplatesAndPrompts } from "../src/shared/templates.js";
import { SettingsModal, type SettingsModalProps } from "../src/tui/modals/SettingsModal.js";
import { PromptBox, type PromptBoxHandle } from "../src/tui/redesign/PromptBox.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui, type RenderedTui } from "./helpers/tui.js";

const ESC = "\x1b";
const TAB = "\t";
const ENTER = "\r";

const cleanups: Array<() => Promise<void> | void> = [];

// Every test runs against a throwaway HQ2_HOME so analytics and config writes never reach the real ~/.hq2.
beforeEach(() => {
  process.env.HQ2_HOME = makeTempHome("hq2-ms-default-");
});

afterEach(async () => {
  delete process.env.HQ2_HOME;
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempHome(prefix = "hq2-ms-tui-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeAgent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    host: "local",
    harness: "claude",
    model: "claude-opus-4-6",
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

const TEAM: Team = {
  id: "team-1",
  name: "core",
  boardChannel: "hq/core",
  createdAt: "2026-12-06T10:00:00Z",
};

const LEAD = makeAgent("s-lead", "miles", {
  teamId: TEAM.id,
  boardProfile: "hq2-core-miles",
  createdAt: "2026-12-06T10:00:01Z",
});

const PEER = makeAgent("s-peer", "trane", {
  teamId: TEAM.id,
  boardProfile: "hq2-core-trane",
  createdAt: "2026-12-06T10:00:02Z",
});

const SOLO = makeAgent("s-solo", "monk", {
  boardProfile: "hq2-solo-monk",
  createdAt: "2026-12-06T10:00:03Z",
});

const THREAD_ROOT: BoardMessage = {
  id: "th-1",
  channel: TEAM.boardChannel,
  text: "Investigating checkout latency regression in staging",
  createdAt: "2026-12-06T10:05:00Z",
  by: { profile: "hq2-core-trane", name: "trane" },
};

const THREAD_SUMMARY: BoardThreadSummary = {
  id: THREAD_ROOT.id,
  channel: TEAM.boardChannel,
  title: THREAD_ROOT.text,
  rootText: THREAD_ROOT.text,
  preview: THREAD_ROOT.text,
  authorLabel: "hq2-core-trane",
  authorBy: THREAD_ROOT.by,
  isHuman: false,
  labels: {},
  replyCount: 0,
  createdAt: THREAD_ROOT.createdAt,
  updatedAt: THREAD_ROOT.createdAt,
};

const DECISION_ROOT: BoardMessage = {
  id: "th-dec",
  channel: TEAM.boardChannel,
  text: "Should we roll back release 2.4 now?",
  createdAt: "2026-12-06T10:06:00Z",
  by: { profile: "hq2-core-trane", name: "trane" },
  labels: { request: "decision" },
};

const DECISION_SUMMARY: BoardThreadSummary = {
  id: DECISION_ROOT.id,
  channel: TEAM.boardChannel,
  title: DECISION_ROOT.text,
  rootText: DECISION_ROOT.text,
  preview: DECISION_ROOT.text,
  authorLabel: "hq2-core-trane",
  authorBy: DECISION_ROOT.by,
  isHuman: false,
  labels: { request: "decision" },
  replyCount: 0,
  createdAt: DECISION_ROOT.createdAt,
  updatedAt: DECISION_ROOT.createdAt,
};

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  const ws = createEmptyWorkspaceState();
  ws.lastConversationId = `team:${TEAM.id}`;
  ws.pointPersonByConversation[`team:${TEAM.id}`] = LEAD.id;
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [LEAD, PEER, SOLO],
    teams: [TEAM],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    pluginViews: [],
    plugins: [],
    workspace: ws,
    artifacts: [],
    analyticsEnabled: true,
    mentionSuggestionsEnabled: true,
    mentionSuggestionsThreshold: 0.9,
    mentionSuggestionsScope: "all_and_peers",
    mentionSuggestionsHasKey: true,
    ...overrides,
  };
}

function makeBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<WorkspaceRedesignBackend> = {},
) {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  const sendInput = vi.fn(async () => {});
  const postBoardMessage = vi.fn(async (channel: string, text: string) => ({
    id: `msg-${Date.now()}`,
    channel,
    text,
    createdAt: new Date().toISOString(),
    by: { name: "you" },
  }));
  const replyBoardThread = vi.fn(async (threadId: string, text: string) => ({
    id: `reply-${Date.now()}`,
    channel: TEAM.boardChannel,
    threadId,
    parentId: threadId,
    text,
    createdAt: new Date().toISOString(),
    by: { name: "you" },
  }));

  const threadsById: Record<string, BoardThread> = {
    [THREAD_ROOT.id]: { root: THREAD_ROOT, replies: [] },
    [DECISION_ROOT.id]: { root: DECISION_ROOT, replies: [] },
  };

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
    respondInteraction: async () => ({ ok: true }),
    createSession: async () => LEAD,
    createTeam: async () => ({ team: TEAM, sessions: [LEAD, PEER] }),
    addTeamMember: async () => PEER,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => LEAD,
    listTemplates: async () => [],
    listAllTemplates: async () => ({ team: [], system: [] }),
    listBoardChannels: async () => [TEAM.boardChannel],
    listBoardThreads: async () => [THREAD_SUMMARY, DECISION_SUMMARY],
    readBoardThread: async (id) => threadsById[id] ?? null,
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
  return Object.assign(backend, {
    postBoardMessageSpy: postBoardMessage,
    replyBoardThreadSpy: replyBoardThread,
    sendInputSpy: sendInput,
  });
}

async function typeText(tui: RenderedTui, text: string) {
  tui.stdin.write(text);
  await tui.settle();
}

describe("SettingsModal Mention Hints controls", () => {
  it("toggles Mention hints and cycles Mention scope via onUpdateConfig and shows API key status", async () => {
    const onUpdateConfig = vi.fn(async () => {});
    const props: SettingsModalProps = {
      initialSection: "appearance",
      cwd: "/repo",
      harnesses: [{ id: "claude", name: "Claude", available: true, binary: "claude", source: "builtin" }],
      templates: loadAllTemplatesAndPrompts({ hq2Home: "/tmp/nonexistent-hq2" }),
      plugins: [],
      hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
      mentionSuggestionsEnabled: false,
      mentionSuggestionsScope: "all_and_peers",
      mentionSuggestionsHasKey: true,
      onUpdateConfig,
      loadBoardStatus: async () => ({
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        checkedAt: "2026-12-06T10:00:00Z",
      }),
      onRunVercelLogin: async () => {},
      onConfigureBoard: async () => ({
        state: "ready",
        vercelCliAvailable: true,
        availableTeams: [],
        checkedAt: "2026-12-06T10:00:00Z",
      }),
      onEditTemplate: async () => {},
      onResetTemplate: async () => {},
      onRefreshTemplates: async () => {},
      onTogglePlugin: async () => {},
      onRemovePlugin: async () => {},
      onInstallPlugin: async () => {},
      onAddHost: async () => {},
      onRemoveHost: async () => {},
      onClose: () => {},
    };

    const tui = await renderTui(<SettingsModal {...props} />, { columns: 110, rows: 30 });
    await tui.settle();
    const initial = tui.lastFrame();
    expect(initial).toContain("Mention hints");
    expect(initial).toContain("TYPESAFE_API_KEY / JEV_API_KEY detected");
    expect(initial).toContain("Mention scope");
    expect(initial).toContain("all & peers");

    // Navigate down 6 fields -> Mention hints (field 6) and toggle on
    tui.stdin.write("\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B");
    await tui.settle();
    tui.stdin.write(" ");
    await tui.settle();
    await tui.settle();
    expect(onUpdateConfig).toHaveBeenCalledWith({ mentionSuggestions: { enabled: true } });

    // Navigate down 1 more -> Mention scope (field 7) and cycle to @all only
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write("\x1b[C");
    await tui.settle();
    await tui.settle();
    expect(onUpdateConfig).toHaveBeenCalledWith({ mentionSuggestions: { scope: "all_only" } });
    expect(tui.lastFrame()).toContain("@all only");
    await tui.unmount();

    // Without a Jev API key: shows 'needs a Jev API key' instead of a dead toggle switch
    const onUpdateNoKey = vi.fn(async () => {});
    const tuiNoKey = await renderTui(
      <SettingsModal
        {...props}
        mentionSuggestionsHasKey={false}
        mentionSuggestionsEnabled={false}
        onUpdateConfig={onUpdateNoKey}
      />,
      { columns: 110, rows: 30 },
    );
    await tuiNoKey.settle();
    expect(tuiNoKey.lastFrame()).toContain("needs a Jev API key");
    expect(tuiNoKey.lastFrame()).not.toContain("config.json");
    tuiNoKey.stdin.write("\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B\x1b[B");
    await tuiNoKey.settle();
    tuiNoKey.stdin.write(" ");
    await tuiNoKey.settle();
    expect(onUpdateNoKey).not.toHaveBeenCalled();
    await tuiNoKey.unmount();
  });
});

describe("PromptBox mention hint header rendering & caret preservation", () => {
  it("renders two-tone tab add @name at 80 cols, compact tab @name at narrow (<52 innerW), and preserves caret on prependPrefix", async () => {
    const draftsRef = { current: { "conv:team:team-1": "check checkout latency" } };
    const textareaRef = createRef<TextareaRenderable | null>();
    const controlRef = createRef<PromptBoxHandle | null>();
    const peerHint: MentionSuggestionResult = {
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.94,
      latencyMs: 120,
      eligibleRosterKey: computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id),
    };
    const allHint: MentionSuggestionResult = {
      kind: "all",
      targetName: "all",
      insertText: "@all ",
      memberCount: 2,
      confidence: 0.96,
      latencyMs: 110,
      eligibleRosterKey: computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id),
    };

    const resolveAudience = (draft: string) => ({
      label: draft.startsWith("@trane ")
        ? "New thread in #core · → trane"
        : "New thread in #core · miles answers unless you @mention someone",
      compactLabel: draft.startsWith("@trane ") ? "New thread · → trane" : "New thread · → miles",
      guestInvites: [],
      tone: draft.startsWith("@trane ") ? ("focus" as const) : ("default" as const),
    });

    // 80-col wide composer -> `tab add @trane` (no [tab] brackets!) on same header row (zero extra vertical rows)
    const tuiWide = await renderTui(
      <PromptBox
        width={80}
        draftKey="conv:team:team-1"
        draftsRef={draftsRef}
        focused={true}
        resolveAudience={resolveAudience}
        onSubmit={() => {}}
        mentionHint={peerHint}
        textareaRef={textareaRef}
        controlRef={controlRef}
      />,
      { columns: 80, rows: 10 },
    );
    await tuiWide.settle();
    const wideFrame = tuiWide.lastFrame();
    const headerRow = wideFrame.split("\n").find((line) => line.includes("tab add @trane")) ?? "";
    expect(headerRow).toContain("tab add @trane");
    expect(headerRow).toContain("miles");
    expect(wideFrame).not.toContain("[tab]");

    // Place caret in the middle of the body (offset 6) and prependPrefix("@trane ")
    textareaRef.current!.cursorOffset = 6;
    controlRef.current!.prependPrefix("@trane ");
    await tuiWide.settle();
    expect(textareaRef.current!.plainText).toBe("@trane check checkout latency");
    expect(textareaRef.current!.cursorOffset).toBe(6 + "@trane ".length);
    expect(tuiWide.lastFrame()).toContain("→ trane");
    await tuiWide.unmount();

    // Multi-line overflowBadge on narrow width hides mention hint when insufficient room
    const overflowDrafts = { current: { "conv:team:team-1": "a\nb\nc\nd\ne\nf\ng" } };
    const tuiOverflow = await renderTui(
      <PromptBox
        width={34}
        maxLines={4}
        draftKey="conv:team:team-1"
        draftsRef={overflowDrafts}
        focused={true}
        resolveAudience={resolveAudience}
        onSubmit={() => {}}
        mentionHint={peerHint}
      />,
      { columns: 40, rows: 10 },
    );
    await tuiOverflow.settle();
    expect(tuiOverflow.lastFrame()).toContain("↑↓ 7L");
    expect(tuiOverflow.lastFrame()).not.toContain("tab @trane");
    await tuiOverflow.unmount();

    // Narrow composer (width 48 -> innerW 44 < 52) -> compact `tab @trane` and `tab @all`
    draftsRef.current["conv:team:team-1"] = "check checkout latency";
    const tuiNarrowPeer = await renderTui(
      <PromptBox
        width={48}
        draftKey="conv:team:team-1"
        draftsRef={draftsRef}
        focused={true}
        resolveAudience={resolveAudience}
        onSubmit={() => {}}
        mentionHint={peerHint}
      />,
      { columns: 60, rows: 10 },
    );
    await tuiNarrowPeer.settle();
    expect(tuiNarrowPeer.lastFrame()).toContain("tab @trane");
    expect(tuiNarrowPeer.lastFrame()).not.toContain("tab add @trane");
    await tuiNarrowPeer.unmount();

    const tuiNarrowAll = await renderTui(
      <PromptBox
        width={48}
        draftKey="conv:team:team-1"
        draftsRef={draftsRef}
        focused={true}
        resolveAudience={resolveAudience}
        onSubmit={() => {}}
        mentionHint={allHint}
      />,
      { columns: 60, rows: 10 },
    );
    await tuiNarrowAll.settle();
    expect(tuiNarrowAll.lastFrame()).toContain("tab @all");
    expect(tuiNarrowAll.lastFrame()).not.toContain("tab add @all");
    await tuiNarrowAll.unmount();
  });
});

describe("WorkspaceApp Mention Suggestions E2E (Keyboard-Only)", () => {
  it("supports Tab+Enter (single delivery + telemetry), Enter without Tab (untouched), and @all team-wide case in main composer", async () => {
    const hq2Home = makeTempHome("hq2-ms-e2e-");
    process.env.HQ2_HOME = hq2Home;
    const rosterKey = computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id);
    let nextSuggestion: MentionSuggestionResult | null = {
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.94,
      latencyMs: 140,
      eligibleRosterKey: rosterKey,
    };
    const suggestMention = vi.fn(async (_p: SuggestMentionParams) => nextSuggestion);
    const snapshot = makeSnapshot();
    const backend = makeBackend(snapshot, { suggestMention });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 100, rows: 30 },
    );
    await tui.settle();

    // 1. Type >15 chars -> wait 450ms -> hint appears -> Tab -> Enter sends `@trane <body>` once!
    await typeText(tui, "Please check checkout latency regression");
    // While debounce is pending, Tab is a no-op
    tui.stdin.write(TAB);
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("@trane Please");

    await waitMs(460);
    await tui.settle();
    expect(suggestMention).toHaveBeenCalledTimes(1);
    expect(tui.lastFrame()).toContain("tab add @trane");
    // Left audience label still reflects default lead (miles) before Tab
    expect(tui.lastFrame()).toContain("miles");

    // Press Tab -> prepends `@trane `, updates audience to `→ trane`, clears hint
    tui.stdin.write(TAB);
    await tui.settle();
    expect(tui.lastFrame()).toContain("→ trane");
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // Press Enter -> sends exact accepted draft ONCE
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenCalledTimes(1);
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "@trane Please check checkout latency regression",
    );

    // 2. Enter WITHOUT Tab sends exact visible draft untouched (never accepts unaccepted hint)
    await typeText(tui, "Can we inspect staging logs before deploy?");
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain("tab add @trane");
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenCalledTimes(2);
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Can we inspect staging logs before deploy?",
    );

    // 3. @all team-wide case renders `tab add @all · 2`, Tab prepends `@all `, Enter sends `@all ...`
    nextSuggestion = {
      kind: "all",
      targetName: "all",
      insertText: "@all ",
      memberCount: 2,
      confidence: 0.96,
      latencyMs: 110,
      eligibleRosterKey: rosterKey,
    };
    await typeText(tui, "Everyone drop a quick status before standup");
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain("tab add @all · 2");
    tui.stdin.write(TAB);
    await tui.settle();
    expect(tui.lastFrame()).toContain("→ everyone");
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenCalledTimes(3);
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "@all Everyone drop a quick status before standup",
    );

    const events = readAnalyticsEvents(hq2Home);
    const types = events.map((e) => e.type);
    expect(types).toContain("mention_hint_shown");
    expect(types).toContain("mention_hint_accepted");
    expect(types).toContain("mention_hint_ignored");
    await tui.unmount();
  });

  it("Esc dismisses visible hint staying in composer, second Esc exits composer, and manual @ / completions keep priority", async () => {
    const hq2Home = makeTempHome("hq2-ms-esc-");
    process.env.HQ2_HOME = hq2Home;
    const rosterKey = computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id);
    const suggestMention = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.93,
      latencyMs: 95,
      eligibleRosterKey: rosterKey,
    }));
    const snapshot = makeSnapshot();
    const backend = makeBackend(snapshot, { suggestMention });

    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 100, rows: 30 },
    );
    await tui.settle();

    // Show hint -> first Esc dismisses hint & stays in composer -> Enter sends untouched
    await typeText(tui, "Investigate staging retry backlog right now");
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain("tab add @trane");

    tui.stdin.write(ESC);
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // Still in composer: typing appends text, and second Esc (with no hint) exits composer!
    await typeText(tui, "!");
    expect(tui.lastFrame()).toContain("right now!");
    // Wait for hint again, dismiss with Esc, then press Esc again to exit composer
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain("tab add @trane");
    tui.stdin.write(ESC);
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");
    // Second Esc exits composer to main list
    tui.stdin.write(ESC);
    await tui.settle();
    // Re-focus composer by pressing 'i' or typing into composer via click/Enter — let's verify draft wasn't submitted on Esc
    expect(backend.postBoardMessage).not.toHaveBeenCalled();

    // Test manual `@` hides hint immediately and Tab picks from `@` menu (not Jev hint)
    tui.stdin.write("i");
    await tui.settle();
    // Clear existing text by submitting first
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenCalledTimes(1);
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Investigate staging retry backlog right now!",
    );

    await typeText(tui, "Please check this issue ");
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain("tab add @trane");
    // Type '@' -> hides Jev hint immediately & opens manual @ picker with @all first
    await typeText(tui, "@");
    expect(tui.lastFrame()).not.toContain("tab add @trane");
    expect(tui.lastFrame()).toContain("Suggestions");
    tui.stdin.write(TAB);
    await tui.settle();
    // First item in `@` picker is `@all` — manual completion wins over Jev hint!
    expect(tui.lastFrame()).toContain("@all");
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Please check this issue @all",
    );

    const events = readAnalyticsEvents(hq2Home);
    expect(events.map((e) => e.type)).toContain("mention_hint_dismissed");
    expect(events.map((e) => e.type)).toContain("mention_hint_overridden");

    // Manual `/` completion keeps priority over Jev hints
    await typeText(tui, "/hel");
    expect(tui.lastFrame()).toContain("/help");
    tui.stdin.write(TAB);
    await tui.settle();
    expect(tui.lastFrame()).toContain("/help");
    await tui.unmount();
  });

  it("discards late responses after edit, send, or agent stop, works in side-panel thread drawer, and excludes decision replies & DMs", async () => {
    const rosterKey = computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id);
    let resolveDeferred: ((val: MentionSuggestionResult | null) => void) | null = null;
    const suggestMention = vi.fn(
      (_p: SuggestMentionParams) =>
        new Promise<MentionSuggestionResult | null>((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    const snapshot = makeSnapshot();
    const backend = makeBackend(snapshot, { suggestMention });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 100, rows: 30 },
    );
    await tui.settle();

    // 1. Late response after user edits draft is discarded
    await typeText(tui, "Can you audit the billing webhook handler");
    await waitMs(460);
    await tui.settle();
    expect(suggestMention).toHaveBeenCalledTimes(1);
    const firstResolve = resolveDeferred!;
    await typeText(tui, " please");
    firstResolve({
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.95,
      latencyMs: 200,
      eligibleRosterKey: rosterKey,
    });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // 2. Late response after send is discarded
    await waitMs(460);
    await tui.settle();
    expect(suggestMention).toHaveBeenCalledTimes(2);
    const secondResolve = resolveDeferred!;
    tui.stdin.write(ENTER);
    await tui.settle();
    secondResolve({
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.95,
      latencyMs: 200,
      eligibleRosterKey: rosterKey,
    });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // 3. Late response after agent stops (roster change) is discarded
    await typeText(tui, "Check why staging queue stalled overnight");
    await waitMs(460);
    await tui.settle();
    expect(suggestMention).toHaveBeenCalledTimes(3);
    const thirdResolve = resolveDeferred!;
    backend.emit({
      type: "session.updated",
      session: { ...PEER, desiredState: "stopped", status: "stopped" },
    });
    await tui.settle();
    thirdResolve({
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.96,
      latencyMs: 180,
      eligibleRosterKey: rosterKey,
    });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // Bring peer back running for thread drawer test
    backend.emit({ type: "session.updated", session: PEER });
    await tui.settle();
    // Clear draft
    tui.stdin.write(ENTER);
    await tui.settle();

    // 4. Late response after switching destination (opening a thread) is discarded
    await typeText(tui, "Check destination switch stale response drop");
    await waitMs(460);
    await tui.settle();
    expect(suggestMention).toHaveBeenCalledTimes(4);
    const fourthResolve = resolveDeferred!;
    // Exit composer to main list and open thread th-1 before fourthResolve resolves
    tui.stdin.write(ESC);
    await tui.settle();
    tui.stdin.write("\x1b[B");
    await tui.settle();
    tui.stdin.write(ENTER);
    await tui.settle();
    fourthResolve({
      kind: "peer",
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.96,
      latencyMs: 150,
      eligibleRosterKey: rosterKey,
    });
    await tui.settle();
    expect(tui.lastFrame()).not.toContain("tab add @trane");
    expect(tui.lastFrame()).not.toContain("tab @trane");

    await tui.unmount();

    // 5. Open side-panel thread drawer on team thread (80-col narrow side panel -> compact `tab @trane`)
    const snapshotThread = makeSnapshot();
    const fastSuggest = vi.fn(async (_p: SuggestMentionParams) => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.94,
      latencyMs: 100,
      eligibleRosterKey: computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id),
    }));

    // Side-panel drawer with only the regular thread `th-1` (at 100 cols side-panel innerW < 52 -> compact `tab @trane`!)
    const backendThread = makeBackend(snapshotThread, {
      listBoardThreads: async () => [THREAD_SUMMARY],
      suggestMention: fastSuggest,
    });
    const tuiThread = await renderTui(
      <WorkspaceApp initialSnapshot={snapshotThread} backend={backendThread} />,
      { columns: 100, rows: 30 },
    );
    await tuiThread.settle();

    // Exit composer to TeamPage thread list and open `th-1`
    tuiThread.stdin.write(ESC);
    await tuiThread.settle();
    tuiThread.stdin.write(ENTER);
    await tuiThread.settle();

    // Opening a thread focuses panel-composer automatically; type >15 chars -> wait 460ms -> Tab + Enter
    await typeText(tuiThread, "Can you verify the staging latency fix?");
    await waitMs(460);
    await tuiThread.settle();
    expect(fastSuggest).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: TEAM.id,
        threadId: THREAD_ROOT.id,
      }),
    );
    expect(tuiThread.lastFrame()).toMatch(/tab (?:add )?@trane/);

    tuiThread.stdin.write(TAB);
    await tuiThread.settle();
    tuiThread.stdin.write(ENTER);
    await tuiThread.settle();
    expect(backendThread.replyBoardThread).toHaveBeenCalledWith(
      THREAD_ROOT.id,
      "@trane Can you verify the staging latency fix?",
    );
    await tuiThread.unmount();

    // 6. Decision thread exclusion: opening `th-dec` and typing NEVER calls suggestMention
    const decisionSuggest = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.99,
      latencyMs: 50,
      eligibleRosterKey: rosterKey,
    }));
    const backendDec = makeBackend(makeSnapshot(), {
      listBoardThreads: async () => [DECISION_SUMMARY],
      suggestMention: decisionSuggest,
    });
    const tuiDec = await renderTui(
      <WorkspaceApp initialSnapshot={makeSnapshot()} backend={backendDec} />,
      { columns: 100, rows: 30 },
    );
    await tuiDec.settle();
    tuiDec.stdin.write(ESC);
    await tuiDec.settle();
    tuiDec.stdin.write(ENTER);
    await tuiDec.settle();
    await typeText(tuiDec, "Yes please roll back release 2.4 immediately");
    await waitMs(460);
    await tuiDec.settle();
    expect(decisionSuggest).not.toHaveBeenCalled();
    expect(tuiDec.lastFrame()).not.toContain("tab add @trane");
    expect(tuiDec.lastFrame()).not.toContain("tab @trane");
    await tuiDec.unmount();

    // 7. Standalone / DM exclusion: NEVER calls suggestMention
    const dmSuggest = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.99,
      latencyMs: 50,
      eligibleRosterKey: rosterKey,
    }));
    const wsSolo = createEmptyWorkspaceState();
    wsSolo.lastConversationId = `standalone:${SOLO.id}`;
    const snapSolo = makeSnapshot({ workspace: wsSolo });
    const backendSolo = makeBackend(snapSolo, { suggestMention: dmSuggest });
    const tuiSolo = await renderTui(
      <WorkspaceApp initialSnapshot={snapSolo} backend={backendSolo} />,
      { columns: 100, rows: 30 },
    );
    await tuiSolo.settle();
    await typeText(tuiSolo, "Can you inspect the standalone build script?");
    await waitMs(460);
    await tuiSolo.settle();
    expect(dmSuggest).not.toHaveBeenCalled();
    await tuiSolo.unmount();
  });

  it("resize regression (140 cols -> 80x24): hides long-name hint on resize, Tab leaves draft unchanged, Esc exits normally, and never-painted hints emit 0 telemetry", async () => {
    const hq2Home = makeTempHome("hq2-ms-resize-");
    process.env.HQ2_HOME = hq2Home;
    const longPeer = makeAgent("s-long", "very-long-architecture-review-specialist-agent-callsign", {
      teamId: TEAM.id,
      boardProfile: "hq2-core-very-long-architecture-review-specialist",
      createdAt: "2026-12-06T10:00:02Z",
    });
    const rosterKey = computeEligibleMentionRosterKey([LEAD, longPeer], LEAD.id);
    const suggestMention = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: longPeer.name,
      insertText: `@${longPeer.name} `,
      confidence: 0.95,
      latencyMs: 115,
      eligibleRosterKey: rosterKey,
    }));

    // 1. Start at 140x30 where the long peer hint fits and is painted on screen
    const snapshot = makeSnapshot({ sessions: [LEAD, longPeer] });
    const backend = makeBackend(snapshot, { suggestMention });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backend} />,
      { columns: 140, rows: 30 },
    );
    await tui.settle();

    await typeText(tui, "Please review the distributed lock design today");
    await waitMs(460);
    await tui.settle();
    expect(tui.lastFrame()).toContain(`tab add @${longPeer.name}`);

    // Resize to 80x24 -> hint no longer fits and disappears from the painted header
    await tui.resize(80, 24);
    expect(tui.lastFrame()).not.toContain(`tab add @${longPeer.name}`);
    expect(tui.lastFrame()).not.toContain(`tab @${longPeer.name}`);

    // Press Tab -> MUST leave draft completely unchanged (no phantom @mention inserted!)
    tui.stdin.write(TAB);
    await tui.settle();
    expect(tui.lastFrame()).not.toContain(`@${longPeer.name}`);

    // Press Esc -> MUST exit composer normally (not consumed by hidden hint!)
    tui.stdin.write(ESC);
    await tui.settle();
    // Re-enter composer ('i') and press Enter -> original draft sends untouched!
    tui.stdin.write("i");
    await tui.settle();
    tui.stdin.write(ENTER);
    await tui.settle();
    expect(backend.postBoardMessage).toHaveBeenCalledTimes(1);
    expect(backend.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Please review the distributed lock design today",
    );

    const eventsAfterResize = readAnalyticsEvents(hq2Home);
    expect(eventsAfterResize.filter((e) => e.type === "mention_hint_shown")).toHaveLength(1);
    expect(eventsAfterResize.filter((e) => e.type === "mention_hint_accepted")).toHaveLength(0);
    expect(eventsAfterResize.filter((e) => e.type === "mention_hint_dismissed")).toHaveLength(0);
    await tui.unmount();

    // 2. Start directly at 80x24 with long peer name: hint is NEVER painted -> 0 shown/ignored/overridden telemetry!
    const hq2HomeNever = makeTempHome("hq2-ms-never-painted-");
    process.env.HQ2_HOME = hq2HomeNever;
    const backendNever = makeBackend(snapshot, { suggestMention });
    const tuiNever = await renderTui(
      <WorkspaceApp initialSnapshot={snapshot} backend={backendNever} />,
      { columns: 80, rows: 24 },
    );
    await tuiNever.settle();
    await typeText(tuiNever, "Please review the distributed lock design today");
    await waitMs(460);
    await tuiNever.settle();
    expect(tuiNever.lastFrame()).not.toContain(`tab add @${longPeer.name}`);
    tuiNever.stdin.write(TAB);
    await tuiNever.settle();
    tuiNever.stdin.write(ENTER);
    await tuiNever.settle();
    expect(backendNever.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Please review the distributed lock design today",
    );
    expect(
      readAnalyticsEvents(hq2HomeNever).filter((e) => e.type.startsWith("mention_hint_")),
    ).toHaveLength(0);
    await tuiNever.unmount();
  });

  it("requires explicit mentionSuggestionsHasKey === true (0 calls when undefined) and clears hint + emits 0 send telemetry when key is removed", async () => {
    // 1. Older snapshot with mentionSuggestionsHasKey undefined -> 0 RPC calls!
    const hq2HomeUndef = makeTempHome("hq2-ms-undef-key-");
    process.env.HQ2_HOME = hq2HomeUndef;
    const suggestUndef = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.96,
      latencyMs: 90,
      eligibleRosterKey: computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id),
    }));
    const snapUndef = makeSnapshot({ mentionSuggestionsHasKey: undefined });
    const backendUndef = makeBackend(snapUndef, { suggestMention: suggestUndef });
    const tuiUndef = await renderTui(
      <WorkspaceApp initialSnapshot={snapUndef} backend={backendUndef} />,
      { columns: 100, rows: 30 },
    );
    await tuiUndef.settle();
    await typeText(tuiUndef, "Can you inspect the deployment checklist today?");
    await waitMs(460);
    await tuiUndef.settle();
    expect(suggestUndef).not.toHaveBeenCalled();
    expect(tuiUndef.lastFrame()).not.toContain("tab add @trane");
    await tuiUndef.unmount();

    // 2. Key removed after a visible hint -> clears hint immediately & Enter emits 0 additional telemetry events!
    const hq2HomeRemoved = makeTempHome("hq2-ms-key-removed-");
    process.env.HQ2_HOME = hq2HomeRemoved;
    const rosterKey = computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id);
    const suggestLive = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.95,
      latencyMs: 100,
      eligibleRosterKey: rosterKey,
    }));
    const snapLive = makeSnapshot({ mentionSuggestionsHasKey: true, mentionSuggestionsEnabled: true });
    const backendLive = makeBackend(snapLive, { suggestMention: suggestLive });
    const tuiLive = await renderTui(
      <WorkspaceApp initialSnapshot={snapLive} backend={backendLive} />,
      { columns: 100, rows: 30 },
    );
    await tuiLive.settle();

    await typeText(tuiLive, "Can you inspect the deployment checklist today?");
    await waitMs(460);
    await tuiLive.settle();
    expect(tuiLive.lastFrame()).toContain("tab add @trane");
    const countBeforeRemoval = readAnalyticsEvents(hq2HomeRemoved).filter((e) =>
      e.type.startsWith("mention_hint_"),
    ).length;
    expect(countBeforeRemoval).toBe(1); // mention_hint_shown

    // Daemon snapshot flips mentionSuggestionsHasKey -> false
    backendLive.emit({
      type: "snapshot",
      snapshot: { ...snapLive, mentionSuggestionsHasKey: false },
    });
    await tuiLive.settle();
    expect(tuiLive.lastFrame()).not.toContain("tab add @trane");

    // Pressing Enter sends original draft and emits 0 additional mention_hint_* events (no ignored/overridden!)
    tuiLive.stdin.write(ENTER);
    await tuiLive.settle();
    expect(backendLive.postBoardMessage).toHaveBeenLastCalledWith(
      TEAM.boardChannel,
      "Can you inspect the deployment checklist today?",
    );
    const eventsAfterSend = readAnalyticsEvents(hq2HomeRemoved).filter((e) =>
      e.type.startsWith("mention_hint_"),
    );
    expect(eventsAfterSend).toHaveLength(1);
    expect(eventsAfterSend[0]?.type).toBe("mention_hint_shown");
    await tuiLive.unmount();
  });

  it("enables mention hints live when snapshot flips mentionSuggestionsHasKey from false to true (e.g. after daemon.provideEnv handoff)", async () => {
    const hq2Home = makeTempHome("hq2-ms-live-flip-");
    process.env.HQ2_HOME = hq2Home;
    const rosterKey = computeEligibleMentionRosterKey([LEAD, PEER], LEAD.id);
    const suggestLive = vi.fn(async () => ({
      kind: "peer" as const,
      targetName: "trane",
      insertText: "@trane ",
      confidence: 0.96,
      latencyMs: 95,
      eligibleRosterKey: rosterKey,
    }));
    const snapInitial = makeSnapshot({
      mentionSuggestionsEnabled: true,
      mentionSuggestionsHasKey: false,
    });
    const backend = makeBackend(snapInitial, { suggestMention: suggestLive });
    const tui = await renderTui(
      <WorkspaceApp initialSnapshot={snapInitial} backend={backend} />,
      { columns: 100, rows: 30 },
    );
    await tui.settle();

    // While daemon lacks a key, typing produces 0 suggestMention calls
    await typeText(tui, "Can you inspect the checkout retry logic");
    await waitMs(460);
    await tui.settle();
    expect(suggestLive).not.toHaveBeenCalled();
    expect(tui.lastFrame()).not.toContain("tab add @trane");

    // Daemon receives key via daemon.provideEnv and broadcasts updated snapshot with hasKey: true
    backend.emit({
      type: "snapshot",
      snapshot: { ...snapInitial, mentionSuggestionsHasKey: true },
    });
    await tui.settle();

    // Continue typing -> hint appears live
    await typeText(tui, " today?");
    await waitMs(460);
    await tui.settle();
    expect(suggestLive).toHaveBeenCalledTimes(1);
    expect(tui.lastFrame()).toContain("tab add @trane");
    await tui.unmount();
  });
});
