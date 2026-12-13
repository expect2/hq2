import { homedir } from "node:os";
import { isExternalSyncActor, PERSISTENT_ACP_HARNESSES } from "../../shared/protocol.js";
import type {
  AgentSession,
  AssistantCodeEditRequest,
  AssistantBugReportRequest,
  BoardMessage,
  BoardThreadSummary,
  DaemonSnapshot,
  LocalSlackAssignmentSummary,
  PendingInteraction,
  PendingNotificationAuthRequest,
  PendingWorkCleanupRequest,
  SessionTranscriptSnapshot,
  Team,
} from "../../shared/protocol.js";
import type { ArtifactSummary } from "../../shared/artifacts.js";
import {
  collectDisconnectedHosts,
  createEmptyWorkspaceState,
  groupConversationId,
  isSessionBusyOrHeld,
  resolveConversationPointPerson,
  resolveGroupMemberSessions,
  resolveHumanMessageRecipients,
  standaloneConversationId,
  teamConversationId,
  type GroupChat,
  type WorkspaceState,
} from "../../shared/workspace.js";
import { normalizeChannel } from "../../daemon/board-router.js";
import {
  boardMe,
  classifyPost,
  isNewCountExact,
  isWrittenByMe,
  newCountForThread,
  textNamesMe,
  type ReadState,
} from "./nav-model.js";

export type WorkspaceNavTarget =
  | { kind: "activity" }
  | { kind: "assistant" }
  | { kind: "team"; teamId: string }
  | { kind: "group"; groupId: string }
  | { kind: "standalone"; sessionId: string }
  | { kind: "session"; sessionId: string; returnTo: WorkspaceNavTarget };

export type SidePanelState =
  | null
  | { kind: "thread"; threadId: string }
  | { kind: "agents" }
  | { kind: "artifacts" }
  | { kind: "pages" };

export type FocusRegion = "sidebar" | "main" | "panel" | "composer" | "panel-composer";

export interface DraftEntry {
  text: string;
  scrollOffset: number;
}

export interface ResponsiveLayout {
  tooSmall: boolean;
  showSidebar: boolean;
  sidebarWidth: number;
  showMain: boolean;
  mainWidth: number;
  showPanel: boolean;
  panelWidth: number;
  narrowMode: boolean;
}

/**
 * Responsive widths:
 * - < 80x24: a resize notice (drafts and selection are kept).
 * - 120+: the list (28 columns, 30 from 160) and one thing on the right. An open thread is that one thing: it takes
 *   the whole right side. Only the agents and artifacts drawers sit beside the conversation (46–58 columns; between
 *   120 and 159 the list folds while such a drawer is open).
 * - 80–119: one column: the list (when called up), or the open thread or drawer, or the page.
 */
/** The list shows a name and a state in words on each row ("#formal-verification  12 new"), so it needs room. */
export const SIDEBAR_WIDTH_WIDE = 30;
export const SIDEBAR_WIDTH_MEDIUM = 28;

export function computeResponsiveLayout(
  columns: number,
  rows: number,
  hasPanel: boolean,
  sidebarRevealed: boolean,
  panelKind?: "thread" | "agents" | "artifacts" | "pages",
  zoomedPane?: "main" | "panel" | null,
  splitThreadWithMain = false,
): ResponsiveLayout {
  if (columns < 80 || rows < 24) {
    return {
      tooSmall: true,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: false,
      mainWidth: 0,
      showPanel: false,
      panelWidth: 0,
      narrowMode: true,
    };
  }

  // `o` zoom in READER mode: give the active reading pane the full terminal width (767)
  if (zoomedPane === "panel" && hasPanel) {
    return {
      tooSmall: false,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: false,
      mainWidth: 0,
      showPanel: true,
      panelWidth: columns,
      narrowMode: false,
    };
  }
  if (zoomedPane === "main") {
    return {
      tooSmall: false,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: true,
      mainWidth: columns,
      showPanel: false,
      panelWidth: 0,
      narrowMode: false,
    };
  }

  // A thread is the one thing being read: it takes the whole right side, next to the list. Only the agents and
  // artifacts drawers — or a helper's companion thread paired with its live session — sit beside the main pane.
  if (columns >= 120 && hasPanel && panelKind === "thread" && !splitThreadWithMain) {
    const sidebarWidth = columns >= 160 ? SIDEBAR_WIDTH_WIDE : SIDEBAR_WIDTH_MEDIUM;
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth,
      showMain: false,
      mainWidth: 0,
      showPanel: true,
      panelWidth: columns - sidebarWidth - 1,
      narrowMode: false,
    };
  }

  if (columns >= 160) {
    const sidebarWidth = SIDEBAR_WIDTH_WIDE;
    if (hasPanel) {
      const remaining = columns - sidebarWidth - 2;
      const panelWidth =
        panelKind === "thread"
          ? Math.max(54, Math.floor(remaining * 0.5))
          : Math.min(54, Math.max(46, Math.floor(columns * 0.31)));
      const mainWidth = Math.max(40, remaining - panelWidth);
      return {
        tooSmall: false,
        showSidebar: true,
        sidebarWidth,
        showMain: true,
        mainWidth,
        showPanel: true,
        panelWidth,
        narrowMode: false,
      };
    }
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth,
      showMain: true,
      mainWidth: columns - sidebarWidth - 1,
      showPanel: false,
      panelWidth: 0,
      narrowMode: false,
    };
  }

  if (columns >= 120) {
    if (hasPanel && !sidebarRevealed) {
      const panelWidth =
        panelKind === "thread"
          ? Math.max(48, Math.floor((columns - 1) * 0.5))
          : Math.min(58, Math.max(48, Math.floor(columns * 0.47)));
      const mainWidth = Math.max(44, columns - panelWidth - 1);
      return {
        tooSmall: false,
        showSidebar: false,
        sidebarWidth: 0,
        showMain: true,
        mainWidth,
        showPanel: true,
        panelWidth,
        narrowMode: false,
      };
    }
    const sidebarWidth = SIDEBAR_WIDTH_MEDIUM;
    if (hasPanel && sidebarRevealed) {
      // User tabbed to reveal the folded sidebar at 120: show Sidebar + Main (panel temporarily tucked)
      return {
        tooSmall: false,
        showSidebar: true,
        sidebarWidth,
        showMain: true,
        mainWidth: columns - sidebarWidth - 1,
        showPanel: false,
        panelWidth: 0,
        narrowMode: false,
      };
    }
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth,
      showMain: true,
      mainWidth: columns - sidebarWidth - 1,
      showPanel: false,
      panelWidth: 0,
      narrowMode: false,
    };
  }

  // 80–119 columns: 1 column drill-down
  if (sidebarRevealed) {
    return {
      tooSmall: false,
      showSidebar: true,
      sidebarWidth: columns,
      showMain: false,
      mainWidth: 0,
      showPanel: false,
      panelWidth: 0,
      narrowMode: true,
    };
  }
  if (hasPanel) {
    return {
      tooSmall: false,
      showSidebar: false,
      sidebarWidth: 0,
      showMain: false,
      mainWidth: 0,
      showPanel: true,
      panelWidth: columns,
      narrowMode: true,
    };
  }
  return {
    tooSmall: false,
    showSidebar: false,
    sidebarWidth: 0,
    showMain: true,
    mainWidth: columns,
    showPanel: false,
    panelWidth: 0,
    narrowMode: true,
  };
}

export function navTargetToConversationId(target: WorkspaceNavTarget): string | undefined {
  switch (target.kind) {
    case "team":
      return teamConversationId(target.teamId);
    case "group":
      return groupConversationId(target.groupId);
    case "standalone":
      return standaloneConversationId(target.sessionId);
    case "assistant":
      return "assistant";
    case "activity":
      return "activity";
    case "session":
      return navTargetToConversationId(target.returnTo);
  }
}

export function parseConversationIdToNavTarget(
  convId: string | undefined,
  snapshot: DaemonSnapshot,
  workspace: WorkspaceState,
): WorkspaceNavTarget | null {
  if (!convId) return null;
  if (convId === "activity") return { kind: "activity" };
  if (convId === "assistant") return { kind: "assistant" };
  if (convId.startsWith("team:")) {
    const id = convId.slice(5);
    if (snapshot.teams.some((t) => t.id === id)) return { kind: "team", teamId: id };
  }
  if (convId.startsWith("group:")) {
    const id = convId.slice(6);
    if (workspace.groups.some((g) => g.id === id)) return { kind: "group", groupId: id };
  }
  if (convId.startsWith("standalone:")) {
    const id = convId.slice(11);
    if (snapshot.sessions.some((s) => s.id === id && !s.teamId && s.kind !== "assistant" && s.kind !== "work")) {
      return { kind: "standalone", sessionId: id };
    }
  }
  return null;
}

/**
 * Spec §3.1 First screen:
 * Last accessible conversation -> else Activity if requests await -> else first team -> else first standalone -> else assistant/empty.
 */
