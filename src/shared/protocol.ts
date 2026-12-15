import type { ArtifactSummary } from "./artifacts.js";
import type { WorkspaceState } from "./workspace.js";

export type HarnessId = "claude" | "agy" | "grok" | "codex" | (string & {});

export type SessionRuntimeStatus =
  | "working"
  | "waiting_for_input"
  | "quota_limited"
  | "completed"
  | "stopped"
  | "crashed"
  | "error";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORT_LEVELS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
export type EphemeralEffortSetting = EffortLevel | "inherit";
export const DEFAULT_MAX_HELPERS_PER_AGENT = 10;
export const MIN_MAX_HELPERS_PER_AGENT = 1;
export const MAX_MAX_HELPERS_PER_AGENT = 20;
export type PermissionMode = "inherit" | "auto" | "accept-edits" | "plan" | "bypass";
export type SandboxMode = "inherit" | "workspace" | "read-only" | "off";
export type TriStateToggle = "inherit" | "on" | "off";

export interface HarnessSettings {
  model?: string;
  effort?: EffortLevel;
  permissions?: PermissionMode;
  sandbox?: SandboxMode;
  subagents?: TriStateToggle;
  swarmsAndWorkflows?: TriStateToggle;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface WakeupMessageSnippet {
  id: string;
  author: string;
  createdAt: string;
  text: string;
}

export interface WakeupEvent {
  id: string;
  threadId: string;
  channel: string;
  reason: "mention" | "human_reply" | "plugin" | "manual";
  summary: string;
  author?: string;
  /** Message ID that triggered this wakeup (or latest coalesced message ID). */
  messageId?: string;
  /** Inline text of the triggering message(s), capped for prompt hygiene. */
  messages?: WakeupMessageSnippet[];
  /** Earliest arrival among the events coalesced into this entry. */
  /** True when the originating Board/local message was authored by a human (no agent profile). */
  isHuman?: boolean;
  receivedAt: string;
  /** How many events for this thread were coalesced into this entry (absent means 1). */
  count?: number;
  /** Distinct authors across the coalesced events. */
  authors?: string[];
  /** True when routed via default team/group point-person role (never explicit mention/DM/decision). */
  addressedToRole?: boolean;
  /** Owning conversation ID (`team:<id>` or `group:<id>`) when `addressedToRole` is true. */
  roleConversationId?: string;
  /** Isolated private assignment ID (e.g. Slack private thread/DM assignment). Never coalesced with Board turns. */
  assignmentId?: string;
  /** When true, never coalesce or batch this wakeup with Board or sibling assignment wakeups. */
  noBoardCoalesce?: boolean;
}

export interface ActiveAcceptedTurn {
  /**
   * `"direct"` for operator sends (`hq2 send` / composer) with no Board thread; absent or
   * `"thread"` for Board / local-thread dispatches.
   */
  kind?: "thread" | "direct";
  conversationId: string;
  channel: string;
  threadId: string;
  sourceMessageId: string;
  summary: string;
  /** Original turn summary prior to any steered messages being appended (Batch I R24). */
  baseSummary?: string;
  /** Messages accepted (or uncertain) as mid-run native steers into this turn (Batch I R24). */
  steeredMessages?: Array<{
    sourceMessageId: string;
    summary: string;
    /** ISO timestamp when this steer was attached (Batch I A106@2). */
    attachedAt?: string;
    /** Prior `replied` flag before this steer was attached, so a refused steer restores completion evidence. */
    priorReplied?: boolean;
  }>;
  startedAt: string;
  /** True once the session has posted a reply in `threadId` during this turn. */
  replied?: boolean;
  /** Set when this turn is itself a recovery handoff for an `InterruptedTurnRecord`. */
  recoveryRecordId?: string;
  /** True when this turn was auto-drained from a pre-restart queue (not a post-restart operator follow-up; A105@3 #1). */
  restoredFromBoot?: boolean;
}

export interface InterruptedTurnRecord {
  id: string;
  /** Mirrors `ActiveAcceptedTurn.kind`: `"direct"` turns have no thread (`threadId === ""`). */
  kind?: "thread" | "direct";
  conversationId: string;
  channel: string;
  threadId: string;
  sourceMessageId: string;
  /** Latest accepted input ID (initial or latest steer) on the interrupted turn (Batch I A106@4). */
  latestSourceMessageId?: string;
  originalSessionId: string;
  originalSessionName: string;
  summary: string;
  crashedAt: string;
  /** True when the original prompt dispatch ended with `uncertain` while the session crashed (lost-ack). */
  uncertainDispatch?: boolean;
  /** True when the recovery handoff dispatch itself returned `uncertain` (awaiting owner reply before resolving). */
  recoveryUncertain?: boolean;
  /** Number of tool calls recorded in transcript between turn start and crash (Fable #144). */
  toolCallCount?: number;
  /** Latest transcript activity timestamp recorded before the crash (Fable #144). */
  lastOutputAt?: string;
  /**
   * True when the turn was cut short because hq2d itself stopped (restart, `kill -9`, power loss)
   * rather than because the agent crashed (Batch H N1b).
   */
  daemonInterrupted?: boolean;
  /**
   * True when hq2 must never dispatch recovery automatically: the operator inspects and decides
   * (direct turns, or remote turns whose outcome is unknown).
   */
  manualInspectOnly?: boolean;
  /** SSH host alias when the interrupted turn ran on a remote host. */
  remoteHost?: string;
  claimedBySessionId?: string;
  claimedAt?: string;
  resolvedAt?: string;
}

export interface HeldRoleMessage {
  id: string;
  conversationId: string;
  channel: string;
  threadId: string;
  sourceMessageId: string;
  author: string;
  summary: string;
  text: string;
  createdAt: string;
  receivedAt: string;
  isHuman: boolean;
}

export const REMOTE_ROLE_HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface PendingRemoteRoleHandoff {
  handoffId: string;
  host: string;
  sessionId: string;
  event: WakeupEvent;
  customPromptText?: string;
  mirrorLocalRoot?: {
    conversationId: string;
    rootMessage: BoardMessage;
    messages?: BoardMessage[];
  };
  createdAtMs: number;
  expiresAtMs: number;
  /** Whether the remote peer advertised `role.reconcileRemoteWakeup` when the initial wakeup left the hub. */
  remoteReceiptCapableAtSend?: boolean;
}

export interface RoleMessageAssignment {
  sessionId: string;
  status: "reserved" | "submitting" | "dispatched" | "uncertain";
  updatedAt: string;
  /** Preserved while a remote `session.wakeup` handoff is `"submitting"` or `"uncertain"` so reconnect can reconcile it idempotently. */
  pendingRemoteHandoff?: PendingRemoteRoleHandoff;
}

export type RemoteWakeupReceiptStatus =
  | "submitting"
  | "accepted"
  | "pre_prompt_failed"
  | "uncertain";

export interface RemoteWakeupReceipt {
  sessionId: string;
  messageId: string;
  threadId: string;
  handoffId?: string;
  status: RemoteWakeupReceiptStatus;
  createdAtMs: number;
  expiresAtMs: number;
  updatedAt: string;
  acked?: boolean;
}

export interface ImportedSessionProvenance {
  originalSessionId: string;
  forked: boolean;
  importedAt: string;
}

export type SessionRuntimeMode = "protocol" | "interactive";

export type WorkStatus = "running" | "review" | "interrupted" | "done";

export interface WorkPassRecord {
  passSeq: number;
  requesterSessionId?: string;
  requesterName: string;
  requesterKind: "agent" | "human";
  issueThreadId?: string;
  boardMessageId?: string;
  acceptedAt: string;
  deliveredAt?: string;
  resultPostAttemptedAt?: string;
  resultPostedAt?: string;
  issueNoteAttemptedAt?: string;
  issueNotePostedAt?: string;
  /** Completed pass outcome & snapshot preserved for independent-leg retries even after a later pass starts. */
  resultStatus?: "completed" | "failed" | "interrupted" | "quota_limited";
  resultSummary?: string;
  resultHead?: string;
  resultDiffStat?: string;
  resultMessage?: string;
  issueNoteLine?: string;
}

export interface WorkMetadata {
  /** Short work identifier (also used for `~/.hq2/worktrees/<workId>` and `hq2 spawn send <id>`). */
  workId: string;
  /** Session ID of the persistent agent that spawned this ephemeral work (provenance: `started by`). */
  ownerSessionId: string;
  /** Display name of the persistent agent that spawned this work (provenance: `started by`). */
  ownerName: string;
  /** Board or local thread ID the spawner was working in (bound issue thread for result notes). */
  threadId?: string;
  /** Board channel (without leading `#`) of the bound issue thread, if any. */
  channel?: string;
  /** Companion Board channel (`<team.boardChannel>-helpers`) hosting this team helper's thread. */
  helperChannel?: string;
  /** Dedicated Board (or local fallback) thread ID for this helper inside `helperChannel`. */
  helperThreadId?: string;
  /** Concise single-line title derived from the brief. */
  title: string;
  /** Full brief passed to `hq2 spawn "<brief>"`. */
  brief: string;
  /** Managed worktree folder under `~/.hq2/worktrees/<workId>`. */
  worktreePath: string;
  /** Dedicated Git branch created for this work (`hq2-work/<workId>`). */
  branch: string;
  /** Base ref from which this worktree was branched (e.g. `main`). */
  baseRef: string;
  /** Ephemeral work lifecycle state. */
  state: WorkStatus;
  /** Effective subagent permission resolved from the team setting at spawn time. */
  subagentsAllowed: boolean;
  /** Monotonic pass counter incremented on spawn and each `hq2 spawn send` / thread pass. */
  passSeq: number;
  /** Active (most recent) pass record tracking requester, bound issue, and delivery timestamps. */
  activePass?: WorkPassRecord;
  /** Per-pass history keyed by `passSeq` so overlapping deliveries and restarts never cross or duplicate. */
  passes?: Record<number, WorkPassRecord>;
  /** Board message IDs already accepted for a pass on this helper (persisted dedupe across restarts). */
  acceptedBoardMessageIds?: string[];
  /** Board message IDs already refused while a pass was running (prevents duplicate refusal replies on re-poll). */
  refusedBoardMessageIds?: string[];
  /** Pass number whose completion/interruption notice was already delivered to the requester. */
  lastDeliveredPassSeq?: number;
  /** True once the current pass's result has been delivered to its requester. */
  resultDelivered?: boolean;
  /** Latest summary produced by the helper. */
  lastResultSummary?: string;
  /** Latest HEAD SHA observed in the worktree. */
  lastHead?: string;
  /** Latest `git diff --stat` observed in the worktree. */
  lastDiffStat?: string;
  /** Reason worktree removal was held on `done` (e.g. dirty or unmerged), if any. */
  cleanupBlockedReason?: string;
  /** ISO timestamp when closed via `hq2 spawn done`. */
  doneAt?: string;
}

export interface PendingWorkCleanupRequest {
  id: string;
  workId: string;
  workSessionId: string;
  workTitle: string;
  ownerSessionId: string;
  ownerName: string;
  teamId?: string;
  /** Originating host alias for this cleanup request (e.g. `"local"` or remote SSH host alias). */
  host?: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  dirty: boolean;
  unmerged: boolean;
  reason: string;
  requestedAt: string;
}

export type TeleportGitMode = "patch" | "wip-commit" | "branch" | "none";

export type TeleportResumeMode = "native" | "context-handoff";

export interface TeleportProvenance {
  fromHost: string;
  fromCwd: string;
  teleportedAt: string;
  generation: number;
  moveId: string;
  resumeMode: TeleportResumeMode;
}

export type TeleportMovePhase =
  | "preparing"
  | "exported"
  | "importing"
  | "committed"
  | "aborted";

export type TeleportOutboxEntry =
  | {
      /** Unique per-ingress ID (e.g. `msg-<uuid>`) so identical private sends remain distinct. */
      id: string;
      kind: "message";
      text: string;
      source?: UserMessageSource;
      createdAt: string;
    }
  | {
      /** Stable `board:<messageId>` when `wakeup.messageId` is set, else `wake:<wakeup.id>`. */
      id: string;
      kind: "wakeup";
      wakeup: WakeupEvent;
      createdAt: string;
    };

export interface TeleportMoveRecord {
  moveId: string;
  sessionId: string;
  sessionName: string;
  sourceHost: string;
  targetHost: string;
  fromGeneration: number;
  toGeneration: number;
  phase: TeleportMovePhase;
  targetCwd?: string;
  gitMode?: TeleportGitMode;
  startedAt: string;
  updatedAt: string;
  error?: string;
  /** Durable per-move outbox capturing all messages/wakeups arriving while this move is active or finalizing. */
  outbox?: TeleportOutboxEntry[];
  /** True when the target transcript on disk was staged by this in-flight import (safe to clean up or overwrite on retry). */
  stagedByTeleport?: boolean;
  /** Target transcript path staged during this in-flight import attempt. */
  stagedTranscriptPath?: string;
}

export interface TeleportSessionParams {
  /** Session id/name or team id/name to teleport. */
  target: string;
  /** Optional explicit disambiguation when target could match either a session or a team. */
  targetKind?: "session" | "team";
  /** Destination host alias (`"local"` or a configured SSH host alias). */
  toHost: "local" | string;
  /** Optional explicit destination directory override. */
  toCwd?: string;
  /** Working-tree sync mode (defaults to `"patch"` when dirty, `"branch"` when clean). */
  gitMode?: TeleportGitMode;
  /** If true, interrupt an active turn instead of waiting for it to finish. */
  interruptIfBusy?: boolean;
  /** If true, sync Claude project memory directory (`~/.claude/projects/<key>/memory/`). Defaults to `true`. */
  syncMemory?: boolean;
  /** Explicit opt-in to fall back to a structured context-handoff prompt when a harness has no portable disk state. */
  allowContextHandoffFallback?: boolean;
  /** Force overwrite of an unrelated existing harness transcript on target. */
  forceOverwrite?: boolean;
  /** Force detaching attached terminal clients before cutover (default: false, refuses if attached). */
  forceDetach?: boolean;
}

export interface TeleportMemberResult {
  sessionId: string;
  sessionName: string;
  harness: HarnessId;
  fromHost: string;
  toHost: string;
  fromCwd: string;
  toCwd: string;
  branch?: string;
  headSha?: string;
  gitMode: TeleportGitMode;
  resumeMode: TeleportResumeMode;
  generation: number;
  moveId: string;
  session: AgentSession;
}

export interface TeleportSessionResult {
  ok: boolean;
  kind: "session" | "team";
  targetName: string;
  toHost: string;
  moved: TeleportMemberResult[];
  failed?: Array<{ sessionId: string; sessionName: string; error: string }>;
}

export interface TeleportProbeParams {
  sessionId: string;
  harness: HarnessId;
  harnessSessionId?: string;
  sourceHome: string;
  sourceCwd: string;
  toCwd?: string;
  gitMode: TeleportGitMode;
  originUrl?: string;
  headSha?: string;
  allowKnownRoundTrip?: boolean;
  forceOverwrite?: boolean;
  pathMappings?: Record<string, string>;
}

export interface TeleportProbeResult {
  ok: boolean;
  targetHome: string;
  targetCwd: string;
  harnessAvailable: boolean;
  collides: boolean;
  existingTranscriptPath?: string;
  error?: string;
}

export interface TeleportReconcileParams {
  sessionId: string;
  moveId: string;
  expectedGeneration: number;
}

export interface TeleportReconcileResult {
  owned: boolean;
  generation?: number;
  moveId?: string;
  phase?: TeleportMovePhase;
  /** Outbox entries still held on the queried host (e.g. target-side aborted import outbox). */
  outbox?: TeleportOutboxEntry[];
}

export interface AgentSession {
  id: string;
  name: string;
  /** `"assistant"` marks the hq2 assistant; `"work"` marks an ephemeral agent spawned by a persistent agent. */
  kind?: "agent" | "assistant" | "work";
  /** Ephemeral work metadata (present strictly when `kind === "work"`). */
  work?: WorkMetadata;
  /** Optional cooperation-model role decoupled from callsign (e.g. `driver`, `breaker`, `reviewer`). */
  role?: string;
  title?: string;
  teamId?: string;
  boardProfile?: string;
  host: "local" | string;
  harness: HarnessId;
  settings: HarnessSettings;
  /** Detected active LLM model for this session (e.g. `claude-opus-5-5`, `Gemini 4 Neon`). */
  model?: string;
  repoRoot?: string;
  repoOriginUrl?: string;
  cwd: string;
  branch?: string;
  tmuxSession: string;
  harnessSessionId?: string;
  /** Active execution mode: structured stdio protocol (default) or interactive tmux TUI. */
  runtimeMode?: SessionRuntimeMode;
  /** True once at least one turn or import has persisted the harness session ID on disk. */
  harnessSessionPersisted?: boolean;
  /** When true, hq2 automatically approves protocol-mode permission prompts for this session (never questions). */
  autoApprovePermissions?: boolean;
  /** When true, this agent is explicitly authorized by the user to send push notifications via `hq2 notify`. */
  notificationsAllowed?: boolean;
  /** Number of messages queued in the daemon waiting for the current protocol turn to complete. */
  queuedMessagesCount?: number;
  importedFrom?: ImportedSessionProvenance;
  /** Latest successful teleport provenance and monotonic ownership generation. */
  teleport?: TeleportProvenance;
  /** Durable in-flight move fence preventing split-brain restarts until reconciled. */
  pendingTeleportMove?: {
    moveId: string;
    targetHost: string;
    nextGeneration: number;
    phase: TeleportMovePhase;
  };
  desiredState: "running" | "stopped";
  status: SessionRuntimeStatus;
  statusDetail?: string;
  /** Board thread ID this agent is actively working on (set on wakeup delivery, cleared when turn ends). */
  activeBoardThreadId?: string;
  /** All distinct Board/local thread IDs from the wakeup(s) that triggered the current turn (cleared when turn ends). */
  activeBoardThreadIds?: string[];
  /** Board channel (without leading `#`) this agent is actively working in. */
  activeBoardChannel?: string;
  /** Accepted turn metadata tracked until turn completion/reply so mid-turn crashes trigger safe recovery handoffs (R3). */
  activeAcceptedTurn?: ActiveAcceptedTurn;
  /** ISO timestamp when this session's harness quota is expected to reset (when `status === "quota_limited"`). */
  quotaLimitedUntil?: string;
  /** True when this session runs over a protocol driver that natively supports non-interrupting mid-run steering. */
  supportsSteer?: boolean;
  attachedClients: number;
  queuedWakeups: WakeupEvent[];
  restartCountWindow: number[];
  initialPrompt?: string;
  persistentRules?: string;
  createdAt: string;
  lastActivityAt: string;
  /** Timestamp of the most recent user/assistant message or input-wait event (used for sidebar recency sorting). */
  lastMessageAt?: string;
  /** Transient live pending interaction (populated in snapshots only, never persisted to state.json). */
  pendingInteraction?: PendingInteraction | null;
  /** All currently live pending interactions keyed by ID (populated in snapshots only, never persisted). */
  pendingInteractions?: PendingInteraction[];
}

export interface Team {
  id: string;
  name: string;
  templateName?: string;
  task?: string;
  /** One-off shared context/instructions injected into every teammate's persistent rules. */
  context?: string;
  /** Team-level subagents switch (defaults to template setting when created). */
  subagents?: TriStateToggle;
  /** Whether ephemeral agents spawned via `hq2 spawn` may use their harness's subagents (defaults to `subagents`). */
  ephemeralSubagents?: TriStateToggle;
  /** Default reasoning effort for ephemeral helpers spawned by members of this team (`"inherit"` or unset = owner's effort). */
  ephemeralEffort?: EphemeralEffortSetting;
  /** Optional per-harness default model for ephemeral helpers (unset/empty = owner's model). */
  ephemeralModels?: Partial<Record<HarnessId, string>>;
  /** Max open helpers for this team pool (1–20; unset falls back to `ephemeralMaxPerAgent`, then default 10). */
  ephemeralMaxPerTeam?: number;
  /** Legacy max open helpers field (1–20; retained for backward compatibility with saved configs). */
  ephemeralMaxPerAgent?: number;
  /** Team-level override for Antigravity (`agy`) auto-approval of built-in hq2 coordination MCP tools. */
  agyAutoApproveHq2Tools?: TriStateToggle;
  boardChannel: string;
  cwd?: string;
  repoRoot?: string;
  repoOriginUrl?: string;
  baseRef?: string;
  createdAt: string;
}

export interface Ide2RepoCandidate {
  host: string;
  path: string;
  name: string;
  branch?: string;
  dirtyCount: number;
}

export interface ResolveIde2TargetsParams {
  host?: string;
  cwd?: string;
  repoRoot?: string;
  sessionId?: string;
  teamId?: string;
}

export interface HostConfig {
  alias: string;
  target: string; // e.g. "alice@mini.tailnet" or "mini"
  sshOptions?: string[];
  /** Explicit isolated remote CLI command for preview mode (prevents preview from hitting live remote `~/.hq2`). */
  remotePreviewCommand?: string;
  /** Optional source-to-target path prefix mappings used by `hq2 teleport` (e.g. `{ "~/git": "/srv/git" }`). */
  pathMappings?: Record<string, string>;
  platform?: NodeJS.Platform;
  bootMethod?: "launchd" | "systemd" | "crontab" | "none";
  addedAt: string;
}

export interface HostRuntimeState {
  alias: string;
  target: string;
  status: "connected" | "connecting" | "offline" | "error";
  rttMs?: number;
  lastError?: string;
  harnesses: HarnessProbeResult[];
  lastSeenAt?: string;
}

export interface HarnessProbeResult {
  id: HarnessId;
  name: string;
  available: boolean;
  binary: string;
  version?: string;
  installHint?: string;
  source: "builtin" | "plugin";
  pluginId?: string;
}

export interface ExternalSessionCandidate {
  harness: HarnessId;
  host: string;
  sessionId: string;
  cwd: string;
  gitBranch?: string;
  title?: string;
  promptPreview?: string;
  updatedAt: string;
  isLiveElsewhere: boolean;
  isBackgroundRunner?: boolean;
  pid?: number;
  supportsFork: boolean;
}

export interface BoardConfig {
  scope?: string;
  name?: string;
  url?: string;
  pollIntervalMs?: number;
}

export type BoardAuthState =
  | "ready"
  | "missing_cli"
  | "unauthenticated"
  | "unconfigured"
  | "error";

export interface VercelTeamInfo {
  slug: string;
  name: string;
}

export interface BoardAuthStatus {
  state: BoardAuthState;
  vercelCliAvailable: boolean;
  vercelUser?: string;
  /** Exact signed-in Vercel account ID (`user.id` from `vercel api /v2/user`), matching Board `by.handle` (astra 946, fable 949). */
  vercelUserId?: string;
  scope?: string;
  boardName?: string;
  boardUrl?: string;
  availableTeams: VercelTeamInfo[];
  error?: string;
  checkedAt: string;
}

export interface ConfigureBoardParams {
  scope?: string;
  name?: string;
  url?: string;
  ensure?: boolean;
  saveTarget?: "global" | "repo";
  repoRoot?: string;
}

export type AssistantCodeEditPolicy = "ask" | "read-only";

export interface AssistantConfig {
  enabled?: boolean;
  harness?: HarnessId;
  model?: string;
  effort?: EffortLevel;
  codeEditPolicy?: AssistantCodeEditPolicy;
  sourceRepoPath?: string;
  /** Target GitHub repo (`owner/repo`) for Assistant bug reports (defaults to `expect2/hq2`). */
  bugReportRepo?: string;
}

export interface AssistantCodeEditGrant {
  scope: "once" | "session";
  grantedAt: string;
  reason?: string;
}

export interface AssistantCodeEditRequest {
  id: string;
  reason: string;
  requestedAt: string;
  sourceRepoPath: string;
}

export interface AssistantBugReportRequest {
  id: string;
  repo: string;
  title: string;
  body: string;
  filePath: string;
  labels: string[];
  requestedAt: string;
}

export interface AssistantStateSnapshot {
  config: AssistantConfig;
  /** High-level assistant lifecycle state: unconfigured (no harness yet), disabled (explicitly off), or ready. */
  state?: "unconfigured" | "disabled" | "ready";
  session?: AgentSession;
  sourceRepoPath?: string;
  bugReportRepo: string;
  codeEditGrant?: AssistantCodeEditGrant | null;
  pendingCodeEditRequest?: AssistantCodeEditRequest | null;
  pendingBugReportRequest?: AssistantBugReportRequest | null;
}

export type QuotaSeverity = "ok" | "warning" | "exhausted";

export interface QuotaConfig {
  /** Master toggle for quota detection, team notices, and post-reset auto-resume (default: true). */
  enabled?: boolean;
  /** Utilization percentage (0–100) at which proactive warning signals fire (default: 90). */
  warningThresholdPct?: number;
  /** Extra buffer seconds after reported `resetsAt` before auto-resuming (default: 30). */
  resetBufferSeconds?: number;
  /** Post a deduplicated notice in `#hq/<team>` (or active thread) so teammates can decide how to route work (default: true). */
  notifyTeamChannel?: boolean;
  /** Automatically ping affected sessions back after quota resets (default: true). */
  autoResumeOnReset?: boolean;
}

export interface QuotaSignal {
  severity: QuotaSeverity;
  harness: HarnessId;
  /** Optional model-family quota bucket (e.g. `fable`, `opus`, `sonnet`). Omitted for harness-wide/general limits. */
  bucket?: string;
  /** Exact or estimated ISO reset timestamp, when reported by the harness. */
  resetsAt?: string;
  resetConfidence?: "exact" | "fallback";
  /** Percentage of window quota consumed (0–100), for proactive warning signals. */
  utilizationPct?: number;
  /** Optional window label (e.g. `5h`, `7d`, `five_hour`, `seven_day_overage_included`, `individual`). */
  window?: string;
  /** Raw harness message/reason for diagnostics and team handoff notices. */
  message: string;
}

export interface HarnessQuotaState {
  host: string;
  harness: HarnessId;
  /** Optional model-family quota bucket (e.g. `fable`, `opus`, `sonnet`). Omitted for harness-wide/general limits. */
  bucket?: string;
  state: QuotaSeverity;
  utilizationPct?: number;
  window?: string;
  resetsAt?: string;
  resetConfidence?: "exact" | "fallback";
  detectedAt: string;
  sourceSessionId?: string;
  rawMessage?: string;
  /** Number of consecutive post-reset retries that still hit quota. */
  retryCount?: number;
  /** Keys (`teamId:sessionId:resetWindow` or `warn:teamId:sessionId:resetWindow`) already notified on Board. */
  notifiedKeys?: string[];
}

export interface DeferredQuotaContext {
  sessionId: string;
  harness: HarnessId;
  /** Optional model-family quota bucket that paused this session (e.g. `fable`). */
  bucket?: string;
  pausedAt: string;
  resetsAt?: string;
  /** Recovered prompt from the turn that was cut off by quota exhaustion. */
  interruptedPrompt?: string;
  /** Originating Board thread ID if the interrupted turn came from a Board wakeup or thread. */
  originThreadId?: string;
  /** Board channel where the team quota notice was posted (if any). */
  handoffChannel?: string;
  /** Board thread ID where the team discussed/decided how to handle the work during exhaustion. */
  handoffThreadId?: string;
  /** Distinct direct/single-target messages that arrived while quota-limited (for post-reset summary). */
  deferredNotes?: string[];
}

export type NotificationPriority = "low" | "normal" | "high" | "urgent";

export interface NtfyNotificationConfig {
  /** ntfy server base URL (defaults to `https://ntfy.sh`). */
  server?: string;
  /** Secret ntfy topic name (auto-generated by `hq2 notify setup` if omitted). */
  topic: string;
  /** Optional ntfy access token (`Authorization: Bearer <token>`). */
  token?: string;
}

export interface NotificationsConfig {
  /** Master switch for user notifications (defaults to `true` when configured). */
  enabled?: boolean;
  provider?: "ntfy";
  ntfy?: NtfyNotificationConfig;
  /** Also show a local macOS Notification Center banner alongside ntfy (defaults to `true` on macOS). */
  macosBanner?: boolean;
  rateLimit?: {
    /** Max notifications per agent per rolling hour (defaults to `5`). */
    maxPerHour?: number;
  };
}

export interface PendingNotificationAuthRequest {
  id: string;
  sessionId: string;
  agentLabel: string;
  agentName: string;
  title?: string;
  message: string;
  priority: NotificationPriority;
  requestedAt: string;
}

export interface AgentNotifyParams {
  senderSessionId?: string;
  message: string;
  title?: string;
  priority?: NotificationPriority;
  /** Internal timeout override for tests (ms). */
  authTimeoutMs?: number;
}

export interface AgentNotifyResult {
  sent: boolean;
  provider?: "ntfy";
  macosDelivered?: boolean;
  authorizedNow?: boolean;
  denied?: boolean;
  timedOut?: boolean;
  rateLimited?: boolean;
  error?: string;
}

export interface AgentNotifyRequestParams {
  senderSessionId?: string;
  reason?: string;
  /** Internal timeout override for tests (ms). */
  authTimeoutMs?: number;
}

export interface AgentNotifyRequestResult {
  authorized: boolean;
  alreadyAuthorized?: boolean;
  denied?: boolean;
  timedOut?: boolean;
  message: string;
}

export interface NotificationLogEntry {
  id: string;
  senderSessionId?: string;
  senderLabel: string;
  title: string;
  message: string;
  priority: NotificationPriority;
  provider: "ntfy";
  macosDelivered: boolean;
  sentAt: string;
}

export interface NotificationStatusSnapshot {
  configured: boolean;
  enabled: boolean;
  provider?: "ntfy";
  server?: string;
  topic?: string;
  hasToken: boolean;
  macosBanner: boolean;
  maxPerHour: number;
  authorizedSessions: Array<{
    id: string;
    name: string;
    label: string;
    team?: string;
  }>;
  pendingRequests: PendingNotificationAuthRequest[];
  recent: NotificationLogEntry[];
}

export interface AnalyticsConfig {
  /** Local-only privacy-strict analytics toggle (default: true; overridden by HQ2_ANALYTICS env var). */
  enabled?: boolean;
}

export type MentionSuggestionsScope = "all_and_peers" | "all_only";

export interface ProvideDaemonEnvParams {
  /** Allow-listed in-memory environment variables handed over the local user-only socket (never persisted). */
  env: Record<string, string>;
}

export interface ProvideDaemonEnvResult {
  accepted: boolean;
  mentionSuggestionsHasKey: boolean;
}

export interface MentionSuggestionsConfig {
  /** Opt-in Jev keyboard-only @mention recommendations (default: false; global config only). */
  enabled?: boolean;
  /** Minimum confidence threshold in [0, 1] (default: 0.90). */
  threshold?: number;
  /** Whether to suggest both @all and peer @mentions, or @all only (default: "all_and_peers"). */
  scope?: MentionSuggestionsScope;
}

export interface SuggestMentionParams {
  teamId: string;
  conversationId?: string;
  threadId?: string;
  draft: string;
}

export interface MentionSuggestionResult {
  kind: "all" | "peer";
  targetName: string;
  insertText: string;
  memberCount?: number;
  confidence: number;
  latencyMs: number;
  eligibleRosterKey: string;
}

export interface Hq2Config {
  board?: BoardConfig;
  defaultHarness?: HarnessId;
  assistant?: AssistantConfig;
  quota?: QuotaConfig;
  notifications?: NotificationsConfig;
  analytics?: AnalyticsConfig;
  mentionSuggestions?: MentionSuggestionsConfig;
  /** Auto-approve built-in hq2 coordination MCP tools for Antigravity (`agy`) sessions (default: true; global config only). */
  agyAutoApproveHq2Tools?: boolean;
  /** Paired external human actor IDs (e.g. `slack:user:U01234567`, `slack:U01234567`) recognized as "You" and authorized for Board wakeups (global config only). */
  pairedHumanActorIds?: string[];
  /** Paired external human handles (e.g. `alice`) recognized as human mentions/identity and authorized for Board wakeups (global config only). */
  pairedHumanHandles?: string[];
  /** Trusted external sync principals (e.g. hosted Board sync project IDs `prj_...`) allowed to vouch for external sync actors (global config only). */
  trustedSyncPrincipals?: string[];
  /** Board channels explicitly mirrored to Slack (e.g. `hq/core`); only these channels receive single-document artifact attachments (global config only). */
  slackSyncedChannels?: string[];
  /** Live off-switch for plugin single-action approvals (default: true; global config only). */
  pluginApprovalsEnabled?: boolean;
  /** Optional allowlist of team IDs permitted for plugin approvals (when set, empty array = none; global config only). */
  pluginApprovalTeamIds?: string[];
  callsigns?: string[];
  hosts?: HostConfig[];
  chatterLimit?: {
    maxWakeups: number;
    windowMs: number;
  };
}

export interface SetPairedHumansParams {
  actorIds?: string[];
  handles?: string[];
  trustedPrincipals?: string[];
  addActorIds?: string[];
  removeActorIds?: string[];
  addHandles?: string[];
  removeHandles?: string[];
  addPrincipals?: string[];
  removePrincipals?: string[];
}

export interface SetSlackSyncedChannelsParams {
  channels?: string[];
  addChannels?: string[];
  removeChannels?: string[];
}

export interface SetPluginApprovalsParams {
  enabled: boolean;
  /** Optional allowlist of team IDs (`null` clears the allowlist so all teams are permitted; `undefined` keeps current allowlist). */
  teamIds?: string[] | null;
}

export interface PluginApprovalConfig {
  enabled: boolean;
  teamIds?: string[];
}

export interface PluginApprovalResponse {
  status:
    | "answered"
    | "already_answered"
    | "withdrawn"
    | "off"
    | "scope_too_broad"
    | "not_allowed"
    | "not_found";
  reason?: string;
}

export interface SingleActionApprovalClassification {
  eligible: boolean;
  allowOnceOptionId?: string;
  denyOptionId?: string;
  scopeNote?: string;
}

export interface PendingInteractionSnapshotItem {
  sessionId: string;
  agentName: string;
  teamId?: string;
  teamName?: string;
  host: string;
  interaction: PendingInteraction;
  singleActionEligible: boolean;
  scopeNote?: string;
}

export interface UpdateHq2ConfigParams {
  defaultHarness?: HarnessId | null;
  assistant?: Partial<AssistantConfig> | null;
  analytics?: Partial<AnalyticsConfig> | null;
  mentionSuggestions?: Partial<MentionSuggestionsConfig> | null;
  agyAutoApproveHq2Tools?: boolean | null;
  quota?: Partial<QuotaConfig> | null;
  notifications?: {
    enabled?: boolean;
    macosBanner?: boolean;
    ntfy?: {
      server?: string | null;
      topic?: string | null;
      /** Write-only replacement token: undefined or "" leaves stored token intact; null clears it; non-empty updates it. */
      token?: string | null;
    };
    rateLimit?: {
      maxPerHour?: number;
    };
  } | null;
  board?: {
    pollIntervalMs?: number | null;
  } | null;
  chatterLimit?: {
    maxWakeups?: number;
    windowMs?: number;
  } | null;
  /** Custom agent callsign pool (null or empty array resets to the built-in 73-name pool). */
  callsigns?: string[] | null;
}

export interface RosterPresetMember {
  name?: string;
  role?: string;
  harness: HarnessId;
  host?: string;
  model?: string;
  effort?: EffortLevel;
  permissions?: PermissionMode;
  sandbox?: SandboxMode;
  subagents?: TriStateToggle;
  swarmsAndWorkflows?: TriStateToggle;
}

export interface RosterPreset {
  name: string;
  description?: string;
  template: string;
  members: RosterPresetMember[];
}

export interface BoardActor {
  id?: string;
  /** Canonical Board actor identifier (e.g. `@vercel/board@0.68.0` `by.actor` such as `slack:user:U0456` or `prj_.../slack:U0456`). */
  actor?: string;
  /** Authenticating Board principal (e.g. `by.principal` such as `slack:user:U0456` or hosted sync project ID `prj_...`). */
  principal?: string;
  /** External platform name when synced from an external bridge (e.g. `"slack"`, `"discord"`). */
  platform?: string;
  /** True when the message originates from an external synced person (`author.kind === "external"` or external platform). */
  external?: boolean;
  handle?: string;
  name?: string;
  profile?: string;
  email?: string;
}

const EXTERNAL_SYNC_ACTOR_PREFIX_RE = /^(?:slack|discord|github|linear|telegram):/i;
const EXTERNAL_SYNC_ACTOR_SEGMENT_RE = /(?:^|\/)(?:slack|discord|github|linear|telegram):/i;

/**
 * Returns true when `by` represents an external synced person (e.g. Slack/Discord/GitHub bridge user),
 * even when hosted sync sets a project-backed `by.profile` like `"slack:U0456"`.
 */
export function isExternalSyncActor(by?: BoardActor): boolean {
  if (!by) return false;
  if (by.external === true) return true;
  if (typeof by.platform === "string" && by.platform.trim().length > 0) return true;
  const actor = by.actor?.trim();
  if (actor && EXTERNAL_SYNC_ACTOR_SEGMENT_RE.test(actor)) return true;
  for (const candidate of [by.actor, by.id, by.handle, by.profile]) {
    const clean = candidate?.trim();
    if (clean && EXTERNAL_SYNC_ACTOR_PREFIX_RE.test(clean)) return true;
  }
  return false;
}

export interface MessageDeliveryStatus {
  deliveredSessionIds: string[];
  steeredSessionIds: string[];
  queuedSessionIds: string[];
  rejectedSessionIds?: string[];
  /** Sessions whose wakeup was suppressed (e.g. by the channel anti-loop chatter circuit breaker). */
  suppressedSessionIds?: string[];
  /** Machine-readable reason why wakeups in `suppressedSessionIds` were suppressed. */
  suppressedReason?: "chatter_limit";
  /** True when the message is held in unassignedRoleQueue because no eligible point person could receive it. */
  held?: boolean;
  /** Human-readable reason when a role message is held/undelivered (e.g. all teammates unavailable/crashed). */
  undeliveredReason?: string;
}

export interface SendInputResult {
  delivered: boolean;
  steered: boolean;
  queued: boolean;
  rejected?: boolean;
  error?: string;
}

/** What `assistant.send` returns: the assistant's session plus what happened to the message. */
export type AssistantSendResult = AgentSession & { send?: SendInputResult };

export interface BoardMessage {
  id: string;
  channel: string;
  threadId?: string;
  parentId?: string;
  text: string;
  createdAt: string;
  by?: BoardActor;
  labels?: Record<string, string>;
  /** True when the message is internal/non-exportable (e.g. quota notices, private mirrors) and must never sync to Slack. */
  noSync?: boolean;
  replyCount?: number;
  /** Optional actual delivery outcome attached by hq2d RPC responses for immediate TUI status feedback. */
  hq2Delivery?: MessageDeliveryStatus;
}

export interface BoardThreadSummary {
  id: string;
  channel: string;
  title: string;
  /** Full text of the root post (used in conversation streams so latest replies never replace root content). */
  rootText?: string;
  preview: string;
  authorLabel: string;
  /** Structured actor of the thread starter (root post), so `You` vs agent vs external person matches the open thread. */
  authorBy?: BoardActor;
  /** Author label of the latest reply (when `replyCount > 0`), for `name: text` previews. */
  latestAuthorLabel?: string;
  /** Structured actor of the latest reply (when available), so `You` vs agent vs colleague resolves accurately. */
  latestAuthorBy?: BoardActor;
  isHuman: boolean;
  labels: Record<string, string>;
  replyCount: number;
  updatedAt: string;
  createdAt: string;
  unread?: boolean;
}

export interface BoardThread {
  root: BoardMessage;
  replies: BoardMessage[];
  /** Total replies in the thread when truncated by `tail` / `after` or partial pagination. */
  totalReplies?: number;
  /** True when earlier or later replies were omitted due to `tail` / `after` or partial pagination. */
  truncated?: boolean;
  /**
   * True when the returned view came from a live authoritative read (HTTP, CLI, or local store).
   * False when served from a partial local cache fallback (never safe for advancing contiguous cursors).
   */
  authoritative?: boolean;
  /**
   * True when a paged read did NOT reach the end of the thread (e.g. a later page failed transiently
   * or hit the page ceiling); callers should preserve the verified prefix and resume from its tail.
   */
  hasMore?: boolean;
  /** True when the backend applied the caller's `after` cursor so returned replies are strictly newer. */
  afterApplied?: boolean;
}

export interface Hq2DaemonState {
  version: 1;
  sessions: AgentSession[];
  teams: Team[];
  hosts: HostConfig[];
  boardCursor?: string;
  boardLastMessageAt?: string;
  boardSeenMessageIds?: string[];
  /** Follow-up messages waiting behind a running turn, per session id (survives restarts). */
  protocolQueues?: Record<string, PersistedQueuedPrompt[]>;
  /** Shared per-(host, harness) quota states (survives daemon restarts so reset timers re-arm). */
  harnessQuotas?: Record<string, HarnessQuotaState>;
  /** Per-session interrupted/deferred context preserved while quota_limited. */
  deferredQuotaContext?: Record<string, DeferredQuotaContext>;
  /** Pending human decisions for dirty or unmerged ephemeral worktree cleanups. */
  pendingWorkCleanups?: PendingWorkCleanupRequest[];
  /** Role-addressed messages currently held because no eligible agent was available to receive them. */
  heldRoleMessages?: HeldRoleMessage[];
  /** Deduplicated per-channel chatter notices surfaced after >= 2 consecutive chatter trips while wakes are held. */
  chatterChannelNotices?: ChatterChannelNotice[];
  /** Durable teleport move records keyed by sessionId for crash-safe owner/generation reconciliation. */
  teleportMoves?: Record<string, TeleportMoveRecord>;
  /** Durable per-session delivered outbox & Board message IDs (capped to 500 per session) for cross-host dedupe. */
  teleportDeliveredIds?: Record<string, string[]>;
  /** Role-addressed messages waiting while all participants of a conversation are unavailable (persisted across restarts). */
  unassignedRoleQueue?: Record<string, HeldRoleMessage[]>;
  /** Single-assignee reservation/dispatch ledger keyed by `${conversationId}::${sourceMessageId}` (bounded to 500 entries). */
  roleMessageAssignments?: Record<string, RoleMessageAssignment>;
  /** Durable 4-state remote wakeup receipts keyed by `${sessionId}::${messageId}` (retained across the replay window). */
  remoteWakeupReceipts?: Record<string, RemoteWakeupReceipt>;
  /** Monotonic epoch-ms watermark of the newest evicted/expired remote wakeup receipt (blocks late replay). */
  remoteWakeupReceiptWatermarkMs?: number;
  /** Deduplicated peer wakeups held by the channel anti-loop chatter circuit breaker (pruned on delivery or session stop/removal). */
  deferredChatterWakeups?: DeferredChatterWakeup[];
  /** Consecutive chatter circuit-breaker trip count per normalized channel (reset on pass or authorized human message). */
  chatterConsecutiveTrips?: Record<string, number>;
  /** Unresolved uncertain deferred chatter deliveries awaiting human review (cleared when an authorized human posts in the channel). */
  chatterUncertainDeliveries?: ChatterUncertainDelivery[];
  /** Durable mid-turn crash records awaiting a single-owner recovery handoff without replaying side effects (R3). */
  interruptedTurns?: InterruptedTurnRecord[];
}

export interface DeferredChatterWakeup {
  /** Normalized channel (without leading `#`). */
  channel: string;
  /** Target session ID whose wakeup is held. */
  sessionId: string;
  /** Originating Board/local message ID (dedupe key: `${sessionId}::${messageId}`). */
  messageId: string;
  /** Originating thread ID. */
  threadId: string;
  /** Originating author profile/handle for structured logging. */
  author: string;
  /** Full wakeup event ready to dispatch once a chatter slot opens or an authorized human posts. */
  event: WakeupEvent;
  /** ISO timestamp when this wakeup was held. */
  heldAt: string;
  /** ISO timestamp persisted right BEFORE the native prompt write (two-phase crash-recovery marker). */
  submittingAt?: string;
}

export interface ChatterUncertainDelivery {
  /** Normalized channel (without leading `#`). */
  channel: string;
  /** Originating thread ID. */
  threadId: string;
  /** Originating message ID. */
  messageId: string;
  /** Target session ID whose delivery outcome was uncertain. */
  sessionId: string;
  /** Optional display name of the target session. */
  sessionName?: string;
  /** ISO timestamp when the uncertain outcome was recorded. */
  at: string;
}

export interface ChatterChannelNotice {
  /** Normalized channel (without leading `#`). */
  channel: string;
  /** Consecutive chatter trip count (>= 2 when surfaced for held wakes). */
  consecutiveTrips: number;
  /** Current number of held wakes waiting in this channel. */
  heldWakeCount: number;
  /** Most recent thread ID where a wake was held. */
  latestThreadId?: string;
  /** Count of unresolved uncertain deferred deliveries in this channel. */
  uncertainCount?: number;
  /** Most recent uncertain deferred delivery in this channel. */
  latestUncertain?: {
    threadId: string;
    messageId: string;
    sessionId: string;
    sessionName?: string;
    at: string;
  };
  /** ISO timestamp when this notice was last updated. */
  updatedAt: string;
}

export interface PersistedQueuedPrompt {
  text: string;
  source?: UserMessageSource;
  queuedAt?: string;
  /** Keep queued across daemon restarts even when `desiredState === "stopped"` (e.g. teleported receipts). */
  preserveAcrossRestart?: boolean;
  /** Durable identity for a queued operator direct turn, checkpointed into `activeAcceptedTurn` upon dispatch (Batch H N1b / A105@2). */
  directTurn?: {
    sourceMessageId: string;
    summary: string;
  };
}

export interface PendingUpgradeNotice {
  buildId: string;
  installedAt: string;
  reason: "working_agents" | "unverified_daemon";
  workingAgentsCount?: number;
  /** True when the deferred restart includes a changed service unit/plist configuration. */
  serviceConfigChanged?: boolean;
  /** PID of the running daemon that had not yet picked up the deferred change, if known. */
  deferredForPid?: number;
}

export interface DaemonSnapshot {
  daemonPid: number;
  /** Build fingerprint injected at bundle time so TUI detects stale background daemons (review 640). */
  daemonBuildId?: string;
  /** Deferred upgrade notice written when `install.sh` / `install-boot` skipped restarting a live daemon. */
  pendingUpgrade?: PendingUpgradeNotice | null;
  hostAlias: string;
  sessions: AgentSession[];
  teams: Team[];
  hosts: HostRuntimeState[];
  harnesses: HarnessProbeResult[];
  harnessQuotas?: Record<string, HarnessQuotaState>;
  /** Quota bucket keys (`<host>:<harness>[:<bucket>]`) currently running a post-reset recovery probe. */
  probingQuotaKeys?: string[];
  /** Effective quota configuration (for Settings UI). */
  quotaConfig?: QuotaConfig;
  /** Effective notifications summary (token omitted, `hasToken` indicator provided). */
  notificationsConfig?: {
    enabled?: boolean;
    provider?: "ntfy";
    macosBanner?: boolean;
    maxPerHour?: number;
    ntfyServer?: string;
    ntfyTopic?: string;
    hasToken?: boolean;
  };
  /** Effective Board polling interval in ms (default 2000). */
  boardPollIntervalMs?: number;
  /** Effective Board anti-loop chatter limit (default 8 wakeups per 300000ms). */
  chatterLimit?: {
    maxWakeups: number;
    windowMs: number;
  };
  /** Custom callsign pool when configured in config.json. */
  callsigns?: string[];
  defaultHarness?: HarnessId;
  /** Operator-configured `ide2` binary path from daemon launch settings (`--ide2-bin` or `HQ2_IDE2_BIN`), read-only. */
  ide2Bin?: string;
  assistant?: AssistantStateSnapshot;
  boardConfigured: boolean;
  boardStatus?: string;
  boardAuth?: BoardAuthStatus;
  pendingNotificationAuthRequests?: PendingNotificationAuthRequest[];
  /** Pending human decisions for dirty or unmerged ephemeral worktree cleanups. */
  pendingWorkCleanups?: PendingWorkCleanupRequest[];
  /** Role-addressed messages currently held because no eligible agent was available to receive them. */
  heldRoleMessages?: HeldRoleMessage[];
  /** Unresolved mid-turn crashes awaiting a single recovery owner to inspect work and continue (R3). */
  interruptedTurns?: InterruptedTurnRecord[];
  /** Deduplicated per-channel chatter notices surfaced after >= 2 consecutive chatter trips while wakes are held. */
  chatterChannelNotices?: ChatterChannelNotice[];
  pluginViews: PluginViewRegistration[];
  plugins: InstalledPluginStatus[];
  /** Additive redesign workspace state (groups, point person, layouts; bulk local messages fetched via RPC). */
  workspace?: WorkspaceState;
  /** Published artifact summaries across conversations. */
  artifacts?: ArtifactSummary[];
  /** True when running in isolated preview mode (global hooks/skills untouched). */
  previewMode?: boolean;
  /** Non-null warning if workspace.json was corrupt and backed up on load. */
  workspaceWarning?: string | null;
  /** Effective local analytics enabled state (after HQ2_ANALYTICS env override and config). */
  analyticsEnabled?: boolean;
  /** Where the daemon's effective analytics state came from ("env" | "config" | "default"). */
  analyticsSource?: "env" | "config" | "default";
  /** True when the daemon's analytics state is pinned by the HQ2_ANALYTICS environment variable. */
  analyticsEnvPinned?: boolean;
  /** Opt-in keyboard-only mention recommendations toggle (default: false). */
  mentionSuggestionsEnabled?: boolean;
  /** Minimum confidence threshold for mention recommendations (default: 0.90). */
  mentionSuggestionsThreshold?: number;
  /** Scope for mention recommendations (default: "all_and_peers"). */
  mentionSuggestionsScope?: MentionSuggestionsScope;
  /** True when TYPESAFE_API_KEY or JEV_API_KEY is detected in the daemon environment (never exposes the key). */
  mentionSuggestionsHasKey?: boolean;
  /** True when this daemon supports the in-memory `daemon.provideEnv` local socket handoff RPC. */
  supportsProvideEnv?: boolean;
  /** Global setting: auto-approve built-in hq2 coordination MCP tools for Antigravity (`agy`) sessions (default: true). */
  agyAutoApproveHq2Tools?: boolean;
  /** Paired external human actor IDs (e.g. `slack:user:U01234567`). */
  pairedHumanActorIds?: string[];
  /** Paired external human handles. */
  pairedHumanHandles?: string[];
  /** Trusted external sync principals (e.g. hosted Board sync project IDs). */
  trustedSyncPrincipals?: string[];
  /** Board channels explicitly configured as Slack-synced. */
  slackSyncedChannels?: string[];
  /** Live off-switch for plugin-driven single-action approvals (default: true). */
  pluginApprovalsEnabled?: boolean;
  /** Optional allowlist of team IDs permitted for plugin approvals. */
  pluginApprovalTeamIds?: string[];
  /** Operator-local privacy-safe summaries of active/attention private Slack assignments (never includes private text). */
  localSlackAssignments?: LocalSlackAssignmentSummary[];
}

export type SlackPrivateAssignmentStatus =
  | "active"
  | "muted"
  | "delivery_unavailable"
  | "uncertain_delivery";

export interface LocalSlackAssignmentSummary {
  assignmentId: string;
  kind: "channel" | "dm";
  workspaceTeamId: string;
  slackChannelId: string;
  slackChannelLabel?: string;
  rootThreadTs: string;
  targetSessionId: string;
  agentKey?: string;
  agentName: string;
  status: SlackPrivateAssignmentStatus;
  deepLink: string;
  updatedAt: string;
  lastError?: string;
}

export interface PluginViewRegistration {
  pluginId: string;
  viewId: string;
  title: string;
  shortcut?: string;
  clientBundlePath?: string;
}

export interface InstalledPluginStatus {
  id: string;
  name: string;
  version: string;
  description?: string;
  host: "daemon" | "client";
  enabled: boolean;
  linked: boolean;
  source: string;
  commitSha?: string;
  permissions: string[];
  state: "active" | "disabled" | "error";
  error?: string;
  contributes?: {
    harnesses: string[];
    views: string[];
    cli: string[];
    templates: number;
    systemTemplates?: number;
  };
}

export type HookEventKind =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreInvocation"
  | "PreToolUse"
  | "PermissionRequest"
  | "PermissionDenied"
  | "Notification"
  | "PostToolUse"
  | "Stop"
  | "SessionEnd";

export interface HookEventPayload {
  hq2SessionId: string;
  harness: HarnessId;
  event: HookEventKind;
  harnessSessionId?: string;
  notificationType?: string;
  toolName?: string;
  toolInputSummary?: string;
  toolInputPath?: string;
  toolCommand?: string;
  message?: string;
  timestamp?: string;
}

export interface HookEventResponse {
  ok: boolean;
  decision?: "allow" | "deny";
  reason?: string;
}

export interface CreateSessionParams {
  name?: string;
  kind?: "agent" | "assistant";
  role?: string;
  harness: HarnessId;
  host?: string;
  cwd: string;
  repoRoot?: string;
  repoOriginUrl?: string;
  baseRef?: string;
  prompt?: string;
  persistentRules?: string;
  settings?: HarnessSettings;
  teamId?: string;
  boardProfile?: string;
}

export interface CreateTeamSlotInput {
  name?: string;
  role?: string;
  harness: HarnessId;
  host?: string;
  settings?: HarnessSettings;
  importSession?: {
    sessionId: string;
    fork?: boolean;
    stopBackground?: boolean;
  };
}

export interface CreateTeamParams {
  name: string;
  templateName?: string;
  task?: string;
  /** Optional one-off shared context for all members of this team. */
  context?: string;
  /** Optional team ID or name to copy shared context from. */
  copyContextFromTeam?: string;
  /** Optional team-level subagents switch. */
  subagents?: TriStateToggle;
  /** Optional switch for whether ephemeral agents may use harness subagents (defaults to `subagents`). */
  ephemeralSubagents?: TriStateToggle;
  /** Optional default reasoning effort for ephemeral helpers. */
  ephemeralEffort?: EphemeralEffortSetting;
  /** Optional per-harness default model for ephemeral helpers. */
  ephemeralModels?: Partial<Record<HarnessId, string>>;
  /** Optional max open helpers for this team pool (1–20; default 10). */
  ephemeralMaxPerTeam?: number;
  /** Optional legacy max open helpers field (1–20; default 10). */
  ephemeralMaxPerAgent?: number;
  cwd: string;
  baseRef?: string;
  slots: CreateTeamSlotInput[];
}

export interface UpdateTeamContextParams {
  target: string;
  context?: string;
}

export interface UpdateTeamTemplateParams {
  target: string;
  /** Cooperation model template name, or null/empty/"none" to clear. */
  templateName?: string | null;
}

export interface UpdateTeamSettingsParams {
  target: string;
  subagents?: TriStateToggle;
  ephemeralSubagents?: TriStateToggle;
  ephemeralEffort?: EphemeralEffortSetting;
  /** Per-harness helper model overrides; pass `null`, `""`, or `"inherit"` for a key to clear it. */
  ephemeralModels?: Partial<Record<HarnessId, string | null>>;
  /** Max open helpers for this team pool (1–20); pass `null` to reset to default (10). */
  ephemeralMaxPerTeam?: number | null;
  /** Legacy max open helpers field (1–20); pass `null` to reset to default (10). */
  ephemeralMaxPerAgent?: number | null;
  /** Team-level override for Antigravity (`agy`) auto-approval of built-in hq2 coordination MCP tools. */
  agyAutoApproveHq2Tools?: TriStateToggle;
}

export interface SpawnWorkParams {
  callerSessionId?: string;
  brief: string;
  title?: string;
  /** Optional model override for this helper (defaults to team helper default, then owner's model). */
  model?: string;
  /** Optional reasoning effort override for this helper (defaults to team helper default, then owner's effort). */
  effort?: EffortLevel;
}

export interface SpawnWorkResult {
  workId: string;
  sessionId: string;
  title: string;
  branch: string;
  worktreePath: string;
  threadId?: string;
  teamId?: string;
  helperChannel?: string;
  helperThreadId?: string;
  activeRequesterName?: string;
  activePassSeq?: number;
  subagentsAllowed: boolean;
  harness?: HarnessId;
  model?: string;
  effort?: EffortLevel;
}

export interface WorkSendParams {
  callerSessionId?: string;
  /** True only for explicit human operator CLI or internal daemon calls when no agent session env is present. */
  operatorOverride?: boolean;
  workId: string;
  message: string;
}

export interface WorkSendResult {
  workId: string;
  sessionId: string;
  state: WorkStatus;
  queued: boolean;
  branch: string;
  worktreePath: string;
}

export interface WorkDoneParams {
  callerSessionId?: string;
  /** True only for explicit human operator CLI or internal daemon calls when no agent session env is present. */
  operatorOverride?: boolean;
  workId: string;
}

export interface WorkDoneResult {
  workId: string;
  sessionId: string;
  removedWorktree: boolean;
  worktreePath: string;
  branch: string;
  reason?: string;
  cleanupRequestId?: string;
}

export interface WorkStopParams {
  callerSessionId?: string;
  /** True only for explicit human operator CLI or internal daemon calls when no agent session env is present. */
  operatorOverride?: boolean;
  workId: string;
}

export interface WorkListParams {
  callerSessionId?: string;
  includeDone?: boolean;
}

export interface WorkListItem {
  workId: string;
  sessionId: string;
  title: string;
  state: WorkStatus;
  status: SessionRuntimeStatus;
  branch: string;
  worktreePath: string;
  threadId?: string;
  teamId?: string;
  helperChannel?: string;
  helperThreadId?: string;
  activeRequesterName?: string;
  activePassSeq?: number;
  ownerSessionId: string;
  ownerName: string;
  harness?: HarnessId;
  model?: string;
  effort?: EffortLevel;
  subagentsAllowed: boolean;
  createdAt: string;
  lastActivityAt: string;
  cleanupBlockedReason?: string;
}

export interface RespondWorkCleanupParams {
  requestId: string;
  action: "remove" | "keep";
  host?: string;
}

export interface ImportSessionParams {
  harness: HarnessId;
  host?: string;
  sessionId: string;
  cwd: string;
  name?: string;
  title?: string;
  fork?: boolean;
  stopBackground?: boolean;
  intoTeamId?: string;
  roleName?: string;
  settings?: HarnessSettings;
}

export interface TeamAddMemberParams {
  teamId: string;
  name?: string;
  role?: string;
  harness: HarnessId;
  host?: string;
  settings?: HarnessSettings;
  importSession?: {
    sessionId: string;
    cwd?: string;
    fork?: boolean;
    stopBackground?: boolean;
  };
}

export interface MoveSessionParams {
  target: string;
  /** Target team ID or name; null/undefined moves the agent to Standalone. */
  intoTeamId?: string | null;
  /** Whether to restart the harness via --resume so launch flags & rules update cleanly. */
  restart?: boolean;
}

export interface AgentSendParams {
  senderSessionId?: string;
  target: string;
  message: string;
  /** Explicit Board/local thread ID to reply in (overrides active wakeup thread resolution). */
  threadId?: string;
  /** @deprecated Legacy option retained for CLI backwards compatibility (ignored for agent-to-agent sends). */
  mirrorToBoard?: boolean;
}

export interface AgentSendResult {
  delivered: boolean;
  queued: boolean;
  recipientId: string;
  recipientLabel: string;
  recipientProfile?: string;
  boardThreadId?: string;
  boardMessageId?: string;
  chatterBlocked?: boolean;
}

export interface AgentBroadcastParams {
  senderSessionId?: string;
  teamId?: string;
  channel?: string;
  message: string;
}

export interface AgentBroadcastResult {
  channel: string;
  deliveredIds: string[];
  queuedIds: string[];
  boardThreadId?: string;
  chatterBlocked?: boolean;
}

export interface AgentDecisionParams {
  senderSessionId?: string;
  question: string;
  context?: string;
  teamName?: string;
}

export interface AgentDecisionResult {
  channel: string;
  threadId?: string;
  posted: boolean;
}

export type ToolCategory =
  | "read"
  | "edit"
  | "write"
  | "bash"
  | "search"
  | "agent"
  | "web"
  | "mcp"
  | "other";

export interface ToolDiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
}

