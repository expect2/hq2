import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { type ComponentType, createElement, useEffect, useMemo, useRef, useState } from "react";
import type { PluginViewProps } from "../plugin-sdk/client.js";
import { formatQuotaCountdown, harnessQuotaKey } from "../daemon/quota.js";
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
  PluginViewRegistration,
  ResolveIde2TargetsParams,
  SessionTranscriptSnapshot,
  Team,
  TeamAddMemberParams,
  UpdateHq2ConfigParams,
} from "../shared/protocol.js";
import type { AllTemplatesResult, TeamTemplate } from "../shared/templates.js";
import {
  animatedStatusGlyph,
  brailleSpinner,
} from "./animations.js";
import { AssistantView, computeAssistantViewportRows } from "./AssistantView.js";
import {
  applyMentionCompletion,
  BOARD_CHANNEL_ALL,
  BOARD_CHANNEL_DECISIONS,
  BoardView,
  buildChannelItems,
  buildComposerDisplayLines,
  buildMentionCandidates,
  buildThreadRenderLines,
  computeBoardLayout,
  extractActiveMentionQuery,
  filterMentionCandidates,
  filterThreadsForChannel,
  MentionAutocompletePopup,
  OPTIMISTIC_ID_PREFIX,
  resolvePostTargetChannel,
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
  ConversationLessBar,
  ConversationViewport,
  type LessPromptMode,
} from "./ConversationView.js";
import {
  AgentAutocompletePopup,
  applyAgentAutocomplete,
  computeInteractionCardRows,
  computePlanStripRows,
  extractAgentAutocompleteQuery,
  filterAgentAutocompleteCandidates,
  formatContextUsageBadge,
  InteractionCard,
  PinnedPlanStrip,
} from "./ConversationOverlays.js";
import {
  filterConversationLines,
  filterThreadLines,
  findMatchingConversationLineIndices,
  findMatchingLineIndices,
  findNextMatch,
  type SearchDirection,
} from "./less-pager.js";
import { AddTeammateModal } from "./modals/AddTeammateModal.js";
import { HelpModal } from "./modals/HelpModal.js";
import { Ide2RepoPickerModal } from "./modals/Ide2RepoPickerModal.js";
import { ImportSessionModal } from "./modals/ImportSessionModal.js";
import { NewTeamModal } from "./modals/NewTeamModal.js";
import { SettingsModal, type SettingsSection } from "./modals/SettingsModal.js";
import { TeamModeModal } from "./modals/TeamModeModal.js";
import { loadPluginViewComponent, PluginFaultBoundary } from "./plugin-runtime.js";
import { computeSessionViewLayout, SessionView } from "./SessionView.js";
import { useApp, useTextPaste, useWindowSize } from "./session.js";
import {
  canMoveCursorDownInTextarea,
  canMoveCursorUpInTextarea,
  ComposerTextarea,
  insertTextAtCursor,
  isCursorAtEndOfLine,
  SingleLineInput,
  syncInputValue,
  syncTextareaValue,
} from "./TextInputBox.js";
import {
  compareSessionsForSidebar,
  formatCompactModel,
  getSessionLastMessageMs,
  statusGlyph,
  T,
  truncate,
} from "./tokens.js";
import { createTrailingThrottle } from "./throttle.js";
import { Hq2CompactBadge, Hq2Wordmark, WORDMARK_ROWS_WITH_TRAIL } from "./wordmark.js";

const BOARD_THREADS_REFRESH_MS = 5_000;

export interface Hq2TuiBackend {
  getSnapshot(): Promise<DaemonSnapshot>;
  subscribe(listener: (event: DaemonEvent) => void): () => void;
  capturePane(sessionId: string, lines?: number): Promise<string>;
  getTranscript?(sessionId: string, maxItems?: number): Promise<SessionTranscriptSnapshot>;
  sendInput(
    sessionId: string,
    input: string,
    options?: { literal?: boolean; enter?: boolean },
  ): Promise<void>;
  interruptSession?(sessionId: string): Promise<{ interrupted: boolean }>;
  steerSession?(sessionId: string, input: string): Promise<{ steered: boolean; queued: boolean }>;
  respondInteraction?(
    params: import("../shared/protocol.js").RespondInteractionParams,
  ): Promise<{ ok: boolean }>;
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
  updateConfig?(params: UpdateHq2ConfigParams): Promise<DaemonSnapshot>;
  sendAssistantMessage?(text: string): Promise<AgentSession>;
  resetAssistant?(): Promise<AssistantStateSnapshot>;
  getAssistantTranscript?(maxItems?: number): Promise<SessionTranscriptSnapshot>;
  respondAssistantCodeEdit?(
    decision: "once" | "session" | "deny",
    reason?: string,
  ): Promise<AssistantStateSnapshot>;
  revokeAssistantCodeEdit?(): Promise<AssistantStateSnapshot>;
  respondAssistantBugReport?(decision: "submit" | "cancel"): Promise<{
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
  listBoardThreads(channel?: string): Promise<BoardThreadSummary[]>;
  readBoardThread(threadId: string): Promise<BoardThread | null>;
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
  attachSession(session: AgentSession, options?: { allowInterrupt?: boolean }): Promise<void>;
  resolveIde2Targets?(params: ResolveIde2TargetsParams): Promise<Ide2RepoCandidate[]>;
  openInIde2(target: {
    host: string;
    cwd: string;
    repoRoot?: string;
    diff?: boolean;
  }): Promise<void>;
}

type MoveModeState = {
  sessionId: string;
  originalTeamId: string | null;
  targetTeamId: string | null;
  restartOverride?: boolean;
};

type LeftRow =
  | { kind: "team"; id: string; team: Team; memberCount: number; waitingCount: number }
  | { kind: "agent"; id: string; session: AgentSession; team?: Team; indented: boolean };

type ActiveModal =
  | null
  | { kind: "new" }
  | { kind: "import" }
  | { kind: "add-member"; team: Team }
  | { kind: "team-mode"; team: Team }
  | { kind: "settings"; section: SettingsSection; focus?: "nav" | "content" }
  | { kind: "ide2-picker"; label: string; repos: Ide2RepoCandidate[] }
  | { kind: "help" };

type ActiveTab = "agents" | "board" | "assistant" | { pluginId: string; viewId: string; title: string };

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
  const [threadScrollOffset, setThreadScrollOffset] = useState(0);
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
  const [boardComposerKind, setBoardComposerKind] = useState<"board-reply" | "board-post">(
    "board-reply",
  );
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

  const updateFocusedSessionId = (next: string | null) => {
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
    setBoardComposerKind(next);
  };
  const updateBoardThreadOpen = (next: boolean) => {
    boardThreadOpenRef.current = next;
    setBoardThreadOpen(next);
  };
  const openBoardThreadDrawer = (focusComposer = true) => {
    updateBoardThreadOpen(true);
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
  const [notice, setNotice] = useState<{ level: "info" | "warn" | "error"; text: string } | null>(
    null,
  );

  // Auto-dismiss transient footer notices so shortcuts return automatically
  useEffect(() => {
    if (!notice) return;
    const ms = notice.level === "info" ? 4_000 : 6_000;
    const timer = setTimeout(() => setNotice(null), ms);
    return () => clearTimeout(timer);
  }, [notice]);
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

  // Build unified left pane rows (Team header row + sorted members + sorted Standalone agents)
  const leftRows = useMemo<LeftRow[]>(() => {
    const q = filterQuery.trim().toLowerCase();
    const matchesFilter = (s: AgentSession, teamName?: string) => {
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        (s.title?.toLowerCase().includes(q) ?? false) ||
        s.harness.toLowerCase().includes(q) ||
        (s.model?.toLowerCase().includes(q) ?? false) ||
        (s.settings.model?.toLowerCase().includes(q) ?? false) ||
        s.host.toLowerCase().includes(q) ||
        (s.branch?.toLowerCase().includes(q) ?? false) ||
        (teamName?.toLowerCase().includes(q) ?? false)
      );
    };

    const effectiveTeamId = (s: AgentSession): string | undefined =>
      moveMode && moveMode.sessionId === s.id
        ? (moveMode.targetTeamId ?? undefined)
        : s.teamId;

    const teamBlocks = snapshot.teams
      .map((team) => {
        const members = snapshot.sessions
          .filter((s) => effectiveTeamId(s) === team.id)
          .sort(compareSessionsForSidebar);
        const visibleMembers = members.filter((m) => matchesFilter(m, team.name));
        const waitingCount = members.filter((m) => m.status === "waiting_for_input").length;
        const workingCount = members.filter((m) => m.status === "working").length;
        const latestMessageMs =
          members.length > 0
            ? Math.max(...members.map(getSessionLastMessageMs))
            : Date.parse(team.createdAt) || 0;
        return { team, members, visibleMembers, waitingCount, workingCount, latestMessageMs };
      })
      .filter((b) => !q || b.team.name.toLowerCase().includes(q) || b.visibleMembers.length > 0)
      .sort((a, b) => {
        const waitDiff = (b.waitingCount > 0 ? 1 : 0) - (a.waitingCount > 0 ? 1 : 0);
        if (waitDiff !== 0) return waitDiff;
        const workDiff = (b.workingCount > 0 ? 1 : 0) - (a.workingCount > 0 ? 1 : 0);
        if (workDiff !== 0) return workDiff;
        if (b.latestMessageMs !== a.latestMessageMs) return b.latestMessageMs - a.latestMessageMs;
        return a.team.name.localeCompare(b.team.name);
      });

    const rowsOut: LeftRow[] = [];
    for (const block of teamBlocks) {
      rowsOut.push({
        kind: "team",
        id: `team:${block.team.id}`,
        team: block.team,
        memberCount: block.members.length,
        waitingCount: block.waitingCount,
      });
      for (const m of block.visibleMembers) {
        rowsOut.push({
          kind: "agent",
          id: `agent:${m.id}`,
          session: m,
          team: block.team,
          indented: true,
        });
      }
    }

    const soloSessions = snapshot.sessions
      .filter((s) => !effectiveTeamId(s) && matchesFilter(s))
      .sort(compareSessionsForSidebar);
    for (const s of soloSessions) {
      rowsOut.push({
        kind: "agent",
        id: `agent:${s.id}`,
        session: s,
        indented: false,
      });
    }

    return rowsOut;
  }, [snapshot.teams, snapshot.sessions, filterQuery, moveMode]);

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