export function resolveInitialNavTarget(
  snapshot: DaemonSnapshot,
  workspace: WorkspaceState,
  awaitingCount: number,
): WorkspaceNavTarget {
  const restored = parseConversationIdToNavTarget(workspace.lastConversationId, snapshot, workspace);
  if (restored) return restored;
  if (awaitingCount > 0) return { kind: "activity" };
  if (snapshot.teams.length > 0) return { kind: "team", teamId: snapshot.teams[0]!.id };
  const firstSolo = snapshot.sessions.find((s) => !s.teamId && s.kind !== "assistant" && s.kind !== "work");
  if (firstSolo) return { kind: "standalone", sessionId: firstSolo.id };
  return { kind: "assistant" };
}

/** The daemon puts its own assistant outside the ordinary agent roster. */
export function sessionsWithAssistant(sessions: AgentSession[], assistant?: AgentSession): AgentSession[] {
  return assistant ? [...sessions.filter((s) => s.id !== assistant.id), assistant] : sessions;
}

export function liveRequestList(session: AgentSession, transcript?: SessionTranscriptSnapshot): PendingInteraction[] {
  if (session.pendingInteractions?.length) return session.pendingInteractions;
  if (session.pendingInteraction) return [session.pendingInteraction];
  // Older daemons and some incremental updates supply structured requests only via the transcript.
  // A cached protocol transcript cannot describe an interactive terminal or a session that resumed.
  if (session.kind === "assistant" || session.status !== "waiting_for_input" || session.runtimeMode === "interactive") return [];
  return transcript?.pendingInteractions ?? (transcript?.pendingInteraction ? [transcript.pendingInteraction] : []);
}

/**
 * True when a protocol session runs persistent ACP. The daemon's transcript says so for any harness
 * (including ACP plugins); before one is loaded, the built-in ACP harnesses (agy, grok) qualify.
 */
export function usesPersistentAcp(session: AgentSession, transcript?: SessionTranscriptSnapshot): boolean {
  if (session.runtimeMode !== "protocol") return false;
  return transcript?.persistentAcp ?? PERSISTENT_ACP_HARNESSES.has(session.harness);
}

/**
 * Working sessions can always be interrupted. A protocol session waiting only on approval requests
 * can be too on persistent ACP, where Interrupt withdraws requests that outlive a turn.
 */
export function canInterruptSession(session: AgentSession, transcript?: SessionTranscriptSnapshot): boolean {
  if (session.status === "working") return true;
  if (liveRequestList(session, transcript).length === 0) return false;
  return usesPersistentAcp(session, transcript);
}

function hasNativePrompt(snapshot: DaemonSnapshot, session: AgentSession): boolean {
  if (session.runtimeMode !== "interactive" || session.status !== "waiting_for_input") return false;
  if (session.kind === "work" || session.desiredState !== "running") return false;
  if (session.pendingInteraction || session.pendingInteractions?.length) return false;
  if (snapshot.pendingNotificationAuthRequests?.some((req) => req.sessionId === session.id)) return false;
  const assistant = snapshot.assistant;
  return !(session.kind === "assistant" && (assistant?.pendingCodeEditRequest || assistant?.pendingBugReportRequest));
}

export type ActivityItemKind =
  | "native_prompt"
  | "permission"
  | "question"
  | "decision"
  | "assistant_request"
  | "notify_auth"
  | "work_cleanup"
  | "session_error"
  | "interrupted_turn"
  | "undelivered_message"
  | "pending_upgrade"
  | "chatter_hold"
  | "review"
  | "mention"
  /** A thread with unread replies that are for the human. */
  | "new_replies"
  /** Operator-local privacy-safe private Slack assignment link (zero private text). */
  | "slack_assignment";

export type AssistantConsentRequest =
  | { kind: "assistant-code-edit"; request: AssistantCodeEditRequest }
  | { kind: "assistant-bug-report"; request: AssistantBugReportRequest };

export interface ActivityItem {
  id: string;
  group: "awaiting" | "for_you";
  kind: ActivityItemKind;
  title: string;
  detail: string;
  /** For a request: the command or question itself, in full. */
  requestText?: string;
  /** For a thread with new replies: how many the human has not read. */
  newCount?: number;
  /** False when `newCount` only knows that something was added (see `isNewCountExact`). */
  newExact?: boolean;
  /** For a thread with new replies: how many of the unread ones are for the human (see `repliesForMe`). */
  forMeCount?: number;
  authorLabel: string;
  placeLabel: string;
  createdAt: string;
  unread: boolean;
  /** Target to jump to when selected. */
  target: WorkspaceNavTarget;
  threadId?: string;
  sourceMessageId?: string;
  sessionId?: string;
  interaction?: PendingInteraction;
  notificationAuth?: PendingNotificationAuthRequest;
  assistantConsent?: AssistantConsentRequest;
  workCleanupRequest?: PendingWorkCleanupRequest;
  artifactRef?: string;
  /** Clickable external deep link (e.g. local Slack private assignment). */
  externalUrl?: string;
  /** Privacy-safe Slack assignment metadata for operator-local Activity rows. */
  slackAssignment?: LocalSlackAssignmentSummary;
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+?)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+?)_(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/`([^`\n]+?)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Returns true when a built (non-"dev") TUI client's build ID disagrees with the running daemon's
 * build ID. Compares equality only (never parses or orders timestamps); a missing/empty
 * `daemonBuildId` counts as unknown and therefore mismatched.
 */
export function isDaemonBuildMismatch(
  clientBuildId: string,
  daemonBuildId?: string | null,
): boolean {
  const client = clientBuildId.trim();
  if (!client || client === "dev") return false;
  const daemon = typeof daemonBuildId === "string" ? daemonBuildId.trim() : "";
  if (!daemon) return true;
  return daemon !== client;
}

function formatShortBuildId(buildId?: string | null): string {
  const trimmed = typeof buildId === "string" ? buildId.trim() : "";
  if (!trimmed) return "unknown";
  if (trimmed.length <= 12) return trimmed;
  const firstSegment = trimmed.split("-")[0] ?? "";
  if (firstSegment.length >= 7 && firstSegment.length <= 12) {
    return trimmed.includes("-dirty") ? `${firstSegment}-dirty` : firstSegment;
  }
  return trimmed.slice(0, 12);
}

/**
 * Formats the top mismatch banner when the TUI client build differs from the running daemon build.
 * Action-first so it stays fully visible at 120 columns; neutral wording (never orders build
 * timestamps, never instructs `kill <pid>`, and never uses bracketed key hints).
 */
export function formatDaemonBuildMismatchBanner(params: {
  daemonPid: number;
  daemonBuildId?: string;
  clientBuildId: string;
  previewMode?: boolean;
}): string {
  const { daemonBuildId, clientBuildId, previewMode } = params;
  const daemonShort = formatShortBuildId(daemonBuildId);
  const clientShort = formatShortBuildId(clientBuildId);
  const label = previewMode ? "preview builds differ" : "builds differ";
  return `▲ Run \`hq2 restart\` when idle (${label}: daemon ${daemonShort}, TUI ${clientShort})`;
}

export function formatHumanStatus(status: string | undefined): string {
  switch (status) {
    case "needs_permission":
      return "awaiting permission";
    case "waiting_for_input":
      return "awaiting input";
    case "quota_limited":
      return "quota limited";
    case "working":
      return "working";
    case "starting":
      return "starting";
    case "idle":
      return "idle";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
    case "completed":
      return "idle";
    default:
      return status ? status.replace(/_/g, " ") : "idle";
  }
}

export function resolveDisplayAuthorName(
  rawLabel: string | undefined,
  sessions: readonly AgentSession[],
): string {
  if (!rawLabel) return "you";
  const cleaned = rawLabel.trim().replace(/^@?(?:hq2\/)?/i, "");
  if (!cleaned) return "you";
  const lower = cleaned.toLowerCase();
  if (lower === "you" || lower === "human") return "you";
  if (lower === "hq2" || lower === "assistant") return "hq2";
  const match = sessions.find(
    (s) =>
      s.boardProfile?.toLowerCase() === lower ||
      s.name.toLowerCase() === lower ||
      s.id.toLowerCase() === lower,
  );
  return match?.name ?? cleaned;
}

/** Shown over a human's message when it is not the signed-in human's and carries no display name. */
export const UNKNOWN_HUMAN_LABEL = "someone";

/**
 * The name shown over a message in the new UI: the agent's name for an agent, "You" when the signed-in human wrote
 * it (`isWrittenByMe`, against the Board account id the sign-in reports), else the other person's display name,
 * or "someone" when it has none. A handle is never shown: the Board's is an opaque id.
 */
export function messageAuthorName(
  by: BoardMessage["by"],
  sessions: readonly AgentSession[],
  myAccountIds: readonly string[] = [],
): string {
  const external = isExternalSyncActor(by);
  if (by?.profile && !external) {
    const shown = resolveDisplayAuthorName(by.profile, sessions);
    return shown === "you" ? "You" : shown;
  }
  if (isWrittenByMe(by, myAccountIds)) return "You";
  if (external) {
    return by?.name?.trim() || by?.handle?.trim() || by?.actor?.trim() || "external";
  }
  const name = by?.name?.trim();
  const shown = name ? resolveDisplayAuthorName(name, sessions) : "";
  return shown && shown !== "you" ? shown : UNKNOWN_HUMAN_LABEL;
}

