import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { type ComponentType, createElement, Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { PluginViewProps } from "../plugin-sdk/client.js";
import { resolveEffectiveQuotaForSession } from "../daemon/quota.js";
import {
  categorizeToastMessage,
  isAnalyticsEnabled,
  recordAnalyticsEvent,
  type AnalyticsEventInput,
} from "../shared/analytics.js";
import type {
  AgentSession,
  AssistantStateSnapshot,
  BoardAuthStatus,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  ConfigureBoardParams,
  CreateSessionParams,
  CreateTeamParams,
  DaemonEvent,
  DaemonSnapshot,
  ExternalSessionCandidate,
  HostConfig,
  Ide2RepoCandidate,
  ImportSessionParams,
  MoveSessionParams,
  ResolveIde2TargetsParams,
  SessionTranscriptSnapshot,
  Team,
  TeamAddMemberParams,
  UpdateHq2ConfigParams,
} from "../shared/protocol.js";
import type { AllTemplatesResult, TeamTemplate } from "../shared/templates.js";
import { AssistantView, type AssistantViewProps, computeAssistantViewMetrics } from "./AssistantView.js";
import {
  applyMentionCompletion,
  BOARD_CHANNEL_ALL,
  BOARD_CHANNEL_DECISIONS,
  BoardView,
  buildChannelItems,
  buildComposerDisplayLines,
  buildMentionCandidates,
  buildThreadRenderLines,
  boardComposerTextWidth,
  computeBoardLayout,
  extractActiveMentionQuery,
  filterMentionCandidates,
  filterThreadsForChannel,
  OPTIMISTIC_ID_PREFIX,
  resolvePostTargetChannel,
  resolveTypingAgentsForBoard,
  type BoardFocusPane,
  type ThreadPromptMode,
} from "./BoardView.js";
import {
  formatBoardThreadForCopy,
  formatTranscriptForCopy,
  sanitizePastedText,
} from "./clipboard.js";
import {
  buildConversationRenderLines,
  computeConversationLessBarRows,
  hasAnimatedTranscriptContent,
  type LessPromptMode,
} from "./ConversationView.js";
import {
  applyAgentAutocomplete,
  extractAgentAutocompleteQuery,
  filterAgentAutocompleteCandidates,
  type InteractionCardNav,
} from "./ConversationOverlays.js";
import {
  filterConversationLines,
  filterThreadLines,
  findMatchingConversationLineIndices,
  findMatchingLineIndices,
  findNextMatch,
  type SearchDirection,
} from "./less-pager.js";
import { loadPluginViewComponent, PluginFaultBoundary } from "./plugin-runtime.js";
import { computeSessionViewMetrics, SessionView, type SessionViewProps } from "./SessionView.js";
import { useApp, useTextPaste, useWindowSize } from "./session.js";
import {
  canMoveCursorDownInTextarea,
  canMoveCursorUpInTextarea,
  insertTextAtCursor,
  isCursorAtEndOfLine,
  syncInputValue,
  syncTextareaValue,
} from "./TextInputBox.js";
import { isReducedMotion, setReducedMotion } from "./animations.js";
import {
  AgentPreviewPane,
  agentPreviewComposerLines,
  computeAgentPreviewAutocompleteRows,
  computeAgentPreviewMetrics,
} from "./shell/AgentPreviewPane.js";
import {
  type ActiveRequest,
  type ActiveRequestInput,
  isRequestAnswerKey,
  resolveActiveRequest,
  resolveDisplayedRequest,
} from "./shell/active-request.js";
import { WelcomePane } from "./shell/WelcomePane.js";
import { AgentsSidebar } from "./shell/AgentsSidebar.js";
import { AppFooter } from "./shell/AppFooter.js";
import { AppHeader } from "./shell/AppHeader.js";
import { type FooterHintContext, resolveKeyboardOwner } from "./shell/hints.js";
import { attentionItemKey, getAttentionItems } from "./shell/attention.js";
import { type CommandPaletteItem, CommandPalette } from "./shell/CommandPalette.js";
import { buildLeftRows, type LeftRow } from "./shell/left-rows.js";
import { type AppearancePrefs, ModalHost } from "./shell/ModalHost.js";
import { TeamOverviewPane } from "./shell/TeamOverviewPane.js";
import type { ActiveModal, ActiveTab, MoveModeState, NoticeState } from "./shell/types.js";
import { applyTheme, getActiveThemeName, statusGlyph, T } from "./tokens.js";
import type { SettingsSection } from "./modals/SettingsModal.js";
import { saveTuiPrefs } from "./prefs.js";
import { createTrailingThrottle } from "./throttle.js";
import { ConfirmDialog, ModalOverlay, overlayDimOpacity } from "./ui/ModalOverlay.js";
import { type Toast, ToastStack } from "./ui/Feedback.js";

/**
 * History-only view of a transcript that belongs to a different session than the one it is shown
 * for: keeps the conversation text, drops every live / answerable part.
 */
export function stripLiveTranscriptState(t: SessionTranscriptSnapshot): SessionTranscriptSnapshot {
  const { pendingInteraction: _i, plan: _p, activeAction: _a, turnStartedAt: _t, ...rest } = t;
  return { ...rest, queuedMessages: [] };
}

const BOARD_THREADS_REFRESH_MS = 5_000;
/** Shown when a reply targets a Board post that is still being sent (optimistic temp id). */
export const PENDING_POST_NOTICE = "Still sending the post — reply once it is delivered.";

/**
 * An approval / answer key is only honoured once the request it answers has been on screen for at
 * least this long, so a request that pops up just as the human presses a key can't be answered by
 * accident.
 */
export const APPROVAL_ARM_MS = 400;

/** Below this width the Agents tab shows ONE pane at a time (list OR conversation). */
export const NARROW_LAYOUT_COLUMNS = 96;

/** Toast lifetimes by level (ms) and the max number kept on screen. */
const TOAST_TTL_MS: Record<NoticeState["level"], number> = { info: 4_000, warn: 6_000, error: 8_000 };
const TOAST_MAX = 4;
/** Rows below the app header where toasts start (clears the content panes' 2–3 header rows). */
const TOAST_TOP_OFFSET = 3;

export interface Hq2TuiBackend {
  getSnapshot(): Promise<DaemonSnapshot>;
  refreshHarnesses?(): Promise<import("../shared/protocol.js").HarnessProbeResult[]>;
  subscribe(listener: (event: DaemonEvent) => void): () => void;
  capturePane(sessionId: string, lines?: number): Promise<string>;
  getTranscript?(sessionId: string, maxItems?: number): Promise<SessionTranscriptSnapshot>;
  getSessionSystemPrompt?(
    target: string,
  ): Promise<import("../shared/protocol.js").RenderedSystemPromptPreview>;
  restartSessionsForPrompt?(): Promise<
    import("../shared/protocol.js").RestartAgentsForPromptResult
  >;
  sendInput(
    sessionId: string,
    input: string,
    options?: {
      literal?: boolean;
      enter?: boolean;
      textOnly?: boolean;
      delivery?: "steer" | "queue";
      source?: import("../shared/protocol.js").UserMessageSource;
    },
  ): Promise<import("../shared/protocol.js").SendInputResult | void>;
  clearQuota?(params: {
    harness: import("../shared/protocol.js").HarnessId;
    host?: string;
    bucket?: string;
    resume?: boolean;
  }): Promise<{
    cleared: boolean;
    host: string;
    harness: import("../shared/protocol.js").HarnessId;
    bucket?: string;
    resumedSessionIds: string[];
  }>;
  interruptSession?(sessionId: string): Promise<{ interrupted: boolean }>;
  steerSession?(sessionId: string, input: string): Promise<{ steered: boolean; queued: boolean }>;
  respondInteraction?(
    params: import("../shared/protocol.js").RespondInteractionParams,
  ): Promise<import("../shared/protocol.js").RespondInteractionResult>;
  respondNotificationAuth?(params: {
    requestId?: string;
    sessionId?: string;
    decision: "allow" | "deny";
  }): Promise<{ ok: boolean; sessionId?: string; decision: "allow" | "deny" }>;
  setAutoApprove?(sessionId: string, enabled: boolean): Promise<{ enabled: boolean }>;
  manageQueue?(
    sessionId: string,
    action: "pop" | "clear",
  ): Promise<{ popped?: string | null; cleared?: number; remaining: number }>;
  createSession(params: CreateSessionParams): Promise<AgentSession>;
  createTeam(params: CreateTeamParams): Promise<{ team: Team; sessions: AgentSession[] }>;
  updateTeamContext?(target: string, context?: string): Promise<Team>;
  updateTeamTemplate?(target: string, templateName: string | null): Promise<Team>;
  updateTeamSettings?(params: import("../shared/protocol.js").UpdateTeamSettingsParams): Promise<Team>;
  respondWorkCleanup?(params: import("../shared/protocol.js").RespondWorkCleanupParams): Promise<{
    ok: boolean;
    removed: boolean;
    workId?: string;
    reason?: string;
  }>;
  updateConfig?(params: UpdateHq2ConfigParams): Promise<DaemonSnapshot>;
  suggestMention?(
    params: import("../shared/protocol.js").SuggestMentionParams,
  ): Promise<import("../shared/protocol.js").MentionSuggestionResult | null>;
  setPluginApprovals?(
    params: import("../shared/protocol.js").SetPluginApprovalsParams,
  ): Promise<import("../shared/protocol.js").PluginApprovalConfig>;
  setPairedHumans?(
    params: import("../shared/protocol.js").SetPairedHumansParams,
  ): Promise<{ actorIds: string[]; handles: string[]; trustedPrincipals: string[] }>;
  setSlackSyncedChannels?(
    params: import("../shared/protocol.js").SetSlackSyncedChannelsParams,
  ): Promise<{ channels: string[] }>;
  setNotificationsAllowed?(
    target: string,
    allowed: boolean,
  ): Promise<{ updatedSessions: Array<{ id: string; label: string }>; allowed: boolean }>;
  runPluginCli?(
    subcommand: string,
    args: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  setPointPerson?(conversationId: string, sessionId: string | null): Promise<void>;
  updatePointPersonRanking?(
    patch: Partial<import("../shared/workspace.js").PointPersonRankingConfig>,
  ): Promise<import("../shared/workspace.js").PointPersonRankingConfig>;
  sendAssistantMessage?(text: string): Promise<import("../shared/protocol.js").AssistantSendResult>;
  resetAssistant?(): Promise<AssistantStateSnapshot>;
  getAssistantTranscript?(maxItems?: number): Promise<SessionTranscriptSnapshot>;
  respondAssistantCodeEdit?(
    decision: "once" | "session" | "deny",
    reason?: string,
    requestId?: string,
  ): Promise<AssistantStateSnapshot>;
  revokeAssistantCodeEdit?(): Promise<AssistantStateSnapshot>;
  respondAssistantBugReport?(decision: "submit" | "cancel", requestId?: string): Promise<{
    snapshot: AssistantStateSnapshot;
    result?: { ok: boolean; method: "gh" | "browser" | "url-only"; url: string; message: string };
  }>;
  attachAssistant?(options?: { allowInterrupt?: boolean }): Promise<void>;
  addTeamMember(params: TeamAddMemberParams): Promise<AgentSession>;
  stopSession(target: string): Promise<void>;
  startSession(target: string): Promise<void>;
  removeSession?(target: string): Promise<void>;
  stopTeam(target: string): Promise<void>;
  startTeam(target: string): Promise<void>;
  removeTeam?(target: string): Promise<void>;
  moveSession?(params: MoveSessionParams): Promise<AgentSession>;
  teleportSession?(
    params: import("../shared/protocol.js").TeleportSessionParams,
  ): Promise<import("../shared/protocol.js").TeleportSessionResult>;
  discoverExternalSessions(): Promise<ExternalSessionCandidate[]>;
  importSession(params: ImportSessionParams): Promise<AgentSession>;
  listTemplates(repoRoot?: string): Promise<TeamTemplate[]>;
  listAllTemplates?(repoRoot?: string): Promise<AllTemplatesResult>;
  prepareTemplateForEdit?(params: {
    kind: "team" | "system";
    name: string;
    scope: "user" | "repo";
    repoRoot?: string;
  }): Promise<{ filePath: string; created: boolean }>;
  resetTemplateOverride?(params: {
    kind: "team" | "system";
    name: string;
    scope: "user" | "repo";
    repoRoot?: string;
  }): Promise<{ deleted: boolean; filePath: string }>;
  openInEditor?(filePath: string): Promise<void>;
  editTextInEditor?(initialText: string, filenameHint: string): Promise<string | null>;
  listBoardChannels?(): Promise<string[]>;
  listBoardThreads(
    channel?: string,
    opts?: { fresh?: boolean; throwOnError?: boolean },
  ): Promise<BoardThreadSummary[]>;
  /** `tail`: only the newest N replies (the thread says `truncated` and `totalReplies`). */
  readBoardThread(threadId: string, opts?: { tail?: number }): Promise<BoardThread | null>;
  replyBoardThread(threadId: string, text: string): Promise<BoardMessage | null | void>;
  postBoardMessage?(channel: string, text: string): Promise<BoardMessage | null | void>;
  checkBoardStatus?(includeTeams?: boolean): Promise<BoardAuthStatus>;
  configureBoard?(params: ConfigureBoardParams): Promise<BoardAuthStatus>;
  runVercelLogin?(): Promise<void>;
  addHost(host: HostConfig): Promise<void>;
  removeHost(alias: string): Promise<void>;
  togglePlugin(id: string, enabled: boolean): Promise<void>;
  removePlugin(id: string): Promise<void>;
  installPlugin(spec: string): Promise<void>;
  invokePluginRpc(pluginId: string, method: string, params?: unknown): Promise<unknown>;
  attachSession(session: AgentSession, options?: { allowInterrupt?: boolean; nativePromptOnly?: boolean }): Promise<void>;
  resolveIde2Targets?(params: ResolveIde2TargetsParams): Promise<Ide2RepoCandidate[]>;
  openInIde2(target: {
    host: string;
    cwd: string;
    repoRoot?: string;
    diff?: boolean;
  }): Promise<void>;
}

type OptimisticBoardPost = {
  tempId: string;
  summary: BoardThreadSummary;
  root: BoardMessage;
};

function buildOptimisticBoardEntry(params: {
  channel: string;
  text: string;
  threadId?: string;
}): { tempId: string; message: BoardMessage; summary: BoardThreadSummary } {
  const now = new Date().toISOString();
  const tempId = `${OPTIMISTIC_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const cleanChannel = params.channel.trim().replace(/^#/, "") || "general";
  const firstLine =
    params.text
      .split("\n")
      .find((line) => line.trim().length > 0)
      ?.trim() ?? params.text.trim();
  const message: BoardMessage = {
    id: tempId,
    channel: cleanChannel,
    threadId: params.threadId ?? tempId,
    text: params.text,
    createdAt: now,
    by: { handle: "you" },
  };
  const summary: BoardThreadSummary = {
    id: tempId,
    channel: cleanChannel,
    title: firstLine.slice(0, 88),
    preview: params.text.replace(/\s+/g, " ").trim().slice(0, 140),
    authorLabel: "you",
    isHuman: true,
    labels: {},
    replyCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  return { tempId, message, summary };
}

function boardMessageToSummary(msg: BoardMessage): BoardThreadSummary {
  const firstLine =
    msg.text
      .split("\n")
      .find((line) => line.trim().length > 0)
      ?.trim() ?? msg.text.trim();
  const authorLabel = msg.by?.profile
    ? `@${msg.by.profile}`
    : msg.by?.handle || msg.by?.name || "you";
  return {
    id: msg.threadId || msg.id,
    channel: msg.channel,
    title: firstLine.slice(0, 88),
    preview: msg.text.replace(/\s+/g, " ").trim().slice(0, 140),
    authorLabel,
    isHuman: !msg.by?.profile,
    labels: msg.labels ?? {},
    replyCount: msg.replyCount ?? 0,
    createdAt: msg.createdAt,
    updatedAt: msg.createdAt,
  };
}

export interface Hq2AppProps {
  backend: Hq2TuiBackend;
  cwd: string;
  initialSnapshot?: DaemonSnapshot;
  captureIntervalMs?: number;
}

export function Hq2App(props: Hq2AppProps) {
  const app = useApp();
  const { columns, rows } = useWindowSize();
  const captureIntervalMs = props.captureIntervalMs ?? 700;

  const [snapshot, setSnapshot] = useState<DaemonSnapshot>(
    props.initialSnapshot ?? {
      daemonPid: 0,
      hostAlias: "local",
      sessions: [],
      teams: [],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [],
      boardConfigured: false,
      pluginViews: [],
      plugins: [],
    },
  );
  const effectiveAnalyticsEnabled = useMemo(
    () => isAnalyticsEnabled({ configEnabled: snapshot.analyticsEnabled }),
    [snapshot.analyticsEnabled],
  );
  const analyticsEnabledRef = useRef<boolean | undefined>(snapshot.analyticsEnabled);
  analyticsEnabledRef.current = snapshot.analyticsEnabled;
  const effectiveAnalyticsEnabledRef = useRef<boolean>(effectiveAnalyticsEnabled);
  effectiveAnalyticsEnabledRef.current = effectiveAnalyticsEnabled;
  const columnsRef = useRef(columns);
  const rowsRef = useRef(rows);
  columnsRef.current = columns;
  rowsRef.current = rows;
  const trackAnalytics = (input: Omit<AnalyticsEventInput, "src" | "ui">) => {
    recordAnalyticsEvent(
      { ...input, src: "tui", ui: "classic" },
      { configEnabled: analyticsEnabledRef.current },
    );
  };
  const sessionStartedAtRef = useRef<number | null>(effectiveAnalyticsEnabled ? Date.now() : null);
  const viewEnteredAtRef = useRef<number | null>(effectiveAnalyticsEnabled ? Date.now() : null);
  const prevAnalyticsEnabledRef = useRef<boolean>(effectiveAnalyticsEnabled);
  useEffect(() => {
    if (sessionStartedAtRef.current !== null) {
      trackAnalytics({
        type: "ui.session",
        action: "start",
        cols: columnsRef.current,
        rows: rowsRef.current,
      });
    }
    return () => {
      const startedAt = sessionStartedAtRef.current;
      if (startedAt !== null && effectiveAnalyticsEnabledRef.current) {
        trackAnalytics({
          type: "ui.session",
          action: "end",
          dwellMs: Math.max(0, Date.now() - startedAt),
          cols: columnsRef.current,
          rows: rowsRef.current,
        });
      }
    };
  }, []);
  const [templates, setTemplates] = useState<TeamTemplate[]>([]);
  const [allTemplates, setAllTemplates] = useState<AllTemplatesResult>({ team: [], system: [] });
  const [activeTab, setActiveTab] = useState<ActiveTab>("agents");
  const [selectedRowIdx, setSelectedRowIdx] = useState(0);
  const selectedRowIdRef = useRef<string | null>(null);
  const [activeTranscript, setActiveTranscript] = useState<SessionTranscriptSnapshot | null>(null);
  const [verboseTranscript, setVerboseTranscript] = useState(false);
  const [spinnerFrame, setSpinnerFrame] = useState(0);
  const [teamPeekThreads, setTeamPeekThreads] = useState<BoardThreadSummary[]>([]);
  const [boardChannels, setBoardChannels] = useState<string[]>([]);
  const [boardThreads, setBoardThreads] = useState<BoardThreadSummary[]>([]);
  const [selectedChannelKeyState, setSelectedChannelKeyState] = useState<string>(BOARD_CHANNEL_ALL);
  const [selectedThreadIdx, setSelectedThreadIdx] = useState(Number.MAX_SAFE_INTEGER);
  const [boardFocus, setBoardFocus] = useState<BoardFocusPane>("messages");
  const [boardThreadOpen, setBoardThreadOpen] = useState(false);
  const boardThreadOpenRef = useRef(false);
  const [threadScrollOffset, setThreadScrollOffset] = useState(Number.MAX_SAFE_INTEGER);
  const [threadStickToBottom, setThreadStickToBottom] = useState(true);
  const [threadCountPrefix, setThreadCountPrefix] = useState("");
  const threadCountPrefixRef = useRef("");
  const [threadPromptMode, setThreadPromptMode] = useState<ThreadPromptMode>("none");
  const threadPromptModeRef = useRef<ThreadPromptMode>("none");
  const [threadPromptText, setThreadPromptText] = useState("");
  const threadPromptTextRef = useRef("");
  const [threadSearchQuery, setThreadSearchQuery] = useState<string | null>(null);
  const [threadSearchDirection, setThreadSearchDirection] = useState<SearchDirection>("forward");
  const [threadSearchHighlightOn, setThreadSearchHighlightOn] = useState(true);
  const [threadActiveMatchLine, setThreadActiveMatchLine] = useState<number | null>(null);
  const [threadFilterPattern, setThreadFilterPattern] = useState<string | null>(null);
  const [threadFollowMode, setThreadFollowMode] = useState(false);
  const [threadStatusMessage, setThreadStatusMessage] = useState<string | null>(null);
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [activeThread, setActiveThread] = useState<BoardThread | null>(null);
  const [optimisticPosts, setOptimisticPosts] = useState<OptimisticBoardPost[]>([]);
  const [optimisticReplies, setOptimisticReplies] = useState<Record<string, BoardMessage[]>>({});
  const activeThreadIdRef = useRef<string | null>(null);
  const threadFollowModeRef = useRef(false);

  const updateThreadCountPrefix = (next: string) => {
    threadCountPrefixRef.current = next;
    setThreadCountPrefix(next);
  };
  const updateThreadPromptMode = (next: ThreadPromptMode) => {
    threadPromptModeRef.current = next;
    setThreadPromptMode(next);
  };
  const updateThreadPromptText = (next: string) => {
    threadPromptTextRef.current = next;
    syncInputValue(threadPromptInputRef.current, next);
    setThreadPromptText(next);
  };

  const [filterMode, setFilterMode] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const composerTextareaRef = useRef<TextareaRenderable | null>(null);
  const channelInputRef = useRef<InputRenderable | null>(null);
  const filterInputRef = useRef<InputRenderable | null>(null);
  const convPromptInputRef = useRef<InputRenderable | null>(null);
  const threadPromptInputRef = useRef<InputRenderable | null>(null);
  const [moveMode, setMoveMode] = useState<MoveModeState | null>(null);
  const moveModeRef = useRef<MoveModeState | null>(null);
  const followSessionIdRef = useRef<string | null>(null);
  const updateMoveMode = (next: MoveModeState | null) => {
    moveModeRef.current = next;
    setMoveMode(next);
  };
  const [confirmDelete, setConfirmDelete] = useState<{
    kind: "agent" | "team";
    id: string;
    label: string;
  } | null>(null);
  const confirmDeleteRef = useRef<{
    kind: "agent" | "team";
    id: string;
    label: string;
  } | null>(null);
  const updateConfirmDelete = (
    next: { kind: "agent" | "team"; id: string; label: string } | null,
  ) => {
    confirmDeleteRef.current = next;
    setConfirmDelete(next);
  };
  const [agentsFocus, setAgentsFocus] = useState<"list" | "conversation">("list");
  const agentsFocusRef = useRef<"list" | "conversation">("list");
  const updateAgentsFocus = (next: "list" | "conversation") => {
    agentsFocusRef.current = next;
    setAgentsFocus(next);
  };
  const [composerFocused, setComposerFocused] = useState(false);
  const composerFocusedRef = useRef(false);
  const boardComposerKindRef = useRef<"board-reply" | "board-post">("board-reply");
  const [assistantTranscript, setAssistantTranscript] = useState<SessionTranscriptSnapshot | null>(
    null,
  );
  const [assistantScrollOffset, setAssistantScrollOffset] = useState(0);
  const [assistantFollowMode, setAssistantFollowMode] = useState(true);
  const [assistantSetupIdx, setAssistantSetupIdx] = useState(0);
  const assistantSetupIdxRef = useRef(0);
  const [composerDrafts, setComposerDrafts] = useState<Record<string, string>>({});
  const composerDraftsRef = useRef<Record<string, string>>({});
  const activeDraftKeyRef = useRef<string | null>(null);
  const composerTextRef = useRef("");
  const [composerChannel, setComposerChannel] = useState("general");
  const composerChannelRef = useRef("general");
  const [composerEditingChannel, setComposerEditingChannel] = useState(false);
  const composerEditingChannelRef = useRef(false);
  const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);
  const mentionSelectedIdxRef = useRef(0);
  const mentionNavigatedRef = useRef(false);
  const [mentionDismissedStart, setMentionDismissedStart] = useState<number | null>(null);
  const mentionDismissedStartRef = useRef<number | null>(null);

  // Full-screen Native Session View (`Enter` on any session) + Unified `less` Conversation Reader + Guarded tmux Handoff (`t`)
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);
  const focusedSessionIdRef = useRef<string | null>(null);
  const [sessionViewScrollOffset, setSessionViewScrollOffset] = useState(0);
  const [sessionViewFollowMode, setSessionViewFollowMode] = useState(true);
  const [convCountPrefix, setConvCountPrefix] = useState("");
  const convCountPrefixRef = useRef("");
  const [convPromptMode, setConvPromptMode] = useState<LessPromptMode>("none");
  const convPromptModeRef = useRef<LessPromptMode>("none");
  const [convPromptText, setConvPromptText] = useState("");
  const convPromptTextRef = useRef("");
  const [convSearchQuery, setConvSearchQuery] = useState<string | null>(null);
  const [convSearchDirection, setConvSearchDirection] = useState<SearchDirection>("forward");
  const [convSearchHighlightOn, setConvSearchHighlightOn] = useState(true);
  const [convActiveMatchLine, setConvActiveMatchLine] = useState<number | null>(null);
  const [convFilterPattern, setConvFilterPattern] = useState<string | null>(null);
  const [convStatusMessage, setConvStatusMessage] = useState<string | null>(null);
  const updateConvCountPrefix = (next: string) => {
    convCountPrefixRef.current = next;
    setConvCountPrefix(next);
  };
  const updateConvPromptMode = (next: LessPromptMode) => {
    convPromptModeRef.current = next;
    setConvPromptMode(next);
  };
  const updateConvPromptText = (next: string) => {
    convPromptTextRef.current = next;
    syncInputValue(convPromptInputRef.current, next);
    setConvPromptText(next);
  };
  const resetConversationLessState = () => {
    setSessionViewScrollOffset(0);
    setSessionViewFollowMode(true);
    updateConvCountPrefix("");
    updateConvPromptMode("none");
    updateConvPromptText("");
    setConvSearchQuery(null);
    setConvSearchHighlightOn(true);
    setConvActiveMatchLine(null);
    setConvFilterPattern(null);
    setConvStatusMessage(null);
  };
  const [handoffConfirm, setHandoffConfirm] = useState<{
    session: AgentSession;
    label: string;
  } | null>(null);
  const handoffConfirmRef = useRef<{ session: AgentSession; label: string } | null>(null);
  const [pendingAttachAfterTurn, setPendingAttachAfterTurn] = useState<{
    sessionId: string;
    label: string;
  } | null>(null);
  const pendingAttachAfterTurnRef = useRef<{ sessionId: string; label: string } | null>(null);
  const autoAttachingRef = useRef(false);

  /**
   * Cross-view navigation (tab switch, jump to agent / team / channel, `Ctrl+]`, opening or closing
   * the full-screen conversation) closes the SOURCE view's transient inputs — reader / thread search
   * and filter prompts, count prefixes, the sidebar filter's typing mode, the custom `#channel`
   * editor and move mode — so no hidden input keeps owning the keyboard. Composer drafts are kept.
   */
  const closeTransientInputs = () => {
    if (convPromptModeRef.current !== "none") {
      updateConvPromptMode("none");
      updateConvPromptText("");
    }
    if (convCountPrefixRef.current) updateConvCountPrefix("");
    if (threadPromptModeRef.current !== "none") {
      updateThreadPromptMode("none");
      updateThreadPromptText("");
    }
    if (threadCountPrefixRef.current) updateThreadCountPrefix("");
    setFilterMode(false);
    if (composerEditingChannelRef.current) updateComposerEditingChannel(false);
    const move = moveModeRef.current;
    if (move) {
      followSessionIdRef.current = move.sessionId;
      updateMoveMode(null);
    }
  };
  /** Switches the top-level tab (always through {@link closeTransientInputs}). */
  const switchTab = (next: ActiveTab) => {
    closeTransientInputs();
    setActiveTab(next);
  };
  const updateFocusedSessionId = (next: string | null) => {
    if (next !== focusedSessionIdRef.current) closeTransientInputs();
    focusedSessionIdRef.current = next;
    setFocusedSessionId(next);
  };
  const updateHandoffConfirm = (next: { session: AgentSession; label: string } | null) => {
    handoffConfirmRef.current = next;
    setHandoffConfirm(next);
  };
  const updatePendingAttachAfterTurn = (next: { sessionId: string; label: string } | null) => {
    pendingAttachAfterTurnRef.current = next;
    setPendingAttachAfterTurn(next);
  };

  const updateComposerFocused = (next: boolean) => {
    composerFocusedRef.current = next;
    setComposerFocused(next);
  };
  const updateBoardComposerKind = (next: "board-reply" | "board-post") => {
    boardComposerKindRef.current = next;
  };
  const updateBoardThreadOpen = (next: boolean) => {
    boardThreadOpenRef.current = next;
    setBoardThreadOpen(next);
  };
  const openBoardThreadDrawer = (focusComposer = true) => {
    // A post that is still sending has no real thread yet: there is nothing to reply to, so its
    // thread never opens (from any entry: Enter, →, `r`, empty Enter in the composer).
    if (selectedThreadPendingRef.current) {
      setNotice({ level: "info", text: PENDING_POST_NOTICE });
      return;
    }
    updateBoardThreadOpen(true);
    setThreadStickToBottom(true);
    setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
    setBoardFocus("thread");
    updateBoardComposerKind("board-reply");
    updateComposerEditingChannel(false);
    updateComposerFocused(focusComposer);
  };
  const closeBoardThreadDrawer = (focusComposer = true) => {
    updateBoardThreadOpen(false);
    setBoardFocus("messages");
    setThreadFollowMode(false);
    setThreadStatusMessage(null);
    updateThreadPromptMode("none");
    updateThreadPromptText("");
    updateBoardComposerKind("board-post");
    updateComposerEditingChannel(false);
    updateComposerFocused(focusComposer);
  };
  const updateComposerText = (next: string, keyOverride?: string | null) => {
    const key = keyOverride !== undefined ? keyOverride : activeDraftKeyRef.current;
    if (!key) {
      composerTextRef.current = "";
      return;
    }
    const prevMap = composerDraftsRef.current;
    let nextMap: Record<string, string>;
    if (next === "") {
      if (!(key in prevMap)) {
        if (key === activeDraftKeyRef.current) {
          composerTextRef.current = "";
          syncTextareaValue(composerTextareaRef.current, "");
        }
        return;
      }
      nextMap = { ...prevMap };
      delete nextMap[key];
    } else {
      nextMap = { ...prevMap, [key]: next };
    }
    composerDraftsRef.current = nextMap;
    if (key === activeDraftKeyRef.current) {
      composerTextRef.current = next;
      syncTextareaValue(composerTextareaRef.current, next);
    }
    setComposerDrafts(nextMap);
  };
  const syncActiveDraftKey = (nextKey: string | null) => {
    activeDraftKeyRef.current = nextKey;
    const nextVal = nextKey ? (composerDraftsRef.current[nextKey] ?? "") : "";
    composerTextRef.current = nextVal;
    syncTextareaValue(composerTextareaRef.current, nextVal);
  };
  const updateComposerChannel = (next: string) => {
    composerChannelRef.current = next;
    syncInputValue(channelInputRef.current, next);
    setComposerChannel(next);
  };
  const updateComposerEditingChannel = (next: boolean) => {
    composerEditingChannelRef.current = next;
    setComposerEditingChannel(next);
  };
  const updateMentionSelectedIdx = (next: number) => {
    mentionSelectedIdxRef.current = next;
    setMentionSelectedIdx(next);
  };
  const updateMentionDismissedStart = (next: number | null) => {
    mentionDismissedStartRef.current = next;
    setMentionDismissedStart(next);
  };
  const clearComposerDraft = () => {
    updateComposerText("");
    updateComposerEditingChannel(false);
    updateMentionSelectedIdx(0);
    mentionNavigatedRef.current = false;
    updateMentionDismissedStart(null);
  };
  const unfocusComposer = () => {
    updateComposerFocused(false);
    updateComposerEditingChannel(false);
    updateMentionSelectedIdx(0);
    mentionNavigatedRef.current = false;
    updateMentionDismissedStart(null);
  };
  const [modal, setModal] = useState<ActiveModal>(null);
  const promptedInitialBoardSetupRef = useRef(false);
  // Transient notices render as top-right toasts (never replacing the footer hints). Each toast
  // auto-expires (errors stay longest); `setNotice(null)` dismisses all of them.
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const toastSeqRef = useRef(0);
  const notice: NoticeState | null = toasts.at(-1) ?? null;
  const setNotice = (next: NoticeState | null) => {
    if (next && (next.level === "warn" || next.level === "error")) {
      trackAnalytics({
        type: "friction.toast",
        tone: next.level,
        category: categorizeToastMessage(next.text),
      });
    }
    const timers = toastTimersRef.current;
    if (!next) {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      setToasts((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const id = `toast-${++toastSeqRef.current}`;
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, TOAST_TTL_MS[next.level]),
    );
    setToasts((prev) => {
      // Re-posting the same text just refreshes it (moves it to the newest slot).
      const kept = prev.filter((t) => !(t.text === next.text && t.level === next.level));
      const out = [...kept, { id, level: next.level, text: next.text }];
      for (const dropped of out.slice(0, Math.max(0, out.length - TOAST_MAX))) {
        const timer = timers.get(dropped.id);
        if (timer) clearTimeout(timer);
        timers.delete(dropped.id);
      }
      return out.slice(-TOAST_MAX);
    });
  };
  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  // Appearance (theme / reduced motion) changes from Settings bump this epoch so the whole tree
  // re-renders (and memoised panes remount) with the new palette.
  const [themeEpoch, setThemeEpoch] = useState(0);
  const [reducedMotion, setReducedMotionState] = useState(() => isReducedMotion());
  const handleAppearanceChange = (prefs: AppearancePrefs) => {
    if (typeof prefs.theme === "string" && prefs.theme !== getActiveThemeName()) applyTheme(prefs.theme);
    if (typeof prefs.reducedMotion === "boolean") setReducedMotion(prefs.reducedMotion);
    // Starts / stops the shared spinner interval (it never runs with reduced motion on).
    setReducedMotionState(isReducedMotion());
    setThemeEpoch((n) => n + 1);
  };

  // Command palette (`:` in keys mode, `Ctrl+O` anywhere)
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteOpenRef = useRef(false);
  const updatePaletteOpen = (next: boolean) => {
    paletteOpenRef.current = next;
    setPaletteOpen(next);
  };

  // `Ctrl+]` / palette jump target that must stay visible even when the `/` filter hides it.
  const [revealSessionId, setRevealSessionId] = useState<string | null>(null);
  const revealSessionIdRef = useRef<string | null>(null);
  const updateRevealSessionId = (next: string | null) => {
    revealSessionIdRef.current = next;
    setRevealSessionId(next);
  };
  const [pluginComponent, setPluginComponent] = useState<ComponentType<PluginViewProps> | null>(
    null,
  );

  // Prompt for Vercel Board setup automatically on hq2 launch if no board is configured yet
  useEffect(() => {
    if (promptedInitialBoardSetupRef.current) return;
    if (snapshot.boardConfigured) {
      promptedInitialBoardSetupRef.current = true;
      return;
    }
    if (snapshot.boardAuth && snapshot.boardAuth.state !== "ready") {
      promptedInitialBoardSetupRef.current = true;
      setModal((prev) => prev ?? { kind: "settings", section: "board", focus: "content" });
    }
  }, [snapshot.boardConfigured, snapshot.boardAuth]);

  const refreshTemplates = async (repoRootOverride?: string) => {
    const targetRepo = repoRootOverride ?? props.cwd;
    if (props.backend.listAllTemplates) {
      const res = await props.backend.listAllTemplates(targetRepo);
      setAllTemplates(res);
      setTemplates(res.team);
      return;
    }
    const list = await props.backend.listTemplates(targetRepo);
    setTemplates(list);
    setAllTemplates({ team: list, system: [] });
  };

  // Initial load + live event subscription
  useEffect(() => {
    let alive = true;
    // A busy board sends a `board.activity` event per message; refreshing the thread list
    // on each one starts a burst of CLI calls in the daemon. Refresh at most every 5s.
    const refreshBoardThreads = createTrailingThrottle(() => {
      void props.backend
        .listBoardThreads()
        .then((list) => {
          if (alive) setBoardThreads(list);
        })
        .catch(() => {});
    }, BOARD_THREADS_REFRESH_MS);
    const refresh = () => {
      void props.backend
        .getSnapshot()
        .then((snap) => {
          if (alive) setSnapshot(snap);
        })
        .catch(() => {});
    };

    refresh();
    void refreshTemplates().catch(() => {});

    const unsub = props.backend.subscribe((evt) => {
      if (!alive) return;
      if (evt.type === "snapshot") {
        setSnapshot(evt.snapshot);
      } else if (evt.type === "session.updated") {
        setSnapshot((prev) => {
          if (evt.session.kind === "assistant") {
            return {
              ...prev,
              assistant: prev.assistant
                ? { ...prev.assistant, session: evt.session }
                : {
                    config: { harness: evt.session.harness, enabled: true },
                    bugReportRepo: "expect2/hq2",
                    session: evt.session,
                  },
            };
          }
          const exists = prev.sessions.some((s) => s.id === evt.session.id);
          const sessions = exists
            ? prev.sessions.map((s) => (s.id === evt.session.id ? evt.session : s))
            : [...prev.sessions, evt.session];
          return { ...prev, sessions };
        });
      } else if (evt.type === "session.removed") {
        setSnapshot((prev) => ({
          ...prev,
          sessions: prev.sessions.filter((s) => s.id !== evt.sessionId),
        }));
        const removedKey = `agent:${evt.sessionId}`;
        if (removedKey in composerDraftsRef.current) {
          const nextDrafts = { ...composerDraftsRef.current };
          delete nextDrafts[removedKey];
          composerDraftsRef.current = nextDrafts;
          setComposerDrafts(nextDrafts);
        }
      } else if (evt.type === "team.updated") {
        setSnapshot((prev) => {
          const exists = prev.teams.some((t) => t.id === evt.team.id);
          const teams = exists
            ? prev.teams.map((t) => (t.id === evt.team.id ? evt.team : t))
            : [...prev.teams, evt.team];
          return { ...prev, teams };
        });
      } else if (evt.type === "team.removed") {
        setSnapshot((prev) => ({
          ...prev,
          teams: prev.teams.filter((t) => t.id !== evt.teamId),
        }));
        const removedKey = `team:${evt.teamId}`;
        if (removedKey in composerDraftsRef.current) {
          const nextDrafts = { ...composerDraftsRef.current };
          delete nextDrafts[removedKey];
          composerDraftsRef.current = nextDrafts;
          setComposerDrafts(nextDrafts);
        }
      } else if (evt.type === "notice") {
        setNotice({ level: evt.level, text: evt.text });
      } else if (evt.type === "board.activity") {
        refreshBoardThreads();
        const curThreadId = activeThreadIdRef.current;
        if (
          curThreadId &&
          !curThreadId.startsWith(OPTIMISTIC_ID_PREFIX) &&
          (threadFollowModeRef.current || evt.threadId === curThreadId)
        ) {
          void props.backend
            .readBoardThread(curThreadId)
            .then((thread) => {
              if (alive && thread) setActiveThread(thread);
            })
            .catch(() => {});
        }
      }
    });

    return () => {
      alive = false;
      refreshBoardThreads.cancel();
      unsub();
    };
  }, [props.backend, props.cwd]);

  // ONE attention set ("needs you") drives the header count, `Ctrl+]` cycling and the sidebar group.
  // The Assistant's own question / permission card counts too (one Assistant item at most).
  const assistantInteractionPending = Boolean(
    assistantTranscript?.pendingInteraction &&
      snapshot.assistant?.session &&
      assistantTranscript.sessionId === snapshot.assistant.session.id,
  );
  const attentionItems = useMemo(
    () =>
      getAttentionItems(
        {
          sessions: snapshot.sessions,
          assistant: snapshot.assistant,
          pendingNotificationAuthRequests: snapshot.pendingNotificationAuthRequests,
        },
        undefined,
        { assistantInteractionPending },
      ),
    [snapshot.sessions, snapshot.assistant, snapshot.pendingNotificationAuthRequests, assistantInteractionPending],
  );
  const needsYouSessionIds = useMemo(
    () => attentionItems.flatMap((it) => (it.kind === "session" ? [it.sessionId] : [])),
    [attentionItems],
  );
  const revealSessionIds = useMemo(
    () => (revealSessionId ? new Set([revealSessionId]) : undefined),
    [revealSessionId],
  );

  // Build unified left pane rows ("Needs you" group + Team header row + sorted members + sorted Standalone agents)
  const leftRows = useMemo<LeftRow[]>(
    () =>
      buildLeftRows({
        teams: snapshot.teams,
        sessions: snapshot.sessions,
        filterQuery,
        moveMode,
        needsYouSessionIds,
        revealSessionIds,
      }),
    [snapshot.teams, snapshot.sessions, filterQuery, moveMode, needsYouSessionIds, revealSessionIds],
  );

  // Keep selection following a recently moved agent or pinned across background re-sorts
  useEffect(() => {
    const followId = followSessionIdRef.current;
    if (followId) {
      const idx = leftRows.findIndex((r) => r.kind === "agent" && r.session.id === followId);
      if (idx >= 0) {
        selectedRowIdRef.current = leftRows[idx]!.id;
        setSelectedRowIdx(idx);
        followSessionIdRef.current = null;
        return;
      }
    }
    if (moveMode) return;
    const pinnedId = selectedRowIdRef.current;
    if (pinnedId) {
      const idx = leftRows.findIndex((r) => r.id === pinnedId);
      if (idx >= 0 && idx !== selectedRowIdx) {
        setSelectedRowIdx(idx);
      }
    }
  }, [leftRows, moveMode]);

  // The working screens always use the compact 1-row header.
  const headerRows = 1;

  const moveRowIdx = moveMode
    ? leftRows.findIndex((r) => r.kind === "agent" && r.session.id === moveMode.sessionId)
    : -1;
  const clampedRowIdx =
    moveRowIdx >= 0 ? moveRowIdx : Math.min(selectedRowIdx, Math.max(0, leftRows.length - 1));
  const selectedRow = leftRows[clampedRowIdx];
  const selectRowIndex = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(Math.max(0, leftRows.length - 1), nextIdx));
    const nextRow = leftRows[clamped];
    selectedRowIdRef.current = nextRow?.id ?? null;
    // A `Ctrl+]` / palette reveal only lasts while its row stays selected.
    const reveal = revealSessionIdRef.current;
    if (reveal && nextRow?.id !== `agent:${reveal}`) updateRevealSessionId(null);
    if (!focusedSessionIdRef.current) {
      const nextKey =
        nextRow?.kind === "agent"
          ? `agent:${nextRow.session.id}`
          : nextRow?.kind === "team" && props.backend.postBoardMessage
            ? `team:${nextRow.team.id}`
            : null;
      syncActiveDraftKey(nextKey);
    }
    setSelectedRowIdx(clamped);
  };
  // Agents-tab body height (between the 1-row app header and the 1-row footer). The sidebar does
  // its own grouping / windowing (see `shell/sidebar-layout.ts`); selection stays a `leftRows` index.
  const agentsBodyRows = Math.max(4, rows - headerRows - 1);
  const showAgentsWelcome = snapshot.sessions.length === 0 && snapshot.teams.length === 0;

  const focusedSession = useMemo(
    () => (focusedSessionId ? snapshot.sessions.find((s) => s.id === focusedSessionId) ?? null : null),
    [focusedSessionId, snapshot.sessions],
  );
  const focusedSessionTeam = useMemo(
    () =>
      focusedSession?.teamId
        ? snapshot.teams.find((t) => t.id === focusedSession.teamId)
        : undefined,
    [focusedSession, snapshot.teams],
  );

  // Close SessionView if the session was removed
  useEffect(() => {
    if (focusedSessionId && !focusedSession) {
      updateFocusedSessionId(null);
    }
  }, [focusedSessionId, focusedSession]);

  // Helper: safely open native CLI in tmux (guards busy stream sessions from accidental interruption!)
  const runTmuxAttach = (session: AgentSession, allowInterrupt?: boolean) => {
    updateHandoffConfirm(null);
    updatePendingAttachAfterTurn(null);
    updateFocusedSessionId(null);
    updateAgentsFocus("list");
    updateComposerFocused(false);
    const callAttach = allowInterrupt
      ? () => props.backend.attachSession(session, { allowInterrupt: true })
      : () => props.backend.attachSession(session);
    void app.suspendTerminal(callAttach).catch((err) => {
      setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    });
  };

  const requestTmuxAttach = (session: AgentSession) => {
    const isBusyStream =
      session.runtimeMode === "protocol" &&
      (session.status === "working" || session.status === "waiting_for_input");
    if (!isBusyStream) {
      runTmuxAttach(session);
      return;
    }
    updateHandoffConfirm({
      session,
      label: session.title || session.name,
    });
  };

  // Auto-attach to native tmux CLI the instant a waited-on turn finishes
  useEffect(() => {
    const pending = pendingAttachAfterTurn;
    if (!pending) return;
    const target = snapshot.sessions.find((s) => s.id === pending.sessionId);
    if (!target) {
      updatePendingAttachAfterTurn(null);
      return;
    }
    const stillBusy =
      target.runtimeMode === "protocol" &&
      (target.status === "working" || target.status === "waiting_for_input");
    if (stillBusy || autoAttachingRef.current) return;

    autoAttachingRef.current = true;
    updatePendingAttachAfterTurn(null);
    updateHandoffConfirm(null);
    updateFocusedSessionId(null);
    setNotice({
      level: "info",
      text: `Turn finished — opening native CLI for "${target.title || target.name}"...`,
    });
    void app
      .suspendTerminal(() => props.backend.attachSession(target))
      .catch((err) => {
        setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        autoAttachingRef.current = false;
      });
  }, [snapshot.sessions, pendingAttachAfterTurn, app, props.backend]);

  const visibleAgentSession = focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : null);

  /**
   * Select a session's sidebar row on the Agents tab (list focus). If the `/` filter hides it, the
   * session is revealed (filter text + composer drafts stay intact) until selection moves away.
   */
  const jumpToSession = (sessionId: string) => {
    switchTab("agents");
    updateFocusedSessionId(null);
    updateAgentsFocus("list");
    updateComposerFocused(false);
    const idx = leftRows.findIndex((r) => r.kind === "agent" && r.session.id === sessionId);
    if (idx >= 0) {
      selectRowIndex(idx);
      return;
    }
    selectedRowIdRef.current = `agent:${sessionId}`;
    followSessionIdRef.current = sessionId;
    updateRevealSessionId(sessionId);
  };

  /** `Ctrl+]`: cycle through the attention set (the same list the header counts). */
  const cycleAttention = (): boolean => {
    if (attentionItems.length === 0) {
      setNotice({ level: "info", text: "Nothing needs you right now." });
      return false;
    }
    const curKey =
      activeTab === "assistant"
        ? "assistant"
        : activeTab === "agents" && visibleAgentSession
          ? `session:${visibleAgentSession.id}`
          : null;
    const curIdx = curKey ? attentionItems.findIndex((it) => attentionItemKey(it) === curKey) : -1;
    const next = attentionItems[(curIdx + 1) % attentionItems.length]!;
    if (next.kind === "assistant") {
      switchTab("assistant");
      updateFocusedSessionId(null);
      // Keys mode so the approval keys (y / a / n) work once the request is armed.
      updateComposerFocused(false);
      return true;
    }
    jumpToSession(next.sessionId);
    return true;
  };

  // Unified Protocol/Conversation Transcript polling (ALWAYS structured view, NEVER raw PTY!)
  useEffect(() => {
    if (activeTab !== "agents" || !visibleAgentSession) {
      setActiveTranscript(null);
      return;
    }
    let alive = true;
    const sessionId = visibleAgentSession.id;
    const maxItems = focusedSession ? 200 : 80;

    const pull = () => {
      if (props.backend.getTranscript) {
        void props.backend
          .getTranscript(sessionId, maxItems)
          .then((snap) => {
            if (alive) setActiveTranscript(snap);
          })
          .catch(() => {});
      } else {
        // Fallback adapter for legacy/mock backends that only provide `capturePane`
        void props.backend
          .capturePane(sessionId, focusedSession ? 400 : Math.max(24, rows - 8))
          .then((text) => {
            if (!alive) return;
            const cleaned = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim();
            setActiveTranscript({
              sessionId,
              items: cleaned
                ? [{ id: "legacy-1", kind: "assistant", text: cleaned }]
                : [],
              queuedMessages: [],
            });
          })
          .catch(() => {});
      }
    };
    pull();
    const timer = setInterval(pull, captureIntervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeTab, visibleAgentSession?.id, Boolean(focusedSession), captureIntervalMs, rows, props.backend]);

  // Assistant transcript polling when Assistant tab is active
  useEffect(() => {
    if (activeTab !== "assistant" || !props.backend.getAssistantTranscript) {
      return;
    }
    let alive = true;
    const pull = () => {
      void props.backend
        .getAssistantTranscript!(160)
        .then((snap) => {
          if (alive) setAssistantTranscript(snap);
        })
        .catch(() => {});
    };
    pull();
    const timer = setInterval(pull, captureIntervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeTab, snapshot.assistant?.session?.id, captureIntervalMs, props.backend]);

  // Single shared animation clock (110ms) — runs ONLY while something on screen is actively animating!
  const hasPendingOptimisticBoard =
    optimisticPosts.length > 0 || Object.values(optimisticReplies).some((list) => list.length > 0);
  const hasAnyAnimation =
    Boolean(activeTranscript?.activeAction) ||
    Boolean(assistantTranscript?.activeAction) ||
    snapshot.sessions.some((s) => s.status === "working") ||
    snapshot.assistant?.session?.status === "working" ||
    Boolean(pendingAttachAfterTurn) ||
    hasPendingOptimisticBoard ||
    (activeTab === "board" && (loadingBoard || loadingThread));
  useEffect(() => {
    // Reduced motion: no animation clock at all (spinners render their static glyph).
    if (!hasAnyAnimation || reducedMotion) return;
    const timer = setInterval(() => {
      setSpinnerFrame((f) => (f + 1) % 240);
    }, 110);
    return () => clearInterval(timer);
  }, [hasAnyAnimation, reducedMotion]);

  const effectiveTranscript = useMemo<SessionTranscriptSnapshot>(() => {
    const base: SessionTranscriptSnapshot =
      activeTranscript && visibleAgentSession && activeTranscript.sessionId === visibleAgentSession.id
        ? activeTranscript
        : {
            sessionId: visibleAgentSession?.id ?? "",
            items: [],
            queuedMessages: [],
          };
    if (visibleAgentSession?.status === "working" && !base.activeAction) {
      return {
        ...base,
        activeAction: "Working",
        turnStartedAt: base.turnStartedAt ?? visibleAgentSession.lastActivityAt,
      };
    }
    return base;
  }, [activeTranscript, visibleAgentSession]);

  // Narrow terminals show ONE Agents pane at a time (list OR conversation) instead of squeezing a
  // >=34-col rail next to a tiny transcript. `leftWidth` is the rail width actually rendered and
  // `paneLeftWidth` is what the right-hand pane must subtract (0 when it is shown alone).
  const narrowLayout = columns < NARROW_LAYOUT_COLUMNS;
  const narrowShowsList = narrowLayout && agentsFocus === "list" && !focusedSessionId;
  const wideLeftWidth = Math.max(34, Math.min(48, Math.floor(columns * 0.36)));
  const leftWidth = narrowLayout ? (narrowShowsList ? columns : 0) : wideLeftWidth;
  const paneLeftWidth = narrowLayout ? 0 : wideLeftWidth;
  // Conversation lines are built 1 column narrower than the viewport: ConversationViewport draws a
  // 1-column scrollbar when the transcript overflows. The preview pane is borderless and padded
  // 1 column each side, so the viewport is `pane − 2` wide and lines are built at `pane − 3`.
  const previewContentWidth = Math.max(20, columns - paneLeftWidth - 3);
  const fullScreenContentWidth = Math.max(20, columns - 5);

  const activeTranscriptAnimated = hasAnimatedTranscriptContent(effectiveTranscript);
  const activeTranscriptSpinnerFrame = activeTranscriptAnimated ? spinnerFrame : 0;

  const previewConversationLines = useMemo(
    () =>
      !focusedSession && visibleAgentSession
        ? buildConversationRenderLines(effectiveTranscript, previewContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame: activeTranscriptSpinnerFrame,
          })
        : [],
    [
      focusedSession,
      visibleAgentSession,
      effectiveTranscript,
      previewContentWidth,
      verboseTranscript,
      activeTranscriptSpinnerFrame,
    ],
  );

  const sessionViewLines = useMemo(
    () =>
      focusedSession
        ? buildConversationRenderLines(effectiveTranscript, fullScreenContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame: activeTranscriptSpinnerFrame,
          })
        : [],
    [
      focusedSession,
      effectiveTranscript,
      fullScreenContentWidth,
      verboseTranscript,
      activeTranscriptSpinnerFrame,
    ],
  );

  // Reset conversation `less` scroll/search/filter state when switching to a different agent
  useEffect(() => {
    resetConversationLessState();
  }, [visibleAgentSession?.id]);

  // Filtered lines + search match indices for the active agent conversation (Preview OR Full-Screen)
  const rawActiveConvLines = focusedSession ? sessionViewLines : previewConversationLines;
  const filteredActiveConvLines = useMemo(
    () => filterConversationLines(rawActiveConvLines, convFilterPattern),
    [rawActiveConvLines, convFilterPattern],
  );
  const convMatchIndices = useMemo(
    () => findMatchingConversationLineIndices(filteredActiveConvLines, convSearchQuery),
    [filteredActiveConvLines, convSearchQuery],
  );
  const convMatchLineSet = useMemo(
    () => new Set(convMatchIndices),
    [convMatchIndices],
  );

  const effectiveAssistantTranscript = useMemo<SessionTranscriptSnapshot>(() => {
    const asstSession = snapshot.assistant?.session;
    // A transcript for ANOTHER session (the Assistant was replaced; the new read is in flight) may
    // keep its history TEXT on screen, but nothing live: its pending interaction, plan, active
    // action and queue are dropped, and it keeps its own `sessionId` so the request resolver
    // refuses anything it might still carry.
    const matches = Boolean(assistantTranscript && (!asstSession || assistantTranscript.sessionId === asstSession.id));
    const base: SessionTranscriptSnapshot =
      assistantTranscript && matches
        ? assistantTranscript
        : assistantTranscript && assistantTranscript.items.length > 0
          ? stripLiveTranscriptState(assistantTranscript)
          : {
              sessionId: asstSession?.id ?? "",
              items: [],
              queuedMessages: [],
            };
    if (!matches && assistantTranscript && assistantTranscript.items.length > 0) return base;
    if (asstSession?.status === "working" && !base.activeAction) {
      return {
        ...base,
        activeAction: "Working",
        turnStartedAt: base.turnStartedAt ?? asstSession.lastActivityAt,
      };
    }
    return base;
  }, [assistantTranscript, snapshot.assistant?.session]);

  const assistantTranscriptAnimated = hasAnimatedTranscriptContent(effectiveAssistantTranscript);
  const assistantSpinnerFrame = assistantTranscriptAnimated ? spinnerFrame : 0;

  const assistantViewLines = useMemo(
    () =>
      activeTab === "assistant"
        ? buildConversationRenderLines(effectiveAssistantTranscript, fullScreenContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame: assistantSpinnerFrame,
          })
        : [],
    [
      activeTab,
      effectiveAssistantTranscript,
      fullScreenContentWidth,
      verboseTranscript,
      assistantSpinnerFrame,
    ],
  );

  // Team Row Board Peek when a Team header row is selected
  useEffect(() => {
    if (activeTab !== "agents" || selectedRow?.kind !== "team") return;
    let alive = true;
    const channel = selectedRow.team.boardChannel;
    void props.backend
      .listBoardThreads(channel)
      .then((list) => {
        if (alive) setTeamPeekThreads(list);
      })
      .catch(() => {
        if (alive) setTeamPeekThreads([]);
      });
    return () => {
      alive = false;
    };
  }, [activeTab, selectedRow?.id, props.backend]);

  // Load Board channels & threads when Board tab is active
  const refreshBoardData = () => {
    setLoadingBoard(true);
    const channelsPromise = props.backend.listBoardChannels
      ? props.backend.listBoardChannels().catch(() => [] as string[])
      : Promise.resolve([] as string[]);
    const threadsPromise = props.backend.listBoardThreads().catch(() => [] as BoardThreadSummary[]);
    return Promise.all([channelsPromise, threadsPromise]).then(([chs, list]) => {
      setBoardChannels(chs);
      setBoardThreads(list);
      setLoadingBoard(false);
    });
  };

  useEffect(() => {
    if (activeTab !== "board") return;
    let alive = true;
    setLoadingBoard(true);
    const channelsPromise = props.backend.listBoardChannels
      ? props.backend.listBoardChannels().catch(() => [] as string[])
      : Promise.resolve([] as string[]);
    const threadsPromise = props.backend.listBoardThreads().catch(() => [] as BoardThreadSummary[]);
    void Promise.all([channelsPromise, threadsPromise]).then(([chs, list]) => {
      if (!alive) return;
      setBoardChannels(chs);
      setBoardThreads(list);
      setLoadingBoard(false);
    });
    return () => {
      alive = false;
    };
  }, [activeTab, props.backend]);

  const mergedBoardThreads = useMemo<BoardThreadSummary[]>(() => {
    const serverWithPendingReplies = boardThreads.map((th) => {
      const pending = optimisticReplies[th.id];
      if (!pending || pending.length === 0) return th;
      const latest = pending[pending.length - 1]!;
      return {
        ...th,
        replyCount: th.replyCount + pending.length,
        preview: latest.text.replace(/\s+/g, " ").trim().slice(0, 140),
        updatedAt: latest.createdAt,
      };
    });
    if (optimisticPosts.length === 0) return serverWithPendingReplies;
    return [...optimisticPosts.map((p) => p.summary), ...serverWithPendingReplies];
  }, [boardThreads, optimisticPosts, optimisticReplies]);

  const mergedTeamPeekThreads = useMemo<BoardThreadSummary[]>(() => {
    if (selectedRow?.kind !== "team") return teamPeekThreads;
    const teamCh = selectedRow.team.boardChannel.trim().replace(/^#/, "");
    const pendingForTeam = optimisticPosts
      .filter((p) => p.summary.channel.trim().replace(/^#/, "") === teamCh)
      .map((p) => p.summary);
    if (pendingForTeam.length === 0) return teamPeekThreads;
    return [...pendingForTeam, ...teamPeekThreads];
  }, [selectedRow, teamPeekThreads, optimisticPosts]);

  const knownBoardChannels = useMemo(
    () => [...boardChannels, ...snapshot.teams.map((t) => t.boardChannel)],
    [boardChannels, snapshot.teams],
  );
  const channelItems = useMemo(
    () => buildChannelItems(knownBoardChannels, mergedBoardThreads),
    [knownBoardChannels, mergedBoardThreads],
  );
  const postableChannels = useMemo(() => {
    const set = new Set<string>(["general", "decisions"]);
    for (const ch of knownBoardChannels) {
      const clean = ch.trim().replace(/^#/, "");
      if (clean) set.add(clean);
    }
    for (const th of mergedBoardThreads) {
      const clean = th.channel.trim().replace(/^#/, "");
      if (clean) set.add(clean);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [knownBoardChannels, mergedBoardThreads]);

  const foundChannelIdx = channelItems.findIndex((item) => item.key === selectedChannelKeyState);
  const clampedChannelIdx = foundChannelIdx >= 0 ? foundChannelIdx : 0;
  const selectedChannelKey = channelItems[clampedChannelIdx]?.key ?? BOARD_CHANNEL_ALL;
  const visibleBoardThreads = useMemo(
    () => filterThreadsForChannel(mergedBoardThreads, selectedChannelKey),
    [mergedBoardThreads, selectedChannelKey],
  );
  const clampedThreadIdx = Math.min(selectedThreadIdx, Math.max(0, visibleBoardThreads.length - 1));
  const selectedThreadSummary = visibleBoardThreads[clampedThreadIdx];
  const postTargetChannel = resolvePostTargetChannel(selectedChannelKey, selectedThreadSummary);
  // The selected Board thread is an optimistic post that is still sending (no real id yet).
  const selectedThreadPending = Boolean(selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX));
  const selectedThreadPendingRef = useRef(false);
  selectedThreadPendingRef.current = selectedThreadPending;
  const isSpecificBoardChannel =
    selectedChannelKey !== BOARD_CHANNEL_ALL && selectedChannelKey !== BOARD_CHANNEL_DECISIONS;

  // Keep composerChannel synced whenever switching channels or when default postTargetChannel resolves
  useEffect(() => {
    if (isSpecificBoardChannel) {
      updateComposerChannel(selectedChannelKey);
    } else {
      updateComposerChannel(postTargetChannel);
    }
  }, [selectedChannelKey, isSpecificBoardChannel, postTargetChannel]);

  // Selection moved onto a still-sending post while the drawer was open (arrow keys): close it.
  useEffect(() => {
    if (boardThreadOpen && selectedThreadPending) closeBoardThreadDrawer(false);
  }, [boardThreadOpen, selectedThreadPending]);

  // Close Thread Drawer automatically if the open channel has no messages left
  useEffect(() => {
    if (boardThreadOpen && !selectedThreadSummary) {
      updateBoardThreadOpen(false);
      setBoardFocus("messages");
    }
  }, [boardThreadOpen, selectedThreadSummary]);

  const mergedActiveThread = useMemo<BoardThread | null>(() => {
    if (selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
      const opt = optimisticPosts.find((p) => p.tempId === selectedThreadSummary.id);
      if (!opt) return null;
      return {
        root: opt.root,
        replies: optimisticReplies[opt.tempId] ?? [],
      };
    }
    if (!activeThread) return null;
    const pending = optimisticReplies[activeThread.root.id];
    if (!pending || pending.length === 0) return activeThread;
    return {
      ...activeThread,
      replies: [...activeThread.replies, ...pending],
    };
  }, [selectedThreadSummary?.id, activeThread, optimisticPosts, optimisticReplies]);

  // Always-open composer target derived from current view & selection
  const isAssistantConfigured = Boolean(
    snapshot.assistant?.config.harness && snapshot.assistant.config.enabled !== false,
  );
  const isBoardReady =
    snapshot.boardConfigured && (!snapshot.boardAuth || snapshot.boardAuth.state === "ready");
  const effectiveComposerMode:
    | "none"
    | "agent"
    | "assistant"
    | "team-post"
    | "board-reply"
    | "board-post" =
    activeTab === "agents"
      ? focusedSession
        ? "agent"
        : selectedRow?.kind === "agent"
          ? "agent"
          : selectedRow?.kind === "team" && props.backend.postBoardMessage
            ? "team-post"
            : "none"
      : activeTab === "assistant"
        ? isAssistantConfigured
          ? "assistant"
          : "none"
        : activeTab === "board" && isBoardReady
          ? boardThreadOpen && selectedThreadSummary
            ? "board-reply"
            : props.backend.postBoardMessage
              ? "board-post"
              : selectedThreadSummary
                ? "board-reply"
                : "none"
          : "none";

  // Per-conversation persistent draft key — switching agents/teams/channels/threads/tabs
  // automatically saves & restores each conversation's own independent draft text!
  const activeDraftKey: string | null =
    effectiveComposerMode === "agent"
      ? visibleAgentSession
        ? `agent:${visibleAgentSession.id}`
        : null
      : effectiveComposerMode === "team-post" && selectedRow?.kind === "team"
        ? `team:${selectedRow.team.id}`
        : effectiveComposerMode === "assistant"
          ? "assistant"
          : effectiveComposerMode === "board-reply" && selectedThreadSummary
            ? `board-reply:${selectedThreadSummary.id}`
            : effectiveComposerMode === "board-post"
              ? `board-post:${selectedChannelKey}`
              : null;
  activeDraftKeyRef.current = activeDraftKey;
  const composerText = activeDraftKey ? (composerDrafts[activeDraftKey] ?? "") : "";
  composerTextRef.current = composerText;

  // Reset transient @mention / channel-edit UI state whenever switching conversation contexts
  useEffect(() => {
    updateComposerEditingChannel(false);
    updateMentionSelectedIdx(0);
    mentionNavigatedRef.current = false;
    updateMentionDismissedStart(null);
  }, [activeDraftKey]);

  // Inline `@...` autocomplete for Board/Team + `/` slash commands & `@file` autocomplete for Agent/Assistant!
  const isMentionComposer =
    composerFocused &&
    (effectiveComposerMode === "board-reply" ||
      effectiveComposerMode === "board-post" ||
      effectiveComposerMode === "team-post") &&
    !composerEditingChannel;
  const isAgentAutocompleteComposer =
    composerFocused &&
    (effectiveComposerMode === "agent" || effectiveComposerMode === "assistant") &&
    !composerEditingChannel;
  const activeConversationTranscript =
    activeTab === "assistant" ? effectiveAssistantTranscript : effectiveTranscript;
  const activeConversationSession =
    activeTab === "assistant" ? snapshot.assistant?.session ?? null : visibleAgentSession;

  // Any overlay (modal incl. Help / Settings, palette, delete / handoff dialog) owns the keyboard.
  const overlayOpen = modal !== null || paletteOpen || Boolean(confirmDelete) || Boolean(handoffConfirm);

  // THE request that is on screen (`displayedRequest`, drawn by the views even beneath an overlay)
  // and THE request keys may answer right now (`activeRequest`, null while an overlay is open).
  // Rendering, arming, keyboard dispatch and footer hints all consume these — see
  // `shell/active-request.ts` for the visibility rules and the single priority table.
  const activeRequestInput: ActiveRequestInput = {
    activeTab: typeof activeTab === "string" ? activeTab : "plugin",
    overlayOpen,
    agents: {
      fullScreenSession: focusedSession,
      selectedSession: selectedRow?.kind === "agent" ? selectedRow.session : null,
      narrowLayout,
      paneFocus: agentsFocus,
      welcomeShown: showAgentsWelcome,
      attachQueued: Boolean(focusedSession && pendingAttachAfterTurn?.sessionId === focusedSession.id),
      interaction: effectiveTranscript.pendingInteraction ?? null,
      interactionSessionId: effectiveTranscript.sessionId,
      notificationAuthRequests: snapshot.pendingNotificationAuthRequests,
    },
    assistant: {
      configured: isAssistantConfigured,
      session: snapshot.assistant?.session ?? null,
      codeEdit: snapshot.assistant?.pendingCodeEditRequest ?? null,
      bugReport: snapshot.assistant?.pendingBugReportRequest ?? null,
      interaction: effectiveAssistantTranscript.pendingInteraction ?? null,
      interactionSessionId: effectiveAssistantTranscript.sessionId,
    },
  };
  const displayedRequest = resolveDisplayedRequest(activeRequestInput);
  const activeRequest = resolveActiveRequest(activeRequestInput);

  // Analytics: view transitions, request opened, overlay abandonment, and repeated no-op keys
  const classicView =
    typeof activeTab === "string"
      ? activeTab === "agents" && focusedSessionId
        ? "session"
        : activeTab === "board" && boardThreadOpen
          ? "board:thread"
          : activeTab
      : "plugin";
  const classicViewRef = useRef(classicView);
  classicViewRef.current = classicView;
  useEffect(() => {
    viewEnteredAtRef.current = effectiveAnalyticsEnabledRef.current ? Date.now() : null;
    const viewName = classicView;
    return () => {
      const enteredAt = viewEnteredAtRef.current;
      if (enteredAt !== null && effectiveAnalyticsEnabledRef.current) {
        trackAnalytics({
          type: "nav.view",
          view: viewName,
          dwellMs: Math.max(0, Date.now() - enteredAt),
        });
      }
    };
  }, [classicView]);

  const seenClassicOpenedReqsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!displayedRequest) return;
    if (seenClassicOpenedReqsRef.current.has(displayedRequest.key)) return;
    seenClassicOpenedReqsRef.current.add(displayedRequest.key);
    const requestKind =
      displayedRequest.kind === "assistant-code-edit"
        ? "assistant_edit"
        : displayedRequest.kind === "notification-auth"
          ? "notify_auth"
          : displayedRequest.kind === "interaction"
            ? displayedRequest.interaction.kind
            : null;
    if (requestKind) {
      trackAnalytics({
        type: "request.lifecycle",
        stage: "opened",
        requestKind,
        sessionId: "sessionId" in displayedRequest ? displayedRequest.sessionId : undefined,
      });
    }
  }, [displayedRequest?.key]);

  const classicPaletteOpenedAtRef = useRef<number | null>(null);
  useEffect(() => {
    classicPaletteOpenedAtRef.current = paletteOpen && effectiveAnalyticsEnabledRef.current ? Date.now() : null;
  }, [paletteOpen]);

  const confirmDeleteOpenedAtRef = useRef<number | null>(null);
  useEffect(() => {
    confirmDeleteOpenedAtRef.current = confirmDelete && effectiveAnalyticsEnabledRef.current ? Date.now() : null;
  }, [confirmDelete]);

  const handoffOpenedAtRef = useRef<number | null>(null);
  useEffect(() => {
    handoffOpenedAtRef.current = handoffConfirm && effectiveAnalyticsEnabledRef.current ? Date.now() : null;
  }, [handoffConfirm]);

  useEffect(() => {
    const prev = prevAnalyticsEnabledRef.current;
    if (prev === effectiveAnalyticsEnabled) return;
    prevAnalyticsEnabledRef.current = effectiveAnalyticsEnabled;
    if (!prev && effectiveAnalyticsEnabled) {
      const now = Date.now();
      sessionStartedAtRef.current = now;
      viewEnteredAtRef.current = now;
      if (paletteOpen) classicPaletteOpenedAtRef.current = now;
      if (confirmDelete) confirmDeleteOpenedAtRef.current = now;
      if (handoffConfirm) handoffOpenedAtRef.current = now;
      trackAnalytics({
        type: "ui.session",
        action: "start",
        cols: columnsRef.current,
        rows: rowsRef.current,
      });
    } else if (prev && !effectiveAnalyticsEnabled) {
      sessionStartedAtRef.current = null;
      viewEnteredAtRef.current = null;
      classicPaletteOpenedAtRef.current = null;
      confirmDeleteOpenedAtRef.current = null;
      handoffOpenedAtRef.current = null;
      const cur = classicNoopKeyRef.current;
      if (cur.timer) {
        clearTimeout(cur.timer);
        cur.timer = null;
      }
      cur.key = "";
      cur.view = "";
      cur.count = 0;
    }
  }, [effectiveAnalyticsEnabled, paletteOpen, confirmDelete, handoffConfirm]);

  const classicNoopKeyRef = useRef<{ key: string; view: string; count: number; timer: ReturnType<typeof setTimeout> | null }>({
    key: "",
    view: "",
    count: 0,
    timer: null,
  });
  const flushClassicNoopKey = () => {
    const cur = classicNoopKeyRef.current;
    if (cur.timer) {
      clearTimeout(cur.timer);
      cur.timer = null;
    }
    if (cur.count >= 2 && cur.key) {
      trackAnalytics({
        type: "friction.noop_key",
        key: cur.key,
        view: cur.view,
        repeatCount: cur.count,
      });
    }
    cur.key = "";
    cur.view = "";
    cur.count = 0;
  };
  const noteClassicNoopKey = (keyToken: string) => {
    const cur = classicNoopKeyRef.current;
    const curView = classicViewRef.current;
    if (cur.key === keyToken && cur.view === curView) {
      cur.count += 1;
    } else {
      flushClassicNoopKey();
      cur.key = keyToken;
      cur.view = curView;
      cur.count = 1;
    }
    if (cur.timer) clearTimeout(cur.timer);
    cur.timer = setTimeout(() => flushClassicNoopKey(), 1_500);
    cur.timer.unref?.();
  };
  useEffect(() => () => flushClassicNoopKey(), []);

  // Approval arming: ONE timer for the current `activeRequest.key`. It restarts whenever the
  // request is hidden or replaced (overlay open/close, narrow-layout pane switch, selection change,
  // a different request taking priority), so `APPROVAL_ARM_MS` always measures CONTINUOUS
  // on-screen, keyboard-answerable time (see `guardArmed` in the keyboard handler).
  const approvalArmRef = useRef<{ key: string | null; since: number }>({ key: null, since: 0 });
  if (approvalArmRef.current.key !== (activeRequest?.key ?? null)) {
    approvalArmRef.current = { key: activeRequest?.key ?? null, since: Date.now() };
  }
  const isApprovalArmed = (approvalKey: string): boolean => {
    const arm = approvalArmRef.current;
    return arm.key === approvalKey && Date.now() - arm.since >= APPROVAL_ARM_MS;
  };
  // Interaction-card navigation (highlighted option + detail scroll) belongs to ONE request: it
  // resets whenever `activeRequest.key` changes (like the arm timer). Moving it is never an answer.
  const cardNavRef = useRef<{ key: string | null } & InteractionCardNav>({ key: null, optionIdx: 0, detailOffset: 0 });
  const [, setCardNavEpoch] = useState(0);
  if (cardNavRef.current.key !== (activeRequest?.key ?? null)) {
    cardNavRef.current = { key: activeRequest?.key ?? null, optionIdx: 0, detailOffset: 0 };
  }
  const cardNav: InteractionCardNav = {
    optionIdx: cardNavRef.current.optionIdx,
    detailOffset: cardNavRef.current.detailOffset,
  };
  const updateCardNav = (patch: Partial<InteractionCardNav>) => {
    cardNavRef.current = { ...cardNavRef.current, ...patch };
    setCardNavEpoch((n) => n + 1);
  };
  const mentionTargetChannel =
    effectiveComposerMode === "board-reply"
      ? selectedThreadSummary?.channel
      : effectiveComposerMode === "team-post" && selectedRow?.kind === "team"
        ? selectedRow.team.boardChannel
        : composerChannel;
  const mentionCandidates = useMemo(
    () => buildMentionCandidates(snapshot.teams, snapshot.sessions, mentionTargetChannel),
    [snapshot.teams, snapshot.sessions, mentionTargetChannel],
  );
  const activeMentionQuery = useMemo(
    () => (isMentionComposer ? extractActiveMentionQuery(composerText) : null),
    [isMentionComposer, composerText],
  );
  const mentionSuggestions = useMemo(() => {
    if (!activeMentionQuery) return [];
    if (mentionDismissedStart === activeMentionQuery.startIdx) return [];
    return filterMentionCandidates(mentionCandidates, activeMentionQuery.query, 6);
  }, [activeMentionQuery, mentionDismissedStart, mentionCandidates]);
  const activeAgentAcQuery = useMemo(
    () => (isAgentAutocompleteComposer ? extractAgentAutocompleteQuery(composerText) : null),
    [isAgentAutocompleteComposer, composerText],
  );
  const agentAcSuggestions = useMemo(() => {
    if (!activeAgentAcQuery) return [];
    if (mentionDismissedStart === activeAgentAcQuery.startIdx) return [];
    return filterAgentAutocompleteCandidates(activeAgentAcQuery, {
      discoveredCommands: activeConversationTranscript.availableCommands,
      cwd: activeConversationSession?.cwd ?? props.cwd,
      limit: 6,
    });
  }, [
    activeAgentAcQuery,
    mentionDismissedStart,
    activeConversationTranscript.availableCommands,
    activeConversationSession?.cwd,
    props.cwd,
  ]);
  const agentAutocompleteState =
    activeAgentAcQuery && agentAcSuggestions.length > 0
      ? {
          kind: activeAgentAcQuery.kind,
          candidates: agentAcSuggestions,
          selectedIdx: mentionSelectedIdx,
        }
      : null;

  useEffect(() => {
    if (!activeMentionQuery && mentionDismissedStartRef.current !== null) {
      updateMentionDismissedStart(null);
    } else if (
      activeMentionQuery &&
      mentionDismissedStartRef.current !== null &&
      mentionDismissedStartRef.current !== activeMentionQuery.startIdx
    ) {
      updateMentionDismissedStart(null);
    }
  }, [activeMentionQuery?.startIdx, activeMentionQuery?.query]);

  useEffect(() => {
    activeThreadIdRef.current = selectedThreadSummary?.id ?? null;
    setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
    setThreadStickToBottom(true);
    updateThreadCountPrefix("");
    updateThreadPromptMode("none");
    updateThreadPromptText("");
    setThreadActiveMatchLine(null);
    setThreadFilterPattern(null);
    setThreadFollowMode(false);
    setThreadStatusMessage(null);
    if (activeTab !== "board" || !selectedThreadSummary) {
      setActiveThread(null);
      setLoadingThread(false);
      return;
    }
    if (selectedThreadSummary.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
      setLoadingThread(false);
      return;
    }
    let alive = true;
    setLoadingThread(true);
    void props.backend
      .readBoardThread(selectedThreadSummary.id)
      .then((thread) => {
        if (!alive) return;
        setActiveThread(thread);
        setLoadingThread(false);
      })
      .catch(() => {
        if (alive) setLoadingThread(false);
      });
    return () => {
      alive = false;
    };
  }, [activeTab, selectedThreadSummary?.id, props.backend]);

  useEffect(() => {
    threadFollowModeRef.current = threadFollowMode;
  }, [threadFollowMode]);

  // Resolve live "X is typing…" indicators for the active channel & open thread
  const boardTyping = useMemo(
    () =>
      resolveTypingAgentsForBoard({
        sessions: snapshot.sessions,
        teams: snapshot.teams,
        selectedChannelKey,
        visibleThreads: visibleBoardThreads,
        activeThread: mergedActiveThread,
      }),
    [snapshot.sessions, snapshot.teams, selectedChannelKey, visibleBoardThreads, mergedActiveThread],
  );
  const boardTypingRowCount = boardThreadOpen
    ? threadPromptMode === "none" && boardTyping.threadTypers.length > 0
      ? 1
      : 0
    : boardTyping.channelTypers.length > 0
      ? 1
      : 0;

  // Compute wrapped & filtered thread lines once so scrolling, search, and rendering stay 100% in sync
  const hasThreadInputBar =
    effectiveComposerMode === "board-reply" ||
    effectiveComposerMode === "board-post" ||
    threadPromptMode !== "none";
  const boardLayout = useMemo(() => {
    const base = computeBoardLayout(
      columns,
      rows,
      hasThreadInputBar,
      headerRows,
      0,
      boardThreadOpen,
    );
    const isBoardComposer =
      threadPromptMode === "none" &&
      (effectiveComposerMode === "board-reply" || effectiveComposerMode === "board-post") &&
      !composerEditingChannel;
    let extraRows = boardTypingRowCount;
    if (isBoardComposer) {
      const composerPaneW = boardThreadOpen ? base.threadWidth : base.messagesWidth;
      const composerLines = buildComposerDisplayLines(
        composerText,
        boardComposerTextWidth(composerPaneW),
        4,
        composerFocused,
      ).lines.length;
      const mentionPopupRows =
        composerFocused && mentionSuggestions.length > 0 ? mentionSuggestions.length + 3 : 0;
      extraRows += Math.max(0, composerLines - 1) + mentionPopupRows;
    }
    if (extraRows === 0) return base;
    return computeBoardLayout(
      columns,
      rows,
      hasThreadInputBar,
      headerRows,
      extraRows,
      boardThreadOpen,
    );
  }, [
    columns,
    rows,
    hasThreadInputBar,
    headerRows,
    boardThreadOpen,
    boardTypingRowCount,
    threadPromptMode,
    effectiveComposerMode,
    composerFocused,
    composerEditingChannel,
    composerText,
    mentionSuggestions.length,
  ]);
  // Panes the Board layout hides at the current width (channels rail below ~66 cols; the feed
  // behind an open thread drawer at ~80 cols). Focus must never move to a hidden pane.
  const boardChannelsHidden =
    computeBoardLayout(columns, rows, false, headerRows, 0, false).channelsWidth === 0;
  const boardFeedHiddenBehindDrawer =
    computeBoardLayout(columns, rows, false, headerRows, 0, true).messagesWidth === 0;
  const focusBoardPane = (target: BoardFocusPane) => {
    if (target === "channels" && boardChannelsHidden) {
      // No visible rail: close the drawer (moving "left") or stay on the feed.
      if (boardThreadOpenRef.current) closeBoardThreadDrawer(false);
      setBoardFocus("messages");
      return;
    }
    if (target === "messages" && boardThreadOpenRef.current && boardFeedHiddenBehindDrawer) {
      closeBoardThreadDrawer(false);
      return;
    }
    setBoardFocus(target);
  };

  const rawThreadLines = useMemo(
    () =>
      mergedActiveThread
        ? buildThreadRenderLines(mergedActiveThread, Math.max(20, boardLayout.threadWidth - 2))
        : [],
    [mergedActiveThread, boardLayout.threadWidth],
  );
  const filteredThreadLines = useMemo(
    () => filterThreadLines(rawThreadLines, threadFilterPattern),
    [rawThreadLines, threadFilterPattern],
  );
  const maxThreadScroll = Math.max(0, filteredThreadLines.length - boardLayout.maxThreadLines);
  const clampedThreadScroll =
    threadStickToBottom || threadFollowMode
      ? maxThreadScroll
      : Math.min(threadScrollOffset, maxThreadScroll);
  const threadMatchIndices = useMemo(
    () => findMatchingLineIndices(filteredThreadLines, threadSearchQuery),
    [filteredThreadLines, threadSearchQuery],
  );
  const threadMatchLineSet = useMemo(
    () => new Set(threadMatchIndices),
    [threadMatchIndices],
  );

  // Auto-scroll to bottom when new replies arrive while pinned at bottom or in Follow mode (`F`)
  useEffect(() => {
    if (threadStickToBottom || threadFollowMode) {
      setThreadScrollOffset(maxThreadScroll);
    }
  }, [threadStickToBottom, threadFollowMode, maxThreadScroll, filteredThreadLines.length]);

  // Load plugin client view component when a plugin tab is active
  useEffect(() => {
    if (typeof activeTab === "string") {
      setPluginComponent(null);
      return;
    }
    const reg = snapshot.pluginViews.find(
      (v) => v.pluginId === activeTab.pluginId && v.viewId === activeTab.viewId,
    );
    if (!reg) {
      setPluginComponent(null);
      return;
    }
    let alive = true;
    void loadPluginViewComponent(reg)
      .then((comp) => {
        if (alive) setPluginComponent(() => comp);
      })
      .catch(() => {
        if (alive) setPluginComponent(null);
      });
    return () => {
      alive = false;
    };
  }, [activeTab, snapshot.pluginViews]);

  const copyActiveContent = (mode: "latest" | "full") => {
    let text: string | null = null;
    let label = "";

    if (activeTab === "assistant") {
      text = formatTranscriptForCopy(effectiveAssistantTranscript.items, mode);
      label = mode === "full" ? "full Assistant conversation" : "latest Assistant response";
    } else if (activeTab === "board") {
      if (mergedActiveThread) {
        text = formatBoardThreadForCopy(mergedActiveThread);
        label = `thread #${mergedActiveThread.root.channel}`;
      } else if (selectedThreadSummary) {
        text = selectedThreadSummary.title;
        label = `thread summary`;
      }
    } else if (activeTab === "agents") {
      if (focusedSession || selectedRow?.kind === "agent") {
        const name = focusedSession?.name ?? (selectedRow?.kind === "agent" ? selectedRow.session.name : "agent");
        text = formatTranscriptForCopy(effectiveTranscript.items, mode);
        label = mode === "full" ? `full ${name} conversation` : `latest ${name} response`;
      } else if (selectedRow?.kind === "team") {
        if (selectedRow.team.context?.trim()) {
          text = selectedRow.team.context.trim();
          label = `team ${selectedRow.team.name} context`;
        } else if (mergedTeamPeekThreads[0]) {
          text = mergedTeamPeekThreads[0].title;
          label = `latest #${selectedRow.team.boardChannel} thread`;
        }
      }
    }

    if (!text) {
      setNotice({ level: "warn", text: "Nothing to copy in current view." });
      return;
    }

    const ok = app.copyText(text);
    setNotice(
      ok
        ? { level: "info", text: `Copied ${label} (${text.length} chars) to clipboard.` }
        : { level: "error", text: "Clipboard copy failed (pbcopy/wl-copy/xclip unavailable)." },
    );
  };

  const filterInputFocused = filterMode && modal === null && !paletteOpen;
  const threadPromptInputFocused =
    modal === null &&
    !paletteOpen &&
    activeTab === "board" &&
    boardFocus === "thread" &&
    threadPromptMode !== "none";
  const convPromptInputFocused =
    modal === null && !paletteOpen && activeTab === "agents" && convPromptMode !== "none";
  const composerOverlayBlocking =
    modal !== null ||
    paletteOpen ||
    filterMode ||
    Boolean(confirmDelete) ||
    Boolean(moveMode) ||
    Boolean(handoffConfirm) ||
    threadPromptMode !== "none" ||
    convPromptMode !== "none";
  const channelInputFocused =
    !composerOverlayBlocking &&
    effectiveComposerMode === "board-post" &&
    composerFocused &&
    composerEditingChannel;
  const composerInputFocused =
    !composerOverlayBlocking &&
    effectiveComposerMode !== "none" &&
    composerFocused &&
    !composerEditingChannel;

  const handleComposerChange = (next: string) => {
    updateComposerText(next);
    updateMentionSelectedIdx(0);
    mentionNavigatedRef.current = false;
    if (mentionDismissedStartRef.current !== null) {
      const nextQ =
        effectiveComposerMode === "board-reply" ||
        effectiveComposerMode === "board-post" ||
        effectiveComposerMode === "team-post"
          ? extractActiveMentionQuery(next)
          : effectiveComposerMode === "agent" || effectiveComposerMode === "assistant"
            ? extractAgentAutocompleteQuery(next)
            : null;
      if (!nextQ || nextQ.startIdx !== mentionDismissedStartRef.current) {
        updateMentionDismissedStart(null);
      }
    }
  };

  const applyPastedChunk = (raw: string) => {
    if (modal !== null || paletteOpenRef.current) return;

    if (filterMode) {
      const clean = sanitizePastedText(raw, { singleLine: true });
      if (clean && !insertTextAtCursor(filterInputRef.current, clean)) {
        setFilterQuery((q) => `${q}${clean}`);
      }
      return;
    }

    if (activeTab === "board" && boardFocus === "thread" && threadPromptModeRef.current !== "none") {
      const clean = sanitizePastedText(raw, { singleLine: true });
      if (clean && !insertTextAtCursor(threadPromptInputRef.current, clean)) {
        updateThreadPromptText(`${threadPromptTextRef.current}${clean}`);
      }
      return;
    }

    if (activeTab === "agents" && convPromptModeRef.current !== "none") {
      const clean = sanitizePastedText(raw, { singleLine: true });
      if (clean && !insertTextAtCursor(convPromptInputRef.current, clean)) {
        updateConvPromptText(`${convPromptTextRef.current}${clean}`);
      }
      return;
    }

    if (
      effectiveComposerMode === "none" ||
      confirmDeleteRef.current ||
      moveModeRef.current ||
      handoffConfirmRef.current
    ) {
      return;
    }

    // Auto-focus conversation & composer if user pastes while in List/Hotkey mode so paste is never dropped
    if (activeTab === "agents" && !focusedSessionIdRef.current && agentsFocusRef.current !== "conversation") {
      updateAgentsFocus("conversation");
    }
    const wasFocused = composerFocusedRef.current;
    if (!wasFocused) {
      updateComposerFocused(true);
    }

    if (composerEditingChannelRef.current) {
      const clean = sanitizePastedText(raw, { stripChannelChars: true });
      if (clean && !insertTextAtCursor(channelInputRef.current, clean)) {
        updateComposerChannel(`${composerChannelRef.current}${clean}`);
      }
      return;
    }

    const clean = sanitizePastedText(raw);
    if (!clean) return;
    if (wasFocused && insertTextAtCursor(composerTextareaRef.current, clean)) {
      return;
    }
    handleComposerChange(`${composerTextRef.current}${clean}`);
  };

  // Native terminal bracketed paste (Cmd+V / Ctrl+Shift+V) via OpenTUI's usePaste!
  // When a native OpenTUI <textarea> or <input> is already focused, OpenTUI's built-in
  // handlePaste inserts bracketed paste directly at the cursor position — skip here to
  // avoid double-pasting. Only intercept when unfocused (to auto-focus & insert).
  useTextPaste((text) => {
    if (
      modal !== null ||
      paletteOpenRef.current ||
      filterInputFocused ||
      threadPromptInputFocused ||
      convPromptInputFocused ||
      channelInputFocused ||
      composerInputFocused
    ) {
      return;
    }
    applyPastedChunk(text);
  });

  const getLiveComposerText = (): string => {
    const node = composerTextareaRef.current;
    if (node && !node.isDestroyed && node.focused) {
      return node.plainText;
    }
    return composerTextRef.current;
  };
  const getLiveComposerChannel = (): string => {
    const node = channelInputRef.current;
    if (node && !node.isDestroyed && node.focused) {
      return node.value;
    }
    return composerChannelRef.current;
  };
  const getLiveConvPromptText = (): string => {
    const node = convPromptInputRef.current;
    if (node && !node.isDestroyed && node.focused) {
      return node.value;
    }
    return convPromptTextRef.current;
  };
  const getLiveThreadPromptText = (): string => {
    const node = threadPromptInputRef.current;
    if (node && !node.isDestroyed && node.focused) {
      return node.value;
    }
    return threadPromptTextRef.current;
  };

  // ── Destructive delete (confirmed ONLY by `y` in the ConfirmDialog overlay) ─────────────────
  const performDelete = (pendingDelete: { kind: "agent" | "team"; id: string; label: string }) => {
    updateConfirmDelete(null);
    if (pendingDelete.kind === "agent") {
      if (!props.backend.removeSession) {
        setNotice({ level: "error", text: "Delete is unavailable in this backend." });
        return;
      }
      void props.backend
        .removeSession(pendingDelete.id)
        .then(() => setNotice({ level: "info", text: `Deleted agent "${pendingDelete.label}".` }))
        .catch((err) =>
          setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
        );
      return;
    }
    if (!props.backend.removeTeam) {
      setNotice({ level: "error", text: "Delete team is unavailable in this backend." });
      return;
    }
    void props.backend
      .removeTeam(pendingDelete.id)
      .then(() => setNotice({ level: "info", text: `Deleted team "${pendingDelete.label}".` }))
      .catch((err) =>
        setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
      );
  };

  // ── Command palette: ONE declarative command list (kept in sync with the real shortcuts) ────
  const openPalette = () => {
    if (filterMode) setFilterMode(false);
    updatePaletteOpen(true);
  };
  const closePalette = () => updatePaletteOpen(false);
  const openSettings = (section: SettingsSection) => {
    if (section === "assistant") void refreshTemplates(props.cwd).catch(() => {});
    if (section === "templates") {
      const activeRepoRoot =
        selectedRow?.kind === "team"
          ? selectedRow.team.repoRoot
          : selectedRow?.kind === "agent"
            ? selectedRow.session.repoRoot
            : undefined;
      void refreshTemplates(activeRepoRoot ?? props.cwd).catch(() => {});
    }
    setModal({ kind: "settings", section, focus: "content" });
  };
  const persistAppearance = (prefs: AppearancePrefs) => {
    try {
      saveTuiPrefs(prefs);
    } catch (err) {
      setNotice({ level: "warn", text: `Could not save TUI prefs: ${err instanceof Error ? err.message : String(err)}` });
    }
    handleAppearanceChange(prefs);
  };
  const toggleFollow = () => {
    if (activeTab === "assistant") {
      setAssistantFollowMode((v) => !v);
    } else if (activeTab === "board") {
      setThreadFollowMode((v) => !v);
    } else {
      setSessionViewFollowMode((v) => !v);
    }
  };
  const selectTeamRow = (teamId: string) => {
    switchTab("agents");
    updateFocusedSessionId(null);
    updateAgentsFocus("list");
    updateComposerFocused(false);
    const idx = leftRows.findIndex((r) => r.kind === "team" && r.team.id === teamId);
    if (idx >= 0) {
      selectRowIndex(idx);
      return;
    }
    // Hidden by the `/` filter → clear the filter, then pin the team row by id.
    selectedRowIdRef.current = `team:${teamId}`;
    setFilterQuery("");
    syncInputValue(filterInputRef.current, "");
  };
  const openBoardChannel = (channel: string) => {
    switchTab("board");
    setSelectedChannelKeyState(channel);
    setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
    setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
    setThreadStickToBottom(true);
    updateComposerChannel(channel);
    closeBoardThreadDrawer(true);
  };

  /**
   * Palette / `/` "Filter agents": the filter input lives in the Agents sidebar, so first leave any
   * full-screen conversation, focus the list (the narrow layout then shows the list pane) and drop
   * composer focus — the filter box and its results are always visible while it owns the keyboard.
   */
  const openAgentFilter = () => {
    switchTab("agents");
    updateFocusedSessionId(null);
    updateAgentsFocus("list");
    unfocusComposer();
    setFilterMode(true);
  };
  // A conversation (agent preview / full screen, or the configured Assistant) is on screen.
  const conversationShown =
    (activeTab === "agents" && !showAgentsWelcome && Boolean(focusedSession ?? (selectedRow?.kind === "agent" && !narrowShowsList ? selectedRow : null))) ||
    (activeTab === "assistant" && isAssistantConfigured);
  // `F` follow applies to the shown conversation or an open Board thread.
  const followTargetShown = conversationShown || (activeTab === "board" && boardThreadOpen);

  const paletteCommands: CommandPaletteItem[] = (() => {
    const out: CommandPaletteItem[] = [];
    const action = (
      id: string,
      title: string,
      run: () => void,
      shortcut?: string,
      keywords?: string,
    ) => out.push({ id: `action:${id}`, section: "Actions", title, run, shortcut, keywords });
    action("tab-agents", "Go to Agents", () => {
      switchTab("agents");
      updateFocusedSessionId(null);
      updateAgentsFocus("list");
      updateComposerFocused(false);
    }, "a", "tab sessions list");
    action("tab-board", "Go to Board", () => {
      switchTab("board");
      closeBoardThreadDrawer(true);
    }, "b", "tab channels vercel");
    action("tab-assistant", "Go to Assistant", () => {
      switchTab("assistant");
      updateComposerFocused(true);
    }, "s", "tab chat hq2");
    for (const pv of snapshot.pluginViews) {
      action(
        `plugin:${pv.pluginId}:${pv.viewId}`,
        `Go to ${pv.title}`,
        () => switchTab({ pluginId: pv.pluginId, viewId: pv.viewId, title: pv.title }),
        pv.shortcut,
        `plugin view ${pv.pluginId}`,
      );
    }
    action(
      "next-attention",
      `Jump to next “needs you”${attentionItems.length > 0 ? ` (${attentionItems.length})` : ""}`,
      () => void cycleAttention(),
      "ctrl+]",
      "waiting attention approve permission",
    );
    action("new", "New team / agent", () => setModal({ kind: "new" }), "n", "create spawn");
    const memberTeam =
      selectedRow?.kind === "team" ? selectedRow.team : selectedRow?.kind === "agent" ? selectedRow.team : undefined;
    if (memberTeam) {
      action("add-member", `Add teammate to ${memberTeam.name}`, () => setModal({ kind: "add-member", team: memberTeam }), "+", "new member agent");
    }
    action("import", "Import session", () => setModal({ kind: "import" }), "m", "external resume");
    action("filter", "Filter agents", openAgentFilter, "/", "search find");
    action("settings", "Open Settings", () => openSettings("assistant"), "S", "preferences config");
    action("settings-agent-prompt", "Settings: Agent prompt", () => openSettings("agent-prompt"), undefined, "system prompt delegation rules");
    action("settings-appearance", "Settings: Appearance", () => openSettings("appearance"), undefined, "theme motion mouse");
    action("settings-board", "Settings: Board", () => openSettings("board"), "B", "vercel connect");
    action("settings-templates", "Settings: Templates & prompts", () => openSettings("templates"), "T", "cooperation system");
    action("settings-plugins", "Settings: Plugins", () => openSettings("plugins"), "P", "extensions");
    action("settings-hosts", "Settings: Hosts", () => openSettings("hosts"), "H", "ssh remote");
    action("help", "Help", () => setModal({ kind: "help" }), "?", "keys shortcuts");
    // Only offered while a conversation they affect is on screen.
    if (conversationShown) {
      action("verbose", `${verboseTranscript ? "Hide" : "Show"} verbose transcript`, () => setVerboseTranscript((v) => !v), "v", "toggle tools details");
    }
    if (followTargetShown) action("follow", "Toggle follow (auto-scroll)", toggleFollow, "F", "tail scroll");
    const activeTheme = getActiveThemeName();
    for (const theme of ["obsidian", "high-contrast", "soft"] as const) {
      action(
        `theme:${theme}`,
        `Theme: ${theme}${theme === activeTheme ? " (current)" : ""}`,
        () => persistAppearance({ theme }),
        undefined,
        "appearance colors palette",
      );
    }
    action(
      "reduced-motion",
      `${reducedMotion ? "Disable" : "Enable"} reduced motion`,
      () => persistAppearance({ reducedMotion: !reducedMotion }),
      undefined,
      "animation spinner accessibility",
    );

    const teamName = new Map(snapshot.teams.map((t) => [t.id, t.name] as const));
    for (const sess of snapshot.sessions) {
      const tn = sess.teamId ? teamName.get(sess.teamId) : undefined;
      const label = sess.title && sess.title !== sess.name ? `${sess.name} · ${sess.title}` : sess.name;
      out.push({
        id: `agent:${sess.id}`,
        section: "Agents",
        title: tn ? `${tn}/${label}` : label,
        detail: `${statusGlyph(sess.status).glyph} ${sess.status.replace(/_/g, " ")}`,
        keywords: `${sess.harness} ${sess.host} ${sess.branch ?? ""}`,
        run: () => jumpToSession(sess.id),
      });
    }
    for (const team of snapshot.teams) {
      const members = snapshot.sessions.filter((x) => x.teamId === team.id).length;
      out.push({
        id: `team:${team.id}`,
        section: "Teams",
        title: team.name,
        detail: `${members} agent${members === 1 ? "" : "s"}`,
        keywords: team.templateName ?? "",
        run: () => selectTeamRow(team.id),
      });
    }
    for (const ch of postableChannels) {
      out.push({
        id: `channel:${ch}`,
        section: "Board",
        title: `#${ch}`,
        keywords: "channel board",
        run: () => openBoardChannel(ch),
      });
    }
    return out;
  })();

  /**
   * Inputs of {@link resolveKeyboardOwner}. `live` reads the refs the key handler mutates within a
   * burst of keys; the footer reads the rendered state — both feed the SAME resolver.
   */
  const keyboardOwnerInput = (opts: { live: boolean }) => {
    const live = opts.live;
    const fsId = live ? focusedSessionIdRef.current : focusedSessionId;
    const paneFocus = live ? agentsFocusRef.current : agentsFocus;
    return {
      overlayOpen:
        modal !== null ||
        (live ? paletteOpenRef.current : paletteOpen) ||
        Boolean(live ? confirmDeleteRef.current : confirmDelete) ||
        Boolean(live ? handoffConfirmRef.current : handoffConfirm),
      filterMode,
      tab: (typeof activeTab === "string" ? activeTab : "plugin") as "agents" | "board" | "assistant" | "plugin",
      composerAvailable: effectiveComposerMode !== "none",
      composerFocused: live ? composerFocusedRef.current : composerFocused,
      moveMode: Boolean(live ? moveModeRef.current : moveMode),
      threadPromptOpen: (live ? threadPromptModeRef.current : threadPromptMode) !== "none",
      boardFocus,
      boardThreadOpen: live ? boardThreadOpenRef.current : boardThreadOpen,
      convPromptOpen: (live ? convPromptModeRef.current : convPromptMode) !== "none",
      conversationFocused:
        Boolean(fsId && focusedSession) || (paneFocus === "conversation" && selectedRow?.kind === "agent"),
    };
  };

  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
  /**
   * THE way a request answer / send is confirmed: success (toast, draft gone) ONLY once the backend
   * resolved AND did not return `ok: false`. A rejection or `ok: false` shows an error toast with the
   * reason and runs `onFail` (e.g. restore the draft); the request card is never cleared by the UI,
   * so it stays on screen and answerable (its arm is untouched — still armed).
   */
  const confirmResponse = <R,>(
    pending: Promise<R> | undefined,
    failLabel: string,
    onOk: (res: R) => void,
    onFail?: () => void,
  ) => {
    const isSendOp = failLabel.startsWith("Could not send") || failLabel.startsWith("Could not steer");
    const startedAt = Date.now();
    if (!pending) {
      if (isSendOp) {
        trackAnalytics({ type: "friction.slow_send", channel: "direct", waitMs: 0, failed: true });
      }
      setNotice({ level: "error", text: `${failLabel}: unavailable in this backend.` });
      onFail?.();
      return;
    }
    void pending
      .then((res) => {
        const rejected =
          res !== null && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false;
        if (rejected) {
          if (isSendOp) {
            trackAnalytics({
              type: "friction.slow_send",
              channel: "direct",
              waitMs: Math.max(0, Date.now() - startedAt),
              failed: true,
            });
          }
          const reason = (res as { error?: unknown; message?: unknown }).error ?? (res as { message?: unknown }).message;
          setNotice({
            level: "error",
            text: `${failLabel}: ${typeof reason === "string" && reason ? reason : "the daemon did not accept it"}.`,
          });
          onFail?.();
          return;
        }
        if (isSendOp) {
          const elapsed = Date.now() - startedAt;
          if (elapsed > 3_000) {
            trackAnalytics({ type: "friction.slow_send", channel: "direct", waitMs: elapsed, failed: false });
          }
        }
        onOk(res);
      })
      .catch((err) => {
        if (isSendOp) {
          trackAnalytics({
            type: "friction.slow_send",
            channel: "direct",
            waitMs: Math.max(0, Date.now() - startedAt),
            failed: true,
          });
        }
        setNotice({ level: "error", text: `${failLabel}: ${errText(err)}` });
        onFail?.();
      });
  };
  /** Re-keys a draft (e.g. a reply kept for a still-sending post once its real thread id exists). */
  const moveDraft = (fromKey: string, toKey: string) => {
    const text = composerDraftsRef.current[fromKey];
    if (!text || fromKey === toKey) return;
    updateComposerText("", fromKey);
    restoreDraft(toKey, text);
  };
  /** Puts a sent-but-failed message back into its draft (prepended to anything typed since). */
  const restoreDraft = (draftKey: string | null, text: string) => {
    if (!draftKey || !text) return;
    const cur = composerDraftsRef.current[draftKey] ?? "";
    updateComposerText(cur ? `${text}\n${cur}` : text, draftKey);
  };

  /** Answers option `idx` of an interaction request (digits and the highlighted-option `Enter`). */
  const answerInteractionOption = (req: Extract<ActiveRequest, { kind: "interaction" }>, idx: number) => {
    const interaction = req.interaction;
    const target = req.session;
    const chosen = interaction.options[idx];
    if (!chosen) return;
    confirmResponse(
      props.backend.respondInteraction?.({
        sessionId: req.sessionId,
        interactionId: interaction.id,
        optionId: chosen.id,
        decision: chosen.decision,
        ...(interaction.kind === "question" && interaction.questions?.[0]
          ? { answers: { [interaction.questions[0].id]: [chosen.label] } }
          : {}),
      }),
      `Could not send "${chosen.label}" to ${target.name}`,
      () =>
        setNotice({
          level: "info",
          text:
            chosen.decision === "allow_always"
              ? `Approved ${interaction.toolName ?? "tool"} — auto-approving future permissions for ${target.name} (/auto-approve off to revoke)`
              : `Selected "${chosen.label}" for ${target.name}`,
        }),
    );
  };

  /** THE viewport height of the conversation on screen (same value its view renders with). */
  const activeConversationViewportRows = (): number =>
    activeTab === "assistant"
      ? (assistantMetrics?.maxLines ?? 1)
      : sessionMetrics
        ? sessionMetrics.maxStreamLines
        : previewMaxLines;

  // Main keyboard handler (inactive while any modal / overlay is open).
  //
  // OpenTUI calls every global `useKeyboard` listener in registration order, and this App-level
  // listener is registered before any overlay that mounts later (ConfirmDialog, CommandPalette,
  // modals) — so an overlay's `stopPropagation()` can NOT stop this handler. Hence the explicit
  // guards below: while an overlay is open it owns the keyboard and this handler does nothing.
  useKeyboard((key) => {
    if (modal !== null) return;
    if (paletteOpenRef.current) return;
    if (confirmDeleteRef.current) return;

    // Guarded tmux handoff dialog (when user presses [t] on a busy `stream` session) owns the keyboard
    const activeHandoff = handoffConfirmRef.current;
    if (activeHandoff) {
      if (key.sequence === "w" || key.sequence === "W") {
        updateHandoffConfirm(null);
        updatePendingAttachAfterTurn({
          sessionId: activeHandoff.session.id,
          label: activeHandoff.label,
        });
        setNotice({
          level: "warn",
          text: `Will open native CLI for "${activeHandoff.label}" once its turn finishes (Esc to cancel).`,
        });
        return;
      }
      if (key.sequence === "!") {
        runTmuxAttach(activeHandoff.session, true);
        return;
      }
      if (key.name === "space") {
        updateHandoffConfirm(null);
        updateAgentsFocus("conversation");
        updateComposerEditingChannel(false);
        updateComposerFocused(true);
        return;
      }
      if (key.name === "return" && !focusedSessionIdRef.current) {
        updateHandoffConfirm(null);
        setSessionViewFollowMode(true);
        setSessionViewScrollOffset(0);
        updateFocusedSessionId(activeHandoff.session.id);
        updateComposerFocused(true);
        return;
      }
      if (key.name === "escape" || key.sequence === "n" || key.sequence === "N") {
        if (handoffOpenedAtRef.current !== null) {
          trackAnalytics({
            type: "friction.dialog_abandoned",
            dialog: "handoff_confirm",
            dwellMs: Math.max(0, Date.now() - handoffOpenedAtRef.current),
          });
        }
        handoffOpenedAtRef.current = null;
        updateHandoffConfirm(null);
        return;
      }
      if (key.ctrl && key.name === "c") {
        if (handoffOpenedAtRef.current !== null) {
          trackAnalytics({
            type: "friction.dialog_abandoned",
            dialog: "handoff_confirm",
            dwellMs: Math.max(0, Date.now() - handoffOpenedAtRef.current),
          });
        }
        handoffOpenedAtRef.current = null;
        updateHandoffConfirm(null);
      }
      return;
    }

    // Command palette (`Ctrl+O`) — works everywhere, including while typing.
    if (key.ctrl && key.name === "o" && !key.meta) {
      key.preventDefault();
      openPalette();
      return;
    }

    // THE keyboard owner (same pure resolver the footer pill / hints use): every branch below
    // routes by it, so the pill can never say TYPING while a key runs a shortcut.
    const owner = resolveKeyboardOwner(keyboardOwnerInput({ live: true }));

    // Filter input mode (`/`) — native SingleLineInput handles all cursor/word editing
    if (owner === "filter") {
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPastedChunk(clip);
      } else if (key.name === "escape" || key.name === "return") {
        key.preventDefault();
        setFilterMode(false);
        if (key.name === "escape") {
          setFilterQuery("");
          syncInputValue(filterInputRef.current, "");
        }
      } else if (!filterInputRef.current?.focused) {
        if (key.name === "backspace") setFilterQuery((q) => q.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          setFilterQuery((q) => `${q}${key.sequence}`);
        }
      }
      return;
    }

    // Universal copy shortcut (Ctrl+Y) — works in BOTH typing and hotkey modes!
    if (key.ctrl && key.name === "y") {
      key.preventDefault();
      copyActiveContent("latest");
      return;
    }

    // Jump to the next thing that needs you (Ctrl+]) — works in BOTH typing and hotkey modes!
    // Cycles the SAME attention set the header counts (Assistant approvals + waiting agents +
    // pending notification auth), revealing a target hidden by the `/` filter.
    if (key.ctrl && (key.name === "]" || key.sequence === "\x1d")) {
      key.preventDefault();
      cycleAttention();
      return;
    }

    // Pending interactive approvals / answers — THE single place an approval key is consumed.
    // Only `activeRequest` (the request whose card is on screen right now, see
    // `shell/active-request.ts`) can be answered, by its kind; with no active request, `y` / `a` /
    // `n` / `1` keep their normal meanings (copy / Agents tab / new / …). SAFETY: only when NO text
    // input has focus — while the composer (or any prompt / filter / palette input) is focused, bare
    // keys always go to the input (Esc first drops into keys / reader mode). The request must also
    // have been continuously on screen for `APPROVAL_ARM_MS` (see `isApprovalArmed`). Esc is never
    // forwarded to an agent; it only denies / cancels the hq2 Assistant's own requests.
    // Swallows (and explains) a key that would answer a request that only just appeared.
    const guardArmed = (approvalKey: string): boolean => {
      if (isApprovalArmed(approvalKey)) return true;
      key.preventDefault();
      setNotice({ level: "warn", text: "Request just appeared — press the key again to answer." });
      return false;
    };
    if (owner === "keys" || owner === "conv-reader" || owner === "thread-reader") {
      const req = activeRequest;
      const seq = key.sequence ?? "";
      const lower = seq.toLowerCase();

      // Interaction card navigation (the card on screen = `activeRequest`; same layout as drawn).
      // `{` / `}` scroll a capped detail; on a selectable option list `↑` / `↓` move the highlight
      // (not an answer: no arming) and `Enter` answers it (armed). `j` / `k` deliberately keep
      // scrolling the transcript, and in the Agents sidebar `↑` / `↓` keep moving the selection.
      const cardLayout = req?.kind === "interaction" ? activeCardLayout : null;
      if (req?.kind === "interaction" && cardLayout) {
        if ((seq === "{" || seq === "}") && !key.ctrl && !key.meta) {
          key.preventDefault();
          if (cardLayout.detailScrollable) {
            const maxOff = Math.max(0, cardLayout.detail.length - cardLayout.detailRows);
            const next = Math.max(0, Math.min(maxOff, cardLayout.detailOffset + (seq === "}" ? 1 : -1)));
            updateCardNav({ detailOffset: next });
          }
          return;
        }
        const liveSelect =
          cardLayout.selectable &&
          !(activeTab === "agents" && !focusedSessionIdRef.current && agentsFocusRef.current === "list");
        if (liveSelect && (key.name === "up" || key.name === "down") && !key.shift && !key.ctrl && !key.meta) {
          key.preventDefault();
          const n = req.interaction.options.length;
          const next = Math.max(0, Math.min(n - 1, cardLayout.selectedIdx + (key.name === "down" ? 1 : -1)));
          updateCardNav({ optionIdx: next });
          return;
        }
        if (liveSelect && (key.name === "return" || key.name === "kpenter") && props.backend.respondInteraction) {
          if (!guardArmed(req.key)) return;
          key.preventDefault();
          answerInteractionOption(req, cardLayout.selectedIdx);
          return;
        }
      }

      if (req?.kind === "assistant-code-edit" && isRequestAnswerKey(req, seq, key.name)) {
        if (!guardArmed(req.key)) return;
        key.preventDefault();
        if (lower === "y") {
          confirmResponse(props.backend.respondAssistantCodeEdit?.("once"), "Could not authorize the code edit", () =>
            setNotice({
              level: "info",
              text: "Authorized hq2 code edit for this task (auto-relocks when done).",
            }),
          );
        } else if (lower === "a") {
          confirmResponse(props.backend.respondAssistantCodeEdit?.("session"), "Could not authorize code edits", () =>
            setNotice({
              level: "warn",
              text: "Authorized hq2 code edits for this session — esc then g revokes anytime.",
            }),
          );
        } else {
          confirmResponse(props.backend.respondAssistantCodeEdit?.("deny"), "Could not deny the code edit", () =>
            setNotice({ level: "info", text: "Denied hq2 code-edit request." }),
          );
        }
        return;
      }

      if (req?.kind === "assistant-bug-report") {
        const pendingBug = req.request;
        if (lower === "e") {
          // View / edit the draft — not an answer, so no arming needed.
          key.preventDefault();
          if (props.backend.openInEditor) {
            void app
              .suspendTerminal(() => props.backend.openInEditor!(pendingBug.filePath))
              .then(() =>
                setNotice({
                  level: "info",
                  text: "Updated draft — y submits to GitHub, n cancels.",
                }),
              )
              .catch((err) =>
                setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
              );
          } else {
            setNotice({ level: "warn", text: `Draft file: ${pendingBug.filePath}` });
          }
          return;
        }
        if (isRequestAnswerKey(req, seq, key.name)) {
          if (!guardArmed(req.key)) return;
          key.preventDefault();
          if (lower === "y") {
            confirmResponse(props.backend.respondAssistantBugReport?.("submit"), "Could not submit the bug report", (res) =>
              setNotice(
                res?.result?.ok === false
                  ? { level: "error", text: `Bug report not submitted: ${res.result.message}` }
                  : { level: "info", text: res?.result?.message ?? `Submitted bug report to ${pendingBug.repo}.` },
              ),
            );
          } else {
            confirmResponse(props.backend.respondAssistantBugReport?.("cancel"), "Could not cancel the bug report", () =>
              setNotice({ level: "info", text: "Canceled GitHub bug report (draft kept locally)." }),
            );
          }
          return;
        }
      }

      // Structured Permission & Question card: 1..N picks an option; y / a / n answer a permission.
      if (req?.kind === "interaction" && props.backend.respondInteraction && isRequestAnswerKey(req, seq, key.name)) {
        if (!guardArmed(req.key)) return;
        key.preventDefault();
        const interaction = req.interaction;
        const target = req.session;
        const digitIdx = /^[1-9]$/.test(seq) ? Number.parseInt(seq, 10) - 1 : -1;
        if (digitIdx >= 0) {
          answerInteractionOption(req, digitIdx);
          return;
        }
        const decision = lower === "y" ? "allow" : lower === "a" ? "allow_always" : "deny";
        if (decision === "allow" && target.harness === "agy" && !interaction.options.some(o => o.decision === "allow")) {
          setNotice({ level: "warn", text: "No one-time approval is offered. Choose a listed option or press n to deny." });
          return;
        }
        confirmResponse(
          props.backend.respondInteraction({
            sessionId: req.sessionId,
            interactionId: interaction.id,
            decision,
          }),
          `Could not ${decision === "deny" ? "deny" : "approve"} ${interaction.toolName ?? "tool"} for ${target.name}`,
          () =>
            setNotice({
              level: "info",
              text:
                decision === "deny"
                  ? `Denied ${interaction.toolName ?? "tool"} for ${target.name}`
                  : decision === "allow_always"
                    ? `Approved ${interaction.toolName ?? "tool"} — auto-approving future permissions for ${target.name} (/auto-approve off to revoke)`
                    : `Approved ${interaction.toolName ?? "tool"} (once)`,
            }),
        );
        return;
      }

      if (
        req?.kind === "notification-auth" &&
        props.backend.respondNotificationAuth &&
        isRequestAnswerKey(req, seq, key.name)
      ) {
        if (!guardArmed(req.key)) return;
        key.preventDefault();
        const pendingNotifyAuth = req.request;
        const decision = lower === "y" ? "allow" : "deny";
        confirmResponse(
          props.backend.respondNotificationAuth({
            requestId: pendingNotifyAuth.id,
            decision,
          }),
          `Could not ${decision} notifications for ${pendingNotifyAuth.agentLabel}`,
          () =>
            setNotice({
              level: "info",
              text:
                decision === "allow"
                  ? `Authorized notifications for ${pendingNotifyAuth.agentLabel} (permanent).`
                  : `Denied notification permission for ${pendingNotifyAuth.agentLabel}.`,
            }),
        );
        return;
      }

      // Raw passthrough (1 / y / a / n) to an agent waiting for input without a structured card.
      if (req?.kind === "raw-waiting" && isRequestAnswerKey(req, seq, key.name)) {
        if (!guardArmed(req.key)) return;
        key.preventDefault();
        const rawTarget = req.session.title || req.session.name;
        confirmResponse(
          props.backend.sendInput(req.sessionId, seq, {
            literal: true,
            enter: true,
          }),
          `Could not send "${seq}" to ${rawTarget}`,
          () => setNotice({ level: "info", text: `Sent "${seq}" to ${rawTarget}` }),
        );
        return;
      }

      // `U` clears a quota pause for the agent whose "quota paused" banner is on screen (not a
      // request: the banner only shows when no request card does).
      const quotaTarget =
        activeTab === "agents" && !displayedRequest
          ? (focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : undefined))
          : undefined;
      if (quotaTarget?.status === "quota_limited" && seq === "U" && props.backend.clearQuota) {
        key.preventDefault();
        const sq = resolveEffectiveQuotaForSession(snapshot.harnessQuotas, quotaTarget);
        const bucket = sq?.bucket;
        void props.backend
          .clearQuota({
            harness: quotaTarget.harness,
            host: quotaTarget.host,
            ...(bucket ? { bucket } : {}),
            resume: true,
          })
          .then((res) => {
            const label = res.bucket ? `${res.harness}/${res.bucket}` : res.harness;
            setNotice({
              level: "info",
              text: res.cleared
                ? `Cleared quota for ${label}${res.resumedSessionIds.length > 0 ? ` — resuming ${res.resumedSessionIds.length} session(s)` : ""}.`
                : `No active quota pause for ${label}.`,
            });
          })
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
    }

    // Always-open auto-focused message composer (active by default across Agents, Session, Assistant, and Board!)
    if (owner === "composer") {
      const liveComposerText = getLiveComposerText();
      const liveComposerChannel = getLiveComposerChannel();
      const activeMode = effectiveComposerMode;
      const editingChannel = composerEditingChannelRef.current;
      const liveIsMentionMode =
        (activeMode === "board-reply" || activeMode === "board-post" || activeMode === "team-post") &&
        !editingChannel;
      const liveIsAgentAcMode =
        (activeMode === "agent" || activeMode === "assistant") && !editingChannel;
      const liveMentionQuery = liveIsMentionMode
        ? extractActiveMentionQuery(liveComposerText)
        : null;
      const liveAgentAcQuery = liveIsAgentAcMode
        ? extractAgentAutocompleteQuery(liveComposerText)
        : null;
      const liveMentionTargetCh =
        activeMode === "board-reply"
          ? selectedThreadSummary?.channel
          : activeMode === "team-post" && selectedRow?.kind === "team"
            ? selectedRow.team.boardChannel
            : liveComposerChannel;
      const liveMentionSuggestions =
        liveMentionQuery && mentionDismissedStartRef.current !== liveMentionQuery.startIdx
          ? filterMentionCandidates(
              buildMentionCandidates(snapshot.teams, snapshot.sessions, liveMentionTargetCh),
              liveMentionQuery.query,
              6,
            )
          : [];
      const liveAgentAcSuggestions =
        liveAgentAcQuery && mentionDismissedStartRef.current !== liveAgentAcQuery.startIdx
          ? filterAgentAutocompleteCandidates(liveAgentAcQuery, {
              discoveredCommands: activeConversationTranscript.availableCommands,
              cwd: activeConversationSession?.cwd ?? props.cwd,
              limit: 6,
            })
          : [];

      const applyComposerText = (next: string) => {
        updateComposerText(next);
        updateMentionSelectedIdx(0);
        mentionNavigatedRef.current = false;
        if (mentionDismissedStartRef.current !== null) {
          const nextQ = liveIsMentionMode
            ? extractActiveMentionQuery(next)
            : liveIsAgentAcMode
              ? extractAgentAutocompleteQuery(next)
              : null;
          if (!nextQ || nextQ.startIdx !== mentionDismissedStartRef.current) {
            updateMentionDismissedStart(null);
          }
        }
      };

      const scrollActiveConversation = (delta: number) => {
        if (activeTab === "agents" && (focusedSession || selectedRow?.kind === "agent")) {
          const maxVis = activeConversationViewportRows();
          const convMax = Math.max(0, filteredActiveConvLines.length - maxVis);
          const convCur = sessionViewFollowMode
            ? convMax
            : Math.max(0, Math.min(sessionViewScrollOffset, convMax));
          const next = Math.max(0, Math.min(convMax, convCur + delta));
          setSessionViewScrollOffset(next);
          setSessionViewFollowMode(delta > 0 && next >= convMax);
          return;
        }
        if (activeTab === "assistant") {
          const asstMaxRows = activeConversationViewportRows();
          const asstMax = Math.max(0, assistantViewLines.length - asstMaxRows);
          const asstCur = assistantFollowMode
            ? asstMax
            : Math.max(0, Math.min(assistantScrollOffset, asstMax));
          const next = Math.max(0, Math.min(asstMax, asstCur + delta));
          setAssistantScrollOffset(next);
          setAssistantFollowMode(delta > 0 && next >= asstMax);
          return;
        }
        if (activeTab === "board") {
          const next = Math.max(0, Math.min(maxThreadScroll, clampedThreadScroll + delta));
          setThreadScrollOffset(next);
          setThreadStickToBottom(delta > 0 && next >= maxThreadScroll);
          if (delta < 0) setThreadFollowMode(false);
        }
      };
      // Page sizes come from the SAME viewport height the view renders.
      const composerViewport =
        activeTab === "board" ? boardLayout.maxThreadLines : activeConversationViewportRows();
      const composerFullPage = Math.max(1, composerViewport - 1);
      const composerHalfPage = Math.max(1, Math.floor(composerViewport / 2));

      if (key.ctrl && key.name === "c") {
        key.preventDefault();
        if (editingChannel) {
          updateComposerEditingChannel(false);
        } else if (liveComposerText.length > 0) {
          clearComposerDraft();
        } else if (
          (activeMode === "agent" || activeMode === "assistant") &&
          activeConversationSession?.status === "working" &&
          props.backend.interruptSession
        ) {
          void props.backend
            .interruptSession(activeConversationSession.id)
            .then((res) =>
              setNotice({
                level: "info",
                text: res.interrupted
                  ? `Interrupt sent to ${activeConversationSession.name}`
                  : `${activeConversationSession.name} is not interruptible right now.`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
        } else {
          app.exit();
        }
        return;
      }

      if (key.ctrl && key.name === "p" && (activeMode === "agent" || activeMode === "assistant")) {
        key.preventDefault();
        if (activeConversationSession && props.backend.manageQueue) {
          void props.backend
            .manageQueue(activeConversationSession.id, "pop")
            .then((res) => {
              if (res.popped) {
                const combined = composerTextRef.current
                  ? `${res.popped}\n${composerTextRef.current}`
                  : res.popped;
                applyComposerText(combined);
                setNotice({
                  level: "info",
                  text: `Pulled last queued message into composer (${res.remaining} remaining).`,
                });
              } else {
                setNotice({ level: "info", text: "No queued messages to edit." });
              }
            })
            .catch(() => {});
        }
        return;
      }

      if (key.ctrl && key.name === "x" && (activeMode === "agent" || activeMode === "assistant")) {
        key.preventDefault();
        if (activeConversationSession && props.backend.manageQueue) {
          void props.backend
            .manageQueue(activeConversationSession.id, "clear")
            .then((res) =>
              setNotice({
                level: "info",
                text:
                  res.cleared && res.cleared > 0
                    ? `Cleared ${res.cleared} queued message${res.cleared === 1 ? "" : "s"}.`
                    : "Queue is already empty.",
              }),
            )
            .catch(() => {});
        }
        return;
      }

      if (key.ctrl && key.name === "g" && (activeMode === "agent" || activeMode === "assistant")) {
        key.preventDefault();
        const steerText = liveComposerText.trim();
        if (steerText && activeConversationSession && props.backend.steerSession) {
          const steerDraftKey = activeDraftKeyRef.current;
          const steerDraft = liveComposerText;
          clearComposerDraft();
          confirmResponse(
            props.backend.steerSession(activeConversationSession.id, steerText),
            `Could not steer ${activeConversationSession.name}`,
            (res) =>
              setNotice({
                level: "info",
                text: res.steered
                  ? `Steering ${activeConversationSession.name} immediately`
                  : `Queued steer message for ${activeConversationSession.name}`,
              }),
            () => restoreDraft(steerDraftKey, steerDraft),
          );
        }
        return;
      }

      if (key.name === "escape") {
        key.preventDefault();
        if (editingChannel) {
          updateComposerEditingChannel(false);
        } else if (liveMentionQuery && liveMentionSuggestions.length > 0) {
          updateMentionDismissedStart(liveMentionQuery.startIdx);
        } else if (liveAgentAcQuery && liveAgentAcSuggestions.length > 0) {
          updateMentionDismissedStart(liveAgentAcQuery.startIdx);
        } else {
          // On a Team row's right-pane composer, Esc returns cleanly to the Agents list;
          // on an Agent conversation (Preview or Full-screen), Esc drops into `less` Conversation Reader!
          if (activeTab === "agents" && !focusedSessionIdRef.current && selectedRow?.kind === "team") {
            updateAgentsFocus("list");
          }
          if (notice) setNotice(null);
          unfocusComposer();
        }
        return;
      }

      if (liveAgentAcQuery && liveAgentAcSuggestions.length > 0) {
        if (key.name === "up") {
          key.preventDefault();
          const cur = Math.max(0, Math.min(liveAgentAcSuggestions.length - 1, mentionSelectedIdxRef.current));
          const next = (cur - 1 + liveAgentAcSuggestions.length) % liveAgentAcSuggestions.length;
          updateMentionSelectedIdx(next);
          mentionNavigatedRef.current = true;
          return;
        }
        if (key.name === "down") {
          key.preventDefault();
          const cur = Math.max(0, Math.min(liveAgentAcSuggestions.length - 1, mentionSelectedIdxRef.current));
          const next = (cur + 1) % liveAgentAcSuggestions.length;
          updateMentionSelectedIdx(next);
          mentionNavigatedRef.current = true;
          return;
        }
        if (key.name === "tab") {
          key.preventDefault();
          const idx = Math.max(0, Math.min(liveAgentAcSuggestions.length - 1, mentionSelectedIdxRef.current));
          const chosen = liveAgentAcSuggestions[idx]!;
          applyComposerText(
            applyAgentAutocomplete(liveComposerText, liveAgentAcQuery.startIdx, chosen),
          );
          updateMentionDismissedStart(null);
          return;
        }
      }

      if (liveMentionQuery && liveMentionSuggestions.length > 0) {
        if (key.name === "up") {
          key.preventDefault();
          const cur = Math.max(0, Math.min(liveMentionSuggestions.length - 1, mentionSelectedIdxRef.current));
          const next = (cur - 1 + liveMentionSuggestions.length) % liveMentionSuggestions.length;
          updateMentionSelectedIdx(next);
          mentionNavigatedRef.current = true;
          return;
        }
        if (key.name === "down") {
          key.preventDefault();
          const cur = Math.max(0, Math.min(liveMentionSuggestions.length - 1, mentionSelectedIdxRef.current));
          const next = (cur + 1) % liveMentionSuggestions.length;
          updateMentionSelectedIdx(next);
          mentionNavigatedRef.current = true;
          return;
        }
        if (key.name === "tab") {
          key.preventDefault();
          const idx = Math.max(0, Math.min(liveMentionSuggestions.length - 1, mentionSelectedIdxRef.current));
          const chosen = liveMentionSuggestions[idx]!;
          applyComposerText(
            applyMentionCompletion(liveComposerText, liveMentionQuery.startIdx, chosen),
          );
          updateMentionDismissedStart(null);
          return;
        }
      }

      // Arrow keys move cursor between lines inside a multi-line composer when not at its
      // top/bottom edge; otherwise they scroll conversations or navigate lists!
      if (!editingChannel && (key.name === "up" || key.name === "down") && !key.shift && !key.super) {
        if (key.name === "up" && canMoveCursorUpInTextarea(composerTextareaRef.current)) {
          return;
        }
        if (key.name === "down" && canMoveCursorDownInTextarea(composerTextareaRef.current)) {
          return;
        }
        key.preventDefault();
        const dir = key.name === "up" ? -1 : 1;
        if (activeTab === "agents" && !focusedSession) {
          if (agentsFocusRef.current === "conversation") {
            if (selectedRow?.kind === "agent") {
              scrollActiveConversation(dir);
            }
            return;
          }
          if (notice) setNotice(null);
          selectRowIndex(clampedRowIdx + dir);
          return;
        }
        if (activeTab === "board" && boardFocus === "channels") {
          const nextIdx = Math.max(0, Math.min(channelItems.length - 1, clampedChannelIdx + dir));
          const nextCh = channelItems[nextIdx];
          if (nextCh) {
            setSelectedChannelKeyState(nextCh.key);
            setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
            setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
            setThreadStickToBottom(true);
            if (nextCh.kind === "channel") {
              updateComposerChannel(nextCh.key);
              syncActiveDraftKey(`board-post:${nextCh.key}`);
            }
          }
          return;
        }
        if (activeTab === "board" && boardFocus === "messages") {
          const lastIdx = Math.max(0, visibleBoardThreads.length - 1);
          const nextIdx = Math.max(0, Math.min(lastIdx, clampedThreadIdx + dir));
          if (boardThreadOpenRef.current) {
            const nextThread = visibleBoardThreads[nextIdx];
            syncActiveDraftKey(nextThread ? `board-reply:${nextThread.id}` : null);
          }
          setSelectedThreadIdx(dir > 0 && nextIdx >= lastIdx ? Number.MAX_SAFE_INTEGER : nextIdx);
          setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
          setThreadStickToBottom(true);
          return;
        }
        scrollActiveConversation(dir);
        return;
      }

      if (key.name === "pageup") {
        key.preventDefault();
        scrollActiveConversation(-composerFullPage);
        return;
      }
      if (key.name === "pagedown") {
        key.preventDefault();
        scrollActiveConversation(composerFullPage);
        return;
      }

      if (key.name === "tab" && activeMode === "board-post") {
        if (editingChannel) {
          key.preventDefault();
          const clean = liveComposerChannel.trim().replace(/^#/, "") || "general";
          updateComposerChannel(clean);
          updateComposerEditingChannel(false);
          return;
        }
        // In All activity / Open decisions (or when composer has text), Tab cycles target `#channel`;
        // on an empty specific channel, Tab switches between Channels sidebar and Channel Feed!
        if (
          (!isSpecificBoardChannel || liveComposerText.length > 0) &&
          postableChannels.length > 0
        ) {
          key.preventDefault();
          const cur = liveComposerChannel.trim().replace(/^#/, "");
          const idx = postableChannels.indexOf(cur);
          const delta = key.shift ? -1 : 1;
          const nextIdx =
            idx < 0
              ? 0
              : (idx + delta + postableChannels.length) % postableChannels.length;
          updateComposerChannel(postableChannels[nextIdx]!);
          return;
        }
      }

      // Agents pane switching when composer is empty (`←` returns from Conversation to Agent List; `←` in Full-Screen goes back to 2-pane Agents!)
      if (
        activeTab === "agents" &&
        !editingChannel &&
        liveComposerText === "" &&
        key.name === "left" &&
        !key.meta &&
        !key.ctrl &&
        !key.super
      ) {
        key.preventDefault();
        if (focusedSessionIdRef.current) {
          updateFocusedSessionId(null);
        }
        updateAgentsFocus("list");
        unfocusComposer();
        return;
      }

      // Slack-style pane switching in Board when composer is empty (Tab / ← / →)
      if (
        activeTab === "board" &&
        !editingChannel &&
        liveComposerText === ""
      ) {
        if (key.name === "tab") {
          key.preventDefault();
          if (boardThreadOpenRef.current) {
            closeBoardThreadDrawer(true);
            focusBoardPane("channels");
          } else {
            focusBoardPane(boardFocus === "channels" ? "messages" : "channels");
          }
          return;
        }
        if (key.name === "left" && !key.meta && !key.ctrl && !key.super) {
          key.preventDefault();
          if (boardThreadOpenRef.current) {
            closeBoardThreadDrawer(true);
          } else {
            focusBoardPane("channels");
          }
          return;
        }
        if (key.name === "right" && !key.meta && !key.ctrl && !key.super) {
          key.preventDefault();
          if (boardFocus === "channels") {
            setBoardFocus("messages");
          } else if (!boardThreadOpenRef.current && selectedThreadSummary) {
            openBoardThreadDrawer(true);
          }
          return;
        }
      }

      // Ctrl+K in Board Post: if mid-line, let native textarea run delete-to-line-end;
      // if at EOL (or editingChannel), toggle custom `#channel` editor!
      if (key.ctrl && key.name === "k" && activeMode === "board-post") {
        if (editingChannel) {
          key.preventDefault();
          const clean = liveComposerChannel.trim().replace(/^#/, "") || "general";
          updateComposerChannel(clean);
          updateComposerEditingChannel(false);
          return;
        }
        if (isCursorAtEndOfLine(composerTextareaRef.current)) {
          key.preventDefault();
          updateComposerEditingChannel(true);
          return;
        }
        return;
      }

      // Ctrl+E: if cursor is mid-line, let native textarea jump to end-of-line (iTerm2/Emacs);
      // if already at end-of-line (or empty), open external `$EDITOR`!
      if (key.ctrl && key.name === "e" && !editingChannel) {
        if (!isCursorAtEndOfLine(composerTextareaRef.current)) {
          return;
        }
        key.preventDefault();
        if (!props.backend.editTextInEditor) {
          setNotice({ level: "warn", text: "External editor is unavailable in this backend." });
        } else {
          const initial = liveComposerText;
          const draftKeyAtOpen = activeDraftKeyRef.current;
          const hint =
            activeMode === "board-reply"
              ? "board-reply"
              : activeMode === "board-post" || activeMode === "team-post"
                ? `board-post-${liveComposerChannel.replace(/[^a-zA-Z0-9_-]/g, "-")}`
                : "agent-message";
          void (async () => {
            try {
              let edited: string | null = null;
              await app.suspendTerminal(async () => {
                edited = await props.backend.editTextInEditor!(initial, hint);
              });
              if (edited !== null) {
                updateComposerText(edited, draftKeyAtOpen);
                updateMentionSelectedIdx(0);
                mentionNavigatedRef.current = false;
                updateMentionDismissedStart(null);
              }
            } catch (err) {
              setNotice({
                level: "error",
                text: `Editor failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          })();
        }
        return;
      }

      // Ctrl+U when empty scrolls conversation up half a page; otherwise native delete-to-line-start!
      if (key.ctrl && key.name === "u" && !editingChannel && liveComposerText.length === 0) {
        key.preventDefault();
        scrollActiveConversation(-composerHalfPage);
        return;
      }

      // Ctrl+D when empty scrolls conversation down half a page; otherwise native forward-delete!
      if (key.ctrl && key.name === "d" && !editingChannel && liveComposerText.length === 0) {
        key.preventDefault();
        scrollActiveConversation(composerHalfPage);
        return;
      }

      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPastedChunk(clip);
        return;
      }

      // Shift+Enter / Option+Enter / Ctrl+J are handled natively by ComposerTextarea's newline action!
      if (key.name === "return" && (editingChannel || (!key.shift && !key.meta))) {
        key.preventDefault();
        if (editingChannel) {
          const clean = liveComposerChannel.trim().replace(/^#/, "") || "general";
          updateComposerChannel(clean);
          updateComposerEditingChannel(false);
          return;
        }
        if (liveMentionQuery && liveMentionSuggestions.length > 0) {
          const idx = Math.max(0, Math.min(liveMentionSuggestions.length - 1, mentionSelectedIdxRef.current));
          const chosen = liveMentionSuggestions[idx]!;
          const isExactMatch =
            liveMentionQuery.query.length > 0 &&
            liveMentionQuery.query.toLowerCase() === chosen.insert.toLowerCase();
          if (mentionNavigatedRef.current || !isExactMatch) {
            applyComposerText(
              applyMentionCompletion(liveComposerText, liveMentionQuery.startIdx, chosen),
            );
            updateMentionDismissedStart(null);
            return;
          }
        }
        if (liveAgentAcQuery && liveAgentAcSuggestions.length > 0) {
          const idx = Math.max(0, Math.min(liveAgentAcSuggestions.length - 1, mentionSelectedIdxRef.current));
          const chosen = liveAgentAcSuggestions[idx]!;
          const isExactMatch =
            liveAgentAcQuery.query.length > 0 &&
            (chosen.insert.toLowerCase() === liveComposerText.trim().toLowerCase() ||
              liveAgentAcQuery.query.toLowerCase() === chosen.insert.slice(1).toLowerCase());
          if (mentionNavigatedRef.current || !isExactMatch) {
            applyComposerText(
              applyAgentAutocomplete(liveComposerText, liveAgentAcQuery.startIdx, chosen),
            );
            updateMentionDismissedStart(null);
            return;
          }
        }
        const text = liveComposerText.trim();
        const targetCh = liveComposerChannel.trim().replace(/^#/, "") || postTargetChannel;

        // Empty Enter drills into full-screen Session View / Team Board / Board Thread Drawer!
        if (!text) {
          if (activeTab === "agents" && !focusedSession) {
            if (selectedRow?.kind === "team") {
              const teamCh = selectedRow.team.boardChannel.trim().replace(/^#/, "");
              setSelectedChannelKeyState(teamCh);
              setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
              setThreadScrollOffset(0);
              updateComposerChannel(teamCh);
              closeBoardThreadDrawer(true);
              switchTab("board");
            } else if (selectedRow?.kind === "agent") {
              setSessionViewFollowMode(true);
              setSessionViewScrollOffset(0);
              updateFocusedSessionId(selectedRow.session.id);
            }
          } else if (activeTab === "board") {
            if (boardFocus === "channels") {
              setBoardFocus("messages");
            } else if (boardFocus === "messages" && !boardThreadOpenRef.current && selectedThreadSummary) {
              openBoardThreadDrawer(true);
            }
          }
          return;
        }

        // Built-in conversation slash commands (`/interrupt`, `/auto-approve`, `/steer <msg>`)
        if ((activeMode === "agent" || activeMode === "assistant") && activeConversationSession) {
          if (text === "/interrupt" && props.backend.interruptSession) {
            trackAnalytics({ type: "nav.command", kind: "slash", command: "/interrupt" });
            clearComposerDraft();
            void props.backend
              .interruptSession(activeConversationSession.id)
              .then((res) =>
                setNotice({
                  level: "info",
                  text: res.interrupted
                    ? `Interrupt sent to ${activeConversationSession.name}`
                    : `${activeConversationSession.name} is idle.`,
                }),
              )
              .catch(() => {});
            return;
          }
          if (
            (text === "/auto-approve" ||
              text === "/auto-approve on" ||
              text === "/auto-approve off") &&
            props.backend.setAutoApprove
          ) {
            trackAnalytics({ type: "nav.command", kind: "slash", command: "/auto-approve" });
            clearComposerDraft();
            const nextEnabled =
              text === "/auto-approve on"
                ? true
                : text === "/auto-approve off"
                  ? false
                  : !activeConversationSession.autoApprovePermissions;
            void props.backend
              .setAutoApprove(activeConversationSession.id, nextEnabled)
              .then((res) =>
                setNotice({
                  level: "info",
                  text: res.enabled
                    ? `Auto-approve enabled for ${activeConversationSession.name} (future permissions approved automatically)`
                    : `Auto-approve disabled for ${activeConversationSession.name} (will prompt for permissions)`,
                }),
              )
              .catch((err) =>
                setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
              );
            return;
          }
          if (
            (text === "/quota clear" || text === "/quota-clear" || text === "/unblock") &&
            props.backend.clearQuota
          ) {
            trackAnalytics({ type: "nav.command", kind: "slash", command: text.split(/\s+/)[0] ?? "/quota-clear" });
            clearComposerDraft();
            const sq = resolveEffectiveQuotaForSession(
              snapshot.harnessQuotas,
              activeConversationSession,
            );
            const bucket = sq?.bucket;
            void props.backend
              .clearQuota({
                harness: activeConversationSession.harness,
                host: activeConversationSession.host,
                ...(bucket ? { bucket } : {}),
                resume: true,
              })
              .then((res) => {
                const label = res.bucket ? `${res.harness}/${res.bucket}` : res.harness;
                setNotice({
                  level: "info",
                  text: res.cleared
                    ? `Cleared quota for ${label}${res.resumedSessionIds.length > 0 ? ` — resuming ${res.resumedSessionIds.length} session(s)` : ""}.`
                    : `No active quota pause for ${label}.`,
                });
              })
              .catch((err) =>
                setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
              );
            return;
          }
          if (text.startsWith("/steer ") && props.backend.steerSession) {
            const steerBody = text.slice("/steer ".length).trim();
            if (steerBody) {
              trackAnalytics({ type: "nav.command", kind: "slash", command: "/steer" });
              const steerDraftKey = activeDraftKeyRef.current;
              clearComposerDraft();
              confirmResponse(
                props.backend.steerSession(activeConversationSession.id, steerBody),
                `Could not steer ${activeConversationSession.name}`,
                (res) =>
                  setNotice({
                    level: "info",
                    text: res.steered
                      ? `Steering ${activeConversationSession.name} immediately`
                      : `Queued steer for ${activeConversationSession.name}`,
                  }),
                () => restoreDraft(steerDraftKey, liveComposerText),
              );
              return;
            }
          }
        }

        // A typed note + Enter answers the ACTIVE interaction card (deny-with-note for a permission,
        // free-text answer for a question) — only when that card is the request on screen for THIS
        // composer's conversation, accepts notes, and has been on screen for `APPROVAL_ARM_MS`.
        const noteTarget = activeRequest;
        if (
          noteTarget?.kind === "interaction" &&
          noteTarget.acceptsNote &&
          ((activeMode === "agent" && noteTarget.scope === "agent" && noteTarget.sessionId === visibleAgentSession?.id) ||
            (activeMode === "assistant" && noteTarget.scope === "assistant")) &&
          props.backend.respondInteraction
        ) {
          if (!isApprovalArmed(noteTarget.key)) {
            key.preventDefault();
            setNotice({ level: "warn", text: "Request just appeared — press enter again to answer it." });
            return;
          }
          const noteDraftKey = activeDraftKeyRef.current;
          clearComposerDraft();
          const interaction = noteTarget.interaction;
          const isPerm = interaction.kind === "permission";
          confirmResponse(
            props.backend.respondInteraction({
              sessionId: noteTarget.sessionId,
              interactionId: interaction.id,
              decision: isPerm ? "deny" : "allow",
              comment: text,
              ...(!isPerm && interaction.questions?.[0]
                ? { answers: { [interaction.questions[0].id]: [text] } }
                : {}),
            }),
            isPerm ? `Could not deny ${interaction.toolName ?? "tool"} with your note` : `Could not send your answer to ${noteTarget.session.name}`,
            () =>
              setNotice({
                level: "info",
                text: isPerm
                  ? `Denied ${interaction.toolName ?? "tool"} with note`
                  : `Sent answer to ${noteTarget.session.name}`,
              }),
            // The typed note is never lost: it goes back into the composer.
            () => restoreDraft(noteDraftKey, liveComposerText),
          );
          return;
        }

        // Eligibility BEFORE anything is cleared: a reply to a post that is still sending has no
        // thread to go to yet — keep the draft and say so (no backend call).
        if (activeMode === "board-reply" && selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
          setNotice({ level: "info", text: PENDING_POST_NOTICE });
          return;
        }
        // The draft is cleared optimistically and RESTORED if the backend rejects the send.
        const sentDraftKey = activeDraftKeyRef.current;
        const sentDraft = liveComposerText;
        const restoreSent = () => restoreDraft(sentDraftKey, sentDraft);
        clearComposerDraft();
        if (activeMode === "assistant") {
          if (!props.backend.sendAssistantMessage) {
            setNotice({ level: "error", text: "Assistant messaging is unavailable in this backend." });
            return;
          }
          setAssistantFollowMode(true);
          confirmResponse(
            props.backend.sendAssistantMessage(text),
            "Could not send to the hq2 Assistant",
            () => {
              if (props.backend.getAssistantTranscript) {
                void props.backend
                  .getAssistantTranscript(160)
                  .then((snap) => setAssistantTranscript(snap))
                  .catch(() => {});
              }
            },
            restoreSent,
          );
        } else if (activeMode === "agent") {
          const targetSession =
            focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : undefined);
          if (!targetSession) return;
          const willQueue =
            targetSession.runtimeMode === "protocol" &&
            (targetSession.status === "working" || targetSession.status === "waiting_for_input");
          const isQuotaProbe = targetSession.status === "quota_limited";
          confirmResponse(
            props.backend.sendInput(
              targetSession.id,
              text,
              isQuotaProbe
                ? { literal: true, enter: true, source: { kind: "human" } }
                : { literal: true, enter: true },
            ),
            `Could not ${willQueue ? "queue" : "send"} your message to ${targetSession.name}`,
            () =>
              setNotice({
                level: "info",
                text: willQueue
                  ? `Queued message for ${targetSession.name} (delivers after current turn)`
                  : isQuotaProbe
                    ? `Sent probe message to ${targetSession.name} (will auto-resume fleet if quota recovered)`
                    : `Sent message to ${targetSession.name}`,
              }),
            restoreSent,
          );
        } else if (
          activeMode === "team-post" &&
          selectedRow?.kind === "team" &&
          props.backend.postBoardMessage
        ) {
          const teamCh = selectedRow.team.boardChannel.trim().replace(/^#/, "");
          const opt = buildOptimisticBoardEntry({ channel: teamCh, text });
          const teamPostStartedAt = Date.now();
          setOptimisticPosts((prev) => [{ tempId: opt.tempId, summary: opt.summary, root: opt.message }, ...prev]);
          void props.backend
            .postBoardMessage(teamCh, text)
            .then(async (created) => {
              const elapsed = Date.now() - teamPostStartedAt;
              if (elapsed > 3_000) {
                trackAnalytics({ type: "friction.slow_send", channel: "thread", waitMs: elapsed, failed: false });
              }
              const updated = await props.backend.listBoardThreads(teamCh).catch(() => null);
              if (updated) {
                const withCreated =
                  created && !updated.some((t) => t.id === (created.threadId || created.id))
                    ? [boardMessageToSummary(created), ...updated]
                    : updated;
                setTeamPeekThreads(withCreated);
              } else if (created) {
                setTeamPeekThreads((prev) => [boardMessageToSummary(created), ...prev]);
              }
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              setNotice({ level: "info", text: `Posted new message in #${teamCh}` });
            })
            .catch((err) => {
              trackAnalytics({
                type: "friction.slow_send",
                channel: "thread",
                waitMs: Math.max(0, Date.now() - teamPostStartedAt),
                failed: true,
              });
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              restoreSent();
              setNotice({ level: "error", text: `Could not post: ${errText(err)}` });
            });
        } else if (activeMode === "board-reply" && selectedThreadSummary) {
          const targetThread = selectedThreadSummary;
          if (targetThread.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
            setNotice({ level: "info", text: PENDING_POST_NOTICE });
            return;
          }
          const opt = buildOptimisticBoardEntry({
            channel: targetThread.channel,
            text,
            threadId: targetThread.id,
          });
          const replyStartedAt = Date.now();
          setOptimisticReplies((prev) => ({
            ...prev,
            [targetThread.id]: [...(prev[targetThread.id] ?? []), opt.message],
          }));
          setThreadStickToBottom(true);
          setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
          void props.backend
            .replyBoardThread(targetThread.id, text)
            .then(async (created) => {
              const elapsed = Date.now() - replyStartedAt;
              if (elapsed > 3_000) {
                trackAnalytics({ type: "friction.slow_send", channel: "thread", waitMs: elapsed, failed: false });
              }
              const updated = await props.backend.readBoardThread(targetThread.id).catch(() => null);
              if (updated) {
                const merged: BoardThread =
                  created && !updated.replies.some((r) => r.id === created.id)
                    ? { ...updated, replies: [...updated.replies, created] }
                    : updated;
                if (activeThreadIdRef.current === targetThread.id) {
                  setActiveThread(merged);
                  setThreadStickToBottom(true);
                  setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
                }
              } else if (created && activeThreadIdRef.current === targetThread.id) {
                setActiveThread((prev) =>
                  prev && prev.root.id === targetThread.id
                    ? { ...prev, replies: [...prev.replies, created] }
                    : prev,
                );
              }
              setOptimisticReplies((prev) => {
                const remaining = (prev[targetThread.id] ?? []).filter((m) => m.id !== opt.tempId);
                if (remaining.length === 0) {
                  const next = { ...prev };
                  delete next[targetThread.id];
                  return next;
                }
                return { ...prev, [targetThread.id]: remaining };
              });
              void refreshBoardData();
              setNotice({ level: "info", text: `Replied in #${targetThread.channel}` });
            })
            .catch((err) => {
              trackAnalytics({
                type: "friction.slow_send",
                channel: "thread",
                waitMs: Math.max(0, Date.now() - replyStartedAt),
                failed: true,
              });
              setOptimisticReplies((prev) => {
                const remaining = (prev[targetThread.id] ?? []).filter((m) => m.id !== opt.tempId);
                if (remaining.length === 0) {
                  const next = { ...prev };
                  delete next[targetThread.id];
                  return next;
                }
                return { ...prev, [targetThread.id]: remaining };
              });
              restoreSent();
              setNotice({ level: "error", text: `Could not reply: ${errText(err)}` });
            });
        } else if (activeMode === "board-post" && props.backend.postBoardMessage) {
          const opt = buildOptimisticBoardEntry({ channel: targetCh, text });
          const boardPostStartedAt = Date.now();
          setOptimisticPosts((prev) => [{ tempId: opt.tempId, summary: opt.summary, root: opt.message }, ...prev]);
          if (selectedChannelKey !== BOARD_CHANNEL_ALL && selectedChannelKey !== targetCh) {
            setSelectedChannelKeyState(targetCh);
          }
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          void props.backend
            .postBoardMessage(targetCh, text)
            .then(async (created) => {
              const elapsed = Date.now() - boardPostStartedAt;
              if (elapsed > 3_000) {
                trackAnalytics({ type: "friction.slow_send", channel: "thread", waitMs: elapsed, failed: false });
              }
              const channelsPromise = props.backend.listBoardChannels
                ? props.backend.listBoardChannels().catch(() => [] as string[])
                : Promise.resolve([] as string[]);
              const threadsPromise = props.backend
                .listBoardThreads()
                .catch(() => [] as BoardThreadSummary[]);
              const [chs, list] = await Promise.all([channelsPromise, threadsPromise]);
              const confirmedId = created ? created.threadId || created.id : null;
              const finalThreads =
                created && confirmedId && !list.some((t) => t.id === confirmedId)
                  ? [boardMessageToSummary(created), ...list]
                  : list;
              setBoardChannels(chs);
              setBoardThreads(finalThreads);
              if (created && activeThreadIdRef.current === opt.tempId) {
                setActiveThread({ root: created, replies: [] });
              }
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              if (confirmedId) moveDraft(`board-reply:${opt.tempId}`, `board-reply:${confirmedId}`);
              setNotice({ level: "info", text: `Posted new conversation in #${targetCh}` });
            })
            .catch((err) => {
              trackAnalytics({
                type: "friction.slow_send",
                channel: "thread",
                waitMs: Math.max(0, Date.now() - boardPostStartedAt),
                failed: true,
              });
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              restoreSent();
              setNotice({ level: "error", text: `Could not post: ${errText(err)}` });
            });
        }
        return;
      }

      // All other editing keys (typing, arrows, Option+Left/Right, Alt+b/f, Option+Backspace,
      // Ctrl+A/E/F/B/W/U/K/D, Delete, Home/End, Cmd+Left/Right, Shift+Enter, Ctrl+J, Undo/Redo)
      // flow straight through to OpenTUI's focused <textarea> / <input>!
      // Fallback for fast same-tick bursts right after toggling focus before React commits focus():
      if (editingChannel) {
        if (!channelInputRef.current?.focused) {
          if (key.name === "backspace") updateComposerChannel(liveComposerChannel.slice(0, -1));
          else if (key.sequence && !key.ctrl && !key.meta) {
            const clean = key.sequence.replace(/[\r\n\s#]+/g, "");
            if (clean) updateComposerChannel(`${liveComposerChannel}${clean}`);
          }
        }
      } else if (!composerTextareaRef.current?.focused) {
        if (key.name === "backspace") applyComposerText(liveComposerText.slice(0, -1));
        else if (key.sequence && !key.ctrl && !key.meta) {
          const sanitized = key.sequence
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
          if (sanitized) applyComposerText(`${liveComposerText}${sanitized}`);
        }
      }
      return;
    }

    // Command palette (`:`) in keys/reader mode (never while typing or inside a `less` prompt)
    if (
      key.sequence === ":" &&
      !key.ctrl &&
      !key.meta &&
      (owner === "keys" || owner === "conv-reader" || owner === "thread-reader")
    ) {
      key.preventDefault();
      openPalette();
      return;
    }

    // `less` search (`/`, `?`) and filter (`&`) prompt input inside Board Thread reader
    if (owner === "thread-prompt") {
      const livePrompt = getLiveThreadPromptText();
      if (key.name === "escape") {
        key.preventDefault();
        updateThreadPromptMode("none");
        updateThreadPromptText("");
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const rawInput = livePrompt;
        const mode = threadPromptModeRef.current;
        updateThreadPromptMode("none");
        updateThreadPromptText("");

        if (mode === "filter") {
          const nextFilter = rawInput.trim() || null;
          setThreadFilterPattern(nextFilter);
          setThreadStickToBottom(!nextFilter);
          setThreadScrollOffset(nextFilter ? 0 : Number.MAX_SAFE_INTEGER);
          setThreadActiveMatchLine(null);
          setThreadStatusMessage(nextFilter ? `Filtered: &${nextFilter}` : "Filter cleared");
          return;
        }

        const direction: SearchDirection = mode === "search-fwd" ? "forward" : "backward";
        const query = rawInput || threadSearchQuery || "";
        if (!query) {
          setThreadStatusMessage("No previous search pattern");
          return;
        }
        setThreadSearchQuery(query);
        setThreadSearchDirection(direction);
        setThreadSearchHighlightOn(true);
        const matches = findMatchingLineIndices(filteredThreadLines, query);
        const fromLine =
          direction === "forward"
            ? clampedThreadScroll
            : Math.min(filteredThreadLines.length - 1, clampedThreadScroll + boardLayout.maxThreadLines - 1);
        const hit = findNextMatch({
          matchIndices: matches,
          fromLine,
          direction,
          inclusive: true,
        });
        if (!hit) {
          setThreadActiveMatchLine(null);
          setThreadStatusMessage(`Pattern not found: ${query}`);
        } else {
          setThreadFollowMode(false);
          setThreadActiveMatchLine(hit.lineIndex);
          const target = Math.min(maxThreadScroll, Math.max(0, hit.lineIndex));
          setThreadStickToBottom(target >= maxThreadScroll);
          setThreadScrollOffset(target);
          setThreadStatusMessage(
            `${direction === "forward" ? "/" : "?"}${query} · match ${hit.matchPos + 1}/${matches.length}${hit.wrapped ? " (wrapped)" : ""}`,
          );
        }
        return;
      }
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPastedChunk(clip);
        return;
      }
      if (key.name === "backspace" && livePrompt.length === 0) {
        key.preventDefault();
        updateThreadPromptMode("none");
        return;
      }
      if (!threadPromptInputRef.current?.focused) {
        if (key.name === "backspace") updateThreadPromptText(livePrompt.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          updateThreadPromptText(`${livePrompt}${key.sequence}`);
        }
      }
      return;
    }

    // Authentic `less` pager keybindings when Thread Drawer is open in Reader/Hotkey mode
    if (owner === "thread-reader") {
      // Ctrl+C stops Follow mode first (just like `less F`), otherwise exits client
      if (key.ctrl && key.name === "c") {
        if (threadFollowMode) {
          setThreadFollowMode(false);
          setThreadStatusMessage("Follow mode stopped");
        } else {
          app.exit();
        }
        return;
      }

      // Accumulate numeric count prefix (e.g. `10j`, `50%`, `20g`, `2n`)
      if (
        !key.ctrl &&
        !key.meta &&
        key.sequence &&
        /^[0-9]$/.test(key.sequence) &&
        (threadCountPrefixRef.current.length > 0 || key.sequence !== "0")
      ) {
        if (threadCountPrefixRef.current.length < 5) {
          updateThreadCountPrefix(`${threadCountPrefixRef.current}${key.sequence}`);
        }
        return;
      }

      const consumeCount = (): number | undefined => {
        const raw = threadCountPrefixRef.current;
        if (!raw) return undefined;
        updateThreadCountPrefix("");
        const n = Number.parseInt(raw, 10);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };

      const clampScroll = (next: number) => Math.max(0, Math.min(maxThreadScroll, next));
      const scrollThreadTo = (target: number) => {
        const next = clampScroll(target);
        setThreadScrollOffset(next);
        setThreadStickToBottom(next >= maxThreadScroll);
      };
      const fullPage = Math.max(1, boardLayout.maxThreadLines - 1);
      const halfPage = Math.max(1, Math.floor(boardLayout.maxThreadLines / 2));

      // `h` opens full hq2 Help summary (just like `man less`)
      if (key.sequence === "h" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setModal({ kind: "help" });
        return;
      }

      // `Esc`: stop follow -> clear count -> clear search highlight -> close Thread Drawer
      if (key.name === "escape") {
        if (threadFollowMode) {
          setThreadFollowMode(false);
          setThreadStatusMessage("Follow mode stopped");
        } else if (threadCountPrefixRef.current) {
          updateThreadCountPrefix("");
        } else if (threadSearchQuery && threadSearchHighlightOn) {
          setThreadSearchHighlightOn(false);
          setThreadActiveMatchLine(null);
          setThreadStatusMessage("Search highlight cleared");
        } else {
          closeBoardThreadDrawer(true);
        }
        return;
      }

      // `Alt+u` (`ESC-u` in less): toggle search highlight
      if (key.meta && key.name === "u") {
        updateThreadCountPrefix("");
        if (threadSearchQuery) {
          setThreadSearchHighlightOn((v) => !v);
        }
        return;
      }

      // `q` / `Q`: stop follow mode, or close Thread Drawer back to Channel Feed (like quitting `less`)
      if ((key.sequence === "q" || key.sequence === "Q") && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        if (threadFollowMode) {
          setThreadFollowMode(false);
          setThreadStatusMessage("Follow mode stopped");
        } else {
          closeBoardThreadDrawer(true);
        }
        return;
      }

      // Close Thread Drawer (`←` returns to Channel Feed; `Tab` opens Channels sidebar)
      if (key.name === "left") {
        updateThreadCountPrefix("");
        closeBoardThreadDrawer(true);
        return;
      }
      if (key.name === "tab") {
        updateThreadCountPrefix("");
        closeBoardThreadDrawer(false);
        focusBoardPane("channels");
        return;
      }

      // Search (`/`, `?`) and line filtering (`&`)
      if (key.sequence === "/" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        updateThreadPromptMode("search-fwd");
        updateThreadPromptText("");
        return;
      }
      if (key.sequence === "?" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        updateThreadPromptMode("search-bwd");
        updateThreadPromptText("");
        return;
      }
      if (key.sequence === "&" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        updateThreadPromptMode("filter");
        updateThreadPromptText("");
        return;
      }

      // Repeat search (`n` same direction, `N` reverse direction)
      if ((key.sequence === "n" || key.sequence === "N") && !key.ctrl && !key.meta) {
        const count = consumeCount() ?? 1;
        if (!threadSearchQuery) {
          setThreadStatusMessage("No previous search pattern (press / or ?)");
          return;
        }
        const dir: SearchDirection =
          key.sequence === "n"
            ? threadSearchDirection
            : threadSearchDirection === "forward"
              ? "backward"
              : "forward";
        setThreadSearchHighlightOn(true);
        const anchor = threadActiveMatchLine ?? clampedThreadScroll;
        const hit = findNextMatch({
          matchIndices: threadMatchIndices,
          fromLine: anchor,
          direction: dir,
          count,
          inclusive: false,
        });
        if (!hit) {
          setThreadStatusMessage(`Pattern not found: ${threadSearchQuery}`);
        } else {
          setThreadFollowMode(false);
          setThreadActiveMatchLine(hit.lineIndex);
          scrollThreadTo(hit.lineIndex);
          setThreadStatusMessage(
            `${dir === "forward" ? "/" : "?"}${threadSearchQuery} · match ${hit.matchPos + 1}/${threadMatchIndices.length}${hit.wrapped ? " (wrapped)" : ""}`,
          );
        }
        return;
      }

      // Follow mode (`F` in `less`)
      if (key.sequence === "F" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setThreadFollowMode(true);
        setThreadStickToBottom(true);
        setThreadScrollOffset(maxThreadScroll);
        setThreadStatusMessage("FOLLOW: waiting for new replies · Esc / q / Ctrl+C to stop");
        return;
      }

      // Scroll down 1 line (or N): j, ↓, Enter, e, ^E, ^N, ^J
      if (
        key.name === "down" ||
        key.name === "return" ||
        key.sequence === "j" ||
        key.sequence === "e" ||
        (key.ctrl && (key.name === "e" || key.name === "n" || key.name === "j"))
      ) {
        const step = consumeCount() ?? 1;
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll + step);
        return;
      }

      // Scroll up 1 line (or N): k, ↑, y, ^Y, ^P, ^K
      if (
        key.name === "up" ||
        key.sequence === "k" ||
        key.sequence === "y" ||
        (key.ctrl && (key.name === "y" || key.name === "p" || key.name === "k"))
      ) {
        const step = consumeCount() ?? 1;
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll - step);
        return;
      }

      // Half-page down: d, ^D (if count N specified, scroll N lines like `man less`)
      if (key.sequence === "d" || (key.ctrl && key.name === "d")) {
        const step = consumeCount() ?? halfPage;
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll + step);
        return;
      }

      // Half-page up: u, ^U
      if (key.sequence === "u" || (key.ctrl && key.name === "u")) {
        const step = consumeCount() ?? halfPage;
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll - step);
        return;
      }

      // Full-page down: Space, f, ^F, ^V, z, PgDn
      if (
        key.name === "space" ||
        key.name === "pagedown" ||
        key.sequence === "f" ||
        key.sequence === "z" ||
        (key.ctrl && (key.name === "f" || key.name === "v"))
      ) {
        const step = consumeCount() ?? fullPage;
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll + step);
        return;
      }

      // Full-page up: b, ^B, w, PgUp, Alt+v
      if (
        key.name === "pageup" ||
        key.sequence === "b" ||
        key.sequence === "w" ||
        (key.ctrl && key.name === "b") ||
        (key.meta && key.name === "v")
      ) {
        const step = consumeCount() ?? fullPage;
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        scrollThreadTo(clampedThreadScroll - step);
        return;
      }

      // Top / line N: g, <
      if ((key.sequence === "g" || key.sequence === "<") && !key.ctrl) {
        const lineNum = consumeCount();
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        scrollThreadTo(lineNum ? lineNum - 1 : 0);
        return;
      }

      // Bottom / line N: G, >
      if ((key.sequence === "G" || key.sequence === ">") && !key.ctrl) {
        const lineNum = consumeCount();
        setThreadStatusMessage(null);
        scrollThreadTo(lineNum ? lineNum - 1 : maxThreadScroll);
        return;
      }

      // Percent jump: N% (default 0%)
      if (key.sequence === "%" && !key.ctrl && !key.meta) {
        const pctVal = Math.max(0, Math.min(100, consumeCount() ?? 0));
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        scrollThreadTo(Math.round((pctVal / 100) * maxThreadScroll));
        return;
      }

      // hq2 Board actions kept active inside Thread reader
      if (key.sequence === "r" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        if (selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
          setNotice({ level: "info", text: PENDING_POST_NOTICE });
        } else if (selectedThreadSummary) {
          updateBoardComposerKind("board-reply");
          updateComposerEditingChannel(false);
          updateComposerFocused(true);
        } else {
          setNotice({
            level: "warn",
            text: "No conversation selected to reply to — p posts a new message.",
          });
        }
        return;
      }
      if (key.sequence === "p" && props.backend.postBoardMessage && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        updateComposerChannel(postTargetChannel);
        closeBoardThreadDrawer(true);
        return;
      }
      if (key.sequence === "c" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        copyActiveContent("full");
        return;
      }
      if (key.sequence === "R" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setThreadStatusMessage("Reloading thread...");
        void refreshBoardData().then(() => {
          if (selectedThreadSummary && !selectedThreadSummary.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
            void props.backend
              .readBoardThread(selectedThreadSummary.id)
              .then((t) => {
                setActiveThread(t);
                setThreadStatusMessage("Thread reloaded");
              })
              .catch(() => {});
          }
        });
        return;
      }
      if (key.sequence === "B" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setModal({ kind: "settings", section: "board", focus: "content" });
        return;
      }
      if (key.sequence === "a" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setThreadFollowMode(false);
        switchTab("agents");
        updateFocusedSessionId(null);
        updateAgentsFocus("list");
        updateComposerFocused(false);
        return;
      }
      if (key.sequence === "s" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setThreadFollowMode(false);
        switchTab("assistant");
        updateComposerFocused(true);
        return;
      }
      // Consume unrecognized keys in Thread reader so they don't accidentally open unrelated modals
      if (threadCountPrefixRef.current) updateThreadCountPrefix("");
      return;
    }

    // Inline arrow-based Move Mode: move the grabbed agent across teams or to Standalone
    const activeMove = moveModeRef.current;
    if (activeMove) {
      const moveTargets: Array<string | null> = [...snapshot.teams.map((t) => t.id), null];
      const curTargetIdx = Math.max(0, moveTargets.indexOf(activeMove.targetTeamId));

      if (key.name === "escape" || key.sequence === "M" || key.sequence === "q") {
        const sid = activeMove.sessionId;
        followSessionIdRef.current = sid;
        updateMoveMode(null);
        setNotice({ level: "info", text: "Move cancelled." });
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        const nextIdx = Math.max(0, curTargetIdx - 1);
        updateMoveMode({ ...activeMove, targetTeamId: moveTargets[nextIdx] ?? null });
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        const nextIdx = Math.min(moveTargets.length - 1, curTargetIdx + 1);
        updateMoveMode({ ...activeMove, targetTeamId: moveTargets[nextIdx] ?? null });
        return;
      }
      if (key.name === "left" || key.sequence === "h") {
        // Outdent directly to Standalone
        updateMoveMode({ ...activeMove, targetTeamId: null });
        return;
      }
      if (key.name === "right" || key.sequence === "l") {
        if (snapshot.teams.length > 0) {
          if (activeMove.targetTeamId === null) {
            updateMoveMode({
              ...activeMove,
              targetTeamId: snapshot.teams[snapshot.teams.length - 1]!.id,
            });
          } else {
            const teamIdx = snapshot.teams.findIndex((t) => t.id === activeMove.targetTeamId);
            const nextTeam = snapshot.teams[(teamIdx + 1) % snapshot.teams.length]!;
            updateMoveMode({ ...activeMove, targetTeamId: nextTeam.id });
          }
        }
        return;
      }
      if (key.sequence === "r") {
        const currentEffectiveRestart =
          activeMove.restartOverride ?? Boolean(activeMove.targetTeamId);
        updateMoveMode({ ...activeMove, restartOverride: !currentEffectiveRestart });
        return;
      }
      if (key.name === "return") {
        const { sessionId, originalTeamId, targetTeamId, restartOverride } = activeMove;
        const movingSession = snapshot.sessions.find((s) => s.id === sessionId);
        followSessionIdRef.current = sessionId;
        updateMoveMode(null);

        if (targetTeamId === originalTeamId) {
          setNotice({ level: "info", text: "Agent stayed in its current location." });
          return;
        }
        if (!props.backend.moveSession) {
          setNotice({ level: "error", text: "Move is unavailable in this backend." });
          return;
        }
        const destTeam = targetTeamId
          ? snapshot.teams.find((t) => t.id === targetTeamId)
          : undefined;
        const label = movingSession?.title || movingSession?.name || sessionId;
        const destLabel = destTeam ? `team ${destTeam.name}` : "Standalone";
        setNotice({ level: "info", text: `Moving ${label} to ${destLabel}...` });
        void props.backend
          .moveSession({
            target: sessionId,
            intoTeamId: targetTeamId,
            restart: restartOverride,
          })
          .then(() => {
            setNotice({ level: "info", text: `Moved ${label} to ${destLabel}` });
          })
          .catch((err) => {
            setNotice({
              level: "error",
              text: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }
      return;
    }

    // `less` search (`/`, `?`) and filter (`&`) prompt input inside Conversation Reader (Preview OR Full-Screen)
    if (owner === "conv-prompt") {
      const convSession = focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : null);
      const convMaxVisible = activeConversationViewportRows();
      const convMaxScroll = Math.max(0, filteredActiveConvLines.length - convMaxVisible);
      const convCurrentScroll = sessionViewFollowMode
        ? convMaxScroll
        : Math.max(0, Math.min(sessionViewScrollOffset, convMaxScroll));

      const liveConvPrompt = getLiveConvPromptText();
      if (key.name === "escape") {
        key.preventDefault();
        updateConvPromptMode("none");
        updateConvPromptText("");
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const rawInput = liveConvPrompt;
        const mode = convPromptModeRef.current;
        updateConvPromptMode("none");
        updateConvPromptText("");

        if (mode === "filter") {
          const nextFilter = rawInput.trim() || null;
          setConvFilterPattern(nextFilter);
          setSessionViewFollowMode(!nextFilter);
          setSessionViewScrollOffset(0);
          setConvActiveMatchLine(null);
          setConvStatusMessage(nextFilter ? `Filtered: &${nextFilter}` : "Filter cleared");
          return;
        }

        const direction: SearchDirection = mode === "search-fwd" ? "forward" : "backward";
        const query = rawInput || convSearchQuery || "";
        if (!query) {
          setConvStatusMessage("No previous search pattern");
          return;
        }
        setConvSearchQuery(query);
        setConvSearchDirection(direction);
        setConvSearchHighlightOn(true);
        const matches = findMatchingConversationLineIndices(filteredActiveConvLines, query);
        const fromLine =
          direction === "forward"
            ? convCurrentScroll
            : Math.min(filteredActiveConvLines.length - 1, convCurrentScroll + convMaxVisible - 1);
        const hit = findNextMatch({
          matchIndices: matches,
          fromLine,
          direction,
          inclusive: true,
        });
        if (!hit) {
          setConvActiveMatchLine(null);
          setConvStatusMessage(`Pattern not found: ${query}`);
        } else {
          setSessionViewFollowMode(false);
          setConvActiveMatchLine(hit.lineIndex);
          setSessionViewScrollOffset(Math.min(convMaxScroll, Math.max(0, hit.lineIndex)));
          setConvStatusMessage(
            `${direction === "forward" ? "/" : "?"}${query} · match ${hit.matchPos + 1}/${matches.length}${hit.wrapped ? " (wrapped)" : ""}`,
          );
        }
        return;
      }
      if (key.ctrl && key.name === "v") {
        key.preventDefault();
        const clip = app.pasteText();
        if (clip) applyPastedChunk(clip);
        return;
      }
      if (key.name === "backspace" && liveConvPrompt.length === 0) {
        key.preventDefault();
        updateConvPromptMode("none");
        return;
      }
      if (!convPromptInputRef.current?.focused) {
        if (key.name === "backspace") updateConvPromptText(liveConvPrompt.slice(0, -1));
        else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
          updateConvPromptText(`${liveConvPrompt}${key.sequence}`);
        }
      }
      void convSession;
      return;
    }

    // Authentic `less` pager keybindings in Conversation Reader (both 2-pane Preview AND Full-Screen SessionView!)
    const activeConvReaderSession =
      owner === "conv-reader" && activeTab === "agents" && !composerFocusedRef.current
        ? focusedSessionIdRef.current && focusedSession
          ? focusedSession
          : agentsFocusRef.current === "conversation" && selectedRow?.kind === "agent"
            ? selectedRow.session
            : null
        : null;

    if (activeConvReaderSession) {
      const isFullScreen = Boolean(focusedSessionIdRef.current && focusedSession);
      const convMaxVisible = activeConversationViewportRows();
      const convMaxScroll = Math.max(0, filteredActiveConvLines.length - convMaxVisible);
      const convCurrentScroll = sessionViewFollowMode
        ? convMaxScroll
        : Math.max(0, Math.min(sessionViewScrollOffset, convMaxScroll));
      const clampConvScroll = (next: number) => Math.max(0, Math.min(convMaxScroll, next));
      const fullPage = Math.max(1, convMaxVisible - 1);
      const halfPage = Math.max(1, Math.floor(convMaxVisible / 2));
      const isExplicitFollow = Boolean(sessionViewFollowMode && convStatusMessage?.startsWith("FOLLOW"));

      const exitConvReader = () => {
        updateConvCountPrefix("");
        if (isFullScreen) {
          updateFocusedSessionId(null);
        }
        updateAgentsFocus("list");
        updateComposerFocused(false);
      };

      // Ctrl+C stops explicit Follow mode first, otherwise exits client
      if (key.ctrl && key.name === "c") {
        if (isExplicitFollow) {
          setSessionViewFollowMode(false);
          setConvStatusMessage("Follow mode stopped");
        } else {
          app.exit();
        }
        return;
      }

      // Accumulate numeric count prefix (e.g. `10j`, `50%`, `20g`, `2n`)
      if (
        !key.ctrl &&
        !key.meta &&
        key.sequence &&
        /^[0-9]$/.test(key.sequence) &&
        (convCountPrefixRef.current.length > 0 || key.sequence !== "0")
      ) {
        if (convCountPrefixRef.current.length < 5) {
          updateConvCountPrefix(`${convCountPrefixRef.current}${key.sequence}`);
        }
        return;
      }

      const consumeCount = (): number | undefined => {
        const raw = convCountPrefixRef.current;
        if (!raw) return undefined;
        updateConvCountPrefix("");
        const n = Number.parseInt(raw, 10);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };

      // `h` opens Help summary (just like `man less`)
      if (key.sequence === "h" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        setModal({ kind: "help" });
        return;
      }

      // `Esc`: cancel queued attach -> stop explicit follow -> clear count -> clear search highlight -> exit reader
      if (key.name === "escape") {
        if (pendingAttachAfterTurnRef.current?.sessionId === activeConvReaderSession.id) {
          updatePendingAttachAfterTurn(null);
          setNotice({ level: "info", text: "Canceled queued tmux attach." });
        } else if (isExplicitFollow) {
          setSessionViewFollowMode(false);
          setConvStatusMessage("Follow mode stopped");
        } else if (convCountPrefixRef.current) {
          updateConvCountPrefix("");
        } else if (convSearchQuery && convSearchHighlightOn) {
          setConvSearchHighlightOn(false);
          setConvActiveMatchLine(null);
          setConvStatusMessage("Search highlight cleared");
        } else {
          exitConvReader();
        }
        return;
      }

      // `Alt+u` (`ESC-u` in less): toggle search highlight
      if (key.meta && key.name === "u") {
        updateConvCountPrefix("");
        if (convSearchQuery) {
          setConvSearchHighlightOn((v) => !v);
        }
        return;
      }

      // `q` / `Q`: stop explicit follow mode, or exit reader back to Agent List
      if ((key.sequence === "q" || key.sequence === "Q") && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        if (isExplicitFollow) {
          setSessionViewFollowMode(false);
          setConvStatusMessage("Follow mode stopped");
        } else {
          exitConvReader();
        }
        return;
      }

      // `←` / `Tab`: return cleanly to Agent List
      if (key.name === "left" || key.name === "tab") {
        exitConvReader();
        return;
      }

      // `→` / `r`: re-focus message composer immediately!
      if (key.name === "right" || (key.sequence === "r" && !key.ctrl && !key.meta)) {
        updateConvCountPrefix("");
        updateComposerEditingChannel(false);
        updateComposerFocused(true);
        return;
      }

      // Search (`/`, `?`) and line filtering (`&`)
      if (key.sequence === "/" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        updateConvPromptMode("search-fwd");
        updateConvPromptText("");
        return;
      }
      if (key.sequence === "?" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        updateConvPromptMode("search-bwd");
        updateConvPromptText("");
        return;
      }
      if (key.sequence === "&" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        updateConvPromptMode("filter");
        updateConvPromptText("");
        return;
      }

      // Repeat search (`n` same direction, `N` reverse direction)
      if ((key.sequence === "n" || key.sequence === "N") && !key.ctrl && !key.meta) {
        const count = consumeCount() ?? 1;
        if (!convSearchQuery) {
          setConvStatusMessage("No previous search pattern (press / or ?)");
          return;
        }
        const dir: SearchDirection =
          key.sequence === "n"
            ? convSearchDirection
            : convSearchDirection === "forward"
              ? "backward"
              : "forward";
        setConvSearchHighlightOn(true);
        const anchor = convActiveMatchLine ?? convCurrentScroll;
        const hit = findNextMatch({
          matchIndices: convMatchIndices,
          fromLine: anchor,
          direction: dir,
          count,
          inclusive: false,
        });
        if (!hit) {
          setConvStatusMessage(`Pattern not found: ${convSearchQuery}`);
        } else {
          setSessionViewFollowMode(false);
          setConvActiveMatchLine(hit.lineIndex);
          setSessionViewScrollOffset(clampConvScroll(hit.lineIndex));
          setConvStatusMessage(
            `${dir === "forward" ? "/" : "?"}${convSearchQuery} · match ${hit.matchPos + 1}/${convMatchIndices.length}${hit.wrapped ? " (wrapped)" : ""}`,
          );
        }
        return;
      }

      // Follow mode (`F` in `less`)
      if (key.sequence === "F" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        setSessionViewFollowMode(true);
        setSessionViewScrollOffset(convMaxScroll);
        setConvStatusMessage("FOLLOW: waiting for new output · Esc / q / Ctrl+C to stop");
        return;
      }

      // Scroll down 1 line (or N): j, ↓, Enter, e, ^E, ^N, ^J
      if (
        key.name === "down" ||
        key.name === "return" ||
        key.sequence === "j" ||
        key.sequence === "e" ||
        (key.ctrl && (key.name === "e" || key.name === "n" || key.name === "j"))
      ) {
        const step = consumeCount() ?? 1;
        setConvStatusMessage(null);
        const next = clampConvScroll(convCurrentScroll + step);
        setSessionViewScrollOffset(next);
        if (next >= convMaxScroll) setSessionViewFollowMode(true);
        return;
      }

      // Scroll up 1 line (or N): k, ↑, y, ^P, ^K
      if (
        key.name === "up" ||
        key.sequence === "k" ||
        key.sequence === "y" ||
        (key.ctrl && (key.name === "p" || key.name === "k"))
      ) {
        const step = consumeCount() ?? 1;
        setSessionViewFollowMode(false);
        setConvStatusMessage(null);
        setSessionViewScrollOffset(clampConvScroll(convCurrentScroll - step));
        return;
      }

      // Half-page down: d, ^D
      if (key.sequence === "d" || (key.ctrl && key.name === "d")) {
        const step = consumeCount() ?? halfPage;
        setConvStatusMessage(null);
        const next = clampConvScroll(convCurrentScroll + step);
        setSessionViewScrollOffset(next);
        if (next >= convMaxScroll) setSessionViewFollowMode(true);
        return;
      }

      // Half-page up: u, ^U
      if (key.sequence === "u" || (key.ctrl && key.name === "u")) {
        const step = consumeCount() ?? halfPage;
        setSessionViewFollowMode(false);
        setConvStatusMessage(null);
        setSessionViewScrollOffset(clampConvScroll(convCurrentScroll - step));
        return;
      }

      // Full-page down: Space, f, ^F, ^V, z, PgDn
      if (
        key.name === "space" ||
        key.name === "pagedown" ||
        key.sequence === "f" ||
        key.sequence === "z" ||
        (key.ctrl && (key.name === "f" || key.name === "v"))
      ) {
        const step = consumeCount() ?? fullPage;
        setConvStatusMessage(null);
        const next = clampConvScroll(convCurrentScroll + step);
        setSessionViewScrollOffset(next);
        if (next >= convMaxScroll) setSessionViewFollowMode(true);
        return;
      }

      // Full-page up: b, ^B, w, PgUp, Alt+v
      if (
        key.name === "pageup" ||
        key.sequence === "b" ||
        key.sequence === "w" ||
        (key.ctrl && key.name === "b") ||
        (key.meta && key.name === "v")
      ) {
        const step = consumeCount() ?? fullPage;
        setSessionViewFollowMode(false);
        setConvStatusMessage(null);
        setSessionViewScrollOffset(clampConvScroll(convCurrentScroll - step));
        return;
      }

      // Top / line N: g, <
      if ((key.sequence === "g" || key.sequence === "<") && !key.ctrl) {
        const lineNum = consumeCount();
        setSessionViewFollowMode(false);
        setConvStatusMessage(null);
        setSessionViewScrollOffset(clampConvScroll(lineNum ? lineNum - 1 : 0));
        return;
      }

      // Bottom / line N: G, >
      if ((key.sequence === "G" || key.sequence === ">") && !key.ctrl) {
        const lineNum = consumeCount();
        setConvStatusMessage(null);
        const next = clampConvScroll(lineNum ? lineNum - 1 : convMaxScroll);
        setSessionViewScrollOffset(next);
        if (!lineNum || next >= convMaxScroll) setSessionViewFollowMode(true);
        return;
      }

      // Percent jump: N% (default 0%)
      if (key.sequence === "%" && !key.ctrl && !key.meta) {
        const pctVal = Math.max(0, Math.min(100, consumeCount() ?? 0));
        setSessionViewFollowMode(false);
        setConvStatusMessage(null);
        setSessionViewScrollOffset(clampConvScroll(Math.round((pctVal / 100) * convMaxScroll)));
        return;
      }

      // hq2 Conversation actions kept active inside Conversation `less` Reader
      if (key.sequence === "v" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        setVerboseTranscript((v) => !v);
        return;
      }
      if ((key.sequence === "c" || key.sequence === "Y") && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        copyActiveContent("full");
        return;
      }
      if (key.sequence === "t" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        requestTmuxAttach(activeConvReaderSession);
        return;
      }
      if (
        key.sequence === "!" &&
        pendingAttachAfterTurnRef.current?.sessionId === activeConvReaderSession.id
      ) {
        updateConvCountPrefix("");
        runTmuxAttach(activeConvReaderSession, true);
        return;
      }
      if (
        key.sequence === "R" &&
        (activeConvReaderSession.status === "stopped" ||
          activeConvReaderSession.status === "crashed" ||
          activeConvReaderSession.status === "error")
      ) {
        updateConvCountPrefix("");
        void props.backend.startSession(activeConvReaderSession.id).catch(() => {});
        return;
      }
      if ((key.sequence === "o" || key.sequence === "O") && !isFullScreen && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        updateFocusedSessionId(activeConvReaderSession.id);
        return;
      }
      if (key.sequence === "i" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        void props.backend
          .openInIde2({
            host: activeConvReaderSession.host,
            cwd: activeConvReaderSession.cwd,
            repoRoot: activeConvReaderSession.repoRoot,
          })
          .then(() =>
            setNotice({
              level: "info",
              text: `Opened ${activeConvReaderSession.repoRoot || activeConvReaderSession.cwd} in ide2`,
            }),
          )
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.sequence === "s" && !key.ctrl && !key.meta) {
        updateConvCountPrefix("");
        updateFocusedSessionId(null);
        switchTab("assistant");
        updateComposerFocused(true);
        return;
      }

      if (convCountPrefixRef.current) updateConvCountPrefix("");
      return;
    }

    // Quit client only (hq2d & agents stay running!)
    if (key.sequence === "q" || (key.ctrl && key.name === "c")) {
      app.exit();
      return;
    }

    // Global tab switching & unified Settings modal
    if (key.sequence === "a") {
      switchTab("agents");
      updateFocusedSessionId(null);
      updateAgentsFocus("list");
      updateComposerFocused(false);
      return;
    }
    if (key.sequence === "b") {
      switchTab("board");
      closeBoardThreadDrawer(true);
      return;
    }
    if (key.sequence === "s") {
      switchTab("assistant");
      updateComposerFocused(true);
      return;
    }
    if (key.sequence === "n") {
      setModal({ kind: "new" });
      return;
    }
    if (key.sequence === "m") {
      setModal({ kind: "import" });
      return;
    }
    if (key.sequence === "S") {
      void refreshTemplates(props.cwd).catch(() => {});
      setModal({ kind: "settings", section: "assistant", focus: "content" });
      return;
    }
    if (key.sequence === "H") {
      setModal({ kind: "settings", section: "hosts", focus: "content" });
      return;
    }
    if (key.sequence === "P") {
      setModal({ kind: "settings", section: "plugins", focus: "content" });
      return;
    }
    if (key.sequence === "T") {
      const activeRepoRoot =
        selectedRow?.kind === "team"
          ? selectedRow.team.repoRoot
          : selectedRow?.kind === "agent"
            ? selectedRow.session.repoRoot
            : undefined;
      void refreshTemplates(activeRepoRoot ?? props.cwd).catch(() => {});
      setModal({ kind: "settings", section: "templates", focus: "content" });
      return;
    }
    if (key.sequence === "B") {
      setModal({ kind: "settings", section: "board", focus: "content" });
      return;
    }
    if (key.sequence === "?") {
      setModal({ kind: "help" });
      return;
    }
    if (key.sequence === "Y") {
      copyActiveContent("full");
      return;
    }
    if (key.sequence === "y") {
      copyActiveContent("latest");
      return;
    }
    if (key.sequence === "L" && activeTab === "board" && props.backend.runVercelLogin) {
      void app
        .suspendTerminal(() => props.backend.runVercelLogin!())
        .then(() => props.backend.checkBoardStatus?.(true))
        .then(() => props.backend.listBoardThreads())
        .then((list) => setBoardThreads(list))
        .catch(() => {});
      return;
    }
    if (key.sequence === "/") {
      // The filter input lives in the Agents sidebar: only open it where it is visible.
      if (activeTab === "agents") openAgentFilter();
      return;
    }

    // Plugin view shortcuts
    for (const pv of snapshot.pluginViews) {
      if (pv.shortcut && key.sequence === pv.shortcut) {
        switchTab({ pluginId: pv.pluginId, viewId: pv.viewId, title: pv.title });
        return;
      }
    }

    if (activeTab === "agents") {
      if (key.name === "escape") {
        // List focus: Esc only backs out of hq2 UI state (never reaches an agent).
        if (pendingAttachAfterTurnRef.current) {
          updatePendingAttachAfterTurn(null);
          setNotice({ level: "info", text: "Canceled queued tmux attach." });
        } else if (revealSessionIdRef.current) {
          updateRevealSessionId(null);
        } else if (notice) {
          setNotice(null);
        }
      } else if (key.name === "up" || key.sequence === "k") {
        if (notice) setNotice(null);
        selectRowIndex(clampedRowIdx - 1);
      } else if (key.name === "down" || key.sequence === "j") {
        if (notice) setNotice(null);
        selectRowIndex(clampedRowIdx + 1);
      } else if (key.name === "right" || key.name === "tab") {
        // Switch focus from Agent List -> Conversation (right pane) and auto-focus the message input!
        if (selectedRow?.kind === "agent") {
          updateAgentsFocus("conversation");
          updateComposerEditingChannel(false);
          updateComposerFocused(true);
        } else if (selectedRow?.kind === "team" && props.backend.postBoardMessage) {
          updateAgentsFocus("conversation");
          updateComposerChannel(selectedRow.team.boardChannel.trim().replace(/^#/, ""));
          updateComposerEditingChannel(false);
          updateComposerFocused(true);
        }
      } else if (key.name === "return") {
        if (selectedRow?.kind === "team") {
          const teamCh = selectedRow.team.boardChannel.trim().replace(/^#/, "");
          setSelectedChannelKeyState(teamCh);
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          setThreadScrollOffset(0);
          updateComposerChannel(teamCh);
          closeBoardThreadDrawer(true);
          switchTab("board");
        } else if (selectedRow?.kind === "agent") {
          const targetSession = selectedRow.session;
          updateAgentsFocus("conversation");
          updateFocusedSessionId(targetSession.id);
          updateComposerFocused(true);
        }
      } else if (key.sequence === "t" && selectedRow?.kind === "agent") {
        requestTmuxAttach(selectedRow.session);
      } else if (key.sequence === "v" && selectedRow?.kind === "agent") {
        setVerboseTranscript((v) => !v);
      } else if (key.name === "space" && selectedRow?.kind === "agent") {
        updateAgentsFocus("conversation");
        updateComposerEditingChannel(false);
        updateComposerFocused(true);
      } else if (
        (key.name === "space" || key.sequence === "p") &&
        selectedRow?.kind === "team" &&
        props.backend.postBoardMessage
      ) {
        updateAgentsFocus("conversation");
        updateComposerChannel(selectedRow.team.boardChannel.trim().replace(/^#/, ""));
        updateComposerEditingChannel(false);
        updateComposerFocused(true);
      } else if (key.sequence === "+" || key.name === "+") {
        const team =
          selectedRow?.kind === "team"
            ? selectedRow.team
            : selectedRow?.kind === "agent"
              ? selectedRow.team
              : undefined;
        if (team) {
          setModal({ kind: "add-member", team });
        } else {
          setModal({ kind: "new" });
        }
      } else if (key.sequence === "x" && selectedRow) {
        if (selectedRow.kind === "agent") {
          void props.backend.stopSession(selectedRow.session.id).catch(() => {});
        } else {
          void props.backend.stopTeam(selectedRow.team.id).catch(() => {});
        }
      } else if (key.sequence === "d" && selectedRow) {
        if (selectedRow.kind === "agent") {
          const s = selectedRow.session;
          const label = s.title || s.name;
          if (s.status !== "stopped" && s.desiredState !== "stopped") {
            setNotice({
              level: "warn",
              text: `Stop "${label}" first (x), then delete it (d).`,
            });
          } else {
            updateConfirmDelete({ kind: "agent", id: s.id, label });
          }
        } else {
          const team = selectedRow.team;
          const activeMembers = snapshot.sessions.filter(
            (s) => s.teamId === team.id && s.status !== "stopped" && s.desiredState !== "stopped",
          );
          if (activeMembers.length > 0) {
            setNotice({
              level: "warn",
              text: `Stop team "${team.name}" first (x), then delete it (d).`,
            });
          } else {
            updateConfirmDelete({ kind: "team", id: team.id, label: team.name });
          }
        }
      } else if (key.sequence === "r" && selectedRow) {
        if (selectedRow.kind === "agent") {
          void props.backend.startSession(selectedRow.session.id).catch(() => {});
        } else {
          void props.backend.startTeam(selectedRow.team.id).catch(() => {});
        }
      } else if (key.sequence === "c" && selectedRow?.kind === "team") {
        if (!props.backend.updateTeamTemplate) {
          setNotice({ level: "warn", text: "Switching cooperation model is unavailable in this backend." });
        } else {
          void refreshTemplates(selectedRow.team.repoRoot ?? props.cwd).catch(() => {});
          setModal({ kind: "team-mode", team: selectedRow.team });
        }
      } else if (key.sequence === "e" && selectedRow?.kind === "team") {
        if (!props.backend.editTextInEditor || !props.backend.updateTeamContext) {
          setNotice({ level: "warn", text: "Editing team context requires an editor backend." });
        } else {
          const team = selectedRow.team;
          void (async () => {
            try {
              let edited: string | null = null;
              await app.suspendTerminal(async () => {
                edited = await props.backend.editTextInEditor!(
                  team.context ?? "",
                  `team-${team.name}-context`,
                );
              });
              if (edited !== null) {
                const updated = await props.backend.updateTeamContext!(team.id, edited);
                setNotice({
                  level: "info",
                  text: updated.context
                    ? `Updated shared context for team "${team.name}".`
                    : `Cleared shared context for team "${team.name}".`,
                });
              }
            } catch (err) {
              setNotice({
                level: "error",
                text: `Context edit failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          })();
        }
      } else if (key.sequence === "M" && selectedRow?.kind === "agent") {
        if (!props.backend.moveSession) {
          setNotice({ level: "error", text: "Move is unavailable in this backend." });
        } else if (snapshot.teams.length === 0 && !selectedRow.session.teamId) {
          setNotice({
            level: "warn",
            text: "No teams available to move into — n creates a team first.",
          });
        } else {
          updateMoveMode({
            sessionId: selectedRow.session.id,
            originalTeamId: selectedRow.session.teamId ?? null,
            targetTeamId: selectedRow.session.teamId ?? null,
          });
          setNotice(null);
        }
      } else if (key.sequence === "i" && selectedRow) {
        const label =
          selectedRow.kind === "agent"
            ? selectedRow.session.title || selectedRow.session.name
            : `Team ${selectedRow.team.name}`;
        if (props.backend.resolveIde2Targets) {
          const resolveParams: ResolveIde2TargetsParams =
            selectedRow.kind === "agent"
              ? {
                  sessionId: selectedRow.session.id,
                  host: selectedRow.session.host,
                  cwd: selectedRow.session.cwd,
                  repoRoot: selectedRow.session.repoRoot,
                }
              : {
                  teamId: selectedRow.team.id,
                  cwd: selectedRow.team.cwd,
                  repoRoot: selectedRow.team.repoRoot,
                };
          void props.backend
            .resolveIde2Targets(resolveParams)
            .then(async (repos) => {
              if (repos.length === 0) {
                const hintPath =
                  selectedRow.kind === "agent"
                    ? selectedRow.session.cwd
                    : selectedRow.team.repoRoot ?? selectedRow.team.cwd ?? label;
                setNotice({
                  level: "warn",
                  text: `Cannot open ${hintPath} in ide2: no Git repository found.`,
                });
                return;
              }
              if (repos.length === 1) {
                const only = repos[0]!;
                await props.backend.openInIde2({
                  host: only.host,
                  cwd: only.path,
                  repoRoot: only.path,
                });
                setNotice({ level: "info", text: `Opened ${only.path} in ide2` });
                return;
              }
              setModal({ kind: "ide2-picker", label, repos });
            })
            .catch((err) =>
              setNotice({
                level: "error",
                text: err instanceof Error ? err.message : String(err),
              }),
            );
        } else {
          const ideTarget =
            selectedRow.kind === "agent"
              ? selectedRow.session
              : selectedRow.team.repoRoot
                ? {
                    host: "local",
                    cwd: selectedRow.team.repoRoot,
                    repoRoot: selectedRow.team.repoRoot,
                  }
                : null;
          if (!ideTarget) {
            setNotice({
              level: "error",
              text: `Team ${selectedRow.kind === "team" ? selectedRow.team.name : ""} has no repository path.`,
            });
          } else {
            const displayPath = ideTarget.repoRoot || ideTarget.cwd;
            void props.backend
              .openInIde2(ideTarget)
              .then(() => setNotice({ level: "info", text: `Opened ${displayPath} in ide2` }))
              .catch((err) =>
                setNotice({
                  level: "error",
                  text: err instanceof Error ? err.message : String(err),
                }),
              );
          }
        }
      } else {
        const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
        if (keyToken) noteClassicNoopKey(keyToken);
        return;
      }
      flushClassicNoopKey();
      return;
    }

    if (activeTab === "board") {
      // Slack 2-pane Hotkey navigation: Tab toggles Channels ↔ Feed; ← Channels; →/Enter opens Thread Drawer
      if (key.name === "tab") {
        focusBoardPane(boardFocus === "channels" ? "messages" : "channels");
        return;
      }
      if (key.name === "left" || key.sequence === "h") {
        if (boardThreadOpenRef.current) {
          closeBoardThreadDrawer(false);
        } else {
          focusBoardPane("channels");
        }
        return;
      }
      if (key.name === "right" || key.sequence === "l") {
        if (boardFocus === "channels") {
          setBoardFocus("messages");
        } else if (selectedThreadSummary) {
          openBoardThreadDrawer(false);
        }
        return;
      }
      if (key.name === "escape") {
        if (boardThreadOpenRef.current) {
          closeBoardThreadDrawer(true);
        } else {
          updateComposerFocused(true);
        }
        return;
      }
      if (key.sequence === "R") {
        setNotice({ level: "info", text: "Refreshing Vercel Board..." });
        void refreshBoardData().then(() => {
          if (selectedThreadSummary && !selectedThreadSummary.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
            void props.backend.readBoardThread(selectedThreadSummary.id).then((t) => setActiveThread(t)).catch(() => {});
          }
          setNotice({ level: "info", text: "Board refreshed" });
        });
        return;
      }
      if (key.sequence === "r") {
        if (selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
          setNotice({ level: "info", text: PENDING_POST_NOTICE });
        } else if (selectedThreadSummary) {
          openBoardThreadDrawer(true);
        } else {
          setNotice({
            level: "warn",
            text: "No message selected to reply to — p posts in the channel.",
          });
        }
        return;
      }
      if (key.sequence === "p" && props.backend.postBoardMessage) {
        updateComposerChannel(postTargetChannel);
        closeBoardThreadDrawer(true);
        return;
      }

      if (boardFocus === "channels") {
        if (key.name === "up" || key.sequence === "k") {
          const nextIdx = Math.max(0, clampedChannelIdx - 1);
          const nextCh = channelItems[nextIdx];
          setSelectedChannelKeyState(nextCh?.key ?? BOARD_CHANNEL_ALL);
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
          setThreadStickToBottom(true);
          if (nextCh?.kind === "channel") updateComposerChannel(nextCh.key);
        } else if (key.name === "down" || key.sequence === "j") {
          const nextIdx = Math.min(Math.max(0, channelItems.length - 1), clampedChannelIdx + 1);
          const nextCh = channelItems[nextIdx];
          setSelectedChannelKeyState(nextCh?.key ?? BOARD_CHANNEL_ALL);
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
          setThreadStickToBottom(true);
          if (nextCh?.kind === "channel") updateComposerChannel(nextCh.key);
        } else if (key.name === "return") {
          setBoardFocus("messages");
          updateComposerFocused(true);
        } else if (key.name === "space") {
          setBoardFocus("messages");
          updateComposerFocused(true);
        }
        return;
      }

      if (boardFocus === "messages") {
        const lastIdx = Math.max(0, visibleBoardThreads.length - 1);
        if (key.name === "up" || key.sequence === "k") {
          setSelectedThreadIdx(Math.max(0, clampedThreadIdx - 1));
        } else if (key.name === "down" || key.sequence === "j") {
          const nextIdx = Math.min(lastIdx, clampedThreadIdx + 1);
          setSelectedThreadIdx(nextIdx >= lastIdx ? Number.MAX_SAFE_INTEGER : nextIdx);
        } else if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
          setSelectedThreadIdx(Math.max(0, clampedThreadIdx - 6));
        } else if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
          const nextIdx = Math.min(lastIdx, clampedThreadIdx + 6);
          setSelectedThreadIdx(nextIdx >= lastIdx ? Number.MAX_SAFE_INTEGER : nextIdx);
        } else if (key.name === "return" && selectedThreadSummary) {
          openBoardThreadDrawer(false);
        } else if (key.name === "space") {
          updateComposerFocused(true);
        } else {
          const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
          if (keyToken) noteClassicNoopKey(keyToken);
          return;
        }
        flushClassicNoopKey();
        return;
      }
    }

    if (activeTab === "assistant") {
      const asst = snapshot.assistant;
      const isConfigured = Boolean(asst?.config.harness && asst.config.enabled !== false);
      const installedProbes = snapshot.harnesses.filter((h) => h.available);

      if (!isConfigured) {
        if (installedProbes.length > 0) {
          if (key.name === "up" || key.sequence === "k") {
            const next =
              (assistantSetupIdxRef.current - 1 + installedProbes.length) % installedProbes.length;
            assistantSetupIdxRef.current = next;
            setAssistantSetupIdx(next);
            return;
          }
          if (key.name === "down" || key.sequence === "j") {
            const next = (assistantSetupIdxRef.current + 1) % installedProbes.length;
            assistantSetupIdxRef.current = next;
            setAssistantSetupIdx(next);
            return;
          }
          if (key.name === "return" && props.backend.updateConfig) {
            const chosen = installedProbes[assistantSetupIdxRef.current % installedProbes.length];
            if (chosen) {
              void props.backend
                .updateConfig({
                  assistant: { enabled: true, harness: chosen.id },
                })
                .then((nextSnap) => {
                  setSnapshot(nextSnap);
                  updateComposerFocused(true);
                  setNotice({
                    level: "info",
                    text: `hq2 Assistant enabled with ${chosen.id}. Start typing below to chat.`,
                  });
                })
                .catch((err) =>
                  setNotice({
                    level: "error",
                    text: err instanceof Error ? err.message : String(err),
                  }),
                );
            }
            return;
          }
        }
        return;
      }

      const asstMaxRows = activeConversationViewportRows();
      const asstMaxScroll = Math.max(0, assistantViewLines.length - asstMaxRows);
      const asstCurScroll = assistantFollowMode
        ? asstMaxScroll
        : Math.min(assistantScrollOffset, asstMaxScroll);
      const asstHalfPage = Math.max(1, Math.floor(asstMaxRows / 2));

      if (key.name === "space" || key.name === "return" || key.name === "escape") {
        updateComposerEditingChannel(false);
        updateComposerFocused(true);
        return;
      }
      if (key.sequence === "v") {
        setVerboseTranscript((v) => !v);
        return;
      }
      if (key.sequence === "g") {
        if (asst?.config.codeEditPolicy === "read-only") {
          setNotice({
            level: "warn",
            text: 'Code-edit policy is "read-only" — change it in Settings (S) first.',
          });
        } else if (asst?.codeEditGrant) {
          void props.backend
            .revokeAssistantCodeEdit?.()
            .then(() => setNotice({ level: "info", text: "Revoked hq2 Assistant code-edit access." }))
            .catch(() => {});
        } else {
          void props.backend
            .respondAssistantCodeEdit?.("session", "Granted manually from Assistant view")
            .then(() =>
              setNotice({
                level: "warn",
                text: "Granted hq2 Assistant code-edit access for this session — g revokes.",
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
        }
        return;
      }
      if (key.sequence === "N" && props.backend.resetAssistant) {
        void props.backend
          .resetAssistant()
          .then(() => {
            setAssistantTranscript(null);
            setAssistantScrollOffset(0);
            setAssistantFollowMode(true);
            setNotice({ level: "info", text: "Started a fresh hq2 Assistant conversation." });
          })
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.sequence === "t" && props.backend.attachAssistant) {
        void app
          .suspendTerminal(() => props.backend.attachAssistant!({ allowInterrupt: false }))
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.name === "up" || key.sequence === "k") {
        setAssistantFollowMode(false);
        setAssistantScrollOffset(Math.max(0, asstCurScroll - 1));
        return;
      }
      if (key.name === "down" || key.sequence === "j") {
        const next = Math.min(asstMaxScroll, asstCurScroll + 1);
        setAssistantScrollOffset(next);
        if (next >= asstMaxScroll) setAssistantFollowMode(true);
        return;
      }
      if (key.name === "pageup" || key.sequence === "u" || (key.ctrl && key.name === "u")) {
        setAssistantFollowMode(false);
        setAssistantScrollOffset(Math.max(0, asstCurScroll - asstHalfPage));
        return;
      }
      if (key.name === "pagedown" || key.sequence === "d" || (key.ctrl && key.name === "d")) {
        const next = Math.min(asstMaxScroll, asstCurScroll + asstHalfPage);
        setAssistantScrollOffset(next);
        if (next >= asstMaxScroll) setAssistantFollowMode(true);
        return;
      }
      if (key.sequence === "G") {
        setAssistantScrollOffset(asstMaxScroll);
        setAssistantFollowMode(true);
        return;
      }
      const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
      if (keyToken) noteClassicNoopKey(keyToken);
    }
  });

  // Composer text width: pane − padding(2) − rounded frame(2) − frame padding(2) − prompt(2) − cursor slack(1).
  const rightComposerWidth = Math.max(12, columns - paneLeftWidth - 9);
  const rightComposerDisplay = useMemo(
    () =>
      effectiveComposerMode === "agent" || effectiveComposerMode === "team-post"
        ? buildComposerDisplayLines(composerText, rightComposerWidth, 4, composerFocused)
        : { lines: [""], hiddenAbove: 0, totalLines: 1, paragraphCount: 1 },
    [effectiveComposerMode, composerText, rightComposerWidth, composerFocused],
  );
  // Exact Agents-preview row budget (see `computeAgentPreviewMetrics`): ONE value sizes the
  // viewport, bounds the request card and drives key scrolling.
  const previewPaneWidth = Math.max(24, columns - paneLeftWidth);
  const agentComposerExtraRows =
    effectiveComposerMode === "agent" ? agentPreviewComposerLines(rightComposerDisplay) + 2 : 0;
  const previewAcRows =
    effectiveComposerMode === "agent" && !focusedSession
      ? computeAgentPreviewAutocompleteRows(agentAutocompleteState, composerFocused)
      : 0;
  // The preview draws exactly `displayedRequest` (the same value keys answer) — never its own pick.
  const previewRequest =
    !focusedSession && selectedRow?.kind === "agent" && displayedRequest && "sessionId" in displayedRequest &&
    displayedRequest.sessionId === selectedRow.session.id
      ? displayedRequest
      : null;
  const fullScreenRequest =
    focusedSession && displayedRequest && "sessionId" in displayedRequest && displayedRequest.sessionId === focusedSession.id
      ? displayedRequest
      : null;
  const previewReaderActive =
    activeTab === "agents" &&
    !focusedSession &&
    agentsFocus === "conversation" &&
    selectedRow?.kind === "agent" &&
    !composerFocused;
  const previewLessBarRows =
    selectedRow?.kind === "agent" && !focusedSession
      ? computeConversationLessBarRows({
          promptMode: convPromptMode,
          countPrefix: convCountPrefix,
          statusMessage: convStatusMessage,
          filterPattern: convFilterPattern,
          readerActive: previewReaderActive,
        })
      : 0;
  // `↑`/`↓`/`Enter` reach a selectable card except while the Agents sidebar list owns them.
  const cardSelectKeysLive = !(activeTab === "agents" && !focusedSession && agentsFocus === "list");
  const previewMetrics = computeAgentPreviewMetrics({
    bodyRows: agentsBodyRows,
    paneWidth: previewPaneWidth,
    request: previewRequest,
    status: selectedRow?.kind === "agent" ? selectedRow.session.status : "completed",
    plan: selectedRow?.kind === "agent" ? effectiveTranscript.plan : null,
    verbose: verboseTranscript,
    composerRows: agentComposerExtraRows,
    autocompleteRows: previewAcRows,
    lessBarRows: previewLessBarRows,
    nav: cardNav,
    selectKeysLive: cardSelectKeysLive,
  });
  const previewMaxLines = previewMetrics.maxVisibleLines;
  const previewMaxScroll = Math.max(0, filteredActiveConvLines.length - previewMaxLines);
  const previewClampedScroll = sessionViewFollowMode
    ? previewMaxScroll
    : Math.max(0, Math.min(sessionViewScrollOffset, previewMaxScroll));

  // Mouse wheel (only wired when the `mouse` pref is on): sidebar wheel moves the selection,
  // conversation-preview wheel scrolls the transcript. Inert while any overlay is open.
  const wheelDelta = (event: { scroll?: { direction: string } }): number =>
    event.scroll?.direction === "up" ? -1 : event.scroll?.direction === "down" ? 1 : 0;
  const handleSidebarWheel = (event: { scroll?: { direction: string } }) => {
    const d = wheelDelta(event);
    if (!d || overlayOpen || moveMode) return;
    selectRowIndex(clampedRowIdx + d);
  };
  const handlePreviewWheel = (event: { scroll?: { direction: string } }) => {
    const d = wheelDelta(event) * 3;
    if (!d || overlayOpen || selectedRow?.kind !== "agent") return;
    const next = Math.max(0, Math.min(previewMaxScroll, previewClampedScroll + d));
    setSessionViewScrollOffset(next);
    setSessionViewFollowMode(d > 0 && next >= previewMaxScroll);
  };

  // Content behind an open overlay recedes (see `overlayDimOpacity`); 1 = untouched.
  const overlayDim = overlayOpen ? overlayDimOpacity() : { content: 1, chrome: 1 };

  const toastWidth = Math.max(24, Math.min(columns - 2, Math.max(48, Math.floor(columns * 0.6))));
  const dialogWidth = Math.max(30, Math.min(64, columns - 4));

  // Single global footer hint strip: plain context mirroring what owns the keyboard right now.
  const footerVisibleSession = activeTab === "agents" ? visibleAgentSession : null;
  // "Card pending" = the active request (same value rendering / arming / dispatch use).
  const footerCardPending = Boolean(activeRequest);
  // The pill / hints come from the SAME owner the key handler routes by (rendered state).
  const footerOwner = resolveKeyboardOwner(keyboardOwnerInput({ live: false }));
  const footerContext = useMemo<FooterHintContext>(
    () => ({
      tab: typeof activeTab === "string" ? activeTab : "plugin",
      owner: footerOwner,
      composerFocused: footerOwner === "composer",
      cardPending: footerCardPending,
      agents: {
        focus: agentsFocus,
        fullScreen: Boolean(focusedSession),
        readerActive: footerOwner === "conv-reader",
        selected: focusedSession ? "agent" : selectedRow?.kind ?? "none",
        sessionStatus: footerVisibleSession?.status,
        runtimeMode: footerVisibleSession?.runtimeMode,
        queuedCount: footerVisibleSession?.queuedMessagesCount ?? 0,
        filterMode: footerOwner === "filter",
        filterActive: filterQuery.length > 0,
        narrow: narrowLayout,
        promptOpen: footerOwner === "conv-prompt",
        canPost: Boolean(props.backend.postBoardMessage),
      },
      board: {
        focus: boardFocus,
        threadOpen: boardThreadOpen,
        composerMode:
          effectiveComposerMode === "board-post" || effectiveComposerMode === "board-reply"
            ? effectiveComposerMode
            : "none",
        editingChannel: composerEditingChannel,
        promptOpen: footerOwner === "thread-prompt",
        follow: threadFollowMode,
        notConfigured: !isBoardReady,
        canLogin: Boolean(props.backend.runVercelLogin),
        canPost: Boolean(props.backend.postBoardMessage),
        selectedPending: selectedThreadPending,
      },
      assistant: {
        configured: isAssistantConfigured,
        hasHarnesses: snapshot.harnesses.some((h) => h.available),
        pendingRequest:
          activeRequest?.kind === "assistant-code-edit"
            ? "code-edit"
            : activeRequest?.kind === "assistant-bug-report"
              ? "bug-report"
              : null,
      },
      moveMode: moveMode ? { restart: moveMode.restartOverride ?? Boolean(moveMode.targetTeamId) } : null,
      pendingAttach: Boolean(pendingAttachAfterTurn),
    }),
    [
      activeTab,
      footerOwner,
      composerFocused,
      effectiveComposerMode,
      footerCardPending,
      agentsFocus,
      focusedSession,
      previewReaderActive,
      selectedRow?.kind,
      footerVisibleSession?.status,
      footerVisibleSession?.runtimeMode,
      footerVisibleSession?.queuedMessagesCount,
      filterMode,
      filterQuery,
      narrowLayout,
      convPromptMode,
      props.backend,
      boardFocus,
      boardThreadOpen,
      composerEditingChannel,
      threadPromptMode,
      threadFollowMode,
      selectedThreadPending,
      isBoardReady,
      isAssistantConfigured,
      snapshot.harnesses,
      activeRequest?.kind,
      moveMode,
      pendingAttachAfterTurn,
    ],
  );
  // The full-screen / Assistant views get ONE props object each; the key handler scrolls with
  // `compute…Metrics(sameProps)`, so key scrolling and rendering share one viewport height.
  const sessionViewProps: SessionViewProps | null = focusedSession
    ? {
        session: focusedSession,
        team: focusedSessionTeam,
        lines: filteredActiveConvLines,
        totalUnfilteredLines: sessionViewLines.length,
        scrollOffset: sessionViewScrollOffset,
        followMode: sessionViewFollowMode,
        verbose: verboseTranscript,
        spinnerFrame,
        composerFocused,
        composerInputFocused,
        composerText,
        onComposerChange: handleComposerChange,
        composerTextareaRef,
        pendingAttachAfterTurn: pendingAttachAfterTurn?.sessionId === focusedSession.id,
        handoffConfirmOpen: false /* the handoff choice is an App-level overlay dialog now */,
        request: fullScreenRequest,
        plan: effectiveTranscript.plan ?? null,
        contextUsage: effectiveTranscript.contextUsage ?? null,
        sessionQuota: resolveEffectiveQuotaForSession(snapshot.harnessQuotas, focusedSession),
        autocomplete: agentAutocompleteState,
        lessSearchHighlightOn: convSearchHighlightOn,
        lessMatchLineSet: convMatchLineSet,
        lessActiveMatchLine: convActiveMatchLine,
        lessFilterPattern: convFilterPattern,
        lessPromptMode: convPromptMode,
        lessPromptText: convPromptText,
        onLessPromptChange: updateConvPromptText,
        lessPromptFocused: convPromptInputFocused,
        lessPromptInputRef: convPromptInputRef,
        lessCountPrefix: convCountPrefix,
        lessStatusMessage: convStatusMessage,
        cardNav,
        columns,
        rows,
        headerRows,
      }
    : null;
  const sessionMetrics = sessionViewProps ? computeSessionViewMetrics(sessionViewProps) : null;
  const assistantViewProps: AssistantViewProps = {
    assistant: snapshot.assistant,
    installedHarnesses: snapshot.harnesses.filter((h) => h.available),
    setupSelectedIdx: assistantSetupIdx,
    lines: assistantViewLines,
    scrollOffset: assistantScrollOffset,
    followMode: assistantFollowMode,
    verbose: verboseTranscript,
    spinnerFrame,
    composerFocused,
    composerInputFocused,
    composerText,
    onComposerChange: handleComposerChange,
    composerTextareaRef,
    request: displayedRequest,
    plan: effectiveAssistantTranscript.plan ?? null,
    contextUsage: effectiveAssistantTranscript.contextUsage ?? null,
    autocomplete: agentAutocompleteState,
    cardNav,
    columns,
    rows,
    headerRows,
  };
  const assistantMetrics = activeTab === "assistant" ? computeAssistantViewMetrics(assistantViewProps) : null;
  // Layout of the interaction card currently on screen (same inputs as its renderer).
  const activeCardLayout =
    activeTab === "agents"
      ? (sessionMetrics ?? previewMetrics).cardLayout
      : activeTab === "assistant"
        ? (assistantMetrics?.cardLayout ?? null)
        : null;

  const footerMoveTargetLabel = moveMode
    ? moveMode.targetTeamId
      ? `team ${snapshot.teams.find((t) => t.id === moveMode.targetTeamId)?.name ?? moveMode.targetTeamId}`
      : "Standalone"
    : null;

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={T.paper}
    >
      {/* Keyed by the theme epoch so memoised panes repaint with a newly applied palette. */}
      <Fragment key={`theme-${themeEpoch}`}>
      {/* Top Masthead / Bar (dimmed, still legible, while an overlay is open) */}
      <box flexDirection="column" flexShrink={0} opacity={overlayDim.chrome}>
      <AppHeader
        columns={columns}
        activeTab={activeTab}
        pluginViews={snapshot.pluginViews}
        assistant={snapshot.assistant}
        boardConfigured={snapshot.boardConfigured}
        boardAuth={snapshot.boardAuth}
        sessionCount={snapshot.sessions.length}
        hostCount={snapshot.hosts.length}
        waitingCount={attentionItems.length}
        assistantNeedsYou={attentionItems.some((it) => it.kind === "assistant")}
        spinnerFrame={spinnerFrame}
      />
      </box>

      {/* Main Content Area (stays rendered under modals / dialogs / palette overlays, receding via
          `opacity` — foreground AND background colours are blended toward the paper ground) */}
      <box flexDirection="column" flexGrow={1} opacity={overlayDim.content}>
      {activeTab === "agents" && sessionViewProps ? (
        <SessionView {...sessionViewProps} />
      ) : activeTab === "agents" && showAgentsWelcome ? (
        <WelcomePane columns={columns} rows={rows} harnesses={snapshot.harnesses} />
      ) : activeTab === "agents" ? (
        <box flexDirection="row" flexGrow={1} height={agentsBodyRows} backgroundColor={T.paper}>
          {/* Left Pane: Teams & Agents (narrow terminals: only while the list has focus) */}
          {narrowLayout && !narrowShowsList ? null : (
          <box flexDirection="column" flexShrink={0} {...(app.mouse ? { onMouseScroll: handleSidebarWheel } : {})}>
          <AgentsSidebar
            leftWidth={leftWidth}
            hairline={!narrowLayout}
            height={agentsBodyRows}
            agentsFocus={agentsFocus}
            filterMode={filterMode}
            filterQuery={filterQuery}
            onFilterChange={setFilterQuery}
            filterInputFocused={filterInputFocused}
            filterInputRef={filterInputRef}
            rows={leftRows}
            selectedIdx={clampedRowIdx}
            spinnerFrame={spinnerFrame}
            moveMode={moveMode}
            harnessQuotas={snapshot.harnessQuotas}
            onRowClick={
              app.mouse
                ? (idx) => {
                    if (overlayOpen || moveMode) return;
                    selectRowIndex(idx);
                  }
                : undefined
            }
          />
          </box>
          )}

          {/* Right Pane: Live Conversation Preview OR Team overview (borderless, on the paper ground) */}
          {narrowShowsList ? null : (
          <box
            {...(app.mouse ? { onMouseScroll: handlePreviewWheel } : {})}
            flexDirection="column"
            flexGrow={1}
            height={agentsBodyRows}
            backgroundColor={T.paper}
          >
            {selectedRow?.kind === "team" ? (
              <TeamOverviewPane
                row={selectedRow}
                members={snapshot.sessions.filter((s) => s.teamId === selectedRow.team.id)}
                columns={columns}
                leftWidth={paneLeftWidth}
                height={agentsBodyRows}
                focused={agentsFocus === "conversation"}
                peekThreads={mergedTeamPeekThreads}
                spinnerFrame={spinnerFrame}
                showComposer={effectiveComposerMode === "team-post"}
                composerFocused={composerFocused}
                composerInputFocused={composerInputFocused}
                composerText={composerText}
                onComposerChange={handleComposerChange}
                composerTextareaRef={composerTextareaRef}
                composerDisplay={rightComposerDisplay}
                mentionSuggestions={mentionSuggestions}
                mentionSelectedIdx={mentionSelectedIdx}
              />
            ) : selectedRow?.kind === "agent" ? (
              <AgentPreviewPane
                row={selectedRow}
                columns={columns}
                leftWidth={paneLeftWidth}
                focused={agentsFocus === "conversation"}
                spinnerFrame={spinnerFrame}
                verbose={verboseTranscript}
                harnessQuotas={snapshot.harnessQuotas}
                lines={filteredActiveConvLines}
                unfilteredLineCount={previewConversationLines.length}
                scrollOffset={previewClampedScroll}
                maxScroll={previewMaxScroll}
                maxVisibleLines={previewMaxLines}
                followMode={sessionViewFollowMode}
                searchHighlightOn={convSearchHighlightOn}
                matchLineSet={convMatchLineSet}
                activeMatchLine={convActiveMatchLine}
                filterPattern={convFilterPattern}
                promptMode={convPromptMode}
                promptText={convPromptText}
                onPromptChange={updateConvPromptText}
                promptFocused={convPromptInputFocused}
                promptInputRef={convPromptInputRef}
                countPrefix={convCountPrefix}
                statusMessage={convStatusMessage}
                readerActive={previewReaderActive}
                plan={effectiveTranscript.plan}
                planVerbose={previewMetrics.planVerbose}
                cardMaxRows={previewMetrics.cardMaxRows}
                cardNav={cardNav}
                cardSelectKeysLive={cardSelectKeysLive}
                contextUsage={effectiveTranscript.contextUsage}
                request={previewRequest}
                autocomplete={agentAutocompleteState}
                composerFocused={composerFocused}
                composerInputFocused={composerInputFocused}
                composerText={composerText}
                onComposerChange={handleComposerChange}
                composerTextareaRef={composerTextareaRef}
                composerDisplay={rightComposerDisplay}
              />
            ) : (
              <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
                <text fg={T.muted} wrapMode="none" height={1}>
                  Nothing selected.
                </text>
              </box>
            )}
          </box>
          )}
        </box>
      ) : activeTab === "board" ? (
        <BoardView
          boardStatus={snapshot.boardStatus}
          boardAuth={snapshot.boardAuth}
          channelItems={channelItems}
          selectedChannelIdx={clampedChannelIdx}
          visibleThreads={visibleBoardThreads}
          selectedThreadIdx={clampedThreadIdx}
          threadDrawerOpen={boardThreadOpen}
          activeThread={mergedActiveThread}
          threadLines={filteredThreadLines}
          totalUnfilteredThreadLines={rawThreadLines.length}
          loadingThread={loadingThread}
          loadingBoard={loadingBoard}
          spinnerFrame={spinnerFrame}
          focusedPane={boardFocus}
          threadScrollOffset={clampedThreadScroll}
          threadSearchQuery={threadSearchQuery}
          threadSearchHighlightOn={threadSearchHighlightOn}
          threadMatchLineSet={threadMatchLineSet}
          threadActiveMatchLine={threadActiveMatchLine}
          threadFilterPattern={threadFilterPattern}
          threadFollowMode={threadFollowMode}
          threadPromptMode={threadPromptMode}
          threadPromptText={threadPromptText}
          onThreadPromptChange={updateThreadPromptText}
          threadPromptFocused={threadPromptInputFocused}
          threadPromptInputRef={threadPromptInputRef}
          threadCountPrefix={threadCountPrefix}
          threadStatusMessage={threadStatusMessage}
          composerMode={
            effectiveComposerMode === "board-reply" || effectiveComposerMode === "board-post"
              ? effectiveComposerMode
              : "none"
          }
          composerFocused={composerFocused}
          composerInputFocused={composerInputFocused}
          composerText={composerText}
          onComposerChange={handleComposerChange}
          composerTextareaRef={composerTextareaRef}
          composerEditingChannel={composerEditingChannel}
          composerChannelFocused={channelInputFocused}
          onComposerChannelChange={updateComposerChannel}
          composerChannelInputRef={channelInputRef}
          mentionSuggestions={mentionSuggestions}
          mentionSelectedIdx={mentionSelectedIdx}
          postTargetChannel={
            effectiveComposerMode === "board-post" ? composerChannel : postTargetChannel
          }
          replyTargetChannel={selectedThreadSummary?.channel}
          replyTargetTitle={selectedThreadSummary?.title}
          channelTypingNames={boardTyping.channelTypers}
          threadTypingNames={boardTyping.threadTypers}
          typingThreadIds={boardTyping.typingThreadIds}
          typingChannels={boardTyping.typingChannels}
          columns={columns}
          rows={rows}
          headerRows={headerRows}
        />
      ) : activeTab === "assistant" ? (
        <AssistantView {...assistantViewProps} />
      ) : (
        <box flexGrow={1} backgroundColor={T.paper} padding={1}>
          <PluginFaultBoundary pluginId={activeTab.pluginId}>
            {pluginComponent ? (
              createElement(pluginComponent, {
                snapshot,
                rpc: <T = unknown,>(method: string, params?: unknown) =>
                  props.backend.invokePluginRpc(
                    activeTab.pluginId,
                    method,
                    params,
                  ) as Promise<T>,
                width: columns - 2,
                height: rows - 4,
              })
            ) : (
              <text fg={T.dim} wrapMode="none" height={1}>{`Loading plugin view ${activeTab.title}…`}</text>
            )}
          </PluginFaultBoundary>
        </box>
      )}

      </box>

      {/* Bottom Footer / Key Hints */}
      <box flexDirection="column" flexShrink={0} opacity={overlayDim.chrome}>
      <AppFooter
        columns={columns}
        context={footerContext}
        pendingAttachLabel={pendingAttachAfterTurn?.label ?? null}
        moveTargetLabel={footerMoveTargetLabel}
        spinnerFrame={spinnerFrame}
      />
      </box>
      </Fragment>

      {/* ── Overlays (last children so they paint on top of the still-visible content) ── */}
      {modal ? (
        <ModalHost
          modal={modal}
          backend={props.backend}
          cwd={props.cwd}
          snapshot={snapshot}
          templates={templates}
          allTemplates={allTemplates}
          selectedRow={selectedRow}
          rows={rows}
          headerRows={headerRows}
          onClose={() => setModal(null)}
          setNotice={setNotice}
          setSnapshot={setSnapshot}
          setBoardThreads={setBoardThreads}
          refreshTemplates={refreshTemplates}
          onAppearanceChange={handleAppearanceChange}
          analyticsUi="classic"
        />
      ) : null}

      {confirmDelete && !modal ? (
        <ConfirmDialog
          title={confirmDelete.kind === "agent" ? "Delete agent" : "Delete team"}
          body={
            confirmDelete.kind === "agent"
              ? `Delete agent "${confirmDelete.label}"? Its tmux session and hq2 record are removed. This cannot be undone.`
              : `Delete team "${confirmDelete.label}" and all of its agents? This cannot be undone.`
          }
          confirmLabel="delete"
          tone="danger"
          width={dialogWidth}
          onConfirm={() => performDelete(confirmDelete)}
          onCancel={() => {
            if (confirmDeleteOpenedAtRef.current !== null) {
              trackAnalytics({
                type: "friction.dialog_abandoned",
                dialog: "confirm_delete",
                dwellMs: Math.max(0, Date.now() - confirmDeleteOpenedAtRef.current),
              });
            }
            confirmDeleteOpenedAtRef.current = null;
            updateConfirmDelete(null);
          }}
        />
      ) : null}

      {handoffConfirm && !modal ? (
        <ModalOverlay
          title="⚠ Working in stream mode"
          width={dialogWidth}
          tone="warn"
          closeHint=""
          footerHints={[
            { key: "w", label: "attach after turn", priority: 4 },
            { key: "!", label: "interrupt & open", priority: 3 },
            { key: "space", label: "queue msg", priority: 2 },
            { key: "esc", label: "cancel", priority: 1 },
          ]}
        >
          <text fg={T.ink} wrapMode="word">
            {`"${handoffConfirm.label}" is mid-turn in stream mode. Opening its native CLI in tmux now would interrupt it.`}
          </text>
          <box height={1} />
          <text fg={T.ink} wrapMode="none" height={1}>
            <span fg={T.focus}>{" w "}</span>
            <span fg={T.muted}>attach automatically once the turn finishes</span>
          </text>
          <text fg={T.ink} wrapMode="none" height={1}>
            <span fg={T.danger}>{" ! "}</span>
            <span fg={T.muted}>{"interrupt the turn & open tmux now"}</span>
          </text>
          <text fg={T.ink} wrapMode="none" height={1}>
            <span fg={T.focus}>{" space "}</span>
            <span fg={T.muted}>queue a message instead</span>
          </text>
          {!focusedSession ? (
            <text fg={T.ink} wrapMode="none" height={1}>
              <span fg={T.focus}>{" enter "}</span>
              <span fg={T.muted}>open the full-screen stream view</span>
            </text>
          ) : null}
          <text fg={T.ink} wrapMode="none" height={1}>
            <span fg={T.dim}>{" esc "}</span>
            <span fg={T.muted}>cancel</span>
          </text>
          <box height={1} />
        </ModalOverlay>
      ) : null}

      {paletteOpen && !modal ? (
        <CommandPalette
          commands={paletteCommands}
          columns={columns}
          rows={rows}
          onClose={() => {
            if (classicPaletteOpenedAtRef.current !== null) {
              trackAnalytics({
                type: "friction.dialog_abandoned",
                dialog: "palette",
                dwellMs: Math.max(0, Date.now() - classicPaletteOpenedAtRef.current),
              });
            }
            classicPaletteOpenedAtRef.current = null;
            closePalette();
          }}
          onRun={(cmd) => {
            closePalette();
            trackAnalytics({
              type: "nav.command",
              kind: "palette",
              command: cmd.id,
            });
            cmd.run();
          }}
        />
      ) : null}

      {/* Toasts: top-right, BELOW the app header and the content's own header rows (session name /
          status / FOLLOW badge) and far above the composer; auto-expire (errors stay longest). */}
      {toasts.length > 0 ? (
        <box
          position="absolute"
          top={headerRows + TOAST_TOP_OFFSET}
          right={1}
          width={toastWidth}
          height={Math.min(TOAST_MAX, toasts.length)}
          zIndex={200}
          flexDirection="column"
        >
          <ToastStack toasts={toasts} width={toastWidth} max={TOAST_MAX} />
        </box>
      ) : null}
    </box>
  );
}