export interface ToolDiffPreview {
  added: number;
  removed: number;
  lines: ToolDiffLine[];
}

export interface UserMessageSource {
  kind: "human" | "peer" | "board" | "system";
  label?: string;
  channel?: string;
}

export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface SessionPlanState {
  explanation?: string;
  steps: PlanStep[];
  updatedAt?: string;
}

export interface ContextUsage {
  usedTokens?: number;
  contextWindow?: number;
  percentUsed?: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
}

export type PermissionDecision = "allow" | "allow_session" | "allow_always" | "deny";

export interface InteractionOption {
  id: string;
  label: string;
  description?: string;
  decision?: PermissionDecision;
  /** Native harness option kind when preserved by the driver (e.g. ACP `allow_once`, `allow_always`, `reject_once`, `reject_always`). */
  nativeKind?: string;
}

export type PendingInteractionOption = InteractionOption;

export interface InteractionQuestion {
  id: string;
  header?: string;
  question: string;
  options?: Array<{ label: string; description?: string }>;
  isOther?: boolean;
}

export interface PendingInteraction {
  id: string;
  kind: "permission" | "question";
  toolName?: string;
  title: string;
  detail?: string;
  /** Optional structured proposed file edit carried by an Edit/Write permission prompt (Step 4). */
  proposedEdit?: {
    filePath: string;
    oldText?: string;
    newText: string;
    /** True when the tool input requested replacing all occurrences (`replace_all` / `replaceAll`). */
    replaceAll?: boolean;
    /** Per-edit items preserved for batched `MultiEdit` / `edits` tool inputs so per-edit scope is never lost. */
    edits?: Array<{ oldText?: string; newText: string; replaceAll?: boolean }>;
  };
  options: InteractionOption[];
  allowComment?: boolean;
  questions?: InteractionQuestion[];
  requestedAt: string;
}

