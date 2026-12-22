import { findSessionTarget } from "../shared/session-target.js";
import { resolveLocalImagePathsInPageApplyOps } from "./page-images.js";
export { resolveLocalImagePathsInPageApplyOps };
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HQ2_BUILD_ID } from "../shared/build-info.js";
import {
  getAnalyticsStatus,
  isAnalyticsEnabled,
  recordAnalyticsEvent,
  type AnalyticsEventInput,
  type AnalyticsMessageChannel,
  type AnalyticsMessageDelivery,
} from "../shared/analytics.js";
import { allocateCallsign, sanitizeAgentName, sanitizeSlug } from "../shared/callsigns.js";
import { appendLog, getDaemonLogPath, getTuiLogPath, readRecentLogLines } from "../shared/logger.js";
import {
  buildUserPathEnv,
  ensureStandardUserPath,
  getEffectiveHomeDir,
  getHq2Paths,
  isPreviewHq2Home,
} from "../shared/paths.js";
import type {
  ActiveAcceptedTurn,
  AgentBroadcastParams,
  AgentBroadcastResult,
  AgentDecisionParams,
  AgentDecisionResult,
  AgentNotifyParams,
  AgentNotifyRequestParams,
  AgentNotifyRequestResult,
  AgentNotifyResult,
  AgentSendParams,
  AgentSendResult,
  AgentSession,
  AssistantBugReportRequest,
  AssistantCodeEditGrant,
  AssistantCodeEditRequest,
  AssistantConfig,
  AssistantStateSnapshot,
  BoardAuthStatus,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  ChatterChannelNotice,
  ChatterUncertainDelivery,
  ConfigureBoardParams,
  CreateSessionParams,
  CreateTeamParams,
  DaemonEvent,
  DaemonSnapshot,
  DeferredChatterWakeup,
  DeferredQuotaContext,
  EffortLevel,
  EphemeralEffortSetting,
  ExternalSessionCandidate,
  HarnessId,
  HarnessProbeResult,
  HarnessQuotaState,
  HarnessSettings,
  HeldRoleMessage,
  InterruptedTurnRecord,
  LocalSlackAssignmentSummary,
  MentionSuggestionResult,
  MentionSuggestionsConfig,
  MentionSuggestionsScope,
  PendingInteractionSnapshotItem,
  PendingRemoteRoleHandoff,
  PluginApprovalConfig,
  PluginApprovalResponse,
  RemoteWakeupReceipt,
  RemoteWakeupReceiptStatus,
  RoleMessageAssignment,
  SetPairedHumansParams,
  SetPluginApprovalsParams,
  SetSlackSyncedChannelsParams,
  HookEventPayload,
  HookEventResponse,
  HostConfig,
  HostRuntimeState,
  Hq2Config,
  Hq2DaemonState,
  Ide2RepoCandidate,
  ImportSessionParams,
  MoveSessionParams,
  NotificationPriority,
  NotificationStatusSnapshot,
  PendingNotificationAuthRequest,
  PendingUpgradeNotice,
  PendingWorkCleanupRequest,
  ProvideDaemonEnvResult,
  QuotaSignal,
  RenderedSystemPromptPreview,
  ResolveIde2TargetsParams,
  RespondWorkCleanupParams,
  RestartAgentsForPromptResult,
  SpawnWorkParams,
  SpawnWorkResult,
  SuggestMentionParams,
  SystemPromptSection,
  Team,
  TeamAddMemberParams,
  TeleportProbeParams,
  TeleportReconcileParams,
  TeleportSessionParams,
  TeleportSessionResult,
  UpdateHq2ConfigParams,
  UpdateTeamContextParams,
  UpdateTeamSettingsParams,
  UpdateTeamTemplateParams,
  UserMessageSource,
  WakeupEvent,
  WorkDoneParams,
  WorkDoneResult,
  WorkListItem,
  WorkListParams,
  WorkPassRecord,
  WorkSendParams,
  WorkSendResult,
  WorkStatus,
  WorkStopParams,
} from "../shared/protocol.js";
import { HQ2_DAEMON_HANDSHAKE_PREFIX, NdjsonRpcPeer } from "../shared/rpc-stdio.js";
import {
  DEFAULT_AGENT_SYSTEM_PROMPT_BODY,
  formatTeamRoster,
  loadAllSystemPrompts,
  loadAllTemplates,
  loadAllTemplatesAndPrompts,
  prepareTemplateForEdit as prepareTemplateFileForEdit,
  renderSystemPromptBody,
  renderTeamTemplateForAgent,
  resetTemplateOverride as resetTemplateOverrideFile,
  type AllTemplatesResult,
  type RenderTemplateContext,
  type RenderedAgentPrompt,
  type SystemPromptTemplate,
  type TeamTemplate,
} from "../shared/templates.js";
import { CODEX_SAFE_COMMANDS_RULE, CODEX_WORK_FORBIDDEN_RULE } from "./harnesses/codex.js";
import {
  detectHq2SourceRepoPath,
  ensureAssistantGuides,
  evaluateAssistantCodeEditGuard,
} from "./assistant-guides.js";
import {
  buildAndSaveBugReportDraft,
  redactBugReportText,
  resolveBugReportRepo,
  submitBugReportToGitHub,
  type BugReportDraftResult,
  type ExecGhFn,
  type SubmitBugReportResult,
} from "./bug-report.js";
import {
  classifyCarriedOver,
  coalesceWakeup,
  collapseWakeups,
  formatThreadNotes,
  type QueuedPrompt,
} from "./board-merge.js";
import { classifySingleActionApproval } from "./approval-scope.js";
import {
  BOARD_MAX_MESSAGE_CHARS,
  ROOT_BRIEF_PREVIEW_CHARS,
  chunkBoardMessage,
  formatHelperRootThreadMessages,
} from "./board-message-chunking.js";
export {
  BOARD_MAX_MESSAGE_CHARS,
  ROOT_BRIEF_PREVIEW_CHARS,
  chunkBoardMessage,
  formatHelperRootThreadMessages,
};
import {
  BoardRouter,
  buildThreadSummaries,
  formatInlineWakeupMessages,
  formatWakeupPrompt,
  helperChannelForTeam,
  isAuthorizedHumanMessage,
  isExternalSyncedHumanMessage,
  normalizeChannel,
  normalizeHumanIdentity,
  stripQuotedAndCodeMentions,
  type SuppressedWakeup,
  type WakeupSuppressionReason,
  type WorkspaceRoutingContext,
} from "./board-router.js";
import { deliverPageCommentToBoard, isPageAgentComment, PageCommentAuthorUnavailableError } from "./board-page-comment.js";
import {
  DEFAULT_MAX_HELPERS_PER_AGENT,
  EFFORT_LEVELS,
  MAX_MAX_HELPERS_PER_AGENT,
  MIN_MAX_HELPERS_PER_AGENT,
  REMOTE_ROLE_HANDOFF_TTL_MS,
} from "../shared/protocol.js";
import {
  AGY_MCP_TOOLS_GUIDANCE,
  extractAgyEffortFromModel,
  resolveAgyModelWithEffort,
} from "./harnesses/agy.js";
import { GROK_MCP_TOOLS_GUIDANCE, grokUsesPersistentAcp } from "./harnesses/grok.js";
import { ArtifactStore, type AnnotateArtifactInput, type PublishArtifactInput } from "./artifacts.js";
import { ArtifactBrowserServer, type ReviewBatchNoteInput } from "./artifact-server.js";
import {
  forwardToLiveAuthority,
  PageAskBridge,
  PageAuthorityError,
  PageAuthorityServer,
  PageAuthorityStore,
  readLiveAuthorityLock,
  runPageCodeMode,
  type AskBridgeSessionInfo,
  type AskDispatchContext,
  type FirstDraftNotice,
  type PageActor,
  type PageApplyOp,
  type PageApplyReceipt,
  type PageApplyRequest,
  type PageAskTask,
  type PageBackupBundle,
  type PageCommentDelivery,
  type PageCommentDeliveryRef,
  type PageReadRequest,
  type PageReadResult,
  type PageRunRequest,
  type PageRunResult,
  type PostCommitDispatchIntent,
  type StandingTeamAdmission,
  type ThreadBinding,
} from "../pages/index.js";
import {
  buildAcpHttpMcpServerEntry,
  HQ2_MCP_COORDINATION_TOOLS,
  Hq2McpServer,
} from "./mcp-server.js";
import {
  Ide2BridgeManager,
  launchIde2WorkspaceBrowser,
  resolveIde2BinaryWithSource,
  validateIde2BinPath,
} from "./ide2-bridge.js";
import { readOperatorViewerIde2Bin } from "./viewer-pref.js";
import { WorkspaceStore } from "./workspace-store.js";
import { formatArtifactPostText } from "../shared/artifacts.js";
import {
  collectDisconnectedHosts,
  groupConversationId,
  isSessionUnavailableForPointPerson,
  parseAgentMentions,
  resolveConversationPointPersonDetails,
  resolveGroupMemberSessions,
  resolveHumanMessageRecipients,
  standaloneConversationId,
  teamConversationId,
  type PointPersonRankingConfig,
  type ResolvedPointPerson,
  type SavedPaneSlot,
} from "../shared/workspace.js";
import {
  classifyPidAsHq2Daemon,
  clearPendingUpgradeNotice,
  isHq2DaemonCommand,
  isPidHq2Daemon,
  readLinuxProcCmdline,
  readPendingUpgradeNotice,
  type PidDaemonClassification,
} from "./boot.js";
export { classifyPidAsHq2Daemon, isPidHq2Daemon, type PidDaemonClassification };
import {
  pinRuntimeBundles,
  sanitizeBuildId,
  type PinnedRuntimeBundles,
} from "./runtime-bundles.js";
import { loadHq2Config, readGlobalConfigStrict, readJsonFile, saveGlobalHq2Config, writeJsonAtomic } from "./config.js";
import { readClaudeLiveSessionStates } from "./harnesses/claude.js";
import { ensureGlobalHarnessHooks, mergeAgyHooksFile } from "./harnesses/hooks-install.js";
import {
  BUILTIN_HARNESS_INSTALL_HINTS,
  formatMissingHarnessError,
  HarnessRegistry,
  resolveHarnessBinary,
} from "./harnesses/registry.js";
import type { BuiltHarnessCommand, BuiltProtocolCommand } from "./harnesses/types.js";
import {
  applyHookEventToSession,
  inferModelFromPane,
  inferSessionStateFromPane,
} from "./hooks-receiver.js";
import { discoverAllExternalSessions, resolveImportCollisionPolicy } from "./importer.js";
import {
  DEFAULT_MENTION_SUGGESTIONS_SCOPE,
  DEFAULT_MENTION_SUGGESTIONS_THRESHOLD,
} from "../shared/mention-suggest.js";
import { jevAvailable, pickForwardedJevEnv } from "../shared/jev.js";
import { suggestMentionWithJev, type MentionFetchLike } from "./mention-suggest.js";
import { PluginHost } from "./plugins/plugin-host.js";
import {
  generateNtfyTopic,
  normalizeNotificationPriority,
  normalizeNtfyServer,
  NotificationService,
  type MacosNotifyFn,
  type NotifyFetchFn,
} from "./notifications.js";
import {
  ProtocolSessionManager,
  type ProtocolDispatchOutcome,
  type SpawnProcessFn,
} from "./protocol-runner.js";
import {
  detectQuotaSignalFromText,
  doesQuotaStateApplyToSession,
  formatQuotaCountdown,
  formatQuotaHarnessLabel,
  formatQuotaResetClock,
  harnessQuotaKey,
  inferQuotaBucketFromWindow,
  MAX_POST_RESET_RETRIES,
  normalizeQuotaBucket,
  QuotaManager,
} from "./quota.js";
import { ensureHarnessSkillLinks, ensureHq2AgentSkills } from "./skill-install.js";
import {
  installPlugin,
  removePlugin,
  setPluginEnabled,
  updatePlugin,
} from "./plugins/installer.js";
import {
  bootstrapSshHost,
  doctorSshHost,
  RemoteHostProxy,
  resolveRemoteHq2Cli,
  type RemoteHostConnectionOptions,
} from "./ssh-host.js";
import {
  TeleportCoordinator,
  type TeleportAckOutboxParams,
  type TeleportDeliverOutboxParams,
  type TeleportExportParams,
  type TeleportFinalizeParams,
  type TeleportImportParams,
  wakeupOutboxKey,
} from "./teleport-coordinator.js";
import { formatShellCommand, TmuxController } from "./tmux.js";
import {
  createManagedWorktree,
  discoverIde2Repos,
  ensureGitInfoExclude,
  ensureRemoteRepoClone,
  findWorkspaceRoot,
  inspectGitRepo,
  inspectWorktreeState,
  removeManagedWorktree,
  sortIde2RepoCandidates,
} from "./worktree.js";

export const HQ2_VERSION = "0.1.0";
export const CRASH_LOOP_THRESHOLD = 4;
export const CRASH_LOOP_WINDOW_MS = 120_000;
export const WAKEUP_FLUSH_DELAY_MS = 1_500;
export const MAX_ACTIVE_WORKS_PER_AGENT = DEFAULT_MAX_HELPERS_PER_AGENT;

export const WORK_SUBAGENTS_ALLOWED_LINE = "You may split this work across subagents.";
export const WORK_SUBAGENTS_DISABLED_LINE = "Do this work yourself; subagents are not available.";

export interface Hq2DaemonOptions {
  hq2Home?: string;
  /** Override effective home directory (defaults to `getEffectiveHomeDir()`). Useful for isolated tests. */
  homeDir?: string;
  hostAlias?: string;
  tmux?: TmuxController;
  registry?: HarnessRegistry;
  boardRouter?: BoardRouter;
  hq2Bin?: string;
  /** Operator-provided `ide2` binary path from daemon launch arguments (`hq2 daemon --ide2-bin <path>`). */
  ide2Bin?: string;
  watchdogIntervalMs?: number;
  wakeupFlushDelayMs?: number;
  enableBoardPolling?: boolean;
  enablePlugins?: boolean;
  installGlobalHooks?: boolean;
  spawnRemoteTransport?: RemoteHostConnectionOptions["spawnTransport"];
  spawnProtocolProcess?: SpawnProcessFn;
  execGh?: ExecGhFn;
  openBrowser?: (url: string) => boolean;
  notifyFetch?: NotifyFetchFn;
  mentionSuggestFetch?: MentionFetchLike;
  macosNotify?: MacosNotifyFn;
  /** Optional injected Living Pages authority store (defaults to `<hq2Home>/pages`). */
  pageStore?: PageAuthorityStore;
  /** Interval for periodic live re-detection of installed coding CLIs (ms; default 5 min). */
  harnessRefreshIntervalMs?: number;
  /** Optional injectable PID ownership verifier (for testing stale/unrelated PID handling). */
  isPidHq2Daemon?: (pid: number) => boolean;
  /** Optional injectable tri-state PID classifier (for testing failed-ps / EPERM handling). */
  classifyPid?: (pid: number) => PidDaemonClassification;
  /** Optional injectable PID file probe (for testing EPERM/stale PID handling). */
  inspectExistingPid?: (pidPath: string) => {
    pid: number | null;
    alive: boolean;
    sandboxBlocked: boolean;
  };
  /** Max time (ms) to wait for an incumbent hq2d to exit on `--replace` (default 3000ms). */
  replaceExitTimeoutMs?: number;
  /** Optional build ID override (defaults to `HQ2_BUILD_ID`; useful in tests). */
  buildId?: string;
  /** Optional `dist/` directory override for runtime bundle pinning (useful in tests). */
  distDir?: string;
  /** Optional process environment override (defaults to live `process.env`; useful for isolated tests). */
  env?: NodeJS.ProcessEnv;
}

// `PidDaemonClassification`, `classifyPidAsHq2Daemon`, and `isPidHq2Daemon` are defined in `./boot.js` and re-exported above.

/**
 * Combines multiple turn summaries into a single string bounded by `maxChars`, giving every
 * message a fair share of the budget so short messages keep their full text and long messages
 * share remaining capacity without crowding out later messages (A105@5 #2 / Batch I R24).
 */
export function formatCombinedTurnSummary(
  rawParts: string[],
  maxChars = 500,
  sep = "\n\n",
): string {
  const parts = rawParts.map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!.slice(0, maxChars);
  const joined = parts.join(sep);
  if (joined.length <= maxChars) return joined;
  const totalBudget = Math.max(parts.length, maxChars - sep.length * (parts.length - 1));
  const budgets = new Array<number>(parts.length).fill(0);
  let remaining = totalBudget;
  const unsettled = new Set<number>(parts.map((_, idx) => idx));
  while (unsettled.size > 0) {
    const share = Math.max(1, Math.floor(remaining / unsettled.size));
    let settledShort = false;
    for (const idx of [...unsettled]) {
      if (parts[idx]!.length <= share) {
        budgets[idx] = parts[idx]!.length;
        remaining -= parts[idx]!.length;
        unsettled.delete(idx);
        settledShort = true;
      }
    }
    if (!settledShort) {
      const remList = [...unsettled];
      const base = Math.max(1, Math.floor(remaining / remList.length));
      let extra = remaining - base * remList.length;
      for (const idx of remList) {
        budgets[idx] = base + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
      }
      unsettled.clear();
    }
  }
  return parts
    .map((p, idx) => {
      const b = budgets[idx]!;
      if (p.length <= b) return p;
      return b <= 1 ? p.slice(0, b) : `${p.slice(0, b - 1)}…`;
    })
    .join(sep);
}

/**
 * Persistent `hq2d` host supervisor.
 * Owns `~/.hq2/state.json`, private `tmux -L hq2` sessions, crash/reboot `--resume` recovery,
 * native lifecycle hooks, Vercel Board wakeup routing, SSH host proxies, and the Plugin Host.
 */
/** Heading of the generated live roster block in team members' rules. */
export const LIVE_TEAM_ROSTER_HEADING =
  "## Current team roster (live, generated by hq2; supersedes any roster named in the Shared Team Context)";

export class Hq2Daemon {
  readonly hq2Home: string;
  readonly hostAlias: string;
  readonly tmux: TmuxController;
  readonly registry: HarnessRegistry;
  readonly boardRouter: BoardRouter;
  readonly pluginHost: PluginHost;
  readonly protocolManager: ProtocolSessionManager;
  readonly quotaManager: QuotaManager;
  readonly notificationService: NotificationService;
  readonly workspaceStore: WorkspaceStore;
  readonly artifactStore: ArtifactStore;
  readonly artifactServer: ArtifactBrowserServer;
  readonly pageStore: PageAuthorityStore;
  readonly pageAskBridge: PageAskBridge;
  readonly mcpServer: Hq2McpServer;
  readonly ide2Bridge: Ide2BridgeManager;
  readonly teleportCoordinator: TeleportCoordinator;
  readonly buildId: string;
  pinnedBundles: PinnedRuntimeBundles;
  private queuedDirectResolvedIds = new Map<string, string[]>();

  private readonly distDirOverride?: string;
  private lastPendingUpgradeKey: string | null = null;
  private embeddedPageServer: PageAuthorityServer | null = null;
  private unsubPageDispatchIntents: (() => void) | null = null;
  private unsubPageCommentDeliveries: (() => void) | null = null;
  private pageCommentDrain: Promise<void> | null = null;
  private pageCommentDrainRequested = false;
  private readonly chatterFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushingChatterChannels = new Set<string>();
  private externalPageEventsAbort: AbortController | null = null;
  private externalPageEventsKey: string | null = null;
  private externalPageEventsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private externalPageEventsRetryDelayMs = 500;

  private readonly homeDirOverride?: string;
  private readonly hq2Bin: string;
  /** Immutable operator-provided `ide2` path from daemon launch args (never read from agent-writable `~/.hq2/config.json`). */
  private readonly launchIde2Bin?: string;
  /** Operator-owned viewer preference read once at startup from outside `~/.hq2` (`~/.config/hq2/viewer.json`, never in Preview). */
  private readonly preferenceIde2Bin?: string;
  private readonly watchdogIntervalMs: number;
  private readonly wakeupFlushDelayMs: number;
  private readonly harnessRefreshIntervalMs: number;
  private readonly hasCustomProtocolSpawner: boolean;
  private readonly checkPidIsHq2Daemon: (pid: number) => boolean;
  private readonly classifyExistingPid: (pid: number) => PidDaemonClassification;
  private readonly inspectPidOverride?: (pidPath: string) => {
    pid: number | null;
    alive: boolean;
    sandboxBlocked: boolean;
  };
  private readonly replaceExitTimeoutMs: number;
  private readonly enableBoardPolling: boolean;
  private readonly enablePlugins: boolean;
  private readonly installGlobalHooks: boolean;
  private readonly previewMode: boolean;
  private readonly requirePreviewGreeting: boolean;
  private readonly greetedPreviewPeers = new WeakSet<NdjsonRpcPeer>();
  /** Atomic in-flight reservation counter per helper slot pool (`team:<teamId>` or `agent:<callerId>`). */
  private readonly reservedWorkSlotsByPool = new Map<string, number>();
  /** Prevents overlapping/duplicate completion handling for the same `(workSessionId, passSeq)`. */
  private readonly inFlightWorkCompletions = new Set<string>();
  /** Per-leg in-flight delivery reservations (`${workSessionId}:${passSeq}:${leg}`) preventing duplicate concurrent recovery posts. */
  private readonly inFlightWorkDeliveryLegs = new Set<string>();
  /** Serializes ONLY first-use creation of a team's companion `-helpers` channel across concurrent spawns. */
  private readonly helperChannelInitPromises = new Map<string, Promise<void>>();
  private readonly initializedHelperChannels = new Set<string>();
  /** Interruption notices collected during boot reconcile and delivered strictly AFTER `restoreProtocolQueues()` completes. */
  private pendingBootWorkNotices: Array<{
    ownerId: string;
    workSessionId: string;
    passSeq: number;
    message: string;
    work: NonNullable<AgentSession["work"]>;
  }> = [];
  private readonly spawnRemoteTransport?: RemoteHostConnectionOptions["spawnTransport"];
  private readonly execGh?: ExecGhFn;
  private readonly openBrowser?: (url: string) => boolean;
  private readonly mentionSuggestFetch?: MentionFetchLike;
  private readonly envOverride?: NodeJS.ProcessEnv;
  /** Strictly in-memory allow-listed env vars handed over the local socket (`daemon.provideEnv`). NEVER persisted or logged. */
  private readonly runtimeForwardedEnv = new Map<string, string>();

  private state: Hq2DaemonState;
  private config: Hq2Config;
  private server: Server | null = null;
  private readonly clientPeers = new Set<NdjsonRpcPeer>();
  private readonly clientSockets = new Set<Socket>();
  /** Bounded ring buffer (last 200 entries) mapping `${sessionId}:${interactionId}` -> `"answered" | "withdrawn"`. */
  private readonly recentInteractionOutcomes = new Map<string, "answered" | "withdrawn">();
  /** Tracks transient answer source (e.g. plugin actor label) while `respondApprovalOnce` answers an interaction. */
  private readonly pendingInteractionAnswerSources = new Map<string, string>();
  /** Synchronous concurrency guard preventing double-taps from racing two `respondSessionInteraction` RPCs. */
  private readonly inFlightPluginApprovals = new Set<string>();
  /** Tracks known live interactions per remote SSH host alias for snapshot diff reconciliation & dedupe. */
  private readonly remoteKnownInteractions = new Map<
    string,
    Map<string, { sessionId: string; interactionId: string }>
  >();
  private readonly remoteProxies = new Map<string, RemoteHostProxy>();
  private readonly remoteSnapshots = new Map<string, DaemonSnapshot>();
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Reserves strict arrival order for concurrent Board wakeups attempting in-place steering. */
  private readonly sessionWakeupSteerChain = new Map<string, Promise<unknown>>();
  private readonly quotaStaggerTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly postResetProbing = new Map<
    string,
    { sessionId: string; prevState: HarnessQuotaState; remainingSessionIds: string[] }
  >();
  /** Tracks last effective point-person session ID per conversation to emit at most one transition notice per handoff. */
  private readonly lastEffectivePointPersonByConv = new Map<string, string>();
  /** Prevents overlapping reconcile passes from double-sending a held role message while delivery is awaiting ack. */
  private readonly inFlightHeldMessageKeys = new Set<string>();
  /** Atomic in-memory lock preventing concurrent owner + cover recovery claims for the same mid-turn crash (R3). */
  private readonly inFlightInterruptedTurnIds = new Set<string>();
  /** Tracks `${conversationId}::${sourceMessageId}` while a prompt dispatch is awaiting transport confirmation so `reconcileInterruptedTurns` waits for `accepted` vs `uncertain` classification. */
  private readonly inFlightPromptDispatchKeys = new Set<string>();
  private readonly inFlightQueuedWakeupFlushes = new Set<string>();
  private readonly inFlightRoleSubmittingKeys = new Set<string>();
  private readonly inFlightRemoteRoleReconciles = new Set<string>();
  private readonly inFlightRemoteWakeups = new Map<
    string,
    Promise<{
      outcome: "accepted" | "pre_prompt_failed" | "uncertain";
      raw: {
        delivered: boolean;
        steered?: boolean;
        queued: boolean;
        uncertain?: boolean;
        rejected?: boolean;
        error?: string;
        alreadyClaimed?: "delivering" | "delivered" | "queued";
      };
    }>
  >();
  private roleReconcileInFlight = false;
  private roleReconcilePending = false;
  private readonly preToolUseSince = new Map<string, number>();
  private readonly attachingSessions = new Set<string>();
  private assistantCodeEditGrant: AssistantCodeEditGrant | null = null;
  private pendingAssistantCodeEditRequest: AssistantCodeEditRequest | null = null;
  private readonly assistantCodeEditWaiters = new Map<
    string,
    (res: { approved: boolean; scope?: "once" | "session" }) => void
  >();
  private pendingAssistantBugReport: AssistantBugReportRequest | null = null;
  private readonly assistantBugReportWaiters = new Map<
    string,
    (res: { submitted: boolean; method?: "gh" | "browser" | "url-only"; url?: string; message: string }) => void
  >();
  private readonly pendingNotificationAuth = new Map<string, PendingNotificationAuthRequest>();
  private readonly notificationAuthWaiters = new Map<
    string,
    (decision: "allow" | "deny" | "cancel") => void
  >();
  private previousAssistantTranscriptPath: string | undefined;
  private readonly standingThreadCreation = new Map<string, Promise<string>>();
  /** Operator-local privacy-safe private Slack assignment summaries keyed by owning pluginId (never leaked to Board/remotes). */
  private readonly localPluginAssignments = new Map<string, LocalSlackAssignmentSummary[]>();
  /**
   * Daemon-local private prompt bodies for queued private Slack assignments keyed by
   * `${sessionId}\0${sourceMessageId}`. NEVER serialized into `session.queuedWakeups`,
   * `session.updated`, `state.json`, or `DaemonSnapshot`!
   */
  private readonly privateWakeupPrompts = new Map<string, string>();
  /**
   * Delivery claims keyed by `${sessionId}\0${boardMessageId}` so concurrent Board polling
   * (`dispatchBoardWakeupBatch`) and direct send receipt delivery (`deliverAgentChannelReply`)
   * never enqueue or deliver the same Board message to the same recipient twice (astra 944).
   */
  private readonly claimedBoardDeliveries = new Map<string, "delivering" | "delivered" | "queued">();
  private cachedProbes: HarnessProbeResult[] = [];
  private cachedBoardAuth?: BoardAuthStatus;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private harnessRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private harnessRefreshInFlight: Promise<HarnessProbeResult[]> | null = null;
  private readonly linkedSkillHarnessDirs = new Set<string>();
  private readonly inFlightFirstDraftNotices = new Set<string>();
  private started = false;
  private shuttingDown = false;
  private restoringQueues = false;
  /** Tracks in-flight human direct messages keyed by correlation `analyticsId` until their consuming turn completes. */
  private readonly pendingDirectMessageAnalytics = new Map<
    string,
    {
      id: string;
      sessionId: string;
      sentAt: number;
      teamId?: string;
      harness?: string;
    }
  >();
  /** Tracks correlation IDs for non-protocol interactive tmux human DMs settled on Stop hook. */
  private readonly pendingInteractiveDirectBySession = new Map<string, string[]>();
  /** Tracks human thread/team posts keyed by `threadId` until a visible agent reply lands in that thread. */
  private readonly pendingThreadReplyAnalytics = new Map<
    string,
    {
      sentAt: number;
      /** Board message `createdAt` timestamp (ms) of the human post when available, for accurate Board-clock latency & stale-reply rejection. */
      boardCreatedAtMs?: number;
      teamId?: string;
      threadId: string;
    }
  >();
  private ownsPidFile = false;
  private dirtyStartupState = false;

  constructor(options?: Hq2DaemonOptions) {
    this.hq2Home = getHq2Paths(options?.hq2Home).home;
    this.homeDirOverride = options?.homeDir;
    this.hostAlias = options?.hostAlias ?? "local";
    this.buildId = options?.buildId?.trim() || HQ2_BUILD_ID;
    this.distDirOverride = options?.distDir;
    this.pinnedBundles = { dir: join(this.hq2Home, "run", sanitizeBuildId(this.buildId)) };
    // Hook commands outlive this process in harness config files, so they name the installed launcher
    // (e.g. ~/.local/bin/hq2) rather than whichever checkout this daemon runs from (preview keeps its checkout).
    this.hq2Bin =
      options?.hq2Bin ??
      resolveDefaultHq2Bin({
        preferLauncher: !isPreviewHq2Home(this.hq2Home),
        homeDir: options?.homeDir ?? homedir(),
        disposableRoots: this.disposableRoots(),
      });
    if (options?.ide2Bin?.trim()) {
      const checked = validateIde2BinPath(options.ide2Bin);
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      this.launchIde2Bin = checked.absPath;
    }
    this.watchdogIntervalMs = options?.watchdogIntervalMs ?? 2_000;
    this.wakeupFlushDelayMs = options?.wakeupFlushDelayMs ?? WAKEUP_FLUSH_DELAY_MS;
    this.harnessRefreshIntervalMs = options?.harnessRefreshIntervalMs ?? 300_000;
    this.hasCustomProtocolSpawner = Boolean(options?.spawnProtocolProcess);
    this.checkPidIsHq2Daemon = options?.isPidHq2Daemon ?? isPidHq2Daemon;
    this.classifyExistingPid =
      options?.classifyPid ??
      (options?.isPidHq2Daemon
        ? (pid) => (options.isPidHq2Daemon!(pid) ? "hq2d" : "not_hq2d")
        : (pid) => classifyPidAsHq2Daemon(pid));
    this.inspectPidOverride = options?.inspectExistingPid;
    this.replaceExitTimeoutMs = options?.replaceExitTimeoutMs ?? 3_000;
    this.enableBoardPolling = options?.enableBoardPolling ?? true;
    this.enablePlugins = options?.enablePlugins ?? true;
    this.previewMode = isPreviewHq2Home(this.hq2Home);
    this.requirePreviewGreeting = process.env.HQ2_PREVIEW === "1";
    this.preferenceIde2Bin = this.previewMode
      ? undefined
      : readOperatorViewerIde2Bin({ hq2Home: this.hq2Home }).ide2Bin;
    // NEVER touch global harness hooks (~/.codex/hooks.json, ~/.gemini/config/hooks.json) or shared
    // ~/.agents/skills/hq2 when running in preview mode, non-default HQ2_HOME, or tests!
    this.installGlobalHooks =
      options?.installGlobalHooks ??
      defaultInstallsGlobalHooks({
        previewMode: this.previewMode,
        hq2Bin: this.hq2Bin,
        disposableRoots: this.disposableRoots(),
      });
    this.spawnRemoteTransport = options?.spawnRemoteTransport;
    this.execGh = options?.execGh;
    this.openBrowser = options?.openBrowser;
    this.mentionSuggestFetch = options?.mentionSuggestFetch;
    this.envOverride = options?.env;

    const previewSocket = process.env.HQ2_TMUX_SOCKET?.trim();
    const previewCliForTmux = this.previewMode
      ? `HQ2_HOME=${JSON.stringify(this.hq2Home)} HQ2_SOCKET=${JSON.stringify(this.socketPath)}${previewSocket ? ` HQ2_TMUX_SOCKET=${JSON.stringify(previewSocket)}` : ""} HQ2_PREVIEW=1 ${JSON.stringify(this.hq2Bin)}`
      : "hq2";
    this.tmux =
      options?.tmux ??
      new TmuxController({ hq2Home: this.hq2Home, hq2CliCommand: previewCliForTmux });
    this.registry = options?.registry ?? new HarnessRegistry();
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.boardRouter =
      options?.boardRouter ??
      new BoardRouter({
        boardConfig: this.config.board,
        chatterMaxWakeups: this.config.chatterLimit?.maxWakeups,
        chatterWindowMs: this.config.chatterLimit?.windowMs,
      });

    this.state = this.loadStateFromDisk();
    this.loadPrivateWakeupPromptsFromDisk();
    this.workspaceStore = new WorkspaceStore(this.hq2Home);
    this.artifactStore = new ArtifactStore(this.hq2Home);
    this.ide2Bridge = new Ide2BridgeManager();
    this.artifactServer = new ArtifactBrowserServer(this.artifactStore, {
      onAnnotate: async (params) => {
        try {
          const res = await this.annotateArtifact(params);
          if (!res.ok) {
            return { ok: false, error: `Ambiguous quote (${res.candidates.length} matches).` };
          }
          return { ok: true, annotation: res.annotation };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      onSendReviewBatch: (params) => this.sendArtifactReviewBatch(params),
      compareArtifactRevisions: (ref, fromRev, toRev) =>
        this.compareArtifactRevisionsWithFederation(ref, fromRev, toRev),
      getReviewMeta: (artifactRef, revisionNumber) =>
        this.getArtifactReviewMeta(artifactRef, revisionNumber),
      getFleetAgents: () => {
        const teamById = new Map(this.getMergedTeams().map((t) => [t.id, t.name]));
        return this.getMergedSessions()
          .filter((s) => s.status !== "stopped" && s.kind !== "assistant" && s.kind !== "work")
          .map((s) => ({
            id: s.id,
            name: s.name,
            host: s.host || "local",
            cwd: s.cwd,
            status: s.status,
            ...(s.teamId && teamById.get(s.teamId) ? { teamName: teamById.get(s.teamId) } : {}),
          }));
      },
      getThreadReplies: async (_artifactRef, threadId) => {
        if (!threadId) return [];
        try {
          const th = await this.readBoardThread(threadId, { tail: 80 });
          if (!th) return [];
          return th.replies.map((r) => ({
            id: r.id,
            author: r.by?.profile ?? r.by?.handle ?? r.by?.name ?? "human",
            text: r.text,
            createdAt: r.createdAt,
          }));
        } catch {
          return [];
        }
      },
      readArtifact: (ref) => this.readArtifactWithFederation(ref),
      readRemoteRawFile: async (host, ref, revNum, relPath) => {
        const proxy = this.remoteProxies.get(host);
        if (!proxy || proxy.state.status !== "connected") return null;
        try {
          return await proxy.call<{ contentBase64: string; mime: string } | null>(
            "artifact.readRaw",
            { ref, revision: revNum, relPath },
          );
        } catch {
          return null;
        }
      },
    });
    this.pageStore =
      options?.pageStore ??
      new PageAuthorityStore({
        dataDir: join(this.hq2Home, "pages"),
        log: (entry) => {
          this.log(
            "info",
            `page.${entry.event} outcome=${entry.outcome}${entry.pageId ? ` page=${entry.pageId}` : ""}${entry.actorId ? ` actor=${entry.actorId}` : ""}${entry.opId ? ` op=${entry.opId}` : ""}`,
          );
        },
      });
    this.pageAskBridge = new PageAskBridge({
      findSessionForRecipient: (recipientId, recipientHandle) =>
        this.findAskBridgeSession(recipientId, recipientHandle),
      getSessionById: (sessionId) => this.buildAskBridgeSessionInfo(sessionId),
      getAskDispatchContext: (pageId, askId) =>
        this.dispatchPageAuthority<AskDispatchContext | null>(
          "page.getAskDispatchContext",
          null,
          { pageId, askId },
          () => this.pageStore.getAskDispatchContext(pageId, askId),
        ),
      getTaskState: (pageId, taskId) =>
        this.dispatchPageAuthority<PageAskTask | null>(
          "page.getTaskState",
          null,
          { pageId, taskId },
          () => this.pageStore.getTaskState(pageId, taskId),
        ),
      claimTask: (pageId, taskId, attemptId, claimOwnerId) =>
        this.dispatchPageAuthority<PageAskTask>(
          "page.claimTask",
          null,
          { pageId, taskId, attemptId, ...(claimOwnerId ? { claimOwnerId } : {}) },
          () => this.pageStore.claimTask(pageId, taskId, attemptId, claimOwnerId),
        ),
      recordTaskDisconnected: (pageId, taskId) =>
        this.dispatchPageAuthority<PageAskTask>(
          "page.recordTaskDisconnected",
          null,
          { pageId, taskId },
          () => this.pageStore.recordTaskDisconnected(pageId, taskId),
        ),
      markTaskEndedWithoutAnswer: (pageId, taskId, attemptId, reason) =>
        this.dispatchPageAuthority<PageAskTask>(
          "page.markTaskEndedWithoutAnswer",
          null,
          { pageId, taskId, attemptId, ...(reason ? { reason } : {}) },
          () => this.pageStore.markTaskEndedWithoutAnswer(pageId, taskId, attemptId, reason),
        ),
      deliverPromptToSession: async (sessionId, prompt) => {
        const res = await this.sendInputToSession(sessionId, prompt, {
          source: { kind: "system", label: "page-ask" },
        });
        if (res.rejected || (!res.delivered && !res.queued && !res.steered)) {
          throw new Error(res.error || "Session rejected Page Ask delivery.");
        }
      },
      log: (level, msg) => this.log(level, msg),
    });
    this.unsubPageDispatchIntents = this.pageStore.onDispatchIntents((intents) => {
      void this.pageAskBridge.handleDispatchIntents(intents).catch(() => {});
    });
    this.unsubPageCommentDeliveries = this.pageStore.onCommentDeliveries(() => {
      void this.deliverPendingPageComments();
    });
    this.mcpServer = new Hq2McpServer({
      getLocalSession: (sessionId) => this.state.sessions.find((s) => s.id === sessionId),
      getSessionById: (sessionId) => this.getMergedSessions().find((s) => s.id === sessionId),
      isSessionTeleportFenced: (sessionId) => {
        const s = this.state.sessions.find((x) => x.id === sessionId);
        return !s || this.isSessionTeleportFenced(s);
      },
      getTeamById: (teamId) => this.getMergedTeams().find((t) => t.id === teamId),
      getPeersData: (callerSessionId) => this.buildPeersData(callerSessionId),
      boardReadThread: (threadId, opts) => this.readBoardThread(threadId, opts),
      boardListThreads: (channel) => this.listBoardThreads(channel),
      boardReplyAs: (session, { threadId, text }) => {
        const asProfile = this.resolveRequiredBoardProfile(undefined, session.id);
        return this.replyBoardThread(threadId, text, { asProfile });
      },
      boardPostAs: (session, { channel, text }) => {
        const asProfile = this.resolveRequiredBoardProfile(undefined, session.id);
        return this.postBoardMessage(channel, text, undefined, { asProfile });
      },
      agentSend: (session, { target, message, threadId }) =>
        this.agentSend({
          senderSessionId: session.id,
          target,
          message,
          ...(threadId ? { threadId } : {}),
        }),
      publishArtifact: async (session, params) => {
        const res = await this.publishArtifact({
          ...params,
          callerSessionId: session.id,
          author: session.boardProfile || session.name,
          conversationId: "",
          channel: "",
          cwd: session.cwd,
        });
        return {
          ref: res.artifact.ref,
          revisionRef: res.revision.ref,
          title: res.artifact.title,
          summary: res.revision.summary,
          threadId: res.artifact.threadId ?? null,
          url: res.url,
          deduplicated: res.deduplicated,
        };
      },
      replyToPrivateAssignment: (session, params) =>
        this.replyToPrivateAssignment({
          assignmentId: params.assignmentId,
          callerSessionId: session.id,
          text: params.text,
          deliveryId: params.deliveryId,
        }),
      pageRead: async (session, params) => {
        const actor = this.buildPageActorForSession(session);
        const target = await this.resolvePageRequestTarget({
          pageId: params.pageId,
          threadId: params.threadId,
          threadBinding: params.threadBinding,
          callerSessionId: session.id,
        });
        const resolvedParams: PageReadRequest = {
          ...params,
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
        };
        delete resolvedParams.threadId;
        return this.dispatchPageAuthority<PageReadResult>(
          "page.read",
          actor,
          resolvedParams as unknown as Record<string, unknown>,
          () => this.pageStore.pageRead(actor, resolvedParams),
        );
      },
      pageApply: async (session, params) => {
        const actor = this.buildPageActorForSession(session);
        const target = await this.resolvePageRequestTarget({
          pageId: params.pageId,
          threadId: params.threadId,
          threadBinding: params.threadBinding,
          callerSessionId: session.id,
        });
        const resolvedOps = resolveLocalImagePathsInPageApplyOps(params.ops, session.cwd || process.cwd());
        const resolvedParams: PageApplyRequest = {
          ...params,
          ops: resolvedOps,
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
        };
        delete resolvedParams.threadId;
        const receipt = await this.dispatchPageAuthority<PageApplyReceipt>(
          "page.apply",
          actor,
          resolvedParams as unknown as Record<string, unknown>,
          () => this.pageStore.pageApply(actor, resolvedParams),
        );
        if (receipt.dispatchIntents.length > 0) {
          void this.pageAskBridge.handleDispatchIntents(receipt.dispatchIntents).catch(() => {});
        }
        if (receipt.firstDraftNoticePending) {
          await this.deliverPendingFirstDraftNotices().catch(() => {});
        }
        return receipt;
      },
      pageRun: async (session, params) => {
        const actor = this.buildPageActorForSession(session);
        const target = await this.resolvePageRequestTarget({
          pageId: params.pageId,
          threadId: params.threadId,
          threadBinding: params.threadBinding,
          callerSessionId: session.id,
        });
        const resolvedParams: PageRunRequest = {
          ...params,
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
        };
        delete resolvedParams.threadId;
        const runRes = await this.dispatchPageAuthority<PageRunResult>(
          "page.run",
          actor,
          resolvedParams as unknown as Record<string, unknown>,
          () =>
            runPageCodeMode(
              this.pageStore,
              actor,
              resolvedParams,
              this.pinnedBundles.codemodeWorkerPath
                ? { workerPath: this.pinnedBundles.codemodeWorkerPath }
                : undefined,
            ),
        );
        if (runRes.applyReceipt?.dispatchIntents?.length) {
          void this.pageAskBridge
            .handleDispatchIntents(runRes.applyReceipt.dispatchIntents)
            .catch(() => {});
        }
        if (runRes.applyReceipt?.firstDraftNoticePending) {
          await this.deliverPendingFirstDraftNotices().catch(() => {});
        }
        return runRes;
      },
      log: (level, msg) => this.log(level, msg),
    });
    this.quotaManager = new QuotaManager({
      config: this.config.quota,
      onResetReady: (host, harness, prevState) => {
        void this.handleQuotaResetReady(host, harness, prevState);
      },
      onStateChanged: () => {
        this.persistQuotaState();
      },
    });
    this.quotaManager.loadState(this.state.harnessQuotas, this.state.deferredQuotaContext);
    this.state.harnessQuotas = this.quotaManager.exportState().harnessQuotas;
    this.notificationService = new NotificationService({
      config: this.config.notifications,
      fetchImpl: options?.notifyFetch,
      macosNotifyImpl: options?.macosNotify,
    });
    if (this.state.boardCursor) {
      this.boardRouter.setCursor(this.state.boardCursor);
    }
    if (this.state.boardLastMessageAt) {
      this.boardRouter.setLastMessageAt(this.state.boardLastMessageAt);
    }
    if (this.state.boardSeenMessageIds?.length) {
      this.boardRouter.seedSeenMessageIds(this.state.boardSeenMessageIds);
    }
    // Backfill unique taggable boardProfile for any existing standalone sessions
    let backfilledProfiles = false;
    for (const s of this.state.sessions) {
      if (!s.boardProfile) {
        const team = s.teamId ? this.state.teams.find((t) => t.id === s.teamId) : undefined;
        s.boardProfile = team
          ? `${sanitizeSlug(team.name)}-${sanitizeSlug(s.name)}`
          : this.allocateStandaloneBoardProfile(s.name, s.title, s.id);
        backfilledProfiles = true;
      }
    }
    if (backfilledProfiles) {
      this.saveState();
    }

    this.pluginHost = new PluginHost(
      this.registry,
      {
        listSessions: () => this.getMergedSessions(),
        listTeams: () => this.getMergedTeams(),
        wakeSession: async (sessionId, message, options) => {
          const assignmentId = options?.assignmentId?.trim() || undefined;
          const threadId =
            options?.threadId?.trim() ||
            (assignmentId ? `slack-private:${assignmentId}` : "plugin");
          const channel =
            options?.channel?.trim() ||
            (assignmentId ? "slack-private" : "plugin");
          const isPrivate = Boolean(assignmentId || this.isPrivateAssignmentThreadId(threadId));
          const sourceMessageId =
            options?.sourceMessageId?.trim() ||
            (isPrivate
              ? `${threadId}:${createHash("sha256").update(message).digest("hex").slice(0, 16)}`
              : undefined);

          const res = await this.sendWakeupToSession(
            sessionId,
            {
              id: randomUUID(),
              threadId,
              channel,
              reason: "plugin",
              // NEVER store private prompt text inside WakeupEvent (which is persisted & broadcast in session.updated/DaemonSnapshot!)
              summary: isPrivate
                ? `[Private Slack assignment ${assignmentId ?? threadId}]`
                : message,
              ...(sourceMessageId ? { messageId: sourceMessageId } : {}),
              ...(options?.isHuman ? { isHuman: true } : {}),
              ...(assignmentId ? { assignmentId, noBoardCoalesce: true } : {}),
              receivedAt: new Date().toISOString(),
            },
            message,
          );
          const accepted = Boolean(
            res.delivered || res.queued || res.steered || res.alreadyClaimed,
          );
          if (!accepted) {
            throw new Error(
              res.error ||
                `Daemon could not accept wakeup for session "${sessionId}" (session unavailable or stopped).`,
            );
          }
        },
        publishLocalAssignments: (pluginId, assignments) => {
          if (assignments.length === 0) {
            this.localPluginAssignments.delete(pluginId);
          } else {
            this.localPluginAssignments.set(pluginId, assignments);
          }
          this.broadcastSnapshot();
        },
        sendKeys: async (sessionId, keys, opts) => {
          await this.sendInputToSession(sessionId, keys, opts);
        },
        spawnTeam: async (params) => (await this.createTeam(params)).team,
        postBoard: async (channel, text, labels) => {
          await this.boardRouter.postMessage({ channel, text, asProfile: "hq2", labels });
        },
        boardListThreads: (channel, opts) => this.listBoardThreadsForPlugin(channel, opts),
        boardReadThread: (threadId, opts) => this.readBoardThread(threadId, opts),
        boardPost: (params) =>
          this.postBoardMessage(params.channel, params.text, params.labels, {
            asProfile: params.asProfile,
            idempotencyKey: params.idempotencyKey,
          }),
        boardReply: (params) =>
          this.replyBoardThread(params.threadId, params.text, {
            asProfile: params.asProfile,
            labels: params.labels,
            idempotencyKey: params.idempotencyKey,
          }),
        respondApprovalOnce: (params) => this.respondApprovalOnceFromPlugin(params),
        getPluginApprovalConfig: () => this.getPluginApprovalConfig(),
        listPendingInteractions: () => this.listPendingInteractions(),
        onPluginsChanged: () => {
          if (this.installGlobalHooks) {
            try {
              ensureHq2AgentSkills({ hq2Home: this.hq2Home, homeDir: this.homeDirOverride });
            } catch {
              // ignore
            }
          }
          void this.refreshProbes().then(() => this.broadcastSnapshot());
        },
      },
      { hq2Home: this.hq2Home },
    );

    this.protocolManager = new ProtocolSessionManager(
      {
        buildCommand: async (session, prompt) => {
          const adapter = this.registry.get(session.harness);
          if (!adapter.buildProtocolCommand) {
            throw new Error(`Harness "${session.harness}" does not support protocol mode.`);
          }
          const assembled = await this.assembleSessionSystemPrompt(session);
          const effectivePersistentRules = assembled.persistentRules;
          const codexTeamRule =
            session.harness === "codex" && session.teamId && session.kind !== "work"
              ? assembled.codexTeamRuleIncluded
                ? ""
                : assembled.codexTeamRule
              : undefined;
          let acpMcp:
            | {
                mcpServers: Array<Record<string, unknown>>;
                hq2McpServerName: string;
                autoApproveMcpTools: readonly string[];
                shouldAutoApproveMcpTool: (req: {
                  serverName: string;
                  toolName: string;
                  arguments?: unknown;
                }) => boolean;
                onDriverRetired: () => void;
                isHq2AutoApproveEnabled: () => boolean;
              }
            | undefined;
          let hq2Mcp:
            | {
                serverName: string;
                url: string;
                token: string;
                autoApprove?: boolean;
                onDriverRetired?: () => void;
              }
            | undefined;
          let issuedMcpGrantGeneration: number | undefined;
          // Persistent agy/grok (ACP) and claude/codex (native HTTP MCP) get hq2's loopback MCP server (never work helpers).
          if (this.sessionGetsHq2McpTools(session)) {
            await this.mcpServer.ensureStarted();
            const grant = this.mcpServer.issueTokenForSession(session.id);
            issuedMcpGrantGeneration = grant.generation;
            const onDriverRetired = () => {
              this.mcpServer.revokeTokenForSession(session.id, grant.generation);
            };
            if (session.harness === "claude" || session.harness === "codex") {
              hq2Mcp = {
                serverName: grant.serverName,
                url: grant.url,
                token: grant.token,
                autoApprove:
                  !this.isSessionTeleportFenced(session) &&
                  this.isAgyAutoApproveHq2ToolsEnabled(session),
                onDriverRetired,
              };
            } else {
              const isHq2AutoApproveEnabled = (): boolean => {
                const liveSession = this.state.sessions.find((s) => s.id === session.id);
                if (!liveSession || liveSession.kind === "work") return false;
                if (this.isSessionTeleportFenced(liveSession)) return false;
                // Grok in plan mode asks for everything, as with its shell allowlist.
                if (liveSession.harness === "grok" && liveSession.settings.permissions === "plan") {
                  return false;
                }
                return this.isAgyAutoApproveHq2ToolsEnabled(liveSession);
              };
              acpMcp = {
                isHq2AutoApproveEnabled,
                mcpServers: [buildAcpHttpMcpServerEntry(grant)],
                hq2McpServerName: grant.serverName,
                autoApproveMcpTools: HQ2_MCP_COORDINATION_TOOLS,
                shouldAutoApproveMcpTool: ({ serverName, toolName, arguments: rawArgs }) => {
                  if (serverName !== grant.serverName) return false;
                  if (!(HQ2_MCP_COORDINATION_TOOLS as readonly string[]).includes(toolName)) {
                    return false;
                  }
                  // File-backed artifact_publish reads caller-selected files on the daemon;
                  // route file-backed publishing to Activity while keeping inline publishing automatic.
                  if (toolName === "artifact_publish") {
                    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
                      return false;
                    }
                    const argRec = rawArgs as Record<string, unknown>;
                    if (argRec.files !== undefined) {
                      if (!Array.isArray(argRec.files) || argRec.files.length > 0) {
                        return false;
                      }
                    }
                  }
                  if (!isHq2AutoApproveEnabled()) return false;
                  return this.mcpServer.hasVerifiedSessionHandshake(session.id, {
                    expectedGeneration: grant.generation,
                    expectedServerName: grant.serverName,
                  });
                },
                onDriverRetired,
              };
            }
          }
          let built: BuiltProtocolCommand;
          try {
            if (!this.hasCustomProtocolSpawner) {
              const missingMsg = this.getMissingHarnessBinaryError(session.harness);
              if (missingMsg) {
                const err = new Error(missingMsg) as Error & { code?: string };
                err.code = "HQ2_MISSING_HARNESS_BINARY";
                throw err;
              }
            }
            built = adapter.buildProtocolCommand({
              session,
              prompt,
              persistentRules: effectivePersistentRules,
              teamBoardRule: codexTeamRule,
              socketPath: this.socketPath,
              hq2Bin: this.hq2Bin,
              ...(acpMcp ? { acpMcp } : {}),
              ...(hq2Mcp ? { hq2Mcp } : {}),
            });
            await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
          } catch (err) {
            if (issuedMcpGrantGeneration !== undefined) {
              this.mcpServer.revokeTokenForSession(session.id, issuedMcpGrantGeneration);
            }
            throw err;
          }
          const boardTarget = this.boardRouter.getResolvedTarget();
          const env: Record<string, string> = {
            ...(session.kind === "work" ? {} : boardTarget.env),
            ...(session.kind === "work"
              ? {
                  HQ2_SESSION_KIND: "work",
                  HQ2_WORK_ID: session.work?.workId ?? session.id,
                }
              : session.boardProfile
                ? {
                    BOARD_PROFILE: session.boardProfile,
                    HQ2_BOARD_PROFILE: session.boardProfile,
                  }
                : {}),
            ...built.env,
          };
          return { built, env };
        },
        onSessionIdDiscovered: (sessionId, harnessSessionId) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s || s.harnessSessionId === harnessSessionId) return;
          s.harnessSessionId = harnessSessionId;
          this.refreshSessionMetadataFromDisk(s);
          this.saveState();
          this.broadcast({ type: "session.updated", session: s });
        },
        onModelDiscovered: (sessionId, model) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s || !model) return;
          const agyEffectiveEffort =
            s.harness === "agy" ? extractAgyEffortFromModel(model) : undefined;
          const effortChanged =
            Boolean(agyEffectiveEffort) && s.settings.effort !== agyEffectiveEffort;
          if (s.model === model && !effortChanged) return;
          const prevModel = s.model;
          s.model = model;
          // If the session was originally pinned to an older model in settings and switched mid-session,
          // keep settings.model in sync so a driver restart/reload doesn't revert the user's switch.
          if (prevModel && s.settings.model && s.settings.model === prevModel) {
            s.settings.model = model;
          }
          if (agyEffectiveEffort) {
            s.settings = { ...s.settings, effort: agyEffectiveEffort };
          }
          const quotaChanged = this.reconcileSessionQuotaAfterModelChange(s);
          this.saveState();
          this.broadcast({ type: "session.updated", session: s });
          if (quotaChanged) {
            this.broadcastSnapshot();
          }
        },
        onSessionPersisted: (sessionId) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s || s.harnessSessionPersisted) return;
          s.harnessSessionPersisted = true;
          this.saveState();
        },
        onStatusChange: (sessionId, status, detail) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s) return;
          if (this.shuttingDown) {
            // Batch H N1b: graceful shutdown stops child runners (`stopSession({ forAttach: true })`).
            // Whatever status that reports, never let it wipe `activeAcceptedTurn` (or rewrite the
            // session's status) on disk: a graceful SIGTERM (`hq2 restart --force-restart`), an
            // abrupt `kill -9` and a power loss must all land in the same durable state, which boot
            // reconciliation then settles exactly once.
            return;
          }
          const now = new Date().toISOString();
          s.status = status;
          s.statusDetail = detail;
          if (status !== "working" && status !== "waiting_for_input") {
            s.activeBoardThreadId = undefined;
            s.activeBoardThreadIds = undefined;
            s.activeBoardChannel = undefined;
          }
          let createdInterruptedTurn = false;
          if (status === "crashed") {
            createdInterruptedTurn = Boolean(this.recordInterruptedTurnIfNeeded(s));
          } else if (status === "completed" || status === "stopped") {
            const completedOperatorFollowUp =
              s.activeAcceptedTurn?.kind === "direct" && !s.activeAcceptedTurn.restoredFromBoot;
            s.activeAcceptedTurn = undefined;
            // An operator follow-up turn finishing on this session settles any earlier interrupted
            // direct turn (Board/peer turns and pre-restart queued turns auto-drained on boot never do; A105@3 #1).
            if (
              status === "completed" &&
              completedOperatorFollowUp &&
              this.resolveDirectInterruptedTurnsForSession(s.id).length > 0
            ) {
              createdInterruptedTurn = true; // snapshot refresh drops the resolved Activity item
            }
          }
          s.lastActivityAt = now;
          if (status === "working" || status === "waiting_for_input" || status === "completed") {
            s.lastMessageAt = now;
          }
          if (
            s.kind === "assistant" &&
            status === "completed" &&
            this.assistantCodeEditGrant?.scope === "once"
          ) {
            this.assistantCodeEditGrant = null;
          }
          this.saveState();
          this.updateWaitingBanner();
          this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(s) });
          if (s.kind === "assistant" || s.kind === "work" || createdInterruptedTurn) {
            this.broadcastSnapshot();
          }
          if (
            s.kind !== "assistant" &&
            s.kind !== "work" &&
            (status === "crashed" || status === "error" || status === "completed")
          ) {
            void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
          }
          if (status === "crashed" || status === "error") {
            void this.pageAskBridge
              .onSessionUnavailable(
                sessionId,
                status === "error"
                  ? detail || `Agent session "${s.name}" failed to start.`
                  : `Agent session "${s.name}" crashed.`,
              )
              .catch(() => {});
          } else if (status === "completed" && s.runtimeMode !== "protocol") {
            // For protocol sessions, let `onTurnCompleted` settle `onSessionTurnEnded` + flush
            // inside the same serialized step so `onStatusChange` never races turn settlement.
            void this.pageAskBridge.flushQueuedForSession(sessionId).catch(() => {});
          }
        },
        onQueueChanged: (sessionId, queuedCount) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s) return;
          s.queuedMessagesCount = queuedCount;
          this.persistProtocolQueue(sessionId);
          this.broadcast({ type: "session.updated", session: s });
        },
        formatQueuedDirectPrompt: (sessionId, item) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s || s.kind === "work" || s.kind === "assistant" || item.restoredFromBoot) {
            return item.text;
          }
          return this.formatDirectInterruptedFollowUpPrompt(s.id, item.text);
        },
        onBeforeQueuedDirectPromptWrite: (sessionId, item) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s || s.kind === "work" || s.kind === "assistant") return;
          const summary = (item.directTurn?.summary ?? item.text).trim().slice(0, 500);
          if (!summary) return;
          const sourceMessageId = item.directTurn?.sourceMessageId ?? `direct:${randomUUID()}`;
          if (!item.directTurn) {
            item.directTurn = { sourceMessageId, summary };
          }
          if (!s.activeAcceptedTurn) {
            s.activeAcceptedTurn = {
              kind: "direct",
              conversationId: `direct:${s.id}`,
              channel: "",
              threadId: "",
              sourceMessageId,
              summary,
              baseSummary: summary,
              startedAt: new Date().toISOString(),
              ...(item.restoredFromBoot ? { restoredFromBoot: true } : {}),
            };
          }
          // A105@3 #1: a queue item persisted before a daemon restart (`restoredFromBoot`)
          // auto-draining on boot is NOT an operator follow-up and MUST NOT resolve an earlier
          // interrupted direct turn on this session.
          const resolvedIds = item.restoredFromBoot
            ? []
            : this.resolveDirectInterruptedTurnsForSession(s.id);
          if (resolvedIds.length > 0) {
            this.queuedDirectResolvedIds.set(sourceMessageId, resolvedIds);
          }
          this.saveState();
          if (resolvedIds.length > 0) this.broadcastSnapshot();
        },
        onQueuedDirectPromptSettled: (sessionId, item, outcome) => {
          const sourceMessageId = item.directTurn?.sourceMessageId;
          const resolvedIds = sourceMessageId
            ? this.queuedDirectResolvedIds.get(sourceMessageId)
            : undefined;
          if (sourceMessageId) this.queuedDirectResolvedIds.delete(sourceMessageId);
          if (outcome !== "pre_prompt_failed") return;
          if (!sourceMessageId) return;
          const s = this.state.sessions.find((x) => x.id === sessionId);
          let changed = false;
          if (s && s.activeAcceptedTurn?.sourceMessageId === sourceMessageId) {
            s.activeAcceptedTurn = undefined;
            changed = true;
          }
          const restored = resolvedIds?.length
            ? this.restoreResolvedInterruptedTurns(resolvedIds)
            : false;
          if (changed || restored) {
            this.saveState();
            if (restored) this.broadcastSnapshot();
          }
        },
        onTurnCompleted: (sessionId, info) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s) return;
          s.lastMessageAt = new Date().toISOString();
          if (this.refreshSessionMetadataFromDisk(s)) {
            this.saveState();
            this.broadcast({ type: "session.updated", session: s });
          }
          this.handlePostResetProbeTurnCompleted(s);
          if (info?.succeeded && info?.hadApiActivity) {
            void this.handleHealthyTurnQuotaRecovery(s);
          }
          if (s.kind === "work" && s.work) {
            void this.handleWorkTurnCompleted(s, info);
            return;
          }
          this.settleDirectMessageAnalytics(
            info?.completedAnalyticsIds,
            Boolean(info?.hadAssistantReply),
          );
          void this.pageAskBridge.onSessionTurnEnded(sessionId).catch(() => {});
          // Protocol-mode sessions get their held wakeups from the runner's drain step
          // (`takePendingThreadNotes`), merged with any queued agent messages.
          if (
            s.runtimeMode !== "protocol" &&
            s.queuedWakeups.length > 0 &&
            s.attachedClients === 0 &&
            !this.isSessionQuotaPaused(sessionId)
          ) {
            this.scheduleWakeupFlush(sessionId);
          }
        },
        takePendingThreadNotes: (sessionId) => this.takePendingThreadNotes(sessionId),
        onPrivateTurnCompleted: (sessionId) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (
            s &&
            s.desiredState === "running" &&
            s.queuedWakeups.length > 0 &&
            !this.flushTimers.has(s.id)
          ) {
            this.scheduleWakeupFlush(s.id);
          }
        },
        isQuotaPaused: (sessionId) => this.isSessionQuotaPaused(sessionId),
        onQuotaSignal: (sessionId, signal, ctx) => {
          void this.handleSessionQuotaSignal(sessionId, signal, ctx);
        },
        onAutoApproveChanged: (sessionId, enabled) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          if (!s) return;
          s.autoApprovePermissions = enabled ? true : undefined;
          this.saveState();
          this.broadcast({ type: "session.updated", session: s });
        },
        onInteractionAppeared: (sessionId, interaction) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          const team = s?.teamId
            ? this.state.teams.find((t) => t.id === s.teamId)
            : undefined;
          const scope = classifySingleActionApproval(interaction);
          this.trackAnalytics({
            type: "request.lifecycle",
            stage: "appeared",
            requestKind: interaction.kind,
            sessionId,
            teamId: s?.teamId,
            harness: s?.harness,
          });
          this.broadcast({
            type: "interaction.requested",
            sessionId,
            agentName: s?.name ?? sessionId,
            ...(s?.teamId ? { teamId: s.teamId } : {}),
            ...(team?.name ? { teamName: team.name } : {}),
            host: s?.host ?? this.hostAlias,
            interaction,
            singleActionEligible: scope.eligible,
            ...(scope.scopeNote ? { scopeNote: scope.scopeNote } : {}),
          });
        },
        onInteractionAnswered: (sessionId, interaction, outcome) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          const reqMs = Date.parse(interaction.requestedAt);
          const key = `${sessionId}:${interaction.id}`;
          const source = this.pendingInteractionAnswerSources.get(key);
          this.pendingInteractionAnswerSources.delete(key);
          this.recordInteractionOutcome(sessionId, interaction.id, "answered");
          this.trackAnalytics({
            type: "request.lifecycle",
            stage: "answered",
            requestKind: interaction.kind,
            outcome,
            waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
            sessionId,
            teamId: s?.teamId,
            harness: s?.harness,
          });
          this.broadcast({
            type: "interaction.resolved",
            sessionId,
            interactionId: interaction.id,
            outcome,
            ...(source ? { source } : {}),
            host: s?.host ?? this.hostAlias,
          });
        },
        onInteractionWithdrawn: (sessionId, interaction) => {
          const s = this.state.sessions.find((x) => x.id === sessionId);
          const key = `${sessionId}:${interaction.id}`;
          this.pendingInteractionAnswerSources.delete(key);
          this.recordInteractionOutcome(sessionId, interaction.id, "withdrawn");
          this.trackAnalytics({
            type: "request.lifecycle",
            stage: "withdrawn",
            requestKind: interaction.kind,
            sessionId,
            teamId: s?.teamId,
            harness: s?.harness,
          });
          this.broadcast({
            type: "interaction.withdrawn",
            sessionId,
            interactionId: interaction.id,
            host: s?.host ?? this.hostAlias,
          });
        },
        shouldAutoApprovePermission: (sessionId, interaction, toolInput) => {
          const liveSession = this.state.sessions.find((s) => s.id === sessionId);
          if (!liveSession || liveSession.kind === "work") return false;
          if (this.isSessionTeleportFenced(liveSession)) return false;
          if (liveSession.settings.permissions === "plan") return false;
          if (!this.isAgyAutoApproveHq2ToolsEnabled(liveSession)) return false;
          const toolName = interaction.toolName?.trim();
          if (!toolName) return false;
          const m = /^mcp__([^_]+(?:_[^_]+)*)__([a-z0-9_]+)$/i.exec(toolName);
          if (!m) return false;
          const [, serverName, mcpTool] = m;
          if (!serverName || !mcpTool) return false;
          if (!(HQ2_MCP_COORDINATION_TOOLS as readonly string[]).includes(mcpTool)) return false;
          if (mcpTool === "artifact_publish") {
            if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
              return false;
            }
            if (toolInput.files !== undefined) {
              if (!Array.isArray(toolInput.files) || toolInput.files.length > 0) {
                return false;
              }
            }
          }
          return this.mcpServer.hasVerifiedSessionHandshake(sessionId, {
            expectedServerName: serverName,
          });
        },
        onLog: (level, message) => this.log(level, message),
      },
      {
        hq2Home: this.hq2Home,
        homeDir: options?.homeDir,
        spawnProcess: options?.spawnProtocolProcess,
      },
    );

    this.teleportCoordinator = new TeleportCoordinator({
      hq2Home: this.hq2Home,
      hostAlias: this.hostAlias,
      getHomeDir: () => this.homeDirOverride ?? getEffectiveHomeDir(),
      getState: () => this.state,
      saveState: () => this.saveState(),
      broadcast: (event) => this.broadcast(event),
      broadcastSnapshot: () => this.broadcastSnapshot(),
      log: (level, msg) => this.log(level, msg),
      enrichSession: (session) => this.enrichSessionWithPending(session),
      findSession: (idOrName) => this.findSession(idOrName),
      getMergedSessions: () => this.getMergedSessions(),
      getMergedTeams: () => this.getMergedTeams(),
      getHostConfig: (alias) => this.state.hosts.find((h) => h.alias === alias),
      getRemoteProxy: (alias) => this.remoteProxies.get(alias),
      getRemoteSnapshot: (alias) => this.remoteSnapshots.get(alias),
      refreshRemoteSnapshot: (alias) => this.refreshRemoteSnapshot(alias),
      getCachedProbes: () => this.cachedProbes,
      refreshProbes: async () => {
        await this.refreshProbes();
        return this.cachedProbes;
      },
      getHarnessAdapter: (harness) =>
        this.registry.has(harness) ? this.registry.get(harness) : undefined,
      supportsProtocol: (harness) => this.supportsProtocol(harness),
      protocolManager: this.protocolManager,
      tmux: this.tmux,
      interruptSession: (sessionId) => this.interruptSession(sessionId),
      scheduleWakeupFlush: (sessionId) => this.scheduleWakeupFlush(sessionId),
      clearFlushTimer: (sessionId) => {
        const t = this.flushTimers.get(sessionId);
        if (t) {
          clearTimeout(t);
          this.flushTimers.delete(sessionId);
        }
      },
      syncClaudeControlModel: (session) => this.syncClaudeControlModel(session),
      hasPendingNotificationAuth: (sessionId) => this.hasPendingNotificationAuthForSession(sessionId),
      revokeMcpToken: (sessionId) => this.mcpServer.revokeTokenForSession(sessionId),
    });
  }

  /**
   * Whether a protocol launch of `session` gets hq2's loopback MCP server: a persistent (non-helper)
   * Antigravity, Claude, Codex, or persistent-ACP Grok session (never work helpers or Grok `print`).
   */
  private sessionGetsHq2McpTools(session: AgentSession): boolean {
    if (session.kind === "work") return false;
    if (session.harness === "agy" || session.harness === "claude" || session.harness === "codex") {
      return true;
    }
    return session.harness === "grok" && grokUsesPersistentAcp();
  }

  /** Maps a local hq2 AgentSession deterministically into a Living Pages PageActor (shared by MCP & CLI). */
  buildPageActorForSession(session: AgentSession): PageActor {
    const actorId = session.boardProfile || session.id;
    return {
      actorId,
      kind: "agent",
      handle: session.boardProfile || session.name,
      displayName: session.title || session.name,
      harness: session.harness,
      sessionId: session.id,
      sessionKind: session.kind ?? "persistent",
      ...(session.teamId ? { teamId: session.teamId } : {}),
      audienceScope: "team",
    };
  }

  /** Derives the authenticated PageActor for daemon RPC calls (from callerSessionId or human operator). */
  private resolvePageActorFromRpc(params: Record<string, unknown>): PageActor {
    const callerSessionId =
      typeof params.callerSessionId === "string" && params.callerSessionId.trim()
        ? params.callerSessionId.trim()
        : undefined;
    if (callerSessionId) {
      const session = this.state.sessions.find((s) => s.id === callerSessionId);
      if (!session) {
        throw new Error(`Unknown caller session "${callerSessionId}".`);
      }
      if (session.kind === "work") {
        throw new Error("Ephemeral work sessions are not permitted to access Living Pages.");
      }
      if (this.isSessionTeleportFenced(session)) {
        throw new Error("Session is fenced and cannot access Living Pages.");
      }
      return this.buildPageActorForSession(session);
    }
    // Human operator CLI call
    const opHandle =
      typeof params.operatorHandle === "string" && params.operatorHandle.trim()
        ? params.operatorHandle.trim()
        : "operator";
    const opId =
      typeof params.operatorId === "string" && params.operatorId.trim()
        ? params.operatorId.trim()
        : `human:${opHandle}`;
    return {
      actorId: opId,
      kind: "human",
      handle: opHandle,
    };
  }

  private buildAskBridgeSessionInfo(sessionId: string): AskBridgeSessionInfo | null {
    const found = this.findSession(sessionId);
    if (!found) return null;
    const s = found.session;
    const disconnectedHosts = this.getDisconnectedHostAliases();
    const isRemote = Boolean(found.remoteHost);
    return {
      id: s.id,
      name: s.name,
      boardProfile: s.boardProfile,
      kind: s.kind,
      status: s.status,
      desiredState: s.desiredState,
      runtimeMode: s.runtimeMode,
      attachedClients: s.attachedClients,
      host: found.remoteHost ?? s.host,
      quotaPaused: !isRemote && this.isSessionQuotaPaused(s.id),
      busy: !isRemote && this.protocolManager.isBusy(s.id),
      hasPendingPermission: !isRemote && this.protocolManager.hasPendingPermission(s.id),
      remoteDisconnected: Boolean(found.remoteHost && disconnectedHosts.has(found.remoteHost)),
    };
  }

  private findAskBridgeSession(
    recipientId: string,
    recipientHandle: string,
  ): AskBridgeSessionInfo | null {
    const strippedId = recipientId.startsWith("agent:") ? recipientId.slice("agent:".length) : recipientId;
    const allSessions = this.getMergedSessions();
    const match = allSessions.find(
      (s) =>
        s.id === strippedId ||
        s.id === recipientId ||
        s.name === recipientHandle ||
        s.boardProfile === recipientHandle ||
        `agent:${s.id}` === recipientId,
    );
    if (!match) return null;
    return this.buildAskBridgeSessionInfo(match.id);
  }

  /**
   * Starts an embedded loopback PageAuthorityServer on demand when no external server holds
   * `authority.lock.json`, so TUI "Open in viewer" works seamlessly out of the box.
   */
  private async ensureEmbeddedPageServer(): Promise<PageAuthorityServer> {
    if (this.embeddedPageServer && this.embeddedPageServer.getBaseUrl()) {
      return this.embeddedPageServer;
    }
    const srv = new PageAuthorityServer({
      store: this.pageStore,
      host: "127.0.0.1",
      port: 0,
      ...(this.pinnedBundles.webAssetsDir ? { webAssetsDir: this.pinnedBundles.webAssetsDir } : {}),
      ...(this.pinnedBundles.codemodeWorkerPath
        ? { codeModeOptions: { workerPath: this.pinnedBundles.codemodeWorkerPath } }
        : {}),
      onDispatchIntents: (intents) => {
        void this.pageAskBridge.handleDispatchIntents(intents).catch(() => {});
      },
      log: (entry) => {
        this.log("info", `page.server.${entry.event} outcome=${entry.outcome}`);
      },
    });
    await srv.start();
    this.embeddedPageServer = srv;
    return srv;
  }

  private clearExternalPageEventsRetryTimer(): void {
    if (this.externalPageEventsRetryTimer) {
      clearTimeout(this.externalPageEventsRetryTimer);
      this.externalPageEventsRetryTimer = null;
    }
  }

  private scheduleExternalPageEventReconnect(): void {
    if (this.shuttingDown || this.externalPageEventsRetryTimer) return;
    const delayMs = this.externalPageEventsRetryDelayMs;
    this.externalPageEventsRetryDelayMs = Math.min(2_000, this.externalPageEventsRetryDelayMs * 2);
    this.externalPageEventsRetryTimer = setTimeout(() => {
      this.externalPageEventsRetryTimer = null;
      if (this.shuttingDown) return;
      void this.connectExternalPageEventStream().catch(() => {});
    }, delayMs);
    this.externalPageEventsRetryTimer.unref?.();
  }

  /**
   * Subscribes to Ask dispatch and comment outbox events from an external `PageAuthorityServer`
   * if one is running on `this.pageStore.dataDir`. Idempotent for the active lock key, cleans up
   * when the external lock disappears or belongs to our own embedded server, and schedules a
   * bounded reconnect on transient drops.
   */
  async connectExternalPageEventStream(): Promise<boolean> {
    if (this.shuttingDown) return false;
    const lock = readLiveAuthorityLock(this.pageStore.dataDir);
    if (!lock || (this.embeddedPageServer && lock.pid === process.pid)) {
      this.clearExternalPageEventsRetryTimer();
      this.externalPageEventsAbort?.abort();
      this.externalPageEventsAbort = null;
      this.externalPageEventsKey = null;
      this.externalPageEventsRetryDelayMs = 500;
      return false;
    }
    const lockKey = `${lock.pid}:${lock.url}:${lock.serviceToken}`;
    if (
      this.externalPageEventsKey === lockKey &&
      this.externalPageEventsAbort &&
      !this.externalPageEventsAbort.signal.aborted
    ) {
      return true;
    }
    this.clearExternalPageEventsRetryTimer();
    this.externalPageEventsAbort?.abort();
    const ac = new AbortController();
    this.externalPageEventsAbort = ac;
    this.externalPageEventsKey = lockKey;
    void (async () => {
      let reader: { cancel(): Promise<unknown> } | null = null;
      try {
        const resp = await fetch(`${lock.url.replace(/\/$/, "")}/api/service/events`, {
          headers: { Authorization: `Bearer ${lock.serviceToken}` },
          signal: ac.signal,
        });
        if (!resp.ok || !resp.body) return;
        this.externalPageEventsRetryDelayMs = 500;
        const streamReader = resp.body.getReader();
        reader = streamReader;
        const decoder = new TextDecoder();
        let buf = "";
        while (!ac.signal.aborted) {
          const { done, value } = await streamReader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (frame.split("\n").some((line) => line.trim() === "event: board_comments_pending")) {
              void this.deliverPendingPageComments();
              continue;
            }
            const dataLine = frame
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice("data:".length)
              .trim();
            if (!dataLine) continue;
            try {
              const parsed = JSON.parse(dataLine) as { intents?: PostCommitDispatchIntent[] };
              if (Array.isArray(parsed.intents) && parsed.intents.length > 0) {
                void this.pageAskBridge.handleDispatchIntents(parsed.intents).catch(() => {});
              }
            } catch {
              // ignore malformed SSE data
            }
          }
        }
      } catch {
        // stream closed or aborted
      } finally {
        if (reader) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
        if (this.externalPageEventsAbort === ac) {
          this.externalPageEventsAbort = null;
          if (this.externalPageEventsKey === lockKey) {
            this.externalPageEventsKey = null;
          }
          if (!this.shuttingDown && !ac.signal.aborted) {
            const liveLock = readLiveAuthorityLock(this.pageStore.dataDir);
            if (liveLock && !(this.embeddedPageServer && liveLock.pid === process.pid)) {
              this.scheduleExternalPageEventReconnect();
            }
          }
        }
      }
    })();
    return true;
  }

  /**
   * Single-writer Page Authority dispatcher: when a live `PageAuthorityServer` holds
   * `authority.lock.json` on `this.pageStore.dataDir`, routes daemon/MCP/CLI calls through
   * that server's authenticated `/api/service/rpc` endpoint so daemon and room ALWAYS share
   * one writer and the exact same acknowledged head.
   */
  private async dispatchPageAuthority<T>(
    method: string,
    actor: PageActor | null,
    params: Record<string, unknown>,
    localFn: () => T | Promise<T>,
  ): Promise<T> {
    const forwarded = await forwardToLiveAuthority<T>(this.pageStore.dataDir, method, actor, params);
    if (forwarded.forwarded) {
      void this.connectExternalPageEventStream().catch(() => {});
      return forwarded.result;
    }
    return await localFn();
  }

  /**
   * Canonical thread-binding resolver shared by ALL Living Pages entry points
   * (TUI `page.resolveThread`, MCP `page_read`/`page_apply`/`page_run`, and CLI `hq2 page`).
   *
   * 1. Reuses any existing authority binding for `(workspaceId, threadId)` first so callers
   *    passing `"board"` vs `"hq/team-a"` NEVER fork a second Page.
   * 2. Resolves the thread's actual owner from local workspace conversations or Board thread
   *    metadata (never blindly trusting a guest agent's home team or stale active thread).
   * 3. Produces canonical `source` matching `WorkspaceApp.tsx` (`team.boardChannel || channel || convId`).
   */
  async resolveCanonicalThreadBinding(params: {
    threadId?: string;
    threadBinding?: Partial<ThreadBinding>;
    callerSessionId?: string;
  }): Promise<ThreadBinding> {
    const explicit = params.threadBinding;
    const explicitWorkspaceId = explicit?.workspaceId?.trim() || undefined;
    let threadId = params.threadId?.trim() || explicit?.threadId?.trim() || "";

    if (!threadId) {
      const caller = params.callerSessionId
        ? this.findSession(params.callerSessionId)?.session
        : undefined;
      const activeThreads = [
        ...new Set(
          (caller?.activeBoardThreadIds && caller.activeBoardThreadIds.length > 0
            ? caller.activeBoardThreadIds
            : caller?.activeBoardThreadId
              ? [caller.activeBoardThreadId]
              : []
          )
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ];
      if (activeThreads.length === 1) {
        threadId = activeThreads[0]!;
      } else if (activeThreads.length > 1) {
        throw new PageAuthorityError(
          "ambiguous_thread",
          `Ambiguous thread target: session has ${activeThreads.length} active threads (${activeThreads.join(", ")}). Pass an explicit "threadId" or "pageId".`,
          400,
        );
      } else {
        throw new PageAuthorityError(
          "missing_thread_target",
          'Missing "pageId" or "threadId": no single active thread is bound to this session. Pass an explicit "pageId", "threadId", or "threadBinding".',
          400,
        );
      }
    }

    const lookupExistingBinding = async (
      wsId: string,
      tid: string,
    ): Promise<ThreadBinding | null> => {
      const found = await this.dispatchPageAuthority<{
        pageId: string;
        threadBinding: ThreadBinding;
      } | null>(
        "page.findThreadPageBinding",
        null,
        { workspaceId: wsId, threadId: tid },
        () => this.pageStore.findThreadPageBinding(wsId, tid),
      );
      return found?.threadBinding ?? null;
    };

    const resolveWorkspaceForTeam = async (teamId?: string): Promise<string> => {
      if (explicitWorkspaceId) return explicitWorkspaceId;
      if (teamId) {
        const standing = await this.dispatchPageAuthority<StandingTeamAdmission | null>(
          "page.getStandingAdmission",
          null,
          { teamId },
          () => this.pageStore.getStandingTeamAdmission(teamId) ?? null,
        );
        if (standing?.workspaceId?.trim()) {
          return standing.workspaceId.trim();
        }
      }
      return "default";
    };

    // (a) When workspaceId is explicitly given, reuse any existing authority binding first
    if (explicitWorkspaceId) {
      const existing = await lookupExistingBinding(explicitWorkspaceId, threadId);
      if (existing) {
        return existing;
      }
    }

    const normalizeCh = (ch: string): string => ch.trim().toLowerCase().replace(/^#/, "");
    const extractTitle = (text?: string): string | undefined => {
      const firstLine = text?.split("\n").find((l) => l.trim())?.trim();
      return firstLine ? firstLine.slice(0, 80) : undefined;
    };
    const isGenericSource = (src?: string): boolean => {
      const norm = (src ?? "").trim().toLowerCase();
      return !norm || norm === "board" || norm === "local";
    };
    const findTeamByChannel = (ch: string): Team | undefined => {
      const target = normalizeCh(ch);
      if (!target) return undefined;
      return this.getMergedTeams().find((t) => normalizeCh(t.boardChannel) === target);
    };
    const findGroupByChannel = (ch: string) => {
      const target = normalizeCh(ch);
      if (!target) return undefined;
      return this.workspaceStore
        .getState()
        .groups.find((g) => normalizeCh(g.boardChannel) === target);
    };

    // (b.1) Local workspace conversation thread
    const localFound = this.workspaceStore.findLocalThread(threadId);
    if (localFound) {
      const canonicalThreadId =
        localFound.thread.root.threadId?.trim() ||
        localFound.thread.root.parentId?.trim() ||
        localFound.thread.root.id?.trim() ||
        threadId;
      const canonicalLocal =
        canonicalThreadId !== threadId
          ? this.workspaceStore.findLocalThread(canonicalThreadId) ?? localFound
          : localFound;
      const owningConvId = canonicalLocal.conversationId;
      const owningChannel = canonicalLocal.thread.root.channel?.trim() || undefined;
      const owningTeam = owningConvId.startsWith("team:")
        ? this.getMergedTeams().find((t) => t.id === owningConvId.slice("team:".length))
        : owningChannel
          ? findTeamByChannel(owningChannel)
          : undefined;
      const workspaceId = await resolveWorkspaceForTeam(owningTeam?.id);
      const existingForRoot = await lookupExistingBinding(workspaceId, canonicalThreadId);
      if (existingForRoot) {
        return existingForRoot;
      }
      const canonicalSource = owningTeam?.boardChannel || owningChannel || owningConvId;
      const threadTitle = extractTitle(canonicalLocal.thread.root.text) || explicit?.threadTitle;
      return {
        workspaceId,
        source: canonicalSource,
        threadId: canonicalThreadId,
        ...(owningTeam ? { teamId: owningTeam.id } : {}),
        ...(threadTitle ? { threadTitle } : {}),
      };
    }

    // (b.2) Board thread metadata (cache first, then live lookup if Board router is configured)
    const cachedRoot = this.boardRouter.getCachedMessage?.(threadId);
    let boardChannel = cachedRoot?.channel?.trim() || "";
    let boardRootText = cachedRoot?.text;
    let canonicalBoardThreadId =
      cachedRoot?.threadId?.trim() || cachedRoot?.parentId?.trim() || threadId;
    if (!boardChannel && !threadId.startsWith("local_") && this.boardRouter.getResolvedTarget().configured) {
      try {
        const remoteThread = await this.boardRouter.readThread?.(threadId, { tail: 1 });
        if (remoteThread?.root) {
          boardChannel = remoteThread.root.channel?.trim() || "";
          boardRootText = remoteThread.root.text;
          canonicalBoardThreadId =
            remoteThread.root.threadId?.trim() ||
            remoteThread.root.parentId?.trim() ||
            remoteThread.root.id?.trim() ||
            canonicalBoardThreadId;
        }
      } catch {
        // Fall through cleanly if live Board lookup fails transiently
      }
    }
    if (boardChannel) {
      const owningTeam = findTeamByChannel(boardChannel);
      const owningGroup = !owningTeam ? findGroupByChannel(boardChannel) : undefined;
      const workspaceId = await resolveWorkspaceForTeam(owningTeam?.id);
      const existingForRoot = await lookupExistingBinding(workspaceId, canonicalBoardThreadId);
      if (existingForRoot) {
        return existingForRoot;
      }
      const canonicalSource = owningTeam?.boardChannel || owningGroup?.boardChannel || boardChannel;
      const threadTitle = extractTitle(boardRootText) || explicit?.threadTitle;
      return {
        workspaceId,
        source: canonicalSource,
        threadId: canonicalBoardThreadId,
        ...(owningTeam ? { teamId: owningTeam.id } : {}),
        ...(threadTitle ? { threadTitle } : {}),
      };
    }

    // (b.2.5) If Board/local metadata wasn't found, check existing binding in default workspace
    if (!explicitWorkspaceId) {
      const existingDefault = await lookupExistingBinding("default", threadId);
      if (existingDefault) {
        return existingDefault;
      }
    }

    // (b.3) Explicit non-ambiguous threadBinding fallback (never guess a guest's home team!)
    if (explicit) {
      const explicitTeamId = explicit.teamId?.trim() || undefined;
      const explicitTeam = explicitTeamId
        ? this.getMergedTeams().find((t) => t.id === explicitTeamId)
        : undefined;
      const explicitNonGenericSource = !isGenericSource(explicit.source)
        ? explicit.source?.trim()
        : undefined;

      if (explicitTeam) {
        const workspaceId = await resolveWorkspaceForTeam(explicitTeam.id);
        const existingForTeam = await lookupExistingBinding(workspaceId, threadId);
        if (existingForTeam) return existingForTeam;
        return {
          workspaceId,
          source:
            explicitTeam.boardChannel ||
            explicitNonGenericSource ||
            explicit.source?.trim() ||
            "board",
          threadId,
          teamId: explicitTeam.id,
          ...(explicit.threadTitle ? { threadTitle: explicit.threadTitle } : {}),
        };
      }
      if (explicitTeamId) {
        const workspaceId = await resolveWorkspaceForTeam(explicitTeamId);
        const existingForTeam = await lookupExistingBinding(workspaceId, threadId);
        if (existingForTeam) return existingForTeam;
        return {
          workspaceId,
          source: explicitNonGenericSource || explicit.source?.trim() || "board",
          threadId,
          teamId: explicitTeamId,
          ...(explicit.threadTitle ? { threadTitle: explicit.threadTitle } : {}),
        };
      }
      if (explicitNonGenericSource) {
        const channelTeam = findTeamByChannel(explicitNonGenericSource);
        const workspaceId = await resolveWorkspaceForTeam(channelTeam?.id);
        const existingForChannel = await lookupExistingBinding(workspaceId, threadId);
        if (existingForChannel) return existingForChannel;
        return {
          workspaceId,
          source: channelTeam?.boardChannel || explicitNonGenericSource,
          threadId,
          ...(channelTeam ? { teamId: channelTeam.id } : {}),
          ...(explicit.threadTitle ? { threadTitle: explicit.threadTitle } : {}),
        };
      }
    }

    throw new PageAuthorityError(
      "thread_owner_unresolved",
      `Cannot unambiguously resolve owner for thread "${threadId}". Ensure the thread exists on Board or local workspace, or pass an explicit "pageId" or "threadBinding" with "teamId" and "source".`,
      400,
    );
  }

  /**
   * Resolves a Living Page request target: always prefers explicit `pageId`, otherwise resolves
   * a canonical `ThreadBinding` from `threadId`, `threadBinding`, or the caller's single active thread.
   */
  private async resolvePageRequestTarget(params: {
    pageId?: string;
    threadId?: string;
    threadBinding?: ThreadBinding;
    callerSessionId?: string;
  }): Promise<{ pageId?: string; threadBinding?: ThreadBinding }> {
    const explicitPageId = params.pageId?.trim();
    if (explicitPageId) {
      return { pageId: explicitPageId };
    }
    const threadBinding = await this.resolveCanonicalThreadBinding({
      threadId: params.threadId,
      threadBinding: params.threadBinding,
      callerSessionId: params.callerSessionId,
    });
    return { threadBinding };
  }

  /** Coalesce overlapping commit and reconnect signals, including ones arriving during a drain. */
  deliverPendingPageComments(): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    this.pageCommentDrainRequested = true;
    if (!this.pageCommentDrain) {
      this.pageCommentDrain = this.drainPageComments().finally(() => {
        this.pageCommentDrain = null;
        if (this.pageCommentDrainRequested && !this.shuttingDown) void this.deliverPendingPageComments();
      });
    }
    return this.pageCommentDrain;
  }

  private async drainPageComments(): Promise<void> {
    do {
      this.pageCommentDrainRequested = false;
      let pending: PageCommentDeliveryRef[];
      try {
        pending = await this.dispatchPageAuthority("page.listPendingCommentDeliveries", null, {}, () =>
          this.pageStore.listPendingCommentDeliveries(),
        );
      } catch {
        // The authority may be restarting. The watchdog will retry.
        return;
      }

      for (const ref of pending) {
        if (this.shuttingDown) return;
        const { pageId, commentId } = ref;
        const claimId = randomUUID();
        const params = { pageId, commentId, claimId };
        try {
          const delivery = await this.dispatchPageAuthority("page.claimCommentDelivery", null, params, () =>
            this.pageStore.claimCommentDelivery(pageId, commentId, claimId),
          );
          if (!delivery || this.shuttingDown) continue;
          try {
            await this.postPageComment(delivery);
          } catch (error) {
            // A disconnected host may still own the author. Once all rosters are available,
            // a removed or moved author must not block subsequent replies in this discussion.
            if (!(error instanceof PageCommentAuthorUnavailableError) ||
                this.state.hosts.some((host) => this.remoteProxies.get(host.alias)?.state.status !== "connected" ||
                  !this.remoteSnapshots.has(host.alias))) throw error;
            this.log("info", `page.comment.author_unavailable page=${pageId} comment=${commentId}`);
          }
          await this.dispatchPageAuthority("page.completeCommentDelivery", null, params, () =>
            this.pageStore.completeCommentDelivery(pageId, commentId, claimId),
          );
        } catch {
          // The lease expires if either Board or the authority fails. A retry reconciles
          // the same labeled reply in the original thread before attempting another post.
          this.log("warn", `page.comment.deferred page=${pageId} comment=${commentId}`);
        }
      }
    } while (this.pageCommentDrainRequested && !this.shuttingDown);
  }

  private async postPageComment(delivery: PageCommentDelivery): Promise<void> {
    const teams = this.getMergedTeams();
    const binding = delivery.threadBinding;
    const team = teams.find((t) => t.id === binding.teamId);
    const localThread = binding.threadId.startsWith("local_");
    // Older team Pages may store the generic source "board" instead of the team's channel.
    // The Board read must still prove that the exact root belongs to that channel.
    const genericTeamSource = binding.source === "board" || binding.source === `team:${binding.teamId}` ||
      (localThread && binding.source === "local");
    if (team && genericTeamSource) {
      delivery = { ...delivery, threadBinding: { ...binding, source: team.boardChannel } };
    }
    await deliverPageCommentToBoard(delivery, {
      sessions: this.getMergedSessions(),
      teams,
      workspace: this.buildWorkspaceRoutingContext(),
      canReply: (threadId, channel) => {
        if (this.shuttingDown || this.workspaceStore.isGroupRemoved(channel)) return false;
        const normalizedChannel = normalizeChannel(channel);
        const owner = this.getMergedTeams().find((t) => normalizeChannel(t.boardChannel) === normalizedChannel);
        if (owner?.id !== binding.teamId) return false;
        const group = this.workspaceStore.getState().groups.find((g) => normalizeChannel(g.boardChannel) === normalizedChannel);
        if (normalizedChannel.startsWith("hq-group/") && !group) return false;
        if (!localThread) return this.boardRouter.getResolvedTarget().configured;
        const local = this.workspaceStore.findLocalThread(threadId);
        if (!local || this.workspaceStore.isGroupRemoved(local.conversationId)) return false;
        return !local.conversationId.startsWith("group:") || local.conversationId === `group:${group?.id}`;
      },
      readThread: (threadId, opts) => this.readBoardThread(threadId, opts),
      resumeLocalWake: async (message, recipients) => {
        const local = this.workspaceStore.findLocalThread(binding.threadId);
        if (local) await this.dispatchLocalPageCommentWake(local.conversationId, message.id, recipients);
      },
      replyToThread: (threadId, text, options) => this.replyBoardThread(threadId, text, {
        ...options, pageComment: delivery,
      }),
    });
  }

  /**
   * Delivers any durable pending first-draft thread notices (credential-free, at-most-once).
   * Safe to call after `page.apply`/`page.run`, on `Hq2Daemon.start()`, and on `watchdogTimer` ticks.
   */
  async deliverPendingFirstDraftNotices(): Promise<number> {
    let pending: FirstDraftNotice[];
    try {
      pending = await this.dispatchPageAuthority<FirstDraftNotice[]>(
        "page.listPendingFirstDraftNotices",
        null,
        {},
        () => this.pageStore.listPendingFirstDraftNotices(),
      );
    } catch {
      return 0;
    }

    let deliveredCount = 0;
    for (const notice of pending) {
      if (!notice.pageId || !notice.threadId) continue;
      if (this.inFlightFirstDraftNotices.has(notice.pageId)) continue;
      this.inFlightFirstDraftNotices.add(notice.pageId);
      try {
        const safeTitle = (notice.title || notice.pageId).replace(/\s+/g, " ").trim();
        const text = `Started Living Page "${safeTitle}" (${notice.pageId}) — open draft in hq2 (press p in this thread) to review & co-edit.`;
        let postedMessageId: string | undefined;

        const localFound = this.workspaceStore.findLocalThread(notice.threadId);
        if (localFound) {
          const existingLocal = localFound.thread.replies.find(
            (m) =>
              m.labels?.hq2_page_notice === "first_draft" &&
              m.labels?.hq2_page_id === notice.pageId,
          );
          if (existingLocal) {
            postedMessageId = existingLocal.id;
          } else {
            const localMsg = this.workspaceStore.appendLocalMessage(localFound.conversationId, {
              channel: localFound.thread.root.channel || notice.channel || localFound.conversationId,
              threadId: localFound.thread.root.id || notice.threadId,
              parentId: localFound.thread.root.id || notice.threadId,
              text,
              by: { name: notice.authorHandle || "hq2" },
              labels: { hq2_page_id: notice.pageId, hq2_page_notice: "first_draft" },
            });
            postedMessageId = localMsg.id;
            this.broadcastSnapshot();
          }
        } else if (
          !notice.threadId.startsWith("local_") &&
          this.boardRouter.getResolvedTarget().configured
        ) {
          let existingBoardId: string | undefined;
          if (typeof this.boardRouter.readThread === "function") {
            try {
              const existingThread = await this.boardRouter.readThread(notice.threadId, { tail: 50 });
              const existingReply = existingThread?.replies?.find(
                (m) =>
                  m.labels?.hq2_page_notice === "first_draft" &&
                  m.labels?.hq2_page_id === notice.pageId,
              );
              if (existingReply?.id) {
                existingBoardId = existingReply.id;
              }
            } catch {
              // Proceed to idempotent replyToThread (which carries idempotencyKey)
            }
          }
          if (existingBoardId) {
            postedMessageId = existingBoardId;
          } else {
            const authorSession = this.getMergedSessions().find(
              (s) => (s.boardProfile || s.id) === notice.authorId,
            );
            const posted = await this.boardRouter.replyToThread({
              threadId: notice.threadId,
              text,
              ...(authorSession?.boardProfile ? { asProfile: authorSession.boardProfile } : {}),
              idempotencyKey: `hq2-page-first-draft-${notice.pageId}`,
              labels: { hq2_page_id: notice.pageId, hq2_page_notice: "first_draft" },
            });
            if (posted?.id) {
              postedMessageId = posted.id;
            }
          }
        }

        if (postedMessageId) {
          await this.dispatchPageAuthority(
            "page.markFirstDraftNoticePosted",
            null,
            { pageId: notice.pageId, messageId: postedMessageId },
            () => this.pageStore.markFirstDraftNoticePosted(notice.pageId, postedMessageId),
          );
          deliveredCount += 1;
        }
      } catch (err) {
        this.log(
          "warn",
          `First-draft Living Page notice for ${notice.pageId} deferred: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        this.inFlightFirstDraftNotices.delete(notice.pageId);
      }
    }
    return deliveredCount;
  }

  /**
   * Syncs a team's standing Living Pages admission (persistent team agents + workspace operator owner)
   * into the active Page Authority (forwarding to a live `PageAuthorityServer` if running).
   */
  async syncTeamPageAdmission(
    teamId: string,
    options?: {
      workspaceId?: string;
      operator?: { actorId: string; handle: string; displayName?: string };
      humanMembers?: Array<{ actorId: string; handle: string; displayName?: string; role: "editor" | "viewer" }>;
    },
  ): Promise<StandingTeamAdmission | null> {
    const team = this.getMergedTeams().find((t) => t.id === teamId || t.name === teamId);
    if (!team) return null;
    const workspaceId = options?.workspaceId?.trim() || "default";
    const op = options?.operator ?? { actorId: "human:operator", handle: "operator" };
    const existing = await this.dispatchPageAuthority<StandingTeamAdmission | null>(
      "page.getStandingAdmission",
      null,
      { teamId: team.id },
      () => this.pageStore.getStandingTeamAdmission(team.id) ?? null,
    );
    const persistentAgents = this.getMergedSessions()
      .filter((s) => s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant")
      .map((s) => ({
        actorId: s.boardProfile || s.id,
        handle: s.boardProfile || s.name,
        boardProfile: s.boardProfile || null,
        displayName: s.title || s.name,
        harness: s.harness,
        supportsIsolation: true,
      }));
    const designatedHumanOwner = options?.operator ?? existing?.designatedHumanOwner ?? op;
    const humanMembers =
      options?.humanMembers ??
      (existing?.humanMembers?.length
        ? existing.humanMembers
        : [
            {
              actorId: designatedHumanOwner.actorId,
              handle: designatedHumanOwner.handle,
              displayName: designatedHumanOwner.displayName,
              role: "editor" as const,
            },
          ]);
    const admission: StandingTeamAdmission = {
      teamId: team.id,
      workspaceId: options?.workspaceId?.trim() || existing?.workspaceId || workspaceId,
      designatedHumanOwner,
      humanMembers,
      agents: persistentAgents,
      grantedBy: options?.operator?.actorId ?? existing?.grantedBy ?? op.actorId,
      grantedAt: existing?.grantedAt ?? new Date().toISOString(),
    };
    await this.dispatchPageAuthority(
      "page.setStandingAdmission",
      { actorId: admission.grantedBy, kind: "human", handle: designatedHumanOwner.handle },
      { admission },
      () => {
        this.pageStore.setStandingTeamAdmission(admission);
        return { ok: true };
      },
    );
    return admission;
  }

  /**
   * Runs `syncTeamPageAdmission` and retries briefly on transient 503 (`authority_unreachable` / `authority_busy`)
   * errors so an interrupted roster reconciliation recovers without breaking the caller.
   */
  private async syncTeamPageAdmissionWithRetry(teamId: string): Promise<void> {
    const delays = [0, 50, 150];
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]! > 0) {
        await new Promise((r) => setTimeout(r, delays[i]!));
      }
      try {
        await this.syncTeamPageAdmission(teamId);
        return;
      } catch (err) {
        const statusCode = (err as { statusCode?: number } | undefined)?.statusCode;
        if (statusCode !== 503 || i === delays.length - 1) {
          this.log(
            "warn",
            `Team page admission sync for ${teamId} deferred: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
      }
    }
  }

  /**
   * The "post & message without asking" switch for Antigravity and Grok (team override, else
   * global). The config key keeps its original `agy` name so saved settings still apply.
   */
  isAgyAutoApproveHq2ToolsEnabled(session: AgentSession): boolean {
    if (session.kind === "work") return false;
    const team = session.teamId
      ? this.getMergedTeams().find((t) => t.id === session.teamId)
      : undefined;
    if (team?.agyAutoApproveHq2Tools === "on") return true;
    if (team?.agyAutoApproveHq2Tools === "off") return false;
    return this.config.agyAutoApproveHq2Tools !== false;
  }

  private buildPeersData(callerSessionId?: string): Record<string, unknown> {
    const mergedSessions = this.getMergedSessions();
    const mergedTeams = this.getMergedTeams();
    const self = callerSessionId ? mergedSessions.find((s) => s.id === callerSessionId) : undefined;
    const selfTeam = self?.teamId ? mergedTeams.find((t) => t.id === self.teamId) : undefined;

    const teamsData = mergedTeams.map((team) => {
      const members = mergedSessions.filter(
        (s) => s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant",
      );
      return {
        id: team.id,
        name: team.name,
        templateName: team.templateName ?? null,
        boardChannel: `#${team.boardChannel}`,
        task: team.task ?? null,
        cwd: team.repoRoot ?? team.cwd ?? null,
        members: members.map((m) => ({
          id: m.id,
          name: m.name,
          role: m.role ?? null,
          title: m.title ?? null,
          handle: `${team.name}/${m.name}`,
          boardProfile: m.boardProfile ? `@hq2/${m.boardProfile}` : null,
          harness: m.harness,
          model: m.model ?? m.settings.model ?? null,
          host: m.host,
          status: m.status,
          branch: m.branch ?? null,
          cwd: m.cwd,
          isSelf: m.id === callerSessionId,
        })),
      };
    });

    const standalone = mergedSessions
      .filter((s) => !s.teamId && s.kind !== "work" && s.kind !== "assistant")
      .map((s) => ({
        id: s.id,
        name: s.name,
        title: s.title ?? null,
        label: s.title?.trim() || s.name,
        boardProfile: s.boardProfile ? `@hq2/${s.boardProfile}` : null,
        harness: s.harness,
        model: s.model ?? s.settings.model ?? null,
        host: s.host,
        status: s.status,
        branch: s.branch ?? null,
        cwd: s.cwd,
        isSelf: s.id === callerSessionId,
      }));

    return {
      self: self
        ? {
            id: self.id,
            handle: selfTeam ? `${selfTeam.name}/${self.name}` : (self.title || self.name),
            boardProfile: self.boardProfile ? `@hq2/${self.boardProfile}` : null,
            team: selfTeam?.name ?? null,
            boardChannel: selfTeam ? `#${selfTeam.boardChannel}` : null,
          }
        : null,
      teams: teamsData,
      standalone,
    };
  }

  private isSessionTeleportFenced(session: AgentSession): boolean {
    return Boolean(session.pendingTeleportMove) || this.teleportCoordinator.isSessionFenced(session.id);
  }

  async teleportSession(params: TeleportSessionParams): Promise<TeleportSessionResult> {
    return this.teleportCoordinator.teleport(params);
  }

  async reconcileTeleportMoves(targetHost?: string): Promise<void> {
    await this.teleportCoordinator.reconcilePendingMoves(targetHost);
    if (targetHost && targetHost !== "local" && targetHost !== this.hostAlias) {
      await this.teleportCoordinator.reconcileRemotePendingMoves(targetHost);
    } else if (!targetHost) {
      for (const [alias, proxy] of this.remoteProxies.entries()) {
        if (proxy.state.status === "connected") {
          await this.teleportCoordinator.reconcileRemotePendingMoves(alias, proxy);
        }
      }
    }
  }

  private isAnalyticsEnabled(): boolean {
    return isAnalyticsEnabled({
      hq2Home: this.hq2Home,
      configEnabled: this.config.analytics?.enabled,
    });
  }

  private trackAnalytics(input: Omit<AnalyticsEventInput, "src">): void {
    recordAnalyticsEvent(
      { ...input, src: "daemon" },
      { hq2Home: this.hq2Home, configEnabled: this.config.analytics?.enabled },
    );
  }

  private pruneStaleAnalytics(now = Date.now()): void {
    const MAX_AGE_MS = 30 * 60_000;
    const MAX_ENTRIES = 256;
    for (const [id, item] of this.pendingDirectMessageAnalytics.entries()) {
      if (now - item.sentAt > MAX_AGE_MS) {
        this.pendingDirectMessageAnalytics.delete(id);
      }
    }
    while (this.pendingDirectMessageAnalytics.size > MAX_ENTRIES) {
      const oldestKey = this.pendingDirectMessageAnalytics.keys().next().value;
      if (!oldestKey) break;
      this.pendingDirectMessageAnalytics.delete(oldestKey);
    }
    for (const [sid, ids] of this.pendingInteractiveDirectBySession.entries()) {
      const kept = ids.filter((id) => this.pendingDirectMessageAnalytics.has(id));
      if (kept.length === 0) this.pendingInteractiveDirectBySession.delete(sid);
      else if (kept.length !== ids.length) this.pendingInteractiveDirectBySession.set(sid, kept);
    }
    for (const [tid, item] of this.pendingThreadReplyAnalytics.entries()) {
      if (now - item.sentAt > MAX_AGE_MS) {
        this.pendingThreadReplyAnalytics.delete(tid);
      }
    }
    while (this.pendingThreadReplyAnalytics.size > MAX_ENTRIES) {
      const oldestKey = this.pendingThreadReplyAnalytics.keys().next().value;
      if (!oldestKey) break;
      this.pendingThreadReplyAnalytics.delete(oldestKey);
    }
  }

  private clearPendingAnalyticsState(): void {
    this.pendingDirectMessageAnalytics.clear();
    this.pendingInteractiveDirectBySession.clear();
    this.pendingThreadReplyAnalytics.clear();
  }

  private removeSessionAnalyticsState(sessionId: string): void {
    for (const [id, item] of this.pendingDirectMessageAnalytics.entries()) {
      if (item.sessionId === sessionId) {
        this.pendingDirectMessageAnalytics.delete(id);
      }
    }
    this.pendingInteractiveDirectBySession.delete(sessionId);
  }

  private registerDirectMessageAnalytics(
    analyticsId: string,
    session: AgentSession,
    options?: { interactive?: boolean },
  ): void {
    if (!this.isAnalyticsEnabled()) return;
    const now = Date.now();
    this.pruneStaleAnalytics(now);
    this.pendingDirectMessageAnalytics.set(analyticsId, {
      id: analyticsId,
      sessionId: session.id,
      sentAt: now,
      teamId: session.teamId,
      harness: session.harness,
    });
    if (options?.interactive) {
      const ids = this.pendingInteractiveDirectBySession.get(session.id) ?? [];
      ids.push(analyticsId);
      this.pendingInteractiveDirectBySession.set(session.id, ids);
    }
  }

  private settleDirectMessageAnalytics(
    completedAnalyticsIds: string[] | undefined,
    observedReply: boolean,
  ): void {
    if (!completedAnalyticsIds || completedAnalyticsIds.length === 0) return;
    const now = Date.now();
    const enabled = this.isAnalyticsEnabled();
    for (const id of completedAnalyticsIds) {
      const item = this.pendingDirectMessageAnalytics.get(id);
      if (!item) continue;
      this.pendingDirectMessageAnalytics.delete(id);
      if (!observedReply || !enabled) continue;
      this.trackAnalytics({
        type: "message.reply",
        channel: "direct",
        replyMs: Math.max(0, now - item.sentAt),
        sessionId: item.sessionId,
        teamId: item.teamId,
        harness: item.harness,
      });
    }
  }

  private settleInteractiveDirectAnalyticsOnStop(sessionId: string): void {
    const ids = this.pendingInteractiveDirectBySession.get(sessionId);
    if (!ids || ids.length === 0) return;
    this.pendingInteractiveDirectBySession.delete(sessionId);
    this.settleDirectMessageAnalytics(ids, true);
  }

  private parseBoardTimestampMs(raw?: string): number | undefined {
    if (!raw) return undefined;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private settleThreadReplyAnalytics(
    threadId: string,
    writer?: AgentSession,
    replyCreatedAt?: string,
  ): void {
    const pending = this.pendingThreadReplyAnalytics.get(threadId);
    if (!pending) return;
    const replyCreatedAtMs = this.parseBoardTimestampMs(replyCreatedAt);
    const baselineMs = pending.boardCreatedAtMs ?? pending.sentAt;
    // Never let an older/stale Board reply created BEFORE the human's tracked post consume the sample!
    if (replyCreatedAtMs !== undefined && replyCreatedAtMs < baselineMs) {
      return;
    }
    this.pendingThreadReplyAnalytics.delete(threadId);
    if (!this.isAnalyticsEnabled()) return;
    // Compare Board creation timestamps directly when both are present so poll intervals do not inflate latency.
    const replyMs =
      pending.boardCreatedAtMs !== undefined && replyCreatedAtMs !== undefined
        ? Math.max(0, replyCreatedAtMs - pending.boardCreatedAtMs)
        : Math.max(0, (replyCreatedAtMs ?? Date.now()) - baselineMs);
    this.trackAnalytics({
      type: "message.reply",
      channel: "thread",
      replyMs,
      threadId: pending.threadId,
      teamId: pending.teamId ?? writer?.teamId,
      sessionId: writer?.id,
      harness: writer?.harness,
    });
  }

  private flushAllPendingMessageAnalytics(): void {
    this.clearPendingAnalyticsState();
  }

  private recordThreadDeliveryAnalytics(
    threadId: string,
    hq2Delivery: import("../shared/protocol.js").MessageDeliveryStatus | undefined,
    options: { isHuman: boolean; authorSession?: AgentSession; teamId?: string; createdAt?: string },
  ): void {
    if (!options.isHuman) {
      this.settleThreadReplyAnalytics(threadId, options.authorSession, options.createdAt);
      return;
    }
    if (!this.isAnalyticsEnabled()) return;

    const steeredSet = new Set(hq2Delivery?.steeredSessionIds ?? []);
    const deliveredIds = hq2Delivery?.deliveredSessionIds ?? [];
    const queuedIds = hq2Delivery?.queuedSessionIds ?? [];
    const delivery: AnalyticsMessageDelivery =
      steeredSet.size > 0
        ? "steered"
        : deliveredIds.length > 0
          ? "immediate"
          : queuedIds.length > 0
            ? "queued"
            : "immediate";

    // Record exactly ONE message.sent per accepted human thread post/reply
    this.trackAnalytics({
      type: "message.sent",
      channel: "thread",
      delivery,
      source: "human",
      threadId,
      teamId: options.teamId,
    });

    // Track thread reply latency strictly until a visible agent reply lands in this thread
    const now = Date.now();
    const boardCreatedAtMs = this.parseBoardTimestampMs(options.createdAt);
    this.pruneStaleAnalytics(now);
    this.pendingThreadReplyAnalytics.set(threadId, {
      sentAt: now,
      ...(boardCreatedAtMs !== undefined ? { boardCreatedAtMs } : {}),
      teamId: options.teamId,
      threadId,
    });
  }

  private supportsProtocol(harness: HarnessId): boolean {
    if (!this.registry.has(harness)) return false;
    const adapter = this.registry.get(harness);
    return typeof adapter.buildProtocolCommand === "function";
  }

  get socketPath(): string {
    return getHq2Paths(this.hq2Home).socketPath;
  }

  private async probeExistingSocket(
    socketPath: string,
    timeoutMs = 600,
  ): Promise<{ healthy: boolean; pid: number | null; sandboxBlocked: boolean }> {
    if (!existsSync(socketPath)) {
      return { healthy: false, pid: null, sandboxBlocked: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      let buffer = "";
      const finish = (result: { healthy: boolean; pid: number | null; sandboxBlocked: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        resolve(result);
      };
      const sock = createConnection(socketPath);
      const timer = setTimeout(() => {
        finish({ healthy: false, pid: null, sandboxBlocked: false });
      }, timeoutMs);
      timer.unref?.();
      sock.once("error", (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES") {
          finish({ healthy: true, pid: null, sandboxBlocked: true });
          return;
        }
        finish({ healthy: false, pid: null, sandboxBlocked: false });
      });
      sock.on("data", (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl).trim();
        const jsonPart = line.startsWith(HQ2_DAEMON_HANDSHAKE_PREFIX)
          ? line.slice(HQ2_DAEMON_HANDSHAKE_PREFIX.length)
          : line;
        try {
          const msg = JSON.parse(jsonPart) as { pid?: number; meta?: { pid?: number } };
          const pid =
            typeof msg.pid === "number"
              ? msg.pid
              : typeof msg.meta?.pid === "number"
                ? msg.meta.pid
                : null;
          finish({ healthy: true, pid, sandboxBlocked: false });
          return;
        } catch {
          // ignore
        }
        finish({ healthy: true, pid: null, sandboxBlocked: false });
      });
    });
  }

  private readExistingPidStatus(pidPath: string): {
    pid: number | null;
    alive: boolean;
    sandboxBlocked: boolean;
  } {
    if (this.inspectPidOverride) {
      return this.inspectPidOverride(pidPath);
    }
    if (!existsSync(pidPath)) {
      return { pid: null, alive: false, sandboxBlocked: false };
    }
    try {
      const parsedPid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (!Number.isFinite(parsedPid) || parsedPid <= 0 || parsedPid === process.pid) {
        return { pid: null, alive: false, sandboxBlocked: false };
      }
      try {
        process.kill(parsedPid, 0);
        return { pid: parsedPid, alive: true, sandboxBlocked: false };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          return { pid: parsedPid, alive: true, sandboxBlocked: true };
        }
        return { pid: parsedPid, alive: false, sandboxBlocked: false };
      }
    } catch {
      return { pid: null, alive: false, sandboxBlocked: false };
    }
  }

  private async terminateAndConfirmIncumbentExit(pid: number): Promise<void> {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        return;
      }
      throw new Error(
        `Unable to signal incumbent hq2d (pid ${pid}: ${code ?? "error"}); incumbent remains in control (hq2d.pid and hq2d.sock preserved).`,
      );
    }

    const deadline = Date.now() + this.replaceExitTimeoutMs;
    let exited = false;
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          exited = true;
        }
        break;
      }
      if (Date.now() >= deadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, Math.min(25, Math.max(1, deadline - Date.now()))));
    }

    if (!exited) {
      throw new Error(
        `Incumbent hq2d (pid ${pid}) did not exit within ${this.replaceExitTimeoutMs}ms; incumbent remains in control (hq2d.pid and hq2d.sock preserved).`,
      );
    }
  }

  async start(options?: { listenSocket?: boolean; replace?: boolean }): Promise<void> {
    if (this.started) return;
    const bootStartedAt = Date.now();
    let replacedExistingDaemon = false;
    const paths = getHq2Paths(this.hq2Home);
    if (options?.listenSocket !== false) {
      // 1. Decide "already running" from the live socket handshake FIRST.
      const socketProbe = await this.probeExistingSocket(paths.socketPath);
      const pidStatus = this.readExistingPidStatus(paths.pidPath);

      if (socketProbe.sandboxBlocked) {
        throw new Error(
          `Refusing to start sandboxed hq2d over live unsandboxed hq2d (${pidStatus.pid ? `pid ${pidStatus.pid}` : "active socket"}).`,
        );
      }

      if (socketProbe.healthy) {
        const livePid = socketProbe.pid ?? (pidStatus.alive ? pidStatus.pid : null);
        if (!options?.replace) {
          const pidLabel = livePid ? `pid ${livePid}` : "active socket";
          throw new Error(
            `hq2d is already running (${pidLabel}); pass --replace to take over or run hq2 restart`,
          );
        }
        if (!livePid) {
          throw new Error(
            "Refusing to replace healthy hq2d: unable to identify incumbent PID; incumbent remains in control (hq2d.pid and hq2d.sock preserved).",
          );
        }
        if (livePid === process.pid) {
          throw new Error(
            `Refusing to replace healthy hq2d already running in current process (pid ${livePid}); incumbent remains in control.`,
          );
        }
        const kind = this.classifyExistingPid(livePid);
        if (kind !== "hq2d") {
          throw new Error(
            `Refusing to replace unverified incumbent pid ${livePid} (classification=${kind}); incumbent remains in control (hq2d.pid and hq2d.sock preserved).`,
          );
        }
        replacedExistingDaemon = true;
        await this.terminateAndConfirmIncumbentExit(livePid);
      } else if (pidStatus.pid && (pidStatus.alive || pidStatus.sandboxBlocked)) {
        // 2. Socket is dead or absent while hq2d.pid points to a live/EPERM PID:
        //    classify conservatively! Only unlink when positively verified NOT hq2d (or dead).
        const kind = this.classifyExistingPid(pidStatus.pid);
        if (kind === "not_hq2d" || kind === "dead") {
          // Stale recycled PID or verified unrelated process:
          // unlink stale PID file and start cleanly WITHOUT signalling the unrelated process.
          try {
            if (existsSync(paths.pidPath)) unlinkSync(paths.pidPath);
          } catch {
            // ignore
          }
        } else if (kind === "unknown") {
          // Conservative failed-ps handling: NEVER unlink hq2d.pid and NEVER SIGTERM an unverified PID!
          if (pidStatus.sandboxBlocked) {
            throw new Error(
              `Refusing to start sandboxed hq2d over live unsandboxed hq2d (pid ${pidStatus.pid}).`,
            );
          }
          throw new Error(
            options?.replace
              ? `Refusing to replace unverified pid ${pidStatus.pid} (unable to inspect process via ps); hq2d.pid preserved.`
              : `hq2d may already be running (pid ${pidStatus.pid}, unable to verify via ps); hq2d.pid preserved.`,
          );
        } else if (pidStatus.sandboxBlocked) {
          throw new Error(
            `Refusing to start sandboxed hq2d over live unsandboxed hq2d (pid ${pidStatus.pid}).`,
          );
        } else if (!options?.replace) {
          throw new Error(
            `hq2d is already running (pid ${pidStatus.pid}); pass --replace to take over or run hq2 restart`,
          );
        } else {
          replacedExistingDaemon = true;
          await this.terminateAndConfirmIncumbentExit(pidStatus.pid);
        }
      }
    }
    this.started = true;
    mkdirSync(paths.home, { recursive: true });
    if (options?.listenSocket !== false) {
      writeFileSync(paths.pidPath, `${process.pid}\n`, "utf8");
      this.ownsPidFile = true;
    }
    this.log("info", `hq2d started (pid=${process.pid}, host=${this.hostAlias})`);

    if (this.installGlobalHooks) {
      ensureGlobalHarnessHooks(this.hq2Bin, this.homeDirOverride);
      try {
        ensureHq2AgentSkills({ hq2Home: this.hq2Home, homeDir: this.homeDirOverride });
        this.recordLinkedSkillHarnessDirs();
      } catch (err) {
        this.log(
          "warn",
          `Failed to install hq2 agent skill: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (this.buildId !== "dev" || Boolean(this.distDirOverride)) {
      try {
        this.pinnedBundles = pinRuntimeBundles({
          hq2Home: this.hq2Home,
          buildId: this.buildId,
          distDir: this.distDirOverride,
        });
      } catch (err) {
        this.log(
          "warn",
          `Failed to pin runtime bundles: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.pluginHost.setRunnerPath(this.pinnedBundles.pluginRunnerPath);
    }

    const pendingOnStart = readPendingUpgradeNotice(this.hq2Home);
    if (
      pendingOnStart &&
      pendingOnStart.buildId === this.buildId &&
      !pendingOnStart.serviceConfigChanged
    ) {
      clearPendingUpgradeNotice(this.hq2Home);
    }
    this.lastPendingUpgradeKey = JSON.stringify(this.readActivePendingUpgrade());

    if (this.enablePlugins) {
      await this.pluginHost.startAll();
    }

    await this.refreshProbes();
    if (this.enableBoardPolling) {
      void this.refreshBoardAuthStatus({ includeTeams: false }).catch(() => {});
    }

    // Backfill detected models & transcript last-message timestamps before boot reconcile
    this.backfillAllSessionMetadata();

    // Clear stale board typing markers for any persisted sessions not actively working
    for (const s of this.state.sessions) {
      if (s.status !== "working" && s.status !== "waiting_for_input") {
        s.activeBoardThreadId = undefined;
        s.activeBoardThreadIds = undefined;
        s.activeBoardChannel = undefined;
      }
    }

    // Reconcile persisted sessions (boot/crash recovery via --resume!)
    await this.reconcileTmuxAndRecover({ isBoot: true });
    if (this.dirtyStartupState) {
      this.dirtyStartupState = false;
      this.saveState();
    }

    // Bring back follow-up messages that were queued when the previous daemon stopped
    await this.restoreProtocolQueues();

    // Deliver work restart-interruption notices AFTER saved owner queues are restored
    // so owner queues are never overwritten or duplicated on boot.
    await this.flushPendingBootWorkNotices();

    // Re-arm any persisted harness quota reset timers
    this.quotaManager.armTimersOnBoot();

    // Re-evaluate any persisted unassigned role-addressed messages on startup
    await this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});

    // Auto-admit existing teams into Living Pages without clobbering existing owners/roles/revocations
    for (const team of this.getMergedTeams()) {
      await this.syncTeamPageAdmissionWithRetry(team.id);
    }

    // Drain any durable pending Living Pages first-draft notices from prior runs
    await this.deliverPendingFirstDraftNotices().catch(() => {});
    void this.deliverPendingPageComments();

    // Start remote SSH host proxies
    for (const host of this.state.hosts) {
      this.ensureRemoteProxy(host);
    }

    // Reconcile any unresolved teleport moves persisted before restart
    void this.teleportCoordinator.reconcilePendingMoves().catch(() => {});

    if (options?.listenSocket !== false) {
      await this.startUnixSocketServer();
    }

    // Subscribe to external standalone `hq2 page serve` SSE dispatch_intents if already running
    void this.connectExternalPageEventStream().catch(() => {});

    // Start tmux watchdog
    this.watchdogTimer = setInterval(() => {
      void this.reconcileTmuxAndRecover({ isBoot: false });
      void this.deliverPendingFirstDraftNotices().catch(() => {});
      if (!this.pageCommentDrain) void this.deliverPendingPageComments();
      void this.connectExternalPageEventStream().catch(() => {});
      if (this.hasPendingRoleReconcileWork()) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
      const nextPendingKey = JSON.stringify(this.readActivePendingUpgrade());
      if (nextPendingKey !== this.lastPendingUpgradeKey) {
        this.lastPendingUpgradeKey = nextPendingKey;
        this.broadcastSnapshot();
      }
      if (this.state.deferredChatterWakeups?.length) {
        void this.flushDeferredChatterWakeups().catch(() => {});
      }
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();

    // Reconcile any deferred chatter wakeups that were interrupted mid-write before the previous
    // daemon exited (A100@2 two-phase write-ahead safety), BEFORE scheduling boot flushes.
    this.reconcileSubmittingDeferredChatterWakeups();

    // Schedule flush for any persisted deferred chatter wakeups loaded from disk across restart
    if (this.state.deferredChatterWakeups?.length) {
      const channels = new Set(this.state.deferredChatterWakeups.map((d) => normalizeChannel(d.channel)));
      for (const ch of channels) {
        if (ch) this.scheduleDeferredChatterFlush(ch);
      }
    }

    // Periodic live re-detection of installed coding CLIs (N4 & N5)
    if (this.harnessRefreshIntervalMs > 0) {
      this.harnessRefreshTimer = setInterval(() => {
        void this.refreshHarnesses({ reason: "timer" }).catch(() => {});
      }, this.harnessRefreshIntervalMs);
      this.harnessRefreshTimer.unref?.();
    }

    // Start Board poller
    if (this.enableBoardPolling) {
      this.boardRouter.startPolling(
        () => ({
          sessions: this.getMergedSessions(),
          teams: this.getMergedTeams(),
          workspace: this.buildWorkspaceRoutingContext(),
        }),
        (res) => {
          void this.processBoardPollResult(res);
        },
      );
    }

    this.trackAnalytics({
      type: "daemon.lifecycle",
      stage: replacedExistingDaemon ? "restarted" : "started",
      durationMs: Math.max(0, Date.now() - bootStartedAt),
      sessionCount: this.state.sessions.length,
    });
  }

  /**
   * Attaches a framing-safe stdio RPC peer (used by `hq2 daemon --stdio` over SSH).
   */
  attachStdioPeer(readable: NodeJS.ReadableStream, writable: NodeJS.WritableStream): NdjsonRpcPeer {
    const peer = new NdjsonRpcPeer(readable as import("node:stream").Readable, writable as import("node:stream").Writable, {
      role: "server",
      onRequest: (method, params) => this.handleRpcRequest(method, params),
    });
    this.clientPeers.add(peer);
    peer.onClose(() => {
      this.clientPeers.delete(peer);
    });
    peer.sendHandshake({
      version: HQ2_VERSION,
      protocolVersion: 1,
      pid: process.pid,
      platform: process.platform,
      hostAlias: this.hostAlias,
      capabilities: ["stdio-socket-bridge", "teleport-v1", "role.reconcileRemoteWakeup"],
    });
    return peer;
  }

  async shutdown(options?: { stopSessions?: boolean; reason?: string }): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const startedAt = Date.now();
    const reasonSuffix = options?.reason ? `, reason=${options.reason}` : "";
    this.log(
      "info",
      `hq2d shutting down (pid=${process.pid}${reasonSuffix}, stopSessions=${Boolean(options?.stopSessions)}, clients=${this.clientSockets.size})`,
    );

    const runStep = async (phase: string, fn: () => Promise<void>): Promise<void> => {
      const phaseStart = Date.now();
      const slowTimer = setTimeout(() => {
        this.log(
          "warn",
          `hq2d shutdown waiting on ${phase} (${Date.now() - phaseStart}ms elapsed)`,
        );
      }, 1_500);
      slowTimer.unref?.();
      try {
        await fn();
      } finally {
        clearTimeout(slowTimer);
      }
    };

    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.harnessRefreshTimer) {
      clearInterval(this.harnessRefreshTimer);
      this.harnessRefreshTimer = null;
    }
    for (const t of this.flushTimers.values()) clearTimeout(t);
    this.flushTimers.clear();
    for (const t of this.quotaStaggerTimers) clearTimeout(t);
    this.quotaStaggerTimers.clear();
    this.quotaManager.dispose();
    for (const waiter of this.notificationAuthWaiters.values()) {
      waiter("cancel");
    }
    this.notificationAuthWaiters.clear();
    this.pendingNotificationAuth.clear();
    this.boardRouter.stopPolling();

    // Snapshot client peers & sockets BEFORE disposing peers: `peer.onClose` removes the socket
    // from `this.clientSockets`, so disposing first without snapshotting left client sockets open
    // and hung `srv.close()` until every TUI disconnected (fable 983)!
    const peersToClose = [...this.clientPeers];
    const socketsToDestroy = [...this.clientSockets];
    this.clientPeers.clear();
    this.clientSockets.clear();
    for (const peer of peersToClose) {
      peer.dispose(new Error("hq2d shutting down"));
    }
    for (const sock of socketsToDestroy) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }

    if (options?.stopSessions) {
      await runStep("protocolManager.shutdownAll", () => this.protocolManager.shutdownAll());
      await runStep("tmux.killSessions", async () => {
        for (const session of this.state.sessions) {
          session.desiredState = "stopped";
          session.status = "stopped";
          await this.tmux.killSession(session.tmuxSession);
        }
      });
      this.saveState();
    } else {
      // Graceful daemon reload: stop protocol child runners without marking sessions crashed
      await runStep("protocolManager.stopSessions", async () => {
        await Promise.all(
          this.state.sessions.map((s) =>
            this.protocolManager.stopSession(s.id, { forAttach: true }),
          ),
        );
      });
    }

    for (const proxy of this.remoteProxies.values()) {
      proxy.dispose();
    }
    this.remoteProxies.clear();

    await runStep("pluginHost.shutdown", () => this.pluginHost.shutdown());
    await runStep("ide2Bridge.shutdown", () => this.ide2Bridge.shutdown());
    await runStep("artifactServer.close", () => this.artifactServer.close());
    await runStep("mcpServer.close", () => this.mcpServer.close());
    this.unsubPageCommentDeliveries?.();
    this.unsubPageCommentDeliveries = null;
    this.unsubPageDispatchIntents?.();
    this.unsubPageDispatchIntents = null;
    for (const timer of this.chatterFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.chatterFlushTimers.clear();
    this.pageAskBridge.dispose();
    this.clearExternalPageEventsRetryTimer();
    this.externalPageEventsAbort?.abort();
    this.externalPageEventsAbort = null;
    this.externalPageEventsKey = null;
    if (this.embeddedPageServer) {
      const pageSrv = this.embeddedPageServer;
      this.embeddedPageServer = null;
      await runStep("embeddedPageServer.close", () => pageSrv.close());
    }

    // Destroy any client socket that connected while async steps above were finishing.
    const latePeers = [...this.clientPeers];
    const lateSockets = [...this.clientSockets];
    this.clientPeers.clear();
    this.clientSockets.clear();
    for (const peer of latePeers) {
      peer.dispose(new Error("hq2d shutting down"));
    }
    for (const sock of lateSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await runStep("unixSocketServer.close", () =>
        new Promise<void>((resolveClose) => {
          const timer = setTimeout(() => {
            this.log("warn", "hq2d unixSocketServer.close() timed out after 2000ms; continuing exit");
            resolveClose();
          }, 2_000);
          timer.unref?.();
          srv.close(() => {
            clearTimeout(timer);
            resolveClose();
          });
        }),
      );
    }

    const paths = getHq2Paths(this.hq2Home);
    // Only unlink socket/pid if THIS process still owns hq2d.pid!
    // Otherwise a superseded daemon shutting down would delete the newer daemon's live socket.
    if (this.ownsPidFile && this.isPidFileOwnedBySelf()) {
      if (existsSync(paths.socketPath)) {
        try {
          unlinkSync(paths.socketPath);
        } catch {
          // ignore
        }
      }
      if (existsSync(paths.pidPath)) {
        try {
          unlinkSync(paths.pidPath);
        } catch {
          // ignore
        }
      }
    }
    this.ownsPidFile = false;
    this.flushAllPendingMessageAnalytics();
    this.trackAnalytics({
      type: "daemon.lifecycle",
      stage: "shutdown",
      durationMs: Math.max(0, Date.now() - startedAt),
      sessionCount: this.state.sessions.length,
    });
    this.log("info", `hq2d shutdown complete (pid=${process.pid}, ${Date.now() - startedAt}ms)`);
  }

  // --- Public RPC / Control Operations ---

  private readActivePendingUpgrade(): PendingUpgradeNotice | null {
    const notice = readPendingUpgradeNotice(this.hq2Home);
    if (!notice) return null;
    if (notice.buildId === this.buildId && !notice.serviceConfigChanged) return null;
    return notice;
  }

  getSnapshot(): DaemonSnapshot {
    const target = this.boardRouter.getResolvedTarget();
    const pendingUpgrade = this.readActivePendingUpgrade();
    this.lastPendingUpgradeKey = JSON.stringify(pendingUpgrade);
    return {
      daemonPid: process.pid,
      daemonBuildId: this.buildId,
      ...(pendingUpgrade ? { pendingUpgrade } : {}),
      hostAlias: this.hostAlias,
      sessions: this.getMergedSessions(),
      teams: this.getMergedTeams(),
      hosts: this.getHostRuntimeStates(),
      harnesses: this.cachedProbes,
      defaultHarness: this.config.defaultHarness,
      ide2Bin:
        this.launchIde2Bin ||
        process.env.HQ2_IDE2_BIN?.trim() ||
        (!this.previewMode ? this.preferenceIde2Bin : undefined) ||
        undefined,
      assistant: this.getAssistantSnapshot(),
      boardConfigured: target.configured && this.cachedBoardAuth?.state !== "error" && this.cachedBoardAuth?.state !== "unauthenticated" && this.cachedBoardAuth?.state !== "missing_cli",
      boardStatus: target.configured
        ? this.cachedBoardAuth?.boardName
          ? `${this.cachedBoardAuth.scope ? `${this.cachedBoardAuth.scope}/` : ""}${this.cachedBoardAuth.boardName}`
          : target.label
        : undefined,
      boardAuth: this.cachedBoardAuth,
      pendingNotificationAuthRequests: [...this.pendingNotificationAuth.values()],
      pendingWorkCleanups: this.getMergedPendingWorkCleanups(),
      ...(this.getAllHeldRoleMessages().length > 0
        ? { heldRoleMessages: this.getAllHeldRoleMessages() }
        : {}),
      ...(this.getUnresolvedInterruptedTurns().length > 0
        ? { interruptedTurns: this.getUnresolvedInterruptedTurns() }
        : {}),
      ...(this.getActiveChatterChannelNotices().length > 0
        ? { chatterChannelNotices: this.getActiveChatterChannelNotices() }
        : {}),
      pluginViews: this.pluginHost.getPluginViews(),
      plugins: this.pluginHost.listStatuses(),
      harnessQuotas: this.getMergedHarnessQuotas(),
      probingQuotaKeys: this.getMergedProbingQuotaKeys(),
      quotaConfig: {
        enabled: this.quotaManager.isEnabled(),
        warningThresholdPct: this.quotaManager.getWarningThresholdPct(),
        resetBufferSeconds: Math.round(this.quotaManager.getResetBufferMs() / 1000),
        notifyTeamChannel: this.quotaManager.shouldNotifyTeamChannel(),
        autoResumeOnReset: this.quotaManager.shouldAutoResumeOnReset(),
      },
      notificationsConfig: {
        enabled: this.config.notifications?.enabled !== false,
        provider: this.config.notifications?.provider,
        macosBanner: this.config.notifications?.macosBanner !== false,
        maxPerHour: this.config.notifications?.rateLimit?.maxPerHour ?? 5,
        ntfyServer: this.config.notifications?.ntfy?.server,
        ntfyTopic: this.config.notifications?.ntfy?.topic,
        hasToken: Boolean(this.config.notifications?.ntfy?.token),
      },
      boardPollIntervalMs: this.config.board?.pollIntervalMs ?? 2_000,
      chatterLimit: {
        maxWakeups: this.config.chatterLimit?.maxWakeups ?? 8,
        windowMs: this.config.chatterLimit?.windowMs ?? 5 * 60_000,
      },
      ...(this.config.callsigns?.length ? { callsigns: [...this.config.callsigns] } : {}),
      workspace: this.workspaceStore.getSnapshotState(),
      artifacts: this.getMergedArtifacts(),
      previewMode: this.previewMode || undefined,
      workspaceWarning: this.workspaceStore.loadWarning,
      ...(() => {
        const analyticsStatus = getAnalyticsStatus({
          hq2Home: this.hq2Home,
          configEnabled: this.config.analytics?.enabled,
        });
        return {
          analyticsEnabled: analyticsStatus.enabled,
          analyticsSource: analyticsStatus.source,
          analyticsEnvPinned: Boolean(analyticsStatus.envOverride),
        };
      })(),
      agyAutoApproveHq2Tools: this.config.agyAutoApproveHq2Tools !== false,
      ...(() => {
        const ms = this.config.mentionSuggestions;
        const thresholdRaw = ms?.threshold;
        const threshold =
          typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw)
            ? Math.max(0, Math.min(1, thresholdRaw))
            : DEFAULT_MENTION_SUGGESTIONS_THRESHOLD;
        const scope: MentionSuggestionsScope =
          ms?.scope === "all_only" ? "all_only" : DEFAULT_MENTION_SUGGESTIONS_SCOPE;
        const hasKey = this.hasJevKey();
        return {
          mentionSuggestionsEnabled: Boolean(ms?.enabled),
          mentionSuggestionsThreshold: threshold,
          mentionSuggestionsScope: scope,
          mentionSuggestionsHasKey: hasKey,
          supportsProvideEnv: true,
        };
      })(),
      ...(this.config.pairedHumanActorIds?.length
        ? { pairedHumanActorIds: [...this.config.pairedHumanActorIds] }
        : {}),
      ...(this.config.pairedHumanHandles?.length
        ? { pairedHumanHandles: [...this.config.pairedHumanHandles] }
        : {}),
      ...(this.config.trustedSyncPrincipals?.length
        ? { trustedSyncPrincipals: [...this.config.trustedSyncPrincipals] }
        : {}),
      ...(this.config.slackSyncedChannels?.length
        ? { slackSyncedChannels: [...this.config.slackSyncedChannels] }
        : {}),
      pluginApprovalsEnabled: this.config.pluginApprovalsEnabled !== false,
      ...(this.config.pluginApprovalTeamIds !== undefined
        ? { pluginApprovalTeamIds: [...this.config.pluginApprovalTeamIds] }
        : {}),
      ...(this.getMergedLocalSlackAssignments().length > 0
        ? { localSlackAssignments: this.getMergedLocalSlackAssignments() }
        : {}),
    };
  }

  private getMergedLocalSlackAssignments(): LocalSlackAssignmentSummary[] {
    const out: LocalSlackAssignmentSummary[] = [];
    for (const list of this.localPluginAssignments.values()) {
      out.push(...list);
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  /**
   * Routes a private assignment verdict strictly from its owning `callerSessionId` to the owning plugin
   * (never writing to Board, workspaceStore, or TUI clientPeers).
   */
  async replyToPrivateAssignment(params: {
    assignmentId: string;
    callerSessionId: string;
    text: string;
    deliveryId?: string;
  }): Promise<Record<string, unknown>> {
    const assignmentId = params.assignmentId.trim();
    const callerSessionId = params.callerSessionId.trim();
    const text = params.text.trim();
    if (!assignmentId) {
      throw new Error("assignment.reply requires a non-empty assignmentId.");
    }
    if (!callerSessionId) {
      throw new Error("assignment.reply requires a callerSessionId bound to an active session.");
    }
    if (!text) {
      throw new Error("assignment.reply requires non-empty reply text.");
    }

    let ownerPluginId: string | undefined;
    let found: LocalSlackAssignmentSummary | undefined;
    for (const [pluginId, list] of this.localPluginAssignments.entries()) {
      const match = list.find((a) => a.assignmentId === assignmentId);
      if (match) {
        ownerPluginId = pluginId;
        found = match;
        break;
      }
    }
    if (!found || !ownerPluginId) {
      throw new Error(`Private assignment "${assignmentId}" not found.`);
    }
    if (found.targetSessionId !== callerSessionId) {
      throw new Error(
        `Refused: session "${callerSessionId}" does not own private assignment "${assignmentId}".`,
      );
    }

    const deliveryId = params.deliveryId?.trim() || `verdict_${randomUUID().slice(0, 12)}`;
    // Strictly invoke owning plugin RPC (never touches Board, workspaceStore, or TUI broadcasts!)
    const res = await this.pluginHost.invokePluginRpc(
      ownerPluginId,
      "slack.deliverAssignmentVerdict",
      {
        assignmentId,
        sessionId: callerSessionId,
        text,
        deliveryId,
      },
    );
    return (res && typeof res === "object" ? (res as Record<string, unknown>) : { ok: true, deliveryId });
  }

  private getMergedPendingWorkCleanups(): PendingWorkCleanupRequest[] {
    const seen = new Set<string>();
    const out: PendingWorkCleanupRequest[] = [];
    for (const req of this.state.pendingWorkCleanups ?? []) {
      const host = req.host?.trim() || this.hostAlias;
      const key = `${host}:${req.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...req, host });
    }
    for (const [alias, snap] of this.remoteSnapshots.entries()) {
      for (const req of snap.pendingWorkCleanups ?? []) {
        const host = req.host && req.host !== "local" ? req.host : alias;
        const key = `${host}:${req.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...req, host });
      }
    }
    return out.sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
  }

  getMergedArtifacts(): import("../shared/artifacts.js").ArtifactSummary[] {
    const local = this.artifactStore.list().map((a) => ({
      ...a,
      originHost: a.originHost ?? this.hostAlias,
    }));
    const out: import("../shared/artifacts.js").ArtifactSummary[] = [...local];
    for (const [alias, snap] of this.remoteSnapshots.entries()) {
      for (const item of snap.artifacts ?? []) {
        const bareRef = item.ref.replace(/^[^:]+:/, "");
        const bareRevRef = item.latestRevisionRef.replace(/^[^:]+:/, "");
        // Always retain the connection alias on remote artifacts so open & Post route back to the
        // owning host even when the local Desk artifact store is empty (review 500 #1)!
        out.push({
          ...item,
          originHost: alias,
          ref: `${alias}:${bareRef}`,
          latestRevisionRef: `${alias}:${bareRevRef}`,
          ...(item.revisionCards?.length
            ? {
                revisionCards: item.revisionCards.map((rc) => ({
                  ...rc,
                  revisionRef: `${alias}:${rc.revisionRef.replace(/^[^:]+:/, "")}`,
                })),
              }
            : {}),
        });
      }
    }
    return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  buildWorkspaceRoutingContext(): WorkspaceRoutingContext {
    const ws = this.workspaceStore.getState();
    const authorizedHumanIds = new Set<string>();
    const addAuthorized = (raw?: string) => {
      const norm = normalizeHumanIdentity(raw);
      if (norm) authorizedHumanIds.add(norm);
    };
    addAuthorized(this.cachedBoardAuth?.vercelUserId);
    addAuthorized(this.cachedBoardAuth?.vercelUser);
    for (const id of this.config.pairedHumanActorIds ?? []) addAuthorized(id);
    for (const h of this.config.pairedHumanHandles ?? []) addAuthorized(h);
    const requireAuthorizedHuman = Boolean(
      (this.config.pairedHumanActorIds && this.config.pairedHumanActorIds.length > 0) ||
        (this.config.pairedHumanHandles && this.config.pairedHumanHandles.length > 0),
    );
    const trustedSyncPrincipals = new Set<string>();
    for (const p of this.config.trustedSyncPrincipals ?? []) {
      const norm = normalizeHumanIdentity(p);
      if (norm) trustedSyncPrincipals.add(norm);
    }
    return {
      groups: ws.groups,
      removedGroupChannels: ws.removedGroupChannels,
      pointPersonByConversation: ws.pointPersonByConversation,
      pointPersonRanking: ws.pointPersonRanking,
      removedThreadGuests: ws.removedThreadGuests,
      decisionThreadAuthors: ws.decisionThreadAuthors,
      authorizedHumanIds,
      requireAuthorizedHuman,
      ...(trustedSyncPrincipals.size > 0 ? { trustedSyncPrincipals } : {}),
      harnessQuotas: this.getMergedHarnessQuotas(),
      probingQuotaKeys: this.getMergedProbingQuotaKeys(),
      disconnectedHosts: this.getDisconnectedHostAliases(),
      deferRoleRoutingToHub: this.hostAlias !== "local",
      assistantSession: this.getAssistantSession(),
      onAmbiguousMention: (text) => this.broadcast({ type: "notice", level: "warn", text }),
      onGuestReinvited: (threadId, profile) => {
        this.workspaceStore.reinviteThreadGuest(threadId, profile);
      },
      onDecisionThreadRoot: (threadId, authorProfile) => {
        this.workspaceStore.recordDecisionThreadAuthor(threadId, authorProfile);
      },
      onWaitingRoleMessage: (item) => {
        this.enqueueHeldRoleMessage(item);
        const noticeText = this.buildUndeliveredRoleNotice(item.conversationId);
        this.broadcast({ type: "notice", level: "warn", text: noticeText });
        this.broadcastSnapshot();
      },
    };
  }

  private getMergedHarnessQuotas(): Record<string, HarnessQuotaState> {
    const merged: Record<string, HarnessQuotaState> = { ...this.quotaManager.getAllStates() };
    for (const [alias, snap] of this.remoteSnapshots.entries()) {
      const proxy = this.remoteProxies.get(alias);
      if (!proxy || proxy.state.status !== "connected") continue;
      for (const [, st] of Object.entries(snap.harnessQuotas ?? {})) {
        if (!st) continue;
        const effectiveHost = st.host === "local" ? alias : st.host;
        const key = harnessQuotaKey(effectiveHost, st.harness, st.bucket);
        merged[key] = { ...st, host: effectiveHost };
      }
    }
    return merged;
  }

  private getMergedProbingQuotaKeys(): string[] {
    const keys = new Set<string>(this.postResetProbing.keys());
    for (const [alias, snap] of this.remoteSnapshots.entries()) {
      const proxy = this.remoteProxies.get(alias);
      if (!proxy || proxy.state.status !== "connected") continue;
      for (const rawKey of snap.probingQuotaKeys ?? []) {
        if (!rawKey) continue;
        const remapped = rawKey.startsWith("local:") ? `${alias}:${rawKey.slice(6)}` : rawKey;
        keys.add(remapped);
      }
    }
    return [...keys];
  }

  private getDisconnectedHostAliases(): Set<string> {
    return collectDisconnectedHosts(this.getHostRuntimeStates());
  }

  private getConversationParticipantsAndOverride(conversationId: string): {
    participants: AgentSession[];
    overrideSessionId?: string;
    channel?: string;
    team?: Team;
    group?: import("../shared/workspace.js").GroupChat;
  } {
    const ws = this.workspaceStore.getState();
    const allSessions = this.getMergedSessions();
    const allTeams = this.getMergedTeams();
    const asst = this.getAssistantSession();

    if (conversationId.startsWith("team:")) {
      const teamId = conversationId.slice("team:".length);
      const team = allTeams.find((t) => t.id === teamId);
      const participants = allSessions.filter(
        (s) => s.teamId === teamId && s.kind !== "assistant" && s.kind !== "work",
      );
      return {
        participants,
        overrideSessionId: ws.pointPersonByConversation[conversationId],
        channel: team?.boardChannel,
        team,
      };
    }

    if (conversationId.startsWith("group:")) {
      const groupId = conversationId.slice("group:".length);
      const group = ws.groups.find((g) => g.id === groupId);
      const participants = group ? resolveGroupMemberSessions(group, allSessions, asst) : [];
      return {
        participants,
        overrideSessionId: ws.pointPersonByConversation[conversationId] ?? group?.pointPersonId,
        channel: group?.boardChannel,
        group,
      };
    }

    return { participants: [] };
  }

  resolvePointPersonForConversation(conversationId: string): ResolvedPointPerson {
    const ws = this.workspaceStore.getState();
    const { participants, overrideSessionId } = this.getConversationParticipantsAndOverride(conversationId);
    return resolveConversationPointPersonDetails({
      conversationId,
      participants,
      overrideSessionId,
      ranking: ws.pointPersonRanking,
      harnessQuotas: this.getMergedHarnessQuotas(),
      probingQuotaKeys: this.getMergedProbingQuotaKeys(),
      disconnectedHosts: this.getDisconnectedHostAliases(),
    });
  }

  private roleAssignmentKey(conversationId: string, sourceMessageId: string): string {
    return `${conversationId}::${sourceMessageId}`;
  }

  private isTerminalRoleAssignmentStatus(status?: RoleMessageAssignment["status"]): boolean {
    return status === "dispatched" || status === "uncertain";
  }

  private isSubmittingAssignmentLiveInFlight(
    key: string,
    assignment: RoleMessageAssignment,
  ): boolean {
    return (
      this.inFlightQueuedWakeupFlushes.has(assignment.sessionId) ||
      this.inFlightHeldMessageKeys.has(key) ||
      this.inFlightRoleSubmittingKeys.has(key)
    );
  }

  private removeRoleMessageFromAllSessionQueues(sourceMessageId: string): boolean {
    const cleanId = sourceMessageId.trim();
    if (!cleanId) return false;
    let removedAny = false;
    for (const session of this.state.sessions) {
      if (session.queuedWakeups.length === 0) continue;
      const nextQueue: WakeupEvent[] = [];
      let sessionChanged = false;
      for (const q of session.queuedWakeups) {
        if (q.messages && q.messages.length > 0) {
          const unsent = q.messages.filter((m) => m.id.trim() !== cleanId);
          if (unsent.length === q.messages.length) {
            nextQueue.push(q);
            continue;
          }
          sessionChanged = true;
          if (unsent.length > 0) {
            const latest = unsent[unsent.length - 1]!;
            nextQueue.push({
              ...q,
              messages: unsent.map((m) => ({ ...m })),
              count: unsent.length,
              messageId: latest.id,
              author: latest.author || q.author,
              summary: latest.text.replace(/\s+/g, " ").trim().slice(0, 140) || q.summary,
              receivedAt: latest.createdAt || q.receivedAt,
            });
          }
        } else if (q.messageId?.trim() === cleanId) {
          sessionChanged = true;
        } else {
          nextQueue.push(q);
        }
      }
      if (sessionChanged) {
        session.queuedWakeups = nextQueue;
        removedAny = true;
      }
    }
    return removedAny;
  }

  /**
   * Promotes any persisted `"submitting"` role-message assignment that is NOT backed by a live
   * in-flight send/flush in this process (i.e. left behind by an abrupt daemon crash / `SIGKILL`
   * after the write-ahead `"submitting"` checkpoint ran right before the native wire write) to
   * terminal `"uncertain"`, retires its queued/held copies, saves `state.json` FIRST, and clears
   * its `workspace.json` `roleDelivery` marker so restart recovery never duplicates it (A50@11).
   */
  private promoteInterruptedSubmittingAssignments(): boolean {
    const map = this.state.roleMessageAssignments;
    if (!map) return false;
    const promoted: Array<{ convId: string; msgId: string }> = [];
    const nowIso = new Date().toISOString();
    for (const [key, assignment] of Object.entries(map)) {
      if (assignment.status !== "submitting") continue;
      if (this.isSubmittingAssignmentLiveInFlight(key, assignment)) continue;
      assignment.status = "uncertain";
      assignment.updatedAt = nowIso;
      const sep = key.indexOf("::");
      if (sep > 0) {
        const convId = key.slice(0, sep);
        const msgId = key.slice(sep + 2);
        if (convId && msgId) {
          this.removeHeldRoleMessageById(convId, msgId);
          this.removeRoleMessageFromAllSessionQueues(msgId);
          promoted.push({ convId, msgId });
        }
      }
    }
    if (promoted.length === 0) return false;
    this.pruneRoleMessageAssignments();
    this.saveState();
    for (const { convId, msgId } of promoted) {
      this.workspaceStore.clearLocalMessageRoleDelivery(convId, msgId);
    }
    return true;
  }

  private markRoleWakeupsSubmitting(
    sessionId: string,
    events: readonly WakeupEvent[],
    remoteHandoffMeta?: Omit<PendingRemoteRoleHandoff, "event">,
  ): void {
    const assignments = (this.state.roleMessageAssignments ??= {});
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const event of events) {
      if (!event.addressedToRole || !event.roleConversationId) continue;
      const convId = event.roleConversationId;
      const pendingRemoteHandoff: PendingRemoteRoleHandoff | undefined = remoteHandoffMeta
        ? {
            ...remoteHandoffMeta,
            event: this.cloneWakeupEvent(event),
          }
        : undefined;
      for (const msgId of this.extractRoleWakeupMessageIds(event)) {
        const key = this.roleAssignmentKey(convId, msgId);
        const existing = assignments[key];
        if (this.isTerminalRoleAssignmentStatus(existing?.status)) {
          continue;
        }
        assignments[key] = {
          sessionId,
          status: "submitting",
          updatedAt: nowIso,
          ...(pendingRemoteHandoff ? { pendingRemoteHandoff } : {}),
        };
        changed = true;
      }
    }
    if (changed) {
      this.pruneRoleMessageAssignments();
      this.saveState();
    }
  }

  private remoteWakeupReceiptKey(sessionId: string, messageId: string): string {
    return `${sessionId}::${messageId}`;
  }

  private pruneRemoteWakeupReceipts(nowMs = Date.now()): void {
    const map = this.state.remoteWakeupReceipts;
    if (!map) return;
    let watermark = this.state.remoteWakeupReceiptWatermarkMs ?? 0;
    let changed = false;

    // 1. Evict receipts past their replay expiry window, advancing the monotonic watermark.
    for (const [k, v] of Object.entries(map)) {
      if (typeof v.expiresAtMs === "number" && nowMs > v.expiresAtMs) {
        if (typeof v.createdAtMs === "number" && v.createdAtMs > watermark) {
          watermark = v.createdAtMs;
        }
        delete map[k];
        changed = true;
      }
    }

    // 2. Enforce a generous safety ceiling (50,000) so burst traffic within the replay window
    //    (e.g. 502+ later messages before restart) NEVER evicts unacknowledged receipts; when
    //    the ceiling is exceeded, evict settled/acked entries first and advance the watermark.
    const SAFETY_CEILING = 50_000;
    const entries = Object.entries(map);
    if (entries.length > SAFETY_CEILING) {
      entries.sort((a, b) => {
        const aAck = a[1].acked ? 0 : 1;
        const bAck = b[1].acked ? 0 : 1;
        if (aAck !== bAck) return aAck - bAck;
        return (a[1].createdAtMs ?? 0) - (b[1].createdAtMs ?? 0);
      });
      const evictCount = entries.length - SAFETY_CEILING;
      for (const [evictedKey, evictedVal] of entries.slice(0, evictCount)) {
        if (typeof evictedVal.createdAtMs === "number" && evictedVal.createdAtMs > watermark) {
          watermark = evictedVal.createdAtMs;
        }
        delete map[evictedKey];
      }
      changed = true;
    }

    if (watermark > (this.state.remoteWakeupReceiptWatermarkMs ?? 0)) {
      this.state.remoteWakeupReceiptWatermarkMs = watermark;
      changed = true;
    }
    if (changed && Object.keys(map).length === 0) {
      delete this.state.remoteWakeupReceipts;
    }
  }

  private upsertRemoteWakeupReceipts(
    sessionId: string,
    event: WakeupEvent,
    messageIds: readonly string[],
    status: RemoteWakeupReceiptStatus,
    meta?: { handoffId?: string; createdAtMs?: number; expiresAtMs?: number },
  ): void {
    if (messageIds.length === 0) return;
    const receipts = (this.state.remoteWakeupReceipts ??= {});
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;
    for (const msgId of messageIds) {
      const key = this.remoteWakeupReceiptKey(sessionId, msgId);
      const existing = receipts[key];
      // Never downgrade a terminal `"accepted"` or `"uncertain"` receipt back to `"submitting"`/`"pre_prompt_failed"`.
      if (existing?.status === "accepted" && status !== "accepted") continue;
      if (existing?.status === "uncertain" && status !== "uncertain") continue;
      const createdAtMs =
        existing?.createdAtMs ??
        (typeof meta?.createdAtMs === "number" && meta.createdAtMs > 0 ? meta.createdAtMs : nowMs);
      const expiresAtMs =
        existing?.expiresAtMs ??
        (typeof meta?.expiresAtMs === "number" && meta.expiresAtMs > 0
          ? meta.expiresAtMs
          : createdAtMs + REMOTE_ROLE_HANDOFF_TTL_MS);
      receipts[key] = {
        sessionId,
        messageId: msgId,
        threadId: event.threadId,
        ...(meta?.handoffId ?? existing?.handoffId
          ? { handoffId: meta?.handoffId ?? existing?.handoffId }
          : {}),
        status,
        createdAtMs,
        expiresAtMs,
        updatedAt: nowIso,
        ...(existing?.acked ? { acked: true } : {}),
      };
      changed = true;
    }
    if (changed) {
      this.pruneRemoteWakeupReceipts(nowMs);
      this.saveState();
    }
  }

  private classifyStoredRemoteReceipt(
    sessionId: string,
    event: WakeupEvent,
    messageIds: readonly string[],
  ): "accepted" | "uncertain" | "pre_prompt_failed" | "missing" {
    if (messageIds.length === 0) return "missing";
    let sawPrePromptFailed = false;
    let allAccepted = true;
    let promotedSubmitting = false;

    for (const rawId of messageIds) {
      const cleanId = rawId.trim();
      if (!cleanId) continue;
      const key = this.remoteWakeupReceiptKey(sessionId, cleanId);
      const receipt = this.state.remoteWakeupReceipts?.[key];
      if (receipt) {
        if (receipt.status === "uncertain") return "uncertain";
        if (receipt.status === "submitting") {
          if (!this.inFlightRemoteWakeups.has(key)) {
            receipt.status = "uncertain";
            receipt.updatedAt = new Date().toISOString();
            promotedSubmitting = true;
          }
          if (promotedSubmitting) this.saveState();
          return "uncertain";
        }
        if (receipt.status === "pre_prompt_failed") {
          sawPrePromptFailed = true;
          allAccepted = false;
          continue;
        }
        if (receipt.status === "accepted") {
          continue;
        }
      }

      // Secondary local evidence when no durable `remoteWakeupReceipts` row exists yet:
      if (event.addressedToRole && event.roleConversationId) {
        const roleKey = this.roleAssignmentKey(event.roleConversationId, cleanId);
        const roleStatus = this.state.roleMessageAssignments?.[roleKey]?.status;
        if (roleStatus === "uncertain" || roleStatus === "submitting") {
          return "uncertain";
        }
        if (roleStatus === "dispatched") {
          continue;
        }
      }
      if (this.hasQueuedRoleMessageOnSession(sessionId, cleanId)) {
        continue;
      }
      if (this.teleportCoordinator.hasDeliveredId(sessionId, `board:${cleanId}`)) {
        continue;
      }
      allAccepted = false;
    }

    if (promotedSubmitting) this.saveState();
    if (allAccepted) return "accepted";
    if (sawPrePromptFailed) return "pre_prompt_failed";
    return "missing";
  }

  private async runGuardedRemoteWakeupAttempt(params: {
    sessionId: string;
    event: WakeupEvent;
    messageIds: readonly string[];
    customPromptText?: string;
    mirrorLocalRoot?: {
      conversationId: string;
      rootMessage: import("../shared/protocol.js").BoardMessage;
      messages?: import("../shared/protocol.js").BoardMessage[];
    };
    handoffId?: string;
    createdAtMs?: number;
    expiresAtMs?: number;
  }): Promise<{
    outcome: "accepted" | "pre_prompt_failed" | "uncertain";
    raw: {
      delivered: boolean;
      steered?: boolean;
      queued: boolean;
      uncertain?: boolean;
      rejected?: boolean;
      error?: string;
      alreadyClaimed?: "delivering" | "delivered" | "queued";
    };
  }> {
    const {
      sessionId,
      event,
      messageIds,
      customPromptText,
      mirrorLocalRoot,
      handoffId,
      createdAtMs,
      expiresAtMs,
    } = params;
    const primaryMsgId = messageIds[0]?.trim();
    const receiptKey = primaryMsgId ? this.remoteWakeupReceiptKey(sessionId, primaryMsgId) : null;
    const receiptMeta = { handoffId, createdAtMs, expiresAtMs };

    const exec = async () => {
      let writeStarted = false;
      try {
        const res = await this.sendWakeupToSession(
          sessionId,
          event,
          customPromptText,
          mirrorLocalRoot,
          {
            onBeforePromptWrite: () => {
              writeStarted = true;
              this.upsertRemoteWakeupReceipts(
                sessionId,
                event,
                messageIds,
                "submitting",
                receiptMeta,
              );
            },
          },
        );
        if (res.uncertain) {
          this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "uncertain", receiptMeta);
          return { outcome: "uncertain" as const, raw: res };
        }
        if (
          res.delivered ||
          res.steered ||
          res.queued ||
          res.rejected ||
          res.alreadyClaimed
        ) {
          this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "accepted", receiptMeta);
          return { outcome: "accepted" as const, raw: res };
        }
        if (writeStarted) {
          this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "uncertain", receiptMeta);
          return {
            outcome: "uncertain" as const,
            raw: { ...res, uncertain: true },
          };
        }
        this.upsertRemoteWakeupReceipts(
          sessionId,
          event,
          messageIds,
          "pre_prompt_failed",
          receiptMeta,
        );
        return { outcome: "pre_prompt_failed" as const, raw: res };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (writeStarted) {
          this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "uncertain", receiptMeta);
          return {
            outcome: "uncertain" as const,
            raw: { delivered: false, queued: false, uncertain: true, error: errMsg },
          };
        }
        this.upsertRemoteWakeupReceipts(
          sessionId,
          event,
          messageIds,
          "pre_prompt_failed",
          receiptMeta,
        );
        return {
          outcome: "pre_prompt_failed" as const,
          raw: { delivered: false, queued: false, error: errMsg },
        };
      }
    };

    if (!receiptKey) {
      return exec();
    }
    const promise = exec();
    this.inFlightRemoteWakeups.set(receiptKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightRemoteWakeups.get(receiptKey) === promise) {
        this.inFlightRemoteWakeups.delete(receiptKey);
      }
    }
  }

  /**
   * Remote `session.wakeup` RPC handler with explicit 4-state durable receipts and in-flight
   * deduplication (A50@13, A50@14).
   */
  private async handleRemoteWakeupRpc(params: {
    sessionId: string;
    event: WakeupEvent;
    customPromptText?: string;
    mirrorLocalRoot?: {
      conversationId: string;
      rootMessage: import("../shared/protocol.js").BoardMessage;
      messages?: import("../shared/protocol.js").BoardMessage[];
    };
    handoffId?: string;
    createdAtMs?: number;
    expiresAtMs?: number;
  }): Promise<{
    delivered: boolean;
    steered?: boolean;
    queued: boolean;
    uncertain?: boolean;
    rejected?: boolean;
    error?: string;
    alreadyClaimed?: "delivering" | "delivered" | "queued";
    ok?: boolean;
    accepted?: boolean;
    duplicate?: boolean;
    outcome?: "accepted" | "pre_prompt_failed" | "uncertain";
  }> {
    const { sessionId, event, customPromptText, mirrorLocalRoot, handoffId, createdAtMs, expiresAtMs } =
      params;
    const messageIds = this.extractRoleWakeupMessageIds(event);
    const primaryMsgId = messageIds[0]?.trim();
    const receiptKey = primaryMsgId ? this.remoteWakeupReceiptKey(sessionId, primaryMsgId) : null;

    if (receiptKey && this.inFlightRemoteWakeups.has(receiptKey)) {
      await this.inFlightRemoteWakeups.get(receiptKey);
    }

    const stored = this.classifyStoredRemoteReceipt(sessionId, event, messageIds);
    if (stored === "accepted") {
      this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "accepted", {
        handoffId,
        createdAtMs,
        expiresAtMs,
      });
      return {
        delivered: false,
        queued: false,
        alreadyClaimed: "delivered",
        ok: true,
        accepted: true,
        duplicate: true,
        outcome: "accepted",
      };
    }
    if (stored === "uncertain") {
      this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "uncertain", {
        handoffId,
        createdAtMs,
        expiresAtMs,
      });
      return {
        delivered: false,
        queued: false,
        uncertain: true,
        ok: true,
        outcome: "uncertain",
      };
    }

    const { outcome, raw } = await this.runGuardedRemoteWakeupAttempt({
      sessionId,
      event,
      messageIds,
      customPromptText,
      mirrorLocalRoot,
      handoffId,
      createdAtMs,
      expiresAtMs,
    });
    if (outcome === "accepted") {
      return {
        ...raw,
        ok: true,
        accepted: true,
        outcome: "accepted",
        ...(raw.alreadyClaimed ? { duplicate: true } : {}),
      };
    }
    if (outcome === "uncertain") {
      return {
        ...raw,
        uncertain: true,
        ok: true,
        outcome: "uncertain",
      };
    }
    return {
      ...raw,
      ok: true,
      outcome: "pre_prompt_failed",
    };
  }

  /**
   * Dedicated versioned `role.reconcileRemoteWakeup` RPC handler (A50@14):
   * - Awaits any in-flight attempt for `${sessionId}::${messageId}` before inspecting receipts.
   * - Returns explicit `{ ok: true, outcome: "accepted" | "pre_prompt_failed" | "uncertain" }`.
   * - Refuses replay when the receipt was evicted/expired past the watermark or TTL.
   * - Immediately performs ONE guarded retry when an awaited in-flight attempt ended in `"pre_prompt_failed"`.
   */
  private async handleReconcileRemoteWakeupRpc(params: {
    handoffId?: string;
    sessionId: string;
    event: WakeupEvent;
    customPromptText?: string;
    mirrorLocalRoot?: {
      conversationId: string;
      rootMessage: import("../shared/protocol.js").BoardMessage;
      messages?: import("../shared/protocol.js").BoardMessage[];
    };
    createdAtMs?: number;
    expiresAtMs?: number;
  }): Promise<{
    ok: true;
    outcome: "accepted" | "pre_prompt_failed" | "uncertain";
    duplicate?: boolean;
    reason?: string;
  }> {
    const {
      handoffId,
      sessionId,
      event,
      customPromptText,
      mirrorLocalRoot,
      createdAtMs,
      expiresAtMs,
    } = params;
    const messageIds = this.extractRoleWakeupMessageIds(event);
    const primaryMsgId = messageIds[0]?.trim();
    const receiptKey = primaryMsgId ? this.remoteWakeupReceiptKey(sessionId, primaryMsgId) : null;

    if (receiptKey && this.inFlightRemoteWakeups.has(receiptKey)) {
      await this.inFlightRemoteWakeups.get(receiptKey);
    }

    const stored = this.classifyStoredRemoteReceipt(sessionId, event, messageIds);
    if (stored === "accepted") {
      this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "accepted", {
        handoffId,
        createdAtMs,
        expiresAtMs,
      });
      return { ok: true, outcome: "accepted", duplicate: true };
    }
    if (stored === "uncertain") {
      this.upsertRemoteWakeupReceipts(sessionId, event, messageIds, "uncertain", {
        handoffId,
        createdAtMs,
        expiresAtMs,
      });
      return { ok: true, outcome: "uncertain" };
    }
    if (stored === "missing") {
      const watermark = this.state.remoteWakeupReceiptWatermarkMs ?? 0;
      const handoffCreatedAtMs = typeof createdAtMs === "number" ? createdAtMs : 0;
      const handoffExpiresAtMs =
        typeof expiresAtMs === "number" ? expiresAtMs : Number.POSITIVE_INFINITY;
      if (
        (watermark > 0 && handoffCreatedAtMs <= watermark) ||
        Date.now() > handoffExpiresAtMs
      ) {
        return { ok: true, outcome: "uncertain", reason: "receipt_window_expired" };
      }
    }

    const { outcome } = await this.runGuardedRemoteWakeupAttempt({
      sessionId,
      event,
      messageIds,
      customPromptText,
      mirrorLocalRoot,
      handoffId,
      createdAtMs,
      expiresAtMs,
    });
    return { ok: true, outcome };
  }

  private handleAckRemoteReceiptRpc(params: { key?: string }): { ok: true } {
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key && this.state.remoteWakeupReceipts?.[key]) {
      this.state.remoteWakeupReceipts[key]!.acked = true;
      this.pruneRemoteWakeupReceipts();
      this.saveState();
    }
    return { ok: true };
  }

  /**
   * Reconciles hub-side `"uncertain"` remote role handoffs when a remote host reconnects (A50@13, A50@14).
   * - Positive snapshot evidence (`session.queuedWakeups` contains `msgId` on a connected host)
   *   immediately settles the assignment to `"dispatched"` (even for older peers).
   * - Otherwise checks `proxy.hasCapability("role.reconcileRemoteWakeup")` and invokes the dedicated
   *   versioned `role.reconcileRemoteWakeup` RPC — NEVER falling back to legacy `session.wakeup`.
   * - Settles to `"dispatched"` ONLY on explicit `outcome === "accepted"`; preserves `"uncertain"`
   *   on `outcome === "uncertain"`, legacy peers, expired receipt windows, or transport failures.
   */
  private async reconcileUncertainRemoteRoleAssignments(
    alias?: string,
    proxyOverride?: RemoteHostProxy,
  ): Promise<boolean> {
    const map = this.state.roleMessageAssignments;
    if (!map) return false;
    const candidates = Object.entries(map).filter(([, a]) => {
      if (a.status !== "uncertain" || !a.pendingRemoteHandoff) return false;
      if (alias && a.pendingRemoteHandoff.host !== alias) return false;
      return true;
    });
    if (candidates.length === 0) return false;

    let changed = false;
    for (const [key] of candidates) {
      const live = this.state.roleMessageAssignments?.[key];
      if (!live || live.status !== "uncertain" || !live.pendingRemoteHandoff) continue;
      if (this.inFlightRemoteRoleReconciles.has(key)) continue;

      const handoff = live.pendingRemoteHandoff;
      const host = handoff.host;
      const proxy =
        alias && host === alias && proxyOverride ? proxyOverride : this.remoteProxies.get(host);
      if (!proxy || proxy.state.status !== "connected") continue;

      const sep = key.indexOf("::");
      const convId = sep > 0 ? key.slice(0, sep) : "";
      const msgId = sep > 0 ? key.slice(sep + 2) : "";
      if (!convId || !msgId) continue;

      const hasReconcileCap =
        typeof (proxy as { hasCapability?: unknown }).hasCapability === "function"
          ? (proxy as { hasCapability: (cap: string) => boolean }).hasCapability(
              "role.reconcileRemoteWakeup",
            )
          : true;

      const settleDispatched = () => {
        const current = this.state.roleMessageAssignments?.[key];
        if (!current) return;
        current.sessionId = handoff.sessionId;
        current.status = "dispatched";
        current.updatedAt = new Date().toISOString();
        delete current.pendingRemoteHandoff;
        this.removeHeldRoleMessageById(convId, msgId);
        this.saveState();
        this.workspaceStore.clearLocalMessageRoleDelivery(convId, msgId);
        changed = true;
        if (hasReconcileCap) {
          void proxy
            .call("role.ackRemoteReceipt", {
              key: this.remoteWakeupReceiptKey(handoff.sessionId, msgId),
            })
            .catch(() => {});
        }
      };

      // (a) Positive evidence in the fresh remote snapshot: target session already holds `msgId`
      //     in `queuedWakeups` (safe to settle even for older peers!).
      const snap = this.remoteSnapshots.get(host);
      const remoteSession = snap?.sessions.find((s) => s.id === handoff.sessionId);
      const hasPositiveSnapshotProof = Boolean(
        remoteSession?.queuedWakeups.some(
          (w) =>
            w.messageId?.trim() === msgId ||
            Boolean(w.messages?.some((m) => m.id?.trim() === msgId)),
        ),
      );
      if (hasPositiveSnapshotProof) {
        settleDispatched();
        continue;
      }

      // (b) Never replay an uncertain handoff via legacy `session.wakeup`, AND never replay
      //     via `role.reconcileRemoteWakeup` unless BOTH the peer advertised receipt support when
      //     the initial wakeup left the hub (`remoteReceiptCapableAtSend === true`) AND the
      //     current connection still advertises `role.reconcileRemoteWakeup` (A50@14, A50@15).
      if (handoff.remoteReceiptCapableAtSend !== true || !hasReconcileCap) {
        continue;
      }

      this.inFlightRemoteRoleReconciles.add(key);
      try {
        const res = await proxy.call<{
          ok?: boolean;
          outcome?: "accepted" | "pre_prompt_failed" | "uncertain";
          duplicate?: boolean;
          reason?: string;
        }>("role.reconcileRemoteWakeup", {
          handoffId: handoff.handoffId,
          sessionId: handoff.sessionId,
          event: handoff.event,
          customPromptText: handoff.customPromptText,
          mirrorLocalRoot: handoff.mirrorLocalRoot,
          createdAtMs: handoff.createdAtMs,
          expiresAtMs: handoff.expiresAtMs,
        });
        if (res?.ok === true && res.outcome === "accepted") {
          settleDispatched();
        }
        // For `outcome === "uncertain"` or `"pre_prompt_failed"`: keep `status: "uncertain"` and
        // retain `pendingRemoteHandoff` (never falsely promote to `"dispatched"`!).
      } catch {
        // Unsupported method on legacy peer or transport failure: NEVER fall back to
        // `session.wakeup`; keep `status: "uncertain"` and retain `pendingRemoteHandoff`.
      } finally {
        this.inFlightRemoteRoleReconciles.delete(key);
      }
    }

    if (changed) {
      this.broadcastSnapshot();
    }
    return changed;
  }

  private pruneRoleMessageAssignments(): void {
    const map = this.state.roleMessageAssignments;
    if (!map) return;
    const entries = Object.entries(map);
    if (entries.length <= 500) return;
    entries.sort((a, b) => {
      const aPending = a[1].pendingRemoteHandoff ? 1 : 0;
      const bPending = b[1].pendingRemoteHandoff ? 1 : 0;
      if (aPending !== bPending) return aPending - bPending;
      return a[1].updatedAt.localeCompare(b[1].updatedAt);
    });
    const evictCount = entries.length - 500;
    for (const [evictedKey, evictedVal] of entries.slice(0, evictCount)) {
      if (this.isTerminalRoleAssignmentStatus(evictedVal.status)) {
        const sep = evictedKey.indexOf("::");
        if (sep > 0) {
          const convId = evictedKey.slice(0, sep);
          const msgId = evictedKey.slice(sep + 2);
          if (convId && msgId) {
            this.workspaceStore.clearLocalMessageRoleDelivery(convId, msgId);
          }
        }
      }
    }
    const trimmed: Record<string, RoleMessageAssignment> = {};
    for (const [k, v] of entries.slice(evictCount)) {
      trimmed[k] = v;
    }
    this.state.roleMessageAssignments = trimmed;
  }

  private isRoleAssigneeCurrentlyEligible(sessionId: string): boolean {
    const session = this.getMergedSessions().find((s) => s.id === sessionId) ??
      (this.getAssistantSession()?.id === sessionId ? this.getAssistantSession() : undefined);
    if (!session || session.desiredState !== "running" || session.status === "stopped") {
      return false;
    }
    const avail = isSessionUnavailableForPointPerson(session, {
      harnessQuotas: this.getMergedHarnessQuotas(),
      probingQuotaKeys: this.getMergedProbingQuotaKeys(),
      disconnectedHosts: this.getDisconnectedHostAliases(),
    });
    return !avail.unavailable;
  }

  private extractRoleWakeupMessageIds(event: WakeupEvent): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (raw?: string) => {
      const clean = raw?.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    };
    if (event.messages?.length) {
      for (const m of event.messages) add(m.id);
    }
    add(event.messageId);
    return ids;
  }

  private reserveRoleWakeup(
    sessionId: string,
    event: WakeupEvent,
  ): { allowed: boolean; event: WakeupEvent; reservedKeys: string[] } {
    if (!event.addressedToRole || !event.roleConversationId) {
      return { allowed: true, event, reservedKeys: [] };
    }
    const convId = event.roleConversationId;
    const rawIds = this.extractRoleWakeupMessageIds(event);
    if (rawIds.length === 0) {
      return { allowed: true, event, reservedKeys: [] };
    }

    const assignments = (this.state.roleMessageAssignments ??= {});
    const allowedIds = new Set<string>();
    const reservedKeys: string[] = [];
    const nowIso = new Date().toISOString();

    for (const msgId of rawIds) {
      const key = this.roleAssignmentKey(convId, msgId);
      const existing = assignments[key];
      if (this.isTerminalRoleAssignmentStatus(existing?.status)) {
        continue;
      }
      if (existing?.status === "submitting") {
        if (!this.isSubmittingAssignmentLiveInFlight(key, existing)) {
          this.promoteInterruptedSubmittingAssignments();
        }
        continue;
      }
      if (
        existing?.status === "reserved" &&
        existing.sessionId !== sessionId &&
        this.isRoleAssigneeCurrentlyEligible(existing.sessionId)
      ) {
        continue;
      }
      assignments[key] = {
        sessionId,
        status: "reserved",
        updatedAt: nowIso,
      };
      allowedIds.add(msgId);
      reservedKeys.push(key);
    }

    if (allowedIds.size === 0) {
      return { allowed: false, event, reservedKeys: [] };
    }

    this.pruneRoleMessageAssignments();
    this.saveState();

    if (allowedIds.size === rawIds.length) {
      return { allowed: true, event, reservedKeys };
    }

    const filteredMessages = event.messages?.filter(
      (m) => !m.id?.trim() || allowedIds.has(m.id.trim()),
    );
    const filteredEvent: WakeupEvent = {
      ...event,
      messageId:
        event.messageId?.trim() && allowedIds.has(event.messageId.trim())
          ? event.messageId
          : filteredMessages?.[0]?.id,
      ...(filteredMessages ? { messages: filteredMessages } : {}),
    };
    return { allowed: true, event: filteredEvent, reservedKeys };
  }

  private markRoleWakeupDispatched(
    sessionId: string,
    event: WakeupEvent,
    status: "dispatched" | "uncertain" = "dispatched",
  ): void {
    if (!event.addressedToRole || !event.roleConversationId) return;
    const convId = event.roleConversationId;
    const rawIds = this.extractRoleWakeupMessageIds(event);
    if (rawIds.length === 0) return;

    const assignments = (this.state.roleMessageAssignments ??= {});
    const nowIso = new Date().toISOString();
    for (const msgId of rawIds) {
      const key = this.roleAssignmentKey(convId, msgId);
      if (!(assignments[key]?.status === "dispatched" && status === "uncertain")) {
        const preservedHandoff =
          status === "uncertain" ? assignments[key]?.pendingRemoteHandoff : undefined;
        assignments[key] = {
          sessionId,
          status,
          updatedAt: nowIso,
          ...(preservedHandoff ? { pendingRemoteHandoff: preservedHandoff } : {}),
        };
      }
      this.removeHeldRoleMessageById(convId, msgId);
    }
    this.pruneRoleMessageAssignments();
    // Persist terminal `"dispatched"` / `"uncertain"` receipt (+ held-queue retirement) to
    // `state.json` FIRST BEFORE clearing the `workspace.json` `roleDelivery` marker so a crash
    // between the two stores can never replay an already-submitted message (A50@7, A50@10).
    this.saveState();
    for (const msgId of rawIds) {
      this.workspaceStore.clearLocalMessageRoleDelivery(convId, msgId);
    }
  }

  private releaseRoleReservationIfUnstarted(
    sessionId: string,
    event: WakeupEvent,
    options?: { includeSubmitting?: boolean },
  ): void {
    if (!event.addressedToRole || !event.roleConversationId || !this.state.roleMessageAssignments) {
      return;
    }
    const convId = event.roleConversationId;
    const rawIds = this.extractRoleWakeupMessageIds(event);
    let dirty = false;
    for (const msgId of rawIds) {
      const key = this.roleAssignmentKey(convId, msgId);
      const existing = this.state.roleMessageAssignments[key];
      if (
        existing &&
        existing.sessionId === sessionId &&
        (existing.status === "reserved" ||
          (options?.includeSubmitting === true && existing.status === "submitting"))
      ) {
        delete this.state.roleMessageAssignments[key];
        dirty = true;
      }
    }
    if (dirty) {
      this.saveState();
    }
  }

  private demoteSubmittingBackToReserved(sessionId: string, event: WakeupEvent): void {
    if (!event.addressedToRole || !event.roleConversationId || !this.state.roleMessageAssignments) {
      return;
    }
    const convId = event.roleConversationId;
    const rawIds = this.extractRoleWakeupMessageIds(event);
    const nowIso = new Date().toISOString();
    let dirty = false;
    for (const msgId of rawIds) {
      const key = this.roleAssignmentKey(convId, msgId);
      const existing = this.state.roleMessageAssignments[key];
      if (existing && existing.sessionId === sessionId && existing.status === "submitting") {
        existing.status = "reserved";
        existing.updatedAt = nowIso;
        dirty = true;
      }
    }
    if (dirty) {
      this.saveState();
    }
  }

  private isRemoteSessionId(sessionId: string): boolean {
    if (this.state.sessions.some((s) => s.id === sessionId)) return false;
    if (this.getAssistantSession()?.id === sessionId) return false;
    return true;
  }

  private hasQueuedRoleMessageOnSession(sessionId: string, sourceMessageId: string): boolean {
    const cleanId = sourceMessageId.trim();
    if (!cleanId) return false;
    const matchesWakeup = (w: WakeupEvent) =>
      w.messageId?.trim() === cleanId ||
      Boolean(w.messages?.some((m) => m.id?.trim() === cleanId));

    const localSession = this.state.sessions.find((s) => s.id === sessionId);
    if (localSession) {
      return localSession.queuedWakeups.some(matchesWakeup);
    }
    for (const snap of this.remoteSnapshots.values()) {
      const remoteSession = snap.sessions.find((s) => s.id === sessionId);
      if (remoteSession) {
        return remoteSession.queuedWakeups.some(matchesWakeup);
      }
    }
    return false;
  }

  private buildHeldRoleMessagesForWakeup(event: WakeupEvent): HeldRoleMessage[] {
    if (!event.addressedToRole || !event.roleConversationId) return [];
    const convId = event.roleConversationId.trim();
    if (!convId) return [];
    const nowIso = new Date().toISOString();
    const items: HeldRoleMessage[] = [];
    if (event.messages && event.messages.length > 0) {
      for (const m of event.messages) {
        const msgId = m.id?.trim();
        if (!msgId) continue;
        items.push({
          id: randomUUID(),
          conversationId: convId,
          channel: event.channel,
          threadId: event.threadId,
          sourceMessageId: msgId,
          author: m.author || event.author || "human",
          summary: m.text.replace(/\s+/g, " ").trim().slice(0, 220) || event.summary,
          text: m.text,
          createdAt: m.createdAt || event.receivedAt || nowIso,
          receivedAt: event.receivedAt || nowIso,
          isHuman: event.isHuman ?? true,
        });
      }
    } else if (event.messageId?.trim()) {
      items.push({
        id: randomUUID(),
        conversationId: convId,
        channel: event.channel,
        threadId: event.threadId,
        sourceMessageId: event.messageId.trim(),
        author: event.author || "human",
        summary: event.summary,
        text: event.summary,
        createdAt: event.receivedAt || nowIso,
        receivedAt: event.receivedAt || nowIso,
        isHuman: event.isHuman ?? true,
      });
    }
    return items;
  }

  private stageHeldRoleMessageInMemory(item: HeldRoleMessage): boolean {
    const convId = item.conversationId.trim();
    const sourceId = item.sourceMessageId.trim();
    if (!convId || !sourceId) return false;

    const key = this.roleAssignmentKey(convId, sourceId);
    const existingAssignment = this.state.roleMessageAssignments?.[key];
    if (this.isTerminalRoleAssignmentStatus(existingAssignment?.status)) {
      return false;
    }
    if (existingAssignment?.status === "submitting") {
      if (!this.isSubmittingAssignmentLiveInFlight(key, existingAssignment)) {
        this.promoteInterruptedSubmittingAssignments();
      }
      return false;
    }
    if (
      existingAssignment?.status === "reserved" &&
      this.isRoleAssigneeCurrentlyEligible(existingAssignment.sessionId) &&
      this.hasQueuedRoleMessageOnSession(existingAssignment.sessionId, sourceId)
    ) {
      return false;
    }

    const queues = (this.state.unassignedRoleQueue ??= {});
    const list = (queues[convId] ??= []);
    if (list.some((x) => x.sourceMessageId === sourceId)) {
      return false;
    }
    list.push(item);
    return true;
  }

  private removeHeldRoleMessageById(convId: string, sourceMessageId: string): boolean {
    const cleanConv = convId.trim();
    const cleanId = sourceMessageId.trim();
    const queues = this.state.unassignedRoleQueue;
    if (!queues || !cleanConv || !cleanId) return false;
    const currentList = queues[cleanConv];
    if (!currentList || currentList.length === 0) {
      if (currentList) delete queues[cleanConv];
      if (Object.keys(queues).length === 0) delete this.state.unassignedRoleQueue;
      return false;
    }
    const remaining = currentList.filter((item) => item.sourceMessageId !== cleanId);
    if (remaining.length === currentList.length) return false;
    if (remaining.length === 0) {
      delete queues[cleanConv];
    } else {
      queues[cleanConv] = remaining;
    }
    if (Object.keys(queues).length === 0) {
      delete this.state.unassignedRoleQueue;
    }
    return true;
  }

  private retireHeldRoleMessagesForWakeup(event: WakeupEvent): boolean {
    if (!event.addressedToRole || !event.roleConversationId || !this.state.unassignedRoleQueue) {
      return false;
    }
    const convId = event.roleConversationId.trim();
    const ids = this.extractRoleWakeupMessageIds(event);
    if (ids.length === 0) return false;
    let removedAny = false;
    for (const id of ids) {
      if (this.removeHeldRoleMessageById(convId, id)) {
        removedAny = true;
      }
    }
    if (removedAny) {
      this.saveState();
    }
    return removedAny;
  }

  /**
   * Reconstructs write-ahead `HeldRoleMessage` entries from persisted `workspace.json` local
   * messages carrying `roleDelivery` that have not yet been marked `"dispatched"` (nor already
   * queued on an eligible session / present in `unassignedRoleQueue`). Covers crashes between
   * `workspace.json` save and `state.json` save (A50@6).
   */
  private hydrateUnassignedLocalRoleMessages(): boolean {
    let hydrated = this.promoteInterruptedSubmittingAssignments();
    const localConvs = this.workspaceStore.getState().localConversations;
    for (const [convId, store] of Object.entries(localConvs)) {
      if (!convId.startsWith("team:") && !convId.startsWith("group:")) continue;
      if (this.workspaceStore.isGroupRemoved(convId)) continue;
      for (const msg of store.messages) {
        if (!msg.roleDelivery) continue;
        if (msg.by?.profile) continue;
        const targetConvId = msg.roleDelivery.conversationId?.trim() || convId;
        const key = this.roleAssignmentKey(targetConvId, msg.id);
        if (this.inFlightHeldMessageKeys.has(key)) continue;
        // If `state.json` already recorded terminal `"dispatched"` or `"uncertain"`, finish
        // cleaning up the `workspace.json` marker and any lingering held copy without ever
        // redelivering (A50@7, A50@10).
        if (this.isTerminalRoleAssignmentStatus(this.state.roleMessageAssignments?.[key]?.status)) {
          this.workspaceStore.clearLocalMessageRoleDelivery(targetConvId, msg.id);
          if (this.removeHeldRoleMessageById(targetConvId, msg.id)) {
            hydrated = true;
          }
          continue;
        }
        const added = this.stageHeldRoleMessageInMemory({
          id: randomUUID(),
          conversationId: targetConvId,
          channel: msg.roleDelivery.channel || msg.channel,
          threadId: msg.threadId ?? msg.parentId ?? msg.id,
          sourceMessageId: msg.id,
          author: msg.by?.name || "you",
          summary: msg.text.slice(0, 140),
          text: msg.text,
          createdAt: msg.createdAt,
          receivedAt: msg.createdAt,
          isHuman: true,
        });
        if (added) hydrated = true;
      }
    }
    if (hydrated) {
      this.saveState();
    }
    return hydrated;
  }

  private retainUnacceptedRoleWakeupInHeldQueue(sessionId: string, event: WakeupEvent): boolean {
    if (!event.addressedToRole || !event.roleConversationId) return false;
    // Roll back any unstarted `"reserved"` assignment (never `"dispatched"`) before re-holding.
    this.releaseRoleReservationIfUnstarted(sessionId, event);
    const items = this.buildHeldRoleMessagesForWakeup(event);
    let retained = false;
    for (const item of items) {
      if (this.enqueueHeldRoleMessage(item)) {
        retained = true;
      }
    }
    return retained;
  }

  enqueueHeldRoleMessage(item: HeldRoleMessage): boolean {
    if (!this.stageHeldRoleMessageInMemory(item)) return false;
    this.saveState();
    this.broadcastSnapshot();
    return true;
  }

  getHeldRoleQueue(conversationId: string): HeldRoleMessage[] {
    return [...(this.state.unassignedRoleQueue?.[conversationId] ?? [])];
  }

  private extractUnstartedRoleWakeupsToHeldQueue(onlySessionIds?: ReadonlySet<string>): boolean {
    const quotas = this.getMergedHarnessQuotas();
    const probingKeys = this.getMergedProbingQuotaKeys();
    const disconnectedHosts = this.getDisconnectedHostAliases();
    let changed = this.promoteInterruptedSubmittingAssignments();

    for (const session of this.state.sessions) {
      if (onlySessionIds && !onlySessionIds.has(session.id)) continue;
      if (this.inFlightQueuedWakeupFlushes.has(session.id)) continue;
      if (session.queuedWakeups.length === 0) continue;

      const unavailable =
        session.desiredState !== "running" ||
        session.status === "stopped" ||
        isSessionUnavailableForPointPerson(session, {
          harnessQuotas: quotas,
          probingQuotaKeys: probingKeys,
          disconnectedHosts,
        }).unavailable;
      if (!unavailable) continue;

      const keep: WakeupEvent[] = [];
      for (const w of session.queuedWakeups) {
        if (!w.addressedToRole || !w.roleConversationId) {
          keep.push(w);
          continue;
        }
        const convId = w.roleConversationId;
        const snippets =
          w.messages && w.messages.length > 0
            ? w.messages
            : w.messageId
              ? [
                  {
                    id: w.messageId,
                    author: w.author ?? "human",
                    createdAt: w.receivedAt,
                    text: w.summary,
                  },
                ]
              : [];

        const dispatchedSnippets: typeof snippets = [];
        const unstartedSnippets: typeof snippets = [];
        for (const snippet of snippets) {
          const key = this.roleAssignmentKey(convId, snippet.id);
          const assignment = this.state.roleMessageAssignments?.[key];
          if (
            this.isTerminalRoleAssignmentStatus(assignment?.status) ||
            assignment?.status === "submitting"
          ) {
            dispatchedSnippets.push(snippet);
          } else {
            unstartedSnippets.push(snippet);
            if (assignment && assignment.sessionId === session.id && assignment.status === "reserved") {
              delete this.state.roleMessageAssignments![key];
            }
            this.claimedBoardDeliveries.delete(`${session.id}\0${snippet.id}`);
          }
        }

        if (unstartedSnippets.length === 0 && snippets.length > 0) {
          keep.push(w);
          continue;
        }

        if (dispatchedSnippets.length > 0) {
          keep.push({
            ...w,
            messageId: dispatchedSnippets[dispatchedSnippets.length - 1]?.id,
            messages: dispatchedSnippets,
            count: dispatchedSnippets.length,
          });
        }

        changed = true;
        const queues = (this.state.unassignedRoleQueue ??= {});
        const heldList = (queues[convId] ??= []);
        for (const snippet of unstartedSnippets) {
          if (heldList.some((h) => h.sourceMessageId === snippet.id)) continue;
          heldList.push({
            id: randomUUID(),
            conversationId: convId,
            channel: w.channel,
            threadId: w.threadId,
            sourceMessageId: snippet.id,
            author: snippet.author,
            summary: snippet.text.trim().slice(0, 140),
            text: snippet.text.trim(),
            createdAt: snippet.createdAt,
            receivedAt: w.receivedAt,
            isHuman: w.isHuman !== false,
          });
        }
      }

      if (keep.length !== session.queuedWakeups.length) {
        session.queuedWakeups = keep;
        changed = true;
      }
    }

    if (changed) {
      this.saveState();
    }
    return changed;
  }

  async reconcileRoleAssignmentsAndHeldQueue(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.roleReconcileInFlight) {
      this.roleReconcilePending = true;
      return;
    }
    this.roleReconcileInFlight = true;
    try {
      do {
        this.roleReconcilePending = false;
        let stateChanged = this.promoteInterruptedSubmittingAssignments();
        if (await this.reconcileUncertainRemoteRoleAssignments()) {
          stateChanged = true;
        }
        if (this.extractUnstartedRoleWakeupsToHeldQueue()) {
          stateChanged = true;
        }
        if (this.hydrateUnassignedLocalRoleMessages()) {
          stateChanged = true;
        }

        // Update tracked effective point person map so future outages detect transitions cleanly
        for (const team of this.getMergedTeams()) {
          const cid = teamConversationId(team.id);
          const det = this.resolvePointPersonForConversation(cid);
          if (det.effective && !det.isFallback) {
            this.lastEffectivePointPersonByConv.set(cid, det.effective.id);
          }
        }

        // Reconcile unresolved mid-turn crash recovery records (R3) even when `unassignedRoleQueue` is empty.
        if (await this.reconcileInterruptedTurns()) {
          stateChanged = true;
        }

        const convIds = Object.keys(this.state.unassignedRoleQueue ?? {});
        if (convIds.length === 0) {
          if (stateChanged) {
            this.saveState();
            this.broadcastSnapshot();
          }
          continue;
        }

        for (const convId of convIds) {
          const liveInitial = this.state.unassignedRoleQueue?.[convId];
          if (!liveInitial || liveInitial.length === 0) {
            if (this.state.unassignedRoleQueue && convId in this.state.unassignedRoleQueue) {
              delete this.state.unassignedRoleQueue[convId];
              stateChanged = true;
            }
            continue;
          }

          if (this.workspaceStore.isGroupRemoved(convId)) {
            delete this.state.unassignedRoleQueue![convId];
            stateChanged = true;
            continue;
          }

          const details = this.resolvePointPersonForConversation(convId);
          const target = details.effective;
          if (!target) continue;

          // Snapshot items to process in this pass and ALWAYS mutate the live queue by ID
          // (`removeHeldRoleMessageById`), never via a pre-await array alias (A50@6).
          const snapshot = [...liveInitial];
          for (const item of snapshot) {
            const triedTargets = new Set<string>();
            while (true) {
              const currentQueue = this.state.unassignedRoleQueue?.[convId];
              if (!currentQueue || !currentQueue.some((h) => h.sourceMessageId === item.sourceMessageId)) {
                break;
              }

              // Re-check target eligibility before each attempt in case it changed mid-drain
              const liveDetails = this.resolvePointPersonForConversation(convId);
              const liveTarget = liveDetails.effective;
              if (!liveTarget || triedTargets.has(liveTarget.id)) break;
              triedTargets.add(liveTarget.id);

              const key = this.roleAssignmentKey(convId, item.sourceMessageId);
              if (this.inFlightHeldMessageKeys.has(key)) {
                break;
              }
              const existing = this.state.roleMessageAssignments?.[key];
              if (this.isTerminalRoleAssignmentStatus(existing?.status)) {
                if (this.removeHeldRoleMessageById(convId, item.sourceMessageId)) {
                  stateChanged = true;
                }
                break;
              }
              if (existing?.status === "submitting") {
                if (!this.isSubmittingAssignmentLiveInFlight(key, existing)) {
                  if (this.promoteInterruptedSubmittingAssignments()) {
                    stateChanged = true;
                  }
                }
                break;
              }
              // A `"reserved"` entry is NOT proof of delivery — only prune if another eligible
              // session ALREADY holds a durable copy in its `queuedWakeups`. Otherwise atomically
              // reassign the unacknowledged reservation to the newly resolved `liveTarget`.
              if (
                existing?.status === "reserved" &&
                existing.sessionId !== liveTarget.id &&
                this.isRoleAssigneeCurrentlyEligible(existing.sessionId) &&
                this.hasQueuedRoleMessageOnSession(existing.sessionId, item.sourceMessageId)
              ) {
                if (this.removeHeldRoleMessageById(convId, item.sourceMessageId)) {
                  stateChanged = true;
                }
                break;
              }

              // Keep `item` durable in `unassignedRoleQueue[convId]` on disk alongside the
              // `"reserved"` assignment until `sendWakeupToSession` acknowledges delivery/queueing!
              const assignments = (this.state.roleMessageAssignments ??= {});
              assignments[key] = {
                sessionId: liveTarget.id,
                status: "reserved",
                updatedAt: new Date().toISOString(),
              };
              this.pruneRoleMessageAssignments();
              this.inFlightHeldMessageKeys.add(key);
              this.saveState();

              const event: WakeupEvent = {
                id: randomUUID(),
                threadId: item.threadId,
                channel: item.channel,
                reason: "human_reply",
                summary: item.summary,
                author: item.author,
                messageId: item.sourceMessageId,
                messages: [
                  {
                    id: item.sourceMessageId,
                    author: item.author,
                    createdAt: item.createdAt,
                    text: item.text,
                  },
                ],
                isHuman: item.isHuman,
                receivedAt: item.receivedAt,
                addressedToRole: true,
                roleConversationId: convId,
              };

              let mirrorLocalRoot:
                | { conversationId: string; rootMessage: BoardMessage; messages: BoardMessage[] }
                | undefined;
              if (item.threadId.startsWith("local_")) {
                const foundThread = this.workspaceStore.findLocalThread(item.threadId);
                if (foundThread) {
                  const targetMsg =
                    foundThread.thread.root.id === item.sourceMessageId
                      ? foundThread.thread.root
                      : foundThread.thread.replies.find((r) => r.id === item.sourceMessageId);
                  if (targetMsg) {
                    mirrorLocalRoot = {
                      conversationId: convId,
                      rootMessage: foundThread.thread.root,
                      messages:
                        targetMsg.id === foundThread.thread.root.id
                          ? [foundThread.thread.root]
                          : [foundThread.thread.root, targetMsg],
                    };
                  }
                }
              }

              let sendRes:
                | {
                    delivered: boolean;
                    steered?: boolean;
                    queued: boolean;
                    uncertain?: boolean;
                    rejected?: boolean;
                    alreadyClaimed?: "delivering" | "delivered" | "queued";
                  }
                | undefined;
              try {
                sendRes = await this.sendWakeupToSession(
                  liveTarget.id,
                  event,
                  undefined,
                  mirrorLocalRoot,
                );
              } catch {
                sendRes = undefined;
              } finally {
                this.inFlightHeldMessageKeys.delete(key);
              }

              if (sendRes?.uncertain) {
                // Post-submission uncertain outcome: record terminal `"uncertain"` receipt and retire
                // from the held queue so the post is never duplicated onto another agent.
                this.markRoleWakeupDispatched(liveTarget.id, event, "uncertain");
                if (this.removeHeldRoleMessageById(convId, item.sourceMessageId)) {
                  stateChanged = true;
                }
                this.saveState();
                break;
              }

              const accepted = Boolean(
                sendRes &&
                  (sendRes.delivered || sendRes.queued || sendRes.alreadyClaimed || sendRes.rejected),
              );
              if (!accepted) {
                // Target failed before accepting delivery — release reservation and keep item durable in queue.
                // If the failed target is now unavailable and another covering alternate exists, retry immediately!
                this.releaseRoleReservationIfUnstarted(liveTarget.id, event);
                this.saveState();
                const nextDetails = this.resolvePointPersonForConversation(convId);
                if (nextDetails.effective && !triedTargets.has(nextDetails.effective.id)) {
                  continue;
                }
                break;
              }

              // Delivery/queueing acknowledged: mark dispatched when delivered/rejected OR when a
              // remote daemon accepted durable queue ownership, then remove ONLY this ID from live queue!
              if (
                sendRes?.delivered ||
                sendRes?.rejected ||
                sendRes?.alreadyClaimed === "delivered" ||
                (sendRes?.queued && this.isRemoteSessionId(liveTarget.id))
              ) {
                this.markRoleWakeupDispatched(liveTarget.id, event);
              }
              if (this.removeHeldRoleMessageById(convId, item.sourceMessageId)) {
                stateChanged = true;
              }
              this.saveState();
              break;
            }
          }
        }

        if (this.state.unassignedRoleQueue && Object.keys(this.state.unassignedRoleQueue).length === 0) {
          delete this.state.unassignedRoleQueue;
          stateChanged = true;
        }

        if (stateChanged) {
          this.saveState();
          this.broadcastSnapshot();
        }
      } while (this.roleReconcilePending && !this.shuttingDown);
    } finally {
      this.roleReconcileInFlight = false;
    }
  }

  private getUnresolvedInterruptedTurns(): InterruptedTurnRecord[] {
    return (this.state.interruptedTurns ?? []).filter((r) => !r.resolvedAt);
  }

  private hasUnresolvedInterruptedTurn(conversationId: string, sourceMessageId: string): boolean {
    return (this.state.interruptedTurns ?? []).some(
      (r) =>
        !r.resolvedAt &&
        r.conversationId === conversationId &&
        r.sourceMessageId === sourceMessageId,
    );
  }

  private resolveConversationIdForWakeup(session: AgentSession, event: WakeupEvent): string {
    if (event.roleConversationId?.trim()) {
      return event.roleConversationId.trim();
    }
    const normChannel = normalizeChannel(event.channel);
    if (normChannel) {
      const team = this.getMergedTeams().find(
        (t) => normalizeChannel(t.boardChannel) === normChannel,
      );
      if (team) return teamConversationId(team.id);
      const group = this.workspaceStore
        .getState()
        .groups.find((g) => normalizeChannel(g.boardChannel) === normChannel);
      if (group) return groupConversationId(group.id);
    }
    if (session.teamId) return teamConversationId(session.teamId);
    return standaloneConversationId(session.id);
  }

  private buildActiveAcceptedTurn(
    session: AgentSession,
    event: WakeupEvent,
    channel: string,
    threadId: string,
  ): ActiveAcceptedTurn {
    const lastMsg = event.messages?.[event.messages.length - 1];
    const sourceMessageId =
      event.messageId?.trim() || lastMsg?.id?.trim() || event.id;
    const summary =
      event.summary?.trim() || lastMsg?.text?.trim().slice(0, 140) || "";
    return {
      conversationId: this.resolveConversationIdForWakeup(session, event),
      channel,
      threadId,
      sourceMessageId,
      summary,
      startedAt: new Date().toISOString(),
    };
  }

  /**
   * Batch I R24: records a natively steered message inside the running `activeAcceptedTurn`
   * (updating `summary` via the fair-share 500-char combiner) so a mid-turn crash/restart keeps
   * every accepted message identifiable in ONE Activity item.
   */
  private attachSteeredMessageToActiveTurn(
    session: AgentSession,
    sourceMessageId: string,
    rawSummary: string,
  ): boolean {
    const turn = session.activeAcceptedTurn;
    const summary = rawSummary.trim().slice(0, 500);
    if (!turn || !summary) return false;
    const baseSummary = (turn.baseSummary ?? turn.summary).trim();
    turn.baseSummary = baseSummary;
    const steered = (turn.steeredMessages ??= []);
    if (steered.some((m) => m.sourceMessageId === sourceMessageId)) return false;
    steered.push({
      sourceMessageId,
      summary,
      attachedAt: new Date().toISOString(),
      ...(turn.replied ? { priorReplied: true } : {}),
    });
    // A new steered input supersedes any earlier reply posted during this turn (A106@2 #1).
    turn.replied = false;
    turn.summary = formatCombinedTurnSummary(
      [baseSummary, ...steered.map((m) => m.summary)],
      500,
      "; ",
    );
    return true;
  }

  /**
   * Batch I R24: removes a previously attached steered message from `activeAcceptedTurn` when
   * the native steer was refused/rejected before writing (or fell back to queueing).
   * Restores `turn.replied` if this was the latest steer and prior completion evidence existed.
   */
  private removeSteeredMessageFromActiveTurn(
    session: AgentSession,
    sourceMessageId: string,
  ): boolean {
    const turn = session.activeAcceptedTurn;
    if (!turn?.steeredMessages?.length) return false;
    const idx = turn.steeredMessages.findIndex((m) => m.sourceMessageId === sourceMessageId);
    if (idx < 0) return false;
    const wasLatest = idx === turn.steeredMessages.length - 1;
    const [removed] = turn.steeredMessages.splice(idx, 1);
    if (wasLatest && !turn.replied && removed?.priorReplied) {
      turn.replied = true;
    }
    const baseSummary = (turn.baseSummary ?? "").trim();
    if (turn.steeredMessages.length === 0) {
      delete turn.steeredMessages;
      turn.summary = baseSummary.slice(0, 500);
    } else {
      turn.summary = formatCombinedTurnSummary(
        [baseSummary, ...turn.steeredMessages.map((m) => m.summary)],
        500,
        "; ",
      );
    }
    return true;
  }

  /** Returns all currently unresolved direct `InterruptedTurnRecord`s for `sessionId`. */
  private getUnresolvedDirectInterruptedTurns(sessionId: string): InterruptedTurnRecord[] {
    return (this.state.interruptedTurns ?? []).filter(
      (r) => !r.resolvedAt && r.kind === "direct" && r.originalSessionId === sessionId,
    );
  }

  /**
   * Batch I R25: prepends ONE concise single-line context note to the first explicit operator
   * follow-up that resolves unresolved direct `InterruptedTurnRecord`(s) on `sessionId`, so the
   * agent knows its prior turn was interrupted and inspects prior state before continuing.
   * Returns `prompt` verbatim when there are no unresolved direct interrupted items.
   */
  private formatDirectInterruptedFollowUpPrompt(sessionId: string, prompt: string): string {
    const unresolved = this.getUnresolvedDirectInterruptedTurns(sessionId);
    if (unresolved.length === 0) return prompt;
    const seen = new Set<string>();
    const summaries: string[] = [];
    for (const rec of unresolved) {
      const normalized = rec.summary.replace(/\s+/g, " ").trim();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        summaries.push(normalized);
      }
    }
    const excerpt = formatCombinedTurnSummary(summaries, 240, "; ");
    const reason = unresolved.some((r) => r.daemonInterrupted) ? " by an hq2 restart" : "";
    const note = excerpt
      ? `[hq2 note: your previous turn ("${excerpt}") was interrupted${reason}; inspect its state before continuing.]`
      : `[hq2 note: your previous turn was interrupted${reason}; inspect its state before continuing.]`;
    return `${note}\n\n${prompt}`;
  }

  /**
   * Batch H N1b + Batch I R24/R25: prepares durable `activeAcceptedTurn` bookkeeping for an
   * operator direct send (`hq2 send` with no sender session, a human composer message, or
   * explicit `session.steer`). Returns `null` for agent / automated traffic, empty text, and
   * ephemeral work or assistant sessions (which have their own interruption handling).
   *
   * `onBeforePromptWrite` runs right before the prompt reaches the runner (never for queued sends):
   * - Starting a fresh turn (`!session.activeAcceptedTurn`): records the direct turn, resolves
   *   any earlier interrupted direct turn on this session (the operator has followed up), and
   *   saves immediately.
   * - Steering into a running turn (`session.activeAcceptedTurn` already set): attaches this
   *   message to `activeAcceptedTurn.steeredMessages` (fair-share 500-char summary) and saves
   *   immediately so a mid-turn crash/restart keeps every accepted message visible (R24).
   * `rollbackSteer` and `settle` undo only this message's bookkeeping when rejected/refused
   * before writing (or when a steer fell back to queueing).
   */
  private prepareDirectAcceptedTurn(
    session: AgentSession,
    input: string,
    options?: { source?: import("../shared/protocol.js").UserMessageSource; directTurnSummary?: string },
  ): {
    meta: { sourceMessageId: string; summary: string };
    formatFreshTurnPrompt: (text: string) => string;
    formatSteerPrompt: (text: string) => string;
    onBeforePromptWrite: () => void;
    rollbackSteer: () => void;
    settle: (res?: {
      queued?: boolean;
      steered?: boolean;
      accepted?: boolean;
      rejected?: boolean;
      dispatchOutcome?: string;
    }) => void;
  } | null {
    const isOperatorDirect =
      options?.source?.kind === "human" || typeof options?.directTurnSummary === "string";
    if (!isOperatorDirect || session.kind === "work" || session.kind === "assistant") return null;
    const summary = (options?.directTurnSummary ?? input).trim().slice(0, 500);
    if (!summary) return null;
    const sourceMessageId = `direct:${randomUUID()}`;
    let attachedMode: "new" | "steered" | null = null;
    let resolvedRecordIds: string[] = [];
    const rollbackSteer = () => {
      if (attachedMode !== "steered") return;
      attachedMode = null;
      const removed = this.removeSteeredMessageFromActiveTurn(session, sourceMessageId);
      const restored = resolvedRecordIds.length
        ? this.restoreResolvedInterruptedTurns(resolvedRecordIds)
        : false;
      resolvedRecordIds = [];
      if (removed || restored) {
        this.saveState();
        if (restored) this.broadcastSnapshot();
      }
    };
    const formatFollowUp = (text: string) =>
      this.formatDirectInterruptedFollowUpPrompt(session.id, text);
    return {
      meta: { sourceMessageId, summary },
      formatFreshTurnPrompt: formatFollowUp,
      formatSteerPrompt: formatFollowUp,
      onBeforePromptWrite: () => {
        if (attachedMode === "steered") {
          rollbackSteer();
        }
        if (!session.activeAcceptedTurn) {
          attachedMode = "new";
          session.activeAcceptedTurn = {
            kind: "direct",
            conversationId: `direct:${session.id}`,
            channel: "",
            threadId: "",
            sourceMessageId,
            summary,
            baseSummary: summary,
            startedAt: new Date().toISOString(),
          };
          resolvedRecordIds = this.resolveDirectInterruptedTurnsForSession(session.id);
          this.saveState();
          if (resolvedRecordIds.length > 0) this.broadcastSnapshot();
        } else {
          attachedMode = "steered";
          this.attachSteeredMessageToActiveTurn(session, sourceMessageId, summary);
          // A fresh human message steered into a running turn (e.g. during a restoredFromBoot
          // queue drain) is still an explicit operator follow-up (A106@2 #2 / Fable #288 #2).
          resolvedRecordIds = this.resolveDirectInterruptedTurnsForSession(session.id);
          this.saveState();
          if (resolvedRecordIds.length > 0) this.broadcastSnapshot();
        }
      },
      rollbackSteer,
      settle: (res) => {
        if (!attachedMode) return;
        if (attachedMode === "steered") {
          const steerDidNotStick =
            !res ||
            res.rejected === true ||
            res.queued === true ||
            ((res.dispatchOutcome === "pre_prompt_failed" || res.accepted === false) &&
              !res.steered);
          if (steerDidNotStick) {
            rollbackSteer();
          }
          return;
        }
        const failedBeforeWrite =
          !res ||
          res.rejected === true ||
          ((res.dispatchOutcome === "pre_prompt_failed" || res.accepted === false) &&
            !res.queued &&
            !res.steered);
        if (failedBeforeWrite) {
          attachedMode = null;
          let changed = false;
          if (session.activeAcceptedTurn?.sourceMessageId === sourceMessageId) {
            session.activeAcceptedTurn = undefined;
            changed = true;
          }
          const restored = resolvedRecordIds.length
            ? this.restoreResolvedInterruptedTurns(resolvedRecordIds)
            : false;
          resolvedRecordIds = [];
          if (changed || restored) {
            this.saveState();
            if (restored) this.broadcastSnapshot();
          }
        }
      },
    };
  }

  private recordInterruptedTurnIfNeeded(
    session: AgentSession,
    opts?: { uncertainDispatch?: boolean; daemonInterrupted?: boolean; manualInspectOnly?: boolean },
  ): InterruptedTurnRecord | null {
    const activeTurn = session.activeAcceptedTurn;
    if (!activeTurn) return null;
    session.activeAcceptedTurn = undefined;
    if (activeTurn.replied) return null;
    const isDirect = activeTurn.kind === "direct";
    const remoteHost = this.isSessionHostLocal(session) ? undefined : session.host;
    const latestSourceMessageId = this.getLatestAcceptedInputId(activeTurn);
    const existing = (this.state.interruptedTurns ?? []).find(
      (r) =>
        !r.resolvedAt &&
        r.conversationId === activeTurn.conversationId &&
        r.sourceMessageId === activeTurn.sourceMessageId,
    );
    if (existing) {
      if (latestSourceMessageId !== activeTurn.sourceMessageId) {
        existing.latestSourceMessageId = latestSourceMessageId;
        existing.summary = activeTurn.summary;
      }
      if (opts?.uncertainDispatch) existing.uncertainDispatch = true;
      if (opts?.daemonInterrupted) {
        existing.daemonInterrupted = true;
        // A recovery turn that hq2d itself cut short (second restart): keep the ONE Activity item
        // and its claim, and never re-send another recovery prompt automatically.
        if (activeTurn.recoveryRecordId === existing.id && existing.claimedBySessionId) {
          existing.recoveryUncertain = true;
        }
      }
      if (opts?.manualInspectOnly || isDirect) existing.manualInspectOnly = true;
      return existing;
    }

    // Capture progress recorded in transcript between turn start and crash (Fable #144).
    let toolCallCount: number | undefined;
    let lastOutputAt: string | undefined;
    try {
      const startedMs = Date.parse(activeTurn.startedAt);
      const transcript =
        typeof this.protocolManager?.getTranscript === "function"
          ? this.protocolManager.getTranscript(session, 200)
          : undefined;
      if (transcript && Array.isArray(transcript.items)) {
        let tools = 0;
        let latestMs = -Infinity;
        let latestTs: string | undefined;
        for (const item of transcript.items) {
          const tsMs = item.timestamp ? Date.parse(item.timestamp) : NaN;
          if (Number.isFinite(startedMs) && Number.isFinite(tsMs) && tsMs < startedMs) {
            continue;
          }
          if (item.kind === "tool") {
            tools += 1;
          }
          if (item.kind !== "user" && item.timestamp) {
            const cmp = Number.isFinite(tsMs) ? tsMs : 0;
            if (cmp >= latestMs) {
              latestMs = cmp;
              latestTs = item.timestamp;
            }
          }
        }
        toolCallCount = tools;
        lastOutputAt = latestTs;
      }
    } catch {
      // Best-effort transcript inspection; never block crash persistence.
    }

    const record: InterruptedTurnRecord = {
      id: randomUUID(),
      ...(isDirect ? { kind: "direct" as const } : {}),
      conversationId: activeTurn.conversationId,
      channel: activeTurn.channel,
      threadId: activeTurn.threadId,
      sourceMessageId: activeTurn.sourceMessageId,
      ...(latestSourceMessageId !== activeTurn.sourceMessageId
        ? { latestSourceMessageId }
        : {}),
      originalSessionId: session.id,
      originalSessionName: session.name,
      summary: activeTurn.summary,
      crashedAt: new Date().toISOString(),
      ...(opts?.uncertainDispatch ? { uncertainDispatch: true } : {}),
      ...(toolCallCount !== undefined ? { toolCallCount } : {}),
      ...(lastOutputAt ? { lastOutputAt } : {}),
      ...(opts?.daemonInterrupted ? { daemonInterrupted: true } : {}),
      ...(opts?.manualInspectOnly || isDirect ? { manualInspectOnly: true } : {}),
      ...(remoteHost ? { remoteHost } : {}),
    };
    const list = (this.state.interruptedTurns ??= []);
    list.push(record);
    this.pruneInterruptedTurns();
    return record;
  }

  private pruneInterruptedTurns(): void {
    const list = this.state.interruptedTurns;
    if (!list || list.length <= 100) return;
    const unresolved = list.filter((r) => !r.resolvedAt);
    const resolved = list.filter((r) => Boolean(r.resolvedAt)).slice(-50);
    this.state.interruptedTurns = [...unresolved, ...resolved];
  }

  /** True when `session` runs on this host (not on a remote SSH host). */
  private isSessionHostLocal(session: Pick<AgentSession, "host">): boolean {
    return !session.host || session.host === "local" || session.host === this.hostAlias;
  }

  /**
   * Batch H N1b: confirmed-completion evidence for an accepted turn that survived a daemon stop.
   * `replied` is set durably by `markThreadReplyPosted`; for local workspace threads the reply may
   * have reached `workspace.json` just before hq2d died without `state.json` catching up, so the
   * local thread is checked for a reply authored by the session at/after the turn started.
   */
  private hasConfirmedReplyForAcceptedTurn(session: AgentSession, turn: ActiveAcceptedTurn): boolean {
    if (turn.replied) return true;
    if (turn.kind === "direct" || !turn.threadId) return false;
    const found = this.workspaceStore.findLocalThread(turn.threadId);
    if (!found) return false;
    const lastSteer = turn.steeredMessages?.[turn.steeredMessages.length - 1];
    const latestSourceId = lastSteer?.sourceMessageId ?? turn.sourceMessageId;
    const latestInputIdx = found.thread.replies.findIndex((m) => m.id === latestSourceId);
    let cutoffMs = Date.parse(turn.startedAt);
    for (const s of turn.steeredMessages ?? []) {
      const ms = s.attachedAt ? Date.parse(s.attachedAt) : NaN;
      if (Number.isFinite(ms) && (!Number.isFinite(cutoffMs) || ms > cutoffMs)) {
        cutoffMs = ms;
      }
    }
    const profile = session.boardProfile?.toLowerCase();
    return found.thread.replies.some((m, idx) => {
      const local = m as { sessionId?: string };
      const byThisSession =
        local.sessionId === session.id ||
        (Boolean(profile) && m.by?.profile?.toLowerCase() === profile);
      if (!byThisSession) return false;
      // When the latest accepted input is stored in `found.thread.replies`, rely on stored
      // message order first so same-millisecond timestamp ties never conflate an earlier reply
      // with a reply posted after the steered correction (A106@2 #1 / Astra #290).
      if (latestInputIdx >= 0) {
        return idx > latestInputIdx;
      }
      const createdMs = Date.parse(m.createdAt);
      if (lastSteer) {
        return Number.isFinite(cutoffMs) && Number.isFinite(createdMs) && createdMs >= cutoffMs;
      }
      return !Number.isFinite(cutoffMs) || !Number.isFinite(createdMs) || createdMs >= cutoffMs;
    });
  }

  /**
   * Batch H N1b: settles an accepted turn whose runner is known to be gone (local protocol child
   * died with hq2d, or a local tmux pane vanished). Confirmed completion clears it with zero
   * Activity items; otherwise it becomes ONE `interrupted_turn` record (never replayed).
   * Returns true when state changed.
   */
  private settleOrphanedAcceptedTurnOnBoot(session: AgentSession): boolean {
    const turn = session.activeAcceptedTurn;
    if (!turn) return false;
    if (this.hasConfirmedReplyForAcceptedTurn(session, turn)) {
      session.activeAcceptedTurn = undefined;
      return true;
    }
    this.recordInterruptedTurnIfNeeded(session, { daemonInterrupted: true });
    return true;
  }

  /**
   * Batch H N1b: a direct (operator) turn's interrupted record stays visible until the operator
   * starts/completes a follow-up turn on that session or resolves it explicitly.
   * Returns the resolved record IDs so definite pre-write failures can restore them cleanly.
   */
  private resolveDirectInterruptedTurnsForSession(sessionId: string): string[] {
    const resolvedIds: string[] = [];
    const now = new Date().toISOString();
    for (const rec of this.state.interruptedTurns ?? []) {
      if (!rec.resolvedAt && rec.kind === "direct" && rec.originalSessionId === sessionId) {
        rec.resolvedAt = now;
        resolvedIds.push(rec.id);
      }
    }
    if (resolvedIds.length > 0) this.pruneInterruptedTurns();
    return resolvedIds;
  }

  /** Restores previously resolved `InterruptedTurnRecord`s when a follow-up failed before write. */
  private restoreResolvedInterruptedTurns(recordIds: string[]): boolean {
    if (recordIds.length === 0) return false;
    const wanted = new Set(recordIds);
    let changed = false;
    for (const rec of this.state.interruptedTurns ?? []) {
      if (wanted.has(rec.id) && rec.resolvedAt) {
        rec.resolvedAt = undefined;
        changed = true;
      }
    }
    return changed;
  }

  /** Operator dismissal of an `interrupted_turn` Activity item (Batch H N1b). */
  resolveInterruptedTurn(recordId: string): { resolved: boolean } {
    const rec = (this.state.interruptedTurns ?? []).find((r) => r.id === recordId && !r.resolvedAt);
    if (!rec) return { resolved: false };
    rec.resolvedAt = new Date().toISOString();
    rec.recoveryUncertain = undefined;
    this.pruneInterruptedTurns();
    this.saveState();
    this.broadcastSnapshot();
    return { resolved: true };
  }

  /**
   * Batch H N1b (Astra #231): when a remote host's snapshot arrives (e.g. after the local daemon
   * restarted and reconnected), settle accepted turns this daemon tracks for that host's sessions.
   * A reply observed => clear with zero Activity items and zero recovery prompts. A crashed/missing
   * remote session, or a finished one with no reply observed, => ONE inspect-only item; the work
   * is never offered to a covering teammate (a missing Board reply alone is not evidence).
   */
  private reconcileRemoteAcceptedTurns(alias: string, snap: DaemonSnapshot): void {
    let changed = false;
    for (const session of this.state.sessions) {
      if (this.isSessionHostLocal(session) || session.host !== alias) continue;
      const turn = session.activeAcceptedTurn;
      if (!turn) continue;
      if (turn.replied) {
        session.activeAcceptedTurn = undefined;
        changed = true;
        continue;
      }
      const remote = (snap.sessions ?? []).find((s) => s.id === session.id);
      const remoteStatus = remote?.status as string | undefined;
      if (
        remote &&
        (remoteStatus === "working" ||
          remoteStatus === "waiting_for_input" ||
          remoteStatus === "needs_permission" ||
          remoteStatus === "quota_limited")
      ) {
        continue; // still running remotely; keep waiting
      }
      if (remote?.activeAcceptedTurn?.sourceMessageId === turn.sourceMessageId && remote.activeAcceptedTurn.replied) {
        session.activeAcceptedTurn = undefined;
        changed = true;
        continue;
      }
      this.recordInterruptedTurnIfNeeded(session, { daemonInterrupted: true, manualInspectOnly: true });
      changed = true;
    }
    if (changed) {
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  /** Returns the ID of the latest accepted input (initial message or latest steer) on `turn`. */
  private getLatestAcceptedInputId(turn: ActiveAcceptedTurn): string {
    const steered = turn.steeredMessages;
    return steered && steered.length > 0
      ? steered[steered.length - 1]!.sourceMessageId
      : turn.sourceMessageId;
  }

  private markThreadReplyPosted(
    threadId: string,
    authorSessionId?: string,
    opts?: {
      coveredInputId?: string | null;
      preExistingInterruptedInputById?: Map<string, string>;
    },
  ): void {
    const cleanTid = threadId.trim();
    if (!cleanTid) return;
    let dirty = false;
    const hasBoundInput = Boolean(opts && "coveredInputId" in opts);
    if (authorSessionId) {
      const session = this.state.sessions.find((s) => s.id === authorSessionId);
      const turn = session?.activeAcceptedTurn;
      if (session && turn?.threadId === cleanTid) {
        const latestInputId = this.getLatestAcceptedInputId(turn);
        if (!hasBoundInput || opts?.coveredInputId === latestInputId) {
          if (!this.isSessionHostLocal(session)) {
            // Remote turn (Astra #231): the observed reply is the confirmed completion; nothing
            // local will ever emit a completion status for it.
            session.activeAcceptedTurn = undefined;
          } else {
            turn.replied = true;
          }
          dirty = true;
        } else if (typeof opts?.coveredInputId === "string" && turn.steeredMessages?.length) {
          // A newer steered input arrived while this reply acknowledgement was in flight
          // (A106@3 #1): keep `turn.replied = false` so the newer input stays recoverable,
          // and record `priorReplied` on the following steer so rollback preserves completion.
          if (turn.sourceMessageId === opts.coveredInputId) {
            turn.steeredMessages[0]!.priorReplied = true;
            dirty = true;
          } else {
            const idx = turn.steeredMessages.findIndex(
              (m) => m.sourceMessageId === opts.coveredInputId,
            );
            if (idx >= 0 && idx + 1 < turn.steeredMessages.length) {
              turn.steeredMessages[idx + 1]!.priorReplied = true;
              dirty = true;
            }
          }
        }
      }
    }
    const now = new Date().toISOString();
    for (const rec of this.state.interruptedTurns ?? []) {
      if (!rec.resolvedAt && rec.threadId === cleanTid) {
        // Only the turn's active owner (claimed recovery owner, or original owner if unclaimed)
        // resolves the interrupted turn; unrelated peer comments must NEVER clear it (A102@1).
        // When a hosted reply's ack arrives late after a native exit, only settle records that
        // already existed when the reply began OR whose latest accepted input matches what this
        // reply covered (A106@4).
        const expectedOwnerId = rec.claimedBySessionId ?? rec.originalSessionId;
        if (authorSessionId && authorSessionId === expectedOwnerId) {
          const recLatestInputId = rec.latestSourceMessageId ?? rec.sourceMessageId;
          const coversRecord =
            !hasBoundInput ||
            opts?.preExistingInterruptedInputById?.get(rec.id) === recLatestInputId ||
            (typeof opts?.coveredInputId === "string" &&
              opts.coveredInputId === recLatestInputId);
          if (coversRecord) {
            rec.resolvedAt = now;
            rec.recoveryUncertain = undefined;
            dirty = true;
          }
        }
      }
    }
    if (dirty) {
      this.pruneInterruptedTurns();
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  private formatInterruptedTurnRecoveryPrompt(
    record: InterruptedTurnRecord,
    recoverySession: AgentSession,
  ): string {
    const ch = record.channel.startsWith("#") ? record.channel : `#${record.channel}`;
    const isSameOwner = recoverySession.id === record.originalSessionId;
    const whoLine = record.uncertainDispatch
      ? isSameOwner
        ? `You (${record.originalSessionName}) may have received message ${record.sourceMessageId} in thread ${record.threadId} (${ch}) before losing confirmation and crashing mid-turn.`
        : `Teammate ${record.originalSessionName} may have received message ${record.sourceMessageId} in thread ${record.threadId} (${ch}) before losing confirmation and crashing mid-turn.`
      : record.daemonInterrupted
        ? isSameOwner
          ? `You (${record.originalSessionName}) previously accepted message ${record.sourceMessageId} in thread ${record.threadId} (${ch}); hq2d stopped mid-turn (restart or crash) before you posted a reply.`
          : `Teammate ${record.originalSessionName} previously accepted message ${record.sourceMessageId} in thread ${record.threadId} (${ch}); hq2d stopped mid-turn (restart or crash) before a reply was posted.`
        : isSameOwner
          ? `You (${record.originalSessionName}) previously accepted message ${record.sourceMessageId} in thread ${record.threadId} (${ch}) and crashed mid-turn before posting a reply.`
          : `Teammate ${record.originalSessionName} previously accepted message ${record.sourceMessageId} in thread ${record.threadId} (${ch}) and crashed mid-turn before posting a reply.`;
    const progressLine =
      record.toolCallCount !== undefined && record.toolCallCount > 0
        ? record.lastOutputAt
          ? `Recorded progress before crash: ${record.toolCallCount} tool call${record.toolCallCount === 1 ? "" : "s"} (last output ${record.lastOutputAt}).`
          : `Recorded progress before crash: ${record.toolCallCount} tool call${record.toolCallCount === 1 ? "" : "s"}.`
        : record.lastOutputAt
          ? `Recorded progress before crash: 0 tool calls (last output ${record.lastOutputAt}).`
          : record.toolCallCount !== undefined
            ? "Recorded progress before crash: 0 tool calls recorded before exit."
            : "";
    return [
      "[hq2 mid-turn crash recovery handoff]",
      whoLine,
      !record.uncertainDispatch && record.summary ? `Original request summary: ${record.summary}` : "",
      progressLine,
      "",
      "IMPORTANT: Do NOT blindly re-run the original request or repeat durable side effects that may already have completed.",
      `1. Inspect thread ${record.threadId} (e.g. \`hq2 board read ${record.threadId}\`) and check any existing files, git state, or side effects FIRST.`,
      "2. Continue from the last confirmed step without repeating already-done side effects.",
      `3. Post your reply in thread ${record.threadId}.`,
    ]
      .filter((line) => line !== undefined)
      .join("\n");
  }

  private handleUncertainTurnAfterSend(
    session: AgentSession,
    turnMeta: ActiveAcceptedTurn | undefined,
  ): void {
    if (!turnMeta) return;
    const liveStatus = session.status as string;
    if (liveStatus === "crashed") {
      // Prompt may have executed durable side effects before losing confirmation (`lost-ack`):
      // preserve/record the `InterruptedTurnRecord` so the linked `interrupted_turn` Activity
      // item survives while the `"uncertain"` receipt prevents replaying the raw prompt.
      const existing = (this.state.interruptedTurns ?? []).find(
        (r) =>
          !r.resolvedAt &&
          r.conversationId === turnMeta.conversationId &&
          r.sourceMessageId === turnMeta.sourceMessageId,
      );
      if (existing) {
        existing.uncertainDispatch = true;
        session.activeAcceptedTurn = undefined;
        this.saveState();
        this.broadcastSnapshot();
      } else {
        if (!session.activeAcceptedTurn) {
          session.activeAcceptedTurn = turnMeta;
        }
        const created = this.recordInterruptedTurnIfNeeded(session, { uncertainDispatch: true });
        if (created) {
          this.saveState();
          this.broadcastSnapshot();
        }
      }
      return;
    }
    session.activeAcceptedTurn = undefined;
    this.discardTentativeInterruptedTurn(turnMeta);
  }

  private discardTentativeInterruptedTurn(turn: ActiveAcceptedTurn | undefined): void {
    if (!turn || !this.state.interruptedTurns) return;
    const before = this.state.interruptedTurns.length;
    this.state.interruptedTurns = this.state.interruptedTurns.filter(
      (r) =>
        Boolean(r.resolvedAt) ||
        r.conversationId !== turn.conversationId ||
        r.sourceMessageId !== turn.sourceMessageId,
    );
    if (this.state.interruptedTurns.length === 0) {
      delete this.state.interruptedTurns;
    }
    if ((this.state.interruptedTurns?.length ?? 0) !== before) {
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  private finalizeAcceptedTurnAfterSend(
    session: AgentSession,
    turnMeta: ActiveAcceptedTurn | undefined,
  ): void {
    if (!turnMeta) return;
    const liveStatus = session.status as string;
    if (liveStatus === "crashed") {
      if (
        !session.activeAcceptedTurn &&
        !this.hasUnresolvedInterruptedTurn(turnMeta.conversationId, turnMeta.sourceMessageId)
      ) {
        session.activeAcceptedTurn = turnMeta;
      }
      const created = this.recordInterruptedTurnIfNeeded(session);
      if (created) {
        this.saveState();
        this.broadcastSnapshot();
      }
      if (this.hasUnresolvedInterruptedTurn(turnMeta.conversationId, turnMeta.sourceMessageId)) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
      return;
    }
    if (
      !session.activeAcceptedTurn &&
      liveStatus !== "error" &&
      !this.hasUnresolvedInterruptedTurn(turnMeta.conversationId, turnMeta.sourceMessageId)
    ) {
      session.activeAcceptedTurn = turnMeta;
    }
  }

  private isSessionEligibleForInterruptedRecovery(session: AgentSession | undefined): session is AgentSession {
    if (!session) return false;
    if (session.host !== this.hostAlias && session.host !== "local") return false;
    if (session.desiredState !== "running") return false;
    const status = session.status as string;
    if (
      status === "stopped" ||
      status === "crashed" ||
      status === "error" ||
      status === "quota_limited" ||
      status === "working" ||
      status === "waiting_for_input" ||
      status === "needs_permission"
    ) {
      return false;
    }
    if (session.pendingInteraction || (session.pendingInteractions?.length ?? 0) > 0) return false;
    if (session.attachedClients > 0) return false;
    if (this.isSessionQuotaPaused(session.id)) return false;
    if (
      isSessionUnavailableForPointPerson(session, {
        harnessQuotas: this.getMergedHarnessQuotas(),
        probingQuotaKeys: this.getMergedProbingQuotaKeys(),
        disconnectedHosts: this.getDisconnectedHostAliases(),
      }).unavailable
    ) {
      return false;
    }
    return true;
  }

  private resolveRecoveryOwnerForInterruptedTurn(record: InterruptedTurnRecord): AgentSession | undefined {
    // Prefer the original crashed owner first if it has resumed and is eligible so the agent
    // that started the partial work gets first dibs to inspect its own state (Fable #139).
    const orig = this.state.sessions.find((s) => s.id === record.originalSessionId);
    if (this.isSessionEligibleForInterruptedRecovery(orig)) {
      return orig;
    }
    // Batch H N1b: a turn cut short by hq2d itself stays with its original owner while that owner
    // exists — never hand it to a covering teammate just because the owner is momentarily busy.
    if (record.daemonInterrupted && orig) {
      return undefined;
    }
    const convId = record.conversationId;
    if (convId.startsWith("team:") || convId.startsWith("group:")) {
      const details = this.resolvePointPersonForConversation(convId);
      const eff = details.effective;
      if (!eff) return undefined;
      const local = this.state.sessions.find((s) => s.id === eff.id);
      return this.isSessionEligibleForInterruptedRecovery(local) ? local : undefined;
    }
    if (convId.startsWith("standalone:")) {
      const sid = convId.slice("standalone:".length);
      const local = this.state.sessions.find((s) => s.id === sid);
      return this.isSessionEligibleForInterruptedRecovery(local) ? local : undefined;
    }
    return undefined;
  }

  private async reconcileInterruptedTurns(): Promise<boolean> {
    const records = this.state.interruptedTurns;
    if (!records || records.length === 0) return false;
    let changed = false;
    const unresolvedSnapshot = records.filter((r) => !r.resolvedAt);

    for (const record of unresolvedSnapshot) {
      if (record.resolvedAt) continue;
      // Inspect-only records (direct operator turns, remote turns with unknown outcome) are never
      // dispatched automatically; the single Activity item waits for the operator (Batch H N1b).
      if (record.manualInspectOnly) continue;
      if (this.inFlightInterruptedTurnIds.has(record.id)) continue;
      if (
        this.inFlightPromptDispatchKeys.has(
          this.roleAssignmentKey(record.conversationId, record.sourceMessageId),
        )
      ) {
        continue;
      }

      if (this.workspaceStore.isGroupRemoved(record.conversationId)) {
        record.resolvedAt = new Date().toISOString();
        changed = true;
        continue;
      }

      // If a claim was checkpointed previously (e.g. daemon crashed mid-claim) and is NOT in-flight:
      // - When `recoveryUncertain` is true, NEVER blindly resend a duplicate recovery handoff on
      //   subsequent ticks; keep the Activity item visible until the owner replies (A102@1).
      // - Otherwise keep the claim locked while the claimer is running/healthy; release only if
      //   the claimer is gone or unavailable so another agent can recover cleanly.
      if (record.claimedBySessionId) {
        if (record.recoveryUncertain) {
          continue;
        }
        const claimer = this.state.sessions.find((s) => s.id === record.claimedBySessionId);
        const claimerUnavailable =
          !claimer ||
          claimer.desiredState !== "running" ||
          claimer.status === "stopped" ||
          claimer.status === "crashed" ||
          claimer.status === "error";
        if (!claimerUnavailable) {
          continue;
        }
        record.claimedBySessionId = undefined;
        record.claimedAt = undefined;
        this.saveState();
        changed = true;
      }

      const target = this.resolveRecoveryOwnerForInterruptedTurn(record);
      if (!target) continue;

      // Atomic single-owner claim: lock in memory AND durably checkpoint `claimedBySessionId`
      // to `state.json` BEFORE any async dispatch so concurrent owner + cover starts NEVER
      // both recover the same interrupted turn (R3).
      this.inFlightInterruptedTurnIds.add(record.id);
      const claimAt = new Date().toISOString();
      record.claimedBySessionId = target.id;
      record.claimedAt = claimAt;
      this.saveState();

      const recoveryPrompt = this.formatInterruptedTurnRecoveryPrompt(record, target);
      const ch = record.channel.startsWith("#") ? record.channel : `#${record.channel}`;
      const cleanChannel = record.channel.trim().replace(/^#/, "") || undefined;
      const recoveryTurnMeta: ActiveAcceptedTurn = {
        conversationId: record.conversationId,
        channel: cleanChannel ?? record.channel,
        threadId: record.threadId,
        sourceMessageId: record.sourceMessageId,
        summary: record.summary,
        startedAt: claimAt,
        recoveryRecordId: record.id,
      };

      const prevDetail = target.statusDetail;
      const prevThreadId = target.activeBoardThreadId;
      const prevThreadIds = target.activeBoardThreadIds;
      const prevChannel = target.activeBoardChannel;
      const prevAcceptedTurn = target.activeAcceptedTurn;

      let outcome: "accepted" | "pre_prompt_failed" | "uncertain" = "pre_prompt_failed";
      try {
        const inProtocol = target.runtimeMode === "protocol";
        if (inProtocol || (this.supportsProtocol(target.harness) && target.harnessSessionId)) {
          if (!inProtocol) {
            await this.tmux.killSession(target.tmuxSession);
            target.runtimeMode = "protocol";
          }
          target.statusDetail = `Recovering: ${record.threadId}`;
          target.activeBoardThreadId = record.threadId;
          target.activeBoardThreadIds = [record.threadId];
          target.activeBoardChannel = cleanChannel;
          this.saveState();
          this.broadcast({ type: "session.updated", session: target });

          const sendRes = await this.protocolManager.sendMessage(target, recoveryPrompt, {
            source: { kind: "board", channel: ch, label: "recovery_handoff" },
          });
          if (sendRes?.dispatchOutcome === "uncertain") {
            outcome = "uncertain";
          } else if (
            (sendRes?.dispatchOutcome === "pre_prompt_failed" || sendRes?.accepted === false) &&
            !sendRes.queued &&
            !sendRes.steered
          ) {
            target.statusDetail = prevDetail;
            target.activeBoardThreadId = prevThreadId;
            target.activeBoardThreadIds = prevThreadIds;
            target.activeBoardChannel = prevChannel;
            target.activeAcceptedTurn = prevAcceptedTurn;
            outcome = "pre_prompt_failed";
          } else {
            if (
              (target.status as string) !== "crashed" &&
              (target.status as string) !== "error"
            ) {
              target.activeAcceptedTurn = recoveryTurnMeta;
            }
            outcome = "accepted";
          }
        } else if (await this.tmux.hasSession(target.tmuxSession)) {
          let wrote = false;
          try {
            target.activeAcceptedTurn = recoveryTurnMeta;
            this.saveState();
            wrote = true;
            await this.tmux.sendText(target.tmuxSession, recoveryPrompt, true);
            target.status = "working";
            target.statusDetail = `Recovering: ${record.threadId}`;
            target.activeBoardThreadId = record.threadId;
            target.activeBoardThreadIds = [record.threadId];
            target.activeBoardChannel = cleanChannel;
            target.lastActivityAt = new Date().toISOString();
            outcome = "accepted";
          } catch {
            if (!wrote) {
              target.activeAcceptedTurn = prevAcceptedTurn;
              outcome = "pre_prompt_failed";
            } else {
              outcome = "uncertain";
            }
          }
        }
      } catch {
        target.statusDetail = prevDetail;
        target.activeBoardThreadId = prevThreadId;
        target.activeBoardThreadIds = prevThreadIds;
        target.activeBoardChannel = prevChannel;
        target.activeAcceptedTurn = prevAcceptedTurn;
        outcome = "pre_prompt_failed";
      } finally {
        this.inFlightInterruptedTurnIds.delete(record.id);
      }

      if (outcome === "accepted") {
        // R17 (Fable #177): Resuming / claiming recovery must NOT clear the `interrupted_turn`
        // Activity item without a reply. Keep it open (locked to `record.claimedBySessionId`)
        // until the claiming owner actually posts a reply in that thread (`markThreadReplyPosted`).
        record.recoveryUncertain = undefined;
        this.saveState();
        this.broadcast({ type: "session.updated", session: target });
        this.broadcastSnapshot();
        changed = true;
      } else if (outcome === "uncertain") {
        // Recovery handoff ack was lost (`recovery-lost-ack`): keep Activity item visible AND
        // keep `claimedBySessionId` set so subsequent ticks never resend duplicate handoffs;
        // only resolves once the owner replies in the thread (A102@1).
        record.recoveryUncertain = true;
        this.saveState();
        this.broadcast({ type: "session.updated", session: target });
        this.broadcastSnapshot();
        changed = true;
      } else {
        // Pre-write recovery failure: release the claim cleanly so retry can succeed.
        record.claimedBySessionId = undefined;
        record.claimedAt = undefined;
        this.saveState();
        changed = true;
      }
    }

    return changed;
  }

  // --- Redesign Workspace: Groups, Point Person, Guests, Panes & Artifacts ---

  removeGroupConversation(groupId: string): { ok: true; removedId: string } {
    // Spec §3.4: Regular team conversations can NEVER be removed — enforce in daemon!
    if (
      groupId.startsWith("team:") ||
      this.state.teams.some((t) => t.id === groupId || t.name === groupId)
    ) {
      throw new Error("Regular team conversations cannot be removed.");
    }
    const cleanId = groupId.startsWith("group:") ? groupId.slice(6) : groupId;
    const removed = this.workspaceStore.removeGroup(cleanId);
    const removedChannel = normalizeChannel(removed.boardChannel);

    // Purge any queued wakeups targeting the removed group's channel so nothing revives it
    let sessionsDirty = false;
    for (const s of this.state.sessions) {
      const before = s.queuedWakeups.length;
      s.queuedWakeups = s.queuedWakeups.filter(
        (w) => normalizeChannel(w.channel) !== removedChannel,
      );
      if (s.queuedWakeups.length !== before) {
        sessionsDirty = true;
      }
    }
    if (sessionsDirty) {
      this.saveState();
    }
    // Propagate group removal tombstone + wakeup purge to every connected remote host immediately (review 484 #2)
    for (const proxy of this.remoteProxies.values()) {
      if (proxy.state.status !== "connected") continue;
      void proxy
        .call("workspace.purgeRemovedChannels", { channels: [removedChannel] })
        .catch(() => {});
    }
    this.broadcastSnapshot();
    return { ok: true, removedId: removed.id };
  }

  /** Tombstones removed group channels locally and cancels any pending queued wakeups for them (review 484 #2). */
  purgeRemovedGroupChannels(channels: readonly string[]): { purgedWakeups: number } {
    const normalized = channels
      .map((c) => normalizeChannel(c))
      .filter((c) => c.length > 0);
    if (normalized.length === 0) return { purgedWakeups: 0 };
    const set = new Set(normalized);
    for (const ch of set) {
      this.workspaceStore.addRemovedGroupChannel(ch);
    }
    let purgedWakeups = 0;
    let dirty = false;
    for (const s of this.state.sessions) {
      const before = s.queuedWakeups.length;
      s.queuedWakeups = s.queuedWakeups.filter((w) => !set.has(normalizeChannel(w.channel)));
      const diff = before - s.queuedWakeups.length;
      if (diff > 0) {
        purgedWakeups += diff;
        dirty = true;
      }
    }
    if (dirty) {
      this.saveState();
      this.broadcastSnapshot();
    }
    return { purgedWakeups };
  }

  removeThreadGuestFromConversation(threadId: string, profile: string): { ok: true } {
    this.workspaceStore.removeThreadGuest(threadId, profile);
    const profLower = profile.trim().toLowerCase().replace(/^@?(?:hq2\/)?/, "");
    let dirty = false;
    for (const s of this.state.sessions) {
      if (s.boardProfile?.toLowerCase() !== profLower) continue;
      const before = s.queuedWakeups.length;
      s.queuedWakeups = s.queuedWakeups.filter((w) => w.threadId !== threadId);
      if (s.queuedWakeups.length !== before) {
        dirty = true;
      }
    }
    if (dirty) this.saveState();
    this.broadcastSnapshot();
    return { ok: true };
  }

  async sendLocalConversationPost(params: {
    conversationId: string;
    text: string;
    threadId?: string;
    labels?: Record<string, string>;
    idempotencyKey?: string;
  }): Promise<{
    message: import("../shared/workspace.js").LocalConversationMessage;
    deliveredSessionIds: string[];
    steeredSessionIds: string[];
    queuedSessionIds: string[];
    rejectedSessionIds?: string[];
    held?: boolean;
    undeliveredReason?: string;
    stoppedTargetNames: string[];
  }> {
    const text = params.text.trim();
    if (!text) throw new Error("Message cannot be empty.");
    const convId = params.conversationId.trim();

    // 1. Validate destination BEFORE storing anything (spec §4 / reviews 457, 458)
    const allSessions = this.getMergedSessions();
    const allTeams = this.getMergedTeams();
    const asst = this.getAssistantSession();
    const allPool = asst ? [...allSessions, asst] : allSessions;

    let conversationKind: "team" | "group" | "standalone" | "other" = "other";
    let participants: AgentSession[] = [];
    let channel = convId;
    let pointPersonOverrideId: string | undefined;

    const teamHelpersMatch = /^team:(.+):helpers$/.exec(convId);
    if (teamHelpersMatch) {
      const tid = teamHelpersMatch[1]!;
      const team = allTeams.find((t) => t.id === tid);
      if (!team) {
        throw new Error(`Team "${tid}" not found.`);
      }
      const rootThreadId = params.threadId?.trim();
      const foundThread = rootThreadId ? this.workspaceStore.findLocalThread(rootThreadId) : null;
      if (!rootThreadId || !foundThread || foundThread.conversationId !== convId) {
        throw new Error(`Helper thread "${rootThreadId ?? ""}" not found.`);
      }
      const helperChannel = foundThread.thread.root.channel || helperChannelForTeam(team);
      await this.handleAuthorizedHumanChannelActivity(helperChannel);
      await this.handleAuthorizedHumanChannelActivity(team.boardChannel);
      const msg = this.workspaceStore.appendLocalMessage(convId, {
        channel: helperChannel,
        threadId: rootThreadId,
        parentId: rootThreadId,
        text,
        labels: params.labels,
        by: { name: "you" },
      });
      this.broadcast({ type: "local.reply", conversationId: convId, message: msg });
      this.broadcast({ type: "board.activity", channel: helperChannel, threadId: rootThreadId });
      this.broadcast({
        type: "board.message_posted",
        channel: helperChannel,
        threadId: rootThreadId,
        message: msg,
        exportable: this.isBoardMessageExportable(msg),
      });
      await this.handleSingleHelperThreadMessage(msg);
      this.broadcastSnapshot();
      const activeWork = this.state.sessions.find(
        (s) => s.kind === "work" && s.work?.helperThreadId === rootThreadId && s.work.state !== "done",
      );
      const accepted = Boolean(activeWork?.work && this.hasAcceptedBoardMessageId(activeWork.work, msg.id));
      return {
        message: msg,
        deliveredSessionIds: accepted && activeWork ? [activeWork.id] : [],
        steeredSessionIds: [],
        queuedSessionIds: [],
        stoppedTargetNames: [],
      };
    }

    if (convId.startsWith("standalone:")) {
      const sessionId = convId.slice("standalone:".length);
      const solo = allSessions.find((s) => s.id === sessionId);
      if (!solo) {
        throw new Error(`Standalone session "${sessionId}" no longer exists.`);
      }
      if (solo.desiredState !== "running" || solo.status === "stopped") {
        throw new Error(`Agent "${solo.name}" is stopped. Start it before sending messages.`);
      }
      conversationKind = "standalone";
      participants = [solo];
      channel = convId;
    } else if (convId.startsWith("group:")) {
      const gid = convId.slice("group:".length);
      if (this.workspaceStore.isGroupRemoved(convId)) {
        throw new Error("Group removed — cannot post to a removed group conversation.");
      }
      const group = this.workspaceStore.getState().groups.find((g) => g.id === gid);
      if (!group) {
        throw new Error(`Group "${gid}" not found.`);
      }
      conversationKind = "group";
      participants = resolveGroupMemberSessions(group, allSessions, asst);
      channel = group.boardChannel;
      pointPersonOverrideId =
        this.workspaceStore.getState().pointPersonByConversation[convId] ?? group.pointPersonId;
    } else if (convId.startsWith("team:")) {
      const tid = convId.slice("team:".length);
      const team = allTeams.find((t) => t.id === tid);
      if (!team) {
        throw new Error(`Team "${tid}" not found.`);
      }
      conversationKind = "team";
      participants = allSessions.filter((s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work");
      channel = team.boardChannel;
      pointPersonOverrideId = this.workspaceStore.getState().pointPersonByConversation[convId];
    } else {
      throw new Error(`Unknown local conversation "${convId}".`);
    }

    const removedGuests = new Set(
      params.threadId
        ? (this.workspaceStore.getState().removedThreadGuests[params.threadId] ?? []).map((p) =>
            p.toLowerCase(),
          )
        : [],
    );

    const resolved = resolveHumanMessageRecipients({
      text,
      conversationKind,
      conversationId: convId,
      isThreadReply: Boolean(params.threadId),
      allSessions: allPool,
      teams: allTeams,
      participants,
      pointPersonOverrideId,
      pointPersonRanking: this.workspaceStore.getState().pointPersonRanking,
      removedGuestProfiles: removedGuests,
      harnessQuotas: this.getMergedHarnessQuotas(),
      probingQuotaKeys: this.getMergedProbingQuotaKeys(),
      disconnectedHosts: this.getDisconnectedHostAliases(),
    });

    if (resolved.ambiguity) throw new Error(resolved.ambiguity);
    if (
      resolved.mode !== "waiting_point_person" &&
      resolved.recipients.length === 0 &&
      resolved.stoppedTargets.length > 0
    ) {
      const names = resolved.stoppedTargets.map((s) => s.name).join(", ");
      throw new Error(`Cannot deliver: ${names} ${resolved.stoppedTargets.length === 1 ? "is" : "are"} stopped.`);
    }

    for (const prof of resolved.reinvitedGuestProfiles) {
      if (params.threadId) this.workspaceStore.reinviteThreadGuest(params.threadId, prof);
    }

    // 2. Persist locally ONLY after validation succeeded (including atomic `roleDelivery` intent
    //    for team/group role posts so even a crash between `workspace.json` and `state.json`
    //    recovers delivery under `msg.id` on restart — A50@6).
    const isRoleDeliveryPost =
      (resolved.mode === "point_person" || resolved.mode === "waiting_point_person") &&
      (conversationKind === "team" || conversationKind === "group");
    const cleanIdempotencyKey = params.idempotencyKey?.trim() || undefined;
    const existingByKey = cleanIdempotencyKey
      ? this.workspaceStore.findLocalMessageByIdempotencyKey(convId, cleanIdempotencyKey)
      : undefined;
    const createdNewMsg = !existingByKey;
    const msg =
      existingByKey ??
      this.workspaceStore.appendLocalMessage(convId, {
        channel,
        threadId: params.threadId,
        parentId: params.threadId,
        text,
        labels: params.labels,
        by: { name: "you" },
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
        ...(isRoleDeliveryPost ? { roleDelivery: { conversationId: convId, channel } } : {}),
      });
    await this.handleAuthorizedHumanChannelActivity(channel);

    const rootThreadId = params.threadId ?? msg.id;
    const rootMsg =
      params.threadId
        ? (this.workspaceStore.findLocalThread(params.threadId)?.thread.root ?? msg)
        : msg;

    const enqueueHeldOrRollback = (item: HeldRoleMessage) => {
      try {
        this.enqueueHeldRoleMessage(item);
      } catch (err) {
        // Roll back the uncommitted in-memory held queue entry AND any newly appended orphan
        // local message so a retry never leaves duplicate messages or stale memory state (A102@1).
        this.removeHeldRoleMessageById(convId, msg.id);
        if (createdNewMsg) {
          try {
            this.workspaceStore.removeLocalMessage(convId, msg.id);
          } catch {
            // best-effort rollback
          }
        }
        throw err;
      }
    };

    if (resolved.mode === "waiting_point_person") {
      if (!createdNewMsg) {
        const existingRoleAssignment =
          this.state.roleMessageAssignments?.[this.roleAssignmentKey(convId, msg.id)];
        if (
          existingRoleAssignment &&
          (existingRoleAssignment.status === "dispatched" ||
            existingRoleAssignment.status === "uncertain" ||
            existingRoleAssignment.status === "submitting")
        ) {
          const dupDelivered =
            existingRoleAssignment.status === "dispatched" && existingRoleAssignment.sessionId
              ? [existingRoleAssignment.sessionId]
              : [];
          const hq2Delivery = {
            deliveredSessionIds: dupDelivered,
            steeredSessionIds: [],
            queuedSessionIds: [],
          };
          return {
            message: { ...msg, hq2Delivery },
            deliveredSessionIds: dupDelivered,
            steeredSessionIds: [],
            queuedSessionIds: [],
            stoppedTargetNames: resolved.stoppedTargets.map((s) => s.name),
          };
        }
      }
      enqueueHeldOrRollback({
        id: randomUUID(),
        conversationId: convId,
        channel,
        threadId: rootThreadId,
        sourceMessageId: msg.id,
        author: "you",
        summary: text.slice(0, 140),
        text,
        createdAt: msg.createdAt,
        receivedAt: msg.createdAt,
        isHuman: true,
      });
      const undeliveredReason = this.buildUndeliveredRoleNotice(convId);
      this.broadcast({ type: "notice", level: "warn", text: undeliveredReason });
      this.broadcast({ type: "board.activity", channel, threadId: rootThreadId });
      this.broadcastSnapshot();
      const hq2Delivery = {
        deliveredSessionIds: [],
        steeredSessionIds: [],
        queuedSessionIds: [],
        held: true,
        undeliveredReason,
      };
      return {
        message: { ...msg, hq2Delivery },
        deliveredSessionIds: [],
        steeredSessionIds: [],
        queuedSessionIds: [],
        stoppedTargetNames: resolved.stoppedTargets.map((s) => s.name),
        held: true,
        undeliveredReason,
      };
    }

    if (!createdNewMsg) {
      // Duplicate idempotencyKey retry in a non-waiting mode: return the original persisted
      // message and a receipt matching its existing delivery/assignment state without
      // re-enqueuing or re-sending duplicate prompts to live agents (A102@2).
      const roleKey = this.roleAssignmentKey(convId, msg.id);
      const existingAssignment = this.state.roleMessageAssignments?.[roleKey];
      const stillHeld = Boolean(
        this.state.unassignedRoleQueue?.[convId]?.some((h) => h.sourceMessageId === msg.id),
      );
      const dupDelivered: string[] = [];
      const dupQueued: string[] = [];
      if (existingAssignment?.sessionId) {
        if (existingAssignment.status === "dispatched") {
          dupDelivered.push(existingAssignment.sessionId);
        } else if (
          existingAssignment.status === "reserved" &&
          this.hasQueuedRoleMessageOnSession(existingAssignment.sessionId, msg.id)
        ) {
          dupQueued.push(existingAssignment.sessionId);
        }
      } else {
        for (const s of allSessions) {
          if (s.queuedWakeups.some((w) => w.messageId === msg.id)) {
            dupQueued.push(s.id);
          }
        }
      }
      const dupUndeliveredReason = stillHeld ? this.buildUndeliveredRoleNotice(convId) : undefined;
      const hq2Delivery = {
        deliveredSessionIds: dupDelivered,
        steeredSessionIds: [],
        queuedSessionIds: dupQueued,
        ...(stillHeld ? { held: true, undeliveredReason: dupUndeliveredReason } : {}),
      };
      return {
        message: { ...msg, hq2Delivery },
        deliveredSessionIds: dupDelivered,
        steeredSessionIds: [],
        queuedSessionIds: dupQueued,
        stoppedTargetNames: resolved.stoppedTargets.map((s) => s.name),
        ...(stillHeld ? { held: true, undeliveredReason: dupUndeliveredReason } : {}),
      };
    }

    const deliveredSessionIds: string[] = [];
    const steeredSessionIds: string[] = [];
    const queuedSessionIds: string[] = [];
    const rejectedSessionIds: string[] = [];
    const reason: WakeupEvent["reason"] =
      resolved.mode === "mention" || resolved.mode === "all" ? "mention" : "human_reply";
    const isRoleAddressed =
      resolved.mode === "point_person" &&
      (conversationKind === "team" || conversationKind === "group");

    // 3. Write-ahead durable role ingress for local point_person posts: persist the HeldRoleMessage
    //    on disk BEFORE attempting the first asynchronous send, guard with `inFlightHeldMessageKeys`,
    //    and only retire it after recipient acceptance or permanent rejection (A50@5).
    const localRoleHeldKey = isRoleAddressed ? this.roleAssignmentKey(convId, msg.id) : null;
    if (isRoleAddressed) {
      enqueueHeldOrRollback({
        id: randomUUID(),
        conversationId: convId,
        channel,
        threadId: rootThreadId,
        sourceMessageId: msg.id,
        author: "you",
        summary: text.slice(0, 140),
        text,
        createdAt: msg.createdAt,
        receivedAt: msg.createdAt,
        isHuman: true,
      });
    }

    let localRoleHeld = false;
    let localRoleUndeliveredReason: string | undefined;
    // 4. Deliver via sendWakeupToSession (including remote host forwarding!) and build receipts
    //    strictly from the ACTUAL `{ delivered, steered, queued, rejected }` result (reviews 479 #1, 480 #1)!
    for (const target of resolved.recipients) {
      const event: WakeupEvent = {
        id: randomUUID(),
        threadId: rootThreadId,
        channel,
        reason,
        summary: text.slice(0, 140),
        author: "you",
        messageId: msg.id,
        isHuman: true,
        receivedAt: msg.createdAt,
        ...(isRoleAddressed ? { addressedToRole: true, roleConversationId: convId } : {}),
        messages: [
          {
            id: msg.id,
            author: "you",
            text,
            createdAt: msg.createdAt,
          },
        ],
      };
      const mirrorMessages = params.threadId && rootMsg.id !== msg.id ? [rootMsg, msg] : [msg];
      if (localRoleHeldKey) {
        this.inFlightHeldMessageKeys.add(localRoleHeldKey);
      }
      let delivery:
        | {
            delivered: boolean;
            steered?: boolean;
            queued: boolean;
            uncertain?: boolean;
            rejected?: boolean;
            alreadyClaimed?: "delivering" | "delivered" | "queued";
          }
        | undefined;
      try {
        delivery = await this.sendWakeupToSession(target.id, event, undefined, {
          conversationId: convId,
          rootMessage: rootMsg,
          messages: mirrorMessages,
        });
      } catch (err) {
        if (isRoleAddressed) {
          // The local post is already durably saved in `workspace.json` AND durably queued in
          // `unassignedRoleQueue[convId]` for automatic recovery. Roll back any unstarted
          // reservation and return an honest receipt (delivered=[], queued=[]) instead of throwing
          // so the caller never retries into duplicate visible posts/prompts (A50@6).
          this.releaseRoleReservationIfUnstarted(target.id, event);
          delivery = { delivered: false, steered: false, queued: false };
        } else {
          throw err;
        }
      } finally {
        if (localRoleHeldKey) {
          this.inFlightHeldMessageKeys.delete(localRoleHeldKey);
        }
      }
      if (delivery?.steered) {
        steeredSessionIds.push(target.id);
        deliveredSessionIds.push(target.id);
      } else if (delivery?.delivered) {
        deliveredSessionIds.push(target.id);
      } else if (delivery?.queued) {
        queuedSessionIds.push(target.id);
      } else if (delivery?.rejected) {
        rejectedSessionIds.push(target.id);
      }
      if (isRoleAddressed) {
        if (delivery?.uncertain) {
          this.markRoleWakeupDispatched(target.id, event, "uncertain");
          this.retireHeldRoleMessagesForWakeup(event);
        } else {
          const accepted = Boolean(
            delivery?.delivered ||
              delivery?.steered ||
              delivery?.queued ||
              delivery?.rejected ||
              delivery?.alreadyClaimed,
          );
          if (accepted) {
            if (
              delivery?.delivered ||
              delivery?.steered ||
              delivery?.rejected ||
              delivery?.alreadyClaimed === "delivered" ||
              (delivery?.queued && this.isRemoteSessionId(target.id))
            ) {
              this.markRoleWakeupDispatched(target.id, event);
            }
            this.retireHeldRoleMessagesForWakeup(event);
          } else {
            this.releaseRoleReservationIfUnstarted(target.id, event);
            // If `target` just became unavailable (crashed / error / missing binary) and a
            // healthy covering alternate now exists, fail over immediately while `inFlightHeldMessageKeys`
            // has been cleared (N3). If no alternate exists, surface an explicit undelivered notice!
            const afterDetails = this.resolvePointPersonForConversation(convId);
            if (afterDetails.effective && afterDetails.effective.id !== target.id) {
              await this.reconcileRoleAssignmentsAndHeldQueue();
              const postAssign = localRoleHeldKey
                ? this.state.roleMessageAssignments?.[localRoleHeldKey]
                : undefined;
              const stillHeld = Boolean(
                this.state.unassignedRoleQueue?.[convId]?.some((h) => h.sourceMessageId === msg.id),
              );
              if (!stillHeld && postAssign?.sessionId) {
                if (postAssign.status === "dispatched") {
                  deliveredSessionIds.push(postAssign.sessionId);
                } else if (
                  postAssign.status === "reserved" &&
                  this.hasQueuedRoleMessageOnSession(postAssign.sessionId, msg.id)
                ) {
                  queuedSessionIds.push(postAssign.sessionId);
                }
              } else if (stillHeld && !this.resolvePointPersonForConversation(convId).effective) {
                localRoleHeld = true;
                localRoleUndeliveredReason = this.buildUndeliveredRoleNotice(convId);
                this.broadcast({ type: "notice", level: "warn", text: localRoleUndeliveredReason });
                this.broadcastSnapshot();
              }
            } else if (!afterDetails.effective) {
              localRoleHeld = true;
              localRoleUndeliveredReason = this.buildUndeliveredRoleNotice(convId);
              this.broadcast({ type: "notice", level: "warn", text: localRoleUndeliveredReason });
              this.broadcastSnapshot();
            }
          }
        }
      }
    }
    const postTeamId = convId.startsWith("team:") ? convId.slice("team:".length) : undefined;
    this.recordThreadDeliveryAnalytics(
      rootThreadId,
      {
        deliveredSessionIds,
        steeredSessionIds,
        queuedSessionIds,
        ...(rejectedSessionIds.length > 0 ? { rejectedSessionIds } : {}),
      },
      { isHuman: true, teamId: postTeamId, createdAt: msg.createdAt },
    );

    this.broadcast({ type: "board.activity", channel, threadId: rootThreadId });
    this.broadcast({
      type: "board.message_posted",
      channel,
      threadId: rootThreadId,
      message: msg,
      exportable: this.isBoardMessageExportable(msg),
    });
    this.broadcastSnapshot();
    const hq2Delivery = {
      deliveredSessionIds,
      steeredSessionIds,
      queuedSessionIds,
      ...(rejectedSessionIds.length > 0 ? { rejectedSessionIds } : {}),
      ...(localRoleHeld ? { held: true, undeliveredReason: localRoleUndeliveredReason } : {}),
    };
    return {
      message: { ...msg, hq2Delivery },
      deliveredSessionIds,
      steeredSessionIds,
      queuedSessionIds,
      ...(rejectedSessionIds.length > 0 ? { rejectedSessionIds } : {}),
      ...(localRoleHeld ? { held: true, undeliveredReason: localRoleUndeliveredReason } : {}),
      stoppedTargetNames: resolved.stoppedTargets.map((s) => s.name),
    };
  }

  async openTeamPanes(params: {
    conversationId: string;
    sessionIds?: string[];
    cols?: number;
    rows?: number;
  }): Promise<{ tmuxSession: string; panes: SavedPaneSlot[] }> {
    const convId = params.conversationId;
    const allSessions = this.getMergedSessions();
    let title = convId;
    let members: AgentSession[] = [];

    if (convId.startsWith("team:")) {
      const tid = convId.slice(5);
      const team = this.getMergedTeams().find((t) => t.id === tid || t.name === tid);
      if (!team) throw new Error(`Team "${tid}" not found.`);
      title = `#${team.name}`;
      members = allSessions.filter((s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work");
    } else if (convId.startsWith("group:")) {
      const gid = convId.slice(6);
      const group = this.workspaceStore.getState().groups.find((g) => g.id === gid);
      if (!group) throw new Error(`Group "${gid}" not found.`);
      title = group.name;
      members = resolveGroupMemberSessions(group, allSessions, this.getAssistantSession());
    } else {
      throw new Error(`Panes require a team or group conversation, got "${convId}".`);
    }

    const saved = this.workspaceStore.getPaneLayout(convId);
    let chosen: AgentSession[];
    if (params.sessionIds && params.sessionIds.length > 0) {
      const idSet = new Set(params.sessionIds);
      chosen = params.sessionIds
        .map((id) => members.find((m) => m.id === id))
        .filter((s): s is AgentSession => Boolean(s));
      if (chosen.length === 0) {
        chosen = members.filter((m) => idSet.has(m.id));
      }
    } else if (saved && saved.panes.length > 0) {
      // Restore saved pane order/hosts cleanly AND reconcile newly joined members (reviews 460, 462)!
      const orderedSaved = saved.panes
        .map((slot) => members.find((m) => m.id === slot.sessionId && m.host === slot.host))
        .filter((s): s is AgentSession => Boolean(s));
      const seenIds = new Set(orderedSaved.map((s) => s.id));
      const newlyJoined = members.filter((m) => !seenIds.has(m.id));
      chosen = [...orderedSaved, ...newlyJoined];
      if (chosen.length === 0) chosen = members;
    } else {
      chosen = members;
    }

    if (chosen.length === 0) {
      throw new Error(`No agents in ${title} to display in Panes.`);
    }

    const safeSlug = convId.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32);
    const tmuxSession = `hq2-panes-${safeSlug}`;
    const envParts = [
      `HQ2_HOME=${JSON.stringify(this.hq2Home)}`,
      `HQ2_SOCKET=${JSON.stringify(this.socketPath)}`,
      `HQ2_TMUX_SOCKET=${JSON.stringify(this.tmux.socketName)}`,
    ];
    if (this.previewMode) envParts.push("HQ2_PREVIEW=1");
    const envPrefix = envParts.join(" ");
    const panes = chosen.map((s) => ({
      label: s.name,
      sessionId: s.id,
      host: s.host,
      command: `${envPrefix} ${JSON.stringify(this.hq2Bin)} watch ${JSON.stringify(s.id)}`,
    }));
    const savedLayout =
      saved && saved.panes.length === chosen.length ? saved.tmuxLayout : undefined;

    await this.tmux.openPanesSession({
      sessionName: tmuxSession,
      teamTitle: title,
      panes,
      savedLayout,
      cols: params.cols,
      rows: params.rows,
    });

    return {
      tmuxSession,
      panes: chosen.map((s) => ({ sessionId: s.id, host: s.host })),
    };
  }

  async saveAndCloseTeamPanes(params: {
    conversationId: string;
    tmuxSession: string;
    panes: SavedPaneSlot[];
  }): Promise<{ savedLayout?: string; panes: SavedPaneSlot[] }> {
    // Capture BOTH tmux geometry AND live pane order from @hq2_pane_session/@hq2_pane_host options
    // so pane swaps persist accurately!
    const captured = await this.tmux.capturePanesState(params.tmuxSession);
    const finalPanes = captured.panes.length > 0 ? captured.panes : params.panes;
    if (captured.layout && finalPanes.length > 0) {
      this.workspaceStore.savePaneLayout({
        conversationId: params.conversationId,
        tmuxLayout: captured.layout,
        panes: finalPanes,
        updatedAt: new Date().toISOString(),
      });
    }
    await this.tmux.closePanesSession(params.tmuxSession);
    this.broadcastSnapshot();
    return { savedLayout: captured.layout, panes: finalPanes };
  }

  private isSlackSyncedChannel(channel: string): boolean {
    const configured = this.config.slackSyncedChannels;
    if (!configured || configured.length === 0) return false;
    const norm = normalizeChannel(channel).toLowerCase();
    if (!norm) return false;
    return configured.some((c) => normalizeChannel(c).toLowerCase() === norm);
  }

  private collectArtifactAttachmentFiles(
    artifactRef: string,
    revision: import("../shared/artifacts.js").ArtifactRevision,
  ): string[] {
    // Identify the single main text/markdown document FIRST (first matching part in revision order).
    // If it is missing, unreadable, or exceeds 4 MB, return [] immediately rather than substituting a smaller appendix (A44@2).
    const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
    const ALLOWED_EXTS = new Set([".md", ".markdown", ".txt"]);

    const mainPart = revision.parts.find((part) => {
      if (!part.storedRelPath) return false;
      const ext = extname(part.storedRelPath).toLowerCase();
      return ALLOWED_EXTS.has(ext);
    });
    if (!mainPart?.storedRelPath) return [];

    const fullPath = this.artifactStore.resolveStoredFilePath(
      artifactRef,
      revision.number,
      mainPart.storedRelPath,
    );
    if (!fullPath) return [];
    try {
      const st = statSync(fullPath);
      if (!st.isFile() || st.size > MAX_TOTAL_BYTES) return [];
      return [fullPath];
    } catch {
      return [];
    }
  }

  async publishArtifact(
    params: PublishArtifactInput & { callerSessionId?: string },
  ): Promise<{
    artifact: import("../shared/artifacts.js").ArtifactRecord;
    revision: import("../shared/artifacts.js").ArtifactRevision;
    deduplicated: boolean;
    url: string;
  }> {
    const caller = params.callerSessionId
      ? this.getMergedSessions().find((s) => s.id === params.callerSessionId)
      : undefined;
    const author = params.author?.trim() || caller?.boardProfile || caller?.name || "you";

    const explicitThreadId = params.threadId?.trim() || undefined;
    let conversationId = params.conversationId?.trim() || "";
    let channel = params.channel?.trim() || "";

    // 1. Explicit `--thread` ALWAYS resolves the thread's owning conversation BEFORE falling back to
    //    the caller's home team or standalone session (so invited guests publish into the work team; astra 941 #1, 950).
    let explicitThreadLookupError: string | undefined;
    if (!conversationId && explicitThreadId) {
      if (explicitThreadId.startsWith("local_")) {
        const foundLocal = this.workspaceStore.findLocalThread(explicitThreadId);
        if (foundLocal) {
          conversationId = foundLocal.conversationId;
          channel = foundLocal.thread.root.channel || foundLocal.conversationId;
        }
      } else {
        let threadChannel =
          this.boardRouter.getCachedMessage?.(explicitThreadId)?.channel ||
          (caller?.activeBoardThreadId === explicitThreadId ? caller.activeBoardChannel : undefined) ||
          "";
        if (!threadChannel && this.boardRouter.getResolvedTarget().configured) {
          try {
            const remoteThread = await this.boardRouter.readThread?.(explicitThreadId);
            threadChannel = remoteThread?.root.channel || "";
          } catch (err) {
            explicitThreadLookupError = err instanceof Error ? err.message : String(err);
          }
        }
        if (threadChannel) {
          const chNorm = threadChannel.trim().toLowerCase().replace(/^#/, "");
          const team = this.getMergedTeams().find(
            (t) => t.boardChannel.trim().toLowerCase().replace(/^#/, "") === chNorm,
          );
          if (team) {
            conversationId = teamConversationId(team.id);
            channel = team.boardChannel;
          } else {
            const grp = this.workspaceStore
              .getState()
              .groups.find((g) => g.boardChannel.trim().toLowerCase().replace(/^#/, "") === chNorm);
            if (grp) {
              conversationId = `group:${grp.id}`;
              channel = grp.boardChannel;
            } else {
              channel = threadChannel;
            }
          }
        }
      }
    }
    // 2. When revising an existing artifact, preserve its owning conversation
    if (!conversationId && params.revise) {
      const refOnly = params.revise.split("@")[0]!;
      const existing = this.artifactStore.get(refOnly);
      if (existing) {
        conversationId = existing.conversationId;
        channel = existing.channel;
      }
    }
    // If an explicit `--thread` was requested without `--to`, never silently assign the artifact to the
    // caller's home team when the thread's owning conversation could not be resolved (including lookup
    // timeouts OR channels not mapped to any team/group known to this daemon); fail before persisting
    // so the caller can retry cleanly with the same idempotency key (astra 950, 955).
    if (!conversationId && explicitThreadId) {
      throw new Error(
        explicitThreadLookupError
          ? `Could not resolve owning conversation for thread "${explicitThreadId}": ${explicitThreadLookupError}`
          : channel
            ? `Could not resolve owning team or group for thread "${explicitThreadId}" in channel "#${channel}". Pass --to <team|group> or retry once the owning conversation is registered.`
            : `Could not resolve owning conversation for thread "${explicitThreadId}". Pass --to <team|group> or retry once the thread is reachable.`,
      );
    }
    // 3. Fallback to caller's home team or standalone conversation
    if (!conversationId && caller) {
      if (caller.teamId) {
        const team = this.getMergedTeams().find((t) => t.id === caller.teamId);
        conversationId = teamConversationId(caller.teamId);
        channel = channel || team?.boardChannel || `hq/${caller.teamId}`;
      } else {
        conversationId = standaloneConversationId(caller.id);
        channel = channel || conversationId;
      }
    }
    if (!conversationId) {
      throw new Error("Could not infer conversation; pass --to <team|group|standalone>.");
    }
    if (!channel) {
      channel = conversationId;
    }

    const res = this.artifactStore.publish({
      ...params,
      ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
      authorSessionId: caller?.id,
      author,
      conversationId,
      channel,
    });

    // Post or update one card in the artifact's home conversation (or into an existing work thread via `--thread`).
    // On idempotent retry (`res.deduplicated`), ALSO retry posting if Board was previously offline
    // and the card/reply wasn't delivered yet (`!res.revision.cardPosted` or `!res.artifact.threadId`; review 468 #3)!
    const needsCardPost = !res.deduplicated || !res.revision.cardPosted || !res.artifact.threadId;
    if (needsCardPost) {
      const cardText = formatArtifactPostText(
        res.artifact,
        res.revision,
        res.revision.number > 1,
      );
      const targetThreadId = explicitThreadId || res.artifact.threadId;
      const isLocalTargetThread = Boolean(targetThreadId?.startsWith("local_"));
      const boardReady =
        this.boardRouter.getResolvedTarget().configured &&
        !isLocalTargetThread &&
        (Boolean(targetThreadId) || !conversationId.startsWith("standalone:"));
      const cardLabels: Record<string, string> = {
        kind: "artifact-card",
        artifact: res.artifact.ref,
        artifact_rev: String(res.revision.number),
        artifact_host: this.hostAlias,
      };

      if (boardReady) {
        const attachFiles = this.isSlackSyncedChannel(channel)
          ? this.collectArtifactAttachmentFiles(res.artifact.ref, res.revision)
          : [];
        const isBoardOfflineOrAuthError = (err: unknown): boolean => {
          const msg = err instanceof Error ? err.message : String(err);
          return /\b(?:offline|unreachable|timed?\s*out|econnrefused|econnreset|enotfound|enetunreach|etimedout|unauthorized|unauthenticated|401|403)\b/i.test(
            msg,
          );
        };
        try {
          if (targetThreadId) {
            let posted: BoardMessage | null = null;
            try {
              posted = await this.boardRouter.replyToThread({
                threadId: targetThreadId,
                text: cardText,
                asProfile: caller?.boardProfile ?? author,
                ...(attachFiles.length > 0 ? { attachFiles } : {}),
              });
            } catch (err) {
              if (attachFiles.length > 0 && !isBoardOfflineOrAuthError(err)) {
                posted = await this.boardRouter.replyToThread({
                  threadId: targetThreadId,
                  text: cardText,
                  asProfile: caller?.boardProfile ?? author,
                });
              }
            }
            if (posted?.id) {
              if (!res.artifact.threadId || (explicitThreadId && explicitThreadId !== res.artifact.threadId)) {
                this.artifactStore.setThreadId(res.artifact.ref, targetThreadId, true);
                res.artifact.threadId = targetThreadId;
                res.artifact.publishedInThread = true;
              }
              const originHost = caller?.host ?? this.hostAlias;
              this.artifactStore.markRevisionCardPosted(
                res.artifact.ref,
                res.revision.number,
                originHost,
                posted.id,
              );
              res.artifact.cardMessageId = posted.id;
              res.artifact.originHost = res.artifact.originHost ?? originHost;
              res.revision.cardMessageId = posted.id;
              res.revision.cardPosted = true;
              this.boardRouter.seedSeenMessageIds?.([posted.id]);
            }
          } else {
            let posted: BoardMessage | null = null;
            try {
              posted = await this.boardRouter.postMessage({
                channel,
                text: cardText,
                asProfile: caller?.boardProfile ?? author,
                labels: cardLabels,
                ...(attachFiles.length > 0 ? { attachFiles } : {}),
              });
            } catch (err) {
              if (attachFiles.length > 0 && !isBoardOfflineOrAuthError(err)) {
                posted = await this.boardRouter.postMessage({
                  channel,
                  text: cardText,
                  asProfile: caller?.boardProfile ?? author,
                  labels: cardLabels,
                });
              }
            }
            if (posted?.id) {
              this.artifactStore.setThreadId(res.artifact.ref, posted.id, false);
              this.artifactStore.markRevisionCardPosted(
                res.artifact.ref,
                res.revision.number,
                this.hostAlias,
                posted.id,
              );
              res.artifact.threadId = posted.id;
              res.artifact.cardMessageId = posted.id;
              res.artifact.originHost = this.hostAlias;
              res.revision.cardMessageId = posted.id;
              res.revision.cardPosted = true;
              this.boardRouter.seedSeenMessageIds?.([posted.id]);
            }
          }
        } catch {
          // Keep artifact persisted locally so an idempotent retry can deliver the card once Board reconnects
        }
      } else if (!targetThreadId || isLocalTargetThread) {
        // Confirm target local thread's actual owning conversation before recording `cardPosted: true` (astra 941 #1)
        const targetLocal = isLocalTargetThread && targetThreadId
          ? this.workspaceStore.findLocalThread(targetThreadId)
          : undefined;
        if (!isLocalTargetThread || targetLocal) {
          const destConvId = targetLocal?.conversationId ?? conversationId;
          const destChannel = targetLocal?.thread.root.channel || channel;
          const localMsg = this.workspaceStore.appendLocalMessage(destConvId, {
            channel: destChannel,
            threadId: targetThreadId,
            parentId: targetThreadId,
            text: cardText,
            by: { profile: author, name: author },
            labels: cardLabels,
          });
          if (!targetThreadId) {
            this.artifactStore.setThreadId(res.artifact.ref, localMsg.id, false);
            res.artifact.threadId = localMsg.id;
          } else if (!res.artifact.threadId || (explicitThreadId && explicitThreadId !== res.artifact.threadId)) {
            this.artifactStore.setThreadId(res.artifact.ref, targetThreadId, true);
            res.artifact.threadId = targetThreadId;
            res.artifact.publishedInThread = true;
          }
          this.artifactStore.markRevisionCardPosted(
            res.artifact.ref,
            res.revision.number,
            this.hostAlias,
            localMsg.id,
          );
          res.artifact.cardMessageId = localMsg.id;
          res.artifact.originHost = res.artifact.originHost ?? this.hostAlias;
          res.revision.cardMessageId = localMsg.id;
          res.revision.cardPosted = true;
        }
      }
    }

    await this.artifactServer.ensureStarted();
    const url =
      this.artifactServer.getArtifactUrl(res.artifact.ref, res.revision.number) ?? "";
    void this.ide2Bridge.notifyRevisionPublished(res.artifact.ref, res.revision.number);
    this.broadcastSnapshot();
    return { ...res, url };
  }

  private parseQualifiedArtifactRef(rawRef: string): {
    host?: string;
    isRemote: boolean;
    cleanRef: string;
  } {
    const trimmed = rawRef.trim();
    const m = trimmed.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
    if (m) {
      const host = m[1]!;
      const cleanRef = m[2]!.toUpperCase();
      const isRemote = host !== "local" && host !== this.hostAlias;
      return { host, isRemote, cleanRef };
    }
    return { isRemote: false, cleanRef: trimmed.toUpperCase() };
  }

  async compareArtifactRevisionsWithFederation(
    artifactRef: string,
    fromRevision: number,
    toRevision: number,
  ): Promise<ReturnType<ArtifactStore["compareRevisions"]>> {
    const { host, isRemote, cleanRef } = this.parseQualifiedArtifactRef(artifactRef);
    if (isRemote && host) {
      const proxy = this.remoteProxies.get(host);
      if (!proxy || proxy.state.status !== "connected") {
        throw new Error(`Remote host "${host}" is offline; cannot compare ${artifactRef}.`);
      }
      return await proxy.call<ReturnType<ArtifactStore["compareRevisions"]>>("artifact.compare", {
        ref: cleanRef,
        fromRevision,
        toRevision,
      });
    }
    return this.artifactStore.compareRevisions(cleanRef, fromRevision, toRevision);
  }

  private async findOpenReviewRequestForRevision(
    artifactRef: string,
    revisionNumber: number,
  ): Promise<{ decisionId: string; revisionNumber: number; requestedBy: string } | undefined> {
    const { host, isRemote, cleanRef } = this.parseQualifiedArtifactRef(artifactRef);
    const expectedHost = host ?? this.hostAlias;
    const settled = new Set(this.workspaceStore.getState().settledDecisionIds);

    // Require EXACT structured association to a review request (origin + artifact + exact revision; review 606)
    const matchExactReviewRequest = (th: {
      id: string;
      labels?: Record<string, string>;
    }): boolean => {
      if (settled.has(th.id)) return false;
      const isReview =
        th.labels?.kind === "review" || th.labels?.request === "review";
      if (!isReview) return false;
      if (th.labels?.status && th.labels.status !== "open") return false;
      if (th.labels?.artifact?.toUpperCase() !== cleanRef) return false;
      if (th.labels?.review_revision !== String(revisionNumber)) return false;
      const labelHost = th.labels?.artifact_host?.trim();
      if (isRemote) {
        if (labelHost && labelHost !== host) return false;
      } else if (labelHost && labelHost !== "local" && labelHost !== expectedHost) {
        return false;
      }
      return true;
    };

    const rec = isRemote ? undefined : this.artifactStore.get(cleanRef);
    if (this.boardRouter.getResolvedTarget().configured) {
      try {
        const threads = await this.listBoardThreads();
        for (const th of threads) {
          if (matchExactReviewRequest(th)) {
            return {
              decisionId: th.id,
              revisionNumber,
              requestedBy: th.authorLabel || "agent",
            };
          }
        }
      } catch {
        // Ignore offline board lookup
      }
    }

    if (rec?.conversationId) {
      const localMsgs = this.workspaceStore.getLocalMessages(rec.conversationId);
      for (const m of localMsgs) {
        if (m.parentId) continue;
        if (matchExactReviewRequest(m)) {
          return {
            decisionId: m.id,
            revisionNumber,
            requestedBy: m.by?.profile ?? m.by?.name ?? "agent",
          };
        }
      }
    }

    return undefined;
  }

  async getArtifactReviewMeta(
    artifactRef: string,
    revisionNumber: number,
  ): Promise<{
    destinationLabel?: string;
    openReviewRequest?: { decisionId: string; revisionNumber: number; requestedBy: string };
  }> {
    const { host, isRemote, cleanRef } = this.parseQualifiedArtifactRef(artifactRef);
    if (isRemote && host) {
      const proxy = this.remoteProxies.get(host);
      if (!proxy || proxy.state.status !== "connected") {
        return {};
      }
      const openReviewRequest = await this.findOpenReviewRequestForRevision(
        artifactRef,
        revisionNumber,
      );
      return {
        destinationLabel: `${host} › ${cleanRef}`,
        ...(openReviewRequest ? { openReviewRequest } : {}),
      };
    }
    const rec = this.artifactStore.get(cleanRef);
    const channelLabel = rec?.channel
      ? `#${rec.channel.replace(/^#/, "")}`
      : rec?.conversationId ?? "";
    const destinationLabel = rec
      ? `${channelLabel ? `${channelLabel} › ` : ""}${rec.title}`
      : undefined;
    const openReviewRequest = await this.findOpenReviewRequestForRevision(cleanRef, revisionNumber);
    return {
      ...(destinationLabel ? { destinationLabel } : {}),
      ...(openReviewRequest ? { openReviewRequest } : {}),
    };
  }

  async sendArtifactReviewBatch(params: {
    artifactRef: string;
    revisionNumber: number;
    author: string;
    notes: ReviewBatchNoteInput[];
    finishReview?: boolean;
  }): Promise<{
    ok: boolean;
    annotations: import("../shared/artifacts.js").ArtifactAnnotation[];
    reviewSettled?: boolean;
    settledRevision?: number;
    error?: string;
  }> {
    // Preserve host prefix: NEVER silently fall through from disconnected `builder:A1` to Desk's `A1` (review 604 #2)!
    const { host, isRemote, cleanRef } = this.parseQualifiedArtifactRef(params.artifactRef);
    if (isRemote && host) {
      const proxy = this.remoteProxies.get(host);
      if (!proxy || proxy.state.status !== "connected") {
        return {
          ok: false,
          annotations: [],
          error: `Remote host "${host}" is offline; annotations kept pending and not sent to Desk.`,
        };
      }
      try {
        return await proxy.call<{
          ok: boolean;
          annotations: import("../shared/artifacts.js").ArtifactAnnotation[];
          reviewSettled?: boolean;
          settledRevision?: number;
          error?: string;
        }>("artifact.sendReviewBatch", {
          ...params,
          artifactRef: cleanRef,
        });
      } catch (err) {
        return {
          ok: false,
          annotations: [],
          error: `Failed sending review to remote host "${host}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const revRef = `${cleanRef}@${params.revisionNumber}`;
    const created: import("../shared/artifacts.js").ArtifactAnnotation[] = [];
    const newlyDelivered: import("../shared/artifacts.js").ArtifactAnnotation[] = [];
    const mentionedSessions = new Map<string, ReturnType<Hq2Daemon["getMergedSessions"]>[number]>();
    let targetArtifact = this.artifactStore.get(cleanRef);

    const revision = targetArtifact?.revisions.find(r => r.number === params.revisionNumber);
    let authorSession: AgentSession | undefined;
    if (targetArtifact && revision && params.notes.some(note => note.text.trim())) {
      const sessions = this.state.sessions;
      if (revision.authorSessionId) {
        authorSession = sessions.find(s => s.id === revision.authorSessionId);
      } else {
        // Older revisions stored a Board profile or a short name. Never guess by suffix or roster order.
        const author = revision.author || targetArtifact.author;
        const scope = targetArtifact.conversationId;
        const members = sessions.filter(s => (s.teamId && scope === teamConversationId(s.teamId)) || scope === standaloneConversationId(s.id));
        try {
          authorSession = findSessionTarget(sessions, [], "@hq2/" + author) ??
            findSessionTarget(members, [], author) ?? findSessionTarget(sessions, [], author);
        } catch (error) {
          return { ok: false, annotations: [], error: error instanceof Error ? error.message : String(error) };
        }
      }
    }

    for (const note of params.notes) {
      const text = note.text?.trim();
      if (!text) continue;
      const stored = this.artifactStore.annotate({
        revisionRef: revRef,
        author: params.author || "you",
        text,
        part: note.part,
        side: note.side,
        quote: note.quote,
        occurrence: note.occurrence,
        contextBefore: note.contextBefore,
        contextAfter: note.contextAfter,
        startLine: note.startLine,
        endLine: note.endLine,
        stopId: note.stopId,
        idempotencyKey: note.idempotencyKey,
      });
      if (!stored.ok) {
        return {
          ok: false,
          annotations: created,
          error: `Ambiguous quote (${stored.candidates.length} matches) in ${stored.part}.`,
        };
      }
      targetArtifact = stored.artifact;
      const ann = stored.annotation;
      created.push(ann);

      // Post to thread if this note has not been delivered yet (idempotent retry after Board offline; reviews 604 #1 & 607).
      // NEVER embed ephemeral 127.0.0.1:<port> URLs in durable thread text — use durable ref + structured labels so
      // hq2 resolves live passage links dynamically across daemon restarts (reviews 611, 613, 615 #4).
      if (!ann.threadMessageId) {
        const occSuffix =
          ann.anchor.occurrence && ann.anchor.occurrence > 1
            ? ` (#${ann.anchor.occurrence})`
            : "";
        const locBits = [
          ann.anchor.part ? ann.anchor.part : "",
          ann.anchor.side === "old" ? "removed" : "",
          ann.anchor.startLine ? `L${ann.anchor.startLine}` : "",
          ann.anchor.stopId ? ann.anchor.stopId : "",
        ].filter(Boolean);
        const quotePrefix = ann.anchor.quote
          ? `> "${ann.anchor.quote}"${locBits.length ? ` (${locBits.join(" · ")}${occSuffix})` : occSuffix}\n`
          : locBits.length > 0
            ? `> on ${locBits.join(" · ")}\n`
            : "";
        const revObj = stored.artifact.revisions.find((r) => r.number === ann.revisionNumber);
        const isDiffPart = Boolean(
          ann.anchor.side ||
            (ann.anchor.part &&
              revObj?.change?.files.some((f) => f.path === ann.anchor.part)),
        );
        const artifactView = ann.anchor.stopId
          ? "walkthrough"
          : isDiffPart
            ? "diff"
            : "read";
        const displayRef =
          this.hostAlias && this.hostAlias !== "local"
            ? `${this.hostAlias}:${ann.revisionRef}`
            : ann.revisionRef;
        const locHeader = locBits.length > 0 ? ` (${locBits.join(" · ")})` : "";
        const threadText = `Annotated **${displayRef}**${locHeader}:\n${quotePrefix}${ann.text}`;
        const passageLabels: Record<string, string> = {
          kind: "artifact-annotation",
          artifact: cleanRef,
          artifact_rev: String(ann.revisionNumber),
          artifact_note: ann.id,
          artifact_view: artifactView,
          ...(ann.anchor.part ? { artifact_part: ann.anchor.part } : {}),
          ...(ann.anchor.quote ? { artifact_quote: ann.anchor.quote.slice(0, 200) } : {}),
          ...(ann.anchor.occurrence && ann.anchor.occurrence > 1
            ? { artifact_occ: String(ann.anchor.occurrence) }
            : {}),
          ...(this.hostAlias && this.hostAlias !== "local" ? { artifact_host: this.hostAlias } : {}),
        };

        const boardReady =
          this.boardRouter.getResolvedTarget().configured &&
          !stored.artifact.conversationId.startsWith("standalone:") &&
          Boolean(stored.artifact.threadId) &&
          !stored.artifact.threadId?.startsWith("local_");

        let postedMsg: import("../shared/protocol.js").BoardMessage | null = null;
        if (boardReady && stored.artifact.threadId) {
          try {
            postedMsg = await this.boardRouter.replyToThread({
              threadId: stored.artifact.threadId,
              text: threadText,
            });
          } catch (err) {
            return {
              ok: false,
              annotations: created,
              error: `Board unavailable — could not deliver annotation to thread (${err instanceof Error ? err.message : String(err)}). Retry when online.`,
            };
          }
          if (!postedMsg?.id) {
            return {
              ok: false,
              annotations: created,
              error: "Board did not confirm delivery of the annotation to the thread. Retry when online.",
            };
          }
          this.artifactStore.attachAnnotationThreadMessageId(
            stored.artifact.ref,
            ann.id,
            postedMsg.id,
          );
          ann.threadMessageId = postedMsg.id;
          newlyDelivered.push(ann);
        } else {
          postedMsg = this.workspaceStore.appendLocalMessage(stored.artifact.conversationId, {
            channel: stored.artifact.channel,
            threadId: stored.artifact.threadId,
            parentId: stored.artifact.threadId,
            text: threadText,
            by: { name: params.author || "you" },
            labels: passageLabels,
          });
          this.artifactStore.attachAnnotationThreadMessageId(
            stored.artifact.ref,
            ann.id,
            postedMsg.id,
          );
          ann.threadMessageId = postedMsg.id;
          newlyDelivered.push(ann);
        }

        if (postedMsg) {
          const wakeups = this.boardRouter.evaluateWakeups(
            [postedMsg],
            this.state.sessions,
            this.state.teams,
            Date.now(),
            this.buildWorkspaceRoutingContext(),
          );
          for (const w of wakeups) {
            if (w.event.reason === "mention") {
              const s = this.state.sessions.find((sess) => sess.id === w.sessionId);
              if (s) mentionedSessions.set(s.id, s);
            }
          }
        }
      }
    }

    // Deliver ONE consolidated message to the artifact author (+ any explicitly @mentioned teammates)
    // containing EVERY annotation in this batch that has posted to the thread and not yet been delivered
    // to the author (so partial-failure retry delivers the complete batch: notes 1 + 2, review 619 #2!).
    const pendingAuthorNotify = created.filter((a) => Boolean(a.threadMessageId) && !a.authorNotified);
    if (pendingAuthorNotify.length > 0 && targetArtifact) {
      // Re-scan mentions across all pending notes (e.g., if note 1 mentioned a peer before note 2 failed on Board)
      for (const ann of pendingAuthorNotify) {
        const syntheticMsg: import("../shared/protocol.js").BoardMessage = {
          id: ann.threadMessageId ?? ann.id,
          channel: targetArtifact.channel || targetArtifact.conversationId,
          threadId: targetArtifact.threadId,
          text: ann.text,
          createdAt: ann.createdAt,
          by: { name: ann.author },
        };
        const wakeups = this.boardRouter.evaluateWakeups(
          [syntheticMsg],
          this.state.sessions,
          this.state.teams,
          Date.now(),
          this.buildWorkspaceRoutingContext(),
        );
        for (const w of wakeups) {
          if (w.event.reason === "mention") {
            const s = this.state.sessions.find((sess) => sess.id === w.sessionId);
            if (s) mentionedSessions.set(s.id, s);
          }
        }
      }

      if (authorSession && authorSession.status !== "stopped") {
        mentionedSessions.set(authorSession.id, authorSession);
      }

      const summaryLines = pendingAuthorNotify.map((a, idx) => {
        const where = [
          a.anchor.part,
          a.anchor.side === "old" ? "removed" : undefined,
          a.anchor.startLine ? `L${a.anchor.startLine}` : undefined,
          a.anchor.occurrence && a.anchor.occurrence > 1 ? `#${a.anchor.occurrence}` : undefined,
        ]
          .filter(Boolean)
          .join(" ");
        const quoteBit = a.anchor.quote ? ` "${a.anchor.quote.slice(0, 80)}"` : "";
        return `${idx + 1}. [${a.revisionRef}${where ? ` · ${where}` : ""}]${quoteBit}: ${a.text}`;
      });
      const batchPrompt = [
        `Review feedback on ${revRef} (${targetArtifact.title}) from ${params.author || "you"} (${pendingAuthorNotify.length} ${pendingAuthorNotify.length === 1 ? "annotation" : "annotations"}):`,
        ...summaryLines,
        `Read full details with \`hq2 artifact read ${revRef}\` and reply in the artifact thread.`,
      ].join("\n");

      for (const recipient of mentionedSessions.values()) {
        await this.sendWakeupToSession(
          recipient.id,
          {
            id: randomUUID(),
            threadId: targetArtifact.threadId ?? revRef,
            channel: targetArtifact.channel || targetArtifact.conversationId,
            reason: "mention",
            summary: batchPrompt,
            receivedAt: new Date().toISOString(),
          },
          batchPrompt,
        );
      }

      this.artifactStore.markAnnotationsAuthorNotified(
        targetArtifact.ref,
        pendingAuthorNotify.map((a) => a.id),
      );
      for (const ann of pendingAuthorNotify) {
        ann.authorNotified = true;
      }
    }

    // Revision-scoped Finish review: settles ONLY an exact structured open review request for this exact revision
    let reviewSettled = false;
    let settledRevision: number | undefined;
    if (params.finishReview) {
      const openReq = await this.findOpenReviewRequestForRevision(cleanRef, params.revisionNumber);
      if (openReq) {
        this.workspaceStore.markDecisionSettled(openReq.decisionId);
        this.artifactStore.markRevisionReviewed(cleanRef, params.revisionNumber);
        reviewSettled = true;
        settledRevision = params.revisionNumber;
      } else {
        this.artifactStore.markRevisionReviewed(cleanRef, params.revisionNumber);
      }
    }

    this.broadcastSnapshot();
    return {
      ok: true,
      annotations: created,
      ...(reviewSettled ? { reviewSettled, settledRevision } : {}),
    };
  }

  async annotateArtifact(
    params: AnnotateArtifactInput & { callerSessionId?: string },
  ) {
    // Support annotating host-qualified remote refs (`builder:A1@1`) via RemoteHostProxy (review 484 #3)!
    const qualified = params.revisionRef.trim().match(/^([a-zA-Z0-9._-]+):(A\d+@\d+)$/i);
    if (qualified) {
      const targetHost = qualified[1]!;
      const innerRevRef = qualified[2]!;
      if (targetHost !== "local" && targetHost !== this.hostAlias) {
        const proxy = this.remoteProxies.get(targetHost);
        if (!proxy || proxy.state.status !== "connected") {
          throw new Error(`Remote host "${targetHost}" is not connected; cannot annotate ${params.revisionRef}.`);
        }
        return await proxy.call<ReturnType<ArtifactStore["annotate"]>>("artifact.annotate", {
          ...params,
          revisionRef: innerRevRef,
        });
      }
      params = { ...params, revisionRef: innerRevRef };
    }

    const caller = params.callerSessionId
      ? this.getMergedSessions().find((s) => s.id === params.callerSessionId)
      : undefined;
    const author = params.author?.trim() || caller?.boardProfile || caller?.name || "you";

    const res = this.artifactStore.annotate({
      ...params,
      author,
    });
    if (!res.ok) return res;

    if (!res.deduplicated) {
      const ann = res.annotation;
      const elementSuffix = ann.anchor.elementPath ? `, element \`${ann.anchor.elementPath}\`` : "";
      const quotePrefix = ann.anchor.quote
        ? `> "${ann.anchor.quote}"${ann.anchor.part ? ` (${ann.anchor.part}${elementSuffix})` : ""}\n`
        : ann.anchor.part
          ? `> on ${ann.anchor.part}${elementSuffix}\n`
          : "";
      const threadText = `Annotated **${ann.revisionRef}**:\n${quotePrefix}${ann.text}`;

      const boardReady =
        this.boardRouter.getResolvedTarget().configured &&
        !res.artifact.conversationId.startsWith("standalone:") &&
        Boolean(res.artifact.threadId) &&
        !res.artifact.threadId?.startsWith("local_");

      if (boardReady && res.artifact.threadId) {
        try {
          const posted = await this.boardRouter.replyToThread({
            threadId: res.artifact.threadId,
            text: threadText,
            asProfile: caller?.boardProfile,
          });
          if (posted?.id) {
            this.artifactStore.attachAnnotationThreadMessageId(
              res.artifact.ref,
              ann.id,
              posted.id,
            );
            ann.threadMessageId = posted.id;
            // Only an explicit @mention inside an annotation wakes an agent (spec §7)
            const wakeups = this.boardRouter.evaluateWakeups(
              [posted],
              this.state.sessions,
              this.state.teams,
              Date.now(),
            );
            const mentionOnly = wakeups.filter((w) => w.event.reason === "mention");
            if (mentionOnly.length > 0) {
              this.dispatchBoardWakeupBatch(mentionOnly);
            }
          }
        } catch {
          // Annotation stays saved in ArtifactStore
        }
      } else {
        const localMsg = this.workspaceStore.appendLocalMessage(res.artifact.conversationId, {
          channel: res.artifact.channel,
          threadId: res.artifact.threadId,
          parentId: res.artifact.threadId,
          text: threadText,
          by: caller?.boardProfile ? { profile: caller.boardProfile, name: author } : { name: author },
        });
        this.artifactStore.attachAnnotationThreadMessageId(res.artifact.ref, ann.id, localMsg.id);
        ann.threadMessageId = localMsg.id;
        // Same wakeup discipline in local/no-Board mode: ONLY explicit @mention wakes an agent
        const localWakeups = this.boardRouter.evaluateWakeups(
          [localMsg],
          this.state.sessions,
          this.state.teams,
          Date.now(),
          this.buildWorkspaceRoutingContext(),
        );
        const mentionOnly = localWakeups.filter((w) => w.event.reason === "mention");
        if (mentionOnly.length > 0) {
          this.dispatchBoardWakeupBatch(mentionOnly);
        }
      }
      this.broadcastSnapshot();
    }

    return res;
  }

  async readArtifactWithFederation(ref: string): Promise<import("./artifacts.js").ReadArtifactResult> {
    // Support host-qualified refs (`mini:A1@1`) so independent stores on different machines never collide (review 479)
    const qualified = ref.trim().match(/^([a-zA-Z0-9._-]+):(A\d+(?:@\d+)?)$/i);
    if (qualified) {
      const targetHost = qualified[1]!;
      const innerRef = qualified[2]!;
      if (targetHost === "local" || targetHost === this.hostAlias) {
        return this.artifactStore.read(innerRef);
      }
      const proxy = this.remoteProxies.get(targetHost);
      if (!proxy || proxy.state.status !== "connected") {
        throw new Error(`Remote host "${targetHost}" is not connected; cannot read ${ref}.`);
      }
      const remote = await proxy.call<import("./artifacts.js").ReadArtifactResult>(
        "artifact.read",
        { ref: innerRef },
      );
      if (remote?.artifact) {
        // Always stamp the desk's connection alias (overriding remote default "local"; review 500 #1)
        remote.artifact.originHost = targetHost;
      }
      return remote;
    }

    try {
      return this.artifactStore.read(ref);
    } catch (localErr) {
      for (const [alias, proxy] of this.remoteProxies.entries()) {
        if (proxy.state.status !== "connected") continue;
        try {
          const remote = await proxy.call<import("./artifacts.js").ReadArtifactResult>(
            "artifact.read",
            { ref },
          );
          if (remote?.artifact) {
            // Always stamp the desk's connection alias so openArtifactUrl & Post retain `alias:A1` (review 500 #1)
            remote.artifact.originHost = alias;
            return remote;
          }
        } catch {
          // Try next connected host
        }
      }
      throw localErr;
    }
  }

  async listArtifactsWithFederation(
    conversationId?: string,
  ): Promise<import("../shared/artifacts.js").ArtifactSummary[]> {
    const local = this.artifactStore.list(conversationId).map((a) => ({
      ...a,
      originHost: a.originHost ?? this.hostAlias,
    }));
    const out: import("../shared/artifacts.js").ArtifactSummary[] = [...local];
    for (const [alias, proxy] of this.remoteProxies.entries()) {
      if (proxy.state.status !== "connected") continue;
      try {
        const remote = await proxy.call<import("../shared/artifacts.js").ArtifactSummary[]>(
          "artifact.list",
          conversationId ? { conversationId } : {},
        );
        for (const item of remote ?? []) {
          const bareRef = item.ref.replace(/^[^:]+:/, "");
          const bareRevRef = item.latestRevisionRef.replace(/^[^:]+:/, "");
          out.push({
            ...item,
            originHost: alias,
            ref: `${alias}:${bareRef}`,
            latestRevisionRef: `${alias}:${bareRevRef}`,
          });
        }
      } catch {
        // Ignore remote host errors during listing
      }
    }
    return out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async openArtifactUrl(
    ref: string,
    revision?: number,
    opts?: {
      view?: "read" | "diff" | "walkthrough" | "preview" | "link";
      target?: string;
      quote?: string;
      occurrence?: number;
      noteId?: string;
      threadMessageId?: string;
    },
  ): Promise<{ url: string; ref: string; usedIde2?: boolean; reusedTab?: boolean }> {
    // ALWAYS serve through THIS daemon's local loopback ArtifactBrowserServer (127.0.0.1:<localPort>),
    // proxying remote artifacts via `<host>:A1` so the operator's local browser can ALWAYS reach them (review 484 #3)!
    const qualified = ref.trim().match(/^([a-zA-Z0-9._-]+):(A\d+(?:@\d+)?)$/i);
    const fullRef = revision !== undefined && !ref.includes("@") ? `${ref}@${revision}` : ref;
    const parsed = await this.readArtifactWithFederation(fullRef);
    const originHost = qualified?.[1] ?? parsed.artifact.originHost;
    const isRemote = Boolean(originHost && originHost !== "local" && originHost !== this.hostAlias);
    const urlRef = isRemote ? `${originHost}:${parsed.artifact.ref}` : parsed.artifact.ref;
    const displayOpenedRef = isRemote ? `${originHost}:${parsed.openedRef}` : parsed.openedRef;

    // Recover exact stored annotation anchor via noteId OR hosted reply threadMessageId across daemon restarts (review 620)
    const matchedAnnotation =
      (opts?.noteId
        ? parsed.artifact.annotations.find((a) => a.id === opts.noteId)
        : undefined) ??
      (opts?.threadMessageId
        ? parsed.artifact.annotations.find((a) => a.threadMessageId === opts.threadMessageId)
        : undefined);
    const effectiveView =
      opts?.view ??
      (matchedAnnotation?.anchor.stopId
        ? "walkthrough"
        : matchedAnnotation?.anchor.side ||
            (matchedAnnotation?.anchor.part &&
              parsed.revision.change?.files.some((f) => f.path === matchedAnnotation.anchor.part))
          ? "diff"
          : matchedAnnotation?.anchor.part &&
              parsed.revision.parts.some(
                (p) => p.kind === "html" && p.name === matchedAnnotation.anchor.part,
              )
            ? "preview"
            : matchedAnnotation?.anchor.part
              ? "read"
              : undefined);
    // For walkthrough annotations, route by the stored stopId (two stops can target the same file; review 630)
    const effectiveTarget =
      effectiveView === "walkthrough" && matchedAnnotation?.anchor.stopId
        ? matchedAnnotation.anchor.stopId
        : opts?.target ?? matchedAnnotation?.anchor.part;
    const effectiveQuote = opts?.quote ?? matchedAnnotation?.anchor.quote;
    const effectiveOccurrence = opts?.occurrence ?? matchedAnnotation?.anchor.occurrence;
    const effectiveNoteId = opts?.noteId ?? matchedAnnotation?.id;

    await this.artifactServer.ensureStarted();
    const baseFallbackUrl =
      this.artifactServer.getArtifactUrl(urlRef, parsed.revision.number) ?? "";
    const fallbackQs = new URLSearchParams();
    if (effectiveTarget) fallbackQs.set("part", effectiveTarget);
    if (effectiveQuote) fallbackQs.set("quote", effectiveQuote);
    if (effectiveOccurrence && effectiveOccurrence > 1) {
      fallbackQs.set("occ", String(effectiveOccurrence));
    }
    if (effectiveNoteId) fallbackQs.set("note", effectiveNoteId);
    const fallbackUrl =
      baseFallbackUrl && fallbackQs.toString()
        ? `${baseFallbackUrl}?${fallbackQs.toString()}`
        : baseFallbackUrl;

    // Direct link action -> external URL directly (never goes through ide2)
    if (effectiveView === "link") {
      const linkPart =
        (effectiveTarget &&
          parsed.revision.parts.find(
            (p) => p.kind === "link" && (p.name === effectiveTarget || p.url === effectiveTarget),
          )) ||
        parsed.revision.parts.find((p) => p.kind === "link" && p.url);
      if (linkPart?.url) {
        return { url: linkPart.url, ref: displayOpenedRef, usedIde2: false, reusedTab: false };
      }
    }

    // Direct HTML preview action -> hq2's own trusted review page focused on that HTML part, so the
    // reviewer can annotate elements inside the sandboxed frame (never goes through ide2).
    if (effectiveView === "preview") {
      const htmlPart =
        (effectiveTarget &&
          parsed.revision.parts.find((p) => p.kind === "html" && p.name === effectiveTarget)) ||
        parsed.revision.parts.find((p) => p.kind === "html");
      if (htmlPart && baseFallbackUrl) {
        const previewQs = new URLSearchParams();
        previewQs.set("part", htmlPart.name);
        if (effectiveNoteId) previewQs.set("note", effectiveNoteId);
        return {
          url: `${baseFallbackUrl}?${previewQs.toString()}`,
          ref: displayOpenedRef,
          usedIde2: false,
          reusedTab: false,
        };
      }
      return { url: fallbackUrl, ref: displayOpenedRef, usedIde2: false, reusedTab: false };
    }

    // Determine focused view kind for ide2: doc, diff, or walkthrough
    const hasWalkthrough = Boolean(parsed.revision.walkthrough?.length);
    const hasDiff = Boolean(parsed.revision.change?.files.length);
    const hasDoc = parsed.revision.parts.some(
      (p) => p.kind === "markdown" || p.kind === "text",
    );
    const hasOnlyHtml =
      !hasWalkthrough &&
      !hasDiff &&
      !hasDoc &&
      parsed.revision.parts.some((p) => p.kind === "html");
    const hasOnlyLink =
      !hasWalkthrough &&
      !hasDiff &&
      !hasDoc &&
      !hasOnlyHtml &&
      parsed.revision.parts.some((p) => p.kind === "link" && p.url);

    if (!effectiveView && hasOnlyLink) {
      const lp = parsed.revision.parts.find((p) => p.kind === "link" && p.url)!;
      return { url: lp.url!, ref: displayOpenedRef, usedIde2: false, reusedTab: false };
    }
    if (!effectiveView && hasOnlyHtml) {
      return { url: fallbackUrl, ref: displayOpenedRef, usedIde2: false, reusedTab: false };
    }

    const kindSeg =
      effectiveView === "walkthrough"
        ? "walkthrough"
        : effectiveView === "diff"
          ? "diff"
          : effectiveView === "read"
            ? "doc"
            : hasWalkthrough
              ? "walkthrough"
              : hasDiff
                ? "diff"
                : "doc";

    const hq2BaseUrl = this.artifactServer.getBaseUrl();
    if (hq2BaseUrl) {
      const targetSeg = effectiveTarget ? `/${encodeURIComponent(effectiveTarget)}` : "";
      const qs = new URLSearchParams();
      if (effectiveQuote) qs.set("quote", effectiveQuote);
      if (effectiveOccurrence && effectiveOccurrence > 1) {
        qs.set("occ", String(effectiveOccurrence));
      }
      if (effectiveNoteId) qs.set("note", effectiveNoteId);
      const query = qs.toString() ? `?${qs.toString()}` : "";
      const reviewPath = `/review/${kindSeg}/${encodeURIComponent(urlRef)}/${parsed.revision.number}${targetSeg}${query}`;

      const opened = await this.ide2Bridge.openFocusedReview({
        hq2BaseUrl,
        hq2Token: this.artifactServer.csrfToken,
        reviewPath,
        fallbackUrl,
        configuredBin: this.launchIde2Bin,
        preferenceBin: this.preferenceIde2Bin,
      });
      return {
        url: opened.url,
        ref: displayOpenedRef,
        usedIde2: opened.usedIde2,
        reusedTab: opened.reusedTab,
      };
    }

    return { url: fallbackUrl, ref: displayOpenedRef, usedIde2: false, reusedTab: false };
  }

  readArtifactRawFile(
    ref: string,
    revision: number,
    relPath: string,
  ): { contentBase64: string; mime: string } | null {
    const fullPath = this.artifactStore.resolveStoredFilePath(ref, revision, relPath);
    if (!fullPath) return null;
    const ext = `.${fullPath.split(".").pop()?.toLowerCase() ?? ""}`;
    const mimeMap: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".htm": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".mjs": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".md": "text/markdown; charset=utf-8",
      ".txt": "text/plain; charset=utf-8",
    };
    return {
      contentBase64: readFileSync(fullPath).toString("base64"),
      mime: mimeMap[ext] ?? "application/octet-stream",
    };
  }

  getAssistantSession(): AgentSession | undefined {
    return this.state.sessions.find((s) => s.kind === "assistant");
  }

  getResolvedAssistantSourceRepo(): string | undefined {
    return detectHq2SourceRepoPath(this.config.assistant?.sourceRepoPath);
  }

  getResolvedBugReportRepo(): string {
    return resolveBugReportRepo(
      this.config.assistant?.bugReportRepo,
      this.getResolvedAssistantSourceRepo(),
    );
  }

  getAssistantSnapshot(): AssistantStateSnapshot {
    const cfg = this.config.assistant ?? {};
    const session = this.getAssistantSession();
    const state: AssistantStateSnapshot["state"] =
      cfg.enabled === false ? "disabled" : cfg.harness ? "ready" : "unconfigured";
    return {
      config: {
        enabled: cfg.enabled ?? Boolean(cfg.harness),
        harness: cfg.harness,
        model: cfg.model,
        effort: cfg.effort,
        codeEditPolicy: cfg.codeEditPolicy ?? "ask",
        sourceRepoPath: cfg.sourceRepoPath,
        bugReportRepo: cfg.bugReportRepo,
      },
      state,
      session: session && this.enrichSessionWithPending(session),
      sourceRepoPath: this.getResolvedAssistantSourceRepo(),
      bugReportRepo: this.getResolvedBugReportRepo(),
      codeEditGrant: this.assistantCodeEditGrant,
      pendingCodeEditRequest: this.pendingAssistantCodeEditRequest,
      pendingBugReportRequest: this.pendingAssistantBugReport,
    };
  }

  async updateConfig(params: UpdateHq2ConfigParams): Promise<DaemonSnapshot> {
    const existingGlobal = readGlobalConfigStrict(this.hq2Home);
    const prevAssistant = this.config.assistant ?? {};
    const nextConfig: Hq2Config = { ...existingGlobal };

    if (params.defaultHarness !== undefined) {
      nextConfig.defaultHarness = params.defaultHarness ?? undefined;
    }

    let shouldResetAssistantSession = false;
    if (params.assistant !== undefined) {
      if (params.assistant === null) {
        delete nextConfig.assistant;
        shouldResetAssistantSession = true;
      } else {
        const merged = {
          ...(existingGlobal.assistant ?? {}),
          ...params.assistant,
        };
        if (merged.harness === ("" as HarnessId)) delete merged.harness;
        if (merged.model === "") delete merged.model;
        if (merged.sourceRepoPath === "") delete merged.sourceRepoPath;
        if (merged.bugReportRepo === "") delete merged.bugReportRepo;
        if (merged.enabled === undefined && merged.harness) {
          merged.enabled = true;
        }
        nextConfig.assistant = merged;

        if (
          merged.harness !== prevAssistant.harness ||
          merged.enabled === false ||
          merged.model !== prevAssistant.model ||
          merged.effort !== prevAssistant.effort
        ) {
          shouldResetAssistantSession = true;
        }
        if (merged.codeEditPolicy === "read-only") {
          this.revokeAssistantCodeEdit();
        }
      }
    }

    if (params.analytics !== undefined) {
      if (params.analytics === null) {
        delete nextConfig.analytics;
      } else {
        nextConfig.analytics = {
          ...(existingGlobal.analytics ?? {}),
          ...params.analytics,
        };
      }
    }

    if (params.mentionSuggestions !== undefined) {
      if (params.mentionSuggestions === null) {
        delete nextConfig.mentionSuggestions;
      } else {
        const merged: MentionSuggestionsConfig = {
          ...(existingGlobal.mentionSuggestions ?? {}),
        };
        if (params.mentionSuggestions.enabled !== undefined) {
          merged.enabled = Boolean(params.mentionSuggestions.enabled);
        }
        if (params.mentionSuggestions.threshold !== undefined) {
          const raw = Number(params.mentionSuggestions.threshold);
          if (Number.isFinite(raw)) {
            merged.threshold = Math.max(0, Math.min(1, raw));
          }
        }
        if (params.mentionSuggestions.scope !== undefined) {
          if (
            params.mentionSuggestions.scope === "all_and_peers" ||
            params.mentionSuggestions.scope === "all_only"
          ) {
            merged.scope = params.mentionSuggestions.scope;
          }
        }
        nextConfig.mentionSuggestions = merged;
      }
    }

    if (params.agyAutoApproveHq2Tools !== undefined) {
      if (params.agyAutoApproveHq2Tools === null) {
        delete nextConfig.agyAutoApproveHq2Tools;
      } else {
        nextConfig.agyAutoApproveHq2Tools = Boolean(params.agyAutoApproveHq2Tools);
      }
    }

    if (params.quota !== undefined) {
      if (params.quota === null) {
        delete nextConfig.quota;
      } else {
        const mergedQuota = {
          ...(existingGlobal.quota ?? {}),
          ...params.quota,
        };
        if (mergedQuota.warningThresholdPct !== undefined) {
          mergedQuota.warningThresholdPct = Math.max(
            1,
            Math.min(100, Math.round(Number(mergedQuota.warningThresholdPct))),
          );
        }
        if (mergedQuota.resetBufferSeconds !== undefined) {
          mergedQuota.resetBufferSeconds = Math.max(
            0,
            Math.min(3600, Math.round(Number(mergedQuota.resetBufferSeconds))),
          );
        }
        nextConfig.quota = mergedQuota;
      }
    }

    if (params.notifications !== undefined) {
      if (params.notifications === null) {
        delete nextConfig.notifications;
      } else {
        const prevNotif = existingGlobal.notifications ?? {};
        let nextNtfy = prevNotif.ntfy ? { ...prevNotif.ntfy } : undefined;
        if (params.notifications.ntfy) {
          const patch = params.notifications.ntfy;
          const server =
            patch.server !== undefined
              ? patch.server?.trim()
                ? normalizeNtfyServer(patch.server)
                : undefined
              : nextNtfy?.server;
          const topic =
            patch.topic !== undefined
              ? patch.topic?.trim() || undefined
              : nextNtfy?.topic;
          // Write-only token semantics: undefined or "" leaves stored token intact; null clears it; non-empty updates it.
          const token =
            patch.token === null
              ? undefined
              : typeof patch.token === "string" && patch.token.trim()
                ? patch.token.trim()
                : nextNtfy?.token;
          if (topic) {
            nextNtfy = {
              ...(server ? { server } : {}),
              topic,
              ...(token ? { token } : {}),
            };
          } else if (patch.topic !== undefined) {
            nextNtfy = undefined;
          }
        }
        const mergedNotif = {
          ...prevNotif,
          ...(nextNtfy ? { provider: "ntfy" as const, ntfy: nextNtfy } : {}),
          ...(params.notifications.enabled !== undefined
            ? { enabled: Boolean(params.notifications.enabled) }
            : {}),
          ...(params.notifications.macosBanner !== undefined
            ? { macosBanner: Boolean(params.notifications.macosBanner) }
            : {}),
          ...(params.notifications.rateLimit
            ? {
                rateLimit: {
                  ...(prevNotif.rateLimit ?? {}),
                  ...(params.notifications.rateLimit.maxPerHour !== undefined
                    ? {
                        maxPerHour: Math.max(
                          1,
                          Math.min(100, Math.round(Number(params.notifications.rateLimit.maxPerHour))),
                        ),
                      }
                    : {}),
                },
              }
            : {}),
        };
        if (!nextNtfy && params.notifications.ntfy?.topic !== undefined) {
          delete mergedNotif.ntfy;
          delete mergedNotif.provider;
        }
        nextConfig.notifications = mergedNotif;
      }
    }

    if (params.board !== undefined) {
      if (params.board === null) {
        if (nextConfig.board) delete nextConfig.board.pollIntervalMs;
      } else if (params.board.pollIntervalMs !== undefined) {
        const nextBoard = { ...(existingGlobal.board ?? {}) };
        if (params.board.pollIntervalMs === null) {
          delete nextBoard.pollIntervalMs;
        } else {
          nextBoard.pollIntervalMs = Math.max(
            500,
            Math.min(60_000, Math.round(Number(params.board.pollIntervalMs))),
          );
        }
        nextConfig.board = nextBoard;
      }
    }

    if (params.chatterLimit !== undefined) {
      if (params.chatterLimit === null) {
        delete nextConfig.chatterLimit;
      } else {
        const prevChatter = existingGlobal.chatterLimit ?? { maxWakeups: 8, windowMs: 5 * 60_000 };
        nextConfig.chatterLimit = {
          maxWakeups:
            params.chatterLimit.maxWakeups !== undefined
              ? Math.max(1, Math.min(100, Math.round(Number(params.chatterLimit.maxWakeups))))
              : prevChatter.maxWakeups,
          windowMs:
            params.chatterLimit.windowMs !== undefined
              ? Math.max(10_000, Math.min(3_600_000, Math.round(Number(params.chatterLimit.windowMs))))
              : prevChatter.windowMs,
        };
      }
    }

    if (params.callsigns !== undefined) {
      if (params.callsigns === null) {
        delete nextConfig.callsigns;
      } else {
        const cleaned = [
          ...new Set(
            params.callsigns
              .map((c) => sanitizeAgentName(String(c)))
              .filter(Boolean),
          ),
        ];
        if (cleaned.length === 0) {
          delete nextConfig.callsigns;
        } else {
          nextConfig.callsigns = cleaned;
        }
      }
    }

    saveGlobalHq2Config(nextConfig, this.hq2Home);
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.quotaManager.setConfig(this.config.quota);
    this.boardRouter.setConfig(this.config.board);
    this.boardRouter.setPollIntervalMs(this.config.board?.pollIntervalMs ?? 2000);
    this.boardRouter.setChatterLimit(
      this.config.chatterLimit?.maxWakeups ?? 8,
      this.config.chatterLimit?.windowMs ?? 5 * 60_000,
    );
    if (!this.isAnalyticsEnabled()) {
      this.clearPendingAnalyticsState();
    }

    if (shouldResetAssistantSession) {
      await this.resetAssistantSession({ preserveTranscriptHint: true });
    }

    ensureAssistantGuides({
      hq2Home: this.hq2Home,
      sourceRepoPath: this.getResolvedAssistantSourceRepo(),
      bugReportRepo: this.getResolvedBugReportRepo(),
      boardFlags: this.boardRouter.getResolvedTarget().flagsString,
    });

    this.broadcastSnapshot();
    return this.getSnapshot();
  }

  async ensureAssistantSession(): Promise<AgentSession> {
    const cfg = this.config.assistant ?? {};
    if (cfg.enabled === false || !cfg.harness) {
      throw new Error(
        "No assistant harness is configured. Open Settings (press S) to choose an installed harness.",
      );
    }

    const existing = this.getAssistantSession();
    if (existing && existing.harness === cfg.harness) {
      let dirty = false;
      if (existing.desiredState !== "running") {
        existing.desiredState = "running";
        dirty = true;
      }
      if (existing.status === "stopped" || existing.status === "crashed" || existing.status === "error") {
        existing.status = "completed";
        existing.statusDetail = undefined;
        dirty = true;
      }
      if (dirty) {
        this.saveState();
        this.broadcastSnapshot();
      }
      return existing;
    }
    if (existing) {
      await this.resetAssistantSession({ preserveTranscriptHint: true });
    }

    const paths = getHq2Paths(this.hq2Home);
    mkdirSync(paths.home, { recursive: true });
    const session = await this.createSession({
      name: "hq2-assistant",
      kind: "assistant",
      harness: cfg.harness,
      host: "local",
      cwd: paths.home,
      settings: {
        permissions: "auto",
        model: cfg.model,
        effort: cfg.effort,
        env: { HQ2_SESSION_KIND: "assistant" },
      },
    });
    session.title = "hq2 Assistant";
    this.saveState();
    this.broadcastSnapshot();
    return session;
  }

  async sendAssistantMessage(text: string): Promise<import("../shared/protocol.js").AssistantSendResult> {
    const clean = text.trim();
    if (!clean) throw new Error("Message cannot be empty.");
    const session = await this.ensureAssistantSession();
    const send = await this.sendInputToSession(session.id, clean, {
      literal: true,
      enter: true,
      source: { kind: "human", label: "assistant" },
    });
    this.broadcastSnapshot();
    // The screen needs to know whether the assistant was busy, so it can say so instead of staying silent.
    return { ...session, send };
  }

  async resetAssistantSession(options?: {
    preserveTranscriptHint?: boolean;
  }): Promise<AssistantStateSnapshot> {
    const existing = this.getAssistantSession();
    if (existing) {
      if (options?.preserveTranscriptHint) {
        const streamFile = join(this.hq2Home, "streams", `${existing.id}.items.jsonl`);
        if (existsSync(streamFile)) {
          this.previousAssistantTranscriptPath = streamFile;
        }
      } else {
        this.previousAssistantTranscriptPath = undefined;
      }
      this.mcpServer.revokeTokenForSession(existing.id);
      await this.protocolManager.stopSession(existing.id).catch(() => {});
      await this.tmux.killSession(existing.tmuxSession).catch(() => {});
      this.state.sessions = this.state.sessions.filter((s) => s.id !== existing.id);
      this.saveState();
    }
    if (this.assistantCodeEditGrant?.scope === "once") {
      this.assistantCodeEditGrant = null;
    }
    this.denyPendingAssistantCodeEdit();
    this.cancelPendingAssistantBugReport();
    this.broadcastSnapshot();
    return this.getAssistantSnapshot();
  }

  private getBugReportSensitiveValues(): Array<{ value: string; replacement: string }> {
    const out: Array<{ value: string; replacement: string }> = [];
    const seen = new Set<string>();
    const add = (value: string | undefined, replacement: string) => {
      const clean = value?.trim();
      if (!clean || clean.length < 3 || seen.has(clean)) return;
      seen.add(clean);
      out.push({ value: clean, replacement });
    };
    add(this.config.board?.scope, "<redacted-board-scope>");
    add(this.config.board?.name, "<redacted-board-name>");
    add(this.config.board?.url, "<redacted-board-url>");
    for (const h of this.state.hosts) {
      add(h.target, "<redacted-ssh-host>");
    }
    const sourceRepo = this.getResolvedAssistantSourceRepo();
    for (const t of this.state.teams) {
      if (t.repoRoot && t.repoRoot !== sourceRepo) {
        add(t.repoRoot, "<redacted-repo-path>");
        const base = basename(t.repoRoot);
        if (base !== "hq" && base !== "hq2") add(base, "<redacted-repo>");
      }
    }
    for (const s of this.getMergedSessions()) {
      if (s.repoRoot && s.repoRoot !== sourceRepo) {
        add(s.repoRoot, "<redacted-repo-path>");
      }
    }
    return out;
  }

  draftAssistantBugReport(params: {
    title: string;
    summary: string;
    stepsToReproduce?: string;
    expectedBehavior?: string;
    actualBehavior?: string;
    codePointer?: string;
    logExcerpt?: string;
    includeRecentErrors?: boolean;
    labels?: string[];
    repo?: string;
  }): BugReportDraftResult {
    return buildAndSaveBugReportDraft({
      ...params,
      hq2Home: this.hq2Home,
      harnesses: this.cachedProbes,
      repo: params.repo ?? this.getResolvedBugReportRepo(),
      sourceRepoPath: this.getResolvedAssistantSourceRepo(),
      sensitiveValues: this.getBugReportSensitiveValues(),
    });
  }

  async requestAssistantBugReportSubmit(params: {
    title: string;
    summary?: string;
    stepsToReproduce?: string;
    expectedBehavior?: string;
    actualBehavior?: string;
    codePointer?: string;
    logExcerpt?: string;
    includeRecentErrors?: boolean;
    labels?: string[];
    repo?: string;
    filePath?: string;
    timeoutMs?: number;
  }): Promise<{
    submitted: boolean;
    method?: "gh" | "browser" | "url-only";
    url?: string;
    filePath: string;
    message: string;
  }> {
    let draft: BugReportDraftResult;
    if (params.filePath && existsSync(params.filePath)) {
      const raw = readFileSync(params.filePath, "utf8");
      const sensitiveValues = this.getBugReportSensitiveValues();
      const parsed = parseDraftFileContent(raw, params.title);
      const repo = resolveBugReportRepo(
        params.repo ?? this.config.assistant?.bugReportRepo,
        this.getResolvedAssistantSourceRepo(),
      );
      draft = {
        repo,
        title: redactBugReportText(parsed.title, { sensitiveValues }),
        body: redactBugReportText(parsed.body, { sensitiveValues }),
        labels: params.labels && params.labels.length > 0 ? params.labels : ["bug"],
        filePath: params.filePath,
      };
    } else {
      draft = this.draftAssistantBugReport({
        title: params.title,
        summary: params.summary ?? params.title,
        stepsToReproduce: params.stepsToReproduce,
        expectedBehavior: params.expectedBehavior,
        actualBehavior: params.actualBehavior,
        codePointer: params.codePointer,
        logExcerpt: params.logExcerpt,
        includeRecentErrors: params.includeRecentErrors,
        labels: params.labels,
        repo: params.repo,
      });
    }

    const req: AssistantBugReportRequest = {
      id: randomUUID(),
      repo: draft.repo,
      title: draft.title,
      body: draft.body,
      filePath: draft.filePath,
      labels: draft.labels,
      requestedAt: new Date().toISOString(),
    };
    this.pendingAssistantBugReport = req;
    const assistant = this.getAssistantSession();
    if (assistant) {
      assistant.status = "waiting_for_input";
      assistant.statusDetail = `Review bug report: ${req.title.slice(0, 72)}`;
      assistant.lastActivityAt = req.requestedAt;
      this.saveState();
    }
    this.broadcastSnapshot();
    appendLog(
      getDaemonLogPath(this.hq2Home),
      "info",
      "assistant",
      `Bug report queued for user review (${req.repo}): ${req.title}`,
    );

    const timeoutMs = params.timeoutMs ?? 10 * 60_000;
    return await new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        if (this.pendingAssistantBugReport?.id === req.id) {
          this.pendingAssistantBugReport = null;
          this.assistantBugReportWaiters.delete(req.id);
          if (assistant && assistant.status === "waiting_for_input") {
            assistant.status = this.protocolManager.isBusy(assistant.id) ? "working" : "completed";
            assistant.statusDetail = undefined;
          }
          this.broadcastSnapshot();
          resolveReq({
            submitted: false,
            filePath: req.filePath,
            message: `Timed out waiting for bug-report review in the hq2 TUI. Redacted draft remains saved at ${req.filePath}.`,
          });
        }
      }, timeoutMs);

      this.assistantBugReportWaiters.set(req.id, (decision) => {
        clearTimeout(timer);
        resolveReq({
          ...decision,
          filePath: req.filePath,
        });
      });
    });
  }

  respondAssistantBugReport(params: {
    requestId?: string;
    decision: "submit" | "cancel";
  }): { snapshot: AssistantStateSnapshot; result?: SubmitBugReportResult } {
    const pending = this.pendingAssistantBugReport;
    if (params.requestId !== undefined && pending?.id !== params.requestId) {
      throw new Error("This bug-report request has expired or was replaced.");
    }
    const assistant = this.getAssistantSession();
    if (!pending) {
      return { snapshot: this.getAssistantSnapshot() };
    }

    this.pendingAssistantBugReport = null;
    const waiter = this.assistantBugReportWaiters.get(pending.id);
    this.assistantBugReportWaiters.delete(pending.id);

    if (assistant && assistant.status === "waiting_for_input") {
      assistant.status = this.protocolManager.isBusy(assistant.id) ? "working" : "completed";
      assistant.statusDetail = undefined;
      this.saveState();
    }

    if (params.decision === "cancel") {
      this.broadcastSnapshot();
      waiter?.({
        submitted: false,
        message: `Bug report canceled by user. Draft saved locally at ${pending.filePath}.`,
      });
      return { snapshot: this.getAssistantSnapshot() };
    }

    // Re-read draft file in case user edited it in $EDITOR, and re-redact for safety!
    let finalTitle = pending.title;
    let finalBody = pending.body;
    if (existsSync(pending.filePath)) {
      const parsed = parseDraftFileContent(readFileSync(pending.filePath, "utf8"), pending.title);
      const sensitiveValues = this.getBugReportSensitiveValues();
      finalTitle = redactBugReportText(parsed.title, { sensitiveValues });
      finalBody = redactBugReportText(parsed.body, { sensitiveValues });
    }

    const submitRes = submitBugReportToGitHub({
      repo: pending.repo,
      title: finalTitle,
      body: finalBody,
      labels: pending.labels,
      filePath: pending.filePath,
      execGh: this.execGh,
      openBrowser: this.openBrowser,
    });
    appendLog(
      getDaemonLogPath(this.hq2Home),
      "info",
      "assistant",
      `Bug report submitted (${submitRes.method}) → ${submitRes.url}`,
    );
    this.broadcastSnapshot();
    waiter?.({
      submitted: true,
      method: submitRes.method,
      url: submitRes.url,
      message: submitRes.message,
    });
    return { snapshot: this.getAssistantSnapshot(), result: submitRes };
  }

  private cancelPendingAssistantBugReport(): void {
    const pending = this.pendingAssistantBugReport;
    if (!pending) return;
    this.pendingAssistantBugReport = null;
    const waiter = this.assistantBugReportWaiters.get(pending.id);
    this.assistantBugReportWaiters.delete(pending.id);
    waiter?.({ submitted: false, message: "Bug report canceled (assistant reset)." });
  }

  async requestAssistantCodeEdit(
    reason: string,
    timeoutMs = 10 * 60_000,
  ): Promise<{ approved: boolean; scope?: "once" | "session"; message: string }> {
    const sourceRepoPath = this.getResolvedAssistantSourceRepo();
    if (!sourceRepoPath) {
      return {
        approved: false,
        message: "No editable hq2 source repository path is configured (set it in Settings via S).",
      };
    }
    const policy = this.config.assistant?.codeEditPolicy ?? "ask";
    if (policy === "read-only") {
      return {
        approved: false,
        message: `Denied: assistant code-edit policy is set to "read-only" in Settings (press S).`,
      };
    }
    if (this.assistantCodeEditGrant) {
      return {
        approved: true,
        scope: this.assistantCodeEditGrant.scope,
        message: `Already authorized (${this.assistantCodeEditGrant.scope}) for ${sourceRepoPath}.`,
      };
    }

    const req: AssistantCodeEditRequest = {
      id: randomUUID(),
      reason: reason.trim() || "Modify hq2 source code",
      requestedAt: new Date().toISOString(),
      sourceRepoPath,
    };
    this.pendingAssistantCodeEditRequest = req;
    const assistant = this.getAssistantSession();
    this.trackAnalytics({
      type: "request.lifecycle",
      stage: "appeared",
      requestKind: "assistant_edit",
      sessionId: assistant?.id,
      harness: assistant?.harness,
    });
    if (assistant) {
      assistant.status = "waiting_for_input";
      assistant.statusDetail = `Authorize hq2 code edit: ${req.reason.slice(0, 80)}`;
      assistant.lastActivityAt = req.requestedAt;
      this.saveState();
    }
    this.broadcastSnapshot();
    appendLog(getDaemonLogPath(this.hq2Home), "info", "assistant", `Code-edit authorization requested: ${req.reason}`);

    return await new Promise((resolveReq) => {
      const timer = setTimeout(() => {
        if (this.pendingAssistantCodeEditRequest?.id === req.id) {
          this.pendingAssistantCodeEditRequest = null;
          this.assistantCodeEditWaiters.delete(req.id);
          if (assistant && assistant.status === "waiting_for_input") {
            assistant.status = "working";
            assistant.statusDetail = undefined;
          }
          const reqMs = Date.parse(req.requestedAt);
          this.trackAnalytics({
            type: "request.lifecycle",
            stage: "answered",
            requestKind: "assistant_edit",
            outcome: "timeout",
            waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
            sessionId: assistant?.id,
            harness: assistant?.harness,
          });
          this.broadcastSnapshot();
          resolveReq({
            approved: false,
            message: "Timed out waiting for human code-edit authorization in the hq2 TUI.",
          });
        }
      }, timeoutMs);

      this.assistantCodeEditWaiters.set(req.id, (decision) => {
        clearTimeout(timer);
        if (decision.approved) {
          resolveReq({
            approved: true,
            scope: decision.scope,
            message: `APPROVED (${decision.scope}) — you may now edit ${sourceRepoPath}. Remember to run typecheck/build/tests and reload via \`hq2 assistant reload-daemon\`.`,
          });
        } else {
          resolveReq({
            approved: false,
            message: "DENIED by user — do not modify hq2 source code.",
          });
        }
      });
    });
  }

  respondAssistantCodeEdit(params: {
    requestId?: string;
    decision: "once" | "session" | "deny";
    reason?: string;
  }): AssistantStateSnapshot {
    const pending = this.pendingAssistantCodeEditRequest;
    if (params.requestId !== undefined && pending?.id !== params.requestId) {
      throw new Error("This code-edit request has expired or was replaced.");
    }
    const assistant = this.getAssistantSession();

    if (params.decision === "deny") {
      this.assistantCodeEditGrant = null;
      this.pendingAssistantCodeEditRequest = null;
      if (pending) {
        const waiter = this.assistantCodeEditWaiters.get(pending.id);
        this.assistantCodeEditWaiters.delete(pending.id);
        waiter?.({ approved: false });
      }
      if (assistant && assistant.status === "waiting_for_input") {
        assistant.status = this.protocolManager.isBusy(assistant.id) ? "working" : "completed";
        assistant.statusDetail = undefined;
      }
      appendLog(getDaemonLogPath(this.hq2Home), "info", "assistant", "Code-edit authorization denied.");
    } else {
      const policy = this.config.assistant?.codeEditPolicy ?? "ask";
      if (policy === "read-only") {
        throw new Error('Cannot grant code-edit authorization while codeEditPolicy is "read-only".');
      }
      this.assistantCodeEditGrant = {
        scope: params.decision,
        grantedAt: new Date().toISOString(),
        reason: params.reason ?? pending?.reason,
      };
      this.pendingAssistantCodeEditRequest = null;
      if (pending) {
        const waiter = this.assistantCodeEditWaiters.get(pending.id);
        this.assistantCodeEditWaiters.delete(pending.id);
        waiter?.({ approved: true, scope: params.decision });
      }
      if (assistant && assistant.status === "waiting_for_input") {
        assistant.status = this.protocolManager.isBusy(assistant.id) ? "working" : "completed";
        assistant.statusDetail = undefined;
      }
      appendLog(
        getDaemonLogPath(this.hq2Home),
        "info",
        "assistant",
        `Code-edit authorization granted (${params.decision}).`,
      );
    }

    if (pending) {
      const reqMs = Date.parse(pending.requestedAt);
      this.trackAnalytics({
        type: "request.lifecycle",
        stage: "answered",
        requestKind: "assistant_edit",
        outcome: params.decision,
        waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
        sessionId: assistant?.id,
        harness: assistant?.harness,
      });
    }

    this.saveState();
    this.broadcastSnapshot();
    return this.getAssistantSnapshot();
  }

  revokeAssistantCodeEdit(): AssistantStateSnapshot {
    this.assistantCodeEditGrant = null;
    this.denyPendingAssistantCodeEdit();
    this.broadcastSnapshot();
    return this.getAssistantSnapshot();
  }

  private denyPendingAssistantCodeEdit(): void {
    const pending = this.pendingAssistantCodeEditRequest;
    if (!pending) return;
    this.pendingAssistantCodeEditRequest = null;
    const waiter = this.assistantCodeEditWaiters.get(pending.id);
    this.assistantCodeEditWaiters.delete(pending.id);
    waiter?.({ approved: false });
    const assistant = this.getAssistantSession();
    if (assistant && assistant.status === "waiting_for_input") {
      assistant.status = this.protocolManager.isBusy(assistant.id) ? "working" : "completed";
      assistant.statusDetail = undefined;
    }
  }

  async reloadDaemonFromAssistant(): Promise<{ ok: boolean; message: string }> {
    if (!this.assistantCodeEditGrant) {
      throw new Error(
        "Reloading hq2d requires an active code-edit authorization grant. Request approval with `hq2 assistant request-code-edit` first.",
      );
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    appendLog(
      getDaemonLogPath(this.hq2Home),
      "info",
      "assistant",
      "Scheduling safe hq2d service reload requested by authorized assistant.",
    );
    if (process.platform === "darwin") {
      setTimeout(() => {
        try {
          const child = spawn("launchctl", ["kickstart", "-k", `gui/${uid}/dev.expect2.hq2d`], {
            detached: true,
            stdio: "ignore",
          });
          child.unref();
        } catch {
          // ignore
        }
      }, 350);
      return {
        ok: true,
        message: `Scheduled LaunchAgent reload (launchctl kickstart -k gui/${uid}/dev.expect2.hq2d). Running sessions stay alive.`,
      };
    }
    if (process.platform === "linux") {
      setTimeout(() => {
        try {
          const child = spawn("systemctl", ["--user", "restart", "hq2d"], {
            detached: true,
            stdio: "ignore",
          });
          child.unref();
        } catch {
          // ignore
        }
      }, 350);
      return {
        ok: true,
        message: "Scheduled systemd user service reload (systemctl --user restart hq2d).",
      };
    }
    return {
      ok: false,
      message: `Automatic OS service reload is unsupported on platform ${process.platform}.`,
    };
  }

  getDiagnostics(): Record<string, unknown> {
    const paths = getHq2Paths(this.hq2Home);
    const daemonLogTail = readRecentLogLines(paths.logPath, 40);
    const tuiLogTail = readRecentLogLines(getTuiLogPath(this.hq2Home), 25);
    const recentDaemonErrors = daemonLogTail.filter((l) => /\[(ERROR|WARN)\]/i.test(l)).slice(-15);
    const recentTuiErrors = tuiLogTail.filter((l) => /\[(ERROR|WARN)\]/i.test(l)).slice(-10);

    const { bin: resolvedIde2, source: ide2Source } = resolveIde2BinaryWithSource({
      configuredBin: this.launchIde2Bin,
      preferenceBin: this.preferenceIde2Bin,
    });

    return {
      daemonPid: process.pid,
      daemonBuildId: this.buildId,
      hostAlias: this.hostAlias,
      hq2Home: paths.home,
      socketPath: paths.socketPath,
      ide2Bin:
        this.launchIde2Bin ||
        process.env.HQ2_IDE2_BIN?.trim() ||
        (!this.previewMode ? this.preferenceIde2Bin : undefined) ||
        null,
      ide2Source,
      resolvedIde2: resolvedIde2
        ? [resolvedIde2.command, ...resolvedIde2.prefixArgs].join(" ")
        : null,
      sourceRepoPath: this.getResolvedAssistantSourceRepo() ?? null,
      logs: {
        daemonLogPath: paths.logPath,
        tuiLogPath: getTuiLogPath(this.hq2Home),
        statePath: paths.statePath,
        configPath: paths.configPath,
        streamsDir: join(paths.home, "streams"),
      },
      board: {
        configured: this.boardRouter.getResolvedTarget().configured,
        target: this.boardRouter.getResolvedTarget().label,
        auth: this.cachedBoardAuth ?? null,
      },
      harnesses: this.cachedProbes.map((h) => ({
        id: h.id,
        available: h.available,
        binary: h.binary,
        version: h.version ?? null,
      })),
      assistant: this.getAssistantSnapshot(),
      quotas: {
        enabled: this.quotaManager.isEnabled(),
        harnesses: this.quotaManager.getAllStates(),
        deferred: this.quotaManager.getAllDeferred(),
      },
      teamsCount: this.state.teams.length,
      sessionsSummary: this.getMergedSessions().map((s) => ({
        id: s.id,
        name: s.name,
        role: s.role ?? null,
        teamId: s.teamId ?? null,
        harness: s.harness,
        model: s.model ?? null,
        runtimeMode: s.runtimeMode ?? "interactive",
        status: s.status,
        statusDetail: s.statusDetail ?? null,
        hasPendingInteraction: Boolean(
          s.pendingInteraction || (s.pendingInteractions && s.pendingInteractions.length > 0),
        ),
        pendingInteraction: s.pendingInteraction ?? s.pendingInteractions?.[0] ?? null,
        boardProfile: s.boardProfile ?? null,
        lastActivityAt: s.lastActivityAt,
      })),
      recentDaemonErrors,
      recentTuiErrors,
    };
  }

  // Include pending starts and stopped sessions that the user can resume.
  private readonly reservedNames = new Set<string>();
  /** Full planned roster of a team while `createTeam` is still launching its members. */
  private readonly plannedTeamRosters = new Map<
    string,
    Array<{ name: string; profile: string; harness: string; host: string; branch?: string }>
  >();

  private async withAgentNames<T>(
    requests: readonly (string | undefined)[],
    run: (names: string[]) => Promise<T>,
  ): Promise<T> {
    const used = new Set(this.getMergedSessions().map(s => s.name.toLowerCase()));
    const assistant = this.getAssistantSession();
    if (assistant) used.add(assistant.name.toLowerCase());
    for (const name of this.reservedNames) used.add(name);
    const names = requests.map(raw => {
      if (!raw?.trim()) return "";
      const name = sanitizeAgentName(raw);
      if (!name) throw new Error("Agent name must include a letter, digit, underscore or hyphen.");
      if (used.has(name)) throw new Error('Agent name "' + name + '" is already in use. Choose another name.');
      used.add(name);
      return name;
    });
    for (let i = 0; i < names.length; i++) {
      if (!names[i]) {
        names[i] = allocateCallsign(used, this.config.callsigns);
        used.add(names[i]!);
      }
    }
    for (const name of names) this.reservedNames.add(name);
    try {
      return await run(names);
    } finally {
      for (const name of names) this.reservedNames.delete(name);
    }
  }

  async createSession(params: CreateSessionParams): Promise<AgentSession> {
    const session = await this.withAgentNames([params.name], ([chosenName]) =>
      this.createSessionWithName(params, chosenName!),
    );
    if (session.teamId && session.kind !== "work" && session.kind !== "assistant") {
      await this.syncTeamPageAdmission(session.teamId).catch(() => {});
      await this.refreshTeamRulesAfterRosterChange(session.teamId).catch(() => {});
    }
    return session;
  }

  private async createSessionWithName(params: CreateSessionParams, chosenName: string): Promise<AgentSession> {
    const targetHost = params.host?.trim() || "local";
    if (targetHost !== "local" && targetHost !== this.hostAlias) {
      const proxy = this.requireRemoteProxy(targetHost);
      const remoteSession = await proxy.call<AgentSession>("session.create", {
        ...params,
        name: chosenName,
        host: targetHost,
      });
      await this.refreshRemoteSnapshot(targetHost);
      return remoteSession;
    }

    let effectiveCwd = resolve(params.cwd);
    let repoRoot = params.repoRoot ? resolve(params.repoRoot) : undefined;
    let repoOriginUrl = params.repoOriginUrl;
    let branch: string | undefined;

    // Cross-host auto-clone when cwd doesn't exist locally but repoOriginUrl is provided
    if (!existsSync(effectiveCwd) && repoOriginUrl) {
      repoRoot = await ensureRemoteRepoClone({
        originUrl: repoOriginUrl,
        hq2Home: this.hq2Home,
      });
      effectiveCwd = repoRoot;
    }

    if (!repoRoot && existsSync(effectiveCwd)) {
      const repoInfo = await inspectGitRepo(effectiveCwd);
      if (repoInfo) {
        repoRoot = repoInfo.repoRoot;
        repoOriginUrl = repoOriginUrl ?? repoInfo.originUrl;
        branch = repoInfo.currentBranch;
      }
    }

    const team = params.teamId ? this.state.teams.find((t) => t.id === params.teamId) : undefined;
    const scope = team ? team.name : "solo";

    const isAssistant = params.kind === "assistant";
    const id = randomUUID();
    const tmuxSession = buildTmuxSessionName(isAssistant ? "assistant" : scope, chosenName, id);
    const boardProfile = isAssistant
      ? undefined
      : params.boardProfile ??
        (team
          ? `${sanitizeSlug(team.name)}-${sanitizeSlug(chosenName)}`
          : this.allocateStandaloneBoardProfile(chosenName, undefined, id));

    const useProtocol = this.supportsProtocol(params.harness);
    const session: AgentSession = {
      id,
      name: chosenName,
      ...(isAssistant ? { kind: "assistant" as const } : {}),
      ...(params.role?.trim() ? { role: params.role.trim().toLowerCase() } : {}),
      teamId: isAssistant ? undefined : params.teamId,
      boardProfile,
      host: this.hostAlias,
      harness: params.harness,
      settings: params.settings ?? {},
      repoRoot,
      repoOriginUrl,
      cwd: effectiveCwd,
      branch,
      tmuxSession,
      runtimeMode: useProtocol ? "protocol" : "interactive",
      harnessSessionPersisted: false,
      desiredState: "running",
      status: params.prompt ? "working" : "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      initialPrompt: params.prompt,
      persistentRules: params.persistentRules,
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
    this.refreshSessionMetadataFromDisk(session);

    const missingBinaryMsg = !this.hasCustomProtocolSpawner
      ? this.getMissingHarnessBinaryError(params.harness)
      : null;
    if (missingBinaryMsg) {
      session.status = "error";
      session.statusDetail = missingBinaryMsg;
      this.state.sessions.push(session);
      this.protocolManager.seedError(session.id, missingBinaryMsg);
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      this.broadcast({ type: "notice", level: "error", text: missingBinaryMsg });
      this.broadcastSnapshot();
      return session;
    }

    if (useProtocol) {
      this.state.sessions.push(session);
      if (params.prompt?.trim()) {
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        this.broadcastSnapshot();
        void this.protocolManager.sendMessage(session, params.prompt.trim());
      } else {
        this.protocolManager.seedInfo(
          session.id,
          `Ready (${params.harness} · protocol mode) — type a message below or press Enter to open the native TUI.`,
        );
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        this.broadcastSnapshot();
      }
      if (!isAssistant && session.teamId) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
      return session;
    }

    const built = await this.buildHarnessLaunch(session, "start", {
      prompt: params.prompt,
    });
    if (built.preassignedSessionId) {
      session.harnessSessionId = built.preassignedSessionId;
    }

    await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
    await this.spawnInTmux(session, built);

    this.state.sessions.push(session);
    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    if (!isAssistant && session.teamId) {
      void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
    }
    return session;
  }

  private async buildUntemplatedTeamContext(params: {
    team: Team;
    agentName: string;
    role?: string;
    profile: string;
    host: string;
    requireJoinPrompt?: boolean;
  }): Promise<{ persistentRules: string; initialPrompt?: string }> {
    const boardFlags = this.boardRouter.getResolvedTarget().flagsString;
    const flagPart = boardFlags ? ` (${boardFlags})` : "";
    const rolePart = params.role?.trim() ? `, role \`${params.role.trim().toLowerCase()}\`` : "";
    const ruleLines = [
      `You are \`${params.agentName}\` on team \`${params.team.name}\` (channel \`#${params.team.boardChannel}\`, profile \`${params.profile}\`, Board mention \`@hq2/${params.profile}\`${rolePart}, host \`${params.host}\`).`,
      `Coordinate all work in threads on Vercel Board in \`#${params.team.boardChannel}\` with \`--as ${params.profile}\`${flagPart} — reply in the originating thread (\`hq2 board reply <threadId> "..."\` or \`hq2 send <peer> --thread <threadId> "..."\`), mention \`@hq2/<profile>\` to wake specific teammates (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`), and publish finished reviewable units as artifacts into the work thread (\`hq2 artifact publish --thread <threadId> ...\`, updating with \`--revise\`). Run \`hq2 peers\` anytime to see active teammates, roles, and standalone agents.`,
    ];
    if (params.team.task?.trim()) {
      ruleLines.push(`Team goal: ${params.team.task.trim()}`);
    }

    let initialPrompt: string | undefined;
    if (params.team.task?.trim() || params.requireJoinPrompt) {
      const joinLine = await this.renderSystemPrompt(
        "join-team-fallback",
        {
          "team.name": params.team.name,
          "team.channel": `#${params.team.boardChannel}`,
          "agent.name": params.agentName,
          "agent.profile": params.profile,
        },
        {
          repoRoot: params.team.repoRoot,
          fallback: `Coordinate with team \`${params.team.name}\` in \`#${params.team.boardChannel}\` using \`--as ${params.profile}\`.`,
        },
      );
      initialPrompt = params.team.task?.trim()
        ? `${joinLine}\n\n${params.team.task.trim()}`
        : joinLine;
    }

    return {
      persistentRules: [ruleLines.join("\n"), this.liveTeamRosterBlock(params.team)]
        .filter(Boolean)
        .join("\n\n"),
      initialPrompt,
    };
  }

  /** Persistent team members (not ephemeral work helpers or the assistant) in current state. */
  private teamAgentMembers(teamId: string): AgentSession[] {
    return this.state.sessions.filter(
      (s) => s.teamId === teamId && s.kind !== "work" && s.kind !== "assistant",
    );
  }

  private currentTeamRosterMembers(
    team: Team,
  ): Array<{ name: string; profile: string; harness: string; host: string; branch?: string }> {
    const planned = this.plannedTeamRosters.get(team.id);
    if (planned) return planned;
    return this.getMergedSessions()
      .filter((s) => s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant")
      .map((s) => ({
        name: s.name,
        profile: s.boardProfile ?? `${team.name}-${sanitizeSlug(s.name)}`,
        harness: s.harness,
        host: s.host,
        branch: s.branch,
      }));
  }

  private formatCurrentTeamRoster(team: Team): string {
    return formatTeamRoster(this.currentTeamRosterMembers(team));
  }

  /**
   * Short generated roster block appended to every team member's rules (stock and untemplated
   * models) so agents see the live membership even when the human-authored team context still
   * names an older roster. The team context itself is never edited.
   */
  private liveTeamRosterBlock(team: Team): string {
    const members = this.currentTeamRosterMembers(team).map(({ branch: _branch, ...m }) => m);
    if (members.length === 0) return "";
    return `${LIVE_TEAM_ROSTER_HEADING}\n${formatTeamRoster(members)}`;
  }

  /**
   * Resolves the team's cooperation-model template. `ok: false` means the team names a
   * template that can no longer be found, so callers must keep the stored rules.
   */
  private resolveTeamTemplateForRender(
    team: Team,
  ): { ok: true; template?: TeamTemplate } | { ok: false } {
    if (!team.templateName) return { ok: true };
    const teamWorkspace =
      team.repoRoot ?? (team.cwd ? findWorkspaceRoot(team.cwd) ?? undefined : undefined);
    const template = this.listTemplates(teamWorkspace).find((t) => t.name === team.templateName);
    return template ? { ok: true, template } : { ok: false };
  }

  /**
   * Renders one team member's `persistentRules` from the team's current state (cooperation
   * model, task, roster). Shared by the cooperation-model edit path, every (re)launch, and
   * roster changes. Never mutates human-authored team fields.
   */
  private async renderTeamRulesForMember(
    team: Team,
    template: TeamTemplate | undefined,
    s: AgentSession,
  ): Promise<string> {
    const profile = s.boardProfile ?? `${team.name}-${sanitizeSlug(s.name)}`;
    const rendered = template
      ? await this.renderTeamTemplateWithTransforms(
          template,
          {
            team: {
              name: team.name,
              channel: `#${team.boardChannel}`,
              baseRef: team.baseRef ?? "HEAD",
            },
            agent: {
              name: s.name,
              role: s.role,
              profile,
              branch: s.branch ?? team.baseRef ?? "HEAD",
              host: s.host,
              cwd: s.cwd,
              harness: s.harness,
            },
            repo: {
              name: basename(team.repoRoot ?? s.repoRoot ?? s.cwd),
              root: team.repoRoot ?? s.repoRoot ?? s.cwd,
            },
            board: { flags: this.boardRouter.getResolvedTarget().flagsString },
            task: team.task,
          },
          { repoRoot: team.repoRoot ?? s.repoRoot },
        )
      : await this.buildUntemplatedTeamContext({
          team,
          agentName: s.name,
          role: s.role,
          profile,
          host: s.host,
        });
    return rendered.persistentRules;
  }

  /**
   * Returns a team member's rules re-rendered from current team state, storing them on the
   * session when they changed. Falls back to the stored text if rendering fails.
   */
  private async currentTeamRulesForSession(session: AgentSession, team: Team): Promise<string | undefined> {
    const resolved = this.resolveTeamTemplateForRender(team);
    if (!resolved.ok) return session.persistentRules;
    let next: string;
    try {
      next = await this.renderTeamRulesForMember(team, resolved.template, session);
    } catch (err) {
      this.log(
        "warn",
        `Keeping stored team rules for ${session.name}: re-render failed (${err instanceof Error ? err.message : String(err)})`,
      );
      return session.persistentRules;
    }
    if (next !== session.persistentRules) {
      session.persistentRules = next;
      const live = this.state.sessions.find((s) => s.id === session.id);
      if (live && live !== session) live.persistentRules = next;
      if (live) this.saveState();
    }
    return next;
  }

  /**
   * Re-renders `persistentRules` for every remaining team member after the roster changed.
   * Recycles only idle protocol workers whose rules changed (as the cooperation-model edit
   * path does); busy, permission-blocked, or interactive sessions pick the rules up at their
   * next launch and are never interrupted.
   */
  private async refreshTeamRulesAfterRosterChange(teamId: string | undefined): Promise<void> {
    if (!teamId) return;
    const team = this.state.teams.find((t) => t.id === teamId);
    if (!team) return;
    const resolved = this.resolveTeamTemplateForRender(team);
    if (!resolved.ok) return;
    let changed = false;
    for (const s of this.teamAgentMembers(team.id)) {
      let next: string;
      try {
        next = await this.renderTeamRulesForMember(team, resolved.template, s);
      } catch {
        continue;
      }
      if (next === s.persistentRules) continue;
      s.persistentRules = next;
      changed = true;
      if (
        s.runtimeMode === "protocol" &&
        !this.protocolManager.isBusy(s.id) &&
        s.status !== "working" &&
        s.status !== "waiting_for_input"
      ) {
        await this.protocolManager.stopSession(s.id, { forAttach: true });
      }
      this.broadcast({ type: "session.updated", session: s });
    }
    if (changed) {
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  async createTeam(params: CreateTeamParams): Promise<{ team: Team; sessions: AgentSession[] }> {
    return this.withAgentNames(params.slots.map(slot => slot.name), slotNames =>
      this.createTeamWithReservedNames(params, slotNames),
    );
  }

  private async createTeamWithReservedNames(params: CreateTeamParams, slotNames: string[]): Promise<{ team: Team; sessions: AgentSession[] }> {
    const teamSlug = sanitizeSlug(params.name);
    if (!teamSlug) throw new Error("Team name is required.");
    this.maybeLazilyLinkSkillsForNewHarnessDirs();

    const absCwd = resolve(params.cwd);
    const repoInfo = existsSync(absCwd) ? await inspectGitRepo(absCwd) : null;
    const workspaceRoot = repoInfo?.repoRoot ?? findWorkspaceRoot(absCwd) ?? undefined;
    const rawTemplateName = params.templateName?.trim().toLowerCase();
    const useTemplate = Boolean(rawTemplateName && rawTemplateName !== "none");
    const copyFromRef = params.copyContextFromTeam?.trim();

    let template: TeamTemplate | undefined;
    if (useTemplate) {
      const templates = this.listTemplates(workspaceRoot);
      template = templates.find((t) => t.name === rawTemplateName);
      if (!template) {
        throw new Error(
          `Unknown template "${params.templateName}". Available: ${templates.map((t) => t.name).join(", ")}`,
        );
      }
      if (template.taskRequirement === "required" && !params.task?.trim()) {
        throw new Error(`Template "${template.name}" requires a task prompt.`);
      }
    }

    let resolvedContext = params.context?.trim() || undefined;
    if (copyFromRef) {
      const sourceTeam = this.getMergedTeams().find(
        (t) => t.id === copyFromRef || t.name === copyFromRef,
      );
      if (!sourceTeam) {
        throw new Error(`Source team "${copyFromRef}" not found.`);
      }
      if (!sourceTeam.context?.trim()) {
        throw new Error(`Team "${sourceTeam.name}" has no shared context to copy.`);
      }
      resolvedContext = resolvedContext ?? sourceTeam.context.trim();
    }

    const team: Team = {
      id: randomUUID(),
      name: teamSlug,
      ...(template ? { templateName: template.name } : {}),
      task: params.task?.trim() || undefined,
      context: resolvedContext,
      ...(params.subagents ?? template?.defaults.subagents
        ? { subagents: params.subagents ?? template?.defaults.subagents }
        : {}),
      ...(params.ephemeralSubagents ? { ephemeralSubagents: params.ephemeralSubagents } : {}),
      ...(params.ephemeralEffort && params.ephemeralEffort !== "inherit"
        ? { ephemeralEffort: this.validateEffortLevel(params.ephemeralEffort, "ephemeralEffort") }
        : {}),
      ...(params.ephemeralModels
        ? (() => {
            const cleaned: Partial<Record<HarnessId, string>> = {};
            for (const [k, v] of Object.entries(params.ephemeralModels)) {
              const norm = this.validateOptionalModelName(v, `ephemeralModels.${k}`);
              if (norm) cleaned[k as HarnessId] = norm;
            }
            return Object.keys(cleaned).length > 0 ? { ephemeralModels: cleaned } : {};
          })()
        : {}),
      ...(params.ephemeralMaxPerTeam !== undefined
        ? {
            ephemeralMaxPerTeam: this.validateMaxHelpers(
              params.ephemeralMaxPerTeam,
              "ephemeralMaxPerTeam",
            ),
          }
        : {}),
      ...(params.ephemeralMaxPerAgent !== undefined
        ? {
            ephemeralMaxPerAgent: this.validateMaxHelpers(
              params.ephemeralMaxPerAgent,
              "ephemeralMaxPerAgent",
            ),
          }
        : {}),
      boardChannel: `hq/${teamSlug}`,
      cwd: absCwd,
      repoRoot: repoInfo?.repoRoot,
      repoOriginUrl: repoInfo?.originUrl,
      baseRef: params.baseRef ?? repoInfo?.defaultBaseRef ?? "HEAD",
      createdAt: new Date().toISOString(),
    };

    this.state.teams.push(team);
    this.saveState();

    const plannedSlots = params.slots.map((slot, index) => {
      const agentName = slotNames[index]!;
      const host = slot.host?.trim() || "local";
      const branch = repoInfo?.currentBranch ?? team.baseRef ?? "HEAD";
      const profile = `${team.name}-${sanitizeSlug(agentName)}`;
      const role = slot.role?.trim().toLowerCase() || undefined;
      return { slot, agentName, role, host, branch, profile };
    });

    const boardFlags = this.boardRouter.getResolvedTarget().flagsString;
    const repoName = repoInfo?.repoName ?? basename(resolve(params.cwd));
    const createdSessions: AgentSession[] = [];

    this.plannedTeamRosters.set(
      team.id,
      plannedSlots.map((planned) => ({
        name: planned.agentName,
        profile: planned.profile,
        harness: planned.slot.harness,
        host: planned.host,
        branch: planned.branch,
      })),
    );
    try {
      for (const planned of plannedSlots) {
        const mergedSettings: HarnessSettings = template
          ? {
              permissions: template.defaults.permissions,
              subagents: team.subagents ?? template.defaults.subagents,
              swarmsAndWorkflows: template.defaults.swarmsAndWorkflows,
              ...(planned.slot.settings ?? {}),
            }
          : {
              permissions: "auto",
              ...(team.subagents ? { subagents: team.subagents } : {}),
              ...(planned.slot.settings ?? {}),
            };

        const rendered = template
          ? await this.renderTeamTemplateWithTransforms(
              template,
              {
                team: {
                  name: team.name,
                  channel: `#${team.boardChannel}`,
                  baseRef: team.baseRef ?? "HEAD",
                },
                agent: {
                  name: planned.agentName,
                  role: planned.role,
                  profile: planned.profile,
                  branch: planned.branch,
                  host: planned.host,
                  cwd: params.cwd,
                  harness: planned.slot.harness,
                },
                repo: {
                  name: repoName,
                  root: repoInfo?.repoRoot ?? params.cwd,
                },
                board: { flags: boardFlags },
                task: team.task,
              },
              { repoRoot: team.repoRoot },
            )
          : await this.buildUntemplatedTeamContext({
              team,
              agentName: planned.agentName,
              role: planned.role,
              profile: planned.profile,
              host: planned.host,
            });

        if (planned.slot.importSession) {
          const imported = await this.importExternalSessionWithName({
            harness: planned.slot.harness,
            host: planned.host,
            sessionId: planned.slot.importSession.sessionId,
            cwd: params.cwd,
            name: planned.agentName,
            fork: planned.slot.importSession.fork,
            stopBackground: planned.slot.importSession.stopBackground,
            intoTeamId: team.id,
            roleName: planned.role ?? planned.agentName,
            settings: mergedSettings,
          }, planned.agentName);
          createdSessions.push(imported);
        } else {
          const session = await this.createSessionWithName({
            name: planned.agentName,
            role: planned.role,
            harness: planned.slot.harness,
            host: planned.host,
            cwd: params.cwd,
            repoRoot: team.repoRoot,
            repoOriginUrl: team.repoOriginUrl,
            baseRef: team.baseRef,
            prompt: rendered.initialPrompt,
            persistentRules: rendered.persistentRules,
            settings: mergedSettings,
            teamId: team.id,
            boardProfile: planned.profile,
          }, planned.agentName);
          createdSessions.push(session);
        }
      }
    } finally {
      this.plannedTeamRosters.delete(team.id);
    }

    this.broadcast({ type: "team.updated", team });
    this.broadcastSnapshot();
    await this.syncTeamPageAdmission(team.id).catch(() => {});
    // Members that failed to launch (or were renamed on import) shrink the planned roster.
    await this.refreshTeamRulesAfterRosterChange(team.id).catch(() => {});
    return { team, sessions: createdSessions };
  }

  async addTeamMember(params: TeamAddMemberParams): Promise<AgentSession> {
    return this.withAgentNames([params.name], ([agentName]) =>
      this.addTeamMemberWithName(params, agentName!),
    );
  }

  private async addTeamMemberWithName(params: TeamAddMemberParams, agentName: string): Promise<AgentSession> {
    const team = this.state.teams.find((t) => t.id === params.teamId || t.name === params.teamId);
    if (!team) throw new Error(`Team "${params.teamId}" not found.`);

    const teamWorkspace =
      team.repoRoot ?? (team.cwd ? findWorkspaceRoot(team.cwd) ?? undefined : undefined);
    const templates = team.templateName ? this.listTemplates(teamWorkspace) : [];
    const template = team.templateName
      ? templates.find((t) => t.name === team.templateName)
      : undefined;
    const teamSessions = this.getMergedSessions().filter((s) => s.teamId === team.id);
    const role = params.role?.trim().toLowerCase() || undefined;
    const host = params.host?.trim() || "local";
    const profile = `${team.name}-${sanitizeSlug(agentName)}`;
    const branch = team.baseRef ?? "HEAD";

    const cwdBase = team.repoRoot ?? team.cwd ?? teamSessions[0]?.cwd ?? process.cwd();
    const rendered = template
      ? await this.renderTeamTemplateWithTransforms(
          template,
          {
            team: {
              name: team.name,
              channel: `#${team.boardChannel}`,
              baseRef: team.baseRef ?? "HEAD",
            },
            agent: {
              name: agentName,
              role,
              profile,
              branch,
              host,
              cwd: cwdBase,
              harness: params.harness,
            },
            repo: {
              name: basename(cwdBase),
              root: team.repoRoot ?? cwdBase,
            },
            board: { flags: this.boardRouter.getResolvedTarget().flagsString },
            task: team.task,
          },
          { midFlightJoiner: true, repoRoot: team.repoRoot },
        )
      : await this.buildUntemplatedTeamContext({
          team,
          agentName,
          role,
          profile,
          host,
        });

    let session: AgentSession;
    if (params.importSession) {
      session = await this.importExternalSessionWithName({
        harness: params.harness,
        host,
        sessionId: params.importSession.sessionId,
        cwd: params.importSession.cwd ?? cwdBase,
        name: agentName,
        fork: params.importSession.fork,
        stopBackground: params.importSession.stopBackground,
        intoTeamId: team.id,
        roleName: role,
        settings: params.settings,
      }, agentName);
    } else {
      session = await this.createSessionWithName({
        name: agentName,
        role,
        harness: params.harness,
        host,
        cwd: cwdBase,
        repoRoot: team.repoRoot,
        repoOriginUrl: team.repoOriginUrl,
        baseRef: team.baseRef,
        prompt: rendered.initialPrompt,
        persistentRules: rendered.persistentRules,
        settings: params.settings,
        teamId: team.id,
        boardProfile: profile,
      }, agentName);
    }

    // Best-effort 1-line join notice on Vercel Board (`--as hq2`)
    const joinNoticeText = await this.renderSystemPrompt(
      "board-notice-joined",
      {
        "agent.name": agentName,
        "agent.profile": profile,
        "agent.harness": params.harness,
        "agent.host": host,
        "agent.branch": session.branch ?? "in-place",
        "team.name": team.name,
      },
      {
        repoRoot: team.repoRoot,
        fallback: `Joined team: @${profile} (${params.harness} on ${host}, branch \`${session.branch ?? "in-place"}\`)`,
      },
    );
    if (joinNoticeText) {
      void this.boardRouter
        .postMessage({
          channel: team.boardChannel,
          asProfile: "hq2",
          text: joinNoticeText,
        })
        .catch(() => {});
    }

    await this.syncTeamPageAdmission(team.id).catch(() => {});
    await this.refreshTeamRulesAfterRosterChange(team.id).catch(() => {});
    return session;
  }

  async discoverExternalSessions(options?: {
    host?: string;
    harness?: HarnessId;
  }): Promise<ExternalSessionCandidate[]> {
    const managedIds = new Set(
      this.getMergedSessions()
        .map((s) => s.harnessSessionId)
        .filter((id): id is string => Boolean(id)),
    );

    const results: ExternalSessionCandidate[] = [];

    if (!options?.host || options.host === "local" || options.host === this.hostAlias) {
      const localFound = await discoverAllExternalSessions(this.registry, {
        host: this.hostAlias,
        harness: options?.harness,
        managedSessionIds: managedIds,
      });
      results.push(...localFound);
    }

    for (const [alias, proxy] of this.remoteProxies.entries()) {
      if (options?.host && options.host !== alias) continue;
      if (proxy.state.status !== "connected") continue;
      try {
        const remoteFound = await proxy.call<ExternalSessionCandidate[]>("import.discover", {
          harness: options?.harness,
        });
        results.push(...remoteFound.map((c) => ({ ...c, host: alias })));
      } catch {
        // ignore offline host
      }
    }

    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async importExternalSession(params: ImportSessionParams): Promise<AgentSession> {
    const session = await this.withAgentNames([params.name ?? params.roleName], ([chosenName]) =>
      this.importExternalSessionWithName(params, chosenName!),
    );
    if (session.teamId && session.kind !== "work" && session.kind !== "assistant") {
      await this.refreshTeamRulesAfterRosterChange(session.teamId).catch(() => {});
    }
    return session;
  }

  private async importExternalSessionWithName(params: ImportSessionParams, chosenName: string): Promise<AgentSession> {
    const targetHost = params.host?.trim() || "local";
    if (targetHost !== "local" && targetHost !== this.hostAlias) {
      const proxy = this.requireRemoteProxy(targetHost);
      const remoteSession = await proxy.call<AgentSession>("import.session", {
        ...params,
        name: chosenName,
        host: targetHost,
      });
      await this.refreshRemoteSnapshot(targetHost);
      return remoteSession;
    }

    // Look up external metadata for live-PID collision protection
    const discovered = await discoverAllExternalSessions(this.registry, {
      host: this.hostAlias,
      harness: params.harness,
    });
    const candidate = discovered.find((c) => c.sessionId === params.sessionId);

    const collision = resolveImportCollisionPolicy({
      candidate,
      requestedFork: params.fork,
      stopBackground: params.stopBackground,
    });

    if (collision.requiresStopBackground && candidate?.pid) {
      try {
        process.kill(candidate.pid, "SIGTERM");
      } catch {
        // ignore if already gone
      }
    }

    const effectiveCwd = resolve(params.cwd || candidate?.cwd || process.cwd());
    const repoInfo = existsSync(effectiveCwd) ? await inspectGitRepo(effectiveCwd) : null;
    const branch = candidate?.gitBranch ?? repoInfo?.currentBranch;

    const team = params.intoTeamId
      ? this.state.teams.find((t) => t.id === params.intoTeamId || t.name === params.intoTeamId)
      : undefined;
    const scope = team ? team.name : "solo";

    const rawImportedTitle = (params.title ?? candidate?.title ?? "").replace(/\s+/g, " ").trim();
    const isShortIdFallback =
      rawImportedTitle.length > 0 &&
      params.sessionId.toLowerCase().startsWith(rawImportedTitle.toLowerCase()) &&
      rawImportedTitle.length <= 12;
    const importedTitle =
      rawImportedTitle && !isShortIdFallback ? rawImportedTitle.slice(0, 120) : undefined;

    const id = randomUUID();
    const boardProfile = team
      ? `${sanitizeSlug(team.name)}-${sanitizeSlug(chosenName)}`
      : this.allocateStandaloneBoardProfile(chosenName, importedTitle, id);

    let prompt: string | undefined;
    let persistentRules: string | undefined;

    if (team) {
      const templates = team.templateName
        ? this.listTemplates(team.repoRoot ?? repoInfo?.repoRoot)
        : [];
      const template = team.templateName
        ? templates.find((t) => t.name === team.templateName)
        : undefined;
      const importedRole = params.roleName?.trim().toLowerCase() || undefined;
      if (template) {
        const rendered = await this.renderTeamTemplateWithTransforms(
          template,
          {
            team: {
              name: team.name,
              channel: `#${team.boardChannel}`,
              baseRef: team.baseRef ?? "HEAD",
            },
            agent: {
              name: chosenName,
              role: importedRole,
              profile: boardProfile,
              branch: branch ?? "main",
              host: this.hostAlias,
              cwd: effectiveCwd,
              harness: params.harness,
            },
            repo: {
              name: repoInfo?.repoName ?? basename(effectiveCwd),
              root: repoInfo?.repoRoot ?? effectiveCwd,
            },
            board: { flags: this.boardRouter.getResolvedTarget().flagsString },
            task: team.task,
          },
          { midFlightJoiner: true, repoRoot: team.repoRoot ?? repoInfo?.repoRoot },
        );
        prompt = rendered.initialPrompt;
        persistentRules = rendered.persistentRules;
      } else {
        const rendered = await this.buildUntemplatedTeamContext({
          team,
          agentName: chosenName,
          role: importedRole,
          profile: boardProfile,
          host: this.hostAlias,
        });
        prompt = rendered.initialPrompt;
        persistentRules = rendered.persistentRules;
      }
    } else {
      const standaloneImportPrompt = await this.renderSystemPrompt(
        "import-standalone",
        {
          "agent.name": chosenName,
          "agent.title": importedTitle ?? chosenName,
          "agent.profile": boardProfile ?? chosenName,
          "agent.branch": branch ?? "",
          "agent.host": this.hostAlias,
          "agent.cwd": effectiveCwd,
          "agent.harness": params.harness,
          "repo.name": repoInfo?.repoName ?? basename(effectiveCwd),
        },
        { repoRoot: repoInfo?.repoRoot, fallback: "" },
      );
      if (standaloneImportPrompt) {
        prompt = standaloneImportPrompt;
      }
    }

    const useProtocol = this.supportsProtocol(params.harness);
    const session: AgentSession = {
      id,
      name: chosenName,
      ...(team && params.roleName?.trim() ? { role: params.roleName.trim().toLowerCase() } : {}),
      title: importedTitle,
      teamId: team?.id,
      boardProfile,
      host: this.hostAlias,
      harness: params.harness,
      settings: params.settings ?? {},
      repoRoot: repoInfo?.repoRoot,
      repoOriginUrl: repoInfo?.originUrl,
      cwd: effectiveCwd,
      branch,
      tmuxSession: buildTmuxSessionName(scope, chosenName, id),
      harnessSessionId: collision.shouldFork ? undefined : params.sessionId,
      runtimeMode: useProtocol ? "protocol" : "interactive",
      harnessSessionPersisted: !collision.shouldFork,
      importedFrom: {
        originalSessionId: params.sessionId,
        forked: collision.shouldFork,
        importedAt: new Date().toISOString(),
      },
      desiredState: "running",
      status: prompt ? "working" : "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      initialPrompt: prompt,
      persistentRules,
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };
    this.refreshSessionMetadataFromDisk(session);

    if (useProtocol) {
      this.protocolManager.seedInfo(
        session.id,
        `Imported ${params.harness} session (${params.sessionId.slice(0, 8)}…${collision.shouldFork ? ", forked" : ""}) · protocol mode. Type a message below or press Enter to open native TUI.`,
      );
      this.state.sessions.push(session);
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      this.broadcastSnapshot();
      if (collision.warning) {
        this.broadcast({ type: "notice", level: "warn", text: collision.warning });
      }
      if (prompt?.trim()) {
        void this.protocolManager.sendMessage(session, prompt.trim());
      }
      return session;
    }

    const built = await this.buildHarnessLaunch(session, "import", {
      prompt,
      originalSessionId: params.sessionId,
      fork: collision.shouldFork,
    });
    if (built.preassignedSessionId) {
      session.harnessSessionId = built.preassignedSessionId;
    }

    await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
    await this.spawnInTmux(session, built);

    this.state.sessions.push(session);
    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    if (collision.warning) {
      this.broadcast({ type: "notice", level: "warn", text: collision.warning });
    }
    return session;
  }

  async stopSession(sessionIdOrName: string): Promise<AgentSession> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      const updated = await proxy.call<AgentSession>("session.stop", { target: resolved.session.id });
      await this.refreshRemoteSnapshot(resolved.remoteHost);
      return updated;
    }

    const session = resolved.session;
    // Persist private prompt & runner queue cancellations fail-closed BEFORE marking the
    // session stopped so an I/O failure leaves cancellation retryable rather than falsely
    // acknowledging Stop while durable queued work remains on disk.
    const prevPrivatePrompts = new Map(this.privateWakeupPrompts);
    let clearedDaemonPrivatePrompts = false;
    try {
      clearedDaemonPrivatePrompts = this.clearPrivateWakeupPromptsForSession(session.id, {
        throwOnError: true,
      });
      await this.protocolManager.stopSession(session.id, { clearQueue: true });
    } catch (err) {
      if (clearedDaemonPrivatePrompts) {
        this.privateWakeupPrompts.clear();
        for (const [k, v] of prevPrivatePrompts.entries()) {
          this.privateWakeupPrompts.set(k, v);
        }
        try {
          this.savePrivateWakeupPromptsToDisk();
        } catch {
          // best-effort rollback
        }
      }
      throw err;
    }

    session.desiredState = "stopped";
    session.status = "stopped";
    session.statusDetail = undefined;
    session.activeBoardThreadId = undefined;
    session.activeBoardThreadIds = undefined;
    session.activeBoardChannel = undefined;
    session.activeAcceptedTurn = undefined;
    session.queuedMessagesCount = 0;
    session.queuedWakeups = session.queuedWakeups.filter(
      (w) => !this.isPrivateAssignmentWakeup(w),
    );
    session.lastActivityAt = new Date().toISOString();
    this.clearFlushTimer(session.id);
    this.mcpServer.revokeTokenForSession(session.id);
    await this.tmux.killSession(session.tmuxSession);
    void this.pageAskBridge
      .onSessionUnavailable(session.id, `Agent session "${session.name}" is stopped.`)
      .catch(() => {});
    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
    return session;
  }

  async startSession(sessionIdOrName: string, nudgePrompt?: string): Promise<AgentSession> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      const updated = await proxy.call<AgentSession>("session.start", {
        target: resolved.session.id,
        nudgePrompt,
      });
      await this.refreshRemoteSnapshot(resolved.remoteHost);
      await this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      return updated;
    }

    const session = resolved.session;
    if (this.isSessionTeleportFenced(session)) {
      throw new Error(
        `Session "${session.name}" has an unresolved teleport move (${session.pendingTeleportMove?.phase ?? "fenced"}) and cannot be started until reconciled.`,
      );
    }
    if (!this.hasCustomProtocolSpawner) {
      const missingMsg = this.getMissingHarnessBinaryError(session.harness);
      if (missingMsg) {
        this.markSessionMissingBinaryError(session, missingMsg);
        throw new Error(missingMsg);
      }
    }
    if (
      session.status === "crashed" ||
      session.status === "error" ||
      session.status === "stopped"
    ) {
      await this.protocolManager.stopSession(session.id, { forAttach: true }).catch(() => {});
    }
    session.desiredState = "running";
    session.restartCountWindow = [];
    session.status = nudgePrompt ? "working" : "completed";
    session.statusDetail = undefined;
    session.activeBoardThreadId = undefined;
    session.activeBoardThreadIds = undefined;
    session.activeBoardChannel = undefined;
    session.activeAcceptedTurn = undefined;
    session.lastActivityAt = new Date().toISOString();

    const aliveInTmux = await this.tmux.hasSession(session.tmuxSession);
    if (!aliveInTmux && (session.runtimeMode === "protocol" || this.supportsProtocol(session.harness))) {
      session.runtimeMode = "protocol";
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      this.broadcastSnapshot();
      if (nudgePrompt?.trim()) {
        void this.protocolManager.sendMessage(session, nudgePrompt.trim());
      } else if (this.protocolManager.getQueuedCount(session.id) > 0) {
        void this.protocolManager.drainQueue(session.id);
      }
      // Deliver any completed helper results that finished while this owner was stopped
      void this.flushUndeliveredWorkResultsForOwner(session);
      await this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      return session;
    }

    if (!aliveInTmux) {
      const built = await this.buildHarnessLaunch(session, "resume", { nudgePrompt });
      await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
      await this.spawnInTmux(session, built);
    }

    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    await this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
    return session;
  }

  async removeSession(sessionIdOrName: string): Promise<void> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      await proxy.call("session.remove", {
        target: resolved.session.id,
      });
      await this.refreshRemoteSnapshot(resolved.remoteHost);
      return;
    }

    const session = resolved.session;
    this.clearFlushTimer(session.id);
    this.mcpServer.revokeTokenForSession(session.id);
    this.removeSessionAnalyticsState(session.id);
    this.clearPrivateWakeupPromptsForSession(session.id);
    await this.protocolManager.stopSession(session.id, { clearQueue: true });
    await this.tmux.killSession(session.tmuxSession);
    void this.pageAskBridge
      .onSessionUnavailable(session.id, `Agent session "${session.name}" was removed.`)
      .catch(() => {});

    if (session.teamId) {
      const team = this.state.teams.find((t) => t.id === session.teamId);
      if (team) {
        const removeText = await this.renderSystemPrompt(
          "board-notice-removed",
          {
            "agent.profile": session.boardProfile ?? session.name,
            "agent.name": session.name,
          },
          {
            repoRoot: team.repoRoot,
            fallback: `Removed teammate: @${session.boardProfile ?? session.name}`,
          },
        );
        if (removeText) {
          void this.boardRouter
            .postMessage({
              channel: team.boardChannel,
              asProfile: "hq2",
              text: removeText,
            })
            .catch(() => {});
        }
      }
      // Team helpers (`s.teamId === session.teamId`) belong to the team and MUST survive
      // individual persistent teammate removal untouched!
    } else if (session.kind !== "work") {
      // Standalone owner removal cleans up only that standalone owner's personal helpers (`!s.teamId`)
      // under the existing clean+merged safety rule.
      const standaloneWorks = this.state.sessions.filter(
        (s) =>
          s.kind === "work" &&
          !s.teamId &&
          s.work &&
          s.work.ownerSessionId === session.id &&
          s.work.state !== "done",
      );
      for (const w of standaloneWorks) {
        const doneRes = await this.completeWork({
          workId: w.work!.workId,
          operatorOverride: true,
        }).catch(() => null);
        if (doneRes?.removedWorktree) {
          await this.removeSession(w.id);
        }
      }
    }

    this.state.sessions = this.state.sessions.filter((s) => s.id !== session.id);
    this.saveState();
    if (session.teamId && session.kind !== "work" && session.kind !== "assistant") {
      await this.syncTeamPageAdmission(session.teamId).catch(() => {});
      await this.refreshTeamRulesAfterRosterChange(session.teamId).catch(() => {});
    }
    this.broadcast({ type: "session.removed", sessionId: session.id });
    this.broadcastSnapshot();
  }

  async moveSession(params: MoveSessionParams): Promise<AgentSession> {
    const resolved = this.findSession(params.target);
    if (!resolved) throw new Error(`Session "${params.target}" not found.`);
    if (resolved.remoteHost) {
      const previousRemoteTeamId = resolved.session.teamId;
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      const updated = await proxy.call<AgentSession>("session.move", {
        ...params,
        target: resolved.session.id,
      });
      await this.refreshRemoteSnapshot(resolved.remoteHost);
      if (updated.kind !== "work" && updated.kind !== "assistant") {
        if (previousRemoteTeamId) await this.syncTeamPageAdmissionWithRetry(previousRemoteTeamId);
        if (updated.teamId && updated.teamId !== previousRemoteTeamId) {
          await this.syncTeamPageAdmissionWithRetry(updated.teamId);
        }
      }
      return updated;
    }

    const session = resolved.session;
    const rawTargetTeam = typeof params.intoTeamId === "string" ? params.intoTeamId.trim() : "";
    const targetTeam = rawTargetTeam
      ? this.state.teams.find((t) => t.id === rawTargetTeam || t.name === rawTargetTeam)
      : undefined;
    if (rawTargetTeam && !targetTeam) {
      throw new Error(`Team "${rawTargetTeam}" not found.`);
    }

    const previousTeamId = session.teamId;
    const oldTeam = previousTeamId
      ? this.state.teams.find((t) => t.id === previousTeamId)
      : undefined;

    if ((oldTeam?.id ?? undefined) === (targetTeam?.id ?? undefined)) {
      return session;
    }

    const oldProfile = session.boardProfile ?? session.name;
    const wasRunning = session.desiredState === "running";
    this.clearFlushTimer(session.id);
    session.queuedWakeups = [];

    let joinPrompt: string | undefined;

    if (!targetTeam) {
      // Pull out to Standalone, keeping a unique taggable boardProfile
      session.teamId = undefined;
      session.role = undefined;
      session.boardProfile = this.allocateStandaloneBoardProfile(
        session.name,
        session.title,
        session.id,
      );
      session.persistentRules = undefined;
      session.initialPrompt = undefined;
    } else {
      const newProfile = `${sanitizeSlug(targetTeam.name)}-${sanitizeSlug(session.name)}`;
      const templates = targetTeam.templateName
        ? this.listTemplates(targetTeam.repoRoot ?? session.repoRoot)
        : [];
      const template = targetTeam.templateName
        ? templates.find((t) => t.name === targetTeam.templateName)
        : undefined;

      const rendered = template
        ? await this.renderTeamTemplateWithTransforms(
            template,
            {
              team: {
                name: targetTeam.name,
                channel: `#${targetTeam.boardChannel}`,
                baseRef: targetTeam.baseRef ?? "HEAD",
              },
              agent: {
                name: session.name,
                role: session.role,
                profile: newProfile,
                branch: session.branch ?? targetTeam.baseRef ?? "main",
                host: session.host,
                cwd: session.cwd,
                harness: session.harness,
              },
              repo: {
                name: basename(targetTeam.repoRoot ?? session.repoRoot ?? session.cwd),
                root: targetTeam.repoRoot ?? session.repoRoot ?? session.cwd,
              },
              board: { flags: this.boardRouter.getResolvedTarget().flagsString },
              task: targetTeam.task,
            },
            { midFlightJoiner: true, repoRoot: targetTeam.repoRoot ?? session.repoRoot },
          )
        : await this.buildUntemplatedTeamContext({
            team: targetTeam,
            agentName: session.name,
            role: session.role,
            profile: newProfile,
            host: session.host,
            requireJoinPrompt: true,
          });

      session.teamId = targetTeam.id;
      session.boardProfile = newProfile;
      session.persistentRules = rendered.persistentRules;
      session.initialPrompt = rendered.initialPrompt;
      joinPrompt = rendered.initialPrompt;
    }

    session.lastActivityAt = new Date().toISOString();

    // Post Board updates (best-effort)
    if (oldTeam) {
      const oldNotice = targetTeam
        ? await this.renderSystemPrompt(
            "board-notice-moved",
            {
              oldProfile: oldProfile ?? session.name,
              targetTeam: targetTeam.name,
              "agent.name": session.name,
            },
            {
              repoRoot: oldTeam.repoRoot,
              fallback: `Moved teammate @${oldProfile} to team ${targetTeam.name}`,
            },
          )
        : await this.renderSystemPrompt(
            "board-notice-left",
            {
              oldProfile: oldProfile ?? session.name,
              "agent.name": session.name,
            },
            {
              repoRoot: oldTeam.repoRoot,
              fallback: `Left team: @${oldProfile} (moved to standalone)`,
            },
          );
      if (oldNotice) {
        void this.boardRouter
          .postMessage({
            channel: oldTeam.boardChannel,
            asProfile: "hq2",
            text: oldNotice,
          })
          .catch(() => {});
      }
    }
    if (targetTeam) {
      const joinNotice = await this.renderSystemPrompt(
        "board-notice-joined",
        {
          "agent.name": session.name,
          "agent.profile": session.boardProfile ?? session.name,
          "agent.harness": session.harness,
          "agent.host": session.host,
          "agent.branch": session.branch ?? "in-place",
          "team.name": targetTeam.name,
        },
        {
          repoRoot: targetTeam.repoRoot ?? session.repoRoot,
          fallback: `Joined team: @${session.boardProfile ?? session.name} (${session.harness} on ${session.host}, branch \`${session.branch ?? "in-place"}\`)`,
        },
      );
      if (joinNotice) {
        void this.boardRouter
          .postMessage({
            channel: targetTeam.boardChannel,
            asProfile: "hq2",
            text: joinNotice,
          })
          .catch(() => {});
      }
    }

    // Default: keep live when pulling out to Standalone; restart via --resume when joining a Team
    const shouldRestart = params.restart ?? Boolean(targetTeam);

    this.saveState();

    // A66@4 MOVED_TEAM: Reconcile BOTH source and destination teams' StandingTeamAdmission
    // so the old team's Page drops the old profile and the destination team's Page gains the new one.
    if (session.kind !== "work" && session.kind !== "assistant") {
      if (previousTeamId) {
        await this.syncTeamPageAdmissionWithRetry(previousTeamId);
      }
      if (targetTeam?.id && targetTeam.id !== previousTeamId) {
        await this.syncTeamPageAdmissionWithRetry(targetTeam.id);
      }
      await this.refreshTeamRulesAfterRosterChange(previousTeamId).catch(() => {});
      await this.refreshTeamRulesAfterRosterChange(targetTeam?.id).catch(() => {});
    }

    if (wasRunning) {
      if (shouldRestart) {
        await this.protocolManager.stopSession(session.id, { forAttach: true });
        await this.tmux.killSession(session.tmuxSession);
        await this.startSession(session.id, joinPrompt);
      } else {
        const displayTitle = session.title?.trim() || session.name;
        const label = targetTeam
          ? `${targetTeam.name}/${session.name}`
          : displayTitle.slice(0, 48);
        if (await this.tmux.hasSession(session.tmuxSession)) {
          await this.tmux.setSessionOption(session.tmuxSession, "@hq2_label", label);
          if (session.boardProfile) {
            await this.tmux.setSessionEnv(session.tmuxSession, "BOARD_PROFILE", session.boardProfile);
            await this.tmux.setSessionEnv(
              session.tmuxSession,
              "HQ2_BOARD_PROFILE",
              session.boardProfile,
            );
          }
        }
        if (joinPrompt) {
          await this.sendInputToSession(session.id, joinPrompt, {
            literal: true,
            enter: true,
          }).catch(() => {});
        }
      }
    }

    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    return session;
  }

  async updateTeamContext(params: UpdateTeamContextParams): Promise<Team> {
    const team = this.state.teams.find(
      (t) => t.id === params.target || t.name === params.target,
    );
    if (!team) throw new Error(`Team "${params.target}" not found.`);
    const nextContext = params.context?.trim() || undefined;
    team.context = nextContext;
    this.saveState();

    // Recycle idle warm protocol workers on this team so their next turn loads the updated context
    const members = this.state.sessions.filter((s) => s.teamId === team.id);
    for (const s of members) {
      if (s.runtimeMode === "protocol" && !this.protocolManager.isBusy(s.id)) {
        await this.protocolManager.stopSession(s.id, { forAttach: true });
      }
    }

    this.broadcast({ type: "team.updated", team });
    this.broadcastSnapshot();
    return team;
  }

  async updateTeamTemplate(params: UpdateTeamTemplateParams): Promise<Team> {
    const team = this.state.teams.find(
      (t) => t.id === params.target || t.name === params.target,
    );
    if (!team) throw new Error(`Team "${params.target}" not found.`);

    const prevTemplateName = team.templateName;
    const rawNext = params.templateName?.trim().toLowerCase();
    const useTemplate = Boolean(rawNext && rawNext !== "none");
    const teamWorkspace =
      team.repoRoot ?? (team.cwd ? findWorkspaceRoot(team.cwd) ?? undefined : undefined);

    let nextTemplate: TeamTemplate | undefined;
    if (useTemplate) {
      const templates = this.listTemplates(teamWorkspace);
      nextTemplate = templates.find((t) => t.name === rawNext);
      if (!nextTemplate) {
        throw new Error(
          `Unknown cooperation model "${params.templateName}". Available: ${templates.map((t) => t.name).join(", ")}`,
        );
      }
      if (nextTemplate.taskRequirement === "required" && !team.task?.trim()) {
        throw new Error(`Template "${nextTemplate.name}" requires a task prompt.`);
      }
    }

    team.templateName = nextTemplate?.name;
    const members = this.teamAgentMembers(team.id);

    for (const s of members) {
      s.persistentRules = await this.renderTeamRulesForMember(team, nextTemplate, s);
      // Recycle idle warm protocol workers so the next turn loads the new cooperation model rules
      if (s.runtimeMode === "protocol" && !this.protocolManager.isBusy(s.id)) {
        await this.protocolManager.stopSession(s.id, { forAttach: true });
      }
      this.broadcast({ type: "session.updated", session: s });
    }

    this.saveState();
    this.broadcast({ type: "team.updated", team });
    this.broadcastSnapshot();

    if (prevTemplateName !== team.templateName) {
      const fromLabel = prevTemplateName ?? "none";
      const toLabel = team.templateName ?? "none";
      const desc = nextTemplate?.description ? ` — ${nextTemplate.description}` : "";
      void this.boardRouter
        .postMessage({
          channel: team.boardChannel,
          asProfile: "hq2",
          text: `Cooperation model changed: ${fromLabel} → ${toLabel}${desc}`,
        })
        .catch(() => {});
    }

    return team;
  }

  async updateTeamSettings(params: UpdateTeamSettingsParams): Promise<Team> {
    const team = this.state.teams.find(
      (t) => t.id === params.target || t.name === params.target,
    );
    if (!team) {
      throw new Error(`Team "${params.target}" not found.`);
    }

    // Validate the ENTIRE request up front before mutating team or member state (atomic save).
    let nextSubagents: "inherit" | "on" | "off" | undefined;
    if (params.subagents !== undefined) {
      if (params.subagents !== "inherit" && params.subagents !== "on" && params.subagents !== "off") {
        throw new Error(`Invalid subagents "${String(params.subagents)}". Expected on, off, or inherit.`);
      }
      nextSubagents = params.subagents;
    }

    let nextEphemeralSubagents: "inherit" | "on" | "off" | undefined;
    if (params.ephemeralSubagents !== undefined) {
      if (
        params.ephemeralSubagents !== "inherit" &&
        params.ephemeralSubagents !== "on" &&
        params.ephemeralSubagents !== "off"
      ) {
        throw new Error(
          `Invalid ephemeralSubagents "${String(params.ephemeralSubagents)}". Expected on, off, or inherit.`,
        );
      }
      nextEphemeralSubagents = params.ephemeralSubagents;
    }

    let hasEphemeralEffortUpdate = false;
    let nextEphemeralEffort: EffortLevel | undefined;
    if (params.ephemeralEffort !== undefined) {
      hasEphemeralEffortUpdate = true;
      nextEphemeralEffort =
        params.ephemeralEffort === "inherit"
          ? undefined
          : this.validateEffortLevel(params.ephemeralEffort, "ephemeralEffort");
    }

    let hasEphemeralMaxPerTeamUpdate = false;
    let nextEphemeralMaxPerTeam: number | undefined;
    if (params.ephemeralMaxPerTeam !== undefined) {
      hasEphemeralMaxPerTeamUpdate = true;
      nextEphemeralMaxPerTeam =
        params.ephemeralMaxPerTeam === null
          ? undefined
          : this.validateMaxHelpers(params.ephemeralMaxPerTeam, "ephemeralMaxPerTeam");
    }

    let hasEphemeralMaxUpdate = false;
    let nextEphemeralMax: number | undefined;
    if (params.ephemeralMaxPerAgent !== undefined) {
      hasEphemeralMaxUpdate = true;
      nextEphemeralMax =
        params.ephemeralMaxPerAgent === null
          ? undefined
          : this.validateMaxHelpers(params.ephemeralMaxPerAgent, "ephemeralMaxPerAgent");
    }

    let hasEphemeralModelsUpdate = false;
    let nextEphemeralModels: Partial<Record<HarnessId, string>> | undefined;
    if (params.ephemeralModels !== undefined) {
      hasEphemeralModelsUpdate = true;
      const candidate: Partial<Record<HarnessId, string>> = {
        ...(team.ephemeralModels ?? {}),
      };
      for (const [rawHarness, rawModel] of Object.entries(params.ephemeralModels)) {
        const harnessKey = rawHarness.trim() as HarnessId;
        if (!harnessKey) continue;
        if (
          rawModel === null ||
          rawModel === undefined ||
          rawModel.trim() === "" ||
          rawModel.trim().toLowerCase() === "inherit" ||
          rawModel.trim().toLowerCase() === "default"
        ) {
          delete candidate[harnessKey];
        } else {
          candidate[harnessKey] = this.validateModelName(rawModel, `ephemeralModels.${harnessKey}`);
        }
      }
      nextEphemeralModels = Object.keys(candidate).length > 0 ? candidate : undefined;
    }

    let nextAgyAutoApproveHq2Tools: "inherit" | "on" | "off" | undefined;
    if (params.agyAutoApproveHq2Tools !== undefined) {
      if (
        params.agyAutoApproveHq2Tools !== "inherit" &&
        params.agyAutoApproveHq2Tools !== "on" &&
        params.agyAutoApproveHq2Tools !== "off"
      ) {
        throw new Error(
          `Invalid agyAutoApproveHq2Tools "${String(params.agyAutoApproveHq2Tools)}". Expected on, off, or inherit.`,
        );
      }
      nextAgyAutoApproveHq2Tools = params.agyAutoApproveHq2Tools;
    }

    // All inputs valid — apply updates atomically.
    if (nextSubagents !== undefined) {
      team.subagents = nextSubagents;
      // Keep persistent team members' subagents setting aligned when explicitly toggled
      for (const s of this.state.sessions) {
        if (s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant") {
          s.settings = { ...s.settings, subagents: nextSubagents };
          if (s.runtimeMode === "protocol" && !this.protocolManager.isBusy(s.id)) {
            await this.protocolManager.stopSession(s.id, { forAttach: true });
          }
          this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(s) });
        }
      }
    }
    if (nextEphemeralSubagents !== undefined) {
      team.ephemeralSubagents = nextEphemeralSubagents;
    }
    if (hasEphemeralEffortUpdate) {
      if (nextEphemeralEffort === undefined) {
        delete team.ephemeralEffort;
      } else {
        team.ephemeralEffort = nextEphemeralEffort;
      }
    }
    if (hasEphemeralMaxPerTeamUpdate) {
      if (nextEphemeralMaxPerTeam === undefined) {
        delete team.ephemeralMaxPerTeam;
        if (!hasEphemeralMaxUpdate) {
          delete team.ephemeralMaxPerAgent;
        }
      } else {
        team.ephemeralMaxPerTeam = nextEphemeralMaxPerTeam;
      }
    }
    if (hasEphemeralMaxUpdate) {
      if (nextEphemeralMax === undefined) {
        delete team.ephemeralMaxPerAgent;
      } else {
        team.ephemeralMaxPerAgent = nextEphemeralMax;
      }
      if (!hasEphemeralMaxPerTeamUpdate) {
        delete team.ephemeralMaxPerTeam;
      }
    }
    if (hasEphemeralModelsUpdate) {
      if (nextEphemeralModels === undefined) {
        delete team.ephemeralModels;
      } else {
        team.ephemeralModels = nextEphemeralModels;
      }
    }
    if (nextAgyAutoApproveHq2Tools !== undefined) {
      if (nextAgyAutoApproveHq2Tools === "inherit") {
        delete team.agyAutoApproveHq2Tools;
      } else {
        team.agyAutoApproveHq2Tools = nextAgyAutoApproveHq2Tools;
      }
    }

    this.saveState();
    this.broadcast({ type: "team.updated", team });
    this.broadcastSnapshot();
    return team;
  }

  private validateMaxHelpers(raw: number, fieldName: string): number {
    if (!Number.isInteger(raw) || raw < MIN_MAX_HELPERS_PER_AGENT || raw > MAX_MAX_HELPERS_PER_AGENT) {
      throw new Error(
        `Invalid ${fieldName} "${String(raw)}". Expected an integer from ${MIN_MAX_HELPERS_PER_AGENT} to ${MAX_MAX_HELPERS_PER_AGENT}.`,
      );
    }
    return raw;
  }

  resolveMaxWorksForSession(owner: AgentSession): number {
    const team = owner.teamId
      ? this.state.teams.find((t) => t.id === owner.teamId)
      : undefined;
    const configured = team?.ephemeralMaxPerTeam ?? team?.ephemeralMaxPerAgent;
    if (
      typeof configured === "number" &&
      Number.isInteger(configured) &&
      configured >= MIN_MAX_HELPERS_PER_AGENT &&
      configured <= MAX_MAX_HELPERS_PER_AGENT
    ) {
      return configured;
    }
    return DEFAULT_MAX_HELPERS_PER_AGENT;
  }

  private validateEffortLevel(raw: string, fieldName: string): EffortLevel {
    const normalized = raw.trim().toLowerCase() as EffortLevel;
    if (!EFFORT_LEVELS.includes(normalized)) {
      throw new Error(
        `Invalid ${fieldName} "${raw}". Expected one of: ${EFFORT_LEVELS.join(", ")}.`,
      );
    }
    return normalized;
  }

  private validateModelName(raw: string, fieldName: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error(`Invalid ${fieldName}: model name cannot be empty.`);
    }
    if (trimmed.startsWith("-")) {
      throw new Error(`Invalid ${fieldName} "${trimmed}": model name cannot start with "-".`);
    }
    if (/[\s\r\n\0]/.test(trimmed)) {
      throw new Error(`Invalid ${fieldName} "${trimmed}": model name cannot contain whitespace or control characters.`);
    }
    return trimmed;
  }

  private validateOptionalModelName(
    raw: string | null | undefined,
    fieldName: string,
  ): string | undefined {
    if (raw === null || raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "inherit" || trimmed.toLowerCase() === "default") {
      return undefined;
    }
    return this.validateModelName(trimmed, fieldName);
  }

  /**
   * Resolves effective model & effort for an ephemeral helper.
   * Precedence per field: explicit `hq2 spawn` flag -> team helper default -> owner's setting (inherit).
   * For Antigravity (`agy`), aligns suffixed model IDs (e.g. `gemini-4-neon-high` + `--effort medium`
   * -> `gemini-4-neon-medium`) so display, settings, and ACP `session/set_model` stay consistent.
   */
  resolveEphemeralModelAndEffort(
    owner: AgentSession,
    team: Team | undefined,
    overrides?: { model?: string; effort?: EffortLevel },
  ): { model?: string; effort?: EffortLevel } {
    const explicitEffort =
      overrides?.effort !== undefined
        ? this.validateEffortLevel(overrides.effort, "effort")
        : undefined;
    const teamEffort =
      team?.ephemeralEffort && team.ephemeralEffort !== "inherit"
        ? team.ephemeralEffort
        : undefined;
    const effort = explicitEffort ?? teamEffort ?? owner.settings.effort;

    const explicitModel =
      overrides?.model !== undefined
        ? this.validateModelName(overrides.model, "model")
        : undefined;
    const teamModel = team?.ephemeralModels?.[owner.harness]?.trim() || undefined;
    const inheritedModel = owner.settings.model ?? owner.model;
    let model = explicitModel ?? teamModel ?? inheritedModel;

    if (owner.harness === "agy" && (explicitModel || teamModel || explicitEffort || teamEffort)) {
      const agyResolved = resolveAgyModelWithEffort({
        requestedModel: model,
        requestedEffort: effort,
      });
      if (agyResolved) {
        model = agyResolved;
      }
    }

    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  /**
   * Resolves whether an ephemeral work spawned by `owner` may use its harness's native subagents.
   * Honors the team's `ephemeralSubagents` switch (`on`/`off`), defaulting to the team's existing
   * `subagents` setting (and then the owner's own `settings.subagents`, defaulting to allowed).
   */
  resolveEphemeralSubagentsForSession(owner: AgentSession): boolean {
    const team = owner.teamId
      ? this.state.teams.find((t) => t.id === owner.teamId)
      : undefined;
    const explicit = team?.ephemeralSubagents;
    if (explicit === "on") return true;
    if (explicit === "off") return false;
    const teamDefault = team?.subagents;
    if (teamDefault === "on") return true;
    if (teamDefault === "off") return false;
    if (owner.settings.subagents === "off") return false;
    return true;
  }

  private deriveWorkTitle(brief: string, explicitTitle?: string): string {
    const candidate = (explicitTitle?.trim() || brief.trim().split(/\r?\n/)[0] || "work")
      .replace(/^#+\s+/, "")
      .replace(/[*_`]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!candidate) return "work";
    return candidate.length <= 56 ? candidate : `${candidate.slice(0, 55).trimEnd()}…`;
  }

  private allocateWorkId(): string {
    const existing = new Set(
      this.state.sessions.flatMap((s) => [s.id, s.work?.workId].filter((x): x is string => Boolean(x))),
    );
    const worktreesDir = getHq2Paths(this.hq2Home).worktreesDir;
    for (let i = 0; i < 32; i++) {
      const id = `w${randomUUID().replace(/-/g, "").slice(0, 6)}`;
      if (!existing.has(id) && !existsSync(join(worktreesDir, id))) {
        return id;
      }
    }
    return `w${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  }

  private findWorkSession(workIdOrSessionId: string): AgentSession | undefined {
    const target = workIdOrSessionId.trim();
    if (!target) return undefined;
    return this.state.sessions.find(
      (s) => s.kind === "work" && (s.id === target || s.work?.workId === target || s.name === target),
    );
  }

  /**
   * Authorization check for team-scoped and standalone helper visibility & control.
   * - Ephemeral helpers (`kind === "work"`), Assistant, and unknown callers are NEVER allowed.
   * - Team helpers (`workSession.teamId` set): any persistent agent in the SAME `teamId` is allowed;
   *   cross-team and standalone agents are forbidden.
   * - Standalone helpers (`!workSession.teamId`): only `workSession.work.ownerSessionId` is allowed.
   */
  canCallerControlWork(callerId: string | undefined, workSession: AgentSession): boolean {
    if (workSession.kind !== "work" || !workSession.work) return false;
    const cleanCallerId = callerId?.trim();
    if (!cleanCallerId) return false;
    const caller =
      this.state.sessions.find((s) => s.id === cleanCallerId) ??
      this.getMergedSessions().find((s) => s.id === cleanCallerId);
    if (!caller) return false;
    if (caller.kind === "work" || caller.kind === "assistant") return false;
    if (workSession.teamId) {
      return caller.teamId === workSession.teamId;
    }
    return caller.id === workSession.work.ownerSessionId;
  }

  private assertCallerCanControlWork(
    callerId: string | undefined,
    workSession: AgentSession,
    operatorOverride?: boolean,
  ): AgentSession | undefined {
    const work = workSession.work!;
    const cleanCallerId = callerId?.trim();
    if (!cleanCallerId) {
      if (operatorOverride) return undefined;
      throw new Error(
        `Work "${work.workId}" requires callerSessionId (owner: ${work.ownerName}) or explicit operatorOverride.`,
      );
    }
    const caller =
      this.state.sessions.find((s) => s.id === cleanCallerId) ??
      this.getMergedSessions().find((s) => s.id === cleanCallerId);
    if (!caller) {
      throw new Error(`Calling session "${cleanCallerId}" not found.`);
    }
    if (caller.kind === "work") {
      throw new Error("Ephemeral helper sessions cannot control other helpers.");
    }
    if (caller.kind === "assistant") {
      throw new Error("The hq2 Assistant cannot control ephemeral helpers.");
    }
    if (workSession.teamId) {
      if (caller.teamId !== workSession.teamId) {
        const team = this.state.teams.find((t) => t.id === workSession.teamId);
        const teamLabel = team ? `team "${team.name}"` : `team ${workSession.teamId}`;
        throw new Error(
          `Helper "${work.workId}" belongs to ${teamLabel}; only persistent teammates in that team can control it.`,
        );
      }
      return caller;
    }
    if (caller.id !== work.ownerSessionId) {
      throw new Error(
        `Work "${work.workId}" belongs to ${work.ownerName}; only its owner can control it.`,
      );
    }
    return caller;
  }

  private ensureWorkPassRecord(
    work: NonNullable<AgentSession["work"]>,
    passSeq: number,
  ): WorkPassRecord {
    if (!work.passes) {
      work.passes = {};
    }
    const existing = work.passes[passSeq];
    if (existing) return existing;
    if (work.activePass && work.activePass.passSeq === passSeq) {
      work.passes[passSeq] = work.activePass;
      return work.activePass;
    }
    const fallback: WorkPassRecord = {
      passSeq,
      requesterSessionId: work.ownerSessionId,
      requesterName: work.ownerName,
      requesterKind: "agent",
      ...(work.threadId ? { issueThreadId: work.threadId } : {}),
      acceptedAt: new Date().toISOString(),
    };
    work.passes[passSeq] = fallback;
    if (passSeq === work.passSeq && !work.activePass) {
      work.activePass = fallback;
    }
    return fallback;
  }

  private getActiveWorkPass(work: NonNullable<AgentSession["work"]>): WorkPassRecord {
    return this.ensureWorkPassRecord(work, work.passSeq);
  }

  private recordAcceptedBoardMessageId(
    work: NonNullable<AgentSession["work"]>,
    messageId: string | undefined,
  ): void {
    const clean = messageId?.trim();
    if (!clean) return;
    const list = work.acceptedBoardMessageIds ?? [];
    if (!list.includes(clean)) {
      list.push(clean);
      work.acceptedBoardMessageIds = list.length > 200 ? list.slice(list.length - 200) : list;
    }
  }

  private hasAcceptedBoardMessageId(
    work: NonNullable<AgentSession["work"]>,
    messageId: string | undefined,
  ): boolean {
    const clean = messageId?.trim();
    if (!clean) return false;
    if (work.acceptedBoardMessageIds?.includes(clean)) return true;
    if (work.passes) {
      for (const p of Object.values(work.passes)) {
        if (p.boardMessageId === clean) return true;
      }
    }
    return work.activePass?.boardMessageId === clean;
  }

  private recordRefusedBoardMessageId(
    work: NonNullable<AgentSession["work"]>,
    messageId: string | undefined,
  ): void {
    const clean = messageId?.trim();
    if (!clean) return;
    const list = work.refusedBoardMessageIds ?? [];
    if (!list.includes(clean)) {
      list.push(clean);
      work.refusedBoardMessageIds = list.length > 200 ? list.slice(list.length - 200) : list;
    }
  }

  private async createHelperRootThread(params: {
    team: Team;
    workId: string;
    title: string;
    brief: string;
    branch: string;
    startedBy: string;
    issueThreadId?: string;
  }): Promise<{ helperChannel: string; helperThreadId: string }> {
    const helperChannel = helperChannelForTeam(params.team);
    const { fullRootText, rootText, continuationReplies } = formatHelperRootThreadMessages(params);
    const labels: Record<string, string> = {
      work: params.workId,
      kind: "helper",
      status: "active",
      ...(params.issueThreadId ? { issue: params.issueThreadId } : {}),
    };

    const postToBoard = async (): Promise<string | null> => {
      if (!this.boardRouter.getResolvedTarget().configured) return null;
      try {
        const msg = await this.boardRouter.postMessage({
          channel: helperChannel,
          text: rootText,
          asProfile: "hq2",
          labels,
        });
        if (msg?.id) {
          this.initializedHelperChannels.add(helperChannel);
          this.broadcast({ type: "board.activity", channel: helperChannel, threadId: msg.id });
          return msg.id;
        }
      } catch (err) {
        this.log(
          "warn",
          `Failed to post helper root thread to #${helperChannel} (falling back to local thread): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    };

    let helperThreadId: string | null = null;
    if (this.boardRouter.getResolvedTarget().configured) {
      // Serialize ONLY the very first post per companion channel so concurrent first-use spawns
      // establish `<team.boardChannel>-helpers` idempotently while each gets its own thread.
      const pendingInit = this.helperChannelInitPromises.get(helperChannel);
      if (pendingInit) {
        await pendingInit.catch(() => {});
        helperThreadId = await postToBoard();
      } else if (!this.initializedHelperChannels.has(helperChannel)) {
        let resolveInit!: () => void;
        const initGate = new Promise<void>((r) => {
          resolveInit = r;
        });
        this.helperChannelInitPromises.set(helperChannel, initGate);
        try {
          helperThreadId = await postToBoard();
        } finally {
          this.helperChannelInitPromises.delete(helperChannel);
          resolveInit();
        }
      } else {
        helperThreadId = await postToBoard();
      }
    }

    if (helperThreadId && continuationReplies.length > 0) {
      for (let i = 0; i < continuationReplies.length; i++) {
        try {
          const reply = await this.boardRouter.replyToThread({
            threadId: helperThreadId,
            text: continuationReplies[i]!,
            asProfile: "hq2",
            labels: { work: params.workId, kind: "helper_brief" },
          });
          if (reply) {
            this.broadcast({
              type: "board.activity",
              channel: reply.channel || helperChannel,
              threadId: helperThreadId,
            });
          }
        } catch (err) {
          this.log(
            "warn",
            `Failed to post helper brief continuation ${i + 1}/${continuationReplies.length} to thread ${helperThreadId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (!helperThreadId) {
      const localConvId = `team:${params.team.id}:helpers`;
      const localMsg = this.workspaceStore.appendLocalMessage(localConvId, {
        channel: helperChannel,
        text: fullRootText,
        labels,
        by: { profile: "hq2", name: "hq2" },
      });
      helperThreadId = localMsg.id;
      this.broadcast({ type: "board.activity", channel: helperChannel, threadId: helperThreadId });
    }

    return { helperChannel, helperThreadId };
  }

  private partDeliveryKey(baseKey: string | undefined, partIndex: number): string | undefined {
    if (!baseKey) return undefined;
    return partIndex === 0 ? baseKey : `${baseKey}:part${partIndex + 1}`;
  }

  private partDeliveryLabels(
    baseLabels: Record<string, string> | undefined,
    partIndex: number,
  ): Record<string, string> | undefined {
    if (!baseLabels) return undefined;
    if (partIndex === 0 || !baseLabels.work_delivery) return baseLabels;
    return {
      ...baseLabels,
      work_delivery: `${baseLabels.work_delivery}:part${partIndex + 1}`,
    };
  }

  private async postHelperThreadReply(
    workSession: AgentSession,
    text: string,
    options?: {
      asProfile?: string;
      authorName?: string;
      sessionId?: string;
      idempotencyKey?: string;
      labels?: Record<string, string>;
      skipPartIndices?: ReadonlySet<number>;
    },
  ): Promise<BoardMessage | null> {
    const helperThreadId = workSession.work?.helperThreadId;
    if (!helperThreadId) return null;
    const asProfile = options?.asProfile ?? "hq2";
    if (helperThreadId.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(helperThreadId);
      if (!found) return null;
      const localMsg = this.workspaceStore.appendLocalMessage(found.conversationId, {
        channel: found.thread.root.channel,
        threadId: helperThreadId,
        parentId: helperThreadId,
        text,
        by: { profile: asProfile, name: options?.authorName ?? asProfile },
        ...(options?.labels ? { labels: options.labels } : {}),
        sessionId: options?.sessionId,
      });
      this.broadcast({ type: "local.reply", conversationId: found.conversationId, message: localMsg });
      this.broadcast({ type: "board.activity", channel: localMsg.channel, threadId: helperThreadId });
      return localMsg;
    }
    if (!this.boardRouter.getResolvedTarget().configured) return null;

    const chunks = chunkBoardMessage(text);
    let firstReceipt: BoardMessage | null = null;
    let recordedAny = false;
    let allDelivered = true;

    for (let i = 0; i < chunks.length; i++) {
      if (options?.skipPartIndices?.has(i)) continue;
      const partNum = i + 1;
      const partProfile = i === 0 ? asProfile : "hq2";
      try {
        const reply = await this.boardRouter.replyToThread({
          threadId: helperThreadId,
          text: chunks[i]!,
          asProfile: partProfile,
          idempotencyKey: this.partDeliveryKey(options?.idempotencyKey, i),
          labels: this.partDeliveryLabels(options?.labels, i),
        });
        if (!reply) {
          allDelivered = false;
          if (chunks.length > 1) {
            this.log(
              "warn",
              `Failed to post reply chunk ${partNum}/${chunks.length} to helper thread ${helperThreadId}: empty Board response`,
            );
          }
          break;
        }
        if (!firstReceipt) firstReceipt = reply;
        this.broadcast({
          type: "board.activity",
          channel: reply.channel || workSession.work?.helperChannel || "",
          threadId: helperThreadId,
        });
        if (chunks.length > 1 && workSession.work && reply.id) {
          this.recordAcceptedBoardMessageId(workSession.work, reply.id);
          recordedAny = true;
        }
      } catch (err) {
        allDelivered = false;
        this.log(
          "warn",
          chunks.length > 1
            ? `Failed to post reply chunk ${partNum}/${chunks.length} to helper thread ${helperThreadId}: ${err instanceof Error ? err.message : String(err)}`
            : `Failed to post reply to helper thread ${helperThreadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        break;
      }
    }

    if (recordedAny) {
      this.saveState();
    }

    return allDelivered ? firstReceipt : null;
  }

  private async postIssueThreadNote(
    issueThreadId: string,
    text: string,
    options?: {
      idempotencyKey?: string;
      labels?: Record<string, string>;
      skipPartIndices?: ReadonlySet<number>;
    },
  ): Promise<BoardMessage | null> {
    if (!issueThreadId) return null;
    if (issueThreadId.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(issueThreadId);
      if (!found) return null;
      const localMsg = this.workspaceStore.appendLocalMessage(found.conversationId, {
        channel: found.thread.root.channel,
        threadId: issueThreadId,
        parentId: issueThreadId,
        text,
        by: { profile: "hq2", name: "hq2" },
        ...(options?.labels ? { labels: options.labels } : {}),
      });
      this.broadcast({ type: "local.reply", conversationId: found.conversationId, message: localMsg });
      this.broadcast({ type: "board.activity", channel: localMsg.channel, threadId: issueThreadId });
      return localMsg;
    }
    if (!this.boardRouter.getResolvedTarget().configured) return null;

    const chunks = chunkBoardMessage(text);
    let firstReceipt: BoardMessage | null = null;
    let allDelivered = true;

    for (let i = 0; i < chunks.length; i++) {
      if (options?.skipPartIndices?.has(i)) continue;
      const partNum = i + 1;
      try {
        const reply = await this.boardRouter.replyToThread({
          threadId: issueThreadId,
          text: chunks[i]!,
          asProfile: "hq2",
          idempotencyKey: this.partDeliveryKey(options?.idempotencyKey, i),
          labels: this.partDeliveryLabels(options?.labels, i),
        });
        if (!reply) {
          allDelivered = false;
          if (chunks.length > 1) {
            this.log(
              "warn",
              `Failed to post helper note chunk ${partNum}/${chunks.length} to issue thread ${issueThreadId}: empty Board response`,
            );
          }
          break;
        }
        if (!firstReceipt) firstReceipt = reply;
        this.broadcast({ type: "board.activity", channel: reply.channel, threadId: issueThreadId });
      } catch (err) {
        allDelivered = false;
        this.log(
          "warn",
          chunks.length > 1
            ? `Failed to post helper note chunk ${partNum}/${chunks.length} to issue thread ${issueThreadId}: ${err instanceof Error ? err.message : String(err)}`
            : `Failed to post helper note to issue thread ${issueThreadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        break;
      }
    }

    return allDelivered ? firstReceipt : null;
  }

  private workBoardDeliveryKey(
    workId: string,
    passSeq: number,
    destination: "helper" | "issue",
  ): string {
    return `hq2:work:${workId}:pass:${passSeq}:${destination}`;
  }

  private async reconcileDaemonThreadDelivery(
    threadId: string,
    expectedText: string,
    deliveryKey: string,
  ): Promise<
    | { status: "found" }
    | { status: "missing"; presentPartIndices: Set<number> }
    | { status: "uncertain" }
  > {
    const normalizedExpected = expectedText.trim();
    if (threadId.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(threadId);
      if (!found) return { status: "uncertain" };
      const matchesLocal = (reply: BoardMessage): boolean => {
        if (reply.by?.profile?.trim().toLowerCase() !== "hq2") return false;
        const replyDeliveryLabel = reply.labels?.work_delivery;
        if (replyDeliveryLabel) {
          return replyDeliveryLabel === deliveryKey;
        }
        return reply.text.trim() === normalizedExpected;
      };
      return found.thread.replies.some(matchesLocal)
        ? { status: "found" }
        : { status: "missing", presentPartIndices: new Set<number>() };
    }

    if (!this.boardRouter.getResolvedTarget().configured) {
      return { status: "uncertain" };
    }

    let live: Awaited<ReturnType<BoardRouter["readThread"]>>;
    try {
      live = await this.boardRouter.readThread(threadId, { authoritative: true });
    } catch {
      return { status: "uncertain" };
    }
    if (!live || live.authoritative === false) {
      return { status: "uncertain" };
    }

    const chunks = chunkBoardMessage(expectedText);
    const presentPartIndices = new Set<number>();
    const matchesPart = (reply: BoardMessage, partIndex: number): boolean => {
      if (reply.by?.profile?.trim().toLowerCase() !== "hq2") return false;
      const replyDeliveryLabel = reply.labels?.work_delivery;
      if (chunks.length === 1) {
        if (replyDeliveryLabel) {
          return replyDeliveryLabel === deliveryKey;
        }
        return reply.text.trim() === normalizedExpected;
      }
      // Multi-part deliveries always carry `work_delivery` (never match unlabelled replies such
      // as ordinary `work.send` continuations; A108@3). Explicit `:partK` labels match that exact
      // part; bare pass-key receipts (part 1 or legacy pre-fix continuations) must also match
      // that part's exact chunk text so legacy part 2 can never be credited as part 1 (A108@4).
      if (!replyDeliveryLabel) return false;
      const explicitPartKey = `${deliveryKey}:part${partIndex + 1}`;
      if (replyDeliveryLabel === explicitPartKey) return true;
      if (replyDeliveryLabel === deliveryKey) {
        return reply.text.trim() === chunks[partIndex]!.trim();
      }
      return false;
    };

    for (let i = 0; i < chunks.length; i++) {
      if (live.replies.some((reply) => matchesPart(reply, i))) {
        presentPartIndices.add(i);
      }
    }

    if (presentPartIndices.size === chunks.length) {
      return { status: "found" };
    }
    if (live.hasMore || live.truncated) {
      return { status: "uncertain" };
    }
    return { status: "missing", presentPartIndices };
  }

  private async deliverDaemonWorkBoardLeg(
    ws: AgentSession,
    passRecord: WorkPassRecord,
    destination: "helper" | "issue",
    threadId: string,
    text: string,
    options?: { reconcileFirst?: boolean },
  ): Promise<boolean> {
    const work = ws.work;
    if (!work || !threadId || !text.trim()) return false;
    const isHelper = destination === "helper";
    if (isHelper ? passRecord.resultPostedAt : passRecord.issueNotePostedAt) {
      return false;
    }
    if (!threadId.startsWith("local_") && !this.boardRouter.getResolvedTarget().configured) {
      return false;
    }

    const legKey = this.workDeliveryLegKey(ws.id, passRecord.passSeq, destination);
    if (this.inFlightWorkDeliveryLegs.has(legKey)) {
      return false;
    }
    this.inFlightWorkDeliveryLegs.add(legKey);
    try {
      if (isHelper ? passRecord.resultPostedAt : passRecord.issueNotePostedAt) {
        return false;
      }

      const deliveryKey = this.workBoardDeliveryKey(work.workId, passRecord.passSeq, destination);
      const previouslyAttempted = Boolean(
        isHelper ? passRecord.resultPostAttemptedAt : passRecord.issueNoteAttemptedAt,
      );

      let skipPartIndices: Set<number> | undefined;
      if (previouslyAttempted || options?.reconcileFirst || threadId.startsWith("local_")) {
        const reconciled = await this.reconcileDaemonThreadDelivery(threadId, text, deliveryKey);
        if (reconciled.status === "found") {
          const nowIso = new Date().toISOString();
          if (isHelper) {
            passRecord.resultPostedAt = nowIso;
          } else {
            passRecord.issueNotePostedAt = nowIso;
          }
          this.saveState();
          return true;
        }
        if (reconciled.status === "uncertain") {
          return false;
        }
        if (reconciled.presentPartIndices.size > 0) {
          skipPartIndices = reconciled.presentPartIndices;
        }
      }

      const attemptIso = new Date().toISOString();
      if (isHelper) {
        passRecord.resultPostAttemptedAt = attemptIso;
      } else {
        passRecord.issueNoteAttemptedAt = attemptIso;
      }
      this.saveState();

      const deliveryOpts = {
        idempotencyKey: deliveryKey,
        labels: { work_delivery: deliveryKey },
        ...(skipPartIndices ? { skipPartIndices } : {}),
      };
      const posted = isHelper
        ? await this.postHelperThreadReply(ws, text, deliveryOpts)
        : await this.postIssueThreadNote(threadId, text, deliveryOpts);

      if (posted) {
        const postedIso = new Date().toISOString();
        if (isHelper) {
          passRecord.resultPostedAt = postedIso;
        } else {
          passRecord.issueNotePostedAt = postedIso;
        }
        this.saveState();
        return true;
      }
      return false;
    } finally {
      this.inFlightWorkDeliveryLegs.delete(legKey);
    }
  }

  private async processBoardPollResult(
    res: {
      messages: BoardMessage[];
      candidateMessages?: BoardMessage[];
      wakeups: Array<{ sessionId: string; event: WakeupEvent }>;
      suppressed?: SuppressedWakeup[];
      cursor?: string;
      lastMessageAt?: string;
    },
    nowMs = Date.now(),
  ): Promise<void> {
    let stateDirty = false;
    if (res.cursor && res.cursor !== this.state.boardCursor) {
      this.state.boardCursor = res.cursor;
      stateDirty = true;
    }
    if (res.lastMessageAt && res.lastMessageAt !== this.state.boardLastMessageAt) {
      this.state.boardLastMessageAt = res.lastMessageAt;
      stateDirty = true;
    }
    const seenIds = this.boardRouter.getSeenMessageIds(2000);
    if (seenIds.length > 0) {
      this.state.boardSeenMessageIds = seenIds;
      stateDirty = true;
    }
    // Write-ahead durable role ingress (A50@5): stage role-addressed wakeups in memory first.
    for (const w of res.wakeups) {
      if (!w.event.addressedToRole || !w.event.roleConversationId) continue;
      for (const item of this.buildHeldRoleMessagesForWakeup(w.event)) {
        if (this.stageHeldRoleMessageInMemory(item)) {
          stateDirty = true;
        }
      }
    }

    // Track per-channel chatter state in strict event order across this poll batch BEFORE committing
    // `saveState()`, so `boardCursor` / `boardSeenMessageIds` and `deferredChatterWakeups` are ALWAYS
    // persisted atomically in ONE checkpoint (zero `seen=true, held=false` window; A100@1 #1, #3).
    const pollRoutingCtx = this.buildWorkspaceRoutingContext();
    const wakeMsgIds = new Set(res.wakeups.map((w) => w.event.messageId).filter(Boolean) as string[]);
    const suppressedByMsgId = new Map<string, SuppressedWakeup>();
    for (const sup of res.suppressed ?? []) {
      suppressedByMsgId.set(sup.messageId, sup);
    }
    const handledSuppressedIds = new Set<string>();
    const heldKeysSeenByChannel = new Map<string, Set<string>>();
    for (const existing of this.state.deferredChatterWakeups ?? []) {
      const ch = normalizeChannel(existing.channel);
      if (!ch) continue;
      let set = heldKeysSeenByChannel.get(ch);
      if (!set) {
        set = new Set<string>();
        heldKeysSeenByChannel.set(ch, set);
      }
      set.add(`${existing.sessionId}::${existing.messageId}`);
    }
    const heldKeysBeforeHumanByChannel = new Map<string, Set<string>>();
    const humanSeenChannels = new Set<string>();
    const postHumanPeerChannels = new Set<string>();
    const stagedTouchedChannels = new Set<string>();
    const stagedNewlyNoticedChannels = new Set<string>();
    let chatterSnapshotDirty = false;

    const stageOneSuppressed = (sup: SuppressedWakeup) => {
      const staged = this.stageSuppressedChatterMessagesInMemory([sup], nowMs);
      if (staged.changed) {
        stateDirty = true;
        chatterSnapshotDirty = true;
      }
      for (const c of staged.touchedChannels) stagedTouchedChannels.add(c);
      for (const c of staged.newlyNoticedChannels) stagedNewlyNoticedChannels.add(c);
      const ch = normalizeChannel(sup.channel);
      if (ch) {
        let set = heldKeysSeenByChannel.get(ch);
        if (!set) {
          set = new Set<string>();
          heldKeysSeenByChannel.set(ch, set);
        }
        for (const w of sup.wakeups) {
          set.add(`${w.sessionId}::${sup.messageId}`);
        }
        postHumanPeerChannels.add(ch);
      }
    };

    for (const msg of res.candidateMessages ?? res.messages) {
      const ch = normalizeChannel(msg.channel);
      const isExternalPerson = isExternalSyncedHumanMessage(msg);
      const authorProfile = isExternalPerson ? undefined : msg.by?.profile?.trim().toLowerCase();
      const pagePeer = isPageAgentComment(msg);
      if (
        !pagePeer && !authorProfile &&
        isAuthorizedHumanMessage(msg, pollRoutingCtx.authorizedHumanIds, {
          requirePairedMatch: pollRoutingCtx.requireAuthorizedHuman,
          trustedSyncPrincipals: pollRoutingCtx.trustedSyncPrincipals,
        })
      ) {
        humanSeenChannels.add(ch);
        postHumanPeerChannels.delete(ch);
        if (this.recordChannelChatterPass(ch)) {
          stateDirty = true;
          chatterSnapshotDirty = true;
        }
        if (this.clearChatterUncertainDeliveriesInMemory(ch)) {
          stateDirty = true;
          chatterSnapshotDirty = true;
        }
        // Only holds that existed strictly BEFORE this human message may be released by it.
        const seenForCh = heldKeysSeenByChannel.get(ch);
        if (seenForCh && seenForCh.size > 0) {
          let toFlush = heldKeysBeforeHumanByChannel.get(ch);
          if (!toFlush) {
            toFlush = new Set<string>();
            heldKeysBeforeHumanByChannel.set(ch, toFlush);
          }
          for (const k of seenForCh) toFlush.add(k);
        }
        continue;
      }
      const sup = msg.id ? suppressedByMsgId.get(msg.id) : undefined;
      if (sup) {
        handledSuppressedIds.add(sup.messageId);
        stageOneSuppressed(sup);
        continue;
      }
      if ((pagePeer || authorProfile) && msg.id && wakeMsgIds.has(msg.id)) {
        postHumanPeerChannels.add(ch);
        if (this.recordChannelChatterPass(ch)) {
          stateDirty = true;
          chatterSnapshotDirty = true;
        }
      }
    }
    for (const sup of res.suppressed ?? []) {
      if (!handledSuppressedIds.has(sup.messageId)) {
        stageOneSuppressed(sup);
      }
    }
    // Only reset the router's chatter bucket for channels where no peer messages followed the
    // authorized human message in this batch (preserving slots consumed by post-human peers).
    for (const ch of humanSeenChannels) {
      if (!postHumanPeerChannels.has(ch)) {
        this.boardRouter.resetChannelChatter(ch);
      }
    }

    // Single atomic durable checkpoint for cursor, seenMessageIds, role queue, and deferred chatter wakes.
    if (stateDirty) {
      this.saveState();
    }
    if (stagedTouchedChannels.size > 0) {
      this.finalizeStagedSuppressedChatter(
        { touchedChannels: stagedTouchedChannels, newlyNoticedChannels: stagedNewlyNoticedChannels },
        nowMs,
      );
    } else if (chatterSnapshotDirty) {
      this.broadcastSnapshot();
    }

    for (const msg of res.messages) {
      const tid = msg.threadId ?? msg.parentId ?? msg.id;
      if (tid !== msg.id && msg.by?.profile && this.pendingThreadReplyAnalytics.has(tid)) {
        const prof = msg.by.profile.trim().toLowerCase();
        const writer = this.getMergedSessions().find(
          (s) => s.boardProfile?.toLowerCase() === prof,
        );
        this.settleThreadReplyAnalytics(tid, writer, msg.createdAt);
      }
      this.broadcast({
        type: "board.activity",
        channel: msg.channel,
        threadId: tid,
      });
      this.broadcast({
        type: "board.message_posted",
        channel: msg.channel,
        threadId: tid,
        message: msg,
        exportable: this.isBoardMessageExportable(msg),
      });
    }
    if (res.candidateMessages?.length) {
      await this.handleHelperThreadMessages(res.candidateMessages).catch(() => {});
    }
    const perMessage = new Map<
      string,
      {
        msgId: string;
        threadId: string;
        channel: string;
        author: string;
        wakeCount: number;
        delivered: number;
        steered: number;
        queued: number;
        suppressedSessionIds: string[];
        suppressedReason?: WakeupSuppressionReason;
      }
    >();
    const ensureEntry = (meta: {
      msgId: string;
      threadId: string;
      channel: string;
      author: string;
    }) => {
      const key = meta.msgId || `${meta.threadId}:${meta.channel}:${meta.author}`;
      let entry = perMessage.get(key);
      if (!entry) {
        entry = {
          ...meta,
          wakeCount: 0,
          delivered: 0,
          steered: 0,
          queued: 0,
          suppressedSessionIds: [],
        };
        perMessage.set(key, entry);
      }
      return entry;
    };
    for (const w of res.wakeups) {
      const entry = ensureEntry({
        msgId: w.event.messageId ?? w.event.threadId,
        threadId: w.event.threadId,
        channel: w.event.channel,
        author: w.event.author ?? "unknown",
      });
      entry.wakeCount += 1;
    }
    for (const sup of res.suppressed ?? []) {
      const entry = ensureEntry({
        msgId: sup.messageId,
        threadId: sup.threadId,
        channel: sup.channel,
        author: sup.author,
      });
      for (const sid of sup.sessionIds) {
        if (!entry.suppressedSessionIds.includes(sid)) {
          entry.suppressedSessionIds.push(sid);
        }
      }
      entry.suppressedReason = sup.reason;
    }
    await this.dispatchBoardWakeupBatch(res.wakeups, (w, outcome) => {
      const entry = ensureEntry({
        msgId: w.event.messageId ?? w.event.threadId,
        threadId: w.event.threadId,
        channel: w.event.channel,
        author: w.event.author ?? "unknown",
      });
      if (outcome === "steered") {
        entry.steered += 1;
        entry.delivered += 1;
      } else if (outcome === "delivered") {
        entry.delivered += 1;
      } else if (outcome === "queued") {
        entry.queued += 1;
      }
    });
    for (const entry of perMessage.values()) {
      this.logBoardWakeDecision({
        source: "poll",
        ...entry,
      });
    }

    // Flush ONLY held chatter wakeups that strictly predated an authorized human message in each
    // channel (never releasing holds created by peer messages arriving AFTER the human in the same poll),
    // and run a lightweight window-availability check for any remaining held channels on this poll tick.
    for (const [ch, allowedKeys] of heldKeysBeforeHumanByChannel.entries()) {
      if (allowedKeys.size === 0) continue;
      await this.flushDeferredChatterWakeups({
        channel: ch,
        nowMs,
        bypassChatterBudget: true,
        allowedKeys,
      }).catch(() => {});
    }
    if (this.state.deferredChatterWakeups?.length) {
      await this.flushDeferredChatterWakeups({ nowMs }).catch(() => {});
    }
  }

  /** Executes a single deterministic Board poll cycle and dispatches wakeups + helper thread replies. */
  async pollBoardOnce(nowMs = Date.now()) {
    const res = await this.boardRouter.pollOnce(
      this.getMergedSessions(),
      this.getMergedTeams(),
      nowMs,
      this.buildWorkspaceRoutingContext(),
    );
    await this.processBoardPollResult(res, nowMs);
    return res;
  }

  /**
   * Routes Board / local replies posted inside active helpers' dedicated threads (`work.helperThreadId`).
   * - Never triggers on `@all`, root posts, daemon (`hq2`) posts, or done helpers.
   * - Idempotent across daemon restarts & re-polls via `acceptedBoardMessageIds` / `refusedBoardMessageIds`.
   * - Security invariant: NEVER resolves or approves tool `pendingInteraction` permissions from thread text!
   */
  async handleHelperThreadMessages(messages: readonly BoardMessage[]): Promise<void> {
    if (this.shuttingDown || messages.length === 0) return;
    for (const msg of messages) {
      await this.handleSingleHelperThreadMessage(msg);
    }
  }

  private async handleSingleHelperThreadMessage(msg: BoardMessage): Promise<void> {
    if (msg.labels?.hq2_page_notice === "comment") return;
    const threadId = msg.threadId ?? msg.parentId;
    if (!threadId || threadId === msg.id) return;
    const workSession = this.state.sessions.find(
      (s) => s.kind === "work" && s.work && s.work.helperThreadId === threadId && s.work.state !== "done",
    );
    if (!workSession || !workSession.work) return;
    const work = workSession.work;

    const isExternalPerson = isExternalSyncedHumanMessage(msg);
    const authorProfile = isExternalPerson ? undefined : msg.by?.profile?.trim().toLowerCase();
    if (authorProfile === "hq2") return;

    // Strict idempotency across daemon restarts & re-polls
    if (this.hasAcceptedBoardMessageId(work, msg.id)) return;
    if (msg.id && work.refusedBoardMessageIds?.includes(msg.id)) return;

    const stripped = stripQuotedAndCodeMentions(msg.text);
    const mentions = parseAgentMentions(stripped);
    const team = workSession.teamId
      ? this.state.teams.find((t) => t.id === workSession.teamId)
      : undefined;
    const workIdLower = work.workId.toLowerCase();
    const teamSlugLower = team?.name.toLowerCase();
    const helperProfileLower = teamSlugLower ? `${teamSlugLower}-${workIdLower}` : undefined;
    const mentionsHelper =
      mentions.bare.has(workIdLower) ||
      mentions.profiles.has(workIdLower) ||
      mentions.qualified.has(`hq2/${workIdLower}`) ||
      Boolean(
        helperProfileLower &&
          (mentions.bare.has(helperProfileLower) ||
            mentions.profiles.has(helperProfileLower) ||
            mentions.qualified.has(`hq2/${helperProfileLower}`)),
      );

    const mentionsAll =
      mentions.bare.has("all") ||
      mentions.profiles.has("all") ||
      mentions.qualified.has("hq2/all");
    // `@all` broadcasts NEVER wake or start a pass on `kind === "work"` helpers.
    if (mentionsAll && !mentionsHelper) {
      return;
    }

    const persistentSessions = this.getMergedSessions().filter((s) => s.kind !== "work");
    const mentionsPersistentAgent = persistentSessions.some((s) => {
      const prof = s.boardProfile?.toLowerCase();
      if (
        prof &&
        (mentions.bare.has(prof) ||
          mentions.profiles.has(prof) ||
          mentions.qualified.has(`hq2/${prof}`))
      ) {
        return true;
      }
      if (team && s.teamId === team.id) {
        const nameLower = s.name.toLowerCase();
        if (
          mentions.bare.has(nameLower) ||
          mentions.qualified.has(`${team.name.toLowerCase()}/${nameLower}`)
        ) {
          return true;
        }
      }
      return false;
    });

    const isHuman = !authorProfile;
    if (isHuman) {
      const routingCtx = this.buildWorkspaceRoutingContext();
      if (
        !isAuthorizedHumanMessage(msg, routingCtx.authorizedHumanIds, {
          requirePairedMatch: routingCtx.requireAuthorizedHuman,
          trustedSyncPrincipals: routingCtx.trustedSyncPrincipals,
        })
      ) {
        return;
      }
      // Human explicitly mentioning a persistent teammate (and not the helper) talks to that teammate.
      if (mentionsPersistentAgent && !mentionsHelper) return;

      // CRITICAL SECURITY INVARIANT: Typing "yes", "approve", "allow", etc. in a helper thread
      // MUST NEVER approve or resolve any pending tool permission! Approvals stay strictly in Activity.
      const pendingInteractions = this.protocolManager.getPendingInteractions(workSession.id);
      const hasPendingPermission = pendingInteractions.some((i) => i.kind !== "question");
      if (hasPendingPermission) {
        return;
      }

      // If helper is waiting on an ordinary (non-permission) question, answer it cleanly.
      if (pendingInteractions.length === 1 && pendingInteractions[0]!.kind === "question") {
        const q = pendingInteractions[0]!;
        const replyText = msg.text.trim();
        if (!replyText) return;
        const answers: Record<string, string[]> | undefined =
          q.questions && q.questions.length === 1 && q.questions[0]?.id
            ? { [q.questions[0].id]: [replyText] }
            : undefined;
        const answered = this.protocolManager.respondInteraction(workSession.id, {
          interactionId: q.id,
          ...(answers ? { answers } : {}),
          comment: replyText,
        });
        if (answered) {
          this.recordAcceptedBoardMessageId(work, msg.id);
          this.saveState();
        }
        return;
      }

      if (work.state === "running") {
        const activePass = this.getActiveWorkPass(work);
        const activeName = activePass.requesterName || work.ownerName;
        this.recordRefusedBoardMessageId(work, msg.id);
        this.saveState();
        await this.postHelperThreadReply(
          workSession,
          `Seen in thread · not started, ${activeName}'s pass is running.`,
        );
        return;
      }

      const humanLabel = msg.by?.handle?.trim() || msg.by?.name?.trim() || "you";
      await this.startWorkPassFromBoard({
        workSession,
        message: msg.text.trim(),
        boardMessageId: msg.id,
        requesterKind: "human",
        requesterName: humanLabel,
      });
      return;
    }

    // Teammate reply in helper thread
    const sender = this.getMergedSessions().find(
      (s) => s.boardProfile?.toLowerCase() === authorProfile,
    );
    if (!sender || !this.canCallerControlWork(sender.id, workSession)) {
      return;
    }
    if (mentionsPersistentAgent && !mentionsHelper) {
      return;
    }

    if (work.state === "running") {
      const activePass = this.getActiveWorkPass(work);
      const activeName = activePass.requesterName || work.ownerName;
      this.recordRefusedBoardMessageId(work, msg.id);
      this.saveState();
      await this.postHelperThreadReply(
        workSession,
        `Seen in thread · not started, ${activeName}'s pass is running.`,
      );
      return;
    }

    // When idle (`review` or `interrupted`), a teammate reply mentioning the helper starts the next pass.
    if (!mentionsHelper) return;
    await this.startWorkPassFromBoard({
      workSession,
      message: msg.text.trim(),
      boardMessageId: msg.id,
      requesterKind: "agent",
      requesterSessionId: sender.id,
      requesterName: sender.name,
    });
  }

  private async startWorkPassFromBoard(params: {
    workSession: AgentSession;
    message: string;
    boardMessageId?: string;
    requesterKind: "agent" | "human";
    requesterSessionId?: string;
    requesterName: string;
  }): Promise<void> {
    const work = params.workSession.work;
    if (!work) return;
    const text = params.message.trim();
    if (!text) return;
    if (work.state === "done" || work.state === "running") return;
    if (this.hasAcceptedBoardMessageId(work, params.boardMessageId)) return;
    if (!existsSync(work.worktreePath)) return;

    const now = new Date().toISOString();
    const nextPassSeq = work.passSeq + 1;
    const passRecord: WorkPassRecord = {
      passSeq: nextPassSeq,
      ...(params.requesterSessionId ? { requesterSessionId: params.requesterSessionId } : {}),
      requesterName: params.requesterName,
      requesterKind: params.requesterKind,
      ...(work.threadId ? { issueThreadId: work.threadId } : {}),
      ...(params.boardMessageId ? { boardMessageId: params.boardMessageId } : {}),
      acceptedAt: now,
    };

    work.passSeq = nextPassSeq;
    work.activePass = passRecord;
    work.passes = { ...(work.passes ?? {}), [nextPassSeq]: passRecord };
    this.recordAcceptedBoardMessageId(work, params.boardMessageId);
    work.resultDelivered = false;
    work.state = "running";
    params.workSession.desiredState = "running";
    params.workSession.status = "working";
    params.workSession.statusDetail = `Pass ${nextPassSeq} for ${params.requesterName} on "${work.title}"`;
    params.workSession.lastActivityAt = now;
    params.workSession.lastMessageAt = now;
    this.saveState();
    this.broadcast({
      type: "session.updated",
      session: this.enrichSessionWithPending(params.workSession),
    });
    this.broadcastSnapshot();

    if (
      work.passSeq !== nextPassSeq ||
      work.state !== "running" ||
      params.workSession.desiredState !== "running"
    ) {
      return;
    }

    await this.protocolManager
      .sendMessage(params.workSession, text, {
        source: {
          kind: params.requesterKind === "human" ? "human" : "peer",
          label: params.requesterName,
          channel: work.helperChannel ?? work.channel,
        },
        bypassQuotaPause: true,
      })
      .catch((err) => {
        this.log(
          "warn",
          `Failed to start helper pass ${nextPassSeq} on ${work.workId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Spawns a headless ephemeral helper (`kind: "work"`) in a managed worktree under
   * `~/.hq2/worktrees/<workId>` on behalf of a persistent agent.
   *
   * Known limits (tracked for a later pass):
   * - Caller identity is currently self-reported via `HQ2_SESSION_ID` / `HQ2_SESSION_KIND`
   *   (backed by harness command deny rules for helpers); full cryptographic isolation requires
   *   per-session daemon auth tokens.
   * - The Codex helper command deny fires on `item/commandExecution/requestApproval`. A helper
   *   whose owner runs Codex without approvals (`auto` / `bypass` with network enabled) never
   *   requests approval, so direct `vercel board` invocations rely on `developerInstructions`
   *   (daemon-mediated `hq2 board` / `hq2 send` / `hq2 spawn` are still refused by `hq2d`).
   */
  async spawnWork(params: SpawnWorkParams): Promise<SpawnWorkResult> {
    const brief = params.brief?.trim();
    if (!brief) {
      throw new Error("`hq2 spawn` requires a brief.");
    }
    const callerId = params.callerSessionId?.trim();
    if (!callerId) {
      throw new Error("`hq2 spawn` must be invoked from a persistent agent session ($HQ2_SESSION_ID).");
    }
    const caller = this.state.sessions.find((s) => s.id === callerId);
    if (!caller) {
      throw new Error(`Owning agent session "${callerId}" not found.`);
    }
    if (caller.kind === "work") {
      throw new Error("Ephemeral work sessions cannot run `hq2 spawn`.");
    }
    if (caller.kind === "assistant") {
      throw new Error("The hq2 Assistant cannot spawn ephemeral work sessions.");
    }
    if (!this.supportsProtocol(caller.harness)) {
      throw new Error(`Harness "${caller.harness}" does not support headless ephemeral work sessions.`);
    }

    // Validate optional model/effort overrides BEFORE reserving a slot or creating a worktree!
    const validatedOverrideModel =
      params.model !== undefined ? this.validateModelName(params.model, "model") : undefined;
    const validatedOverrideEffort =
      params.effort !== undefined ? this.validateEffortLevel(params.effort, "effort") : undefined;

    // Reserve a slot synchronously BEFORE any `await` so concurrent `hq2 spawn` calls never exceed the configured cap!
    const maxActiveWorks = this.resolveMaxWorksForSession(caller);
    const slotPoolKey = caller.teamId ? `team:${caller.teamId}` : `agent:${caller.id}`;
    const existingActive = this.state.sessions.filter((s) => {
      if (s.kind !== "work" || !s.work || s.work.state === "done") return false;
      if (caller.teamId) {
        return s.teamId === caller.teamId;
      }
      return !s.teamId && s.work.ownerSessionId === caller.id;
    }).length;
    const inFlight = this.reservedWorkSlotsByPool.get(slotPoolKey) ?? 0;
    if (existingActive + inFlight >= maxActiveWorks) {
      if (caller.teamId) {
        throw new Error(
          `Team helper limit reached (${maxActiveWorks} per team). Finish one with \`hq2 spawn done <id>\` to free its place; a stopped helper keeps its place, because \`hq2 spawn send\` can resume it.`,
        );
      }
      throw new Error(
        `Helper limit reached (${maxActiveWorks} per agent). Finish one with \`hq2 spawn done <id>\` to free its place; a stopped helper keeps its place, because \`hq2 spawn send\` can resume it.`,
      );
    }
    this.reservedWorkSlotsByPool.set(slotPoolKey, inFlight + 1);

    let createdWt: { worktreePath: string; branch: string; baseRef: string } | null = null;
    let workRepoRoot: string | null = null;
    let workRegistered = false;
    try {
      const repoInfo = await inspectGitRepo(caller.repoRoot ?? caller.cwd);
      if (!repoInfo) {
        throw new Error(
          `Cannot create an ephemeral worktree: "${caller.cwd}" is not inside a Git repository.`,
        );
      }
      workRepoRoot = repoInfo.repoRoot;
      const team = caller.teamId
        ? this.state.teams.find((t) => t.id === caller.teamId)
        : undefined;
      const workId = this.allocateWorkId();
      const title = this.deriveWorkTitle(brief, params.title);
      createdWt = await createManagedWorktree({
        repoRoot: repoInfo.repoRoot,
        workId,
        baseRef: team?.baseRef ?? repoInfo.defaultBaseRef,
        hq2Home: this.hq2Home,
      });

      const subagentsAllowed = this.resolveEphemeralSubagentsForSession(caller);
      // Bind automatically ONLY when the parent is actively working in a single unambiguous thread
      // (if multiple threads were batched into one turn, leave unbound rather than guessing).
      const activeThreads = this.getActiveWorkThreadIds(caller);
      const boundThreadId = activeThreads.length === 1 ? activeThreads[0] : undefined;
      const boundChannel = caller.activeBoardChannel ?? team?.boardChannel;
      const now = new Date().toISOString();

      // Team helpers get a dedicated thread in `<team.boardChannel>-helpers` (or local fallback when Board is offline).
      const helperThreadInfo = team
        ? await this.createHelperRootThread({
            team,
            workId,
            title,
            brief,
            branch: createdWt.branch,
            startedBy: caller.name,
            issueThreadId: boundThreadId,
          })
        : undefined;

      // Same permission/sandbox ceiling as owner, never more; model & effort follow
      // per-spawn override -> team helper default -> owner inherit.
      const resolvedModelEffort = this.resolveEphemeralModelAndEffort(caller, team, {
        model: validatedOverrideModel,
        effort: validatedOverrideEffort,
      });
      const workSettings: HarnessSettings = {
        ...(resolvedModelEffort.model ? { model: resolvedModelEffort.model } : {}),
        ...(resolvedModelEffort.effort ? { effort: resolvedModelEffort.effort } : {}),
        ...(caller.settings.permissions ? { permissions: caller.settings.permissions } : {}),
        ...(caller.settings.sandbox ? { sandbox: caller.settings.sandbox } : {}),
        subagents: subagentsAllowed ? "on" : "off",
        swarmsAndWorkflows: "off",
        ...(caller.settings.extraArgs ? { extraArgs: [...caller.settings.extraArgs] } : {}),
      };

      const initialPass: WorkPassRecord = {
        passSeq: 1,
        requesterSessionId: caller.id,
        requesterName: caller.name,
        requesterKind: "agent",
        ...(boundThreadId ? { issueThreadId: boundThreadId } : {}),
        acceptedAt: now,
      };

      const workSession: AgentSession = {
        id: workId,
        name: workId,
        kind: "work",
        title,
        teamId: caller.teamId,
        host: "local",
        harness: caller.harness,
        settings: workSettings,
        model: resolvedModelEffort.model ?? caller.model ?? caller.settings.model,
        repoRoot: repoInfo.repoRoot,
        repoOriginUrl: repoInfo.originUrl,
        cwd: createdWt.worktreePath,
        branch: createdWt.branch,
        tmuxSession: `hq2-work-${workId}`,
        runtimeMode: "protocol",
        ...(caller.autoApprovePermissions ? { autoApprovePermissions: true } : {}),
        desiredState: "running",
        status: "working",
        statusDetail: `Working on "${title}"`,
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        initialPrompt: brief,
        createdAt: now,
        lastActivityAt: now,
        lastMessageAt: now,
        work: {
          workId,
          ownerSessionId: caller.id,
          ownerName: caller.name,
          ...(boundThreadId ? { threadId: boundThreadId } : {}),
          ...(boundChannel ? { channel: boundChannel } : {}),
          ...(helperThreadInfo ? { helperChannel: helperThreadInfo.helperChannel } : {}),
          ...(helperThreadInfo ? { helperThreadId: helperThreadInfo.helperThreadId } : {}),
          title,
          brief,
          worktreePath: createdWt.worktreePath,
          branch: createdWt.branch,
          baseRef: createdWt.baseRef,
          state: "running",
          subagentsAllowed,
          passSeq: 1,
          activePass: initialPass,
          passes: { 1: initialPass },
          acceptedBoardMessageIds: [],
          resultDelivered: false,
        },
      };

      this.state.sessions.push(workSession);
      workRegistered = true;
      this.trackAnalytics({
        type: "helper.lifecycle",
        stage: "spawned",
        harness: workSession.harness,
        effort: workSession.settings.effort,
        sessionId: workSession.id,
        teamId: workSession.teamId,
        threadId: boundThreadId,
      });
      this.saveState();
      this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
      this.broadcastSnapshot();

      const subagentLine = subagentsAllowed
        ? WORK_SUBAGENTS_ALLOWED_LINE
        : WORK_SUBAGENTS_DISABLED_LINE;
      const initialPrompt = `${subagentLine}\n\n${brief}`;
      void this.protocolManager
        .sendMessage(workSession, initialPrompt, {
          source: { kind: "system", label: caller.name },
          bypassQuotaPause: true,
        })
        .catch((err) => {
          this.log(
            "warn",
            `Failed to start ephemeral work ${workId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });

      return {
        workId,
        sessionId: workSession.id,
        title,
        branch: createdWt.branch,
        worktreePath: createdWt.worktreePath,
        ...(boundThreadId ? { threadId: boundThreadId } : {}),
        ...(workSession.teamId ? { teamId: workSession.teamId } : {}),
        ...(helperThreadInfo ? { helperChannel: helperThreadInfo.helperChannel } : {}),
        ...(helperThreadInfo ? { helperThreadId: helperThreadInfo.helperThreadId } : {}),
        activeRequesterName: caller.name,
        activePassSeq: 1,
        subagentsAllowed,
        harness: workSession.harness,
        ...(workSession.model ? { model: workSession.model } : {}),
        ...(workSession.settings.effort ? { effort: workSession.settings.effort } : {}),
      };
    } catch (err) {
      if (createdWt && workRepoRoot && !workRegistered) {
        await removeManagedWorktree({
          repoRoot: workRepoRoot,
          worktreePath: createdWt.worktreePath,
          branch: createdWt.branch,
          force: true,
          hq2Home: this.hq2Home,
        }).catch(() => {});
      }
      throw err;
    } finally {
      const next = (this.reservedWorkSlotsByPool.get(slotPoolKey) ?? 1) - 1;
      if (next <= 0) this.reservedWorkSlotsByPool.delete(slotPoolKey);
      else this.reservedWorkSlotsByPool.set(slotPoolKey, next);
    }
  }

  async sendToWork(params: WorkSendParams): Promise<WorkSendResult> {
    const message = params.message?.trim();
    if (!message) {
      throw new Error("`hq2 spawn send` requires a message.");
    }
    const workSession = this.findWorkSession(params.workId);
    if (!workSession || !workSession.work) {
      throw new Error(`Work "${params.workId}" not found.`);
    }
    const caller = this.assertCallerCanControlWork(
      params.callerSessionId,
      workSession,
      params.operatorOverride,
    );
    const work = workSession.work;
    if (work.state === "done") {
      throw new Error(`Work "${work.workId}" is already done.`);
    }
    if (!existsSync(work.worktreePath)) {
      throw new Error(`Worktree folder no longer exists: ${work.worktreePath}`);
    }

    // Strict one-pass-at-a-time guard: never silently queue another pass while a pass is running!
    if (work.state === "running") {
      const activePass = this.getActiveWorkPass(work);
      const activeRequesterName = activePass.requesterName || work.ownerName;
      const activeIssueId = activePass.issueThreadId ?? work.threadId;
      const issuePart = activeIssueId ? ` (thread ${activeIssueId})` : "";
      throw new Error(
        `Helper ${work.workId} is currently running pass ${work.passSeq} for ${activeRequesterName}${issuePart}; wait for it to finish or stop it first.`,
      );
    }

    const now = new Date().toISOString();
    const nextPassSeq = work.passSeq + 1;
    const requesterName = caller ? caller.name : "you";
    const requesterKind: "agent" | "human" = caller ? "agent" : "human";
    const activeThreads = caller ? this.getActiveWorkThreadIds(caller) : [];
    const issueThreadId = activeThreads.length === 1 ? activeThreads[0] : work.threadId;

    const passRecord: WorkPassRecord = {
      passSeq: nextPassSeq,
      ...(caller ? { requesterSessionId: caller.id } : {}),
      requesterName,
      requesterKind,
      ...(issueThreadId ? { issueThreadId } : {}),
      acceptedAt: now,
    };

    // Claim pass synchronously BEFORE any await so concurrent `work.send` calls never collide.
    work.passSeq = nextPassSeq;
    work.activePass = passRecord;
    work.passes = { ...(work.passes ?? {}), [nextPassSeq]: passRecord };
    work.resultDelivered = false;
    work.state = "running";
    workSession.desiredState = "running";
    workSession.status = "working";
    workSession.statusDetail = `Pass ${nextPassSeq} for ${requesterName} on "${work.title}"`;
    workSession.lastActivityAt = now;
    workSession.lastMessageAt = now;
    this.saveState();
    this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
    this.broadcastSnapshot();

    // Mirror the pass instruction into the helper's dedicated thread and bind its boardMessageId
    // idempotently so a subsequent daemon restart or Board poll NEVER starts a duplicate pass.
    if (work.helperThreadId) {
      const posted = await this.postHelperThreadReply(
        workSession,
        `Pass ${nextPassSeq} (${requesterName}): ${message}`,
        {
          asProfile: caller?.boardProfile ?? "hq2",
          authorName: requesterName,
          sessionId: caller?.id,
        },
      );
      if (posted?.id) {
        passRecord.boardMessageId = posted.id;
        this.recordAcceptedBoardMessageId(work, posted.id);
        this.saveState();
      }
    }

    // Re-check pass ownership & running state AFTER the awaited Board post:
    // if `stopWork` / `completeWork` / a newer pass ran while Board was posting,
    // NEVER dispatch the stopped instruction to the harness!
    if (
      work.passSeq !== nextPassSeq ||
      work.state !== "running" ||
      workSession.desiredState !== "running"
    ) {
      return {
        workId: work.workId,
        sessionId: workSession.id,
        state: work.state,
        queued: false,
        branch: work.branch,
        worktreePath: work.worktreePath,
      };
    }

    const res = await this.protocolManager.sendMessage(workSession, message, {
      source: {
        kind: caller ? "peer" : "human",
        label: requesterName,
        channel: work.helperChannel ?? work.channel,
      },
      bypassQuotaPause: true,
    });

    return {
      workId: work.workId,
      sessionId: workSession.id,
      state: work.state,
      queued: res.queued,
      branch: work.branch,
      worktreePath: work.worktreePath,
    };
  }

  async stopWork(params: WorkStopParams): Promise<WorkListItem> {
    const workSession = this.findWorkSession(params.workId);
    if (!workSession || !workSession.work) {
      throw new Error(`Work "${params.workId}" not found.`);
    }
    const caller = this.assertCallerCanControlWork(
      params.callerSessionId,
      workSession,
      params.operatorOverride,
    );
    await this.protocolManager.stopSession(workSession.id, { clearQueue: true });
    if (workSession.work.state === "running") {
      workSession.work.state = "interrupted";
      const activePass = this.ensureWorkPassRecord(workSession.work, workSession.work.passSeq);
      activePass.resultStatus = "interrupted";
      activePass.deliveredAt = activePass.deliveredAt ?? new Date().toISOString();
    }
    workSession.desiredState = "stopped";
    workSession.status = "stopped";
    workSession.statusDetail = caller ? `Stopped by ${caller.name}` : "Stopped by operator";
    workSession.lastActivityAt = new Date().toISOString();
    const createdMs = Date.parse(workSession.createdAt);
    this.trackAnalytics({
      type: "helper.lifecycle",
      stage: "stopped",
      harness: workSession.harness,
      effort: workSession.settings.effort,
      durationMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : undefined,
      sessionId: workSession.id,
      teamId: workSession.teamId,
      threadId: workSession.work.threadId,
    });
    this.saveState();
    this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
    this.broadcastSnapshot();
    return this.toWorkListItem(workSession);
  }

  async completeWork(params: WorkDoneParams): Promise<WorkDoneResult> {
    const workSession = this.findWorkSession(params.workId);
    if (!workSession || !workSession.work) {
      throw new Error(`Work "${params.workId}" not found.`);
    }
    const caller = this.assertCallerCanControlWork(
      params.callerSessionId,
      workSession,
      params.operatorOverride,
    );

    await this.protocolManager.stopSession(workSession.id, { clearQueue: true });
    const now = new Date().toISOString();
    workSession.work.state = "done";
    workSession.work.doneAt = now;
    workSession.desiredState = "stopped";
    workSession.status = "stopped";
    workSession.statusDetail = undefined;
    workSession.lastActivityAt = now;

    const repoRoot = workSession.repoRoot ?? dirname(workSession.work.worktreePath);
    const inspection = await inspectWorktreeState({
      repoRoot,
      worktreePath: workSession.work.worktreePath,
      branch: workSession.work.branch,
      baseRef: workSession.work.baseRef,
    });

    const closedBy = caller ? ` by ${caller.name}` : "";
    if (!inspection.exists || (!inspection.dirty && inspection.merged)) {
      const removed = await removeManagedWorktree({
        repoRoot,
        worktreePath: workSession.work.worktreePath,
        branch: workSession.work.branch,
        force: false,
        hq2Home: this.hq2Home,
      });
      if (removed.removed) {
        workSession.work.cleanupBlockedReason = undefined;
        this.removePendingWorkCleanupByWorkId(workSession.work.workId);
        const createdMs = Date.parse(workSession.createdAt);
        const nowMs = Date.parse(now);
        this.trackAnalytics({
          type: "helper.lifecycle",
          stage: "done",
          harness: workSession.harness,
          effort: workSession.settings.effort,
          durationMs: Number.isFinite(createdMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - createdMs) : undefined,
          removedWorktree: true,
          sessionId: workSession.id,
          teamId: workSession.teamId,
          threadId: workSession.work.threadId,
        });
        this.saveState();
        this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
        this.broadcastSnapshot();
        if (workSession.work.helperThreadId) {
          await this.postHelperThreadReply(
            workSession,
            `Helper ${workSession.work.workId} closed${closedBy} · worktree removed.`,
          );
        }
        return {
          workId: workSession.work.workId,
          sessionId: workSession.id,
          removedWorktree: true,
          worktreePath: workSession.work.worktreePath,
          branch: workSession.work.branch,
        };
      }
      inspection.reason = removed.reason ?? "git worktree remove failed";
    }

    // Dirty or unmerged: keep the worktree intact and surface a Request for Meir!
    const reason = inspection.reason ?? "uncommitted changes or unmerged commits";
    workSession.work.cleanupBlockedReason = reason;
    const reqId = `work-cleanup-${workSession.work.workId}`;
    const pendingList = (this.state.pendingWorkCleanups ?? []).filter(
      (r) => !(r.workId === workSession.work!.workId && this.isLocalWorkHost(r.host)),
    );
    const cleanupReq: PendingWorkCleanupRequest = {
      id: reqId,
      workId: workSession.work.workId,
      workSessionId: workSession.id,
      workTitle: workSession.work.title,
      ownerSessionId: workSession.work.ownerSessionId,
      ownerName: workSession.work.ownerName,
      teamId: workSession.teamId,
      host: this.hostAlias,
      worktreePath: workSession.work.worktreePath,
      branch: workSession.work.branch,
      baseRef: workSession.work.baseRef,
      dirty: inspection.dirty,
      unmerged: !inspection.merged,
      reason,
      requestedAt: now,
    };
    pendingList.push(cleanupReq);
    this.state.pendingWorkCleanups = pendingList;
    const createdMs = Date.parse(workSession.createdAt);
    const nowMs = Date.parse(now);
    this.trackAnalytics({
      type: "helper.lifecycle",
      stage: "done",
      harness: workSession.harness,
      effort: workSession.settings.effort,
      durationMs: Number.isFinite(createdMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - createdMs) : undefined,
      removedWorktree: false,
      sessionId: workSession.id,
      teamId: workSession.teamId,
      threadId: workSession.work.threadId,
    });
    this.trackAnalytics({
      type: "request.lifecycle",
      stage: "appeared",
      requestKind: "work_cleanup",
      sessionId: workSession.id,
      teamId: workSession.teamId,
      harness: workSession.harness,
    });
    this.saveState();
    this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
    this.broadcastSnapshot();
    if (workSession.work.helperThreadId) {
      await this.postHelperThreadReply(
        workSession,
        `Helper ${workSession.work.workId} closed${closedBy} · worktree kept for review (${reason}).`,
      );
    }

    return {
      workId: workSession.work.workId,
      sessionId: workSession.id,
      removedWorktree: false,
      worktreePath: workSession.work.worktreePath,
      branch: workSession.work.branch,
      reason,
      cleanupRequestId: reqId,
    };
  }

  async respondWorkCleanup(
    params: RespondWorkCleanupParams,
  ): Promise<{ ok: boolean; removed: boolean; workId?: string; reason?: string }> {
    const list = this.state.pendingWorkCleanups ?? [];
    const requestedHost = params.host?.trim();
    const explicitRemoteHost =
      requestedHost && !this.isLocalWorkHost(requestedHost) ? requestedHost : undefined;
    const explicitLocalHost = Boolean(requestedHost && this.isLocalWorkHost(requestedHost));

    const matchReq = (r: PendingWorkCleanupRequest): boolean =>
      r.id === params.requestId || r.workId === params.requestId;

    const localReq = explicitRemoteHost
      ? undefined
      : list.find((r) => this.isLocalWorkHost(r.host) && matchReq(r));

    if (!localReq) {
      if (explicitLocalHost) {
        return { ok: false, removed: false, reason: "Cleanup request not found." };
      }

      // Look up originating remote host from explicit host, persisted remote entries, or cached remote snapshots
      let remoteAlias: string | undefined = explicitRemoteHost;
      let remoteReq: PendingWorkCleanupRequest | undefined;

      if (explicitRemoteHost) {
        const snap = this.remoteSnapshots.get(explicitRemoteHost);
        remoteReq =
          (snap?.pendingWorkCleanups ?? []).find(matchReq) ??
          list.find((r) => r.host?.trim() === explicitRemoteHost && matchReq(r));
      } else {
        const persistedRemote = list.find((r) => !this.isLocalWorkHost(r.host) && matchReq(r));
        if (persistedRemote) {
          remoteAlias = persistedRemote.host!.trim();
          remoteReq = persistedRemote;
        } else {
          for (const [alias, snap] of this.remoteSnapshots.entries()) {
            const found = (snap.pendingWorkCleanups ?? []).find(matchReq);
            if (found) {
              remoteAlias = found.host && found.host !== "local" ? found.host.trim() : alias;
              remoteReq = found;
              break;
            }
          }
        }
      }

      if (!remoteAlias || !remoteReq) {
        return { ok: false, removed: false, reason: "Cleanup request not found." };
      }

      const proxy = this.remoteProxies.get(remoteAlias);
      if (!proxy || proxy.state.status !== "connected") {
        // NEVER drop the cleanup request or touch remote files when the originating host is offline!
        return {
          ok: false,
          removed: false,
          workId: remoteReq.workId,
          reason: `Remote host "${remoteAlias}" is ${proxy?.state.status ?? "offline"}; cleanup request "${remoteReq.id}" was preserved untouched.`,
        };
      }

      try {
        const forwardedParams: RespondWorkCleanupParams = {
          requestId: params.requestId,
          action: params.action,
          host: "local",
        };
        let remoteRes: { ok: boolean; removed: boolean; workId?: string; reason?: string };
        try {
          remoteRes = await proxy.call<{
            ok: boolean;
            removed: boolean;
            workId?: string;
            reason?: string;
          }>("work.cleanupAnswer", forwardedParams, 15_000);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unknown rpc method/i.test(msg)) {
            remoteRes = await proxy.call<{
              ok: boolean;
              removed: boolean;
              workId?: string;
              reason?: string;
            }>("work.respondCleanup", forwardedParams, 15_000);
          } else {
            throw err;
          }
        }
        let prunedLocalCopy = false;
        if (remoteRes.ok) {
          const currentList = this.state.pendingWorkCleanups ?? [];
          const pruned = currentList.filter(
            (r) => !(r.id === remoteReq!.id && r.host?.trim() === remoteAlias),
          );
          if (pruned.length !== currentList.length) {
            this.state.pendingWorkCleanups = pruned.length > 0 ? pruned : undefined;
            this.saveState();
            prunedLocalCopy = true;
          }
        }
        await this.refreshRemoteSnapshot(remoteAlias);
        if (prunedLocalCopy) {
          this.broadcastSnapshot();
        }
        return remoteRes;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          removed: false,
          workId: remoteReq.workId,
          reason: `Failed to forward cleanup decision to remote host "${remoteAlias}": ${msg}. Cleanup request "${remoteReq.id}" was preserved untouched.`,
        };
      }
    }

    const req = localReq;
    const workSession = this.findWorkSession(req.workId);
    let removed = false;
    let reason: string | undefined;
    if (params.action === "remove") {
      const repoRoot = workSession?.repoRoot ?? dirname(req.worktreePath);
      const res = await removeManagedWorktree({
        repoRoot,
        worktreePath: req.worktreePath,
        branch: req.branch,
        force: true,
        hq2Home: this.hq2Home,
      });
      removed = res.removed;
      reason = res.reason;
      if (!removed) {
        const failReason = reason ?? "Failed to remove worktree.";
        req.reason = reason ?? req.reason;
        if (workSession?.work) {
          workSession.work.cleanupBlockedReason = reason ?? workSession.work.cleanupBlockedReason;
        }
        this.saveState();
        if (workSession) {
          this.broadcast({
            type: "session.updated",
            session: this.enrichSessionWithPending(workSession),
          });
        }
        this.broadcastSnapshot();
        return { ok: false, removed: false, workId: req.workId, reason: failReason };
      }
      if (workSession?.work) {
        workSession.work.cleanupBlockedReason = undefined;
      }
    } else if (workSession?.work) {
      workSession.work.cleanupBlockedReason = "Kept by operator";
    }

    const currentList = this.state.pendingWorkCleanups ?? [];
    const next = currentList.filter((r) => !(r.id === req.id && this.isLocalWorkHost(r.host)));
    this.state.pendingWorkCleanups = next.length > 0 ? next : undefined;
    const reqMs = Date.parse(req.requestedAt);
    this.trackAnalytics({
      type: "request.lifecycle",
      stage: "answered",
      requestKind: "work_cleanup",
      outcome: params.action,
      waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
      sessionId: req.workSessionId,
      teamId: req.teamId,
      harness: workSession?.harness,
    });
    this.saveState();
    if (workSession) {
      this.broadcast({ type: "session.updated", session: this.enrichSessionWithPending(workSession) });
    }
    this.broadcastSnapshot();
    return { ok: true, removed, workId: req.workId, ...(reason ? { reason } : {}) };
  }

  async listWorks(params: WorkListParams = {}): Promise<Array<WorkListItem & { host?: string }>> {
    const callerId = params.callerSessionId?.trim();
    const includeDone = Boolean(params.includeDone);
    const caller = callerId
      ? (this.state.sessions.find((s) => s.id === callerId) ??
        this.getMergedSessions().find((s) => s.id === callerId))
      : undefined;
    const localItems: Array<WorkListItem & { host?: string }> = this.state.sessions
      .filter((s) => {
        if (s.kind !== "work" || !s.work) return false;
        if (callerId && !this.canCallerControlWork(callerId, s)) return false;
        if (!includeDone && s.work.state === "done") return false;
        return true;
      })
      .map((s) => ({ ...this.toWorkListItem(s), host: this.hostAlias }));

    const merged: Array<WorkListItem & { host?: string }> = [...localItems];
    const seen = new Set(localItems.map((it) => `${it.host ?? this.hostAlias}:${it.workId}`));

    for (const [alias, proxy] of this.remoteProxies.entries()) {
      if (proxy.state.status !== "connected") continue;
      try {
        const remoteItems = await proxy.call<Array<WorkListItem & { host?: string }>>(
          "work.list",
          params,
          10_000,
        );
        for (const item of remoteItems ?? []) {
          if (callerId) {
            if (!caller || caller.kind === "work" || caller.kind === "assistant") continue;
            if (item.teamId) {
              if (caller.teamId !== item.teamId) continue;
            } else if (item.ownerSessionId !== caller.id) {
              continue;
            }
          }
          const host = item.host && item.host !== "local" ? item.host : alias;
          const key = `${host}:${item.workId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push({ ...item, host });
        }
      } catch {
        // Gracefully skip unreachable or errored remote hosts
      }
    }

    return merged.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  private toWorkListItem(s: AgentSession): WorkListItem {
    const w = s.work!;
    const activePass = w.activePass ?? w.passes?.[w.passSeq];
    return {
      workId: w.workId,
      sessionId: s.id,
      title: w.title,
      state: w.state,
      status: s.status,
      branch: w.branch,
      worktreePath: w.worktreePath,
      ...(w.threadId ? { threadId: w.threadId } : {}),
      ...(s.teamId ? { teamId: s.teamId } : {}),
      ...(w.helperChannel ? { helperChannel: w.helperChannel } : {}),
      ...(w.helperThreadId ? { helperThreadId: w.helperThreadId } : {}),
      ...(activePass?.requesterName ? { activeRequesterName: activePass.requesterName } : {}),
      activePassSeq: activePass?.passSeq ?? w.passSeq,
      ownerSessionId: w.ownerSessionId,
      ownerName: w.ownerName,
      harness: s.harness,
      ...(s.model ?? s.settings.model ? { model: s.model ?? s.settings.model } : {}),
      ...(s.settings.effort ? { effort: s.settings.effort } : {}),
      subagentsAllowed: w.subagentsAllowed,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      ...(w.cleanupBlockedReason ? { cleanupBlockedReason: w.cleanupBlockedReason } : {}),
    };
  }

  private workDeliveryLegKey(
    workSessionId: string,
    passSeq: number,
    leg: "helper" | "issue" | "requester",
  ): string {
    return `${workSessionId}:${passSeq}:${leg}`;
  }

  private removePendingWorkCleanupByWorkId(workId: string): void {
    if (!this.state.pendingWorkCleanups?.length) return;
    const next = this.state.pendingWorkCleanups.filter(
      (r) => !(r.workId === workId && this.isLocalWorkHost(r.host)),
    );
    this.state.pendingWorkCleanups = next.length > 0 ? next : undefined;
  }

  private async handleWorkTurnCompleted(
    workSession: AgentSession,
    info?: {
      succeeded?: boolean;
      hitQuota?: boolean;
      hadError?: boolean;
      interrupted?: boolean;
    },
  ): Promise<void> {
    const work = workSession.work;
    if (!work) return;
    const completedPassSeq = work.passSeq;
    const inFlightKey = `${workSession.id}:${completedPassSeq}`;
    if (this.inFlightWorkCompletions.has(inFlightKey)) {
      return;
    }

    const existingPassRecord = work.passes?.[completedPassSeq];
    // Strict once-per-pass deduplication and never deliver for already-done/interrupted works
    if (work.state === "done" || work.state === "interrupted") {
      return;
    }
    if (!existingPassRecord && (work.lastDeliveredPassSeq ?? 0) >= completedPassSeq) {
      return;
    }
    const passRecord = this.ensureWorkPassRecord(work, completedPassSeq);
    const boundIssueThreadId = passRecord.issueThreadId ?? work.threadId;
    const alreadyFullyReported =
      Boolean(passRecord.deliveredAt) &&
      (!work.helperThreadId || Boolean(passRecord.resultPostedAt)) &&
      (!boundIssueThreadId ||
        boundIssueThreadId === work.helperThreadId ||
        Boolean(passRecord.issueNotePostedAt));
    if (alreadyFullyReported) {
      return;
    }

    this.inFlightWorkCompletions.add(inFlightKey);
    try {
      const nextState: WorkStatus = info?.interrupted ? "interrupted" : "review";
      work.state = nextState;
      const helperStage =
        info?.hadError || workSession.status === "crashed"
          ? "failed"
          : info?.interrupted
            ? "interrupted"
            : "completed";
      const createdMs = Date.parse(workSession.createdAt);
      this.trackAnalytics({
        type: "helper.lifecycle",
        stage: helperStage,
        harness: workSession.harness,
        effort: workSession.settings.effort,
        durationMs: Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : undefined,
        sessionId: workSession.id,
        teamId: workSession.teamId,
        threadId: boundIssueThreadId,
      });
      // Sleep through review/interrupted; `hq2 spawn send` or a thread reply re-arms `desiredState: "running"`.
      workSession.desiredState = "stopped";

      // Capture summary & pass metadata SYNCHRONOUSLY before any `await`, so even if another
      // teammate starts pass N+1 while pass N delivery is in flight, pass N's report & target
      // remain strictly bound to pass N!
      const transcript = this.protocolManager.getTranscript(workSession, 60);
      let summary = "";
      for (let i = transcript.items.length - 1; i >= 0; i--) {
        const it = transcript.items[i]!;
        if (it.kind === "assistant" && it.text.trim()) {
          summary = it.text.trim();
          break;
        }
      }
      if (!summary) {
        summary = workSession.statusDetail?.trim() || "(no summary text produced)";
      }
      if (summary.length > 3500) {
        summary = `${summary.slice(0, 3500)}…`;
      }
      work.lastResultSummary = summary;

      const statusWord = info?.hitQuota
        ? "quota_limited"
        : info?.hadError
          ? "failed"
          : info?.interrupted
            ? "interrupted"
            : "completed";
      const targetRequesterSessionId = passRecord.requesterSessionId;
      const targetRequesterKind = passRecord.requesterKind;
      const targetRequesterName = passRecord.requesterName || work.ownerName;

      const repoRoot = workSession.repoRoot ?? dirname(work.worktreePath);
      const inspection = await inspectWorktreeState({
        repoRoot,
        worktreePath: work.worktreePath,
        branch: work.branch,
        baseRef: work.baseRef,
      }).catch(() => null);

      const head = inspection?.head;
      const diffStat = inspection?.diffStat;
      if (work.passSeq === completedPassSeq || !work.lastHead) {
        work.lastHead = head;
        work.lastDiffStat = diffStat;
      }

      const threadTag = boundIssueThreadId ? ` · thread ${boundIssueThreadId}` : "";
      const diffBlock = diffStat?.trim() ? diffStat.trim() : "(no diff)";
      const message = [
        `[Work result: ${work.workId} — "${work.title}"${threadTag}]`,
        `Pass: ${completedPassSeq} · Requested by: ${targetRequesterName}`,
        `Status: ${statusWord} · state: ${nextState} (worktree kept for follow-up via \`hq2 spawn send ${work.workId} "..."\` or close via \`hq2 spawn done ${work.workId}\`)`,
        `Branch: ${work.branch} · HEAD: ${head ?? "unknown"} · Folder: ${work.worktreePath}`,
        `Diff stat:\n${diffBlock}`,
        `\nSummary:\n${summary}`,
      ].join("\n");
      const helperThreadSuffix = work.helperThreadId ? ` · thread ${work.helperThreadId}` : "";
      const issueLine =
        boundIssueThreadId && boundIssueThreadId !== work.helperThreadId
          ? `helper ${work.workId} finished pass ${completedPassSeq} · ${statusWord}${helperThreadSuffix}`
          : undefined;

      // Persist this completed pass's immutable snapshot on its own WorkPassRecord so independent
      // per-leg retries always use the original pass's result even after a later pass starts!
      passRecord.resultStatus = statusWord;
      passRecord.resultSummary = summary;
      passRecord.resultHead = head;
      passRecord.resultDiffStat = diffStat;
      passRecord.resultMessage = message;
      if (issueLine) {
        passRecord.issueNoteLine = issueLine;
      }
      this.saveState();

      // 1. Post the pass report into the helper's dedicated thread (at most once per pass).
      if (work.helperThreadId && !passRecord.resultPostedAt) {
        await this.deliverDaemonWorkBoardLeg(
          workSession,
          passRecord,
          "helper",
          work.helperThreadId,
          passRecord.resultMessage,
        );
      }

      // 2. Post ONE concise line into the bound issue thread (at most once per pass).
      if (
        boundIssueThreadId &&
        boundIssueThreadId !== work.helperThreadId &&
        !passRecord.issueNotePostedAt &&
        passRecord.issueNoteLine
      ) {
        await this.deliverDaemonWorkBoardLeg(
          workSession,
          passRecord,
          "issue",
          boundIssueThreadId,
          passRecord.issueNoteLine,
        );
      }

      // 3. Deliver result to THIS pass's requester (at most once per pass).
      //    If the requester left the team / was removed, persist cleanly without crashing!
      const requesterLegKey = this.workDeliveryLegKey(workSession.id, completedPassSeq, "requester");
      if (!passRecord.deliveredAt && !this.inFlightWorkDeliveryLegs.has(requesterLegKey)) {
        if (targetRequesterKind === "human" || !targetRequesterSessionId) {
          passRecord.deliveredAt = new Date().toISOString();
          work.lastDeliveredPassSeq = Math.max(work.lastDeliveredPassSeq ?? 0, completedPassSeq);
          if (work.passSeq === completedPassSeq) {
            work.resultDelivered = true;
          }
        } else {
          const requester = this.state.sessions.find((s) => s.id === targetRequesterSessionId);
          if (!requester) {
            passRecord.deliveredAt = new Date().toISOString();
            work.lastDeliveredPassSeq = Math.max(work.lastDeliveredPassSeq ?? 0, completedPassSeq);
            if (work.passSeq === completedPassSeq) {
              work.resultDelivered = true;
            }
          } else {
            this.inFlightWorkDeliveryLegs.add(requesterLegKey);
            try {
              const deliveredNow = await this.deliverMessageToWorkOwner(
                requester,
                passRecord.resultMessage,
                work,
                completedPassSeq,
              );
              if (deliveredNow) {
                passRecord.deliveredAt = new Date().toISOString();
                work.lastDeliveredPassSeq = Math.max(work.lastDeliveredPassSeq ?? 0, completedPassSeq);
                if (work.passSeq === completedPassSeq) {
                  work.resultDelivered = true;
                }
              }
            } finally {
              this.inFlightWorkDeliveryLegs.delete(requesterLegKey);
            }
          }
        }
      }

      this.saveState();
      this.broadcast({
        type: "session.updated",
        session: this.enrichSessionWithPending(workSession),
      });
      this.broadcastSnapshot();
    } finally {
      this.inFlightWorkCompletions.delete(inFlightKey);
    }
  }

  /**
   * Delivers a work result or restart-interruption notice back to the requesting persistent agent
   * strictly as peer traffic (`isHuman: false`, `steerIfBusy: false`) so it NEVER interrupts
   * or mid-run steers an active turn of the requester. Returns `true` when accepted by a running
   * requester; if the requester is stopped or delivery throws/rejects, returns `false` so the
   * receipt stays pending for recovery.
   */
  private async deliverMessageToWorkOwner(
    owner: AgentSession,
    message: string,
    work: NonNullable<AgentSession["work"]>,
    passSeq = work.passSeq,
  ): Promise<boolean> {
    if (owner.runtimeMode === "protocol") {
      if (owner.desiredState !== "running") {
        this.protocolManager.enqueueMessage(owner, message, {
          source: { kind: "peer", label: `work:${work.workId}`, channel: work.channel },
        });
        return false;
      }
      try {
        const res = await this.protocolManager.sendMessage(owner, message, {
          source: { kind: "peer", label: `work:${work.workId}`, channel: work.channel },
          steerIfBusy: false,
        });
        if (res?.rejected) {
          this.log(
            "warn",
            `Work result ${work.workId} rejected for ${owner.name}: ${res.error ?? "rejected"}`,
          );
          return false;
        }
        return true;
      } catch (err) {
        this.log(
          "warn",
          `Failed to deliver work result ${work.workId} to ${owner.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    }

    // Interactive tmux fallback: hold durably in `queuedWakeups` with isHuman: false.
    // Because `queuedWakeups` persists in state.json and drains on startup/detach, this counts
    // as durably delivered (preventing duplicate delivery if `startSession` switches to protocol).
    const wakeupId = `work-${work.workId}-${passSeq}`;
    if (!owner.queuedWakeups.some((w) => w.id === wakeupId)) {
      owner.queuedWakeups.push({
        id: wakeupId,
        threadId: work.threadId ?? `work:${work.workId}`,
        channel: work.channel ?? "work",
        reason: "manual",
        summary: message,
        author: `work:${work.workId}`,
        isHuman: false,
        receivedAt: new Date().toISOString(),
      });
      this.saveState();
    }
    if (owner.desiredState === "running" && owner.status === "completed" && owner.attachedClients === 0) {
      this.scheduleWakeupFlush(owner.id);
    }
    return true;
  }

  private async recoverPendingBoardLegsForPass(
    ws: AgentSession,
    passRecord: WorkPassRecord,
  ): Promise<boolean> {
    const work = ws.work;
    if (!work) return false;
    const pSeq = passRecord.passSeq;
    // Only recover Board posts for passes that actually completed a non-interrupted turn!
    const hasCompletedResult =
      (passRecord.resultStatus !== undefined && passRecord.resultStatus !== "interrupted") ||
      (passRecord.resultStatus === undefined && work.state === "review" && pSeq === work.passSeq);
    if (!hasCompletedResult) return false;

    const boundIssueThreadId = passRecord.issueThreadId ?? work.threadId;
    const statusWord = passRecord.resultStatus ?? "completed";
    const head = passRecord.resultHead ?? work.lastHead ?? "unknown";
    const diffStat = passRecord.resultDiffStat ?? work.lastDiffStat;
    const summary = passRecord.resultSummary ?? work.lastResultSummary ?? "(no summary text produced)";
    const helperMessage =
      passRecord.resultMessage ??
      [
        `[Work result: ${work.workId} — "${work.title}"${boundIssueThreadId ? ` · thread ${boundIssueThreadId}` : ""}]`,
        `Pass: ${pSeq} · Requested by: ${passRecord.requesterName || work.ownerName}`,
        `Status: ${statusWord} · state: review (worktree kept for follow-up via \`hq2 spawn send ${work.workId} "..."\` or close via \`hq2 spawn done ${work.workId}\`)`,
        `Branch: ${work.branch} · HEAD: ${head} · Folder: ${work.worktreePath}`,
        `Diff stat:\n${diffStat?.trim() || "(no diff)"}`,
        `\nSummary:\n${summary}`,
      ].join("\n");
    const helperThreadSuffix = work.helperThreadId ? ` · thread ${work.helperThreadId}` : "";
    const issueLine =
      passRecord.issueNoteLine ??
      `helper ${work.workId} finished pass ${pSeq} · ${statusWord}${helperThreadSuffix}`;

    let changed = false;
    if (work.helperThreadId && !passRecord.resultPostedAt) {
      if (
        await this.deliverDaemonWorkBoardLeg(
          ws,
          passRecord,
          "helper",
          work.helperThreadId,
          helperMessage,
          { reconcileFirst: true },
        )
      ) {
        changed = true;
      }
    }
    if (
      boundIssueThreadId &&
      boundIssueThreadId !== work.helperThreadId &&
      !passRecord.issueNotePostedAt
    ) {
      if (
        await this.deliverDaemonWorkBoardLeg(
          ws,
          passRecord,
          "issue",
          boundIssueThreadId,
          issueLine,
          { reconcileFirst: true },
        )
      ) {
        changed = true;
      }
    }
    return changed;
  }

  private async flushUndeliveredWorkResultsForOwner(owner: AgentSession): Promise<void> {
    if (owner.desiredState !== "running") return;
    const workSessions = this.state.sessions.filter(
      (s) => s.kind === "work" && Boolean(s.work),
    );
    if (workSessions.length === 0) return;

    const alreadyQueued = this.protocolManager.getQueuedMessages(owner.id);
    let anyChanged = false;

    for (const ws of workSessions) {
      const work = ws.work!;
      const passesToCheck: WorkPassRecord[] = [];
      if (work.passes && Object.keys(work.passes).length > 0) {
        const sorted = Object.values(work.passes).sort((a, b) => a.passSeq - b.passSeq);
        for (const p of sorted) {
          const isFinishedPass =
            Boolean(p.resultStatus) ||
            (p.passSeq === work.passSeq && (work.state === "review" || work.state === "interrupted"));
          if (!isFinishedPass) continue;

          const belongsToOwner = p.requesterSessionId === owner.id;
          const belongsToTeam = Boolean(ws.teamId && ws.teamId === owner.teamId);
          if (!belongsToOwner && !belongsToTeam) continue;

          const boundIssueThreadId = p.issueThreadId ?? work.threadId;
          const hasCompletedResult =
            (p.resultStatus !== undefined && p.resultStatus !== "interrupted") ||
            (p.resultStatus === undefined && work.state === "review" && p.passSeq === work.passSeq);
          const needsHelperPost =
            hasCompletedResult && Boolean(work.helperThreadId) && !p.resultPostedAt;
          const needsIssueNote =
            hasCompletedResult &&
            Boolean(boundIssueThreadId) &&
            boundIssueThreadId !== work.helperThreadId &&
            !p.issueNotePostedAt;
          const needsRequesterDelivery = belongsToOwner && !p.deliveredAt;

          if (needsHelperPost || needsIssueNote || needsRequesterDelivery) {
            passesToCheck.push(p);
          }
        }
      } else if (
        work.ownerSessionId === owner.id &&
        (work.state === "review" || work.state === "interrupted") &&
        work.lastDeliveredPassSeq !== work.passSeq
      ) {
        passesToCheck.push(this.ensureWorkPassRecord(work, work.passSeq));
      }

      for (const passRecord of passesToCheck) {
        const pSeq = passRecord.passSeq;
        if (this.inFlightWorkCompletions.has(`${ws.id}:${pSeq}`)) continue;

        // Legs 1 & 2: independently recover any missing helper-thread post or issue-thread note
        // using this pass's stored snapshot (without re-delivering to an already-notified requester!).
        if (await this.recoverPendingBoardLegsForPass(ws, passRecord)) {
          anyChanged = true;
        }

        // Leg 3: deliver to THIS pass's requester ONLY if `deliveredAt` is still unset and not in flight!
        const requesterLegKey = this.workDeliveryLegKey(ws.id, pSeq, "requester");
        if (
          passRecord.requesterSessionId !== owner.id ||
          passRecord.deliveredAt ||
          this.inFlightWorkDeliveryLegs.has(requesterLegKey)
        ) {
          continue;
        }

        const wakeupId = `work-${work.workId}-${pSeq}`;
        const alreadyInWakeups = owner.queuedWakeups.some((w) => w.id === wakeupId);
        const alreadyInProto = alreadyQueued.some(
          (m) =>
            (m.includes(`[Work result: ${work.workId}`) &&
              (m.includes(`Pass: ${pSeq} `) || !m.includes("Pass: "))) ||
            m.includes(`[Work interrupted: ${work.workId}`),
        );
        if (alreadyInWakeups || alreadyInProto) {
          passRecord.deliveredAt = new Date().toISOString();
          work.lastDeliveredPassSeq = Math.max(work.lastDeliveredPassSeq ?? 0, pSeq);
          if (work.passSeq === pSeq) work.resultDelivered = true;
          anyChanged = true;
          continue;
        }

        const boundIssueThreadId = passRecord.issueThreadId ?? work.threadId;
        const isInterrupted =
          passRecord.resultStatus === "interrupted" ||
          (!passRecord.resultStatus && work.state === "interrupted" && pSeq === work.passSeq);
        const statusWord = passRecord.resultStatus ?? "completed";
        const message =
          passRecord.resultMessage ??
          (isInterrupted
            ? [
                `[Work interrupted: ${work.workId} — "${work.title}"]`,
                `hq2d restarted while this work was running. Nothing was re-run automatically.`,
                `Branch: ${work.branch} · HEAD: ${passRecord.resultHead ?? work.lastHead ?? "unknown"} · Folder: ${work.worktreePath}`,
                `Resume with \`hq2 spawn send ${work.workId} "<instructions>"\` or close with \`hq2 spawn done ${work.workId}\`.`,
              ].join("\n")
            : [
                `[Work result: ${work.workId} — "${work.title}"${boundIssueThreadId ? ` · thread ${boundIssueThreadId}` : ""}]`,
                `Pass: ${pSeq} · Requested by: ${passRecord.requesterName || owner.name}`,
                `Status: ${statusWord} · state: review (worktree kept for follow-up via \`hq2 spawn send ${work.workId} "..."\` or close via \`hq2 spawn done ${work.workId}\`)`,
                `Branch: ${work.branch} · HEAD: ${passRecord.resultHead ?? work.lastHead ?? "unknown"} · Folder: ${work.worktreePath}`,
                `Diff stat:\n${(passRecord.resultDiffStat ?? work.lastDiffStat)?.trim() || "(no diff)"}`,
                `\nSummary:\n${passRecord.resultSummary ?? work.lastResultSummary ?? "(no summary text produced)"}`,
              ].join("\n"));

        this.inFlightWorkDeliveryLegs.add(requesterLegKey);
        try {
          const ok = await this.deliverMessageToWorkOwner(owner, message, work, pSeq);
          if (ok) {
            passRecord.deliveredAt = new Date().toISOString();
            work.lastDeliveredPassSeq = Math.max(work.lastDeliveredPassSeq ?? 0, pSeq);
            if (work.passSeq === pSeq) work.resultDelivered = true;
            anyChanged = true;
          }
        } finally {
          this.inFlightWorkDeliveryLegs.delete(requesterLegKey);
        }
      }
    }
    if (anyChanged) {
      this.saveState();
    }
  }

  private async flushPendingBootWorkNotices(): Promise<void> {
    const notices = this.pendingBootWorkNotices.splice(0, this.pendingBootWorkNotices.length);
    let anyMarked = false;
    for (const item of notices) {
      const owner = this.state.sessions.find((s) => s.id === item.ownerId);
      if (!owner) continue;
      const passRecord = this.ensureWorkPassRecord(item.work, item.passSeq);
      const requesterLegKey = this.workDeliveryLegKey(item.workSessionId, item.passSeq, "requester");
      if (passRecord.deliveredAt || this.inFlightWorkDeliveryLegs.has(requesterLegKey)) continue;
      this.inFlightWorkDeliveryLegs.add(requesterLegKey);
      let deliveredNow = false;
      try {
        deliveredNow = await this.deliverMessageToWorkOwner(
          owner,
          item.message,
          item.work,
          item.passSeq,
        );
      } finally {
        this.inFlightWorkDeliveryLegs.delete(requesterLegKey);
      }
      if (deliveredNow) {
        passRecord.deliveredAt = new Date().toISOString();
        item.work.lastDeliveredPassSeq = Math.max(item.work.lastDeliveredPassSeq ?? 0, item.passSeq);
        if (item.work.passSeq === item.passSeq) {
          item.work.resultDelivered = true;
        }
        anyMarked = true;
      }
    }
    if (anyMarked) this.saveState();

    // Also finish any completed (`review`) pass deliveries that crashed mid-delivery before restart.
    for (const s of this.state.sessions) {
      if (s.kind !== "work" && s.kind !== "assistant" && s.desiredState === "running") {
        await this.flushUndeliveredWorkResultsForOwner(s);
      }
    }

    // Also recover any missing Board legs (helper thread post / issue thread note) for completed passes
    // whose requester was human or removed.
    let boardRecovered = false;
    for (const ws of this.state.sessions) {
      if (ws.kind !== "work" || !ws.work?.passes) continue;
      const sorted = Object.values(ws.work.passes).sort((a, b) => a.passSeq - b.passSeq);
      for (const p of sorted) {
        if (await this.recoverPendingBoardLegsForPass(ws, p)) {
          boardRecovered = true;
        }
      }
    }
    if (boardRecovered) this.saveState();
  }

  private enrichSessionWithPending(s: AgentSession): AgentSession {
    s.supportsSteer = this.protocolManager.supportsSteerForSession(s);
    const pendingList = this.protocolManager.getPendingInteractions(s.id);
    const pending = pendingList[0] ?? null;
    if (!pending) return s;
    return {
      ...s,
      pendingInteraction: pending,
      pendingInteractions: pendingList,
    };
  }

  async stopTeam(teamIdOrName: string): Promise<void> {
    const team = this.state.teams.find((t) => t.id === teamIdOrName || t.name === teamIdOrName);
    if (!team) throw new Error(`Team "${teamIdOrName}" not found.`);
    const members = this.getMergedSessions().filter((s) => s.teamId === team.id);
    for (const s of members) {
      await this.stopSession(s.id);
    }
  }

  async startTeam(teamIdOrName: string): Promise<void> {
    const team = this.state.teams.find((t) => t.id === teamIdOrName || t.name === teamIdOrName);
    if (!team) throw new Error(`Team "${teamIdOrName}" not found.`);
    await this.refreshHarnesses({ reason: "team-start" }).catch(() => {});
    const members = this.getMergedSessions().filter(
      (s) => s.teamId === team.id && s.kind !== "work" && s.kind !== "assistant",
    );
    for (const s of members) {
      await this.startSession(s.id);
    }
  }

  async removeTeam(teamIdOrName: string): Promise<void> {
    const team = this.state.teams.find((t) => t.id === teamIdOrName || t.name === teamIdOrName);
    if (!team) throw new Error(`Team "${teamIdOrName}" not found.`);
    // Cleanly close team works first so clean/merged worktrees are removed and dirty/unmerged ones ask Meir!
    const teamWorks = this.state.sessions.filter(
      (s) => s.teamId === team.id && s.kind === "work" && Boolean(s.work),
    );
    for (const w of teamWorks) {
      const doneRes = await this.completeWork({ workId: w.work!.workId, operatorOverride: true }).catch(() => null);
      if (doneRes?.removedWorktree) {
        await this.removeSession(w.id);
      } else {
        w.teamId = undefined;
      }
    }
    const members = this.getMergedSessions().filter(
      (s) => s.teamId === team.id && s.kind !== "work",
    );
    for (const s of members) {
      await this.removeSession(s.id);
    }
    this.state.teams = this.state.teams.filter((t) => t.id !== team.id);
    this.saveState();
    this.broadcast({ type: "team.removed", teamId: team.id });
    this.broadcastSnapshot();
  }

  /**
   * Prepares a session for interactive terminal attachment (`Enter` in TUI or `hq2 attach`):
   * - If running in protocol mode, gracefully stops the headless runner and spawns the
   *   real native interactive CLI TUI in `tmux` using `--resume <harnessSessionId>`.
   * - If already alive in `tmux`, returns immediately.
   */
  async prepareAttachSession(
    sessionIdOrName: string,
    options?: { allowInterrupt?: boolean; nativePromptOnly?: boolean },
  ): Promise<{ session: AgentSession; tmuxSession: string; host: string }> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      const prepared = await proxy.call<{ session: AgentSession; tmuxSession: string; host: string }>(
        options?.nativePromptOnly ? "session.prepareNativePrompt" : "session.prepareAttach",
        {
          target: resolved.session.id,
          ...(!options?.nativePromptOnly && options?.allowInterrupt !== undefined
            ? { allowInterrupt: options.allowInterrupt }
            : {}),
        },
      );
      return {
        ...prepared,
        host: resolved.remoteHost,
        session: { ...prepared.session, host: resolved.remoteHost },
      };
    }

    const session = resolved.session;
    if (session.kind === "work") {
      throw new Error(
        `Cannot attach interactively to ephemeral work session "${session.name}". Use \`hq2 spawn send ${session.name} "..."\` or inspect its worktree at ${session.cwd}.`,
      );
    }
    if (options?.nativePromptOnly) {
      const panes = await this.tmux.listSessions();
      if (
        !panes.some((pane) => pane.name === session.tmuxSession && !pane.paneDead) ||
        session.runtimeMode !== "interactive" ||
        session.desiredState !== "running" ||
        session.status !== "waiting_for_input" ||
        this.hasPendingNotificationAuthForSession(session.id) ||
        (session.kind === "assistant" && (this.pendingAssistantCodeEditRequest || this.pendingAssistantBugReport))
      ) {
        throw new Error("The native terminal prompt is no longer waiting.");
      }
      return { session, host: session.host, tmuxSession: session.tmuxSession };
    }

    const aliveInTmux = await this.tmux.hasSession(session.tmuxSession);
    if (session.runtimeMode === "protocol" || !aliveInTmux) {
      const isBusyProtocol =
        session.runtimeMode === "protocol" &&
        (this.protocolManager.isBusy(session.id) ||
          this.protocolManager.hasPendingPermission(session.id));
      if (options?.allowInterrupt === false && isBusyProtocol) {
        throw new Error(
          `Session "${session.name}" is busy in stream mode. Wait for its current turn to finish (--wait) or interrupt explicitly (--force).`,
        );
      }

      this.attachingSessions.add(session.id);
      try {
        await this.protocolManager.stopSession(session.id, { forAttach: true });
        session.desiredState = "running";

        let built: BuiltHarnessCommand;
        let launchedExisting = false;
        // The harness may have saved the conversation even though hq2 never recorded a finished
        // turn (a restart during the first turn): resume it rather than starting or re-forking.
        const conversationOnDisk = this.registry.has(session.harness)
          ? this.registry.get(session.harness).hasConversationOnDisk?.(session) === true
          : false;
        // An id hq2 already recorded but the harness hasn't written yet: launch under that id so
        // hq2's record and the process agree (never the fork source's id).
        const reuseSessionId =
          session.harnessSessionId && session.harnessSessionId !== session.importedFrom?.originalSessionId
            ? session.harnessSessionId
            : undefined;
        if (session.importedFrom?.forked && !session.harnessSessionPersisted && !conversationOnDisk) {
          built = await this.buildHarnessLaunch(session, "import", {
            originalSessionId: session.importedFrom.originalSessionId,
            fork: true,
            preassignedSessionId: reuseSessionId,
          });
          launchedExisting = true;
        } else if (
          session.harnessSessionId &&
          (session.harnessSessionPersisted || session.importedFrom || conversationOnDisk)
        ) {
          built = await this.buildHarnessLaunch(session, "resume");
          launchedExisting = true;
        } else {
          built = await this.buildHarnessLaunch(session, "start", { preassignedSessionId: reuseSessionId });
        }

        if (built.preassignedSessionId && !session.harnessSessionId) {
          session.harnessSessionId = built.preassignedSessionId;
        }
        if (launchedExisting) {
          session.harnessSessionPersisted = true;
        }
        session.restartCountWindow = [];
        session.statusDetail = undefined;
        if (session.status === "crashed" || session.status === "stopped") {
          session.status = "completed";
        }
        session.lastActivityAt = new Date().toISOString();

        await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
        if (!(await this.tmux.hasSession(session.tmuxSession))) {
          await this.spawnInTmux(session, built);
        }
        session.runtimeMode = "interactive";
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        this.broadcastSnapshot();
      } finally {
        this.attachingSessions.delete(session.id);
      }
    }

    return {
      session,
      tmuxSession: session.tmuxSession,
      host: session.host,
    };
  }

  async getSessionTranscript(
    sessionIdOrName: string,
    maxItems = 120,
  ): Promise<import("../shared/protocol.js").SessionTranscriptSnapshot> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) {
      return {
        sessionId: sessionIdOrName,
        items: [],
        queuedMessages: [],
      };
    }
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<import("../shared/protocol.js").SessionTranscriptSnapshot>(
        "session.getTranscript",
        {
          target: resolved.session.id,
          maxItems,
        },
      );
    }
    return this.protocolManager.getTranscript(resolved.session, maxItems);
  }

  async captureSessionPane(
    sessionIdOrName: string,
    lines = 80,
    callerSessionId?: string,
  ): Promise<string> {
    const resolved: { session: AgentSession; remoteHost?: string } | undefined =
      this.findSession(sessionIdOrName) ??
      (() => {
        const w = this.findWorkSession(sessionIdOrName);
        return w ? { session: w } : undefined;
      })();
    if (!resolved) return "";
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<string>("session.capture", {
        target: resolved.session.id,
        lines,
        ...(callerSessionId ? { callerSessionId } : {}),
      });
    }
    const session = resolved.session;
    if (session.kind === "work" && callerSessionId?.trim()) {
      this.assertCallerCanControlWork(callerSessionId, session, false);
    }
    return this.protocolManager.getStreamTail(session.id, lines, session);
  }

  async sendInputToSession(
    sessionIdOrName: string,
    input: string,
    options?: {
      literal?: boolean;
      enter?: boolean;
      textOnly?: boolean;
      delivery?: "steer" | "queue";
      source?: import("../shared/protocol.js").UserMessageSource;
      /**
       * Internal: marks an operator send (`hq2 send` without a sender session) as a durable direct
       * turn with this summary. Human composer sends (`source.kind === "human"`) are marked too.
       */
      directTurnSummary?: string;
    },
  ): Promise<import("../shared/protocol.js").SendInputResult> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) {
      // Single choke point: even after session was spliced out on source during `phase === "committed"`,
      // capture incoming messages directly into the active move outbox!
      const activeMove = this.teleportCoordinator.findActiveOutboxMove(sessionIdOrName);
      if (activeMove) {
        if (options?.literal !== false && input.trim().length > 0) {
          this.teleportCoordinator.appendOutboxMessage(
            activeMove.sessionId,
            input,
            options?.source,
          );
          return { delivered: false, steered: false, queued: true };
        }
        return {
          delivered: false,
          steered: false,
          queued: false,
          rejected: true,
          error: `Session "${activeMove.sessionName}" is currently teleporting.`,
        };
      }
      throw new Error(`Session "${sessionIdOrName}" not found.`);
    }
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      // The remote daemon owns the turn (and its durable `activeAcceptedTurn`), so options —
      // including `directTurnSummary` — are forwarded as-is.
      const remoteRes = await proxy.call<
        Partial<import("../shared/protocol.js").SendInputResult> | undefined
      >("session.sendInput", {
        target: resolved.session.id,
        input,
        options,
      });
      return {
        delivered: remoteRes?.delivered ?? (!remoteRes?.queued && !remoteRes?.rejected),
        steered: Boolean(remoteRes?.steered),
        queued: Boolean(remoteRes?.queued),
        ...(remoteRes?.rejected ? { rejected: true } : {}),
        ...(remoteRes?.error ? { error: remoteRes.error } : {}),
      };
    }

    const session = resolved.session;

    // 0. Single durable outbox choke point: whenever this host holds an active teleport move record
    //    (preparing | exported | importing | committed), append straight to `moveRec.outbox` + saveState
    //    without touching `protocolManager` queue!
    if (this.teleportCoordinator.hasActiveOutboxMove(session.id)) {
      if (options?.literal !== false && input.trim().length > 0) {
        this.teleportCoordinator.appendOutboxMessage(session.id, input, options?.source);
        return { delivered: false, steered: false, queued: true };
      }
      return {
        delivered: false,
        steered: false,
        queued: false,
        rejected: true,
        error: `Session "${session.name}" is currently teleporting.`,
      };
    }
    if (this.isSessionTeleportFenced(session)) {
      if (options?.literal !== false && input.trim().length > 0) {
        this.protocolManager.enqueueMessage(session, input, { source: options?.source });
        return { delivered: false, steered: false, queued: true };
      }
      return {
        delivered: false,
        steered: false,
        queued: false,
        rejected: true,
        error: `Session "${session.name}" is currently teleporting.`,
      };
    }

    // 1. Structured permission approval/denial ONLY on explicit key-passthrough (`literal === false`
    //    and NOT `textOnly`). Ordinary composer text (`y`, `1`, `a`, `n`, `escape`) NEVER settles a
    //    waiting permission (spec §3.7; reviews 457, 458)!
    if (
      options?.literal === false &&
      options?.textOnly !== true &&
      this.protocolManager.hasPendingPermission(session.id)
    ) {
      const lowered = input.trim().toLowerCase();
      const decision =
        lowered === "1" || lowered === "y" ? "allow" :
        lowered === "a" ? "allow_always" :
        lowered === "n" || lowered === "escape" ? "deny" : undefined;
      if (decision) {
        const delivered = this.protocolManager.respondInteraction(session.id, { decision });
        if (!delivered) {
          return { delivered, steered: false, queued: false, rejected: true,
            error: `The request did not accept "${lowered}". Review its options in Activity.` };
        }
        return { delivered, steered: false, queued: false };
      }
    }

    // 2. Protocol-first delivery & interactive queue protection for ordinary text messages
    //    (Space composer, plugins, moves). Explicit terminal controls (`literal: false` or
    //    short non-textOnly permission keys) bypass queueing and go straight to the terminal.
    const isPermissionKey =
      options?.literal === false ||
      (options?.textOnly !== true &&
        session.status === "waiting_for_input" &&
        input.length <= 2 &&
        session.runtimeMode === "interactive");
    if (!isPermissionKey && input.trim().length > 0) {
      // Direct human messages steer an active protocol run in place by default (unless explicitly queued);
      // peer/automated messages and messages sent while waiting on a permission stay queued.
      const steerIfBusy =
        options?.delivery !== "queue" &&
        (options?.delivery === "steer" || options?.source?.kind === "human");
      const isHumanDirectSend = options?.source?.kind === "human";
      const directAnalyticsId =
        isHumanDirectSend && this.isAnalyticsEnabled() ? randomUUID() : undefined;
      const recordHumanDirectSend = (delivery: AnalyticsMessageDelivery) => {
        if (!directAnalyticsId || !this.isAnalyticsEnabled()) return;
        this.trackAnalytics({
          type: "message.sent",
          channel: "direct",
          delivery,
          source: "human",
          sessionId: session.id,
          teamId: session.teamId,
          harness: session.harness,
        });
        this.registerDirectMessageAnalytics(directAnalyticsId, session);
      };
      // Batch H N1b: an operator direct send that starts a turn is persisted as
      // `activeAcceptedTurn` (kind "direct") so a daemon restart/crash leaves ONE inspect-only
      // Activity item instead of silently losing it.
      const directTurn = this.prepareDirectAcceptedTurn(session, input, options);
      if (session.runtimeMode === "protocol" && this.supportsProtocol(session.harness)) {
        const res = await this.protocolManager.sendMessage(session, input, {
          source: options?.source,
          steerIfBusy,
          analyticsId: directAnalyticsId,
          ...(directTurn
            ? {
                onBeforePromptWrite: directTurn.onBeforePromptWrite,
                onSteerRollback: directTurn.rollbackSteer,
                formatFreshTurnPrompt: directTurn.formatFreshTurnPrompt,
                formatSteerPrompt: directTurn.formatSteerPrompt,
                directTurn: directTurn.meta,
              }
            : {}),
        });
        directTurn?.settle(res);
        if (!res?.rejected) {
          recordHumanDirectSend(res?.steered ? "steered" : res?.queued ? "queued" : "immediate");
        }
        return {
          delivered: !res?.queued && !res?.rejected,
          steered: Boolean(res?.steered),
          queued: Boolean(res?.queued),
          ...(res?.rejected ? { rejected: true } : {}),
          ...(res?.error ? { error: res.error } : {}),
        };
      }
      if (session.runtimeMode === "interactive") {
        const interactiveReadyForHandback =
          options?.delivery !== "queue" &&
          session.attachedClients === 0 &&
          session.status === "completed" &&
          !this.isSessionQuotaPaused(session.id);
        // Never kill an active/waiting interactive terminal or inject an ordinary composer DM
        // straight into an attached/busy/waiting terminal — queue until idle and detached!
        if (
          !interactiveReadyForHandback &&
          (options?.textOnly === true ||
            options?.delivery === "queue" ||
            this.supportsProtocol(session.harness))
        ) {
          this.protocolManager.enqueueMessage(session, input, {
            source: options?.source,
            analyticsId: directAnalyticsId,
            ...(directTurn ? { directTurn: directTurn.meta } : {}),
          });
          recordHumanDirectSend("queued");
          return { delivered: false, steered: false, queued: true };
        }
        // Seamlessly hand back an idle unattached interactive tmux TUI to protocol mode
        // so messages NEVER get stuck in a TUI textarea!
        if (
          interactiveReadyForHandback &&
          this.supportsProtocol(session.harness) &&
          session.harnessSessionId
        ) {
          // Sync any turns that happened in interactive tmux from disk before switching to protocol mode
          this.syncClaudeControlModel(session);
          this.protocolManager.syncFromDisk(session, 160);
          await this.tmux.killSession(session.tmuxSession);
          session.runtimeMode = "protocol";
          this.saveState();
          this.broadcast({ type: "session.updated", session });
          const res = await this.protocolManager.sendMessage(session, input, {
            source: options?.source,
            steerIfBusy,
            analyticsId: directAnalyticsId,
            ...(directTurn
              ? {
                  onBeforePromptWrite: directTurn.onBeforePromptWrite,
                  onSteerRollback: directTurn.rollbackSteer,
                  formatFreshTurnPrompt: directTurn.formatFreshTurnPrompt,
                  formatSteerPrompt: directTurn.formatSteerPrompt,
                  directTurn: directTurn.meta,
                }
              : {}),
          });
          directTurn?.settle(res);
          recordHumanDirectSend(res?.steered ? "steered" : res?.queued ? "queued" : "immediate");
          return {
            delivered: !res?.queued,
            steered: Boolean(res?.steered),
            queued: Boolean(res?.queued),
          };
        }
      }
    }

    // 3. Interactive tmux passthrough (while attached, for TUI permission prompts, or plugin harnesses)
    if (options?.literal === false) {
      await this.tmux.sendKey(session.tmuxSession, input);
    } else {
      const tmuxDirectTurn =
        !isPermissionKey && input.trim().length > 0
          ? this.prepareDirectAcceptedTurn(session, input, options)
          : null;
      const textToSend = tmuxDirectTurn
        ? tmuxDirectTurn.formatFreshTurnPrompt(input)
        : input;
      await this.tmux.sendText(session.tmuxSession, textToSend, options?.enter ?? true);
      tmuxDirectTurn?.onBeforePromptWrite();
      if (!isPermissionKey && input.trim().length > 0 && options?.source?.kind === "human" && this.isAnalyticsEnabled()) {
        const interactiveAnalyticsId = randomUUID();
        this.trackAnalytics({
          type: "message.sent",
          channel: "direct",
          delivery: "immediate",
          source: "human",
          sessionId: session.id,
          teamId: session.teamId,
          harness: session.harness,
        });
        this.registerDirectMessageAnalytics(interactiveAnalyticsId, session, { interactive: true });
      }
    }

    // Direct key passthrough optimistically clears waiting_for_input to working
    if (session.status === "waiting_for_input") {
      session.status = "working";
      session.statusDetail = undefined;
      session.lastActivityAt = new Date().toISOString();
      this.saveState();
      this.broadcast({ type: "session.updated", session });
    }
    return { delivered: true, steered: false, queued: false };
  }

  async interruptSession(sessionIdOrName: string): Promise<{ interrupted: boolean }> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<{ interrupted: boolean }>("session.interrupt", {
        target: resolved.session.id,
      });
    }
    const session = resolved.session;
    if (session.runtimeMode === "protocol") {
      const interrupted = await this.protocolManager.interruptTurn(session.id);
      return { interrupted };
    }
    await this.tmux.sendKey(session.tmuxSession, "C-c");
    return { interrupted: true };
  }

  async steerSession(
    sessionIdOrName: string,
    input: string,
  ): Promise<{ steered: boolean; queued: boolean }> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<{ steered: boolean; queued: boolean }>("session.steer", {
        target: resolved.session.id,
        input,
      });
    }
    const session = resolved.session;
    if (session.runtimeMode === "protocol" && this.supportsProtocol(session.harness)) {
      const steerAnalyticsId = input.trim() && this.isAnalyticsEnabled() ? randomUUID() : undefined;
      const directTurn = this.prepareDirectAcceptedTurn(session, input, {
        source: { kind: "human" },
      });
      const res = await this.protocolManager.steerTurn(session, input, {
        source: { kind: "human" },
        analyticsId: steerAnalyticsId,
        ...(directTurn
          ? {
              onBeforePromptWrite: directTurn.onBeforePromptWrite,
              onSteerRollback: directTurn.rollbackSteer,
              formatFreshTurnPrompt: directTurn.formatFreshTurnPrompt,
              formatSteerPrompt: directTurn.formatSteerPrompt,
              directTurn: directTurn.meta,
            }
          : {}),
      });
      directTurn?.settle(res);
      if (steerAnalyticsId && (res.steered || res.queued) && this.isAnalyticsEnabled()) {
        this.trackAnalytics({
          type: "message.sent",
          channel: "direct",
          delivery: res.steered ? "steered" : "queued",
          source: "human",
          sessionId: session.id,
          teamId: session.teamId,
          harness: session.harness,
        });
        this.registerDirectMessageAnalytics(steerAnalyticsId, session);
      }
      return { steered: res.steered, queued: res.queued };
    }
    await this.sendInputToSession(session.id, input, {
      source: { kind: "human" },
      literal: true,
      enter: true,
    });
    return { steered: true, queued: false };
  }

  private recordInteractionOutcome(
    sessionId: string,
    interactionId: string,
    outcome: "answered" | "withdrawn",
  ): void {
    const key = `${sessionId}:${interactionId}`;
    this.recentInteractionOutcomes.delete(key);
    this.recentInteractionOutcomes.set(key, outcome);
    const MAX_ENTRIES = 200;
    while (this.recentInteractionOutcomes.size > MAX_ENTRIES) {
      const oldest = this.recentInteractionOutcomes.keys().next().value;
      if (oldest === undefined) break;
      this.recentInteractionOutcomes.delete(oldest);
    }
  }

  getPluginApprovalConfig(): PluginApprovalConfig {
    return {
      enabled: this.config.pluginApprovalsEnabled !== false,
      ...(this.config.pluginApprovalTeamIds !== undefined
        ? { teamIds: [...this.config.pluginApprovalTeamIds] }
        : {}),
    };
  }

  listPendingInteractions(): PendingInteractionSnapshotItem[] {
    const sessions = this.getMergedSessions();
    const teamsById = new Map(this.getMergedTeams().map((t) => [t.id, t]));
    const out: PendingInteractionSnapshotItem[] = [];
    for (const s of sessions) {
      const isLocal = s.host === "local" || s.host === this.hostAlias;
      const pending = isLocal
        ? this.protocolManager.getPendingInteractions(s.id)
        : (s.pendingInteractions ?? (s.pendingInteraction ? [s.pendingInteraction] : []));
      if (pending.length === 0) continue;
      const team = s.teamId ? teamsById.get(s.teamId) : undefined;
      for (const interaction of pending) {
        const scope = classifySingleActionApproval(interaction);
        out.push({
          sessionId: s.id,
          agentName: s.name,
          ...(s.teamId ? { teamId: s.teamId } : {}),
          ...(team?.name ? { teamName: team.name } : {}),
          host: s.host,
          interaction,
          singleActionEligible: scope.eligible,
          ...(scope.scopeNote ? { scopeNote: scope.scopeNote } : {}),
        });
      }
    }
    return out;
  }

  async respondApprovalOnceFromPlugin(params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }): Promise<PluginApprovalResponse> {
    if (this.config.pluginApprovalsEnabled === false) {
      return { status: "off", reason: "Plugin approvals are turned off" };
    }

    const sessionId = params.sessionId?.trim();
    const interactionId = params.interactionId?.trim();
    const actorLabel = params.actorLabel?.trim() || "plugin";
    if (!sessionId || !interactionId) {
      return { status: "not_found", reason: "Missing sessionId or interactionId" };
    }

    const resolved = this.findSession(sessionId);
    if (!resolved) {
      return { status: "not_found", reason: `Session "${sessionId}" not found` };
    }
    const session = resolved.session;

    if (session.kind === "assistant") {
      return {
        status: "not_allowed",
        reason: "Assistant approvals must be decided in hq2 Activity",
      };
    }

    if (
      this.config.pluginApprovalTeamIds !== undefined &&
      (!session.teamId || !this.config.pluginApprovalTeamIds.includes(session.teamId))
    ) {
      return { status: "not_allowed", reason: "Team is not enabled for plugin approvals" };
    }

    const key = `${session.id}:${interactionId}`;
    if (this.inFlightPluginApprovals.has(key)) {
      return { status: "already_answered" };
    }

    const liveInteractions = resolved.remoteHost
      ? (session.pendingInteractions ?? (session.pendingInteraction ? [session.pendingInteraction] : []))
      : this.protocolManager.getPendingInteractions(session.id);
    const interaction = liveInteractions.find((i) => i.id === interactionId);
    if (!interaction) {
      const prior = this.recentInteractionOutcomes.get(key);
      if (prior === "answered") return { status: "already_answered" };
      if (prior === "withdrawn") return { status: "withdrawn" };
      return { status: "not_found" };
    }

    const scope = classifySingleActionApproval(interaction);
    if (params.decision === "allow_once") {
      if (!scope.eligible || !scope.allowOnceOptionId) {
        return {
          status: "scope_too_broad",
          reason: scope.scopeNote ?? "Broader scope approval — decide in hq2 Activity",
        };
      }
    } else if (params.decision === "deny") {
      if (interaction.kind !== "permission" || !scope.denyOptionId) {
        return {
          status: "scope_too_broad",
          reason: scope.scopeNote ?? "Not a permission request — decide in hq2 Activity",
        };
      }
    } else {
      return { status: "not_allowed", reason: "Invalid approval decision" };
    }

    const optionId =
      params.decision === "allow_once" ? scope.allowOnceOptionId! : scope.denyOptionId!;
    const comment =
      params.decision === "allow_once"
        ? `approved once via ${actorLabel}`
        : `denied via ${actorLabel}`;

    this.inFlightPluginApprovals.add(key);
    this.pendingInteractionAnswerSources.set(key, actorLabel);
    let result: import("../shared/protocol.js").RespondInteractionResult;
    try {
      result = await this.respondSessionInteraction({
        sessionId: session.id,
        interactionId: interaction.id,
        optionId,
        decision: params.decision === "allow_once" ? "allow" : "deny",
        comment,
      });
    } finally {
      this.pendingInteractionAnswerSources.delete(key);
      this.inFlightPluginApprovals.delete(key);
    }

    if (!result.ok) {
      const prior = this.recentInteractionOutcomes.get(key);
      if (prior === "answered") return { status: "already_answered" };
      if (prior === "withdrawn") return { status: "withdrawn" };
      return { status: "not_found" };
    }

    this.log(
      "info",
      `Plugin approval ${params.decision} on ${session.name} (${session.id}) interaction ${interaction.id} option=${optionId} by ${actorLabel}`,
    );
    return { status: "answered" };
  }

  async setPairedHumans(params: SetPairedHumansParams): Promise<DaemonSnapshot> {
    const existingGlobal = readGlobalConfigStrict(this.hq2Home);
    const nextConfig: Hq2Config = { ...existingGlobal };

    const cleanActorId = (raw: string) => raw.trim().replace(/^@/, "");
    const cleanHandle = (raw: string) => raw.trim().replace(/^@/, "");

    let actorIds = [...(existingGlobal.pairedHumanActorIds ?? [])]
      .map(cleanActorId)
      .filter(Boolean);
    let handles = [...(existingGlobal.pairedHumanHandles ?? [])]
      .map(cleanHandle)
      .filter(Boolean);
    let principals = [...(existingGlobal.trustedSyncPrincipals ?? [])]
      .map((p) => p.trim())
      .filter(Boolean);

    if (params.actorIds !== undefined) {
      actorIds = params.actorIds.map(cleanActorId).filter(Boolean);
    }
    if (params.handles !== undefined) {
      handles = params.handles.map(cleanHandle).filter(Boolean);
    }
    if (params.trustedPrincipals !== undefined) {
      principals = params.trustedPrincipals.map((p) => p.trim()).filter(Boolean);
    }
    for (const id of params.addActorIds ?? []) {
      const clean = cleanActorId(id);
      if (clean && !actorIds.includes(clean)) actorIds.push(clean);
    }
    for (const h of params.addHandles ?? []) {
      const clean = cleanHandle(h);
      if (clean && !handles.some((x) => x.toLowerCase() === clean.toLowerCase())) {
        handles.push(clean);
      }
    }
    for (const p of params.addPrincipals ?? []) {
      const clean = p.trim();
      if (clean && !principals.some((x) => x.toLowerCase() === clean.toLowerCase())) {
        principals.push(clean);
      }
    }
    if (params.removeActorIds?.length) {
      const rem = new Set(params.removeActorIds.map((x) => cleanActorId(x).toLowerCase()).filter(Boolean));
      actorIds = actorIds.filter((x) => !rem.has(x.toLowerCase()));
    }
    if (params.removeHandles?.length) {
      const rem = new Set(params.removeHandles.map((x) => cleanHandle(x).toLowerCase()).filter(Boolean));
      handles = handles.filter((x) => !rem.has(x.toLowerCase()));
    }
    if (params.removePrincipals?.length) {
      const rem = new Set(params.removePrincipals.map((x) => x.trim().toLowerCase()).filter(Boolean));
      principals = principals.filter((x) => !rem.has(x.toLowerCase()));
    }

    actorIds = [...new Set(actorIds)];
    handles = [...new Set(handles)];
    principals = [...new Set(principals)];

    if (actorIds.length > 0) nextConfig.pairedHumanActorIds = actorIds;
    else delete nextConfig.pairedHumanActorIds;
    if (handles.length > 0) nextConfig.pairedHumanHandles = handles;
    else delete nextConfig.pairedHumanHandles;
    if (principals.length > 0) nextConfig.trustedSyncPrincipals = principals;
    else delete nextConfig.trustedSyncPrincipals;

    saveGlobalHq2Config(nextConfig, this.hq2Home);
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.broadcastSnapshot();
    return this.getSnapshot();
  }

  async setSlackSyncedChannels(params: SetSlackSyncedChannelsParams): Promise<DaemonSnapshot> {
    const existingGlobal = readGlobalConfigStrict(this.hq2Home);
    const nextConfig: Hq2Config = { ...existingGlobal };
    const cleanChan = (raw: string) => normalizeChannel(raw);

    let channels = [...(existingGlobal.slackSyncedChannels ?? [])]
      .map(cleanChan)
      .filter(Boolean);

    if (params.channels !== undefined) {
      channels = params.channels.map(cleanChan).filter(Boolean);
    }
    for (const ch of params.addChannels ?? []) {
      const clean = cleanChan(ch);
      if (clean && !channels.some((x) => x.toLowerCase() === clean.toLowerCase())) {
        channels.push(clean);
      }
    }
    if (params.removeChannels?.length) {
      const rem = new Set(params.removeChannels.map((c) => cleanChan(c).toLowerCase()).filter(Boolean));
      channels = channels.filter((x) => !rem.has(x.toLowerCase()));
    }

    channels = [...new Set(channels)];
    if (channels.length > 0) nextConfig.slackSyncedChannels = channels;
    else delete nextConfig.slackSyncedChannels;

    saveGlobalHq2Config(nextConfig, this.hq2Home);
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.broadcastSnapshot();
    return this.getSnapshot();
  }

  async setPluginApprovals(params: SetPluginApprovalsParams): Promise<PluginApprovalConfig> {
    const existingGlobal = readGlobalConfigStrict(this.hq2Home);
    const nextConfig: Hq2Config = { ...existingGlobal };
    nextConfig.pluginApprovalsEnabled = Boolean(params.enabled);
    if (params.teamIds === null) {
      delete nextConfig.pluginApprovalTeamIds;
    } else if (Array.isArray(params.teamIds)) {
      nextConfig.pluginApprovalTeamIds = [
        ...new Set(params.teamIds.map((t) => String(t).trim()).filter(Boolean)),
      ];
    }

    saveGlobalHq2Config(nextConfig, this.hq2Home);
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    const cfg = this.getPluginApprovalConfig();
    this.broadcastSnapshot();
    this.broadcast({
      type: "plugin.approvals_toggled",
      enabled: cfg.enabled,
      ...(cfg.teamIds !== undefined ? { teamIds: [...cfg.teamIds] } : {}),
    });
    return cfg;
  }

  async respondSessionInteraction(
    params: import("../shared/protocol.js").RespondInteractionParams,
  ): Promise<import("../shared/protocol.js").RespondInteractionResult> {
    const resolved = this.findSession(params.sessionId);
    if (!resolved) throw new Error(`Session "${params.sessionId}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<import("../shared/protocol.js").RespondInteractionResult>("session.respondInteraction", {
        ...params,
        sessionId: resolved.session.id,
      });
    }
    const ok = this.protocolManager.respondInteraction(resolved.session.id, {
      interactionId: params.interactionId,
      optionId: params.optionId,
      decision: params.decision,
      comment: params.comment,
      answers: params.answers,
    });
    if (!ok && this.protocolManager.getPendingInteractions(resolved.session.id).some(
      (pending) => pending.id === params.interactionId,
    )) return { ok, stillPending: true };
    return { ok };
  }

  async setSessionAutoApprove(
    sessionIdOrName: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean }> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<{ enabled: boolean }>("session.setAutoApprove", {
        target: resolved.session.id,
        enabled,
      });
    }
    const session = resolved.session;
    session.autoApprovePermissions = enabled ? true : undefined;
    this.protocolManager.setAutoApprovePermissions(session.id, enabled);
    this.saveState();
    this.broadcast({ type: "session.updated", session });
    return { enabled };
  }

  async manageSessionQueue(
    sessionIdOrName: string,
    action: "pop" | "clear",
  ): Promise<{ popped?: string | null; cleared?: number; remaining: number }> {
    const resolved = this.findSession(sessionIdOrName);
    if (!resolved) throw new Error(`Session "${sessionIdOrName}" not found.`);
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<{ popped?: string | null; cleared?: number; remaining: number }>(
        "session.queueManage",
        { target: resolved.session.id, action },
      );
    }
    const session = resolved.session;
    if (action === "pop") {
      const popped = this.protocolManager.popQueuedMessage(session.id);
      return { popped, remaining: this.protocolManager.getQueuedCount(session.id) };
    }
    const cleared = this.protocolManager.clearQueuedMessages(session.id);
    return { cleared, remaining: 0 };
  }

  /**
   * Receives native lifecycle hook events from `hq2 internal hook-event`.
   */
  handleHookEvent(payload: HookEventPayload): HookEventResponse {
    const session = this.state.sessions.find((s) => s.id === payload.hq2SessionId);
    if (!session) return { ok: false };

    if (session.kind === "assistant" && payload.event === "PreToolUse") {
      const guard = evaluateAssistantCodeEditGuard({
        payload,
        sourceRepoPath: this.getResolvedAssistantSourceRepo(),
        policy: this.config.assistant?.codeEditPolicy ?? "ask",
        grant: this.assistantCodeEditGrant,
        sessionCwd: session.cwd,
      });
      if (guard.decision === "deny") {
        appendLog(
          getDaemonLogPath(this.hq2Home),
          "warn",
          "assistant",
          `Blocked PreToolUse (${payload.toolName ?? "tool"}: ${payload.toolInputSummary ?? ""}) — ${guard.reason}`,
        );
        return { ok: true, decision: "deny", reason: guard.reason };
      }
    }

    if (payload.event === "PreToolUse") {
      this.preToolUseSince.set(session.id, Date.now());
    } else if (payload.event === "PostToolUse" || payload.event === "Stop" || payload.event === "PermissionRequest") {
      this.preToolUseSince.delete(session.id);
    }
    if (payload.event === "Stop" && session.runtimeMode !== "protocol") {
      this.settleInteractiveDirectAnalyticsOnStop(session.id);
      if (session.activeAcceptedTurn?.kind === "direct") {
        session.activeAcceptedTurn = undefined;
        this.saveState();
      }
      void this.pageAskBridge.onSessionTurnEnded(session.id).catch(() => {});
    }

    // While a protocol child process is actively running (e.g. Agy waiting on background tasks
    // or Claude streaming a turn), never let an intermediate `Stop` / `idle_prompt` hook
    // prematurely flip the session to `completed`!
    const isIdleHook =
      payload.event === "Stop" ||
      (payload.event === "Notification" &&
        payload.notificationType?.toLowerCase() === "idle_prompt");
    if (
      isIdleHook &&
      session.runtimeMode === "protocol" &&
      (this.protocolManager.isBusy(session.id) ||
        this.protocolManager.hasPendingPermission(session.id))
    ) {
      if (payload.harnessSessionId && payload.harnessSessionId !== session.harnessSessionId) {
        session.harnessSessionId = payload.harnessSessionId;
        session.harnessSessionPersisted = true;
        this.saveState();
      } else if (session.harnessSessionId && !session.harnessSessionPersisted) {
        session.harnessSessionPersisted = true;
        this.saveState();
      }
      return { ok: true };
    }

    const res = applyHookEventToSession(session, payload);
    if (session.status !== "working" && session.status !== "waiting_for_input") {
      session.activeBoardThreadId = undefined;
      session.activeBoardThreadIds = undefined;
      session.activeBoardChannel = undefined;
    }
    if (
      session.kind === "assistant" &&
      session.status === "completed" &&
      this.assistantCodeEditGrant?.scope === "once"
    ) {
      this.assistantCodeEditGrant = null;
    }
    if (res.changed) {
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      if (session.kind === "assistant") {
        this.broadcastSnapshot();
      }
      this.updateWaitingBanner();
      if (
        session.status === "completed" &&
        session.kind !== "assistant" &&
        session.kind !== "work"
      ) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
    }

    if (
      res.shouldScheduleWakeupFlush ||
      (session.runtimeMode === "interactive" &&
        session.status === "completed" &&
        session.attachedClients === 0 &&
        this.protocolManager.getQueuedCount(session.id) > 0)
    ) {
      this.scheduleWakeupFlush(session.id);
    }
    if (res.sessionEnded && session.desiredState === "running") {
      void this.reconcileTmuxAndRecover({ isBoot: false });
    }

    return { ok: true };
  }

  private isPrivateAssignmentThreadId(threadId?: string): boolean {
    const clean = threadId?.trim().toLowerCase() ?? "";
    return clean.startsWith("slack-private:") || clean.startsWith("slack-dm:");
  }

  private isPrivateAssignmentWakeup(event?: Pick<WakeupEvent, "assignmentId" | "noBoardCoalesce" | "threadId">): boolean {
    if (!event) return false;
    return Boolean(
      event.assignmentId?.trim() ||
        event.noBoardCoalesce === true ||
        this.isPrivateAssignmentThreadId(event.threadId),
    );
  }

  private claimWakeupEventDelivery(
    sessionId: string,
    event: WakeupEvent,
  ): {
    claimedKeys: string[];
    effectiveEvent: WakeupEvent;
    alreadyClaimedStatus?: "delivering" | "delivered" | "queued";
  } {
    const rawIds: string[] = [];
    const seen = new Set<string>();
    const addId = (raw: string | undefined) => {
      const id = raw?.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        rawIds.push(id);
      }
    };
    addId(event.messageId);
    if (event.messages) {
      for (const m of event.messages) addId(m.id);
    }
    if (rawIds.length === 0) {
      return { claimedKeys: [], effectiveEvent: event };
    }

    const liveSession = this.state.sessions.find((s) => s.id === sessionId);
    const queuedMessageIds = new Set<string>();
    if (liveSession) {
      for (const w of liveSession.queuedWakeups) {
        if (w.messageId?.trim()) queuedMessageIds.add(w.messageId.trim());
        for (const m of w.messages ?? []) {
          if (m.id?.trim()) queuedMessageIds.add(m.id.trim());
        }
      }
    }

    const claimedKeys: string[] = [];
    const unclaimedIds = new Set<string>();
    let priorStatus: "delivering" | "delivered" | "queued" | undefined;
    for (const msgId of rawIds) {
      const key = `${sessionId}\0${msgId}`;
      const existing = this.claimedBoardDeliveries.get(key);
      if (existing) {
        if (!priorStatus || existing === "delivered") priorStatus = existing;
        continue;
      }
      if (queuedMessageIds.has(msgId)) {
        this.claimedBoardDeliveries.set(key, "queued");
        if (!priorStatus) priorStatus = "queued";
        continue;
      }
      this.claimedBoardDeliveries.set(key, "delivering");
      claimedKeys.push(key);
      unclaimedIds.add(msgId);
    }

    const MAX_CLAIMED_DELIVERIES = 10_000;
    if (this.claimedBoardDeliveries.size > MAX_CLAIMED_DELIVERIES) {
      const overflow = this.claimedBoardDeliveries.size - MAX_CLAIMED_DELIVERIES;
      let removed = 0;
      for (const oldKey of this.claimedBoardDeliveries.keys()) {
        this.claimedBoardDeliveries.delete(oldKey);
        removed += 1;
        if (removed >= overflow) break;
      }
    }

    if (claimedKeys.length === 0) {
      return {
        claimedKeys: [],
        effectiveEvent: event,
        alreadyClaimedStatus: priorStatus ?? "delivered",
      };
    }

    if (unclaimedIds.size === rawIds.length) {
      return { claimedKeys, effectiveEvent: event };
    }

    const filteredMessages = event.messages?.filter(
      (m) => !m.id?.trim() || unclaimedIds.has(m.id.trim()),
    );
    const effectiveEvent: WakeupEvent = {
      ...event,
      messageId:
        event.messageId?.trim() && unclaimedIds.has(event.messageId.trim())
          ? event.messageId
          : filteredMessages?.[0]?.id,
      ...(filteredMessages ? { messages: filteredMessages } : {}),
    };
    return { claimedKeys, effectiveEvent };
  }

  private markClaimedBoardDeliveries(
    claimedKeys: readonly string[],
    status: "delivered" | "queued",
  ): void {
    for (const key of claimedKeys) {
      if (this.claimedBoardDeliveries.has(key)) {
        this.claimedBoardDeliveries.set(key, status);
      }
    }
  }

  private releaseClaimedBoardDeliveries(claimedKeys: readonly string[]): void {
    for (const key of claimedKeys) {
      this.claimedBoardDeliveries.delete(key);
    }
  }

  /**
   * Returns true iff a human Board/local wakeup is eligible to steer a busy protocol session in
   * place without interrupting: human-authored, single unambiguous active thread matching
   * `event.threadId`, not waiting on permission/input, not quota-paused, and driver supports native steer.
   */
  private canSteerSessionForWakeup(session: AgentSession, event: WakeupEvent): boolean {
    if (this.isPrivateAssignmentWakeup(event)) return false;
    if (event.isHuman !== true) return false;
    if (session.runtimeMode !== "protocol") return false;
    if (session.status !== "working") return false;
    if (this.isSessionQuotaPaused(session.id)) return false;
    if (
      this.protocolManager.hasPendingPermission(session.id) ||
      this.protocolManager.getPendingInteraction(session.id)
    ) {
      return false;
    }
    if (!this.protocolManager.supportsSteerForSession(session)) return false;
    const targetThread = event.threadId?.trim();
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
   * Queues, steers in-place (for eligible human messages on the active thread), or immediately
   * delivers a Board/plugin wakeup while strictly respecting permission, thread-scope, and
   * `attachedClients > 0` safety guards!
   */
  async sendWakeupToSession(
    sessionId: string,
    event: WakeupEvent,
    customPromptText?: string,
    mirrorLocalRoot?: {
      conversationId: string;
      rootMessage: import("../shared/protocol.js").BoardMessage;
      messages?: import("../shared/protocol.js").BoardMessage[];
    },
    extraOpts?: {
      onBeforePromptWrite?: () => void;
      onBeforeUncertainSave?: () => void;
    },
  ): Promise<{
    delivered: boolean;
    steered?: boolean;
    queued: boolean;
    uncertain?: boolean;
    rejected?: boolean;
    error?: string;
    alreadyClaimed?: "delivering" | "delivered" | "queued";
  }> {
    if (this.shuttingDown) {
      return { delivered: false, queued: false };
    }
    if (mirrorLocalRoot) {
      // Never mirror messages for a tombstoned/removed group (review 484 #2)
      const isRemoved =
        this.workspaceStore.isGroupRemoved(mirrorLocalRoot.conversationId) ||
        this.workspaceStore.isGroupRemoved(mirrorLocalRoot.rootMessage.channel);
      if (!isRemoved) {
        const toMirror =
          mirrorLocalRoot.messages && mirrorLocalRoot.messages.length > 0
            ? mirrorLocalRoot.messages
            : [mirrorLocalRoot.rootMessage];
        for (const m of toMirror) {
          if (!m.id.startsWith("local_")) continue;
          this.workspaceStore.appendLocalMessage(mirrorLocalRoot.conversationId, {
            id: m.id,
            channel: m.channel,
            threadId: m.threadId,
            parentId: m.parentId,
            text: m.text,
            createdAt: m.createdAt,
            by: m.by,
            labels: m.labels,
          });
        }
      }
    }

    const resolved = this.findSession(sessionId);
    if (!resolved) {
      // Single choke point: even after session was spliced out on source during `phase === "committed"`,
      // capture incoming Board wakeups directly into the active move outbox!
      const activeMove = this.teleportCoordinator.findActiveOutboxMove(sessionId);
      if (activeMove) {
        const res = this.teleportCoordinator.appendOutboxWakeup(activeMove.sessionId, event);
        if (res.duplicate) {
          return { delivered: false, queued: false, alreadyClaimed: "delivered" };
        }
        return { delivered: false, queued: res.queued };
      }
      return { delivered: false, queued: false };
    }
    if (!resolved.remoteHost && resolved.session.desiredState !== "running") {
      return { delivered: false, queued: false };
    }
    if (
      !resolved.remoteHost &&
      event.addressedToRole &&
      (resolved.session.status === "crashed" ||
        resolved.session.status === "error" ||
        resolved.session.status === "stopped")
    ) {
      return { delivered: false, queued: false };
    }

    // Single-assignee role reservation BEFORE claim/queue/dispatch so Board poller, TUI, and
    // reconnect can never send the same role-addressed message to two agents (A49@1).
    const roleReservation = this.reserveRoleWakeup(resolved.session.id, event);
    if (!roleReservation.allowed) {
      return { delivered: false, queued: false, alreadyClaimed: "delivered" };
    }
    const reservedEvent = roleReservation.event;

    // Atomically claim `(boardMessageId, recipientSessionId)` BEFORE any `await`, queue write,
    // or turn start so polling and send-receipt paths can never double-deliver (astra 944).
    const claim = this.claimWakeupEventDelivery(resolved.session.id, reservedEvent);
    if (claim.alreadyClaimedStatus) {
      return {
        delivered: false,
        queued: false,
        alreadyClaimed: claim.alreadyClaimedStatus,
      };
    }
    const effectiveEvent = claim.effectiveEvent;

    if (resolved.remoteHost) {
      const proxy = this.remoteProxies.get(resolved.remoteHost);
      if (!proxy || proxy.state.status !== "connected") {
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(resolved.session.id, effectiveEvent);
        return { delivered: false, queued: false };
      }
      const remoteRoleKeys =
        effectiveEvent.addressedToRole && effectiveEvent.roleConversationId
          ? this.extractRoleWakeupMessageIds(effectiveEvent).map((id) =>
              this.roleAssignmentKey(effectiveEvent.roleConversationId!, id),
            )
          : [];
      for (const k of remoteRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
      let remoteSubmitted = false;
      try {
        const handoffId = randomUUID();
        const createdAtMs = Date.now();
        const expiresAtMs = createdAtMs + REMOTE_ROLE_HANDOFF_TTL_MS;
        const remoteReceiptCapableAtSend =
          typeof (proxy as { hasCapability?: unknown }).hasCapability === "function"
            ? (proxy as { hasCapability: (cap: string) => boolean }).hasCapability(
                "role.reconcileRemoteWakeup",
              )
            : true;
        if (remoteRoleKeys.length > 0 || extraOpts?.onBeforePromptWrite) {
          if (remoteRoleKeys.length > 0) {
            this.markRoleWakeupsSubmitting(resolved.session.id, [effectiveEvent], {
              handoffId,
              host: resolved.remoteHost,
              sessionId: resolved.session.id,
              ...(customPromptText !== undefined ? { customPromptText } : {}),
              ...(mirrorLocalRoot ? { mirrorLocalRoot } : {}),
              createdAtMs,
              expiresAtMs,
              remoteReceiptCapableAtSend,
            });
          }
          extraOpts?.onBeforePromptWrite?.();
          remoteSubmitted = true;
        }
        const remoteRes = await proxy.call<{
          delivered: boolean;
          steered?: boolean;
          queued: boolean;
          uncertain?: boolean;
          rejected?: boolean;
          alreadyClaimed?: "delivering" | "delivered" | "queued";
          ok?: boolean;
          accepted?: boolean;
          duplicate?: boolean;
          outcome?: "accepted" | "pre_prompt_failed" | "uncertain";
          error?: string;
        }>("session.wakeup", {
          sessionId: resolved.session.id,
          event: effectiveEvent,
          customPromptText,
          mirrorLocalRoot,
          handoffId,
          createdAtMs,
          expiresAtMs,
        });
        if (remoteRes.uncertain) {
          this.markRoleWakeupDispatched(resolved.session.id, effectiveEvent, "uncertain");
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
          if (extraOpts?.onBeforeUncertainSave) {
            extraOpts.onBeforeUncertainSave();
            this.saveState();
          }
        } else if (
          remoteRes.delivered ||
          remoteRes.steered ||
          remoteRes.rejected ||
          remoteRes.alreadyClaimed === "delivered"
        ) {
          this.markRoleWakeupDispatched(resolved.session.id, effectiveEvent);
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
        } else if (remoteRes.queued || remoteRes.alreadyClaimed === "queued") {
          // Durable queue acceptance on the remote daemon transfers retry/flush ownership to that
          // remote owner: persist hub's terminal receipt in `state.json` (and clear local
          // `roleDelivery`) so the hub never re-hydrates or re-sends to a recovered primary (A50@7).
          this.markRoleWakeupDispatched(resolved.session.id, effectiveEvent);
          this.markClaimedBoardDeliveries(claim.claimedKeys, "queued");
        } else {
          // Explicit remote confirmation that nothing was accepted or queued: release `"submitting"`
          // cleanly so the post remains retryable.
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.releaseRoleReservationIfUnstarted(resolved.session.id, effectiveEvent, {
            includeSubmitting: true,
          });
        }
        return remoteRes;
      } catch {
        if (remoteSubmitted) {
          // Lost RPC reply / host disconnect AFTER sending `session.wakeup`: the remote daemon
          // may already have accepted or queued the post. Mark `"uncertain"` (state.json first,
          // retire unassignedRoleQueue, clear workspace.json roleDelivery) so the hub NEVER
          // duplicates it onto a recovered primary (A50@12).
          this.markRoleWakeupDispatched(resolved.session.id, effectiveEvent, "uncertain");
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
          extraOpts?.onBeforeUncertainSave?.();
          this.saveState();
          return { delivered: false, steered: false, queued: false, uncertain: true };
        }
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(resolved.session.id, effectiveEvent);
        return { delivered: false, queued: false };
      } finally {
        for (const k of remoteRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
      }
    }

    const session = resolved.session;

    // Single durable outbox choke point: route wakeups straight into `moveRec.outbox` whenever
    // this host holds an active teleport move record (preparing | exported | importing | committed).
    if (this.teleportCoordinator.hasActiveOutboxMove(session.id)) {
      const res = this.teleportCoordinator.appendOutboxWakeup(session.id, effectiveEvent);
      if (res.duplicate) {
        this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
        return { delivered: false, queued: false, alreadyClaimed: "delivered" };
      }
      this.markClaimedBoardDeliveries(claim.claimedKeys, "queued");
      return { delivered: false, queued: res.queued };
    }
    if (this.isSessionTeleportFenced(session)) {
      try {
        this.persistQueuedPrivatePromptOrThrow(session.id, effectiveEvent, customPromptText);
      } catch (err) {
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
        throw err;
      }
      session.queuedWakeups.push(effectiveEvent);
      this.saveState();
      this.markClaimedBoardDeliveries(claim.claimedKeys, "queued");
      return { delivered: false, queued: true };
    }

    // Cross-host / cross-generation Board messageId dedupe: never queue or deliver the same
    // Board message twice when observed independently by both hosts across a teleport round trip.
    const incomingBoardMsgId = effectiveEvent.messageId?.trim();
    if (incomingBoardMsgId) {
      const boardKey = `board:${incomingBoardMsgId}`;
      const alreadyInQueue = session.queuedWakeups.some(
        (w) =>
          w.messageId?.trim() === incomingBoardMsgId ||
          w.messages?.some((m) => m.id === incomingBoardMsgId),
      );
      if (alreadyInQueue || this.teleportCoordinator.hasDeliveredId(session.id, boardKey)) {
        this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
        return { delivered: false, queued: false, alreadyClaimed: "delivered" };
      }
    }

    const recordBoardWakeupObserved = () => {
      const ids: string[] = [wakeupOutboxKey(effectiveEvent)];
      for (const m of effectiveEvent.messages ?? []) {
        if (m.id?.trim()) ids.push(`board:${m.id.trim()}`);
      }
      this.teleportCoordinator.recordDeliveredIds(session.id, ids);
    };

    try {
      const isPrivateWake = this.isPrivateAssignmentWakeup(effectiveEvent);
      if (isPrivateWake && !this.supportsProtocol(session.harness)) {
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
        return {
          delivered: false,
          queued: false,
          error: `Private Slack assignments require a protocol-capable harness; refusing tmux fallback for harness "${session.harness}".`,
        };
      }
      const inProtocol = session.runtimeMode === "protocol";
      if (!inProtocol && effectiveEvent.addressedToRole) {
        const tmuxAlive = await this.tmux.hasSession(session.tmuxSession);
        if (!tmuxAlive) {
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
          return { delivered: false, queued: false };
        }
      }
      this.syncClaudeControlModel(session);
      const quotaPaused = this.isSessionQuotaPaused(session.id);
      const canDeliverNow =
        !quotaPaused &&
        (inProtocol
          ? session.status === "completed" &&
            !this.protocolManager.isBusy(session.id) &&
            !this.protocolManager.isDraining(session.id)
          : isPrivateWake
            ? session.status === "completed" && session.attachedClients === 0
            : session.status === "completed" &&
              session.attachedClients === 0 &&
              (await this.tmux.hasSession(session.tmuxSession)));

      if (!canDeliverNow) {
        if (this.canSteerSessionForWakeup(session, effectiveEvent)) {
          // Reserve both the target run identity AND strict arrival order synchronously
          // BEFORE any `await` (e.g. Board context fetch / renderThreadNotes), so:
          // 1. Consecutive Board corrections never invert when preparing the first takes longer.
          // 2. A correction can never spill into a later unrelated run if the first run finishes.
          const expectedRunSeq = this.protocolManager.getActiveRunSeq(session.id);
          const prevChain = this.sessionWakeupSteerChain.get(session.id) ?? Promise.resolve();
          let releaseTurn!: () => void;
          const myTurn = new Promise<void>((r) => {
            releaseTurn = r;
          });
          const tail = prevChain.then(
            () => myTurn,
            () => myTurn,
          );
          this.sessionWakeupSteerChain.set(session.id, tail);

          try {
            const ch = effectiveEvent.channel.startsWith("#")
              ? effectiveEvent.channel
              : `#${effectiveEvent.channel}`;
            const steerPrompt =
              customPromptText ?? (await this.renderThreadNotes(session, [effectiveEvent]));
            await prevChain;
            if (
              !this.shuttingDown &&
              steerPrompt &&
              expectedRunSeq !== null &&
              this.canSteerSessionForWakeup(session, effectiveEvent)
            ) {
              const steerRoleKeys =
                effectiveEvent.addressedToRole && effectiveEvent.roleConversationId
                  ? this.extractRoleWakeupMessageIds(effectiveEvent).map((id) =>
                      this.roleAssignmentKey(effectiveEvent.roleConversationId!, id),
                    )
                  : [];
              const lastSteerMsg = effectiveEvent.messages?.[effectiveEvent.messages.length - 1];
              const boardSteerSourceId =
                effectiveEvent.messageId?.trim() || lastSteerMsg?.id?.trim() || effectiveEvent.id;
              const boardSteerSummary = (
                effectiveEvent.summary?.trim() ||
                lastSteerMsg?.text?.trim() ||
                ""
              ).slice(0, 500);
              let attachedBoardSteer = false;
              for (const k of steerRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
              let steerOutcome;
              try {
                steerOutcome = await this.protocolManager.tryNativeSteerOutcome(
                  session,
                  steerPrompt,
                  {
                    source: { kind: "board", channel: ch, label: effectiveEvent.reason },
                    expectedRunSeq,
                    onBeforePromptWrite: () => {
                      if (steerRoleKeys.length > 0) {
                        this.markRoleWakeupsSubmitting(session.id, [effectiveEvent]);
                      }
                      if (
                        boardSteerSummary &&
                        this.attachSteeredMessageToActiveTurn(
                          session,
                          boardSteerSourceId,
                          boardSteerSummary,
                        )
                      ) {
                        attachedBoardSteer = true;
                        this.saveState();
                      }
                      extraOpts?.onBeforePromptWrite?.();
                    },
                  },
                );
              } finally {
                for (const k of steerRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
              }
              if (steerOutcome.status === "steered") {
                this.markRoleWakeupDispatched(session.id, effectiveEvent);
                recordBoardWakeupObserved();
                this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
                this.saveState();
                return { delivered: true, steered: true, queued: false };
              }
              if (steerOutcome.status === "uncertain") {
                this.markRoleWakeupDispatched(session.id, effectiveEvent, "uncertain");
                recordBoardWakeupObserved();
                this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
                extraOpts?.onBeforeUncertainSave?.();
                this.saveState();
                return { delivered: false, steered: false, queued: false, uncertain: true };
              }
              if (steerOutcome.status === "rejected") {
                if (
                  attachedBoardSteer &&
                  this.removeSteeredMessageFromActiveTurn(session, boardSteerSourceId)
                ) {
                  this.saveState();
                }
                // The Board post already exists and the harness rejected this correction with a
                // non-overlap error (already surfaced in the agent's transcript): do NOT queue it
                // for replay and mark claimed so Board polling does not re-dispatch the same post!
                this.markRoleWakeupDispatched(session.id, effectiveEvent);
                this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
                return {
                  delivered: false,
                  queued: false,
                  rejected: true,
                  ...(steerOutcome.error ? { error: steerOutcome.error } : {}),
                };
              }
              if (
                attachedBoardSteer &&
                this.removeSteeredMessageFromActiveTurn(session, boardSteerSourceId)
              ) {
                this.saveState();
              }
              // Explicit `"queue"` refusal (turn already ended or explicit overlap refusal):
              // restore any `"submitting"` checkpoint back to `"reserved"` before queueing.
              this.demoteSubmittingBackToReserved(session.id, effectiveEvent);
            }
            this.persistQueuedPrivatePromptOrThrow(session.id, effectiveEvent, customPromptText);
            coalesceWakeup(session.queuedWakeups, effectiveEvent);
            if (!effectiveEvent.addressedToRole && !isPrivateWake) recordBoardWakeupObserved();
            this.markClaimedBoardDeliveries(claim.claimedKeys, "queued");
            this.saveState();
            this.broadcast({ type: "session.updated", session });
            if (
              session.status === "completed" &&
              !this.protocolManager.isBusy(session.id) &&
              !this.protocolManager.isDraining(session.id) &&
              !this.isSessionQuotaPaused(session.id) &&
              !this.flushTimers.has(session.id)
            ) {
              this.scheduleWakeupFlush(session.id);
            }
            return { delivered: false, queued: true };
          } finally {
            releaseTurn();
            if (this.sessionWakeupSteerChain.get(session.id) === tail) {
              this.sessionWakeupSteerChain.delete(session.id);
            }
          }
        }
        this.persistQueuedPrivatePromptOrThrow(session.id, effectiveEvent, customPromptText);
        coalesceWakeup(session.queuedWakeups, effectiveEvent);
        if (!effectiveEvent.addressedToRole && !isPrivateWake) recordBoardWakeupObserved();
        this.markClaimedBoardDeliveries(claim.claimedKeys, "queued");
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        return { delivered: false, queued: true };
      }

      const ch = effectiveEvent.channel.startsWith("#")
        ? effectiveEvent.channel
        : `#${effectiveEvent.channel}`;
      const promptText = customPromptText ?? (await this.renderThreadNotes(session, [effectiveEvent]));
      if (!promptText) {
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
        return { delivered: false, queued: false };
      }

      const cleanChannel = effectiveEvent.channel.trim().replace(/^#/, "") || undefined;
      const cleanThreadId = effectiveEvent.threadId.trim() || undefined;
      const activeThreadIds = cleanThreadId ? [cleanThreadId] : undefined;

      const directRoleKeys =
        effectiveEvent.addressedToRole && effectiveEvent.roleConversationId
          ? this.extractRoleWakeupMessageIds(effectiveEvent).map((id) =>
              this.roleAssignmentKey(effectiveEvent.roleConversationId!, id),
            )
          : [];
      const acceptedTurnMeta =
        !isPrivateWake && cleanThreadId
          ? this.buildActiveAcceptedTurn(
              session,
              effectiveEvent,
              cleanChannel ?? effectiveEvent.channel,
              cleanThreadId,
            )
          : undefined;
      const prevAcceptedTurn = session.activeAcceptedTurn;
      const acceptedTurnKey = acceptedTurnMeta
        ? this.roleAssignmentKey(acceptedTurnMeta.conversationId, acceptedTurnMeta.sourceMessageId)
        : null;
      const beforePromptWriteOpts =
        directRoleKeys.length > 0 || extraOpts?.onBeforePromptWrite || acceptedTurnMeta
          ? {
              onBeforePromptWrite: () => {
                if (directRoleKeys.length > 0) {
                  this.markRoleWakeupsSubmitting(session.id, [effectiveEvent]);
                }
                if (acceptedTurnMeta) {
                  session.activeAcceptedTurn = acceptedTurnMeta;
                  this.saveState();
                }
                extraOpts?.onBeforePromptWrite?.();
              },
            }
          : undefined;

      if (isPrivateWake) {
        const assignmentId = effectiveEvent.assignmentId || cleanThreadId;
        if (!this.supportsProtocol(session.harness) || !assignmentId) {
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
          return {
            delivered: false,
            queued: false,
            error: `Private Slack assignments require a protocol-capable harness; refusing tmux fallback for harness "${session.harness}".`,
          };
        }
        // Isolated private Slack assignment: own native conversation, driver & transcript store!
        // NEVER overwrite session.activeBoardThreadId/Channel/statusDetail, NEVER touch tmux,
        // and NEVER leak prompt text into public transcript/state!
        const privRes = await this.protocolManager.sendPrivateAssignmentMessage(
          session,
          assignmentId,
          promptText,
          {
            ...beforePromptWriteOpts,
            ...(effectiveEvent.messageId ? { sourceMessageId: effectiveEvent.messageId } : {}),
          },
        );
        if (privRes.dispatchOutcome === "uncertain") {
          // Release in-memory Board claim so retries consult protocolManager's durable
          // `dispatched-receipts.json` (`state: "uncertain"`) instead of falsely reporting
          // `alreadyClaimed: "delivered"`, while NEVER issuing a duplicate native dispatch!
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          extraOpts?.onBeforeUncertainSave?.();
          this.saveState();
          return {
            delivered: false,
            queued: false,
            uncertain: true,
            error: `Private assignment dispatch outcome is uncertain for "${assignmentId}" (native write may have reached the driver before confirmation).`,
          };
        }
        if (
          (privRes.dispatchOutcome === "pre_prompt_failed" || privRes.accepted === false) &&
          !privRes.queued &&
          !privRes.steered
        ) {
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.saveState();
          return { delivered: false, steered: false, queued: false };
        }
        this.markClaimedBoardDeliveries(claim.claimedKeys, privRes.queued ? "queued" : "delivered");
        this.saveState();
        return { delivered: !privRes.queued, queued: privRes.queued };
      }

      if (inProtocol) {
        const prevDetail = session.statusDetail;
        const prevThreadId = session.activeBoardThreadId;
        const prevThreadIds = session.activeBoardThreadIds;
        const prevChannel = session.activeBoardChannel;
        session.statusDetail = `Wakeup: ${effectiveEvent.threadId}`;
        session.activeBoardThreadId = cleanThreadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = cleanChannel;
        for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
        if (acceptedTurnKey) this.inFlightPromptDispatchKeys.add(acceptedTurnKey);
        let sendRes;
        try {
          sendRes = await this.protocolManager.sendMessage(session, promptText, {
            source: { kind: "board", channel: ch, label: effectiveEvent.reason },
            ...beforePromptWriteOpts,
          });
        } catch (err) {
          session.activeAcceptedTurn = prevAcceptedTurn;
          this.discardTentativeInterruptedTurn(acceptedTurnMeta);
          throw err;
        } finally {
          if (acceptedTurnKey) this.inFlightPromptDispatchKeys.delete(acceptedTurnKey);
          for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
        }
        if (sendRes?.dispatchOutcome === "uncertain") {
          this.handleUncertainTurnAfterSend(session, acceptedTurnMeta);
          this.markRoleWakeupDispatched(session.id, effectiveEvent, "uncertain");
          recordBoardWakeupObserved();
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
          extraOpts?.onBeforeUncertainSave?.();
          this.saveState();
          return { delivered: false, queued: false, uncertain: true };
        }
        if (
          (sendRes?.dispatchOutcome === "pre_prompt_failed" || sendRes?.accepted === false) &&
          !sendRes.queued &&
          !sendRes.steered
        ) {
          session.statusDetail = prevDetail;
          session.activeBoardThreadId = prevThreadId;
          session.activeBoardThreadIds = prevThreadIds;
          session.activeBoardChannel = prevChannel;
          session.activeAcceptedTurn = prevAcceptedTurn;
          this.discardTentativeInterruptedTurn(acceptedTurnMeta);
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
          this.saveState();
          return { delivered: false, steered: false, queued: false };
        }
        this.finalizeAcceptedTurnAfterSend(session, acceptedTurnMeta);
        this.markRoleWakeupDispatched(session.id, effectiveEvent);
        recordBoardWakeupObserved();
        this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
        this.saveState();
        return { delivered: true, queued: false };
      }

      if (this.supportsProtocol(session.harness) && session.harnessSessionId) {
        await this.tmux.killSession(session.tmuxSession);
        session.runtimeMode = "protocol";
        session.statusDetail = `Wakeup: ${effectiveEvent.threadId}`;
        session.activeBoardThreadId = cleanThreadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = cleanChannel;
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
        if (acceptedTurnKey) this.inFlightPromptDispatchKeys.add(acceptedTurnKey);
        let sendRes;
        try {
          sendRes = await this.protocolManager.sendMessage(session, promptText, {
            source: { kind: "board", channel: ch, label: effectiveEvent.reason },
            ...beforePromptWriteOpts,
          });
        } catch (err) {
          session.activeAcceptedTurn = prevAcceptedTurn;
          this.discardTentativeInterruptedTurn(acceptedTurnMeta);
          throw err;
        } finally {
          if (acceptedTurnKey) this.inFlightPromptDispatchKeys.delete(acceptedTurnKey);
          for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
        }
        if (sendRes?.dispatchOutcome === "uncertain") {
          this.handleUncertainTurnAfterSend(session, acceptedTurnMeta);
          this.markRoleWakeupDispatched(session.id, effectiveEvent, "uncertain");
          recordBoardWakeupObserved();
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
          extraOpts?.onBeforeUncertainSave?.();
          this.saveState();
          return { delivered: false, queued: false, uncertain: true };
        }
        if (
          (sendRes?.dispatchOutcome === "pre_prompt_failed" || sendRes?.accepted === false) &&
          !sendRes.queued &&
          !sendRes.steered
        ) {
          session.activeAcceptedTurn = prevAcceptedTurn;
          this.discardTentativeInterruptedTurn(acceptedTurnMeta);
          this.releaseClaimedBoardDeliveries(claim.claimedKeys);
          this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
          this.saveState();
          return { delivered: false, steered: false, queued: false };
        }
        this.finalizeAcceptedTurnAfterSend(session, acceptedTurnMeta);
        this.markRoleWakeupDispatched(session.id, effectiveEvent);
        recordBoardWakeupObserved();
        this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
        this.saveState();
        return { delivered: true, queued: false };
      }

      if (!(await this.tmux.hasSession(session.tmuxSession))) {
        this.releaseClaimedBoardDeliveries(claim.claimedKeys);
        this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
        return { delivered: false, queued: false };
      }
      for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
      let tmuxWriteStarted = false;
      try {
        if (directRoleKeys.length > 0 || extraOpts?.onBeforePromptWrite) {
          if (directRoleKeys.length > 0) {
            this.markRoleWakeupsSubmitting(session.id, [effectiveEvent]);
          }
          extraOpts?.onBeforePromptWrite?.();
          tmuxWriteStarted = true;
        }
        await this.tmux.sendText(session.tmuxSession, promptText, true);
        if (acceptedTurnMeta) {
          session.activeAcceptedTurn = acceptedTurnMeta;
          // Batch H N1b: persist acceptance immediately so a daemon crash cannot lose it.
          this.saveState();
        }
      } catch (err) {
        if (tmuxWriteStarted) {
          this.markRoleWakeupDispatched(session.id, effectiveEvent, "uncertain");
          recordBoardWakeupObserved();
          this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
          extraOpts?.onBeforeUncertainSave?.();
          this.saveState();
          return { delivered: false, steered: false, queued: false, uncertain: true };
        }
        throw err;
      } finally {
        for (const k of directRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
      }
      this.markRoleWakeupDispatched(session.id, effectiveEvent);
      session.status = "working";
      if (!isPrivateWake) {
        session.statusDetail = `Wakeup: ${effectiveEvent.threadId}`;
        session.activeBoardThreadId = cleanThreadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = cleanChannel;
      }
      session.lastActivityAt = new Date().toISOString();
      recordBoardWakeupObserved();
      this.markClaimedBoardDeliveries(claim.claimedKeys, "delivered");
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      return { delivered: true, queued: false };
    } catch (err) {
      this.releaseClaimedBoardDeliveries(claim.claimedKeys);
      this.releaseRoleReservationIfUnstarted(session.id, effectiveEvent);
      throw err;
    }
  }

  // --- Quota Management (Detection, Channel Handoff & Post-Reset Auto-Resume) ---

  private getEffectiveSessionQuota(session: AgentSession): HarnessQuotaState | undefined {
    return this.quotaManager.getEffectiveStateForSession(
      session.host,
      session.harness,
      session.model ?? session.settings.model,
    );
  }

  private isSessionQuotaPaused(sessionId: string): boolean {
    if (!this.quotaManager.isEnabled()) return false;
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session || session.kind === "assistant") return false;
    return this.quotaManager.isExhausted(
      session.host,
      session.harness,
      session.model ?? session.settings.model,
    );
  }

  /**
   * Re-evaluates a session's `quota_limited` state immediately after its active model changes
   * (e.g. switching a Claude session from an exhausted `fable` bucket to a healthy `opus` bucket).
   */
  private reconcileSessionQuotaAfterModelChange(session: AgentSession): boolean {
    if (session.kind === "assistant" || session.desiredState !== "running") return false;
    const qState = this.getEffectiveSessionQuota(session);
    const paused = Boolean(this.quotaManager.isEnabled() && qState?.state === "exhausted");

    if (!paused && (session.status === "quota_limited" || session.quotaLimitedUntil)) {
      if (session.status === "quota_limited") {
        session.status = "completed";
        session.statusDetail = undefined;
      }
      session.quotaLimitedUntil = undefined;
      session.lastActivityAt = new Date().toISOString();
      this.quotaManager.clearDeferred(session.id);
      if (
        session.runtimeMode === "protocol" &&
        !this.protocolManager.isBusy(session.id) &&
        !this.protocolManager.isDraining(session.id) &&
        this.protocolManager.getQueuedCount(session.id) > 0
      ) {
        void this.protocolManager.drainQueue(session.id).catch(() => {});
      }
      if (session.queuedWakeups.length > 0 && !this.flushTimers.has(session.id)) {
        this.scheduleWakeupFlush(session.id);
      }
      void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      return true;
    }

    if (paused && qState && session.status === "completed") {
      session.status = "quota_limited";
      session.quotaLimitedUntil = qState.resetsAt;
      session.statusDetail = buildQuotaStatusDetail(qState.resetsAt);
      session.lastActivityAt = new Date().toISOString();
      void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      return true;
    }

    return false;
  }

  private persistQuotaState(): void {
    const exported = this.quotaManager.exportState();
    this.state.harnessQuotas = exported.harnessQuotas;
    this.state.deferredQuotaContext = exported.deferredQuotaContext;
    this.saveState();
  }

  getQuotaStatus(): {
    enabled: boolean;
    harnesses: Record<string, HarnessQuotaState>;
    deferred: Record<string, DeferredQuotaContext>;
  } {
    return {
      enabled: this.quotaManager.isEnabled(),
      harnesses: this.quotaManager.getAllStates(),
      deferred: this.quotaManager.getAllDeferred(),
    };
  }

  async clearHarnessQuota(
    harness: HarnessId,
    host?: string,
    options?: {
      resume?: boolean;
      bucket?: string;
      /** When true, clears ONLY the exact bucket (undefined = general bucket only, preserving sibling model buckets). */
      exactBucket?: boolean;
      /** Optional session ID to unpause without immediately sending a resume prompt (e.g. a session that just finished a manual probe). */
      skipResumeSessionId?: string;
    },
  ): Promise<{
    cleared: boolean;
    host: string;
    harness: HarnessId;
    bucket?: string;
    resumedSessionIds: string[];
  }> {
    const effectiveHost = host?.trim() || this.hostAlias;
    const bucket = normalizeQuotaBucket(options?.bucket);
    if (effectiveHost !== "local" && effectiveHost !== this.hostAlias) {
      const proxy = this.requireRemoteProxy(effectiveHost);
      const remoteRes = await proxy.call<{
        cleared: boolean;
        host: string;
        harness: HarnessId;
        bucket?: string;
        resumedSessionIds: string[];
      }>("quota.clear", {
        harness,
        host: effectiveHost,
        ...(bucket ? { bucket } : {}),
        resume: options?.resume !== false,
      });
      await this.refreshRemoteSnapshot(effectiveHost);
      return remoteRes;
    }

    if (options?.exactBucket || bucket !== undefined) {
      this.postResetProbing.delete(harnessQuotaKey(effectiveHost, harness, bucket));
    } else {
      const baseKey = harnessQuotaKey(effectiveHost, harness);
      for (const k of [...this.postResetProbing.keys()]) {
        if (k === baseKey || k.startsWith(`${baseKey}:`)) {
          this.postResetProbing.delete(k);
        }
      }
    }
    const cleared = options?.exactBucket
      ? this.quotaManager.clearBucket(effectiveHost, harness, bucket)
      : this.quotaManager.clearHarness(effectiveHost, harness, bucket);

    const matching = this.state.sessions.filter(
      (s) =>
        s.kind !== "assistant" &&
        s.desiredState === "running" &&
        s.harness === harness &&
        (s.host === effectiveHost || (effectiveHost === this.hostAlias && s.host === "local")) &&
        (!bucket ||
          doesQuotaStateApplyToSession({ host: s.host, harness, bucket }, s)),
    );

    let anySessionChanged = false;
    const toResume: AgentSession[] = [];
    for (const s of matching) {
      // If another bucket for this session (e.g. general Claude quota) is still exhausted, keep it paused
      if (this.isSessionQuotaPaused(s.id)) continue;
      if (s.status === "quota_limited" || s.quotaLimitedUntil) {
        if (s.status === "quota_limited") {
          s.status = "completed";
          s.statusDetail = undefined;
        }
        s.quotaLimitedUntil = undefined;
        s.lastActivityAt = new Date().toISOString();
        anySessionChanged = true;
      }
      if (s.id === options?.skipResumeSessionId) {
        this.quotaManager.clearDeferred(s.id);
        continue;
      }
      const hasWork =
        Boolean(this.quotaManager.getDeferred(s.id)) ||
        s.queuedWakeups.length > 0 ||
        this.protocolManager.getQueuedCount(s.id) > 0;
      if (hasWork) {
        toResume.push(s);
      }
    }

    if (anySessionChanged) {
      this.saveState();
    }
    this.broadcastSnapshot();
    const label = `${effectiveHost}:${formatQuotaHarnessLabel(harness, bucket)}`;
    this.log("info", `Cleared quota state for ${label} (resuming ${toResume.length} session(s))`);

    const resumedSessionIds: string[] = [];
    if (options?.resume !== false && toResume.length > 0) {
      for (let i = 0; i < toResume.length; i += 1) {
        const s = toResume[i]!;
        resumedSessionIds.push(s.id);
        if (i === 0) {
          void this.resumeSingleQuotaSession(s, { isProbe: false });
        } else {
          this.scheduleStaggeredQuotaResume(s.id, i * 4_000);
        }
      }
    }

    await this.reconcileRoleAssignmentsAndHeldQueue();

    return {
      cleared,
      host: effectiveHost,
      harness,
      ...(bucket ? { bucket } : {}),
      resumedSessionIds,
    };
  }

  /**
   * Automatically clears any exhausted quota bucket proven healthy by a successful API turn
   * on the same `(host, harness[, bucket])` — including `hq2-assistant` or a manual human probe
   * after upgrading a subscription or adding usage credits.
   */
  private async handleHealthyTurnQuotaRecovery(session: AgentSession): Promise<void> {
    if (!this.quotaManager.isEnabled()) return;
    const exhaustedApplicable = this.quotaManager
      .getBucketStates(session.host, session.harness)
      .filter((st) => st.state === "exhausted" && doesQuotaStateApplyToSession(st, session));
    if (exhaustedApplicable.length === 0) return;

    for (const st of exhaustedApplicable) {
      const res = await this.clearHarnessQuota(st.harness, st.host, {
        bucket: st.bucket,
        exactBucket: true,
        skipResumeSessionId: session.id,
        resume: true,
      });
      if (res.cleared) {
        const harnessLabel = formatQuotaHarnessLabel(st.harness, st.bucket);
        const resumedSuffix =
          res.resumedSessionIds.length > 0
            ? ` — resuming ${res.resumedSessionIds.length} paused session(s)`
            : "";
        this.log(
          "info",
          `Auto-cleared exhausted quota for ${harnessQuotaKey(st.host, st.harness, st.bucket)} after healthy turn from ${session.name}${resumedSuffix}`,
        );
        this.broadcast({
          type: "notice",
          level: "info",
          text: `Quota recovered for ${harnessLabel} (detected via ${session.name})${resumedSuffix}.`,
        });
      }
    }
  }

  async handleSessionQuotaSignal(
    sessionId: string,
    signal: QuotaSignal,
    ctx: { activeTurnPrompt?: string; activeTurnSource?: UserMessageSource },
  ): Promise<void> {
    if (!this.quotaManager.isEnabled()) return;
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session || session.kind === "assistant") return;

    const bucket = normalizeQuotaBucket(
      signal.bucket ?? inferQuotaBucketFromWindow(session.harness, signal.window, signal.message),
    );
    const key = harnessQuotaKey(session.host, session.harness, bucket);
    const probeInfo = this.postResetProbing.get(key);
    const isPostResetProbe = probeInfo?.sessionId === session.id;
    const teamConvId = session.teamId ? teamConversationId(session.teamId) : undefined;
    const prevEffectivePointPersonId = teamConvId
      ? (this.lastEffectivePointPersonByConv.get(teamConvId) ??
        this.resolvePointPersonForConversation(teamConvId).effective?.id)
      : undefined;

    const rec = this.quotaManager.recordSignal({
      host: session.host,
      harness: session.harness,
      sessionId: session.id,
      teamId: session.teamId,
      signal: bucket ? { ...signal, bucket } : signal,
      isPostResetProbe,
      priorState: isPostResetProbe ? probeInfo?.prevState : undefined,
    });

    if (signal.severity === "ok") {
      if (rec.clearedWarning) {
        this.log("info", `Quota warning cleared for ${key} (${signal.utilizationPct ?? "?"}%)`);
        this.broadcastSnapshot();
      }
      return;
    }

    const originThreadId =
      extractBoardThreadIdFromText(ctx.activeTurnPrompt) ??
      session.queuedWakeups[0]?.threadId;

    // 1. Proactive warning ("just before quota") — notify without pausing the session
    if (rec.state.state === "warning") {
      this.log(
        "warn",
        `Quota warning for ${key} (${rec.state.utilizationPct ?? "?"}%): ${signal.message}`,
      );
      this.broadcastSnapshot();
      if (rec.shouldNotify && this.quotaManager.shouldNotifyTeamChannel() && session.teamId) {
        this.quotaManager.markNotified(session.host, session.harness, rec.dedupeKey, rec.state.bucket);
        await this.postProactiveQuotaWarning(session, rec.state, originThreadId);
      }
      return;
    }

    // 2. Exhausted — mark matching (host, harness[, bucket]) sessions paused
    if (isPostResetProbe) {
      this.postResetProbing.delete(key);
    }

    const detail = buildQuotaStatusDetail(rec.state.resetsAt);
    const nowIso = new Date().toISOString();
    for (const s of this.state.sessions) {
      if (
        s.kind === "assistant" ||
        s.desiredState !== "running" ||
        (s.id !== session.id && !doesQuotaStateApplyToSession(rec.state, s))
      ) {
        continue;
      }
      s.quotaLimitedUntil = rec.state.resetsAt;
      if (s.id === session.id || s.status === "completed") {
        s.status = "quota_limited";
        s.statusDetail = detail;
        s.lastActivityAt = nowIso;
        void this.pageAskBridge
          .onSessionUnavailable(s.id, `Agent session "${s.name}" is quota-paused.`)
          .catch(() => {});
      }
    }

    // Preserve interrupted turn context for post-reset auto-resume
    this.quotaManager.saveDeferred(session.id, {
      harness: session.harness,
      bucket: rec.state.bucket,
      resetsAt: rec.state.resetsAt,
      interruptedPrompt: ctx.activeTurnPrompt,
      originThreadId,
    });

    this.saveState();
    await this.reconcileRoleAssignmentsAndHeldQueue();
    this.broadcastSnapshot();

    let pointPersonHandoffLine: string | undefined;
    if (teamConvId) {
      const nextDetails = this.resolvePointPersonForConversation(teamConvId);
      if (
        nextDetails.isFallback &&
        nextDetails.effective &&
        nextDetails.designated &&
        nextDetails.effective.id !== prevEffectivePointPersonId &&
        this.lastEffectivePointPersonByConv.get(teamConvId) !== nextDetails.effective.id
      ) {
        this.lastEffectivePointPersonByConv.set(teamConvId, nextDetails.effective.id);
        pointPersonHandoffLine = `Point person temporarily covered by ${nextDetails.effective.name} until ${nextDetails.designated.name} recovers.`;
      }
    }

    const countdown = formatQuotaCountdown(rec.state.resetsAt);
    const harnessLabel = formatQuotaHarnessLabel(session.harness, rec.state.bucket);
    this.log(
      "warn",
      `Quota exhausted for ${key} (via ${session.name}; resets in ${countdown}${isPostResetProbe ? `, probe retry #${rec.state.retryCount ?? 1}` : ""}): ${signal.message}`,
    );

    if (isPostResetProbe) {
      if ((rec.state.retryCount ?? 0) > MAX_POST_RESET_RETRIES) {
        const clearTarget = rec.state.bucket
          ? `${session.harness}:${rec.state.bucket}`
          : session.harness;
        this.broadcast({
          type: "notice",
          level: "warn",
          text: `Quota for ${harnessLabel} still exhausted after ${MAX_POST_RESET_RETRIES} retries; run \`hq2 quota clear ${clearTarget}\` when ready.`,
        });
      }
      return;
    }

    if (rec.shouldNotify) {
      await this.notifyQuotaExhausted(session, rec.state, rec.dedupeKey, {
        originThreadId,
        taskSummary: summarizePromptForNotice(ctx.activeTurnPrompt),
        pointPersonHandoffLine,
      });
    }
  }

  private async postProactiveQuotaWarning(
    session: AgentSession,
    quotaState: HarnessQuotaState,
    originThreadId?: string,
  ): Promise<void> {
    if (!session.teamId || !this.boardRouter.getResolvedTarget().configured) return;
    const team = this.state.teams.find((t) => t.id === session.teamId);
    if (!team) return;
    const healthyPeers = this.getHealthyTeammates(team.id, session.id);
    if (healthyPeers.length === 0) return;

    const pct = quotaState.utilizationPct !== undefined ? `${quotaState.utilizationPct}%` : "near limit";
    const resetInfo = quotaState.resetsAt
      ? ` (resets in ${formatQuotaCountdown(quotaState.resetsAt)})`
      : "";
    const harnessLabel = formatQuotaHarnessLabel(session.harness, quotaState.bucket);
    const text = `[quota warning] @hq2/${session.boardProfile ?? session.name} (${harnessLabel}) is at ${pct}${resetInfo}. No handoff needed yet — heads-up for the team in case it hits the limit mid-task.`;

    try {
      const targetThread = this.resolveTeamThreadForNotice(team, originThreadId);
      if (targetThread) {
        const posted = await this.boardRouter.replyToThread({
          threadId: targetThread,
          text,
          asProfile: "hq2",
          noSync: true,
          labels: { hq2_no_sync: "true" },
        });
        if (posted) {
          const stamped: BoardMessage = {
            ...posted,
            noSync: true,
            labels: { ...(posted.labels ?? {}), hq2_no_sync: "true" },
          };
          this.broadcast({ type: "board.activity", channel: team.boardChannel, threadId: targetThread });
          this.broadcast({
            type: "board.message_posted",
            channel: team.boardChannel,
            threadId: targetThread,
            message: stamped,
            exportable: false,
          });
        }
      } else {
        const posted = await this.boardRouter.postMessage({
          channel: team.boardChannel,
          text,
          asProfile: "hq2",
          noSync: true,
          labels: { hq2_no_sync: "true" },
        });
        if (posted) {
          const stamped: BoardMessage = {
            ...posted,
            noSync: true,
            labels: { ...(posted.labels ?? {}), hq2_no_sync: "true" },
          };
          this.broadcast({ type: "board.activity", channel: team.boardChannel, threadId: posted.id });
          this.broadcast({
            type: "board.message_posted",
            channel: team.boardChannel,
            threadId: posted.id,
            message: stamped,
            exportable: false,
          });
        }
      }
    } catch {
      // Non-fatal if Board is unreachable
    }
  }

  private async maybeNotifyTeamForIncomingTask(
    session: AgentSession,
    opts: { originThreadId?: string; taskSummary?: string },
  ): Promise<void> {
    if (!this.quotaManager.isEnabled() || !this.quotaManager.shouldNotifyTeamChannel()) return;
    if (!session.teamId) return;
    const qState = this.getEffectiveSessionQuota(session);
    if (!qState || qState.state !== "exhausted") return;

    const windowBucket = qState.resetsAt
      ? String(Math.round(Date.parse(qState.resetsAt) / (5 * 60_000)))
      : "unknown";
    const taskKey = opts.originThreadId ?? "direct";
    const bucketPart = qState.bucket ? `:${qState.bucket}` : "";
    const dedupeKey = `incoming${bucketPart}:${session.teamId}:${session.id}:${taskKey}:${windowBucket}`;
    if (this.quotaManager.hasNotified(session.host, session.harness, dedupeKey, qState.bucket)) {
      return;
    }

    this.quotaManager.saveDeferred(session.id, {
      harness: session.harness,
      bucket: qState.bucket,
      resetsAt: qState.resetsAt,
      originThreadId: opts.originThreadId,
      deferredNotes: opts.taskSummary ? [opts.taskSummary.slice(0, 180)] : undefined,
    });

    await this.notifyQuotaExhausted(session, qState, dedupeKey, {
      originThreadId: opts.originThreadId,
      taskSummary: summarizePromptForNotice(opts.taskSummary),
    });
  }

  private getHealthyTeammates(teamId: string, excludeSessionId: string): AgentSession[] {
    return this.getMergedSessions().filter(
      (s) =>
        s.teamId === teamId &&
        s.id !== excludeSessionId &&
        s.kind !== "assistant" &&
        s.desiredState === "running" &&
        s.status !== "stopped" &&
        s.status !== "crashed" &&
        s.status !== "quota_limited" &&
        !this.quotaManager.isExhausted(s.host, s.harness, s.model ?? s.settings.model),
    );
  }

  private resolveTeamThreadForNotice(team: Team, originThreadId?: string): string | undefined {
    if (!originThreadId || !originThreadId.startsWith("msg_")) return undefined;
    const cached = this.boardRouter.getCachedMessage(originThreadId);
    if (!cached) return undefined;
    return normalizeChannel(cached.channel) === normalizeChannel(team.boardChannel)
      ? originThreadId
      : undefined;
  }

  private async notifyQuotaExhausted(
    session: AgentSession,
    quotaState: HarnessQuotaState,
    dedupeKey: string,
    opts: { originThreadId?: string; taskSummary?: string; pointPersonHandoffLine?: string },
  ): Promise<void> {
    this.quotaManager.markNotified(session.host, session.harness, dedupeKey, quotaState.bucket);

    const countdown = formatQuotaCountdown(quotaState.resetsAt);
    const clock = formatQuotaResetClock(quotaState.resetsAt);
    const resetHuman = clock ? `in ${countdown} (${clock})` : `in ${countdown}`;
    const harnessLabel = formatQuotaHarnessLabel(session.harness, quotaState.bucket);

    const team = session.teamId
      ? this.state.teams.find((t) => t.id === session.teamId)
      : undefined;
    const healthyPeers = team ? this.getHealthyTeammates(team.id, session.id) : [];

    // Standalone or no healthy teammates left on this team -> TUI notice (+ passive Board note if team exists)
    if (!team || healthyPeers.length === 0 || !this.quotaManager.shouldNotifyTeamChannel()) {
      this.broadcast({
        type: "notice",
        level: "warn",
        text: `Quota reached for ${this.formatSessionPeerLabel(session)} (${harnessLabel}); resets ${resetHuman}. Auto-resume armed.`,
      });
      if (team && this.boardRouter.getResolvedTarget().configured) {
        const text = `[quota] @hq2/${session.boardProfile ?? session.name} (${harnessLabel}) hit quota (resets ${resetHuman}). No other healthy teammates are available; hq2 will auto-resume after reset.`;
        try {
          const targetThread = this.resolveTeamThreadForNotice(team, opts.originThreadId);
          const posted = targetThread
            ? await this.boardRouter.replyToThread({
                threadId: targetThread,
                text,
                asProfile: "hq2",
                noSync: true,
                labels: { hq2_no_sync: "true" },
              })
            : await this.boardRouter.postMessage({
                channel: team.boardChannel,
                text,
                asProfile: "hq2",
                noSync: true,
                labels: { hq2_no_sync: "true" },
              });
          const threadId = targetThread ?? posted?.id;
          if (threadId) {
            this.quotaManager.saveDeferred(session.id, {
              harness: session.harness,
              bucket: quotaState.bucket,
              handoffChannel: team.boardChannel,
              handoffThreadId: threadId,
            });
            this.broadcast({ type: "board.activity", channel: team.boardChannel, threadId });
            if (posted) {
              this.broadcast({
                type: "board.message_posted",
                channel: team.boardChannel,
                threadId,
                message: {
                  ...posted,
                  noSync: true,
                  labels: { ...(posted.labels ?? {}), hq2_no_sync: "true" },
                },
                exportable: false,
              });
            }
          }
        } catch {
          // Non-fatal
        }
      }
      return;
    }

    const leads = healthyPeers.filter((p) => p.role === "lead" || p.role === "driver");
    const others = healthyPeers.filter((p) => p.role !== "lead" && p.role !== "driver");
    const mentionTag = (s: AgentSession) => `@hq2/${s.boardProfile ?? s.name}`;

    const primaryTargets = leads.length > 0 ? leads : healthyPeers;
    const mentions =
      leads.length > 0
        ? others.length > 0
          ? `${leads.map(mentionTag).join(" ")} (cc ${others.map(mentionTag).join(", ")})`
          : leads.map(mentionTag).join(" ")
        : healthyPeers.map(mentionTag).join(" ");

    const routingHint =
      leads.length > 0
        ? "Please decide whether to pick this up, reassign it, or wait for the reset, and reply in this thread with your decision."
        : "Please coordinate in this thread (check recent replies before editing so only one agent claims the work) on whether to cover, split, or defer until reset.";

    const boardFlags = this.boardRouter.getResolvedTarget().flagsString;
    const flagSuffix = boardFlags?.trim() ? ` ${boardFlags.trim()}` : "";
    const channelHash = team.boardChannel.startsWith("#") ? team.boardChannel : `#${team.boardChannel}`;
    const taskLine = opts.taskSummary
      ? `Interrupted/pending task: ${opts.taskSummary}`
      : "No specific prompt summary captured — check recent thread/git state.";
    const originLine = opts.originThreadId ? `Origin thread: ${opts.originThreadId}` : "";

    const renderedNoticeText = await this.renderSystemPrompt(
      "quota-team-notice",
      {
        "agent.name": session.name,
        "agent.profile": session.boardProfile ?? session.name,
        "agent.harness": harnessLabel,
        "agent.role": session.role ?? "",
        "team.name": team.name,
        "team.channel": channelHash,
        "quota.resetsIn": countdown,
        "quota.resetsAtClock": clock || countdown,
        "quota.resetsAt": quotaState.resetsAt ?? "",
        "handoff.mentions": mentions,
        "handoff.routingHint": routingHint,
        "handoff.originThreadId": opts.originThreadId ?? "",
        "handoff.originLine": originLine,
        "handoff.taskSummary": taskLine,
        "handoff.pointPersonLine": opts.pointPersonHandoffLine ?? "",
        "board.flags": boardFlags,
        "board.flagSuffix": flagSuffix,
      },
      {
        repoRoot: team.repoRoot ?? session.repoRoot,
        fallback: [
          `[quota] ${mentions}`,
          `\`${team.name}/${session.name}\` (${harnessLabel}) hit its usage quota. Resets ${resetHuman}; hq2 will automatically ping it back after reset.`,
          opts.pointPersonHandoffLine ?? "",
          originLine,
          taskLine,
          routingHint,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    );

    if (!renderedNoticeText) return;
    const noticeText =
      opts.pointPersonHandoffLine && !renderedNoticeText.includes(opts.pointPersonHandoffLine)
        ? `${renderedNoticeText}\n${opts.pointPersonHandoffLine}`
        : renderedNoticeText;

    let handoffThreadId: string | undefined;
    if (this.boardRouter.getResolvedTarget().configured) {
      try {
        const targetThread = this.resolveTeamThreadForNotice(team, opts.originThreadId);
        const posted = targetThread
          ? await this.boardRouter.replyToThread({
              threadId: targetThread,
              text: noticeText,
              asProfile: "hq2",
              noSync: true,
              labels: { hq2_no_sync: "true" },
            })
          : await this.boardRouter.postMessage({
              channel: team.boardChannel,
              text: noticeText,
              asProfile: "hq2",
              noSync: true,
              labels: { hq2_no_sync: "true" },
            });
        handoffThreadId = targetThread ?? posted?.id;
        if (handoffThreadId) {
          this.quotaManager.saveDeferred(session.id, {
            harness: session.harness,
            bucket: quotaState.bucket,
            handoffChannel: team.boardChannel,
            handoffThreadId,
          });
          this.broadcast({
            type: "board.activity",
            channel: team.boardChannel,
            threadId: handoffThreadId,
          });
          if (posted) {
            this.broadcast({
              type: "board.message_posted",
              channel: team.boardChannel,
              threadId: handoffThreadId,
              message: {
                ...posted,
                noSync: true,
                labels: { ...(posted.labels ?? {}), hq2_no_sync: "true" },
              },
              exportable: false,
            });
          }
        }
      } catch (err) {
        this.log(
          "warn",
          `Failed to post quota handoff notice to #${team.boardChannel}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Wake primary healthy teammates so the team can decide how to route the work
    for (const peer of primaryTargets) {
      if (peer.host !== "local" && peer.host !== this.hostAlias) {
        const proxy = this.remoteProxies.get(peer.host);
        if (proxy) {
          void proxy
            .call("session.sendInput", {
              target: peer.id,
              input: noticeText,
              options: { literal: true, enter: true },
            })
            .catch(() => {});
        }
        continue;
      }

      if (handoffThreadId) {
        await this.sendWakeupToSession(peer.id, {
          id: randomUUID(),
          threadId: handoffThreadId,
          channel: team.boardChannel,
          reason: "mention",
          summary: `${session.name} (${harnessLabel}) hit quota — team routing requested`,
          author: "hq2",
          receivedAt: new Date().toISOString(),
        });
      } else {
        await this.sendInputToSession(peer.id, noticeText, {
          literal: true,
          enter: true,
          source: { kind: "peer", label: "hq2-quota", channel: channelHash },
        }).catch(() => {});
      }
    }
  }

  private async handleQuotaResetReady(
    host: string,
    harness: HarnessId,
    prevState: HarnessQuotaState,
  ): Promise<void> {
    if (this.shuttingDown || !this.quotaManager.isEnabled()) return;
    const bucket = normalizeQuotaBucket(prevState.bucket);
    const key = harnessQuotaKey(host, harness, bucket);
    this.quotaManager.clearBucket(host, harness, bucket);

    const matching = this.state.sessions.filter(
      (s) =>
        s.kind !== "assistant" &&
        s.desiredState === "running" &&
        s.harness === harness &&
        (s.host === host || (host === this.hostAlias && s.host === "local")) &&
        (!bucket || doesQuotaStateApplyToSession({ host: s.host, harness, bucket }, s)) &&
        !this.isSessionQuotaPaused(s.id),
    );

    const nowIso = new Date().toISOString();
    const withWork: AgentSession[] = [];
    for (const s of matching) {
      if (s.status === "quota_limited") {
        s.status = "completed";
        s.statusDetail = undefined;
      }
      s.quotaLimitedUntil = undefined;
      s.lastActivityAt = nowIso;

      const hasWork =
        Boolean(this.quotaManager.getDeferred(s.id)) ||
        s.queuedWakeups.length > 0 ||
        this.protocolManager.getQueuedCount(s.id) > 0;
      if (hasWork) {
        withWork.push(s);
      }
    }

    // Prefer probing with a session that had an active interrupted prompt or handoff thread
    withWork.sort((a, b) => {
      const da = this.quotaManager.getDeferred(a.id);
      const db = this.quotaManager.getDeferred(b.id);
      const score = (d?: DeferredQuotaContext) =>
        (d?.interruptedPrompt ? 2 : 0) + (d?.handoffThreadId ? 1 : 0);
      return score(db) - score(da);
    });

    const harnessLabel = formatQuotaHarnessLabel(harness, bucket);
    if (withWork.length === 0) {
      this.saveState();
      this.broadcastSnapshot();
      this.log("info", `Quota window elapsed for ${key}; no deferred sessions to wake.`);
      this.broadcast({
        type: "notice",
        level: "info",
        text: `Quota reset for ${harnessLabel} (${host}).`,
      });
      await this.reconcileRoleAssignmentsAndHeldQueue();
      return;
    }

    const [probe, ...rest] = withWork;
    const remainingSessionIds = rest.map((s) => s.id);
    // Record postResetProbing BEFORE broadcasting snapshot so TUI and routing keep the cover
    // active until the recovery probe confirms health (A49@1).
    this.postResetProbing.set(key, {
      sessionId: probe!.id,
      prevState,
      remainingSessionIds,
    });
    this.saveState();
    this.broadcastSnapshot();

    this.log(
      "info",
      `Quota window elapsed for ${key}; probing with ${probe!.name} (${remainingSessionIds.length} sibling(s) queued to follow).`,
    );

    await this.resumeSingleQuotaSession(probe!, { isProbe: true });
  }

  private handlePostResetProbeTurnCompleted(session: AgentSession): void {
    const matchingKeys: string[] = [];
    for (const [k, probe] of this.postResetProbing.entries()) {
      if (probe.sessionId === session.id) {
        matchingKeys.push(k);
      }
    }
    if (matchingKeys.length === 0) return;
    if (session.status === "quota_limited" || this.isSessionQuotaPaused(session.id)) {
      return;
    }

    for (const key of matchingKeys) {
      const probe = this.postResetProbing.get(key);
      if (!probe) continue;
      this.postResetProbing.delete(key);
      this.quotaManager.clearDeferred(session.id);
      this.log(
        "info",
        `Post-reset probe succeeded for ${key} (${session.name}); resuming ${probe.remainingSessionIds.length} remaining session(s).`,
      );

      for (let i = 0; i < probe.remainingSessionIds.length; i += 1) {
        this.scheduleStaggeredQuotaResume(probe.remainingSessionIds[i]!, (i + 1) * 4_000);
      }
    }
    this.broadcastSnapshot();
    void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
  }

  private scheduleStaggeredQuotaResume(sessionId: string, delayMs: number): void {
    const timer = setTimeout(() => {
      this.quotaStaggerTimers.delete(timer);
      if (this.shuttingDown) return;
      const session = this.state.sessions.find((s) => s.id === sessionId);
      if (!session || session.desiredState !== "running") return;
      if (this.isSessionQuotaPaused(session.id)) return;
      void this.resumeSingleQuotaSession(session, { isProbe: false });
    }, delayMs);
    timer.unref?.();
    this.quotaStaggerTimers.add(timer);
  }

  private async resumeSingleQuotaSession(
    session: AgentSession,
    opts: { isProbe: boolean },
  ): Promise<void> {
    const deferred = opts.isProbe
      ? this.quotaManager.getDeferred(session.id)
      : this.quotaManager.takeDeferred(session.id);

    const hasQueuedWakeups = session.queuedWakeups.length > 0;
    const hasParkedQueue = this.protocolManager.getQueuedCount(session.id) > 0;

    if (!deferred && !hasQueuedWakeups && !hasParkedQueue) return;

    const resumePrompt = await this.renderQuotaResumePrompt(session, deferred);
    const channelLabel = deferred?.handoffChannel
      ? deferred.handoffChannel.startsWith("#")
        ? deferred.handoffChannel
        : `#${deferred.handoffChannel}`
      : undefined;

    if (session.runtimeMode === "protocol") {
      session.statusDetail = "Resuming after quota reset";
      this.saveState();
      this.broadcast({ type: "session.updated", session });
      if (resumePrompt) {
        await this.protocolManager.sendMessage(session, resumePrompt, {
          source: { kind: "board", channel: channelLabel, label: "quota-reset" },
          bypassQuotaPause: true,
        });
      } else {
        await this.protocolManager.drainQueue(session.id);
      }
      return;
    }

    // Interactive tmux session
    if (session.attachedClients === 0 && (await this.tmux.hasSession(session.tmuxSession))) {
      if (resumePrompt) {
        await this.tmux.sendText(session.tmuxSession, resumePrompt, true);
        session.status = "working";
        session.statusDetail = "Resuming after quota reset";
        session.lastActivityAt = new Date().toISOString();
        this.saveState();
        this.broadcast({ type: "session.updated", session });
      } else if (hasQueuedWakeups) {
        this.scheduleWakeupFlush(session.id);
      }
      if (opts.isProbe) {
        this.handlePostResetProbeTurnCompleted(session);
      }
    }
  }

  private async renderQuotaResumePrompt(
    session: AgentSession,
    deferred?: DeferredQuotaContext,
  ): Promise<string> {
    const boardFlags = this.boardRouter.getResolvedTarget().flagsString;
    const flagSuffix = boardFlags?.trim() ? ` ${boardFlags.trim()}` : "";
    const team = session.teamId
      ? this.state.teams.find((t) => t.id === session.teamId)
      : undefined;

    const handoffInstruction = deferred?.handoffThreadId
      ? `Read the handoff thread first with \`vercel board read ${deferred.handoffThreadId}${flagSuffix}\` so you see what teammates covered or left for you, and avoid duplicating completed work.`
      : deferred?.originThreadId
        ? `Check thread ${deferred.originThreadId} with \`vercel board read ${deferred.originThreadId}${flagSuffix}\` and your current git/working-tree status before continuing.`
        : "Check your current working state and continue where you left off.";

    const interruptedSection =
      !deferred?.handoffThreadId && deferred?.interruptedPrompt?.trim()
        ? `Your last interrupted request was:\n${deferred.interruptedPrompt.trim().slice(0, 1200)}`
        : "";

    const notesSection =
      deferred?.deferredNotes && deferred.deferredNotes.length > 0
        ? `Requests received while paused:\n${deferred.deferredNotes.map((n) => `- ${n}`).join("\n")}`
        : "";

    const fallback = [
      `Your ${session.harness} quota has reset and you are back online.`,
      handoffInstruction,
      interruptedSection,
      notesSection,
    ]
      .filter(Boolean)
      .join("\n\n");

    return await this.renderSystemPrompt(
      "quota-reset-resume",
      {
        "agent.name": session.name,
        "agent.profile": session.boardProfile ?? session.name,
        "agent.harness": session.harness,
        "team.name": team?.name ?? "",
        "team.channel": team ? `#${team.boardChannel}` : "",
        "handoff.threadId": deferred?.handoffThreadId ?? "",
        "handoff.originThreadId": deferred?.originThreadId ?? "",
        "handoff.instruction": handoffInstruction,
        "handoff.interruptedSection": interruptedSection,
        "handoff.notesSection": notesSection,
        "board.flags": boardFlags,
        "board.flagSuffix": flagSuffix,
      },
      {
        repoRoot: team?.repoRoot ?? session.repoRoot,
        fallback,
      },
    );
  }

  // --- Host Management ---

  async addHost(host: HostConfig, options?: { skipBootstrap?: boolean }): Promise<HostRuntimeState> {
    // In Preview mode, validate the isolated remote preview endpoint BEFORE saving state or invoking SSH/bootstrap (reviews 492 #1, 493)!
    if (this.previewMode && !this.spawnRemoteTransport) {
      resolveRemoteHq2Cli(host, true);
    }

    const existingIdx = this.state.hosts.findIndex((h) => h.alias === host.alias);
    if (existingIdx >= 0) {
      this.state.hosts[existingIdx] = host;
    } else {
      this.state.hosts.push(host);
    }
    this.saveState();

    // Persist to global config as well
    this.config.hosts = [...this.state.hosts];
    saveGlobalHq2Config(this.config, this.hq2Home);

    if (!options?.skipBootstrap) {
      await bootstrapSshHost(host, { previewMode: this.previewMode });
    }

    const proxy = this.ensureRemoteProxy(host, false);
    try {
      const snap = await proxy.connect();
      this.applyRemoteSnapshot(host.alias, snap);
    } catch {
      // Proxy records error state & schedules exponential-backoff reconnect
    }
    this.broadcastSnapshot();
    return proxy.state;
  }

  async removeHost(alias: string): Promise<void> {
    const proxy = this.remoteProxies.get(alias);
    if (proxy) {
      proxy.dispose();
      this.remoteProxies.delete(alias);
    }
    this.remoteSnapshots.delete(alias);
    this.remoteKnownInteractions.delete(alias);
    this.state.hosts = this.state.hosts.filter((h) => h.alias !== alias);
    this.saveState();
    this.broadcastSnapshot();
  }

  async doctorHost(alias: string) {
    const host = this.state.hosts.find((h) => h.alias === alias);
    if (!host) throw new Error(`Host "${alias}" not found.`);
    return doctorSshHost(host, { previewMode: this.previewMode });
  }

  // --- Templates & Board ---

  private resolveWorkspaceDir(dir?: string): string | undefined {
    if (!dir) return undefined;
    return findWorkspaceRoot(dir) ?? (existsSync(dir) ? resolve(dir) : dir);
  }

  listTemplates(repoRoot?: string): TeamTemplate[] {
    return loadAllTemplates({
      repoRoot: this.resolveWorkspaceDir(repoRoot),
      hq2Home: this.hq2Home,
      pluginTemplateFiles: this.pluginHost.getPluginTemplateEntries(),
    });
  }

  listSystemPrompts(repoRoot?: string): SystemPromptTemplate[] {
    return loadAllSystemPrompts({
      repoRoot: this.resolveWorkspaceDir(repoRoot),
      hq2Home: this.hq2Home,
      pluginSystemTemplateFiles: this.pluginHost.getPluginSystemTemplateEntries(),
    });
  }

  listAllTemplates(repoRoot?: string): AllTemplatesResult {
    return loadAllTemplatesAndPrompts({
      repoRoot: this.resolveWorkspaceDir(repoRoot),
      hq2Home: this.hq2Home,
      pluginTemplateFiles: this.pluginHost.getPluginTemplateEntries(),
      pluginSystemTemplateFiles: this.pluginHost.getPluginSystemTemplateEntries(),
    });
  }

  prepareTemplateForEdit(params: {
    kind: "team" | "system";
    name: string;
    scope: "user" | "repo";
    repoRoot?: string;
  }): { filePath: string; created: boolean } {
    return prepareTemplateFileForEdit({
      ...params,
      repoRoot: this.resolveWorkspaceDir(params.repoRoot),
      hq2Home: this.hq2Home,
      pluginTemplateFiles: this.pluginHost.getPluginTemplateEntries(),
      pluginSystemTemplateFiles: this.pluginHost.getPluginSystemTemplateEntries(),
    });
  }

  resetTemplateOverride(params: {
    kind: "team" | "system";
    name: string;
    scope: "user" | "repo";
    repoRoot?: string;
  }): { deleted: boolean; filePath: string } {
    return resetTemplateOverrideFile({
      ...params,
      repoRoot: this.resolveWorkspaceDir(params.repoRoot),
      hq2Home: this.hq2Home,
    });
  }

  /**
   * Resolves one or more Git repositories suitable for launching `ide2`:
   * - Single repo or worktree -> `[repo]`
   * - Multi-repo parent folder -> child repos sorted dirty-first
   * - Team row -> aggregates repos across `team.repoRoot`, `team.cwd`, and member sessions
   * - Agent row -> checks `repoRoot`/`cwd`, then live tmux `#{pane_current_path}`
   * - Remote SSH sessions -> delegates over `RemoteHostProxy`
   */
  async resolveIde2Targets(params: ResolveIde2TargetsParams): Promise<Ide2RepoCandidate[]> {
    const collected: Ide2RepoCandidate[] = [];

    if (params.teamId) {
      const team = this.state.teams.find(
        (t) => t.id === params.teamId || t.name === params.teamId,
      );
      if (!team) return [];

      const members = this.getMergedSessions().filter((s) => s.teamId === team.id);
      const localDirs = new Set<string>();
      if (team.repoRoot) localDirs.add(team.repoRoot);
      if (team.cwd) localDirs.add(team.cwd);

      const remoteSessionsByHost = new Map<string, AgentSession[]>();
      for (const m of members) {
        if (m.host !== this.hostAlias && m.host !== "local") {
          const list = remoteSessionsByHost.get(m.host) ?? [];
          list.push(m);
          remoteSessionsByHost.set(m.host, list);
          continue;
        }
        if (m.repoRoot) localDirs.add(m.repoRoot);
        if (m.cwd) localDirs.add(m.cwd);
        const livePanePath = await this.tmux.getPaneCurrentPath(m.tmuxSession).catch(() => null);
        if (livePanePath) localDirs.add(livePanePath);
      }

      for (const dir of localDirs) {
        const found = await discoverIde2Repos(dir, { host: this.hostAlias });
        collected.push(...found);
      }

      for (const [hostAlias, remoteSessions] of remoteSessionsByHost.entries()) {
        const proxy = this.remoteProxies.get(hostAlias);
        if (!proxy) continue;
        for (const rs of remoteSessions) {
          try {
            const remoteFound = await proxy.call<Ide2RepoCandidate[]>("ide2.resolveTargets", {
              sessionId: rs.id,
              cwd: rs.cwd,
              repoRoot: rs.repoRoot,
            } satisfies ResolveIde2TargetsParams);
            if (Array.isArray(remoteFound)) {
              collected.push(
                ...remoteFound.map((c) => ({
                  ...c,
                  host: c.host === "local" ? hostAlias : c.host,
                })),
              );
            }
          } catch {
            // Remote host unreachable; skip
          }
        }
      }

      return sortIde2RepoCandidates(collected);
    }

    if (params.sessionId) {
      const resolved = this.findSession(params.sessionId);
      if (resolved) {
        if (resolved.remoteHost) {
          const proxy = this.remoteProxies.get(resolved.remoteHost);
          if (proxy) {
            const remoteFound = await proxy
              .call<Ide2RepoCandidate[]>("ide2.resolveTargets", {
                sessionId: resolved.session.id,
                cwd: resolved.session.cwd,
                repoRoot: resolved.session.repoRoot,
              } satisfies ResolveIde2TargetsParams)
              .catch(() => []);
            return sortIde2RepoCandidates(
              remoteFound.map((c) => ({
                ...c,
                host: c.host === "local" ? resolved.remoteHost! : c.host,
              })),
            );
          }
          return [];
        }

        const primaryDir = resolved.session.repoRoot || resolved.session.cwd;
        if (primaryDir) {
          collected.push(...(await discoverIde2Repos(primaryDir, { host: this.hostAlias })));
        }
        if (collected.length === 0) {
          const livePanePath = await this.tmux
            .getPaneCurrentPath(resolved.session.tmuxSession)
            .catch(() => null);
          if (livePanePath && livePanePath !== primaryDir) {
            collected.push(...(await discoverIde2Repos(livePanePath, { host: this.hostAlias })));
          }
        }
        return sortIde2RepoCandidates(collected);
      }
    }

    if (params.host && params.host !== "local" && params.host !== this.hostAlias) {
      const proxy = this.remoteProxies.get(params.host);
      if (!proxy) return [];
      const remoteFound = await proxy
        .call<Ide2RepoCandidate[]>("ide2.resolveTargets", {
          cwd: params.cwd,
          repoRoot: params.repoRoot,
        } satisfies ResolveIde2TargetsParams)
        .catch(() => []);
      return sortIde2RepoCandidates(
        remoteFound.map((c) => ({
          ...c,
          host: c.host === "local" ? params.host! : c.host,
        })),
      );
    }

    const dir = params.repoRoot || params.cwd;
    if (!dir) return [];
    return await discoverIde2Repos(dir, { host: this.hostAlias });
  }

  // --- Agent-to-Agent Coordination (hq2 send / broadcast / decision) ---

  private resolvePeerSession(
    targetRaw: string,
    sender?: AgentSession,
  ): { session: AgentSession; remoteHost?: string } | null {
    const peerPool = this.getMergedSessions().filter((s) => s.kind !== "work");
    const session = findSessionTarget(peerPool, this.getMergedTeams(), targetRaw, { caller: sender, includeTitles: true });
    if (!session) return null;
    return { session, remoteHost: session.host !== "local" && session.host !== this.hostAlias ? session.host : undefined };
  }

  private formatSessionPeerLabel(session: AgentSession): string {
    const team = session.teamId
      ? this.getMergedTeams().find((t) => t.id === session.teamId)
      : undefined;
    if (team) return `${team.name}/${session.name}`;
    return session.title?.trim() || session.name;
  }

  private getActiveWorkThreadIds(session?: AgentSession): string[] {
    if (!session) return [];
    if (Array.isArray(session.activeBoardThreadIds) && session.activeBoardThreadIds.length > 0) {
      return [
        ...new Set(
          session.activeBoardThreadIds
            .map((id) => id.trim())
            .filter((id) => Boolean(id) && !this.isPrivateAssignmentThreadId(id)),
        ),
      ];
    }
    const single = session.activeBoardThreadId?.trim();
    return single && !this.isPrivateAssignmentThreadId(single) ? [single] : [];
  }

  private formatAddressedReplyText(text: string, recipient: AgentSession): string {
    const mentions = parseAgentMentions(text);
    const profileLower = recipient.boardProfile?.toLowerCase();
    const nameLower = recipient.name.toLowerCase();
    const alreadyAddressed =
      Boolean(
        profileLower &&
          (mentions.profiles.has(profileLower) || mentions.bare.has(profileLower)),
      ) || mentions.bare.has(nameLower);
    if (alreadyAddressed) return text;
    const prefix = recipient.boardProfile ? `@hq2/${recipient.boardProfile}` : `@${recipient.name}`;
    return `${prefix} ${text}`;
  }

  private formatTeamReplyText(text: string, team: Team): string {
    const mentions = parseAgentMentions(text);
    const teamLower = team.name.toLowerCase();
    const alreadyAddressed =
      mentions.bare.has("all") ||
      mentions.bare.has(teamLower) ||
      mentions.qualified.has(`team/${teamLower}`);
    if (alreadyAddressed) return text;
    return `@team/${team.name} ${text}`;
  }

  private resolveAgentSendThread(
    sender: AgentSession,
    destinationTeam: Team | undefined,
    explicitThreadId?: string,
  ):
    | { mode: "thread"; threadId: string; explicit: boolean }
    | { mode: "standing"; team: Team }
    | { mode: "standalone-direct" } {
    const cleanExplicit = explicitThreadId?.trim();
    if (cleanExplicit) {
      return { mode: "thread", threadId: cleanExplicit, explicit: true };
    }

    const activeIds = this.getActiveWorkThreadIds(sender);
    if (activeIds.length >= 2) {
      throw new Error(
        `Multiple active threads (${activeIds.join(", ")}). Pass --thread <threadId> to choose where to post.`,
      );
    }
    if (activeIds.length === 1) {
      return { mode: "thread", threadId: activeIds[0]!, explicit: false };
    }

    if (destinationTeam) {
      return { mode: "standing", team: destinationTeam };
    }

    return { mode: "standalone-direct" };
  }

  private async ensureStandingCoordinationThread(
    team: Team,
    sender: AgentSession,
    useBoard: boolean,
  ): Promise<string> {
    const convId = teamConversationId(team.id);
    const cacheKey = `${convId}:${useBoard ? "board" : "local"}`;
    const existing = this.workspaceStore.getStandingThreadId(convId);
    if (useBoard) {
      if (existing && !existing.startsWith("local_")) {
        return existing;
      }
    } else if (
      existing &&
      existing.startsWith("local_") &&
      this.workspaceStore.findLocalThread(existing)
    ) {
      return existing;
    }

    const inflight = this.standingThreadCreation.get(cacheKey);
    if (inflight) return inflight;

    const createPromise = (async () => {
      const again = this.workspaceStore.getStandingThreadId(convId);
      if (useBoard) {
        if (again && !again.startsWith("local_")) return again;
        const rootText = `Team coordination thread (#${team.name})`;
        const rootMsg = await this.boardRouter.postMessage({
          channel: team.boardChannel,
          text: rootText,
          asProfile: sender.boardProfile ?? "hq2",
          labels: { standing: "coordination", team: team.name },
        });
        if (!rootMsg?.id) {
          throw new Error(
            `Failed to create standing coordination thread for #${team.boardChannel}: empty response from Vercel Board.`,
          );
        }
        this.boardRouter.seedSeenMessageIds([rootMsg.id]);
        this.state.boardSeenMessageIds = this.boardRouter.getSeenMessageIds(2000);
        this.saveState();
        this.workspaceStore.setStandingThreadId(convId, rootMsg.id);
        this.broadcast({
          type: "board.activity",
          channel: rootMsg.channel || team.boardChannel,
          threadId: rootMsg.id,
        });
        return rootMsg.id;
      }

      if (again && again.startsWith("local_") && this.workspaceStore.findLocalThread(again)) {
        return again;
      }
      const rootMsg = this.workspaceStore.appendLocalMessage(convId, {
        channel: team.boardChannel,
        text: `Team coordination thread (#${team.name})`,
        by: {
          profile: sender.boardProfile ?? sender.name,
          name: sender.name,
        },
        labels: { standing: "coordination", team: team.name },
        sessionId: sender.id,
      });
      this.workspaceStore.setStandingThreadId(convId, rootMsg.id);
      this.broadcast({ type: "local.reply", conversationId: convId, message: rootMsg });
      this.broadcast({
        type: "board.activity",
        channel: team.boardChannel,
        threadId: rootMsg.id,
      });
      this.broadcastSnapshot();
      return rootMsg.id;
    })();

    this.standingThreadCreation.set(cacheKey, createPromise);
    try {
      return await createPromise;
    } finally {
      if (this.standingThreadCreation.get(cacheKey) === createPromise) {
        this.standingThreadCreation.delete(cacheKey);
      }
    }
  }

  private async deliverAgentChannelReply(params: {
    sender: AgentSession;
    recipients: AgentSession[];
    rawText: string;
    formattedText: string;
    resolution:
      | { mode: "thread"; threadId: string; explicit: boolean }
      | { mode: "standing"; team: Team };
    fallbackChannel: string;
  }): Promise<{
    threadId: string;
    messageId: string;
    channel: string;
    deliveredIds: string[];
    queuedIds: string[];
  }> {
    const { sender, recipients, rawText, formattedText, resolution, fallbackChannel } = params;
    const boardConfigured = this.boardRouter.getResolvedTarget().configured;

    let threadId: string;
    if (resolution.mode === "standing") {
      threadId = await this.ensureStandingCoordinationThread(
        resolution.team,
        sender,
        boardConfigured,
      );
    } else {
      threadId = resolution.threadId;
    }

    const isLocalThread = threadId.startsWith("local_");
    const senderProfile = sender.boardProfile ?? "hq2";
    const authorLabel = sender.boardProfile ?? sender.name;

    let postedMessageId: string;
    let postedCreatedAt: string;
    let resolvedChannel: string;
    let mirrorLocalRoot:
      | {
          conversationId: string;
          rootMessage: BoardMessage;
          messages: BoardMessage[];
        }
      | undefined;

    if (isLocalThread || !boardConfigured) {
      if (!isLocalThread) {
        throw new Error(
          `Cannot reply to Board thread "${threadId}": Vercel Board is not configured.`,
        );
      }
      const found = this.workspaceStore.findLocalThread(threadId);
      if (!found) {
        throw new Error(`Local thread "${threadId}" not found.`);
      }
      if (this.workspaceStore.isGroupRemoved(found.conversationId)) {
        throw new Error("Group removed — cannot reply to a removed group conversation.");
      }
      const localReply = this.workspaceStore.appendLocalMessage(found.conversationId, {
        channel: found.thread.root.channel,
        threadId,
        parentId: threadId,
        text: formattedText,
        by: {
          profile: authorLabel,
          name: sender.name,
        },
        sessionId: sender.id,
      });
      postedMessageId = localReply.id;
      postedCreatedAt = localReply.createdAt;
      resolvedChannel = found.thread.root.channel || fallbackChannel;
      mirrorLocalRoot = {
        conversationId: found.conversationId,
        rootMessage: found.thread.root,
        messages:
          found.thread.root.id !== localReply.id
            ? [found.thread.root, localReply]
            : [localReply],
      };
      this.broadcast({
        type: "local.reply",
        conversationId: found.conversationId,
        message: localReply,
      });
      this.broadcast({ type: "board.activity", channel: resolvedChannel, threadId });
      this.broadcast({
        type: "board.message_posted",
        channel: resolvedChannel,
        threadId,
        message: localReply,
        exportable: this.isBoardMessageExportable(localReply),
      });
      this.broadcastSnapshot();
    } else {
      // Configured Board write: always reply inside the resolved thread (never create a new root post or fall back to a hidden DM).
      const posted = await this.boardRouter.replyToThread({
        threadId,
        text: formattedText,
        asProfile: senderProfile,
      });
      if (!posted?.id) {
        throw new Error(
          `Failed to post reply to Board thread "${threadId}": empty response from Vercel Board.`,
        );
      }
      this.boardRouter.seedSeenMessageIds([posted.id]);
      const seenIds = this.boardRouter.getSeenMessageIds(2000);
      if (seenIds.length > 0) {
        this.state.boardSeenMessageIds = seenIds;
        this.saveState();
      }
      postedMessageId = posted.id;
      postedCreatedAt = posted.createdAt || new Date().toISOString();
      const cachedChannel = this.boardRouter.getCachedMessage(threadId)?.channel;
      resolvedChannel = normalizeChannel(
        posted.channel && posted.channel !== "general"
          ? posted.channel
          : cachedChannel || fallbackChannel || posted.channel || "general",
      );
      this.broadcast({ type: "board.activity", channel: resolvedChannel, threadId });
      this.broadcast({
        type: "board.message_posted",
        channel: resolvedChannel,
        threadId,
        message: posted,
        exportable: this.isBoardMessageExportable(posted),
      });
    }

    // Resolve exact recipients through the shared BoardRouter mention rules so every peer
    // explicitly addressed in `formattedText` (not just the primary target) wakes once (astra 939).
    const allSessions = this.getMergedSessions();
    const sessionsById = new Map(allSessions.map((s) => [s.id, s]));
    const effectiveRecipients = new Map<string, AgentSession>();
    for (const r of recipients) {
      if (r.id !== sender.id && r.desiredState === "running") {
        effectiveRecipients.set(r.id, r);
      }
    }
    const storedReplyMsg: BoardMessage = {
      id: postedMessageId,
      channel: resolvedChannel,
      threadId,
      parentId: threadId,
      text: formattedText,
      createdAt: postedCreatedAt,
      by: { profile: authorLabel, name: sender.name },
    };
    const routerDecisions = this.boardRouter.evaluateWakeups(
      [storedReplyMsg],
      allSessions,
      this.getMergedTeams(),
      Date.now(),
      this.buildWorkspaceRoutingContext(),
    );
    for (const decision of routerDecisions) {
      if (decision.sessionId === sender.id) continue;
      const targetSession = sessionsById.get(decision.sessionId);
      if (targetSession && targetSession.desiredState === "running") {
        effectiveRecipients.set(targetSession.id, targetSession);
      }
    }

    const deliveredIds: string[] = [];
    const queuedIds: string[] = [];

    for (const recipient of effectiveRecipients.values()) {
      const wakeupEvent: WakeupEvent = {
        id: randomUUID(),
        threadId,
        channel: resolvedChannel,
        reason: "mention",
        summary: formattedText.slice(0, 140),
        author: authorLabel,
        messageId: postedMessageId,
        messages: [
          {
            id: postedMessageId,
            author: authorLabel,
            createdAt: postedCreatedAt,
            text: formattedText,
          },
        ],
        receivedAt: postedCreatedAt,
      };

      const delivery = await this.sendWakeupToSession(
        recipient.id,
        wakeupEvent,
        undefined,
        mirrorLocalRoot,
      );
      if (
        delivery.delivered ||
        delivery.alreadyClaimed === "delivered" ||
        delivery.alreadyClaimed === "delivering"
      ) {
        deliveredIds.push(recipient.id);
      } else if (delivery.queued || delivery.alreadyClaimed === "queued") {
        queuedIds.push(recipient.id);
      }

      if (this.isSessionQuotaPaused(recipient.id)) {
        void this.maybeNotifyTeamForIncomingTask(recipient, {
          originThreadId: threadId,
          taskSummary: rawText,
        });
      }
    }

    return {
      threadId,
      messageId: postedMessageId,
      channel: resolvedChannel,
      deliveredIds,
      queuedIds,
    };
  }

  async agentSend(params: AgentSendParams): Promise<AgentSendResult> {
    const text = params.message.trim();
    if (!text) throw new Error("Message cannot be empty.");

    const sender = params.senderSessionId
      ? this.getMergedSessions().find((s) => s.id === params.senderSessionId)
      : undefined;
    if (sender?.kind === "work") {
      throw new Error("Ephemeral work sessions cannot send peer messages.");
    }

    const resolved = this.resolvePeerSession(params.target, sender);
    if (!resolved) {
      // Allow `hq2 send <team-name> "<msg>"` shorthand to message an entire team
      const teamQuery = params.target.trim().replace(/^(?:team:|#hq\/|#)/i, "").toLowerCase();
      const matchedTeam = this.getMergedTeams().find(
        (t) => t.id.toLowerCase() === teamQuery || t.name.toLowerCase() === teamQuery,
      );
      if (matchedTeam) {
        if (sender) {
          const resolution = this.resolveAgentSendThread(sender, matchedTeam, params.threadId);
          if (resolution.mode === "standalone-direct") {
            throw new Error(`Unable to resolve channel thread for team "${matchedTeam.name}".`);
          }
          if (!this.boardRouter.tryConsumeChatterBudget(`broadcast:${matchedTeam.boardChannel}`)) {
            return {
              delivered: false,
              queued: false,
              recipientId: matchedTeam.id,
              recipientLabel: `team ${matchedTeam.name} (0 members)`,
              chatterBlocked: true,
            };
          }
          const recipients = this.getMergedSessions().filter(
            (s) =>
              s.desiredState === "running" &&
              s.kind !== "work" &&
              s.kind !== "assistant" &&
              s.teamId === matchedTeam.id &&
              s.id !== sender.id,
          );
          const formattedText = this.formatTeamReplyText(text, matchedTeam);
          const fallbackChannel =
            resolution.mode === "thread" && !resolution.explicit && sender.activeBoardChannel
              ? sender.activeBoardChannel
              : matchedTeam.boardChannel;
          const sent = await this.deliverAgentChannelReply({
            sender,
            recipients,
            rawText: text,
            formattedText,
            resolution,
            fallbackChannel,
          });
          const total = sent.deliveredIds.length + sent.queuedIds.length;
          return {
            delivered: sent.deliveredIds.length > 0,
            queued: sent.deliveredIds.length === 0 && sent.queuedIds.length > 0,
            recipientId: matchedTeam.id,
            recipientLabel: `team ${matchedTeam.name} (${total} member${total === 1 ? "" : "s"})`,
            boardThreadId: sent.threadId,
            boardMessageId: sent.messageId,
          };
        }
        const bres = await this.agentBroadcast({
          senderSessionId: params.senderSessionId,
          teamId: matchedTeam.id,
          message: text,
        });
        const total = bres.deliveredIds.length + bres.queuedIds.length;
        return {
          delivered: bres.deliveredIds.length > 0,
          queued: bres.deliveredIds.length === 0 && bres.queuedIds.length > 0,
          recipientId: matchedTeam.id,
          recipientLabel: `team ${matchedTeam.name} (${total} member${total === 1 ? "" : "s"})`,
          boardThreadId: bres.boardThreadId,
          chatterBlocked: bres.chatterBlocked,
        };
      }
      throw new Error(
        `Peer or team "${params.target}" not found. Run \`hq2 peers\` to see active teams and agents.`,
      );
    }

    const recipient = resolved.session;
    if (sender && recipient.id === sender.id) {
      throw new Error("Cannot send a message to yourself.");
    }
    if (recipient.desiredState !== "running") {
      throw new Error(
        `Peer "${this.formatSessionPeerLabel(recipient)}" is currently stopped.`,
      );
    }

    const recipientLabel = this.formatSessionPeerLabel(recipient);

    // Agent-to-agent sends route onto the channel as thread replies (never hidden DMs or stray root posts).
    if (sender) {
      const teams = this.getMergedTeams();
      const senderTeam = sender.teamId ? teams.find((t) => t.id === sender.teamId) : undefined;
      const recipientTeam = recipient.teamId
        ? teams.find((t) => t.id === recipient.teamId)
        : undefined;
      const destinationTeam = recipientTeam ?? senderTeam;
      const resolution = this.resolveAgentSendThread(sender, destinationTeam, params.threadId);

      // Anti-loop chatter circuit breaker (checked after thread resolution so rejected ambiguous calls don't burn budget)
      const pairKey = `direct:${[sender.id, recipient.id].sort().join(":")}`;
      if (!this.boardRouter.tryConsumeChatterBudget(pairKey)) {
        return {
          delivered: false,
          queued: false,
          recipientId: recipient.id,
          recipientLabel,
          recipientProfile: recipient.boardProfile,
          chatterBlocked: true,
        };
      }

      if (resolution.mode !== "standalone-direct") {
        const formattedText = this.formatAddressedReplyText(text, recipient);
        const fallbackChannel =
          resolution.mode === "thread" && !resolution.explicit && sender.activeBoardChannel
            ? sender.activeBoardChannel
            : (destinationTeam?.boardChannel ?? "general");
        const sent = await this.deliverAgentChannelReply({
          sender,
          recipients: [recipient],
          rawText: text,
          formattedText,
          resolution,
          fallbackChannel,
        });
        return {
          delivered: sent.deliveredIds.length > 0,
          queued: sent.deliveredIds.length === 0 && sent.queuedIds.length > 0,
          recipientId: recipient.id,
          recipientLabel,
          recipientProfile: recipient.boardProfile,
          boardThreadId: sent.threadId,
          boardMessageId: sent.messageId,
        };
      }
    }

    // Human operator sends (and standalone-to-standalone direct sends with no team & no active thread)
    const senderLabel = sender
      ? `${this.formatSessionPeerLabel(sender)}${sender.boardProfile ? ` (@${sender.boardProfile})` : ""}`
      : "operator";
    const replyHandle = sender
      ? sender.boardProfile
        ? `@${sender.boardProfile}`
        : this.formatSessionPeerLabel(sender)
      : null;

    const formattedPrompt = replyHandle
      ? `Message from ${senderLabel}:\n${text}\n\n(If a reply is needed, run: \`hq2 send ${replyHandle} "<reply>"\`)`
      : `Message from operator:\n${text}`;

    // Best-effort mirror to Vercel Board for human operator sends when configured
    let boardThreadId: string | undefined;
    if (!sender && params.mirrorToBoard !== false && this.boardRouter.getResolvedTarget().configured) {
      const teams = this.getMergedTeams();
      const recipientTeam = recipient.teamId
        ? teams.find((t) => t.id === recipient.teamId)
        : undefined;
      const mirrorChannel = recipientTeam?.boardChannel ?? "hq/messages";
      const mentionPrefix = recipient.boardProfile
        ? `@hq2/${recipient.boardProfile}: `
        : `@${recipient.name}: `;
      try {
        const posted = await this.boardRouter.postMessage({
          channel: mirrorChannel,
          text: `${mentionPrefix}${text}`,
          asProfile: "hq2",
          noSync: true,
        });
        if (posted?.id) {
          boardThreadId = posted.id;
          this.boardRouter.seedSeenMessageIds([posted.id]);
          this.broadcast({
            type: "board.activity",
            channel: posted.channel || mirrorChannel,
            threadId: posted.id,
          });
        }
      } catch {
        // Non-fatal if Board is temporarily unreachable
      }
    }

    // Remote recipient: forward via RemoteHostProxy
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      await proxy.call("session.sendInput", {
        target: recipient.id,
        input: formattedPrompt,
        options: {
          literal: true,
          enter: true,
          // Operator sends become a durable direct turn on the remote daemon (Batch H N1b).
          ...(!sender ? { directTurnSummary: text } : {}),
        },
      });
      return {
        delivered: true,
        queued: false,
        recipientId: recipient.id,
        recipientLabel,
        recipientProfile: recipient.boardProfile,
        boardThreadId,
      };
    }

    // If human is currently attached to recipient's interactive PTY, hold until detach
    if (recipient.attachedClients > 0) {
      coalesceWakeup(recipient.queuedWakeups, {
        id: randomUUID(),
        threadId: boardThreadId ?? "direct",
        channel: "direct",
        reason: "mention",
        summary: text.slice(0, 140),
        author: sender?.boardProfile ?? "operator",
        receivedAt: new Date().toISOString(),
      });
      this.saveState();
      this.broadcast({ type: "session.updated", session: recipient });
      return {
        delivered: false,
        queued: true,
        recipientId: recipient.id,
        recipientLabel,
        recipientProfile: recipient.boardProfile,
        boardThreadId,
      };
    }

    const quotaPaused = this.isSessionQuotaPaused(recipient.id);
    if (quotaPaused && recipient.runtimeMode !== "protocol") {
      coalesceWakeup(recipient.queuedWakeups, {
        id: randomUUID(),
        threadId: boardThreadId ?? "direct",
        channel: "direct",
        reason: "mention",
        summary: text.slice(0, 140),
        author: sender?.boardProfile ?? "operator",
        receivedAt: new Date().toISOString(),
      });
      this.saveState();
      this.broadcast({ type: "session.updated", session: recipient });
      void this.maybeNotifyTeamForIncomingTask(recipient, {
        originThreadId: boardThreadId,
        taskSummary: text,
      });
      return {
        delivered: false,
        queued: true,
        recipientId: recipient.id,
        recipientLabel,
        recipientProfile: recipient.boardProfile,
        boardThreadId,
      };
    }

    const willQueue =
      quotaPaused ||
      (recipient.runtimeMode === "protocol" && this.protocolManager.isBusy(recipient.id));
    await this.sendInputToSession(recipient.id, formattedPrompt, {
      literal: true,
      enter: true,
      source: {
        kind: "peer",
        label: sender ? sender.name : "peer",
      },
      // Operator `hq2 send` (no sender session) is a durable direct turn (Batch H N1b).
      ...(!sender ? { directTurnSummary: text } : {}),
    });

    if (quotaPaused) {
      void this.maybeNotifyTeamForIncomingTask(recipient, {
        originThreadId: boardThreadId,
        taskSummary: text,
      });
    }

    return {
      delivered: !willQueue,
      queued: willQueue,
      recipientId: recipient.id,
      recipientLabel,
      recipientProfile: recipient.boardProfile,
      boardThreadId,
    };
  }

  async agentBroadcast(params: AgentBroadcastParams): Promise<AgentBroadcastResult> {
    const text = params.message.trim();
    if (!text) throw new Error("Broadcast message cannot be empty.");

    const sender = params.senderSessionId
      ? this.getMergedSessions().find((s) => s.id === params.senderSessionId)
      : undefined;
    if (sender?.kind === "work") {
      throw new Error("Ephemeral work sessions cannot broadcast to teams or channels.");
    }
    const teams = this.getMergedTeams();
    let targetTeam: Team | undefined;
    if (params.teamId) {
      const q = params.teamId.trim().replace(/^(?:team:|#hq\/|#)/i, "").toLowerCase();
      targetTeam = teams.find(
        (t) => t.id.toLowerCase() === q || t.name.toLowerCase() === q,
      );
      if (!targetTeam) {
        throw new Error(
          `Team "${params.teamId}" not found. Run \`hq2 peers\` to see active teams.`,
        );
      }
    } else if (sender?.teamId) {
      targetTeam = teams.find((t) => t.id === sender.teamId);
    }

    if (!targetTeam && !params.channel?.trim()) {
      throw new Error(
        "No target team specified. Pass `--team <team>` (or `--channel <channel>`) to broadcast.",
      );
    }

    const channel = normalizeChannel(
      params.channel ?? targetTeam?.boardChannel ?? "general",
    );

    if (sender && !this.boardRouter.tryConsumeChatterBudget(`broadcast:${channel}`)) {
      return {
        channel,
        deliveredIds: [],
        queuedIds: [],
        chatterBlocked: true,
      };
    }

    let boardThreadId: string | undefined;
    if (this.boardRouter.getResolvedTarget().configured) {
      try {
        const posted = await this.boardRouter.postMessage({
          channel,
          text,
          asProfile: sender?.boardProfile ?? "hq2",
        });
        if (posted?.id) {
          boardThreadId = posted.id;
          this.boardRouter.seedSeenMessageIds([posted.id]);
          this.broadcast({ type: "board.activity", channel, threadId: posted.id });
        }
      } catch {
        // Non-fatal
      }
    }

    const recipients = this.getMergedSessions().filter((s) => {
      if (s.desiredState !== "running") return false;
      if (s.kind === "work" || s.kind === "assistant") return false;
      if (sender && s.id === sender.id) return false;
      if (targetTeam) return s.teamId === targetTeam.id;
      return false;
    });

    const senderLabel = sender
      ? `${this.formatSessionPeerLabel(sender)}${sender.boardProfile ? ` (@${sender.boardProfile})` : ""}`
      : "operator";
    const prompt = boardThreadId
      ? `Team broadcast from ${senderLabel} in #${channel} (thread ${boardThreadId}):\n${text}`
      : `Team broadcast from ${senderLabel} in #${channel}:\n${text}`;

    const deliveredIds: string[] = [];
    const queuedIds: string[] = [];

    for (const r of recipients) {
      if (r.host !== "local" && r.host !== this.hostAlias) {
        const proxy = this.remoteProxies.get(r.host);
        if (proxy) {
          await proxy
            .call("session.sendInput", {
              target: r.id,
              input: prompt,
              options: { literal: true, enter: true },
            })
            .then(() => deliveredIds.push(r.id))
            .catch(() => {});
        }
        continue;
      }
      if (r.attachedClients > 0) {
        queuedIds.push(r.id);
        continue;
      }
      const busy = r.runtimeMode === "protocol" && this.protocolManager.isBusy(r.id);
      await this.sendInputToSession(r.id, prompt, {
        literal: true,
        enter: true,
        source: {
          kind: "peer",
          label: sender ? sender.name : "broadcast",
          channel,
        },
      });
      if (busy) queuedIds.push(r.id);
      else deliveredIds.push(r.id);
    }

    return { channel, deliveredIds, queuedIds, boardThreadId };
  }

  async agentDecision(params: AgentDecisionParams): Promise<AgentDecisionResult> {
    const question = params.question.trim();
    if (!question) throw new Error("Decision question cannot be empty.");

    const sender = params.senderSessionId
      ? this.getMergedSessions().find((s) => s.id === params.senderSessionId)
      : undefined;
    if (sender?.kind === "work") {
      throw new Error("Ephemeral work sessions cannot post decisions to the Board.");
    }
    const team = params.teamName
      ? this.getMergedTeams().find((t) => t.name === params.teamName || t.id === params.teamName)
      : sender?.teamId
        ? this.getMergedTeams().find((t) => t.id === sender.teamId)
        : undefined;

    const fullText = params.context?.trim()
      ? `${question}\n\nContext:\n${params.context.trim()}`
      : question;

    // Spec §8 / Meir #390: raise decisions in the team's conversation (and Activity) instead of
    // requiring `#decisions` as a separate user surface.
    const targetChannel = team?.boardChannel ?? "decisions";
    const labels: Record<string, string> = { status: "open", request: "decision" };
    if (team) labels.team = team.name;

    if (!this.boardRouter.getResolvedTarget().configured) {
      if (sender && !sender.teamId) {
        const convId = standaloneConversationId(sender.id);
        const local = this.workspaceStore.appendLocalMessage(convId, {
          channel: convId,
          text: fullText,
          by: { profile: sender.boardProfile ?? sender.name, name: sender.name },
          labels,
        });
        this.workspaceStore.recordDecisionThreadAuthor(local.id, sender.boardProfile ?? sender.name);
        this.trackAnalytics({
          type: "request.lifecycle",
          stage: "appeared",
          requestKind: "decision",
          sessionId: sender.id,
          teamId: sender.teamId,
          threadId: local.id,
          harness: sender.harness,
        });
        this.broadcastSnapshot();
        return { channel: convId, threadId: local.id, posted: true };
      }
      throw new Error(
        "Vercel Board is not configured yet. Ask the user directly or configure Board via `hq2 board setup`.",
      );
    }

    const posted = await this.boardRouter.postMessage({
      channel: targetChannel,
      text: fullText,
      asProfile: sender?.boardProfile ?? "hq2",
      labels,
    });
    if (posted?.id) {
      this.workspaceStore.recordDecisionThreadAuthor(posted.id, sender?.boardProfile ?? "hq2");
      this.boardRouter.seedSeenMessageIds([posted.id]);
      this.trackAnalytics({
        type: "request.lifecycle",
        stage: "appeared",
        requestKind: "decision",
        sessionId: sender?.id,
        teamId: team?.id,
        threadId: posted.id,
        harness: sender?.harness,
      });
      this.broadcast({ type: "board.activity", channel: targetChannel, threadId: posted.id });
    }
    return {
      channel: targetChannel,
      threadId: posted?.id,
      posted: Boolean(posted),
    };
  }

  // --- User Notifications (`hq2 notify`) ---

  private hasPendingNotificationAuthForSession(sessionId: string): boolean {
    for (const req of this.pendingNotificationAuth.values()) {
      if (req.sessionId === sessionId) return true;
    }
    return false;
  }

  getNotificationStatus(): NotificationStatusSnapshot {
    const cfg = this.notificationService.getConfig();
    const teamsById = new Map(this.getMergedTeams().map((t) => [t.id, t]));
    const authorizedSessions = this.getMergedSessions()
      .filter((s) => s.notificationsAllowed === true)
      .map((s) => {
        const team = s.teamId ? teamsById.get(s.teamId) : undefined;
        return {
          id: s.id,
          name: s.name,
          label: this.formatSessionPeerLabel(s),
          team: team?.name,
        };
      });

    return {
      configured: this.notificationService.isConfigured(),
      enabled: this.notificationService.isEnabled(),
      provider: cfg?.ntfy?.topic ? "ntfy" : undefined,
      server: cfg?.ntfy?.topic ? normalizeNtfyServer(cfg.ntfy.server) : undefined,
      topic: cfg?.ntfy?.topic,
      hasToken: Boolean(cfg?.ntfy?.token?.trim()),
      macosBanner: this.notificationService.isMacosBannerEnabled(),
      maxPerHour: this.notificationService.getMaxPerHour(),
      authorizedSessions,
      pendingRequests: [...this.pendingNotificationAuth.values()],
      recent: this.notificationService.getRecentLog(),
    };
  }

  setupNotifications(params: {
    topic?: string;
    server?: string;
    token?: string;
    macosBanner?: boolean;
    maxPerHour?: number;
    enabled?: boolean;
  }): NotificationStatusSnapshot {
    const paths = getHq2Paths(this.hq2Home);
    const existingGlobal = readJsonFile<Hq2Config>(paths.configPath) ?? {};
    const prev = existingGlobal.notifications;
    const topic =
      params.topic?.trim() || prev?.ntfy?.topic?.trim() || generateNtfyTopic();
    const server = params.server !== undefined
      ? normalizeNtfyServer(params.server)
      : normalizeNtfyServer(prev?.ntfy?.server);
    const token = params.token !== undefined
      ? params.token.trim() || undefined
      : prev?.ntfy?.token;

    const nextNotifications = {
      enabled: params.enabled ?? prev?.enabled ?? true,
      provider: "ntfy" as const,
      ntfy: {
        server,
        topic,
        ...(token ? { token } : {}),
      },
      macosBanner: params.macosBanner ?? prev?.macosBanner ?? true,
      rateLimit: {
        maxPerHour: params.maxPerHour ?? prev?.rateLimit?.maxPerHour ?? 5,
      },
    };

    saveGlobalHq2Config(
      {
        ...existingGlobal,
        notifications: nextNotifications,
      },
      this.hq2Home,
    );
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.notificationService.setConfig(this.config.notifications);
    this.log("info", `Configured ntfy notifications (server=${server}, macosBanner=${nextNotifications.macosBanner})`);
    this.broadcastSnapshot();
    return this.getNotificationStatus();
  }

  setNotificationsAllowed(
    target: string,
    allowed: boolean,
  ): { updatedSessions: Array<{ id: string; label: string }>; allowed: boolean } {
    const clean = target.trim();
    if (!clean) throw new Error("Target agent or team name is required.");

    const teamQuery = clean.replace(/^(?:team:|#hq\/|#)/i, "").toLowerCase();
    const matchedTeam = this.state.teams.find(
      (t) => t.id.toLowerCase() === teamQuery || t.name.toLowerCase() === teamQuery,
    );

    let targets: AgentSession[];
    if (matchedTeam) {
      targets = this.state.sessions.filter(
        (s) => s.teamId === matchedTeam.id && s.kind !== "assistant" && s.kind !== "work",
      );
      if (targets.length === 0) {
        throw new Error(`Team "${matchedTeam.name}" has no sessions.`);
      }
    } else {
      const resolved = this.resolvePeerSession(clean) ?? this.findSession(clean);
      if (!resolved) {
        throw new Error(
          `Agent or team "${target}" not found. Run \`hq2 peers\` to see active teams and agents.`,
        );
      }
      if (resolved.remoteHost) {
        throw new Error(
          `Remote host notification authorization for "${target}" is not supported yet.`,
        );
      }
      targets = [resolved.session];
    }

    const updatedSessions: Array<{ id: string; label: string }> = [];
    for (const s of targets) {
      s.notificationsAllowed = allowed ? true : undefined;
      updatedSessions.push({ id: s.id, label: this.formatSessionPeerLabel(s) });

      // Resolve any in-flight interactive approval request for this session immediately
      for (const req of [...this.pendingNotificationAuth.values()]) {
        if (req.sessionId === s.id) {
          this.respondNotificationAuth({
            requestId: req.id,
            decision: allowed ? "allow" : "deny",
          });
        }
      }
    }

    this.saveState();
    this.broadcastSnapshot();
    this.log(
      "info",
      `${allowed ? "Authorized" : "Revoked"} user notifications for: ${updatedSessions.map((u) => u.label).join(", ")}`,
    );
    return { updatedSessions, allowed };
  }

  respondNotificationAuth(params: {
    requestId?: string;
    sessionId?: string;
    decision: "allow" | "deny";
  }): { ok: boolean; sessionId?: string; decision: "allow" | "deny" } {
    let pending: PendingNotificationAuthRequest | undefined;
    if (params.requestId) {
      pending = this.pendingNotificationAuth.get(params.requestId);
    } else if (params.sessionId) {
      for (const req of this.pendingNotificationAuth.values()) {
        if (req.sessionId === params.sessionId) {
          pending = req;
          break;
        }
      }
    }
    if (!pending) {
      return { ok: false, decision: params.decision };
    }

    this.pendingNotificationAuth.delete(pending.id);
    const waiter = this.notificationAuthWaiters.get(pending.id);
    this.notificationAuthWaiters.delete(pending.id);

    const session = this.state.sessions.find((s) => s.id === pending!.sessionId);
    const reqMs = Date.parse(pending.requestedAt);
    this.trackAnalytics({
      type: "request.lifecycle",
      stage: "answered",
      requestKind: "notify_auth",
      outcome: params.decision,
      waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
      sessionId: pending.sessionId,
      teamId: session?.teamId,
      harness: session?.harness,
    });
    if (session) {
      if (params.decision === "allow") {
        session.notificationsAllowed = true;
      }
      if (session.status === "waiting_for_input") {
        session.status = this.protocolManager.isBusy(session.id) ? "working" : "completed";
        session.statusDetail = undefined;
      }
      session.lastActivityAt = new Date().toISOString();
      this.saveState();
    }

    this.updateWaitingBanner();
    this.broadcastSnapshot();
    waiter?.(params.decision);
    return { ok: true, sessionId: pending.sessionId, decision: params.decision };
  }

  private async requestNotificationAuthorization(
    session: AgentSession,
    params: {
      title?: string;
      message: string;
      priority: NotificationPriority;
      timeoutMs?: number;
    },
  ): Promise<"allow" | "deny" | "timeout"> {
    const req: PendingNotificationAuthRequest = {
      id: randomUUID(),
      sessionId: session.id,
      agentLabel: this.formatSessionPeerLabel(session),
      agentName: session.name,
      title: params.title?.trim() || undefined,
      message: params.message.slice(0, 220),
      priority: params.priority,
      requestedAt: new Date().toISOString(),
    };
    this.pendingNotificationAuth.set(req.id, req);
    this.trackAnalytics({
      type: "request.lifecycle",
      stage: "appeared",
      requestKind: "notify_auth",
      sessionId: session.id,
      teamId: session.teamId,
      harness: session.harness,
    });

    session.status = "waiting_for_input";
    session.statusDetail = `Authorize notifications (${req.agentName})`;
    session.lastActivityAt = req.requestedAt;
    session.lastMessageAt = req.requestedAt;
    this.saveState();
    this.updateWaitingBanner();
    this.broadcast({ type: "session.updated", session });
    this.broadcastSnapshot();
    this.log("info", `Queued one-time notification approval request for ${req.agentLabel}`);

    const timeoutMs = params.timeoutMs ?? 10 * 60_000;
    return await new Promise<"allow" | "deny" | "timeout">((resolveReq) => {
      const timer = setTimeout(() => {
        if (this.pendingNotificationAuth.has(req.id)) {
          this.pendingNotificationAuth.delete(req.id);
          this.notificationAuthWaiters.delete(req.id);
          if (session.status === "waiting_for_input") {
            session.status = this.protocolManager.isBusy(session.id) ? "working" : "completed";
            session.statusDetail = undefined;
            this.saveState();
          }
          this.updateWaitingBanner();
          const reqMs = Date.parse(req.requestedAt);
          this.trackAnalytics({
            type: "request.lifecycle",
            stage: "answered",
            requestKind: "notify_auth",
            outcome: "timeout",
            waitMs: Number.isFinite(reqMs) ? Math.max(0, Date.now() - reqMs) : undefined,
            sessionId: session.id,
            teamId: session.teamId,
            harness: session.harness,
          });
          this.broadcastSnapshot();
          resolveReq("timeout");
        }
      }, timeoutMs);
      timer.unref?.();

      this.notificationAuthWaiters.set(req.id, (decision) => {
        clearTimeout(timer);
        resolveReq(decision === "allow" ? "allow" : "deny");
      });
    });
  }

  async agentNotify(params: AgentNotifyParams): Promise<AgentNotifyResult> {
    const message = params.message.trim();
    if (!message) {
      throw new Error("Notification message cannot be empty.");
    }
    if (!this.notificationService.isConfigured()) {
      throw new Error(
        "User notifications are not configured yet. Run `hq2 notify setup` on your machine first.",
      );
    }

    const priority = normalizeNotificationPriority(params.priority);
    const sender = params.senderSessionId
      ? this.state.sessions.find((s) => s.id === params.senderSessionId)
      : undefined;

    if (params.senderSessionId && !sender) {
      throw new Error(`Unknown sender session "${params.senderSessionId}".`);
    }

    let authorizedNow = false;
    if (sender && sender.kind !== "assistant" && sender.notificationsAllowed !== true) {
      const decision = await this.requestNotificationAuthorization(sender, {
        title: params.title,
        message,
        priority,
        timeoutMs: params.authTimeoutMs,
      });
      if (decision === "deny") {
        return {
          sent: false,
          denied: true,
          error: `Notification permission denied by user for ${this.formatSessionPeerLabel(sender)}.`,
        };
      }
      if (decision === "timeout") {
        return {
          sent: false,
          timedOut: true,
          error: `Timed out waiting for one-time notification approval in the hq2 TUI (user can also pre-authorize with \`hq2 notify allow ${this.formatSessionPeerLabel(sender)}\`).`,
        };
      }
      authorizedNow = true;
    }

    if (sender && !this.notificationService.checkRateLimit(sender.id, priority)) {
      const cap = this.notificationService.getMaxPerHour();
      return {
        sent: false,
        rateLimited: true,
        error: `Notification rate limit reached for ${this.formatSessionPeerLabel(sender)} (${cap}/hour).`,
      };
    }

    const senderLabel = sender ? this.formatSessionPeerLabel(sender) : "hq2";
    const { entry } = await this.notificationService.deliver({
      senderSessionId: sender?.id,
      senderLabel,
      title: params.title,
      message,
      priority,
    });

    this.log(
      "info",
      `Sent notification via ntfy from ${senderLabel} (priority=${priority}, macos=${entry.macosDelivered})`,
    );
    this.broadcast({
      type: "notice",
      level: "info",
      text: `Notification sent from ${senderLabel}: ${message.slice(0, 80)}`,
    });

    return {
      sent: true,
      provider: "ntfy",
      macosDelivered: entry.macosDelivered,
      authorizedNow: authorizedNow || undefined,
    };
  }

  async agentNotifyRequest(params: AgentNotifyRequestParams): Promise<AgentNotifyRequestResult> {
    if (!this.notificationService.isConfigured()) {
      throw new Error(
        "User notifications are not configured yet. Ask the user to run `hq2 notify setup` first.",
      );
    }

    const sender = params.senderSessionId
      ? this.state.sessions.find((s) => s.id === params.senderSessionId)
      : undefined;

    if (!sender) {
      return {
        authorized: true,
        alreadyAuthorized: true,
        message: "Operator calls are already authorized to send notifications.",
      };
    }

    const label = this.formatSessionPeerLabel(sender);
    if (sender.kind === "assistant" || sender.notificationsAllowed === true) {
      return {
        authorized: true,
        alreadyAuthorized: true,
        message: `Notifications are already authorized for ${label}.`,
      };
    }

    const reason =
      params.reason?.trim() || "Send push notifications to the user when requested events occur";
    const decision = await this.requestNotificationAuthorization(sender, {
      title: "Pre-authorization request",
      message: reason,
      priority: "normal",
      timeoutMs: params.authTimeoutMs,
    });

    if (decision === "allow") {
      return {
        authorized: true,
        message: `Authorized — ${label} can now send notifications via \`hq2 notify "<message>"\` without prompting again.`,
      };
    }
    if (decision === "deny") {
      return {
        authorized: false,
        denied: true,
        message: `Notification pre-authorization denied by user for ${label}.`,
      };
    }
    return {
      authorized: false,
      timedOut: true,
      message: `Timed out waiting for notification approval in the hq2 TUI (user can also pre-authorize with \`hq2 notify allow ${label}\`).`,
    };
  }

  private getSystemPromptTemplate(name: string, repoRoot?: string): SystemPromptTemplate | undefined {
    const key = name.trim().toLowerCase();
    return this.listSystemPrompts(repoRoot).find((t) => t.name === key);
  }

  private async renderSystemPrompt(
    name: string,
    variables: Record<string, string | number | undefined>,
    options?: { repoRoot?: string; fallback?: string },
  ): Promise<string> {
    const tpl = this.getSystemPromptTemplate(name, options?.repoRoot);
    const body = tpl ? tpl.body : (options?.fallback ?? "");
    const rendered = renderSystemPromptBody(body, variables);
    const flatVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(variables)) {
      if (v !== undefined) flatVars[k] = String(v);
    }
    return await this.pluginHost.applyPromptTransforms({
      kind: "system",
      name: name.trim().toLowerCase(),
      text: rendered,
      variables: flatVars,
      repoRoot: options?.repoRoot,
    });
  }

  private async renderTeamTemplateWithTransforms(
    template: TeamTemplate,
    rawCtx: RenderTemplateContext,
    options?: { midFlightJoiner?: boolean; repoRoot?: string },
  ): Promise<RenderedAgentPrompt> {
    // `{{team.roster}}` always reflects the team's current members (or, while a team is
    // being created, its full planned roster) so re-renders pick up roster changes.
    const rosterTeam =
      rawCtx.team.roster === undefined
        ? this.state.teams.find((t) => t.name === rawCtx.team.name)
        : undefined;
    const ctx: RenderTemplateContext = rosterTeam
      ? { ...rawCtx, team: { ...rawCtx.team, roster: this.formatCurrentTeamRoster(rosterTeam) } }
      : rawCtx;
    const joinTpl = this.getSystemPromptTemplate("join-team", options?.repoRoot);
    const fallbackTpl = this.getSystemPromptTemplate("join-team-fallback", options?.repoRoot);
    const base = renderTeamTemplateForAgent(template, ctx, {
      midFlightJoiner: options?.midFlightJoiner,
      joinTeamBody: joinTpl?.body,
      fallbackBody: fallbackTpl?.body,
    });
    const flatVars: Record<string, string> = {
      "team.name": ctx.team.name,
      "team.channel": ctx.team.channel,
      "team.baseRef": ctx.team.baseRef,
      "team.roster": ctx.team.roster ?? "",
      "agent.name": ctx.agent.name,
      "agent.role": ctx.agent.role ?? "",
      "agent.profile": ctx.agent.profile,
      "agent.branch": ctx.agent.branch,
      "agent.host": ctx.agent.host,
      "agent.cwd": ctx.agent.cwd,
      "agent.harness": ctx.agent.harness,
      "repo.name": ctx.repo.name,
      "repo.root": ctx.repo.root,
      "board.flags": ctx.board.flags,
      task: ctx.task?.trim() ?? "",
    };
    const [persistentRules, initialPrompt] = await Promise.all([
      this.pluginHost.applyPromptTransforms({
        kind: "team",
        name: template.name,
        section: "persistentRules",
        text: base.persistentRules,
        variables: flatVars,
        repoRoot: options?.repoRoot,
      }),
      this.pluginHost.applyPromptTransforms({
        kind: "team",
        name: template.name,
        section: "initialPrompt",
        text: base.initialPrompt,
        variables: flatVars,
        repoRoot: options?.repoRoot,
      }),
    ]);
    // Templates that already interpolate `{{team.roster}}` list the roster themselves.
    const rosterBlock =
      rosterTeam && !/\{\{\s*team\.roster\s*\}\}/.test(template.sharedSection)
        ? this.liveTeamRosterBlock(rosterTeam)
        : "";
    return {
      persistentRules: rosterBlock ? `${persistentRules.trim()}\n\n${rosterBlock}` : persistentRules,
      initialPrompt,
    };
  }

  private resolveLocalConversationTarget(
    channelOrRef: string,
  ): { conversationId: string; channel: string } | null {
    const raw = channelOrRef.trim();
    if (!raw) return null;
    const cleaned = raw.replace(/^#/, "");
    const lower = cleaned.toLowerCase();

    if (cleaned.startsWith("standalone:")) {
      return { conversationId: cleaned, channel: cleaned };
    }

    const allTeams = this.getMergedTeams();
    const allGroups = this.workspaceStore.getState().groups;

    if (lower.startsWith("team:")) {
      const ref = cleaned.slice("team:".length).trim();
      const refLower = ref.toLowerCase();
      const team = allTeams.find(
        (t) =>
          t.id === ref ||
          t.id.toLowerCase() === refLower ||
          t.name.toLowerCase() === refLower,
      );
      return team ? { conversationId: teamConversationId(team.id), channel: team.boardChannel } : null;
    }

    if (lower.startsWith("group:")) {
      const ref = cleaned.slice("group:".length).trim();
      const refLower = ref.toLowerCase();
      const group = allGroups.find(
        (g) =>
          g.id === ref ||
          g.id.toLowerCase() === refLower ||
          g.name.toLowerCase() === refLower,
      );
      return group
        ? { conversationId: groupConversationId(group.id), channel: group.boardChannel }
        : null;
    }

    const norm = normalizeChannel(cleaned);
    const hqNorm = norm.startsWith("hq/") ? norm : `hq/${norm}`;

    const matchedTeam = allTeams.find((t) => {
      const teamCh = normalizeChannel(t.boardChannel);
      return (
        teamCh === norm ||
        teamCh === hqNorm ||
        t.name.toLowerCase() === norm ||
        t.id === cleaned
      );
    });
    if (matchedTeam) {
      return {
        conversationId: teamConversationId(matchedTeam.id),
        channel: matchedTeam.boardChannel,
      };
    }

    const matchedGroup = allGroups.find((g) => {
      const groupCh = normalizeChannel(g.boardChannel);
      return (
        groupCh === norm ||
        groupCh === hqNorm ||
        g.name.toLowerCase() === norm ||
        g.id === cleaned
      );
    });
    if (matchedGroup) {
      return {
        conversationId: groupConversationId(matchedGroup.id),
        channel: matchedGroup.boardChannel,
      };
    }

    return null;
  }

  private async postLocalBoardMessage(
    target: { conversationId: string; channel: string },
    text: string,
    labels?: Record<string, string>,
    options?: { asProfile?: string; callerSessionId?: string; idempotencyKey?: string },
  ) {
    if (
      this.workspaceStore.isGroupRemoved(target.conversationId) ||
      this.workspaceStore.isGroupRemoved(target.channel)
    ) {
      throw new Error("Group removed — cannot post to a removed group conversation.");
    }
    const cleanProfile = options?.asProfile?.trim().replace(/^@/, "");
    if (!cleanProfile) {
      const res = await this.sendLocalConversationPost({
        conversationId: target.conversationId,
        text,
        labels,
        idempotencyKey: options?.idempotencyKey,
      });
      return res.message;
    }
    const allSessions = this.getMergedSessions();
    const callerId = options?.callerSessionId?.trim();
    const authorSession =
      (callerId ? allSessions.find((s) => s.id === callerId) : undefined) ??
      allSessions.find((s) => s.boardProfile?.toLowerCase() === cleanProfile.toLowerCase()) ??
      allSessions.find((s) => s.name.toLowerCase() === cleanProfile.toLowerCase());
    const msg = this.workspaceStore.appendLocalMessage(target.conversationId, {
      channel: target.channel,
      text,
      labels,
      by: { profile: cleanProfile, name: authorSession?.name ?? cleanProfile },
      sessionId: authorSession?.id,
    });
    const hq2Delivery = await this.dispatchImmediateBoardWakeupsBounded(msg);
    this.recordThreadDeliveryAnalytics(msg.id, hq2Delivery, {
      isHuman: false,
      authorSession,
      createdAt: msg.createdAt,
    });
    this.broadcast({ type: "local.reply", conversationId: target.conversationId, message: msg });
    this.broadcast({ type: "board.activity", channel: target.channel, threadId: msg.id });
    this.broadcast({
      type: "board.message_posted",
      channel: target.channel,
      threadId: msg.id,
      message: msg,
      exportable: this.isBoardMessageExportable(msg),
    });
    this.broadcastSnapshot();
    return hq2Delivery ? { ...msg, hq2Delivery } : msg;
  }

  listBoardChannels(): Promise<string[]> {
    if (!this.boardRouter.getResolvedTarget().configured) {
      const channels = new Set<string>();
      for (const team of this.getMergedTeams()) {
        if (team.boardChannel) channels.add(normalizeChannel(team.boardChannel));
      }
      for (const group of this.workspaceStore.getState().groups) {
        if (group.boardChannel && !this.workspaceStore.isGroupRemoved(group.boardChannel)) {
          channels.add(normalizeChannel(group.boardChannel));
        }
      }
      return Promise.resolve([...channels].sort());
    }
    return this.boardRouter.listChannels();
  }

  listBoardThreads(
    channel?: string,
    options?: { fresh?: boolean; limit?: number; throwOnError?: boolean },
  ): Promise<BoardThreadSummary[]> {
    if (!this.boardRouter.getResolvedTarget().configured) {
      const trimmed = channel?.trim();
      if (trimmed) {
        const localTarget = this.resolveLocalConversationTarget(trimmed);
        if (localTarget) {
          return Promise.resolve(
            buildThreadSummaries(this.workspaceStore.getLocalMessages(localTarget.conversationId)),
          );
        }
        const norm = normalizeChannel(trimmed);
        const hqNorm = norm.startsWith("hq/") ? norm : `hq/${norm}`;
        const matchedMessages: BoardMessage[] = [];
        for (const [convId, store] of Object.entries(this.workspaceStore.getAllLocalConversations())) {
          if (this.workspaceStore.isGroupRemoved(convId)) continue;
          if (convId === trimmed) {
            matchedMessages.push(...store.messages);
            continue;
          }
          for (const msg of store.messages) {
            const msgCh = normalizeChannel(msg.channel);
            if (msgCh === norm || msgCh === hqNorm) {
              matchedMessages.push(msg);
            }
          }
        }
        return Promise.resolve(buildThreadSummaries(matchedMessages));
      }

      const allMessages: BoardMessage[] = [];
      for (const [convId, store] of Object.entries(this.workspaceStore.getAllLocalConversations())) {
        if (this.workspaceStore.isGroupRemoved(convId)) continue;
        if (/^team:.+:helpers$/.test(convId)) continue;
        allMessages.push(...store.messages);
      }
      return Promise.resolve(buildThreadSummaries(allMessages));
    }

    return this.boardRouter.listThreads({
      channel,
      fresh: options?.fresh,
      limit: options?.limit,
      throwOnError: options?.throwOnError,
    });
  }

  private async listBoardThreadsForPlugin(
    channel?: string,
    options?: { fresh?: boolean; limit?: number },
  ): Promise<BoardThreadSummary[]> {
    const cleanChannel = channel?.trim();
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : undefined;

    const results: BoardThreadSummary[] = [];
    const seenIds = new Set<string>();
    const addSummaries = (items: BoardThreadSummary[]) => {
      for (const item of items) {
        if (!item?.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        results.push(item);
      }
    };

    const isLocalOnlyChannel = Boolean(
      cleanChannel &&
        (cleanChannel.startsWith("team:") ||
          cleanChannel.startsWith("group:") ||
          cleanChannel.startsWith("standalone:")),
    );

    if (!isLocalOnlyChannel) {
      try {
        const hosted = await this.listBoardThreads(cleanChannel, {
          fresh: options?.fresh,
          limit,
        });
        addSummaries(hosted);
      } catch {
        // Hosted Board may be unconfigured; fall through to local team conversations
      }
    }

    const normChannel = cleanChannel?.replace(/^#+/, "").toLowerCase();
    const matchingTeamIds = normChannel
      ? new Set(
          this.getMergedTeams()
            .filter(
              (t) =>
                t.boardChannel.trim().replace(/^#+/, "").toLowerCase() === normChannel ||
                `team:${t.id}`.toLowerCase() === normChannel,
            )
            .map((t) => `team:${t.id}`.toLowerCase()),
        )
      : undefined;

    const localMessages: BoardMessage[] = [];
    for (const [convId, store] of Object.entries(this.workspaceStore.getAllLocalConversations())) {
      if (this.workspaceStore.isGroupRemoved(convId)) continue;
      const normConv = convId.trim().replace(/^#+/, "").toLowerCase();
      for (const msg of store.messages) {
        if (!cleanChannel) {
          localMessages.push(msg);
          continue;
        }
        const normMsgCh = msg.channel.trim().replace(/^#+/, "").toLowerCase();
        if (
          normConv === normChannel ||
          normMsgCh === normChannel ||
          (matchingTeamIds && (matchingTeamIds.has(normConv) || matchingTeamIds.has(normMsgCh)))
        ) {
          localMessages.push(msg);
        }
      }
    }
    if (localMessages.length > 0) {
      addSummaries(buildThreadSummaries(localMessages));
    }

    results.sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
    return limit !== undefined ? results.slice(0, limit) : results;
  }

  private isBoardMessageExportable(msg: BoardMessage, explicitNoSync?: boolean): boolean {
    if (explicitNoSync === true || msg.noSync === true) return false;
    if (msg.labels?.no_sync === "true" || msg.labels?.hq2_no_sync === "true") return false;
    const profile = msg.by?.profile?.trim().toLowerCase();
    if (profile === "hq2" && /^\[quota(?:\s+warning)?\]/i.test(msg.text.trim())) {
      return false;
    }
    return true;
  }

  private getDaemonEnv(): NodeJS.ProcessEnv {
    return this.envOverride ?? process.env;
  }

  hasJevKey(): boolean {
    return jevAvailable({
      env: this.getDaemonEnv(),
      runtimeEnv: this.runtimeForwardedEnv,
    });
  }

  /**
   * Accepts allow-listed Jev API key env vars (`TYPESAFE_API_KEY`, `JEV_API_KEY`) strictly in memory
   * over the local user-only socket. Never persists to disk, logs, analytics, or snapshots, and never
   * overwrites a key already present in `hq2d`'s own environment.
   */
  provideEnv(params?: { env?: Record<string, unknown> }): ProvideDaemonEnvResult {
    const allowed = pickForwardedJevEnv(params?.env ?? null);
    const entries = Object.entries(allowed);
    if (entries.length === 0) {
      return {
        accepted: false,
        mentionSuggestionsHasKey: this.hasJevKey(),
      };
    }
    if (this.hasJevKey()) {
      return {
        accepted: false,
        mentionSuggestionsHasKey: true,
      };
    }
    for (const [key, value] of entries) {
      this.runtimeForwardedEnv.set(key, value);
    }
    this.broadcastSnapshot();
    return {
      accepted: true,
      mentionSuggestionsHasKey: this.hasJevKey(),
    };
  }

  async suggestMention(params: SuggestMentionParams): Promise<MentionSuggestionResult | null> {
    try {
      if (!this.config.mentionSuggestions?.enabled) return null;
      if (!this.hasJevKey()) return null;
      const teamId = params.teamId?.trim();
      if (!teamId) return null;

      const allTeams = this.getMergedTeams();
      const team = allTeams.find((t) => t.id === teamId);
      if (!team) return null;

      const convId = params.conversationId?.trim() || teamConversationId(team.id);
      const getTeamMembers = () =>
        this.getMergedSessions().filter(
          (s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work",
        );

      const allSessions = this.getMergedSessions();
      const teamMembers = getTeamMembers();
      const teamHelpers = allSessions.filter((s) => s.kind === "work" && s.teamId === team.id);
      const pointPersonId = this.resolvePointPersonForConversation(convId).effective?.id;

      let threadMessages: BoardMessage[] = [];
      const tid = params.threadId?.trim();
      if (tid) {
        const ws = this.workspaceStore.getState();
        const isSettled = ws.settledDecisionIds.includes(tid);
        if (!isSettled && ws.decisionThreadAuthors?.[tid]) {
          return null;
        }
        let thread: BoardThread | null = null;
        try {
          if (tid.startsWith("local_")) {
            const found = this.workspaceStore.findLocalThread(tid);
            if (found) {
              const replies =
                found.thread.replies.length > 140
                  ? found.thread.replies.slice(-140)
                  : found.thread.replies;
              thread = {
                root: found.thread.root,
                replies,
                authoritative: true,
              };
            }
          } else {
            thread = this.boardRouter.getCachedThreadForSuggest(tid, { tail: 140 });
            if (!thread) {
              const inflight = this.boardRouter.getInFlightThreadRefresh(tid);
              if (inflight) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                  thread = await Promise.race([
                    inflight,
                    new Promise<null>((resolve) => {
                      timer = setTimeout(() => resolve(null), 350);
                      timer.unref?.();
                    }),
                  ]);
                } finally {
                  if (timer !== undefined) clearTimeout(timer);
                }
              }
            }
          }
        } catch {
          return null;
        }
        // Fail-closed for existing threads on cold-cache miss: never treat an unread
        // existing thread (possibly an open decision thread) as a brand-new opening post.
        if (!thread) {
          return null;
        }
        const rootReq = thread.root.labels?.request ?? thread.root.labels?.kind;
        if (
          !isSettled &&
          (rootReq === "decision" ||
            rootReq === "question" ||
            normalizeChannel(thread.root.channel) === "decisions")
        ) {
          return null;
        }
        threadMessages = [thread.root, ...thread.replies];
      }

      let recentThreads: BoardThreadSummary[] = [];
      try {
        const channelArg = team.boardChannel || convId;
        if (!this.boardRouter.getResolvedTarget().configured) {
          recentThreads = await this.listBoardThreads(channelArg, { limit: 25 });
        } else {
          recentThreads = this.boardRouter.getCachedThreadsForSuggest(channelArg, { limit: 25 });
        }
      } catch {
        // Best-effort channel thread summaries
      }

      const humanUsernames: string[] = [];
      if (this.cachedBoardAuth?.vercelUser) humanUsernames.push(this.cachedBoardAuth.vercelUser);
      if (this.cachedBoardAuth?.vercelUserId) humanUsernames.push(this.cachedBoardAuth.vercelUserId);

      return await suggestMentionWithJev({
        config: this.config.mentionSuggestions,
        env: this.getDaemonEnv(),
        runtimeEnv: this.runtimeForwardedEnv,
        team,
        allTeams,
        allSessions,
        teamMembers,
        getLiveTeamMembers: getTeamMembers,
        teamHelpers,
        recentThreads,
        threadMessages,
        pointPersonId,
        getLivePointPersonId: () => this.resolvePointPersonForConversation(convId).effective?.id,
        pairedHumanHandles: this.config.pairedHumanHandles,
        pairedHumanActorIds: this.config.pairedHumanActorIds,
        humanUsernames,
        draft: params.draft ?? "",
        fetchImpl: this.mentionSuggestFetch,
      });
    } catch {
      return null;
    }
  }

  readBoardThread(
    threadId: string,
    options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean; verifyChannel?: boolean },
  ): Promise<BoardThread | null> {
    if (threadId.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(threadId);
      if (!found) return Promise.resolve(null);
      let replies = found.thread.replies;
      let afterApplied = false;
      if (options?.after) {
        const idx = replies.findIndex((r) => r.id === options.after);
        if (idx >= 0) {
          replies = replies.slice(idx + 1);
          afterApplied = true;
        }
      }
      if (options?.tail && replies.length > options.tail) {
        replies = replies.slice(-options.tail);
      }
      return Promise.resolve({
        root: found.thread.root,
        replies,
        authoritative: true,
        ...(afterApplied ? { afterApplied: true } : {}),
      });
    }
    return this.boardRouter.readThread(threadId, options);
  }

  private async dispatchLocalPageCommentWake(
    conversationId: string,
    messageId: string,
    recipients: readonly string[],
  ): Promise<import("../shared/protocol.js").MessageDeliveryStatus | undefined> {
    const claimed = this.workspaceStore.claimLocalPageCommentWake(conversationId, messageId, recipients);
    if (claimed) return this.dispatchImmediateBoardWakeupsBounded(claimed);
  }

  private canResetChatterForPageComment(msg: BoardMessage): boolean {
    if (msg.labels?.hq2_page_notice !== "comment") return true;
    if (isPageAgentComment(msg)) return false;
    const ctx = this.buildWorkspaceRoutingContext();
    return isAuthorizedHumanMessage(msg, ctx.authorizedHumanIds, {
      requirePairedMatch: ctx.requireAuthorizedHuman,
      trustedSyncPrincipals: ctx.trustedSyncPrincipals,
    });
  }

  async replyBoardThread(
    threadId: string,
    text: string,
    options?: {
      asProfile?: string;
      after?: string;
      labels?: Record<string, string>;
      idempotencyKey?: string;
      /** Only set by the Page authority relay, never taken from Board RPC arguments. */
      pageComment?: PageCommentDelivery;
    },
  ) {
    // Local threads (`local_...`) stay local forever even if hosted Board is connected later (review 463)!
    if (threadId.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(threadId);
      if (!found) {
        throw new Error("Group removed or local thread not found.");
      }
      if (this.workspaceStore.isGroupRemoved(found.conversationId)) {
        throw new Error("Group removed — cannot reply to a removed group conversation.");
      }
      const cleanProfile = options?.asProfile?.trim().replace(/^@/, "");
      const isLocalHelperThread = this.state.sessions.some(
        (s) => s.kind === "work" && s.work?.helperThreadId === threadId,
      );
      if (
        !cleanProfile &&
        !options?.pageComment &&
        !isLocalHelperThread &&
        (found.conversationId.startsWith("team:") ||
          found.conversationId.startsWith("group:") ||
          found.conversationId.startsWith("standalone:"))
      ) {
        const localRes = await this.sendLocalConversationPost({
          conversationId: found.conversationId,
          threadId,
          text,
          labels: options?.labels,
        });
        this.broadcast({
          type: "local.reply",
          conversationId: found.conversationId,
          message: localRes.message,
        });
        return localRes.message;
      }
      const authorSession = cleanProfile
        ? this.getMergedSessions().find(
            (s) => s.boardProfile?.toLowerCase() === cleanProfile.toLowerCase(),
          )
        : undefined;
      const pageComment = options?.pageComment;
      if (pageComment && options.idempotencyKey) {
        const existing = this.workspaceStore.findLocalMessageByIdempotencyKey(
          found.conversationId, options.idempotencyKey,
        );
        if (existing) {
          if (existing.threadId !== threadId) throw new Error("Page delivery receipt belongs to another thread.");
          await this.dispatchLocalPageCommentWake(found.conversationId, existing.id, pageComment.agentActorIds);
          return existing;
        }
      }
      const msg = this.workspaceStore.appendLocalMessage(found.conversationId, {
        channel: found.thread.root.channel,
        threadId,
        parentId: threadId,
        text,
        labels: options?.labels,
        by: pageComment
          ? { id: pageComment.authorId, handle: pageComment.authorHandle, name: pageComment.authorHandle,
              ...(cleanProfile ? { profile: cleanProfile } : {}) }
          : cleanProfile ? { profile: cleanProfile, name: authorSession?.name ?? cleanProfile } : { name: "you" },
        ...(pageComment && options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        sessionId: pageComment?.authorSessionId ?? authorSession?.id,
      }, { trackPageCommentWake: Boolean(pageComment) });
      if (!cleanProfile && this.canResetChatterForPageComment(msg)) {
        await this.handleAuthorizedHumanChannelActivity(msg.channel);
      }
      if (authorSession && !options?.pageComment) {
        this.markThreadReplyPosted(threadId, authorSession.id);
      }
      const hq2Delivery = pageComment
        ? await this.dispatchLocalPageCommentWake(found.conversationId, msg.id, pageComment.agentActorIds)
        : await this.dispatchImmediateBoardWakeupsBounded(msg);
      await this.handleSingleHelperThreadMessage(msg);
      this.recordThreadDeliveryAnalytics(threadId, hq2Delivery, {
        isHuman: !cleanProfile && options?.pageComment?.authorKind !== "agent",
        authorSession,
        createdAt: msg.createdAt,
      });
      this.broadcast({ type: "local.reply", conversationId: found.conversationId, message: msg });
      this.broadcast({ type: "board.activity", channel: msg.channel, threadId });
      this.broadcast({
        type: "board.message_posted",
        channel: msg.channel,
        threadId,
        message: msg,
        exportable: this.isBoardMessageExportable(msg),
      });
      this.broadcastSnapshot();
      return hq2Delivery ? { ...msg, hq2Delivery } : msg;
    }

    const cleanProfile = options?.asProfile?.trim().replace(/^@/, "");
    // Bind this reply to the exact latest accepted input on `authorSession.activeAcceptedTurn`
    // BEFORE awaiting hosted Board I/O so a delayed acknowledgement never marks a newer steered
    // correction as answered (A106@3 #1).
    const preReplyAuthorSession = cleanProfile
      ? this.getMergedSessions().find(
          (s) => s.boardProfile?.toLowerCase() === cleanProfile.toLowerCase(),
        )
      : undefined;
    const cleanTidForCover = threadId.trim();
    const coveredInputId: string | null | undefined = preReplyAuthorSession
      ? preReplyAuthorSession.activeAcceptedTurn?.threadId === cleanTidForCover
        ? this.getLatestAcceptedInputId(preReplyAuthorSession.activeAcceptedTurn)
        : null
      : undefined;
    const preExistingInterruptedInputById = new Map<string, string>(
      (this.state.interruptedTurns ?? [])
        .filter((r) => !r.resolvedAt && r.threadId === cleanTidForCover)
        .map((r) => [r.id, r.latestSourceMessageId ?? r.sourceMessageId]),
    );

    if (!options?.pageComment && !this.boardRouter.hasThreadParticipants(threadId)) {
      await this.boardRouter.readThread(threadId, { tail: 20 }).catch(() => null);
    }
    const msg = await this.boardRouter.replyToThread({
      threadId,
      text,
      asProfile: options?.asProfile,
      after: options?.after,
      labels: options?.labels,
      idempotencyKey: options?.idempotencyKey,
      ...(options?.pageComment ? { noSync: true } : {}),
    });
    if (msg) {
      const origin = options?.pageComment?.threadBinding;
      if (origin && ((msg.threadId ?? msg.parentId) !== origin.threadId ||
          normalizeChannel(msg.channel) !== normalizeChannel(origin.source))) {
        throw new Error("Board receipt does not match the Page's originating thread.");
      }
      if (!cleanProfile && this.canResetChatterForPageComment(msg)) {
        await this.handleAuthorizedHumanChannelActivity(
          msg.channel || this.resolveChannelForThread(threadId),
        );
      }
      const hq2Delivery = await this.dispatchImmediateBoardWakeupsBounded(msg);
      await this.handleSingleHelperThreadMessage(msg);
      const authorSession =
        preReplyAuthorSession ??
        (cleanProfile
          ? this.getMergedSessions().find(
              (s) => s.boardProfile?.toLowerCase() === cleanProfile.toLowerCase(),
            )
          : undefined);
      if (authorSession && !options?.pageComment) {
        this.markThreadReplyPosted(
          threadId,
          authorSession.id,
          coveredInputId !== undefined
            ? { coveredInputId, preExistingInterruptedInputById }
            : undefined,
        );
      }
      this.recordThreadDeliveryAnalytics(threadId, hq2Delivery, {
        isHuman: !cleanProfile && options?.pageComment?.authorKind !== "agent",
        authorSession,
        createdAt: msg.createdAt,
      });
      this.broadcast({ type: "board.activity", channel: msg.channel, threadId });
      this.broadcast({
        type: "board.message_posted",
        channel: msg.channel,
        threadId,
        message: msg,
        exportable: this.isBoardMessageExportable(msg),
      });
      return hq2Delivery ? { ...msg, hq2Delivery } : msg;
    } else {
      this.broadcast({ type: "board.activity", channel: "", threadId });
    }
    return msg;
  }

  async postBoardMessage(
    channel: string,
    text: string,
    labels?: Record<string, string>,
    options?: { asProfile?: string; callerSessionId?: string; idempotencyKey?: string },
  ) {
    if (this.workspaceStore.isGroupRemoved(channel)) {
      throw new Error("Group removed — cannot post to a removed group conversation.");
    }
    const cleanChannel = channel.trim().replace(/^#/, "");
    if (
      cleanChannel.startsWith("standalone:") ||
      cleanChannel.startsWith("group:") ||
      cleanChannel.startsWith("team:")
    ) {
      const resolvedLocal = this.resolveLocalConversationTarget(cleanChannel);
      if (resolvedLocal) {
        return this.postLocalBoardMessage(resolvedLocal, text, labels, options);
      }
      return this.postLocalBoardMessage(
        { conversationId: cleanChannel, channel: cleanChannel },
        text,
        labels,
        options,
      );
    }

    if (!this.boardRouter.getResolvedTarget().configured) {
      const resolvedLocal = this.resolveLocalConversationTarget(cleanChannel);
      if (!resolvedLocal) {
        const available = [
          ...this.getMergedTeams().map((t) => `#${normalizeChannel(t.boardChannel)}`),
          ...this.workspaceStore
            .getState()
            .groups.filter((g) => !this.workspaceStore.isGroupRemoved(g.boardChannel))
            .map((g) => `#${normalizeChannel(g.boardChannel)}`),
        ];
        const hint =
          available.length > 0
            ? `Available local channels: ${[...new Set(available)].sort().join(", ")}.`
            : "Create a team with `hq2 team start <name>` or connect Vercel Board with `hq2 board setup`.";
        throw new Error(
          `No local team or group matches channel "${channel}" (Vercel Board is not configured). ${hint}`,
        );
      }
      return this.postLocalBoardMessage(resolvedLocal, text, labels, options);
    }

    const msg = await this.boardRouter.postMessage({
      channel,
      text,
      labels,
      asProfile: options?.asProfile,
      idempotencyKey: options?.idempotencyKey,
    });
    if (msg) {
      const cleanProfile = options?.asProfile?.trim().replace(/^@/, "");
      if (!cleanProfile) {
        await this.handleAuthorizedHumanChannelActivity(msg.channel || channel);
      }
      const hq2Delivery = await this.dispatchImmediateBoardWakeupsBounded(msg);
      const authorSession = cleanProfile
        ? this.getMergedSessions().find(
            (s) => s.boardProfile?.toLowerCase() === cleanProfile.toLowerCase(),
          )
        : undefined;
      this.recordThreadDeliveryAnalytics(msg.id, hq2Delivery, {
        isHuman: !cleanProfile,
        authorSession,
        createdAt: msg.createdAt,
      });
      this.broadcast({ type: "board.activity", channel: msg.channel, threadId: msg.id });
      this.broadcast({
        type: "board.message_posted",
        channel: msg.channel,
        threadId: msg.id,
        message: msg,
        exportable: this.isBoardMessageExportable(msg),
      });
      return hq2Delivery ? { ...msg, hq2Delivery } : msg;
    }
    return msg;
  }

  private async dispatchImmediateBoardWakeupsBounded(
    msg: import("../shared/protocol.js").BoardMessage,
  ): Promise<import("../shared/protocol.js").MessageDeliveryStatus | undefined> {
    const promise = this.dispatchImmediateBoardWakeups(msg);
    return Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), 1_500);
        timer.unref?.();
      }),
    ]);
  }

  private resolveChannelForThread(
    threadId: string | undefined,
    fallbackChannel?: string,
  ): string | undefined {
    const direct = fallbackChannel?.trim();
    if (direct) return direct;
    const tid = threadId?.trim();
    if (!tid) return undefined;
    if (tid.startsWith("local_")) {
      const found = this.workspaceStore.findLocalThread(tid);
      if (found) return found.thread.root.channel || found.conversationId;
    }
    const cached = this.boardRouter.getCachedMessage?.(tid)?.channel;
    if (cached) return cached;
    return undefined;
  }

  private pruneDeferredChatterWakeupsInMemory(): boolean {
    const list = this.state.deferredChatterWakeups;
    if (!list || list.length === 0) {
      if (list) {
        delete this.state.deferredChatterWakeups;
        return true;
      }
      return false;
    }
    const eligibleIds = new Set(
      this.getMergedSessions()
        .filter((s) => s.desiredState === "running" && s.kind !== "work")
        .map((s) => s.id),
    );
    const filtered = list.filter((item) => eligibleIds.has(item.sessionId));
    const changed = filtered.length !== list.length;
    if (filtered.length === 0) {
      delete this.state.deferredChatterWakeups;
    } else if (changed) {
      this.state.deferredChatterWakeups = filtered;
    }
    // Clear consecutive-trip counters for channels whose held queue is now empty.
    if (this.state.chatterConsecutiveTrips) {
      const activeChannels = new Set(filtered.map((item) => normalizeChannel(item.channel)));
      for (const ch of Object.keys(this.state.chatterConsecutiveTrips)) {
        if (!activeChannels.has(ch)) {
          delete this.state.chatterConsecutiveTrips[ch];
        }
      }
      if (Object.keys(this.state.chatterConsecutiveTrips).length === 0) {
        delete this.state.chatterConsecutiveTrips;
      }
    }
    return changed;
  }

  private getActiveChatterChannelNotices(): ChatterChannelNotice[] {
    const list = this.state.deferredChatterWakeups ?? [];
    const trips = this.state.chatterConsecutiveTrips ?? {};
    const uncertainList = this.state.chatterUncertainDeliveries ?? [];
    if (list.length === 0 && uncertainList.length === 0) return [];
    const eligibleIds = new Set(
      this.getMergedSessions()
        .filter((s) => s.desiredState === "running" && s.kind !== "work")
        .map((s) => s.id),
    );
    const byChannel = new Map<
      string,
      {
        heldWakeCount: number;
        latestThreadId?: string;
        uncertainCount: number;
        latestUncertain?: ChatterChannelNotice["latestUncertain"];
        updatedAt: string;
      }
    >();
    const ensureChan = (ch: string, at: string) => {
      let existing = byChannel.get(ch);
      if (!existing) {
        existing = {
          heldWakeCount: 0,
          uncertainCount: 0,
          updatedAt: at,
        };
        byChannel.set(ch, existing);
      } else if (at > existing.updatedAt) {
        existing.updatedAt = at;
      }
      return existing;
    };
    for (const item of list) {
      if (!eligibleIds.has(item.sessionId)) continue;
      const ch = normalizeChannel(item.channel);
      if (!ch) continue;
      const entry = ensureChan(ch, item.heldAt);
      entry.heldWakeCount += 1;
      entry.latestThreadId = item.threadId || entry.latestThreadId;
    }
    for (const unc of uncertainList) {
      const ch = normalizeChannel(unc.channel);
      if (!ch) continue;
      const entry = ensureChan(ch, unc.at);
      entry.uncertainCount += 1;
      if (!entry.latestUncertain || unc.at >= entry.latestUncertain.at) {
        entry.latestUncertain = {
          threadId: unc.threadId,
          messageId: unc.messageId,
          sessionId: unc.sessionId,
          ...(unc.sessionName ? { sessionName: unc.sessionName } : {}),
          at: unc.at,
        };
      }
    }
    const notices: ChatterChannelNotice[] = [];
    for (const [channel, info] of byChannel.entries()) {
      const consecutiveTrips = trips[channel] ?? 0;
      const hasHeldAlert = consecutiveTrips >= 2 && info.heldWakeCount > 0;
      const hasUncertain = info.uncertainCount > 0;
      if (!hasHeldAlert && !hasUncertain) continue;
      notices.push({
        channel,
        consecutiveTrips,
        heldWakeCount: hasHeldAlert ? info.heldWakeCount : 0,
        ...(info.latestThreadId ? { latestThreadId: info.latestThreadId } : {}),
        ...(hasUncertain
          ? {
              uncertainCount: info.uncertainCount,
              latestUncertain: info.latestUncertain,
            }
          : {}),
        updatedAt: info.updatedAt,
      });
    }
    return notices.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private recordChatterUncertainDeliveryInMemory(entry: {
    channel: string;
    threadId: string;
    messageId: string;
    sessionId: string;
    at?: string;
  }): boolean {
    const ch = normalizeChannel(entry.channel);
    if (!ch) return false;
    const list = (this.state.chatterUncertainDeliveries ??= []);
    const exists = list.some(
      (u) => u.sessionId === entry.sessionId && u.messageId === entry.messageId,
    );
    if (exists) return false;
    const session = this.getMergedSessions().find((s) => s.id === entry.sessionId);
    list.push({
      channel: ch,
      threadId: entry.threadId,
      messageId: entry.messageId,
      sessionId: entry.sessionId,
      ...(session?.name ? { sessionName: session.name } : {}),
      at: entry.at ?? new Date().toISOString(),
    });
    return true;
  }

  private clearChatterUncertainDeliveriesInMemory(channel: string): boolean {
    const list = this.state.chatterUncertainDeliveries;
    if (!list || list.length === 0) return false;
    const ch = normalizeChannel(channel);
    const remaining = list.filter((u) => normalizeChannel(u.channel) !== ch);
    if (remaining.length === list.length) return false;
    if (remaining.length === 0) {
      delete this.state.chatterUncertainDeliveries;
    } else {
      this.state.chatterUncertainDeliveries = remaining;
    }
    return true;
  }

  private markDeferredChatterWakeupSubmitting(
    channel: string,
    sessionId: string,
    messageId: string,
  ): void {
    const list = this.state.deferredChatterWakeups;
    if (!list) return;
    const ch = normalizeChannel(channel);
    const entry = list.find(
      (item) =>
        normalizeChannel(item.channel) === ch &&
        item.sessionId === sessionId &&
        item.messageId === messageId,
    );
    if (!entry) return;
    const prevSubmittingAt = entry.submittingAt;
    entry.submittingAt = new Date().toISOString();
    try {
      this.saveState();
    } catch (err) {
      entry.submittingAt = prevSubmittingAt;
      throw err;
    }
  }

  private hasDurableWakeupAcceptance(
    sessionId: string,
    messageId: string,
    event?: WakeupEvent,
  ): boolean {
    const cleanMsgId = messageId.trim();
    if (!cleanMsgId) return false;
    if (this.teleportCoordinator.hasDeliveredId(sessionId, `board:${cleanMsgId}`)) {
      return true;
    }
    if (event && this.teleportCoordinator.hasDeliveredId(sessionId, wakeupOutboxKey(event))) {
      return true;
    }
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (
      session?.queuedWakeups?.some(
        (w) =>
          w.messageId?.trim() === cleanMsgId ||
          w.messages?.some((m) => m.id?.trim() === cleanMsgId),
      )
    ) {
      return true;
    }
    return false;
  }

  /**
   * Reconciles any `DeferredChatterWakeup` records whose `submittingAt` marker was persisted right
   * before a native prompt write when the previous daemon crashed/restarted (A100@2):
   * - If durable acceptance evidence exists (e.g. `teleportDeliveredIds` / `queuedWakeups`), removes
   *   the deferred record cleanly with no uncertain warning and no duplicate send.
   * - Otherwise retires the record under terminal-uncertainty policy (NEVER auto-re-sending a
   *   duplicate prompt), logs `WARN [board.wake] event=uncertain_deferred_delivery`, and records it
   *   on `state.chatterUncertainDeliveries` for human visibility in Activity.
   */
  private reconcileSubmittingDeferredChatterWakeups(): void {
    const list = this.state.deferredChatterWakeups;
    if (!list || list.length === 0) return;
    const submitting = list.filter((item) => Boolean(item.submittingAt));
    if (submitting.length === 0) return;

    let changed = false;
    for (const item of submitting) {
      const ch = normalizeChannel(item.channel);
      if (this.hasDurableWakeupAcceptance(item.sessionId, item.messageId, item.event)) {
        if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
          changed = true;
        }
        continue;
      }
      if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
        changed = true;
      }
      this.recordChatterUncertainDeliveryInMemory({
        channel: ch,
        threadId: item.threadId,
        messageId: item.messageId,
        sessionId: item.sessionId,
      });
      changed = true;
      appendLog(
        getDaemonLogPath(this.hq2Home),
        "warn",
        "board.wake",
        `source=restart_reconcile event=uncertain_deferred_delivery msgId=${item.messageId} threadId=${item.threadId} channel=${ch} sessionId=${item.sessionId}`,
      );
    }
    if (changed) {
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  private recordChannelChatterPass(channel: string): boolean {
    const ch = normalizeChannel(channel);
    if (!ch || !this.state.chatterConsecutiveTrips) return false;
    if (!(ch in this.state.chatterConsecutiveTrips)) return false;
    delete this.state.chatterConsecutiveTrips[ch];
    if (Object.keys(this.state.chatterConsecutiveTrips).length === 0) {
      delete this.state.chatterConsecutiveTrips;
    }
    return true;
  }

  private clearChatterFlushTimer(channel: string): void {
    const ch = normalizeChannel(channel);
    const existing = this.chatterFlushTimers.get(ch);
    if (existing) {
      clearTimeout(existing);
      this.chatterFlushTimers.delete(ch);
    }
  }

  private removeDeferredChatterWakeup(
    channel: string,
    sessionId: string,
    messageId: string,
  ): boolean {
    const list = this.state.deferredChatterWakeups;
    if (!list || list.length === 0) return false;
    const ch = normalizeChannel(channel);
    const idx = list.findIndex(
      (item) =>
        normalizeChannel(item.channel) === ch &&
        item.sessionId === sessionId &&
        item.messageId === messageId,
    );
    if (idx === -1) return false;
    list.splice(idx, 1);
    if (list.length === 0) {
      delete this.state.deferredChatterWakeups;
    }
    const stillHasForChannel = Boolean(
      this.state.deferredChatterWakeups?.some((item) => normalizeChannel(item.channel) === ch),
    );
    if (!stillHasForChannel) {
      this.recordChannelChatterPass(ch);
      this.clearChatterFlushTimer(ch);
    }
    return true;
  }

  private scheduleDeferredChatterFlush(
    channel: string,
    nowMs = Date.now(),
    minDelayMs = 10,
  ): void {
    const ch = normalizeChannel(channel);
    if (!ch || this.shuttingDown) return;
    const hasPending = Boolean(
      this.state.deferredChatterWakeups?.some((d) => normalizeChannel(d.channel) === ch),
    );
    this.clearChatterFlushTimer(ch);
    if (!hasPending) return;
    const delayMs = this.boardRouter.getChannelChatterNextSlotDelayMs(ch, nowMs);
    const timer = setTimeout(() => {
      this.chatterFlushTimers.delete(ch);
      void this.flushDeferredChatterWakeups({ channel: ch }).catch(() => {});
    }, Math.max(minDelayMs, delayMs));
    timer.unref?.();
    this.chatterFlushTimers.set(ch, timer);
  }

  /**
   * Stages suppressed peer wakeups into `this.state.deferredChatterWakeups` and increments
   * `this.state.chatterConsecutiveTrips` in memory ONLY (caller commits atomically with
   * `boardCursor` / `boardSeenMessageIds` in a single `saveState()` call).
   * Never evicts outstanding held wakes while their message IDs remain seen (only dedupes by
   * `sessionId::messageId` and prunes stopped/removed sessions).
   */
  private stageSuppressedChatterMessagesInMemory(
    suppressed: readonly SuppressedWakeup[],
    nowMs = Date.now(),
  ): { touchedChannels: Set<string>; newlyNoticedChannels: Set<string>; changed: boolean } {
    const touchedChannels = new Set<string>();
    const newlyNoticedChannels = new Set<string>();
    if (suppressed.length === 0) {
      return { touchedChannels, newlyNoticedChannels, changed: false };
    }
    const queue = (this.state.deferredChatterWakeups ??= []);
    const trips = (this.state.chatterConsecutiveTrips ??= {});
    const existingKeys = new Set(queue.map((item) => `${item.sessionId}::${item.messageId}`));
    const heldAt = new Date(nowMs).toISOString();
    let changed = false;

    for (const sup of suppressed) {
      const ch = normalizeChannel(sup.channel);
      if (!ch) continue;
      touchedChannels.add(ch);
      const prevTrips = trips[ch] ?? 0;
      const nextTrips = prevTrips + 1;
      trips[ch] = nextTrips;
      changed = true;
      if (prevTrips < 2 && nextTrips >= 2) {
        newlyNoticedChannels.add(ch);
      }
      for (const decision of sup.wakeups) {
        const key = `${decision.sessionId}::${sup.messageId}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        queue.push({
          channel: ch,
          sessionId: decision.sessionId,
          messageId: sup.messageId,
          threadId: sup.threadId,
          author: sup.author,
          event: decision.event,
          heldAt,
        });
      }
    }

    if (this.pruneDeferredChatterWakeupsInMemory()) {
      changed = true;
    }
    return { touchedChannels, newlyNoticedChannels, changed };
  }

  private finalizeStagedSuppressedChatter(
    staged: { touchedChannels: ReadonlySet<string>; newlyNoticedChannels: ReadonlySet<string> },
    nowMs = Date.now(),
  ): void {
    for (const ch of staged.touchedChannels) {
      this.scheduleDeferredChatterFlush(ch, nowMs);
      if (staged.newlyNoticedChannels.has(ch)) {
        const heldCount = (this.state.deferredChatterWakeups ?? []).filter(
          (d) => normalizeChannel(d.channel) === ch,
        ).length;
        if (heldCount > 0) {
          const wakesWord = heldCount === 1 ? "1 wake held" : `${heldCount} wakes held`;
          this.broadcast({
            type: "notice",
            level: "warn",
            text: `Agents in #${ch} are messaging each other a lot; ${wakesWord}`,
          });
        }
      }
    }
    this.broadcastSnapshot();
  }

  private async handleAuthorizedHumanChannelActivity(
    channel: string | undefined,
    nowMs = Date.now(),
  ): Promise<void> {
    const ch = normalizeChannel(channel ?? "");
    if (!ch) return;
    this.boardRouter.resetChannelChatter(ch);
    const clearedTrips = this.recordChannelChatterPass(ch);
    const clearedUncertain = this.clearChatterUncertainDeliveriesInMemory(ch);
    this.clearChatterFlushTimer(ch);
    const flushed = await this.flushDeferredChatterWakeups({
      channel: ch,
      nowMs,
      bypassChatterBudget: true,
    });
    if ((clearedTrips || clearedUncertain) && flushed.flushedMessages === 0) {
      this.saveState();
      this.broadcastSnapshot();
    }
  }

  /**
   * Flushes held peer wakeups from `state.deferredChatterWakeups` once the channel's rolling
   * chatter window has free slots (consuming 1 chatter slot per distinct deferred message), or
   * drains eligible held wakes immediately when `bypassChatterBudget` is true (authorized human post).
   *
   * Per-recipient durability (A100@1 #2): each recipient is removed from `state.deferredChatterWakeups`
   * ONLY after `sendWakeupToSession()` accepts it (or returns `uncertain`, which retires with a WARN log
   * so recovery never sends a duplicate prompt). Definite pre-write failures retain ONLY the failed
   * recipient on disk for retry without duplicating siblings that already succeeded.
   *
   * Ordering note (Fable #70): a fresh peer message arriving between flush timer ticks can wake ahead
   * of older held wakes if a slot frees first — acceptable because waking agents read the full thread.
   */
  async flushDeferredChatterWakeups(options?: {
    channel?: string;
    nowMs?: number;
    bypassChatterBudget?: boolean;
    /** Optional allowlist of `${sessionId}::${messageId}` keys (used by event-order human flush in mixed poll batches). */
    allowedKeys?: ReadonlySet<string>;
  }): Promise<{ flushedMessages: number; flushedWakeups: number }> {
    if (this.shuttingDown || !this.state.deferredChatterWakeups?.length) {
      return { flushedMessages: 0, flushedWakeups: 0 };
    }
    const nowMs = options?.nowMs ?? Date.now();
    const pruned = this.pruneDeferredChatterWakeupsInMemory();
    const pending = this.state.deferredChatterWakeups;
    if (!pending || pending.length === 0) {
      if (pruned) {
        this.saveState();
        this.broadcastSnapshot();
      }
      return { flushedMessages: 0, flushedWakeups: 0 };
    }

    const matchesAllowed = (item: DeferredChatterWakeup) =>
      !options?.allowedKeys || options.allowedKeys.has(`${item.sessionId}::${item.messageId}`);

    const targetChannels = options?.channel
      ? [normalizeChannel(options.channel)].filter(Boolean)
      : [
          ...new Set(
            pending
              .filter(matchesAllowed)
              .map((item) => normalizeChannel(item.channel))
              .filter(Boolean),
          ),
        ];

    let flushedMessages = 0;
    let flushedWakeups = 0;

    for (const ch of targetChannels) {
      if (this.flushingChatterChannels.has(ch)) continue;
      this.flushingChatterChannels.add(ch);
      try {
        const attemptedMsgIds = new Set<string>();
        let channelHadRetainedFailure = false;

        while (!this.shuttingDown) {
          const current = this.state.deferredChatterWakeups;
          if (!current || current.length === 0) break;
          const firstItem = current.find(
            (item) =>
              normalizeChannel(item.channel) === ch &&
              matchesAllowed(item) &&
              !attemptedMsgIds.has(item.messageId),
          );
          if (!firstItem) break;

          const msgId = firstItem.messageId;
          const group = current.filter(
            (item) =>
              normalizeChannel(item.channel) === ch &&
              item.messageId === msgId &&
              matchesAllowed(item),
          );
          if (group.length === 0) {
            attemptedMsgIds.add(msgId);
            continue;
          }

          let reservedSlot = false;
          if (!options?.bypassChatterBudget) {
            if (!this.boardRouter.tryConsumeChatterBudget(ch, nowMs)) {
              this.scheduleDeferredChatterFlush(ch, nowMs);
              break;
            }
            reservedSlot = true;
          }
          attemptedMsgIds.add(msgId);

          let deliveredCount = 0;
          let steeredCount = 0;
          let queuedCount = 0;
          let removedCount = 0;
          let retainedCount = 0;

          await Promise.all(
            group.map(async (item) => {
              // Belt-and-suspenders: if an item still carries a stale `submittingAt` marker from a
              // prior crash (e.g. direct flush call before `start()`), reconcile instead of re-sending.
              if (item.submittingAt) {
                if (this.hasDurableWakeupAcceptance(item.sessionId, item.messageId, item.event)) {
                  if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
                    removedCount += 1;
                    this.saveState();
                  }
                } else {
                  if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
                    removedCount += 1;
                  }
                  this.recordChatterUncertainDeliveryInMemory({
                    channel: ch,
                    threadId: item.threadId,
                    messageId: item.messageId,
                    sessionId: item.sessionId,
                  });
                  this.saveState();
                  appendLog(
                    getDaemonLogPath(this.hq2Home),
                    "warn",
                    "board.wake",
                    `source=deferred_flush event=uncertain_deferred_delivery msgId=${item.messageId} threadId=${item.threadId} channel=${ch} sessionId=${item.sessionId}`,
                  );
                }
                return;
              }

              let writeStarted = false;
              let uncertainCommitted = false;
              const commitUncertainInMemory = () => {
                if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
                  removedCount += 1;
                }
                this.recordChatterUncertainDeliveryInMemory({
                  channel: ch,
                  threadId: item.threadId,
                  messageId: item.messageId,
                  sessionId: item.sessionId,
                });
                uncertainCommitted = true;
              };
              let res:
                | {
                    delivered: boolean;
                    steered?: boolean;
                    queued: boolean;
                    uncertain?: boolean;
                    rejected?: boolean;
                    alreadyClaimed?: "delivering" | "delivered" | "queued";
                  }
                | undefined;
              try {
                res = await this.sendWakeupToSession(
                  item.sessionId,
                  item.event,
                  undefined,
                  undefined,
                  {
                    onBeforePromptWrite: () => {
                      this.markDeferredChatterWakeupSubmitting(ch, item.sessionId, item.messageId);
                      writeStarted = true;
                    },
                    onBeforeUncertainSave: commitUncertainInMemory,
                  },
                );
              } catch {
                if (writeStarted) {
                  // Crossed the native write boundary before throwing -> terminal uncertain (no duplicate retry).
                  commitUncertainInMemory();
                  this.saveState();
                  appendLog(
                    getDaemonLogPath(this.hq2Home),
                    "warn",
                    "board.wake",
                    `source=deferred_flush event=uncertain_deferred_delivery msgId=${item.messageId} threadId=${item.threadId} channel=${ch} sessionId=${item.sessionId}`,
                  );
                  return;
                }
                // Definite pre-write failure (before `onBeforePromptWrite`) -> retain ONLY this recipient on disk for retry.
                retainedCount += 1;
                return;
              }

              const accepted = Boolean(
                res?.delivered ||
                  res?.steered ||
                  res?.queued ||
                  res?.rejected ||
                  res?.alreadyClaimed,
              );
              if (accepted) {
                if (res?.steered) {
                  steeredCount += 1;
                  deliveredCount += 1;
                } else if (res?.delivered) {
                  deliveredCount += 1;
                } else if (res?.queued) {
                  queuedCount += 1;
                }
                if (this.removeDeferredChatterWakeup(ch, item.sessionId, item.messageId)) {
                  removedCount += 1;
                  this.saveState();
                }
                return;
              }

              if (res?.uncertain || writeStarted) {
                // Uncertain delivery outcome: retire from retry queue with WARN log + Activity notice so recovery never double-sends.
                const removedNow = this.removeDeferredChatterWakeup(
                  ch,
                  item.sessionId,
                  item.messageId,
                );
                if (removedNow) {
                  removedCount += 1;
                }
                const recordedNow = this.recordChatterUncertainDeliveryInMemory({
                  channel: ch,
                  threadId: item.threadId,
                  messageId: item.messageId,
                  sessionId: item.sessionId,
                });
                if (removedNow || recordedNow || !uncertainCommitted) {
                  this.saveState();
                }
                appendLog(
                  getDaemonLogPath(this.hq2Home),
                  "warn",
                  "board.wake",
                  `source=deferred_flush event=uncertain_deferred_delivery msgId=${item.messageId} threadId=${item.threadId} channel=${ch} sessionId=${item.sessionId}`,
                );
                return;
              }

              // Definite pre-write refusal (!accepted && !uncertain && !writeStarted) -> retain ONLY this recipient on disk.
              retainedCount += 1;
            }),
          );

          if (retainedCount > 0) {
            channelHadRetainedFailure = true;
          }
          if (removedCount === 0 && reservedSlot) {
            this.boardRouter.releaseChatterBudgetSlot(ch, nowMs);
          }
          if (removedCount > 0) {
            flushedMessages += 1;
            flushedWakeups += removedCount;
          }
          this.logBoardWakeDecision({
            source: "deferred_flush",
            msgId,
            threadId: firstItem.threadId,
            channel: ch,
            author: firstItem.author,
            wakeCount: group.length,
            delivered: deliveredCount,
            steered: steeredCount,
            queued: queuedCount,
            suppressedSessionIds: [],
          });
        }

        const stillPending = Boolean(
          this.state.deferredChatterWakeups?.some((item) => normalizeChannel(item.channel) === ch),
        );
        if (stillPending) {
          this.scheduleDeferredChatterFlush(ch, nowMs, channelHadRetainedFailure ? 1_000 : 10);
        }
      } finally {
        this.flushingChatterChannels.delete(ch);
      }
    }

    if (flushedMessages > 0 || pruned) {
      this.saveState();
      this.broadcastSnapshot();
    }
    return { flushedMessages, flushedWakeups };
  }

  private logBoardWakeDecision(entry: {
    source: "immediate" | "poll" | "deferred_flush";
    msgId: string;
    threadId: string;
    channel: string;
    author: string;
    wakeCount: number;
    delivered: number;
    steered: number;
    queued: number;
    suppressedSessionIds: readonly string[];
    suppressedReason?: WakeupSuppressionReason;
  }): void {
    const sanitize = (raw: string | undefined, fallback = "-"): string => {
      const clean = (raw ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, "_").trim();
      return clean || fallback;
    };
    const sessions = this.getMergedSessions();
    const suppressedCount = entry.suppressedSessionIds.length;
    const level: "info" | "warn" = suppressedCount > 0 ? "warn" : "info";
    const parts = [
      `source=${entry.source}`,
      `msgId=${sanitize(entry.msgId)}`,
      `threadId=${sanitize(entry.threadId)}`,
      `channel=${sanitize(normalizeChannel(entry.channel || "-"))}`,
      `author=${sanitize(entry.author)}`,
      `wakeCount=${entry.wakeCount}`,
      `delivered=${entry.delivered}`,
      `steered=${entry.steered}`,
      `queued=${entry.queued}`,
      `suppressed=${suppressedCount}`,
    ];
    if (suppressedCount > 0) {
      const names = entry.suppressedSessionIds
        .map((id) => {
          const s = sessions.find((sess) => sess.id === id);
          return s?.boardProfile || s?.name || id;
        })
        .join(",");
      parts.push(`suppressedSessions=${sanitize(names)}`);
      parts.push(`reason=${entry.suppressedReason ?? "chatter_limit"}`);
    }
    appendLog(getDaemonLogPath(this.hq2Home), level, "board.wake", parts.join(" "));
  }

  private dispatchImmediateBoardWakeups(
    msg: import("../shared/protocol.js").BoardMessage,
  ): Promise<import("../shared/protocol.js").MessageDeliveryStatus> {
    if (this.shuttingDown) {
      return Promise.resolve({
        deliveredSessionIds: [],
        steeredSessionIds: [],
        queuedSessionIds: [],
      });
    }
    const nowMs = Date.now();
    const baseRoutingCtx = this.buildWorkspaceRoutingContext();
    const heldConvIds: string[] = [];
    const routingCtx: WorkspaceRoutingContext = {
      ...baseRoutingCtx,
      onWaitingRoleMessage: (item) => {
        heldConvIds.push(item.conversationId);
        baseRoutingCtx.onWaitingRoleMessage?.(item);
      },
    };
    const { wakeups, suppressed } = this.boardRouter.evaluateWakeupsDetailed(
      [msg],
      this.getMergedSessions(),
      this.getMergedTeams(),
      nowMs,
      routingCtx,
    );
    const suppressedSessionIds = [...new Set(suppressed.flatMap((s) => s.sessionIds))];
    const suppressedReason = suppressed[0]?.reason;
    const isExternalPerson = isExternalSyncedHumanMessage(msg);
    const isHuman = !isPageAgentComment(msg) && !(isExternalPerson ? undefined : msg.by?.profile?.trim());

    // Stage seenMessageIds + deferredChatterWakeups + chatterConsecutiveTrips in memory FIRST,
    // then commit them together in ONE atomic `saveState()` call (zero `seen=true, held=false` window; A100@1 #1).
    let stateDirty = false;
    const seenIds = this.boardRouter.getSeenMessageIds(2000);
    if (seenIds.length > 0) {
      this.state.boardSeenMessageIds = seenIds;
      stateDirty = true;
    }
    let stagedSuppressed:
      | { touchedChannels: Set<string>; newlyNoticedChannels: Set<string>; changed: boolean }
      | undefined;
    let chatterPassed = false;
    if (suppressed.length > 0) {
      stagedSuppressed = this.stageSuppressedChatterMessagesInMemory(suppressed, nowMs);
      if (stagedSuppressed.changed) stateDirty = true;
    } else if (!isHuman && wakeups.length > 0) {
      chatterPassed = this.recordChannelChatterPass(msg.channel);
      if (chatterPassed) stateDirty = true;
    }
    if (stateDirty) {
      this.saveState();
    }
    if (stagedSuppressed && stagedSuppressed.touchedChannels.size > 0) {
      this.finalizeStagedSuppressedChatter(stagedSuppressed, nowMs);
    } else if (chatterPassed) {
      this.broadcastSnapshot();
    }

    return Promise.all([
      this.handleHelperThreadMessages([msg]).catch(() => {}),
      this.dispatchBoardWakeupBatch(wakeups),
    ]).then(([, delivery]) => {
      if (suppressedSessionIds.length > 0) {
        delivery.suppressedSessionIds = suppressedSessionIds;
        delivery.suppressedReason = suppressedReason ?? "chatter_limit";
      }
      if (heldConvIds.length > 0 && !delivery.held) {
        delivery.held = true;
        delivery.undeliveredReason = this.buildUndeliveredRoleNotice(heldConvIds[0]!);
      }
      this.logBoardWakeDecision({
        source: "immediate",
        msgId: msg.id,
        threadId: msg.threadId ?? msg.parentId ?? msg.id,
        channel: msg.channel,
        author: msg.by?.profile ?? msg.by?.handle ?? msg.by?.name ?? "human",
        wakeCount: wakeups.length,
        delivered: delivery.deliveredSessionIds.length,
        steered: delivery.steeredSessionIds.length,
        queued: delivery.queuedSessionIds.length,
        suppressedSessionIds,
        suppressedReason,
      });
      return delivery;
    });
  }

  private dispatchBoardWakeupBatch(
    wakeups: Array<{ sessionId: string; event: WakeupEvent }>,
    onOutcome?: (
      wakeup: { sessionId: string; event: WakeupEvent },
      outcome: "steered" | "delivered" | "queued" | "rejected" | "none",
    ) => void,
  ): Promise<import("../shared/protocol.js").MessageDeliveryStatus> {
    const empty: import("../shared/protocol.js").MessageDeliveryStatus = {
      deliveredSessionIds: [],
      steeredSessionIds: [],
      queuedSessionIds: [],
    };
    const rejectedSessionIds: string[] = [];
    let needsRoleFailoverReconcile = false;
    const undeliveredRoleConvIds = new Set<string>();
    const failoverRoleChecks: Array<{ convId: string; messageIds: string[] }> = [];
    if (this.shuttingDown) return Promise.resolve(empty);
    // Track which (teamId, threadId) already have at least one healthy teammate woken in this batch
    const healthyWokenByTeamThread = new Set<string>();
    for (const w of wakeups) {
      const s = this.state.sessions.find((x) => x.id === w.sessionId);
      if (!s || !s.teamId) continue;
      if (!this.isSessionQuotaPaused(s.id) && s.status !== "quota_limited") {
        healthyWokenByTeamThread.add(`${s.teamId}:${w.event.threadId}`);
      }
    }

    const jobs = wakeups.map(async (w) => {
      const s = this.state.sessions.find((x) => x.id === w.sessionId);
      const isRoleEvent = Boolean(w.event.addressedToRole && w.event.roleConversationId);
      const roleKeys = isRoleEvent
        ? this.extractRoleWakeupMessageIds(w.event).map((id) =>
            this.roleAssignmentKey(w.event.roleConversationId!, id),
          )
        : [];
      // If another caller (e.g. direct send receipt) invoked `dispatchBoardWakeupBatch` without
      // passing through `processBoardPollResult`, ensure the write-ahead held record is durable first.
      if (isRoleEvent) {
        let staged = false;
        for (const item of this.buildHeldRoleMessagesForWakeup(w.event)) {
          if (this.stageHeldRoleMessageInMemory(item)) staged = true;
        }
        if (staged) this.saveState();
      }
      // Guard in-flight first sends so a concurrent `reconcileRoleAssignmentsAndHeldQueue()` cannot
      // double-send the same role message while this attempt is running.
      if (roleKeys.length > 0 && roleKeys.every((k) => this.inFlightHeldMessageKeys.has(k))) {
        return;
      }
      const addedInFlightKeys: string[] = [];
      for (const k of roleKeys) {
        if (!this.inFlightHeldMessageKeys.has(k)) {
          this.inFlightHeldMessageKeys.add(k);
          addedInFlightKeys.push(k);
        }
      }
      let res: {
        delivered: boolean;
        steered?: boolean;
        queued: boolean;
        uncertain?: boolean;
        rejected?: boolean;
        alreadyClaimed?: "delivering" | "delivered" | "queued";
      };
      try {
        res = await this.sendWakeupToSession(w.sessionId, w.event).catch(() => ({
          delivered: false,
          steered: false,
          queued: false,
          uncertain: false,
          rejected: false,
          alreadyClaimed: undefined as "delivering" | "delivered" | "queued" | undefined,
        }));
      } finally {
        for (const k of addedInFlightKeys) {
          this.inFlightHeldMessageKeys.delete(k);
        }
      }
      if (res?.steered) {
        empty.steeredSessionIds.push(w.sessionId);
        empty.deliveredSessionIds.push(w.sessionId);
        onOutcome?.(w, "steered");
      } else if (res?.delivered) {
        empty.deliveredSessionIds.push(w.sessionId);
        onOutcome?.(w, "delivered");
      } else if (res?.queued) {
        empty.queuedSessionIds.push(w.sessionId);
        onOutcome?.(w, "queued");
      } else if (res?.rejected) {
        rejectedSessionIds.push(w.sessionId);
        onOutcome?.(w, "rejected");
      } else {
        onOutcome?.(w, "none");
      }
      if (isRoleEvent) {
        if (res?.uncertain) {
          this.markRoleWakeupDispatched(w.sessionId, w.event, "uncertain");
          this.retireHeldRoleMessagesForWakeup(w.event);
        } else {
          const accepted = Boolean(
            res?.delivered || res?.steered || res?.queued || res?.rejected || res?.alreadyClaimed,
          );
          if (accepted) {
            if (
              res?.delivered ||
              res?.steered ||
              res?.rejected ||
              res?.alreadyClaimed === "delivered" ||
              (res?.queued && this.isRemoteSessionId(w.sessionId))
            ) {
              this.markRoleWakeupDispatched(w.sessionId, w.event);
            }
            this.retireHeldRoleMessagesForWakeup(w.event);
          } else {
            // Pre-acceptance transport error or transient refusal after BoardRouter already advanced
            // its cursor/seenMessageIds: release any unstarted reservation and keep the durable held
            // record in `unassignedRoleQueue` so `reconcileRoleAssignmentsAndHeldQueue()` delivers once.
            this.retainUnacceptedRoleWakeupInHeldQueue(w.sessionId, w.event);
            const convId = w.event.roleConversationId;
            if (convId) {
              const afterDetails = this.resolvePointPersonForConversation(convId);
              if (afterDetails.effective && afterDetails.effective.id !== w.sessionId) {
                needsRoleFailoverReconcile = true;
                failoverRoleChecks.push({
                  convId,
                  messageIds: this.extractRoleWakeupMessageIds(w.event),
                });
              } else if (!afterDetails.effective) {
                undeliveredRoleConvIds.add(convId);
              }
            }
          }
        }
      }
      if (
        s &&
        s.teamId &&
        this.isSessionQuotaPaused(s.id) &&
        !healthyWokenByTeamThread.has(`${s.teamId}:${w.event.threadId}`)
      ) {
        void this.maybeNotifyTeamForIncomingTask(s, {
          originThreadId: w.event.threadId,
          taskSummary: w.event.summary,
        });
      }
    });
    return Promise.all(jobs).then(async () => {
      if (needsRoleFailoverReconcile && !this.shuttingDown) {
        await this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
        for (const check of failoverRoleChecks) {
          for (const msgId of check.messageIds) {
            const key = this.roleAssignmentKey(check.convId, msgId);
            const postAssign = this.state.roleMessageAssignments?.[key];
            const stillHeld = Boolean(
              this.state.unassignedRoleQueue?.[check.convId]?.some((h) => h.sourceMessageId === msgId),
            );
            if (!stillHeld && postAssign?.sessionId) {
              if (postAssign.status === "dispatched" && !empty.deliveredSessionIds.includes(postAssign.sessionId)) {
                empty.deliveredSessionIds.push(postAssign.sessionId);
              } else if (
                postAssign.status === "reserved" &&
                this.hasQueuedRoleMessageOnSession(postAssign.sessionId, msgId) &&
                !empty.queuedSessionIds.includes(postAssign.sessionId)
              ) {
                empty.queuedSessionIds.push(postAssign.sessionId);
              }
            } else if (stillHeld && !this.resolvePointPersonForConversation(check.convId).effective) {
              undeliveredRoleConvIds.add(check.convId);
            }
          }
        }
      }
      let undeliveredReason: string | undefined;
      if (undeliveredRoleConvIds.size > 0 && !this.shuttingDown) {
        for (const convId of undeliveredRoleConvIds) {
          const text = this.buildUndeliveredRoleNotice(convId);
          undeliveredReason = undeliveredReason ?? text;
          this.broadcast({ type: "notice", level: "warn", text });
        }
        this.broadcastSnapshot();
      }
      return {
        ...empty,
        ...(rejectedSessionIds.length > 0 ? { rejectedSessionIds } : {}),
        ...(undeliveredReason ? { held: true, undeliveredReason } : {}),
      };
    });
  }

  async refreshBoardAuthStatus(options?: { includeTeams?: boolean }): Promise<BoardAuthStatus> {
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    this.boardRouter.setConfig(this.config.board);
    const status = await this.boardRouter.inspectAuthStatus(options);
    this.cachedBoardAuth = status;
    this.broadcastSnapshot();
    return status;
  }

  async configureBoard(params: ConfigureBoardParams): Promise<BoardAuthStatus> {
    const cleanScope = params.scope?.trim() || undefined;
    const cleanName = params.name?.trim() || undefined;
    const cleanUrl = params.url?.trim() || undefined;

    const verified = await this.boardRouter.ensureAndVerifyBoard({
      scope: cleanScope,
      name: cleanName,
      url: cleanUrl,
      ensure: params.ensure === true,
    });
    if (!verified.ok) {
      throw new Error(verified.error || "Failed to verify Vercel Board connection");
    }

    const nextBoard = {
      ...(cleanScope ? { scope: cleanScope } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanUrl ? { url: cleanUrl } : {}),
    };

    if (params.saveTarget === "repo" && params.repoRoot) {
      const repoCfgPath = resolve(params.repoRoot, ".hq2", "config.json");
      const existing = readJsonFile<Hq2Config>(repoCfgPath) ?? {};
      writeJsonAtomic(repoCfgPath, { ...existing, board: nextBoard });
    } else {
      const existing = readJsonFile<Hq2Config>(getHq2Paths(this.hq2Home).configPath) ?? {};
      saveGlobalHq2Config({ ...existing, board: nextBoard }, this.hq2Home);
    }

    this.config = { ...this.config, board: nextBoard };
    this.state.boardCursor = undefined;
    this.state.boardLastMessageAt = undefined;
    this.saveState();
    this.boardRouter.setConfig(nextBoard);
    this.log("info", `Configured Vercel Board (${cleanUrl ?? `${cleanScope ?? ""}/${cleanName ?? ""}`})`);
    return this.refreshBoardAuthStatus({ includeTeams: true });
  }

  // --- Internal Reconciler, Crash Recovery & Wakeup Flush ---

  async reconcileTmuxAndRecover(options: { isBoot: boolean; nowMs?: number }): Promise<void> {
    if (!this.isStillPidOwner()) return;
    const nowMs = options.nowMs ?? Date.now();
    const liveList = await this.tmux.listSessions();
    const liveByName = new Map(liveList.map((s) => [s.name, s]));
    const hasClaude = this.state.sessions.some((s) => s.harness === "claude");
    const claudeLive = hasClaude ? readClaudeLiveSessionStates() : null;
    let anyChanged = false;

    for (const session of this.state.sessions) {
      if (this.attachingSessions.has(session.id)) {
        continue;
      }
      // Never auto-start, resume, or drain a session with an unresolved teleport move fence!
      if (this.isSessionTeleportFenced(session)) {
        continue;
      }

      // Ephemeral `hq2 spawn` work sessions: on daemon boot, never auto-rerun side effects!
      // Any work that was `running` when hq2d stopped becomes `interrupted`, and its owner is
      // told the branch and git status once so the owner can decide whether to resume.
      if (session.kind === "work" && session.work) {
        if (options.isBoot && session.work.state === "running") {
          session.work.state = "interrupted";
          session.desiredState = "stopped";
          session.status = "stopped";
          session.statusDetail = "Interrupted by daemon restart";
          session.lastActivityAt = new Date(nowMs).toISOString();
          const bootInterruptedPass = this.ensureWorkPassRecord(session.work, session.work.passSeq);
          bootInterruptedPass.resultStatus = "interrupted";
          anyChanged = true;
          if (session.work.lastDeliveredPassSeq !== session.work.passSeq) {
            const workRef = session.work;
            const passRecord = bootInterruptedPass;
            const targetRequesterId = passRecord.requesterSessionId ?? workRef.ownerSessionId;
            const repoRoot = session.repoRoot ?? dirname(workRef.worktreePath);
            const owner =
              !passRecord.deliveredAt && targetRequesterId
                ? this.state.sessions.find((x) => x.id === targetRequesterId)
                : undefined;
            if (owner) {
              const inspection = await inspectWorktreeState({
                repoRoot,
                worktreePath: workRef.worktreePath,
                branch: workRef.branch,
                baseRef: workRef.baseRef,
              }).catch(() => null);
              workRef.lastHead = inspection?.head;
              const gitSummary = inspection?.exists
                ? inspection.dirty
                  ? `dirty:\n${inspection.porcelain}`
                  : "clean"
                : "worktree missing";
              const notice = [
                `[Work interrupted: ${workRef.workId} — "${workRef.title}"]`,
                `hq2d restarted while this work was running. Nothing was re-run automatically.`,
                `Branch: ${workRef.branch} · HEAD: ${inspection?.head ?? "unknown"} · Folder: ${workRef.worktreePath}`,
                `Git status: ${gitSummary}`,
                `Resume with \`hq2 spawn send ${workRef.workId} "<instructions>"\` or close with \`hq2 spawn done ${workRef.workId}\`.`,
              ].join("\n");
              // Defer delivery until AFTER `restoreProtocolQueues()` so saved requester queues are never clobbered!
              // `deliveredAt`/`lastDeliveredPassSeq` are marked only once `flushPendingBootWorkNotices()` confirms delivery,
              // so a stopped requester still receives the notice even across a double restart.
              this.pendingBootWorkNotices.push({
                ownerId: owner.id,
                workSessionId: session.id,
                passSeq: workRef.passSeq,
                message: notice,
                work: workRef,
              });
            }
          }
        } else if (!options.isBoot) {
          const protoPendingPerm = this.protocolManager.hasPendingPermission(session.id);
          const protoBusy = this.protocolManager.isBusy(session.id);
          if (protoPendingPerm && session.status !== "waiting_for_input") {
            session.status = "waiting_for_input";
            anyChanged = true;
          } else if (!protoPendingPerm && protoBusy && session.status !== "working") {
            session.status = "working";
            anyChanged = true;
          }
        }
        continue;
      }

      const live = liveByName.get(session.tmuxSession);

      // Batch H N1b: settle accepted turns whose runner could not survive the daemon stop.
      // - Local protocol sessions: the child runner died with hq2d.
      // - Local tmux sessions: `tmux -L hq2` survives a daemon restart; only a vanished/dead pane
      //   means the turn was lost.
      // - Remote SSH sessions: the remote daemon keeps running the turn; leave it intact until the
      //   host reconnects (`reconcileRemoteAcceptedTurns`).
      if (options.isBoot && session.activeAcceptedTurn && this.isSessionHostLocal(session)) {
        if (session.runtimeMode === "protocol") {
          const bootClaudeMeta =
            session.harness === "claude" && claudeLive && session.harnessSessionId
              ? claudeLive.bySessionId.get(session.harnessSessionId)
              : undefined;
          const bootClaudeBusy =
            bootClaudeMeta?.status === "busy" || bootClaudeMeta?.status === "working";
          if (!this.protocolManager.isBusy(session.id) && !bootClaudeBusy) {
            if (this.settleOrphanedAcceptedTurnOnBoot(session)) anyChanged = true;
          }
        } else if (!live || live.paneDead) {
          if (this.settleOrphanedAcceptedTurnOnBoot(session)) anyChanged = true;
        }
      }
      // Protocol-mode sessions do not require a live tmux pane — reconcile strictly against
      // live ProtocolSessionManager state + Claude's authoritative live session file.
      if (session.runtimeMode === "protocol") {
        if (session.desiredState === "running") {
          const protoPendingPerm =
            this.protocolManager.hasPendingPermission(session.id) ||
            this.hasPendingNotificationAuthForSession(session.id);
          const protoBusy = this.protocolManager.isBusy(session.id);
          const claudeMeta =
            session.harness === "claude" && claudeLive && session.harnessSessionId
              ? claudeLive.bySessionId.get(session.harnessSessionId)
              : undefined;

          if (claudeMeta?.name && claudeMeta.name !== session.title) {
            session.title = claudeMeta.name;
            anyChanged = true;
          }

          const claudeBlocked =
            claudeMeta?.status === "blocked" || claudeMeta?.status === "waiting";
          const claudeBusy =
            claudeMeta?.status === "busy" || claudeMeta?.status === "working";

          // A generic native dialog can outlive a turn. Only a live request should
          // displace a quota pause in the operator's waiting-for-input list.
          const quotaPaused = this.isSessionQuotaPaused(session.id);
          if (protoPendingPerm || (claudeBlocked && !quotaPaused)) {
            if (session.status !== "waiting_for_input") {
              session.status = "waiting_for_input";
              session.lastActivityAt = new Date(nowMs).toISOString();
              session.lastMessageAt = session.lastActivityAt;
              anyChanged = true;
            }
          } else if (protoBusy || (claudeBusy && !quotaPaused)) {
            if (session.status !== "working") {
              session.status = "working";
              if (!protoBusy && claudeBusy) {
                session.statusDetail = "Background task running";
              }
              session.lastActivityAt = new Date(nowMs).toISOString();
              session.lastMessageAt = session.lastActivityAt;
              anyChanged = true;
            }
          } else if (quotaPaused) {
            const qState = this.getEffectiveSessionQuota(session);
            const detail = buildQuotaStatusDetail(qState?.resetsAt);
            if (
              session.status !== "quota_limited" ||
              session.statusDetail !== detail ||
              session.quotaLimitedUntil !== qState?.resetsAt
            ) {
              session.status = "quota_limited";
              session.quotaLimitedUntil = qState?.resetsAt;
              session.statusDetail = detail;
              anyChanged = true;
            }
          } else if (this.protocolManager.getNeedsAttention(session.id)) {
            // The last turn ended needing the human (cancel, refusal, turn limit): keep needs-you
            // and its reason until the next turn starts or the session stops.
            const reason = this.protocolManager.getNeedsAttention(session.id);
            if (session.status !== "waiting_for_input" || session.statusDetail !== reason) {
              session.status = "waiting_for_input";
              session.statusDetail = reason;
              anyChanged = true;
            }
          } else if (
            session.status === "working" ||
            session.status === "waiting_for_input" ||
            session.status === "quota_limited"
          ) {
            session.status = "completed";
            session.statusDetail = undefined;
            session.quotaLimitedUntil = undefined;
            session.lastActivityAt = new Date(nowMs).toISOString();
            session.lastMessageAt = session.lastActivityAt;
            anyChanged = true;
          }

          // A queue can be left on an idle session (restored while the session still
          // looked busy, or queued in a race with a finishing turn). Nothing else would
          // start it, so the watchdog does.
          if (
            session.status === "completed" &&
            !protoBusy &&
            !claudeBusy &&
            !this.isSessionQuotaPaused(session.id) &&
            !this.protocolManager.isDraining(session.id) &&
            this.protocolManager.getQueuedCount(session.id) > 0
          ) {
            void this.protocolManager.drainQueue(session.id).catch((err) => {
              this.log(
                "warn",
                `Failed to drain queue for ${session.name}: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }

          if (
            session.status === "completed" &&
            !protoBusy &&
            !claudeBusy &&
            !this.isSessionQuotaPaused(session.id) &&
            session.queuedWakeups.length > 0 &&
            !this.flushTimers.has(session.id)
          ) {
            this.scheduleWakeupFlush(session.id);
          }
        }
        continue;
      }

      if (live && !live.paneDead) {
        // Preserve pre-existing live tmux sessions on daemon upgrade without disrupting them
        if (!session.runtimeMode) {
          session.runtimeMode = "interactive";
          if (session.harnessSessionId) session.harnessSessionPersisted = true;
          anyChanged = true;
        }
        let justDetached = false;
        if (session.attachedClients !== live.attachedClients) {
          const prevAttached = session.attachedClients;
          session.attachedClients = live.attachedClients;
          anyChanged = true;
          if (prevAttached > 0 && live.attachedClients === 0) {
            justDetached = true;
            this.syncClaudeControlModel(session);
            if (
              session.status === "completed" &&
              (session.queuedWakeups.length > 0 || this.protocolManager.getQueuedCount(session.id) > 0)
            ) {
              this.scheduleWakeupFlush(session.id);
            }
          }
        }

        // Authoritative live sync for Claude Code via ~/.claude/sessions/<pid>.json
        let handledByClaudeLive = false;
        if (session.harness === "claude" && claudeLive) {
          const liveMeta =
            claudeLive.byTmux.get(session.tmuxSession) ??
            (session.harnessSessionId
              ? claudeLive.bySessionId.get(session.harnessSessionId)
              : undefined);

          if (liveMeta) {
            handledByClaudeLive = Boolean(liveMeta.status);
            // Live title sync (picks up `/rename` & Claude auto-titles)
            if (liveMeta.name && liveMeta.name !== session.title) {
              session.title = liveMeta.name;
              const team = session.teamId
                ? this.state.teams.find((t) => t.id === session.teamId)
                : undefined;
              const label = team ? `${team.name}/${session.name}` : liveMeta.name.slice(0, 48);
              void this.tmux.setSessionOption(session.tmuxSession, "@hq2_label", label);
              anyChanged = true;
            }

            if (liveMeta.status === "blocked" || liveMeta.status === "waiting") {
              if (session.status !== "waiting_for_input") {
                session.status = "waiting_for_input";
                session.lastActivityAt = new Date(nowMs).toISOString();
                anyChanged = true;
              }
            } else if (liveMeta.status === "busy" || liveMeta.status === "working") {
              if (session.status === "waiting_for_input") {
                // Verify whether the blocking prompt is still on screen; if user answered it in tmux, resume `working`!
                const pane = await this.tmux.capturePane(session.tmuxSession, {
                  lines: 24,
                  ansi: false,
                });
                const inferred = inferSessionStateFromPane(pane);
                if (inferred.status !== "waiting_for_input") {
                  session.status = "working";
                  session.statusDetail = undefined;
                  session.lastActivityAt = new Date(nowMs).toISOString();
                  session.lastMessageAt = session.lastActivityAt;
                  anyChanged = true;
                }
              } else if (session.status !== "working") {
                session.status = "working";
                session.statusDetail = undefined;
                session.lastActivityAt = new Date(nowMs).toISOString();
                session.lastMessageAt = session.lastActivityAt;
                anyChanged = true;
              }
            } else if (liveMeta.status === "idle" || liveMeta.status === "done") {
              const pane = await this.tmux.capturePane(session.tmuxSession, {
                lines: 24,
                ansi: false,
              });
              const paneModel = inferModelFromPane(pane, session.harness);
              if (this.refreshSessionMetadataFromDisk(session, paneModel)) anyChanged = true;
              const inferred = inferSessionStateFromPane(pane);
              if (inferred.status === "waiting_for_input") {
                if (
                  session.status !== "waiting_for_input" ||
                  session.statusDetail !== inferred.detail
                ) {
                  session.status = "waiting_for_input";
                  session.statusDetail = inferred.detail;
                  session.lastActivityAt = new Date(nowMs).toISOString();
                  anyChanged = true;
                }
              } else if (this.isSessionQuotaPaused(session.id)) {
                const qState = this.getEffectiveSessionQuota(session);
                const detail = buildQuotaStatusDetail(qState?.resetsAt);
                if (
                  session.status !== "quota_limited" ||
                  session.statusDetail !== detail ||
                  session.quotaLimitedUntil !== qState?.resetsAt
                ) {
                  session.status = "quota_limited";
                  session.quotaLimitedUntil = qState?.resetsAt;
                  session.statusDetail = detail;
                  anyChanged = true;
                }
              } else if (session.status !== "completed") {
                session.status = "completed";
                session.statusDetail = undefined;
                session.quotaLimitedUntil = undefined;
                session.lastActivityAt = new Date(nowMs).toISOString();
                anyChanged = true;
              }
              if (
                session.status === "completed" &&
                (session.queuedWakeups.length > 0 ||
                  this.protocolManager.getQueuedCount(session.id) > 0) &&
                session.attachedClients === 0 &&
                !this.flushTimers.has(session.id)
              ) {
                this.scheduleWakeupFlush(session.id);
              }
            }
          }
        }

        // Pane state reconciliation for non-Claude harnesses (and Claude before sessions/<pid>.json exists).
        // Inspects ALL active states (including `completed`) so `completed -> working` and
        // `working -> completed` transitions are always caught even when a hook isn't active.
        if (!handledByClaudeLive) {
      const pane = await this.tmux.capturePane(session.tmuxSession, {
        lines: 24,
        ansi: false,
      });
      const paneModel = inferModelFromPane(pane, session.harness);
      if (session.harness === "claude") {
        if (this.refreshSessionMetadataFromDisk(session, paneModel)) anyChanged = true;
      } else if (paneModel && paneModel !== session.model) {
        session.model = paneModel;
        anyChanged = true;
      }
      if (!this.isSessionQuotaPaused(session.id) && session.status !== "quota_limited") {
        const paneTail = pane.split("\n").slice(-6).join("\n");
        const paneQuota = detectQuotaSignalFromText(session.harness, paneTail, {
          fromAssistantText: true,
        });
        if (paneQuota) {
          void this.handleSessionQuotaSignal(session.id, paneQuota, {});
          anyChanged = true;
          continue;
        }
      }
      const inferred = inferSessionStateFromPane(pane);

      if (this.isSessionQuotaPaused(session.id) && inferred.status !== "working") {
        const qState = this.getEffectiveSessionQuota(session);
        const detail = buildQuotaStatusDetail(qState?.resetsAt);
        if (
          session.status !== "quota_limited" ||
          session.statusDetail !== detail ||
          session.quotaLimitedUntil !== qState?.resetsAt
        ) {
          session.status = "quota_limited";
          session.quotaLimitedUntil = qState?.resetsAt;
          session.statusDetail = detail;
          anyChanged = true;
        }
        continue;
      }

      if (inferred.status === "waiting_for_input") {
        if (
          session.status !== "waiting_for_input" ||
          session.statusDetail !== inferred.detail
        ) {
          session.status = "waiting_for_input";
          session.statusDetail = inferred.detail;
          session.lastActivityAt = new Date(nowMs).toISOString();
          session.lastMessageAt = session.lastActivityAt;
          this.preToolUseSince.delete(session.id);
          anyChanged = true;
        }
      } else if (inferred.status === "working") {
        if (session.status !== "working") {
          session.status = "working";
          session.statusDetail = undefined;
          session.lastActivityAt = new Date(nowMs).toISOString();
          session.lastMessageAt = session.lastActivityAt;
          anyChanged = true;
        }
      } else if (inferred.status === "completed") {
        if (session.status !== "completed") {
          const wasWorking = session.status === "working";
          session.status = "completed";
          session.statusDetail = undefined;
          session.lastActivityAt = new Date(nowMs).toISOString();
          if (wasWorking) session.lastMessageAt = session.lastActivityAt;
          anyChanged = true;
        }
            if (
              (session.queuedWakeups.length > 0 ||
                this.protocolManager.getQueuedCount(session.id) > 0) &&
              session.attachedClients === 0 &&
              !this.flushTimers.has(session.id)
            ) {
              this.scheduleWakeupFlush(session.id);
            }
            if (session.attachedClients === 0) {
              void this.pageAskBridge.flushQueuedForSession(session.id).catch(() => {});
            }
          } else if (justDetached && session.status === "waiting_for_input") {
            session.status = "completed";
            session.statusDetail = undefined;
            session.lastActivityAt = new Date(nowMs).toISOString();
            anyChanged = true;
            if (
              (session.queuedWakeups.length > 0 ||
                this.protocolManager.getQueuedCount(session.id) > 0) &&
              !this.flushTimers.has(session.id)
            ) {
              this.scheduleWakeupFlush(session.id);
            }
            void this.pageAskBridge.flushQueuedForSession(session.id).catch(() => {});
          } else if (
            session.desiredState === "running" &&
            (session.status === "crashed" || session.status === "stopped")
          ) {
            session.status = "completed";
            session.statusDetail = undefined;
            session.lastActivityAt = new Date(nowMs).toISOString();
            anyChanged = true;
          }
        }
        continue;
      }

      // Session tmux pane is NOT running!
      if (session.desiredState !== "running") {
        if (session.status !== "stopped") {
          session.status = "stopped";
          anyChanged = true;
        }
        continue;
      }

      if (session.status === "crashed" || session.status === "error") {
        continue; // Circuit breaker tripped or missing binary; wait for manual `r` / `hq2 start`
      }

      // Boot recovery does not penalize the crash-loop window
      if (!options.isBoot) {
        session.restartCountWindow = session.restartCountWindow.filter(
          (t) => nowMs - t <= CRASH_LOOP_WINDOW_MS,
        );
        session.restartCountWindow.push(nowMs);

        if (session.restartCountWindow.length >= CRASH_LOOP_THRESHOLD) {
          session.status = "crashed";
          session.statusDetail = `Crashed ${CRASH_LOOP_THRESHOLD} times within ${Math.round(CRASH_LOOP_WINDOW_MS / 1000)}s`;
          session.lastActivityAt = new Date(nowMs).toISOString();
          this.recordInterruptedTurnIfNeeded(session);
          anyChanged = true;
          this.broadcast({
            type: "notice",
            level: "error",
            text: `Session "${session.name}" tripped crash-loop circuit breaker; press r to resume manually.`,
          });
          continue;
        }
      }

      // Respawn via native `--resume`
      try {
        session.status = "working";
        session.statusDetail = options.isBoot ? "Restoring after reboot" : "Resuming after exit";
        session.lastActivityAt = new Date(nowMs).toISOString();
        const teamName = session.teamId
          ? (this.state.teams.find((t) => t.id === session.teamId)?.name ?? "")
          : "";
        const nudgePrompt = await this.renderSystemPrompt(
          options.isBoot ? "resume-boot" : "resume-crash",
          {
            "agent.name": session.name,
            "agent.profile": session.boardProfile ?? session.name,
            "agent.branch": session.branch ?? "",
            "agent.host": session.host,
            "agent.cwd": session.cwd,
            "agent.harness": session.harness,
            "team.name": teamName,
          },
          {
            repoRoot: session.repoRoot,
            fallback: options.isBoot
              ? "Session restored after machine restart. Check git status and continue if work remains."
              : "Session restarted after unexpected exit. Check current state and continue.",
          },
        );
        const built = await this.buildHarnessLaunch(session, "resume", {
          nudgePrompt: nudgePrompt || undefined,
        });
        await this.writePreLaunchFiles(session.cwd, built.preLaunchFiles);
        await this.spawnInTmux(session, built);
        anyChanged = true;
      } catch (err) {
        session.status = "crashed";
        session.statusDetail = err instanceof Error ? err.message : String(err);
        this.recordInterruptedTurnIfNeeded(session);
        anyChanged = true;
      }
    }

    if (anyChanged) {
      this.saveState();
      this.updateWaitingBanner();
      this.broadcastSnapshot();
      if (!options.isBoot) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
    }
  }

  private scheduleWakeupFlush(sessionId: string): void {
    this.clearFlushTimer(sessionId);
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionId);
      void this.flushQueuedWakeups(sessionId).catch((err) => {
        this.log(
          "warn",
          `Queued wakeup flush failed for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.wakeupFlushDelayMs);
    timer.unref?.();
    this.flushTimers.set(sessionId, timer);
  }

  private clearFlushTimer(sessionId: string): void {
    const existing = this.flushTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.flushTimers.delete(sessionId);
    }
  }

  /**
   * Renders the prompt for a session's pending wakeups (one entry per thread). A lone
   * thread with a single new message uses the `board-wakeup` prompt; anything else lists
   * every thread with its count, "since" time and authors.
   */
  /**
   * Returns the exact CLI command agents & tmux bindings should invoke.
   * In preview mode, binds the absolute `hq2Bin`, `HQ2_HOME`, `HQ2_SOCKET`, and `HQ2_TMUX_SOCKET`
   * so shell startup PATH reordering can NEVER hit the stable `hq2` binary (reviews 472–474).
   */
  getAgentCliCommand(): string {
    if (!this.previewMode) return "hq2";
    const tmuxPart = this.tmux.socketName
      ? ` HQ2_TMUX_SOCKET=${JSON.stringify(this.tmux.socketName)}`
      : "";
    return `HQ2_HOME=${JSON.stringify(this.hq2Home)} HQ2_SOCKET=${JSON.stringify(this.socketPath)}${tmuxPart} HQ2_PREVIEW=1 ${JSON.stringify(this.hq2Bin)}`;
  }

  private getPrivateWakeupPromptsPath(): string {
    return join(this.hq2Home, "private-assignments", "pending-prompts.json");
  }

  private loadPrivateWakeupPromptsFromDisk(): void {
    const filePath = this.getPrivateWakeupPromptsPath();
    if (!existsSync(filePath)) return;
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        prompts?: Record<string, unknown>;
      };
      if (parsed?.version !== 1 || !parsed.prompts || typeof parsed.prompts !== "object") return;
      for (const [key, value] of Object.entries(parsed.prompts)) {
        if (typeof value === "string" && value.length > 0) {
          this.privateWakeupPrompts.set(key, value);
        }
      }
    } catch {
      // ignore corrupt sidecar
    }
  }

  private persistQueuedPrivatePromptOrThrow(
    sessionId: string,
    event: WakeupEvent,
    promptText?: string,
  ): void {
    if (!this.isPrivateAssignmentWakeup(event)) return;
    const msgId = event.messageId?.trim();
    if (!msgId || !promptText) return;
    const key = `${sessionId}\0${msgId}`;
    const prev = this.privateWakeupPrompts.get(key);
    this.privateWakeupPrompts.set(key, promptText);
    try {
      this.savePrivateWakeupPromptsToDisk({ throwOnError: true });
    } catch (err) {
      if (prev !== undefined) {
        this.privateWakeupPrompts.set(key, prev);
      } else {
        this.privateWakeupPrompts.delete(key);
      }
      throw err;
    }
  }

  private clearPrivateWakeupPromptsForSession(
    sessionId: string,
    options?: { throwOnError?: boolean },
  ): boolean {
    const prefix = `${sessionId}\0`;
    const removed: Array<[string, string]> = [];
    for (const [key, val] of [...this.privateWakeupPrompts.entries()]) {
      if (key.startsWith(prefix)) {
        this.privateWakeupPrompts.delete(key);
        removed.push([key, val]);
      }
    }
    if (removed.length > 0) {
      try {
        this.savePrivateWakeupPromptsToDisk(options);
      } catch (err) {
        for (const [key, val] of removed) {
          this.privateWakeupPrompts.set(key, val);
        }
        throw err;
      }
      return true;
    }
    return false;
  }

  private savePrivateWakeupPromptsToDisk(options?: { throwOnError?: boolean }): void {
    const filePath = this.getPrivateWakeupPromptsPath();
    if (this.privateWakeupPrompts.size === 0) {
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch (err) {
          if (options?.throwOnError) throw err;
        }
      }
      return;
    }
    const dir = dirname(filePath);
    let tmpPath: string | null = null;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // non-fatal
      }
      const prompts: Record<string, string> = {};
      for (const [k, v] of this.privateWakeupPrompts.entries()) {
        prompts[k] = v;
      }
      tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ version: 1, prompts }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // non-fatal
      }
      renameSync(tmpPath, filePath);
      tmpPath = null;
    } catch (err) {
      if (tmpPath && existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      this.log(
        "warn",
        `Failed to persist private assignment prompts: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  private async renderThreadNotes(session: AgentSession, wakeups: WakeupEvent[]): Promise<string> {
    if (wakeups.length === 0) return "";
    const cli = this.getAgentCliCommand();
    const boardFlags = this.boardRouter.getResolvedTarget().flagsString;
    const flagSuffix = boardFlags?.trim() ? ` ${boardFlags.trim()}` : "";
    const hashed = (channel: string) => (channel.startsWith("#") ? channel : `#${channel}`);
    const only = wakeups[0]!;
    if (wakeups.length === 1 && this.isPrivateAssignmentWakeup(only)) {
      if (only.messageId) {
        const stored = this.privateWakeupPrompts.get(`${session.id}\0${only.messageId}`);
        if (stored) return stored;
      }
      // NEVER fall back to `only.summary` (which is only an opaque label, never the real prompt body).
      return "";
    }
    if (wakeups.length === 1 && (only.count ?? 1) === 1) {
      if (only.threadId.startsWith("local_")) {
        const inline = formatInlineWakeupMessages(only);
        const asFlag = session.kind === "assistant" ? " --as hq2" : "";
        return `New message in local conversation ${hashed(only.channel)} (thread ${only.threadId}):\n\n${inline}\n\nReply directly with \`${cli} board reply ${only.threadId} "..."${asFlag}\`, or read earlier messages with \`${cli} board read ${only.threadId} --tail 10\`.`;
      }
      const rendered = await this.renderSystemPrompt(
        "board-wakeup",
        {
          "event.threadId": only.threadId,
          "event.channel": hashed(only.channel),
          "event.reason": only.reason,
          "event.messageId": only.messageId ?? "",
          "event.messages": formatInlineWakeupMessages(only),
          "board.flags": boardFlags,
          "board.flagSuffix": flagSuffix,
          "agent.name": session.name,
          "agent.profile": session.kind === "assistant" ? "hq2" : (session.boardProfile ?? session.name),
        },
        {
          repoRoot: session.repoRoot,
          fallback: formatWakeupPrompt(only, boardFlags, this.getAgentCliCommand()),
        },
      );
      const previewRewritten = this.previewMode
        ? rendered.replace(/\bhq2 (board|artifact|send|peers)\b/g, `${cli} $1`)
        : rendered;
      if (session.kind === "assistant") {
        return `${previewRewritten}\n\n(Target routing: post your reply explicitly to ${hashed(only.channel)} thread \`${only.threadId}\` with \`${cli} board reply ${only.threadId} "..." --as hq2\` so concurrent conversations never mix.)`;
      }
      return previewRewritten;
    }
    const threadNotes = formatThreadNotes(wakeups);
    const renderedBatch = await this.renderSystemPrompt(
      "board-wakeup-batch",
      {
        count: wakeups.length,
        threadNotes,
        threadIds: wakeups.map((w) => w.threadId).join(", "),
        channels: [...new Set(wakeups.map((w) => hashed(w.channel)))].join(", "),
        "board.flags": boardFlags,
        "board.flagSuffix": flagSuffix,
        "agent.name": session.name,
        "agent.profile": session.kind === "assistant" ? "hq2" : (session.boardProfile ?? session.name),
      },
      {
        repoRoot: session.repoRoot,
        fallback: `New activity on Vercel Board in ${wakeups.length} threads:\n${threadNotes}\n\nReply directly with \`hq2 board reply <id> "..."\` (fast) where the inline messages have everything you need, or read earlier context with \`hq2 board read <id> --tail 10\` (fallback: \`vercel board read <id>${flagSuffix}\`). Keep every reply and artifact (\`hq2 artifact publish --thread <id> ...\`) strictly scoped to its originating thread ID — never mix threads. Only teammates explicitly mentioned as \`@hq2/<profile>\` are woken (code-quoted mentions do not wake anyone; never write \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning).`,
      },
    );
    if (session.kind === "assistant") {
      return `${renderedBatch}\n\n(Target routing: reply to each thread separately with \`hq2 board reply <threadId> "..." --as hq2\` so concurrent group conversations never mix.)`;
    }
    return renderedBatch;
  }

  private syncProtocolQueueInState(sessionId: string): void {
    const queue = this.protocolManager.getQueueSnapshot(sessionId);
    const queues = { ...(this.state.protocolQueues ?? {}) };
    if (queue.length > 0) queues[sessionId] = queue;
    else delete queues[sessionId];
    this.state.protocolQueues = Object.keys(queues).length > 0 ? queues : undefined;
  }

  private persistProtocolQueue(sessionId: string): void {
    // Restore writes every queue back once it has finished, not once per session.
    if (this.restoringQueues) return;
    this.syncProtocolQueueInState(sessionId);
    this.saveState();
  }

  /**
   * One-time import of queued messages exported from a daemon that only kept its queues
   * in memory (`scripts/export-queues.ts`). The export has texts only, so the source of
   * each entry is recovered from its header. The file is renamed once read so it is never
   * imported twice; a file that cannot be parsed is left in place.
   */
  private readQueueCarryover(): Record<string, QueuedPrompt[]> {
    const carryPath = join(this.hq2Home, QUEUE_CARRYOVER_FILE);
    if (!existsSync(carryPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(carryPath, "utf8")) as {
        version?: unknown;
        queues?: unknown;
      };
      if (parsed.version !== 1 || !parsed.queues || typeof parsed.queues !== "object") {
        throw new Error("unexpected shape (want { version: 1, queues: { <sessionId>: string[] } })");
      }
      const result: Record<string, QueuedPrompt[]> = {};
      let total = 0;
      for (const [sessionId, texts] of Object.entries(parsed.queues as Record<string, unknown>)) {
        if (!Array.isArray(texts)) continue;
        const items = texts
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((text) => ({ text, source: classifyCarriedOver(text) }));
        if (items.length === 0) continue;
        result[sessionId] = items;
        total += items.length;
      }
      renameSync(carryPath, join(this.hq2Home, QUEUE_CARRYOVER_IMPORTED_FILE));
      this.log(
        "info",
        `Imported ${total} queued message(s) for ${Object.keys(result).length} session(s) from ${QUEUE_CARRYOVER_FILE}`,
      );
      return result;
    } catch (err) {
      this.log(
        "warn",
        `Ignoring ${QUEUE_CARRYOVER_FILE}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {};
    }
  }

  /**
   * Restores persisted message queues for running protocol sessions, drops the rest, and
   * starts draining any restored queue whose session is idle.
   */
  private async restoreProtocolQueues(): Promise<void> {
    const persisted: Record<string, QueuedPrompt[]> = { ...(this.state.protocolQueues ?? {}) };
    for (const [sessionId, items] of Object.entries(this.readQueueCarryover())) {
      persisted[sessionId] = [...(persisted[sessionId] ?? []), ...items];
    }
    this.state.protocolQueues = undefined;
    const restoredIds: string[] = [];
    this.restoringQueues = true;
    try {
      for (const [sessionId, items] of Object.entries(persisted)) {
        const session = this.state.sessions.find((s) => s.id === sessionId);
        if (!session) continue;
        // Never replay queued prompts for ephemeral work sessions on boot (restart safety).
        if (session.kind === "work") {
          session.queuedMessagesCount = 0;
          continue;
        }
        if (!Array.isArray(items) || !this.supportsProtocol(session.harness)) {
          session.queuedMessagesCount = 0;
          continue;
        }
        // Running sessions restore their full queue; stopped sessions drop ordinary stale
        // prompts but retain explicitly marked durable receipts (e.g. teleported outbox items)
        // without starting the stopped agent.
        const toRestore =
          session.desiredState === "running"
            ? items
            : items.filter((item) => item?.preserveAcrossRestart === true);
        if (toRestore.length === 0) {
          session.queuedMessagesCount = 0;
          continue;
        }
        this.protocolManager.restoreQueue(session, toRestore);
        session.queuedMessagesCount = toRestore.length;
        restoredIds.push(sessionId);
      }
    } finally {
      this.restoringQueues = false;
    }
    // A counter saved by a daemon whose queue did not survive would otherwise show
    // messages that no longer exist.
    for (const session of this.state.sessions) {
      if (!restoredIds.includes(session.id) && session.queuedMessagesCount) {
        session.queuedMessagesCount = 0;
      }
    }
    for (const sessionId of restoredIds) this.persistProtocolQueue(sessionId);
    if (restoredIds.length === 0) this.saveState();

    for (const sessionId of restoredIds) {
      const session = this.state.sessions.find((s) => s.id === sessionId);
      if (!session || session.desiredState !== "running" || session.runtimeMode !== "protocol") continue;
      if (
        session.status !== "completed" ||
        this.protocolManager.isBusy(sessionId) ||
        this.isSessionQuotaPaused(sessionId)
      ) {
        continue;
      }
      // Not awaited: some drivers only resolve a turn start when the whole turn ends,
      // and the daemon must finish starting (socket, watchdog) regardless.
      void this.protocolManager.drainQueue(sessionId).catch((err) => {
        this.log(
          "warn",
          `Failed to drain restored queue for ${session.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    // Drain any persisted private-assignment runner queues for idle protocol-capable sessions
    for (const session of this.state.sessions) {
      if (
        session.desiredState !== "running" ||
        session.kind === "work" ||
        !this.supportsProtocol(session.harness) ||
        !this.protocolManager.hasPersistedPrivateQueues(session.id)
      ) {
        continue;
      }
      if (
        session.status !== "completed" ||
        this.isSessionQuotaPaused(session.id) ||
        (session.runtimeMode === "protocol"
          ? this.protocolManager.isBusy(session.id)
          : session.attachedClients > 0)
      ) {
        continue;
      }
      void this.protocolManager.drainPrivateQueues(session).catch((err) => {
        this.log(
          "warn",
          `Failed to drain restored private queue for ${session.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  /**
   * Hands a protocol-mode session's held wakeups to the runner so they ride along with
   * its next merged turn. Nothing is removed until `commit`, and wakeups that arrive in
   * between stay pending.
   */
  private cloneWakeupEvent(w: WakeupEvent): WakeupEvent {
    return {
      ...w,
      ...(w.messages ? { messages: w.messages.map((m) => ({ ...m })) } : {}),
    };
  }

  private selectIsolatedWakeupBatch(wakeups: readonly WakeupEvent[]): WakeupEvent[] {
    if (wakeups.length === 0) return [];
    const head = wakeups[0]!;
    if (head.assignmentId || head.noBoardCoalesce) {
      return [head];
    }
    return wakeups.filter((w) => !w.assignmentId && !w.noBoardCoalesce);
  }

  private cloneWakeupBatch(wakeups: readonly WakeupEvent[]): WakeupEvent[] {
    return wakeups.map((w) => this.cloneWakeupEvent(w));
  }

  /**
   * Retires ONLY the frozen source-message IDs (and wakeup IDs without message arrays) that were
   * captured before render/send from the live `session.queuedWakeups`, preserving any same-thread
   * or different-thread replies coalesced into `session.queuedWakeups` while a flush was in flight (A50@8).
   */
  private retireFlushedWakeupBatch(session: AgentSession, frozenBatch: readonly WakeupEvent[]): void {
    const sentWakeupIds = new Set<string>();
    const sentMessageIds = new Set<string>();
    for (const w of frozenBatch) {
      sentWakeupIds.add(w.id);
      if (w.messageId?.trim()) sentMessageIds.add(w.messageId.trim());
      for (const m of w.messages ?? []) {
        if (m.id?.trim()) sentMessageIds.add(m.id.trim());
      }
    }

    const nextQueue: WakeupEvent[] = [];
    for (const q of session.queuedWakeups) {
      if (q.messages && q.messages.length > 0) {
        const unsent = q.messages.filter((m) => {
          const mid = m.id?.trim();
          return mid ? !sentMessageIds.has(mid) : !sentWakeupIds.has(q.id);
        });
        if (unsent.length === 0) continue;
        if (unsent.length === q.messages.length) {
          nextQueue.push(q);
        } else {
          const last = unsent[unsent.length - 1]!;
          nextQueue.push({
            ...q,
            messages: unsent.map((m) => ({ ...m })),
            count: unsent.length,
            messageId: last.id,
            author: last.author || q.author,
            summary: last.text.replace(/\s+/g, " ").trim().slice(0, 140) || q.summary,
            receivedAt: last.createdAt || q.receivedAt,
          });
        }
      } else {
        const qMsgId = q.messageId?.trim();
        if (sentWakeupIds.has(q.id) || (qMsgId && sentMessageIds.has(qMsgId))) {
          continue;
        }
        nextQueue.push(q);
      }
    }
    session.queuedWakeups = nextQueue;
  }

  private async takePendingThreadNotes(
    sessionId: string,
  ): Promise<{
    text: string;
    assignmentId?: string;
    sourceMessageId?: string;
    beforeWrite(): void;
    commit(status?: "dispatched" | "uncertain"): void;
    release(): void;
  } | null> {
    this.promoteInterruptedSubmittingAssignments();
    if (this.inFlightQueuedWakeupFlushes.has(sessionId)) return null;
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session || session.desiredState !== "running") return null;
    if (session.runtimeMode !== "protocol" || session.queuedWakeups.length === 0) return null;
    if (
      session.status === "quota_limited" ||
      session.status === "crashed" ||
      session.status === "error" ||
      session.status === "stopped" ||
      this.isSessionQuotaPaused(sessionId)
    ) {
      return null;
    }

    // Claim in-flight flush ownership BEFORE awaiting `renderThreadNotes` so concurrent
    // `reconcileRoleAssignmentsAndHeldQueue()` / `flushQueuedWakeups()` cannot steal or
    // double-send this session's `queuedWakeups` while notes are being prepared (A50@9).
    this.inFlightQueuedWakeupFlushes.add(sessionId);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.inFlightQueuedWakeupFlushes.delete(sessionId);
      const live = this.state.sessions.find((s) => s.id === sessionId);
      if (
        live &&
        (live.status === "crashed" ||
          live.status === "error" ||
          live.status === "stopped" ||
          live.status === "quota_limited") &&
        live.queuedWakeups.some((w) => w.addressedToRole)
      ) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
    };

    const batch = this.cloneWakeupBatch(this.selectIsolatedWakeupBatch(session.queuedWakeups));
    const lastTaken = batch[batch.length - 1];
    let text: string;
    try {
      text = await this.renderThreadNotes(session, batch);
    } catch (err) {
      release();
      throw err;
    }

    if (!text) {
      release();
      return null;
    }

    // Re-check live session eligibility AFTER `await renderThreadNotes` so if the session hit
    // quota or crashed mid-render, we discard the stale frozen batch and release ownership
    // instead of dispatching it to an unavailable cover (A50@9).
    const liveSession = this.state.sessions.find((s) => s.id === sessionId);
    const liveUnavailable =
      !liveSession ||
      liveSession.desiredState !== "running" ||
      liveSession.status === "stopped" ||
      liveSession.status === "quota_limited" ||
      liveSession.status === "crashed" ||
      liveSession.status === "error" ||
      this.isSessionQuotaPaused(sessionId) ||
      isSessionUnavailableForPointPerson(liveSession, {
        harnessQuotas: this.getMergedHarnessQuotas(),
        probingQuotaKeys: this.getMergedProbingQuotaKeys(),
        disconnectedHosts: this.getDisconnectedHostAliases(),
      }).unavailable;
    if (liveUnavailable) {
      release();
      return null;
    }

    // Also ensure every role-addressed item in the frozen batch is still owned/present on this
    // session (not already dispatched elsewhere).
    const hasStaleRoleOwnership = batch.some((w) => {
      if (!w.addressedToRole || !w.roleConversationId) return false;
      const ids = this.extractRoleWakeupMessageIds(w);
      return ids.some((msgId) => {
        const key = this.roleAssignmentKey(w.roleConversationId!, msgId);
        const existing = this.state.roleMessageAssignments?.[key];
        if (
          this.isTerminalRoleAssignmentStatus(existing?.status) ||
          existing?.status === "submitting"
        ) {
          return true;
        }
        if (existing?.status === "reserved" && existing.sessionId !== sessionId) return true;
        return !this.hasQueuedRoleMessageOnSession(sessionId, msgId);
      });
    });
    if (hasStaleRoleOwnership) {
      release();
      return null;
    }

    const isPrivateBatch = Boolean(
      batch.length === 1 && lastTaken && this.isPrivateAssignmentWakeup(lastTaken),
    );
    return {
      text,
      ...(isPrivateBatch && lastTaken?.assignmentId ? { assignmentId: lastTaken.assignmentId } : {}),
      ...(isPrivateBatch && lastTaken?.messageId ? { sourceMessageId: lastTaken.messageId } : {}),
      beforeWrite: () => {
        this.markRoleWakeupsSubmitting(session.id, batch);
      },
      commit: (status: "dispatched" | "uncertain" = "dispatched") => {
        try {
          this.retireFlushedWakeupBatch(session, batch);
          let privatePromptsChanged = false;
          for (const w of batch) {
            if (w.messageId && this.isPrivateAssignmentWakeup(w)) {
              if (this.privateWakeupPrompts.delete(`${session.id}\0${w.messageId}`)) {
                privatePromptsChanged = true;
              }
            }
            this.markRoleWakeupDispatched(session.id, w, status);
            if (w.addressedToRole) {
              const ids: string[] = [wakeupOutboxKey(w)];
              for (const m of w.messages ?? []) {
                if (m.id?.trim()) ids.push(`board:${m.id.trim()}`);
              }
              this.teleportCoordinator.recordDeliveredIds(session.id, ids);
            }
          }
          if (privatePromptsChanged) {
            this.savePrivateWakeupPromptsToDisk();
          }
          if (status === "dispatched" && !isPrivateBatch) {
            session.statusDetail = `Wakeup (${batch.length})`;
            const distinctThreadIds = [
              ...new Set(batch.map((w) => w.threadId.trim()).filter(Boolean)),
            ];
            if (lastTaken) {
              session.activeBoardThreadId = lastTaken.threadId;
              session.activeBoardThreadIds =
                distinctThreadIds.length > 0 ? distinctThreadIds : undefined;
              session.activeBoardChannel =
                lastTaken.channel.trim().replace(/^#/, "") || undefined;
            }
          }
          this.saveState();
          this.broadcast({ type: "session.updated", session });
        } finally {
          release();
        }
      },
      release,
    };
  }

  async flushQueuedWakeups(sessionId: string): Promise<boolean> {
    this.promoteInterruptedSubmittingAssignments();
    const session = this.state.sessions.find((s) => s.id === sessionId);
    if (!session) return false;
    if (this.inFlightQueuedWakeupFlushes.has(sessionId)) return false;
    this.inFlightQueuedWakeupFlushes.add(sessionId);
    try {
      if (this.isSessionTeleportFenced(session)) return false;
      const inProtocol = session.runtimeMode === "protocol";
      const hasQueuedWakeups = session.queuedWakeups.length > 0;
      const hasQueuedInteractiveDms =
        !inProtocol && this.protocolManager.getQueuedCount(session.id) > 0;
      const hasQueuedPrivateRunnerPrompts =
        this.supportsProtocol(session.harness) &&
        this.protocolManager.hasPersistedPrivateQueues(session.id);
      if (!hasQueuedWakeups && !hasQueuedInteractiveDms && !hasQueuedPrivateRunnerPrompts) {
        return false;
      }
      this.syncClaudeControlModel(session);
      if (this.isSessionQuotaPaused(session.id)) return false;
      if (inProtocol) {
        if (
          session.status !== "completed" ||
          this.protocolManager.isBusy(session.id) ||
          this.protocolManager.isDraining(session.id)
        ) {
          return false;
        }
      } else {
        if (session.status !== "completed" || session.attachedClients > 0) return false;
      }

      if (!hasQueuedWakeups && !hasQueuedInteractiveDms && hasQueuedPrivateRunnerPrompts) {
        return await this.protocolManager.drainPrivateQueues(session);
      }

      // Deep-clone queued batch WITHOUT splicing or marking `"dispatched"` before native transport
      // acceptance so (a) pre-acceptance transport errors stay retryable and (b) same-thread or
      // different-thread replies coalesced into `session.queuedWakeups` while in flight are NEVER
      // mutated into this batch or prematurely marked `"dispatched"` (A50@7, A50@8).
      const batch = this.cloneWakeupBatch(this.selectIsolatedWakeupBatch(session.queuedWakeups));
      const distinctThreadIds = [
        ...new Set(batch.map((w) => w.threadId.trim()).filter(Boolean)),
      ];
      const activeThreadIds = distinctThreadIds.length > 0 ? distinctThreadIds : undefined;
      const lastBatch = batch[batch.length - 1];
      const lastChannel = lastBatch?.channel.trim().replace(/^#/, "") || undefined;
      const isPrivateBatch = Boolean(
        batch.length === 1 && lastBatch && this.isPrivateAssignmentWakeup(lastBatch),
      );

      if (!inProtocol) {
        if (hasQueuedInteractiveDms) {
          if (!(await this.tmux.hasSession(session.tmuxSession))) return false;
          if (this.supportsProtocol(session.harness) && session.harnessSessionId) {
            this.protocolManager.syncFromDisk(session, 160);
            await this.tmux.killSession(session.tmuxSession);
            session.runtimeMode = "protocol";
            this.saveState();
            this.broadcast({ type: "session.updated", session });
            await this.protocolManager.drainQueue(session.id);
            return true;
          }
          const queuedPrompts = this.protocolManager.takeQueuedPromptsSilent(session.id);
          if (queuedPrompts.length > 0) {
            const combined = queuedPrompts.map((q) => q.text).join("\n\n");
            const directPrompts = queuedPrompts.filter(
              (q) => Boolean(q.directTurn) || q.source?.kind === "human",
            );
            const prevActiveTurn = session.activeAcceptedTurn;
            let recordedDirectTurn = false;
            if (
              directPrompts.length > 0 &&
              !session.activeAcceptedTurn &&
              session.kind !== "work" &&
              session.kind !== "assistant"
            ) {
              const firstDirect = directPrompts[0]!;
              const parts = directPrompts
                .map((q) => (q.directTurn?.summary ?? q.text).trim())
                .filter(Boolean);
              const summary = formatCombinedTurnSummary(parts, 500, "\n\n");
              if (summary) {
                session.activeAcceptedTurn = {
                  kind: "direct",
                  conversationId: `direct:${session.id}`,
                  channel: "",
                  threadId: "",
                  sourceMessageId: firstDirect.directTurn?.sourceMessageId ?? `direct:${randomUUID()}`,
                  summary,
                  baseSummary: summary,
                  startedAt: new Date().toISOString(),
                };
                recordedDirectTurn = true;
              }
            }
            // A105@4: atomically persist queue removal AND ownership transfer (`activeAcceptedTurn`)
            // in ONE `saveState()` commit before writing any bytes to tmux so a crash at the first
            // on-disk checkpoint never drops the batch.
            session.queuedMessagesCount = this.protocolManager.getQueuedCount(session.id);
            this.syncProtocolQueueInState(session.id);
            this.saveState();
            try {
              await this.tmux.sendText(session.tmuxSession, combined, true);
            } catch (err) {
              const stage =
                err && typeof err === "object"
                  ? (err as { tmuxSendStage?: string }).tmuxSendStage
                  : undefined;
              const tmuxStderr =
                err &&
                typeof err === "object" &&
                typeof (err as { tmuxStderr?: unknown }).tmuxStderr === "string"
                  ? (err as { tmuxStderr: string }).tmuxStderr
                  : "";
              const tmuxCode =
                err && typeof err === "object"
                  ? (err as { tmuxCode?: string | number }).tmuxCode
                  : undefined;
              // A105@6 / Fable #268: classify definite pre-write refusal strictly from structured
              // `tmuxStderr` or `tmuxCode === "ENOENT"` — NEVER inspect `err.message` (which may
              // contain user prompt text). Empty or missing `tmuxStderr` stays inspect-only.
              const isDefinitePreWrite =
                stage === "literal" &&
                (tmuxCode === "ENOENT" ||
                  /can't find (?:pane|session|window)|no server running on|error connecting to .*\((?:No such file or directory|Connection refused)\)|session not found/i.test(
                    tmuxStderr,
                  ));
              if (isDefinitePreWrite) {
                // Definite pre-write refusal (zero bytes reached pane): atomically restore the
                // batch ahead of any new arrivals and clear the tentative active turn so retry works.
                this.protocolManager.prependQueuedPromptsSilent(session.id, queuedPrompts);
                session.queuedMessagesCount = this.protocolManager.getQueuedCount(session.id);
                this.syncProtocolQueueInState(session.id);
                if (recordedDirectTurn) {
                  session.activeAcceptedTurn = prevActiveTurn;
                }
                this.saveState();
                this.broadcast({ type: "session.updated", session });
              } else if (recordedDirectTurn) {
                // Ambiguous submission (e.g. text reached pane and Enter ack was lost): keep the
                // queue emptied (zero automatic replays) and surface ONE inspectable record.
                this.recordInterruptedTurnIfNeeded(session, {
                  uncertainDispatch: true,
                  manualInspectOnly: true,
                });
                this.saveState();
                this.broadcast({ type: "session.updated", session });
                this.broadcastSnapshot();
              }
              throw err;
            }
            session.status = "working";
            session.lastActivityAt = new Date().toISOString();
            this.saveState();
            this.broadcast({ type: "session.updated", session });
            return true;
          }
        }
        if (!isPrivateBatch && !(await this.tmux.hasSession(session.tmuxSession))) {
          return false;
        }
      }

      if (isPrivateBatch && !this.supportsProtocol(session.harness)) {
        this.log(
          "warn",
          `Refusing tmux fallback for queued private assignment on non-protocol harness "${session.harness}" (${session.id}).`,
        );
        return false;
      }

      const promptText = await this.renderThreadNotes(session, batch);

      if (!promptText) {
        // Never retire a private assignment queue entry if its prompt body is missing!
        if (!isPrivateBatch) {
          this.retireFlushedWakeupBatch(session, batch);
          this.saveState();
        }
        return false;
      }

      const commitFlushedBatch = (status: "dispatched" | "uncertain" = "dispatched") => {
        // Retire ONLY the frozen sent message IDs from the live queue (preserving any newly arrived
        // same-thread or different-thread wakeups), then persist `"dispatched"` / `"uncertain"` in
        // `state.json` BEFORE clearing `workspace.json` `roleDelivery` markers.
        this.retireFlushedWakeupBatch(session, batch);
        let privatePromptsChanged = false;
        for (const w of batch) {
          if (w.messageId && this.isPrivateAssignmentWakeup(w)) {
            if (this.privateWakeupPrompts.delete(`${session.id}\0${w.messageId}`)) {
              privatePromptsChanged = true;
            }
          }
          this.markRoleWakeupDispatched(session.id, w, status);
          if (w.addressedToRole) {
            const ids: string[] = [wakeupOutboxKey(w)];
            for (const m of w.messages ?? []) {
              if (m.id?.trim()) ids.push(`board:${m.id.trim()}`);
            }
            this.teleportCoordinator.recordDeliveredIds(session.id, ids);
          }
        }
        if (privatePromptsChanged) {
          this.savePrivateWakeupPromptsToDisk();
        }
        this.saveState();
        this.broadcast({ type: "session.updated", session });
      };

      const hasRoleWakeups = batch.some((w) => w.addressedToRole && w.roleConversationId);
      const flushAcceptedTurnMeta =
        !isPrivateBatch && lastBatch?.threadId
          ? this.buildActiveAcceptedTurn(
              session,
              lastBatch,
              lastChannel ?? lastBatch.channel,
              lastBatch.threadId,
            )
          : undefined;
      const prevFlushAcceptedTurn = session.activeAcceptedTurn;
      const flushAcceptedTurnKey = flushAcceptedTurnMeta
        ? this.roleAssignmentKey(
            flushAcceptedTurnMeta.conversationId,
            flushAcceptedTurnMeta.sourceMessageId,
          )
        : null;
      const flushSendOpts =
        hasRoleWakeups || flushAcceptedTurnMeta
          ? {
              onBeforePromptWrite: () => {
                if (hasRoleWakeups) {
                  this.markRoleWakeupsSubmitting(session.id, batch);
                }
                if (flushAcceptedTurnMeta) {
                  session.activeAcceptedTurn = flushAcceptedTurnMeta;
                  this.saveState();
                }
              },
            }
          : undefined;

      if (isPrivateBatch) {
        const assignmentId = lastBatch?.assignmentId || lastBatch?.threadId;
        if (!this.supportsProtocol(session.harness) || !assignmentId) {
          return false;
        }
        const privRes = await this.protocolManager.sendPrivateAssignmentMessage(
          session,
          assignmentId,
          promptText,
          {
            ...flushSendOpts,
            ...(lastBatch?.messageId ? { sourceMessageId: lastBatch.messageId } : {}),
          },
        );
        if (privRes.dispatchOutcome === "uncertain") {
          commitFlushedBatch("uncertain");
          return false;
        }
        if (
          (privRes.dispatchOutcome === "pre_prompt_failed" || privRes.accepted === false) &&
          !privRes.queued &&
          !privRes.steered
        ) {
          this.saveState();
          return false;
        }
        commitFlushedBatch("dispatched");
        return true;
      }

      if (inProtocol) {
        const prevDetail = session.statusDetail;
        const prevThreadId = session.activeBoardThreadId;
        const prevThreadIds = session.activeBoardThreadIds;
        const prevChannel = session.activeBoardChannel;
        session.statusDetail = `Wakeup (${batch.length})`;
        session.activeBoardThreadId = lastBatch?.threadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = lastChannel;
        let sendRes:
          | {
              queued: boolean;
              steered: boolean;
              accepted?: boolean;
              dispatchOutcome?: ProtocolDispatchOutcome;
            }
          | undefined;
        if (flushAcceptedTurnKey) this.inFlightPromptDispatchKeys.add(flushAcceptedTurnKey);
        try {
          sendRes = await this.protocolManager.sendMessage(session, promptText, flushSendOpts);
        } catch (err) {
          session.statusDetail = prevDetail;
          session.activeBoardThreadId = prevThreadId;
          session.activeBoardThreadIds = prevThreadIds;
          session.activeBoardChannel = prevChannel;
          session.activeAcceptedTurn = prevFlushAcceptedTurn;
          this.discardTentativeInterruptedTurn(flushAcceptedTurnMeta);
          this.saveState();
          throw err;
        } finally {
          if (flushAcceptedTurnKey) this.inFlightPromptDispatchKeys.delete(flushAcceptedTurnKey);
        }
        if (sendRes?.dispatchOutcome === "uncertain") {
          this.handleUncertainTurnAfterSend(session, flushAcceptedTurnMeta);
          commitFlushedBatch("uncertain");
          return false;
        }
        if (sendRes?.dispatchOutcome === "pre_prompt_failed" || sendRes?.accepted === false) {
          session.statusDetail = prevDetail;
          session.activeBoardThreadId = prevThreadId;
          session.activeBoardThreadIds = prevThreadIds;
          session.activeBoardChannel = prevChannel;
          session.activeAcceptedTurn = prevFlushAcceptedTurn;
          this.discardTentativeInterruptedTurn(flushAcceptedTurnMeta);
          this.saveState();
          return false;
        }
        this.finalizeAcceptedTurnAfterSend(session, flushAcceptedTurnMeta);
        commitFlushedBatch("dispatched");
        return true;
      }

      if (this.supportsProtocol(session.harness) && session.harnessSessionId) {
        await this.tmux.killSession(session.tmuxSession);
        session.runtimeMode = "protocol";
        session.statusDetail = `Wakeup (${batch.length})`;
        session.activeBoardThreadId = lastBatch?.threadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = lastChannel;
        this.saveState();
        this.broadcast({ type: "session.updated", session });
        let sendRes:
          | {
              queued: boolean;
              steered: boolean;
              accepted?: boolean;
              dispatchOutcome?: ProtocolDispatchOutcome;
            }
          | undefined;
        if (flushAcceptedTurnKey) this.inFlightPromptDispatchKeys.add(flushAcceptedTurnKey);
        try {
          sendRes = await this.protocolManager.sendMessage(session, promptText, flushSendOpts);
        } catch (err) {
          session.activeAcceptedTurn = prevFlushAcceptedTurn;
          this.discardTentativeInterruptedTurn(flushAcceptedTurnMeta);
          this.saveState();
          throw err;
        } finally {
          if (flushAcceptedTurnKey) this.inFlightPromptDispatchKeys.delete(flushAcceptedTurnKey);
        }
        if (sendRes?.dispatchOutcome === "uncertain") {
          this.handleUncertainTurnAfterSend(session, flushAcceptedTurnMeta);
          commitFlushedBatch("uncertain");
          return false;
        }
        if (sendRes?.dispatchOutcome === "pre_prompt_failed" || sendRes?.accepted === false) {
          session.activeAcceptedTurn = prevFlushAcceptedTurn;
          this.discardTentativeInterruptedTurn(flushAcceptedTurnMeta);
          this.saveState();
          return false;
        }
        this.finalizeAcceptedTurnAfterSend(session, flushAcceptedTurnMeta);
        commitFlushedBatch("dispatched");
        return true;
      }

      if (!(await this.tmux.hasSession(session.tmuxSession))) {
        return false;
      }
      const tmuxRoleKeys = batch.flatMap((w) =>
        w.addressedToRole && w.roleConversationId
          ? this.extractRoleWakeupMessageIds(w).map((id) =>
              this.roleAssignmentKey(w.roleConversationId!, id),
            )
          : [],
      );
      for (const k of tmuxRoleKeys) this.inFlightRoleSubmittingKeys.add(k);
      let tmuxWriteStarted = false;
      try {
        if (hasRoleWakeups) {
          tmuxWriteStarted = true;
          this.markRoleWakeupsSubmitting(session.id, batch);
        }
        await this.tmux.sendText(session.tmuxSession, promptText, true);
        if (flushAcceptedTurnMeta) {
          session.activeAcceptedTurn = flushAcceptedTurnMeta;
          // Batch H N1b: persist acceptance immediately so a daemon crash cannot lose it.
          this.saveState();
        }
      } catch (err) {
        if (tmuxWriteStarted) {
          commitFlushedBatch("uncertain");
          return false;
        }
        this.saveState();
        throw err;
      } finally {
        for (const k of tmuxRoleKeys) this.inFlightRoleSubmittingKeys.delete(k);
      }
      session.status = "working";
      if (!isPrivateBatch) {
        session.statusDetail = `Wakeup (${batch.length})`;
        session.activeBoardThreadId = lastBatch?.threadId;
        session.activeBoardThreadIds = activeThreadIds;
        session.activeBoardChannel = lastChannel;
      }
      session.lastActivityAt = new Date().toISOString();
      commitFlushedBatch("dispatched");
      return true;
    } finally {
      this.inFlightQueuedWakeupFlushes.delete(sessionId);
      const liveAfter = this.state.sessions.find((s) => s.id === sessionId);
      if (
        liveAfter &&
        (liveAfter.status === "crashed" ||
          liveAfter.status === "error" ||
          liveAfter.status === "stopped" ||
          liveAfter.status === "quota_limited") &&
        liveAfter.queuedWakeups.some((w) => w.addressedToRole)
      ) {
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      }
    }
  }

  private async buildHarnessLaunch(
    session: AgentSession,
    mode: "start" | "resume" | "import",
    extra?: {
      prompt?: string;
      nudgePrompt?: string;
      originalSessionId?: string;
      fork?: boolean;
      preassignedSessionId?: string;
    },
  ): Promise<BuiltHarnessCommand> {
    const adapter = this.registry.get(session.harness);
    const assembled = await this.assembleSessionSystemPrompt(session);
    const effectivePersistentRules = assembled.persistentRules;

    if (adapter.source === "plugin" && adapter.pluginId) {
      const ctx =
        mode === "resume"
          ? {
              session: {
                ...session,
                persistentRules: effectivePersistentRules,
              },
              nudgePrompt: extra?.nudgePrompt,
              socketPath: this.socketPath,
              hq2Bin: this.hq2Bin,
            }
          : mode === "import"
            ? {
                hq2SessionId: session.id,
                name: session.name,
                title: session.title,
                cwd: session.cwd,
                settings: session.settings,
                prompt: extra?.prompt,
                persistentRules: effectivePersistentRules,
                isTeamSession: Boolean(session.teamId),
                socketPath: this.socketPath,
                hq2Bin: this.hq2Bin,
                originalSessionId: extra?.originalSessionId ?? session.harnessSessionId ?? "",
                fork: Boolean(extra?.fork),
              }
            : {
                hq2SessionId: session.id,
                name: session.name,
                title: session.title,
                cwd: session.cwd,
                settings: session.settings,
                prompt: extra?.prompt,
                persistentRules: effectivePersistentRules,
                isTeamSession: Boolean(session.teamId),
                socketPath: this.socketPath,
                hq2Bin: this.hq2Bin,
              };
      const pluginBuilt = await this.pluginHost.buildPluginHarnessCommand(
        adapter.pluginId,
        adapter.id,
        mode,
        ctx,
      );
      if (pluginBuilt) return pluginBuilt;
    }

    const codexTeamRule =
      session.harness === "codex" && session.teamId && session.kind !== "work"
        ? assembled.codexTeamRuleIncluded
          ? ""
          : assembled.codexTeamRule
        : undefined;

    if (mode === "resume") {
      return adapter.buildResumeCommand({
        session: {
          ...session,
          persistentRules: effectivePersistentRules,
        },
        nudgePrompt: extra?.nudgePrompt,
        teamBoardRule: codexTeamRule,
        socketPath: this.socketPath,
        hq2Bin: this.hq2Bin,
      });
    }
    if (mode === "import") {
      return adapter.buildImportCommand({
        hq2SessionId: session.id,
        name: session.name,
        title: session.title,
        cwd: session.cwd,
        settings: session.settings,
        prompt: extra?.prompt,
        persistentRules: effectivePersistentRules,
        teamBoardRule: codexTeamRule,
        isTeamSession: Boolean(session.teamId),
        socketPath: this.socketPath,
        hq2Bin: this.hq2Bin,
        originalSessionId: extra?.originalSessionId ?? "",
        fork: Boolean(extra?.fork),
        ...(extra?.preassignedSessionId ? { preassignedSessionId: extra.preassignedSessionId } : {}),
      });
    }
    return adapter.buildStartCommand({
      hq2SessionId: session.id,
      name: session.name,
      title: session.title,
      cwd: session.cwd,
      settings: session.settings,
      prompt: extra?.prompt,
      persistentRules: effectivePersistentRules,
      teamBoardRule: codexTeamRule,
      isTeamSession: Boolean(session.teamId),
      socketPath: this.socketPath,
      hq2Bin: this.hq2Bin,
      ...(extra?.preassignedSessionId ? { preassignedSessionId: extra.preassignedSessionId } : {}),
    });
  }

  private async assembleSessionSystemPrompt(session: AgentSession): Promise<{
    persistentRules: string | undefined;
    codexTeamRule?: string;
    codexTeamRuleIncluded?: boolean;
    preview: RenderedSystemPromptPreview;
  }> {
    const appliesNote = "Takes effect at each agent's next launch.";
    const kind: "agent" | "assistant" | "work" =
      session.kind === "assistant" ? "assistant" : session.kind === "work" ? "work" : "agent";
    const team = session.teamId
      ? this.state.teams.find((t) => t.id === session.teamId)
      : undefined;

    if (session.kind === "work" && session.work) {
      const w = session.work;
      const subagentLine = w.subagentsAllowed
        ? WORK_SUBAGENTS_ALLOWED_LINE
        : WORK_SUBAGENTS_DISABLED_LINE;
      const workBody = [
        `Ephemeral Work Session (${w.workId}): You were spawned by persistent agent \`${w.ownerName}\` to complete a focused task in worktree \`${w.worktreePath}\` on branch \`${w.branch}\`.`,
        subagentLine,
        `- Only persistent agents speak on the Board: NEVER run \`hq2 board\`, \`vercel board\`, \`hq2 send\`, \`hq2 broadcast\`, or \`hq2 decision\`.`,
        `- You cannot run \`hq2 spawn\`.`,
        `- Do all edits and verification inside \`${w.worktreePath}\` (do not touch other checkouts). When finished, write a concise summary of what changed, tests/checks run, and any remaining caveats — your final response is delivered back to \`${w.ownerName}\` automatically.`,
      ].join("\n");
      const sections: SystemPromptSection[] = [
        { id: "work-rules", label: "EPHEMERAL HELPER RULES", source: "builtin", content: workBody },
      ];
      const fullParts: string[] = [];
      if (session.harness === "codex") {
        sections.push({
          id: "harness-codex",
          label: "HARNESS EXTRAS (codex)",
          source: "builtin",
          content: CODEX_WORK_FORBIDDEN_RULE,
        });
        fullParts.push(CODEX_WORK_FORBIDDEN_RULE);
      }
      fullParts.push(workBody);
      return {
        persistentRules: workBody,
        preview: {
          sessionId: session.id,
          sessionName: session.name,
          harness: session.harness,
          kind: "work",
          teamName: team?.name,
          role: session.role,
          repoRoot: session.repoRoot,
          templateSource: "builtin",
          appliesNote,
          sections,
          fullText: fullParts.join("\n\n"),
        },
      };
    }

    if (session.kind === "assistant") {
      const paths = getHq2Paths(this.hq2Home);
      const sourceRepo = this.getResolvedAssistantSourceRepo();
      const bugReportRepo = this.getResolvedBugReportRepo();
      const guides = ensureAssistantGuides({
        hq2Home: this.hq2Home,
        sourceRepoPath: sourceRepo,
        bugReportRepo,
        boardFlags: this.boardRouter.getResolvedTarget().flagsString,
      });
      const assistantTpl = this.getSystemPromptTemplate("assistant", sourceRepo);
      const rendered = await this.renderSystemPrompt(
        "assistant",
        {
          "hq2.home": paths.home,
          "hq2.logPath": paths.logPath,
          "hq2.tuiLogPath": getTuiLogPath(this.hq2Home),
          "hq2.statePath": paths.statePath,
          "hq2.configPath": paths.configPath,
          "hq2.sourceRepo": sourceRepo ?? "(not configured — set in Settings via S)",
          "hq2.bugReportRepo": bugReportRepo,
          "guides.logs": guides.logsGuidePath,
          "guides.ops": guides.opsGuidePath,
          "guides.dev": guides.devGuidePath,
        },
        {
          repoRoot: sourceRepo,
          fallback: `You are the hq2 Assistant. Logs: ${paths.logPath}, ${getTuiLogPath(this.hq2Home)}. State: ${paths.statePath}. Source repo: ${sourceRepo ?? "unconfigured"}. Always request authorization via \`hq2 assistant request-code-edit --reason "..."\` before modifying hq2 source code.`,
        },
      );
      const extras: string[] = [];
      const sections: SystemPromptSection[] = [];
      if (rendered) {
        extras.push(rendered);
        sections.push({
          id: "assistant",
          label: "ASSISTANT SYSTEM PROMPT",
          source: assistantTpl?.source ?? "builtin",
          filePath: assistantTpl?.filePath,
          content: rendered,
        });
      }
      if (this.previousAssistantTranscriptPath && existsSync(this.previousAssistantTranscriptPath)) {
        const prevText = `Previous assistant session transcript (from before harness switch): \`${this.previousAssistantTranscriptPath}\` (read only if the user references prior context).`;
        extras.push(prevText);
        sections.push({
          id: "previous-transcript",
          label: "PREVIOUS TRANSCRIPT",
          source: "runtime",
          content: prevText,
        });
      }
      const persistentRules = extras.join("\n\n").trim() || undefined;
      const fullParts: string[] = [];
      if (session.harness === "codex") {
        sections.push({
          id: "harness-codex",
          label: "HARNESS EXTRAS (codex)",
          source: "builtin",
          content: CODEX_SAFE_COMMANDS_RULE,
        });
        fullParts.push(CODEX_SAFE_COMMANDS_RULE);
      }
      if (persistentRules) fullParts.push(persistentRules);
      return {
        persistentRules,
        preview: {
          sessionId: session.id,
          sessionName: session.name,
          harness: session.harness,
          kind: "assistant",
          repoRoot: sourceRepo,
          templateSource: assistantTpl?.source ?? "builtin",
          templatePath: assistantTpl?.filePath,
          appliesNote,
          sections,
          fullText: fullParts.join("\n\n"),
        },
      };
    }

    const target = this.boardRouter.getResolvedTarget();
    const handleLabel = team ? `${team.name}/${session.name}` : (session.title?.trim() || session.name);
    const rawProfile = session.boardProfile ?? session.name;
    const modeSnippet = team?.templateName ? `, mode \`${team.templateName}\`` : "";
    const cli = this.getAgentCliCommand();
    const previewNotice = this.previewMode
      ? `PREVIEW MODE: Always run hq2 commands using the bound command \`${cli}\` (NEVER bare \`hq2\` from PATH) — e.g. \`${cli} board reply <id> "..."\`, \`${cli} artifact publish ...\`, \`${cli} peers\`.`
      : "";
    const agentScope = team
      ? `team \`${team.name}\`${modeSnippet} in \`#${team.boardChannel}\``
      : "standalone";
    const hasRepo = Boolean(session.repoRoot?.trim());

    const teamContextText = team?.context?.trim()
      ? `## Shared Team Context (${team.name})\n\n${team.context.trim()}`
      : "";
    // Team rules are re-rendered from the team's current state at every (re)launch so a
    // session never carries a creation-time snapshot (stale roster, model, or task).
    const teamRulesText =
      (team ? await this.currentTeamRulesForSession(session, team) : session.persistentRules)?.trim() ?? "";

    let standaloneBoardRulesText = "";
    let standaloneTpl: SystemPromptTemplate | undefined;
    if (target.configured && session.boardProfile && !session.teamId) {
      const flagPart = target.flagsString ? ` (${target.flagsString})` : "";
      standaloneTpl = this.getSystemPromptTemplate("standalone-board-rules", session.repoRoot);
      standaloneBoardRulesText = await this.renderSystemPrompt(
        "standalone-board-rules",
        {
          "agent.name": session.name,
          "agent.profile": session.boardProfile,
          "board.flags": target.flagsString,
          "board.flagPart": flagPart,
        },
        {
          repoRoot: session.repoRoot,
          fallback: `Your hq2 Vercel Board profile is \`${session.boardProfile}\` (env \`BOARD_PROFILE=${session.boardProfile}\`, Board mention \`@hq2/${session.boardProfile}\`). Whenever you post or reply on Vercel Board${flagPart}, always use \`--as ${session.boardProfile}\` (never generic harness names like \`antigravity\`, \`claude\`, or \`codex\`) so teammates can mention you back as \`@hq2/${session.boardProfile}\`. When mentioning other hq2 agents on Vercel Board, always write \`@hq2/<profile>\` (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning).`,
        },
      );
    }

    let codexTeamRule = "";
    let codexTpl: SystemPromptTemplate | undefined;
    if (session.harness === "codex" && session.teamId) {
      codexTpl = this.getSystemPromptTemplate("codex-team-rules", session.repoRoot);
      codexTeamRule = await this.renderSystemPrompt(
        "codex-team-rules",
        {
          "agent.name": session.name,
          "agent.profile": rawProfile,
          "board.flags": target.flagsString,
        },
        {
          repoRoot: session.repoRoot,
          fallback:
            "You are permitted to run `vercel board` commands to read and post team updates on Vercel Board.",
        },
      );
    }

    const baseVars: Record<string, string> = {
      "agent.handle": handleLabel,
      "agent.name": session.name,
      "agent.profile": rawProfile,
      "agent.role": session.role?.trim() ?? "",
      "agent.scope": agentScope,
      "agent.hasRepo": hasRepo ? "1" : "",
      "hq2.cli": cli,
      "hq2.previewNotice": previewNotice,
      "team.name": team?.name ?? "",
      "team.channel": team ? `#${team.boardChannel}` : "",
      "team.mode": team?.templateName ?? "",
    };

    const teamTpl = team?.templateName
      ? this.listTemplates(session.repoRoot).find((t) => t.name === team.templateName)
      : undefined;

    const slotDefs: Array<{
      slotKey: "team.context" | "agent.teamRules" | "standalone.boardRules" | "harness.codexTeamRules";
      id: string;
      label: string;
      source: string;
      filePath?: string;
      value: string;
    }> = [
      {
        slotKey: "team.context",
        id: "team-context",
        label: "SHARED TEAM CONTEXT",
        source: team ? `team:${team.name}` : "team",
        value: teamContextText,
      },
      {
        slotKey: "agent.teamRules",
        id: "team-rules",
        label: "TEAM COOPERATION & ROLE",
        source: teamTpl ? `${teamTpl.source}:${teamTpl.name}` : "team",
        filePath: teamTpl?.filePath,
        value: teamRulesText,
      },
      {
        slotKey: "standalone.boardRules",
        id: "standalone-board-rules",
        label: "STANDALONE BOARD RULES",
        source: standaloneTpl?.source ?? "builtin",
        filePath: standaloneTpl?.filePath,
        value: standaloneBoardRulesText,
      },
      {
        slotKey: "harness.codexTeamRules",
        id: "codex-team-rules",
        label: "HARNESS EXTRAS (codex-team-rules)",
        source: codexTpl?.source ?? "builtin",
        filePath: codexTpl?.filePath,
        value: codexTeamRule,
      },
    ];
    const slotById = new Map(slotDefs.map((s) => [s.id, s]));

    // Wrap non-empty composed slots with per-call non-colliding sentinels so the labelled
    // preview is sliced directly from the single final rendered text (preserving all custom
    // conditional text and user-defined section ordering verbatim).
    const markerNonce = randomUUID().replace(/-/g, "");
    const makeStartMarker = (id: string) => `\u001eHQ2_SLOT_S_${markerNonce}_${id}\u001e`;
    const makeEndMarker = (id: string) => `\u001eHQ2_SLOT_E_${markerNonce}_${id}\u001e`;
    const stripMarkersRe = new RegExp(`\u001eHQ2_SLOT_[SE]_${markerNonce}_[a-z0-9-]+\u001e`, "g");
    const slotSpanRe = new RegExp(
      `\u001eHQ2_SLOT_S_${markerNonce}_([a-z0-9-]+)\u001e([\\s\\S]*?)\u001eHQ2_SLOT_E_${markerNonce}_\\1\u001e`,
      "g",
    );

    const markedVars: Record<string, string> = { ...baseVars };
    for (const slot of slotDefs) {
      markedVars[slot.slotKey] = slot.value
        ? `${makeStartMarker(slot.id)}${slot.value}${makeEndMarker(slot.id)}`
        : "";
    }

    const promptTpl = this.getSystemPromptTemplate("agent-system-prompt", session.repoRoot);
    const renderedMarked = await this.renderSystemPrompt("agent-system-prompt", markedVars, {
      repoRoot: session.repoRoot,
      fallback: DEFAULT_AGENT_SYSTEM_PROMPT_BODY,
    });
    let rendered = renderedMarked.replace(stripMarkersRe, "");

    const codexTeamRuleIncluded = Boolean(codexTeamRule && rendered.includes(codexTeamRule));

    // Runtime routing fail-safe: guarantee Board mention routing & preview CLI binding never break
    const hasProfileMention = rendered.includes(`@hq2/${rawProfile}`);
    const hasMentionRule = rendered.includes("@hq2/<profile>");
    const hasPreviewCli = !this.previewMode || rendered.includes(cli);
    let routingSafeguardApplied = false;
    let safeguardBlock = "";
    if (!hasProfileMention || !hasMentionRule || !hasPreviewCli) {
      routingSafeguardApplied = true;
      const safeguardParts: string[] = [];
      if (!hasProfileMention || !hasMentionRule) {
        safeguardParts.push(
          `You are \`${handleLabel}\` (profile \`${rawProfile}\`, Board mention \`@hq2/${rawProfile}\`). On Board posts/replies, always mention hq2 agents as \`@hq2/<profile>\` (never \`@<vercel-user>/<profile>\` or bare \`@<profile>\`, and ignore Vercel CLI's "names no one here" warning) — only explicitly \`@hq2/<profile>\`-mentioned agents are woken.`,
        );
      }
      if (!hasPreviewCli) {
        safeguardParts.push(
          `PREVIEW MODE: Always run hq2 commands using the bound command \`${cli}\` (NEVER bare \`hq2\` from PATH).`,
        );
      }
      safeguardBlock = `hq2 Routing (required): ${safeguardParts.join(" ")}`;
      rendered = rendered ? `${rendered}\n\n${safeguardBlock}` : safeguardBlock;
    }

    // Slice structured preview sections directly from the single rendered text in exact order
    const sections: SystemPromptSection[] = [];
    if (session.harness === "codex") {
      sections.push({
        id: "harness-codex",
        label: "HARNESS EXTRAS (codex)",
        source: "builtin",
        content: CODEX_SAFE_COMMANDS_RULE,
      });
      if (codexTeamRule && !codexTeamRuleIncluded) {
        sections.push({
          id: "codex-team-rules",
          label: "HARNESS EXTRAS (codex-team-rules)",
          source: codexTpl?.source ?? "builtin",
          filePath: codexTpl?.filePath,
          content: codexTeamRule,
        });
      }
    }

    let cursor = 0;
    let templateChunkIdx = 0;
    const pushTemplateChunk = (rawChunk: string) => {
      const cleaned = rawChunk.replace(stripMarkersRe, "").replace(/^\n+/, "").replace(/\n+$/, "");
      if (!cleaned.trim()) return;
      sections.push({
        id: templateChunkIdx === 0 ? "identity" : `identity-${templateChunkIdx}`,
        label: "IDENTITY & RULES",
        source: promptTpl?.source ?? "builtin",
        filePath: promptTpl?.filePath,
        content: cleaned,
      });
      templateChunkIdx += 1;
    };

    for (const match of renderedMarked.matchAll(slotSpanRe)) {
      const matchStart = match.index ?? 0;
      if (matchStart > cursor) {
        pushTemplateChunk(renderedMarked.slice(cursor, matchStart));
      }
      const slotId = match[1]!;
      const slotContent = (match[2] ?? "")
        .replace(stripMarkersRe, "")
        .replace(/^\n+/, "")
        .replace(/\n+$/, "");
      const meta = slotById.get(slotId);
      if (meta && slotContent.trim()) {
        sections.push({
          id: meta.id,
          label: meta.label,
          source: meta.source,
          filePath: meta.filePath,
          content: slotContent,
        });
      }
      cursor = matchStart + match[0].length;
    }
    if (cursor < renderedMarked.length) {
      pushTemplateChunk(renderedMarked.slice(cursor));
    }

    if (routingSafeguardApplied && safeguardBlock) {
      sections.push({
        id: "routing-safeguard",
        label: "ROUTING SAFEGUARD (required)",
        source: "runtime",
        content: safeguardBlock,
      });
    }

    if (session.harness === "agy") {
      sections.push({
        id: "harness-agy-mcp",
        label: "HARNESS EXTRAS (agy)",
        source: "builtin",
        content: AGY_MCP_TOOLS_GUIDANCE,
      });
    } else if (session.harness === "grok" && this.sessionGetsHq2McpTools(session)) {
      sections.push({
        id: "harness-grok-mcp",
        label: "HARNESS EXTRAS (grok)",
        source: "builtin",
        content: GROK_MCP_TOOLS_GUIDANCE,
      });
    }

    const persistentRules = rendered.trim() || undefined;
    const fullTextParts: string[] = [];
    if (session.harness === "codex") {
      fullTextParts.push(CODEX_SAFE_COMMANDS_RULE);
      if (codexTeamRule && !codexTeamRuleIncluded) {
        fullTextParts.push(codexTeamRule);
      }
    }
    if (persistentRules) fullTextParts.push(persistentRules);
    if (session.harness === "agy") {
      fullTextParts.push(AGY_MCP_TOOLS_GUIDANCE);
    } else if (session.harness === "grok" && this.sessionGetsHq2McpTools(session)) {
      fullTextParts.push(GROK_MCP_TOOLS_GUIDANCE);
    }

    return {
      persistentRules,
      codexTeamRule: codexTeamRule || undefined,
      codexTeamRuleIncluded,
      preview: {
        sessionId: session.id,
        sessionName: handleLabel,
        harness: session.harness,
        kind,
        teamName: team?.name,
        role: session.role,
        repoRoot: session.repoRoot,
        templateSource: promptTpl?.source ?? "builtin",
        templatePath: promptTpl?.filePath,
        appliesNote,
        sections,
        fullText: fullTextParts.join("\n\n"),
        ...(routingSafeguardApplied ? { routingSafeguardApplied: true } : {}),
      },
    };
  }

  private async buildEffectivePersistentRules(session: AgentSession): Promise<string | undefined> {
    const assembled = await this.assembleSessionSystemPrompt(session);
    return assembled.persistentRules;
  }

  async getSessionSystemPromptPreview(target: string): Promise<RenderedSystemPromptPreview> {
    const cleanTarget = target.trim();
    if (!cleanTarget) {
      throw new Error("Target agent session is required.");
    }
    const resolved = this.findSession(cleanTarget);
    if (!resolved) {
      throw new Error(`Session "${cleanTarget}" not found.`);
    }
    if (resolved.remoteHost) {
      const proxy = this.requireRemoteProxy(resolved.remoteHost);
      return await proxy.call<RenderedSystemPromptPreview>("session.getSystemPrompt", {
        target: resolved.session.id,
      });
    }
    const assembled = await this.assembleSessionSystemPrompt(resolved.session);
    return assembled.preview;
  }

  async restartAllSessionsForPrompt(options?: {
    localOnly?: boolean;
  }): Promise<RestartAgentsForPromptResult> {
    const localTargets = this.state.sessions.filter(
      (s) => s.desiredState === "running" && s.kind !== "work" && s.kind !== "assistant",
    );

    const restarted: string[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    const failed: Array<{ name: string; error: string }> = [];

    for (const session of localTargets) {
      // Never interrupt busy turns, wipe pending permission/input requests, drop accepted
      // queued messages/wakeups, kick attached /control clients, or touch teleport-fenced sessions!
      if (session.attachedClients > 0) {
        skipped.push({ name: session.name, reason: "attached terminal client" });
        continue;
      }
      if (
        session.status === "waiting_for_input" ||
        this.protocolManager.hasPendingPermission(session.id) ||
        this.protocolManager.getPendingInteractions(session.id).length > 0
      ) {
        skipped.push({ name: session.name, reason: "waiting for approval or input" });
        continue;
      }
      if (session.status === "working" || this.protocolManager.isBusy(session.id)) {
        skipped.push({ name: session.name, reason: "currently working" });
        continue;
      }
      if (
        this.protocolManager.getQueuedCount(session.id) > 0 ||
        (session.queuedMessagesCount ?? 0) > 0 ||
        session.queuedWakeups.length > 0 ||
        this.flushTimers.has(session.id)
      ) {
        skipped.push({ name: session.name, reason: "queued messages pending delivery" });
        continue;
      }
      if (Boolean(session.pendingTeleportMove) || this.isSessionTeleportFenced(session)) {
        skipped.push({ name: session.name, reason: "teleport in progress" });
        continue;
      }
      try {
        await this.stopSession(session.id);
        await this.startSession(session.id);
        restarted.push(session.name);
      } catch (err) {
        failed.push({
          name: session.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Delegate remote prompt-restarts to each owning daemon so eligibility is checked
    // against the owner's live state (never stale hub snapshots + raw stop/start).
    if (!options?.localOnly) {
      const remoteHosts = new Set<string>([
        ...this.remoteProxies.keys(),
        ...this.remoteSnapshots.keys(),
      ]);
      for (const host of remoteHosts) {
        const proxy = this.remoteProxies.get(host);
        if (!proxy) {
          const snap = this.remoteSnapshots.get(host);
          const remoteRunning = (snap?.sessions ?? []).filter(
            (s) => s.desiredState === "running" && s.kind !== "work" && s.kind !== "assistant",
          );
          for (const s of remoteRunning) {
            failed.push({
              name: `${host}:${s.name}`,
              error: `Remote host "${host}" is disconnected.`,
            });
          }
          continue;
        }
        try {
          const remoteRes = await proxy.call<RestartAgentsForPromptResult>(
            "session.restartAllForPrompt",
            { localOnly: true },
          );
          restarted.push(...(remoteRes.restarted ?? []));
          if (remoteRes.skipped) skipped.push(...remoteRes.skipped);
          if (remoteRes.failed) failed.push(...remoteRes.failed);
          await this.refreshRemoteSnapshot(host).catch(() => {});
        } catch (err) {
          failed.push({
            name: host,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { restarted, ...(skipped.length > 0 ? { skipped } : {}), failed };
  }

  private allocateStandaloneBoardProfile(
    name: string,
    title?: string,
    excludeSessionId?: string,
  ): string {
    const used = new Set(
      this.state.sessions
        .filter((s) => s.id !== excludeSessionId && s.boardProfile)
        .map((s) => s.boardProfile!.toLowerCase()),
    );
    const rawBase =
      (title?.trim() ? sanitizeSlug(title) : sanitizeSlug(name)) || sanitizeSlug(name) || "agent";
    const base = rawBase.slice(0, 36).replace(/-+$/, "") || sanitizeSlug(name) || "agent";
    if (!used.has(base)) return base;
    const withName = `${base.slice(0, 24)}-${sanitizeSlug(name)}`.replace(/-+$/, "");
    if (!used.has(withName)) return withName;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${base.slice(0, 32)}-${i}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base.slice(0, 28)}-${randomUUID().slice(0, 6)}`;
  }

  /** Directories whose checkouts hq2 deletes itself: this home's and the default home's spawn worktrees. */
  private disposableRoots(): string[] {
    return [
      getHq2Paths(this.hq2Home).worktreesDir,
      getHq2Paths(join(this.homeDirOverride ?? homedir(), ".hq2")).worktreesDir,
    ];
  }

  private async writePreLaunchFiles(
    cwd: string,
    files?: Array<{ relativePath: string; content: string; gitExclude?: boolean }>,
  ): Promise<void> {
    if (!files || files.length === 0) return;
    for (const f of files) {
      const fullPath = resolve(cwd, f.relativePath);
      if (f.relativePath === ".agents/hooks.json") {
        // The project file outlives this daemon (and a preview's temp checkout): name the installed launcher, and
        // write nothing rather than a path that will be deleted.
        const disposable = (p: string) => isTemporaryPath(p, this.disposableRoots());
        const hookBin = findInstalledHq2Launcher(this.homeDirOverride, undefined, disposable) ?? this.hq2Bin;
        if (!disposable(hookBin)) mergeAgyHooksFile(fullPath, hookBin);
      } else {
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, f.content, "utf8");
      }
      if (f.gitExclude) {
        await ensureGitInfoExclude(cwd, f.relativePath);
      }
    }
  }

  private async spawnInTmux(session: AgentSession, built: BuiltHarnessCommand): Promise<void> {
    const team = session.teamId ? this.state.teams.find((t) => t.id === session.teamId) : undefined;
    const displayTitle = session.title?.trim() || session.name;
    const label = team ? `${team.name}/${session.name}` : displayTitle.slice(0, 48);
    const modelPart = [session.settings.model, session.settings.effort].filter(Boolean).join(" · ");
    const meta = [
      modelPart ? `${session.harness} (${modelPart})` : session.harness,
      session.host,
      session.branch,
    ]
      .filter(Boolean)
      .join(" · ");

    const boardTarget = this.boardRouter.getResolvedTarget();
    const mergedEnv: Record<string, string> = {
      ...boardTarget.env,
      ...(session.boardProfile
        ? {
            BOARD_PROFILE: session.boardProfile,
            HQ2_BOARD_PROFILE: session.boardProfile,
          }
        : {}),
      ...built.env,
    };

    const command = formatShellCommand(built.argv);
    await this.tmux.createSession({
      name: session.tmuxSession,
      cwd: session.cwd,
      command,
      env: mergedEnv,
      label,
      meta,
    });
    this.updateWaitingBanner();
  }

  private updateWaitingBanner(): void {
    const waitingCount = this.getMergedSessions().filter(
      (s) => s.status === "waiting_for_input",
    ).length;
    void this.tmux.setWaitingBanner(waitingCount);
  }

  // --- Unix Socket Server & RPC Dispatcher ---

  private async startUnixSocketServer(): Promise<void> {
    const sock = this.socketPath;
    mkdirSync(dirname(sock), { recursive: true });
    if (existsSync(sock)) {
      try {
        unlinkSync(sock);
      } catch {
        // ignore
      }
    }

    const server = createServer((socket: Socket) => {
      if (this.shuttingDown) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        return;
      }
      const peer = new NdjsonRpcPeer(socket, socket, {
        role: "server",
        onRequest: (method, params) => {
          if (this.shuttingDown) {
            throw new Error("hq2d shutting down");
          }
          if (method === "client.hello") {
            this.greetedPreviewPeers.add(peer);
            return {
              ok: true,
              previewMode: this.previewMode,
              buildTag: "redesign-preview",
              cliCommand: this.getAgentCliCommand(),
            };
          }
          if (this.requirePreviewGreeting && !this.greetedPreviewPeers.has(peer)) {
            throw new Error(
              `CLI/daemon version mismatch: this daemon is running an isolated hq2 preview. Run the preview CLI instead: ${this.getAgentCliCommand()}`,
            );
          }
          return this.handleRpcRequest(method, params);
        },
      });
      this.clientPeers.add(peer);
      this.clientSockets.add(socket);
      socket.once("close", () => {
        this.clientSockets.delete(socket);
      });
      peer.onClose(() => {
        this.clientPeers.delete(peer);
        this.clientSockets.delete(socket);
      });
      peer.sendHandshake({
        version: HQ2_VERSION,
        protocolVersion: 1,
        pid: process.pid,
        platform: process.platform,
        hostAlias: this.hostAlias,
        capabilities: ["stdio-socket-bridge", "teleport-v1", "role.reconcileRemoteWakeup"],
        ...(this.previewMode
          ? {
              previewMode: true,
              buildTag: "redesign-preview",
              cliCommand: this.getAgentCliCommand(),
            }
          : {}),
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(sock, () => {
        server.off("error", rejectListen);
        try {
          chmodSync(sock, 0o600);
        } catch {
          // Best-effort tightening to user-only socket permissions
        }
        resolveListen();
      });
    });

    this.server = server;
  }

  private resolveRequiredBoardProfile(
    asProfileRaw: unknown,
    callerSessionIdRaw: unknown,
  ): string {
    const callerId = typeof callerSessionIdRaw === "string" ? callerSessionIdRaw.trim() : "";
    if (callerId) {
      const session = this.state.sessions.find((s) => s.id === callerId);
      if (session?.kind === "work") {
        throw new Error(
          "Ephemeral work sessions cannot post or reply on Vercel Board. Report your result in your final response to your owning agent.",
        );
      }
      const explicit =
        typeof asProfileRaw === "string" ? asProfileRaw.trim().replace(/^@/, "") : "";
      if (explicit && explicit.toLowerCase() !== "human") {
        return explicit;
      }
      const sessionProfile =
        session?.boardProfile?.trim().replace(/^@/, "") ||
        (session?.kind === "assistant" ? "hq2-assistant" : session?.name?.trim());
      if (sessionProfile) return sessionProfile;
    } else {
      const explicit =
        typeof asProfileRaw === "string" ? asProfileRaw.trim().replace(/^@/, "") : "";
      if (explicit && explicit.toLowerCase() !== "human") {
        return explicit;
      }
    }
    throw new Error(
      "Refused to post/reply on Vercel Board without an agent profile (pass --as <profile> or ensure the agent session has a boardProfile).",
    );
  }

  private assertOperatorOnlyTeleportRpc(method: string, params: Record<string, unknown>): void {
    const callerSessionId =
      typeof params.callerSessionId === "string" ? params.callerSessionId.trim() : "";
    const callerSessionKind =
      typeof params.callerSessionKind === "string" ? params.callerSessionKind.trim() : "";
    const callerProfile =
      typeof params.callerProfile === "string" ? params.callerProfile.trim() : "";
    const caller = callerSessionId || callerProfile || callerSessionKind;
    if (caller) {
      throw new Error(
        `Refused to run \`${method}\` from an agent session (${caller}). Teleport is reserved for the human operator.`,
      );
    }
  }

  async handleRpcRequest(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "snapshot":
        return this.getSnapshot();
      case "session.create":
        return this.createSession(params as CreateSessionParams);
      case "session.stop":
        return this.stopSession(String(p.target));
      case "session.start":
        return this.startSession(String(p.target), typeof p.nudgePrompt === "string" ? p.nudgePrompt : undefined);
      case "session.remove":
        await this.removeSession(String(p.target));
        return { ok: true };
      case "session.move":
        return this.moveSession(params as MoveSessionParams);
      case "session.teleport":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.teleport(params as TeleportSessionParams);
      case "session.teleportProbe":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportProbe(params as TeleportProbeParams);
      case "session.teleportExport":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportExport(params as TeleportExportParams);
      case "session.teleportImport":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportImport(params as TeleportImportParams);
      case "session.teleportFinalize":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportFinalize(params as TeleportFinalizeParams);
      case "session.teleportListPendingMoves":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportListPendingMoves();
      case "session.teleportDeliverOutbox":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportDeliverOutbox(
          params as TeleportDeliverOutboxParams,
        );
      case "session.teleportAckOutbox":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportAckOutbox(params as TeleportAckOutboxParams);
      case "session.teleportReconcile":
        this.assertOperatorOnlyTeleportRpc(method, p);
        return this.teleportCoordinator.handleTeleportReconcile(params as TeleportReconcileParams);
      case "session.capture":
        return this.captureSessionPane(
          String(p.target),
          typeof p.lines === "number" ? p.lines : 80,
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined,
        );
      case "session.getTranscript":
        return this.getSessionTranscript(
          String(p.target),
          typeof p.maxItems === "number" ? p.maxItems : 120,
        );
      case "session.getSystemPrompt":
        return this.getSessionSystemPromptPreview(String(p.target ?? ""));
      case "session.restartAllForPrompt": {
        const caller =
          (typeof p.callerSessionId === "string" && p.callerSessionId.trim()) ||
          (typeof p.callerProfile === "string" && p.callerProfile.trim()) ||
          (typeof p.callerSessionKind === "string" && p.callerSessionKind.trim()) ||
          "";
        if (caller) {
          throw new Error(
            `Refused to run \`session.restartAllForPrompt\` from an agent session (${caller}). Restarting agents is reserved for the human operator.`,
          );
        }
        return this.restartAllSessionsForPrompt({ localOnly: Boolean(p.localOnly) });
      }
      case "session.sendInput": {
        const res = await this.sendInputToSession(
          String(p.target),
          String(p.input ?? ""),
          p.options as
            | {
                literal?: boolean;
                enter?: boolean;
                textOnly?: boolean;
                delivery?: "steer" | "queue";
                source?: import("../shared/protocol.js").UserMessageSource;
                directTurnSummary?: string;
              }
            | undefined,
        );
        return { ok: true, ...res };
      }
      case "session.interrupt":
        return this.interruptSession(String(p.target));
      case "session.resolveInterruptedTurn":
        return this.resolveInterruptedTurn(String(p.id ?? ""));
      case "session.steer":
        return this.steerSession(String(p.target), String(p.input ?? ""));
      case "session.respondInteraction":
        return this.respondSessionInteraction(
          params as import("../shared/protocol.js").RespondInteractionParams,
        );
      case "session.setAutoApprove":
        return this.setSessionAutoApprove(String(p.target), Boolean(p.enabled));
      case "session.setNotificationsAllowed":
        return this.setNotificationsAllowed(String(p.target ?? ""), Boolean(p.allowed));
      case "session.queueManage":
        return this.manageSessionQueue(
          String(p.target),
          p.action === "clear" ? "clear" : "pop",
        );
      case "session.prepareNativePrompt":
        return this.prepareAttachSession(String(p.target), { nativePromptOnly: true });
      case "session.prepareAttach":
        return this.prepareAttachSession(String(p.target), {
          allowInterrupt: p.allowInterrupt === undefined ? true : Boolean(p.allowInterrupt),
        });
      case "session.wakeup":
        return this.handleRemoteWakeupRpc({
          sessionId: String(p.sessionId ?? ""),
          event: p.event as WakeupEvent,
          customPromptText: typeof p.customPromptText === "string" ? p.customPromptText : undefined,
          mirrorLocalRoot:
            p.mirrorLocalRoot && typeof p.mirrorLocalRoot === "object"
              ? (p.mirrorLocalRoot as {
                  conversationId: string;
                  rootMessage: import("../shared/protocol.js").BoardMessage;
                  messages?: import("../shared/protocol.js").BoardMessage[];
                })
              : undefined,
          handoffId: typeof p.handoffId === "string" ? p.handoffId : undefined,
          createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : undefined,
          expiresAtMs: typeof p.expiresAtMs === "number" ? p.expiresAtMs : undefined,
        });
      case "role.reconcileRemoteWakeup":
        return this.handleReconcileRemoteWakeupRpc({
          handoffId: typeof p.handoffId === "string" ? p.handoffId : undefined,
          sessionId: String(p.sessionId ?? ""),
          event: p.event as WakeupEvent,
          customPromptText: typeof p.customPromptText === "string" ? p.customPromptText : undefined,
          mirrorLocalRoot:
            p.mirrorLocalRoot && typeof p.mirrorLocalRoot === "object"
              ? (p.mirrorLocalRoot as {
                  conversationId: string;
                  rootMessage: import("../shared/protocol.js").BoardMessage;
                  messages?: import("../shared/protocol.js").BoardMessage[];
                })
              : undefined,
          createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : undefined,
          expiresAtMs: typeof p.expiresAtMs === "number" ? p.expiresAtMs : undefined,
        });
      case "role.ackRemoteReceipt":
        return this.handleAckRemoteReceiptRpc({
          key: typeof p.key === "string" ? p.key : undefined,
        });
      case "session.nextWaiting": {
        const next = this.state.sessions.find((s) => s.status === "waiting_for_input");
        if (next) {
          await this.tmux.switchClient(next.tmuxSession);
        }
        return next ?? null;
      }
      case "team.create":
        return this.createTeam(params as CreateTeamParams);
      case "team.updateContext":
        return this.updateTeamContext(params as UpdateTeamContextParams);
      case "team.updateTemplate":
        return this.updateTeamTemplate(params as UpdateTeamTemplateParams);
      case "team.updateSettings":
        return this.updateTeamSettings(params as UpdateTeamSettingsParams);
      case "work.start":
        return this.spawnWork(params as SpawnWorkParams);
      case "work.send":
        return this.sendToWork(params as WorkSendParams);
      case "work.done":
        return this.completeWork(params as WorkDoneParams);
      case "work.stop":
        return this.stopWork(params as WorkStopParams);
      case "work.list":
        return this.listWorks((params ?? {}) as WorkListParams);
      case "work.respondCleanup":
      case "work.cleanupAnswer":
        return this.respondWorkCleanup(params as RespondWorkCleanupParams);
      case "config.update": {
        // Security invariant (reviews 681.1, 683, 688): viewer selection is operator-owned
        // launch configuration (launchd/systemd/flag/PATH), never mutable over the shared socket.
        if (Object.prototype.hasOwnProperty.call(p, "ide2Bin")) {
          throw new Error(
            "Refused to update `ide2Bin` over the shared daemon socket. Configure `HQ2_IDE2_BIN` via operator launch settings (`hq2 config ide2-bin <path>` or `hq2 daemon --ide2-bin <path>`).",
          );
        }
        return this.updateConfig(params as UpdateHq2ConfigParams);
      }
      case "composer.suggestMention":
        return this.suggestMention({
          teamId: typeof p.teamId === "string" ? p.teamId : "",
          conversationId: typeof p.conversationId === "string" ? p.conversationId : undefined,
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          draft: typeof p.draft === "string" ? p.draft : "",
        });
      case "config.setPairedHumans":
        return this.setPairedHumans((params ?? {}) as SetPairedHumansParams);
      case "config.setSlackSyncedChannels":
        return this.setSlackSyncedChannels((params ?? {}) as SetSlackSyncedChannelsParams);
      case "config.setPluginApprovals":
        return this.setPluginApprovals({
          enabled: Boolean(p.enabled),
          ...(p.teamIds === null
            ? { teamIds: null }
            : Array.isArray(p.teamIds)
              ? { teamIds: p.teamIds.map(String) }
              : {}),
        });
      case "assistant.send":
        return this.sendAssistantMessage(String(p.text ?? ""));
      case "assistant.reset":
        return this.resetAssistantSession({
          preserveTranscriptHint: Boolean(p.preserveTranscriptHint),
        });
      case "assistant.getTranscript": {
        const assistant = this.getAssistantSession();
        if (!assistant) {
          return { sessionId: "", items: [], queuedMessages: [] };
        }
        return this.protocolManager.getTranscript(
          assistant,
          typeof p.maxItems === "number" ? p.maxItems : 160,
        );
      }
      case "assistant.requestCodeEdit":
        return this.requestAssistantCodeEdit(
          String(p.reason ?? "Modify hq2 source code"),
          typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
        );
      case "assistant.respondCodeEdit":
        return this.respondAssistantCodeEdit({
          requestId: p.requestId === undefined ? undefined : String(p.requestId),
          decision: (p.decision as "once" | "session" | "deny") ?? "deny",
          reason: typeof p.reason === "string" ? p.reason : undefined,
        });
      case "assistant.revokeCodeEdit":
        return this.revokeAssistantCodeEdit();
      case "assistant.reloadDaemon":
        return this.reloadDaemonFromAssistant();
      case "assistant.draftBugReport":
        return this.draftAssistantBugReport({
          title: String(p.title ?? "Bug report"),
          summary: String(p.summary ?? ""),
          stepsToReproduce: typeof p.stepsToReproduce === "string" ? p.stepsToReproduce : undefined,
          expectedBehavior: typeof p.expectedBehavior === "string" ? p.expectedBehavior : undefined,
          actualBehavior: typeof p.actualBehavior === "string" ? p.actualBehavior : undefined,
          codePointer: typeof p.codePointer === "string" ? p.codePointer : undefined,
          logExcerpt: typeof p.logExcerpt === "string" ? p.logExcerpt : undefined,
          includeRecentErrors: p.includeRecentErrors === undefined ? true : Boolean(p.includeRecentErrors),
          labels: Array.isArray(p.labels) ? p.labels.map(String) : undefined,
          repo: typeof p.repo === "string" ? p.repo : undefined,
        });
      case "assistant.submitBugReport":
        return this.requestAssistantBugReportSubmit({
          title: String(p.title ?? "Bug report"),
          summary: typeof p.summary === "string" ? p.summary : undefined,
          stepsToReproduce: typeof p.stepsToReproduce === "string" ? p.stepsToReproduce : undefined,
          expectedBehavior: typeof p.expectedBehavior === "string" ? p.expectedBehavior : undefined,
          actualBehavior: typeof p.actualBehavior === "string" ? p.actualBehavior : undefined,
          codePointer: typeof p.codePointer === "string" ? p.codePointer : undefined,
          logExcerpt: typeof p.logExcerpt === "string" ? p.logExcerpt : undefined,
          includeRecentErrors: p.includeRecentErrors === undefined ? true : Boolean(p.includeRecentErrors),
          labels: Array.isArray(p.labels) ? p.labels.map(String) : undefined,
          repo: typeof p.repo === "string" ? p.repo : undefined,
          filePath: typeof p.filePath === "string" ? p.filePath : undefined,
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
        });
      case "assistant.respondBugReport":
        return this.respondAssistantBugReport({
          requestId: p.requestId === undefined ? undefined : String(p.requestId),
          decision: p.decision === "submit" ? "submit" : "cancel",
        });
      case "assistant.prepareAttach": {
        const assistant = await this.ensureAssistantSession();
        return this.prepareAttachSession(assistant.id, {
          allowInterrupt: p.allowInterrupt === undefined ? true : Boolean(p.allowInterrupt),
        });
      }
      case "daemon.diag":
        return this.getDiagnostics();
      case "daemon.provideEnv":
        return this.provideEnv({
          env:
            p.env && typeof p.env === "object" && !Array.isArray(p.env)
              ? (p.env as Record<string, unknown>)
              : undefined,
        });
      case "harnesses.refresh":
        return this.refreshHarnesses({
          reason: typeof p.reason === "string" ? p.reason : "rpc",
          force: p.force === true,
        });
      case "quota.status":
        return this.getQuotaStatus();
      case "quota.clear":
        return this.clearHarnessQuota(
          String(p.harness ?? "") as HarnessId,
          typeof p.host === "string" ? p.host : undefined,
          {
            resume: p.resume !== false,
            bucket: typeof p.bucket === "string" ? p.bucket : undefined,
          },
        );
      case "team.addMember":
        return this.addTeamMember(params as TeamAddMemberParams);
      case "team.stop":
        await this.stopTeam(String(p.target));
        return { ok: true };
      case "team.start":
        await this.startTeam(String(p.target));
        return { ok: true };
      case "team.remove":
        await this.removeTeam(String(p.target));
        return { ok: true };
      case "import.discover":
        return this.discoverExternalSessions({
          host: typeof p.host === "string" ? p.host : undefined,
          harness: typeof p.harness === "string" ? p.harness : undefined,
        });
      case "import.session":
        return this.importExternalSession(params as ImportSessionParams);
      case "hook.event":
        return this.handleHookEvent(params as HookEventPayload);
      case "board.listChannels":
        return this.listBoardChannels();
      case "board.listThreads":
        return this.listBoardThreads(typeof p.channel === "string" ? p.channel : undefined, {
          fresh: p.fresh === true,
          throwOnError: p.throwOnError === true,
        });
      case "board.readThread":
        return this.readBoardThread(String(p.threadId), {
          tail: typeof p.tail === "number" ? p.tail : undefined,
          after: typeof p.after === "string" && p.after.trim() ? p.after.trim() : undefined,
        });
      case "board.reply": {
        const hasCaller = typeof p.callerSessionId === "string" && p.callerSessionId.trim().length > 0;
        const asProfile = hasCaller
          ? this.resolveRequiredBoardProfile(p.asProfile, p.callerSessionId)
          : typeof p.asProfile === "string" && p.asProfile.trim()
            ? p.asProfile.trim().replace(/^@/, "")
            : undefined;
        return this.replyBoardThread(String(p.threadId), String(p.text), {
          asProfile,
          after: typeof p.after === "string" && p.after.trim() ? p.after.trim() : undefined,
        });
      }
      case "board.replyAs": {
        const asProfile = this.resolveRequiredBoardProfile(p.asProfile, p.callerSessionId);
        return this.replyBoardThread(String(p.threadId), String(p.text), {
          asProfile,
          after: typeof p.after === "string" && p.after.trim() ? p.after.trim() : undefined,
        });
      }
      case "board.post": {
        const hasCaller = typeof p.callerSessionId === "string" && p.callerSessionId.trim().length > 0;
        const callerSessionId = hasCaller ? String(p.callerSessionId).trim() : undefined;
        const asProfile = hasCaller
          ? this.resolveRequiredBoardProfile(p.asProfile, p.callerSessionId)
          : typeof p.asProfile === "string" && p.asProfile.trim()
            ? p.asProfile.trim().replace(/^@/, "")
            : undefined;
        return this.postBoardMessage(
          String(p.channel),
          String(p.text),
          p.labels as Record<string, string> | undefined,
          { asProfile, callerSessionId },
        );
      }
      case "board.postAs": {
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        const asProfile = this.resolveRequiredBoardProfile(p.asProfile, p.callerSessionId);
        return this.postBoardMessage(
          String(p.channel),
          String(p.text),
          p.labels as Record<string, string> | undefined,
          { asProfile, callerSessionId },
        );
      }
      case "board.status":
        return this.refreshBoardAuthStatus({ includeTeams: Boolean(p.includeTeams) });
      case "board.configure":
        return this.configureBoard(params as ConfigureBoardParams);
      case "templates.list":
        return this.listTemplates(typeof p.repoRoot === "string" ? p.repoRoot : undefined);
      case "templates.listAll":
        return this.listAllTemplates(typeof p.repoRoot === "string" ? p.repoRoot : undefined);
      case "templates.prepareEdit":
        return this.prepareTemplateForEdit({
          kind: p.kind === "system" ? "system" : "team",
          name: String(p.name ?? ""),
          scope: p.scope === "repo" ? "repo" : "user",
          repoRoot: typeof p.repoRoot === "string" ? p.repoRoot : undefined,
        });
      case "templates.reset":
        return this.resetTemplateOverride({
          kind: p.kind === "system" ? "system" : "team",
          name: String(p.name ?? ""),
          scope: p.scope === "repo" ? "repo" : "user",
          repoRoot: typeof p.repoRoot === "string" ? p.repoRoot : undefined,
        });
      case "ide2.resolveTargets":
        return this.resolveIde2Targets(params as ResolveIde2TargetsParams);
      case "agent.send":
        return this.agentSend(params as AgentSendParams);
      case "agent.broadcast":
        return this.agentBroadcast(params as AgentBroadcastParams);
      case "agent.decision":
        return this.agentDecision(params as AgentDecisionParams);
      case "agent.notify":
        return this.agentNotify(params as AgentNotifyParams);
      case "agent.notifyRequest":
        return this.agentNotifyRequest(params as AgentNotifyRequestParams);
      case "notify.status":
        return this.getNotificationStatus();
      case "notify.setup":
        return this.setupNotifications({
          topic: typeof p.topic === "string" ? p.topic : undefined,
          server: typeof p.server === "string" ? p.server : undefined,
          token: typeof p.token === "string" ? p.token : undefined,
          macosBanner: typeof p.macosBanner === "boolean" ? p.macosBanner : undefined,
          maxPerHour: typeof p.maxPerHour === "number" ? p.maxPerHour : undefined,
          enabled: typeof p.enabled === "boolean" ? p.enabled : undefined,
        });
      case "notify.allow":
        return this.setNotificationsAllowed(String(p.target ?? ""), true);
      case "notify.revoke":
        return this.setNotificationsAllowed(String(p.target ?? ""), false);
      case "notify.test":
        return this.agentNotify({
          message:
            typeof p.message === "string" && p.message.trim()
              ? p.message
              : "Test notification from hq2 — your Mac & iPhone alerts are working!",
          title: typeof p.title === "string" ? p.title : "Test",
          priority: (typeof p.priority === "string" ? p.priority : "normal") as NotificationPriority,
        });
      case "notify.respondAuth":
        return this.respondNotificationAuth({
          requestId: typeof p.requestId === "string" ? p.requestId : undefined,
          sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
          decision: p.decision === "allow" ? "allow" : "deny",
        });
      case "host.add":
        return this.addHost(p.host as HostConfig, { skipBootstrap: Boolean(p.skipBootstrap) });
      case "host.remove":
        await this.removeHost(String(p.alias));
        return { ok: true };
      case "host.doctor":
        return this.doctorHost(String(p.alias));
      case "plugin.list":
        return this.pluginHost.listStatuses();
      case "plugin.install": {
        const res = await installPlugin(String(p.spec), {
          hq2Home: this.hq2Home,
          link: Boolean(p.link),
          approvePermissions: Boolean(p.approvePermissions),
        });
        await this.pluginHost.reloadPlugin(res.entry.id);
        return res;
      }
      case "plugin.update": {
        const res = await updatePlugin(typeof p.id === "string" ? p.id : undefined, {
          hq2Home: this.hq2Home,
          approvePermissions: Boolean(p.approvePermissions),
        });
        for (const r of res) await this.pluginHost.reloadPlugin(r.entry.id);
        return res;
      }
      case "plugin.setEnabled": {
        const entry = setPluginEnabled(String(p.id), Boolean(p.enabled), this.hq2Home);
        await this.pluginHost.reloadPlugin(entry.id);
        return entry;
      }
      case "plugin.remove":
        await this.pluginHost.stopPlugin(String(p.id));
        removePlugin(String(p.id), this.hq2Home);
        this.broadcastSnapshot();
        return { ok: true };
      case "plugin.cli": {
        const subcommand = String(p.subcommand ?? "");
        const args = Array.isArray(p.args) ? (p.args as string[]) : [];
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        return this.pluginHost.invokeCli(subcommand, args, { callerSessionId });
      }
      case "workspace.get":
        return this.workspaceStore.getState();
      case "workspace.getLocalMessages":
        return this.workspaceStore.getLocalMessages(String(p.conversationId ?? ""));
      case "workspace.getAllLocalConversations":
        return this.workspaceStore.getAllLocalConversations();
      case "workspace.purgeRemovedChannels":
        return this.purgeRemovedGroupChannels(
          Array.isArray(p.channels) ? (p.channels as string[]) : [],
        );
      case "workspace.setLastConversation":
        this.workspaceStore.setLastConversationId(String(p.conversationId ?? ""));
        return { ok: true };
      case "workspace.markActivityRead":
        this.workspaceStore.markActivityRead(Array.isArray(p.ids) ? (p.ids as string[]) : []);
        this.broadcastSnapshot();
        return { ok: true };
      case "workspace.markDecisionSettled":
        this.workspaceStore.markDecisionSettled(String(p.threadId ?? ""));
        this.broadcastSnapshot();
        return { ok: true };
      case "workspace.setPointPerson":
        this.workspaceStore.setPointPerson(
          String(p.conversationId ?? ""),
          typeof p.sessionId === "string" && p.sessionId.trim() ? p.sessionId.trim() : null,
        );
        await this.reconcileRoleAssignmentsAndHeldQueue();
        this.broadcastSnapshot();
        return { ok: true };
      case "workspace.updatePointPersonRanking": {
        const next = this.workspaceStore.updatePointPersonRanking(
          p as Partial<PointPersonRankingConfig>,
        );
        await this.reconcileRoleAssignmentsAndHeldQueue();
        this.broadcastSnapshot();
        return next;
      }
      case "workspace.removeThreadGuest":
        return this.removeThreadGuestFromConversation(
          String(p.threadId ?? ""),
          String(p.profile ?? ""),
        );
      case "workspace.localPost":
        return this.sendLocalConversationPost({
          conversationId: String(p.conversationId ?? ""),
          text: String(p.text ?? ""),
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          idempotencyKey: typeof p.idempotencyKey === "string" ? p.idempotencyKey : undefined,
        });
      case "group.create": {
        const created = this.workspaceStore.createGroup({
          name: String(p.name ?? ""),
          memberSessionIds: Array.isArray(p.memberSessionIds)
            ? (p.memberSessionIds as string[])
            : undefined,
          memberTeamIds: Array.isArray(p.memberTeamIds)
            ? (p.memberTeamIds as string[])
            : undefined,
          includesAssistant: Boolean(p.includesAssistant),
          pointPersonId: typeof p.pointPersonId === "string" ? p.pointPersonId : undefined,
        });
        this.broadcastSnapshot();
        return created;
      }
      case "group.updateMembers": {
        const updated = this.workspaceStore.updateGroupMembers(String(p.groupId ?? ""), {
          memberSessionIds: Array.isArray(p.memberSessionIds)
            ? (p.memberSessionIds as string[])
            : undefined,
          memberTeamIds: Array.isArray(p.memberTeamIds)
            ? (p.memberTeamIds as string[])
            : undefined,
          includesAssistant:
            typeof p.includesAssistant === "boolean" ? p.includesAssistant : undefined,
        });
        this.broadcastSnapshot();
        return updated;
      }
      case "group.remove":
        return this.removeGroupConversation(String(p.groupId ?? ""));
      case "panes.open":
        return this.openTeamPanes({
          conversationId: String(p.conversationId ?? ""),
          sessionIds: Array.isArray(p.sessionIds) ? (p.sessionIds as string[]) : undefined,
          cols: typeof p.cols === "number" ? p.cols : undefined,
          rows: typeof p.rows === "number" ? p.rows : undefined,
        });
      case "panes.saveAndClose":
        return this.saveAndCloseTeamPanes({
          conversationId: String(p.conversationId ?? ""),
          tmuxSession: String(p.tmuxSession ?? ""),
          panes: Array.isArray(p.panes) ? (p.panes as SavedPaneSlot[]) : [],
        });
      case "artifact.publish":
        return this.publishArtifact(p as unknown as PublishArtifactInput & { callerSessionId?: string });
      case "artifact.read":
        return this.readArtifactWithFederation(String(p.ref ?? ""));
      case "artifact.annotate":
        return this.annotateArtifact(
          p as unknown as AnnotateArtifactInput & { callerSessionId?: string },
        );
      case "artifact.list":
        return this.listArtifactsWithFederation(
          typeof p.conversationId === "string" && p.conversationId.trim()
            ? p.conversationId.trim()
            : undefined,
        );
      case "artifact.compare":
        return this.compareArtifactRevisionsWithFederation(
          String(p.ref ?? ""),
          Number(p.fromRevision ?? 1),
          Number(p.toRevision ?? 1),
        );
      case "artifact.sendReviewBatch":
        return this.sendArtifactReviewBatch(
          p as unknown as Parameters<Hq2Daemon["sendArtifactReviewBatch"]>[0],
        );
      case "artifact.openUrl":
        return this.openArtifactUrl(
          String(p.ref ?? ""),
          typeof p.revision === "number" ? p.revision : undefined,
          {
            view:
              p.view === "read" ||
              p.view === "diff" ||
              p.view === "walkthrough" ||
              p.view === "preview" ||
              p.view === "link"
                ? p.view
                : undefined,
            target: typeof p.target === "string" ? p.target : undefined,
            quote: typeof p.quote === "string" ? p.quote : undefined,
            occurrence: typeof p.occurrence === "number" ? p.occurrence : undefined,
            noteId: typeof p.noteId === "string" ? p.noteId : undefined,
            threadMessageId:
              typeof p.threadMessageId === "string" ? p.threadMessageId : undefined,
          },
        );
      case "ide2.openWorkspace": {
        const sessionId = typeof p.sessionId === "string" ? p.sessionId.trim() : "";
        const linkedSession = sessionId
          ? this.getMergedSessions().find((s) => s.id === sessionId)
          : undefined;
        const targetHost =
          (typeof p.host === "string" && p.host.trim()) || linkedSession?.host || "local";
        if (targetHost !== "local" && targetHost !== this.hostAlias) {
          return {
            ok: false,
            error: `Live workspace browser view is unavailable for remote host "${targetHost}" — publish an artifact or use \`ide2 --ssh ${targetHost}\` instead.`,
          };
        }
        await this.artifactServer.ensureStarted();
        return launchIde2WorkspaceBrowser({
          repoPath: String(p.repoPath ?? linkedSession?.cwd ?? ""),
          diff: p.diff !== false,
          base: typeof p.base === "string" ? p.base : undefined,
          worktree: typeof p.worktree === "string" ? p.worktree : undefined,
          hq2BaseUrl: this.artifactServer.getBaseUrl() ?? undefined,
          hq2Token: this.artifactServer.csrfToken,
          configuredBin: this.launchIde2Bin,
          preferenceBin: this.preferenceIde2Bin,
          // Default to noOpen:true so the calling UI opens the single-use URL exactly once (review 617 #1)
          noOpen: p.noOpen !== false,
        });
      }
      case "ide2.openProposedEdit": {
        await this.artifactServer.ensureStarted();
        const hq2BaseUrl = this.artifactServer.getBaseUrl();
        const filePath = String(p.filePath ?? "").trim();
        const newText = typeof p.newText === "string" ? p.newText : "";
        const oldText = typeof p.oldText === "string" ? p.oldText : undefined;
        if (!filePath || !hq2BaseUrl) {
          return { ok: false, error: "Proposed edit has no file path to preview." };
        }
        const proposedId = this.artifactServer.registerProposedEdit({
          id: String(p.requestId ?? randomUUID().slice(0, 8)),
          title: `Proposed edit · ${filePath}`,
          author: String(p.agentName ?? "agent"),
          summary: String(p.summary ?? "Pending permission proposed edit (answer in hq2)"),
          filePath,
          oldText,
          newText,
        });
        const reviewPath = `/review/diff/${encodeURIComponent(proposedId)}/1`;
        const fallbackUrl = `${hq2BaseUrl}/a/${encodeURIComponent(proposedId)}/1`;
        const opened = await this.ide2Bridge.openFocusedReview({
          hq2BaseUrl,
          hq2Token: this.artifactServer.csrfToken,
          reviewPath,
          fallbackUrl,
          configuredBin: this.launchIde2Bin,
          preferenceBin: this.preferenceIde2Bin,
        });
        return {
          ok: true,
          url: opened.url,
          usedIde2: opened.usedIde2,
          reusedTab: opened.reusedTab,
          proposedId,
        };
      }
      case "ide2.startLiveWalkthrough": {
        const sessionId = String(p.sessionId ?? "").trim();
        const topic = String(p.topic ?? "").trim() || "the current codebase and recent changes";
        const session = this.getMergedSessions().find((s) => s.id === sessionId);
        if (!session) {
          return { ok: false, error: `Session "${sessionId}" not found.` };
        }
        if (session.host && session.host !== "local" && session.host !== this.hostAlias) {
          return {
            ok: false,
            error: `Live interactive walkthrough is unavailable for remote agent "${session.name}" on host "${session.host}" — ask the agent to publish a saved walkthrough artifact instead.`,
          };
        }
        await this.artifactServer.ensureStarted();
        const tourRunDir = join(this.hq2Home, "ide2-tour", session.id.replace(/[^a-zA-Z0-9_-]/g, "_"));
        const launched = await launchIde2WorkspaceBrowser({
          repoPath: session.cwd,
          diff: false,
          hq2BaseUrl: this.artifactServer.getBaseUrl() ?? undefined,
          hq2Token: this.artifactServer.csrfToken,
          tourRunDir,
          configuredBin: this.launchIde2Bin,
          preferenceBin: this.preferenceIde2Bin,
          // Default to noOpen:true so the calling UI opens the single-use URL exactly once (review 617 #1)
          noOpen: p.noOpen !== false,
        });
        if (!launched.ok) {
          return launched;
        }
        const prompt = [
          `The user requested a live interactive walkthrough in ide2 (browser mode) about: ${topic}.`,
          `Run your walkthrough commands with \`IDE2_RUN_DIR="${tourRunDir}"\` so they connect directly to the browser walkthrough session without touching desktop ide2:`,
          `1. Plan the stops up front and start with \`IDE2_RUN_DIR="${tourRunDir}" ide2 tour start --title "..." --total <N>\`.`,
          `2. Push each step via \`IDE2_RUN_DIR="${tourRunDir}" ide2 tour step ...\` and adapt whenever the user sends a steering question.`,
        ].join("\n");
        await this.sendWakeupToSession(
          session.id,
          {
            id: randomUUID(),
            threadId: `walkthrough:${session.id}`,
            channel: session.teamId ?? session.id,
            reason: "mention",
            summary: prompt,
            receivedAt: new Date().toISOString(),
          },
          prompt,
        );
        return {
          ok: true,
          url: launched.url,
          port: launched.port,
          pid: launched.pid,
          sessionId: session.id,
          tourRunDir,
        };
      }
      case "artifact.readRaw":
        return this.readArtifactRawFile(
          String(p.ref ?? ""),
          Number(p.revision ?? 1),
          String(p.relPath ?? ""),
        );
      case "page.read": {
        const actor = this.resolvePageActorFromRpc(p);
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        const target = await this.resolvePageRequestTarget({
          pageId: typeof p.pageId === "string" ? p.pageId : undefined,
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          threadBinding:
            p.threadBinding && typeof p.threadBinding === "object"
              ? (p.threadBinding as ThreadBinding)
              : undefined,
          callerSessionId,
        });
        const readReq: PageReadRequest = {
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
          ...(typeof p.includeBlocks === "boolean" ? { includeBlocks: p.includeBlocks } : {}),
          ...(Array.isArray(p.blockIds) ? { blockIds: p.blockIds as string[] } : {}),
          ...(typeof p.tableId === "string" ? { tableId: p.tableId } : {}),
          ...(Array.isArray(p.rowIds) ? { rowIds: p.rowIds as string[] } : {}),
          ...(typeof p.includeProposals === "boolean"
            ? { includeProposals: p.includeProposals }
            : {}),
          ...(typeof p.includeComments === "boolean" ? { includeComments: p.includeComments } : {}),
          ...(typeof p.includeAsks === "boolean" ? { includeAsks: p.includeAsks } : {}),
          ...(typeof p.sinceSeq === "number" ? { sinceSeq: p.sinceSeq } : {}),
        };
        return this.dispatchPageAuthority(
          "page.read",
          actor,
          readReq as unknown as Record<string, unknown>,
          () => this.pageStore.pageRead(actor, readReq),
        );
      }
      case "page.apply": {
        const actor = this.resolvePageActorFromRpc(p);
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        const target = await this.resolvePageRequestTarget({
          pageId: typeof p.pageId === "string" ? p.pageId : undefined,
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          threadBinding:
            p.threadBinding && typeof p.threadBinding === "object"
              ? (p.threadBinding as ThreadBinding)
              : undefined,
          callerSessionId,
        });
        const callerSession = callerSessionId
          ? this.state.sessions.find((s) => s.id === callerSessionId)
          : undefined;
        const imageBaseDir =
          callerSession?.cwd ||
          (typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : process.cwd());
        const rawOps = Array.isArray(p.ops) ? (p.ops as PageApplyOp[]) : [];
        const resolvedOps = resolveLocalImagePathsInPageApplyOps(rawOps, imageBaseDir);
        const applyReq: PageApplyRequest = {
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
          opId: String(p.opId ?? ""),
          ops: resolvedOps,
          ...(typeof p.requesterId === "string" ? { requesterId: p.requesterId } : {}),
        };
        const receipt = await this.dispatchPageAuthority<PageApplyReceipt>(
          "page.apply",
          actor,
          applyReq as unknown as Record<string, unknown>,
          () => this.pageStore.pageApply(actor, applyReq),
        );
        if (receipt.dispatchIntents.length > 0) {
          void this.pageAskBridge.handleDispatchIntents(receipt.dispatchIntents).catch(() => {});
        }
        if (receipt.firstDraftNoticePending) {
          await this.deliverPendingFirstDraftNotices().catch(() => {});
        }
        return receipt;
      }
      case "page.run": {
        const actor = this.resolvePageActorFromRpc(p);
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        const target = await this.resolvePageRequestTarget({
          pageId: typeof p.pageId === "string" ? p.pageId : undefined,
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          threadBinding:
            p.threadBinding && typeof p.threadBinding === "object"
              ? (p.threadBinding as ThreadBinding)
              : undefined,
          callerSessionId,
        });
        const runReq: PageRunRequest = {
          ...(target.pageId ? { pageId: target.pageId } : {}),
          ...(target.threadBinding ? { threadBinding: target.threadBinding } : {}),
          opId: String(p.opId ?? ""),
          code: String(p.code ?? ""),
          ...(p.input !== undefined ? { input: p.input } : {}),
          ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
        };
        const runRes = await this.dispatchPageAuthority<PageRunResult>(
          "page.run",
          actor,
          runReq as unknown as Record<string, unknown>,
          () =>
            runPageCodeMode(
              this.pageStore,
              actor,
              runReq,
              this.pinnedBundles.codemodeWorkerPath
                ? { workerPath: this.pinnedBundles.codemodeWorkerPath }
                : undefined,
            ),
        );
        if (runRes.applyReceipt?.dispatchIntents?.length) {
          void this.pageAskBridge
            .handleDispatchIntents(runRes.applyReceipt.dispatchIntents)
            .catch(() => {});
        }
        if (runRes.applyReceipt?.firstDraftNoticePending) {
          await this.deliverPendingFirstDraftNotices().catch(() => {});
        }
        return runRes;
      }
      case "page.list": {
        const actor = this.resolvePageActorFromRpc(p);
        const listOpts = {
          workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : undefined,
          includeArchived: p.includeArchived === true,
        };
        return this.dispatchPageAuthority("page.list", actor, listOpts, () =>
          this.pageStore.listPages(actor, listOpts),
        );
      }
      case "page.createPrivate": {
        const actor = this.resolvePageActorFromRpc(p);
        const createOpts = {
          workspaceId: String(p.workspaceId ?? "default"),
          title: String(p.title ?? "Untitled page"),
        };
        return this.dispatchPageAuthority("page.createPrivate", actor, createOpts, () =>
          this.pageStore.createPrivatePage(actor, createOpts),
        );
      }
      case "page.resolveThread": {
        const actor = this.resolvePageActorFromRpc(p);
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        const materialize = p.materialize === true;
        const canonicalBinding = await this.resolveCanonicalThreadBinding({
          threadId: typeof p.threadId === "string" ? p.threadId : undefined,
          threadBinding:
            p.threadBinding && typeof p.threadBinding === "object"
              ? (p.threadBinding as ThreadBinding)
              : undefined,
          callerSessionId,
        });
        return this.dispatchPageAuthority(
          "page.resolveThread",
          actor,
          { threadBinding: canonicalBinding, materialize },
          () =>
            materialize
              ? this.pageStore.materializeThreadPage(actor, canonicalBinding)
              : this.pageStore.resolveThreadPage(actor, canonicalBinding),
        );
      }
      case "page.mintBrowserRedeemUrl": {
        if (p.callerSessionId) {
          throw new Error("page.mintBrowserRedeemUrl is reserved for the human operator.");
        }
        const actor = this.resolvePageActorFromRpc(p);
        const targetPageId = String(p.pageId ?? "");
        const ttlMs = typeof p.ttlMs === "number" ? p.ttlMs : undefined;
        const liveLock = readLiveAuthorityLock(this.pageStore.dataDir);
        if (liveLock && (!this.embeddedPageServer || liveLock.pid !== process.pid)) {
          return this.dispatchPageAuthority(
            "page.mintBrowserRedeemUrl",
            actor,
            { pageId: targetPageId, ...(ttlMs !== undefined ? { ttlMs } : {}) },
            async () => {
              throw new Error("Live Page Authority unavailable.");
            },
          );
        }
        const srv = await this.ensureEmbeddedPageServer();
        this.pageStore.pageRead(actor, { pageId: targetPageId, includeBlocks: false });
        const redeemUrl = srv.mintBrowserRedeemUrl(actor, targetPageId, ttlMs);
        if (!redeemUrl) throw new Error("Embedded Page server failed to produce redeem URL.");
        return { url: redeemUrl, pageId: targetPageId };
      }
      case "page.mintLaunchUrl": {
        if (p.callerSessionId) {
          throw new Error("page.mintLaunchUrl is reserved for the human operator.");
        }
        const actor = this.resolvePageActorFromRpc(p);
        const rawPageId = typeof p.pageId === "string" && p.pageId.trim() ? p.pageId.trim() : undefined;
        const rawThreadId =
          typeof p.threadId === "string" && p.threadId.trim() ? p.threadId.trim() : undefined;
        const workspaceId =
          typeof p.workspaceId === "string" && p.workspaceId.trim() ? p.workspaceId.trim() : undefined;
        const ttlMs = typeof p.ttlMs === "number" ? p.ttlMs : undefined;
        const liveLock = readLiveAuthorityLock(this.pageStore.dataDir);
        if (liveLock && (!this.embeddedPageServer || liveLock.pid !== process.pid)) {
          return this.dispatchPageAuthority(
            "page.mintLaunchUrl",
            actor,
            {
              ...(rawPageId ? { pageId: rawPageId } : {}),
              ...(rawThreadId ? { threadId: rawThreadId } : {}),
              ...(workspaceId ? { workspaceId } : {}),
              ...(ttlMs !== undefined ? { ttlMs } : {}),
            },
            async () => {
              throw new Error("Live Page Authority unavailable.");
            },
          );
        }
        let targetPageId = rawPageId ?? "";
        if (!targetPageId) {
          if (!rawThreadId) {
            throw new Error("pageId or threadId is required.");
          }
          targetPageId = this.pageStore.findAccessibleThreadPageByThreadId(
            actor,
            rawThreadId,
            workspaceId,
          ).pageId;
        }
        const srv = await this.ensureEmbeddedPageServer();
        const page = this.pageStore.pageRead(actor, { pageId: targetPageId, includeBlocks: false });
        const launchUrl = srv.mintLocalLaunchUrl(actor, targetPageId, ttlMs);
        if (!launchUrl) throw new Error("Embedded Page server failed to produce launch URL.");
        return { url: launchUrl, pageId: targetPageId, title: page.title };
      }
      case "page.retryTask": {
        const actor = this.resolvePageActorFromRpc(p);
        const targetPageId = String(p.pageId ?? "");
        const taskId = String(p.taskId ?? "");
        const out = await this.dispatchPageAuthority<{
          task: PageAskTask;
          dispatchIntent: PostCommitDispatchIntent;
        }>("page.retryTask", actor, { pageId: targetPageId, taskId }, () =>
          this.pageStore.retryTask(actor, targetPageId, taskId),
        );
        if (out.dispatchIntent) {
          void this.pageAskBridge.handleDispatchIntents([out.dispatchIntent]).catch(() => {});
        }
        return out;
      }
      case "page.cancelTask": {
        const actor = this.resolvePageActorFromRpc(p);
        const targetPageId = String(p.pageId ?? "");
        const taskId = String(p.taskId ?? "");
        return this.dispatchPageAuthority("page.cancelTask", actor, { pageId: targetPageId, taskId }, () =>
          this.pageStore.cancelTask(actor, targetPageId, taskId),
        );
      }
      case "page.invite": {
        const actor = this.resolvePageActorFromRpc(p);
        const inviteParams = {
          pageId: String(p.pageId ?? ""),
          invitedUserId: String(p.invitedUserId ?? ""),
          invitedHandle: String(p.invitedHandle ?? ""),
          role: p.role === "viewer" ? ("viewer" as const) : ("editor" as const),
          ttlMs: typeof p.ttlMs === "number" ? p.ttlMs : undefined,
        };
        return this.dispatchPageAuthority("page.invite", actor, inviteParams, () =>
          this.pageStore.createInvite(actor, inviteParams.pageId, inviteParams),
        );
      }
      case "page.admitAgent": {
        const actor = this.resolvePageActorFromRpc(p);
        const admitParams = {
          pageId: String(p.pageId ?? ""),
          actorId: String(p.actorId ?? ""),
          handle: String(p.handle ?? ""),
          harness: String(p.harness ?? ""),
          supportsIsolation: p.supportsIsolation as boolean | undefined,
          isolatedSessionId: typeof p.isolatedSessionId === "string" ? p.isolatedSessionId : undefined,
          hasBroaderAudience: p.hasBroaderAudience === true,
        };
        return this.dispatchPageAuthority("page.admitAgent", actor, admitParams, () =>
          this.pageStore.admitAgent(actor, admitParams.pageId, admitParams),
        );
      }
      case "page.removeMember": {
        const actor = this.resolvePageActorFromRpc(p);
        const removeParams = {
          pageId: String(p.pageId ?? ""),
          targetActorId: String(p.targetActorId ?? ""),
        };
        return this.dispatchPageAuthority("page.removeMember", actor, removeParams, async () => {
          await this.pageStore.removeMember(actor, removeParams.pageId, removeParams.targetActorId);
          return { ok: true };
        });
      }
      case "page.decide": {
        const actor = this.resolvePageActorFromRpc(p);
        const decideParams = {
          pageId: String(p.pageId ?? ""),
          proposalId: String(p.proposalId ?? ""),
          decision: p.decision === "decline" ? ("decline" as const) : ("keep" as const),
          decisionOpId: String(p.decisionOpId ?? ""),
        };
        return this.dispatchPageAuthority("page.decide", actor, decideParams, () =>
          this.pageStore.decideProposal(actor, decideParams.pageId, decideParams),
        );
      }
      case "page.setStandingAdmission": {
        if (p.callerSessionId) {
          throw new Error("page.setStandingAdmission is reserved for the human operator.");
        }
        const actor = this.resolvePageActorFromRpc(p);
        const admission = p.admission as StandingTeamAdmission;
        return this.dispatchPageAuthority("page.setStandingAdmission", actor, { admission }, () => {
          this.pageStore.setStandingTeamAdmission(admission);
          return { ok: true };
        });
      }
      case "page.syncTeamAdmission": {
        if (p.callerSessionId) {
          throw new Error("page.syncTeamAdmission is reserved for the human operator.");
        }
        const admission = await this.syncTeamPageAdmission(String(p.teamId ?? ""), {
          workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : undefined,
          operator:
            p.operator && typeof p.operator === "object"
              ? (p.operator as { actorId: string; handle: string; displayName?: string })
              : undefined,
        });
        return { ok: Boolean(admission), admission };
      }
      case "page.backup": {
        if (p.callerSessionId) {
          throw new Error("page.backup is reserved for the human operator.");
        }
        return this.dispatchPageAuthority("page.backup", null, {}, () => this.pageStore.createBackup());
      }
      case "page.restoreBackup": {
        if (p.callerSessionId) {
          throw new Error("page.restoreBackup is reserved for the human operator.");
        }
        return this.dispatchPageAuthority("page.restoreBackup", null, { bundle: p.bundle }, () =>
          this.pageStore.restoreBackup(p.bundle as PageBackupBundle),
        );
      }
      case "plugin.rpc": {
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : undefined;
        return this.pluginHost.invokePluginRpc(String(p.pluginId), String(p.method), p.params, {
          callerSessionId,
        });
      }
      case "assignment.reply": {
        const callerSessionId =
          typeof p.callerSessionId === "string" && p.callerSessionId.trim()
            ? p.callerSessionId.trim()
            : "";
        return this.replyToPrivateAssignment({
          assignmentId: String(p.assignmentId ?? ""),
          callerSessionId,
          text: String(p.text ?? ""),
          ...(typeof p.deliveryId === "string" && p.deliveryId.trim()
            ? { deliveryId: p.deliveryId.trim() }
            : {}),
        });
      }
      case "daemon.down":
        this.log("info", "Received daemon.down request");
        setTimeout(() => void this.shutdown({ stopSessions: true }), 50);
        return { ok: true };
      default:
        this.log("warn", `Unknown RPC method "${method}"`);
        throw new Error(`Unknown hq2d RPC method "${method}"`);
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    appendLog(getDaemonLogPath(this.hq2Home), level, "hq2d", message);
  }

  // --- Helpers ---

  /**
   * Upserts a live pending interaction into BOTH `this.remoteSnapshots.get(alias)` and
   * `this.remoteKnownInteractions.get(alias)` so hub plugins querying `listPendingInteractions()`
   * or `respondApprovalOnce()` immediately upon receiving `interaction.requested` see the live prompt.
   * Returns `true` if this interaction was newly added to `remoteKnownInteractions`.
   */
  private upsertRemotePendingInteraction(
    alias: string,
    sessionId: string,
    interaction: import("../shared/protocol.js").PendingInteraction,
  ): boolean {
    const snap = this.remoteSnapshots.get(alias);
    if (snap) {
      let updated = false;
      const nextSessions = snap.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        updated = true;
        const current = s.pendingInteractions ?? (s.pendingInteraction ? [s.pendingInteraction] : []);
        const filtered = current.filter((p) => p.id !== interaction.id);
        const nextPending = [...filtered, interaction];
        return {
          ...s,
          pendingInteraction: nextPending[0] ?? null,
          pendingInteractions: nextPending,
        };
      });
      if (updated) {
        this.remoteSnapshots.set(alias, { ...snap, sessions: nextSessions });
      }
    }

    const key = `${sessionId}:${interaction.id}`;
    let known = this.remoteKnownInteractions.get(alias);
    if (!known) {
      known = new Map();
      this.remoteKnownInteractions.set(alias, known);
    }
    const isNew = !known.has(key);
    known.set(key, { sessionId, interactionId: interaction.id });
    return isNew;
  }

  /**
   * Removes a pending interaction from BOTH `this.remoteSnapshots.get(alias)` and
   * `this.remoteKnownInteractions.get(alias)`. Returns `true` if it was tracked as known.
   */
  private removeRemotePendingInteraction(
    alias: string,
    sessionId: string,
    interactionId: string,
  ): boolean {
    const snap = this.remoteSnapshots.get(alias);
    if (snap) {
      let updated = false;
      const nextSessions = snap.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        const current = s.pendingInteractions ?? (s.pendingInteraction ? [s.pendingInteraction] : []);
        const nextPending = current.filter((p) => p.id !== interactionId);
        if (nextPending.length === current.length && s.pendingInteraction?.id !== interactionId) {
          return s;
        }
        updated = true;
        return {
          ...s,
          pendingInteraction: nextPending[0] ?? null,
          pendingInteractions: nextPending,
        };
      });
      if (updated) {
        this.remoteSnapshots.set(alias, { ...snap, sessions: nextSessions });
      }
    }

    const key = `${sessionId}:${interactionId}`;
    return this.remoteKnownInteractions.get(alias)?.delete(key) ?? false;
  }

  /**
   * Merges a live remote `session.updated` delta into `this.remoteSnapshots.get(alias)` and
   * reconciles that session's pending interactions against `this.remoteKnownInteractions.get(alias)`.
   */
  private applyRemoteSessionUpdate(alias: string, session: AgentSession): void {
    const qualified: AgentSession = { ...session, host: alias };
    const snap = this.remoteSnapshots.get(alias);
    if (snap) {
      const idx = snap.sessions.findIndex((s) => s.id === qualified.id);
      const nextSessions =
        idx >= 0
          ? snap.sessions.map((s, i) => (i === idx ? qualified : s))
          : [...snap.sessions, qualified];
      this.remoteSnapshots.set(alias, { ...snap, sessions: nextSessions });
    }

    let known = this.remoteKnownInteractions.get(alias);
    if (!known) {
      known = new Map();
      this.remoteKnownInteractions.set(alias, known);
    }

    const pending =
      qualified.pendingInteractions ?? (qualified.pendingInteraction ? [qualified.pendingInteraction] : []);
    const liveKeys = new Set<string>();
    const teamsById = new Map((snap?.teams ?? []).map((t) => [t.id, t]));

    for (const interaction of pending) {
      const key = `${qualified.id}:${interaction.id}`;
      liveKeys.add(key);
      if (!known.has(key)) {
        known.set(key, { sessionId: qualified.id, interactionId: interaction.id });
        const scope = classifySingleActionApproval(interaction);
        const team = qualified.teamId
          ? (teamsById.get(qualified.teamId) ?? this.state.teams.find((t) => t.id === qualified.teamId))
          : undefined;
        this.broadcast({
          type: "interaction.requested",
          sessionId: qualified.id,
          agentName: qualified.name,
          ...(qualified.teamId ? { teamId: qualified.teamId } : {}),
          ...(team?.name ? { teamName: team.name } : {}),
          host: alias,
          interaction,
          singleActionEligible: scope.eligible,
          ...(scope.scopeNote ? { scopeNote: scope.scopeNote } : {}),
        });
      }
    }

    for (const [key, info] of [...known.entries()]) {
      if (info.sessionId === qualified.id && !liveKeys.has(key)) {
        known.delete(key);
        this.recordInteractionOutcome(info.sessionId, info.interactionId, "withdrawn");
        this.broadcast({
          type: "interaction.withdrawn",
          sessionId: info.sessionId,
          interactionId: info.interactionId,
          host: alias,
        });
      }
    }
  }

  /**
   * Stores a remote host snapshot and diffs its live pending interactions against `remoteKnownInteractions`
   * so newly appearing remote prompts emit `interaction.requested` and disappeared prompts emit
   * `interaction.withdrawn` on reconnect or snapshot refresh.
   */
  private applyRemoteSnapshot(alias: string, snap: DaemonSnapshot): void {
    this.remoteSnapshots.set(alias, snap);
    this.reconcileRemoteAcceptedTurns(alias, snap);
    const prev =
      this.remoteKnownInteractions.get(alias) ??
      new Map<string, { sessionId: string; interactionId: string }>();
    const next = new Map<string, { sessionId: string; interactionId: string }>();
    const teamsById = new Map((snap.teams ?? []).map((t) => [t.id, t]));

    for (const session of snap.sessions ?? []) {
      const pending =
        session.pendingInteractions ?? (session.pendingInteraction ? [session.pendingInteraction] : []);
      for (const interaction of pending) {
        const key = `${session.id}:${interaction.id}`;
        next.set(key, { sessionId: session.id, interactionId: interaction.id });
      }
    }
    // Commit new tracking map BEFORE broadcasting so listeners see reconciled state immediately
    this.remoteKnownInteractions.set(alias, next);

    for (const session of snap.sessions ?? []) {
      const pending =
        session.pendingInteractions ?? (session.pendingInteraction ? [session.pendingInteraction] : []);
      for (const interaction of pending) {
        const key = `${session.id}:${interaction.id}`;
        if (!prev.has(key)) {
          const scope = classifySingleActionApproval(interaction);
          const team = session.teamId
            ? (teamsById.get(session.teamId) ?? this.state.teams.find((t) => t.id === session.teamId))
            : undefined;
          this.broadcast({
            type: "interaction.requested",
            sessionId: session.id,
            agentName: session.name,
            ...(session.teamId ? { teamId: session.teamId } : {}),
            ...(team?.name ? { teamName: team.name } : {}),
            host: alias,
            interaction,
            singleActionEligible: scope.eligible,
            ...(scope.scopeNote ? { scopeNote: scope.scopeNote } : {}),
          });
        }
      }
    }

    for (const [key, info] of prev.entries()) {
      if (!next.has(key)) {
        this.recordInteractionOutcome(info.sessionId, info.interactionId, "withdrawn");
        this.broadcast({
          type: "interaction.withdrawn",
          sessionId: info.sessionId,
          interactionId: info.interactionId,
          host: alias,
        });
      }
    }
    if (this.started && !this.shuttingDown) {
      void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
    }
  }

  private ensureRemoteProxy(host: HostConfig, autoConnect = true): RemoteHostProxy {
    const existing = this.remoteProxies.get(host.alias);
    if (existing) return existing;

    const proxy = new RemoteHostProxy({
      host,
      spawnTransport: this.spawnRemoteTransport,
      previewMode: this.previewMode,
      onStateChange: (state) => {
        this.broadcast({ type: "host.updated", host: state });
        if (state.status === "connected") {
          void this.reconcileRemoteHost(host.alias, proxy);
        } else if (state.status === "offline" || state.status === "error") {
          for (const s of this.getMergedSessions()) {
            if (s.host === host.alias) {
              void this.pageAskBridge
                .onSessionUnavailable(s.id, `Remote host "${host.alias}" disconnected.`, {
                  disconnected: true,
                })
                .catch(() => {});
            }
          }
        }
        void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
      },
      onRemoteEvent: (alias, evt) => {
        if (evt.type === "snapshot") {
          this.applyRemoteSnapshot(alias, evt.snapshot);
        } else if (evt.type === "session.updated") {
          this.applyRemoteSessionUpdate(alias, evt.session);
        } else if (evt.type === "interaction.requested") {
          // Update cached remote session pending state BEFORE broadcasting so plugins can immediately list/answer it!
          const isNew = this.upsertRemotePendingInteraction(alias, evt.sessionId, evt.interaction);
          if (isNew) {
            this.broadcast({ ...evt, host: alias });
          }
        } else if (evt.type === "interaction.resolved") {
          this.removeRemotePendingInteraction(alias, evt.sessionId, evt.interactionId);
          this.recordInteractionOutcome(evt.sessionId, evt.interactionId, "answered");
          this.broadcast({ ...evt, host: alias });
        } else if (evt.type === "interaction.withdrawn") {
          const key = `${evt.sessionId}:${evt.interactionId}`;
          const existed = this.removeRemotePendingInteraction(alias, evt.sessionId, evt.interactionId);
          const alreadyWithdrawn = this.recentInteractionOutcomes.get(key) === "withdrawn";
          this.recordInteractionOutcome(evt.sessionId, evt.interactionId, "withdrawn");
          if (existed || !alreadyWithdrawn) {
            this.broadcast({ ...evt, host: alias });
          }
        } else if (evt.type === "local.reply") {
          // Enforce removed-group tombstone on inbound cross-host replies (review 484 #2)!
          const m = evt.message;
          if (
            this.workspaceStore.isGroupRemoved(evt.conversationId) ||
            this.workspaceStore.isGroupRemoved(m.channel)
          ) {
            void proxy
              .call("workspace.purgeRemovedChannels", { channels: [m.channel] })
              .catch(() => {});
            return;
          }
          // Mirror remote agent's local thread reply back into the hub's workspaceStore (review 479 #1)
          this.workspaceStore.appendLocalMessage(evt.conversationId, {
            id: m.id,
            channel: m.channel,
            threadId: m.threadId,
            parentId: m.parentId,
            text: m.text,
            createdAt: m.createdAt,
            by: m.by,
            labels: m.labels,
          });
          this.broadcast({
            type: "board.activity",
            channel: m.channel,
            threadId: m.threadId ?? m.id,
          });
        }
        this.broadcastSnapshot();
      },
    });

    this.remoteProxies.set(host.alias, proxy);
    if (autoConnect) {
      void proxy
        .connect()
        .then((snap) => {
          this.applyRemoteSnapshot(host.alias, snap);
          void this.reconcileRemoteHost(host.alias, proxy);
          void this.reconcileRoleAssignmentsAndHeldQueue().catch(() => {});
          this.broadcastSnapshot();
        })
        .catch(() => {});
    }

    return proxy;
  }

  /**
   * Reconciles cross-host state whenever a remote host connects or reconnects (review 484 #1 & #2):
   * 1. Pushes removed group tombstones so pending remote wakeups on removed groups are cancelled.
   * 2. Pulls remote local thread messages missed during an outage, deduplicated by message ID,
   *    strictly skipping any tombstoned/removed group.
   */
  async reconcileRemoteHost(alias: string, proxy?: RemoteHostProxy): Promise<void> {
    const p = proxy ?? this.remoteProxies.get(alias);
    if (!p || p.state.status !== "connected") return;
    const removedChannels = this.workspaceStore.getState().removedGroupChannels;
    if (removedChannels.length > 0) {
      await p.call("workspace.purgeRemovedChannels", { channels: removedChannels }).catch(() => {});
    }
    try {
      const remoteConvs = await p.call<
        Record<string, import("../shared/workspace.js").LocalConversationStore>
      >("workspace.getAllLocalConversations", {});
      let mergedAny = false;
      for (const [convId, store] of Object.entries(remoteConvs ?? {})) {
        if (this.workspaceStore.isGroupRemoved(convId)) continue;
        for (const m of store.messages ?? []) {
          if (this.workspaceStore.isGroupRemoved(m.channel)) continue;
          const existing = this.workspaceStore.getLocalMessages(convId).some((x) => x.id === m.id);
          if (!existing) {
            this.workspaceStore.appendLocalMessage(convId, {
              id: m.id,
              channel: m.channel,
              threadId: m.threadId,
              parentId: m.parentId,
              text: m.text,
              createdAt: m.createdAt,
              by: m.by,
              labels: m.labels,
              sessionId: m.sessionId,
            });
            mergedAny = true;
          }
        }
      }
      if (mergedAny) {
        this.broadcastSnapshot();
      }
    } catch {
      // Older remote daemon without workspace.getAllLocalConversations
    }

    // Reconcile any unresolved teleport moves & stranded outboxes on BOTH local and remote host
    await this.teleportCoordinator.reconcilePendingMoves(alias).catch(() => {});
    await this.teleportCoordinator.reconcileRemotePendingMoves(alias, p).catch(() => {});
    // Reconcile any `"uncertain"` remote role handoffs targeting this reconnected host (A50@13)
    await this.reconcileUncertainRemoteRoleAssignments(alias, p).catch(() => {});
  }

  private requireRemoteProxy(alias: string): RemoteHostProxy {
    const proxy = this.remoteProxies.get(alias);
    if (!proxy) {
      throw new Error(`SSH host "${alias}" is not registered. Run \`hq2 host add ${alias} <user@host>\`.`);
    }
    return proxy;
  }

  private async refreshRemoteSnapshot(alias: string): Promise<void> {
    const proxy = this.remoteProxies.get(alias);
    if (!proxy) return;
    try {
      const snap = await proxy.call<DaemonSnapshot>("snapshot");
      this.applyRemoteSnapshot(alias, snap);
      this.broadcastSnapshot();
    } catch {
      // ignore
    }
  }

  private getMergedSessions(): AgentSession[] {
    const byId = new Map<string, AgentSession>();
    const upsert = (candidate: AgentSession) => {
      const prev = byId.get(candidate.id);
      if (!prev) {
        byId.set(candidate.id, candidate);
        return;
      }
      const prevGen = prev.teleport?.generation ?? 0;
      const nextGen = candidate.teleport?.generation ?? 0;
      if (nextGen > prevGen) {
        byId.set(candidate.id, candidate);
        return;
      }
      if (nextGen === prevGen && prev.pendingTeleportMove && !candidate.pendingTeleportMove) {
        byId.set(candidate.id, candidate);
      }
    };

    for (const s of this.state.sessions) {
      if (s.kind !== "assistant") {
        upsert(this.enrichSessionWithPending(s));
      }
    }
    for (const [alias, snap] of this.remoteSnapshots.entries()) {
      for (const s of snap.sessions) {
        if (s.kind !== "assistant") {
          upsert({ ...s, host: alias });
        }
      }
    }
    return [...byId.values()];
  }

  private getMergedTeams(): Team[] {
    const byId = new Map<string, Team>();
    for (const t of this.state.teams) byId.set(t.id, t);
    for (const snap of this.remoteSnapshots.values()) {
      for (const t of snap.teams) {
        if (!byId.has(t.id)) byId.set(t.id, t);
      }
    }
    return [...byId.values()];
  }

  private getHostRuntimeStates(): HostRuntimeState[] {
    const localState: HostRuntimeState = {
      alias: this.hostAlias,
      target: "local",
      status: "connected",
      rttMs: 0,
      harnesses: this.cachedProbes,
      lastSeenAt: new Date().toISOString(),
    };
    const remotes = this.state.hosts.map((h) => {
      const proxy = this.remoteProxies.get(h.alias);
      return (
        proxy?.state ?? {
          alias: h.alias,
          target: h.target,
          status: "offline" as const,
          harnesses: [],
        }
      );
    });
    return [localState, ...remotes];
  }

  private findSession(
    idOrName: string,
  ): { session: AgentSession; remoteHost?: string } | null {
    // Include the assistant for lifecycle operations. Peers exclude it by design.
    const sessions = [...this.state.sessions];
    for (const [host, snap] of this.remoteSnapshots) {
      sessions.push(...snap.sessions.map(session => ({ ...session, host })));
    }
    const session = findSessionTarget(sessions, this.getMergedTeams(), idOrName);
    if (!session) return null;
    return { session, remoteHost: this.remoteSnapshots.has(session.host) ? session.host : undefined };
  }

  private syncClaudeControlModel(session: AgentSession): void {
    if (session.harness === "claude" && session.runtimeMode === "interactive" &&
        this.refreshSessionMetadataFromDisk(session)) {
      this.saveState();
      this.broadcast({ type: "session.updated", session });
    }
  }

  private refreshSessionMetadataFromDisk(session: AgentSession, paneModel?: string): boolean {
    let changed = false;
    if (this.registry.has(session.harness)) {
      const adapter = this.registry.get(session.harness);
      const meta = adapter.detectSessionMetadata?.(session);
      if (meta?.model) {
        const previousModel = session.model;
        if (
          meta.model !== session.settings.model &&
          (meta.modelExplicitlySelected || (previousModel && session.settings.model === previousModel))
        ) {
          session.settings.model = meta.model;
          changed = true;
        }
        if (meta.model !== previousModel) {
          session.model = meta.model;
          this.reconcileSessionQuotaAfterModelChange(session);
          changed = true;
        }
      }
      if (!meta?.model && paneModel && paneModel !== session.model) {
        session.model = paneModel;
        changed = true;
      }
      if (meta?.lastMessageAt) {
        const curMs = session.lastMessageAt ? Date.parse(session.lastMessageAt) : 0;
        const diskMs = Date.parse(meta.lastMessageAt);
        if (Number.isFinite(diskMs) && (!session.lastMessageAt || diskMs > curMs)) {
          session.lastMessageAt = meta.lastMessageAt;
          changed = true;
        }
      }
    }
    if (!session.model) {
      const streamTail = this.protocolManager.getStreamTail(session.id, 30);
      const inferred = inferModelFromPane(streamTail, session.harness);
      if (inferred) {
        session.model = inferred;
        changed = true;
      }
    }
    return changed;
  }

  private backfillAllSessionMetadata(): void {
    let changed = false;
    for (const s of this.state.sessions) {
      if (this.refreshSessionMetadataFromDisk(s)) {
        changed = true;
      }
    }
    if (changed) {
      this.saveState();
    }
  }

  private getMissingHarnessBinaryError(harnessId: HarnessId): string | null {
    const adapter = this.registry.get(harnessId);
    if (resolveHarnessBinary(adapter.binary)) return null;
    if (
      !(adapter.id in BUILTIN_HARNESS_INSTALL_HINTS) &&
      this.cachedProbes.some((p) => p.id === adapter.id && p.available)
    ) {
      return null;
    }
    return formatMissingHarnessError(adapter);
  }

  private markSessionMissingBinaryError(session: AgentSession, missingMsg: string): void {
    session.desiredState = "running";
    session.status = "error";
    session.statusDetail = missingMsg;
    session.activeBoardThreadId = undefined;
    session.activeBoardThreadIds = undefined;
    session.activeBoardChannel = undefined;
    session.activeAcceptedTurn = undefined;
    session.lastActivityAt = new Date().toISOString();
    this.protocolManager.seedError(session.id, missingMsg);
    this.saveState();
    this.broadcast({ type: "session.updated", session });
    this.broadcast({ type: "notice", level: "error", text: missingMsg });
    this.broadcastSnapshot();
    void this.refreshHarnesses({ reason: "missing-binary" }).catch(() => {});
  }

  private getAllHeldRoleMessages(): HeldRoleMessage[] {
    const queue = this.state.unassignedRoleQueue;
    if (!queue) return [];
    const out: HeldRoleMessage[] = [];
    for (const items of Object.values(queue)) {
      if (Array.isArray(items) && items.length > 0) {
        out.push(...items);
      }
    }
    return out;
  }

  private hasPendingRoleReconcileWork(): boolean {
    if (this.getAllHeldRoleMessages().length > 0) return true;
    return this.state.sessions.some(
      (s) =>
        (s.status === "crashed" ||
          s.status === "error" ||
          s.status === "stopped" ||
          s.status === "quota_limited") &&
        s.queuedWakeups.some((w) => w.addressedToRole),
    );
  }

  private buildUndeliveredRoleNotice(convId: string): string {
    let place = convId;
    let teamName: string | undefined;
    if (convId.startsWith("team:")) {
      const teamId = convId.slice("team:".length);
      const team = this.getMergedTeams().find((t) => t.id === teamId);
      if (team) {
        teamName = team.name;
        place = `#${team.name}`;
      }
    } else if (convId.startsWith("group:")) {
      const groupId = convId.slice("group:".length);
      const group = this.workspaceStore.getState().groups.find((g) => g.id === groupId);
      if (group) place = `#${group.name}`;
    }
    const details = this.resolvePointPersonForConversation(convId);
    if (details.allStopped) {
      const agentHint = details.designated?.name ?? "<name>";
      return teamName
        ? `No agent is running — message saved; start one with \`hq2 start ${agentHint}\` (or \`hq2 team start ${teamName}\`).`
        : `No agent is running — message saved; start one with \`hq2 start ${agentHint}\`.`;
    }
    return `Undelivered in ${place}: no available agent (all teammates are unavailable or crashed). Message saved and will deliver once an agent recovers.`;
  }

  private recordLinkedSkillHarnessDirs(): void {
    const home = this.homeDirOverride ?? homedir();
    for (const dirName of [".claude", ".codex", ".grok"]) {
      const rootDir = join(home, dirName);
      const skillLink = join(rootDir, "skills", "hq2");
      if (existsSync(rootDir) && existsSync(skillLink)) {
        this.linkedSkillHarnessDirs.add(dirName);
      }
    }
  }

  private maybeLazilyLinkSkillsForNewHarnessDirs(): void {
    if (!this.installGlobalHooks) return;
    const home = this.homeDirOverride ?? homedir();
    let needsLink = false;
    for (const dirName of [".claude", ".codex", ".grok"]) {
      const rootDir = join(home, dirName);
      const skillLink = join(rootDir, "skills", "hq2");
      if (existsSync(rootDir) && (!existsSync(skillLink) || !this.linkedSkillHarnessDirs.has(dirName))) {
        needsLink = true;
        break;
      }
    }
    if (!needsLink) return;
    try {
      const primaryDir = join(home, ".agents", "skills", "hq2");
      if (existsSync(primaryDir)) {
        ensureHarnessSkillLinks({ hq2Home: this.hq2Home, homeDir: this.homeDirOverride });
      } else {
        ensureHq2AgentSkills({ hq2Home: this.hq2Home, homeDir: this.homeDirOverride });
      }
      this.recordLinkedSkillHarnessDirs();
    } catch (err) {
      this.log(
        "warn",
        `Failed to lazily link hq2 agent skill: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private maybeAutoEnableUnconfiguredAssistant(probes: HarnessProbeResult[]): boolean {
    const assistantCfg = this.config.assistant;
    // NEVER override an explicit user disable setting (`enabled === false`) or an already-chosen harness!
    if (assistantCfg?.enabled === false || assistantCfg?.harness) {
      return false;
    }
    const available = probes.filter((p) => p.available);
    if (available.length === 0) return false;

    const preferredOrder: HarnessId[] = [
      ...(this.config.defaultHarness ? [this.config.defaultHarness] : []),
      "claude",
      "codex",
      "agy",
      "grok",
    ];
    let chosen: HarnessProbeResult | undefined;
    for (const id of preferredOrder) {
      chosen = available.find((p) => p.id === id);
      if (chosen) break;
    }
    chosen = chosen ?? available[0];
    if (!chosen) return false;

    const existingGlobal = readGlobalConfigStrict(this.hq2Home);
    if (existingGlobal.assistant?.enabled === false || existingGlobal.assistant?.harness) {
      return false;
    }
    const nextAssistant: AssistantConfig = {
      ...existingGlobal.assistant,
      enabled: true,
      harness: chosen.id,
    };
    const nextConfig: Hq2Config = {
      ...existingGlobal,
      assistant: nextAssistant,
    };
    saveGlobalHq2Config(nextConfig, this.hq2Home);
    this.config = loadHq2Config({ hq2Home: this.hq2Home });
    ensureAssistantGuides({
      hq2Home: this.hq2Home,
      sourceRepoPath: this.getResolvedAssistantSourceRepo(),
      bugReportRepo: this.getResolvedBugReportRepo(),
      boardFlags: this.boardRouter.getResolvedTarget().flagsString,
    });
    this.log("info", `Auto-enabled built-in hq2 Assistant using newly detected harness "${chosen.id}"`);
    return true;
  }

  async refreshHarnesses(options?: {
    probeLoginShell?: boolean;
    reason?: string;
    force?: boolean;
  }): Promise<HarnessProbeResult[]> {
    if (this.harnessRefreshInFlight) {
      return this.harnessRefreshInFlight;
    }
    const run = (async (): Promise<HarnessProbeResult[]> => {
      if (this.homeDirOverride) {
        process.env.PATH = buildUserPathEnv({
          basePath: process.env.PATH,
          homeDir: this.homeDirOverride,
          probeLoginShell: options?.probeLoginShell ?? false,
        });
      } else {
        ensureStandardUserPath(process.env, {
          probeLoginShell: options?.probeLoginShell ?? false,
        });
      }
      const prev = this.cachedProbes;
      const next = await this.registry.probeAll({ force: options?.force });
      this.cachedProbes = next;

      this.maybeLazilyLinkSkillsForNewHarnessDirs();
      const assistantChanged = this.maybeAutoEnableUnconfiguredAssistant(next);

      const probesChanged =
        prev.length !== next.length ||
        next.some((p, i) => {
          const old = prev[i];
          return (
            !old ||
            old.id !== p.id ||
            old.available !== p.available ||
            old.version !== p.version
          );
        });

      if (probesChanged || assistantChanged) {
        this.broadcastSnapshot();
      }
      return next;
    })();
    this.harnessRefreshInFlight = run;
    try {
      return await run;
    } finally {
      if (this.harnessRefreshInFlight === run) {
        this.harnessRefreshInFlight = null;
      }
    }
  }

  private async refreshProbes(): Promise<void> {
    await this.refreshHarnesses({ reason: "probe" });
  }

  private broadcast(event: DaemonEvent): void {
    // Clients replace the session on every update, including queue and metadata changes.
    if (
      event.type === "session.updated" &&
      (event.session.host === this.hostAlias || event.session.host === "local")
    ) {
      event = { ...event, session: this.enrichSessionWithPending(event.session) };
    }
    for (const peer of this.clientPeers) {
      peer.emitEvent(event);
    }
    this.pluginHost.broadcastEvent(event);
  }

  private broadcastSnapshot(): void {
    const snapshot = this.getSnapshot();
    const evt: DaemonEvent = { type: "snapshot", snapshot };
    for (const peer of this.clientPeers) {
      peer.emitEvent(evt);
    }
  }

  private loadStateFromDisk(): Hq2DaemonState {
    const paths = getHq2Paths(this.hq2Home);
    const parsed = readJsonFile<Hq2DaemonState>(paths.statePath);
    if (parsed && parsed.version === 1) {
      const migratedSessions = Array.isArray(parsed.sessions)
        ? parsed.sessions.map((s) => ({
            ...s,
            status: normalizeLegacyStatus(s.status),
            queuedWakeups: collapseWakeups(Array.isArray(s.queuedWakeups) ? s.queuedWakeups : []),
          }))
        : [];
      const loaded: Hq2DaemonState = {
        version: 1,
        sessions: migratedSessions,
        teams: Array.isArray(parsed.teams) ? parsed.teams : [],
        hosts: Array.isArray(parsed.hosts) ? parsed.hosts : this.config.hosts ?? [],
        boardCursor: parsed.boardCursor,
        boardLastMessageAt:
          typeof parsed.boardLastMessageAt === "string" ? parsed.boardLastMessageAt : undefined,
        boardSeenMessageIds: Array.isArray(parsed.boardSeenMessageIds)
          ? parsed.boardSeenMessageIds
          : undefined,
        protocolQueues:
          parsed.protocolQueues && typeof parsed.protocolQueues === "object"
            ? parsed.protocolQueues
            : undefined,
        harnessQuotas:
          parsed.harnessQuotas && typeof parsed.harnessQuotas === "object"
            ? parsed.harnessQuotas
            : undefined,
        deferredQuotaContext:
          parsed.deferredQuotaContext && typeof parsed.deferredQuotaContext === "object"
            ? parsed.deferredQuotaContext
            : undefined,
        pendingWorkCleanups: Array.isArray(parsed.pendingWorkCleanups)
          ? parsed.pendingWorkCleanups
          : undefined,
        teleportMoves:
          parsed.teleportMoves && typeof parsed.teleportMoves === "object"
            ? parsed.teleportMoves
            : undefined,
        teleportDeliveredIds:
          parsed.teleportDeliveredIds && typeof parsed.teleportDeliveredIds === "object"
            ? parsed.teleportDeliveredIds
            : undefined,
        interruptedTurns: Array.isArray(parsed.interruptedTurns)
          ? parsed.interruptedTurns.filter(
              (item): item is InterruptedTurnRecord =>
                Boolean(
                  item &&
                    typeof item === "object" &&
                    typeof item.id === "string" &&
                    typeof item.conversationId === "string" &&
                    typeof item.threadId === "string" &&
                    typeof item.sourceMessageId === "string" &&
                    typeof item.originalSessionId === "string",
                ),
            )
          : undefined,
        unassignedRoleQueue:
          parsed.unassignedRoleQueue && typeof parsed.unassignedRoleQueue === "object"
            ? parsed.unassignedRoleQueue
            : undefined,
        roleMessageAssignments:
          parsed.roleMessageAssignments && typeof parsed.roleMessageAssignments === "object"
            ? parsed.roleMessageAssignments
            : undefined,
        remoteWakeupReceipts:
          parsed.remoteWakeupReceipts && typeof parsed.remoteWakeupReceipts === "object"
            ? parsed.remoteWakeupReceipts
            : undefined,
        remoteWakeupReceiptWatermarkMs:
          typeof parsed.remoteWakeupReceiptWatermarkMs === "number" &&
          Number.isFinite(parsed.remoteWakeupReceiptWatermarkMs)
            ? parsed.remoteWakeupReceiptWatermarkMs
            : undefined,
        deferredChatterWakeups: Array.isArray(parsed.deferredChatterWakeups)
          ? parsed.deferredChatterWakeups.filter(
              (item): item is DeferredChatterWakeup =>
                Boolean(
                  item &&
                    typeof item === "object" &&
                    typeof item.channel === "string" &&
                    typeof item.sessionId === "string" &&
                    typeof item.messageId === "string" &&
                    item.event &&
                    typeof item.event === "object",
                ),
            )
          : undefined,
        chatterConsecutiveTrips:
          parsed.chatterConsecutiveTrips && typeof parsed.chatterConsecutiveTrips === "object"
            ? parsed.chatterConsecutiveTrips
            : undefined,
        chatterUncertainDeliveries: Array.isArray(parsed.chatterUncertainDeliveries)
          ? parsed.chatterUncertainDeliveries.filter(
              (item): item is ChatterUncertainDelivery =>
                Boolean(
                  item &&
                    typeof item === "object" &&
                    typeof item.channel === "string" &&
                    typeof item.threadId === "string" &&
                    typeof item.messageId === "string" &&
                    typeof item.sessionId === "string" &&
                    typeof item.at === "string",
                ),
            )
          : undefined,
      };
      // Promote any leftover `"submitting"` remote wakeup receipts from an abruptly terminated
      // remote daemon to `"uncertain"` on startup so a post-write crash never replays twice (A50@14).
      if (loaded.remoteWakeupReceipts) {
        const nowIso = new Date().toISOString();
        for (const receipt of Object.values(loaded.remoteWakeupReceipts)) {
          if (receipt && receipt.status === "submitting") {
            receipt.status = "uncertain";
            receipt.updatedAt = nowIso;
            this.dirtyStartupState = true;
          }
        }
      }
      if (this.reconcileLoadedWorkCleanups(loaded)) {
        this.dirtyStartupState = true;
      }
      return loaded;
    }
    return {
      version: 1,
      sessions: [],
      teams: [],
      hosts: this.config.hosts ?? [],
    };
  }

  private isLocalWorkHost(host?: string): boolean {
    return !host || host === "local" || host === this.hostAlias;
  }

  private workCleanupHostKey(host: string | undefined, workId: string): string {
    const normalizedHost = this.isLocalWorkHost(host) ? this.hostAlias : host!.trim();
    return `${normalizedHost}:${workId}`;
  }

  /**
   * Reconciles local `pendingWorkCleanups` and local `done` work sessions safely on startup load.
   * NEVER touches remote-host entries (`host` other than empty, `"local"`, or `this.hostAlias`).
   */
  private reconcileLoadedWorkCleanups(state: Hq2DaemonState): boolean {
    let changed = false;
    const sessionById = new Map<string, AgentSession>();
    const localSessionByWorkId = new Map<string, AgentSession>();
    for (const session of state.sessions) {
      sessionById.set(session.id, session);
      if (session.kind === "work" && session.work?.workId && this.isLocalWorkHost(session.host)) {
        localSessionByWorkId.set(session.work.workId, session);
      }
    }

    const reconciled: PendingWorkCleanupRequest[] = [];
    const seenWorkKeys = new Set<string>();
    const rawPending = Array.isArray(state.pendingWorkCleanups) ? state.pendingWorkCleanups : [];

    for (const req of rawPending) {
      if (!req || !req.workId) {
        changed = true;
        continue;
      }
      const key = this.workCleanupHostKey(req.host, req.workId);
      if (seenWorkKeys.has(key)) {
        changed = true;
        continue;
      }
      if (!this.isLocalWorkHost(req.host)) {
        seenWorkKeys.add(key);
        reconciled.push(req);
        continue;
      }
      const session = sessionById.get(req.workSessionId) ?? localSessionByWorkId.get(req.workId);
      if (session && !this.isLocalWorkHost(session.host)) {
        seenWorkKeys.add(this.workCleanupHostKey(session.host, req.workId));
        reconciled.push(req);
        continue;
      }
      const work = session?.kind === "work" ? session.work : undefined;
      const wtPath = req.worktreePath || work?.worktreePath;
      const pathExists =
        Boolean(wtPath && existsSync(wtPath)) && (!work?.worktreePath || existsSync(work.worktreePath));
      if (!session || !work || work.state !== "done" || !pathExists) {
        if (work && work.cleanupBlockedReason !== undefined) {
          work.cleanupBlockedReason = undefined;
        }
        changed = true;
        continue;
      }
      seenWorkKeys.add(key);
      reconciled.push(req);
    }

    for (const session of state.sessions) {
      if (session.kind !== "work" || !session.work) continue;
      if (!this.isLocalWorkHost(session.host)) continue;
      const work = session.work;
      const reason = work.cleanupBlockedReason?.trim();
      if (work.state !== "done" || !reason) continue;

      if (!work.worktreePath || !existsSync(work.worktreePath)) {
        work.cleanupBlockedReason = undefined;
        for (let i = reconciled.length - 1; i >= 0; i--) {
          const item = reconciled[i]!;
          if (
            this.isLocalWorkHost(item.host) &&
            (item.workId === work.workId || item.workSessionId === session.id)
          ) {
            reconciled.splice(i, 1);
            seenWorkKeys.delete(this.workCleanupHostKey(item.host, item.workId));
          }
        }
        changed = true;
        continue;
      }

      if (reason === "Kept by operator") {
        // Operator explicitly chose "Keep folder": remain passive without creating a cleanup card.
        continue;
      }

      const localKey = this.workCleanupHostKey(this.hostAlias, work.workId);
      if (!seenWorkKeys.has(localKey)) {
        const unmerged = /\bnot merged\b|\bunmerged\b|\bahead\b/i.test(reason);
        const dirty =
          /\buncommitted\b|\bdirty\b|\bmodified\b|\buntracked\b/i.test(reason) || !unmerged;
        reconciled.push({
          id: `work-cleanup-${work.workId}`,
          workId: work.workId,
          workSessionId: session.id,
          workTitle: work.title || session.title || session.name,
          ownerSessionId: work.ownerSessionId,
          ownerName: work.ownerName,
          teamId: session.teamId,
          host: this.hostAlias,
          worktreePath: work.worktreePath,
          branch: work.branch,
          baseRef: work.baseRef,
          dirty,
          unmerged,
          reason,
          requestedAt: work.doneAt ?? session.lastActivityAt ?? new Date().toISOString(),
        });
        seenWorkKeys.add(localKey);
        changed = true;
      }
    }

    state.pendingWorkCleanups = reconciled.length > 0 ? reconciled : undefined;
    return changed;
  }

  private isPidFileOwnedBySelf(): boolean {
    const paths = getHq2Paths(this.hq2Home);
    if (!existsSync(paths.pidPath)) return false;
    try {
      const ownerPid = Number.parseInt(readFileSync(paths.pidPath, "utf8").trim(), 10);
      return Number.isFinite(ownerPid) && ownerPid === process.pid;
    } catch {
      return false;
    }
  }

  private isStillPidOwner(): boolean {
    if (!this.ownsPidFile) return true;
    const paths = getHq2Paths(this.hq2Home);
    if (!existsSync(paths.pidPath)) return true;
    try {
      const ownerPid = Number.parseInt(readFileSync(paths.pidPath, "utf8").trim(), 10);
      if (Number.isFinite(ownerPid) && ownerPid > 0 && ownerPid !== process.pid) {
        if (!this.shuttingDown) {
          this.log("warn", `Superseded by newer hq2d (pid=${ownerPid}); shutting down.`);
          void this.shutdown({ stopSessions: false });
        }
        return false;
      }
    } catch {
      // ignore transient read errors
    }
    return true;
  }

  private saveState(): void {
    if (!this.isStillPidOwner()) return;
    const paths = getHq2Paths(this.hq2Home);
    writeJsonAtomic(paths.statePath, this.state);
  }
}

const QUEUE_CARRYOVER_FILE = "queue-carryover.json";
const QUEUE_CARRYOVER_IMPORTED_FILE = "queue-carryover.imported.json";

function normalizeLegacyStatus(raw: string): AgentSession["status"] {
  if (raw === "needs_permission") return "waiting_for_input";
  if (raw === "idle") return "completed";
  if (raw === "starting") return "working";
  if (
    raw === "working" ||
    raw === "waiting_for_input" ||
    raw === "completed" ||
    raw === "quota_limited" ||
    raw === "stopped" ||
    raw === "crashed" ||
    raw === "error"
  ) {
    return raw;
  }
  return "completed";
}

function buildTmuxSessionName(scope: string, agentName: string, id: string): string {
  const shortId = id.replace(/-/g, "").slice(0, 6);
  return `hq2-${sanitizeSlug(scope)}-${sanitizeSlug(agentName)}-${shortId}`;
}

function parseDraftFileContent(
  raw: string,
  fallbackTitle: string,
): { title: string; body: string } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let title = fallbackTitle;
  let bodyStartIdx = 0;
  if (lines[0]?.startsWith("# ")) {
    title = lines[0].slice(2).trim() || fallbackTitle;
    bodyStartIdx = 1;
    while (
      bodyStartIdx < lines.length &&
      (lines[bodyStartIdx]!.trim() === "" || /^<!--.*-->$/.test(lines[bodyStartIdx]!.trim()))
    ) {
      bodyStartIdx += 1;
    }
  }
  return {
    title,
    body: lines.slice(bodyStartIdx).join("\n").trim(),
  };
}

function buildQuotaStatusDetail(resetsAt?: string): string {
  if (!resetsAt) return "Quota limited";
  const countdown = formatQuotaCountdown(resetsAt);
  const clock = formatQuotaResetClock(resetsAt);
  return clock ? `Quota resets in ${countdown} (${clock})` : `Quota resets in ${countdown}`;
}

function extractBoardThreadIdFromText(text?: string): string | undefined {
  if (!text) return undefined;
  const match = /\b(msg_[A-Za-z0-9_-]+)\b/.exec(text);
  return match?.[1];
}

function summarizePromptForNotice(text?: string): string | undefined {
  if (!text) return undefined;
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return undefined;
  return single.length > 220 ? `${single.slice(0, 217)}...` : single;
}

/**
 * Whether a daemon writes the harnesses' global hook files (`~/.codex/hooks.json`, `~/.gemini/config/hooks.json`)
 * and the shared skill by default: not under tests, in preview or a non-default HQ2_HOME (both preview), when
 * HQ2_NO_GLOBAL_HOOKS=1, or when the hook command would name a temp checkout, which is deleted later and leaves
 * every hook of that harness failing.
 */
export function defaultInstallsGlobalHooks(opts: {
  previewMode: boolean;
  hq2Bin: string;
  env?: NodeJS.ProcessEnv;
  disposableRoots?: readonly string[];
}): boolean {
  const env = opts.env ?? process.env;
  return (
    !env.VITEST &&
    !opts.previewMode &&
    env.HQ2_NO_GLOBAL_HOOKS !== "1" &&
    !isTemporaryPath(opts.hq2Bin, opts.disposableRoots)
  );
}

/**
 * True for paths under the system temp directories or `extraRoots` (e.g. hq2's own `~/.hq2/worktrees`, which
 * `hq2 spawn done` removes): checkouts there are deleted, so nothing that outlives them may name them.
 */
export function isTemporaryPath(path: string, extraRoots: readonly string[] = []): boolean {
  // Both the path as named and where it leads: a temp symlink to an install, or an install link into a temp
  // checkout, each break once the temp directory goes.
  const forms = new Set([resolve(path)]);
  try {
    forms.add(realpathSync(path));
  } catch {
    // not on disk: judge the path as given
  }
  const roots = new Set<string>();
  for (const root of [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders", ...extraRoots]) {
    roots.add(resolve(root));
    try {
      roots.add(realpathSync(root));
    } catch {
      // ignore
    }
  }
  return [...forms].some((form) => [...roots].some((root) => form === root || form.startsWith(`${root}/`)));
}

/**
 * The installed `hq2` launcher (the first `hq2` on PATH, else `~/.local/bin/hq2`), skipping any that lives in a
 * temp directory. Unlike a checkout's `bin/hq2.mjs`, it keeps working when checkouts or releases come and go.
 */
export function findInstalledHq2Launcher(
  homeDir = homedir(),
  pathEnv = process.env.PATH ?? "",
  isTemporary: (path: string) => boolean = isTemporaryPath,
): string | undefined {
  const candidates = [
    ...pathEnv.split(":").filter((dir) => dir.trim() && isAbsolute(dir)).map((dir) => join(dir, "hq2")),
    join(homeDir, ".local", "bin", "hq2"),
  ];
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }
    if (!isTemporary(candidate)) return candidate;
  }
  return undefined;
}

function resolveDefaultHq2Bin(options?: {
  preferLauncher?: boolean;
  homeDir?: string;
  disposableRoots?: readonly string[];
}): string {
  if (options?.preferLauncher) {
    const launcher = findInstalledHq2Launcher(options.homeDir, undefined, (p) =>
      isTemporaryPath(p, options.disposableRoots),
    );
    if (launcher) return launcher;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "bin", "hq2.mjs"),
    resolve(here, "..", "bin", "hq2.mjs"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "hq2";
}
