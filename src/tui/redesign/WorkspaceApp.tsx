import { randomUUID } from "node:crypto";
import { CliRenderEvents, type InputRenderable, type OptimizedBuffer, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core";
import { useKeyboard, useRenderer } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  DaemonSnapshot,
  MentionSuggestionResult,
  PendingInteraction,
  PendingWorkCleanupRequest,
  PendingNotificationAuthRequest,
  PermissionDecision,
  SessionTranscriptSnapshot,
  Team,
} from "../../shared/protocol.js";
import type { AllTemplatesResult, TeamTemplate } from "../../shared/templates.js";
import {
  deriveArtifactCardActions,
  type ArtifactCardAction,
} from "../../shared/artifacts.js";
import {
  collectDisconnectedHosts,
  createEmptyWorkspaceState,
  groupConversationId,
  resolveConversationPointPersonDetails,
  resolveGroupMemberSessions,
  resolveHumanMessageRecipients,
  standaloneConversationId,
  teamConversationId,
  type PointPersonRankingConfig,
  type SavedPaneSlot,
  type WorkspaceState,
} from "../../shared/workspace.js";
import { normalizeChannel } from "../../daemon/board-router.js";
import {
  bucketMentionConfidence,
  categorizeToastMessage,
  isAnalyticsEnabled,
  recordAnalyticsEvent,
  type AnalyticsEventInput,
  type AnalyticsMentionHintEventType,
} from "../../shared/analytics.js";
import {
  computeEligibleMentionRosterKey,
  draftHasExplicitMention,
  isEligibleMentionMember,
  isMentionSuggestDraftEligible,
} from "../../shared/mention-suggest.js";
import { OPTIMISTIC_ID_PREFIX } from "../BoardView.js";
import {
  activityLogEventToAnalytics,
  createActivityLogTracker,
  newActivityLogClientId,
  type ActivityLogEvent,
} from "./activity-log.js";
import { findNextMatch, type SearchDirection } from "../less-pager.js";
import { loadTuiPrefs } from "../prefs.js";
import type { Hq2TuiBackend } from "../App.js";
import { CommandPalette, type CommandPaletteItem } from "../shell/CommandPalette.js";
import { ModalHost } from "../shell/ModalHost.js";
import { TeamSettingsModal } from "../modals/TeamSettingsModal.js";
import { TeleportModal, type TeleportModalTarget } from "../modals/TeleportModal.js";
import type { ActiveModal } from "../shell/types.js";
import { useApp, useTextPaste, useWindowSize } from "../session.js";
import { sanitizePastedText } from "../clipboard.js";
import {
  canMoveCursorDownInTextarea,
  canMoveCursorUpInTextarea,
} from "../TextInputBox.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { redactReviewUrlSecrets } from "../viewer/mac-viewer.js";
import { ToastStack, type Toast } from "../ui/Feedback.js";
import { KeyHints } from "../ui/KeyHints.js";
import { ModePill, type Tone } from "../ui/ModePill.js";
import { Backdrop, ModalOverlay } from "../ui/ModalOverlay.js";
import { ActivityPane } from "./ActivityPane.js";
import { AgentSessionPane, withDistinctIds } from "./AgentSessionPane.js";
import { ConversationPane, type StreamPostItem } from "./ConversationPane.js";
import { NewGroupModal, PointPersonRankingModal, RemoveGroupConfirm } from "./GroupModals.js";
import {
  buildNativeScrollLayout,
  buildReaderFooterHints,
  buildReaderHelpRows,
  captureShownThrough,
  captureTopPassage,
  collectMountedItemRects,
  matchReaderCommand,
  restoreTopPassage,
  measureViewportPosition,
  ReaderStatusBar,
  scrollboxContentOriginY,
  type NativeScrollLayout,
  type PaneFilterView,
  type ReaderPositionInfo,
} from "./less-reader.js";
import {
  afterSettledLayout,
  type WindowedHistoryBridge,
  nativeScrollbarOptions,
} from "./native-list.js";
import {
  anchorForRow,
  applyLessLineFilter,
  buildNativeDisplayIndex,
  captureViewportAnchor,
  createNativeSearchController,
  extractFilteredSourceRows,
  getNativeDisplayIndex,
  invalidateNativeDisplayIndex,
  matchRows,
  paintNativeSearchOverlay,
  resolveAnchor,
  resolveViewportAnchor,
  syncNativeSearchHighlights,
  type ActivePaneFilter,
  type HitAnchor,
  type ViewportAnchor,
} from "./native-search.js";
import {
  buildActivityItems,
  computeResponsiveLayout,
  findArtifactForMessage,
  busyDeliveryText,
  formatDaemonBuildMismatchBanner,
  isDaemonBuildMismatch,
  formatDeliveryStatusToast,
  formatHumanStatus,
  navTargetToConversationId,
  resolveArtifactCardForMessage,
  resolveComposerAudience,
  resolveDisplayAuthorName,
  resolveInitialNavTarget,
  sessionsWithAssistant,
  liveRequestList,
  canInterruptSession,
  isAgentMessage,
  messageAuthorName,
  threadDecisionAuthorProfile,
  threadStarterName,
  stripInlineMarkdown,
  type ActivityItem,
  type AssistantConsentRequest,
  type FocusRegion,
  type SidePanelState,
  type WorkspaceNavTarget,
} from "./model.js";
import type { PromptBoxHandle, PromptCompletionItem } from "./PromptBox.js";
import { HQ2_BUILD_ID } from "../../shared/build-info.js";
import { ConsentDialog } from "./ConsentDialog.js";
import { AssistantConsentDialog } from "./AssistantConsentDialog.js";
import { RequestReviewDialog, type FrozenPermissionRequest } from "./RequestReviewDialog.js";
import {
  AgentsDrawer,
  ArtifactsDrawer,
  extractArtifactPassageRef,
  PagesDrawer,
  replyArtifactCardId,
  THREAD_ARTIFACT_CARD_ID,
  ThreadDrawer,
  type PageListItemSummary,
  type ThreadGuestEntry,
} from "./SidePanels.js";
import type { ThreadBinding, ThreadPageResolution } from "../../pages/types.js";
import { Sidebar, sidebarItemMatchesTarget, type SidebarItem } from "./Sidebar.js";
import {
  agentStateWord,
  buildTeamPage,
  classifyPost,
  newCountForThread,
  formatAgo,
  isWrittenByMe,
  markThreadSeen,
  mergeThreadLists,
  rememberThreadForConversation,
  resolveLandingThread,
  seedReadMarks,
  mineReadThrough,
  mineReplyIds,
  boardMe,
  countRepliesForMe,
  type ReadState,
  type TeamPageItem,
  type TeamRequestRow,
} from "./nav-model.js";
import { createMemoryReadStateStore, type ReadStateStore } from "./read-state.js";
import { TeamPage } from "./TeamPage.js";
import { mergeAddedSession, mergeCreatedTeam } from "./setup-model.js";
import { resolveWorkspaceTypingIndicators } from "./TypingIndicatorBar.js";
import {
  extractCreatedMessage,
  filterUnmatchedOptimisticEntries,
  findServerEchoForEntry,
  isHumanBoardMessage,
  nextOptimisticId,
  normalizeAuthorHandle,
  normalizeVerifiedAuthorId,
  pruneConfirmedOptimisticPosts,
  pruneConfirmedOptimisticReplies,
  type OptimisticPostEntry,
  type OptimisticReplyEntry,
  type ServerMessageLite,
  type UnsettledDecisionRetry,
} from "./optimistic-send.js";

/**
 * Extended backend methods for the redesigned workspace (all optional so the TUI degrades
 * gracefully even if briefly connected to a legacy hq2d daemon during alternation).
 */
export const PAGE_OPEN_FAILURE_TOAST =
  "Could not open Living Page in viewer or browser. Run 'hq2 page url <id>' in your terminal.";

export function formatPageOpenErrorToast(err: unknown): string {
  return redactReviewUrlSecrets(err instanceof Error ? err.message : String(err));
}

export function shouldFallbackToPageRedeemUrl(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  if (code === "local_launch_unavailable" || code === "loopback_required") return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /unknown.*method|not found|local_launch_unavailable|loopback_required|local launch link.*unavailable|require a loopback-bound|only available from loopback/i.test(
    msg,
  );
}

export async function resolvePageOpenUrl(
  backend: Pick<WorkspaceRedesignBackend, "mintPageLaunchUrl" | "mintPageRedeemUrl">,
  pageId: string,
): Promise<{ url: string; pageId: string }> {
  if (backend.mintPageLaunchUrl) {
    try {
      return await backend.mintPageLaunchUrl({ pageId });
    } catch (launchErr) {
      if (backend.mintPageRedeemUrl && shouldFallbackToPageRedeemUrl(launchErr)) {
        return await backend.mintPageRedeemUrl({ pageId });
      }
      throw launchErr;
    }
  }
  return await backend.mintPageRedeemUrl!({ pageId });
}

export interface WorkspaceRedesignBackend extends Hq2TuiBackend {
  setLastConversation?(conversationId: string): Promise<void>;
  markActivityRead?(ids: string[]): Promise<void>;
  markDecisionSettled?(threadId: string): Promise<void>;
  setPointPerson?(conversationId: string, sessionId: string | null): Promise<void>;
  updatePointPersonRanking?(patch: Partial<PointPersonRankingConfig>): Promise<PointPersonRankingConfig>;
  removeThreadGuest?(threadId: string, profile: string): Promise<void>;
  sendLocalConversationPost?(params: {
    conversationId: string;
    text: string;
    threadId?: string;
    idempotencyKey?: string;
  }): Promise<{
    message: BoardMessage;
    deliveredSessionIds?: string[];
    steeredSessionIds?: string[];
    queuedSessionIds?: string[];
    rejectedSessionIds?: string[];
    held?: boolean;
    undeliveredReason?: string;
  }>;
  getLocalMessages?(conversationId: string): Promise<BoardMessage[]>;
  createGroup?(params: {
    name: string;
    memberSessionIds?: string[];
    memberTeamIds?: string[];
    includesAssistant?: boolean;
  }): Promise<{ id: string; name: string; boardChannel: string }>;
  removeGroup?(groupId: string): Promise<{ ok: true; removedId: string }>;
  openTeamPanes?(params: {
    conversationId: string;
    sessionIds?: string[];
    cols?: number;
    rows?: number;
  }): Promise<{ tmuxSession: string; panes: SavedPaneSlot[] }>;
  saveAndCloseTeamPanes?(params: {
    conversationId: string;
    tmuxSession: string;
    panes: SavedPaneSlot[];
  }): Promise<{ savedLayout?: string }>;
  attachTmuxSession?(tmuxSession: string): Promise<void>;
  openArtifactUrl?(
    ref: string,
    revision?: number,
    opts?: {
      view?: ArtifactCardAction["kind"];
      target?: string;
      quote?: string;
      occurrence?: number;
      noteId?: string;
      threadMessageId?: string;
    },
  ): Promise<{ url: string; ref: string; usedIde2?: boolean; reusedTab?: boolean }>;
  openIde2Workspace?(params: {
    repoPath: string;
    host?: string;
    sessionId?: string;
    diff?: boolean;
    base?: string;
    worktree?: string;
    noOpen?: boolean;
  }): Promise<{ ok: boolean; url?: string; error?: string }>;
  openProposedEdit?(params: {
    requestId: string;
    agentName: string;
    summary: string;
    filePath: string;
    oldText?: string;
    newText: string;
  }): Promise<{
    ok: boolean;
    url?: string;
    usedIde2?: boolean;
    reusedTab?: boolean;
    error?: string;
  }>;
  startLiveWalkthrough?(params: {
    sessionId: string;
    topic?: string;
    noOpen?: boolean;
  }): Promise<{ ok: boolean; url?: string; error?: string }>;
  openUrlInBrowser?(url: string): boolean;
  /** Living Pages RPCs (strictly lazy; optional for backwards compatibility with older daemons). */
  listPages?(params?: { workspaceId?: string; includeArchived?: boolean }): Promise<PageListItemSummary[]>;
  resolveThreadPage?(params: {
    threadId?: string;
    threadBinding: Omit<ThreadBinding, "workspaceId"> & { workspaceId?: string };
    materialize?: boolean;
  }): Promise<ThreadPageResolution>;
  createPrivatePage?(params: {
    workspaceId?: string;
    title: string;
  }): Promise<{ pageId: string; title: string }>;
  mintPageLaunchUrl?(params: {
    pageId: string;
    ttlMs?: number;
  }): Promise<{ url: string; pageId: string; title?: string }>;
  mintPageRedeemUrl?(params: {
    pageId: string;
    ttlMs?: number;
  }): Promise<{ url: string; pageId: string }>;
  /** Short notices from the URL opener (e.g. the hq2 viewer is still building); shown as toasts. */
  onOpenerNotice?(listener: (text: string) => void): () => void;
  openLegacySetupModal?(kind: "new-team" | "new-agent" | "board-setup" | "settings" | "help"): void;
}

const EMPTY_TYPING_NAMES: readonly string[] = [];
const ASSISTANT_TYPING_NAMES: readonly string[] = ["hq2"];
const MENTION_SUGGEST_DEBOUNCE_MS = 400;

interface ActiveMentionHint extends MentionSuggestionResult {
  draftKey: string;
  draftRev: number;
  requestSeq: number;
  /** Set once `PromptBox` actually paints this hint on screen (guards `mention_hint_shown` and send-time telemetry). */
  shownRecorded?: boolean;
}

interface LastShownMentionHint {
  draftKey: string;
  targetKind: "all" | "peer";
  confidence: number;
  latencyMs: number;
  outcomeRecorded: boolean;
}

interface MentionSlotState {
  draftKey: string;
  draftRev: number;
  requestSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  dismissedRev: number | null;
  visibleHint: ActiveMentionHint | null;
  lastShown: LastShownMentionHint | null;
}

interface MentionSuggestContext {
  teamId: string;
  conversationId: string;
  threadId?: string;
  eligibleRosterKey: string;
}

function createEmptyMentionSlot(): MentionSlotState {
  return {
    draftKey: "",
    draftRev: 0,
    requestSeq: 0,
    timer: null,
    dismissedRev: null,
    visibleHint: null,
    lastShown: null,
  };
}
export interface PendingSessionSend {
  id: string;
  sessionId: string;
  text: string;
  baselineUserIds: ReadonlySet<string>;
  sentAt: number;
}

/**
 * Identity of a transcript user message for matching a send to its echo. Older daemons reused ids such as `u-241`
 * after a restart, so the id alone can name an earlier message; its time and text tell the copies apart
 * (imported transcripts may lack a timestamp).
 */
export function userItemKey(item: { id: string; timestamp?: string; text?: string }): string {
  return `${item.id}@${item.timestamp ?? ""}@${item.text ?? ""}`;
}

/** How long a message may show "sending…" without the daemon queuing or running it (e.g. typed into a tmux pane). */
export const SESSION_SEND_TIMEOUT_MS = 30_000;

/**
 * Where each of the human's direct messages is, oldest first: "ran" (a new user message in the transcript),
 * "queued" (a copy waits in the agent's queue) or "sending" (neither yet). Each transcript message and queued copy
 * is claimed once, so the same text sent twice stays two messages.
 */
export function classifySessionSends(
  sends: readonly PendingSessionSend[],
  tr: SessionTranscriptSnapshot | null | undefined,
): Map<string, "ran" | "queued" | "sending"> {
  const out = new Map<string, "ran" | "queued" | "sending">();
  const claimed = new Set<string>();
  const queuedLeft = new Map<string, number>();
  for (const q of tr?.queuedMessages ?? []) queuedLeft.set(q.trim(), (queuedLeft.get(q.trim()) ?? 0) + 1);
  for (const send of sends) {
    const ran = tr?.items.find(
      (i) =>
        i.kind === "user" &&
        !send.baselineUserIds.has(userItemKey(i)) &&
        !claimed.has(userItemKey(i)) &&
        i.text.trim() === send.text,
    );
    if (ran) {
      claimed.add(userItemKey(ran));
      out.set(send.id, "ran");
      continue;
    }
    const left = queuedLeft.get(send.text) ?? 0;
    if (left > 0) {
      queuedLeft.set(send.text, left - 1);
      out.set(send.id, "queued");
      continue;
    }
    out.set(send.id, "sending");
  }
  return out;
}

/**
 * The agent's transcript plus the human's own direct messages that have not run yet: "sending…" until the daemon
 * queues them, then "waits until fable is done". Other queued input (Board wakeups, peer messages) is not shown
 * here: it is not the human's. Without this, a message to a busy agent looked lost until its current task ended.
 */
export function withWaitingMessages(
  tr: SessionTranscriptSnapshot | null,
  agentName: string,
  pending: readonly PendingSessionSend[],
): SessionTranscriptSnapshot | null {
  if (pending.length === 0) return tr;
  const states = classifySessionSends(pending, tr);
  const waiting = pending.filter((p) => states.get(p.id) !== "ran");
  if (waiting.length === 0) return tr;
  const base: SessionTranscriptSnapshot = tr ?? ({ items: [], queuedMessages: [] } as unknown as SessionTranscriptSnapshot);
  return {
    ...base,
    items: [
      ...base.items,
      ...waiting.map((p) => ({
        id: `pending:${p.id}`,
        kind: "user" as const,
        text: p.text,
        queued: true,
        note: states.get(p.id) === "queued" ? `waits until ${agentName} is done` : "sending…",
      })),
    ],
  };
}

/** `send` with every user message now in `tr` counted as already there before it was sent. */
function withTranscriptBaseline(send: PendingSessionSend, tr: SessionTranscriptSnapshot | undefined): PendingSessionSend {
  const keys = new Set(send.baselineUserIds);
  for (const item of tr?.items ?? []) if (item.kind === "user") keys.add(userItemKey(item));
  return { ...send, baselineUserIds: keys };
}

/** Key for optimistic messages in the assistant chat (it has no Board conversation id). */
const ASSISTANT_CONV_ID = "assistant";
/** The assistant transcript's own user messages, in the shape the optimistic matcher expects. */
function assistantServerLite(tr: SessionTranscriptSnapshot | undefined): ServerMessageLite[] {
  return (tr?.items ?? [])
    .filter((i) => i.kind === "user")
    .map((i) => ({ id: `asst-u:${userItemKey(i)}`, text: (i as { text: string }).text, isHuman: true }));
}
/** A deferred read-mark save is retried this long after, at most this many times in a row. */
const READ_SAVE_RETRY_MS = 1_000;
const READ_SAVE_MAX_RETRIES = 5;

export interface WorkspaceAppProps {
  initialSnapshot: DaemonSnapshot;
  backend: WorkspaceRedesignBackend;
  cwd?: string;
  /** Optional override for client build ID (defaults to `HQ2_BUILD_ID`; useful in tests). */
  clientBuildId?: string;
  /** Where read marks are kept. Defaults to memory only; the CLI passes the file-backed store. */
  readStateStore?: ReadStateStore;
}

const SLASH_COMMANDS: PromptCompletionItem[] = [
  { id: "cmd-new", label: "/new", detail: "Create a new team or standalone agent", insertText: "/new" },
  { id: "cmd-team", label: "/team", detail: "Create a new team", insertText: "/team" },
  { id: "cmd-agent", label: "/agent", detail: "Create a new standalone agent", insertText: "/agent" },
  { id: "cmd-board", label: "/board", detail: "Connect or configure Vercel Board", insertText: "/board" },
  { id: "cmd-agents", label: "/agents", detail: "Open team agents / participants list", insertText: "/agents" },
  { id: "cmd-panes", label: "/panes", detail: "Open team split panes (side by side)", insertText: "/panes" },
  { id: "cmd-watch", label: "/watch", detail: "Open live Watching view for standalone agent", insertText: "/watch" },
  { id: "cmd-control", label: "/control", detail: "Take control of focused agent CLI", insertText: "/control" },
  { id: "cmd-interrupt", label: "/interrupt", detail: "Interrupt the agent’s turn or cancel a waiting Antigravity request", insertText: "/interrupt" },
  { id: "cmd-review", label: "/review", detail: "Review waiting permission or question", insertText: "/review" },
  { id: "cmd-activity", label: "/activity", detail: "Jump to Activity notifications", insertText: "/activity" },
  { id: "cmd-artifacts", label: "/artifacts", detail: "Open conversation artifacts list", insertText: "/artifacts" },
  { id: "cmd-pages", label: "/pages", detail: "Open Living Pages list", insertText: "/pages" },
  { id: "cmd-page", label: "/page", detail: "Open thread Page tab or `/page new <title>`", insertText: "/page " },
  { id: "cmd-walkthrough", label: "/walkthrough", detail: "Start live interactive walkthrough in browser", insertText: "/walkthrough " },
  { id: "cmd-queue", label: "/queue", detail: "Queue a message for after the agent's current run", insertText: "/queue " },
  { id: "cmd-group", label: "/group", detail: "Create a new group conversation", insertText: "/group" },
  { id: "cmd-ranking", label: "/ranking", detail: "Configure point person model ranking", insertText: "/ranking" },
  { id: "cmd-team-settings", label: "/team-settings", detail: "Team subagents & helper settings", insertText: "/team-settings" },
  { id: "cmd-teleport", label: "/teleport", detail: "Move agent or team to another host", insertText: "/teleport " },
  { id: "cmd-help", label: "/help", detail: "Show keyboard & slash shortcuts", insertText: "/help" },
  { id: "cmd-quit", label: "/quit", detail: "Close TUI (agents keep running)", insertText: "/quit" },
];

/** Commands `runSlashCommand` handles that the completion menu doesn't list (aliases and extras). */
const UNLISTED_SLASH_COMMANDS = ["/settings", "/participants", "/take-control", "/new-group"] as const;

/** Every slash command name the composers run. Kept in step with `runSlashCommand` by a test. */
export const SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...SLASH_COMMANDS.map((c) => c.label),
  ...UNLISTED_SLASH_COMMANDS,
]);

/**
 * One rule for both composers:
 * - "command": the first word is a command hq2 runs; never post it.
 * - "unknown": a single command-shaped word (e.g. `/artifact`): warn, don't post a typo.
 * - "text": anything else, e.g. a path like `/tmp/build.log` or `/etc is…`: post it as a message.
 */
export function classifySlashInput(text: string): "command" | "unknown" | "text" {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return "text";
  const first = trimmed.split(/\s+/)[0]!.toLowerCase();
  if (SLASH_COMMAND_NAMES.has(first)) return "command";
  if (/^\/[a-z][a-z-]*$/.test(trimmed.toLowerCase())) return "unknown";
  return "text";
}

type ActiveDialog =
  | null
  | { kind: "review"; request: FrozenPermissionRequest }
  | { kind: "notification-auth"; request: PendingNotificationAuthRequest }
  | AssistantConsentRequest
  | { kind: "work-cleanup"; request: PendingWorkCleanupRequest }
  | { kind: "team-settings"; team: Team }
  | { kind: "teleport"; target: TeleportModalTarget; initialHost?: string }
  | { kind: "new-group" }
  | { kind: "remove-group"; groupId: string; groupName: string }
  | { kind: "ranking" }
  | { kind: "help" }
  | { kind: "take-control-guard"; session: AgentSession };

/**
 * Redesigned hq2 TUI shell implementing docs/redesign-spec.md (revision 6):
 * - Familiar Slack/Discord Tier 1 conversation + Activity + Threads + Groups + Point person.
 * - Zero plain-letter navigation shortcuts; always-visible destination-labeled composer.
 * - `Ctrl+K` Quick Switcher (intercepted before `<textarea>`), `PgUp`/`PgDn`, `Esc` one step back, `Tab` completes only.
 * - Threads first: a team's page lists its threads (`TeamPage`), a thread fills the right side, and the list on the
 *   left carries every team's agents (`nav-model.ts` holds the rules).
 * - Tier 2 `Watching` + native CLI `Take control` + tmux `Panes`.
 * - Artifacts open in the local browser viewer (served by `hq2d`).
 */
const EMPTY_TEAM_ITEMS: TeamPageItem[] = [];

/** Default TeamPage selection: the latest-started thread (at the bottom), falling back to index 0 when there are no threads. */
function defaultTeamItemIndex(items: readonly TeamPageItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.kind === "thread") return i;
  }
  return 0;
}

function threadsSignature(list: readonly BoardThreadSummary[]): string {
  if (list.length === 0) return "";
  return list
    .map(
      (t) =>
        `${t.id}|${t.updatedAt}|${t.replyCount}|${t.rootText?.length ?? 0}|${t.labels?.status ?? ""}|${t.labels?.artifact ?? ""}`,
    )
    .join("\n");
}

function transcriptSignature(tr: SessionTranscriptSnapshot | undefined): string {
  if (!tr) return "";
  const last = tr.items[tr.items.length - 1];
  // The timestamp too: a full window whose new last item repeats the previous id and text is still new.
  const lastSig = last
    ? `${last.id}|${last.kind}|${"text" in last && typeof last.text === "string" ? `${last.text.length}:${last.text.slice(-24)}` : 0}|${"active" in last ? String(last.active) : ""}|${"timestamp" in last ? (last.timestamp ?? "") : ""}`
    : "";
  return `${tr.items.length}|${lastSig}|${tr.queuedMessages.length}|${tr.pendingInteraction?.id ?? ""}`;
}

function boardThreadSignature(th: BoardThread | undefined): string {
  if (!th) return "";
  const last = th.replies[th.replies.length - 1];
  return `${th.root.id}|${th.root.text.length}|${th.replies.length}|${last?.id ?? ""}|${last?.text.length ?? 0}`;
}

export function WorkspaceApp({
  initialSnapshot,
  backend,
  cwd = process.cwd(),
  clientBuildId = HQ2_BUILD_ID,
  readStateStore,
}: WorkspaceAppProps) {
  const { columns, rows } = useWindowSize();
  const app = useApp();

  const [snapshot, setSnapshot] = useState<DaemonSnapshot>(initialSnapshot);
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
  const trackAnalytics = useCallback((input: Omit<AnalyticsEventInput, "src" | "ui">) => {
    recordAnalyticsEvent(
      { ...input, src: "tui", ui: "redesign" },
      { configEnabled: analyticsEnabledRef.current },
    );
  }, []);

  // Activity log: which Activity rows appear, what clears them and how long they stay (`activity.item`).
  const activityLogRef = useRef<{ tracker: ReturnType<typeof createActivityLogTracker>; clientId: string } | null>(null);
  if (!activityLogRef.current) {
    activityLogRef.current = {
      tracker: createActivityLogTracker({ openedAtMs: Date.now() }),
      clientId: newActivityLogClientId(),
    };
  }
  /** This TUI answered or read something; rows with these clear keys that leave soon after count as cleared by you. */
  const noteActivityClearedByYou = useCallback((...keys: string[]) => {
    activityLogRef.current?.tracker.markClearedByYou(keys, Date.now());
  }, []);

  // UI session lifecycle: start timers strictly while opted in (never include disabled intervals)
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
  }, [trackAnalytics]);

  const workspace: WorkspaceState = snapshot.workspace ?? createEmptyWorkspaceState();
  const artifacts = snapshot.artifacts ?? [];

  // `globalThreads` is the board-wide listing (newest posts of the whole board, capped). `channelThreads` holds one
  // listing per team/group channel, so a busy channel cannot push another team's threads out of sight.
  const [globalThreads, setThreads] = useState<BoardThreadSummary[]>([]);
  const [channelThreads, setChannelThreads] = useState<Record<string, BoardThreadSummary[]>>({});
  const threads = useMemo(
    () => mergeThreadLists(globalThreads, channelThreads),
    [globalThreads, channelThreads],
  );

  // What the human has seen (client-local) and where they were in each conversation.
  const readStore = useMemo(() => readStateStore ?? createMemoryReadStateStore(), [readStateStore]);
  const [readState, setReadState] = useState<ReadState>(() => readStore.load());
  const readStateRef = useRef(readState);
  const readSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readSaveRetriesRef = useRef(0);
  /** Saves now; a deferred save (another screen holds the lock, or the file cannot be written) is retried about a
   * second later, at most a few times in a row so an unwritable directory does not spin. */
  const flushReadState = useCallback(() => {
    readSaveTimerRef.current = null;
    if (readStore.save(readStateRef.current)) {
      readSaveRetriesRef.current = 0;
      return;
    }
    if (readSaveRetriesRef.current >= READ_SAVE_MAX_RETRIES) return;
    readSaveRetriesRef.current += 1;
    readSaveTimerRef.current = setTimeout(() => flushReadState(), READ_SAVE_RETRY_MS);
  }, [readStore]);
  const updateReadState = useCallback(
    (fn: (prev: ReadState) => ReadState) => {
      const next = fn(readStateRef.current);
      if (next === readStateRef.current) return;
      readStateRef.current = next;
      setReadState(next);
      if (readSaveTimerRef.current) clearTimeout(readSaveTimerRef.current);
      readSaveRetriesRef.current = 0;
      readSaveTimerRef.current = setTimeout(flushReadState, 300);
    },
    [flushReadState],
  );
  useEffect(
    () => () => {
      if (readSaveTimerRef.current) {
        clearTimeout(readSaveTimerRef.current);
        flushReadState();
      }
    },
    [flushReadState],
  );
  // Threads that have not changed since tracking began are recorded as seen, so later counts are exact.
  useEffect(() => {
    if (threads.length > 0) updateReadState((prev) => seedReadMarks(prev, threads));
  }, [threads, updateReadState]);
  // (Posts addressed to the human by handle are threads whatever the seed decides; they are counted from their
  // first reply once opened.)
  /** Lit row on each team page, by id so it holds while posts arrive. */
  const [teamSelByConv, setTeamSelByConv] = useState<Record<string, string>>({});
  /** Conversations where the human moved or opened the lit row themselves (the default position is not a choice). */
  const teamSelChosenRef = useRef<Record<string, boolean>>({});
  const [foldExpandedByConv, setFoldExpandedByConv] = useState<Record<string, boolean>>({});
  /** Reply count the human had seen when the open thread was opened: where "new since you left" is drawn. */
  // `total` is the number of replies the thread held when it finished loading: the line counts what was new at
  // that moment, never what arrives (or what the human writes) while the thread is open.
  const [threadOpenMark, setThreadOpenMark] = useState<{
    threadId: string;
    seen: number | null;
    total?: number;
    /** Where the human was reading when they left while scrolled up. */
    passage?: { id: string; offset: number } | null;
  } | null>(null);
  const [threadCache, setThreadCache] = useState<Record<string, BoardThread>>({});
  const [threadLoadErrors, setThreadLoadErrors] = useState<Record<string, string>>({});
  // Living Pages TUI state (strictly lazy — never auto-materializes on view)
  const [threadTab, setThreadTab] = useState<"chat" | "page">("chat");
  const [threadPageState, setThreadPageState] = useState<{
    threadId: string;
    loading: boolean;
    error: string | null;
    resolution: ThreadPageResolution | null;
  } | null>(null);
  const [pagesList, setPagesList] = useState<PageListItemSummary[]>([]);
  const [pagesLoading, setPagesLoading] = useState(false);
  const [pagesError, setPagesError] = useState<string | null>(null);
  const [optimisticPosts, setOptimisticPosts] = useState<OptimisticPostEntry[]>([]);
  const [optimisticReplies, setOptimisticReplies] = useState<Record<string, OptimisticReplyEntry[]>>({});
  const knownReceiptIdsRef = useRef<Set<string>>(new Set());
  const verifiedBoardAuthor = useMemo(() => {
    if (
      snapshot.boardAuth?.state === "unauthenticated" ||
      snapshot.boardAuth?.state === "missing_cli"
    ) {
      return null;
    }
    // Hosted receipt confirmation uses ONLY the exact authenticated Vercel account ID
    // (`vercelUserId`), never falling back to mutable usernames (astra 946, 951, 953).
    const userId = normalizeVerifiedAuthorId(snapshot.boardAuth?.vercelUserId);
    return userId ? { userId } : null;
  }, [snapshot.boardAuth?.state, snapshot.boardAuth?.vercelUserId]);
  const [unsettledDecisionRetries, setUnsettledDecisionRetries] = useState<Record<string, UnsettledDecisionRetry>>({});
  const [localSettledDecisions, setLocalSettledDecisions] = useState<Set<string>>(() => new Set());
  const [localMessagesByConv, setLocalMessagesByConv] = useState<Record<string, BoardMessage[]>>({});
  const [boardActivityTick, setBoardActivityTick] = useState(0);
  /** Direct messages to an agent that its transcript does not show yet (neither run nor waiting in its queue). */
  const [pendingSessionSends, setPendingSessionSends] = useState<PendingSessionSend[]>([]);
  const assistantSessionRef = useRef<AgentSession | undefined>(snapshot.assistant?.session);
  assistantSessionRef.current = snapshot.assistant?.session;
  const [transcripts, setTranscripts] = useState<Map<string, SessionTranscriptSnapshot>>(
    () => new Map(),
  );
  const [boardDisconnected, setBoardDisconnected] = useState(false);
  const [templates, setTemplates] = useState<TeamTemplate[]>([]);
  const [allTemplates, setAllTemplates] = useState<AllTemplatesResult>({ team: [], system: [] });
  const [legacyModal, setLegacyModal] = useState<ActiveModal>(null);
  const [appearanceTick, setAppearanceTick] = useState(0);
  const reducedMotion = useMemo(() => loadTuiPrefs().reducedMotion, [appearanceTick]);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState<string | undefined>(undefined);
  const lastPostCountRef = useRef<number>(0);

  // Navigation & panel state — always start in the message box (`"composer"`) so typing,
  // bracketed paste, and multi-code-unit Unicode/emoji all work natively from launch (reviews 654, 655).
  // Esc drops cleanly into READER mode (less-style scroll + spatial ←/→ arrows) without discarding drafts.
  const [target, setTarget] = useState<WorkspaceNavTarget>(() =>
    resolveInitialNavTarget(initialSnapshot, initialSnapshot.workspace ?? createEmptyWorkspaceState(), 0),
  );
  const [sidePanel, setSidePanel] = useState<SidePanelState>(null);
  const [sidebarRevealed, setSidebarRevealed] = useState(false);
  const [collapsedTeamHelpers, setCollapsedTeamHelpers] = useState<Record<string, boolean>>({});
  const [helperNarrowPane, setHelperNarrowPane] = useState<"thread" | "session">("thread");
  const toggleTeamHelpers = useCallback((teamId: string) => {
    setCollapsedTeamHelpers((prev) => ({ ...prev, [teamId]: !prev[teamId] }));
  }, []);
  const [focusRegion, setFocusRegionState] = useState<FocusRegion>("composer");
  // The key handler reads the region from this ref, written at the moment of the switch. React state arrives one
  // render later, and keys typed in the same burst (r, then text) were being read against the old region.
  const focusRegionRef = useRef<FocusRegion>("composer");
  const overlayOpenRef = useRef(false);
  /** Text typed for a message box that is not on screen yet (a thread that is still opening). */
  const pendingTypedRef = useRef<{
    region: "composer" | "panel-composer";
    text: string;
    /** Enter arrived in the same burst: send once the text is in the box and the thread has loaded. */
    submit?: boolean;
  } | null>(null);
  const setFocusRegion = useCallback((next: FocusRegion) => {
    focusRegionRef.current = next;
    setFocusRegionState(next);
    if (pendingTypedRef.current && pendingTypedRef.current.region !== next) pendingTypedRef.current = null;
    if (overlayOpenRef.current) return;
    // Move the keyboard now, not after the next render, so the very next key lands where the screen says.
    const main = mainComposerRef.current;
    const panel = panelComposerRef.current;
    const usable = (node: TextareaRenderable | null): node is TextareaRenderable =>
      Boolean(node && !node.isDestroyed);
    if (next === "composer") {
      if (usable(panel) && panel.focused) panel.blur();
      if (usable(main)) main.focus();
    } else if (next === "panel-composer") {
      if (usable(main) && main.focused) main.blur();
      if (usable(panel)) panel.focus();
    } else {
      if (usable(main) && main.focused) main.blur();
      if (usable(panel) && panel.focused) panel.blur();
    }
  }, []);
  const [sidebarIdx, setSidebarIdx] = useState(0);
  const [postIdx, setPostIdx] = useState(0);
  const [selectedPendingKey, setSelectedPendingKey] = useState<{
    convId: string;
    postId: string;
  } | null>(null);
  const [cardActionIdx, setCardActionIdx] = useState(0);
  const [welcomeActionIdx, setWelcomeActionIdx] = useState(0);
  const [activityIdx, setActivityIdx] = useState(0);
  const [panelIdx, setPanelIdx] = useState(0);
  const [agentActionIdx, setAgentActionIdx] = useState(0);
  const [threadPassageIdx, setThreadPassageIdx] = useState(0);
  const [threadGuestsExpanded, setThreadGuestsExpanded] = useState(false);
  /** In the thread's guest strip: the lit guest, and the guest whose removal waits for a second `x`. */
  const [threadGuestIdx, setThreadGuestIdx] = useState(0);
  const [pendingGuestRemoval, setPendingGuestRemoval] = useState<string | null>(null);

  // Full `less` READER state (Commit (a): counts, explicit F follow, o zoom, status & position indicator)
  const [readerCountPrefix, setReaderCountPrefix] = useState("");
  const readerCountPrefixRef = useRef("");
  const updateReaderCountPrefix = useCallback((next: string) => {
    readerCountPrefixRef.current = next;
    setReaderCountPrefix(next);
  }, []);
  const [streamFollowMode, setStreamFollowMode] = useState(false);
  const [threadFollowMode, setThreadFollowMode] = useState(false);
  // "Only mine" in the open thread; `top` is the reply that was at the top of the view at the last switch;
  // `byFilter` when the line filter switched it off.
  const [threadMine, setThreadMine] = useState<{
    on: boolean;
    switched: { top: { id: string; offset: number } | null } | null;
    byFilter?: boolean;
  }>({ on: false, switched: null });
  const [readerStatusMsg, setReaderStatusMsg] = useState<string | null>(null);
  const [readerZoom, setReaderZoom] = useState<"main" | "panel" | null>(null);
  const [readerLayoutRev, setReaderLayoutRev] = useState(0);

  // Commit (b): Native whole-history search & highlighting controllers (zero re-renders during typing!)
  const renderer = useRenderer();
  const streamSearchCtrl = useMemo(() => createNativeSearchController(), []);
  const threadSearchCtrl = useMemo(() => createNativeSearchController(), []);
  const streamSearchRef = useRef<{
    query: string | null;
    direction: SearchDirection;
    highlightOn: boolean;
    activeRow: number | null;
    activeAnchor: HitAnchor | null;
  }>({ query: null, direction: "forward", highlightOn: true, activeRow: null, activeAnchor: null });
  const threadSearchRef = useRef<{
    query: string | null;
    direction: SearchDirection;
    highlightOn: boolean;
    activeRow: number | null;
    activeAnchor: HitAnchor | null;
  }>({ query: null, direction: "forward", highlightOn: true, activeRow: null, activeAnchor: null });

  // Commit (c): Native `&pat` line filter state (single rendered-text basis; null = 100% native <markdown>)
  const [streamFilter, setStreamFilter] = useState<ActivePaneFilter | null>(null);
  const [threadFilter, setThreadFilter] = useState<ActivePaneFilter | null>(null);
  const streamFilterRef = useRef<ActivePaneFilter | null>(null);
  streamFilterRef.current = streamFilter;
  const threadFilterRef = useRef<ActivePaneFilter | null>(null);
  threadFilterRef.current = threadFilter;
  const [streamFilterRebuild, setStreamFilterRebuild] = useState<{
    pattern: string;
    targetSig: string;
    scrollRow: number;
  } | null>(null);
  const [threadFilterRebuild, setThreadFilterRebuild] = useState<{
    pattern: string;
    targetSig: string;
    scrollRow: number;
  } | null>(null);
  const streamFilterRebuildRef = useRef(streamFilterRebuild);
  streamFilterRebuildRef.current = streamFilterRebuild;
  const threadFilterRebuildRef = useRef(threadFilterRebuild);
  threadFilterRebuildRef.current = threadFilterRebuild;

  const streamFilterView = useMemo<PaneFilterView | null>(
    () => (streamFilter && !streamFilterRebuild ? { pattern: streamFilter.pattern, rows: streamFilter.matchedRows } : null),
    [streamFilter, streamFilterRebuild],
  );
  const threadFilterView = useMemo<PaneFilterView | null>(
    () => (threadFilter && !threadFilterRebuild ? { pattern: threadFilter.pattern, rows: threadFilter.matchedRows } : null),
    [threadFilter, threadFilterRebuild],
  );
  // Keep previous filtered rows painted in an opaque viewport overlay during 1-frame live-update/resize
  // rebuilds so excluded messages never flash on screen (astra 806).
  const streamRebuildingFilterView = useMemo<PaneFilterView | null>(
    () =>
      streamFilter && streamFilterRebuild
        ? { pattern: streamFilter.pattern, rows: streamFilter.matchedRows, scrollRow: streamFilterRebuild.scrollRow }
        : null,
    [streamFilter, streamFilterRebuild],
  );
  const threadRebuildingFilterView = useMemo<PaneFilterView | null>(
    () =>
      threadFilter && threadFilterRebuild
        ? { pattern: threadFilter.pattern, rows: threadFilter.matchedRows, scrollRow: threadFilterRebuild.scrollRow }
        : null,
    [threadFilter, threadFilterRebuild],
  );
  const [readerPrompt, setReaderPrompt] = useState<{
    pane: "stream" | "thread";
    mode: "search-fwd" | "search-bwd" | "filter";
    text: string;
    syncKey: number;
  } | null>(null);
  const readerPromptRef = useRef(readerPrompt);
  const readerPromptSyncKeyRef = useRef(0);
  const readerPromptInputRef = useRef<InputRenderable | null>(null);

  const openReaderPrompt = useCallback(
    (pane: "stream" | "thread", mode: "search-fwd" | "search-bwd" | "filter") => {
      const next = { pane, mode, text: "", syncKey: ++readerPromptSyncKeyRef.current };
      // Update ref synchronously so keys typed in the SAME burst right after `/` / `?` / `&` never leak to READER commands (fable 792)
      readerPromptRef.current = next;
      setReaderPrompt(next);
    },
    [],
  );

  const closeReaderPrompt = useCallback(() => {
    readerPromptRef.current = null;
    setReaderPrompt(null);
  }, []);

  // Capture bracketed paste that arrives in the same burst right after `/` before `<SingleLineInput>` finishes mounting
  useTextPaste((raw) => {
    const active = readerPromptRef.current;
    if (!active || readerPromptInputRef.current?.focused) return;
    const clean = sanitizePastedText(raw, { singleLine: true });
    if (!clean) return;
    const next = {
      ...active,
      text: `${active.text}${clean}`,
      syncKey: ++readerPromptSyncKeyRef.current,
    };
    readerPromptRef.current = next;
    setReaderPrompt(next);
  });

  useEffect(() => {
    const paint = (buf: OptimizedBuffer) => {
      paintNativeSearchOverlay(buf, [streamSearchCtrl, threadSearchCtrl]);
    };
    renderer.addPostProcessFn(paint);
    return () => {
      renderer.removePostProcessFn(paint);
    };
  }, [renderer, streamSearchCtrl, threadSearchCtrl]);

  // Per-destination lossless drafts (ref-backed so typing NEVER re-renders WorkspaceApp or panes!)
  const draftsRef = useRef<Record<string, string>>({});
  const inFlightSendKeysRef = useRef<Set<string>>(new Set());
  const [sendingKeys, setSendingKeys] = useState<Set<string>>(() => new Set());
  const [answeringRequest, setAnsweringRequest] = useState<{
    threadId: string;
    label: string;
    postedAlready?: boolean;
  } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [dialog, setDialog] = useState<ActiveDialog>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [guardIdx, setGuardIdx] = useState(0);

  // Analytics tracking refs for views, dialogs, palette, requests, and repeated no-op keys
  const analyticsView = sidePanel ? `${target.kind}:${sidePanel.kind}` : target.kind;
  const analyticsViewRef = useRef<string>(analyticsView);
  analyticsViewRef.current = analyticsView;
  useEffect(() => {
    viewEnteredAtRef.current = effectiveAnalyticsEnabledRef.current ? Date.now() : null;
    const viewName = analyticsView;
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
  }, [analyticsView, trackAnalytics]);

  const paletteOpenedAtRef = useRef<number | null>(null);
  useEffect(() => {
    paletteOpenedAtRef.current = paletteOpen && effectiveAnalyticsEnabledRef.current ? Date.now() : null;
  }, [paletteOpen]);

  const dialogOpenedAtRef = useRef<number | null>(null);
  const dialogActedRef = useRef<boolean>(false);
  useEffect(() => {
    if (dialog) {
      dialogOpenedAtRef.current = effectiveAnalyticsEnabledRef.current ? Date.now() : null;
      dialogActedRef.current = false;
    } else {
      dialogOpenedAtRef.current = null;
    }
  }, [dialog?.kind]);

  // Reset / clear dwell and dialog timers on live opt-in or opt-out transitions
  useEffect(() => {
    const prev = prevAnalyticsEnabledRef.current;
    if (prev === effectiveAnalyticsEnabled) return;
    prevAnalyticsEnabledRef.current = effectiveAnalyticsEnabled;
    if (!prev && effectiveAnalyticsEnabled) {
      const now = Date.now();
      sessionStartedAtRef.current = now;
      viewEnteredAtRef.current = now;
      if (paletteOpen) paletteOpenedAtRef.current = now;
      if (dialog) dialogOpenedAtRef.current = now;
      trackAnalytics({
        type: "ui.session",
        action: "start",
        cols: columnsRef.current,
        rows: rowsRef.current,
      });
    } else if (prev && !effectiveAnalyticsEnabled) {
      sessionStartedAtRef.current = null;
      viewEnteredAtRef.current = null;
      paletteOpenedAtRef.current = null;
      dialogOpenedAtRef.current = null;
      const cur = noopKeyRef.current;
      if (cur.timer) {
        clearTimeout(cur.timer);
        cur.timer = null;
      }
      cur.key = "";
      cur.view = "";
      cur.count = 0;
    }
  }, [effectiveAnalyticsEnabled, paletteOpen, dialog, trackAnalytics]);

  const closeDialogTracked = useCallback(
    (kind: Exclude<ActiveDialog, null>["kind"], acted = false) => {
      if (acted) {
        dialogActedRef.current = true;
      } else if (!dialogActedRef.current && kind !== "help" && dialogOpenedAtRef.current !== null) {
        trackAnalytics({
          type: "friction.dialog_abandoned",
          dialog: kind,
          dwellMs: Math.max(0, Date.now() - dialogOpenedAtRef.current),
        });
      }
      dialogOpenedAtRef.current = null;
      setDialog(null);
    },
    [trackAnalytics],
  );

  const openedRequestAtRef = useRef<Map<string, number>>(new Map());
  const seenOpenedRequestKeysRef = useRef<Set<string>>(new Set());

  const noopKeyRef = useRef<{ key: string; view: string; count: number; timer: ReturnType<typeof setTimeout> | null }>({
    key: "",
    view: "",
    count: 0,
    timer: null,
  });
  const flushNoopKey = useCallback(() => {
    const cur = noopKeyRef.current;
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
  }, [trackAnalytics]);
  const noteNoopKey = useCallback(
    (keyToken: string) => {
      const cur = noopKeyRef.current;
      const curView = analyticsViewRef.current;
      if (cur.key === keyToken && cur.view === curView) {
        cur.count += 1;
      } else {
        flushNoopKey();
        cur.key = keyToken;
        cur.view = curView;
        cur.count = 1;
      }
      if (cur.timer) clearTimeout(cur.timer);
      cur.timer = setTimeout(() => flushNoopKey(), 1_500);
      cur.timer.unref?.();
    },
    [flushNoopKey],
  );
  useEffect(() => () => flushNoopKey(), [flushNoopKey]);

  overlayOpenRef.current = Boolean(paletteOpen || legacyModal || dialog || readerPrompt);
  const mainComposerRef = useRef<TextareaRenderable | null>(null);
  const panelComposerRef = useRef<TextareaRenderable | null>(null);
  // One mechanism for switching focus (see `setFocusRegion` above); this name is kept for the send paths.
  const setFocusRegionSync = setFocusRegion;
  const mainPromptRef = useRef<PromptBoxHandle | null>(null);
  const panelPromptRef = useRef<PromptBoxHandle | null>(null);
  /** Per-destination submission idempotency keys for failed local sends (reused only on exact-text retry; cleared on success or user edit). */
  const pendingLocalSubmissionKeysRef = useRef<
    Record<string, { idempotencyKey: string; text: string }>
  >({});
  const handleUserDraftEdit = useCallback((draftKey: string, nextText: string) => {
    const existing = pendingLocalSubmissionKeysRef.current[draftKey];
    if (existing && nextText.trim() !== existing.text) {
      delete pendingLocalSubmissionKeysRef.current[draftKey];
    }
  }, []);
  const streamScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const threadScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const activityScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const streamExpandRef = useRef<((targetIndex: number) => void) | null>(null);
  const threadExpandRef = useRef<((targetIndex: number) => void) | null>(null);
  const streamHistoryBridgeRef = useRef<WindowedHistoryBridge | null>(null);
  const threadHistoryBridgeRef = useRef<WindowedHistoryBridge | null>(null);
  const targetRef = useRef<WorkspaceNavTarget>(target);
  targetRef.current = target;
  // Board channels that have a page here, and the one on screen (read by the refresh loop).
  const knownChannelsRef = useRef<string[]>([]);
  knownChannelsRef.current = snapshot.boardConfigured
    ? [
        ...snapshot.teams.map((t) => t.boardChannel),
        ...workspace.groups.map((g) => g.boardChannel),
      ].filter((c): c is string => Boolean(c))
    : [];
  const activeChannelRef = useRef<string | null>(null);
  {
    const base = target.kind === "session" ? target.returnTo : target;
    activeChannelRef.current = !snapshot.boardConfigured
      ? null
      : base.kind === "team"
        ? (snapshot.teams.find((t) => t.id === base.teamId)?.boardChannel ?? null)
        : base.kind === "group"
          ? (workspace.groups.find((g) => g.id === base.groupId)?.boardChannel ?? null)
          : null;
  }
  const activeChannelForFetch = activeChannelRef.current;
  useEffect(() => {
    if (!activeChannelForFetch || !backend.listBoardThreads) return;
    let alive = true;
    void backend
      .listBoardThreads(activeChannelForFetch)
      .then((list) => {
        if (!alive) return;
        const key = normalizeChannel(activeChannelForFetch);
        setChannelThreads((prev) => ({ ...prev, [key]: list }));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeChannelForFetch, backend]);
  const expandedTranscriptSessionsRef = useRef<Set<string>>(new Set());
  const inFlightFullTranscriptRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const activityIdxRef = useRef(activityIdx);
  activityIdxRef.current = activityIdx;

  const isScrollBoxScrolledUp = useCallback((sb: ScrollBoxRenderable | null): boolean => {
    if (!sb || sb.isDestroyed) return false;
    const max = Math.max(0, sb.scrollHeight - sb.viewport.height);
    return max > 0 && sb.scrollTop < max - 1;
  }, []);

  const scrollPaneBy = useCallback(
    (which: "stream" | "thread" | "activity", delta: number) => {
      const sb =
        which === "thread"
          ? threadScrollRef.current
          : which === "activity"
            ? activityScrollRef.current
            : streamScrollRef.current;
      if (!sb || sb.isDestroyed) return;
      sb.scrollBy(delta);
      if (which === "stream" && delta > 0 && !isScrollBoxScrolledUp(sb)) {
        setUnreadBelowCount(0);
      }
    },
    [isScrollBoxScrolledUp],
  );

  const ensureFullWatchingTranscript = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (!backend.getTranscript) return false;
      if (expandedTranscriptSessionsRef.current.has(sessionId)) return false;
      const existing = inFlightFullTranscriptRef.current.get(sessionId);
      if (existing) return existing;
      const task = (async () => {
        try {
          expandedTranscriptSessionsRef.current.add(sessionId);
          const tr = await backend.getTranscript!(sessionId, 240);
          const nextSig = transcriptSignature(tr);
          setTranscripts((prev) => {
            if (transcriptSignature(prev.get(sessionId)) === nextSig) return prev;
            const next = new Map(prev);
            next.set(sessionId, tr);
            return next;
          });
          return true;
        } catch {
          expandedTranscriptSessionsRef.current.delete(sessionId);
          return false;
        } finally {
          inFlightFullTranscriptRef.current.delete(sessionId);
        }
      })();
      inFlightFullTranscriptRef.current.set(sessionId, task);
      return task;
    },
    [backend],
  );

  const scrollPaneTo = useCallback((which: "stream" | "thread" | "activity", pos: "top" | "bottom") => {
    const sb =
      which === "thread"
        ? threadScrollRef.current
        : which === "activity"
          ? activityScrollRef.current
          : streamScrollRef.current;
    const expandRef =
      which === "thread" ? threadExpandRef : which === "stream" ? streamExpandRef : null;
    const bridge =
      which === "thread" ? threadHistoryBridgeRef.current : which === "stream" ? streamHistoryBridgeRef.current : null;
    if (pos === "top") {
      const scrollTopNow = () => {
        expandRef?.current?.(0);
        if (sb && !sb.isDestroyed) {
          sb.scrollTo(0);
          sb.afterLayout(() => {
            if (!sb.isDestroyed) sb.scrollTo(0);
          });
        }
      };
      if (
        which === "stream" &&
        targetRef.current.kind === "session" &&
        !expandedTranscriptSessionsRef.current.has(targetRef.current.sessionId)
      ) {
        const sid = targetRef.current.sessionId;
        scrollTopNow();
        void ensureFullWatchingTranscript(sid).then((fetched) => {
          if (!fetched) return;
          if (targetRef.current.kind !== "session" || targetRef.current.sessionId !== sid) return;
          bridge?.ensureIndexMounted(0, { scrollTop: true });
          bridge?.runAfterMount(() => {
            if (sb && !sb.isDestroyed) sb.scrollTo(0);
            setReaderLayoutRev((n) => n + 1);
          }, { afterLayoutOnly: true });
        });
        return;
      }
      scrollTopNow();
    } else {
      if (sb && !sb.isDestroyed) {
        sb.scrollTo(Infinity);
        sb.afterLayout(() => {
          if (!sb.isDestroyed) sb.scrollTo(Infinity);
        });
      }
      if (which === "stream") setUnreadBelowCount(0);
    }
  }, [ensureFullWatchingTranscript]);

  const scrollActivityIntoView = useCallback((itemId?: string) => {
    const sb = activityScrollRef.current;
    if (!sb || sb.isDestroyed || !itemId) return;
    const nodeId = `act-${itemId}`;
    sb.scrollChildIntoView(nodeId, { align: "nearest" });
    sb.afterLayout(() => {
      if (!sb.isDestroyed) sb.scrollChildIntoView(nodeId, { align: "nearest" });
    });
  }, []);

  const syncActivitySelectionToViewport = useCallback(
    (items: readonly ActivityItem[], preferEnd = false) => {
      const sb = activityScrollRef.current;
      if (!sb || sb.isDestroyed || items.length === 0) return;
      const viewTop = sb.scrollTop;
      const viewBottom = viewTop + Math.max(1, sb.viewport.height);
      const contentY = sb.content.y;
      const curIdx = Math.max(0, Math.min(activityIdxRef.current, items.length - 1));

      const isVisible = (idx: number, strict: boolean): boolean => {
        const item = items[idx];
        if (!item) return false;
        const node = sb.findDescendantById(`act-${item.id}`);
        if (!node || node.isDestroyed) return false;
        const itemTop = node.y - contentY;
        const itemBottom = itemTop + Math.max(1, node.height);
        return strict
          ? itemTop >= viewTop && itemBottom <= viewBottom
          : itemBottom > viewTop && itemTop < viewBottom;
      };

      // Keep current highlight if it is already fully visible on screen
      if (isVisible(curIdx, true)) return;

      const visibleFull: number[] = [];
      const visibleAny: number[] = [];
      for (let i = 0; i < items.length; i++) {
        if (isVisible(i, true)) visibleFull.push(i);
        else if (isVisible(i, false)) visibleAny.push(i);
      }
      const candidates = visibleFull.length > 0 ? visibleFull : visibleAny;
      if (candidates.length === 0) return;
      const next = preferEnd ? candidates[candidates.length - 1]! : candidates[0]!;
      activityIdxRef.current = next;
      setActivityIdx(next);
    },
    [],
  );

  const pageActivityBy = useCallback(
    (delta: number, items: readonly ActivityItem[]) => {
      const sb = activityScrollRef.current;
      if (!sb || sb.isDestroyed) return;
      sb.scrollBy(delta);
      syncActivitySelectionToViewport(items, delta < 0);
      sb.afterLayout(() => {
        if (!sb.isDestroyed) syncActivitySelectionToViewport(items, delta < 0);
      });
    },
    [syncActivitySelectionToViewport],
  );

  const scrollPostIntoView = useCallback((nextPostIdx: number, postId?: string) => {
    streamExpandRef.current?.(nextPostIdx);
    const sb = streamScrollRef.current;
    if (!sb || sb.isDestroyed || !postId) return;
    const nodeId = `post-${postId}`;
    sb.scrollChildIntoView(nodeId, { align: "nearest" });
    sb.afterLayout(() => {
      if (!sb.isDestroyed) sb.scrollChildIntoView(nodeId, { align: "nearest" });
    });
  }, []);

  const handleJumpBottom = useCallback(() => scrollPaneTo("stream", "bottom"), [scrollPaneTo]);

  const refreshTemplates = useCallback(
    async (repoRootOverride?: string) => {
      const root = repoRootOverride ?? cwd;
      try {
        if (backend.listTemplates) {
          setTemplates(await backend.listTemplates(root));
        }
        if (backend.listAllTemplates) {
          setAllTemplates(await backend.listAllTemplates(root));
        }
      } catch {
        // non-fatal
      }
    },
    [backend, cwd],
  );

  useEffect(() => {
    void refreshTemplates(cwd);
  }, [refreshTemplates, cwd]);

  const pushToast = useCallback((level: Toast["level"], text: string) => {
    if (level === "warn" || level === "error") {
      trackAnalytics({
        type: "friction.toast",
        tone: level,
        category: categorizeToastMessage(text),
      });
    }
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, level, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, level === "error" ? 7_000 : 4_000);
  }, [trackAnalytics]);

  useEffect(() => {
    if (!backend.onOpenerNotice) return;
    return backend.onOpenerNotice((text) => pushToast("info", text));
  }, [backend, pushToast]);

  const copySelection = useCallback((text: string) => {
    if (app.copyText(text)) pushToast("info", "Copied selection");
    else pushToast("warn", "Couldn't copy the selection to the clipboard.");
  }, [app, pushToast]);

  useEffect(() => {
    const onSelection = () => {
      const text = renderer.getSelection()?.getSelectedText();
      if (text) copySelection(text);
    };
    renderer.on(CliRenderEvents.SELECTION, onSelection);
    return () => { renderer.off(CliRenderEvents.SELECTION, onSelection); };
  }, [renderer, copySelection]);

  // Subscribe to live daemon updates + periodic Board thread & transcript polling
  useEffect(() => {
    let alive = true;
    const unsub = backend.subscribe((evt) => {
      if (!alive) return;
      if (evt.type === "snapshot") {
        setSnapshot(evt.snapshot);
      } else if (evt.type === "session.updated") {
        setSnapshot((prev) => {
          const isAsst =
            prev.assistant?.session?.id === evt.session.id || evt.session.kind === "assistant";
          const nextAssistant =
            isAsst && prev.assistant
              ? { ...prev.assistant, session: evt.session }
              : prev.assistant;
          const idx = prev.sessions.findIndex((s) => s.id === evt.session.id);
          if (idx < 0) {
            if (isAsst) return { ...prev, assistant: nextAssistant };
            return { ...prev, sessions: [...prev.sessions, evt.session] };
          }
          const next = [...prev.sessions];
          next[idx] = evt.session;
          return { ...prev, sessions: next, assistant: nextAssistant };
        });
      } else if (evt.type === "board.activity") {
        setBoardActivityTick((n) => n + 1);
        void refreshThreads();
        const evtChannel = evt.channel;
        if (evtChannel && knownChannelsRef.current.some((c) => normalizeChannel(c) === normalizeChannel(evtChannel))) {
          void refreshChannel(evtChannel);
        }
      } else if (evt.type === "notice") {
        pushToast(evt.level, evt.text);
      }
    });

    const refreshThreads = async () => {
      if (!backend.listBoardThreads) return;
      try {
        const list = await backend.listBoardThreads();
        if (alive) {
          const nextSig = threadsSignature(list);
          setThreads((prev) => (threadsSignature(prev) === nextSig ? prev : list));
          setBoardDisconnected((prev) => (prev ? false : prev));
        }
      } catch {
        if (alive && snapshot.boardConfigured) {
          setBoardDisconnected((prev) => (prev ? prev : true));
        }
      }
    };

    const refreshTranscripts = async () => {
      if (!backend.getTranscript) return;
      // NEVER cap waiting_for_input sessions (fixes 25-agent roster blind spot; review 459)!
      const roster = sessionsWithAssistant(sessionsRef.current, assistantSessionRef.current);
      const waiting = roster.filter((s) => s.status === "waiting_for_input");
      const activeIds = new Set(waiting.map((s) => s.id));
      const curTarget = targetRef.current;
      const focusedSessionId =
        curTarget.kind === "session"
          ? curTarget.sessionId
          : curTarget.kind === "standalone"
            ? curTarget.sessionId
            : curTarget.kind === "assistant"
              ? assistantSessionRef.current?.id
              : undefined;
      if (focusedSessionId) activeIds.add(focusedSessionId);
      const targets = roster.filter((session) => activeIds.has(session.id));
      for (const s of targets) {
        try {
          const limit = expandedTranscriptSessionsRef.current.has(s.id) ? 240 : 80;
          const tr = await backend.getTranscript(s.id, limit);
          if (!alive) return;
          // Discard stale short (80-item) responses if a full (240-item) history fetch started/completed while in flight (astra 799)
          if (limit < 240 && expandedTranscriptSessionsRef.current.has(s.id)) continue;
          const nextSig = transcriptSignature(tr);
          setTranscripts((prev) => {
            if (limit < 240 && expandedTranscriptSessionsRef.current.has(s.id)) return prev;
            if (transcriptSignature(prev.get(s.id)) === nextSig) return prev;
            const next = new Map(prev);
            next.set(s.id, tr);
            return next;
          });
        } catch {
          // ignore transient error
        }
      }
    };

    // One listing per team/group channel. The channel on screen is refreshed with the board-wide list; the others
    // every 30 seconds, one after another, so the cost stays at about one Board read per tick.
    const refreshChannel = async (channel: string) => {
      if (!backend.listBoardThreads) return;
      try {
        const list = await backend.listBoardThreads(channel);
        if (!alive) return;
        const key = normalizeChannel(channel);
        const nextSig = threadsSignature(list);
        setChannelThreads((prev) =>
          threadsSignature(prev[key] ?? []) === nextSig && key in prev ? prev : { ...prev, [key]: list },
        );
      } catch {
        // The board-wide refresh reports a disconnected Board; a single channel failing is not shown.
      }
    };
    const refreshActiveChannel = () => {
      const channel = activeChannelRef.current;
      if (channel) void refreshChannel(channel);
    };
    let channelCursor = 0;
    const refreshNextOtherChannel = () => {
      const all = knownChannelsRef.current;
      if (all.length === 0) return;
      channelCursor = (channelCursor + 1) % all.length;
      const channel = all[channelCursor]!;
      if (normalizeChannel(channel) !== normalizeChannel(activeChannelRef.current ?? "")) void refreshChannel(channel);
    };
    const refreshAllChannels = async () => {
      for (const channel of knownChannelsRef.current) {
        if (!alive) return;
        await refreshChannel(channel);
      }
    };

    void refreshThreads();
    void refreshAllChannels();
    void refreshTranscripts();
    const t1 = setInterval(() => {
      void refreshThreads();
      refreshActiveChannel();
    }, 4_000);
    const t3 = setInterval(refreshNextOtherChannel, 6_000);
    const t2 = setInterval(() => void refreshTranscripts(), 1_200);
    return () => {
      alive = false;
      unsub();
      clearInterval(t1);
      clearInterval(t2);
      clearInterval(t3);
    };
  }, [backend, pushToast, snapshot.boardConfigured, snapshot.sessions.length]);

  // Immediately fetch transcript whenever the focused session changes (e.g. opening Watching view)
  const focusedTranscriptSessionId =
    target.kind === "session"
      ? target.sessionId
      : target.kind === "standalone"
        ? target.sessionId
        : target.kind === "assistant"
          ? snapshot.assistant?.session?.id
          : undefined;
  useEffect(() => {
    if (!focusedTranscriptSessionId || !backend.getTranscript) return;
    let alive = true;
    const limit = expandedTranscriptSessionsRef.current.has(focusedTranscriptSessionId) ? 240 : 80;
    void backend
      .getTranscript(focusedTranscriptSessionId, limit)
      .then((tr) => {
        if (!alive) return;
        // Discard stale short (80-item) focus-fetch responses once full history is active (astra 799)
        if (limit < 240 && expandedTranscriptSessionsRef.current.has(focusedTranscriptSessionId)) return;
        const nextSig = transcriptSignature(tr);
        setTranscripts((prev) => {
          if (limit < 240 && expandedTranscriptSessionsRef.current.has(focusedTranscriptSessionId)) return prev;
          if (transcriptSignature(prev.get(focusedTranscriptSessionId)) === nextSig) return prev;
          const next = new Map(prev);
          next.set(focusedTranscriptSessionId, tr);
          return next;
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [focusedTranscriptSessionId, backend]);

  // Fetch active thread whenever ThreadDrawer is open OR a new reply arrives (`boardActivityTick`; review 459!)
  useEffect(() => {
    if (sidePanel?.kind !== "thread" || !backend.readBoardThread) return;
    const tid = sidePanel.threadId;
    if (tid.startsWith("local_") || tid.startsWith(OPTIMISTIC_ID_PREFIX)) return;
    let alive = true;
    setThreadLoadErrors((prev) => {
      if (!(tid in prev)) return prev;
      const next = { ...prev };
      delete next[tid];
      return next;
    });
    void backend
      .readBoardThread(tid)
      .then((th) => {
        if (!alive) return;
        if (th) {
          const nextSig = boardThreadSignature(th);
          setThreadCache((prev) =>
            boardThreadSignature(prev[tid]) === nextSig ? prev : { ...prev, [tid]: th },
          );
        } else {
          setThreadLoadErrors((prev) => ({ ...prev, [tid]: "Thread not found." }));
        }
      })
      .catch((err) => {
        if (!alive) return;
        setThreadLoadErrors((prev) => ({
          ...prev,
          [tid]: err instanceof Error ? err.message : String(err),
        }));
      });
    return () => {
      alive = false;
    };
  }, [sidePanel, backend, threads.length, boardActivityTick]);

  // Reconcile confirmed optimistic posts/replies ONLY once an independent server read reflects them (astra 881 #1)
  useEffect(() => {
    setOptimisticPosts((prev) => pruneConfirmedOptimisticPosts(prev, threads, localMessagesByConv));
  }, [threads, localMessagesByConv]);

  useEffect(() => {
    setOptimisticReplies((prev) => pruneConfirmedOptimisticReplies(prev, threadCache, localMessagesByConv));
  }, [threadCache, localMessagesByConv]);

  // Direct messages leave the pending list once they ran, or after a while if nothing ever queued or ran them.
  useEffect(() => {
    const prune = () =>
      setPendingSessionSends((prev) => {
        if (prev.length === 0) return prev;
        const now = Date.now();
        const ranIn = new Set<string>();
        const next = prev.filter((p) => {
          const bySession = prev.filter((q) => q.sessionId === p.sessionId);
          const state = classifySessionSends(bySession, transcripts.get(p.sessionId)).get(p.id);
          if (state === "ran") {
            ranIn.add(p.sessionId);
            return false;
          }
          return !(state === "sending" && now - p.sentAt > SESSION_SEND_TIMEOUT_MS);
        });
        if (next.length === prev.length) return prev;
        // The echo of a send that ran must not be taken by a later identical send once the first leaves the list:
        // nothing in the transcript now is a later send's echo, or the classifier would have paired it.
        return next.map((p) => (ranIn.has(p.sessionId) ? withTranscriptBaseline(p, transcripts.get(p.sessionId)) : p));
      });
    prune();
    const timer = setInterval(prune, 5_000);
    return () => clearInterval(timer);
  }, [transcripts]);

  // The assistant chat has no Board receipt: drop its optimistic message once the transcript shows the real one.
  const assistantSessionId = snapshot.assistant?.session?.id;
  const assistantTranscript = assistantSessionId ? transcripts.get(assistantSessionId) : undefined;
  const lastAssistantSessionIdRef = useRef(assistantSessionId);
  useEffect(() => {
    // A reset assistant starts a new conversation: messages still waiting for the old one will never appear.
    // Only a change between two real sessions is a reset; the first send creates the session (undefined → id).
    const prevId = lastAssistantSessionIdRef.current;
    const reset = Boolean(prevId && assistantSessionId && prevId !== assistantSessionId);
    lastAssistantSessionIdRef.current = assistantSessionId;
    setOptimisticPosts((prev) => {
      const mine = prev.filter((p) => p.convId === ASSISTANT_CONV_ID);
      if (mine.length === 0) return prev;
      const server = assistantServerLite(assistantTranscript);
      const keep = reset
        ? new Set<string>()
        : new Set(filterUnmatchedOptimisticEntries(mine, server).map((p) => p.tempId));
      const next = prev.filter((p) => p.convId !== ASSISTANT_CONV_ID || keep.has(p.tempId));
      if (next.length === prev.length) return prev;
      // As for direct messages: an echo already paired with a send that left must not clear a later identical one.
      const shown = server.map((m) => m.id);
      return next.map((p) =>
        p.convId === ASSISTANT_CONV_ID ? { ...p, baselineServerIds: new Set([...p.baselineServerIds, ...shown]) } : p,
      );
    });
  }, [assistantTranscript, assistantSessionId]);

  // Surface any corrupt workspace.json load warning once on boot (review 453)
  useEffect(() => {
    if (initialSnapshot.workspaceWarning) {
      pushToast("warn", initialSnapshot.workspaceWarning);
    }
  }, [initialSnapshot.workspaceWarning, pushToast]);

  // Persist last conversation on change
  useEffect(() => {
    const cid = navTargetToConversationId(target);
    if (cid && cid !== workspace.lastConversationId) {
      void backend.setLastConversation?.(cid).catch(() => {});
    }
  }, [target, workspace.lastConversationId, backend]);

  // Effective workspace including optimistic settled decisions so Activity updates immediately
  const effectiveWorkspace = useMemo<WorkspaceState>(
    () => ({
      ...workspace,
      settledDecisionIds: [
        ...new Set([...(workspace.settledDecisionIds ?? []), ...localSettledDecisions]),
      ],
    }),
    [workspace, localSettledDecisions],
  );

  // Who "the human" is: the sign-in's user name, plus the Board account id it reports (a human's Board messages
  // carry only that id as handle), plus any operator-configured paired external human identities (e.g. Slack).
  // Written-by-me is an exact match (`isWrittenByMe`); ids are never treated as display names.
  const myAccountId = snapshot.boardAuth?.vercelUserId?.trim() || undefined;
  // `humanHandles`: user names/handles, for mentions and being addressed by name. `myAccountIds`: exact ids that
  // decide who wrote a message.
  const humanHandles = useMemo(() => {
    const out: string[] = [];
    if (snapshot.boardAuth?.vercelUser) out.push(snapshot.boardAuth.vercelUser);
    for (const h of snapshot.pairedHumanHandles ?? []) {
      const clean = h.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }, [snapshot.boardAuth?.vercelUser, snapshot.pairedHumanHandles]);
  const myAccountIds = useMemo(() => {
    const out: string[] = [];
    if (myAccountId) out.push(myAccountId);
    for (const id of snapshot.pairedHumanActorIds ?? []) {
      const clean = id.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }, [myAccountId, snapshot.pairedHumanActorIds]);

  // NEW FOR YOU lists a thread only when unread replies in it are for the human, so those replies are read here:
  // real threads with unread replies, at most 8, most recently active first, read again only when their reply
  // count changed (only the tail: the unread replies and some before them, for "answers me" and "right after mine").
  const [forMeReads, setForMeReads] = useState<Record<string, { replyCount: number; thread: BoardThread }>>({});
  const forMeInFlightRef = useRef(new Map<string, number>());
  const forMeCandidates = useMemo(() => {
    const joinedIds = new Set(
      Object.entries(readState.threads)
        .filter(([, mark]) => mark.joined)
        .map(([id]) => id),
    );
    return threads
      .filter(
        (th) =>
          th.replyCount > 0 &&
          !th.id.startsWith("local_") &&
          !th.id.startsWith(OPTIMISTIC_ID_PREFIX) &&
          classifyPost(th, { humanHandles, joinedThreadIds: joinedIds }) === "thread" &&
          newCountForThread(th, readState) > 0,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 8);
  }, [threads, readState, humanHandles]);
  useEffect(() => {
    if (!backend.readBoardThread) return;
    for (const th of forMeCandidates) {
      if (forMeReads[th.id]?.replyCount === th.replyCount) continue;
      if (forMeInFlightRef.current.get(th.id) === th.replyCount) continue;
      forMeInFlightRef.current.set(th.id, th.replyCount);
      const tail = Math.min(th.replyCount, newCountForThread(th, readState) + 40);
      void backend
        .readBoardThread(th.id, { tail })
        .then((thread) => {
          if (!thread) return;
          setForMeReads((prev) => ({ ...prev, [th.id]: { replyCount: th.replyCount, thread } }));
        })
        .catch(() => {})
        .finally(() => {
          if (forMeInFlightRef.current.get(th.id) === th.replyCount) forMeInFlightRef.current.delete(th.id);
        });
    }
  }, [forMeCandidates, forMeReads, backend, readState]);
  const forMeByThread = useMemo(() => {
    const me = boardMe(humanHandles, myAccountIds);
    const out = new Map<string, { forMe: number }>();
    for (const th of threads) {
      const read = forMeReads[th.id];
      if (read) out.set(th.id, countRepliesForMe(read.thread, th, readState, me));
    }
    return out;
  }, [threads, forMeReads, readState, humanHandles, myAccountIds]);

  // Activity: what needs the human (stays until answered) and what is new for them (leaves once read).
  const { awaiting, forYou } = useMemo(
    () =>
      buildActivityItems({
        snapshot,
        workspace: effectiveWorkspace,
        threads,
        transcriptsBySession: transcripts,
        readState,
        humanHandles,
        forMeByThread,
      }),
    [snapshot, effectiveWorkspace, threads, transcripts, readState, humanHandles, forMeByThread],
  );
  const forYouUnread = forYou.filter((i) => i.unread).length;

  // Activity log: diff the rows only when they are recomputed (a real input change, never every render); the diff
  // itself emits nothing unless a row appeared or left. Rows that leave are reported after a short grace period.
  const activityLogFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emitActivityLog = useCallback(
    (events: ActivityLogEvent[]) => {
      const log = activityLogRef.current;
      if (!log) return;
      for (const ev of events) trackAnalytics(activityLogEventToAnalytics(ev, log.clientId));
    },
    [trackAnalytics],
  );
  const scheduleActivityLogFlush = useCallback(() => {
    const log = activityLogRef.current;
    if (!log) return;
    if (activityLogFlushTimerRef.current) clearTimeout(activityLogFlushTimerRef.current);
    activityLogFlushTimerRef.current = null;
    const due = log.tracker.nextFlushAt();
    if (due === null) return;
    activityLogFlushTimerRef.current = setTimeout(() => {
      activityLogFlushTimerRef.current = null;
      emitActivityLog(log.tracker.flush(Date.now()));
      scheduleActivityLogFlush();
    }, Math.max(0, due - Date.now()) + 50);
  }, [emitActivityLog]);
  useEffect(() => {
    const log = activityLogRef.current;
    if (!log) return;
    emitActivityLog(log.tracker.update([...awaiting, ...forYou], Date.now()));
    scheduleActivityLogFlush();
  }, [awaiting, forYou, emitActivityLog, scheduleActivityLogFlush]);
  useEffect(
    () => () => {
      if (activityLogFlushTimerRef.current) clearTimeout(activityLogFlushTimerRef.current);
    },
    [],
  );

  const pendingCleanupBySessionId = useMemo(
    () => new Map((snapshot.pendingWorkCleanups ?? []).map((r) => [r.workSessionId, r])),
    [snapshot.pendingWorkCleanups],
  );
  const pendingCleanupSessionIds = useMemo(
    () => new Set(pendingCleanupBySessionId.keys()),
    [pendingCleanupBySessionId],
  );

  // The list on the left, in fixed order: Activity, the assistant, each team with its agents and collapsible
  // Helpers (N) section under it, groups, agents without a team, Settings.
  const sidebarItems = useMemo<SidebarItem[]>(() => {
    const out: SidebarItem[] = [
      { kind: "activity", label: "Activity", awaiting: awaiting.length, unread: forYouUnread },
      {
        kind: "assistant",
        label: "hq2",
        awaiting: awaiting.filter((a) => a.target.kind === "assistant").length,
        typing:
          (snapshot.assistant?.session ?? snapshot.sessions.find((s) => s.kind === "assistant"))?.status === "working",
      },
    ];
    const awaitingForSession = (sessionId: string) =>
      awaiting.filter((a) => a.sessionId === sessionId && a.kind !== "session_error").length;
    // Per-agent `· N helpers` suffix is kept ONLY for standalone agents without a teamId.
    const activeStandaloneWorksByOwner = new Map<string, number>();
    for (const s of snapshot.sessions) {
      if (s.kind === "work" && s.work && !s.teamId && s.work.state !== "done") {
        activeStandaloneWorksByOwner.set(
          s.work.ownerSessionId,
          (activeStandaloneWorksByOwner.get(s.work.ownerSessionId) ?? 0) + 1,
        );
      }
    }
    const helperSidebarState = (
      w: AgentSession,
      requests: PendingInteraction[],
      helperAwaiting: number,
      hasCleanup: boolean,
    ): SidebarItem extends never ? never : { word: string; tone: "working" | "warn" | "danger" | "muted" } => {
      if (requests.length > 0 || hasCleanup || helperAwaiting > 0 || w.status === "waiting_for_input") {
        return { word: "needs you", tone: "warn" };
      }
      if (w.work?.state === "running" || w.status === "working") {
        return { word: "working…", tone: "working" };
      }
      if (w.work?.state === "review") return { word: "review", tone: "muted" };
      if (w.work?.state === "interrupted" || w.desiredState !== "running" || w.status === "stopped") {
        return { word: "stopped", tone: "muted" };
      }
      if (w.status === "error") return { word: "error", tone: "danger" };
      if (w.status === "crashed") return { word: "crashed", tone: "danger" };
      if (w.status === "quota_limited") return { word: "out of quota", tone: "warn" };
      return { word: w.work?.state ?? "idle", tone: "muted" };
    };

    for (const team of snapshot.teams) {
      // An agent waiting for the human is shown on the agent's own row; the team's row counts only requests made
      // in its threads, and otherwise what is new there.
      const aw = awaiting.filter(
        (a) => a.target.kind === "team" && a.target.teamId === team.id && !a.sessionId,
      ).length;
      const un = buildTeamPage({
        threads,
        channel: team.boardChannel,
        readState,
        sessions: [],
        humanHandles,
      }).newTotal;
      out.push({ kind: "team", team, awaiting: aw, unread: un });
      for (const session of snapshot.sessions) {
        if (session.teamId !== team.id || session.kind === "assistant" || session.kind === "work") continue;
        const sessionAwaiting = awaitingForSession(session.id);
        out.push({
          kind: "agent",
          session,
          teamId: team.id,
          awaiting: sessionAwaiting,
          requests: liveRequestList(session, transcripts.get(session.id)),
          state: agentStateWord(session, { asksYou: sessionAwaiting > 0 }),
        });
      }
      const teamHelpers = snapshot.sessions.filter(
        (s) =>
          s.kind === "work" &&
          Boolean(s.work) &&
          s.teamId === team.id &&
          (s.work!.state !== "done" || pendingCleanupSessionIds.has(s.id)),
      );
      if (teamHelpers.length > 0) {
        const collapsed = Boolean(collapsedTeamHelpers[team.id]);
        const helperEntries = teamHelpers.map((w) => {
          const requests = liveRequestList(w, transcripts.get(w.id));
          const cleanupRequest = pendingCleanupBySessionId.get(w.id);
          const hasCleanup = Boolean(cleanupRequest);
          const helperAwaiting = Math.max(awaitingForSession(w.id), requests.length, hasCleanup ? 1 : 0);
          return {
            kind: "helper" as const,
            session: w,
            teamId: team.id,
            title: w.work!.title || w.name,
            awaiting: helperAwaiting,
            requests,
            cleanupRequest,
            state: helperSidebarState(w, requests, helperAwaiting, hasCleanup),
          };
        });
        const totalHelperAwaiting = helperEntries.reduce((sum, h) => sum + h.awaiting, 0);
        out.push({
          kind: "team-helpers-header",
          teamId: team.id,
          count: teamHelpers.length,
          collapsed,
          awaiting: totalHelperAwaiting,
        });
        if (!collapsed) {
          for (const entry of helperEntries) out.push(entry);
        }
      }
    }
    for (const group of workspace.groups) {
      const aw = awaiting.filter(
        (a) => a.target.kind === "group" && a.target.groupId === group.id && !a.sessionId,
      ).length;
      const un = buildTeamPage({
        threads,
        channel: group.boardChannel,
        readState,
        sessions: [],
        humanHandles,
      }).newTotal;
      out.push({ kind: "group", group, awaiting: aw, unread: un });
    }
    const solos = snapshot.sessions.filter((s) => !s.teamId && s.kind !== "assistant" && s.kind !== "work");
    for (const session of solos) {
      const aw = awaiting.filter(
        (a) =>
          a.kind !== "session_error" &&
          (a.sessionId === session.id ||
            (a.target.kind === "standalone" && a.target.sessionId === session.id)),
      ).length;
      out.push({
        kind: "standalone",
        session,
        awaiting: aw,
        requests: liveRequestList(session, transcripts.get(session.id)),
        activeWorks: activeStandaloneWorksByOwner.get(session.id) ?? 0,
        state: agentStateWord(session, { asksYou: aw > 0 }),
      });
    }
    out.push({ kind: "settings", label: "Settings" });
    return out;
  }, [
    snapshot.teams,
    snapshot.sessions,
    snapshot.assistant?.session,
    transcripts,
    workspace.groups,
    awaiting,
    forYouUnread,
    threads,
    readState,
    humanHandles,
    collapsedTeamHelpers,
    pendingCleanupBySessionId,
    pendingCleanupSessionIds,
  ]);

  useEffect(() => {
    setSidebarIdx((cur) => (sidebarItems.length === 0 ? 0 : Math.min(cur, sidebarItems.length - 1)));
  }, [sidebarItems.length]);

  const activeSidebarIndex = useMemo(
    () => sidebarItems.findIndex((item) => sidebarItemMatchesTarget(item, target)),
    [sidebarItems, target],
  );

  // Keep sidebar cursor synced to the active conversation on startup, Ctrl+K jumps,
  // and whenever entering the sidebar from another region (fable 756 #2).
  const prevFocusRegionRef = useRef<FocusRegion>(focusRegion);
  useEffect(() => {
    const enteringSidebar = focusRegion === "sidebar" && prevFocusRegionRef.current !== "sidebar";
    prevFocusRegionRef.current = focusRegion;
    if (activeSidebarIndex < 0) return;
    if (focusRegion !== "sidebar" || enteringSidebar) {
      setSidebarIdx(activeSidebarIndex);
    }
  }, [activeSidebarIndex, focusRegion]);

  const activeTier2Session =
    target.kind === "session" ? snapshot.sessions.find((s) => s.id === target.sessionId) : undefined;
  const activeTier2SessionRef = useRef(activeTier2Session);
  activeTier2SessionRef.current = activeTier2Session;
  const isHelperWithThread = Boolean(
    activeTier2Session?.kind === "work" && activeTier2Session.work?.helperThreadId,
  );
  const helperThreadId = isHelperWithThread ? activeTier2Session!.work!.helperThreadId! : null;
  const helperLocalConvId =
    isHelperWithThread && activeTier2Session?.teamId ? `team:${activeTier2Session.teamId}:helpers` : null;

  // Responsive layout (check full terminal dimensions so 80x24 fits without triggering tooSmall)
  const isNarrowCols = columns < 120;
  const helperWantsPanel =
    isHelperWithThread && sidePanel?.kind === "thread" && (!isNarrowCols || helperNarrowPane === "thread");
  const hasPanel =
    sidePanel !== null &&
    target.kind !== "activity" &&
    (target.kind !== "session" ? true : helperWantsPanel);
  const splitThreadWithMain = Boolean(isHelperWithThread && sidePanel?.kind === "thread" && !isNarrowCols);
  const layout = computeResponsiveLayout(
    columns,
    rows,
    hasPanel,
    sidebarRevealed,
    sidePanel?.kind,
    readerZoom,
    splitThreadWithMain,
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const activeThreadPanelId = sidePanel?.kind === "thread" ? sidePanel.threadId : null;
  useEffect(() => {
    setThreadGuestsExpanded(false);
    setThreadGuestIdx(0);
    setPendingGuestRemoval(null);
    setThreadFollowMode(false);
    setThreadMine({ on: false, switched: null });
    updateReaderCountPrefix("");
    setReaderStatusMsg(null);
    if (readerPromptRef.current?.pane === "thread") {
      readerPromptRef.current = null;
      setReaderPrompt(null);
    }
    threadSearchRef.current = {
      query: null,
      direction: "forward",
      highlightOn: true,
      activeRow: null,
      activeAnchor: null,
    };
    threadFilterRef.current = null;
    setThreadFilter(null);
    setThreadFilterRebuild(null);
    syncNativeSearchHighlights({
      controller: threadSearchCtrl,
      scrollbox: threadScrollRef.current,
      index: null,
      query: null,
      highlightOn: false,
      activeRow: null,
    });
    if (!activeThreadPanelId) {
      setReaderZoom((z) => (z === "panel" ? null : z));
    }
  }, [activeThreadPanelId, updateReaderCountPrefix, threadSearchCtrl]);

  // Active conversation metadata & posts
  const activeConvId = navTargetToConversationId(target) ?? "activity";

  // Fetch local conversation messages on demand (keeps DaemonSnapshot lean; review 453/454)
  useEffect(() => {
    if (!backend.getLocalMessages) return;
    const convsToFetch: string[] = [];
    if (activeConvId !== "activity" && activeConvId !== "assistant") {
      convsToFetch.push(activeConvId);
    }
    if (helperLocalConvId && helperThreadId?.startsWith("local_") && !convsToFetch.includes(helperLocalConvId)) {
      convsToFetch.push(helperLocalConvId);
    }
    if (convsToFetch.length === 0) return;
    let alive = true;
    for (const convId of convsToFetch) {
      void backend
        .getLocalMessages(convId)
        .then((msgs) => {
          if (alive) {
            setLocalMessagesByConv((prev) => ({ ...prev, [convId]: msgs }));
          }
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [activeConvId, helperLocalConvId, helperThreadId, backend, boardActivityTick]);
  const activeTeam = target.kind === "team" ? snapshot.teams.find((t) => t.id === target.teamId) : undefined;
  const activeGroup = target.kind === "group" ? workspace.groups.find((g) => g.id === target.groupId) : undefined;
  const activeSolo = target.kind === "standalone" ? snapshot.sessions.find((s) => s.id === target.sessionId) : undefined;
  const activeTeamHelpers = useMemo<AgentSession[]>(() => {
    if (!activeTeam) return [];
    return snapshot.sessions.filter(
      (s) =>
        s.kind === "work" &&
        Boolean(s.work) &&
        s.teamId === activeTeam.id &&
        (s.work!.state !== "done" || pendingCleanupSessionIds.has(s.id)),
    );
  }, [activeTeam, snapshot.sessions, pendingCleanupSessionIds]);
  const tier2Transcript = useMemo(
    () =>
      activeTier2Session
        ? withWaitingMessages(
            transcripts.get(activeTier2Session.id) ?? null,
            activeTier2Session.name,
            pendingSessionSends.filter((p) => p.sessionId === activeTier2Session.id),
          )
        : null,
    [activeTier2Session?.id, activeTier2Session?.name, transcripts, pendingSessionSends],
  );

  const activeMembers = useMemo<AgentSession[]>(() => {
    if (activeTeam) {
      return snapshot.sessions.filter((s) => s.teamId === activeTeam.id && s.kind !== "assistant" && s.kind !== "work");
    }
    if (activeGroup) {
      return resolveGroupMemberSessions(activeGroup, snapshot.sessions, snapshot.assistant?.session);
    }
    if (activeSolo) return [activeSolo];
    return [];
  }, [activeTeam, activeGroup, activeSolo, snapshot.sessions, snapshot.assistant?.session]);

  const activeSlackAssignments = useMemo(() => {
    const all = snapshot.localSlackAssignments ?? [];
    if (all.length === 0) return [];
    const memberIds = new Set(activeMembers.map((m) => m.id));
    return memberIds.size > 0 ? all.filter((a) => memberIds.has(a.targetSessionId)) : all;
  }, [snapshot.localSlackAssignments, activeMembers]);

  const disconnectedHosts = useMemo(
    () => collectDisconnectedHosts(snapshot.hosts),
    [snapshot.hosts],
  );

  const activePointPersonDetails = useMemo(() => {
    if (!activeTeam && !activeGroup) return undefined;
    return resolveConversationPointPersonDetails({
      conversationId: activeConvId,
      participants: activeMembers,
      overrideSessionId:
        workspace.pointPersonByConversation[activeConvId] ?? activeGroup?.pointPersonId,
      ranking: workspace.pointPersonRanking,
      harnessQuotas: snapshot.harnessQuotas,
      probingQuotaKeys: snapshot.probingQuotaKeys,
      disconnectedHosts,
    });
  }, [
    activeTeam,
    activeGroup,
    activeConvId,
    activeMembers,
    workspace,
    snapshot.harnessQuotas,
    snapshot.probingQuotaKeys,
    disconnectedHosts,
  ]);
  const activePointPerson = activePointPersonDetails?.effective;

  /** The team a row of the list belongs to: the team's own row, one of its agents, or its helpers. */
  const sidebarItemTeam = useCallback(
    (item: SidebarItem | undefined): Team | undefined => {
      if (item?.kind === "team") return item.team;
      if (item?.kind === "agent" || item?.kind === "team-helpers-header" || item?.kind === "helper") {
        return snapshot.teams.find((t) => t.id === item.teamId);
      }
      return undefined;
    },
    [snapshot.teams],
  );

  /** Opens "Add Teammate" for a team (the same dialog the older screen opens with `+`). */
  const openAddAgent = useCallback((team: Team) => {
    setPaletteOpen(false);
    setLegacyModal({ kind: "add-member", team });
  }, []);

  const activeArtifacts = useMemo(
    () => artifacts.filter((a) => a.conversationId === activeConvId),
    [artifacts, activeConvId],
  );

  // Build Tier 1 stream posts for the active conversation
  const activePosts = useMemo<StreamPostItem[]>(() => {
    const sessionsByProfile = new Map<string, AgentSession>();
    for (const s of snapshot.sessions) {
      if (s.boardProfile) sessionsByProfile.set(s.boardProfile.toLowerCase(), s);
    }
    const items: StreamPostItem[] = [];

    if (activeTeam || activeGroup) {
      const chan = normalizeChannel(activeTeam ? activeTeam.boardChannel : activeGroup!.boardChannel);
      const matchingThreads = threads
        .filter((th) => normalizeChannel(th.channel) === chan)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

      const settledSet = new Set(effectiveWorkspace.settledDecisionIds ?? []);
      for (const th of matchingThreads) {
        const cleanAuthor = th.authorLabel.toLowerCase().replace(/^@?(?:hq2\/)?/, "");
        const authorSession = th.isHuman
          ? undefined
          : (sessionsByProfile.get(cleanAuthor) ??
              snapshot.sessions.find((s) => s.name.toLowerCase() === cleanAuthor));
        const isOpenReq =
          th.labels?.status === "open" &&
          (th.labels?.request === "decision" || th.labels?.request === "question") &&
          !settledSet.has(th.id);
        const pendingRepliesForThread = (optimisticReplies[th.id] ?? []).filter((r) => r.pending);
        const latestPendingAnswer =
          isOpenReq && pendingRepliesForThread.length > 0
            ? pendingRepliesForThread[pendingRepliesForThread.length - 1]!.message.text
            : undefined;
        const starterName = threadStarterName(th, snapshot.sessions, myAccountIds);
        const starterIsMe = starterName === "You";
        const rootBy: BoardMessage["by"] = th.isHuman
          ? th.authorLabel.trim().toLowerCase() === "you"
            ? { name: "you" }
            : { handle: th.authorLabel }
          : { name: th.authorLabel, profile: th.authorLabel };
        items.push({
          id: th.id,
          message: {
            id: th.id,
            channel: th.channel,
            // Always show the real root message text — NEVER concatenate the latest reply preview under the root author (review 469 #1)!
            text: th.rootText ?? th.title,
            createdAt: th.createdAt,
            by: rootBy,
            labels: th.labels,
            replyCount: th.replyCount,
          },
          authorName: starterName,
          authorRole: authorSession?.role,
          authorSession,
          isMe: starterIsMe,
          isAgent: !starterIsMe && !th.isHuman,
          replyCount: th.replyCount + pendingRepliesForThread.length,
          isOpenRequest: isOpenReq,
          requestKind: isOpenReq ? "decision" : undefined,
          pendingAnswerText: latestPendingAnswer,
          unsettledRetry: isOpenReq && Boolean(unsettledDecisionRetries[th.id]),
        });
      }

      // Also show local posts (fetched via RPC or embedded in snapshot)
      const allLocal =
        localMessagesByConv[activeConvId] ?? workspace.localConversations[activeConvId]?.messages ?? [];
      const localMsgs = allLocal.filter((m) => !m.threadId);
      for (const m of localMsgs) {
        const replies = allLocal.filter((r) => r.threadId === m.id);
        items.push({
          id: m.id,
          message: m,
          authorName: messageAuthorName(m.by, snapshot.sessions, myAccountIds),
          isMe: isWrittenByMe(m.by, myAccountIds),
          isAgent: isAgentMessage(m.by, myAccountIds),
          replyCount: replies.length,
        });
      }

      // Append unmatched optimistic posts (1-to-1 correlated against independent server reads; astra 881 #1, 919)
      const serverPostsLite: ServerMessageLite[] = items.map((it) => ({
        id: it.id,
        text: it.message.text,
        isHuman: isHumanBoardMessage(it.message),
        authorHandle: it.message.by?.handle,
      }));
      const scopedOptPosts = optimisticPosts.filter(
        (opt) => opt.convId === activeConvId || normalizeChannel(opt.channel) === chan,
      );
      for (const opt of filterUnmatchedOptimisticEntries(
        scopedOptPosts,
        serverPostsLite,
        knownReceiptIdsRef.current,
        verifiedBoardAuthor,
      )) {
        items.push({
          id: opt.confirmedId ?? opt.tempId,
          message: opt.message,
          authorName: messageAuthorName(opt.message.by, snapshot.sessions, myAccountIds),
          isMe: isWrittenByMe(opt.message.by, myAccountIds),
          isAgent: isAgentMessage(opt.message.by, myAccountIds),
          replyCount: 0,
          pending: opt.pending,
        });
      }

      // Inline live permission/question requests for members of this team/group (Review/Answer button only!)
      for (const member of activeMembers) {
        for (const pending of liveRequestList(member, transcripts.get(member.id))) {
          const promptText =
            pending.kind === "question"
              ? pending.questions?.[0]?.question || pending.detail || pending.title
              : `Wants to run \`${pending.detail || pending.title}\``;
          items.push({
            id: `perm:${member.id}:${pending.id}`,
            message: {
              id: `perm:${member.id}:${pending.id}`,
              channel: chan,
              text: promptText,
              createdAt: pending.requestedAt,
              by: { name: member.name, profile: member.boardProfile },
            },
            authorName: member.name,
            authorRole: member.role,
            authorSession: member,
            isMe: false,
            isAgent: true,
            replyCount: 0,
            isOpenRequest: true,
            requestKind: pending.kind === "question" ? "question" : "permission",
            pendingInteraction: pending,
            sessionId: member.id,
          });
        }
      }
    } else if (activeSolo) {
      // Standalone Tier-1 conversation shows ONLY explicit conversation posts + live pending requests.
      // NEVER splice private Tier-2 session transcript items into the Tier-1 stream (review 469 #3)!
      const allSoloLocal =
        localMessagesByConv[activeConvId] ?? workspace.localConversations[activeConvId]?.messages ?? [];
      const localMsgs = allSoloLocal.filter((m) => !m.threadId);
      for (const m of localMsgs) {
        const replies = allSoloLocal.filter((r) => r.threadId === m.id);
        items.push({
          id: m.id,
          message: m,
          authorName: messageAuthorName(m.by, snapshot.sessions, myAccountIds),
          isMe: isWrittenByMe(m.by, myAccountIds),
          isAgent: isAgentMessage(m.by, myAccountIds),
          replyCount: replies.length,
        });
      }
      const soloServerLite: ServerMessageLite[] = items.map((it) => ({
        id: it.id,
        text: it.message.text,
        isHuman: isHumanBoardMessage(it.message),
        authorHandle: it.message.by?.handle,
      }));
      const scopedSoloOpt = optimisticPosts.filter((opt) => opt.convId === activeConvId);
      for (const opt of filterUnmatchedOptimisticEntries(
        scopedSoloOpt,
        soloServerLite,
        knownReceiptIdsRef.current,
        verifiedBoardAuthor,
      )) {
        items.push({
          id: opt.confirmedId ?? opt.tempId,
          message: opt.message,
          authorName: messageAuthorName(opt.message.by, snapshot.sessions, myAccountIds),
          isMe: isWrittenByMe(opt.message.by, myAccountIds),
          isAgent: isAgentMessage(opt.message.by, myAccountIds),
          replyCount: 0,
          pending: opt.pending,
        });
      }
      const soloPending =
        activeSolo.pendingInteraction ?? transcripts.get(activeSolo.id)?.pendingInteraction;
      if (soloPending) {
        const promptText =
          soloPending.kind === "question"
            ? soloPending.questions?.[0]?.question || soloPending.detail || soloPending.title
            : `Wants to run \`${soloPending.detail || soloPending.title}\``;
        items.push({
          id: `perm:${activeSolo.id}:${soloPending.id}`,
          message: {
            id: `perm:${activeSolo.id}:${soloPending.id}`,
            channel: activeConvId,
            text: promptText,
            createdAt: soloPending.requestedAt,
            by: { name: activeSolo.name, profile: activeSolo.boardProfile },
          },
          authorName: activeSolo.name,
          authorSession: activeSolo,
          isMe: false,
          isAgent: true,
          replyCount: 0,
          isOpenRequest: true,
          requestKind: soloPending.kind === "question" ? "question" : "permission",
          pendingInteraction: soloPending,
          sessionId: activeSolo.id,
        });
      }
    } else if (target.kind === "assistant") {
      const asstSession = snapshot.assistant?.session;
      const tr = asstSession ? transcripts.get(asstSession.id) : undefined;
      if (tr) {
        // Rows need distinct ids even when a stream from an older daemon repeats one (e.g. `u-241` after a restart).
        for (const it of withDistinctIds(tr.items)) {
          if (it.kind === "user") {
            const id = `asst-u:${it.id}`;
            items.push({
              id,
              message: {
                id,
                channel: "assistant",
                text: it.text,
                createdAt: it.timestamp ?? new Date().toISOString(),
                by: { name: "you" },
              },
              authorName: "You",
              isMe: true,
              isAgent: false,
              replyCount: 0,
            });
          } else if (it.kind === "assistant" && it.text.trim()) {
            const id = `asst-a:${it.id}`;
            items.push({
              id,
              message: {
                id,
                channel: "assistant",
                text: it.text,
                createdAt: it.timestamp ?? new Date().toISOString(),
                by: { profile: "hq2", name: "hq2" },
              },
              authorName: "hq2",
              authorSession: asstSession,
              isMe: false,
              isAgent: true,
              replyCount: 0,
            });
          }
        }
      }
      for (const opt of filterUnmatchedOptimisticEntries(
        optimisticPosts.filter((o) => o.convId === ASSISTANT_CONV_ID),
        assistantServerLite(tr),
      )) {
        items.push({
          id: opt.tempId,
          message: opt.message,
          authorName: "You",
          isMe: true,
          isAgent: false,
          replyCount: 0,
          pending: opt.pending,
        });
      }
    }

    return items;
  }, [activeTeam, activeGroup, activeSolo, target.kind, threads, localMessagesByConv, workspace.localConversations, effectiveWorkspace.settledDecisionIds, activeConvId, activeMembers, transcripts, snapshot.sessions, snapshot.assistant?.session, optimisticPosts, optimisticReplies, unsettledDecisionRetries, humanHandles, myAccountIds, verifiedBoardAuthor]);

  // ---- The team (or group) page: agents waiting for the human, then threads, then the folded agent messages ----
  const activePageChannel = activeTeam?.boardChannel ?? activeGroup?.boardChannel ?? null;
  const settledIdSet = useMemo(
    () => new Set(effectiveWorkspace.settledDecisionIds ?? []),
    [effectiveWorkspace.settledDecisionIds],
  );
  // Threads that ask the human for a decision and have not been answered.
  const openRequestIds = useMemo(() => {
    const ids = new Set<string>();
    for (const th of threads) {
      const labels = th.labels ?? {};
      if (labels.status !== "open") continue;
      const isRequest =
        labels.request === "decision" ||
        labels.request === "question" ||
        normalizeChannel(th.channel) === "decisions";
      if (isRequest && !settledIdSet.has(th.id)) ids.add(th.id);
    }
    return ids;
  }, [threads, settledIdSet]);
  const openRequestIdsRef = useRef(openRequestIds);
  openRequestIdsRef.current = openRequestIds;
  useEffect(() => {
    if (dialog?.kind === "review") {
      const k = `review:${dialog.request.interaction.id}`;
      if (!seenOpenedRequestKeysRef.current.has(k)) {
        seenOpenedRequestKeysRef.current.add(k);
        trackAnalytics({
          type: "request.lifecycle",
          stage: "opened",
          requestKind: dialog.request.interaction.kind,
          sessionId: dialog.request.sessionId,
        });
      }
    } else if (dialog?.kind === "work-cleanup") {
      const k =
        dialog.request.host && dialog.request.host !== "local"
          ? `work-cleanup:${dialog.request.host}:${dialog.request.id}`
          : `work-cleanup:${dialog.request.id}`;
      if (!seenOpenedRequestKeysRef.current.has(k)) {
        seenOpenedRequestKeysRef.current.add(k);
        trackAnalytics({
          type: "request.lifecycle",
          stage: "opened",
          requestKind: "work_cleanup",
          sessionId: dialog.request.workSessionId,
          teamId: dialog.request.teamId,
        });
      }
    } else if (dialog?.kind === "assistant-code-edit") {
      const k = `assistant-edit:${dialog.request.id}`;
      if (!seenOpenedRequestKeysRef.current.has(k)) {
        seenOpenedRequestKeysRef.current.add(k);
        trackAnalytics({
          type: "request.lifecycle",
          stage: "opened",
          requestKind: "assistant_edit",
        });
      }
    } else if (dialog?.kind === "notification-auth") {
      const k = `notify-auth:${dialog.request.id}`;
      if (!seenOpenedRequestKeysRef.current.has(k)) {
        seenOpenedRequestKeysRef.current.add(k);
        trackAnalytics({
          type: "request.lifecycle",
          stage: "opened",
          requestKind: "notify_auth",
          sessionId: dialog.request.sessionId,
        });
      }
    }
    const decisionTid =
      answeringRequest?.threadId ??
      (sidePanel?.kind === "thread" && openRequestIdsRef.current.has(sidePanel.threadId)
        ? sidePanel.threadId
        : null);
    if (decisionTid) {
      const k = `decision:${decisionTid}`;
      if (!seenOpenedRequestKeysRef.current.has(k)) {
        seenOpenedRequestKeysRef.current.add(k);
        openedRequestAtRef.current.set(decisionTid, Date.now());
        trackAnalytics({
          type: "request.lifecycle",
          stage: "opened",
          requestKind: "decision",
          threadId: decisionTid,
        });
      }
    }
  }, [dialog, answeringRequest?.threadId, sidePanel, trackAnalytics]);
  const settleAnsweredThread = useCallback(
    async (
      threadId: string,
      opts?: { convId?: string; isRetry?: boolean },
    ): Promise<boolean> => {
      const convId = opts?.convId ?? activeConvIdRef.current;
      noteActivityClearedByYou(`decision:${threadId}`, `thread:${threadId}`);
      setUnsettledDecisionRetries((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      setLocalSettledDecisions((prev) => {
        if (prev.has(threadId)) return prev;
        const next = new Set(prev);
        next.add(threadId);
        return next;
      });
      const persist = backend.markDecisionSettled?.bind(backend);
      if (!persist) return true;
      try {
        if (opts?.isRetry) {
          await persist(threadId);
        } else {
          try {
            await persist(threadId);
          } catch {
            await persist(threadId);
          }
        }
        if (opts?.isRetry) {
          pushToast("info", "Decision settled.");
        }
        const openedAt = openedRequestAtRef.current.get(threadId);
        openedRequestAtRef.current.delete(threadId);
        const cachedCreatedAt = threadCache[threadId]?.root.createdAt;
        const createdMs = cachedCreatedAt ? Date.parse(cachedCreatedAt) : NaN;
        trackAnalytics({
          type: "request.lifecycle",
          stage: "answered",
          requestKind: "decision",
          outcome: "answered",
          threadId,
          waitMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : undefined,
          openToAnswerMs: openedAt !== undefined ? Math.max(0, Date.now() - openedAt) : undefined,
        });
        return true;
      } catch {
        setLocalSettledDecisions((prev) => {
          if (!prev.has(threadId)) return prev;
          const next = new Set(prev);
          next.delete(threadId);
          return next;
        });
        setUnsettledDecisionRetries((prev) => ({
          ...prev,
          [threadId]: {
            threadId,
            convId,
            label: "Answer sent — press Enter to retry marking as answered",
          },
        }));
        pushToast(
          "warn",
          "Your answer was sent, but hq2 could not record the request as answered. Press Enter to retry without posting again.",
        );
        return false;
      }
    },
    [backend, pushToast],
  );
  const teamPageData = useMemo(() => {
    if (!activePageChannel) return null;
    const chan = normalizeChannel(activePageChannel);
    const boardIds = new Set<string>();
    const pageThreads: BoardThreadSummary[] = [];
    for (const th of threads) {
      if (normalizeChannel(th.channel) !== chan) continue;
      boardIds.add(th.id);
      pageThreads.push(th);
    }
    // Posts that are not on the Board listing: local conversations and messages still being sent.
    const allLocal =
      localMessagesByConv[activeConvId] ?? workspace.localConversations[activeConvId]?.messages ?? [];
    const requests: TeamRequestRow[] = [];
    const sendingIds = new Set<string>();
    for (const post of activePosts) {
      if (post.pendingInteraction && post.sessionId) {
        const pending = post.pendingInteraction;
        requests.push({
          kind: "request",
          id: post.id,
          sessionId: post.sessionId,
          interactionId: pending.id,
          agentName: post.authorName,
          requestKind: pending.kind === "question" ? "question" : "permission",
          text:
            pending.kind === "question"
              ? pending.questions?.[0]?.question || pending.detail || pending.title
              : `wants to run: ${pending.detail || pending.title}`,
          requestedAt: pending.requestedAt,
        });
        continue;
      }
      if (post.pending) sendingIds.add(post.id);
      if (boardIds.has(post.id)) continue;
      const replies = allLocal.filter((m) => m.threadId === post.id);
      const latest = replies.at(-1);
      const profile = post.message.by?.profile;
      const latestAuthorLabel = latest
        ? latest.by?.profile
          ? `@${latest.by.profile}`
          : latest.by?.handle ?? latest.by?.name ?? "human"
        : undefined;
      pageThreads.push({
        id: post.id,
        channel: chan,
        title: (post.message.text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim().slice(0, 96),
        rootText: post.message.text,
        preview: (latest?.text ?? post.message.text).replace(/\s+/g, " ").trim().slice(0, 140),
        authorLabel: profile ? `@${profile}` : (post.message.by?.handle ?? post.message.by?.name ?? "human"),
        ...(post.message.by ? { authorBy: post.message.by } : {}),
        ...(latestAuthorLabel ? { latestAuthorLabel } : {}),
        ...(latest?.by ? { latestAuthorBy: latest.by } : {}),
        isHuman: !profile && (post.isMe ?? post.authorName.toLowerCase() === "you"),
        labels: post.message.labels ?? {},
        replyCount: Math.max(post.replyCount, replies.length),
        createdAt: post.message.createdAt,
        updatedAt: latest?.createdAt ?? post.message.createdAt,
      });
    }
    const page = buildTeamPage({
      threads: pageThreads,
      channel: chan,
      readState,
      sessions: snapshot.sessions,
      humanHandles,
      myAccountIds,
      settledIds: settledIdSet,
      foldExpanded: Boolean(foldExpandedByConv[activeConvId]),
    });
    if (activeTeam) {
      for (const s of snapshot.sessions) {
        if (s.kind !== "work" || !s.work || s.teamId !== activeTeam.id) continue;
        const list =
          s.pendingInteractions && s.pendingInteractions.length > 0
            ? s.pendingInteractions
            : s.pendingInteraction
              ? [s.pendingInteraction]
              : [];
        for (const pending of list) {
          requests.push({
            kind: "request",
            id: `work-req:${s.id}:${pending.id}`,
            sessionId: s.id,
            interactionId: pending.id,
            agentName: `helper "${s.work.title}"`,
            requestKind: pending.kind === "question" ? "question" : "permission",
            text:
              pending.kind === "question"
                ? pending.questions?.[0]?.question || pending.detail || pending.title
                : `wants to run: ${pending.detail || pending.title}`,
            requestedAt: pending.requestedAt,
          });
        }
      }
    }
    const items: TeamPageItem[] = [...requests, ...page.rows];
    return { page, items, sendingIds, pageThreads };
  }, [
    activePageChannel,
    threads,
    activePosts,
    localMessagesByConv,
    workspace.localConversations,
    activeConvId,
    readState,
    snapshot.sessions,
    humanHandles,
    myAccountIds,
    settledIdSet,
    foldExpandedByConv,
  ]);
  const teamItems = teamPageData?.items ?? EMPTY_TEAM_ITEMS;
  // Local conversations are not in the Board listing; record their unchanged threads as seen too.
  const pageThreadsForSeed = teamPageData?.pageThreads;
  useEffect(() => {
    if (pageThreadsForSeed && pageThreadsForSeed.length > 0) {
      updateReadState((prev) => seedReadMarks(prev, pageThreadsForSeed));
    }
  }, [pageThreadsForSeed, updateReadState]);
  const teamSelIdx = useMemo(() => {
    const id = teamSelByConv[activeConvId];
    const idx = id ? teamItems.findIndex((item) => item.id === id) : -1;
    if (idx >= 0) return idx;
    return defaultTeamItemIndex(teamItems);
  }, [teamSelByConv, activeConvId, teamItems]);
  // Default selection is the latest-started thread (bottom, right above the composer). Once pinned by id it stays
  // stable while background updates arrive; if a non-thread item was auto-pinned before threads loaded and the user
  // hasn't manually moved selection, move to the latest-started thread once threads appear.
  const pinnedTeamSel = teamSelByConv[activeConvId];
  useEffect(() => {
    if (!activePageChannel || teamItems.length === 0) return;
    const pinnedItem = pinnedTeamSel ? teamItems.find((item) => item.id === pinnedTeamSel) : undefined;
    if (pinnedItem) {
      const hasThread = teamItems.some((item) => item.kind === "thread");
      if (pinnedItem.kind === "thread" || !hasThread || teamSelChosenRef.current[activeConvId]) {
        return;
      }
    }
    const defaultItem = teamItems[defaultTeamItemIndex(teamItems)];
    if (!defaultItem) return;
    const nextId = defaultItem.id;
    setTeamSelByConv((prev) => (prev[activeConvId] === nextId ? prev : { ...prev, [activeConvId]: nextId }));
  }, [activePageChannel, teamItems, pinnedTeamSel, activeConvId]);
  const teamItemsRef = useRef(teamItems);
  teamItemsRef.current = teamItems;
  const teamSelIdxRef = useRef(teamSelIdx);
  teamSelIdxRef.current = teamSelIdx;
  /** True when the right side is a team's or group's list of threads (no thread open, no agent view). */
  const onTeamPage = Boolean(activePageChannel) && sidePanel?.kind !== "thread";

  // Draft destination keys (kept in refs so async send completion/failure ALWAYS targets
  // the original destination and NEVER overwrites a different channel/thread composer!)
  const mainDraftKey = answeringRequest
    ? `answer:${answeringRequest.threadId}`
    : isHelperWithThread && activeTier2Session && helperThreadId
      ? `thread:${activeTier2Session.id}:${helperThreadId}`
      : target.kind === "session"
        ? `session:${target.sessionId}`
        : `conv:${activeConvId}`;
  const threadDraftKey =
    sidePanel?.kind === "thread"
      ? `thread:${isHelperWithThread && activeTier2Session ? activeTier2Session.id : activeConvId}:${sidePanel.threadId}`
      : "";
  const activeMainDraftKeyRef = useRef(mainDraftKey);
  activeMainDraftKeyRef.current = mainDraftKey;
  const activeThreadDraftKeyRef = useRef(threadDraftKey);
  activeThreadDraftKeyRef.current = threadDraftKey;

  // Live composer audience resolvers (invoked locally inside PromptBox so typing never re-renders root)
  const resolveMainAudience = useCallback(
    (draftText: string) =>
      resolveComposerAudience({
        target,
        draft: draftText,
        isThread: false,
        snapshot,
        workspace,
        answeringLabel: answeringRequest?.label,
      }),
    [target, snapshot, workspace, answeringRequest],
  );

  const activeThreadDecisionAuthorProfile = useMemo(() => {
    if (sidePanel?.kind !== "thread") return undefined;
    const tid = sidePanel.threadId;
    const summ = threads.find((th) => th.id === tid);
    const root =
      threadCache[tid]?.root ??
      (summ
        ? {
            channel: summ.channel,
            labels: summ.labels,
            by: summ.isHuman ? undefined : { profile: summ.authorLabel.replace(/^@?(?:hq2\/)?/, "") },
          }
        : undefined);
    return threadDecisionAuthorProfile(tid, root, workspace);
  }, [sidePanel, threads, threadCache, workspace]);

  const resolveThreadAudience = useCallback(
    (draftText: string) => {
      // A thread that asks the human for a decision: the daemon delivers the unmentioned reply to the asker.
      const base = resolveComposerAudience({
        target,
        draft: draftText,
        isThread: true,
        activeThreadId: sidePanel?.kind === "thread" ? sidePanel.threadId : undefined,
        snapshot,
        workspace,
        decisionAuthorProfile: activeThreadDecisionAuthorProfile,
      });
      if (sidePanel?.kind !== "thread") return base;
      const pendingSettle = unsettledDecisionRetries[sidePanel.threadId];
      if (pendingSettle && !draftText.trim()) {
        return {
          label: pendingSettle.label,
          compactLabel: "↵ retry marking answered",
          guestInvites: [],
          tone: "warn" as const,
        };
      }
      // The thread's title is in the header of the view, so the label only says what sending does and who answers.
      return base;
    },
    [target, snapshot, workspace, sidePanel, unsettledDecisionRetries, activeThreadDecisionAuthorProfile],
  );

  // Inline `@` mention & `/` slash-command completions (run locally inside PromptBox)
  const computeCompletions = useCallback(
    (text: string): PromptCompletionItem[] => {
      if (text.startsWith("/") && !text.includes(" ")) {
        const q = text.toLowerCase();
        // Once the user has typed an exact slash command (e.g. `/control`), close completions so Enter executes immediately!
        if (SLASH_COMMANDS.some((c) => c.label === q)) return [];
        return SLASH_COMMANDS.filter((c) => c.label.startsWith(q));
      }
      const m = text.match(/(?:^|\s)@([a-zA-Z0-9_/-]*)$/);
      if (!m) return [];
      const q = (m[1] ?? "").toLowerCase();
      const memberIds = new Set(activeMembers.map((x) => x.id));
      const teamsById = new Map(snapshot.teams.map((t) => [t.id, t]));
      const out: PromptCompletionItem[] = [];
      if ("all".startsWith(q)) {
        out.push({ id: "m-all", label: "@all", detail: "everyone in this conversation", insertText: "@all " });
      }
      for (const s of snapshot.sessions) {
        if (s.desiredState !== "running" || s.kind === "work") continue;
        const handle = s.kind === "assistant" ? "hq2" : (s.boardProfile ?? s.name);
        if (!handle.toLowerCase().includes(q) && !s.name.toLowerCase().includes(q)) continue;
        const isMember = memberIds.has(s.id);
        const homeTeam = s.teamId ? teamsById.get(s.teamId) : undefined;
        const detail = isMember
          ? formatHumanStatus(s.status)
          : s.kind === "assistant"
            ? "invite hq2 assistant (guest)"
            : `invite from ${homeTeam ? `#${homeTeam.name}` : "standalone"} · ${s.host}`;
        out.push({
          id: `m-${s.id}`,
          label: `@${s.kind === "assistant" ? "hq2" : s.name}`,
          detail,
          insertText: s.kind === "assistant" ? "@hq2 " : `@hq2/${handle} `,
        });
      }
      return out.slice(0, 6);
    },
    [activeMembers, snapshot.sessions, snapshot.teams],
  );

  const readLiveDraft = useCallback((isPanel: boolean): string => {
    const handle = isPanel ? panelPromptRef.current : mainPromptRef.current;
    if (handle) return handle.getText();
    const key = isPanel ? activeThreadDraftKeyRef.current : activeMainDraftKeyRef.current;
    return key ? (draftsRef.current[key] ?? "") : "";
  }, []);

  // ── Keyboard-only Jev mention recommendations (team composers only; zero extra rows) ────────
  const teamEligibleMembersCount = useMemo(
    () => (activeTeam ? activeMembers.filter(isEligibleMentionMember).length : 0),
    [activeTeam, activeMembers],
  );
  const teamEligibleRosterKey = useMemo(
    () =>
      activeTeam ? computeEligibleMentionRosterKey(activeMembers, activePointPerson?.id) : "",
    [activeTeam, activeMembers, activePointPerson?.id],
  );
  const mentionSuggestFeatureEnabled = Boolean(
    snapshot.mentionSuggestionsEnabled === true &&
      snapshot.mentionSuggestionsHasKey === true &&
      backend.suggestMention,
  );
  const mentionSuggestTelemetryAllowed = Boolean(
    snapshot.mentionSuggestionsEnabled === true && snapshot.mentionSuggestionsHasKey === true,
  );
  const mentionSuggestTelemetryAllowedRef = useRef(mentionSuggestTelemetryAllowed);
  mentionSuggestTelemetryAllowedRef.current = mentionSuggestTelemetryAllowed;
  const mainMentionContext = useMemo<MentionSuggestContext | null>(() => {
    if (
      !mentionSuggestFeatureEnabled ||
      target.kind !== "team" ||
      !activeTeam ||
      answeringRequest ||
      teamEligibleMembersCount < 2
    ) {
      return null;
    }
    return {
      teamId: activeTeam.id,
      conversationId: activeConvId,
      eligibleRosterKey: teamEligibleRosterKey,
    };
  }, [
    mentionSuggestFeatureEnabled,
    target.kind,
    activeTeam,
    answeringRequest,
    teamEligibleMembersCount,
    activeConvId,
    teamEligibleRosterKey,
  ]);
  const panelMentionContext = useMemo<MentionSuggestContext | null>(() => {
    if (
      !mentionSuggestFeatureEnabled ||
      sidePanel?.kind !== "thread" ||
      target.kind !== "team" ||
      !activeTeam ||
      isHelperWithThread ||
      activeThreadDecisionAuthorProfile ||
      teamEligibleMembersCount < 2
    ) {
      return null;
    }
    return {
      teamId: activeTeam.id,
      conversationId: activeConvId,
      threadId: sidePanel.threadId,
      eligibleRosterKey: teamEligibleRosterKey,
    };
  }, [
    mentionSuggestFeatureEnabled,
    sidePanel,
    target.kind,
    activeTeam,
    isHelperWithThread,
    activeThreadDecisionAuthorProfile,
    teamEligibleMembersCount,
    activeConvId,
    teamEligibleRosterKey,
  ]);

  const mentionCtxRef = useRef<{
    main: MentionSuggestContext | null;
    panel: MentionSuggestContext | null;
  }>({ main: mainMentionContext, panel: panelMentionContext });
  mentionCtxRef.current = { main: mainMentionContext, panel: panelMentionContext };

  const computeCompletionsRef = useRef(computeCompletions);
  computeCompletionsRef.current = computeCompletions;

  const [mentionHints, setMentionHints] = useState<{
    main: ActiveMentionHint | null;
    panel: ActiveMentionHint | null;
  }>({ main: null, panel: null });

  const mentionSlotsRef = useRef<{ main: MentionSlotState; panel: MentionSlotState }>({
    main: createEmptyMentionSlot(),
    panel: createEmptyMentionSlot(),
  });

  const recordMentionTelemetry = useCallback(
    (
      type: AnalyticsMentionHintEventType,
      meta: { targetKind: "all" | "peer"; confidence: number; latencyMs: number },
    ) => {
      if (!mentionSuggestTelemetryAllowedRef.current) return;
      trackAnalytics({
        type,
        targetKind: meta.targetKind,
        confidenceBucket: bucketMentionConfidence(meta.confidence),
        latencyMs: meta.latencyMs,
      });
    },
    [trackAnalytics],
  );

  const setSlotVisibleHint = useCallback(
    (slotName: "main" | "panel", next: ActiveMentionHint | null) => {
      const slot = mentionSlotsRef.current[slotName];
      const prev = slot.visibleHint;
      slot.visibleHint = next;
      if (prev === null && next === null) return;
      setMentionHints((cur) => {
        if (cur[slotName] === next) return cur;
        return { ...cur, [slotName]: next };
      });
    },
    [],
  );

  const invalidateMentionSlot = useCallback(
    (
      slotName: "main" | "panel",
      opts?: { resetDraftTracking?: boolean; clearPendingTelemetry?: boolean; nextDraftKey?: string },
    ) => {
      const slot = mentionSlotsRef.current[slotName];
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.requestSeq += 1;
      setSlotVisibleHint(slotName, null);
      if (opts?.clearPendingTelemetry) {
        slot.lastShown = null;
      }
      if (opts?.resetDraftTracking) {
        slot.draftKey = opts.nextDraftKey ?? "";
        slot.draftRev = 0;
        slot.dismissedRev = null;
        slot.lastShown = null;
      }
    },
    [setSlotVisibleHint],
  );

  // Drop stale timers/hints on destination switch, roster change, decision reply, or key/setting removal
  useEffect(() => {
    const slot = mentionSlotsRef.current.main;
    const keyChanged = slot.draftKey !== mainDraftKey;
    if (keyChanged) {
      invalidateMentionSlot("main", { resetDraftTracking: true, nextDraftKey: mainDraftKey });
      return;
    }
    if (!mentionSuggestTelemetryAllowed) {
      invalidateMentionSlot("main", { clearPendingTelemetry: true });
      return;
    }
    const curHint = slot.visibleHint;
    if (
      !mainMentionContext ||
      (curHint && curHint.eligibleRosterKey !== mainMentionContext.eligibleRosterKey)
    ) {
      invalidateMentionSlot("main");
    } else if (slot.timer !== null) {
      // Roster changed while debounce or request was active — drop stale pending work
      invalidateMentionSlot("main");
    }
  }, [
    mainDraftKey,
    mainMentionContext,
    mentionSuggestTelemetryAllowed,
    teamEligibleRosterKey,
    invalidateMentionSlot,
  ]);

  useEffect(() => {
    const slot = mentionSlotsRef.current.panel;
    const keyChanged = slot.draftKey !== threadDraftKey;
    if (keyChanged) {
      invalidateMentionSlot("panel", { resetDraftTracking: true, nextDraftKey: threadDraftKey });
      return;
    }
    if (!mentionSuggestTelemetryAllowed) {
      invalidateMentionSlot("panel", { clearPendingTelemetry: true });
      return;
    }
    const curHint = slot.visibleHint;
    if (
      !panelMentionContext ||
      (curHint && curHint.eligibleRosterKey !== panelMentionContext.eligibleRosterKey)
    ) {
      invalidateMentionSlot("panel");
    } else if (slot.timer !== null) {
      invalidateMentionSlot("panel");
    }
  }, [
    threadDraftKey,
    panelMentionContext,
    mentionSuggestTelemetryAllowed,
    teamEligibleRosterKey,
    invalidateMentionSlot,
  ]);

  useEffect(
    () => () => {
      for (const slotName of ["main", "panel"] as const) {
        const t = mentionSlotsRef.current[slotName].timer;
        if (t !== null) {
          clearTimeout(t);
          mentionSlotsRef.current[slotName].timer = null;
        }
      }
    },
    [],
  );

  const scheduleMentionSuggestForSlot = useCallback(
    (slotName: "main" | "panel", draftKey: string, nextText: string) => {
      const slot = mentionSlotsRef.current[slotName];
      if (slot.draftKey !== draftKey) {
        slot.draftKey = draftKey;
        slot.draftRev = 0;
        slot.dismissedRev = null;
        slot.lastShown = null;
      }
      slot.draftRev += 1;
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.requestSeq += 1;
      // Typing any edit (including `@`) hides any currently displayed hint immediately.
      setSlotVisibleHint(slotName, null);

      const ctx = mentionCtxRef.current[slotName];
      if (!ctx || !backend.suggestMention) return;
      if (inFlightSendKeysRef.current.has(draftKey)) return;
      if (!isMentionSuggestDraftEligible(nextText)) return;
      if (computeCompletionsRef.current(nextText).length > 0) return;

      const capturedDraftKey = draftKey;
      const capturedDraftRev = slot.draftRev;
      const capturedReqSeq = slot.requestSeq;
      const capturedRosterKey = ctx.eligibleRosterKey;
      const capturedText = nextText;

      slot.timer = setTimeout(() => {
        slot.timer = null;
        const liveCtx = mentionCtxRef.current[slotName];
        const prompt = slotName === "panel" ? panelPromptRef.current : mainPromptRef.current;
        if (
          !liveCtx ||
          !backend.suggestMention ||
          slot.draftKey !== capturedDraftKey ||
          slot.draftRev !== capturedDraftRev ||
          slot.requestSeq !== capturedReqSeq ||
          slot.dismissedRev === capturedDraftRev ||
          liveCtx.eligibleRosterKey !== capturedRosterKey ||
          inFlightSendKeysRef.current.has(capturedDraftKey) ||
          prompt?.hasCompletions()
        ) {
          return;
        }
        const liveText = prompt ? prompt.getText() : (draftsRef.current[capturedDraftKey] ?? "");
        if (liveText !== capturedText || !isMentionSuggestDraftEligible(liveText)) {
          return;
        }

        void backend
          .suggestMention({
            teamId: liveCtx.teamId,
            conversationId: liveCtx.conversationId,
            ...(liveCtx.threadId ? { threadId: liveCtx.threadId } : {}),
            draft: capturedText,
          })
          .then((res) => {
            if (!res) return;
            const afterCtx = mentionCtxRef.current[slotName];
            const afterPrompt = slotName === "panel" ? panelPromptRef.current : mainPromptRef.current;
            const afterText = afterPrompt
              ? afterPrompt.getText()
              : (draftsRef.current[capturedDraftKey] ?? "");
            if (
              !afterCtx ||
              slot.draftKey !== capturedDraftKey ||
              slot.draftRev !== capturedDraftRev ||
              slot.requestSeq !== capturedReqSeq ||
              slot.dismissedRev === capturedDraftRev ||
              afterCtx.eligibleRosterKey !== capturedRosterKey ||
              res.eligibleRosterKey !== capturedRosterKey ||
              inFlightSendKeysRef.current.has(capturedDraftKey) ||
              afterPrompt?.hasCompletions() ||
              afterText !== capturedText ||
              !isMentionSuggestDraftEligible(afterText)
            ) {
              return;
            }
            const nextHint: ActiveMentionHint = {
              ...res,
              draftKey: capturedDraftKey,
              draftRev: capturedDraftRev,
              requestSeq: capturedReqSeq,
              shownRecorded: false,
            };
            // `mention_hint_shown` and `slot.lastShown` are recorded only once PromptBox actually paints the hint.
            setSlotVisibleHint(slotName, nextHint);
          })
          .catch(() => {
            // Silent fail-closed on suggestion errors
          });
      }, MENTION_SUGGEST_DEBOUNCE_MS);
    },
    [backend, setSlotVisibleHint],
  );

  const handleMentionHintVisibilityChange = useCallback(
    (slotName: "main" | "panel", visible: boolean, paintedHint: MentionSuggestionResult | null) => {
      if (!visible || !paintedHint || !mentionSuggestTelemetryAllowedRef.current) return;
      const slot = mentionSlotsRef.current[slotName];
      const active = slot.visibleHint;
      if (!active || active !== paintedHint || active.shownRecorded) return;
      active.shownRecorded = true;
      slot.lastShown = {
        draftKey: active.draftKey,
        targetKind: active.kind,
        confidence: active.confidence,
        latencyMs: active.latencyMs,
        outcomeRecorded: false,
      };
      recordMentionTelemetry("mention_hint_shown", {
        targetKind: active.kind,
        confidence: active.confidence,
        latencyMs: active.latencyMs,
      });
    },
    [recordMentionTelemetry],
  );

  const handleMainMentionHintVisibilityChange = useCallback(
    (visible: boolean, hint: MentionSuggestionResult | null) => {
      handleMentionHintVisibilityChange("main", visible, hint);
    },
    [handleMentionHintVisibilityChange],
  );

  const handlePanelMentionHintVisibilityChange = useCallback(
    (visible: boolean, hint: MentionSuggestionResult | null) => {
      handleMentionHintVisibilityChange("panel", visible, hint);
    },
    [handleMentionHintVisibilityChange],
  );

  const handleMainUserDraftEdit = useCallback(
    (draftKey: string, nextText: string) => {
      handleUserDraftEdit(draftKey, nextText);
      scheduleMentionSuggestForSlot("main", draftKey, nextText);
    },
    [handleUserDraftEdit, scheduleMentionSuggestForSlot],
  );

  const handlePanelUserDraftEdit = useCallback(
    (draftKey: string, nextText: string) => {
      handleUserDraftEdit(draftKey, nextText);
      scheduleMentionSuggestForSlot("panel", draftKey, nextText);
    },
    [handleUserDraftEdit, scheduleMentionSuggestForSlot],
  );

  const acceptMentionHint = useCallback(
    (slotName: "main" | "panel"): boolean => {
      const slot = mentionSlotsRef.current[slotName];
      const hint = slot.visibleHint;
      const liveCtx = mentionCtxRef.current[slotName];
      const prompt = slotName === "panel" ? panelPromptRef.current : mainPromptRef.current;
      if (
        !hint ||
        !liveCtx ||
        !prompt ||
        !prompt.hasVisibleMentionHint() ||
        slot.draftKey !== hint.draftKey ||
        slot.draftRev !== hint.draftRev ||
        hint.eligibleRosterKey !== liveCtx.eligibleRosterKey ||
        inFlightSendKeysRef.current.has(hint.draftKey)
      ) {
        return false;
      }
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.requestSeq += 1;
      slot.draftRev += 1;
      setSlotVisibleHint(slotName, null);
      prompt.prependPrefix(hint.insertText);
      if (slot.lastShown && slot.lastShown.draftKey === hint.draftKey && !slot.lastShown.outcomeRecorded) {
        slot.lastShown.outcomeRecorded = true;
      }
      recordMentionTelemetry("mention_hint_accepted", {
        targetKind: hint.kind,
        confidence: hint.confidence,
        latencyMs: hint.latencyMs,
      });
      return true;
    },
    [recordMentionTelemetry, setSlotVisibleHint],
  );

  const dismissMentionHint = useCallback(
    (slotName: "main" | "panel"): boolean => {
      const slot = mentionSlotsRef.current[slotName];
      const hint = slot.visibleHint;
      const prompt = slotName === "panel" ? panelPromptRef.current : mainPromptRef.current;
      if (!hint || !prompt || !prompt.hasVisibleMentionHint()) return false;
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.requestSeq += 1;
      slot.dismissedRev = slot.draftRev;
      setSlotVisibleHint(slotName, null);
      if (slot.lastShown && slot.lastShown.draftKey === hint.draftKey && !slot.lastShown.outcomeRecorded) {
        slot.lastShown.outcomeRecorded = true;
      }
      recordMentionTelemetry("mention_hint_dismissed", {
        targetKind: hint.kind,
        confidence: hint.confidence,
        latencyMs: hint.latencyMs,
      });
      return true;
    },
    [recordMentionTelemetry, setSlotVisibleHint],
  );

  const settleMentionOnSubmit = useCallback(
    (slotName: "main" | "panel", submittedKey: string, submittedText: string) => {
      const slot = mentionSlotsRef.current[slotName];
      const shown = slot.lastShown;
      if (
        mentionSuggestTelemetryAllowedRef.current &&
        shown &&
        shown.draftKey === submittedKey &&
        !shown.outcomeRecorded
      ) {
        shown.outcomeRecorded = true;
        const eventType: AnalyticsMentionHintEventType = draftHasExplicitMention(submittedText)
          ? "mention_hint_overridden"
          : "mention_hint_ignored";
        recordMentionTelemetry(eventType, {
          targetKind: shown.targetKind,
          confidence: shown.confidence,
          latencyMs: shown.latencyMs,
        });
      }
      invalidateMentionSlot(slotName, { resetDraftTracking: true, nextDraftKey: submittedKey });
    },
    [invalidateMentionSlot, recordMentionTelemetry],
  );

  // Actions: open focused view for artifact, open tmux Panes, Take control
  const handleOpenArtifactBrowser = useCallback(
    async (
      ref: string,
      revision?: number,
      opts?: {
        view?: ArtifactCardAction["kind"];
        target?: string;
        quote?: string;
        occurrence?: number;
        noteId?: string;
        threadMessageId?: string;
      },
    ) => {
      if (!backend.openArtifactUrl) {
        pushToast("warn", "Artifact browser viewer requires the updated hq2d daemon.");
        return;
      }
      try {
        const res = await backend.openArtifactUrl(ref, revision, opts);
        if (res.reusedTab) {
          pushToast("info", `Switched ide2 review tab to ${res.ref}.`);
          return;
        }
        const opened = backend.openUrlInBrowser ? backend.openUrlInBrowser(res.url) : false;
        if (!opened) {
          pushToast("info", `Artifact URL: ${res.url}`);
          return;
        }
        if (res.usedIde2) {
          pushToast("info", `Opened ${res.ref} in ide2.`);
        } else if (opts?.view === "preview" || opts?.view === "link") {
          pushToast("info", `Opened ${res.ref} in browser.`);
        } else {
          pushToast("info", `Opened ${res.ref} in hq2 built-in viewer (ide2 not found).`);
        }
      } catch (err) {
        pushToast("error", err instanceof Error ? err.message : String(err));
      }
    },
    [backend, pushToast],
  );

  // Living Pages helpers (lazy resolution, one-time redeem URL open, and private page creation)
  const buildActiveThreadBinding = useCallback(
    (threadId: string): Omit<ThreadBinding, "workspaceId"> & { workspaceId?: string } => {
      const cachedRootText = threadCache[threadId]?.root.text ?? "";
      const firstLine = cachedRootText.split("\n").find((l) => l.trim())?.trim();
      return {
        source: activeTeam?.boardChannel || activeConvId || "local",
        threadId,
        ...(activeTeam ? { teamId: activeTeam.id } : {}),
        threadTitle: firstLine ? firstLine.slice(0, 80) : threadId,
      };
    },
    [activeConvId, activeTeam, threadCache],
  );

  const handleOpenPageInViewer = useCallback(
    async (pageId: string) => {
      if (!backend.mintPageLaunchUrl && !backend.mintPageRedeemUrl) {
        pushToast("warn", "Living Pages viewer requires the updated hq2d daemon.");
        return;
      }
      try {
        const res = await resolvePageOpenUrl(backend, pageId);
        const opened = backend.openUrlInBrowser ? backend.openUrlInBrowser(res.url) : false;
        if (!opened) {
          pushToast("warn", PAGE_OPEN_FAILURE_TOAST);
        } else {
          pushToast("info", "Opened Living Page in viewer.");
        }
      } catch (err) {
        pushToast("error", formatPageOpenErrorToast(err));
      }
    },
    [backend, pushToast],
  );

  const loadPagesListLazy = useCallback(async () => {
    if (!backend.listPages) {
      setPagesError("Living Pages requires the updated hq2d daemon.");
      return;
    }
    setPagesLoading(true);
    setPagesError(null);
    try {
      const items = await backend.listPages({});
      setPagesList(items);
    } catch (err) {
      setPagesError(err instanceof Error ? err.message : String(err));
    } finally {
      setPagesLoading(false);
    }
  }, [backend]);

  const handleCreatePrivatePage = useCallback(
    async (rawTitle?: string) => {
      if (!backend.createPrivatePage) {
        pushToast("warn", "Living Pages requires the updated hq2d daemon.");
        return;
      }
      const pageTitle = rawTitle?.trim() || "Untitled private page";
      try {
        const created = await backend.createPrivatePage({
          workspaceId: "default",
          title: pageTitle,
        });
        pushToast("info", `Created private page "${created.title}".`);
        if (sidePanel?.kind === "pages") {
          void loadPagesListLazy();
        }
        await handleOpenPageInViewer(created.pageId);
      } catch (err) {
        pushToast("error", err instanceof Error ? err.message : String(err));
      }
    },
    [backend, handleOpenPageInViewer, loadPagesListLazy, pushToast, sidePanel?.kind],
  );

  const handleCreateAndOpenThreadPage = useCallback(async () => {
    if (sidePanel?.kind !== "thread") return;
    if (!backend.resolveThreadPage) {
      pushToast("warn", "Living Pages requires the updated hq2d daemon.");
      return;
    }
    const threadId = sidePanel.threadId;
    const binding = buildActiveThreadBinding(threadId);
    setThreadPageState({ threadId, loading: true, error: null, resolution: null });
    try {
      const res = await backend.resolveThreadPage({
        threadId,
        threadBinding: binding,
        materialize: true,
      });
      setThreadPageState({ threadId, loading: false, error: null, resolution: res });
      await handleOpenPageInViewer(res.pageId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setThreadPageState({ threadId, loading: false, error: msg, resolution: null });
      pushToast("error", msg);
    }
  }, [backend, buildActiveThreadBinding, handleOpenPageInViewer, pushToast, sidePanel]);

  // Reset thread tab to "chat" when changing threads
  const openThreadIdForTab = sidePanel?.kind === "thread" ? sidePanel.threadId : null;
  useEffect(() => {
    setThreadTab("chat");
    setThreadPageState(null);
  }, [openThreadIdForTab]);

  // Strictly lazy thread-page resolution: ONLY fires when the human explicitly opens the Page tab
  useEffect(() => {
    if (sidePanel?.kind !== "thread" || threadTab !== "page") return;
    const threadId = sidePanel.threadId;
    if (!backend.resolveThreadPage) {
      setThreadPageState({
        threadId,
        loading: false,
        error: "Living Pages requires the updated hq2d daemon.",
        resolution: null,
      });
      return;
    }
    let cancelled = false;
    setThreadPageState({ threadId, loading: true, error: null, resolution: null });
    const binding = buildActiveThreadBinding(threadId);
    void backend
      .resolveThreadPage({ threadId, threadBinding: binding, materialize: false })
      .then((res) => {
        if (cancelled) return;
        setThreadPageState({ threadId, loading: false, error: null, resolution: res });
      })
      .catch((err) => {
        if (cancelled) return;
        setThreadPageState({
          threadId,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          resolution: null,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [backend, buildActiveThreadBinding, sidePanel, threadTab]);

  // Strictly lazy Pages list fetch: ONLY fires when opening the Pages drawer
  useEffect(() => {
    if (sidePanel?.kind !== "pages") return;
    void loadPagesListLazy();
  }, [loadPagesListLazy, sidePanel?.kind]);

  const handleOpenPanes = useCallback(async () => {
    if (!activeTeam && !activeGroup) return;
    if (!backend.openTeamPanes || !backend.attachTmuxSession || !backend.saveAndCloseTeamPanes) {
      pushToast("warn", "Restart hq2d from the redesign worktree to enable tmux Panes.");
      return;
    }
    try {
      const opened = await backend.openTeamPanes({
        conversationId: activeConvId,
        cols: columns,
        rows,
      });
      await app.suspendTerminal(async () => {
        await backend.attachTmuxSession!(opened.tmuxSession);
      });
      await backend.saveAndCloseTeamPanes({
        conversationId: activeConvId,
        tmuxSession: opened.tmuxSession,
        panes: opened.panes,
      });
      pushToast("info", "Saved pane layout and returned to conversation.");
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : String(err));
    }
  }, [activeTeam, activeGroup, activeConvId, backend, columns, rows, app, pushToast]);

  const executeTakeControl = useCallback(
    async (session: AgentSession, options: { allowInterrupt: boolean; nativePromptOnly?: boolean }) => {
      try {
        await app.suspendTerminal(async () => {
          await backend.attachSession(session, options);
        });
        pushToast("info", `Returned from ${session.name}'s native CLI.`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Never interrupt without asking — if the daemon says the session became busy after our last snapshot,
        // open the 3-choice guard right now (reviews 479 #2, 480 #2)!
        if (!options.nativePromptOnly && !options.allowInterrupt && /busy|mid-turn|in progress|waiting|permission|interrupt/i.test(msg)) {
          setGuardIdx(0);
          setDialog({ kind: "take-control-guard", session });
          return;
        }
        pushToast("error", msg);
      }
    },
    [app, backend, pushToast],
  );

  const handleTakeControlRequest = useCallback(
    (session: AgentSession) => {
      const hasPending = Boolean(
        session.pendingInteraction ?? transcripts.get(session.id)?.pendingInteraction,
      );
      if (
        session.runtimeMode === "protocol" &&
        (session.status === "working" || session.status === "waiting_for_input" || hasPending)
      ) {
        setGuardIdx(0);
        setDialog({ kind: "take-control-guard", session });
        return;
      }
      // Never send allowInterrupt: true unless the operator explicitly picked "Interrupt & attach" (review 480 #2)!
      void executeTakeControl(session, { allowInterrupt: false });
    },
    [executeTakeControl, transcripts],
  );

  const openTeleportForCurrentView = useCallback(
    (initialHost?: string) => {
      if (target.kind === "assistant") {
        pushToast("warn", "The hq2 Assistant stays local and cannot be teleported.");
        return;
      }
      const focusedSession = activeTier2Session ?? activeSolo;
      if (focusedSession) {
        if (focusedSession.kind === "assistant") {
          pushToast("warn", "The hq2 Assistant stays local and cannot be teleported.");
          return;
        }
        if (focusedSession.kind === "work") {
          pushToast("warn", "Ephemeral helper sessions cannot be teleported.");
          return;
        }
        const hasOtherHost = snapshot.hosts.some((h) => h.alias !== focusedSession.host);
        if (focusedSession.host === "local" && !hasOtherHost) {
          pushToast("warn", "No remote SSH hosts configured. Add one in Settings → Hosts first.");
          return;
        }
        setDialog({
          kind: "teleport",
          target: { kind: "session", session: focusedSession },
          initialHost: initialHost?.trim() || undefined,
        });
        return;
      }
      if (activeTeam) {
        const members = snapshot.sessions.filter(
          (s) => s.teamId === activeTeam.id && s.kind !== "assistant" && s.kind !== "work",
        );
        if (members.length === 0) {
          pushToast("info", `Team #${activeTeam.name} has no agents to teleport.`);
          return;
        }
        const hasRemoteHost = snapshot.hosts.some((h) => h.alias !== "local");
        if (!hasRemoteHost && members.every((m) => m.host === "local")) {
          pushToast("warn", "No remote SSH hosts configured. Add one in Settings → Hosts first.");
          return;
        }
        const harnesses = [...new Set(members.map((m) => m.harness))];
        setDialog({
          kind: "teleport",
          target: {
            kind: "team",
            team: activeTeam,
            memberCount: members.length,
            harnesses,
          },
          initialHost: initialHost?.trim() || undefined,
        });
        return;
      }
      pushToast("info", "Open an agent or team first to teleport.");
    },
    [target.kind, activeTier2Session, activeSolo, activeTeam, snapshot.hosts, snapshot.sessions, pushToast],
  );

  const interruptSession = useCallback(async (session: AgentSession) => {
    try {
      const result = await backend.interruptSession?.(session.id);
      if (result?.interrupted) pushToast("info", `Interrupt sent to ${session.name}.`);
      else pushToast("warn", `Could not interrupt ${session.name}.`);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : String(err));
    }
  }, [backend, pushToast]);

  const runSlashCommand = useCallback(
    async (raw: string): Promise<boolean> => {
      const cmd = raw.trim().split(/\s+/)[0]?.toLowerCase();
      if (cmd) {
        trackAnalytics({
          type: "nav.command",
          kind: "slash",
          command: cmd,
        });
      }
      if (cmd === "/agents" || cmd === "/participants") {
        setSidePanel({ kind: "agents" });
        setPanelIdx(0);
        setFocusRegion("panel");
        return true;
      }
      if (cmd === "/panes") {
        await handleOpenPanes();
        return true;
      }
      if (cmd === "/walkthrough") {
        const topic = raw.trim().slice(cmd.length).trim();
        const targetSession = activeTier2Session ?? activePointPerson ?? activeMembers[0];
        if (!targetSession) {
          pushToast("warn", "No active agent in this conversation for a live walkthrough.");
          return true;
        }
        if (!backend.startLiveWalkthrough) {
          pushToast("warn", "Live walkthrough requires the updated hq2d daemon.");
          return true;
        }
        const res = await backend.startLiveWalkthrough({
          sessionId: targetSession.id,
          topic: topic || undefined,
          noOpen: true,
        });
        if (!res.ok) {
          pushToast("error", res.error ?? "Failed to start live walkthrough.");
          return true;
        }
        if (res.url && backend.openUrlInBrowser) {
          backend.openUrlInBrowser(res.url);
        }
        pushToast("info", `Started live walkthrough with ${targetSession.name}.`);
        return true;
      }
      if (cmd === "/watch") {
        if (activeSolo) {
          setSidePanel(null);
          setTarget({ kind: "session", sessionId: activeSolo.id, returnTo: target });
          setFocusRegion("composer");
          return true;
        }
        if (activeTier2Session) {
          pushToast("info", `Already watching ${activeTier2Session.name}. Use /control to take control.`);
          return true;
        }
        pushToast("info", "Open a standalone agent conversation first, or use /agents to pick a teammate.");
        return true;
      }
      if (cmd === "/review") {
        const requestedAgent = raw.trim().slice(cmd.length).trim().toLowerCase();
        const openPendingPost = (pendingPost: StreamPostItem): boolean => {
          if (pendingPost.pendingInteraction && pendingPost.sessionId) {
            const s = snapshot.sessions.find((x) => x.id === pendingPost.sessionId);
            setDialog({
              kind: "review",
              request: {
                sessionId: pendingPost.sessionId,
                host: s?.host ?? "local",
                agentName: s?.name ?? pendingPost.authorName,
                cwd: s?.cwd ?? "",
                interaction: pendingPost.pendingInteraction,
              },
            });
            return true;
          }
          if (pendingPost.isOpenRequest) {
            setAnsweringRequest({
              threadId: pendingPost.id,
              label: `Answer ${pendingPost.authorName}'s question`,
            });
            setFocusRegion("composer");
            return true;
          }
          return false;
        };

        // 1. Inside a single agent's Watching or standalone view, review that agent's pending interaction
        const candidateSession = activeTier2Session ?? activeSolo;
        const candidatePending =
          candidateSession?.pendingInteraction ??
          (candidateSession ? transcripts.get(candidateSession.id)?.pendingInteraction : undefined);
        if (candidateSession && candidatePending && (!requestedAgent || candidateSession.name.toLowerCase() === requestedAgent)) {
          setDialog({
            kind: "review",
            request: {
              sessionId: candidateSession.id,
              host: candidateSession.host,
              agentName: candidateSession.name,
              cwd: candidateSession.cwd,
              interaction: candidatePending,
            },
          });
          return true;
        }

        const pendingPosts = activePosts.filter(
          (p) => (p.pendingInteraction && p.sessionId) || p.isOpenRequest,
        );

        // 2. Named `/review <agent>` matches that specific waiting agent
        if (requestedAgent) {
          const matches = pendingPosts.filter(p => p.authorName.toLowerCase() === requestedAgent);
          if (matches.length > 1) {
            pushToast("warn", "Several requests match " + requestedAgent + ". Select the request in Activity.");
            return true;
          }
          const byName = matches[0];
          if (byName && openPendingPost(byName)) return true;
          pushToast("warn", `No waiting request from "${requestedAgent}" in this conversation.`);
          return true;
        }

        // 3. Honor the last deliberately selected pending request by stable post ID within this conversation (review 660).
        //    On a team's page that is the row the human moved the highlight to (its default position does not count).
        const explicitPendingId =
          selectedPendingKey && selectedPendingKey.convId === activeConvId
            ? selectedPendingKey.postId
            : teamSelChosenRef.current[activeConvId]
              ? teamSelByConv[activeConvId]
              : undefined;
        if (explicitPendingId) {
          const explicitPost = pendingPosts.find((p) => p.id === explicitPendingId);
          if (explicitPost && openPendingPost(explicitPost)) {
            return true;
          }
        }

        // 4. Single waiting request in the conversation -> open directly
        if (pendingPosts.length === 1 && openPendingPost(pendingPosts[0]!)) {
          return true;
        }

        // 5. Multiple waiting requests with none highlighted -> jump to Activity so user picks explicitly by name
        if (pendingPosts.length > 1) {
          const names = [...new Set(pendingPosts.map((p) => p.authorName))].join(", ");
          setSidePanel(null);
          setTarget({ kind: "activity" });
          setFocusRegion("main");
          pushToast("info", `Multiple waiting (${names}) — choose one here or use /review <name>.`);
          return true;
        }

        pushToast("info", "No pending permission or question in this view.");
        return true;
      }
      if (cmd === "/queue") {
        const queuedBody = raw.trim().slice(cmd.length).trim();
        if (!queuedBody) {
          pushToast("info", "Usage: /queue <message> (queues for after the current run)");
          return true;
        }
        const directSession = activeTier2Session ?? activeSolo;
        if (!directSession) {
          pushToast("info", "Open an agent session to queue a direct message for after its run.");
          return true;
        }
        void backend
          .sendInput(directSession.id, queuedBody, {
            literal: true,
            enter: true,
            textOnly: true,
            delivery: "queue",
            source: { kind: "human", label: activeTier2Session ? "session" : "conversation" },
          })
          .then((res) => {
            if (res?.queued) {
              pushToast("info", busyDeliveryText([directSession.name], "queued"));
            }
          })
          .catch((err) => {
            pushToast("warn", err instanceof Error ? err.message : String(err));
          });
        return true;
      }
      if (cmd === "/control" || cmd === "/take-control") {
        if (activeTier2Session) {
          handleTakeControlRequest(activeTier2Session);
          return true;
        }
        if (activeSolo) {
          handleTakeControlRequest(activeSolo);
          return true;
        }
        pushToast("info", "Open an agent session first, or pick an agent from Agents (n).");
        return true;
      }
      if (cmd === "/interrupt") {
        const session = activeTier2Session ?? activeSolo;
        if (!session) {
          pushToast("info", "Open an agent first.");
        } else if (canInterruptSession(session, transcripts.get(session.id))) {
          await interruptSession(session);
        } else {
          pushToast("info", `Nothing to interrupt for ${session.name}.`);
        }
        return true;
      }
      if (cmd === "/activity") {
        setSidePanel(null);
        setTarget({ kind: "activity" });
        setFocusRegion("main");
        return true;
      }
      if (cmd === "/artifacts") {
        setSidePanel({ kind: "artifacts" });
        setFocusRegion("panel");
        return true;
      }
      if (cmd === "/pages") {
        setSidePanel({ kind: "pages" });
        setPanelIdx(0);
        setFocusRegion("panel");
        return true;
      }
      if (cmd === "/page") {
        const arg = raw.trim().slice(cmd.length).trim();
        if (/^new(\s+|$)/i.test(arg)) {
          const titleArg = arg.replace(/^new\s*/i, "").trim();
          void handleCreatePrivatePage(titleArg || undefined);
          return true;
        }
        if (sidePanel?.kind === "thread") {
          setThreadTab("page");
          setFocusRegion("panel");
          return true;
        }
        setSidePanel({ kind: "pages" });
        setPanelIdx(0);
        setFocusRegion("panel");
        return true;
      }
      if (cmd === "/new" || cmd === "/team") {
        setLegacyModal({ kind: "new", initialMode: "team" });
        return true;
      }
      if (cmd === "/agent") {
        setLegacyModal({ kind: "new", initialMode: "solo" });
        return true;
      }
      if (cmd === "/board") {
        setLegacyModal({ kind: "settings", section: "board" });
        return true;
      }
      if (cmd === "/group" || cmd === "/new-group") {
        setDialog({ kind: "new-group" });
        return true;
      }
      if (cmd === "/team-settings") {
        const team =
          activeTeam ??
          (activeTier2Session?.teamId
            ? snapshot.teams.find((t) => t.id === activeTier2Session.teamId)
            : undefined);
        if (!team) {
          pushToast("info", "Open a team first to edit its subagents settings.");
          return true;
        }
        setDialog({ kind: "team-settings", team });
        return true;
      }
      if (cmd === "/teleport") {
        const requestedHost = raw.trim().slice(cmd.length).trim();
        openTeleportForCurrentView(requestedHost || undefined);
        return true;
      }
      if (cmd === "/ranking") {
        setLegacyModal({ kind: "settings", section: "point-person" });
        return true;
      }
      if (cmd === "/help") {
        setDialog({ kind: "help" });
        return true;
      }
      if (cmd === "/settings") {
        setLegacyModal({ kind: "settings", section: "appearance" });
        return true;
      }
      if (cmd === "/quit") {
        app.exit();
        return true;
      }
      return false;
    },
    [
      handleOpenPanes,
      activeTier2Session,
      activeSolo,
      target,
      transcripts,
      activePosts,
      activeConvId,
      selectedPendingKey,
      teamSelByConv,
      activeTeam,
      snapshot.teams,
      snapshot.sessions,
      openTeleportForCurrentView,
      handleTakeControlRequest,
      handleCreatePrivatePage,
      sidePanel?.kind,
      interruptSession,
      pushToast,
      backend,
      app,
    ],
  );

  // Native submit handler for main composer (OpenCode pattern):
  // - Reads `plainText` straight from native `<textarea onSubmit>` at submit time.
  // - Captures destination & clears submitted draft synchronously BEFORE the first await.
  // - On failure, restores ONLY to `submittedKey` in `draftsRef` and updates the live editor
  //   ONLY if the operator is still on `submittedKey` (NEVER clobbers another channel's draft!).
  const hasAmbiguousRecipient = useCallback((draft: string, isThread: boolean) => {
    if (!draft.includes("@")) return false;
    const { ambiguity } = resolveComposerAudience({ draft, isThread, target, snapshot, workspace });
    if (ambiguity) pushToast("warn", ambiguity);
    return Boolean(ambiguity);
  }, [target, snapshot, workspace, pushToast]);

  const submitMainDraft = useCallback(
    async (livePlainText: string) => {
      const submittedRaw = livePlainText;
      const text = submittedRaw.trim();
      const isRetrySettleOnly = Boolean(answeringRequest?.postedAlready);
      const submittedKey = activeMainDraftKeyRef.current;
      if ((!text && !isRetrySettleOnly) || inFlightSendKeysRef.current.has(submittedKey)) return;

      const slashKind = isRetrySettleOnly ? "text" : classifySlashInput(text);
      if (slashKind === "unknown") {
        pushToast("warn", `Unknown command "${text.split(/\s+/)[0]}". Type /help for commands.`);
        return;
      }
      if (slashKind === "command") {
        draftsRef.current[submittedKey] = "";
        mainPromptRef.current?.setText("");
        const handled = await runSlashCommand(text);
        if (!handled) {
          pushToast("warn", `Unknown command "${text.split(/\s+/)[0]}". Type /help for commands.`);
        }
        return;
      }

      if (hasAmbiguousRecipient(text, false)) return;
      settleMentionOnSubmit("main", submittedKey, text);

      // Capture destination & clear draft synchronously BEFORE the first await
      const answeringTarget = answeringRequest;
      const currentTarget = target;
      const currentConvId = activeConvId;
      const currentTeam = activeTeam;
      const currentGroup = activeGroup;
      const currentSolo = activeSolo;
      const destinationLabel = currentTeam
        ? `#${currentTeam.name}`
        : currentGroup
          ? currentGroup.name
          : currentSolo
            ? currentSolo.name
            : "conversation";

      draftsRef.current[submittedKey] = "";
      mainPromptRef.current?.setText("");
      if (answeringTarget) setAnsweringRequest(null);

      inFlightSendKeysRef.current.add(submittedKey);
      const sendStartedAt = Date.now();
      const sendChannel: "direct" | "thread" =
        currentTarget.kind === "session" ||
        currentTarget.kind === "assistant" ||
        currentTarget.kind === "standalone"
          ? "direct"
          : "thread";
      let slowSendRecorded = false;
      setSendingKeys((prev) => {
        const next = new Set(prev);
        next.add(submittedKey);
        return next;
      });
      let answerPostedNow = Boolean(answeringTarget?.postedAlready);
      let optPostTempId: string | null = null;
      let optSessionSendId: string | null = null;
      let optAnswerTempId: string | null = null;
      let localIdempotencyKey: string | null = null;
      const removeOptPost = (tempId: string) => {
        setOptimisticPosts((prev) => prev.filter((p) => p.tempId !== tempId));
      };
      const confirmOptPost = (tempId: string, created: BoardMessage) => {
        const realId = created.threadId || created.id;
        knownReceiptIdsRef.current.add(realId);
        knownReceiptIdsRef.current.add(created.id);
        setOptimisticPosts((prev) =>
          prev.map((p) =>
            p.tempId === tempId ? { ...p, pending: false, confirmedId: realId, message: created } : p,
          ),
        );
        setTeamSelByConv((prev) =>
          prev[currentConvId] === tempId ? { ...prev, [currentConvId]: realId } : prev,
        );
      };
      const removeOptReply = (tid: string, tempId: string) => {
        setOptimisticReplies((prev) => {
          const remaining = (prev[tid] ?? []).filter((r) => r.tempId !== tempId);
          if (remaining.length === 0) {
            if (!(tid in prev)) return prev;
            const next = { ...prev };
            delete next[tid];
            return next;
          }
          return { ...prev, [tid]: remaining };
        });
      };
      const confirmOptReply = (tid: string, tempId: string, created: BoardMessage) => {
        knownReceiptIdsRef.current.add(created.id);
        setOptimisticReplies((prev) => {
          const list = prev[tid];
          if (!list) return prev;
          return {
            ...prev,
            [tid]: list.map((r) =>
              r.tempId === tempId ? { ...r, pending: false, confirmedId: created.id, message: created } : r,
            ),
          };
        });
      };

      try {
        if (currentTarget.kind === "session") {
          // Show the message at once; it gives way to the transcript's own copy (run or waiting in the queue).
          const sessionTr = transcripts.get(currentTarget.sessionId);
          const sentText = text.trim();
          const pendingId = nextOptimisticId();
          optSessionSendId = pendingId;
          setPendingSessionSends((prev) => [
            ...prev,
            {
              id: pendingId,
              sessionId: currentTarget.sessionId,
              text: sentText,
              baselineUserIds: new Set((sessionTr?.items ?? []).filter((i) => i.kind === "user").map(userItemKey)),
              sentAt: Date.now(),
            },
          ]);
          scrollPaneTo("stream", "bottom");
          // Direct private session input — NEVER mirrors to Board and NEVER settles pending permissions (reviews 457, 458)!
          const sendRes = await backend.sendInput(currentTarget.sessionId, text, {
            literal: true,
            enter: true,
            textOnly: true,
            source: { kind: "human", label: "session" },
          });
          const s = snapshot.sessions.find((x) => x.id === currentTarget.sessionId);
          if (sendRes && !sendRes.delivered && !sendRes.queued && !sendRes.steered) {
            throw new Error(
              sendRes.error || `Message rejected by ${s?.name ?? "agent"}.`,
            );
          }
          if (s) {
            if (sendRes?.steered) {
              pushToast("info", busyDeliveryText([s.name], "steered"));
            } else if (sendRes?.queued || (!sendRes && s.status === "working")) {
              pushToast("info", busyDeliveryText([s.name], "queued"));
            }
          }
        } else if (currentTarget.kind === "assistant") {
          // Show the message at once, as in every other conversation; it is replaced by the transcript's own copy.
          const asstId = snapshot.assistant?.session?.id;
          const asstItems = asstId ? (transcripts.get(asstId)?.items ?? []) : [];
          const tempId = nextOptimisticId();
          optPostTempId = tempId;
          setOptimisticPosts((prev) => [
            ...prev,
            {
              tempId,
              convId: ASSISTANT_CONV_ID,
              channel: ASSISTANT_CONV_ID,
              pending: true,
              baselineServerIds: new Set(asstItems.filter((i) => i.kind === "user").map((i) => `asst-u:${userItemKey(i)}`)),
              message: { id: tempId, channel: ASSISTANT_CONV_ID, text: text.trim(), createdAt: new Date().toISOString(), by: { name: "you" } },
            },
          ]);
          scrollPaneTo("stream", "bottom");
          const assistantRes = await backend.sendAssistantMessage?.(text);
          const assistantSend = assistantRes?.send;
          if (assistantSend && !assistantSend.delivered && !assistantSend.queued && !assistantSend.steered) {
            throw new Error(assistantSend.error || "The hq2 assistant could not take this message.");
          }
          // Say what happened when the assistant was busy; staying silent made it look broken.
          if (assistantSend?.steered) {
            pushToast("info", busyDeliveryText(["hq2 assistant"], "steered"));
          } else if (assistantSend?.queued) {
            pushToast("info", busyDeliveryText(["hq2 assistant"], "queued"));
          }
        } else if (answeringTarget && backend.replyBoardThread) {
          // 1. Require a real acknowledged Board reply before settling (review 486)!
          if (!answeringTarget.postedAlready) {
            const tempId = nextOptimisticId();
            optAnswerTempId = tempId;
            const channel = currentTeam
              ? currentTeam.boardChannel
              : currentGroup
                ? currentGroup.boardChannel
                : "decisions";
            const baselineReplyIds = new Set(
              (threadCache[answeringTarget.threadId]?.replies ?? []).map((r) => r.id),
            );
            setOptimisticReplies((prev) => ({
              ...prev,
              [answeringTarget.threadId]: [
                ...(prev[answeringTarget.threadId] ?? []),
                {
                  tempId,
                  threadId: answeringTarget.threadId,
                  channel,
                  pending: true,
                  baselineServerIds: baselineReplyIds,
                  message: {
                    id: tempId,
                    threadId: answeringTarget.threadId,
                    channel,
                    text,
                    createdAt: new Date().toISOString(),
                    by: { name: "you" },
                  },
                },
              ],
            }));
            const posted = await backend.replyBoardThread(answeringTarget.threadId, text);
            if (!posted || typeof posted !== "object" || !("id" in posted) || !posted.id) {
              removeOptReply(answeringTarget.threadId, tempId);
              optAnswerTempId = null;
              throw new Error("Reply was not acknowledged by Board — decision remains open.");
            }
            answerPostedNow = true;
            confirmOptReply(answeringTarget.threadId, tempId, posted);
            optAnswerTempId = null;
            void backend.readBoardThread?.(answeringTarget.threadId).then((th) => {
              if (th) setThreadCache((prev) => ({ ...prev, [answeringTarget.threadId]: th }));
            }).catch(() => {});
            void backend.listBoardThreads?.().then((list) => {
              if (list) setThreads(list);
            }).catch(() => {});
          }
          // 2. Persist settlement (retry once automatically; if still failing, keep retry-settle-only scoped to the original decision!)
          noteActivityClearedByYou(`decision:${answeringTarget.threadId}`, `thread:${answeringTarget.threadId}`);
          if (backend.markDecisionSettled) {
            try {
              await backend.markDecisionSettled(answeringTarget.threadId);
            } catch {
              await backend.markDecisionSettled(answeringTarget.threadId);
            }
          }
          setUnsettledDecisionRetries((prev) => {
            if (!(answeringTarget.threadId in prev)) return prev;
            const next = { ...prev };
            delete next[answeringTarget.threadId];
            return next;
          });
          setLocalSettledDecisions((prev) => {
            const next = new Set(prev);
            next.add(answeringTarget.threadId);
            return next;
          });
          {
            const openedAt = openedRequestAtRef.current.get(answeringTarget.threadId);
            openedRequestAtRef.current.delete(answeringTarget.threadId);
            const cachedCreatedAt = threadCache[answeringTarget.threadId]?.root.createdAt;
            const createdMs = cachedCreatedAt ? Date.parse(cachedCreatedAt) : NaN;
            trackAnalytics({
              type: "request.lifecycle",
              stage: "answered",
              requestKind: "decision",
              outcome: "answered",
              threadId: answeringTarget.threadId,
              waitMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : undefined,
              openToAnswerMs: openedAt !== undefined ? Math.max(0, Date.now() - openedAt) : undefined,
            });
          }
          pushToast("info", "Answer sent and decision settled.");
        } else if ((currentTeam || currentGroup) && snapshot.boardConfigured && backend.postBoardMessage) {
          const channel = currentTeam ? currentTeam.boardChannel : currentGroup!.boardChannel;
          const normCh = normalizeChannel(channel);
          const baselineIds = new Set(
            threads.filter((th) => normalizeChannel(th.channel) === normCh).map((th) => th.id),
          );
          const tempId = nextOptimisticId();
          optPostTempId = tempId;
          const optEntry: OptimisticPostEntry = {
            tempId,
            convId: currentConvId,
            channel,
            pending: true,
            baselineServerIds: baselineIds,
            message: {
              id: tempId,
              channel,
              text,
              createdAt: new Date().toISOString(),
              by: { name: "you" },
            },
          };
          setOptimisticPosts((prev) => [...prev, optEntry]);
          // Slack-style order: the thread just started sits at the bottom right above the composer.
          setTeamSelByConv((prev) => ({ ...prev, [currentConvId]: tempId }));
          scrollPaneTo("stream", "bottom");
          const created = extractCreatedMessage(await backend.postBoardMessage(channel, text));
          if (created) {
            // Confirm receipt WITHOUT self-populating `threads` so stale refreshes keep count 1->1->1 (astra 881 #1)
            confirmOptPost(tempId, created);
            optPostTempId = null;
            const postToast = formatDeliveryStatusToast(created.hq2Delivery, snapshot.sessions);
            if (postToast) pushToast("info", postToast);
            const updated = await backend.listBoardThreads?.().catch(() => null);
            if (updated) setThreads(updated);
          } else {
            const updated = await backend.listBoardThreads
              ?.(channel, { fresh: true, throwOnError: true })
              .catch(() => null);
            if (updated) {
              setThreads((prev) => [
                ...prev.filter((th) => normalizeChannel(th.channel) !== normCh),
                ...updated,
              ]);
            }
            const serverLite: ServerMessageLite[] = (updated ?? [])
              .filter((th) => normalizeChannel(th.channel) === normCh)
              .map((th) => ({
                id: th.id,
                text: th.rootText ?? th.title,
                isHuman: th.isHuman,
                authorHandle: th.authorLabel,
              }));
            removeOptPost(tempId);
            optPostTempId = null;
            const echo = findServerEchoForEntry(
              optEntry,
              serverLite,
              knownReceiptIdsRef.current,
              verifiedBoardAuthor,
            );
            if (echo) {
              knownReceiptIdsRef.current.add(echo.id);
              setTeamSelByConv((prev) =>
                prev[currentConvId] === tempId ? { ...prev, [currentConvId]: echo.id } : prev,
              );
            } else {
              // Missing receipt AND absent (or ambiguous) on server -> keep draft recoverable with unconfirmed notice (astra 881 #3, 893 #1)
              const newer = draftsRef.current[submittedKey] ?? "";
              const restored = newer.trim() ? `${submittedRaw}\n${newer}` : submittedRaw;
              draftsRef.current[submittedKey] = restored;
              if (activeMainDraftKeyRef.current === submittedKey) {
                mainPromptRef.current?.setText(restored);
              }
              pushToast("warn", "Delivery unconfirmed — draft restored; check before resending.");
              slowSendRecorded = true;
              trackAnalytics({
                type: "friction.slow_send",
                channel: sendChannel,
                waitMs: Math.max(0, Date.now() - sendStartedAt),
                failed: true,
              });
            }
          }
        } else if (backend.sendLocalConversationPost) {
          const curLocal =
            localMessagesByConv[currentConvId] ??
            workspace.localConversations[currentConvId]?.messages ??
            [];
          const baselineIds = new Set(curLocal.filter((m) => !m.threadId).map((m) => m.id));
          const tempId = nextOptimisticId();
          optPostTempId = tempId;
          const optEntry: OptimisticPostEntry = {
            tempId,
            convId: currentConvId,
            channel: currentConvId,
            pending: true,
            baselineServerIds: baselineIds,
            message: {
              id: tempId,
              channel: currentConvId,
              text,
              createdAt: new Date().toISOString(),
              by: { name: "you" },
            },
          };
          setOptimisticPosts((prev) => [...prev, optEntry]);
          if (currentTeam || currentGroup) {
            setTeamSelByConv((prev) => ({ ...prev, [currentConvId]: tempId }));
          }
          scrollPaneTo("stream", "bottom");
          const existingSubmission = pendingLocalSubmissionKeysRef.current[submittedKey];
          localIdempotencyKey =
            existingSubmission && existingSubmission.text === text
              ? existingSubmission.idempotencyKey
              : randomUUID();
          pendingLocalSubmissionKeysRef.current[submittedKey] = {
            idempotencyKey: localIdempotencyKey,
            text,
          };
          const localRes = await backend.sendLocalConversationPost({
            conversationId: currentConvId,
            text,
            idempotencyKey: localIdempotencyKey,
          });
          delete pendingLocalSubmissionKeysRef.current[submittedKey];
          localIdempotencyKey = null;
          const createdLocal = extractCreatedMessage(localRes);
          if (createdLocal) {
            // Keep confirmed local receipt even if follow-up getLocalMessages fails (astra 882)
            confirmOptPost(tempId, createdLocal);
            optPostTempId = null;
          }
          const localToast = formatDeliveryStatusToast(
            createdLocal?.hq2Delivery ?? localRes,
            snapshot.sessions,
          );
          if (localToast) pushToast("info", localToast);
          const refreshed = await backend.getLocalMessages?.(currentConvId).catch(() => null);
          if (refreshed) {
            setLocalMessagesByConv((prev) => ({ ...prev, [currentConvId]: refreshed }));
          }
          if (!createdLocal) {
            removeOptPost(tempId);
            optPostTempId = null;
          }
        } else if (currentSolo) {
          const sendRes = await backend.sendInput(currentSolo.id, text, {
            literal: true,
            enter: true,
            textOnly: true,
            source: { kind: "human", label: "conversation" },
          });
          if (sendRes && !sendRes.delivered && !sendRes.queued && !sendRes.steered) {
            throw new Error(sendRes.error || `Message rejected by ${currentSolo.name}.`);
          }
          if (sendRes?.steered) {
            pushToast("info", busyDeliveryText([currentSolo.name], "steered"));
          } else if (sendRes?.queued) {
            pushToast("info", busyDeliveryText([currentSolo.name], "queued"));
          }
        }
        if (!slowSendRecorded) {
          const elapsed = Date.now() - sendStartedAt;
          if (elapsed > 3_000) {
            slowSendRecorded = true;
            trackAnalytics({
              type: "friction.slow_send",
              channel: sendChannel,
              waitMs: elapsed,
              failed: false,
            });
          }
        }
      } catch (err) {
        if (!slowSendRecorded) {
          slowSendRecorded = true;
          trackAnalytics({
            type: "friction.slow_send",
            channel: sendChannel,
            waitMs: Math.max(0, Date.now() - sendStartedAt),
            failed: true,
          });
        }
        if (optPostTempId) removeOptPost(optPostTempId);
        if (optSessionSendId) {
          const failedId = optSessionSendId;
          setPendingSessionSends((prev) => prev.filter((p) => p.id !== failedId));
        }
        if (optAnswerTempId && answeringTarget) removeOptReply(answeringTarget.threadId, optAnswerTempId);
        if (answeringTarget && answerPostedNow) {
          // Reply IS posted, settlement write failed -> keep retry-settle-only scoped to the original decision
          // and NEVER hijack another channel's active composer if the operator switched away (astra 883)!
          const retryLabel = "Answer posted — press Enter to retry settling decision";
          setUnsettledDecisionRetries((prev) => ({
            ...prev,
            [answeringTarget.threadId]: {
              threadId: answeringTarget.threadId,
              convId: currentConvId,
              label: retryLabel,
            },
          }));
          const stillOnOriginalConv = activeConvIdRef.current === currentConvId;
          if (stillOnOriginalConv) {
            setAnsweringRequest({
              threadId: answeringTarget.threadId,
              label: retryLabel,
              postedAlready: true,
            });
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          pushToast(
            "warn",
            stillOnOriginalConv
              ? `Answer posted, but settling failed (${errMsg}). Press Enter to retry settling without reposting.`
              : `Answer posted in ${destinationLabel}, but settling failed (${errMsg}) — reopen that decision to retry settling.`,
          );
        } else {
          // Failure restores the failed text STRICTLY to its original destination (`submittedKey`).
          // Only write into the mounted editor if the operator is still viewing `submittedKey`!
          const newer = draftsRef.current[submittedKey] ?? "";
          const restored = newer.trim() ? `${submittedRaw}\n${newer}` : submittedRaw;
          draftsRef.current[submittedKey] = restored;
          const stillOnSubmitted = activeMainDraftKeyRef.current === submittedKey;
          if (stillOnSubmitted) {
            mainPromptRef.current?.setText(restored);
            if (answeringTarget) setAnsweringRequest(answeringTarget);
          }
          if (localIdempotencyKey && restored.trim() === text) {
            pendingLocalSubmissionKeysRef.current[submittedKey] = {
              idempotencyKey: localIdempotencyKey,
              text,
            };
          } else {
            delete pendingLocalSubmissionKeysRef.current[submittedKey];
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          pushToast(
            "error",
            stillOnSubmitted
              ? errMsg
              : `Send to ${destinationLabel} failed (${errMsg}) — draft kept in ${destinationLabel}.`,
          );
        }
      } finally {
        inFlightSendKeysRef.current.delete(submittedKey);
        setSendingKeys((prev) => {
          if (!prev.has(submittedKey)) return prev;
          const next = new Set(prev);
          next.delete(submittedKey);
          return next;
        });
      }
    },
    [
      runSlashCommand,
      pushToast,
      hasAmbiguousRecipient,
      target,
      backend,
      snapshot.sessions,
      snapshot.boardConfigured,
      verifiedBoardAuthor,
      answeringRequest,
      activeTeam,
      activeGroup,
      activeSolo,
      activeConvId,
      threads,
      threadCache,
      localMessagesByConv,
      workspace.localConversations,
      scrollPaneTo,
      snapshot.assistant?.session?.id,
      transcripts,
      setPendingSessionSends,
      settleMentionOnSubmit,
    ],
  );

  // Native submit handler for ThreadDrawer composer (destination-isolated, reads native `plainText`)
  const submitThreadDraft = useCallback(
    async (livePlainText: string) => {
      if (sidePanel?.kind !== "thread" || !activeThreadDraftKeyRef.current) return;
      // Known slash commands typed here run, as in the main composer (the completion list offers
      // them in this box), even while the thread is loading or failed to load, so e.g. /activity
      // still gets you out. Text that merely starts with "/" (a path) is posted as a reply.
      // /queue targets an agent session, so it stays a reply here.
      {
        const commandText = livePlainText.trim();
        const first = commandText.split(/\s+/)[0]!.toLowerCase();
        const kind = classifySlashInput(commandText);
        if (kind === "unknown") {
          pushToast("warn", `Unknown command "${first}". Type /help for commands.`);
          return;
        }
        if (kind === "command" && first !== "/queue") {
          draftsRef.current[activeThreadDraftKeyRef.current] = "";
          panelPromptRef.current?.setText("");
          await runSlashCommand(commandText);
          return;
        }
      }
      const tid = sidePanel.threadId;
      const isLocalThread = tid.startsWith("local_");
      const targetLocalConvId =
        isLocalThread &&
        helperLocalConvId &&
        (
          localMessagesByConv[helperLocalConvId] ??
          workspace.localConversations[helperLocalConvId]?.messages ??
          []
        ).some((m) => m.id === tid)
          ? helperLocalConvId
          : activeConvId;
      const hasLoadedThread = isLocalThread
        ? (
            localMessagesByConv[targetLocalConvId] ??
            workspace.localConversations[targetLocalConvId]?.messages ??
            []
          ).some((m) => m.id === tid)
        : Boolean(threadCache[tid]);
      // Block sending while thread is still loading or failed to load (review 469 #9)
      if (!hasLoadedThread || threadLoadErrors[tid]) {
        pushToast("warn", threadLoadErrors[tid] ? "Cannot reply: thread failed to load." : "Wait for thread to finish loading.");
        return;
      }
      const submittedRaw = livePlainText;
      const text = submittedRaw.trim();
      const submittedKey = activeThreadDraftKeyRef.current;
      const settleRetry = !text ? unsettledDecisionRetries[tid] ?? null : null;
      if ((!text && !settleRetry) || inFlightSendKeysRef.current.has(submittedKey)) return;
      if (!settleRetry && hasAmbiguousRecipient(text, true)) return;
      if (!settleRetry) {
        settleMentionOnSubmit("panel", submittedKey, text);
      }

      const currentConvId = activeConvId;
      const currentTeam = activeTeam;
      const currentGroup = activeGroup;

      // Clear synchronously BEFORE awaiting RPC so typing while in flight is NEVER erased
      if (!settleRetry) {
        draftsRef.current[submittedKey] = "";
        panelPromptRef.current?.setText("");
        if (activeMainDraftKeyRef.current === submittedKey) {
          mainPromptRef.current?.setText("");
        }
      }

      inFlightSendKeysRef.current.add(submittedKey);
      const threadSendStartedAt = Date.now();
      let threadSlowSendRecorded = false;
      setSendingKeys((prev) => {
        const next = new Set(prev);
        next.add(submittedKey);
        return next;
      });
      let replyTempId: string | null = null;
      let localReplyIdempotencyKey: string | null = null;
      const removeOptReply = (tempId: string) => {
        setOptimisticReplies((prev) => {
          const remaining = (prev[tid] ?? []).filter((r) => r.tempId !== tempId);
          if (remaining.length === 0) {
            if (!(tid in prev)) return prev;
            const next = { ...prev };
            delete next[tid];
            return next;
          }
          return { ...prev, [tid]: remaining };
        });
      };
      const confirmOptReply = (tempId: string, created: BoardMessage) => {
        knownReceiptIdsRef.current.add(created.id);
        setOptimisticReplies((prev) => {
          const list = prev[tid];
          if (!list) return prev;
          return {
            ...prev,
            [tid]: list.map((r) =>
              r.tempId === tempId ? { ...r, pending: false, confirmedId: created.id, message: created } : r,
            ),
          };
        });
      };

      const threadChannel =
        threadCache[tid]?.root.channel ??
        (isHelperWithThread && activeTier2Session?.work?.helperChannel
          ? activeTier2Session.work.helperChannel
          : currentTeam
            ? currentTeam.boardChannel
            : currentGroup?.boardChannel ?? currentConvId);

      try {
        if (settleRetry) {
          // Retry ONLY settling this decision thread without reposting the answer (review 486, fable 910)
          await settleAnsweredThread(tid, { convId: settleRetry.convId, isRetry: true });
        } else if (isLocalThread && backend.sendLocalConversationPost) {
          const curLocal =
            localMessagesByConv[targetLocalConvId] ??
            workspace.localConversations[targetLocalConvId]?.messages ??
            [];
          const baselineReplyIds = new Set(
            curLocal.filter((m) => m.threadId === tid).map((m) => m.id),
          );
          const tempId = nextOptimisticId();
          replyTempId = tempId;
          setOptimisticReplies((prev) => ({
            ...prev,
            [tid]: [
              ...(prev[tid] ?? []),
              {
                tempId,
                threadId: tid,
                channel: targetLocalConvId,
                pending: true,
                baselineServerIds: baselineReplyIds,
                message: {
                  id: tempId,
                  threadId: tid,
                  channel: targetLocalConvId,
                  text,
                  createdAt: new Date().toISOString(),
                  by: { name: "you" },
                },
              },
            ],
          }));
          scrollPaneTo("thread", "bottom");
          const existingReplySubmission = pendingLocalSubmissionKeysRef.current[submittedKey];
          localReplyIdempotencyKey =
            existingReplySubmission && existingReplySubmission.text === text
              ? existingReplySubmission.idempotencyKey
              : randomUUID();
          pendingLocalSubmissionKeysRef.current[submittedKey] = {
            idempotencyKey: localReplyIdempotencyKey,
            text,
          };
          const localRes = await backend.sendLocalConversationPost({
            conversationId: targetLocalConvId,
            threadId: tid,
            text,
            idempotencyKey: localReplyIdempotencyKey,
          });
          delete pendingLocalSubmissionKeysRef.current[submittedKey];
          localReplyIdempotencyKey = null;
          const createdLocal = extractCreatedMessage(localRes);
          if (createdLocal) {
            // Keep confirmed local reply receipt even if follow-up getLocalMessages fails (astra 882)
            confirmOptReply(tempId, createdLocal);
            replyTempId = null;
          }
          const localReplyToast = formatDeliveryStatusToast(
            createdLocal?.hq2Delivery ?? localRes,
            snapshot.sessions,
          );
          if (localReplyToast) pushToast("info", localReplyToast);
          const refreshed = await backend.getLocalMessages?.(targetLocalConvId).catch(() => null);
          if (refreshed) {
            setLocalMessagesByConv((prev) => ({ ...prev, [targetLocalConvId]: refreshed }));
          }
          if (!createdLocal) {
            removeOptReply(tempId);
            replyTempId = null;
          }
        } else if (backend.replyBoardThread) {
          const baselineReplyIds = new Set((threadCache[tid]?.replies ?? []).map((r) => r.id));
          const tempId = nextOptimisticId();
          replyTempId = tempId;
          const optReplyEntry: OptimisticReplyEntry = {
            tempId,
            threadId: tid,
            channel: threadChannel,
            pending: true,
            baselineServerIds: baselineReplyIds,
            message: {
              id: tempId,
              threadId: tid,
              channel: threadChannel,
              text,
              createdAt: new Date().toISOString(),
              by: { name: "you" },
            },
          };
          setOptimisticReplies((prev) => ({
            ...prev,
            [tid]: [...(prev[tid] ?? []), optReplyEntry],
          }));
          scrollPaneTo("thread", "bottom");

          const created = extractCreatedMessage(await backend.replyBoardThread(tid, text));
          if (created) {
            // Confirm receipt WITHOUT self-populating threadCache so stale refreshes keep count 1->1->1 (astra 881 #1)
            confirmOptReply(tempId, created);
            replyTempId = null;
            const replyToast = formatDeliveryStatusToast(created.hq2Delivery, snapshot.sessions);
            if (replyToast) pushToast("info", replyToast);
            // The human wrote here: the thread is theirs to follow from now on, whatever its first post looks like.
            noteActivityClearedByYou(`thread:${tid}`);
            updateReadState((prev) =>
              markThreadSeen(prev, tid, prev.threads[tid]?.seen ?? 0, new Date().toISOString(), { joined: true }),
            );
            // A reply in a thread that asks the human for a decision is the answer. Record it as settled, so it
            // leaves Activity and loses its "asks you" mark wherever the reply was written.
            if (openRequestIdsRef.current.has(tid)) {
              void settleAnsweredThread(tid, { convId: currentConvId });
            }
            const refreshedThread = await backend.readBoardThread?.(tid).catch(() => null);
            if (refreshedThread) {
              setThreadCache((prev) => ({ ...prev, [tid]: refreshedThread }));
            }
            void backend.listBoardThreads?.().then((list) => {
              if (list) setThreads(list);
            }).catch(() => {});
          } else {
            const refreshedThread = await backend.readBoardThread?.(tid).catch(() => null);
            if (refreshedThread) {
              setThreadCache((prev) => ({ ...prev, [tid]: refreshedThread }));
            }
            const serverRepliesLite: ServerMessageLite[] = (refreshedThread?.replies ?? []).map(
              (r) => ({
                id: r.id,
                text: r.text,
                isHuman: isHumanBoardMessage(r),
                authorHandle: r.by?.handle,
              }),
            );
            removeOptReply(tempId);
            replyTempId = null;
            const echo = findServerEchoForEntry(
              optReplyEntry,
              serverRepliesLite,
              knownReceiptIdsRef.current,
              verifiedBoardAuthor,
            );
            if (!echo) {
              // Missing receipt AND absent (or ambiguous) on server -> keep draft recoverable with unconfirmed notice (astra 881 #3, 893 #1)
              const newer = draftsRef.current[submittedKey] ?? "";
              const restored = newer.trim() ? `${submittedRaw}\n${newer}` : submittedRaw;
              draftsRef.current[submittedKey] = restored;
              if (activeThreadDraftKeyRef.current === submittedKey) {
                panelPromptRef.current?.setText(restored);
              }
              if (activeMainDraftKeyRef.current === submittedKey) {
                mainPromptRef.current?.setText(restored);
              }
              pushToast("warn", "Delivery unconfirmed — draft restored; check before resending.");
              threadSlowSendRecorded = true;
              trackAnalytics({
                type: "friction.slow_send",
                channel: "thread",
                waitMs: Math.max(0, Date.now() - threadSendStartedAt),
                failed: true,
              });
              return;
            }
            knownReceiptIdsRef.current.add(echo.id);
            noteActivityClearedByYou(`thread:${tid}`);
            updateReadState((prev) =>
              markThreadSeen(prev, tid, prev.threads[tid]?.seen ?? 0, new Date().toISOString(), { joined: true }),
            );
            if (openRequestIdsRef.current.has(tid)) {
              void settleAnsweredThread(tid, { convId: currentConvId });
            }
          }
        }
        if (!threadSlowSendRecorded) {
          const elapsed = Date.now() - threadSendStartedAt;
          if (elapsed > 3_000) {
            threadSlowSendRecorded = true;
            trackAnalytics({
              type: "friction.slow_send",
              channel: "thread",
              waitMs: elapsed,
              failed: false,
            });
          }
        }
      } catch (err) {
        if (!threadSlowSendRecorded) {
          threadSlowSendRecorded = true;
          trackAnalytics({
            type: "friction.slow_send",
            channel: "thread",
            waitMs: Math.max(0, Date.now() - threadSendStartedAt),
            failed: true,
          });
        }
        if (replyTempId) removeOptReply(replyTempId);
        const errMsg = err instanceof Error ? err.message : String(err);
        const newer = draftsRef.current[submittedKey] ?? "";
        const restored = newer.trim() ? `${submittedRaw}\n${newer}` : submittedRaw;
        draftsRef.current[submittedKey] = restored;
        const stillOnSubmitted = activeThreadDraftKeyRef.current === submittedKey;
        if (stillOnSubmitted) {
          panelPromptRef.current?.setText(restored);
        }
        if (activeMainDraftKeyRef.current === submittedKey) {
          mainPromptRef.current?.setText(restored);
        }
        if (localReplyIdempotencyKey && restored.trim() === text) {
          pendingLocalSubmissionKeysRef.current[submittedKey] = {
            idempotencyKey: localReplyIdempotencyKey,
            text,
          };
        } else {
          delete pendingLocalSubmissionKeysRef.current[submittedKey];
        }
        pushToast(
          "error",
          stillOnSubmitted ? errMsg : `Thread reply failed (${errMsg}) — draft kept in that thread.`,
        );
      } finally {
        inFlightSendKeysRef.current.delete(submittedKey);
        setSendingKeys((prev) => {
          if (!prev.has(submittedKey)) return prev;
          const next = new Set(prev);
          next.delete(submittedKey);
          return next;
        });
      }
    },
    [
      sidePanel,
      backend,
      activeConvId,
      helperLocalConvId,
      isHelperWithThread,
      activeTier2Session,
      activeTeam,
      activeGroup,
      pushToast,
      hasAmbiguousRecipient,
      threadCache,
      threadLoadErrors,
      localMessagesByConv,
      workspace.localConversations,
      unsettledDecisionRetries,
      settleAnsweredThread,
      verifiedBoardAuthor,
      updateReadState,
      scrollPaneTo,
      openTeleportForCurrentView,
      runSlashCommand,
      settleMentionOnSubmit,
    ],
  );

  // Quick Switcher commands (Ctrl+K / Ctrl+O)
  const paletteCommands = useMemo<CommandPaletteItem[]>(() => {
    const cmds: CommandPaletteItem[] = [
      {
        id: "jump-activity",
        title: "Activity",
        section: "Actions",
        detail: awaiting.length > 0 ? `${awaiting.length} need you` : `${forYouUnread} new for you`,
        run: () => {
          setSidePanel(null);
          setTarget({ kind: "activity" });
          setFocusRegion("main");
        },
      },
      {
        id: "jump-hq2",
        title: "hq2 (assistant)",
        section: "Actions",
        run: () => {
          setSidePanel(null);
          setTarget({ kind: "assistant" });
          setFocusRegion("composer");
        },
      },
      {
        id: "toggle-sidebar",
        title: sidebarRevealed ? "Hide sidebar" : "Show sidebar",
        section: "Actions",
        run: () => {
          setSidebarRevealed((v) => !v);
          setFocusRegion("sidebar");
        },
      },
      {
        id: "new-team",
        title: "New team or agent",
        section: "Actions",
        run: () => setLegacyModal({ kind: "new" }),
      },
      {
        id: "import-session",
        title: "Import running session",
        section: "Actions",
        run: () => setLegacyModal({ kind: "import" }),
      },
      {
        id: "new-group",
        title: "New group",
        section: "Actions",
        detail: "mix teams & agents",
        run: () => setDialog({ kind: "new-group" }),
      },
      {
        id: "settings-main",
        title: "Settings",
        section: "Actions",
        detail: "all hq2 settings",
        run: () => setLegacyModal({ kind: "settings", section: "appearance" }),
      },
      {
        id: "settings-assistant",
        title: "Settings: Assistant",
        section: "Actions",
        detail: "assistant harness, model, effort, default harness",
        run: () => setLegacyModal({ kind: "settings", section: "assistant" }),
      },
      {
        id: "settings-agent-prompt",
        title: "Settings: Agent prompt",
        section: "Actions",
        detail: "inspect, edit, or reset unified agent system prompt",
        run: () => setLegacyModal({ kind: "settings", section: "agent-prompt" }),
      },
      {
        id: "ranking",
        title: "Settings: Point person ranking",
        section: "Actions",
        detail: workspace.pointPersonRanking.criteriaOrder.join(" → "),
        run: () => setLegacyModal({ kind: "settings", section: "point-person" }),
      },
      {
        id: "settings-appearance",
        title: "Settings: Appearance",
        section: "Actions",
        detail: "theme, mouse, reduced motion, analytics, review viewer",
        run: () => setLegacyModal({ kind: "settings", section: "appearance" }),
      },
      {
        id: "settings-quota",
        title: "Settings: Quota",
        section: "Actions",
        detail: "quota thresholds, failover notices, auto-resume",
        run: () => setLegacyModal({ kind: "settings", section: "quota" }),
      },
      {
        id: "settings-notifications",
        title: "Settings: Notifications & approvals",
        section: "Actions",
        detail: "push notifications, rate limit, phone / plugin approvals",
        run: () => setLegacyModal({ kind: "settings", section: "notifications" }),
      },
      {
        id: "settings-board",
        title: "Settings: Board",
        section: "Actions",
        detail: "Vercel Board connection & setup",
        run: () => setLegacyModal({ kind: "settings", section: "board" }),
      },
      {
        id: "settings-teams",
        title: "Settings: Teams",
        section: "Actions",
        detail: "team subagents & helper settings",
        run: () => setLegacyModal({ kind: "settings", section: "teams" }),
      },
      {
        id: "settings-templates",
        title: "Settings: Templates",
        section: "Actions",
        detail: "cooperation-model & system templates",
        run: () => setLegacyModal({ kind: "settings", section: "templates" }),
      },
      {
        id: "settings-plugins",
        title: "Settings: Plugins",
        section: "Actions",
        detail: "installed plugins, enable/disable, install",
        run: () => setLegacyModal({ kind: "settings", section: "plugins" }),
      },
      {
        id: "settings-hosts",
        title: "Settings: Hosts",
        section: "Actions",
        detail: "remote SSH hosts",
        run: () => setLegacyModal({ kind: "settings", section: "hosts" }),
      },
      {
        id: "help",
        title: "Help & shortcuts",
        section: "Actions",
        run: () => setDialog({ kind: "help" }),
      },
    ];
    if (activeTeam) {
      const team = activeTeam;
      cmds.push({
        id: "team-settings",
        title: `Team settings: #${team.name}`,
        section: "Actions",
        detail: `subagents: ${team.subagents ?? "on"} · helpers: ${team.ephemeralSubagents ?? "default"}${team.ephemeralEffort && team.ephemeralEffort !== "inherit" ? ` · effort: ${team.ephemeralEffort}` : ""}`,
        shortcut: "/team-settings",
        run: () => setDialog({ kind: "team-settings", team }),
      });
      cmds.push({
        id: "add-agent",
        title: `Add an agent to #${team.name}`,
        section: "Actions",
        run: () => openAddAgent(team),
      });
    }
    if (activeTeam || activeGroup) {
      // The point person answers when the human mentions no one. One action per member; the current one is marked.
      const where = activeTeam ? `#${activeTeam.name}` : (activeGroup?.name ?? "");
      for (const m of activeMembers) {
        const isCurrent = m.id === activePointPerson?.id;
        cmds.push({
          id: `point-${m.id}`,
          title: `Point person for ${where}: ${m.name}`,
          section: "Actions",
          detail: isCurrent ? "current" : "answers when you mention no one",
          run: () => {
            if (!backend.setPointPerson) {
              pushToast("warn", "Choosing the point person needs the updated hq2d daemon.");
              return;
            }
            // The page's top line ("<name> answers first") shows the change; a toast would cover that line.
            void backend.setPointPerson(activeConvId, m.id).catch((err: unknown) => {
              pushToast("error", `Could not make ${m.name} the point person: ${err instanceof Error ? err.message : String(err)}`);
            });
          },
        });
      }
    }
    if (activeTeam || activeGroup) {
      cmds.push({
        id: "open-panes",
        title: "Open Panes (tmux split)",
        section: "Actions",
        shortcut: "/panes",
        run: () => void handleOpenPanes(),
      });
    }
    if (activeGroup) {
      cmds.push({
        id: "remove-group",
        title: `Remove group "${activeGroup.name}"`,
        section: "Actions",
        detail: "keeps all agents running",
        run: () =>
          setDialog({
            kind: "remove-group",
            groupId: activeGroup.id,
            groupName: activeGroup.name,
          }),
      });
    }
    const interruptTarget = activeTier2Session ?? activeSolo;
    if (interruptTarget && canInterruptSession(interruptTarget, transcripts.get(interruptTarget.id))) {
      cmds.push({
        id: "interrupt-session",
        title: `Interrupt ${interruptTarget.name}`,
        section: "Actions",
        detail: interruptTarget.status === "working" ? "stop current turn" : "cancel pending requests",
        run: () => void interruptSession(interruptTarget),
      });
    }
    if (activeSolo) {
      cmds.push({
        id: "watch-session",
        title: `Watch ${activeSolo.name} session`,
        section: "Actions",
        shortcut: "/watch",
        run: () => {
          setSidePanel(null);
          setTarget({ kind: "session", sessionId: activeSolo.id, returnTo: target });
          setFocusRegion("composer");
        },
      });
    }
    const teleportSessionTarget = activeTier2Session ?? activeSolo;
    if (
      teleportSessionTarget &&
      teleportSessionTarget.kind !== "assistant" &&
      teleportSessionTarget.kind !== "work"
    ) {
      cmds.push({
        id: "teleport-target",
        title: `Teleport ${teleportSessionTarget.name}…`,
        section: "Actions",
        detail: `on ${teleportSessionTarget.host}`,
        shortcut: "/teleport",
        run: () => openTeleportForCurrentView(),
      });
    } else if (activeTeam) {
      const teamMemberCount = snapshot.sessions.filter(
        (s) => s.teamId === activeTeam.id && s.kind !== "assistant" && s.kind !== "work",
      ).length;
      cmds.push({
        id: "teleport-target",
        title: `Teleport #${activeTeam.name}…`,
        section: "Actions",
        detail: `${teamMemberCount} ${teamMemberCount === 1 ? "agent" : "agents"}`,
        shortcut: "/teleport",
        run: () => openTeleportForCurrentView(),
      });
    }
    for (const team of snapshot.teams) {
      cmds.push({
        id: `team-${team.id}`,
        title: `#${team.name}`,
        section: "Teams",
        detail: `${snapshot.sessions.filter((s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work").length} agents`,
        run: () => {
          setSidebarRevealed(false);
          openConversationPage({ kind: "team", teamId: team.id }, team.boardChannel, {
            preferChannel: true,
          });
        },
      });
    }
    for (const group of workspace.groups) {
      cmds.push({
        id: `group-${group.id}`,
        title: group.name,
        section: "Teams",
        detail: "group",
        run: () => {
          setSidebarRevealed(false);
          openConversationPage({ kind: "group", groupId: group.id }, group.boardChannel, {
            preferChannel: true,
          });
        },
      });
    }
    // Threads, so one can be found by a few words of its first line: "#team / title".
    const pageByChannel = new Map<string, { label: string; open: (threadId: string) => void }>();
    for (const team of snapshot.teams) {
      pageByChannel.set(normalizeChannel(team.boardChannel), {
        label: `#${team.name}`,
        open: (threadId) => {
          const next = { kind: "team" as const, teamId: team.id };
          setTarget(next);
          openThread(threadId, navTargetToConversationId(next));
        },
      });
    }
    for (const group of workspace.groups) {
      pageByChannel.set(normalizeChannel(group.boardChannel), {
        label: group.name,
        open: (threadId) => {
          const next = { kind: "group" as const, groupId: group.id };
          setTarget(next);
          openThread(threadId, navTargetToConversationId(next));
        },
      });
    }
    const listedThreadIds = new Set<string>();
    const pushThread = (th: BoardThreadSummary) => {
      const page = pageByChannel.get(normalizeChannel(th.channel));
      if (!page || listedThreadIds.has(th.id) || th.id.startsWith(OPTIMISTIC_ID_PREFIX)) return;
      if (classifyPost(th, { humanHandles }) !== "thread") return;
      listedThreadIds.add(th.id);
      cmds.push({
        id: `thread-${th.id}`,
        title: `${page.label} / ${stripInlineMarkdown(th.title).slice(0, 80) || "(no text)"}`,
        section: "Threads",
        detail: `${th.replyCount} ${th.replyCount === 1 ? "reply" : "replies"} · ${formatAgo(th.updatedAt)}`,
        run: () => {
          setSidebarRevealed(false);
          page.open(th.id);
        },
      });
    };
    for (const th of threads) pushThread(th);
    for (const th of teamPageData?.pageThreads ?? []) pushThread(th);
    for (const s of snapshot.sessions) {
      if (s.kind === "assistant" || s.kind === "work") continue;
      cmds.push({
        id: `agent-${s.id}`,
        title: s.name,
        section: "Agents",
        detail: `${s.status} · ${s.host}`,
        run: () => {
          setSidePanel(null);
          setSidebarRevealed(false);
          if (!s.teamId) {
            setTarget({ kind: "standalone", sessionId: s.id });
          } else {
            setTarget({ kind: "session", sessionId: s.id, returnTo: { kind: "team", teamId: s.teamId } });
          }
          setFocusRegion("composer");
        },
      });
    }
    for (const art of artifacts) {
      cmds.push({
        id: `art-${art.ref}`,
        title: `${art.latestRevisionRef} · ${art.title}`,
        section: "Board",
        detail: "Open in browser ↗",
        run: () => void handleOpenArtifactBrowser(art.ref),
      });
    }
    return cmds;
  }, [
    awaiting.length,
    forYouUnread,
    sidebarRevealed,
    workspace.pointPersonRanking.primaryOrder,
    workspace.groups,
    activeTeam,
    activeGroup,
    handleOpenPanes,
    snapshot.teams,
    snapshot.sessions,
    activeTier2Session,
    activeSolo,
    interruptSession,
    transcripts,
    backend,
    target,
    artifacts,
    handleOpenArtifactBrowser,
    threads,
    teamPageData,
    humanHandles,
    activeMembers,
    activePointPerson,
    activeConvId,
    openAddAgent,
    openTeleportForCurrentView,
    pushToast,
  ]);

  // A paste that arrives before the message box exists (right after opening a thread) is held like typed text.
  useTextPaste((text, event) => {
    const region = focusRegionRef.current;
    if (region !== "composer" && region !== "panel-composer") return;
    if (overlayOpenRef.current) return;
    const node = region === "panel-composer" ? panelComposerRef.current : mainComposerRef.current;
    if (node && !node.isDestroyed) return; // the box takes the paste itself
    event.preventDefault();
    const held = pendingTypedRef.current && pendingTypedRef.current.region === region ? pendingTypedRef.current : null;
    pendingTypedRef.current = { region, text: `${held && !held.submit ? held.text : ""}${text}` };
  });

  // Text typed while a message box was still opening goes into it as soon as it is on screen.
  useEffect(() => {
    const held = pendingTypedRef.current;
    if (!held || held.region !== focusRegionRef.current) return;
    const node = held.region === "panel-composer" ? panelComposerRef.current : mainComposerRef.current;
    if (!node || node.isDestroyed) return;
    if (held.text) {
      node.insertText(held.text);
      pendingTypedRef.current = held.submit ? { ...held, text: "" } : null;
    }
    if (!held.submit) return;
    // Send only when the destination is ready: a thread must have loaded.
    if (held.region === "panel-composer" && !activeThreadObjRef.current) return;
    pendingTypedRef.current = null;
    node.submit();
  });

  // ---- Opening and leaving a thread ----
  const sidePanelRef = useRef(sidePanel);
  sidePanelRef.current = sidePanel;
  const threadOpenMarkRef = useRef(threadOpenMark);
  threadOpenMarkRef.current = threadOpenMark;
  const activeThreadObjRef = useRef<BoardThread | null>(null);
  /** The replies drawn while "only mine" is on (null: the whole thread is drawn). */
  const threadMineIdsRef = useRef<ReadonlySet<string> | null>(null);
  /** Conversation whose page was just opened without a remembered thread, until its posts are known. */
  const pendingLandingConvRef = useRef<string | null>(null);
  /** True from the moment a thread opens until its "new since you left" line has been brought into view. */
  const threadLandingPendingRef = useRef(false);

  /**
   * Records where the human is in the open thread. With the newest reply in view: everything is read. Scrolled up:
   * the passage at the top of the view, so coming back shows the same lines (what is read does not change).
   */
  const commitThreadSeen = useCallback(
    (threadId: string) => {
      if (threadLandingPendingRef.current) return;
      // A filtered view shows other rows than the thread's replies: its end is not the end of the thread, and
      // "no lines match" has shown nothing. What is read stays as it was until the full thread is back.
      if (threadFilterRef.current) return;
      const th = activeThreadObjRef.current;
      if (!th || th.root.id !== threadId) return;
      noteActivityClearedByYou(`thread:${threadId}`);
      const sb = threadScrollRef.current;
      const total = th.replies.filter((r) => !r.id.startsWith(OPTIMISTIC_ID_PREFIX)).length;
      const now = new Date().toISOString();
      if (!isScrollBoxScrolledUp(sb)) {
        // "Only mine": the end of the short view is read only up to the last reply drawn in it; the hidden ones
        // after it stay unread, and the mark never goes back.
        const mineIds = threadMineIdsRef.current;
        const end = mineIds ? Math.min(total, mineReadThrough(th.replies, mineIds)) : total;
        updateReadState((prev) =>
          markThreadSeen(prev, threadId, mineIds ? Math.max(prev.threads[threadId]?.seen ?? 0, end) : end, now),
        );
        return;
      }
      const passage = sb && !sb.isDestroyed ? captureTopPassage(sb, "tmsg-") : null;
      if (!passage || !sb) return;
      // Reading on from the "new since you left" line: every reply whose end has been on screen is read, so the
      // count goes down as the human reads and not only when they reach the newest reply.
      const shown = captureShownThrough(sb, "tmsg-");
      let readThrough = 0;
      th.replies.forEach((r, i) => {
        if (shown.has(r.id)) readThrough = i + 1;
      });
      readThrough = Math.min(readThrough, total);
      updateReadState((prev) => {
        const cur = prev.threads[threadId];
        // No mark yet: a thread that is unread from its first reply (it appeared after tracking began) is read
        // as far as it has been shown; only a thread that predates tracking counts as read in full.
        const opened = threadOpenMarkRef.current;
        const openedSeen = opened && opened.threadId === threadId ? opened.seen : null;
        const seen = cur
          ? Math.max(cur.seen, readThrough)
          : openedSeen !== null
            ? Math.max(openedSeen, readThrough)
            : threadMineIdsRef.current
              ? readThrough
              : total;
        return markThreadSeen(prev, threadId, seen, now, {
          anchorId: passage.id,
          anchorOffset: passage.offset,
        });
      });
    },
    [isScrollBoxScrolledUp, updateReadState, noteActivityClearedByYou],
  );

  const openThread = useCallback(
    (threadId: string, convId?: string) => {
      if (threadId.startsWith(OPTIMISTIC_ID_PREFIX)) {
        pushToast("info", "That message is still being sent. It opens in a moment.");
        return;
      }
      const conv = convId ?? activeConvIdRef.current;
      const prevPanel = sidePanelRef.current;
      if (prevPanel?.kind === "thread" && prevPanel.threadId !== threadId) commitThreadSeen(prevPanel.threadId);
      const rs = readStateRef.current;
      const mark = rs.threads[threadId];
      // A thread that appeared after tracking began and was never opened is unread from its first reply.
      const summary = mark ? undefined : threadsRef.current.find((t) => t.id === threadId);
      const unreadFromStart =
        summary !== undefined && Date.parse(summary.createdAt) > Date.parse(rs.baselineAt);
      threadLandingPendingRef.current = true;
      setThreadOpenMark({
        threadId,
        seen: mark ? mark.seen : unreadFromStart ? 0 : null,
        passage: mark?.anchorId ? { id: mark.anchorId, offset: mark.anchorOffset ?? 0 } : null,
      });
      updateReadState((prev) => rememberThreadForConversation(prev, conv, threadId));
      setTeamSelByConv((prev) => (prev[conv] === threadId ? prev : { ...prev, [conv]: threadId }));
      setAnsweringRequest(null);
      setSidePanel({ kind: "thread", threadId });
      setFocusRegion("panel-composer");
    },
    [commitThreadSeen, pushToast, setFocusRegion, updateReadState],
  );

  /** One step back from a thread: the team's threads (or sidebar when viewing a helper's companion thread). */
  const closeThread = useCallback(() => {
    const conv = activeConvIdRef.current;
    const panel = sidePanelRef.current;
    if (panel?.kind === "thread") {
      commitThreadSeen(panel.threadId);
    }
    if (targetRef.current.kind === "session" && activeTier2SessionRef.current?.kind === "work") {
      setReaderZoom((z) => (z === "panel" ? null : z));
      if (!layoutRef.current.showSidebar) setSidebarRevealed(true);
      setFocusRegion("sidebar");
      return;
    }
    if (panel?.kind === "thread") {
      const leftId = panel.threadId;
      setTeamSelByConv((prev) => (prev[conv] === leftId ? prev : { ...prev, [conv]: leftId }));
    }
    updateReadState((prev) => rememberThreadForConversation(prev, conv, null));
    threadLandingPendingRef.current = false;
    setThreadOpenMark(null);
    setSidePanel(null);
    setReaderZoom((z) => (z === "panel" ? null : z));
    // Going back keeps the mode: from reading the thread to the list of threads with the keyboard on the list,
    // from the thread's message box to the page's message box.
    const wasReading = focusRegionRef.current === "panel";
    setFocusRegion(targetRef.current.kind === "activity" || wasReading ? "main" : "composer");
  }, [commitThreadSeen, setFocusRegion, updateReadState]);

  /** Opens an agent or helper session; for a helper with a companion thread, also opens its ThreadDrawer. */
  const openSessionTarget = useCallback(
    (sessionId: string, returnTo: WorkspaceNavTarget) => {
      const sess = sessionsRef.current.find((s) => s.id === sessionId);
      const hTid = sess?.kind === "work" ? sess.work?.helperThreadId : undefined;
      setAnsweringRequest(null);
      setTarget({ kind: "session", sessionId, returnTo });
      if (hTid) {
        setHelperNarrowPane("thread");
        setSidePanel({ kind: "thread", threadId: hTid });
        setFocusRegion("panel-composer");
      } else {
        setSidePanel(null);
        setFocusRegion("composer");
      }
    },
    [setFocusRegion],
  );

  /** Switches between a helper's companion thread and its live session (pane toggle at 80–119, focus switch at 120+). */
  const toggleHelperView = useCallback(() => {
    if (!isHelperWithThread) return;
    if (columns < 120) {
      setHelperNarrowPane((prev) => {
        const next = prev === "thread" ? "session" : "thread";
        setFocusRegion(next === "thread" ? "panel-composer" : "composer");
        return next;
      });
    } else {
      const cur = focusRegionRef.current;
      if (cur === "panel" || cur === "panel-composer") {
        // Side-by-side AgentSessionPane hides the duplicate composer, so focus its transcript reader.
        setFocusRegion("main");
      } else {
        setFocusRegion("panel-composer");
      }
    }
  }, [isHelperWithThread, columns, setFocusRegion]);

  // If a helper's companion thread ID appears while viewing that helper, attach it automatically.
  useEffect(() => {
    if (!isHelperWithThread || !helperThreadId) return;
    if (sidePanelRef.current?.kind === "thread" && sidePanelRef.current.threadId === helperThreadId) return;
    if (sidePanelRef.current === null) {
      setHelperNarrowPane("thread");
      setSidePanel({ kind: "thread", threadId: helperThreadId });
    }
  }, [isHelperWithThread, helperThreadId]);

  /** Where focus rests when a screen is opened: the message box, or the list on Activity (it has no box). */
  const focusContent = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind === "activity") setFocusRegion("main");
    else if (sidePanelRef.current?.kind === "thread") setFocusRegion("panel-composer");
    else setFocusRegion("composer");
  }, [setFocusRegion]);

  /** Opens a team or group: the thread last read there, else its only thread, else its list of threads. */
  const openConversationPage = useCallback(
    (
      next: Extract<WorkspaceNavTarget, { kind: "team" | "group" }>,
      channel: string | undefined,
      opts?: { preferChannel?: boolean },
    ) => {
      const conv = navTargetToConversationId(next) ?? "";
      setAnsweringRequest(null);
      setTarget(next);
      const landing = opts?.preferChannel ? null : (readStateRef.current.lastThreadByConv[conv] ?? null);
      if (landing) {
        pendingLandingConvRef.current = null;
        openThread(landing, conv);
      } else {
        // No thread remembered here (or caller explicitly chose the channel, e.g. Ctrl+K #team; N12).
        // Show the page; when `preferChannel` is not set and the page turns out to hold exactly one
        // thread, that thread is opened as soon as the page's posts are known (see the effect below).
        pendingLandingConvRef.current = !opts?.preferChannel && channel ? conv : null;
        setSidePanel(null);
        setThreadOpenMark(null);
        setFocusRegion("composer");
      }
    },
    [openThread, setFocusRegion],
  );

  /** After New Team: the team and its agents are in the list at once, and its page is open. */
  const handleTeamCreated = useCallback(
    (created: { team: Team; sessions: AgentSession[] }) => {
      setSnapshot((prev) => mergeCreatedTeam(prev, created));
      setSidebarRevealed(false);
      setSidePanel(null);
      // No toast: the page's top line ("2 agents · … answers first") and the list show the result, and a toast
      // would cover that line.
      openConversationPage({ kind: "team", teamId: created.team.id }, created.team.boardChannel);
    },
    [openConversationPage],
  );

  // A team with a single thread opens straight into it.
  const landingBoardReady =
    !snapshot.boardConfigured ||
    !backend.listBoardThreads ||
    (activePageChannel ? normalizeChannel(activePageChannel) in channelThreads : true);
  const landingLocalReady = !backend.getLocalMessages || localMessagesByConv[activeConvId] !== undefined;
  useEffect(() => {
    const conv = pendingLandingConvRef.current;
    if (!conv || conv !== activeConvId || !teamPageData) return;
    if (sidePanelRef.current) {
      pendingLandingConvRef.current = null;
      return;
    }
    if (!landingBoardReady || !landingLocalReady) return;
    pendingLandingConvRef.current = null;
    if ((draftsRef.current[`conv:${conv}`] ?? "").length > 0) return;
    const landing = resolveLandingThread(teamPageData.page, undefined);
    if (landing) openThread(landing, conv);
  }, [activeConvId, teamPageData, landingBoardReady, landingLocalReady, openThread]);

  const selectSidebarItem = useCallback(
    (item: SidebarItem, idx: number) => {
      setSidebarIdx(idx);
      if (item.kind === "team-helpers-header") {
        toggleTeamHelpers(item.teamId);
        return;
      }
      setSidebarRevealed(false);
      if (item.kind === "settings") {
        setLegacyModal({ kind: "settings", section: "appearance" });
        return;
      }
      // Enter on the row that is already showing takes you back to exactly where you were.
      if (sidebarItemMatchesTarget(item, targetRef.current)) {
        focusContent();
        return;
      }
      const leaving = sidePanelRef.current;
      if (leaving?.kind === "thread") commitThreadSeen(leaving.threadId);
      pendingLandingConvRef.current = null;
      setAnsweringRequest(null);
      if (item.kind === "activity") {
        setSidePanel(null);
        setTarget({ kind: "activity" });
        setFocusRegion("main");
      } else if (item.kind === "assistant") {
        setSidePanel(null);
        setTarget({ kind: "assistant" });
        setFocusRegion("composer");
      } else if (item.kind === "team") {
        openConversationPage({ kind: "team", teamId: item.team.id }, item.team.boardChannel);
      } else if (item.kind === "group") {
        openConversationPage({ kind: "group", groupId: item.group.id }, item.group.boardChannel);
      } else if (item.kind === "agent" || item.kind === "helper") {
        openSessionTarget(item.session.id, { kind: "team", teamId: item.teamId });
      } else if (item.kind === "standalone") {
        setSidePanel(null);
        setTarget({ kind: "standalone", sessionId: item.session.id });
        setFocusRegion("composer");
      }
    },
    [commitThreadSeen, focusContent, openConversationPage, openSessionTarget, setFocusRegion, toggleTeamHelpers],
  );

  /** Jumps selection & scroll up to the nearest unread thread above the viewport (or above the current selection). */
  const jumpToUnreadTeamThreadAbove = useCallback((): boolean => {
    const items = teamItemsRef.current;
    if (items.length === 0) return false;
    const sb = streamScrollRef.current;
    let targetIdx = -1;
    if (sb && !sb.isDestroyed) {
      const top = Math.round(sb.scrollTop);
      if (top > 0) {
        const rects = collectMountedItemRects(sb, "tp-row-");
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i]!;
          if (it.kind !== "thread" || it.newCount <= 0) continue;
          const rect = rects.get(it.id);
          if (rect && rect.localTop + rect.height <= top) {
            targetIdx = i;
            break;
          }
        }
      }
    }
    if (targetIdx < 0) {
      const cur = teamSelIdxRef.current;
      for (let i = cur - 1; i >= 0; i--) {
        const it = items[i]!;
        if (it.kind === "thread" && it.newCount > 0) {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx < 0) return false;
    teamSelIdxRef.current = targetIdx;
    const conv = activeConvIdRef.current;
    teamSelChosenRef.current[conv] = true;
    const id = items[targetIdx]!.id;
    setTeamSelByConv((prev) => ({ ...prev, [conv]: id }));
    return true;
  }, []);

  /** Moves the lit row on the team page; it stops at the ends. Returns false when it could not move. */
  const moveTeamSelection = useCallback((delta: number, absolute?: "first" | "last"): boolean => {
    const items = teamItemsRef.current;
    if (items.length === 0) return false;
    const cur = teamSelIdxRef.current;
    const next =
      absolute === "first"
        ? 0
        : absolute === "last"
          ? items.length - 1
          : Math.max(0, Math.min(items.length - 1, cur + delta));
    if (next === cur) return false;
    teamSelIdxRef.current = next;
    const conv = activeConvIdRef.current;
    teamSelChosenRef.current[conv] = true;
    const id = items[next]!.id;
    setTeamSelByConv((prev) => ({ ...prev, [conv]: id }));
    return true;
  }, []);

  /** Enter (or a click) on a row of the team page. */
  const openTeamItem = useCallback(
    (index: number) => {
      const items = teamItemsRef.current;
      const item = items[index];
      if (!item) return;
      const conv = activeConvIdRef.current;
      teamSelChosenRef.current[conv] = true;
      teamSelIdxRef.current = index;
      setTeamSelByConv((prev) => (prev[conv] === item.id ? prev : { ...prev, [conv]: item.id }));
      if (item.kind === "request") {
        const session = sessionsRef.current.find((x) => x.id === item.sessionId);
        const pending = session && liveRequestList(session, transcriptsRef.current.get(session.id))
          .find(request => request.id === item.interactionId);
        if (!pending) return;
        setDialog({
          kind: "review",
          request: {
            sessionId: item.sessionId,
            host: session?.host ?? "local",
            agentName:
              session?.kind === "work" && session.work
                ? activeTeam
                  ? `#${activeTeam.name} · helper "${session.work.title}"`
                  : item.agentName
                : (session?.name ?? item.agentName),
            cwd: session?.cwd ?? "",
            interaction: pending,
          },
        });
      } else if (item.kind === "fold") {
        setFoldExpandedByConv((prev) => ({ ...prev, [conv]: !prev[conv] }));
      } else {
        openThread(item.id, conv);
      }
    },
    [openThread],
  );

  const openingNativePrompt = useRef(false);
  const activateActivityItem = useCallback(
    (item: ActivityItem) => {
      if (item.group === "for_you" && item.unread) {
        noteActivityClearedByYou(item.id);
        void backend.markActivityRead?.([item.id]).catch(() => {});
      }
      if (item.notificationAuth) {
        setDialog({ kind: "notification-auth", request: item.notificationAuth });
        return;
      }
      if (item.assistantConsent) {
        setDialog(item.assistantConsent);
        return;
      }
      if (item.workCleanupRequest) {
        const cleanupTarget = item.target;
        if (cleanupTarget.kind === "session" && snapshot.sessions.some((s) => s.id === cleanupTarget.sessionId)) {
          openSessionTarget(cleanupTarget.sessionId, cleanupTarget.returnTo);
        }
        setDialog({ kind: "work-cleanup", request: item.workCleanupRequest });
        return;
      }
      if (item.kind === "slack_assignment" && item.externalUrl) {
        backend.openUrlInBrowser?.(item.externalUrl);
        pushToast("info", `Opened ${item.placeLabel} in Slack.`);
        return;
      }
      const session = sessionsWithAssistant(snapshot.sessions, snapshot.assistant?.session)
        .find((s) => s.id === item.sessionId);
      if (item.kind === "native_prompt") {
        if (!session || openingNativePrompt.current) return;
        openingNativePrompt.current = true;
        void executeTakeControl(session, { allowInterrupt: false, nativePromptOnly: true }).finally(() => {
          openingNativePrompt.current = false;
        });
        return;
      }
      if (item.interaction && item.sessionId) {
        if (session?.kind === "work" && item.target.kind === "session") {
          openSessionTarget(item.target.sessionId, item.target.returnTo);
        }
        setDialog({
          kind: "review",
          request: {
            sessionId: item.sessionId,
            host: session?.host ?? "local",
            agentName: session?.kind === "work" ? item.authorLabel : (session?.name ?? item.authorLabel),
            cwd: session?.cwd ?? "",
            interaction: item.interaction,
          },
        });
        return;
      }
      const leaving = sidePanelRef.current;
      if (leaving?.kind === "thread") commitThreadSeen(leaving.threadId);
      if (item.target.kind === "session") {
        openSessionTarget(item.target.sessionId, item.target.returnTo);
        if (item.threadId && session?.work?.helperThreadId !== item.threadId) {
          setHelperNarrowPane("thread");
          setSidePanel({ kind: "thread", threadId: item.threadId });
          setFocusRegion("panel-composer");
        }
        return;
      }
      setTarget(item.target);
      if (item.threadId && item.target.kind !== "activity") {
        openThread(item.threadId, navTargetToConversationId(item.target));
      } else if (item.threadId) {
        setSidePanel({ kind: "thread", threadId: item.threadId });
        setFocusRegion("panel-composer");
      } else {
        setSidePanel(null);
        setFocusRegion(item.target.kind === "activity" ? "main" : "composer");
      }
    },
    [backend, snapshot.sessions, snapshot.assistant?.session, commitThreadSeen, openThread, openSessionTarget, setFocusRegion, executeTakeControl],
  );

  // Track unread-below count when scrolled up (checks native scrollbox state directly)
  useEffect(() => {
    const count = activePosts.length;
    const scrolledUp = isScrollBoxScrolledUp(streamScrollRef.current);
    if (scrolledUp && count > lastPostCountRef.current) {
      setUnreadBelowCount((prev) => prev + (count - lastPostCountRef.current));
    } else if (!scrolledUp) {
      setUnreadBelowCount(0);
    }
    lastPostCountRef.current = count;
  }, [activePosts.length, isScrollBoxScrolledUp]);

  // Reset stream scroll and explicit post selection when switching conversations or session view
  useEffect(() => {
    setUnreadBelowCount(0);
    setSearchQuery(undefined);
    setSelectedPendingKey(null);
    setPostIdx(0);
    setCardActionIdx(0);
    lastPostCountRef.current = 0;
    const sb = streamScrollRef.current;
    if (sb && !sb.isDestroyed) {
      sb.scrollTo(Infinity);
    }
  }, [activeConvId, target.kind]);

  // Reset thread drawer scroll when opening a different thread
  const activeThreadId = sidePanel?.kind === "thread" ? sidePanel.threadId : null;
  useEffect(() => {
    setThreadPassageIdx(0);
    const sb = threadScrollRef.current;
    if (sb && !sb.isDestroyed) {
      sb.scrollTo(Infinity);
    }
  }, [activeThreadId]);

  const displayedPosts = useMemo(() => {
    if (!searchQuery || !searchQuery.trim()) return activePosts;
    const q = searchQuery.trim().toLowerCase();
    return activePosts.filter(
      (p) =>
        p.message.text.toLowerCase().includes(q) ||
        p.authorName.toLowerCase().includes(q),
    );
  }, [activePosts, searchQuery]);

  // Stable callbacks for memoized panes/drawers so typing in PromptBox never busts React.memo!
  const activePostsRef = useRef(displayedPosts);
  activePostsRef.current = displayedPosts;
  const postIdxRef = useRef(postIdx);
  postIdxRef.current = postIdx;
  const activeConvIdRef = useRef(activeConvId);
  activeConvIdRef.current = activeConvId;
  const sessionsRef = useRef(snapshot.sessions);
  sessionsRef.current = snapshot.sessions;
  const transcriptsRef = useRef(transcripts);
  transcriptsRef.current = transcripts;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const humanHandlesRef = useRef(humanHandles);
  humanHandlesRef.current = humanHandles;

  const handleOpenMenu = useCallback(() => {
    setSidebarRevealed(true);
    setFocusRegion("sidebar");
  }, []);
  const handleOpenAgents = useCallback(() => {
    setSidePanel({ kind: "agents" });
    setPanelIdx(0);
    setFocusRegion("panel");
  }, []);
  const handleOpenArtifacts = useCallback(() => {
    setSidePanel({ kind: "artifacts" });
    setPanelIdx(0);
    setFocusRegion("panel");
  }, []);
  const handleOpenSession = useCallback(
    (sessionId: string) => {
      openSessionTarget(sessionId, targetRef.current);
    },
    [openSessionTarget],
  );
  const handleOpenThread = useCallback((threadId: string) => openThread(threadId), [openThread]);
  const handleOpenArtifactBrowserCallback = useCallback(
    (ref: string, revision?: number, opts?: { view?: ArtifactCardAction["kind"]; target?: string }) => {
      void handleOpenArtifactBrowser(ref, revision, opts);
    },
    [handleOpenArtifactBrowser],
  );
  const handleOpenArtifactPassageCallback = useCallback(
    (passage: {
      ref: string;
      revision?: number;
      view?: "read" | "diff" | "walkthrough";
      target?: string;
      quote?: string;
      occurrence?: number;
      noteId?: string;
      threadMessageId?: string;
    }) => {
      void handleOpenArtifactBrowser(passage.ref, passage.revision, {
        view: passage.view,
        target: passage.target,
        quote: passage.quote,
        occurrence: passage.occurrence,
        noteId: passage.noteId,
        threadMessageId: passage.threadMessageId,
      });
    },
    [handleOpenArtifactBrowser],
  );
  const handleReviewPermission = useCallback(
    (sessionId: string, interaction: PendingInteraction) => {
      const s = sessionsRef.current.find((x) => x.id === sessionId);
      setDialog({
        kind: "review",
        request: {
          sessionId,
          host: s?.host ?? "local",
          agentName: s?.name ?? sessionId,
          cwd: s?.cwd ?? "",
          interaction,
        },
      });
    },
    [],
  );
  const handleReviewWorkCleanup = useCallback((request: PendingWorkCleanupRequest) => {
    setDialog({ kind: "work-cleanup", request });
  }, []);
  const handleAnswerRequest = useCallback(
    (post: StreamPostItem) => {
      const retry = unsettledDecisionRetries[post.id];
      setAnsweringRequest(
        retry
          ? { threadId: post.id, label: retry.label, postedAlready: true }
          : { threadId: post.id, label: `Answer ${post.authorName}'s question` },
      );
      setFocusRegionSync("composer");
    },
    [unsettledDecisionRetries, setFocusRegionSync],
  );
  const handleCreateTeam = useCallback(() => setLegacyModal({ kind: "new", initialMode: "team" }), []);
  const handleCreateAgent = useCallback(() => setLegacyModal({ kind: "new", initialMode: "solo" }), []);
  const handleConnectBoard = useCallback(() => setLegacyModal({ kind: "settings", section: "board" }), []);
  const handleSelectPost = useCallback((idx: number) => {
    setPostIdx(idx);
    setCardActionIdx(0);
    const chosen = activePostsRef.current[idx];
    if (chosen) setSelectedPendingKey({ convId: activeConvIdRef.current, postId: chosen.id });
    setFocusRegion("main");
  }, []);
  const handleSelectActivity = useCallback(
    (item: ActivityItem, idx: number) => {
      setActivityIdx(idx);
      activateActivityItem(item);
    },
    [activateActivityItem],
  );
  const handleClosePanel = useCallback(() => {
    if (sidePanelRef.current?.kind === "thread") {
      closeThread();
      return;
    }
    setSidePanel(null);
    setFocusRegion("composer");
  }, [closeThread, setFocusRegion]);

  const isWorkspaceEmpty =
    target.kind === "assistant" &&
    snapshot.teams.length === 0 &&
    workspace.groups.length === 0 &&
    snapshot.sessions.filter((s) => s.kind !== "assistant" && s.kind !== "work").length === 0 &&
    activePosts.length === 0;

  useEffect(() => {
    if (!isWorkspaceEmpty || !backend.refreshHarnesses) return;
    let cancelled = false;
    void backend
      .refreshHarnesses()
      .then((harnesses) => {
        if (!cancelled && Array.isArray(harnesses)) {
          setSnapshot((prev) => ({ ...prev, harnesses }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isWorkspaceEmpty, backend]);

  // Active thread object + thread guests — MUST stay above ANY early return so React hook count
  // never changes across terminal resize (fixes React Error #300 on 80x24 -> 79x23; reviews 477, 478)!
  const activeThreadObj = useMemo<BoardThread | null>(() => {
    if (sidePanel?.kind !== "thread") return null;
    let base: BoardThread | null = null;
    if (threadCache[sidePanel.threadId]) {
      base = threadCache[sidePanel.threadId]!;
    } else if (sidePanel.threadId.startsWith("local_")) {
      const convMsgs =
        localMessagesByConv[activeConvId] ??
        workspace.localConversations[activeConvId]?.messages ??
        [];
      const helperMsgs = helperLocalConvId
        ? (localMessagesByConv[helperLocalConvId] ??
            workspace.localConversations[helperLocalConvId]?.messages ??
            [])
        : [];
      const msgs = convMsgs.some((m) => m.id === sidePanel.threadId) ? convMsgs : helperMsgs;
      const root = msgs.find((m) => m.id === sidePanel.threadId);
      if (root) {
        base = { root, replies: msgs.filter((m) => m.threadId === root.id) };
      }
    }
    if (!base) return null;
    const pendingList = optimisticReplies[sidePanel.threadId];
    if (!pendingList || pendingList.length === 0) return base;
    const serverRepliesLite: ServerMessageLite[] = base.replies.map((r) => ({
      id: r.id,
      text: r.text,
      isHuman: isHumanBoardMessage(r),
      authorHandle: r.by?.handle,
    }));
    const extra = filterUnmatchedOptimisticEntries(
      pendingList,
      serverRepliesLite,
      knownReceiptIdsRef.current,
      verifiedBoardAuthor,
    );
    if (extra.length === 0) return base;
    return {
      ...base,
      replies: [...base.replies, ...extra.map((e) => e.message)],
    };
  }, [
    sidePanel,
    localMessagesByConv,
    workspace.localConversations,
    activeConvId,
    helperLocalConvId,
    threadCache,
    optimisticReplies,
    verifiedBoardAuthor,
  ]);

  // Live "who is typing…" indicators scoped to active channel, open thread, and sidebar (sam 843)
  const activeBoardChannelKey = activeTeam
    ? normalizeChannel(activeTeam.boardChannel)
    : activeGroup
      ? normalizeChannel(activeGroup.boardChannel)
      : "";
  const visibleChannelThreads = useMemo(() => {
    if (!activeBoardChannelKey) return [];
    return threads.filter((th) => normalizeChannel(th.channel) === activeBoardChannelKey);
  }, [threads, activeBoardChannelKey]);
  const boardTyping = useMemo(
    () =>
      resolveWorkspaceTypingIndicators({
        sessions: snapshot.sessions,
        assistantSession: snapshot.assistant?.session,
        teams: snapshot.teams,
        activeChannelKey: activeBoardChannelKey,
        visibleThreads: visibleChannelThreads,
        activeThread: sidePanel?.kind === "thread" ? activeThreadObj : null,
      }),
    [
      snapshot.sessions,
      snapshot.assistant?.session,
      snapshot.teams,
      activeBoardChannelKey,
      visibleChannelThreads,
      sidePanel?.kind,
      activeThreadObj,
    ],
  );
  const channelTypingNames = activeBoardChannelKey ? boardTyping.channelTypers : EMPTY_TYPING_NAMES;
  // The assistant chat is not a Board channel, so the Board-based typing line never covers it: say it directly.
  const assistantWorking =
    (snapshot.assistant?.session ?? snapshot.sessions.find((s) => s.kind === "assistant"))?.status === "working";
  const threadTypingNames = sidePanel?.kind === "thread" ? boardTyping.threadTypers : EMPTY_TYPING_NAMES;
  const displayedSidebarItems = useMemo<SidebarItem[]>(() => {
    if (boardTyping.typingChannels.size === 0) return sidebarItems;
    return sidebarItems.map((item) => {
      if (item.kind === "team") {
        const typing = boardTyping.typingChannels.has(normalizeChannel(item.team.boardChannel));
        return typing ? { ...item, typing } : item;
      }
      if (item.kind === "group") {
        const typing = boardTyping.typingChannels.has(normalizeChannel(item.group.boardChannel));
        return typing ? { ...item, typing } : item;
      }
      return item;
    });
  }, [sidebarItems, boardTyping.typingChannels]);

  activeThreadObjRef.current = activeThreadObj;
  // The artifact published by the thread's first post, and the ways of opening it.
  const threadRootArtifact = useMemo(
    () => (activeThreadObj ? findArtifactForMessage(activeThreadObj.root, activeArtifacts) : undefined),
    [activeThreadObj, activeArtifacts],
  );
  const threadCardActions = useMemo(
    () => (threadRootArtifact ? deriveArtifactCardActions(threadRootArtifact) : []),
    [threadRootArtifact],
  );
  const threadReplyCardSlots = useMemo(() => {
    if (!activeThreadObj || activeArtifacts.length === 0) return [];
    const slots: Array<{
      messageId: string;
      actionIndex: number;
      ref: string;
      revisionNumber: number;
      action: ArtifactCardAction;
    }> = [];
    for (const reply of activeThreadObj.replies) {
      const resolved = resolveArtifactCardForMessage(reply, activeArtifacts);
      if (!resolved) continue;
      const actions = deriveArtifactCardActions(resolved.artifact);
      actions.forEach((action, actionIndex) => {
        slots.push({
          messageId: reply.id,
          actionIndex,
          ref: resolved.artifact.ref,
          revisionNumber: resolved.revisionNumber,
          action,
        });
      });
    }
    return slots;
  }, [activeThreadObj, activeArtifacts]);
  /** Where a thread's openable sits: `scrollId` is brought into view, `rowId` is the row that must show for Enter (fable 925, astra 941 #2). */
  const threadOpenableTarget = useCallback(
    (idx: number): { scrollId: string; rowId: string; replyIdx: number } | null => {
      const t = activeThreadObjRef.current;
      if (!t) return null;
      if (idx < threadCardActions.length) {
        return { scrollId: THREAD_ARTIFACT_CARD_ID, rowId: `${THREAD_ARTIFACT_CARD_ID}-actions`, replyIdx: 0 };
      }
      const replySlotIdx = idx - threadCardActions.length;
      if (replySlotIdx < threadReplyCardSlots.length) {
        const slot = threadReplyCardSlots[replySlotIdx];
        if (!slot) return null;
        const cardId = replyArtifactCardId(slot.messageId);
        const replyIdx = Math.max(0, t.replies.findIndex((r) => r.id === slot.messageId));
        return { scrollId: cardId, rowId: `${cardId}-actions`, replyIdx };
      }
      const msgs = [t.root, ...t.replies].filter((m) => Boolean(extractArtifactPassageRef(m)));
      const msg = msgs[Math.min(replySlotIdx - threadReplyCardSlots.length, msgs.length - 1)];
      if (!msg) return null;
      const replyIdx = Math.max(0, t.replies.findIndex((r) => r.id === msg.id));
      return { scrollId: `tmsg-${msg.id}`, rowId: `tmsg-${msg.id}`, replyIdx };
    },
    [threadCardActions, threadReplyCardSlots],
  );
  /** Brings the lit openable's row into view, mounting older replies first when it sits above the loaded window. */
  const revealThreadOpenable = useCallback(
    (idx: number) => {
      const target = threadOpenableTarget(idx);
      if (!target) return;
      const scroll = () => {
        const sb = threadScrollRef.current;
        if (sb && !sb.isDestroyed && sb.findDescendantById(target.scrollId)) {
          sb.scrollChildIntoView(target.scrollId, { align: "nearest" });
        }
      };
      const bridge = threadHistoryBridgeRef.current;
      if (!bridge) {
        scroll();
        return;
      }
      bridge.ensureIndexMounted(target.replyIdx, { scrollTop: false });
      bridge.runAfterMount(scroll, { settled: true });
    },
    [threadOpenableTarget],
  );
  /** Whether the lit openable's row is at least partly on screen: only then does Enter open it. */
  const isThreadOpenableInView = useCallback(
    (idx: number): boolean => {
      const target = threadOpenableTarget(idx);
      const sb = threadScrollRef.current;
      if (!target || !sb || sb.isDestroyed) return false;
      const node = sb.findDescendantById(target.rowId);
      if (!node || node.isDestroyed) return false;
      const top = node.y - sb.content.y;
      const bottom = top + Math.max(1, node.height);
      const viewTop = sb.scrollTop;
      const viewBottom = viewTop + Math.max(1, sb.viewport.height);
      return bottom > viewTop && top < viewBottom;
    },
    [threadOpenableTarget],
  );
  const serverReplyCount = useMemo(
    () =>
      activeThreadObj
        ? activeThreadObj.replies.filter((r) => !r.id.startsWith(OPTIMISTIC_ID_PREFIX)).length
        : 0,
    [activeThreadObj],
  );
  // The "new since you left" line: drawn before the first reply the human had not seen when the thread opened.
  const threadNewMarker = useMemo(() => {
    if (!activeThreadObj || !threadOpenMark || threadOpenMark.threadId !== activeThreadObj.root.id) return null;
    if (threadOpenMark.seen === null) return null;
    const totalAtOpen = Math.min(threadOpenMark.total ?? serverReplyCount, serverReplyCount);
    const afterCount = Math.max(0, Math.min(threadOpenMark.seen, totalAtOpen));
    const count = totalAtOpen - afterCount;
    return count > 0 ? { afterCount, count } : null;
  }, [activeThreadObj, threadOpenMark, serverReplyCount]);
  const serverReplyCountRef = useRef(serverReplyCount);
  serverReplyCountRef.current = serverReplyCount;
  const threadNewMarkerRef = useRef(threadNewMarker);
  threadNewMarkerRef.current = threadNewMarker;

  // Once the thread has loaded, land on that line (or stay at the newest reply when nothing is new).
  const landedMarkRef = useRef<object | null>(null);
  const loadedThreadRootId = activeThreadObj?.root.id ?? null;
  useEffect(() => {
    if (!loadedThreadRootId || !threadOpenMark || threadOpenMark.threadId !== loadedThreadRootId) return;
    if (landedMarkRef.current === threadOpenMark) return;
    if (threadOpenMark.total === undefined) {
      // First load: fix what counted as new. The effect runs again with the completed mark.
      setThreadOpenMark({ ...threadOpenMark, total: serverReplyCountRef.current });
      return;
    }
    landedMarkRef.current = threadOpenMark;
    const marker = threadNewMarkerRef.current;
    const bridge = threadHistoryBridgeRef.current;
    // Left while reading further up: back to those same lines. New replies are below, under their line.
    const passage = threadOpenMark.passage;
    const loaded = activeThreadObjRef.current;
    if (passage && bridge && loaded) {
      const replyIdx = loaded.replies.findIndex((r) => r.id === passage.id);
      if (replyIdx >= 0 || loaded.root.id === passage.id) {
        bridge.ensureIndexMounted(Math.max(0, replyIdx), { scrollTop: false });
        bridge.runAfterMount(
          () => {
            const sb = threadScrollRef.current;
            if (sb && !sb.isDestroyed) restoreTopPassage(sb, "tmsg-", passage);
            threadLandingPendingRef.current = false;
          },
          { settled: true },
        );
        return;
      }
    }
    if (!marker || !bridge) {
      threadLandingPendingRef.current = false;
      return;
    }
    // Mount a little context above the line, then bring the line to the top of the view.
    bridge.ensureIndexMounted(Math.max(0, marker.afterCount - 2), { scrollTop: false });
    bridge.runAfterMount(
      () => {
        const sb = threadScrollRef.current;
        if (sb && !sb.isDestroyed && sb.findDescendantById("tmsg-new-marker")) {
          sb.scrollChildIntoView("tmsg-new-marker", { align: "start", inset: 1 });
        }
        threadLandingPendingRef.current = false;
      },
      { settled: true },
    );
  }, [loadedThreadRootId, threadOpenMark]);

  // While a thread is open, keep recording how far the human has read.
  useEffect(() => {
    if (!activeThreadId) return;
    const timer = setInterval(() => commitThreadSeen(activeThreadId), 1_000);
    return () => clearInterval(timer);
  }, [activeThreadId, commitThreadSeen]);

  // At start, return to the thread that was open in the restored conversation.
  const didInitialLandingRef = useRef(false);
  useEffect(() => {
    if (didInitialLandingRef.current) return;
    didInitialLandingRef.current = true;
    const cur = targetRef.current;
    if (cur.kind !== "team" && cur.kind !== "group") return;
    const conv = navTargetToConversationId(cur) ?? "";
    const last = readStateRef.current.lastThreadByConv[conv];
    if (last) openThread(last, conv);
    else pendingLandingConvRef.current = conv;
  }, [openThread]);

  const activeThreadGuests = useMemo<ThreadGuestEntry[]>(() => {
    if (sidePanel?.kind !== "thread" || !activeThreadObj) return [];
    if (target.kind !== "team" && target.kind !== "group") return [];
    const memberIds = new Set(activeMembers.map((m) => m.id));
    const removedSet = new Set(
      (workspace.removedThreadGuests[sidePanel.threadId] ?? []).map((p) => p.toLowerCase()),
    );
    const seen = new Set<string>();
    const out: ThreadGuestEntry[] = [];
    for (const m of [activeThreadObj.root, ...activeThreadObj.replies]) {
      if (!m.text.includes("@")) continue;
      const routed = resolveHumanMessageRecipients({
        text: m.text,
        conversationKind: target.kind,
        conversationId: activeConvId,
        allSessions: snapshot.sessions,
        teams: snapshot.teams,
        participants: activeMembers,
      });
      for (const inv of routed.guestInvites) {
        if (memberIds.has(inv.session.id)) continue;
        const prof = (inv.session.boardProfile ?? inv.session.name).toLowerCase();
        if (removedSet.has(prof) || seen.has(prof)) continue;
        seen.add(prof);
        out.push({
          profile: prof,
          name: inv.session.name,
          homeLabel: inv.homeLabel,
        });
      }
    }
    return out;
  }, [
    sidePanel,
    activeThreadObj,
    target.kind,
    activeConvId,
    activeMembers,
    workspace.removedThreadGuests,
    snapshot.sessions,
    snapshot.teams,
  ]);

  // Reset conversation-scoped follow/zoom/count/search state on conversation switch
  useEffect(() => {
    setStreamFollowMode(false);
    setReaderZoom(null);
    updateReaderCountPrefix("");
    setReaderStatusMsg(null);
    if (readerPromptRef.current?.pane === "stream") {
      readerPromptRef.current = null;
      setReaderPrompt(null);
    }
    streamSearchRef.current = {
      query: null,
      direction: "forward",
      highlightOn: true,
      activeRow: null,
      activeAnchor: null,
    };
    streamFilterRef.current = null;
    setStreamFilter(null);
    setStreamFilterRebuild(null);
    syncNativeSearchHighlights({
      controller: streamSearchCtrl,
      scrollbox: streamScrollRef.current,
      index: null,
      query: null,
      highlightOn: false,
      activeRow: null,
    });
  }, [activeConvId, target.kind, updateReaderCountPrefix, streamSearchCtrl]);

  // Memoized whole-history item ID arrays for single-pass native geometry lookup (0.1–0.2 ms, #778)
  const activeWatchingItems = useMemo(
    () => (target.kind === "session" && activeTier2Session ? (transcripts.get(activeTier2Session.id)?.items ?? []) : []),
    [target.kind, activeTier2Session, transcripts],
  );

  const streamItemIds = useMemo<string[]>(() => {
    if (target.kind === "session") return activeWatchingItems.map((i) => i.id);
    return displayedPosts.map((p) => p.id);
  }, [target.kind, activeWatchingItems, displayedPosts]);

  const threadMineIds = useMemo(
    () => (threadMine.on && activeThreadObj ? mineReplyIds(activeThreadObj, boardMe(humanHandles, myAccountIds)) : null),
    [threadMine.on, activeThreadObj, humanHandles, myAccountIds],
  );
  threadMineIdsRef.current = threadMineIds;
  const threadItemIds = useMemo<string[]>(
    () =>
      (activeThreadObj?.replies ?? []).filter((r) => !threadMineIds || threadMineIds.has(r.id)).map((r) => r.id),
    [activeThreadObj, threadMineIds],
  );

  // Content + width capture signatures for auto-refreshing an active `&pat` filter on resize, zoom, or arrivals
  const streamCaptureSig = useMemo(() => {
    if (target.kind === "session" && activeTier2Session) {
      return `session|${activeTier2Session.id}|${transcriptSignature(transcripts.get(activeTier2Session.id))}|${layout.mainWidth}`;
    }
    const lastPost = displayedPosts[displayedPosts.length - 1];
    const lastSig = lastPost ? `${lastPost.id}|${lastPost.message.text.length}|${lastPost.replyCount}` : "";
    return `conv|${activeConvId}|${displayedPosts.length}|${lastSig}|${layout.mainWidth}`;
  }, [target.kind, activeTier2Session, transcripts, displayedPosts, activeConvId, layout.mainWidth]);
  const streamCaptureSigRef = useRef(streamCaptureSig);
  streamCaptureSigRef.current = streamCaptureSig;

  const threadCaptureSig = useMemo(
    () => `thread|${activeThreadPanelId ?? ""}|${boardThreadSignature(activeThreadObj ?? undefined)}|${layout.panelWidth}`,
    [activeThreadPanelId, activeThreadObj, layout.panelWidth],
  );
  const threadCaptureSigRef = useRef(threadCaptureSig);
  threadCaptureSigRef.current = threadCaptureSig;

  // Cancel explicit `F` follow mode immediately if the user scrolls UP via mouse wheel / scrollbar (astra 782)
  useEffect(() => {
    if (!streamFollowMode) return;
    const sb = streamScrollRef.current;
    if (!sb || sb.isDestroyed) return;
    let lastTop = sb.scrollTop;
    const onScrollChange = () => {
      if (sb.isDestroyed) return;
      const curTop = sb.scrollTop;
      if (curTop < lastTop && isScrollBoxScrolledUp(sb)) {
        setStreamFollowMode(false);
        setReaderStatusMsg("Follow mode stopped");
      }
      lastTop = curTop;
    };
    sb.verticalScrollBar.on("change", onScrollChange);
    return () => {
      sb.verticalScrollBar.off("change", onScrollChange);
    };
  }, [streamFollowMode, isScrollBoxScrolledUp]);

  useEffect(() => {
    if (!threadFollowMode) return;
    const sb = threadScrollRef.current;
    if (!sb || sb.isDestroyed) return;
    let lastTop = sb.scrollTop;
    const onScrollChange = () => {
      if (sb.isDestroyed) return;
      const curTop = sb.scrollTop;
      if (curTop < lastTop && isScrollBoxScrolledUp(sb)) {
        setThreadFollowMode(false);
        setReaderStatusMsg("Follow mode stopped");
      }
      lastTop = curTop;
    };
    sb.verticalScrollBar.on("change", onScrollChange);
    return () => {
      sb.verticalScrollBar.off("change", onScrollChange);
    };
  }, [threadFollowMode, isScrollBoxScrolledUp]);

  // Keep explicit `F` follow mode locked to the bottom as new posts/replies/transcript turns arrive
  useEffect(() => {
    if (!streamFollowMode) return;
    const sb = streamScrollRef.current;
    if (sb && !sb.isDestroyed) {
      sb.scrollTo(Infinity);
      sb.afterLayout(() => {
        if (!sb.isDestroyed) sb.scrollTo(Infinity);
      });
    }
  }, [streamFollowMode, displayedPosts.length, activeWatchingItems.length]);

  useEffect(() => {
    if (!threadFollowMode) return;
    const sb = threadScrollRef.current;
    if (sb && !sb.isDestroyed) {
      sb.scrollTo(Infinity);
      sb.afterLayout(() => {
        if (!sb.isDestroyed) sb.scrollTo(Infinity);
      });
    }
  }, [threadFollowMode, activeThreadObj?.replies.length]);

  const measurePaneLayout = useCallback(
    (which: "stream" | "thread"): NativeScrollLayout => {
      const isThread = which === "thread";
      const activeFilterView = isThread ? threadFilterView : streamFilterView;
      const itemIds = activeFilterView
        ? activeFilterView.rows.map((r) => r.id)
        : isThread
          ? threadItemIds
          : streamItemIds;
      const sb = isThread ? threadScrollRef.current : streamScrollRef.current;
      const bridge = isThread ? threadHistoryBridgeRef.current : streamHistoryBridgeRef.current;
      const startIndex = activeFilterView ? 0 : bridge ? bridge.getStartIndex() : Math.max(0, itemIds.length - 40);
      const nodeIdPrefix = isThread ? "tmsg-" : target.kind === "session" ? "titem-" : "post-";
      const paneW = isThread ? layout.panelWidth : layout.mainWidth;
      return buildNativeScrollLayout({
        itemIds,
        startIndex,
        scrollBox: sb,
        nodeIdPrefix,
        widthKey: paneW,
        fallbackViewportHeight: Math.max(8, rows - 8),
      });
    },
    [threadFilterView, streamFilterView, threadItemIds, streamItemIds, target.kind, layout.panelWidth, layout.mainWidth, rows],
  );

  const measureStreamPosition = useCallback((): ReaderPositionInfo | null => {
    const hl = measurePaneLayout("stream");
    return measureViewportPosition(hl, streamScrollRef.current);
  }, [measurePaneLayout]);

  const measureThreadPosition = useCallback((): ReaderPositionInfo | null => {
    const hl = measurePaneLayout("thread");
    return measureViewportPosition(hl, threadScrollRef.current);
  }, [measurePaneLayout]);

  // Exact native jumps (#776/#777/#778/#780): mount the full native history on demand (measured ~283 ms
  // once on 751 real replies, 0 ms thereafter) so 50% and 20G land on the EXACT native OpenTUI row!
  const jumpPaneToGlobalLine = useCallback(
    (which: "stream" | "thread", oneBasedLine: number) => {
      const zeroLine = Math.max(0, Math.round(oneBasedLine) - 1);
      const sb = which === "thread" ? threadScrollRef.current : streamScrollRef.current;
      const bridge = which === "thread" ? threadHistoryBridgeRef.current : streamHistoryBridgeRef.current;
      if (!sb || sb.isDestroyed) return;
      if (zeroLine === 0) {
        scrollPaneTo(which, "top");
        setReaderLayoutRev((n) => n + 1);
        return;
      }
      // When `&pat` line filter is active, jump directly to the actual matching row node so scrollbox
      // top padding is never counted as a filtered line (astra 805 #1).
      const activeFilter = which === "thread" ? threadFilterRef.current : streamFilterRef.current;
      if (activeFilter) {
        if (activeFilter.matchedRows.length === 0) return;
        const targetIdx = Math.max(0, Math.min(activeFilter.matchedRows.length - 1, zeroLine));
        const itemPrefix =
          which === "thread" ? "tmsg-" : targetRef.current.kind === "session" ? "titem-" : "post-";
        const targetRow = activeFilter.matchedRows[targetIdx]!;
        const resolveFilteredTop = (): number => {
          const maxScroll = Math.max(
            0,
            Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
          );
          const node = sb.findDescendantById(`${itemPrefix}${targetRow.id}`);
          const rawTop =
            node && !node.isDestroyed
              ? Math.max(0, Math.round(node.y - scrollboxContentOriginY(sb)))
              : targetIdx;
          return Math.max(0, Math.min(maxScroll, rawTop));
        };
        sb.scrollTo(resolveFilteredTop());
        sb.afterLayout(() => {
          if (!sb.isDestroyed) {
            sb.scrollTo(resolveFilteredTop());
            setReaderLayoutRev((n) => n + 1);
          }
        });
        setReaderLayoutRev((n) => n + 1);
        return;
      }
      const applyExact = () => {
        if (sb.isDestroyed) return;
        const maxScroll = Math.max(0, Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)));
        sb.scrollTo(Math.max(0, Math.min(maxScroll, zeroLine)));
        sb.afterLayout(() => {
          if (!sb.isDestroyed) {
            const maxAfter = Math.max(
              0,
              Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
            );
            sb.scrollTo(Math.max(0, Math.min(maxAfter, zeroLine)));
            setReaderLayoutRev((n) => n + 1);
          }
        });
        setReaderLayoutRev((n) => n + 1);
      };
      const runWithMountedHistory = () => {
        if (bridge && bridge.getStartIndex() > 0) {
          bridge.ensureIndexMounted(0, { scrollTop: false });
          bridge.runAfterMount(applyExact, { settled: true });
        } else {
          applyExact();
        }
      };
      if (
        which === "stream" &&
        targetRef.current.kind === "session" &&
        !expandedTranscriptSessionsRef.current.has(targetRef.current.sessionId)
      ) {
        const sid = targetRef.current.sessionId;
        void ensureFullWatchingTranscript(sid).then(() => {
          if (targetRef.current.kind !== "session" || targetRef.current.sessionId !== sid) return;
          bridge?.ensureIndexMounted(0, { scrollTop: false });
          bridge?.runAfterMount(applyExact, { afterLayoutOnly: true, settled: true });
        });
        return;
      }
      runWithMountedHistory();
    },
    [scrollPaneTo, ensureFullWatchingTranscript],
  );

  const jumpPaneToPercent = useCallback(
    (which: "stream" | "thread", pct: number) => {
      const clampedPct = Math.max(0, Math.min(100, pct));
      const sb = which === "thread" ? threadScrollRef.current : streamScrollRef.current;
      const bridge = which === "thread" ? threadHistoryBridgeRef.current : streamHistoryBridgeRef.current;
      if (!sb || sb.isDestroyed) return;
      if (clampedPct === 0) {
        scrollPaneTo(which, "top");
        setReaderLayoutRev((n) => n + 1);
        return;
      }
      if (clampedPct >= 100) {
        scrollPaneTo(which, "bottom");
        setReaderLayoutRev((n) => n + 1);
        return;
      }
      const applyExact = () => {
        if (sb.isDestroyed) return;
        const maxScroll = Math.max(0, Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)));
        sb.scrollTo(Math.round((clampedPct / 100) * maxScroll));
        sb.afterLayout(() => {
          if (!sb.isDestroyed) {
            const maxAfter = Math.max(
              0,
              Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
            );
            sb.scrollTo(Math.round((clampedPct / 100) * maxAfter));
            setReaderLayoutRev((n) => n + 1);
          }
        });
        setReaderLayoutRev((n) => n + 1);
      };
      if (
        which === "stream" &&
        targetRef.current.kind === "session" &&
        !expandedTranscriptSessionsRef.current.has(targetRef.current.sessionId)
      ) {
        const sid = targetRef.current.sessionId;
        void ensureFullWatchingTranscript(sid).then(() => {
          if (targetRef.current.kind !== "session" || targetRef.current.sessionId !== sid) return;
          bridge?.ensureIndexMounted(0, { scrollTop: false });
          bridge?.runAfterMount(applyExact, { afterLayoutOnly: true, settled: true });
        });
        return;
      }
      if (bridge && bridge.getStartIndex() > 0) {
        bridge.ensureIndexMounted(0, { scrollTop: false });
        bridge.runAfterMount(applyExact, { settled: true });
      } else {
        applyExact();
      }
    },
    [scrollPaneTo, ensureFullWatchingTranscript],
  );

  // Commit (b): Native whole-history search (`/pat`, `?pat`, `n`/`N`, `Alt+u`) over real laid-out leaves
  const getPaneSearchParts = useCallback(
    (which: "stream" | "thread") => {
      const isThread = which === "thread";
      return {
        sb: isThread ? threadScrollRef.current : streamScrollRef.current,
        bridge: isThread ? threadHistoryBridgeRef.current : streamHistoryBridgeRef.current,
        ctrl: isThread ? threadSearchCtrl : streamSearchCtrl,
        stateRef: isThread ? threadSearchRef : streamSearchRef,
        itemPrefix: isThread ? "tmsg-" : target.kind === "session" ? "titem-" : "post-",
        setFollow: (v: boolean) => (isThread ? setThreadFollowMode(v) : setStreamFollowMode(v)),
      };
    },
    [threadSearchCtrl, streamSearchCtrl, target.kind],
  );

  const executePaneSearch = useCallback(
    (
      which: "stream" | "thread",
      opts:
        | { kind: "fresh"; rawInput: string; direction: SearchDirection }
        | { kind: "repeat"; reverse: boolean; count: number },
    ) => {
      const parts = getPaneSearchParts(which);
      const { sb, bridge, ctrl, stateRef, itemPrefix, setFollow } = parts;
      if (!sb || sb.isDestroyed) return;

      const prevState = stateRef.current;
      const query =
        opts.kind === "fresh" ? (opts.rawInput || prevState.query || "") : (prevState.query || "");
      if (!query) {
        setReaderStatusMsg(
          opts.kind === "fresh"
            ? "No previous search pattern"
            : "No previous search pattern (press / or ?)",
        );
        return;
      }

      const activeFilter = which === "thread" ? threadFilterRef.current : streamFilterRef.current;
      const storedDirection: SearchDirection =
        opts.kind === "fresh" ? opts.direction : prevState.direction;
      if (activeFilter && activeFilter.matchedRows.length === 0) {
        stateRef.current = {
          query,
          direction: storedDirection,
          highlightOn: true,
          activeRow: null,
          activeAnchor: null,
        };
        syncNativeSearchHighlights({
          controller: ctrl,
          scrollbox: sb,
          index: null,
          query,
          highlightOn: false,
          activeRow: null,
        });
        setReaderStatusMsg(`Pattern not found: ${query}`);
        setReaderLayoutRev((n) => n + 1);
        return;
      }
      const effectiveDir: SearchDirection =
        opts.kind === "fresh"
          ? opts.direction
          : opts.reverse
            ? prevState.direction === "forward"
              ? "backward"
              : "forward"
            : prevState.direction;
      const count = opts.kind === "repeat" ? Math.max(1, opts.count) : 1;
      const inclusive = opts.kind === "fresh";

      const runNow = (forceIndex: boolean, savedAnchor: ViewportAnchor | null) => {
        if (sb.isDestroyed) return;
        const index = getNativeDisplayIndex(ctrl, sb, itemPrefix, forceIndex);
        const matches = matchRows(index.rows, query);
        const viewportH = Math.max(1, Math.round(sb.viewport.height));
        const maxScroll = Math.max(0, Math.round(sb.scrollHeight) - viewportH);
        const restoredTop = resolveViewportAnchor(sb, savedAnchor);
        const curScroll = restoredTop ?? Math.max(0, Math.round(sb.scrollTop));

        // Re-resolve activeAnchor first so repeat `n`/`N` after resize or zoom starts from the true reflowed row (astra 791 #3)
        const resolvedAnchorRow =
          opts.kind === "repeat" && stateRef.current.activeAnchor
            ? resolveAnchor(index.rows, stateRef.current.activeAnchor)
            : null;
        const fromLine =
          opts.kind === "fresh"
            ? effectiveDir === "forward"
              ? curScroll
              : Math.min(
                  index.rows.length > 0 ? index.rows[index.rows.length - 1]!.row : curScroll + viewportH - 1,
                  curScroll + viewportH - 1,
                )
            : (resolvedAnchorRow ?? stateRef.current.activeRow ?? curScroll);

        const hit = findNextMatch({
          matchIndices: matches,
          fromLine,
          direction: effectiveDir,
          count,
          inclusive,
        });

        if (!hit) {
          if (restoredTop !== null) {
            sb.scrollTo(restoredTop);
            sb.afterLayout(() => {
              if (sb.isDestroyed) return;
              const settledTop = resolveViewportAnchor(sb, savedAnchor) ?? restoredTop;
              sb.scrollTo(settledTop);
              sb.requestRender();
            });
          }
          stateRef.current = {
            query,
            direction: storedDirection,
            highlightOn: true,
            activeRow: null,
            activeAnchor: null,
          };
          syncNativeSearchHighlights({
            controller: ctrl,
            scrollbox: sb,
            index,
            query,
            highlightOn: true,
            activeRow: null,
          });
          setReaderStatusMsg(`Pattern not found: ${query}`);
          setReaderLayoutRev((n) => n + 1);
          return;
        }

        setFollow(false);
        const hitAnchor = anchorForRow(index.rows, hit.lineIndex, query);
        stateRef.current = {
          query,
          direction: storedDirection,
          highlightOn: true,
          activeRow: hit.lineIndex,
          activeAnchor: hitAnchor,
        };
        const targetScroll = Math.max(0, Math.min(maxScroll, hit.lineIndex));
        sb.scrollTo(targetScroll);
        syncNativeSearchHighlights({
          controller: ctrl,
          scrollbox: sb,
          index,
          query,
          highlightOn: true,
          activeRow: hit.lineIndex,
        });
        sb.afterLayout(() => {
          if (sb.isDestroyed) return;
          const afterMax = Math.max(
            0,
            Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
          );
          sb.scrollTo(Math.max(0, Math.min(afterMax, hit.lineIndex)));
          sb.requestRender();
        });
        // Show original search direction (`storedDirection`) even after `N` so the user knows which way `n` continues (fable 792)
        setReaderStatusMsg(
          `${storedDirection === "forward" ? "/" : "?"}${query} · match ${hit.matchPos + 1}/${matches.length}${hit.wrapped ? " (wrapped)" : ""}`,
        );
        setReaderLayoutRev((n) => n + 1);
      };

      // In Watching, fetch older retained transcript turns on demand from ProtocolSessionManager (up to 240)
      // before running whole-history search so turns older than the 80-turn live tail are found (astra 793)!
      if (
        !activeFilter &&
        which === "stream" &&
        targetRef.current.kind === "session" &&
        !expandedTranscriptSessionsRef.current.has(targetRef.current.sessionId)
      ) {
        const sid = targetRef.current.sessionId;
        const savedAnchor = captureViewportAnchor(sb, itemPrefix);
        void ensureFullWatchingTranscript(sid).then(() => {
          if (targetRef.current.kind !== "session" || targetRef.current.sessionId !== sid) return;
          bridge?.ensureIndexMounted(0, { scrollTop: false });
          bridge?.runAfterMount(() => runNow(true, savedAnchor), { afterLayoutOnly: true, settled: true });
        });
        return;
      }

      // Ensure full native history is mounted and settled before indexing (fable 810, astra 811)
      if (!activeFilter && bridge && bridge.getStartIndex() > 0) {
        const savedAnchor = captureViewportAnchor(sb, itemPrefix);
        bridge.ensureIndexMounted(0, { scrollTop: false });
        bridge.runAfterMount(() => runNow(true, savedAnchor), { afterLayoutOnly: true, settled: true });
      } else {
        // Always rebuild index on a fresh `/` or `?` so text streamed onto an existing line is never missed (astra 797 #2)
        runNow(opts.kind === "fresh", null);
      }
    },
    [getPaneSearchParts, ensureFullWatchingTranscript],
  );

  const togglePaneSearchHighlight = useCallback(
    (which: "stream" | "thread", forceOff = false): boolean => {
      const { sb, ctrl, stateRef, itemPrefix } = getPaneSearchParts(which);
      const cur = stateRef.current;
      if (!cur.query) return false;
      if (forceOff && !cur.highlightOn) return false;
      const nextOn = forceOff ? false : !cur.highlightOn;
      // Preserve activeRow & activeAnchor when hiding so pressing Alt+u again restores `▸` and `T.focus` emphasis (astra 791 #2)
      let restoredRow = cur.activeRow;
      let index: ReturnType<typeof getNativeDisplayIndex> | null = null;
      if (nextOn && sb && !sb.isDestroyed) {
        index = getNativeDisplayIndex(ctrl, sb, itemPrefix, false);
        if (cur.activeAnchor) {
          restoredRow = resolveAnchor(index.rows, cur.activeAnchor) ?? cur.activeRow;
        }
      }
      stateRef.current = {
        ...cur,
        highlightOn: nextOn,
        activeRow: restoredRow,
      };
      syncNativeSearchHighlights({
        controller: ctrl,
        scrollbox: sb,
        index,
        query: cur.query,
        highlightOn: nextOn,
        activeRow: nextOn ? restoredRow : null,
      });
      setReaderStatusMsg(nextOn ? "Search highlight restored" : "Search highlight cleared");
      return true;
    },
    [getPaneSearchParts],
  );

  // Commit (c): Native `&pat` line filter (`&pat`, `&!pat`, empty `&` clears) over the exact same laid-out display rows
  const executePaneFilter = useCallback(
    (which: "stream" | "thread", rawInput: string) => {
      const { sb, bridge, ctrl, stateRef, itemPrefix, setFollow } = getPaneSearchParts(which);
      const isThread = which === "thread";
      const filterRef = isThread ? threadFilterRef : streamFilterRef;
      const setFilter = isThread ? setThreadFilter : setStreamFilter;
      const setRebuild = isThread ? setThreadFilterRebuild : setStreamFilterRebuild;
      const captureSig = isThread ? threadCaptureSigRef.current : streamCaptureSigRef.current;

      const clearActiveHighlights = () => {
        stateRef.current = {
          ...stateRef.current,
          activeRow: null,
          activeAnchor: null,
        };
        invalidateNativeDisplayIndex(ctrl);
        syncNativeSearchHighlights({
          controller: ctrl,
          scrollbox: sb,
          index: null,
          query: null,
          highlightOn: false,
          activeRow: null,
        });
      };

      const pattern = rawInput.trim();
      if (!pattern) {
        filterRef.current = null;
        setFilter(null);
        setRebuild(null);
        clearActiveHighlights();
        // Clearing a filter returns to the newest message at the bottom (and resumes follow in Watching, matching legacy App.tsx:4196; astra 805 #2).
        if (which === "stream" && targetRef.current.kind === "session") {
          setFollow(true);
        }
        const scrollToNewest = () => {
          if (!sb || sb.isDestroyed) return;
          sb.scrollTo(Infinity);
          sb.afterLayout(() => {
            if (!sb.isDestroyed) {
              sb.scrollTo(Infinity);
              setReaderLayoutRev((n) => n + 1);
            }
          });
          setReaderLayoutRev((n) => n + 1);
        };
        if (bridge) {
          bridge.runAfterMount(scrollToNewest, { afterLayoutOnly: true });
        } else if (sb && !sb.isDestroyed) {
          sb.scrollTo(Infinity);
          sb.afterLayout(scrollToNewest);
        }
        setReaderStatusMsg("Filter cleared");
        setReaderLayoutRev((n) => n + 1);
        return;
      }

      const applyFilteredRows = (nextFilter: ActivePaneFilter) => {
        setFollow(false);
        clearActiveHighlights();
        filterRef.current = nextFilter;
        setFilter(nextFilter);
        setRebuild(null);
        if (sb && !sb.isDestroyed) {
          sb.scrollTo(0);
          sb.afterLayout(() => {
            if (!sb.isDestroyed) {
              sb.scrollTo(0);
              invalidateNativeDisplayIndex(ctrl);
              sb.requestRender();
            }
          });
        }
        setReaderStatusMsg(
          nextFilter.matchedRows.length === 0
            ? `No lines match filter &${pattern}`
            : `Filtered: &${pattern} (${nextFilter.matchedRows.length}/${nextFilter.totalNonBlankLines} lines)`,
        );
        setReaderLayoutRev((n) => n + 1);
      };

      // If already filtered at the same content+width signature, re-filter the full unfiltered row snapshot in <1 ms
      const prevFilter = filterRef.current;
      if (prevFilter && prevFilter.captureSig === captureSig) {
        applyFilteredRows(applyLessLineFilter(prevFilter.allRows, pattern, captureSig));
        return;
      }

      // If already filtered but content or width changed, trigger 1-frame native `<markdown>` re-extract
      if (prevFilter) {
        clearActiveHighlights();
        const scrollRow = sb && !sb.isDestroyed ? Math.max(0, Math.round(sb.scrollTop) - 1) : 0;
        setRebuild({ pattern, targetSig: captureSig, scrollRow });
        return;
      }

      if (!sb || sb.isDestroyed) return;

      const captureAndApply = () => {
        if (sb.isDestroyed) return;
        const latestSig = isThread ? threadCaptureSigRef.current : streamCaptureSigRef.current;
        const index = buildNativeDisplayIndex(sb, itemPrefix);
        const allRows = extractFilteredSourceRows(index);
        applyFilteredRows(applyLessLineFilter(allRows, pattern, latestSig));
      };

      // In Watching, fetch older retained ProtocolSessionManager turns on demand (up to 240) before filtering!
      if (
        which === "stream" &&
        targetRef.current.kind === "session" &&
        !expandedTranscriptSessionsRef.current.has(targetRef.current.sessionId)
      ) {
        const sid = targetRef.current.sessionId;
        void ensureFullWatchingTranscript(sid).then(() => {
          if (targetRef.current.kind !== "session" || targetRef.current.sessionId !== sid) return;
          bridge?.ensureIndexMounted(0, { scrollTop: false });
          bridge?.runAfterMount(captureAndApply, { afterLayoutOnly: true, settled: true });
        });
        return;
      }

      if (bridge && bridge.getStartIndex() > 0) {
        bridge.ensureIndexMounted(0, { scrollTop: false });
        bridge.runAfterMount(captureAndApply, { afterLayoutOnly: true, settled: true });
      } else {
        captureAndApply();
      }
    },
    [getPaneSearchParts, ensureFullWatchingTranscript],
  );

  // Trigger 1-frame native `<markdown>` re-extract when content, resize, or `o` zoom changes while `&pat` is active
  useEffect(() => {
    if (streamFilter && !streamFilterRebuild && streamFilter.captureSig !== streamCaptureSig) {
      const sb = streamScrollRef.current;
      const scrollRow = sb && !sb.isDestroyed ? Math.max(0, Math.round(sb.scrollTop) - 1) : 0;
      setStreamFilterRebuild({ pattern: streamFilter.pattern, targetSig: streamCaptureSig, scrollRow });
    }
  }, [streamFilter, streamFilterRebuild, streamCaptureSig]);

  useEffect(() => {
    if (threadFilter && !threadFilterRebuild && threadFilter.captureSig !== threadCaptureSig) {
      const sb = threadScrollRef.current;
      const scrollRow = sb && !sb.isDestroyed ? Math.max(0, Math.round(sb.scrollTop) - 1) : 0;
      setThreadFilterRebuild({ pattern: threadFilter.pattern, targetSig: threadCaptureSig, scrollRow });
    }
  }, [threadFilter, threadFilterRebuild, threadCaptureSig]);

  useEffect(() => {
    if (!streamFilterRebuild) return;
    const { sb, bridge, ctrl, stateRef, itemPrefix } = getPaneSearchParts("stream");
    if (!sb || sb.isDestroyed) {
      setStreamFilterRebuild(null);
      return;
    }
    let alive = true;
    const complete = () => {
      if (!alive || sb.isDestroyed) return;
      const latestSig = streamCaptureSigRef.current;
      const index = buildNativeDisplayIndex(sb, itemPrefix);
      const allRows = extractFilteredSourceRows(index);
      const nextFilter = applyLessLineFilter(allRows, streamFilterRebuild.pattern, latestSig);
      streamFilterRef.current = nextFilter;
      setStreamFilter(nextFilter);
      setStreamFilterRebuild(null);
      invalidateNativeDisplayIndex(ctrl);
      setReaderStatusMsg((prev) =>
        prev && (prev.startsWith("Filtered: &") || prev.startsWith("No lines match filter &"))
          ? nextFilter.matchedRows.length === 0
            ? `No lines match filter &${nextFilter.pattern}`
            : `Filtered: &${nextFilter.pattern} (${nextFilter.matchedRows.length}/${nextFilter.totalNonBlankLines} lines)`
          : prev,
      );
      setReaderLayoutRev((n) => n + 1);
      sb.afterLayout(() => {
        // Guard against scrollbox teardown or a newer filter change — NOT `!alive`, since
        // `setStreamFilterRebuild(null)` above triggers this effect's cleanup before `afterLayout` fires (astra 814).
        if (sb.isDestroyed || streamFilterRef.current !== nextFilter) return;
        invalidateNativeDisplayIndex(ctrl);
        // Hold the reader's chosen filtered row across live arrivals when follow is off (astra 821).
        const savedRow = streamFilterRebuild.scrollRow;
        const maxScroll = Math.max(
          0,
          Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
        );
        sb.scrollTo(
          streamFollowMode ? Infinity : Math.max(0, Math.min(maxScroll, savedRow > 0 ? savedRow + 1 : 0)),
        );
        const curSearch = stateRef.current;
        if (curSearch.query && curSearch.highlightOn && nextFilter.matchedRows.length > 0) {
          const fIdx = getNativeDisplayIndex(ctrl, sb, itemPrefix, true);
          const nextRow =
            (curSearch.activeAnchor ? resolveAnchor(fIdx.rows, curSearch.activeAnchor) : null) ??
            matchRows(fIdx.rows, curSearch.query)[0] ??
            null;
          stateRef.current = { ...curSearch, activeRow: nextRow };
          syncNativeSearchHighlights({
            controller: ctrl,
            scrollbox: sb,
            index: fIdx,
            query: curSearch.query,
            highlightOn: true,
            activeRow: nextRow,
          });
        }
        sb.requestRender();
      });
    };
    if (bridge && bridge.getStartIndex() > 0) {
      bridge.ensureIndexMounted(0, { scrollTop: false });
      bridge.runAfterMount(complete, { afterLayoutOnly: true, settled: true });
    } else {
      afterSettledLayout(sb, complete);
    }
    return () => {
      alive = false;
    };
  }, [streamFilterRebuild, getPaneSearchParts, streamFollowMode]);

  useEffect(() => {
    if (!threadFilterRebuild) return;
    const { sb, bridge, ctrl, stateRef, itemPrefix } = getPaneSearchParts("thread");
    if (!sb || sb.isDestroyed) {
      setThreadFilterRebuild(null);
      return;
    }
    let alive = true;
    const complete = () => {
      if (!alive || sb.isDestroyed) return;
      const latestSig = threadCaptureSigRef.current;
      const index = buildNativeDisplayIndex(sb, itemPrefix);
      const allRows = extractFilteredSourceRows(index);
      const nextFilter = applyLessLineFilter(allRows, threadFilterRebuild.pattern, latestSig);
      threadFilterRef.current = nextFilter;
      setThreadFilter(nextFilter);
      setThreadFilterRebuild(null);
      invalidateNativeDisplayIndex(ctrl);
      setReaderStatusMsg((prev) =>
        prev && (prev.startsWith("Filtered: &") || prev.startsWith("No lines match filter &"))
          ? nextFilter.matchedRows.length === 0
            ? `No lines match filter &${nextFilter.pattern}`
            : `Filtered: &${nextFilter.pattern} (${nextFilter.matchedRows.length}/${nextFilter.totalNonBlankLines} lines)`
          : prev,
      );
      setReaderLayoutRev((n) => n + 1);
      sb.afterLayout(() => {
        // Guard against scrollbox teardown or a newer filter change — NOT `!alive`, since
        // `setThreadFilterRebuild(null)` above triggers this effect's cleanup before `afterLayout` fires (astra 814).
        if (sb.isDestroyed || threadFilterRef.current !== nextFilter) return;
        invalidateNativeDisplayIndex(ctrl);
        // Hold the reader's chosen filtered row across live arrivals when follow is off (astra 821).
        const savedRow = threadFilterRebuild.scrollRow;
        const maxScroll = Math.max(
          0,
          Math.round(sb.scrollHeight) - Math.max(1, Math.round(sb.viewport.height)),
        );
        sb.scrollTo(
          threadFollowMode ? Infinity : Math.max(0, Math.min(maxScroll, savedRow > 0 ? savedRow + 1 : 0)),
        );
        const curSearch = stateRef.current;
        if (curSearch.query && curSearch.highlightOn && nextFilter.matchedRows.length > 0) {
          const fIdx = getNativeDisplayIndex(ctrl, sb, itemPrefix, true);
          const nextRow =
            (curSearch.activeAnchor ? resolveAnchor(fIdx.rows, curSearch.activeAnchor) : null) ??
            matchRows(fIdx.rows, curSearch.query)[0] ??
            null;
          stateRef.current = { ...curSearch, activeRow: nextRow };
          syncNativeSearchHighlights({
            controller: ctrl,
            scrollbox: sb,
            index: fIdx,
            query: curSearch.query,
            highlightOn: true,
            activeRow: nextRow,
          });
        }
        sb.requestRender();
      });
    };
    if (bridge && bridge.getStartIndex() > 0) {
      bridge.ensureIndexMounted(0, { scrollTop: false });
      bridge.runAfterMount(complete, { afterLayoutOnly: true, settled: true });
    } else {
      afterSettledLayout(sb, complete);
    }
    return () => {
      alive = false;
    };
  }, [threadFilterRebuild, getPaneSearchParts, threadFollowMode]);

  // Invalidate cached native display indices whenever underlying message/transcript content updates (astra 797 #2)
  useEffect(() => {
    invalidateNativeDisplayIndex(streamSearchCtrl);
  }, [transcripts, threads, localMessagesByConv, streamSearchCtrl]);

  useEffect(() => {
    invalidateNativeDisplayIndex(threadSearchCtrl);
  }, [threadCache, threadSearchCtrl]);

  // Re-resolve active match anchor & re-sync highlights cleanly after terminal resize or `o` zoom reflows (astra 791 #3)
  useEffect(() => {
    for (const which of ["stream", "thread"] as const) {
      if (which === "stream" ? streamFilterRebuildRef.current : threadFilterRebuildRef.current) continue;
      const { sb, ctrl, stateRef, itemPrefix } = getPaneSearchParts(which);
      const cur = stateRef.current;
      if (!cur.query || !sb || sb.isDestroyed) continue;
      sb.afterLayout(() => {
        if (sb.isDestroyed) return;
        const latest = stateRef.current;
        if (!latest.query) return;
        const idx = getNativeDisplayIndex(ctrl, sb, itemPrefix, true);
        const nextRow = latest.activeAnchor
          ? resolveAnchor(idx.rows, latest.activeAnchor)
          : latest.activeRow;
        stateRef.current = { ...latest, activeRow: nextRow };
        if (latest.highlightOn && nextRow !== null) {
          const vpH = Math.max(1, Math.round(sb.viewport.height));
          const maxScroll = Math.max(0, Math.round(sb.scrollHeight) - vpH);
          const curTop = Math.round(sb.scrollTop);
          if (nextRow < curTop || nextRow >= curTop + vpH) {
            sb.scrollTo(Math.max(0, Math.min(maxScroll, nextRow)));
          }
        }
        syncNativeSearchHighlights({
          controller: ctrl,
          scrollbox: sb,
          index: latest.highlightOn ? idx : null,
          query: latest.query,
          highlightOn: latest.highlightOn,
          activeRow: latest.highlightOn ? nextRow : null,
        });
        setReaderLayoutRev((n) => n + 1);
      });
    }
  }, [columns, rows, readerZoom, getPaneSearchParts]);

  // Global keyboard handler:
  // - TYPING mode (composer / panel-composer): letters always type natively; Esc drops to READER
  //   (keeping draft); PgUp/PgDn scroll the focused pane; ← on empty box jumps left; ↑/↓ at
  //   textarea top/bottom edge scroll by 1 line without stealing multiline cursor motion.
  // - READER mode (main stream/watching, or thread drawer): full `less` keys (j/k/d/u/f/Space/b/g/G/F),
  //   spatial ←/→ (preserving Artifact card action cycling), ↑/↓ post selection with auto-scroll,
  //   r/i return to TYPING, Esc steps back cleanly.
  // - KEYS mode (sidebar / activity / drawers): intuitive arrows + j/k + →/Enter + r/Space to type.
  // - Tab / Shift+Tab remain supported as an alternative cycle across all regions.
  useKeyboard((key) => {
    if (key.name === "c" && (key.ctrl || key.super)) {
      const text = renderer.getSelection()?.getSelectedText() || renderer.currentFocusedRenderable?.getSelectedText();
      if (text) {
        key.preventDefault();
        key.stopPropagation();
        copySelection(text);
        return;
      }
    }
    if (paletteOpen || legacyModal) return;
    // Read at the moment of the key, not from the last render (see `focusRegionRef`).
    const focusRegion = focusRegionRef.current;
    if (dialog && dialog.kind !== "take-control-guard" && dialog.kind !== "help") return;

    if (dialog?.kind === "help") {
      if (
        key.name === "escape" ||
        key.name === "return" ||
        key.sequence === "q" ||
        key.sequence === "?" ||
        key.sequence === "h"
      ) {
        key.preventDefault();
        setDialog(null);
      }
      return;
    }

    if (dialog?.kind === "take-control-guard") {
      if (key.name === "escape") {
        key.preventDefault();
        closeDialogTracked("take-control-guard", false);
        return;
      }
      if (key.name === "left" || key.name === "up" || key.name === "right" || key.name === "down" || key.name === "tab") {
        key.preventDefault();
        setGuardIdx((i) => (key.name === "left" || key.name === "up" ? (i + 2) % 3 : (i + 1) % 3));
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        const s = dialog.session;
        closeDialogTracked("take-control-guard", guardIdx !== 2);
        if (guardIdx === 0) {
          pushToast("info", `Waiting for ${s.name}'s turn to finish before taking control…`);
          void executeTakeControl(s, { allowInterrupt: false });
        } else if (guardIdx === 1) {
          void executeTakeControl(s, { allowInterrupt: true });
        } else {
          setFocusRegionSync("composer");
        }
      }
      return;
    }

    // Inline `/pat` and `?pat` READER search prompt input capture (backed by native `<SingleLineInput>`).
    // Reads `readerPromptRef.current` synchronously so same-burst `/pattern\r` never leaks to READER commands (fable 792),
    // while delegating typing, cursor editing, and bracketed paste to native `<SingleLineInput>` once mounted (astra 791 #1)!
    const activePrompt = readerPromptRef.current;
    if (activePrompt) {
      const inputNode = readerPromptInputRef.current;
      const inputFocused = Boolean(inputNode && !inputNode.isDestroyed && inputNode.focused);
      if (key.name === "escape") {
        key.preventDefault();
        closeReaderPrompt();
        return;
      }
      if (key.name === "return" || key.name === "kpenter") {
        key.preventDefault();
        const submitted = activePrompt;
        const liveVal = inputFocused && inputNode ? inputNode.value : submitted.text;
        closeReaderPrompt();
        if (submitted.mode === "search-fwd" || submitted.mode === "search-bwd") {
          executePaneSearch(submitted.pane, {
            kind: "fresh",
            rawInput: liveVal,
            direction: submitted.mode === "search-fwd" ? "forward" : "backward",
          });
        } else if (submitted.mode === "filter") {
          executePaneFilter(submitted.pane, liveVal);
        }
        return;
      }
      if (key.name === "backspace") {
        if (inputFocused && inputNode) {
          if (inputNode.value.length === 0) {
            key.preventDefault();
            closeReaderPrompt();
          }
          // Non-empty native `<input>` handles backspace at cursor natively
          return;
        }
        key.preventDefault();
        if (activePrompt.text.length === 0) {
          closeReaderPrompt();
        } else {
          const next = { ...activePrompt, text: activePrompt.text.slice(0, -1) };
          readerPromptRef.current = next;
          setReaderPrompt(next);
        }
        return;
      }
      if (inputFocused) {
        // Native `<SingleLineInput>` owns all typing, cursor Left/Right/Home/End, Ctrl+U/W, and bracketed paste
        return;
      }
      // Pre-mount same-burst keystrokes right after `/`, `?`, or `&` before React mounts `<SingleLineInput>`
      if (key.ctrl && key.name === "u") {
        key.preventDefault();
        const next = { ...activePrompt, text: "", syncKey: ++readerPromptSyncKeyRef.current };
        readerPromptRef.current = next;
        setReaderPrompt(next);
        return;
      }
      if (!key.ctrl && !key.meta && key.sequence && key.sequence.length >= 1 && key.sequence >= " ") {
        key.preventDefault();
        const next = {
          ...activePrompt,
          text: `${activePrompt.text}${key.sequence}`,
          syncKey: ++readerPromptSyncKeyRef.current,
        };
        readerPromptRef.current = next;
        setReaderPrompt(next);
        return;
      }
      return;
    }

    // Ctrl+\: toggle between a helper's companion thread and its live session (works from typing & reading!)
    if (isHelperWithThread && key.ctrl && (key.name === "\\" || key.sequence === "\x1c")) {
      key.preventDefault();
      key.stopPropagation();
      toggleHelperView();
      return;
    }

    // Ctrl+K (or Ctrl+O alias): ALWAYS opens Quick Switcher, even from composer!
    if (key.ctrl && (key.name === "k" || key.name === "o")) {
      key.preventDefault();
      key.stopPropagation();
      trackAnalytics({
        type: "nav.command",
        kind: "shortcut",
        command: "palette",
      });
      setPaletteOpen(true);
      return;
    }

    // Ctrl+]: Jump straight to next waiting permission/decision/question (matches current hq2!)
    if (key.ctrl && (key.name === "]" || key.sequence === "\x1d")) {
      key.preventDefault();
      if (awaiting.length > 0) {
        if (awaiting.length === 1) {
          activateActivityItem(awaiting[0]!);
        } else {
          setSidePanel(null);
          setTarget({ kind: "activity" });
          setActivityIdx(0);
          setFocusRegionSync("main");
        }
      } else {
        pushToast("info", "All clear — nothing waiting for your response.");
      }
      return;
    }

    const curFocus = focusRegionRef.current;
    const activeScrollPane: "stream" | "thread" | "activity" =
      target.kind === "activity"
        ? "activity"
        : sidePanel?.kind === "thread" && (curFocus === "panel" || curFocus === "panel-composer")
          ? "thread"
          : "stream";
    const activeScrollBox =
      activeScrollPane === "thread"
        ? threadScrollRef.current
        : activeScrollPane === "activity"
          ? activityScrollRef.current
          : streamScrollRef.current;
    const activeViewportH =
      activeScrollBox && !activeScrollBox.isDestroyed && activeScrollBox.viewport.height > 0
        ? activeScrollBox.viewport.height
        : Math.max(8, rows - 8);
    // Exact `less` distances (App.tsx:3785, #770): full page overlaps by 1 line; half page is floor(h/2)
    const fullPage = Math.max(1, activeViewportH - 1);
    const halfPage = Math.max(1, Math.floor(activeViewportH / 2));
    const pageStep = fullPage;

    const isReaderFocused =
      (curFocus === "main" && target.kind !== "activity" && !isWorkspaceEmpty) ||
      (curFocus === "panel" && sidePanel?.kind === "thread");
    const activeReaderPane: "stream" | "thread" =
      curFocus === "panel" && sidePanel?.kind === "thread" ? "thread" : "stream";
    const activeFollowMode = activeReaderPane === "thread" ? threadFollowMode : streamFollowMode;
    const setActiveFollowMode = (next: boolean) => {
      if (activeReaderPane === "thread") setThreadFollowMode(next);
      else setStreamFollowMode(next);
    };

    // PgUp / PgDn / Home / End when NOT in READER (composer, Activity, sidebar): route directly to focused pane
    if (
      !isReaderFocused &&
      (key.name === "pageup" ||
        key.name === "pagedown" ||
        ((key.name === "home" || key.name === "end") &&
          curFocus !== "composer" &&
          curFocus !== "panel-composer" &&
          curFocus !== "sidebar"))
    ) {
      key.preventDefault();
      if (key.name === "pageup") {
        if (activeScrollPane === "activity") pageActivityBy(-pageStep, [...awaiting, ...forYou]);
        else scrollPaneBy(activeScrollPane, -pageStep);
      } else if (key.name === "pagedown") {
        if (activeScrollPane === "activity") pageActivityBy(pageStep, [...awaiting, ...forYou]);
        else scrollPaneBy(activeScrollPane, pageStep);
      } else if (key.name === "home") {
        scrollPaneTo(activeScrollPane, "top");
        if (activeScrollPane === "stream" && displayedPosts.length > 0) {
          postIdxRef.current = 0;
          setPostIdx(0);
          setCardActionIdx(0);
        } else if (activeScrollPane === "activity") {
          activityIdxRef.current = 0;
          setActivityIdx(0);
        }
      } else if (key.name === "end") {
        scrollPaneTo(activeScrollPane, "bottom");
        if (activeScrollPane === "stream" && displayedPosts.length > 0) {
          const last = displayedPosts.length - 1;
          postIdxRef.current = last;
          setPostIdx(last);
          setCardActionIdx(0);
        } else if (activeScrollPane === "activity") {
          const allLen = awaiting.length + forYou.length;
          const last = Math.max(0, allLen - 1);
          activityIdxRef.current = last;
          setActivityIdx(last);
        }
      }
      return;
    }

    // Ctrl+F outside READER: filter conversation posts (inside READER, Ctrl+F is `less` page-down per #770)
    if (
      !isReaderFocused &&
      key.ctrl &&
      key.name === "f" &&
      target.kind !== "activity" &&
      target.kind !== "session"
    ) {
      key.preventDefault();
      setSearchQuery((prev) => (prev === undefined ? "" : undefined));
      setFocusRegionSync("main");
      return;
    }

    // In-conversation search query typing when search bar is open and main is focused
    if (searchQuery !== undefined && curFocus === "main") {
      if (key.name === "escape") {
        key.preventDefault();
        setSearchQuery(undefined);
        return;
      }
      if (key.name === "backspace") {
        key.preventDefault();
        setSearchQuery((prev) => (prev ? prev.slice(0, -1) : ""));
        return;
      }
      if (!key.ctrl && !key.meta && key.sequence && key.sequence.length === 1 && key.sequence >= " ") {
        key.preventDefault();
        setSearchQuery((prev) => `${prev ?? ""}${key.sequence}`);
        return;
      }
    }

    // Ctrl+C: in READER Follow mode, stop follow while keeping READER open (less F);
    // otherwise quit only on empty composer and never discard a draft!
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (isReaderFocused && activeFollowMode) {
        setActiveFollowMode(false);
        updateReaderCountPrefix("");
        setReaderStatusMsg("Follow mode stopped");
        return;
      }
      const activeText = readLiveDraft(curFocus === "panel-composer");
      if (activeText.trim().length > 0) {
        pushToast("info", "Draft kept. Clear text or type /quit to exit hq2.");
      } else {
        app.exit();
      }
      return;
    }

    // Tab only completes: a name after @, a command after /, or a visible Jev mention hint.
    // Manual @ and / completions keep strict priority; Tab never moves focus and never types a tab.
    if (key.name === "tab") {
      key.preventDefault();
      if (curFocus === "composer" || curFocus === "panel-composer") {
        const isPanel = curFocus === "panel-composer";
        const prompt = isPanel ? panelPromptRef.current : mainPromptRef.current;
        if (prompt?.hasCompletions()) {
          prompt.acceptCompletion();
        } else {
          acceptMentionHint(isPanel ? "panel" : "main");
        }
      }
      return;
    }

    // Esc: stop follow -> clear count -> clear search highlight -> step out cleanly without EVER discarding a draft!
    if (key.name === "escape") {
      key.preventDefault();
      if (isReaderFocused && activeFollowMode) {
        setActiveFollowMode(false);
        updateReaderCountPrefix("");
        setReaderStatusMsg("Follow mode stopped");
        return;
      }
      if (isReaderFocused && readerCountPrefixRef.current) {
        updateReaderCountPrefix("");
        return;
      }
      if (isReaderFocused && togglePaneSearchHighlight(activeReaderPane, true)) {
        return;
      }
      if (answeringRequest) {
        setAnsweringRequest(null);
        return;
      }
      // One step back each time: dismiss visible mention hint first (staying in composer), then stop typing, then up one level.
      if (curFocus === "panel-composer") {
        if (dismissMentionHint("panel")) return;
        setFocusRegion("panel");
        return;
      }
      if (curFocus === "composer") {
        if (dismissMentionHint("main")) return;
        setFocusRegionSync("main");
        return;
      }
      if (focusRegion === "sidebar") {
        return;
      }
      if (focusRegion === "panel" && sidePanel?.kind === "thread") {
        // The guest strip closes first: a removal waiting for its second `x` is dropped, then the list folds.
        if (pendingGuestRemoval) {
          setPendingGuestRemoval(null);
          return;
        }
        if (threadGuestsExpanded && activeThreadGuests.length > 1) {
          setThreadGuestsExpanded(false);
          return;
        }
        closeThread();
        return;
      }
      if (sidePanel && sidePanel.kind !== "thread") {
        setSidePanel(null);
        setFocusRegion(target.kind === "activity" ? "main" : "composer");
        return;
      }
      if (focusRegion === "main") {
        if (readerZoom === "main") {
          setReaderZoom(null);
          return;
        }
        if (!layout.showSidebar) setSidebarRevealed(true);
        setFocusRegionSync("sidebar");
      }
      return;
    }

    // Declarative `less` READER dispatcher shared by ConversationPane, AgentSessionPane, and ThreadDrawer (#767/#770/#773)
    const handleLessScrollKey = (
      which: "stream" | "thread",
      ctx: { arrowsSelectItems?: boolean; enterOpensItem?: boolean } = {},
    ): boolean => {
      // Accumulate numeric count prefix (1-9 then 0-9, up to 5 digits) strictly inside READER
      if (
        !key.ctrl &&
        !key.meta &&
        key.sequence &&
        /^[0-9]$/.test(key.sequence) &&
        (readerCountPrefixRef.current.length > 0 || key.sequence !== "0")
      ) {
        key.preventDefault();
        if (readerCountPrefixRef.current.length < 5) {
          updateReaderCountPrefix(`${readerCountPrefixRef.current}${key.sequence}`);
        }
        return true;
      }

      const cmd = matchReaderCommand(key, ctx);
      if (!cmd) return false;

      const consumeCount = (): number | undefined => {
        const raw = readerCountPrefixRef.current;
        if (!raw) return undefined;
        updateReaderCountPrefix("");
        const n = Number.parseInt(raw, 10);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };
      const setFollow = (v: boolean) => {
        if (which === "thread") setThreadFollowMode(v);
        else setStreamFollowMode(v);
      };
      const isFollowing = which === "thread" ? threadFollowMode : streamFollowMode;

      switch (cmd.id) {
        case "reader.line-down": {
          key.preventDefault();
          const step = consumeCount() ?? 1;
          setReaderStatusMsg(null);
          scrollPaneBy(which, step);
          return true;
        }
        case "reader.line-up": {
          key.preventDefault();
          const step = consumeCount() ?? 1;
          setFollow(false);
          setReaderStatusMsg(null);
          scrollPaneBy(which, -step);
          return true;
        }
        case "reader.half-down": {
          key.preventDefault();
          const step = consumeCount() ?? halfPage;
          setReaderStatusMsg(null);
          scrollPaneBy(which, step);
          return true;
        }
        case "reader.half-up": {
          key.preventDefault();
          const step = consumeCount() ?? halfPage;
          setFollow(false);
          setReaderStatusMsg(null);
          scrollPaneBy(which, -step);
          return true;
        }
        case "reader.page-down": {
          key.preventDefault();
          // Counts on page keys count lines (e.g. `3f` moves 3 lines; bare `f` moves 1 full page with 1-line overlap)
          const step = consumeCount() ?? fullPage;
          setReaderStatusMsg(null);
          scrollPaneBy(which, step);
          return true;
        }
        case "reader.page-up": {
          key.preventDefault();
          const step = consumeCount() ?? fullPage;
          setFollow(false);
          setReaderStatusMsg(null);
          scrollPaneBy(which, -step);
          return true;
        }
        case "reader.top-or-line": {
          key.preventDefault();
          const lineNum = consumeCount();
          setFollow(false);
          setReaderStatusMsg(null);
          if (lineNum) {
            jumpPaneToGlobalLine(which, lineNum);
          } else {
            scrollPaneTo(which, "top");
            if (which === "stream" && displayedPosts.length > 0) {
              postIdxRef.current = 0;
              setPostIdx(0);
              setCardActionIdx(0);
            }
            setReaderLayoutRev((n) => n + 1);
          }
          return true;
        }
        case "reader.bottom-or-line": {
          key.preventDefault();
          const lineNum = consumeCount();
          setReaderStatusMsg(null);
          if (lineNum) {
            setFollow(false);
            jumpPaneToGlobalLine(which, lineNum);
          } else {
            scrollPaneTo(which, "bottom");
            if (which === "stream" && displayedPosts.length > 0) {
              const last = displayedPosts.length - 1;
              postIdxRef.current = last;
              setPostIdx(last);
              setCardActionIdx(0);
            }
            setReaderLayoutRev((n) => n + 1);
          }
          return true;
        }
        case "reader.percent": {
          key.preventDefault();
          const pct = consumeCount() ?? 0; // bare `%` jumps to top (0%) per #768
          setFollow(false);
          setReaderStatusMsg(null);
          jumpPaneToPercent(which, pct);
          return true;
        }
        case "reader.search-fwd": {
          key.preventDefault();
          consumeCount();
          openReaderPrompt(which, "search-fwd");
          return true;
        }
        case "reader.search-bwd": {
          key.preventDefault();
          consumeCount();
          openReaderPrompt(which, "search-bwd");
          return true;
        }
        case "reader.filter": {
          key.preventDefault();
          consumeCount();
          if (which === "thread" && threadMine.on) {
            // The line filter reads the whole thread: "only mine" is switched off first, and the status says so.
            const sb = threadScrollRef.current;
            const top = sb && !sb.isDestroyed ? captureTopPassage(sb, "tmsg-") : null;
            setThreadMine({ on: false, switched: { top }, byFilter: true });
          }
          openReaderPrompt(which, "filter");
          return true;
        }
        case "reader.mine": {
          // Only in a thread; elsewhere `m` is not a reading key.
          if (which !== "thread") return false;
          key.preventDefault();
          consumeCount();
          const sb = threadScrollRef.current;
          const turningOn = !threadMine.on;
          const top = !threadFollowMode && sb && !sb.isDestroyed ? captureTopPassage(sb, "tmsg-") : null;
          let note: string | null = null;
          if (turningOn && threadFilterRef.current) {
            threadFilterRef.current = null;
            setThreadFilter(null);
            setThreadFilterRebuild(null);
            note = "line filter cleared";
          }
          // Search marks point at rows of the view being left; the pattern is kept for n / N.
          threadSearchRef.current = { ...threadSearchRef.current, activeRow: null, activeAnchor: null };
          syncNativeSearchHighlights({
            controller: threadSearchCtrl,
            scrollbox: sb,
            index: null,
            query: null,
            highlightOn: false,
            activeRow: null,
          });
          setThreadMine({ on: turningOn, switched: { top } });
          setReaderStatusMsg(note);
          setReaderLayoutRev((n) => n + 1);
          return true;
        }
        case "reader.search-next": {
          key.preventDefault();
          const count = consumeCount() ?? 1;
          executePaneSearch(which, { kind: "repeat", reverse: false, count });
          return true;
        }
        case "reader.search-prev": {
          key.preventDefault();
          const count = consumeCount() ?? 1;
          executePaneSearch(which, { kind: "repeat", reverse: true, count });
          return true;
        }
        case "reader.search-toggle-hl": {
          key.preventDefault();
          consumeCount();
          togglePaneSearchHighlight(which, false);
          return true;
        }
        case "reader.follow": {
          key.preventDefault();
          consumeCount();
          setFollow(true);
          scrollPaneTo(which, "bottom");
          setReaderStatusMsg("FOLLOW · Esc / q / ^C to stop");
          setReaderLayoutRev((n) => n + 1);
          return true;
        }
        case "reader.zoom": {
          key.preventDefault();
          consumeCount();
          const targetZoom = which === "thread" ? "panel" : "main";
          setReaderZoom((cur) => (cur === targetZoom ? null : targetZoom));
          setReaderLayoutRev((n) => n + 1);
          return true;
        }
        case "reader.help": {
          key.preventDefault();
          consumeCount();
          setDialog({ kind: "help" });
          return true;
        }
        case "reader.type": {
          key.preventDefault();
          key.stopPropagation();
          consumeCount();
          const usePanelComposer =
            which === "thread" || Boolean(isHelperWithThread && layout.showPanel && layout.showMain);
          setFocusRegionSync(usePanelComposer ? "panel-composer" : "composer");
          return true;
        }
        case "reader.leave": {
          key.preventDefault();
          consumeCount();
          if (isFollowing) {
            setFollow(false);
            setReaderStatusMsg("Follow mode stopped");
            return true;
          }
          if (which === "thread") {
            closeThread();
          } else {
            if (readerZoom === "main") setReaderZoom(null);
            if (!layout.showSidebar) setSidebarRevealed(true);
            setFocusRegionSync("sidebar");
          }
          return true;
        }
        default:
          return false;
      }
    };

    // TYPING mode (the message box of the page, or of the open thread)
    // Plain Enter is handled natively by OpenTUI `<textarea onSubmit>` (OpenCode pattern)!
    if (curFocus === "composer" || curFocus === "panel-composer") {
      const isPanel = curFocus === "panel-composer";
      const activeRef = isPanel ? panelComposerRef.current : mainComposerRef.current;
      const activePrompt = isPanel ? panelPromptRef.current : mainPromptRef.current;
      const plain = !key.ctrl && !key.meta && !key.shift;
      // The box for this destination is not on screen yet (a thread that is still opening). Hold what is typed
      // and put it into the box when it appears, so nothing typed right after Enter is lost or run as a command.
      if (!activeRef || activeRef.isDestroyed) {
        const seq = key.sequence ?? "";
        const held = pendingTypedRef.current && pendingTypedRef.current.region === curFocus ? pendingTypedRef.current : null;
        if (!key.ctrl && !key.meta && seq.length >= 1 && !/[\x00-\x1f\x7f]/.test(seq)) {
          key.preventDefault();
          pendingTypedRef.current = { region: curFocus, text: `${held && !held.submit ? held.text : ""}${seq}` };
        } else if ((key.name === "return" || key.name === "kpenter") && plain && held && held.text.trim()) {
          key.preventDefault();
          pendingTypedRef.current = { ...held, submit: true };
        }
        return;
      }
      // A key typed into the box by hand cancels an Enter that was still being held for it.
      if (pendingTypedRef.current?.submit) pendingTypedRef.current = null;
      const liveText = readLiveDraft(isPanel);
      if (activePrompt?.hasCompletions()) {
        if (key.name === "up") {
          key.preventDefault();
          activePrompt.moveCompletion(-1);
          return;
        }
        if (key.name === "down") {
          key.preventDefault();
          activePrompt.moveCompletion(1);
          return;
        }
      }
      // On the empty welcome screen, Up arrow from an empty message box jumps straight to the setup actions (reviews 654, 655)
      if (isWorkspaceEmpty && !isPanel && liveText.length === 0 && key.name === "up") {
        key.preventDefault();
        setFocusRegionSync("main");
        return;
      }
      // On a team's page the lit thread is chosen and opened without leaving the box: ↑ ↓ choose, and Enter opens
      // it while nothing has been typed. With text in the box, Enter sends and ↑ ↓ move in the text first.
      if (!isPanel && onTeamPage && !answeringRequest) {
        if (key.name === "up" && plain && !canMoveCursorUpInTextarea(activeRef)) {
          key.preventDefault();
          moveTeamSelection(-1);
          return;
        }
        if (key.name === "down" && plain && !canMoveCursorDownInTextarea(activeRef)) {
          key.preventDefault();
          moveTeamSelection(1);
          return;
        }
        const wantsOpen =
          ((key.name === "return" || key.name === "kpenter") && plain && liveText.trim().length === 0) ||
          (key.name === "right" && plain && liveText.length === 0);
        if (wantsOpen && teamItemsRef.current.length > 0) {
          key.preventDefault();
          openTeamItem(teamSelIdxRef.current);
          return;
        }
      }
      // ← from an empty box is one step back: from a thread to the team's threads, from a page to the list.
      if (key.name === "left" && plain && liveText.length === 0) {
        key.preventDefault();
        if (isPanel && sidePanel?.kind === "thread") {
          closeThread();
        } else {
          if (!layout.showSidebar) setSidebarRevealed(true);
          setFocusRegionSync("sidebar");
        }
        return;
      }
      // Edge ↑/↓ in composer: scroll the focused pane by 1 line only when cursor is already at top/bottom edge!
      if (key.name === "up" && plain && !canMoveCursorUpInTextarea(activeRef)) {
        key.preventDefault();
        scrollPaneBy(activeScrollPane, -1);
        return;
      }
      if (key.name === "down" && plain && !canMoveCursorDownInTextarea(activeRef)) {
        key.preventDefault();
        scrollPaneBy(activeScrollPane, 1);
        return;
      }
      // Ctrl+U / Ctrl+D when composer is empty: half-page scroll focused pane (otherwise Emacs editing wins)
      if (key.ctrl && liveText.length === 0 && (key.name === "u" || key.name === "d")) {
        key.preventDefault();
        scrollPaneBy(activeScrollPane, key.name === "u" ? -halfPage : halfPage);
        return;
      }
      return;
    }

    // Sidebar navigation (KEYS mode — mirrors current hq2's Agent List ergonomics)
    if (curFocus === "sidebar") {
      if (key.name === "up" || (!key.ctrl && !key.meta && key.sequence === "k")) {
        key.preventDefault();
        setSidebarIdx((i) => (sidebarItems.length ? (i - 1 + sidebarItems.length) % sidebarItems.length : 0));
      } else if (key.name === "down" || (!key.ctrl && !key.meta && key.sequence === "j")) {
        key.preventDefault();
        setSidebarIdx((i) => (sidebarItems.length ? (i + 1) % sidebarItems.length : 0));
      } else if (!key.ctrl && !key.meta && (key.sequence === "g" || key.name === "home")) {
        key.preventDefault();
        setSidebarIdx(0);
      } else if (!key.ctrl && !key.meta && (key.sequence === "G" || key.name === "end")) {
        key.preventDefault();
        setSidebarIdx(Math.max(0, sidebarItems.length - 1));
      } else if (
        key.name === "return" ||
        key.name === "kpenter" ||
        key.name === "right" ||
        (!key.ctrl && !key.meta && key.sequence === "l")
      ) {
        key.preventDefault();
        const item = sidebarItems[Math.min(sidebarIdx, sidebarItems.length - 1)];
        if (item) selectSidebarItem(item, sidebarIdx);
      } else if (!key.ctrl && !key.meta && (key.sequence === " " || key.name === "space")) {
        key.preventDefault();
        key.stopPropagation();
        const item = sidebarItems[Math.min(sidebarIdx, sidebarItems.length - 1)];
        if (item?.kind === "team-helpers-header") {
          toggleTeamHelpers(item.teamId);
        } else {
          setSidebarRevealed(false);
          setFocusRegionSync(target.kind === "activity" ? "main" : "composer");
        }
      } else if (!key.ctrl && !key.meta && (key.sequence === "r" || key.sequence === "i")) {
        key.preventDefault();
        key.stopPropagation();
        setSidebarRevealed(false);
        setFocusRegionSync(target.kind === "activity" ? "main" : "composer");
      } else if (!key.ctrl && !key.meta && key.sequence === "n") {
        key.preventDefault();
        setLegacyModal({ kind: "new", initialMode: "team" });
      } else if (!key.ctrl && !key.meta && key.sequence === "a") {
        const team = sidebarItemTeam(sidebarItems[Math.min(sidebarIdx, sidebarItems.length - 1)]);
        if (team) {
          key.preventDefault();
          openAddAgent(team);
        }
      } else if (!key.ctrl && !key.meta && key.sequence === "m") {
        key.preventDefault();
        setLegacyModal({ kind: "import" });
      } else if (!key.ctrl && !key.meta && key.sequence === "S") {
        key.preventDefault();
        setLegacyModal({ kind: "settings", section: "appearance" });
      } else if (!key.ctrl && !key.meta && key.sequence === "?") {
        key.preventDefault();
        setDialog({ kind: "help" });
      } else if (!key.ctrl && !key.meta && key.sequence === ":") {
        key.preventDefault();
        setPaletteOpen(true);
      } else if (!key.ctrl && !key.meta && key.sequence === "q") {
        key.preventDefault();
        const hasDrafts = Object.values(draftsRef.current).some((v) => v.trim().length > 0);
        if (hasDrafts) {
          pushToast("info", "Unsaved drafts kept. Type /quit to exit hq2.");
        } else {
          app.exit();
        }
      } else if (!key.defaultPrevented) {
        const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
        if (keyToken) noteNoopKey(keyToken);
        return;
      }
      flushNoopKey();
      return;
    }

    // Main region (Activity list, Watching transcript READER, Welcome actions, or Channel stream READER)
    if (curFocus === "main") {
      if (target.kind === "activity") {
        const allAct = [...awaiting, ...forYou];
        if (key.name === "up" || (!key.ctrl && !key.meta && key.sequence === "k")) {
          key.preventDefault();
          const next = allAct.length ? (activityIdxRef.current - 1 + allAct.length) % allAct.length : 0;
          activityIdxRef.current = next;
          setActivityIdx(next);
          scrollActivityIntoView(allAct[next]?.id);
        } else if (key.name === "down" || (!key.ctrl && !key.meta && key.sequence === "j")) {
          key.preventDefault();
          const next = allAct.length ? (activityIdxRef.current + 1) % allAct.length : 0;
          activityIdxRef.current = next;
          setActivityIdx(next);
          scrollActivityIntoView(allAct[next]?.id);
        } else if (key.ctrl && key.name === "u") {
          key.preventDefault();
          pageActivityBy(-halfPage, allAct);
        } else if (key.ctrl && key.name === "d") {
          key.preventDefault();
          pageActivityBy(halfPage, allAct);
        } else if (!key.ctrl && !key.meta && key.sequence === "u") {
          key.preventDefault();
          pageActivityBy(-halfPage, allAct);
        } else if (!key.ctrl && !key.meta && key.sequence === "d") {
          key.preventDefault();
          pageActivityBy(halfPage, allAct);
        } else if (!key.ctrl && !key.meta && (key.sequence === "f" || key.sequence === " " || key.name === "space")) {
          key.preventDefault();
          pageActivityBy(pageStep, allAct);
        } else if (!key.ctrl && !key.meta && (key.sequence === "b" || key.sequence === "w")) {
          key.preventDefault();
          pageActivityBy(-pageStep, allAct);
        } else if (!key.ctrl && !key.meta && key.sequence === "g") {
          key.preventDefault();
          activityIdxRef.current = 0;
          setActivityIdx(0);
          scrollPaneTo("activity", "top");
        } else if (!key.ctrl && !key.meta && key.sequence === "G") {
          key.preventDefault();
          const last = Math.max(0, allAct.length - 1);
          activityIdxRef.current = last;
          setActivityIdx(last);
          scrollPaneTo("activity", "bottom");
        } else if (key.name === "left" || (!key.ctrl && !key.meta && (key.sequence === "h" || key.sequence === "q"))) {
          key.preventDefault();
          if (!layout.showSidebar) setSidebarRevealed(true);
          setFocusRegion("sidebar");
        } else if (!key.ctrl && !key.meta && key.sequence === "S") {
          key.preventDefault();
          setLegacyModal({ kind: "settings", section: "appearance" });
        } else if (!key.ctrl && !key.meta && key.sequence === "?") {
          key.preventDefault();
          setDialog({ kind: "help" });
        } else if (!key.ctrl && !key.meta && key.sequence === ":") {
          key.preventDefault();
          setPaletteOpen(true);
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const chosen = allAct[Math.min(activityIdxRef.current, Math.max(0, allAct.length - 1))];
          if (chosen) activateActivityItem(chosen);
        }
      } else if (target.kind === "session" && activeTier2Session) {
        const livePending =
          activeTier2Session.pendingInteraction ??
          transcripts.get(activeTier2Session.id)?.pendingInteraction;
        const pendingCleanup = pendingCleanupBySessionId.get(activeTier2Session.id);
        if (isHelperWithThread && !key.ctrl && !key.meta && key.sequence === "v") {
          key.preventDefault();
          key.stopPropagation();
          toggleHelperView();
          return;
        }
        if (handleLessScrollKey("stream", { arrowsSelectItems: false, enterOpensItem: Boolean(livePending || pendingCleanup) })) return;
        if (key.name === "right") {
          key.preventDefault();
          key.stopPropagation();
          setFocusRegionSync(
            isHelperWithThread && layout.showPanel && layout.showMain ? "panel-composer" : "composer",
          );
        } else if (key.name === "left") {
          key.preventDefault();
          if (readerZoom === "main") setReaderZoom(null);
          if (!layout.showSidebar) setSidebarRevealed(true);
          setFocusRegionSync("sidebar");
        } else if (!key.ctrl && !key.meta && key.sequence === ":") {
          key.preventDefault();
          setPaletteOpen(true);
        } else if (key.name === "return" || key.name === "kpenter") {
          if (livePending) {
            key.preventDefault();
            setDialog({
              kind: "review",
              request: {
                sessionId: activeTier2Session.id,
                host: activeTier2Session.host,
                agentName: activeTier2Session.name,
                cwd: activeTier2Session.cwd,
                interaction: livePending,
              },
            });
          } else if (pendingCleanup) {
            key.preventDefault();
            setDialog({ kind: "work-cleanup", request: pendingCleanup });
          }
        }
      } else if (isWorkspaceEmpty) {
        const runWelcomeAction = (idx: number) => {
          if (idx === 0) setLegacyModal({ kind: "new", initialMode: "team" });
          else if (idx === 1) setLegacyModal({ kind: "new", initialMode: "solo" });
          else setLegacyModal({ kind: "settings", section: "board" });
        };
        if (key.name === "left" || key.name === "up") {
          key.preventDefault();
          setWelcomeActionIdx((i) => (i + 2) % 3);
        } else if (key.name === "right") {
          key.preventDefault();
          setWelcomeActionIdx((i) => (i + 1) % 3);
        } else if (key.name === "down" || (!key.ctrl && !key.meta && (key.sequence === "r" || key.sequence === "i" || key.sequence === " "))) {
          key.preventDefault();
          key.stopPropagation();
          setFocusRegionSync("composer");
        } else if (!key.ctrl && !key.meta && key.sequence === "S") {
          key.preventDefault();
          setLegacyModal({
            kind: "settings",
            section: target.kind === "assistant" ? "assistant" : "appearance",
          });
        } else if (!key.ctrl && !key.meta && key.sequence === "?") {
          key.preventDefault();
          setDialog({ kind: "help" });
        } else if (!key.ctrl && !key.meta && key.sequence === ":") {
          key.preventDefault();
          setPaletteOpen(true);
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          runWelcomeAction(welcomeActionIdx);
        }
      } else if (onTeamPage) {
        // A team's list of threads, with the keyboard on the list (reading mode).
        const letter = !key.ctrl && !key.meta ? key.sequence : undefined;
        if (key.name === "up" || letter === "k") {
          key.preventDefault();
          moveTeamSelection(-1);
        } else if (key.name === "down" || letter === "j") {
          key.preventDefault();
          moveTeamSelection(1);
        } else if (key.name === "home" || letter === "g") {
          key.preventDefault();
          moveTeamSelection(0, "first");
        } else if (key.name === "end" || letter === "G") {
          key.preventDefault();
          moveTeamSelection(0, "last");
        } else if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
          key.preventDefault();
          scrollPaneBy("stream", key.name === "pageup" ? -pageStep : -halfPage);
        } else if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
          key.preventDefault();
          scrollPaneBy("stream", key.name === "pagedown" ? pageStep : halfPage);
        } else if (key.name === "return" || key.name === "kpenter" || key.name === "right" || letter === "l") {
          key.preventDefault();
          if (teamItemsRef.current.length > 0) openTeamItem(teamSelIdxRef.current);
          else setFocusRegion("composer");
        } else if (letter === "[") {
          key.preventDefault();
          jumpToUnreadTeamThreadAbove();
        } else if (letter === "r" || letter === "i") {
          key.preventDefault();
          setFocusRegion("composer");
        } else if (key.name === "left" || letter === "q") {
          key.preventDefault();
          if (!layout.showSidebar) setSidebarRevealed(true);
          setFocusRegion("sidebar");
        } else if (letter === "S") {
          key.preventDefault();
          setLegacyModal({ kind: "settings", section: "appearance" });
        } else if (letter === "?" || letter === "h") {
          key.preventDefault();
          setDialog({ kind: "help" });
        } else if (letter === ":") {
          key.preventDefault();
          setPaletteOpen(true);
        }
      } else {
        // Conversation stream READER mode
        if (!key.ctrl && !key.meta && key.sequence === "S") {
          key.preventDefault();
          setLegacyModal({
            kind: "settings",
            section: target.kind === "assistant" ? "assistant" : "appearance",
          });
          return;
        }
        if (
          target.kind === "assistant" &&
          displayedPosts.length === 0 &&
          snapshot.assistant?.config.enabled !== false &&
          !snapshot.assistant?.config.harness &&
          (key.name === "return" || key.name === "kpenter")
        ) {
          const firstInstalled = snapshot.harnesses.find((h) => h.available);
          if (firstInstalled && backend.updateConfig) {
            key.preventDefault();
            void backend
              .updateConfig({ assistant: { enabled: true, harness: firstInstalled.id } })
              .then((nextSnap) => {
                setSnapshot(nextSnap);
                pushToast("info", `Enabled hq2 Assistant (${firstInstalled.id})`);
              })
              .catch((err) => {
                pushToast("error", err instanceof Error ? err.message : String(err));
              });
            return;
          }
        }
        if (handleLessScrollKey("stream", { arrowsSelectItems: true, enterOpensItem: true })) return;
        if (key.name === "up") {
          key.preventDefault();
          const curIdx = postIdxRef.current;
          if (curIdx > 0) {
            const nextIdx = curIdx - 1;
            postIdxRef.current = nextIdx;
            setPostIdx(nextIdx);
            setCardActionIdx(0);
            const nextPost = displayedPosts[nextIdx];
            if (nextPost) setSelectedPendingKey({ convId: activeConvId, postId: nextPost.id });
            scrollPostIntoView(nextIdx, nextPost?.id);
          } else {
            scrollPaneBy("stream", -1);
          }
        } else if (key.name === "down") {
          key.preventDefault();
          const lastIdx = Math.max(0, displayedPosts.length - 1);
          const curIdx = postIdxRef.current;
          if (curIdx < lastIdx) {
            const nextIdx = curIdx + 1;
            postIdxRef.current = nextIdx;
            setPostIdx(nextIdx);
            setCardActionIdx(0);
            const nextPost = displayedPosts[nextIdx];
            if (nextPost) setSelectedPendingKey({ convId: activeConvId, postId: nextPost.id });
            scrollPostIntoView(nextIdx, nextPost?.id);
          } else {
            scrollPaneBy("stream", 1);
          }
        } else if (key.name === "left") {
          key.preventDefault();
          const post = displayedPosts[Math.min(postIdx, Math.max(0, displayedPosts.length - 1))];
          const art = post ? (post.artifact ?? findArtifactForMessage(post.message, activeArtifacts)) : undefined;
          const total = post && art ? deriveArtifactCardActions(art).length + (post.replyCount > 0 ? 1 : 0) : 0;
          if (total > 1 && cardActionIdx > 0) {
            setCardActionIdx((i) => Math.max(0, i - 1));
          } else {
            if (!layout.showSidebar) setSidebarRevealed(true);
            setFocusRegionSync("sidebar");
          }
        } else if (key.name === "right") {
          key.preventDefault();
          key.stopPropagation();
          const post = displayedPosts[Math.min(postIdx, Math.max(0, displayedPosts.length - 1))];
          const art = post ? (post.artifact ?? findArtifactForMessage(post.message, activeArtifacts)) : undefined;
          const total = post && art ? deriveArtifactCardActions(art).length + (post.replyCount > 0 ? 1 : 0) : 0;
          if (total > 1 && cardActionIdx < total - 1) {
            setCardActionIdx((i) => Math.min(total - 1, i + 1));
          } else if (hasPanel) {
            setFocusRegionSync("panel");
          } else {
            setFocusRegionSync("composer");
          }
        } else if (!key.ctrl && !key.meta && (key.sequence === "r" || key.sequence === "i")) {
          key.preventDefault();
          key.stopPropagation();
          setFocusRegionSync("composer");
        } else if (!key.ctrl && !key.meta && key.sequence === "q") {
          key.preventDefault();
          if (!layout.showSidebar) setSidebarRevealed(true);
          setFocusRegionSync("sidebar");
        } else if (!key.ctrl && !key.meta && (key.sequence === "?" || key.sequence === "h")) {
          key.preventDefault();
          setDialog({ kind: "help" });
        } else if (!key.ctrl && !key.meta && key.sequence === ":") {
          key.preventDefault();
          setPaletteOpen(true);
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const post = displayedPosts[Math.min(postIdx, Math.max(0, displayedPosts.length - 1))];
          if (!post) {
            setFocusRegion("composer");
            return;
          }
          if (post.pendingInteraction && post.sessionId) {
            setSelectedPendingKey({ convId: activeConvId, postId: post.id });
            const s = snapshot.sessions.find((x) => x.id === post.sessionId);
            setDialog({
              kind: "review",
              request: {
                sessionId: post.sessionId,
                host: s?.host ?? "local",
                agentName: s?.name ?? post.authorName,
                cwd: s?.cwd ?? "",
                interaction: post.pendingInteraction,
              },
            });
          } else if (post.isOpenRequest) {
            // Keyboard Enter on an open decision/question enters Answer mode directly (review 469 #2)
            // If settlement previously failed on this decision, reopen in retry-settle-only mode (astra 883)
            const retry = unsettledDecisionRetries[post.id];
            setAnsweringRequest(
              retry
                ? { threadId: post.id, label: retry.label, postedAlready: true }
                : { threadId: post.id, label: `Answer ${post.authorName}'s question` },
            );
            setFocusRegionSync("composer");
          } else {
            const art = post.artifact ?? findArtifactForMessage(post.message, activeArtifacts);
            if (art) {
              const actions = deriveArtifactCardActions(art);
              const total = actions.length + (post.replyCount > 0 ? 1 : 0);
              const idx = Math.max(0, Math.min(cardActionIdx, Math.max(0, total - 1)));
              if (idx < actions.length) {
                const chosen = actions[idx]!;
                void handleOpenArtifactBrowser(art.ref, art.latestRevisionNumber, {
                  view: chosen.kind,
                  target: chosen.partName ?? chosen.url,
                });
              } else {
                handleOpenThread(post.id);
              }
            } else {
              handleOpenThread(post.id);
            }
          }
        }
      }
      if (!key.defaultPrevented) {
        const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
        if (keyToken) noteNoopKey(keyToken);
      } else {
        flushNoopKey();
      }
      return;
    }

    // Side panel navigation (Agents KEYS, Artifacts KEYS, or ThreadDrawer READER)
    if (curFocus === "panel" && sidePanel) {
      if (sidePanel.kind !== "thread") {
        if (!key.ctrl && !key.meta && key.sequence === "?") {
          key.preventDefault();
          setDialog({ kind: "help" });
          return;
        }
        if (!key.ctrl && !key.meta && key.sequence === "q") {
          key.preventDefault();
          setSidePanel(null);
          setFocusRegion("main");
          return;
        }
      }
      if (!key.ctrl && !key.meta && key.sequence === ":") {
        key.preventDefault();
        setPaletteOpen(true);
        return;
      }

      if (sidePanel.kind === "agents") {
        const count =
          1 + activeMembers.length + activeTeamHelpers.length + activeSlackAssignments.length;
        const selectedMember =
          panelIdx > 0 && panelIdx <= activeMembers.length
            ? activeMembers[panelIdx - 1]
            : undefined;
        const helperStart = 1 + activeMembers.length;
        const helperEnd = helperStart + activeTeamHelpers.length;
        const selectedHelper =
          panelIdx >= helperStart && panelIdx < helperEnd
            ? activeTeamHelpers[panelIdx - helperStart]
            : undefined;
        const selectedSlackAssignment =
          panelIdx >= helperEnd
            ? activeSlackAssignments[panelIdx - helperEnd]
            : undefined;
        const isDesignatedNotCovering = Boolean(
          selectedMember &&
            activePointPersonDetails?.designated?.id === selectedMember.id &&
            !activePointPersonDetails.isFallback,
        );
        const memberActions: Array<"session" | "workspace" | "point"> = selectedMember
          ? [
              "session",
              ...(selectedMember.cwd ? (["workspace"] as const) : []),
              ...(!isDesignatedNotCovering ? (["point"] as const) : []),
            ]
          : [];
        if (key.name === "up" || (!key.ctrl && !key.meta && key.sequence === "k")) {
          key.preventDefault();
          setPanelIdx((i) => (i - 1 + count) % count);
          setAgentActionIdx(0);
        } else if (key.name === "down" || (!key.ctrl && !key.meta && key.sequence === "j")) {
          key.preventDefault();
          setPanelIdx((i) => (i + 1) % count);
          setAgentActionIdx(0);
        } else if (key.name === "left") {
          key.preventDefault();
          if (memberActions.length > 1 && agentActionIdx > 0) {
            setAgentActionIdx((i) => Math.max(0, i - 1));
          } else {
            setFocusRegion("main");
          }
        } else if (key.name === "right" && memberActions.length > 1) {
          key.preventDefault();
          setAgentActionIdx((i) => (i + 1) % memberActions.length);
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          if (panelIdx === 0) {
            void handleOpenPanes();
          } else if (selectedSlackAssignment) {
            backend.openUrlInBrowser?.(selectedSlackAssignment.deepLink);
            pushToast(
              "info",
              `Opened private Slack assignment (${selectedSlackAssignment.slackChannelLabel ?? selectedSlackAssignment.slackChannelId}) in browser.`,
            );
          } else if (selectedHelper) {
            handleOpenSession(selectedHelper.id);
          } else if (selectedMember) {
            const chosenAction =
              memberActions[Math.max(0, Math.min(agentActionIdx, memberActions.length - 1))] ??
              "session";
            if (chosenAction === "session") {
              handleOpenSession(selectedMember.id);
            } else if (chosenAction === "workspace") {
              if (!backend.openIde2Workspace) {
                pushToast("warn", "Workspace browser view requires the updated hq2d daemon.");
              } else {
                void backend
                  .openIde2Workspace({
                    repoPath: selectedMember.cwd,
                    host: selectedMember.host,
                    sessionId: selectedMember.id,
                    diff: true,
                    noOpen: true,
                  })
                  .then((res) => {
                    if (!res.ok) {
                      pushToast("error", res.error ?? "Could not open workspace in ide2.");
                      return;
                    }
                    if (res.url && backend.openUrlInBrowser) {
                      backend.openUrlInBrowser(res.url);
                    }
                    pushToast("info", `Opened ${selectedMember.name}'s workspace diff in ide2.`);
                  });
              }
            } else if (chosenAction === "point") {
              void backend.setPointPerson?.(activeConvId, selectedMember.id).then(() => {
                pushToast("info", `${selectedMember.name} is now the point person.`);
              });
            }
          }
        }
      } else if (sidePanel.kind === "artifacts") {
        if (key.name === "up" || (!key.ctrl && !key.meta && key.sequence === "k")) {
          key.preventDefault();
          setPanelIdx((i) => (activeArtifacts.length ? (i - 1 + activeArtifacts.length) % activeArtifacts.length : 0));
        } else if (key.name === "down" || (!key.ctrl && !key.meta && key.sequence === "j")) {
          key.preventDefault();
          setPanelIdx((i) => (activeArtifacts.length ? (i + 1) % activeArtifacts.length : 0));
        } else if (key.name === "left") {
          key.preventDefault();
          setFocusRegion("main");
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const a = activeArtifacts[Math.min(panelIdx, activeArtifacts.length - 1)];
          if (a) void handleOpenArtifactBrowser(a.ref);
        }
      } else if (sidePanel.kind === "pages") {
        if (key.name === "up" || (!key.ctrl && !key.meta && key.sequence === "k")) {
          key.preventDefault();
          setPanelIdx((i) => (pagesList.length ? (i - 1 + pagesList.length) % pagesList.length : 0));
        } else if (key.name === "down" || (!key.ctrl && !key.meta && key.sequence === "j")) {
          key.preventDefault();
          setPanelIdx((i) => (pagesList.length ? (i + 1) % pagesList.length : 0));
        } else if (key.name === "left") {
          key.preventDefault();
          setFocusRegion("main");
        } else if (!key.ctrl && !key.meta && key.sequence === "n") {
          key.preventDefault();
          void handleCreatePrivatePage();
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const p = pagesList[Math.min(panelIdx, pagesList.length - 1)];
          if (p) void handleOpenPageInViewer(p.pageId);
          else void handleCreatePrivatePage();
        }
      } else if (sidePanel.kind === "thread") {
        if (threadTab === "page") {
          if (
            key.name === "return" ||
            key.name === "kpenter" ||
            (!key.ctrl && !key.meta && key.sequence === "p")
          ) {
            key.preventDefault();
            const res = threadPageState?.resolution;
            if (res?.materialized) {
              void handleOpenPageInViewer(res.pageId);
            } else if (!threadPageState?.loading) {
              void handleCreateAndOpenThreadPage();
            }
            return;
          }
          if (!key.ctrl && !key.meta && (key.sequence === "c" || key.name === "left")) {
            key.preventDefault();
            setThreadTab("chat");
            return;
          }
        } else if (
          !key.ctrl &&
          !key.meta &&
          (key.sequence === "P" || (key.sequence === "p" && activeThreadGuests.length <= 1))
        ) {
          key.preventDefault();
          setThreadTab("page");
          return;
        }
        // ThreadDrawer READER mode: full `less` command table + passage links + `p` guest list toggle + spatial ←/→/r
        const passages = activeThreadObj
          ? [activeThreadObj.root, ...activeThreadObj.replies]
              .map((m) => extractArtifactPassageRef(m))
              .filter((p): p is NonNullable<typeof p> => Boolean(p))
          : [];
        // What ↑ ↓ choose and Enter opens here: the actions of the artifact card on the first post,
        // any inline artifact cards on thread replies, then the passages replies point to.
        const cardActions = threadCardActions;
        const replyCardSlots = threadReplyCardSlots;
        const openables = cardActions.length + replyCardSlots.length + passages.length;
        // The guest strip: with it open ↑↓ choose a guest; `x` twice removes the lit guest (the only one when there
        // is a single guest). Any other key drops a removal waiting for its second `x`.
        const guests = activeThreadGuests;
        const plainKey = !key.ctrl && !key.meta;
        const stripOpen = threadGuestsExpanded && guests.length > 1;
        const isX = plainKey && key.sequence === "x";
        if (pendingGuestRemoval && !isX) setPendingGuestRemoval(null);
        if (stripOpen && (key.name === "up" || key.name === "down")) {
          key.preventDefault();
          setThreadGuestIdx((i) => {
            const cur = Math.min(Math.max(0, i), guests.length - 1);
            return key.name === "up" ? Math.max(0, cur - 1) : Math.min(guests.length - 1, cur + 1);
          });
          return;
        }
        if (isX && (stripOpen || guests.length === 1)) {
          key.preventDefault();
          const g = guests.length === 1 ? guests[0]! : guests[Math.min(Math.max(0, threadGuestIdx), guests.length - 1)]!;
          if (pendingGuestRemoval === g.profile) {
            setPendingGuestRemoval(null);
            setThreadGuestIdx((i) => Math.max(0, Math.min(i, guests.length - 2)));
            const threadId = sidePanel.threadId;
            void backend.removeThreadGuest?.(threadId, g.profile).then(() => {
              pushToast("info", `Removed ${g.name} from this thread.`);
            });
          } else {
            setPendingGuestRemoval(g.profile);
          }
          return;
        }
        if (isHelperWithThread && !key.ctrl && !key.meta && key.sequence === "v") {
          key.preventDefault();
          key.stopPropagation();
          toggleHelperView();
          return;
        }
        if (
          handleLessScrollKey("thread", {
            arrowsSelectItems: openables > 0,
            enterOpensItem: true,
          })
        ) {
          return;
        }
        if (!key.ctrl && !key.meta && key.sequence === "p" && activeThreadGuests.length > 1) {
          key.preventDefault();
          setThreadGuestsExpanded((v) => !v);
          setPendingGuestRemoval(null);
          return;
        }
        if (key.name === "left") {
          key.preventDefault();
          closeThread();
        } else if (key.name === "right") {
          key.preventDefault();
          key.stopPropagation();
          setFocusRegionSync("panel-composer");
        } else if ((key.name === "up" || key.name === "down") && openables > 0) {
          key.preventDefault();
          const cur = Math.max(0, Math.min(threadPassageIdx, openables - 1));
          const next = (cur + (key.name === "up" ? openables - 1 : 1)) % openables;
          setThreadPassageIdx(next);
          revealThreadOpenable(next);
        } else if (key.name === "return" || key.name === "kpenter") {
          key.preventDefault();
          const litIdx = Math.max(0, Math.min(threadPassageIdx, openables - 1));
          // A lit openable scrolled out of view is not opened blind: Enter then moves to the thread's message box (fable 925, astra 941 #2).
          const litShown = openables > 0 && isThreadOpenableInView(litIdx);
          if (!litShown) {
            key.stopPropagation();
            setFocusRegionSync("panel-composer");
          } else if (litIdx < cardActions.length && threadRootArtifact) {
            const act = cardActions[litIdx]!;
            void handleOpenArtifactBrowser(threadRootArtifact.ref, threadRootArtifact.latestRevisionNumber, {
              view: act.kind,
              target: act.partName ?? act.url,
            });
          } else if (litIdx < cardActions.length + replyCardSlots.length) {
            const slot = replyCardSlots[litIdx - cardActions.length];
            if (slot) {
              void handleOpenArtifactBrowser(slot.ref, slot.revisionNumber, {
                view: slot.action.kind,
                target: slot.action.partName ?? slot.action.url,
              });
            }
          } else if (passages.length > 0) {
            const chosen = passages[litIdx - cardActions.length - replyCardSlots.length];
            if (chosen) {
              void handleOpenArtifactBrowser(chosen.ref, chosen.revision, {
                view: chosen.view,
                target: chosen.target,
                quote: chosen.quote,
                occurrence: chosen.occurrence,
                noteId: chosen.noteId,
                threadMessageId: chosen.threadMessageId,
              });
            }
          } else {
            key.stopPropagation();
            setFocusRegionSync("panel-composer");
          }
        }
      }
      if (!key.defaultPrevented) {
        const keyToken = key.ctrl && key.name ? `ctrl+${key.name}` : key.name || key.sequence || "";
        if (keyToken) noteNoopKey(keyToken);
      } else {
        flushNoopKey();
      }
    }
  });

  // Below 80x24: plain resize notice preserving all drafts and state (spec §3.14; placed AFTER all hooks!)
  if (layout.tooSmall) {
    return (
      <box
        width={columns}
        height={rows}
        backgroundColor={T.paper}
        flexDirection="column"
        justifyContent="center"
        alignItems="center"
      >
        <text fg={T.ink}>
          <b>Resize terminal to at least 80×24</b>
          {snapshot.previewMode ? <span fg={T.warn}>  PREVIEW</span> : null}
        </text>
        <text fg={T.muted}>
          Current: {columns}×{rows} · drafts and selection are preserved.
        </text>
      </box>
    );
  }

  const convTitle = activeTeam
    ? `#${activeTeam.name}`
    : activeGroup
      ? activeGroup.name
      : activeSolo
        ? activeSolo.host && activeSolo.host !== "local"
          ? `${activeSolo.name} @${activeSolo.host}`
          : activeSolo.name
        : "hq2";

  // Never let background composers capture keystrokes while Ctrl+K palette or any modal dialog is open!
  const overlayOpen = Boolean(paletteOpen || legacyModal || dialog);
  // Detect build mismatch between this TUI client and the running background daemon (review 640 / R12)
  const daemonBuildMismatch = isDaemonBuildMismatch(clientBuildId, snapshot.daemonBuildId);
  const bodyHeight = Math.max(10, rows - 1 - (daemonBuildMismatch ? 1 : 0));

  const helperSessionTeam =
    activeTier2Session?.teamId ? snapshot.teams.find((t) => t.id === activeTier2Session.teamId) : undefined;
  const activeHelperIssueId =
    activeTier2Session?.kind === "work" && activeTier2Session.work
      ? (activeTier2Session.work.activePass?.issueThreadId ?? activeTier2Session.work.threadId)
      : undefined;
  const helperIssueTitle = activeHelperIssueId
    ? (() => {
        const issueTid = activeHelperIssueId;
          const fromThreads = threads.find((th) => th.id === issueTid);
          if (fromThreads?.title) {
            return stripInlineMarkdown(fromThreads.title).slice(0, 80);
          }
          const cachedRoot = threadCache[issueTid]?.root.text;
          if (cachedRoot) {
            const firstLine = cachedRoot.split(/\r?\n/).find((l) => l.trim());
            if (firstLine) return stripInlineMarkdown(firstLine).slice(0, 80);
          }
          for (const msgs of Object.values(localMessagesByConv)) {
            const hit = msgs.find((m) => m.id === issueTid);
            if (hit?.text) {
              const firstLine = hit.text.split(/\r?\n/).find((l) => l.trim());
              if (firstLine) return stripInlineMarkdown(firstLine).slice(0, 80);
            }
          }
          for (const conv of Object.values(workspace.localConversations)) {
            const hit = conv.messages.find((m) => m.id === issueTid);
            if (hit?.text) {
              const firstLine = hit.text.split(/\r?\n/).find((l) => l.trim());
              if (firstLine) return stripInlineMarkdown(firstLine).slice(0, 80);
            }
          }
          return undefined;
        })()
      : undefined;
  const helperThreadChannelTitle =
    isHelperWithThread && activeTier2Session?.work
      ? helperSessionTeam
        ? `#${helperSessionTeam.name}-helpers`
        : activeTier2Session.work.helperChannel
          ? `#${activeTier2Session.work.helperChannel.replace(/^#/, "").replace(/^hq\//, "")}`
          : convTitle
      : convTitle;
  const helperThreadTitle =
    isHelperWithThread && activeTier2Session?.work?.title
      ? activeTier2Session.work.title
      : activeThreadObj
        ? stripInlineMarkdown(
            activeThreadObj.root.text.split(/\r?\n/).find((l) => l.trim()) ?? "",
          ).slice(0, 160)
        : undefined;

  const openHelperAuthorTitle =
    sidePanel?.kind === "thread"
      ? snapshot.sessions.find(
          (s) => s.kind === "work" && s.work?.helperThreadId === sidePanel.threadId,
        )?.work?.title
      : undefined;

  const threadDrawerNode =
    layout.showPanel && sidePanel?.kind === "thread" ? (
      <ThreadDrawer
        asksYou={
          activeThreadObj && openRequestIds.has(sidePanel.threadId)
            ? { author: resolveDisplayAuthorName(activeThreadObj.root.by?.name ?? activeThreadObj.root.by?.profile, snapshot.sessions) }
            : null
        }
        width={layout.panelWidth}
        height={bodyHeight}
        channelTitle={helperThreadChannelTitle}
        threadTitle={helperThreadTitle}
        helperAuthorTitle={openHelperAuthorTitle}
        headerAction={
          isHelperWithThread && layout.narrowMode
            ? { label: "Live session →", onClick: toggleHelperView }
            : undefined
        }
        activeTab={threadTab}
        onSelectTab={setThreadTab}
        threadPage={
          threadPageState && threadPageState.threadId === sidePanel.threadId
            ? {
                loading: threadPageState.loading,
                error: threadPageState.error,
                resolution: threadPageState.resolution,
              }
            : { loading: false, error: null, resolution: null }
        }
        onCreateAndOpenThreadPage={() => void handleCreateAndOpenThreadPage()}
        onOpenThreadPage={(pid) => void handleOpenPageInViewer(pid)}
        ground={T.paper}
        previewBadge={Boolean(snapshot.previewMode && !layout.showSidebar)}
        newMarker={threadNewMarker}
        rootArtifact={threadRootArtifact}
        rootArtifactAuthor={
          threadRootArtifact ? resolveDisplayAuthorName(threadRootArtifact.author, snapshot.sessions) : undefined
        }
        selectedCardActionIndex={threadPassageIdx < threadCardActions.length ? threadPassageIdx : -1}
        onOpenArtifactAction={(act) => {
          if (!threadRootArtifact) return;
          void handleOpenArtifactBrowser(threadRootArtifact.ref, threadRootArtifact.latestRevisionNumber, {
            view: act.kind,
            target: act.partName ?? act.url,
          });
        }}
        artifacts={activeArtifacts}
        selectedReplyCardAction={
          threadPassageIdx >= threadCardActions.length &&
          threadPassageIdx < threadCardActions.length + threadReplyCardSlots.length
            ? {
                messageId: threadReplyCardSlots[threadPassageIdx - threadCardActions.length]!.messageId,
                actionIndex: threadReplyCardSlots[threadPassageIdx - threadCardActions.length]!.actionIndex,
              }
            : null
        }
        onOpenReplyArtifactAction={(ref, revisionNumber, act) => {
          void handleOpenArtifactBrowser(ref, revisionNumber, {
            view: act.kind,
            target: act.partName ?? act.url,
          });
        }}
        thread={activeThreadObj}
        loadingError={threadLoadErrors[sidePanel.threadId] ?? null}
        sessions={snapshot.sessions}
        guests={activeThreadGuests}
        guestsExpanded={threadGuestsExpanded}
        onToggleGuests={() => setThreadGuestsExpanded((v) => !v)}
        selectedGuestIndex={
          threadGuestsExpanded && focusRegion === "panel"
            ? Math.min(threadGuestIdx, Math.max(0, activeThreadGuests.length - 1))
            : -1
        }
        pendingGuestRemoval={pendingGuestRemoval}
        narrowMode={layout.narrowMode}
        focusedRegion={
          !overlayOpen && !readerPrompt && focusRegion === "panel-composer"
            ? "panel-composer"
            : !overlayOpen && !readerPrompt && focusRegion === "panel"
              ? "panel"
              : "other"
        }
        selectedPassageIndex={threadPassageIdx - threadCardActions.length - threadReplyCardSlots.length}
        scrollboxRef={threadScrollRef}
        expandHistoryRef={threadExpandRef}
        historyBridgeRef={threadHistoryBridgeRef}
        searchController={threadSearchCtrl}
        filterView={threadFilterView}
        rebuildingFilterView={threadRebuildingFilterView}
        mineIds={threadMineIds}
        mineSwitch={threadMine.switched}
        myAccountIds={myAccountIds}
        readerStatusSlot={
          <ReaderStatusBar
            width={layout.panelWidth}
            itemNoun="reply"
            readerActive={!overlayOpen && focusRegion === "panel"}
            followMode={threadFollowMode}
            zoomed={readerZoom === "panel"}
            countPrefix={focusRegion === "panel" ? readerCountPrefix : ""}
            promptMode={readerPrompt?.pane === "thread" ? readerPrompt.mode : "none"}
            promptText={readerPrompt?.pane === "thread" ? readerPrompt.text : ""}
            promptSyncKey={readerPrompt?.pane === "thread" ? readerPrompt.syncKey : 0}
            promptInputRef={readerPrompt?.pane === "thread" ? readerPromptInputRef : undefined}
            onPromptChange={(val) => {
              const cur = readerPromptRef.current;
              if (cur && cur.pane === "thread") {
                readerPromptRef.current = { ...cur, text: val };
              }
            }}
            filterInfo={
              threadFilter
                ? {
                    pattern: threadFilter.pattern,
                    matchedLines: threadFilter.matchedRows.length,
                    totalLines: threadFilter.totalNonBlankLines,
                  }
                : null
            }
            statusMessage={(() => {
              const msg = focusRegion === "panel" || threadFollowMode ? readerStatusMsg : null;
              if (threadMine.byFilter && threadFilter) {
                const note = "the filter reads the whole thread · m shows only yours";
                return msg ? `${msg} · ${note}` : note;
              }
              if (!threadMineIds || !activeThreadObj) return msg;
              const mineText = `showing ${threadMineIds.size} of ${activeThreadObj.replies.length} replies: by you or to you · m shows all`;
              return msg ? `${msg} · ${mineText}` : mineText;
            })()}
            scrollboxRef={threadScrollRef}
            measurePosition={measureThreadPosition}
            layoutRevision={
              readerLayoutRev +
              (activeThreadObj?.replies.length ?? 0) +
              layout.panelWidth +
              (threadFilter ? threadFilter.matchedRows.length + 1 : 0)
            }
            ground={T.paper}
          />
        }
        draftKey={threadDraftKey}
        draftsRef={draftsRef}
        resolveAudience={resolveThreadAudience}
        computeCompletions={computeCompletions}
        onSubmitDraft={submitThreadDraft}
        onUserDraftEdit={handlePanelUserDraftEdit}
        mentionHint={panelMentionContext ? mentionHints.panel : null}
        onMentionHintVisibilityChange={handlePanelMentionHintVisibilityChange}
        sending={sendingKeys.has(threadDraftKey)}
        typingNames={threadTypingNames}
        reducedMotion={reducedMotion}
        textareaRef={panelComposerRef}
        promptControlRef={panelPromptRef}
        onFocusComposer={() => setFocusRegion("panel-composer")}
        onRemoveGuest={(profile) => {
          void backend.removeThreadGuest?.(sidePanel.threadId, profile).then(() => {
            pushToast("info", `Removed ${profile} from this thread.`);
          });
        }}
        onOpenArtifactPassage={handleOpenArtifactPassageCallback}
        onClose={handleClosePanel}
      />
    ) : null;

  return (
    <box flexDirection="column" width={columns} height={rows} backgroundColor={T.paper}>
      {daemonBuildMismatch ? (
        <box height={1} flexShrink={0} width={columns} paddingLeft={2} backgroundColor={T.elevated}>
          <text fg={T.warn}>
            {truncateToWidth(
              formatDaemonBuildMismatchBanner({
                daemonPid: snapshot.daemonPid,
                daemonBuildId: snapshot.daemonBuildId,
                clientBuildId,
                previewMode: snapshot.previewMode,
              }),
              Math.max(20, columns - 4),
            )}
          </text>
        </box>
      ) : null}
      {/* Main workspace body */}
      <box flexDirection="row" flexGrow={1} width={columns} height={bodyHeight} backgroundColor={T.paper}>
        {layout.showSidebar ? (
          <>
            <Sidebar
              width={layout.sidebarWidth}
              height={bodyHeight}
              focused={!overlayOpen && focusRegion === "sidebar"}
              items={displayedSidebarItems}
              selectedIndex={sidebarIdx}
              activeTarget={target}
              snapshot={snapshot}
              onSelect={selectSidebarItem}
              onReviewPermission={handleReviewPermission}
              onReviewWorkCleanup={handleReviewWorkCleanup}
            />
            {layout.showMain || layout.showPanel ? (
              <box width={1} height={bodyHeight} backgroundColor={T.paper}>
                <text fg={T.border}>{"│\n".repeat(bodyHeight)}</text>
              </box>
            ) : null}
          </>
        ) : null}

        {splitThreadWithMain && threadDrawerNode ? (
          <>
            {threadDrawerNode}
            {layout.showMain ? (
              <box width={1} height={bodyHeight} backgroundColor={T.paper}>
                <text fg={T.border}>{"│\n".repeat(bodyHeight)}</text>
              </box>
            ) : null}
          </>
        ) : null}

        {layout.showMain ? (
          target.kind === "activity" ? (
            <ActivityPane
              width={layout.mainWidth}
              height={bodyHeight}
              focused={focusRegion === "main"}
              awaiting={awaiting}
              forYou={forYou}
              selectedIndex={activityIdx}
              narrowMode={layout.narrowMode}
              previewBadge={Boolean(snapshot.previewMode && !layout.showSidebar)}
              scrollboxRef={activityScrollRef}
              onOpenMenu={handleOpenMenu}
              onSelect={handleSelectActivity}
            />
          ) : target.kind === "session" && activeTier2Session ? (
            <AgentSessionPane
              waitingCount={awaiting.length}
              width={layout.mainWidth}
              height={bodyHeight}
              session={activeTier2Session}
              teamName={helperSessionTeam?.name}
              issueTitle={helperIssueTitle}
              hideComposer={Boolean(isHelperWithThread && layout.showPanel && layout.showMain)}
              headerAction={
                isHelperWithThread && layout.narrowMode
                  ? { label: "← Helper thread", onClick: toggleHelperView }
                  : undefined
              }
              works={
                activeTier2Session.teamId || activeTier2Session.kind === "work"
                  ? undefined
                  : snapshot.sessions.filter(
                      (s) =>
                        s.kind === "work" &&
                        s.work?.ownerSessionId === activeTier2Session.id &&
                        (s.work.state !== "done" || pendingCleanupSessionIds.has(s.id)),
                    )
              }
              returnLabel={
                target.returnTo.kind === "team"
                  ? `#${snapshot.teams.find((t) => t.id === (target.returnTo as { teamId: string }).teamId)?.name ?? "team"}`
                  : "back"
              }
              previewBadge={Boolean(snapshot.previewMode && !layout.showSidebar)}
              transcript={tier2Transcript}
              focusedRegion={
                !overlayOpen && !readerPrompt && focusRegion === "composer"
                  ? "composer"
                  : !overlayOpen && !readerPrompt && focusRegion === "main"
                    ? "main"
                    : "other"
              }
              scrollboxRef={streamScrollRef}
              expandHistoryRef={streamExpandRef}
              historyBridgeRef={streamHistoryBridgeRef}
              searchController={streamSearchCtrl}
              filterView={streamFilterView}
              rebuildingFilterView={streamRebuildingFilterView}
              readerStatusSlot={
                <ReaderStatusBar
                  width={layout.mainWidth}
                  itemNoun="turn"
                  readerActive={!overlayOpen && focusRegion === "main"}
                  followMode={streamFollowMode}
                  zoomed={readerZoom === "main"}
                  countPrefix={focusRegion === "main" ? readerCountPrefix : ""}
                  promptMode={readerPrompt?.pane === "stream" ? readerPrompt.mode : "none"}
                  promptText={readerPrompt?.pane === "stream" ? readerPrompt.text : ""}
                  promptSyncKey={readerPrompt?.pane === "stream" ? readerPrompt.syncKey : 0}
                  promptInputRef={readerPrompt?.pane === "stream" ? readerPromptInputRef : undefined}
                  onPromptChange={(val) => {
                    const cur = readerPromptRef.current;
                    if (cur && cur.pane === "stream") {
                      readerPromptRef.current = { ...cur, text: val };
                    }
                  }}
                  filterInfo={
                    streamFilter
                      ? {
                          pattern: streamFilter.pattern,
                          matchedLines: streamFilter.matchedRows.length,
                          totalLines: streamFilter.totalNonBlankLines,
                        }
                      : null
                  }
                  statusMessage={focusRegion === "main" || streamFollowMode ? readerStatusMsg : null}
                  scrollboxRef={streamScrollRef}
                  measurePosition={measureStreamPosition}
                  layoutRevision={
                    readerLayoutRev +
                    activeWatchingItems.length +
                    layout.mainWidth +
                    (streamFilter ? streamFilter.matchedRows.length + 1 : 0)
                  }
                  ground={T.paper}
                />
              }
              draftKey={mainDraftKey}
              draftsRef={draftsRef}
              resolveAudience={resolveMainAudience}
              onSubmitDraft={isHelperWithThread ? submitThreadDraft : submitMainDraft}
              sending={sendingKeys.has(mainDraftKey)}
              textareaRef={mainComposerRef}
              promptControlRef={mainPromptRef}
              onFocusComposer={() =>
                setFocusRegion(
                  isHelperWithThread && layout.showPanel && layout.showMain ? "panel-composer" : "composer",
                )
              }
              onBack={() => {
                setTarget(target.returnTo);
                setFocusRegion(target.returnTo.kind === "activity" ? "main" : "composer");
              }}
              onInterrupt={() => void interruptSession(activeTier2Session)}
              onTakeControl={() => handleTakeControlRequest(activeTier2Session)}
              onReviewPermission={handleReviewPermission}
              pendingWorkCleanup={pendingCleanupBySessionId.get(activeTier2Session.id)}
              pendingWorkCleanups={snapshot.pendingWorkCleanups}
              onReviewWorkCleanup={handleReviewWorkCleanup}
            />
          ) : activePageChannel && teamPageData ? (
            <TeamPage
              width={layout.mainWidth}
              height={bodyHeight}
              title={convTitle}
              subtitle={[
                `${activeMembers.length} ${activeMembers.length === 1 ? "agent" : "agents"}`,
                activePointPersonDetails?.isFallback &&
                activePointPersonDetails.effective &&
                activePointPersonDetails.designated
                  ? `${activePointPersonDetails.effective.name} answers · covering for ${activePointPersonDetails.designated.name}`
                  : activePointPersonDetails?.waitingForPointPerson
                    ? "Waiting for a point person · message saved"
                    : activePointPersonDetails?.allStopped
                      ? "All agents stopped"
                      : activePointPerson
                        ? `${activePointPerson.name} answers first`
                        : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              items={teamItems}
              selectedIndex={teamSelIdx}
              listFocused={!overlayOpen && focusRegion === "main"}
              boxFocused={!overlayOpen && !readerPrompt && focusRegion === "composer"}
              narrowMode={layout.narrowMode}
              previewBadge={Boolean(snapshot.previewMode && !layout.showSidebar)}
              awaitingTotal={awaiting.length}
              boardDisconnected={boardDisconnected}
              typingNames={channelTypingNames}
              typingThreadIds={boardTyping.typingThreadIds}
              sendingIds={teamPageData.sendingIds}
              reducedMotion={reducedMotion}
              scrollboxRef={streamScrollRef}
              draftKey={mainDraftKey}
              draftsRef={draftsRef}
              resolveAudience={resolveMainAudience}
              computeCompletions={computeCompletions}
              onSubmitDraft={submitMainDraft}
              onUserDraftEdit={handleMainUserDraftEdit}
              mentionHint={mainMentionContext ? mentionHints.main : null}
              onMentionHintVisibilityChange={handleMainMentionHintVisibilityChange}
              sending={sendingKeys.has(mainDraftKey)}
              textareaRef={mainComposerRef}
              promptControlRef={mainPromptRef}
              onFocusComposer={() => setFocusRegion("composer")}
              onOpenMenu={handleOpenMenu}
              onOpenItem={openTeamItem}
            />
          ) : (
            <ConversationPane
              waitingCount={awaiting.length}
              width={layout.mainWidth}
              height={bodyHeight}
              target={target}
              conversationId={activeConvId}
              title={convTitle}
              localBadge={
                target.kind === "standalone" &&
                !snapshot.boardConfigured &&
                (!activeSolo || activeSolo.host === "local")
              }
              previewBadge={Boolean(snapshot.previewMode && !layout.showSidebar)}
              headerDoors={{
                agentsCount: activeTeam ? activeMembers.length : undefined,
                participantsCount: activeGroup ? activeMembers.length : undefined,
                showPanes: Boolean(activeTeam || activeGroup),
                showOpenSession: Boolean(activeSolo),
                artifactsCount: activeArtifacts.length,
                showRemoveGroup: Boolean(activeGroup),
              }}
              narrowMode={layout.narrowMode}
              awaitingTotal={awaiting.length}
              posts={displayedPosts}
              artifacts={activeArtifacts}
              sessions={snapshot.sessions}
              myAccountIds={myAccountIds}
              focusedRegion={
                !overlayOpen && !readerPrompt && focusRegion === "composer"
                  ? "composer"
                  : !overlayOpen && !readerPrompt && focusRegion === "main"
                    ? "main"
                    : "other"
              }
              selectedPostIndex={postIdx}
              selectedCardActionIndex={cardActionIdx}
              welcomeActionIndex={welcomeActionIdx}
              unreadBelowCount={unreadBelowCount}
              searchQuery={searchQuery}
              scrollboxRef={streamScrollRef}
              expandHistoryRef={streamExpandRef}
              historyBridgeRef={streamHistoryBridgeRef}
              searchController={streamSearchCtrl}
              filterView={streamFilterView}
              rebuildingFilterView={streamRebuildingFilterView}
              readerStatusSlot={
                !isWorkspaceEmpty ? (
                  <ReaderStatusBar
                    width={layout.mainWidth}
                    itemNoun="post"
                    readerActive={!overlayOpen && focusRegion === "main"}
                    followMode={streamFollowMode}
                    zoomed={readerZoom === "main"}
                    countPrefix={focusRegion === "main" ? readerCountPrefix : ""}
                    promptMode={readerPrompt?.pane === "stream" ? readerPrompt.mode : "none"}
                    promptText={readerPrompt?.pane === "stream" ? readerPrompt.text : ""}
                    promptSyncKey={readerPrompt?.pane === "stream" ? readerPrompt.syncKey : 0}
                    promptInputRef={readerPrompt?.pane === "stream" ? readerPromptInputRef : undefined}
                    onPromptChange={(val) => {
                      const cur = readerPromptRef.current;
                      if (cur && cur.pane === "stream") {
                        readerPromptRef.current = { ...cur, text: val };
                      }
                    }}
                    filterInfo={
                      streamFilter
                        ? {
                            pattern: streamFilter.pattern,
                            matchedLines: streamFilter.matchedRows.length,
                            totalLines: streamFilter.totalNonBlankLines,
                          }
                        : null
                    }
                    statusMessage={focusRegion === "main" || streamFollowMode ? readerStatusMsg : null}
                    scrollboxRef={streamScrollRef}
                    measurePosition={measureStreamPosition}
                    layoutRevision={
                      readerLayoutRev +
                      displayedPosts.length +
                      layout.mainWidth +
                      (streamFilter ? streamFilter.matchedRows.length + 1 : 0)
                    }
                    ground={T.paper}
                  />
                ) : null
              }
              onJumpBottom={handleJumpBottom}
              draftKey={mainDraftKey}
              draftsRef={draftsRef}
              resolveAudience={resolveMainAudience}
              computeCompletions={computeCompletions}
              onSubmitDraft={submitMainDraft}
              onUserDraftEdit={handleMainUserDraftEdit}
              mentionHint={mainMentionContext ? mentionHints.main : null}
              onMentionHintVisibilityChange={handleMainMentionHintVisibilityChange}
              sending={sendingKeys.has(mainDraftKey)}
              standalonePendingStatus={
                activeSolo?.status === "working"
                  ? activeSolo.statusDetail || "Working…"
                  : null
              }
              typingNames={target.kind === "assistant" ? (assistantWorking ? ASSISTANT_TYPING_NAMES : EMPTY_TYPING_NAMES) : channelTypingNames}
              typingThreadIds={boardTyping.typingThreadIds}
              reducedMotion={reducedMotion}
              emptyWorkspace={isWorkspaceEmpty}
              harnesses={snapshot.harnesses}
              assistant={snapshot.assistant}
              isAssistantTarget={target.kind === "assistant"}
              undeliveredNotice={(() => {
                if (!activeConvId) return undefined;
                const heldInConv = (snapshot.heldRoleMessages ?? []).filter(
                  (h) => h.conversationId === activeConvId,
                );
                if (
                  heldInConv.length === 0 ||
                  (!activePointPersonDetails?.waitingForPointPerson &&
                    !activePointPersonDetails?.allStopped)
                ) {
                  return undefined;
                }
                if (activePointPersonDetails?.allStopped) {
                  return heldInConv.length === 1
                    ? "No agent is running — message saved; start an agent to deliver."
                    : `No agent is running — ${heldInConv.length} messages saved; start an agent to deliver.`;
                }
                return heldInConv.length === 1
                  ? "Undelivered: no available agent received your message (all teammates are unavailable or crashed). Message saved."
                  : `Undelivered: ${heldInConv.length} messages could not be delivered (all teammates are unavailable or crashed). Messages saved.`;
              })()}
              onOpenSettings={() =>
                setLegacyModal({
                  kind: "settings",
                  section: target.kind === "assistant" ? "assistant" : "appearance",
                })
              }
              onEnableAssistant={(harness) => {
                if (!backend.updateConfig) return;
                void backend
                  .updateConfig({ assistant: { enabled: true, harness } })
                  .then((nextSnap) => {
                    setSnapshot(nextSnap);
                    pushToast("info", `Enabled hq2 Assistant (${harness})`);
                  })
                  .catch((err) => {
                    pushToast("error", err instanceof Error ? err.message : String(err));
                  });
              }}
              boardDisconnected={boardDisconnected}
              textareaRef={mainComposerRef}
              promptControlRef={mainPromptRef}
              onFocusComposer={() => setFocusRegion("composer")}
              onOpenMenu={handleOpenMenu}
              onOpenAgents={handleOpenAgents}
              onOpenPanes={() => void handleOpenPanes()}
              onOpenArtifacts={handleOpenArtifacts}
              onOpenSession={handleOpenSession}
              onOpenThread={handleOpenThread}
              onOpenArtifactBrowser={handleOpenArtifactBrowserCallback}
              onReviewPermission={handleReviewPermission}
              onAnswerRequest={handleAnswerRequest}
              onRemoveGroup={
                activeGroup
                  ? () =>
                      setDialog({
                        kind: "remove-group",
                        groupId: activeGroup.id,
                        groupName: activeGroup.name,
                      })
                  : undefined
              }
              onCreateTeam={handleCreateTeam}
              onCreateAgent={handleCreateAgent}
              onConnectBoard={handleConnectBoard}
              onSelectPost={handleSelectPost}
            />
          )
        ) : null}

        {/* Single-column right side panel (Thread, Agents, or Artifacts) */}
        {!splitThreadWithMain && layout.showPanel && sidePanel ? (
          <>
            {layout.showMain ? (
              <box width={1} height={bodyHeight} backgroundColor={T.paper}>
                <text fg={T.border}>{"│\n".repeat(bodyHeight)}</text>
              </box>
            ) : null}
            {sidePanel.kind === "thread" ? (
              threadDrawerNode
            ) : sidePanel.kind === "agents" ? (
              <AgentsDrawer
                width={layout.panelWidth}
                height={bodyHeight}
                title={activeGroup ? `Participants (${activeMembers.length})` : `Agents (${activeMembers.length})`}
                channelTitle={convTitle}
                members={activeMembers}
                helpers={activeTeamHelpers}
                pendingWorkCleanups={snapshot.pendingWorkCleanups}
                onReviewWorkCleanup={handleReviewWorkCleanup}
                slackAssignments={activeSlackAssignments}
                onOpenSlackLink={(url) => {
                  backend.openUrlInBrowser?.(url);
                  pushToast("info", "Opened private Slack assignment in browser.");
                }}
                pointPersonId={activePointPerson?.id}
                pointPersonDetails={activePointPersonDetails}
                selectedIndex={panelIdx}
                selectedActionIndex={agentActionIdx}
                focused={focusRegion === "panel"}
                narrowMode={layout.narrowMode}
                onOpenPanes={() => void handleOpenPanes()}
                onOpenSession={handleOpenSession}
                onOpenWorkspace={(session) => {
                  if (!backend.openIde2Workspace) {
                    pushToast("warn", "Workspace browser view requires the updated hq2d daemon.");
                    return;
                  }
                  void backend
                    .openIde2Workspace({
                      repoPath: session.cwd,
                      host: session.host,
                      sessionId: session.id,
                      diff: true,
                      noOpen: true,
                    })
                    .then((res) => {
                      if (!res.ok) {
                        pushToast("error", res.error ?? "Could not open workspace in ide2.");
                        return;
                      }
                      if (res.url && backend.openUrlInBrowser) {
                        backend.openUrlInBrowser(res.url);
                      }
                      pushToast("info", `Opened ${session.name}'s workspace diff in ide2.`);
                    });
                }}
                onSetPointPerson={(sessionId) => {
                  void backend.setPointPerson?.(activeConvId, sessionId).then(() => {
                    const m = activeMembers.find((x) => x.id === sessionId);
                    pushToast("info", `${m?.name ?? "Agent"} is now the point person.`);
                  });
                }}
                onClose={handleClosePanel}
              />
            ) : sidePanel.kind === "pages" ? (
              <PagesDrawer
                width={layout.panelWidth}
                height={bodyHeight}
                channelTitle={convTitle}
                pages={pagesList}
                loading={pagesLoading}
                error={pagesError}
                selectedIndex={panelIdx}
                focused={focusRegion === "panel"}
                narrowMode={layout.narrowMode}
                onOpenPage={(pid) => void handleOpenPageInViewer(pid)}
                onNewPrivatePage={() => void handleCreatePrivatePage()}
                onClose={handleClosePanel}
              />
            ) : (
              <ArtifactsDrawer
                width={layout.panelWidth}
                height={bodyHeight}
                channelTitle={convTitle}
                artifacts={activeArtifacts}
                sessions={snapshot.sessions}
                selectedIndex={panelIdx}
                focused={focusRegion === "panel"}
                narrowMode={layout.narrowMode}
                onOpenBrowser={handleOpenArtifactBrowserCallback}
                onClose={handleClosePanel}
              />
            )}
          </>
        ) : null}
      </box>

      {/* Single global ModePill + two-tone KeyHints footer (AGENTS.md invariant #1) */}
      <box
        height={1}
        flexShrink={0}
        width={columns}
        backgroundColor={T.pane}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="row"
        gap={1}
      >
        {(() => {
          // A dialog, modal or the Ctrl+K list carries its own keys; the strip says nothing about the screen behind it.
          if (overlayOpen) return null;
          const isTypingMode = focusRegion === "composer" || focusRegion === "panel-composer";
          const threadOpen = sidePanel?.kind === "thread";
          const isReaderMode =
            (focusRegion === "main" && target.kind !== "activity" && !isWorkspaceEmpty && !onTeamPage) ||
            (focusRegion === "panel" && threadOpen);
          const modeLabel = isTypingMode ? "TYPING" : focusRegion === "sidebar" ? "LIST" : "READING";
          const modeTone: Tone = isTypingMode ? "focus" : focusRegion === "sidebar" ? "neutral" : "working";
          const isNarrowFooter = columns < 100;
          // One step back from here, in words. Esc and ← (from an empty box) both lead there.
          const backLabel = threadOpen ? `threads of ${convTitle}` : "the list";
          const jumpHint = { key: "^K", label: "jump or help" };

          let hints: Array<{ key: string; label: string }>;
          if (isWorkspaceEmpty && focusRegion === "main") {
            hints = [
              { key: "←/→", label: "choose" },
              { key: "↵", label: "open" },
              { key: "↓", label: "message box" },
              jumpHint,
            ];
          } else if (isWorkspaceEmpty && isTypingMode) {
            hints = [{ key: "↵", label: "send" }, { key: "↑", label: "setup actions" }, jumpHint];
          } else if (focusRegion === "sidebar") {
            // On a team or one of its agents, `a` adds an agent to that team (in place of "? all keys").
            const litTeam = sidebarItemTeam(sidebarItems[Math.min(sidebarIdx, sidebarItems.length - 1)]);
            hints = [
              { key: "↑↓", label: "move" },
              { key: "↵", label: "open" },
              { key: "n", label: "new team" },
              jumpHint,
              litTeam ? { key: "a", label: "add agent" } : { key: "?", label: "all keys" },
            ];
          } else if (isTypingMode && onTeamPage && !answeringRequest) {
            hints = [
              { key: "↑↓", label: "choose a thread" },
              { key: "↵", label: isNarrowFooter ? "open, or send text" : "open it, or send what you typed" },
              { key: "Esc", label: "stop typing" },
              jumpHint,
            ];
          } else if (isTypingMode) {
            hints = [
              { key: "↵", label: "send" },
              { key: "PgUp/PgDn", label: "read back" },
              { key: "Esc", label: "stop typing" },
              jumpHint,
            ];
          } else if (focusRegion === "main" && target.kind === "activity") {
            hints = [
              { key: "↑↓", label: "move" },
              { key: "↵", label: "open" },
              { key: "Esc", label: "the list" },
              jumpHint,
            ];
          } else if (focusRegion === "main" && onTeamPage) {
            hints = [
              { key: "↑↓", label: "choose a thread" },
              { key: "↵", label: "open" },
              { key: "r", label: "write" },
              { key: "Esc", label: "the list" },
              { key: "h", label: "all keys" },
            ];
          } else if (isReaderMode) {
            const inThread = focusRegion === "panel" && threadOpen;
            hints = buildReaderFooterHints({
              narrow: isNarrowFooter,
              isThread: inThread,
              isWatching: target.kind === "session",
              followMode: inThread ? threadFollowMode : streamFollowMode,
              zoomed: inThread ? readerZoom === "panel" : readerZoom === "main",
              backLabel,
            });
          } else if (sidePanel?.kind === "pages") {
            hints = [
              { key: "↑↓", label: "move" },
              { key: "↵", label: "open" },
              { key: "n", label: "new private" },
              { key: "Esc", label: "close" },
              jumpHint,
            ];
          } else {
            // The agents or artifacts drawer.
            hints = [
              { key: "↑↓", label: "move" },
              { key: "↵", label: "open" },
              { key: "Esc", label: "close" },
              jumpHint,
            ];
          }
          const pillW = modeLabel.length + 3;
          return (
            <>
              <ModePill label={modeLabel} tone={modeTone} />
              <KeyHints width={Math.max(16, columns - pillW - 3)} hints={hints} />
            </>
          );
        })()}
      </box>

      {/* Floating OpenCode-style ToastStack (never steals focus) */}
      {toasts.length > 0 ? (
        <ToastStack toasts={toasts} width={Math.min(60, Math.max(24, columns - 4))} />
      ) : null}

      {/* Ctrl+K Quick Switcher (reuses CommandPalette) */}
      {paletteOpen ? (
        <CommandPalette
          commands={paletteCommands}
          columns={columns}
          rows={rows}
          onClose={() => {
            setPaletteOpen(false);
            if (paletteOpenedAtRef.current !== null) {
              trackAnalytics({
                type: "friction.dialog_abandoned",
                dialog: "palette",
                dwellMs: Math.max(0, Date.now() - paletteOpenedAtRef.current),
              });
            }
            paletteOpenedAtRef.current = null;
          }}
          onRun={(cmd) => {
            setPaletteOpen(false);
            trackAnalytics({
              type: "nav.command",
              kind: "palette",
              command: cmd.id,
            });
            cmd.run();
          }}
        />
      ) : null}

      {/* Modals */}
      {dialog?.kind === "review" ? (() => {
        const liveSession = sessionsWithAssistant(snapshot.sessions, snapshot.assistant?.session)
          .find((s) => s.id === dialog.request.sessionId);
        const stillPending = liveSession
          ? liveRequestList(liveSession, transcripts.get(liveSession.id)).some((i) => i.id === dialog.request.interaction.id)
          : false;
        return (
          <RequestReviewDialog
            request={dialog.request}
            stillPending={stillPending}
            liveSession={liveSession}
            liveTranscript={liveSession ? transcripts.get(liveSession.id) : undefined}
            columns={columns}
            rows={rows}
            onRespond={async (choice) => {
              dialogActedRef.current = true;
              const res = await backend.respondInteraction?.({
                sessionId: dialog.request.sessionId,
                interactionId: dialog.request.interaction.id,
                optionId: choice.optionId,
                decision: choice.decision,
                comment: choice.comment,
                answers: choice.answers,
              });
              if (!res?.ok && res?.stillPending) throw new Error("the harness did not accept the response");
              setDialog(null);
              // Never claim success when daemon rejected/expired the interaction (review 468 #2)!
              if (!res || res.ok === false) {
                pushToast("warn", "Already answered or expired elsewhere.");
                return;
              }
              noteActivityClearedByYou(`interaction:${dialog.request.sessionId}:${dialog.request.interaction.id}`);
              pushToast(
                "info",
                dialog.request.interaction.kind === "question"
                  ? `Answer sent to ${dialog.request.agentName}.`
                  : choice.decision === "deny"
                    ? `Denied ${dialog.request.agentName}'s command.`
                    : `Authorized ${dialog.request.agentName}'s command.`,
              );
            }}
            onOpenProposedEdit={
              backend.openProposedEdit
                ? async (edit) => {
                    const res = await backend.openProposedEdit!({
                      requestId: dialog.request.interaction.id,
                      agentName: dialog.request.agentName,
                      summary: dialog.request.interaction.title || "Proposed file edit",
                      filePath: edit.filePath,
                      oldText: edit.oldText,
                      newText: edit.newText,
                    });
                    if (!res.ok || !res.url) {
                      pushToast("error", res.error ?? "Could not open proposed edit.");
                      return;
                    }
                    if (!res.reusedTab && backend.openUrlInBrowser) {
                      backend.openUrlInBrowser(res.url);
                    }
                    pushToast("info", `Showing proposed edit for ${edit.filePath} (answer stays in hq2).`);
                  }
                : undefined
            }
            onLeavePending={() => closeDialogTracked("review", false)}
          />
        );
      })() : null}

      {dialog?.kind === "new-group" ? (
        <NewGroupModal
          snapshot={snapshot}
          columns={columns}
          rows={rows}
          onCreate={async (params) => {
            dialogActedRef.current = true;
            const created = await backend.createGroup?.(params);
            setDialog(null);
            if (created) {
              setSidePanel(null);
              setTarget({ kind: "group", groupId: created.id });
              setFocusRegion("composer");
              pushToast("info", `Created group "${created.name}".`);
            }
          }}
          onClose={() => closeDialogTracked("new-group", false)}
        />
      ) : null}

      {dialog?.kind === "remove-group" ? (
        <RemoveGroupConfirm
          groupName={dialog.groupName}
          columns={columns}
          rows={rows}
          onConfirm={async () => {
            dialogActedRef.current = true;
            await backend.removeGroup?.(dialog.groupId);
            setDialog(null);
            setSidePanel(null);
            setTarget(resolveInitialNavTarget(snapshot, workspace, awaiting.length));
            pushToast("info", `Removed group "${dialog.groupName}".`);
          }}
          onCancel={() => closeDialogTracked("remove-group", false)}
        />
      ) : null}

      {dialog?.kind === "team-settings" ? (() => {
        const liveTeam = snapshot.teams.find((t) => t.id === dialog.team.id) ?? dialog.team;
        const teamMembers = snapshot.sessions.filter(
          (s) => s.teamId === liveTeam.id && s.kind !== "work" && s.kind !== "assistant",
        );
        const teamHarnesses = Array.from(new Set(teamMembers.map((s) => s.harness)));
        const activeHelpersCount = snapshot.sessions.filter(
          (s) => s.kind === "work" && Boolean(s.work) && s.teamId === liveTeam.id && s.work!.state !== "done",
        ).length;
        const teamConvId = teamConversationId(liveTeam.id);
        return (
          <Backdrop>
            <TeamSettingsModal
              team={liveTeam}
              teamHarnesses={teamHarnesses}
              activeHelpersCount={activeHelpersCount}
              globalAgyAutoApproveHq2Tools={snapshot.agyAutoApproveHq2Tools}
              teamMembers={teamMembers}
              pointPersonOverrideId={workspace.pointPersonByConversation[teamConvId]}
              availableTemplates={templates.map((t) => t.name)}
              onSetPointPerson={
                backend.setPointPerson
                  ? async (sessionId) => {
                      dialogActedRef.current = true;
                      await backend.setPointPerson!(teamConvId, sessionId);
                    }
                  : undefined
              }
              onUpdateTeamTemplate={
                backend.updateTeamTemplate
                  ? async (templateName) => {
                      dialogActedRef.current = true;
                      await backend.updateTeamTemplate!(liveTeam.id, templateName);
                    }
                  : undefined
              }
              onUpdateTeamContext={
                backend.updateTeamContext
                  ? async (context) => {
                      dialogActedRef.current = true;
                      await backend.updateTeamContext!(liveTeam.id, context);
                    }
                  : undefined
              }
              onSave={async (params) => {
                dialogActedRef.current = true;
                if (!backend.updateTeamSettings) {
                  throw new Error("Updating team settings needs the updated hq2d daemon.");
                }
                const updated = await backend.updateTeamSettings(params);
                const effPart =
                  updated.ephemeralEffort && updated.ephemeralEffort !== "inherit"
                    ? `, effort: ${updated.ephemeralEffort}`
                    : "";
                pushToast(
                  "info",
                  `Updated #${updated.name} settings (helpers subagents: ${updated.ephemeralSubagents ?? "default"}${effPart}).`,
                );
              }}
              onClose={() => closeDialogTracked("team-settings", false)}
            />
          </Backdrop>
        );
      })() : null}

      {dialog?.kind === "notification-auth" ? (() => {
        const req = dialog.request;
        return (
          <ConsentDialog
            key={req.id}
            title="Review desktop notifications"
            details={[
              `Allow ${req.agentLabel} to send desktop notifications permanently?`,
              "",
              req.title,
              req.message,
            ].filter((line) => line !== undefined).join("\n")}
            choices={[{ key: "y", label: "Allow permanently" }, { key: "n", label: "Deny" }]}
            pending={Boolean(snapshot.pendingNotificationAuthRequests?.some((r) => r.id === req.id))}
            columns={columns}
            rows={rows}
            onChoose={async (key) => {
              dialogActedRef.current = true;
              if (!backend.respondNotificationAuth) throw new Error("Notification review is unavailable.");
              const decision = key === "y" ? "allow" : "deny";
              const res = await backend.respondNotificationAuth({ requestId: req.id, decision });
              setDialog(null);
              if (!res.ok) {
                pushToast("warn", "Notification request already answered or expired.");
              } else {
                noteActivityClearedByYou(`notify-auth:${req.id}`);
                pushToast("info", decision === "allow"
                  ? `Permanently allowed desktop notifications for ${req.agentLabel}.`
                  : `Denied desktop notifications for ${req.agentLabel}.`);
              }
            }}
            onClose={() => closeDialogTracked("notification-auth", false)}
          />
        );
      })() : null}

      {dialog?.kind === "assistant-code-edit" || dialog?.kind === "assistant-bug-report" ? (
        <AssistantConsentDialog
          key={dialog.request.id}
          consent={dialog}
          assistant={snapshot.assistant}
          backend={backend}
          columns={columns}
          rows={rows}
          editDraft={backend.openInEditor ? (path) => app.suspendTerminal(() => backend.openInEditor!(path)) : undefined}
          onClose={() => closeDialogTracked(dialog.kind, false)}
          onDone={(message, level) => {
            dialogActedRef.current = true;
            if (level === "info") {
              noteActivityClearedByYou(
                `${dialog.kind === "assistant-code-edit" ? "asst-edit" : "asst-bug"}:${dialog.request.id}`,
              );
            }
            setDialog(null);
            pushToast(level, message);
          }}
        />
      ) : null}

      {dialog?.kind === "teleport" ? (
        <Backdrop>
          <TeleportModal
            target={dialog.target}
            hosts={snapshot.hosts}
            initialHost={dialog.initialHost}
            onSubmit={async (params) => {
              if (!backend.teleportSession) {
                throw new Error("Teleport requires the updated hq2d daemon.");
              }
              const res = await backend.teleportSession(params);
              if (!res.ok && res.moved.length === 0) {
                const detail = res.failed?.map((f) => `${f.sessionName}: ${f.error}`).join("; ");
                throw new Error(detail || "Teleport failed.");
              }
              const applyMoved = (snap: DaemonSnapshot): DaemonSnapshot => {
                if (res.moved.length === 0) return snap;
                const movedById = new Map(res.moved.map((m) => [m.sessionId, m]));
                return {
                  ...snap,
                  sessions: snap.sessions.map((s) => {
                    const m = movedById.get(s.id);
                    if (!m) return s;
                    const snapGen = s.teleport?.generation ?? 0;
                    const movedGen = m.session.teleport?.generation ?? m.generation;
                    if (snapGen > movedGen) return s;
                    return { ...s, ...m.session, host: m.toHost, cwd: m.toCwd };
                  }),
                };
              };
              setSnapshot((prev) => applyMoved(prev));
              const nextSnap = await backend.getSnapshot().catch(() => null);
              if (nextSnap) setSnapshot(applyMoved(nextSnap));

              if (res.kind === "team") {
                const movedCount = res.moved.length;
                const failedList = res.failed ?? [];
                if (failedList.length > 0) {
                  const names = failedList.map((f) => f.sessionName).join(", ");
                  pushToast(
                    "warn",
                    `#${res.targetName}: ${movedCount} moved to ${res.toHost}, ${failedList.length} failed (${names})`,
                  );
                } else {
                  pushToast(
                    "info",
                    `#${res.targetName} (${movedCount} ${movedCount === 1 ? "agent" : "agents"}) moved to ${res.toHost}`,
                  );
                }
              } else {
                const member = res.moved[0];
                const name = member?.sessionName ?? res.targetName;
                if (member?.resumeMode === "context-handoff") {
                  pushToast("info", `${name} moved to ${res.toHost}, starting fresh with a summary`);
                } else {
                  pushToast("info", `${name} moved to ${res.toHost}, with its conversation`);
                }
              }
              return res;
            }}
            onClose={() => setDialog(null)}
          />
        </Backdrop>
      ) : null}

      {dialog?.kind === "work-cleanup" ? (() => {
        const req = dialog.request;
        const stillPending = (snapshot.pendingWorkCleanups ?? []).some(
          (r) => r.id === req.id && (r.host ?? "local") === (req.host ?? "local"),
        );
        const cleanupTeam = req.teamId ? snapshot.teams.find((t) => t.id === req.teamId) : undefined;
        return (
          <RequestReviewDialog
            request={{
              sessionId: req.workSessionId,
              host: req.host ?? "local",
              agentName: cleanupTeam
                ? `#${cleanupTeam.name} · helper "${req.workTitle}"`
                : `${req.ownerName}'s helper "${req.workTitle}"`,
              cwd: req.worktreePath,
              interaction: {
                id: req.id,
                kind: "permission",
                toolName: "Worktree cleanup",
                title: `Remove worktree ${req.workId}?`,
                detail: `${req.worktreePath} (${req.branch}) — ${req.reason}`,
                options: [
                  { id: "keep", label: "Keep folder", decision: "deny" },
                  { id: "remove", label: "Remove anyway", decision: "allow" },
                ],
                requestedAt: req.requestedAt,
              },
            }}
            stillPending={stillPending}
            columns={columns}
            rows={rows}
            onRespond={async (choice) => {
              dialogActedRef.current = true;
              const action = choice.optionId === "remove" || choice.decision === "allow" ? "remove" : "keep";
              const res = await backend.respondWorkCleanup?.({
                requestId: req.id,
                action,
                host: req.host,
              });
              setDialog(null);
              if (!res?.ok) {
                pushToast("warn", res?.reason ?? "Failed to resolve cleanup request.");
                return;
              }
              noteActivityClearedByYou(
                req.host && req.host !== "local" ? `work-cleanup:${req.host}:${req.id}` : `work-cleanup:${req.id}`,
              );
              pushToast(
                "info",
                action === "remove"
                  ? `Removed worktree for ${req.workId}.`
                  : `Kept worktree at ${req.worktreePath}.`,
              );
            }}
            onLeavePending={() => closeDialogTracked("work-cleanup", false)}
          />
        );
      })() : null}

      {dialog?.kind === "ranking" ? (
        <PointPersonRankingModal
          ranking={workspace.pointPersonRanking}
          rosterPreviewSessions={activeMembers.length > 0 ? activeMembers : snapshot.sessions.filter((s) => s.kind !== "assistant" && s.kind !== "work")}
          columns={columns}
          rows={rows}
          onSave={async (next) => {
            dialogActedRef.current = true;
            await backend.updatePointPersonRanking?.(next);
            setDialog(null);
            pushToast("info", `Point person ranking updated (${next.criteriaOrder.join(" → ")}).`);
          }}
          onClose={() => closeDialogTracked("ranking", false)}
        />
      ) : null}

      {dialog?.kind === "take-control-guard" ? (
        <ModalOverlay
          title={`Take control of ${dialog.session.name}`}
          width={Math.min(68, Math.max(50, columns - 6))}
          tone="warn"
        >
          <box flexDirection="column" gap={1}>
            <text fg={T.ink}>
              <b>{dialog.session.name}</b> is mid-turn in protocol mode. Taking control hands your keyboard to its native CLI.
            </text>
            <box flexDirection="row" gap={2} marginTop={1}>
              {["Wait then attach", "Interrupt & attach", "Stay watching"].map((lbl, idx) => (
                <box
                  key={lbl}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={guardIdx === idx ? T.focus : T.selection}
                  onMouseDown={() => {
                    const s = dialog.session;
                    closeDialogTracked("take-control-guard", idx !== 2);
                    if (idx === 0) void executeTakeControl(s, { allowInterrupt: false });
                    else if (idx === 1) void executeTakeControl(s, { allowInterrupt: true });
                  }}
                >
                  <text fg={guardIdx === idx ? T.paper : T.ink}>{lbl}</text>
                </box>
              ))}
            </box>
            <KeyHints
              width={Math.min(64, Math.max(46, columns - 10))}
              hints={[
                { key: "←/→", label: "choose" },
                { key: "Enter", label: "confirm" },
                { key: "Esc", label: "cancel" },
              ]}
            />
          </box>
        </ModalOverlay>
      ) : null}

      {dialog?.kind === "help" ? (() => {
        // The reading keys are many. On a wide screen they go in two columns; when they still do not fit the
        // height they scroll, so no key is ever silently cut off.
        const helpW = Math.min(150, Math.max(56, columns - 6));
        const innerHelpW = helpW - 4;
        const twoCols = innerHelpW >= 116;
        const colW = twoCols ? Math.floor((innerHelpW - 2) / 2) : innerHelpW;
        const readerRows = buildReaderHelpRows();
        const perCol = twoCols ? Math.ceil(readerRows.length / 2) : readerRows.length;
        const cols = twoCols ? [readerRows.slice(0, perCol), readerRows.slice(perCol)] : [readerRows];
        const listH = Math.max(3, Math.min(perCol, rows - 16));
        const scrolls = perCol > listH;
        const helpRow = (row: { keys: string; description: string }) => (
          <box key={row.keys} height={1} width={colW} flexDirection="row">
            <box width={16} flexShrink={0}>
              <text fg={T.ink} wrapMode="none">
                {truncateToWidth(row.keys, 15)}
              </text>
            </box>
            <text fg={T.dim} wrapMode="none">
              {truncateToWidth(row.description, Math.max(10, colW - 17))}
            </text>
          </box>
        );
        return (
          <ModalOverlay title="hq2 shortcuts" width={helpW}>
            <box flexDirection="column" gap={0}>
              <text fg={T.dim}>
                In the message box, what you type is text. Esc stops typing; then letters are reading keys. Your text
                is kept.
              </text>
              <text fg={T.ink}>{"Enter         open what is lit · in the message box: send"}</text>
              <text fg={T.ink}>{"Esc           one step back: stop typing → the team's threads → the list"}</text>
              <text fg={T.ink}>{"↑ ↓           choose · in your text: move the cursor · ← back · → open"}</text>
              <text fg={T.ink}>{"Tab           complete a name after @ or a command after /"}</text>
              <text fg={T.ink}>{"Ctrl+K / :    jump to a team, agent or command · Ctrl+] next request for you"}</text>
              <text fg={T.ink}>{"[             jump to the nearest unread thread scrolled above (team threads)"}</text>
              <text fg={T.dim}>Reading keys:</text>
              <scrollbox
                focused={true}
                height={listH}
                width={innerHelpW}
                backgroundColor={T.elevated}
                verticalScrollbarOptions={nativeScrollbarOptions(T.elevated)}
              >
                <box flexDirection="row" gap={2}>
                  {cols.map((col, i) => (
                    <box key={i} flexDirection="column" width={colW}>
                      {col.map(helpRow)}
                    </box>
                  ))}
                </box>
              </scrollbox>
              <box marginTop={1}>
                <KeyHints
                  width={56}
                  hints={[
                    ...(scrolls ? [{ key: "↑ ↓", label: "more keys" }] : []),
                    { key: "Esc / Enter / q / h", label: "close" },
                  ]}
                />
              </box>
            </box>
          </ModalOverlay>
        );
      })() : null}
      {/* Reusable existing modals (New Team/Agent, Settings, Board Setup, Import) */}
      {legacyModal ? (
        <ModalHost
          modal={legacyModal}
          backend={backend}
          cwd={cwd}
          snapshot={snapshot}
          templates={templates}
          allTemplates={allTemplates}
          selectedRow={undefined}
          rows={rows}
          headerRows={1}
          onClose={() => setLegacyModal(null)}
          setNotice={(n) => {
            if (n) pushToast(n.level === "error" ? "error" : n.level === "warn" ? "warn" : "info", n.text);
          }}
          setSnapshot={setSnapshot}
          setBoardThreads={setThreads}
          refreshTemplates={refreshTemplates}
          onAppearanceChange={() => setAppearanceTick((v) => v + 1)}
          newTeamWithAgents
          onTeamCreated={handleTeamCreated}
          onMemberAdded={(session) => setSnapshot((prev) => mergeAddedSession(prev, session))}
          onOpenTeamSettings={(team) => {
            setLegacyModal(null);
            setDialog({ kind: "team-settings", team });
          }}
          analyticsUi="redesign"
        />
      ) : null}
    </box>
  );
}