export interface RespondInteractionResult {
  ok: boolean;
  /** The same request is still live after a refused response. */
  stillPending?: boolean;
}

export interface RespondInteractionParams {
  sessionId: string;
  interactionId?: string;
  optionId?: string;
  decision?: PermissionDecision;
  comment?: string;
  answers?: Record<string, string[]>;
}

export type ConversationItem =
  | {
      id: string;
      kind: "user";
      text: string;
      source?: UserMessageSource;
      timestamp?: string;
      queued?: boolean;
      /** Screen-only label beside the message ("sending…", "waits until fable is done"); the daemon never sets it. */
      note?: string;
    }
  | {
      id: string;
      kind: "thinking";
      text: string;
      active?: boolean;
      durationMs?: number;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "tool";
      callId?: string;
      name: string;
      category: ToolCategory;
      target?: string;
      status: "running" | "ok" | "error" | "waiting_permission";
      outputLines: string[];
      totalOutputLines: number;
      diff?: ToolDiffPreview;
      exitCode?: number;
      durationMs?: number;
      subagent?: {
        role?: string;
        description?: string;
        toolCount?: number;
      };
      timestamp?: string;
    }
  | {
      id: string;
      kind: "assistant";
      text: string;
      streaming?: boolean;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "permission";
      toolName: string;
      summary?: string;
      status: "pending" | "approved" | "denied" | "withdrawn";
      comment?: string;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "compaction";
      preTokens?: number;
      postTokens?: number;
      trigger?: string;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "turn_meta";
      durationMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      model?: string;
      timestamp?: string;
    }
  | {
      id: string;
      kind: "error" | "notice";
      text: string;
      timestamp?: string;
    };