/**
 * True iff a message was written by an agent:
 * - `isWrittenByMe(by, myAccountIds)` -> `false` (signed-in human `You`).
 * - `isExternalSyncActor(by)` -> `false` (external synced person, even with hosted project-backed `by.profile`).
 * - `by?.profile` present -> `true` (agent profile).
 * - `!by?.profile && by?.handle` present -> `false` (human Board handle takes precedence over agent display names).
 * - `!by?.profile && !by?.handle` -> `true` only when an explicit `authorSession` is provided (e.g. local agent
 *   post without `by.profile`); unresolved/authorless or name-only messages return `false`.
 */
export function isAgentMessage(
  by: BoardMessage["by"],
  myAccountIds: readonly string[] = [],
  authorSession?: Pick<AgentSession, "id"> | null,
): boolean {
  if (isWrittenByMe(by, myAccountIds)) return false;
  if (isExternalSyncActor(by)) return false;
  if (by?.profile?.trim()) return true;
  if (by?.handle?.trim()) return false;
  return Boolean(authorSession);
}

/**
 * `messageAuthorName` for a thread summary's starter (`authorLabel`, `isHuman`). A human root's label is its handle
 * (the account id), else its display name, else "human" (`buildThreadSummaries`); "you" marks a first post written
 * in this client's own message box.
 */
export function threadStarterName(
  th: Pick<BoardThreadSummary, "authorLabel" | "authorBy" | "isHuman">,
  sessions: readonly AgentSession[],
  myAccountIds: readonly string[] = [],
): string {
  if (th.authorBy) {
    return messageAuthorName(th.authorBy, sessions, myAccountIds);
  }
  if (!th.isHuman) {
    const shown = resolveDisplayAuthorName(th.authorLabel, sessions);
    return shown === "you" ? "You" : shown;
  }
  const label = th.authorLabel?.trim() ?? "";
  if (label.toLowerCase() === "you") return "You";
  if (label && myAccountIds.some((id) => id === label)) return "You";
  // Not mine: a display name is shown, an opaque account id or a missing author is not.
  if (!label || label.toLowerCase() === "human" || /^[A-Za-z0-9]{20,}$/.test(label)) return UNKNOWN_HUMAN_LABEL;
  const shown = resolveDisplayAuthorName(label, sessions);
  return shown === "you" ? "You" : shown;
}