  const showPixelMasthead = rows >= 26 && columns >= 64;
  const headerRows = showPixelMasthead ? WORDMARK_ROWS_WITH_TRAIL : 1;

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
  const leftVisibleRows = Math.max(6, rows - headerRows - 5);
  const leftScrollOffset = computeScrollWindow(leftRows.length, clampedRowIdx, leftVisibleRows);
  const visibleLeftRows = leftRows.slice(leftScrollOffset, leftScrollOffset + leftVisibleRows);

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
    if (!hasAnyAnimation) return;
    const timer = setInterval(() => {
      setSpinnerFrame((f) => (f + 1) % 240);
    }, 110);
    return () => clearInterval(timer);
  }, [hasAnyAnimation]);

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

  const leftWidth = Math.max(34, Math.min(48, Math.floor(columns * 0.36)));
  const previewContentWidth = Math.max(20, columns - leftWidth - 4);
  const fullScreenContentWidth = Math.max(20, columns - 4);

  const previewConversationLines = useMemo(
    () =>
      !focusedSession && visibleAgentSession
        ? buildConversationRenderLines(effectiveTranscript, previewContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame,
          })
        : [],
    [focusedSession, visibleAgentSession, effectiveTranscript, previewContentWidth, verboseTranscript, spinnerFrame],
  );

  const sessionViewLines = useMemo(
    () =>
      focusedSession
        ? buildConversationRenderLines(effectiveTranscript, fullScreenContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame,
          })
        : [],
    [focusedSession, effectiveTranscript, fullScreenContentWidth, verboseTranscript, spinnerFrame],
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
    const base: SessionTranscriptSnapshot =
      assistantTranscript && (!asstSession || assistantTranscript.sessionId === asstSession.id || assistantTranscript.items.length > 0)
        ? assistantTranscript
        : {
            sessionId: asstSession?.id ?? "",
            items: [],
            queuedMessages: [],
          };
    if (asstSession?.status === "working" && !base.activeAction) {
      return {
        ...base,
        activeAction: "Working",
        turnStartedAt: base.turnStartedAt ?? asstSession.lastActivityAt,
      };
    }
    return base;
  }, [assistantTranscript, snapshot.assistant?.session]);

  const assistantViewLines = useMemo(
    () =>
      activeTab === "assistant"
        ? buildConversationRenderLines(effectiveAssistantTranscript, fullScreenContentWidth, {
            verbose: verboseTranscript,
            spinnerFrame,
          })
        : [],
    [activeTab, effectiveAssistantTranscript, fullScreenContentWidth, verboseTranscript, spinnerFrame],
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

  const activeBoardPostChannel =
    (composerChannel.trim().replace(/^#/, "") || postTargetChannel);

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
  const activeInteraction = activeConversationTranscript.pendingInteraction ?? null;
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
    setThreadScrollOffset(0);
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
    if (!isBoardComposer) return base;
    const composerPaneW = boardThreadOpen ? base.threadWidth : base.messagesWidth;
    const composerLines = buildComposerDisplayLines(
      composerText,
      Math.max(12, composerPaneW - 6),
      4,
      composerFocused,
    ).lines.length;
    const mentionPopupRows =
      composerFocused && mentionSuggestions.length > 0 ? mentionSuggestions.length + 3 : 0;
    return computeBoardLayout(
      columns,
      rows,
      hasThreadInputBar,
      headerRows,
      Math.max(0, composerLines - 1) + mentionPopupRows,
      boardThreadOpen,
    );
  }, [
    columns,
    rows,
    hasThreadInputBar,
    headerRows,
    boardThreadOpen,
    threadPromptMode,
    effectiveComposerMode,
    composerFocused,
    composerEditingChannel,
    composerText,
    mentionSuggestions.length,
  ]);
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
  const clampedThreadScroll = Math.min(threadScrollOffset, maxThreadScroll);
  const threadMatchIndices = useMemo(
    () => findMatchingLineIndices(filteredThreadLines, threadSearchQuery),
    [filteredThreadLines, threadSearchQuery],
  );
  const threadMatchLineSet = useMemo(
    () => new Set(threadMatchIndices),
    [threadMatchIndices],
  );

  // Auto-scroll to bottom when new replies arrive in Follow mode (`F`)
  useEffect(() => {
    if (threadFollowMode) {
      setThreadScrollOffset(maxThreadScroll);
    }
  }, [threadFollowMode, maxThreadScroll, filteredThreadLines.length]);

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

  const waitingSessions = useMemo(
    () => snapshot.sessions.filter((s) => s.status === "waiting_for_input"),
    [snapshot.sessions],
  );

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

  const filterInputFocused = filterMode && modal === null;
  const threadPromptInputFocused =
    modal === null && activeTab === "board" && boardFocus === "thread" && threadPromptMode !== "none";
  const convPromptInputFocused =
    modal === null && activeTab === "agents" && convPromptMode !== "none";
  const composerOverlayBlocking =
    modal !== null ||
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
    if (modal !== null) return;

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

  // Main keyboard handler (inactive while any modal is open)
  useKeyboard((key) => {
    if (modal !== null) return;

    // Filter input mode (`/`) — native SingleLineInput handles all cursor/word editing
    if (filterMode) {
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

    // Jump to next waiting agent (Ctrl+]) — works in BOTH typing and hotkey modes!
    if (key.ctrl && (key.name === "]" || key.sequence === "\x1d")) {
      key.preventDefault();
      if (
        (snapshot.assistant?.pendingCodeEditRequest || snapshot.assistant?.pendingBugReportRequest) &&
        activeTab !== "assistant"
      ) {
        setActiveTab("assistant");
        updateComposerFocused(true);
        return;
      }
      const nextIdx = leftRows.findIndex(
        (r, i) => i > clampedRowIdx && r.kind === "agent" && r.session.status === "waiting_for_input",
      );
      const wrapIdx =
        nextIdx >= 0
          ? nextIdx
          : leftRows.findIndex(
              (r) => r.kind === "agent" && r.session.status === "waiting_for_input",
            );
      if (wrapIdx >= 0) {
        setActiveTab("agents");
        updateFocusedSessionId(null);
        selectRowIndex(wrapIdx);
        updateAgentsFocus("list");
        updateComposerFocused(false);
      }
      return;
    }

    // Pending interactive approvals work immediately when the composer is empty (even while typing mode is focused!)
    if (
      getLiveComposerText() === "" &&
      !confirmDeleteRef.current &&
      !moveModeRef.current &&
      !handoffConfirmRef.current &&
      threadPromptModeRef.current === "none" &&
      convPromptModeRef.current === "none"
    ) {
      if (activeTab === "assistant" && snapshot.assistant?.pendingCodeEditRequest) {
        if (key.sequence === "y" || key.sequence === "Y") {
          key.preventDefault();
          void props.backend
            .respondAssistantCodeEdit?.("once")
            .then(() =>
              setNotice({
                level: "info",
                text: "Authorized hq2 code edit for this task (auto-relocks when done).",
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        if (key.sequence === "a" || key.sequence === "A") {
          key.preventDefault();
          void props.backend
            .respondAssistantCodeEdit?.("session")
            .then(() =>
              setNotice({
                level: "warn",
                text: "Authorized hq2 code edits for this session (press [Esc] then [g] to revoke anytime).",
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        if (key.sequence === "n" || key.sequence === "N") {
          key.preventDefault();
          void props.backend
            .respondAssistantCodeEdit?.("deny")
            .then(() => setNotice({ level: "info", text: "Denied hq2 code-edit request." }))
            .catch(() => {});
          return;
        }
      }

      if (activeTab === "assistant" && snapshot.assistant?.pendingBugReportRequest) {
        const pendingBug = snapshot.assistant.pendingBugReportRequest;
        if (key.sequence === "y" || key.sequence === "Y") {
          key.preventDefault();
          void props.backend
            .respondAssistantBugReport?.("submit")
            .then((res) =>
              setNotice({
                level: "info",
                text: res?.result?.message ?? `Submitted bug report to ${pendingBug.repo}.`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        if (key.sequence === "e" || key.sequence === "E") {
          key.preventDefault();
          if (props.backend.openInEditor) {
            void app
              .suspendTerminal(() => props.backend.openInEditor!(pendingBug.filePath))
              .then(() =>
                setNotice({
                  level: "info",
                  text: "Updated draft — press [y] to submit to GitHub or [n] to cancel.",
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
        if (key.sequence === "n" || key.sequence === "N") {
          key.preventDefault();
          void props.backend
            .respondAssistantBugReport?.("cancel")
            .then(() => setNotice({ level: "info", text: "Canceled GitHub bug report (draft kept locally)." }))
            .catch(() => {});
          return;
        }
      }

      // Structured Permission & Question Card instant selection (1..N, y, a, n) when composer is empty!
      if (
        activeInteraction &&
        activeConversationSession &&
        props.backend.respondInteraction &&
        !(
          activeTab === "assistant" &&
          (snapshot.assistant?.pendingCodeEditRequest || snapshot.assistant?.pendingBugReportRequest)
        )
      ) {
        const digitIdx = /^[1-9]$/.test(key.sequence ?? "")
          ? Number.parseInt(key.sequence!, 10) - 1
          : -1;
        if (digitIdx >= 0 && digitIdx < activeInteraction.options.length) {
          key.preventDefault();
          const chosen = activeInteraction.options[digitIdx]!;
          void props.backend
            .respondInteraction({
              sessionId: activeConversationSession.id,
              interactionId: activeInteraction.id,
              optionId: chosen.id,
              decision: chosen.decision,
              ...(activeInteraction.kind === "question" && activeInteraction.questions?.[0]
                ? { answers: { [activeInteraction.questions[0].id]: [chosen.label] } }
                : {}),
            })
            .then(() =>
              setNotice({
                level: "info",
                text:
                  chosen.decision === "allow_always"
                    ? `Approved ${activeInteraction.toolName ?? "tool"} — auto-approving future permissions for ${activeConversationSession.name} (/auto-approve off to revoke)`
                    : `Selected "${chosen.label}" for ${activeConversationSession.name}`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        const permKey = (key.sequence ?? "").toLowerCase();
        if (
          activeInteraction.kind === "permission" &&
          (permKey === "y" || permKey === "a" || permKey === "n")
        ) {
          key.preventDefault();
          const decision =
            permKey === "y" ? "allow" : permKey === "a" ? "allow_always" : "deny";
          void props.backend
            .respondInteraction({
              sessionId: activeConversationSession.id,
              interactionId: activeInteraction.id,
              decision,
            })
            .then(() =>
              setNotice({
                level: "info",
                text:
                  decision === "deny"
                    ? `Denied ${activeInteraction.toolName ?? "tool"} for ${activeConversationSession.name}`
                    : decision === "allow_always"
                      ? `Approved ${activeInteraction.toolName ?? "tool"} — auto-approving future permissions for ${activeConversationSession.name} (/auto-approve off to revoke)`
                      : `Approved ${activeInteraction.toolName ?? "tool"} (once)`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
      }

      const waitingAgentTarget =
        activeTab === "agents"
          ? (focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : undefined))
          : undefined;
      const pendingNotifyAuth = waitingAgentTarget
        ? snapshot.pendingNotificationAuthRequests?.find(
            (r) => r.sessionId === waitingAgentTarget.id,
          )
        : undefined;
      if (pendingNotifyAuth && props.backend.respondNotificationAuth) {
        const k = (key.sequence ?? "").toLowerCase();
        if (k === "y" || k === "n") {
          key.preventDefault();
          const decision = k === "y" ? "allow" : "deny";
          void props.backend
            .respondNotificationAuth({
              requestId: pendingNotifyAuth.id,
              decision,
            })
            .then(() =>
              setNotice({
                level: "info",
                text:
                  decision === "allow"
                    ? `Authorized notifications for ${pendingNotifyAuth.agentLabel} (permanent).`
                    : `Denied notification permission for ${pendingNotifyAuth.agentLabel}.`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
      }
      if (
        waitingAgentTarget?.status === "waiting_for_input" &&
        !pendingNotifyAuth &&
        (key.sequence === "1" ||
          key.sequence === "y" ||
          key.sequence === "a" ||
          key.sequence === "n")
      ) {
        key.preventDefault();
        void props.backend.sendInput(waitingAgentTarget.id, key.sequence, {
          literal: true,
          enter: true,
        });
        setNotice({
          level: "info",
          text: `Sent "${key.sequence}" to ${waitingAgentTarget.title || waitingAgentTarget.name}`,
        });
        return;
      }
    }

    // Always-open auto-focused message composer (active by default across Agents, Session, Assistant, and Board!)
    const composerActive =
      effectiveComposerMode !== "none" &&
      composerFocusedRef.current &&
      !confirmDeleteRef.current &&
      !moveModeRef.current &&
      !handoffConfirmRef.current &&
      threadPromptModeRef.current === "none" &&
      convPromptModeRef.current === "none";

    if (composerActive) {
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
          const maxVis = focusedSession
            ? computeSessionViewLayout({
                columns,
                rows,
                headerRows,
                composerFocused: true,
                composerText: composerTextRef.current,
                hasStatusBanner:
                  pendingAttachAfterTurnRef.current?.sessionId === focusedSession.id ||
                  focusedSession.status === "waiting_for_input",
              }).maxStreamLines
            : previewMaxLines;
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
          const asstMaxRows = computeAssistantViewportRows({
            rows,
            headerRows,
            composerLineCount: Math.max(
              1,
              buildComposerDisplayLines(composerTextRef.current, Math.max(16, columns - 10), 4, true).lines
                .length,
            ),
            hasAuthBanner:
              Boolean(snapshot.assistant?.pendingCodeEditRequest) ||
              Boolean(snapshot.assistant?.pendingBugReportRequest),
          });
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
          if (delta < 0) setThreadFollowMode(false);
        }
      };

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
          clearComposerDraft();
          void props.backend
            .steerSession(activeConversationSession.id, steerText)
            .then((res) =>
              setNotice({
                level: "info",
                text: res.steered
                  ? `Steering ${activeConversationSession.name} immediately`
                  : `Queued steer message for ${activeConversationSession.name}`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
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
            setThreadScrollOffset(0);
            if (nextCh.kind === "channel") {
              updateComposerChannel(nextCh.key);
              syncActiveDraftKey(`board-post:${nextCh.key}`);
            }
          }
          return;
        }
        if (activeTab === "board" && boardFocus === "messages") {
          const nextIdx = Math.max(
            0,
            Math.min(Math.max(0, visibleBoardThreads.length - 1), clampedThreadIdx + dir),
          );
          if (boardThreadOpenRef.current) {
            const nextThread = visibleBoardThreads[nextIdx];
            syncActiveDraftKey(nextThread ? `board-reply:${nextThread.id}` : null);
          }
          setSelectedThreadIdx(nextIdx);
          setThreadScrollOffset(0);
          return;
        }
        scrollActiveConversation(dir);
        return;
      }

      if (key.name === "pageup") {
        key.preventDefault();
        scrollActiveConversation(-Math.max(4, Math.floor((rows - headerRows - 8) / 2)));
        return;
      }
      if (key.name === "pagedown") {
        key.preventDefault();
        scrollActiveConversation(Math.max(4, Math.floor((rows - headerRows - 8) / 2)));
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
            setBoardFocus("channels");
          } else {
            setBoardFocus((cur) => (cur === "channels" ? "messages" : "channels"));
          }
          return;
        }
        if (key.name === "left" && !key.meta && !key.ctrl && !key.super) {
          key.preventDefault();
          if (boardThreadOpenRef.current) {
            closeBoardThreadDrawer(true);
          } else {
            setBoardFocus("channels");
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
        scrollActiveConversation(-Math.max(4, Math.floor((rows - headerRows - 8) / 2)));
        return;
      }

      // Ctrl+D when empty scrolls conversation down half a page; otherwise native forward-delete!
      if (key.ctrl && key.name === "d" && !editingChannel && liveComposerText.length === 0) {
        key.preventDefault();
        scrollActiveConversation(Math.max(4, Math.floor((rows - headerRows - 8) / 2)));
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
              setActiveTab("board");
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
          if (text.startsWith("/steer ") && props.backend.steerSession) {
            const steerBody = text.slice("/steer ".length).trim();
            if (steerBody) {
              clearComposerDraft();
              void props.backend
                .steerSession(activeConversationSession.id, steerBody)
                .then((res) =>
                  setNotice({
                    level: "info",
                    text: res.steered
                      ? `Steering ${activeConversationSession.name} immediately`
                      : `Queued steer for ${activeConversationSession.name}`,
                  }),
                )
                .catch(() => {});
              return;
            }
          }
        }

        // If an interactive Permission/Question card is pending, Enter submits free-text comment / custom answer!
        if (
          (activeMode === "agent" || activeMode === "assistant") &&
          activeInteraction &&
          activeConversationSession &&
          props.backend.respondInteraction
        ) {
          clearComposerDraft();
          const isPerm = activeInteraction.kind === "permission";
          void props.backend
            .respondInteraction({
              sessionId: activeConversationSession.id,
              interactionId: activeInteraction.id,
              decision: isPerm ? "deny" : "allow",
              comment: text,
              ...(!isPerm && activeInteraction.questions?.[0]
                ? { answers: { [activeInteraction.questions[0].id]: [text] } }
                : {}),
            })
            .then(() =>
              setNotice({
                level: "info",
                text: isPerm
                  ? `Denied ${activeInteraction.toolName ?? "tool"} with note`
                  : `Sent answer to ${activeConversationSession.name}`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }

        clearComposerDraft();
        if (activeMode === "assistant") {
          if (!props.backend.sendAssistantMessage) {
            setNotice({ level: "error", text: "Assistant messaging is unavailable in this backend." });
            return;
          }
          setAssistantFollowMode(true);
          void props.backend
            .sendAssistantMessage(text)
            .then(() => {
              if (props.backend.getAssistantTranscript) {
                void props.backend
                  .getAssistantTranscript(160)
                  .then((snap) => setAssistantTranscript(snap))
                  .catch(() => {});
              }
            })
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
        } else if (activeMode === "agent") {
          const targetSession =
            focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : undefined);
          if (!targetSession) return;
          const willQueue =
            targetSession.runtimeMode === "protocol" &&
            (targetSession.status === "working" || targetSession.status === "waiting_for_input");
          void props.backend
            .sendInput(targetSession.id, text, { literal: true, enter: true })
            .then(() =>
              setNotice({
                level: "info",
                text: willQueue
                  ? `Queued message for ${targetSession.name} (delivers after current turn)`
                  : `Sent message to ${targetSession.name}`,
              }),
            )
            .catch((err) =>
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
            );
        } else if (
          activeMode === "team-post" &&
          selectedRow?.kind === "team" &&
          props.backend.postBoardMessage
        ) {
          const teamCh = selectedRow.team.boardChannel.trim().replace(/^#/, "");
          const opt = buildOptimisticBoardEntry({ channel: teamCh, text });
          setOptimisticPosts((prev) => [{ tempId: opt.tempId, summary: opt.summary, root: opt.message }, ...prev]);
          void props.backend
            .postBoardMessage(teamCh, text)
            .then(async (created) => {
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
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
            });
        } else if (activeMode === "board-reply" && selectedThreadSummary) {
          const targetThread = selectedThreadSummary;
          if (targetThread.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
            setNotice({ level: "warn", text: "Waiting for new post to finish sending..." });
            return;
          }
          const opt = buildOptimisticBoardEntry({
            channel: targetThread.channel,
            text,
            threadId: targetThread.id,
          });
          setOptimisticReplies((prev) => ({
            ...prev,
            [targetThread.id]: [...(prev[targetThread.id] ?? []), opt.message],
          }));
          setThreadScrollOffset(Number.MAX_SAFE_INTEGER);
          void props.backend
            .replyBoardThread(targetThread.id, text)
            .then(async (created) => {
              const updated = await props.backend.readBoardThread(targetThread.id).catch(() => null);
              if (updated) {
                const merged: BoardThread =
                  created && !updated.replies.some((r) => r.id === created.id)
                    ? { ...updated, replies: [...updated.replies, created] }
                    : updated;
                if (activeThreadIdRef.current === targetThread.id) {
                  setActiveThread(merged);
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
              setOptimisticReplies((prev) => {
                const remaining = (prev[targetThread.id] ?? []).filter((m) => m.id !== opt.tempId);
                if (remaining.length === 0) {
                  const next = { ...prev };
                  delete next[targetThread.id];
                  return next;
                }
                return { ...prev, [targetThread.id]: remaining };
              });
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
            });
        } else if (activeMode === "board-post" && props.backend.postBoardMessage) {
          const opt = buildOptimisticBoardEntry({ channel: targetCh, text });
          setOptimisticPosts((prev) => [{ tempId: opt.tempId, summary: opt.summary, root: opt.message }, ...prev]);
          if (selectedChannelKey !== BOARD_CHANNEL_ALL && selectedChannelKey !== targetCh) {
            setSelectedChannelKeyState(targetCh);
          }
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          void props.backend
            .postBoardMessage(targetCh, text)
            .then(async (created) => {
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
              setNotice({ level: "info", text: `Posted new conversation in #${targetCh}` });
            })
            .catch((err) => {
              setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== opt.tempId));
              setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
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

    // `less` search (`/`, `?`) and filter (`&`) prompt input inside Board Thread reader
    if (activeTab === "board" && boardFocus === "thread" && threadPromptModeRef.current !== "none") {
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
          setThreadScrollOffset(0);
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
          setThreadScrollOffset(Math.min(maxThreadScroll, Math.max(0, hit.lineIndex)));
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
    if (activeTab === "board" && boardThreadOpen && boardFocus === "thread") {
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
        setBoardFocus("channels");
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
          setThreadScrollOffset(clampScroll(hit.lineIndex));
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
        setThreadScrollOffset(clampScroll(clampedThreadScroll + step));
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
        setThreadScrollOffset(clampScroll(clampedThreadScroll - step));
        return;
      }

      // Half-page down: d, ^D (if count N specified, scroll N lines like `man less`)
      if (key.sequence === "d" || (key.ctrl && key.name === "d")) {
        const step = consumeCount() ?? halfPage;
        setThreadStatusMessage(null);
        setThreadScrollOffset(clampScroll(clampedThreadScroll + step));
        return;
      }

      // Half-page up: u, ^U
      if (key.sequence === "u" || (key.ctrl && key.name === "u")) {
        const step = consumeCount() ?? halfPage;
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        setThreadScrollOffset(clampScroll(clampedThreadScroll - step));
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
        setThreadScrollOffset(clampScroll(clampedThreadScroll + step));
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
        setThreadScrollOffset(clampScroll(clampedThreadScroll - step));
        return;
      }

      // Top / line N: g, <
      if ((key.sequence === "g" || key.sequence === "<") && !key.ctrl) {
        const lineNum = consumeCount();
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        setThreadScrollOffset(clampScroll(lineNum ? lineNum - 1 : 0));
        return;
      }

      // Bottom / line N: G, >
      if ((key.sequence === "G" || key.sequence === ">") && !key.ctrl) {
        const lineNum = consumeCount();
        setThreadStatusMessage(null);
        setThreadScrollOffset(clampScroll(lineNum ? lineNum - 1 : maxThreadScroll));
        return;
      }

      // Percent jump: N% (default 0%)
      if (key.sequence === "%" && !key.ctrl && !key.meta) {
        const pctVal = Math.max(0, Math.min(100, consumeCount() ?? 0));
        setThreadFollowMode(false);
        setThreadStatusMessage(null);
        setThreadScrollOffset(clampScroll(Math.round((pctVal / 100) * maxThreadScroll)));
        return;
      }

      // hq2 Board actions kept active inside Thread reader
      if (key.sequence === "r" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        if (selectedThreadSummary?.id.startsWith(OPTIMISTIC_ID_PREFIX)) {
          setNotice({ level: "warn", text: "Waiting for new post to finish sending..." });
        } else if (selectedThreadSummary) {
          updateBoardComposerKind("board-reply");
          updateComposerEditingChannel(false);
          updateComposerFocused(true);
        } else {
          setNotice({
            level: "warn",
            text: "No conversation selected to reply to — press [p] to post a new message.",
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
        setActiveTab("agents");
        updateFocusedSessionId(null);
        updateAgentsFocus("list");
        updateComposerFocused(false);
        return;
      }
      if (key.sequence === "s" && !key.ctrl && !key.meta) {
        updateThreadCountPrefix("");
        setThreadFollowMode(false);
        setActiveTab("assistant");
        updateComposerFocused(true);
        return;
      }
      // Consume unrecognized keys in Thread reader so they don't accidentally open unrelated modals
      if (threadCountPrefixRef.current) updateThreadCountPrefix("");
      return;
    }

    // Inline delete confirmation mode (`d` on stopped agent or team -> y/Enter to confirm, n/Esc to cancel)
    const pendingDelete = confirmDeleteRef.current;
    if (pendingDelete) {
      if (key.name === "return" || key.sequence === "y" || key.sequence === "Y") {
        updateConfirmDelete(null);
        if (pendingDelete.kind === "agent") {
          if (!props.backend.removeSession) {
            setNotice({ level: "error", text: "Delete is unavailable in this backend." });
            return;
          }
          void props.backend
            .removeSession(pendingDelete.id)
            .then(() => {
              setNotice({ level: "info", text: `Deleted agent "${pendingDelete.label}".` });
            })
            .catch((err) => {
              setNotice({
                level: "error",
                text: err instanceof Error ? err.message : String(err),
              });
            });
        } else {
          if (!props.backend.removeTeam) {
            setNotice({ level: "error", text: "Delete team is unavailable in this backend." });
            return;
          }
          void props.backend
            .removeTeam(pendingDelete.id)
            .then(() => {
              setNotice({ level: "info", text: `Deleted team "${pendingDelete.label}".` });
            })
            .catch((err) => {
              setNotice({
                level: "error",
                text: err instanceof Error ? err.message : String(err),
              });
            });
        }
        return;
      }
      updateConfirmDelete(null);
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

    // Guarded tmux handoff prompt (when user presses [t] on a busy `stream` session)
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
        updateHandoffConfirm(null);
        return;
      }
      return;
    }

    // `less` search (`/`, `?`) and filter (`&`) prompt input inside Conversation Reader (Preview OR Full-Screen)
    if (activeTab === "agents" && convPromptModeRef.current !== "none") {
      const convSession = focusedSession ?? (selectedRow?.kind === "agent" ? selectedRow.session : null);
      const convMaxVisible = focusedSession
        ? computeSessionViewLayout({
            columns,
            rows,
            headerRows,
            composerFocused: false,
            composerText: composerTextRef.current,
            hasStatusBanner:
              pendingAttachAfterTurnRef.current?.sessionId === focusedSession.id ||
              focusedSession.status === "waiting_for_input",
            extraOverlayRows:
              computePlanStripRows(effectiveTranscript.plan, verboseTranscript) +
              (effectiveTranscript.pendingInteraction
                ? computeInteractionCardRows(effectiveTranscript.pendingInteraction, columns - 4)
                : 0) +
              3,
          }).maxStreamLines
        : previewMaxLines;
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
      activeTab === "agents" && !composerFocusedRef.current
        ? focusedSessionIdRef.current && focusedSession
          ? focusedSession
          : agentsFocusRef.current === "conversation" && selectedRow?.kind === "agent"
            ? selectedRow.session
            : null
        : null;

    if (activeConvReaderSession) {
      const isFullScreen = Boolean(focusedSessionIdRef.current && focusedSession);
      const convLessRows = computeConversationLessBarRows({
        promptMode: convPromptModeRef.current,
        countPrefix: convCountPrefixRef.current,
        statusMessage: convStatusMessage,
        filterPattern: convFilterPattern,
        readerActive: true,
      });
      const convMaxVisible = isFullScreen
        ? computeSessionViewLayout({
            columns,
            rows,
            headerRows,
            composerFocused: false,
            composerText: composerTextRef.current,
            hasStatusBanner:
              pendingAttachAfterTurnRef.current?.sessionId === activeConvReaderSession.id ||
              activeConvReaderSession.status === "waiting_for_input",
            extraOverlayRows:
              computePlanStripRows(effectiveTranscript.plan, verboseTranscript) +
              (effectiveTranscript.pendingInteraction
                ? computeInteractionCardRows(effectiveTranscript.pendingInteraction, columns - 4)
                : 0) +
              convLessRows,
          }).maxStreamLines
        : previewMaxLines;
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
          activeConvReaderSession.status === "crashed")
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
        setActiveTab("assistant");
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

    // Direct key passthrough (1 / y / a / n / Esc) when selected agent is waiting_for_input!
    if (
      activeTab === "agents" &&
      selectedRow?.kind === "agent" &&
      selectedRow.session.status === "waiting_for_input"
    ) {
      if (key.name === "escape") {
        void props.backend.sendInput(selectedRow.session.id, "Escape", { literal: false });
        setNotice({ level: "info", text: `Sent Esc to ${selectedRow.session.title || selectedRow.session.name}` });
        return;
      }
      if (
        key.sequence === "1" ||
        key.sequence === "y" ||
        key.sequence === "a" ||
        key.sequence === "n"
      ) {
        void props.backend.sendInput(selectedRow.session.id, key.sequence, {
          literal: true,
          enter: true,
        });
        setNotice({
          level: "info",
          text: `Sent "${key.sequence}" to ${selectedRow.session.title || selectedRow.session.name}`,
        });
        return;
      }
    }

    // Pending hq2 Assistant code-edit authorization prompt (handled before global `a` tab key!)
    if (activeTab === "assistant" && snapshot.assistant?.pendingCodeEditRequest) {
      if (key.sequence === "y" || key.sequence === "Y") {
        void props.backend
          .respondAssistantCodeEdit?.("once")
          .then(() =>
            setNotice({
              level: "info",
              text: "Authorized hq2 code edit for this task (auto-relocks when done).",
            }),
          )
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.sequence === "a" || key.sequence === "A") {
        void props.backend
          .respondAssistantCodeEdit?.("session")
          .then(() =>
            setNotice({
              level: "warn",
              text: "Authorized hq2 code edits for this session (press [g] to revoke anytime).",
            }),
          )
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.sequence === "n" || key.sequence === "N" || key.name === "escape") {
        void props.backend
          .respondAssistantCodeEdit?.("deny")
          .then(() => setNotice({ level: "info", text: "Denied hq2 code-edit request." }))
          .catch(() => {});
        return;
      }
    }

    // Pending hq2 Assistant bug-report review prompt (handled before global keys!)
    if (activeTab === "assistant" && snapshot.assistant?.pendingBugReportRequest) {
      const pendingBug = snapshot.assistant.pendingBugReportRequest;
      if (key.sequence === "y" || key.sequence === "Y") {
        void props.backend
          .respondAssistantBugReport?.("submit")
          .then((res) =>
            setNotice({
              level: "info",
              text: res?.result?.message ?? `Submitted bug report to ${pendingBug.repo}.`,
            }),
          )
          .catch((err) =>
            setNotice({ level: "error", text: err instanceof Error ? err.message : String(err) }),
          );
        return;
      }
      if (key.sequence === "e" || key.sequence === "E") {
        if (props.backend.openInEditor) {
          void app
            .suspendTerminal(() => props.backend.openInEditor!(pendingBug.filePath))
            .then(() =>
              setNotice({
                level: "info",
                text: "Updated draft — press [y] to submit to GitHub or [n] to cancel.",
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
      if (key.sequence === "n" || key.sequence === "N" || key.name === "escape") {
        void props.backend
          .respondAssistantBugReport?.("cancel")
          .then(() => setNotice({ level: "info", text: "Canceled GitHub bug report (draft kept locally)." }))
          .catch(() => {});
        return;
      }
    }

    // Jump to next waiting agent (Ctrl+]) — also jumps to pending Assistant approvals!
    if (key.ctrl && (key.name === "]" || key.sequence === "\x1d")) {
      if (
        (snapshot.assistant?.pendingCodeEditRequest || snapshot.assistant?.pendingBugReportRequest) &&
        activeTab !== "assistant"
      ) {
        setActiveTab("assistant");
        return;
      }
      const nextIdx = leftRows.findIndex(
        (r, i) => i > clampedRowIdx && r.kind === "agent" && r.session.status === "waiting_for_input",
      );
      const wrapIdx =
        nextIdx >= 0
          ? nextIdx
          : leftRows.findIndex(
              (r) => r.kind === "agent" && r.session.status === "waiting_for_input",
            );
      if (wrapIdx >= 0) {
        setActiveTab("agents");
        selectRowIndex(wrapIdx);
      }
      return;
    }

    // Global tab switching & unified Settings modal
    if (key.sequence === "a") {
      setActiveTab("agents");
      updateFocusedSessionId(null);
      updateAgentsFocus("list");
      updateComposerFocused(false);
      return;
    }
    if (key.sequence === "b") {
      setActiveTab("board");
      closeBoardThreadDrawer(true);
      return;
    }
    if (key.sequence === "s") {
      setActiveTab("assistant");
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
      setFilterMode(true);
      return;
    }

    // Plugin view shortcuts
    for (const pv of snapshot.pluginViews) {
      if (pv.shortcut && key.sequence === pv.shortcut) {
        setActiveTab({ pluginId: pv.pluginId, viewId: pv.viewId, title: pv.title });
        return;
      }
    }

    if (activeTab === "agents") {
      if (key.name === "escape") {
        if (pendingAttachAfterTurnRef.current) {
          updatePendingAttachAfterTurn(null);
          setNotice({ level: "info", text: "Canceled queued tmux attach." });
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
          setActiveTab("board");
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
              text: `Stop "${label}" first with [x], then press [d] to delete.`,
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
              text: `Stop team "${team.name}" first with [x], then press [d] to delete.`,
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
            text: "No teams available to move into. Press [n] to create a team first.",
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
      }
      return;
    }

    if (activeTab === "board") {
      // Slack 2-pane Hotkey navigation: Tab toggles Channels ↔ Feed; ← Channels; →/Enter opens Thread Drawer
      if (key.name === "tab") {
        setBoardFocus((cur) => (cur === "channels" ? "messages" : "channels"));
        return;
      }
      if (key.name === "left" || key.sequence === "h") {
        if (boardThreadOpenRef.current) {
          closeBoardThreadDrawer(false);
        } else {
          setBoardFocus("channels");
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
          setNotice({ level: "warn", text: "Waiting for new post to finish sending..." });
        } else if (selectedThreadSummary) {
          openBoardThreadDrawer(true);
        } else {
          setNotice({
            level: "warn",
            text: "No message selected to reply to — press [Space] or [p] to post in channel.",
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
          setThreadScrollOffset(0);
          if (nextCh?.kind === "channel") updateComposerChannel(nextCh.key);
        } else if (key.name === "down" || key.sequence === "j") {
          const nextIdx = Math.min(Math.max(0, channelItems.length - 1), clampedChannelIdx + 1);
          const nextCh = channelItems[nextIdx];
          setSelectedChannelKeyState(nextCh?.key ?? BOARD_CHANNEL_ALL);
          setSelectedThreadIdx(Number.MAX_SAFE_INTEGER);
          setThreadScrollOffset(0);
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
        if (key.name === "up" || key.sequence === "k") {
          setSelectedThreadIdx(Math.max(0, clampedThreadIdx - 1));
        } else if (key.name === "down" || key.sequence === "j") {
          setSelectedThreadIdx(
            Math.min(Math.max(0, visibleBoardThreads.length - 1), clampedThreadIdx + 1),
          );
        } else if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
          setSelectedThreadIdx(Math.max(0, clampedThreadIdx - 6));
        } else if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
          setSelectedThreadIdx(
            Math.min(Math.max(0, visibleBoardThreads.length - 1), clampedThreadIdx + 6),
          );
        } else if (key.name === "return" && selectedThreadSummary) {
          openBoardThreadDrawer(false);
        } else if (key.name === "space") {
          updateComposerFocused(true);
        }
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

      const asstMaxRows = computeAssistantViewportRows({
        rows,
        headerRows,
        composerLineCount: Math.max(
          1,
          buildComposerDisplayLines(composerTextRef.current, Math.max(16, columns - 10), 4, false)
            .lines.length,
        ),
        hasAuthBanner:
          Boolean(asst?.pendingCodeEditRequest) || Boolean(asst?.pendingBugReportRequest),
      });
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
            text: 'Code-edit policy is "read-only" — change it in [S] Settings first.',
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
                text: "Granted hq2 Assistant code-edit access for this session ([g] to revoke).",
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
    }
  });

  const rightComposerWidth = Math.max(12, columns - leftWidth - 10);
  const rightComposerDisplay = useMemo(
    () =>
      effectiveComposerMode === "agent" || effectiveComposerMode === "team-post"
        ? buildComposerDisplayLines(composerText, rightComposerWidth, 4, composerFocused)
        : { lines: [""], hiddenAbove: 0, totalLines: 1, paragraphCount: 1 },
    [effectiveComposerMode, composerText, rightComposerWidth, composerFocused],
  );
  const agentComposerExtraRows =
    effectiveComposerMode === "agent" ? rightComposerDisplay.lines.length + 3 : 0;
  const previewInteraction =
    selectedRow?.kind === "agent" ? effectiveTranscript.pendingInteraction ?? null : null;
  const previewPlanRows =
    selectedRow?.kind === "agent" ? computePlanStripRows(effectiveTranscript.plan, verboseTranscript) : 0;
  const previewInteractionRows = previewInteraction
    ? computeInteractionCardRows(previewInteraction, Math.max(24, columns - leftWidth - 4))
    : 0;
  const previewAcRows =
    effectiveComposerMode === "agent" && !focusedSession && agentAutocompleteState
      ? agentAutocompleteState.candidates.length + 3
      : 0;
  const previewNotificationAuth =
    selectedRow?.kind === "agent"
      ? (snapshot.pendingNotificationAuthRequests?.find(
          (r) => r.sessionId === selectedRow.session.id,
        ) ?? null)
      : null;
  const focusedNotificationAuth = focusedSession
    ? (snapshot.pendingNotificationAuthRequests?.find((r) => r.sessionId === focusedSession.id) ??
      null)
    : null;
  const agentWaitingBannerRows =
    selectedRow?.kind === "agent" && previewNotificationAuth
      ? 5
      : selectedRow?.kind === "agent" &&
          !previewInteraction &&
          selectedRow.session.status === "waiting_for_input"
        ? 3
        : 0;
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
  const previewMaxLines = Math.max(
    4,
    rows -
      headerRows -
      6 -
      agentComposerExtraRows -
      agentWaitingBannerRows -
      previewPlanRows -
      previewInteractionRows -
      previewAcRows -
      previewLessBarRows,
  );
  const previewMaxScroll = Math.max(0, filteredActiveConvLines.length - previewMaxLines);
  const previewClampedScroll = sessionViewFollowMode
    ? previewMaxScroll
    : Math.max(0, Math.min(sessionViewScrollOffset, previewMaxScroll));
  const previewScrollPct =
    previewMaxScroll === 0 ? 100 : Math.round((previewClampedScroll / previewMaxScroll) * 100);
  const previewScrollBadge =
    filteredActiveConvLines.length === 0
      ? ""
      : sessionViewFollowMode
        ? previewReaderActive || convStatusMessage?.startsWith("FOLLOW")
          ? "FOLLOW"
          : ""
        : `${previewClampedScroll + 1}-${Math.min(filteredActiveConvLines.length, previewClampedScroll + previewMaxLines)}/${filteredActiveConvLines.length}${
            convFilterPattern ? `/${previewConversationLines.length}` : ""
          } (${previewScrollPct}%)`;
  const previewCtxBadge =
    selectedRow?.kind === "agent" ? formatContextUsageBadge(effectiveTranscript.contextUsage) : null;
  const availableHarnesses = useMemo(
    () => snapshot.harnesses.filter((h) => h.available).map((h) => h.id),
    [snapshot.harnesses],
  );

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={T.paper}
    >
      {/* Top Masthead / Bar */}
      {showPixelMasthead ? (
        <box
          flexDirection="row"
          backgroundColor={T.pane}
          paddingLeft={1}
          paddingRight={1}
          height={WORDMARK_ROWS_WITH_TRAIL}
          gap={3}
        >
          <Hq2Wordmark trail ground={T.pane} />

          <box flexDirection="column" flexGrow={1} justifyContent="center" gap={1}>
            {/* Row 1: Navigation tabs + Help hint */}
            <box flexDirection="row" justifyContent="space-between" height={1}>
              <box flexDirection="row" gap={2}>
                <text fg={activeTab === "agents" ? T.ink : T.dim} wrapMode="none" height={1}>
                  {activeTab === "agents" ? (
                    <>
                      <span fg={T.working}>▌</span>
                      <b>[a] Agents</b>
                    </>
                  ) : (
                    "[a] Agents"
                  )}
                </text>
                <text fg={activeTab === "board" ? T.ink : T.dim} wrapMode="none" height={1}>
                  {activeTab === "board" ? (
                    <>
                      <span fg={T.cobalt}>▌</span>
                      <b>[b] Board</b>
                    </>
                  ) : (
                    "[b] Board"
                  )}
                </text>
                <text fg={activeTab === "assistant" ? T.ink : T.dim} wrapMode="none" height={1}>
                  {activeTab === "assistant" ? (
                    <>
                      <span fg={T.warn}>▌</span>
                      <b>[s] Assistant</b>
                    </>
                  ) : (
                    "[s] Assistant"
                  )}
                  {snapshot.assistant?.pendingCodeEditRequest ||
                  snapshot.assistant?.pendingBugReportRequest ? (
                    <span fg={T.warn}> ⚠</span>
                  ) : snapshot.assistant?.session?.status === "working" ? (
                    <span fg={T.working}> {brailleSpinner(spinnerFrame)}</span>
                  ) : null}
                </text>
                {snapshot.pluginViews.map((pv) => {
                  const isSel =
                    typeof activeTab !== "string" &&
                    activeTab.pluginId === pv.pluginId &&
                    activeTab.viewId === pv.viewId;
                  return (
                    <text
                      key={`${pv.pluginId}:${pv.viewId}`}
                      fg={isSel ? T.ink : T.dim}
                      wrapMode="none"
                      height={1}
                    >
                      {isSel ? <span fg={T.danger}>▌</span> : null}
                      {isSel ? (
                        <b>
                          {pv.shortcut ? `[${pv.shortcut}] ` : ""}
                          {pv.title}
                        </b>
                      ) : (
                        <>
                          {pv.shortcut ? `[${pv.shortcut}] ` : ""}
                          {pv.title}
                        </>
                      )}
                    </text>
                  );
                })}
              </box>
              <text fg={T.muted} wrapMode="none" height={1}>
                hq2 · [S] settings · [?] help
              </text>
            </box>

            {/* Row 2: Board status + Fleet counts */}
            <box flexDirection="row" justifyContent="space-between" height={1}>
              <box flexDirection="row" gap={2}>
                {!snapshot.boardConfigured || (snapshot.boardAuth && snapshot.boardAuth.state !== "ready") ? (
                  <text fg={T.warn} wrapMode="none" height={1}>
                    ⚠ Board setup [B]
                  </text>
                ) : snapshot.boardStatus ? (
                  <text fg={T.dim} wrapMode="none" height={1}>
                    board:{snapshot.boardStatus} [B]
                  </text>
                ) : null}
                <text fg={T.muted} wrapMode="none" height={1}>
                  {snapshot.sessions.length} agents · {snapshot.hosts.length} host
                  {snapshot.hosts.length === 1 ? "" : "s"}
                </text>
              </box>

              {waitingSessions.length > 0 ? (
                <text fg={T.warn} wrapMode="none" height={1}>
                  <b>⚠ {waitingSessions.length} waiting for input</b>
                </text>
              ) : null}
            </box>
          </box>
        </box>
      ) : (
        <box
          flexDirection="row"
          justifyContent="space-between"
          backgroundColor={T.pane}
          paddingLeft={1}
          paddingRight={1}
          height={1}
        >
          <box flexDirection="row" gap={2}>
            <Hq2CompactBadge ground={T.pane} />
            <text fg={activeTab === "agents" ? T.ink : T.dim}>
              {activeTab === "agents" ? (
                <>
                  <span fg={T.working}>▌</span>
                  <b>[a] Agents</b>
                </>
              ) : (
                "[a] Agents"
              )}
            </text>
            <text fg={activeTab === "board" ? T.ink : T.dim}>
              {activeTab === "board" ? (
                <>
                  <span fg={T.cobalt}>▌</span>
                  <b>[b] Board</b>
                </>
              ) : (
                "[b] Board"
              )}
            </text>
            <text fg={activeTab === "assistant" ? T.ink : T.dim}>
              {activeTab === "assistant" ? (
                <>
                  <span fg={T.warn}>▌</span>
                  <b>[s] Assistant</b>
                </>
              ) : (
                "[s] Assistant"
              )}
              {snapshot.assistant?.pendingCodeEditRequest ||
              snapshot.assistant?.pendingBugReportRequest ? (
                <span fg={T.warn}> ⚠</span>
              ) : snapshot.assistant?.session?.status === "working" ? (
                <span fg={T.working}> {brailleSpinner(spinnerFrame)}</span>
              ) : null}
            </text>
            {snapshot.pluginViews.map((pv) => {
              const isSel =
                typeof activeTab !== "string" &&
                activeTab.pluginId === pv.pluginId &&
                activeTab.viewId === pv.viewId;
              return (
                <text key={`${pv.pluginId}:${pv.viewId}`} fg={isSel ? T.ink : T.dim}>
                  {isSel ? <span fg={T.danger}>▌</span> : null}
                  {pv.shortcut ? `[${pv.shortcut}] ` : ""}
                  {pv.title}
                </text>
              );
            })}
          </box>

          <box flexDirection="row" gap={2}>
            {waitingSessions.length > 0 ? (
              <text fg={T.warn}>
                <b>⚠ {waitingSessions.length} waiting for input</b>
              </text>
            ) : null}
            {!snapshot.boardConfigured || (snapshot.boardAuth && snapshot.boardAuth.state !== "ready") ? (
              <text fg={T.warn}>⚠ Board setup [B]</text>
            ) : snapshot.boardStatus ? (
              <text fg={T.dim}>board:{snapshot.boardStatus} [B]</text>
            ) : null}
            <text fg={T.muted}>
              {snapshot.sessions.length} agents · {snapshot.hosts.length} host
              {snapshot.hosts.length === 1 ? "" : "s"}
            </text>
          </box>
        </box>
      )}

      {/* Main Content Area */}
      {modal ? (
        <box
          flexGrow={1}
          justifyContent="center"
          alignItems="center"
          backgroundColor={T.paper}
        >
          {modal.kind === "new" ? (
            <NewTeamModal
              cwd={props.cwd}
              templates={templates}
              teams={snapshot.teams}
              hosts={snapshot.hosts}
              availableHarnesses={availableHarnesses}
              onCreateTeam={async (p) => {
                await props.backend.createTeam(p);
              }}
              onCreateSession={async (p) => {
                await props.backend.createSession(p);
              }}
              onEditTemplate={
                props.backend.prepareTemplateForEdit && props.backend.openInEditor
                  ? async (templateName) => {
                      const prepared = await props.backend.prepareTemplateForEdit!({
                        kind: "team",
                        name: templateName,
                        scope: "user",
                        repoRoot: props.cwd,
                      });
                      await app.suspendTerminal(() =>
                        props.backend.openInEditor!(prepared.filePath),
                      );
                      await refreshTemplates(props.cwd);
                    }
                  : undefined
              }
              onEditContextInEditor={
                props.backend.editTextInEditor
                  ? async (initialText, hint) => {
                      let edited: string | null = null;
                      await app.suspendTerminal(async () => {
                        edited = await props.backend.editTextInEditor!(
                          initialText,
                          `team-${hint}-context`,
                        );
                      });
                      return edited;
                    }
                  : undefined
              }
              onClose={() => setModal(null)}
            />
          ) : modal.kind === "import" ? (
            <ImportSessionModal
              teams={snapshot.teams}
              initialTeamId={
                selectedRow?.kind === "team"
                  ? selectedRow.team.id
                  : selectedRow?.kind === "agent"
                    ? selectedRow.team?.id
                    : undefined
              }
              loadCandidates={() => props.backend.discoverExternalSessions()}
              onImport={async (p) => {
                await props.backend.importSession(p);
              }}
              onClose={() => setModal(null)}
            />
          ) : modal.kind === "add-member" ? (
            <AddTeammateModal
              team={modal.team}
              suggestedRoles={
                modal.team.templateName
                  ? templates.find((t) => t.name === modal.team.templateName)?.suggestedRoles
                  : undefined
              }
              hosts={snapshot.hosts}
              availableHarnesses={availableHarnesses}
              onAdd={async (p) => {
                await props.backend.addTeamMember(p);
              }}
              onClose={() => setModal(null)}
            />
          ) : modal.kind === "team-mode" ? (
            <TeamModeModal
              team={modal.team}
              templates={templates}
              onSelect={async (templateName) => {
                if (!props.backend.updateTeamTemplate) {
                  throw new Error("Switching cooperation model is unavailable in this backend.");
                }
                const updated = await props.backend.updateTeamTemplate(
                  modal.team.id,
                  templateName,
                );
                setNotice({
                  level: "info",
                  text: `Team "${updated.name}" cooperation model → ${updated.templateName ?? "none"}`,
                });
              }}
              onClose={() => setModal(null)}
            />
          ) : modal.kind === "settings" ? (
            <SettingsModal
              initialSection={modal.section}
              initialFocus={modal.focus ?? "content"}
              cwd={props.cwd}
              repoRoot={
                (selectedRow?.kind === "team"
                  ? selectedRow.team.repoRoot
                  : selectedRow?.kind === "agent"
                    ? selectedRow.session.repoRoot
                    : undefined) ?? props.cwd
              }
              height={Math.max(18, rows - headerRows - 1)}
              harnesses={snapshot.harnesses}
              defaultHarness={snapshot.defaultHarness}
              assistant={snapshot.assistant}
              boardAuth={snapshot.boardAuth}
              templates={allTemplates}
              plugins={snapshot.plugins}
              hosts={snapshot.hosts}
              onUpdateConfig={async (p) => {
                if (!props.backend.updateConfig) {
                  throw new Error("Settings updates are unavailable in this backend.");
                }
                const nextSnap = await props.backend.updateConfig(p);
                setSnapshot(nextSnap);
                setNotice({ level: "info", text: "Saved hq2 settings." });
              }}
              loadBoardStatus={() =>
                props.backend.checkBoardStatus
                  ? props.backend.checkBoardStatus(true)
                  : Promise.resolve(
                      snapshot.boardAuth ?? {
                        state: "unconfigured",
                        vercelCliAvailable: true,
                        availableTeams: [],
                        checkedAt: new Date().toISOString(),
                      },
                    )
              }
              onRunVercelLogin={() =>
                props.backend.runVercelLogin ? props.backend.runVercelLogin() : Promise.resolve()
              }
              onConfigureBoard={async (p) => {
                if (!props.backend.configureBoard) {
                  throw new Error("Board configuration is unavailable in this backend.");
                }
                const next = await props.backend.configureBoard(p);
                const threads = await props.backend.listBoardThreads();
                setBoardThreads(threads);
                setNotice({ level: "info", text: `Connected Vercel Board (${next.boardName ?? next.boardUrl ?? "ok"})` });
                return next;
              }}
              onEditTemplate={async (p) => {
                if (!props.backend.prepareTemplateForEdit || !props.backend.openInEditor) {
                  throw new Error("Template editing is unavailable in this backend.");
                }
                const activeRepo =
                  (selectedRow?.kind === "team"
                    ? selectedRow.team.repoRoot
                    : selectedRow?.kind === "agent"
                      ? selectedRow.session.repoRoot
                      : undefined) ?? props.cwd;
                const prepared = await props.backend.prepareTemplateForEdit({
                  ...p,
                  repoRoot: activeRepo,
                });
                await app.suspendTerminal(() => props.backend.openInEditor!(prepared.filePath));
              }}
              onResetTemplate={async (p) => {
                if (!props.backend.resetTemplateOverride) {
                  throw new Error("Template reset is unavailable in this backend.");
                }
                const activeRepo =
                  (selectedRow?.kind === "team"
                    ? selectedRow.team.repoRoot
                    : selectedRow?.kind === "agent"
                      ? selectedRow.session.repoRoot
                      : undefined) ?? props.cwd;
                await props.backend.resetTemplateOverride({
                  ...p,
                  repoRoot: activeRepo,
                });
              }}
              onRefreshTemplates={() => {
                const activeRepo =
                  (selectedRow?.kind === "team"
                    ? selectedRow.team.repoRoot
                    : selectedRow?.kind === "agent"
                      ? selectedRow.session.repoRoot
                      : undefined) ?? props.cwd;
                return refreshTemplates(activeRepo);
              }}
              onTogglePlugin={async (id, enabled) => {
                await props.backend.togglePlugin(id, enabled);
                await refreshTemplates().catch(() => {});
              }}
              onRemovePlugin={async (id) => {
                await props.backend.removePlugin(id);
                await refreshTemplates().catch(() => {});
              }}
              onInstallPlugin={async (spec) => {
                await props.backend.installPlugin(spec);
                await refreshTemplates().catch(() => {});
              }}
              onAddHost={(h) => props.backend.addHost(h)}
              onRemoveHost={(alias) => props.backend.removeHost(alias)}
              onClose={() => setModal(null)}
            />
          ) : modal.kind === "ide2-picker" ? (
            <Ide2RepoPickerModal
              label={modal.label}
              repos={modal.repos}
              height={Math.max(16, rows - headerRows - 1)}
              onOpen={async (repo, opts) => {
                await props.backend.openInIde2({
                  host: repo.host,
                  cwd: repo.path,
                  repoRoot: repo.path,
                  diff: opts?.diff,
                });
                setNotice({
                  level: "info",
                  text: `Opened ${repo.name}${opts?.diff ? " (--diff)" : ""} in ide2`,
                });
              }}
              onOpenMany={async (repos) => {
                for (const repo of repos) {
                  await props.backend.openInIde2({
                    host: repo.host,
                    cwd: repo.path,
                    repoRoot: repo.path,
                  });
                }
                setNotice({
                  level: "info",
                  text: `Opened ${repos.length} repos in ide2`,
                });
              }}
              onClose={() => setModal(null)}
            />
          ) : (
            <HelpModal onClose={() => setModal(null)} />
          )}
        </box>
      ) : activeTab === "agents" && focusedSession ? (
        <SessionView
          session={focusedSession}
          team={focusedSessionTeam}
          lines={filteredActiveConvLines}
          totalUnfilteredLines={sessionViewLines.length}
          scrollOffset={sessionViewScrollOffset}
          followMode={sessionViewFollowMode}
          verbose={verboseTranscript}
          spinnerFrame={spinnerFrame}
          composerFocused={composerFocused}
          composerInputFocused={composerInputFocused}
          composerText={composerText}
          onComposerChange={handleComposerChange}
          composerTextareaRef={composerTextareaRef}
          pendingAttachAfterTurn={pendingAttachAfterTurn?.sessionId === focusedSession.id}
          handoffConfirmOpen={handoffConfirm?.session.id === focusedSession.id}
          pendingInteraction={effectiveTranscript.pendingInteraction ?? null}
          pendingNotificationAuth={focusedNotificationAuth}
          plan={effectiveTranscript.plan ?? null}
          contextUsage={effectiveTranscript.contextUsage ?? null}
          autocomplete={agentAutocompleteState}
          lessSearchHighlightOn={convSearchHighlightOn}
          lessMatchLineSet={convMatchLineSet}
          lessActiveMatchLine={convActiveMatchLine}
          lessFilterPattern={convFilterPattern}
          lessPromptMode={convPromptMode}
          lessPromptText={convPromptText}
          onLessPromptChange={updateConvPromptText}
          lessPromptFocused={convPromptInputFocused}
          lessPromptInputRef={convPromptInputRef}
          lessCountPrefix={convCountPrefix}
          lessStatusMessage={convStatusMessage}
          columns={columns}
          rows={rows}
          headerRows={headerRows}
        />
      ) : activeTab === "agents" ? (
        <box flexDirection="row" flexGrow={1} backgroundColor={T.paper}>
          {/* Left Pane: Teams & Agents */}
          <box
            flexDirection="column"
            width={leftWidth}
            backgroundColor={T.pane}
            border
            borderColor={agentsFocus === "list" ? T.working : T.border}
            paddingLeft={1}
            paddingRight={1}
          >
            {filterMode || filterQuery ? (
              <box flexDirection="row" marginBottom={1} height={1}>
                <text fg={filterMode ? T.working : T.dim} width={1} height={1} wrapMode="none">
                  /
                </text>
                {filterMode ? (
                  <SingleLineInput
                    value={filterQuery}
                    onChange={setFilterQuery}
                    focused={filterInputFocused}
                    accentColor={T.working}
                    backgroundColor={T.pane}
                    focusedBackgroundColor={T.pane}
                    textColor={T.ink}
                    focusedTextColor={T.ink}
                    placeholder="filter..."
                    inputRef={filterInputRef}
                  />
                ) : (
                  <text fg={T.dim} height={1} wrapMode="none">
                    {filterQuery}
                  </text>
                )}
              </box>
            ) : null}

            {leftRows.length === 0 ? (
              <box flexDirection="column" paddingTop={1}>
                <text fg={T.dim}>No active agents or teams.</text>
                <text fg={T.muted}>Press [n] New Team/Agent or [m] Import.</text>
              </box>
            ) : (
              visibleLeftRows.map((row, offsetIdx) => {
                const idx = leftScrollOffset + offsetIdx;
                const isSelected = idx === clampedRowIdx;
                if (row.kind === "team") {
                  return (
                    <box
                      key={row.id}
                      flexDirection="row"
                      justifyContent="space-between"
                      backgroundColor={isSelected ? T.selection : T.pane}
                      paddingLeft={0}
                      paddingRight={0}
                    >
                      <text fg={isSelected ? T.ink : T.dim}>
                        <b>
                          {isSelected ? "▸ " : "  "}
                          {truncate(row.team.name, leftWidth - 14)}
                        </b>
                      </text>
                      <text fg={row.waitingCount > 0 ? T.warn : T.muted}>
                        {row.waitingCount > 0
                          ? `⚠ ${row.waitingCount}`
                          : row.team.templateName
                            ? `${row.memberCount} · ${row.team.templateName}`
                            : `${row.memberCount}`}
                      </text>
                    </box>
                  );
                }

                const s = row.session;
                const st = animatedStatusGlyph(s.status, spinnerFrame);
                const prefix = row.indented ? "  " : "";
                const hostTag = s.host !== "local" ? `@${s.host}` : "";
                const modelBadge = formatCompactModel(s.model ?? s.settings.model, s.harness);
                const rowLabel = row.team
                  ? s.role
                    ? `${s.name} [${s.role}]`
                    : s.name
                  : (s.title || s.name);
                const isMoving = moveMode?.sessionId === s.id;
                const moveDestTag = isMoving
                  ? moveMode.targetTeamId === moveMode.originalTeamId
                    ? "↕ move"
                    : moveMode.targetTeamId
                      ? `→ ${row.team?.name ?? "team"}`
                      : "→ solo"
                  : null;
                const harnessQuota = snapshot.harnessQuotas?.[harnessQuotaKey(s.host, s.harness)];
                const quotaTag =
                  s.status === "quota_limited"
                    ? `⏳ ${formatQuotaCountdown(s.quotaLimitedUntil ?? harnessQuota?.resetsAt)}`
                    : harnessQuota?.state === "warning" && harnessQuota.utilizationPct !== undefined
                      ? `⚠ ${harnessQuota.utilizationPct}%`
                      : null;
                const rightBadge = moveDestTag ?? quotaTag ?? `${modelBadge}${hostTag}`;
                const rightBadgeColor = isMoving || quotaTag ? T.warn : T.muted;
                const nameMaxCols = Math.max(
                  8,
                  leftWidth - rightBadge.length - (row.indented ? 9 : 7),
                );
                return (
                  <box
                    key={row.id}
                    flexDirection="row"
                    justifyContent="space-between"
                    backgroundColor={isSelected ? T.selection : T.pane}
                  >
                    <text fg={isMoving ? T.warn : isSelected ? T.ink : T.dim} wrapMode="none">
                      {isMoving ? "↕ " : isSelected ? "▸ " : "  "}
                      {prefix}
                      <span fg={isMoving ? T.warn : st.color}>{st.glyph}</span>{" "}
                      {truncate(rowLabel, nameMaxCols)}
                    </text>
                    <text fg={rightBadgeColor} wrapMode="none">
                      {rightBadge}
                    </text>
                  </box>
                );
              })
            )}
          </box>

          {/* Right Pane: Live Conversation Preview OR Team Row Board Peek */}
          <box
            flexDirection="column"
            flexGrow={1}
            backgroundColor={T.paper}
            border
            borderColor={
              agentsFocus === "conversation"
                ? selectedRow?.kind === "team"
                  ? T.cobalt
                  : T.working
                : T.border
            }
            paddingLeft={1}
            paddingRight={1}
          >
            {selectedRow?.kind === "team" ? (
              <box flexDirection="column" flexGrow={1}>
                <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
                  <text fg={T.ink}>
                    <b>
                      Team {selectedRow.team.name} · #{selectedRow.team.boardChannel}
                    </b>
                    {selectedRow.team.templateName ? (
                      <span fg={T.working}> · {selectedRow.team.templateName}</span>
                    ) : null}
                  </text>
                  <text fg={T.dim}>[Space/p] post · [+] add · [c] mode · [e] context · [Enter/b] Board</text>
                </box>
                {selectedRow.team.task ? (
                  <box marginBottom={1}>
                    <text fg={T.dim}>Goal: {selectedRow.team.task}</text>
                  </box>
                ) : null}
                {selectedRow.team.context ? (
                  <box flexDirection="column" marginBottom={1}>
                    <text fg={T.muted}>Shared Context ([e] edit)</text>
                    {selectedRow.team.context
                      .split("\n")
                      .slice(0, 4)
                      .map((line, idx) => (
                        <text key={idx} fg={T.dim}>
                          {truncate(line, Math.max(20, columns - leftWidth - 8))}
                        </text>
                      ))}
                    {selectedRow.team.context.split("\n").length > 4 ? (
                      <text fg={T.muted}>
                        +{selectedRow.team.context.split("\n").length - 4} more lines · press [e] to edit
                      </text>
                    ) : null}
                  </box>
                ) : null}
                {selectedRow.memberCount === 0 ? (
                  <box marginBottom={1}>
                    <text fg={T.warn}>
                      No teammates yet — press [+] to spawn a teammate or [m] to import an existing session.
                    </text>
                  </box>
                ) : null}
                <box flexDirection="column" flexGrow={1}>
                  <text fg={T.muted}>Team Board Peek</text>
                  {mergedTeamPeekThreads.length === 0 ? (
                    <text fg={T.dim}>
                      No threads yet in #{selectedRow.team.boardChannel}. Press [Space] or [p] to post.
                    </text>
                  ) : (
                    mergedTeamPeekThreads.slice(0, 12).map((th) => {
                      const isPending = th.id.startsWith(OPTIMISTIC_ID_PREFIX);
                      return (
                        <box key={th.id} flexDirection="column" marginTop={1}>
                          <text fg={isPending ? T.dim : T.ink}>
                            <b>{truncate(th.title, Math.max(20, columns - leftWidth - 18))}</b>
                            {isPending ? (
                              <span fg={T.working}> {brailleSpinner(spinnerFrame)} sending…</span>
                            ) : null}
                          </text>
                          <text fg={T.dim}>
                            {th.authorLabel} · {th.replyCount} repl{th.replyCount === 1 ? "y" : "ies"} ·{" "}
                            {truncate(th.preview, Math.max(20, columns - leftWidth - 28))}
                          </text>
                        </box>
                      );
                    })
                  )}
                </box>
                {effectiveComposerMode === "team-post" ? (
                  <box flexDirection="column">
                    {composerFocused && mentionSuggestions.length > 0 ? (
                      <MentionAutocompletePopup
                        candidates={mentionSuggestions}
                        selectedIdx={mentionSelectedIdx}
                        maxWidth={Math.max(24, columns - leftWidth - 6)}
                      />
                    ) : null}
                    <box
                      flexDirection="column"
                      backgroundColor={composerFocused ? T.elevated : T.pane}
                      border
                      borderColor={composerFocused ? T.cobalt : T.border}
                      paddingLeft={1}
                      paddingRight={1}
                    >
                      <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
                        <text fg={composerFocused ? T.accent : T.dim} wrapMode="none" height={1}>
                          <b>Post → #{selectedRow.team.boardChannel}</b>
                          {rightComposerDisplay.paragraphCount > 1 ? (
                            <span fg={T.dim}> [{rightComposerDisplay.paragraphCount} lines]</span>
                          ) : rightComposerDisplay.hiddenAbove > 0 ? (
                            <span fg={T.dim}> [↑{rightComposerDisplay.hiddenAbove}]</span>
                          ) : null}
                        </text>
                        <text fg={T.muted} wrapMode="none" height={1}>
                          {composerFocused
                            ? "@ tag · Enter send · ^E editor · Esc hotkeys"
                            : "Hotkeys · Space/p type · Enter Board"}
                        </text>
                      </box>
                      <box
                        flexDirection="row"
                        height={Math.min(4, Math.max(1, rightComposerDisplay.lines.length))}
                      >
                        <text
                          fg={composerFocused ? T.accent : T.muted}
                          wrapMode="none"
                          width={2}
                          height={1}
                        >
                          {rightComposerDisplay.hiddenAbove > 0 ? "↑ " : "▸ "}
                        </text>
                        <ComposerTextarea
                          value={composerText}
                          onChange={handleComposerChange}
                          focused={composerInputFocused}
                          height={Math.min(4, Math.max(1, rightComposerDisplay.lines.length))}
                          accentColor={T.accent}
                          placeholder={
                            composerFocused
                              ? `Post to #${selectedRow.team.boardChannel}…`
                              : `Post to #${selectedRow.team.boardChannel}… (press Space to focus)`
                          }
                          textareaRef={composerTextareaRef}
                        />
                      </box>
                    </box>
                  </box>
                ) : null}
              </box>
            ) : selectedRow?.kind === "agent" ? (
              <box flexDirection="column" flexGrow={1}>
                {/* Agent Header */}
                <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
                  <text fg={T.ink}>
                    {convFilterPattern ? (
                      <span fg={T.warn}>
                        <b>&amp; </b>
                      </span>
                    ) : null}
                    <b>
                      {selectedRow.team
                        ? `${selectedRow.team.name}/${selectedRow.session.name}${selectedRow.session.role ? ` [${selectedRow.session.role}]` : ""}`
                        : truncate(
                            selectedRow.session.title || selectedRow.session.name,
                            Math.max(24, columns - leftWidth - 40),
                          )}
                    </b>{" "}
                    <span fg={T.dim}>
                      {selectedRow.team &&
                      selectedRow.session.title &&
                      selectedRow.session.title !== selectedRow.session.name
                        ? `· ${truncate(selectedRow.session.title, 28)} `
                        : !selectedRow.team &&
                            selectedRow.session.title &&
                            selectedRow.session.title !== selectedRow.session.name
                          ? `· ${selectedRow.session.name} `
                          : ""}
                      · {selectedRow.session.harness}
                      {selectedRow.session.model ?? selectedRow.session.settings.model
                        ? ` (${selectedRow.session.model ?? selectedRow.session.settings.model})`
                        : ""}{" "}
                      · {selectedRow.session.host}
                      {selectedRow.session.branch ? ` · ${selectedRow.session.branch}` : ""}
                      {selectedRow.session.runtimeMode === "interactive" ? " · tmux" : " · stream"}
                      {(selectedRow.session.queuedMessagesCount ?? 0) > 0
                        ? ` · ${selectedRow.session.queuedMessagesCount} queued`
                        : ""}
                      {verboseTranscript ? " · verbose" : ""}
                    </span>
                    {selectedRow.session.autoApprovePermissions ? (
                      <span fg={T.warn}> · auto-approve</span>
                    ) : null}
                    {previewCtxBadge ? (
                      <span fg={previewCtxBadge.color}> · {previewCtxBadge.text}</span>
                    ) : null}
                  </text>
                  <text fg={animatedStatusGlyph(selectedRow.session.status, spinnerFrame).color}>
                    {animatedStatusGlyph(selectedRow.session.status, spinnerFrame).glyph}{" "}
                    {selectedRow.session.status === "quota_limited" && selectedRow.session.statusDetail
                      ? selectedRow.session.statusDetail
                      : animatedStatusGlyph(selectedRow.session.status, spinnerFrame).label}
                    {previewScrollBadge ? (
                      <span fg={sessionViewFollowMode ? T.working : T.muted}>
                        {" "}
                        · {previewScrollBadge}
                      </span>
                    ) : null}
                  </text>
                </box>

                {/* Unified Protocol / Conversation Preview (never raw PTY) */}
                <ConversationViewport
                  lines={filteredActiveConvLines}
                  scrollOffset={previewClampedScroll}
                  maxVisibleLines={previewMaxLines}
                  followMode={sessionViewFollowMode}
                  searchHighlightOn={convSearchHighlightOn}
                  matchLineSet={convMatchLineSet}
                  activeMatchLine={convActiveMatchLine}
                  filterPattern={convFilterPattern}
                  emptyText="Session ready — press [→] or [Space] to message, or [Enter] for full view."
                />

                {/* `less` Search / Filter Prompt or Reader Status Bar (Preview) */}
                <ConversationLessBar
                  promptMode={convPromptMode}
                  promptText={convPromptText}
                  onPromptChange={updateConvPromptText}
                  promptFocused={convPromptInputFocused}
                  promptInputRef={convPromptInputRef}
                  countPrefix={convCountPrefix}
                  statusMessage={convStatusMessage}
                  filterPattern={convFilterPattern}
                  followMode={sessionViewFollowMode}
                  readerActive={previewReaderActive}
                  width={Math.max(24, columns - leftWidth - 4)}
                />

                {/* Pinned Live Plan Progress Strip */}
                <PinnedPlanStrip
                  plan={effectiveTranscript.plan}
                  verbose={verboseTranscript}
                  width={Math.max(24, columns - leftWidth - 4)}
                />

                {/* Structured Permission / Question Card OR Notification Auth Card OR Legacy Waiting-for-Input Bar */}
                {previewNotificationAuth ? (
                  <box
                    flexDirection="column"
                    backgroundColor={T.elevated}
                    border
                    borderColor={T.warn}
                    paddingLeft={1}
                    paddingRight={1}
                  >
                    <text fg={T.warn} wrapMode="none" height={1}>
                      <b>⚠ ALLOW USER NOTIFICATIONS — {previewNotificationAuth.agentLabel}</b>
                    </text>
                    <text fg={T.ink} wrapMode="none" height={1}>
                      {truncate(
                        `${previewNotificationAuth.title ? `${previewNotificationAuth.title}: ` : ""}${previewNotificationAuth.message}`,
                        Math.max(20, columns - leftWidth - 8),
                      )}
                    </text>
                    <text fg={T.dim} wrapMode="none" height={1}>
                      <span fg={T.working}>
                        [y] Allow for {previewNotificationAuth.agentName} (permanent)
                      </span>
                      {"  ·  "}
                      <span fg={T.danger}>[n] Deny</span>
                    </text>
                  </box>
                ) : previewInteraction ? (
                  <InteractionCard
                    interaction={previewInteraction}
                    width={Math.max(24, columns - leftWidth - 4)}
                  />
                ) : selectedRow.session.status === "waiting_for_input" ? (
                  <box
                    backgroundColor={T.elevated}
                    border
                    borderColor={T.warn}
                    paddingLeft={1}
                    paddingRight={1}
                  >
                    <text fg={T.warn}>
                      <b>⚠ WAITING FOR INPUT</b>
                      {selectedRow.session.statusDetail
                        ? ` · ${truncate(selectedRow.session.statusDetail, 46)}`
                        : ""}{" "}
                      — [1]/[y]/[a]/[n] · [Enter] full view · [Esc → t] tmux
                    </text>
                  </box>
                ) : null}

                {/* Inline `/` Slash Command & `@file` Autocomplete Popup */}
                {composerFocused && agentAutocompleteState ? (
                  <AgentAutocompletePopup
                    kind={agentAutocompleteState.kind}
                    candidates={agentAutocompleteState.candidates}
                    selectedIdx={agentAutocompleteState.selectedIdx}
                    width={Math.max(24, columns - leftWidth - 4)}
                  />
                ) : null}

                {/* Always-Open Inline Message / Queue Composer */}
                <box
                  flexDirection="column"
                  backgroundColor={composerFocused ? T.elevated : T.pane}
                  border
                  borderColor={composerFocused ? T.working : T.border}
                  paddingLeft={1}
                  paddingRight={1}
                >
                  <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
                    <text fg={composerFocused ? T.working : T.dim} wrapMode="none" height={1}>
                      <b>
                        {selectedRow.session.runtimeMode === "protocol" &&
                        (selectedRow.session.status === "working" ||
                          selectedRow.session.status === "waiting_for_input")
                          ? `Queue → ${selectedRow.session.name}`
                          : `Message → ${selectedRow.session.name}`}
                      </b>
                      {rightComposerDisplay.paragraphCount > 1 ? (
                        <span fg={T.dim}> [{rightComposerDisplay.paragraphCount} lines]</span>
                      ) : rightComposerDisplay.hiddenAbove > 0 ? (
                        <span fg={T.dim}> [↑{rightComposerDisplay.hiddenAbove}]</span>
                      ) : null}
                    </text>
                    <text fg={T.muted} wrapMode="none" height={1}>
                      {composerFocused
                        ? "/ cmd · @ file · ^G steer · ← list · Esc reader"
                        : previewReaderActive
                          ? "Reader · r reply · / ? & less · o full · ← list"
                          : "→ focus · Space type · Enter full view"}
                    </text>
                  </box>
                  <box
                    flexDirection="row"
                    height={Math.min(4, Math.max(1, rightComposerDisplay.lines.length))}
                  >
                    <text
                      fg={composerFocused ? T.working : T.muted}
                      wrapMode="none"
                      width={2}
                      height={1}
                    >
                      {rightComposerDisplay.hiddenAbove > 0 ? "↑ " : "▸ "}
                    </text>
                    <ComposerTextarea
                      value={composerText}
                      onChange={handleComposerChange}
                      focused={composerInputFocused}
                      height={Math.min(4, Math.max(1, rightComposerDisplay.lines.length))}
                      accentColor={T.working}
                      placeholder={
                        composerFocused
                          ? `Message ${selectedRow.session.name}…`
                          : previewReaderActive
                            ? "Press r/→ to type · j/k/d/u/Space/b/g/G/% · / search · & filter · ← list"
                            : `Message ${selectedRow.session.name}… (press → or Space to focus)`
                      }
                      textareaRef={composerTextareaRef}
                    />
                  </box>
                </box>
              </box>
            ) : (
              <box flexDirection="column" justifyContent="center" alignItems="center" flexGrow={1}>
                <text fg={T.dim}>Select an agent or team, or press [n] to start.</text>
              </box>
            )}
          </box>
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
          columns={columns}
          rows={rows}
          headerRows={headerRows}
        />
      ) : activeTab === "assistant" ? (
        <AssistantView
          assistant={snapshot.assistant}
          installedHarnesses={snapshot.harnesses.filter((h) => h.available)}
          setupSelectedIdx={assistantSetupIdx}
          lines={assistantViewLines}
          scrollOffset={assistantScrollOffset}
          followMode={assistantFollowMode}
          verbose={verboseTranscript}
          spinnerFrame={spinnerFrame}
          composerFocused={composerFocused}
          composerInputFocused={composerInputFocused}
          composerText={composerText}
          onComposerChange={handleComposerChange}
          composerTextareaRef={composerTextareaRef}
          pendingInteraction={effectiveAssistantTranscript.pendingInteraction ?? null}
          plan={effectiveAssistantTranscript.plan ?? null}
          contextUsage={effectiveAssistantTranscript.contextUsage ?? null}
          autocomplete={agentAutocompleteState}
          columns={columns}
          rows={rows}
          headerRows={headerRows}
        />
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
              <text fg={T.dim}>Loading plugin view {activeTab.title}...</text>
            )}
          </PluginFaultBoundary>
        </box>
      )}

      {/* Bottom Footer / Key Hints */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        backgroundColor={T.pane}
        paddingLeft={1}
        paddingRight={1}
        height={1}
      >
        {(() => {
          const rightFooterText = "Shift+← / Ctrl+\\ detach · Ctrl+] next waiting";
          const leftBudget = Math.max(20, columns - rightFooterText.length - 5);
          const specialBanner = confirmDelete
            ? {
                color: T.danger,
                text: `Delete ${confirmDelete.kind === "agent" ? "stopped agent" : "team"} "${confirmDelete.label}"? [y/Enter] confirm · [n/Esc] cancel`,
              }
            : handoffConfirm
              ? {
                  color: T.warn,
                  text: `"${handoffConfirm.label}" is working in stream mode: [w] attach after turn · [!] interrupt & open tmux · [Space] queue msg · [Esc] cancel`,
                }
              : pendingAttachAfterTurn
                ? {
                    color: T.warn,
                    text: `${brailleSpinner(spinnerFrame)} Waiting for "${pendingAttachAfterTurn.label}" turn to finish before opening tmux · [Esc] cancel wait`,
                  }
                : moveMode
                  ? {
                      color: T.warn,
                      text: `Move: ↑/↓ team or solo · ← standalone · → team · r restart:${
                        (moveMode.restartOverride ?? Boolean(moveMode.targetTeamId)) ? "on" : "off"
                      } · Enter confirm · Esc cancel`,
                    }
                  : notice
                    ? {
                        color:
                          notice.level === "error"
                            ? T.danger
                            : notice.level === "warn"
                              ? T.warn
                              : T.ink,
                        text: notice.text,
                      }
                    : activeTab === "assistant" && snapshot.assistant?.pendingCodeEditRequest
                      ? {
                          color: T.warn,
                          text: "⚠ Code-edit: [y] approve once · [a] session · [n] deny · Esc hotkeys",
                        }
                      : activeTab === "assistant" && snapshot.assistant?.pendingBugReportRequest
                        ? {
                            color: T.warn,
                            text: "⚠ Bug report: [y] submit to GitHub · [e] edit draft · [n] cancel · Esc",
                          }
                        : null;

          if (specialBanner) {
            return (
              <text fg={specialBanner.color} wrapMode="none" height={1}>
                {truncate(specialBanner.text, Math.max(24, columns - 4))}
              </text>
            );
          }

          const isTypingMode =
            activeTab === "agents" && focusedSession
              ? composerFocused
              : composerFocused && effectiveComposerMode !== "none";

          const typingPillBg =
            activeTab === "board" || (activeTab === "agents" && !focusedSession && selectedRow?.kind === "team")
              ? T.accent
              : activeTab === "assistant"
                ? T.warn
                : T.working;

          const pillLabel = isTypingMode
            ? "TYPING"
            : (activeTab === "agents" && (focusedSession || previewReaderActive)) ||
                (activeTab === "board" && boardFocus === "thread")
              ? "READER"
              : "HOTKEYS";
          const hintRest =
            activeTab === "assistant"
              ? isTypingMode
                ? "Enter send · ↑/↓ scroll · ^E editor · Esc hotkeys"
                : "Space type · g auth · N new · v verbose · t tmux · S settings · ? help · q quit"
              : activeTab === "board"
                ? isTypingMode
                  ? "↑/↓ nav · Tab/←/→ pane · @ tag · Enter send · ^E editor · Esc"
                  : boardFocus === "thread"
                    ? "j/k line · d/u half · / ? search · & filter · F follow · r reply · q back"
                    : "Tab/←/→ pane · ↑/↓ nav · Enter read · r reply · p post · R refresh · ? help"
                : focusedSession
                  ? isTypingMode
                    ? "Enter send/queue · ↑/↓ scroll · ^E editor · ← back · Esc reader"
                    : "j/k line · d/u half · / ? search · & filter · F follow · r reply · q back"
                  : isTypingMode
                    ? selectedRow?.kind === "team"
                      ? "↑/↓ select · @ tag · Enter post · ← list · ^E · Esc"
                      : "↑/↓ scroll · Enter send (empty → full) · ← list · ^E · Esc reader"
                    : previewReaderActive
                      ? "j/k line · d/u half · / ? search · & filter · F follow · r reply · o full · ← list"
                      : selectedRow?.kind === "team"
                        ? "→/Space post · Enter Board · + add · c mode · e context · x stop · d del"
                        : selectedRow?.kind === "agent" && selectedRow.session.status === "stopped"
                          ? "→ message · Enter full · t tmux · v verbose · d del · r resume · M move"
                          : "→ message · Enter full · t tmux · v verbose · n new · M move · x stop · d del";

          return (
            <text fg={T.muted} wrapMode="none" height={1}>
              <span fg={T.paper} bg={isTypingMode ? typingPillBg : T.ink}>
                <b> {pillLabel} </b>
              </span>
              {" · "}
              {truncate(hintRest, Math.max(12, leftBudget - pillLabel.length - 5))}
            </text>
          );
        })()}
        {!(confirmDelete || handoffConfirm || pendingAttachAfterTurn || moveMode || notice) ? (
          <text fg={T.muted} wrapMode="none" height={1}>
            Shift+← / Ctrl+\ detach · Ctrl+] next waiting
          </text>
        ) : null}
      </box>
    </box>
  );
}

function computeScrollWindow(total: number, selectedIdx: number, visibleCount: number): number {
  if (total <= visibleCount) return 0;
  const maxOffset = Math.max(0, total - visibleCount);
  // Keep selection comfortably inside the viewport
  if (selectedIdx < visibleCount - 1) return 0;
  return Math.min(maxOffset, selectedIdx - visibleCount + 1);
}