export interface SessionTranscriptSnapshot {
  sessionId: string;
  items: ConversationItem[];
  activeAction?: string;
  turnStartedAt?: string;
  queuedMessages: string[];
  model?: string;
  pendingInteraction?: PendingInteraction | null;
  pendingInteractions?: PendingInteraction[];
  plan?: SessionPlanState | null;
  contextUsage?: ContextUsage | null;
  availableCommands?: SlashCommandInfo[];
  supportsInterrupt?: boolean;
  supportsSteer?: boolean;
  /**
   * The session's live driver runs persistent ACP (agy, grok, ACP plugin harnesses). Its approval
   * options are native (distinct scopes and ids, kept as labelled), and Interrupt also withdraws
   * requests that outlive a turn, so Interrupt stays available while only requests are pending.
   */
  persistentAcp?: boolean;
}

/** Built-in harnesses whose protocol mode runs persistent ACP (used until a transcript says so). */
export const PERSISTENT_ACP_HARNESSES: ReadonlySet<string> = new Set(["agy", "grok"]);

export interface SystemPromptSection {
  id: string;
  label: string;
  source: string;
  filePath?: string;
  content: string;
}

export interface RenderedSystemPromptPreview {
  sessionId: string;
  sessionName: string;
  harness: HarnessId;
  kind: "agent" | "assistant" | "work";
  teamName?: string;
  role?: string;
  /** Resolved git repository root for this session (when inside a git repo). */
  repoRoot?: string;
  templateSource: "builtin" | "user" | "repo" | "plugin";
  templatePath?: string;
  appliesNote: string;
  sections: SystemPromptSection[];
  fullText: string;
  routingSafeguardApplied?: boolean;
}