/** Resolves the display author of a thread summary's latest reply, or undefined if unavailable. */
export function latestReplyAuthorName(
  th: Pick<BoardThreadSummary, "latestAuthorLabel" | "latestAuthorBy">,
  sessions: readonly AgentSession[],
  myAccountIds: readonly string[] = [],
): string | undefined {
  if (th.latestAuthorBy) {
    return messageAuthorName(th.latestAuthorBy, sessions, myAccountIds);
  }
  const label = th.latestAuthorLabel?.trim();
  if (!label) return undefined;
  if (label.startsWith("@")) {
    const shown = resolveDisplayAuthorName(label, sessions);
    return shown === "you" ? "You" : shown;
  }
  const cleanLower = label.replace(/^hq2\//i, "").toLowerCase();
  const matched = sessions.find(
    (s) =>
      s.boardProfile?.toLowerCase() === cleanLower ||
      s.name.toLowerCase() === cleanLower ||
      s.id.toLowerCase() === cleanLower,
  );
  if (matched) return matched.name;
  return threadStarterName({ authorLabel: label, isHuman: true }, sessions, myAccountIds);
}

export function buildActivityItems(options: {
  snapshot: DaemonSnapshot;
  workspace?: WorkspaceState;
  threads: readonly BoardThreadSummary[];
  transcriptsBySession: ReadonlyMap<string, SessionTranscriptSnapshot>;
  /**
   * What the human has read. With it, "new for you" lists threads with unread replies that are for the human
   * (`repliesForMe`; counted in `forMeByThread`), plus unread review requests.
   * Without it, only review requests and literal mentions are listed.
   */
  readState?: ReadState;
  /** Handles that mean "the human" (the Board user). Defaults to the Board user of the snapshot. */
  humanHandles?: readonly string[];
  /**
   * For threads whose unread replies have been read: how many of them are for the human (`countRepliesForMe`).
   * A thread with replies that is missing here is not listed under NEW FOR YOU (never guessed).
   */
  forMeByThread?: ReadonlyMap<string, { forMe: number }>;
}): { awaiting: ActivityItem[]; forYou: ActivityItem[] } {
  const { snapshot, threads, transcriptsBySession, readState } = options;
  const ws = options.workspace ?? createEmptyWorkspaceState();
  const readSet = new Set(ws.activityReadIds);
  const settledSet = new Set(ws.settledDecisionIds ?? []);
  const removedChannels = new Set(ws.removedGroupChannels.map((c) => normalizeChannel(c)));
  const teamsById = new Map(snapshot.teams.map((t) => [t.id, t]));
  const teamsByChannel = new Map(
    snapshot.teams.map((t) => [normalizeChannel(t.boardChannel), t]),
  );
  const groupsByChannel = new Map(
    ws.groups.map((g) => [normalizeChannel(g.boardChannel), g]),
  );

  const awaiting: ActivityItem[] = [];
  const forYou: ActivityItem[] = [];

  const shortenHome = (p: string): string => {
    const home = process.env.HOME?.trim() || homedir();
    if (home && (p === home || p.startsWith(`${home}/`))) {
      return `~${p.slice(home.length)}`;
    }
    return p;
  };

  // 1. Live harness permission & question interactions across ALL sessions (including ephemeral works)
  //    Iterates every pending interaction keyed by ID so concurrent requests never overwrite each other.
  for (const session of sessionsWithAssistant(snapshot.sessions, snapshot.assistant?.session)) {
    const pendingList = liveRequestList(session, transcriptsBySession.get(session.id));
    if (pendingList.length === 0 && !hasNativePrompt(snapshot, session)) continue;

    const team = session.teamId ? teamsById.get(session.teamId) : undefined;
    const isWork = session.kind === "work" && Boolean(session.work);
    const isTeamWork = isWork && Boolean(team);
    const target: WorkspaceNavTarget =
      session.kind === "assistant"
        ? { kind: "assistant" }
        : isTeamWork && team
          ? { kind: "session", sessionId: session.id, returnTo: { kind: "team", teamId: team.id } }
          : team
            ? { kind: "team", teamId: team.id }
            : isWork && session.work?.ownerSessionId
              ? { kind: "standalone", sessionId: session.work.ownerSessionId }
              : { kind: "standalone", sessionId: session.id };
    const authorLabel =
      isTeamWork && session.work && team
        ? `#${team.name} · helper "${session.work.title}"`
        : isWork && session.work
          ? `${session.work.ownerName}'s helper "${session.work.title}"`
          : session.name;
    const placeLabel =
      isWork && session.work
        ? shortenHome(session.work.worktreePath)
        : team
          ? `#${team.name}`
          : session.kind === "assistant"
            ? "hq2"
            : session.name;

    if (pendingList.length === 0) {
      awaiting.push({
        id: `native-prompt:${session.id}`,
        group: "awaiting",
        kind: "native_prompt",
        title: "Waiting for input in the agent's terminal",
        detail: session.statusDetail ?? "",
        authorLabel,
        placeLabel,
        createdAt: session.lastActivityAt,
        unread: true,
        target,
        sessionId: session.id,
      });
    }

    for (const pending of pendingList) {
      awaiting.push({
        id: `interaction:${session.id}:${pending.id}`,
        group: "awaiting",
        kind: pending.kind === "question" ? "question" : "permission",
        title: pending.title,
        detail: pending.detail ?? pending.toolName ?? "",
        requestText:
          (pending.kind === "question" ? pending.questions?.[0]?.question : undefined) ||
          pending.detail ||
          pending.title,
        authorLabel,
        placeLabel,
        createdAt: pending.requestedAt,
        unread: true,
        target,
        sessionId: session.id,
        interaction: pending,
      });
    }
  }

  // 1b. Pending dirty/unmerged ephemeral worktree cleanup decisions
  for (const req of snapshot.pendingWorkCleanups ?? []) {
    const team = req.teamId ? teamsById.get(req.teamId) : undefined;
    const shortPath = shortenHome(req.worktreePath);
    awaiting.push({
      id:
        req.host && req.host !== "local"
          ? `work-cleanup:${req.host}:${req.id}`
          : `work-cleanup:${req.id}`,
      group: "awaiting",
      kind: "work_cleanup",
      title: `Worktree cleanup: ${req.workId}`,
      detail: `${shortPath} · ${req.reason}`,
      requestText: `Worktree kept at ${shortPath} (${req.reason}). Keep folder or remove anyway?`,
      authorLabel: team
        ? `#${team.name} · helper "${req.workTitle}"`
        : `${req.ownerName}'s helper "${req.workTitle}"`,
      placeLabel: shortPath,
      createdAt: req.requestedAt,
      unread: true,
      target: team
        ? { kind: "session", sessionId: req.workSessionId, returnTo: { kind: "team", teamId: team.id } }
        : { kind: "standalone", sessionId: req.ownerSessionId },
      sessionId: req.workSessionId,
      workCleanupRequest: req,
    });
  }

  // 2. Assistant code-edit / bug-report requests
  const asst = snapshot.assistant;
  if (asst?.pendingCodeEditRequest) {
    const req = asst.pendingCodeEditRequest;
    awaiting.push({
      id: `asst-edit:${req.id}`,
      assistantConsent: { kind: "assistant-code-edit", request: req },
      group: "awaiting",
      kind: "assistant_request",
      title: "Code edit request",
      detail: req.reason,
      requestText: req.reason,
      authorLabel: "hq2",
      placeLabel: "hq2",
      createdAt: req.requestedAt,
      unread: true,
      target: { kind: "assistant" },
    });
  }
  if (asst?.pendingBugReportRequest) {
    const req = asst.pendingBugReportRequest;
    awaiting.push({
      id: `asst-bug:${req.id}`,
      assistantConsent: { kind: "assistant-bug-report", request: req },
      group: "awaiting",
      kind: "assistant_request",
      title: `Bug report: ${req.title}`,
      detail: req.repo,
      requestText: `${req.title} (${req.repo})`,
      authorLabel: "hq2",
      placeLabel: "hq2",
      createdAt: req.requestedAt,
      unread: true,
      target: { kind: "assistant" },
    });
  }

  // 3. Pending notification authorization requests
  for (const req of snapshot.pendingNotificationAuthRequests ?? []) {
    const session = snapshot.sessions.find((s) => s.id === req.sessionId);
    const team = session?.teamId ? teamsById.get(session.teamId) : undefined;
    awaiting.push({
      id: `notify-auth:${req.id}`,
      group: "awaiting",
      kind: "notify_auth",
      notificationAuth: req,
      title: "Notification permission",
      detail: req.message,
      requestText: req.message,
      authorLabel: req.agentName,
      placeLabel: team ? `#${team.name}` : req.agentLabel,
      createdAt: req.requestedAt,
      unread: true,
      target: team
        ? { kind: "team", teamId: team.id }
        : { kind: "standalone", sessionId: req.sessionId },
      sessionId: req.sessionId,
    });
  }

  // 3b. Actionable session start / missing-CLI / crashed error items (N2, R3)
  for (const session of sessionsWithAssistant(snapshot.sessions, snapshot.assistant?.session)) {
    if (session.status !== "error" && session.status !== "crashed") continue;
    const isCrashed = session.status === "crashed";
    const team = session.teamId ? teamsById.get(session.teamId) : undefined;
    const target: WorkspaceNavTarget =
      session.kind === "assistant"
        ? { kind: "assistant" }
        : team
          ? { kind: "team", teamId: team.id }
          : { kind: "standalone", sessionId: session.id };
    const placeLabel = team ? `#${team.name}` : session.kind === "assistant" ? "hq2" : session.name;
    const detail =
      session.statusDetail?.trim() ||
      (isCrashed
        ? `${session.name} stopped unexpectedly — run \`hq2 start ${session.name}\` to resume.`
        : `${session.harness} isn’t installed — install the CLI and start ${session.name} again.`);
    awaiting.push({
      id: `session-error:${session.id}`,
      group: "awaiting",
      kind: "session_error",
      title: isCrashed
        ? `${session.name} crashed (${session.harness})`
        : `${session.name} failed to start (${session.harness})`,
      detail,
      requestText: detail,
      authorLabel: session.name,
      placeLabel,
      createdAt: session.lastActivityAt,
      unread: true,
      target,
      sessionId: session.id,
    });
  }

  // 3b-ii. Interrupted mid-turn crash recovery items (R3)
  for (const rec of snapshot.interruptedTurns ?? []) {
    if (rec.resolvedAt) continue;
    const convId = rec.conversationId;
    const team = convId.startsWith("team:")
      ? teamsById.get(convId.slice("team:".length))
      : undefined;
    const group = convId.startsWith("group:")
      ? ws.groups.find((g) => g.id === convId.slice("group:".length))
      : undefined;
    const target: WorkspaceNavTarget = team
      ? { kind: "team", teamId: team.id }
      : group
        ? { kind: "group", groupId: group.id }
        : convId.startsWith("standalone:")
          ? { kind: "standalone", sessionId: convId.slice("standalone:".length) }
          : { kind: "standalone", sessionId: rec.originalSessionId };
    const isDirectTurn = rec.kind === "direct";
    const placeLabel = team
      ? `#${team.name}`
      : group
        ? `#${group.name}`
        : isDirectTurn
          ? "direct"
          : rec.channel;
    // Batch H N1b: turns cut short by hq2d itself (restart / crash / power loss) and inspect-only
    // turns (direct operator sends, remote turns with unknown outcome) say so plainly; hq2 never
    // re-runs them automatically.
    const title = isDirectTurn
      ? `${rec.originalSessionName}'s direct turn was interrupted${rec.daemonInterrupted ? " by an hq2d restart" : ""} — inspect its work; hq2 did not re-run it`
      : rec.recoveryUncertain
        ? `${rec.originalSessionName} ${rec.daemonInterrupted ? "was interrupted by an hq2d restart" : "crashed"} mid-turn — recovery handoff unconfirmed; inspect work and reply`
        : rec.manualInspectOnly
          ? `${rec.originalSessionName}'s turn${rec.remoteHost ? ` on ${rec.remoteHost}` : ""} has an unknown outcome — inspect the thread before re-sending`
          : rec.daemonInterrupted
            ? `${rec.originalSessionName} was interrupted by an hq2d restart mid-turn — resume the agent to inspect work and continue`
            : `${rec.originalSessionName} crashed mid-turn — resume an agent to inspect work and continue`;
    awaiting.push({
      id: `interrupted-turn:${rec.id}`,
      group: "awaiting",
      kind: "interrupted_turn",
      title,
      detail: rec.summary,
      requestText: rec.summary ? `${title} (${rec.summary})` : title,
      authorLabel: rec.originalSessionName,
      placeLabel,
      createdAt: rec.crashedAt,
      unread: true,
      target,
      ...(isDirectTurn || !rec.threadId ? {} : { threadId: rec.threadId }),
      sourceMessageId: rec.sourceMessageId,
      sessionId: rec.originalSessionId,
    });
  }

  // 3c. Undelivered role-addressed messages when no agent is available in a conversation (N3b)
  for (const held of snapshot.heldRoleMessages ?? []) {
    const convId = held.conversationId;
    const team = convId.startsWith("team:")
      ? teamsById.get(convId.slice("team:".length))
      : undefined;
    const group = convId.startsWith("group:")
      ? ws.groups.find((g) => g.id === convId.slice("group:".length))
      : undefined;
    const target: WorkspaceNavTarget = team
      ? { kind: "team", teamId: team.id }
      : group
        ? { kind: "group", groupId: group.id }
        : { kind: "assistant" };
    const placeLabel = team ? `#${team.name}` : group ? `#${group.name}` : held.channel;
    awaiting.push({
      id: `undelivered:${held.sourceMessageId}`,
      group: "awaiting",
      kind: "undelivered_message",
      title: `Undelivered in ${placeLabel} — no available agent`,
      detail: held.summary || held.text,
      requestText: held.text,
      authorLabel: held.author || "you",
      placeLabel,
      createdAt: held.createdAt,
      unread: true,
      target,
      threadId: held.threadId,
    });
  }

  // 3d. Deferred upgrade notice when install.sh / install-boot skipped restarting a live daemon
  if (snapshot.pendingUpgrade) {
    const pending = snapshot.pendingUpgrade;
    const title =
      pending.serviceConfigChanged && pending.buildId === snapshot.daemonBuildId
        ? "hq2 service configuration changed; restart when agents are idle"
        : `hq2 was upgraded to ${pending.buildId}; restart when agents are idle`;
    const detail = "Run hq2 restart when agents are idle (or install.sh --force-restart).";
    awaiting.push({
      id: "pending-upgrade",
      group: "awaiting",
      kind: "pending_upgrade",
      title,
      detail,
      requestText: title,
      authorLabel: "hq2",
      placeLabel: "hq2",
      createdAt: pending.installedAt,
      unread: true,
      target: { kind: "activity" },
    });
  }

  // 3e. Channel anti-loop chatter holds & uncertain deferred deliveries (one deduplicated item per channel)
  for (const notice of snapshot.chatterChannelNotices ?? []) {
    const chan = normalizeChannel(notice.channel);
    if (!chan || removedChannels.has(chan)) continue;
    const uncertainCount = notice.uncertainCount ?? 0;
    if (notice.heldWakeCount <= 0 && uncertainCount <= 0) continue;
    const team = teamsByChannel.get(chan);
    const group = groupsByChannel.get(chan);
    const target: WorkspaceNavTarget = team
      ? { kind: "team", teamId: team.id }
      : group
        ? { kind: "group", groupId: group.id }
        : { kind: "activity" };
    const placeLabel = team ? `#${team.name}` : group ? `#${group.name}` : `#${chan}`;
    const wakesLabel = notice.heldWakeCount === 1 ? "1 wake held" : `${notice.heldWakeCount} wakes held`;
    const latestRecip = notice.latestUncertain?.sessionName
      ? ` for ${notice.latestUncertain.sessionName}`
      : "";
    const uncertainLabel =
      uncertainCount === 1
        ? `1 uncertain delivery${latestRecip} (check thread)`
        : `${uncertainCount} uncertain deliveries${latestRecip} (check thread)`;
    const message =
      notice.heldWakeCount > 0 && uncertainCount > 0
        ? `Agents in #${chan} are messaging each other a lot; ${wakesLabel} · ${uncertainLabel}`
        : notice.heldWakeCount > 0
          ? `Agents in #${chan} are messaging each other a lot; ${wakesLabel}`
          : `Chatter recovery in #${chan}: ${uncertainLabel}`;
    const threadId = notice.latestUncertain?.threadId ?? notice.latestThreadId;
    awaiting.push({
      id: `chatter-hold:${chan}`,
      group: "awaiting",
      kind: "chatter_hold",
      title: message,
      detail: message,
      requestText: message,
      authorLabel: "hq2",
      placeLabel,
      createdAt: notice.updatedAt,
      unread: true,
      target,
      ...(threadId ? { threadId } : {}),
    });
  }

  // 4. Open Board decisions/questions and mentions/review requests
  const vercelUser = snapshot.boardAuth?.vercelUser?.toLowerCase();
  const vercelUserId = snapshot.boardAuth?.vercelUserId?.trim();
  const humanHandles = [
    ...new Set([
      ...(options.humanHandles ?? (vercelUser ? [vercelUser] : [])),
      ...(snapshot.pairedHumanHandles ?? []).map((h) => h.trim()).filter(Boolean),
    ]),
  ];
  const myAccountIds = [
    ...new Set([
      ...(vercelUserId ? [vercelUserId] : []),
      ...(snapshot.pairedHumanActorIds ?? []).map((id) => id.trim()).filter(Boolean),
    ]),
  ];
  const me = boardMe(humanHandles, myAccountIds);
  const joined = new Set(
    Object.entries(readState?.threads ?? {})
      .filter(([, mark]) => mark.joined)
      .map(([id]) => id),
  );
  const helperByThreadId = new Map<string, AgentSession>();
  for (const s of snapshot.sessions) {
    if (s.kind === "work" && s.work?.helperThreadId) {
      helperByThreadId.set(s.work.helperThreadId, s);
    }
  }
  for (const th of threads) {
    const chan = normalizeChannel(th.channel);
    if (removedChannels.has(chan)) continue;
    const helperSession = helperByThreadId.get(th.id);
    const helperTeam = helperSession?.teamId ? teamsById.get(helperSession.teamId) : undefined;
    const team = teamsByChannel.get(chan);
    const group = groupsByChannel.get(chan);
    // Never silently open an unmapped channel as the first team (review 456 #3)
    const target: WorkspaceNavTarget =
      helperSession && helperSession.work && helperTeam
        ? { kind: "session", sessionId: helperSession.id, returnTo: { kind: "team", teamId: helperTeam.id } }
        : team
          ? { kind: "team", teamId: team.id }
          : group
            ? { kind: "group", groupId: group.id }
            : { kind: "activity" };
    const placeLabel =
      helperSession && helperSession.work && helperTeam
        ? `#${helperTeam.name} · helper "${helperSession.work.title}"`
        : team
          ? `#${team.name}`
          : group
            ? group.name
            : `#${chan}`;
    const helperSessionId = helperSession?.id;

    const isOpenDecision =
      th.labels?.status === "open" &&
      (th.labels?.request === "decision" || chan === "decisions") &&
      !settledSet.has(th.id);
    if (isOpenDecision) {
      awaiting.push({
        id: `decision:${th.id}`,
        group: "awaiting",
        kind: "decision",
        title: stripInlineMarkdown(th.title),
        detail: stripInlineMarkdown(th.preview),
        requestText: stripInlineMarkdown(th.rootText ?? th.title),
        authorLabel: resolveDisplayAuthorName(th.authorLabel, snapshot.sessions),
        placeLabel,
        createdAt: th.updatedAt,
        unread: true,
        target,
        threadId: th.id,
        ...(helperSessionId ? { sessionId: helperSessionId } : {}),
      });
      continue;
    }

    if (readState) {
      // Agent-to-agent posts and hq2 notices are never for the human.
      if (classifyPost(th, { humanHandles, joinedThreadIds: joined }) !== "thread") continue;
      const isReviewThread = th.labels?.request === "review" || th.labels?.kind === "review";
      if (isReviewThread && settledSet.has(th.id)) continue;
      if (!th.isHuman && (isReviewThread || th.labels?.for_user === "true")) {
        const itemId = `board:${th.id}:${th.updatedAt}`;
        if (!readSet.has(itemId)) {
          forYou.push({
            id: itemId,
            group: "for_you",
            kind: "review",
            title: stripInlineMarkdown(th.title),
            detail: stripInlineMarkdown(th.preview),
            authorLabel: resolveDisplayAuthorName(th.authorLabel, snapshot.sessions),
            placeLabel,
            createdAt: th.updatedAt,
            unread: true,
            target,
            threadId: th.id,
            ...(helperSessionId ? { sessionId: helperSessionId } : {}),
            artifactRef: th.labels?.artifact,
          });
          continue;
        }
      }
      // Listed only when unread replies are for the human by the one rule (`repliesForMe`): those replies have to
      // be read first (`forMeByThread`); a thread whose replies have not been read yet is not listed.
      const newCount = newCountForThread(th, readState);
      if (newCount <= 0) continue;
      const forMe =
        th.replyCount === 0
          ? !th.isHuman && textNamesMe(th.rootText ?? th.title, me)
            ? 1
            : 0
          : (options.forMeByThread?.get(th.id)?.forMe ?? 0);
      if (forMe <= 0) continue;
      forYou.push({
        id: `new:${th.id}`,
        group: "for_you",
        kind: "new_replies",
        title: stripInlineMarkdown(th.title) || "(no text)",
        detail: stripInlineMarkdown(th.replyCount > 0 ? th.preview : (th.rootText ?? th.title)),
        authorLabel: threadStarterName(th, snapshot.sessions, myAccountIds),
        placeLabel,
        createdAt: th.updatedAt,
        unread: true,
        newCount,
        newExact: isNewCountExact(th, readState),
        forMeCount: forMe,
        target,
        threadId: th.id,
        ...(helperSessionId ? { sessionId: helperSessionId } : {}),
      });
      continue;
    }

    if (!th.isHuman) {
      const isReviewThread =
        th.labels?.request === "review" || th.labels?.kind === "review";
      if (isReviewThread && settledSet.has(th.id)) {
        continue;
      }
      const lowerPreview = `${th.title} ${th.preview}`.toLowerCase();
      const mentionsUser =
        lowerPreview.includes("@you") ||
        (vercelUser !== undefined && lowerPreview.includes(`@${vercelUser}`));
      const explicitReview =
        isReviewThread ||
        th.labels?.for_user === "true" ||
        (Boolean(th.labels?.artifact) && mentionsUser);
      // Tighten "For you" strictly to mentions of you or explicit review requests (never every unread thread; review 456 #2)
      if (mentionsUser || explicitReview) {
        const itemId = `board:${th.id}:${th.updatedAt}`;
        forYou.push({
          id: itemId,
          group: "for_you",
          kind: explicitReview ? "review" : "mention",
          title: stripInlineMarkdown(th.title),
          detail: stripInlineMarkdown(th.preview),
          authorLabel: resolveDisplayAuthorName(th.authorLabel, snapshot.sessions),
          placeLabel,
          createdAt: th.updatedAt,
          unread: !readSet.has(itemId),
          target,
          threadId: th.id,
          ...(helperSessionId ? { sessionId: helperSessionId } : {}),
          artifactRef: th.labels?.artifact,
        });
      }
    }
  }

  // 5. Operator-local private Slack assignments (strictly privacy-safe metadata + deep link; zero private text)
  for (const assignment of snapshot.localSlackAssignments ?? []) {
    const placeLabel =
      assignment.kind === "dm"
        ? `Slack DM @${assignment.agentName}`
        : `Slack ${assignment.slackChannelLabel ? `#${assignment.slackChannelLabel.replace(/^#/, "")}` : assignment.slackChannelId}`;
    const needsAttention =
      assignment.status === "uncertain_delivery" ||
      assignment.status === "delivery_unavailable";
    if (needsAttention) {
      const detail =
        assignment.status === "delivery_unavailable"
          ? assignment.lastError || "Delivery unavailable — identity or hub removed from Slack channel"
          : assignment.lastError || "Delivery uncertain — verify final reply in Slack";
      awaiting.push({
        id: `slack-assignment:${assignment.assignmentId}`,
        group: "awaiting",
        kind: "slack_assignment",
        title: `Private Slack assignment (${assignment.status.replace(/_/g, " ")})`,
        detail,
        requestText: `${placeLabel} · ${detail} (${assignment.deepLink})`,
        authorLabel: assignment.agentName,
        placeLabel,
        createdAt: assignment.updatedAt,
        unread: true,
        target: { kind: "activity" },
        sessionId: assignment.targetSessionId,
        externalUrl: assignment.deepLink,
        slackAssignment: assignment,
      });
    } else if (assignment.status === "active") {
      forYou.push({
        id: `slack-assignment:${assignment.assignmentId}`,
        group: "for_you",
        kind: "slack_assignment",
        title: `Private Slack assignment · @${assignment.agentName}`,
        detail: `Active in ${placeLabel} · Open in Slack ↗`,
        authorLabel: assignment.agentName,
        placeLabel,
        createdAt: assignment.updatedAt,
        unread: false,
        target: { kind: "activity" },
        sessionId: assignment.targetSessionId,
        externalUrl: assignment.deepLink,
        slackAssignment: assignment,
      });
    }
  }

  awaiting.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  forYou.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { awaiting, forYou };
}

export interface ComposerAudiencePreview {
  ambiguity?: string;
  /** Destination label shown cleanly above/inside the composer (never faint). */
  label: string;
  /** Compact version for narrow terminals (< 66 cols), or when nothing longer fits. */
  compactLabel: string;
  /** A shorter full sentence, used when `label` does not fit the box but this does. */
  mediumLabel?: string;
  /** Outside agents that will be invited as thread guests if sent. */
  guestInvites: Array<{ session: AgentSession; homeLabel: string }>;
  /** Highlight colour token name. */
  tone: "default" | "focus" | "warn";
}

/**
 * The agent who asked for a decision (or a question) in this thread, as the daemon's router decides it
 * (`BoardRouter.evaluateWakeups`): the author recorded in `decisionThreadAuthors`, else the agent who wrote a root
 * labelled as a decision or question (or posted in the "decisions" channel). The human's unmentioned reply in such a
 * thread is delivered to that agent, not to the point person. Undefined when the thread is no such request.
 */
export function threadDecisionAuthorProfile(
  threadId: string,
  root: Pick<BoardMessage, "channel" | "by" | "labels"> | undefined,
  workspace: Pick<WorkspaceState, "decisionThreadAuthors">,
): string | undefined {
  const persisted = workspace.decisionThreadAuthors?.[threadId];
  if (persisted) return persisted;
  const authorProfile = root?.by?.profile?.toLowerCase();
  if (!root || !authorProfile) return undefined;
  const isRequest =
    root.labels?.request === "decision" ||
    root.labels?.request === "question" ||
    normalizeChannel(root.channel) === "decisions";
  return isRequest ? authorProfile : undefined;
}

/**
 * Returns true iff a human message sent in `context` can steer this busy session at its next step
 * (without interrupting): working in protocol mode, not waiting on a permission/question, native
 * steering supported, and (for Board threads) actively working on that exact single thread.
 */
export function canSessionSteerNow(
  session: AgentSession,
  context: { kind: "direct" } | { kind: "thread"; threadId?: string },
): boolean {
  const status: string = session.status;
  if (status !== "working") return false;
  if (session.pendingInteraction) return false;
  if (session.runtimeMode === "interactive") return false;
  const supportsSteer =
    session.supportsSteer ??
    (session.runtimeMode === "protocol" &&
      (session.harness === "claude" || session.harness === "codex" || session.harness === "agy"));
  if (!supportsSteer) return false;
  if (context.kind === "direct") return true;
  const targetThread = context.threadId?.trim();
  if (!targetThread) return false;
  const activeThreads = (
    session.activeBoardThreadIds && session.activeBoardThreadIds.length > 0
      ? session.activeBoardThreadIds
      : session.activeBoardThreadId
        ? [session.activeBoardThreadId]
        : []
  )
    .map((id) => id.trim())
    .filter(Boolean);
  return activeThreads.length === 1 && activeThreads[0] === targetThread;
}

/**
 * "fable is busy and reads it after its current step" (when mid-run steering applies) or
 * "fable is busy and reads it after it finishes" (when the message waits for the run to end).
 */
export function busyReadsLaterNote(
  names: readonly string[],
  mode: "step" | "finish" = "step",
): string {
  const when = mode === "step" ? "after its current step" : "after it finishes";
  const pluralWhen = mode === "step" ? "after their current step" : "after they finish";
  if (names.length <= 1) return `${names[0] ?? "the agent"} is busy and reads it ${when}`;
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list} are busy and read it ${pluralWhen}`;
}

/** The same note for one agent, saying the true reason: waiting for the human, mid-run steering, or waiting for run completion. */
export function readsLaterNote(
  session: AgentSession,
  context: { kind: "direct" } | { kind: "thread"; threadId?: string } = { kind: "direct" },
): string {
  const status: string = session.status;
  const waitsForYou =
    Boolean(session.pendingInteraction) || status === "waiting_for_input" || status === "needs_permission";
  if (waitsForYou) {
    return `${session.name} is waiting for you and reads this after you answer`;
  }
  return busyReadsLaterNote([session.name], canSessionSteerNow(session, context) ? "step" : "finish");
}

/**
 * Plain words for a message that reached a busy agent: what happens to it, never jargon like "active run".
 * Short enough for a one-line toast (60 columns), even for "hq2 assistant": "steered" = read after this step;
 * "queued" = read when it is done; "rejected" = it could not take it.
 */
export function busyDeliveryText(names: readonly string[], outcome: "steered" | "queued" | "rejected"): string {
  const who = names.join(", ");
  const one = names.length === 1;
  if (outcome === "steered") return `${who} ${one ? "is busy · reads" : "are busy · read"} this after this step`;
  if (outcome === "queued") return `${who} ${one ? "is busy · reads" : "are busy · read"} this when done`;
  return `${who} couldn't take this mid-task`;
}

/** Formats an honest post-send toast reflecting actual steered vs queued vs rejected delivery outcomes. */
export function formatDeliveryStatusToast(
  delivery:
    | {
        steeredSessionIds?: readonly string[];
        queuedSessionIds?: readonly string[];
        rejectedSessionIds?: readonly string[];
        suppressedSessionIds?: readonly string[];
        suppressedReason?: string;
        held?: boolean;
        undeliveredReason?: string;
      }
    | undefined,
  sessions: readonly AgentSession[],
): string | null {
  if (!delivery) return null;
  if (delivery.held || delivery.undeliveredReason) {
    return delivery.undeliveredReason ?? "Undelivered — no available agent; message saved";
  }
  const nameFor = (id: string) => sessions.find((s) => s.id === id)?.name ?? id;
  const steered = (delivery.steeredSessionIds ?? []).map(nameFor);
  const queued = (delivery.queuedSessionIds ?? []).map(nameFor);
  const rejected = (delivery.rejectedSessionIds ?? []).map(nameFor);
  const suppressed = (delivery.suppressedSessionIds ?? []).map(nameFor);
  // A rejection or suppression comes first: in a one-line toast the end is what gets cut off.
  const parts: string[] = [];
  if (suppressed.length > 0) {
    const who = suppressed.join(", ");
    parts.push(
      `${who} wakeup held until the chatter window clears (${delivery.suppressedReason ?? "chatter_limit"})`,
    );
  }
  if (rejected.length > 0) parts.push(busyDeliveryText(rejected, "rejected"));
  if (steered.length > 0) parts.push(busyDeliveryText(steered, "steered"));
  if (queued.length > 0) parts.push(busyDeliveryText(queued, "queued"));
  if (parts.length === 0) return null;
  return parts.join(" · ");
}