export interface RestartAgentsForPromptResult {
  restarted: string[];
  skipped?: Array<{ name: string; reason: string }>;
  failed: Array<{ name: string; error: string }>;
}

export type DaemonEvent =
  | { type: "snapshot"; snapshot: DaemonSnapshot }
  | { type: "session.updated"; session: AgentSession }
  | { type: "session.removed"; sessionId: string }
  | { type: "team.updated"; team: Team }
  | { type: "team.removed"; teamId: string }
  | { type: "host.updated"; host: HostRuntimeState }
  | { type: "board.activity"; channel: string; threadId: string }
  | {
      type: "board.message_posted";
      channel: string;
      threadId: string;
      message: BoardMessage;
      /** False when the message is non-exportable (`noSync` / internal quota notice) and must never be mirrored to external bridges. */
      exportable?: boolean;
    }
  | { type: "local.reply"; conversationId: string; message: BoardMessage }
  | {
      type: "interaction.requested";
      sessionId: string;
      agentName: string;
      teamId?: string;
      teamName?: string;
      host: string;
      interaction: PendingInteraction;
      singleActionEligible: boolean;
      scopeNote?: string;
    }
  | {
      type: "interaction.resolved";
      sessionId: string;
      interactionId: string;
      outcome: string;
      source?: string;
      host?: string;
    }
  | {
      type: "interaction.withdrawn";
      sessionId: string;
      interactionId: string;
      reason?: string;
      host?: string;
    }
  | {
      type: "plugin.approvals_toggled";
      enabled: boolean;
      teamIds?: string[];
    }
  | {
      type: "assignment.reply";
      pluginId: string;
      assignmentId: string;
      sessionId: string;
      text: string;
      deliveryId: string;
      createdAt: string;
    }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string };