export function resolveComposerAudience(options: {
  target: WorkspaceNavTarget;
  draft: string;
  isThread: boolean;
  /** Active Board/local thread ID when `isThread` is true, so busy wording reflects thread-scoped steering accurately. */
  activeThreadId?: string;
  snapshot: DaemonSnapshot;
  workspace: WorkspaceState;
  answeringLabel?: string;
  /** In a thread that asks the human for a decision: the asking agent's profile (`threadDecisionAuthorProfile`). */
  decisionAuthorProfile?: string;
}): ComposerAudiencePreview {
  const { target, draft, isThread, activeThreadId, snapshot, workspace, answeringLabel, decisionAuthorProfile } = options;

  if (answeringLabel) {
    return {
      label: answeringLabel,
      compactLabel: answeringLabel,
      guestInvites: [],
      tone: "warn",
    };
  }

  if (target.kind === "assistant") {
    return {
      label: "Message hq2",
      compactLabel: "Message hq2",
      guestInvites: [],
      tone: "default",
    };
  }

  if (target.kind === "session") {
    const s = snapshot.sessions.find((x) => x.id === target.sessionId);
    const busy = s ? isSessionBusyOrHeld(s) : false;
    if (s?.kind === "work" && s.work) {
      if (s.work.helperThreadId) {
        const helperTeam = s.teamId ? snapshot.teams.find((t) => t.id === s.teamId) : undefined;
        const helperChan = helperTeam
          ? `#${helperTeam.name}-helpers`
          : s.work.helperChannel
            ? `#${s.work.helperChannel.replace(/^#/, "").replace(/^hq\//, "")}`
            : "#helpers";
        return {
          label: `Reply in helper thread · ${helperChan}`,
          compactLabel: "Reply in helper thread",
          guestInvites: [],
          tone: "default",
        };
      }
      const title = s.work.title || s.name;
      const waitsForYou =
        Boolean(s.pendingInteraction) || s.status === "waiting_for_input" || (s.status as string) === "needs_permission";
      const label = waitsForYou
        ? `Message helper "${title}" directly · tool approvals go through Activity`
        : busy
          ? `Message helper "${title}" directly · it reads it after its current step`
          : `Message helper "${title}" directly`;
      return {
        label,
        compactLabel: busy ? `Message helper · busy` : `Message helper`,
        guestInvites: [],
        tone: "default",
      };
    }
    const name = s?.name ?? target.sessionId;
    let label = `Message ${name} privately · only ${name} sees this`;
    if (s && busy) {
      const waitsForYou =
        Boolean(s.pendingInteraction) || s.status === "waiting_for_input" || (s.status as string) === "needs_permission";
      if (waitsForYou) {
        label = `Message ${name} privately · only ${name} sees this · waiting for your answer`;
      } else if (canSessionSteerNow(s, { kind: "direct" })) {
        label = `Message ${name} privately · only ${name} sees this · it reads it after its current step`;
      } else {
        label = `Message ${name} privately · only ${name} sees this · it reads it after it finishes`;
      }
    }
    return {
      label,
      compactLabel: busy ? `Message ${name} · busy` : `Message ${name}`,
      guestInvites: [],
      tone: "default",
    };
  }

  if (target.kind === "standalone") {
    const s = snapshot.sessions.find((x) => x.id === target.sessionId);
    const name = s?.name ?? "agent";
    const localTag = snapshot.boardConfigured ? "" : " · local";
    const busy = s ? isSessionBusyOrHeld(s) : false;
    const stopped = s ? s.desiredState !== "running" || s.status === "stopped" : false;
    const prefix = isThread ? `Reply in thread · ${name}` : `Message ${name}`;
    return {
      label: stopped
        ? `${prefix} · ${name} is stopped${localTag}`
        : s && busy
          ? `${prefix} · ${readsLaterNote(s, { kind: "direct" })}${localTag}`
          : `${prefix}${localTag}`,
      compactLabel: busy && !stopped ? `${prefix} (busy)${localTag}` : `${prefix}${localTag}`,
      guestInvites: [],
      tone: stopped ? "warn" : "default",
    };
  }

  // Team or Group conversation — delegates to the SINGLE shared `resolveHumanMessageRecipients`
  // function used by `BoardRouter` so UI labels and daemon delivery NEVER disagree (review 456 #1)!
  const teamsById = new Map(snapshot.teams.map((t) => [t.id, t]));
  let convName = "#team";
  let convId = "";
  let participants: AgentSession[] = [];
  let overrideId: string | undefined;

  if (target.kind === "team") {
    const team = teamsById.get(target.teamId);
    convName = team ? `#${team.name}` : "#team";
    convId = teamConversationId(target.teamId);
    participants = snapshot.sessions.filter(
      (s) => s.teamId === target.teamId && s.kind !== "assistant" && s.kind !== "work",
    );
    overrideId = workspace.pointPersonByConversation[convId];
  } else if (target.kind === "group") {
    const group = workspace.groups.find((g) => g.id === target.groupId);
    convName = group?.name ?? "group";
    convId = groupConversationId(target.groupId);
    participants = group
      ? resolveGroupMemberSessions(group, snapshot.sessions, snapshot.assistant?.session)
      : [];
    overrideId = workspace.pointPersonByConversation[convId] ?? group?.pointPersonId;
  }

  // In a team or group, text sent from the page starts a new thread; text sent inside a thread is a reply there.
  const basePrefix = isThread ? `Reply in this thread · ${convName}` : `New thread in ${convName}`;
  const allPool: AgentSession[] =
    snapshot.assistant?.session &&
    !snapshot.sessions.some((s) => s.id === snapshot.assistant!.session!.id)
      ? [...snapshot.sessions, snapshot.assistant.session]
      : snapshot.sessions;

  const resolved = resolveHumanMessageRecipients({
    text: draft,
    conversationKind: target.kind === "group" ? "group" : "team",
    conversationId: convId,
    isThreadReply: isThread,
    allSessions: allPool,
    teams: snapshot.teams,
    participants,
    pointPersonOverrideId: overrideId,
    pointPersonRanking: workspace.pointPersonRanking,
    decisionAuthorProfile: isThread ? decisionAuthorProfile : undefined,
    harnessQuotas: snapshot.harnessQuotas,
    probingQuotaKeys: snapshot.probingQuotaKeys,
    disconnectedHosts: collectDisconnectedHosts(snapshot.hosts),
  });

  if (resolved.ambiguity) {
    return { label: resolved.ambiguity, compactLabel: resolved.ambiguity, ambiguity: resolved.ambiguity, guestInvites: [], tone: "warn" };
  }
  if (resolved.mode === "waiting_point_person") {
    if (resolved.allStopped) {
      return {
        label: `${basePrefix} · No agent running · message will be saved`,
        mediumLabel: "No agent running · message will be saved",
        compactLabel: "No agent running · saved on send",
        guestInvites: [],
        tone: "warn",
      };
    }
    return {
      label: `${basePrefix} · Waiting for a point person · message saved`,
      mediumLabel: "Waiting for a point person · message saved",
      compactLabel: "Waiting for a point person · message saved",
      guestInvites: [],
      tone: "warn",
    };
  }
  if (resolved.recipients.length === 0 && resolved.stoppedTargets.length > 0) {
    const stoppedNames = resolved.stoppedTargets.map((s) => s.name).join(", ");
    return {
      label: `${basePrefix} · ${stoppedNames} is stopped (not delivered)`,
      compactLabel: `${stoppedNames} stopped`,
      guestInvites: [],
      tone: "warn",
    };
  }

  if (resolved.mode === "all") {
    return {
      label: `${basePrefix} · → everyone (${resolved.recipients.length})`,
      compactLabel: `${basePrefix} · → everyone`,
      guestInvites: [],
      tone: "focus",
    };
  }

  if (resolved.guestInvites.length > 0) {
    const first = resolved.guestInvites[0]!;
    const inviteText =
      resolved.guestInvites.length === 1
        ? `Invite ${first.session.name} (${first.homeLabel}) to this thread`
        : `Invite ${resolved.guestInvites.map((g) => g.session.name).join(", ")} to this thread`;
    return {
      label: `${basePrefix} · ${inviteText}`,
      compactLabel: `Invite ${first.session.name} to thread`,
      guestInvites: resolved.guestInvites,
      tone: "focus",
    };
  }

  const threadContext: { kind: "thread"; threadId?: string } = {
    kind: "thread",
    threadId: isThread ? activeThreadId : undefined,
  };

  if (resolved.mode === "mention" && resolved.recipients.length > 0) {
    const names = resolved.recipients.map((m) => m.name).join(", ");
    let queuedSuffix = "";
    if (resolved.queuedTargets.length === 1) {
      queuedSuffix = ` · ${readsLaterNote(resolved.queuedTargets[0]!, threadContext)}`;
    } else if (resolved.queuedTargets.length > 1) {
      const allSteer = resolved.queuedTargets.every((q) => canSessionSteerNow(q, threadContext));
      queuedSuffix = ` · ${busyReadsLaterNote(
        resolved.queuedTargets.map((q) => q.name),
        allSteer ? "step" : "finish",
      )}`;
    }
    return {
      label: `${basePrefix} · → ${names}${queuedSuffix}`,
      mediumLabel: queuedSuffix ? `→ ${names}${queuedSuffix}` : undefined,
      compactLabel: `${basePrefix} · → ${names}${queuedSuffix ? " (busy)" : ""}`,
      guestInvites: [],
      tone: "focus",
    };
  }

  if (resolved.mode === "decision_author" && resolved.recipients[0]) {
    // The daemon delivers an unmentioned reply here to the agent who asked, not to the point person.
    const asker = resolved.recipients[0];
    const busySuffix = isSessionBusyOrHeld(asker) ? ` · ${readsLaterNote(asker, threadContext)}` : "";
    return {
      label: `${basePrefix} · your answer goes to ${asker.name}${busySuffix}`,
      mediumLabel: busySuffix ? `Reply in this thread · your answer goes to ${asker.name}${busySuffix}` : undefined,
      compactLabel: `${basePrefix} · → ${asker.name}${busySuffix ? " (busy)" : ""}`,
      guestInvites: [],
      tone: "default",
    };
  }

  if (resolved.mode === "point_person" && resolved.recipients[0]) {
    const pp = resolved.recipients[0];
    const busySuffix = isSessionBusyOrHeld(pp) ? ` · ${readsLaterNote(pp, threadContext)}` : "";
    if (resolved.pointPerson?.isFallback && resolved.pointPerson.designated) {
      const desName = resolved.pointPerson.designated.name;
      return {
        label: `${basePrefix} · ${pp.name} answers · covering for ${desName}${busySuffix}`,
        mediumLabel: `${pp.name} answers · covering for ${desName}${busySuffix}`,
        compactLabel: `${pp.name} answers · covering for ${desName}`,
        guestInvites: [],
        tone: "default",
      };
    }
    return {
      label: `${basePrefix} · ${pp.name} answers unless you @mention someone${busySuffix}`,
      mediumLabel: busySuffix ? `${basePrefix} · ${pp.name} answers${busySuffix}` : undefined,
      compactLabel: `${basePrefix} · → ${pp.name}${busySuffix ? " (busy)" : ""}`,
      guestInvites: [],
      tone: "default",
    };
  }

  return {
    label: basePrefix,
    compactLabel: basePrefix,
    guestInvites: [],
    tone: "default",
  };
}

/**
 * Formats timestamps clearly across days (review 456 #5):
 * `< 1m` -> "now", `< 60m` -> "14m", `1h–24h` -> "2h"/"10h", `>= 24h` -> "Dec 5".
 */
export function formatSpecTimestamp(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}`;
}

export interface ResolvedArtifactCard {
  /** Artifact summary projected to the matched revision when this card message represents a specific revision. */
  artifact: ArtifactSummary;
  /** Exact revision number represented by this card message. */
  revisionNumber: number;
  /** Exact revision ref (e.g. `A1@1` or `builder:A1@2`). */
  revisionRef: string;
}

function isArtifactAnnotationMessage(msg: BoardMessage): boolean {
  if (msg.labels?.kind === "artifact-annotation") return true;
  if (msg.labels?.artifact_note) return true;
  if (/^Annotated \*\*(?:[a-zA-Z0-9._-]+:)?A\d+@\d+\*\*/m.test(msg.text)) return true;
  return false;
}

function matchArtifactCardInternal(
  msg: BoardMessage,
  artifacts: readonly ArtifactSummary[],
): {
  raw: ArtifactSummary;
  revisionNumber: number;
  revisionRef: string;
  revisionCard?: NonNullable<ArtifactSummary["revisionCards"]>[number];
} | undefined {
  if (isArtifactAnnotationMessage(msg)) return undefined;

  // 1. Prefer an exact globally-unique revision card message ID match FIRST — works unambiguously
  //    across hosts, inside shared work threads with multiple artifacts, and even when hosted Board
  //    replies carry no custom labels (#892)!
  for (const a of artifacts) {
    const rc = a.revisionCards?.find((c) => c.messageId === msg.id);
    if (rc) {
      return {
        raw: a,
        revisionNumber: rc.revision,
        revisionRef: rc.revisionRef,
        revisionCard: rc,
      };
    }
  }

  // 1b. Exact latest cardMessageId match (when revisionCards wasn't populated)
  const byCardMsgId = artifacts.find((a) => a.cardMessageId && a.cardMessageId === msg.id);
  if (byCardMsgId) {
    const labelRev = msg.labels?.artifact_rev ? Number.parseInt(msg.labels.artifact_rev, 10) : NaN;
    const revNum =
      Number.isFinite(labelRev) && labelRev >= 1 ? labelRev : byCardMsgId.latestRevisionNumber;
    return {
      raw: byCardMsgId,
      revisionNumber: revNum,
      revisionRef: `${byCardMsgId.ref}@${revNum}`,
    };
  }

  // 2. Top-level artifact root match — ONLY when the artifact owns its thread root (`!publishedInThread`),
  //    so a work thread's root post never falsely binds to an artifact published inside it as a reply!
  const byThread = artifacts.find(
    (a) => !a.publishedInThread && a.threadId && a.threadId === msg.id,
  );
  if (byThread) {
    return {
      raw: byThread,
      revisionNumber: byThread.latestRevisionNumber,
      revisionRef: byThread.latestRevisionRef,
    };
  }

  const byLabel = msg.labels?.artifact?.trim();
  const byHost = msg.labels?.artifact_host?.trim();
  if (!byLabel) return undefined;

  const labelRevRaw = msg.labels?.artifact_rev ? Number.parseInt(msg.labels.artifact_rev, 10) : NaN;
  const labelRev = Number.isFinite(labelRevRaw) && labelRevRaw >= 1 ? labelRevRaw : undefined;

  // Exclude candidates that already belong to a DIFFERENT known Board thread/card from ALL fallback paths
  // so removing a remote host NEVER causes its Board card (`board_2`) to bind to Desk's `board_1` (review 500 #2)!
  const compatibleArtifact = (a: ArtifactSummary): boolean => {
    if (a.publishedInThread) {
      if (a.threadId && msg.id === a.threadId) return false;
      if (a.threadId && msg.threadId !== a.threadId && msg.parentId !== a.threadId) return false;
    } else if (a.threadId && a.threadId !== msg.id) {
      const isReplyInOwnThread = msg.threadId === a.threadId || msg.parentId === a.threadId;
      if (!isReplyInOwnThread || labelRev === undefined) return false;
    }
    if (a.revisionCards && a.revisionCards.length > 0) {
      if (labelRev !== undefined) {
        const existingForRev = a.revisionCards.find((c) => c.revision === labelRev);
        if (existingForRev && existingForRev.messageId !== msg.id) return false;
      } else {
        return false;
      }
    } else if (a.cardMessageId && a.cardMessageId !== msg.id) {
      return false;
    }
    return true;
  };

  const labelUpper = byLabel.toUpperCase();
  const buildResult = (a: ArtifactSummary) => {
    const revNum = labelRev ?? a.latestRevisionNumber;
    const rc = a.revisionCards?.find((c) => c.revision === revNum);
    return {
      raw: a,
      revisionNumber: revNum,
      revisionRef: rc?.revisionRef ?? `${a.ref}@${revNum}`,
      revisionCard: rc,
    };
  };

  if (byHost) {
    const hostLower = byHost.toLowerCase();
    const qualifiedMatch = artifacts.find((a) => {
      if (!compatibleArtifact(a)) return false;
      const bare = a.ref.replace(/^[^:]+:/, "").toUpperCase();
      const aHost =
        a.originHost?.toLowerCase() ??
        (a.ref.includes(":") ? a.ref.split(":")[0]!.toLowerCase() : undefined);
      return bare === labelUpper && aHost === hostLower;
    });
    if (qualifiedMatch) return buildResult(qualifiedMatch);
  }
  const exact = artifacts.find(
    (a) => compatibleArtifact(a) && a.ref.toUpperCase() === labelUpper,
  );
  if (exact && (!byHost || !exact.originHost || exact.originHost.toLowerCase() === byHost.toLowerCase())) {
    return buildResult(exact);
  }
  return undefined;
}

/**
 * Resolves an artifact card message (top-level root OR in-thread reply) to its exact artifact
 * and revision summary so each revision card in a thread displays and opens its own revision.
 */
export function resolveArtifactCardForMessage(
  msg: BoardMessage,
  artifacts: readonly ArtifactSummary[],
): ResolvedArtifactCard | undefined {
  const hit = matchArtifactCardInternal(msg, artifacts);
  if (!hit) return undefined;
  const rc = hit.revisionCard;
  const projected: ArtifactSummary = rc
    ? {
        ...hit.raw,
        latestRevisionNumber: rc.revision,
        latestRevisionRef: rc.revisionRef,
        summary: rc.summary,
        parts: rc.parts,
        changeFileCount: rc.changeFileCount,
        walkthroughStopCount: rc.walkthroughStopCount,
        updatedAt: rc.createdAt,
      }
    : {
        ...hit.raw,
        latestRevisionNumber: hit.revisionNumber,
        latestRevisionRef: hit.revisionRef,
      };
  return {
    artifact: projected,
    revisionNumber: hit.revisionNumber,
    revisionRef: hit.revisionRef,
  };
}

/**
 * Matches ONLY an artifact's own published card message (`revisionCards`, `cardMessageId`, `labels.artifact`,
 * or top-level `artifact.threadId === msg.id`). Ordinary messages and annotations are NOT drawn as artifact cards.
 */
export function findArtifactForMessage(
  msg: BoardMessage,
  artifacts: readonly ArtifactSummary[],
): ArtifactSummary | undefined {
  return matchArtifactCardInternal(msg, artifacts)?.raw;
}
