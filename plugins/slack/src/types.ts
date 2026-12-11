/**
 * Structural types for the first-party `plugins/slack` daemon plugin.
 * Kept self-contained inside `plugins/slack/` so the plugin bundles cleanly
 * with zero relative imports outside its directory and zero `node_modules`.
 */

export interface SlackInteractionOption {
  id: string;
  label: string;
  description?: string;
  decision?: "allow" | "allow_session" | "allow_always" | "deny";
  nativeKind?: string;
}

export interface SlackProposedEditItem {
  oldText?: string;
  newText: string;
  replaceAll?: boolean;
}

export interface SlackProposedEdit {
  filePath?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  edits?: SlackProposedEditItem[];
}

export interface SlackPendingInteraction {
  id: string;
  kind: "permission" | "question";
  toolName?: string;
  title: string;
  detail?: string;
  proposedEdit?: SlackProposedEdit;
  options: SlackInteractionOption[];
  allowComment?: boolean;
  requestedAt: string;
}

export interface SlackPendingInteractionItem {
  sessionId: string;
  agentName: string;
  teamId?: string;
  teamName?: string;
  host: string;
  interaction: SlackPendingInteraction;
  singleActionEligible: boolean;
  scopeNote?: string;
}

export interface SlackPluginApprovalConfig {
  enabled: boolean;
  teamIds?: string[];
}

export interface SlackPluginApprovalResponse {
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

export interface SlackAgentTokens {
  botToken?: string;
  appToken?: string;
  clientSecret?: string;
}

export interface SlackTokens {
  botToken?: string;
  appToken?: string;
  configAccessToken?: string;
  configRefreshToken?: string;
  configTokenExpiresAt?: number;
  agentTokens?: Record<string, SlackAgentTokens>;
}

export type SlackBridgeTransport = "local_socket" | "cloud_sync";

export type SlackTeamIdentityMode = "hub_only" | "per_agent";

export interface SlackChannelMapping {
  slackChannel: string;
  boardChannel: string;
  transport?: SlackBridgeTransport;
}

export interface SlackTeamLink {
  teamId: string;
  teamName: string;
  boardChannel: string;
  slackChannelId: string;
  slackChannelName?: string;
  linkedAt: string;
  lastHistoryTs?: string;
  /** Durable migration cutover boundary (messages with ts <= cutoverAfterTs are ignored). Distinct from lastHistoryTs! */
  cutoverAfterTs?: string;
  transport?: SlackBridgeTransport;
  /** Identity provisioning mode: default `"hub_only"` (1 OAuth total) or opt-in `"per_agent"` Identity Apps. */
  identityMode?: SlackTeamIdentityMode;
  /** True when migrating an existing deployed cloud-sync mapping until the operator confirms cloud sync is disabled. */
  pausedAwaitingCloudDisable?: boolean;
  readiness?: "ready" | "partial";
  pendingAgentNames?: string[];
  lastCoverageGap?: string;
}

export type SlackAgentIdentityStatus =
  | "pending_oauth"
  | "installed_needs_invite"
  | "active"
  | "app_limit_reached"
  | "admin_approval_required"
  | "deleting";

export interface SlackAgentIdentity {
  agentKey: string;
  sessionId?: string;
  teamId: string;
  teamName: string;
  agentName: string;
  boardProfile?: string;
  appId?: string;
  clientId?: string;
  botUserId?: string;
  botId?: string;
  status: SlackAgentIdentityStatus;
  joinedChannelIds?: string[];
  dmEnabled?: boolean;
  dmEnabledAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export type SlackPrivateAssignmentStatus =
  | "active"
  | "muted"
  | "delivery_unavailable"
  | "uncertain_delivery";

export interface SlackPrivateAssignmentDeliveryReceipt {
  deliveryId: string;
  status: "submitting" | "delivered" | "uncertain_delivery" | "delivery_unavailable";
  slackTs?: string;
  textHash: string;
  lastError?: string;
  updatedAt: string;
}

export interface SlackPrivateAssignment {
  assignmentId: string;
  kind: "channel" | "dm";
  targetSessionId: string;
  agentKey?: string;
  agentName: string;
  workspaceTeamId: string;
  slackChannelId: string;
  slackChannelLabel?: string;
  rootThreadTs: string;
  status: SlackPrivateAssignmentStatus;
  activeHumanUserIds: string[];
  createdAt: string;
  updatedAt: string;
  lastSlackTs?: string;
  lastTurnId?: string;
  lastDeliveryReceipt?: SlackPrivateAssignmentDeliveryReceipt;
  /** Operator-local copy retained on uncertain/unavailable delivery (never leaked to Board/other channels). */
  lastUndeliveredVerdict?: {
    deliveryId: string;
    text: string;
    createdAt: string;
    reason?: string;
  };
}

export interface SlackPendingOutboundVerdict {
  deliveryId: string;
  assignmentId: string;
  workspaceTeamId: string;
  slackChannelId: string;
  rootThreadTs: string;
  agentKey?: string;
  botUserId?: string;
  botId?: string;
  text: string;
  textHash: string;
  status: "submitting" | "delivered" | "uncertain_delivery" | "delivery_unavailable";
  slackTs?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SlackLocalAssignmentSummary {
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

export interface SlackThreadBinding {
  slackChannelId: string;
  rootThreadTs: string;
  hq2ThreadId: string;
  teamId: string;
  boardChannel: string;
  lastSeenReplyTs?: string;
  /** Durable outbound replay floor (ISO timestamp) preventing reconnect replay from dumping pre-materialization or truncated historical replies. */
  replayFloorCreatedAt?: string;
  /** Tie-breaker Board message ID at `replayFloorCreatedAt`. */
  replayFloorMessageId?: string;
  /** When true (e.g. `maxRepliesPerThread: 0`), `replayFloorMessageId` itself is also excluded from replay. */
  replayFloorExclusive?: boolean;
  /** Durable contiguous delivery watermark (ISO timestamp) surviving `outboundDeliveries` FIFO expiry. */
  deliveredThroughCreatedAt?: string;
  /** Tie-breaker Board message ID at `deliveredThroughCreatedAt` (inclusive). */
  deliveredThroughMessageId?: string;
  /** Bounded deduplicated IDs of replies delivered out-of-order ahead of an earlier gap/retryable failure; pruned as contiguous watermark advances. */
  deliveredAfterWatermarkIds?: string[];
  /** Durable retry floor set when a live reply on an already-bound thread fails with a definite retryable 429. */
  pendingRetryFloorCreatedAt?: string;
  pendingRetryFloorMessageId?: string;
  updatedAt: string;
}

export interface SlackPendingThreadMaterialization {
  createdAt: string;
  messageId: string;
  teamId: string;
  boardChannel: string;
  updatedAt: string;
}

export type SlackInboundDeliveryStatus =
  | "queued"
  | "awaiting_parent"
  | "submitting"
  | "delivered"
  | "uncertain";

export interface SlackInboundDelivery {
  slackChannelId: string;
  ts: string;
  threadTs?: string;
  eventId?: string;
  userId?: string;
  teamId?: string;
  text?: string;
  boardChannel?: string;
  teamIdRef?: string;
  kind?: "linked_channel" | "private_assignment" | "dm_assignment";
  assignmentId?: string;
  targetSessionId?: string;
  idempotencyKey?: string;
  status: SlackInboundDeliveryStatus;
  hq2MessageId?: string;
  hq2ThreadId?: string;
  createdAt?: string;
  updatedAt: string;
}

export interface SlackOutboundDelivery {
  hq2MessageId: string;
  slackChannelId: string;
  rootThreadTs: string;
  agentKey?: string;
  status: "skipped_no_sync" | "submitting" | "delivered" | "delivery_unavailable" | "uncertain";
  slackTs?: string;
  updatedAt: string;
}

export interface SlackPairingChallenge {
  code: string;
  expiresAt: number;
  candidate?: {
    userId: string;
    teamId: string;
    userName?: string;
  };
}

export interface ApprovalCardSummary {
  agentName: string;
  teamName?: string;
  host: string;
  toolName?: string;
  kind: "permission" | "question";
  title: string;
  detail?: string;
  proposedEdit?: SlackProposedEdit;
  proposedEditPath?: string;
  singleActionEligible: boolean;
  scopeNote?: string;
  requestedAt?: string;
}

export interface ActiveApprovalCard {
  key: string;
  channel: string;
  ts: string;
  sessionId: string;
  interactionId: string;
  host: string;
  teamId?: string;
  summary: ApprovalCardSummary;
  /** True only when the rendered Slack card actually offered Allow once / Deny buttons. */
  actionable?: boolean;
  paused?: boolean;
  /** Terminal status waiting to be persisted to Slack after a transient `chat.update` failure. */
  pendingTerminalStatus?: string;
  createdAt: string;
}

export interface SlackPluginConfig {
  slackUserId?: string;
  workspaceTeamId?: string;
  hubAppId?: string;
  hubBotUserId?: string;
  hubBotId?: string;
  dmChannelId?: string;
  /** Slack user ID that `dmChannelId` was opened for, preventing stale cache writes across re-pairing. */
  dmChannelUserId?: string;
  connector?: string;
  boardName?: string;
  boardScope?: string;
  channelMappings: SlackChannelMapping[];
  digestEnabled: boolean;
  digestTime?: string; // "HH:MM" (24-hour local time)
  lastDigestDate?: string; // "YYYY-MM-DD"
  activeCards: Record<string, ActiveApprovalCard>;
  /** Bounded `${channel}:${ts} -> statusLine` map so duplicate/stale button taps settle cleanly without dispatching approvals. */
  recentSettledCards?: Record<string, string>;
  /** Team <-> Slack channel bridge links keyed by `teamId`. */
  teamLinks?: Record<string, SlackTeamLink>;
  /** Per-agent Slack Identity Apps keyed by `agentKey` (`${teamId}:${agentName}`). */
  agentIdentities?: Record<string, SlackAgentIdentity>;
  /** Bidirectional Slack root thread <-> hq2 thread bindings keyed by `${slackChannelId}:${rootThreadTs}`. */
  threadBindings?: Record<string, SlackThreadBinding>;
  /** Durable earliest triggering reply floor for unbound pre-link threads whose root materialization hit a retryable failure (e.g. HTTP 429). */
  pendingThreadMaterializations?: Record<string, SlackPendingThreadMaterialization>;
  /** Bounded dedupe map of processed Slack event keys (`${channel}:${ts}` and `event:${eventId}`) -> ISO timestamp. */
  processedSlackEvents?: Record<string, string>;
  /** Write-ahead inbound delivery ledger keyed by `${slackChannelId}:${ts}` preventing duplicate Board roots on lost responses. */
  inboundDeliveries?: Record<string, SlackInboundDelivery>;
  /** Write-ahead outbound delivery ledger keyed by `hq2MessageId`. */
  outboundDeliveries?: Record<string, SlackOutboundDelivery>;
  /** Durable unlinked private channel / 1:1 DM assignments keyed by `assignmentId` (`priv_<hash>`). */
  privateAssignments?: Record<string, SlackPrivateAssignment>;
  /** Write-ahead outbound verdict reconciliation ledger keyed by `deliveryId`. */
  pendingOutboundVerdicts?: Record<string, SlackPendingOutboundVerdict>;
  /** Short-lived operator pairing challenge. */
  pairingChallenge?: SlackPairingChallenge;
}

export interface SlackBoardActor {
  id?: string;
  actor?: string;
  principal?: string;
  platform?: string;
  external?: boolean;
  handle?: string;
  name?: string;
  profile?: string;
  email?: string;
}

export interface SlackBoardMessage {
  id: string;
  channel: string;
  threadId?: string;
  parentId?: string;
  text: string;
  createdAt: string;
  by?: SlackBoardActor;
  labels?: Record<string, string>;
  noSync?: boolean;
  replyCount?: number;
}

export interface SlackBoardThread {
  root: SlackBoardMessage;
  replies: SlackBoardMessage[];
  totalReplies?: number;
  truncated?: boolean;
  authoritative?: boolean;
  hasMore?: boolean;
  afterApplied?: boolean;
}

export interface SlackBoardThreadSummary {
  id: string;
  channel: string;
  title: string;
  rootText?: string;
  preview: string;
  authorLabel: string;
  authorBy?: SlackBoardActor;
  latestAuthorLabel?: string;
  latestAuthorBy?: SlackBoardActor;
  isHuman: boolean;
  labels: Record<string, string>;
  replyCount: number;
  updatedAt: string;
  createdAt: string;
  unread?: boolean;
}

export interface SlackBackfillThreadPreview {
  threadId: string;
  snippet: string;
  author: string;
  replyCount: number;
  alreadyBound: boolean;
  updatedAt?: string;
  createdAt?: string;
  skippedReason?: "already_bound" | "non_exportable" | "not_found" | "channel_mismatch";
}

export interface SlackBackfillResult {
  teamId: string;
  teamName: string;
  boardChannel: string;
  slackChannelId: string;
  slackChannelName?: string;
  dryRun: boolean;
  threads: SlackBackfillThreadPreview[];
  backfilledThreads: number;
  skippedAlreadyBound: number;
  skippedNonExportable: number;
  postedMessages: number;
  errors: Array<{ threadId: string; error: string }>;
}

export interface SlackAgentSessionInfo {
  id: string;
  name: string;
  kind?: "agent" | "assistant" | "work";
  teamId?: string;
  boardProfile?: string;
  host?: string;
  harness?: string;
  status?: string;
}

export interface SlackTeamInfo {
  id: string;
  name: string;
  boardChannel: string;
}

export type SlackDaemonEvent =
  | {
      type: "interaction.requested";
      sessionId: string;
      agentName: string;
      teamId?: string;
      teamName?: string;
      host: string;
      interaction: SlackPendingInteraction;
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
      type: "board.message_posted";
      channel: string;
      threadId: string;
      message: SlackBoardMessage;
      exportable?: boolean;
    }
  | {
      type: "local.reply";
      conversationId: string;
      message: SlackBoardMessage;
    }
  | {
      type: "session.updated";
      session?: SlackAgentSessionInfo;
    }
  | {
      type: "session.removed";
      sessionId?: string;
    }
  | {
      type: "team.updated";
      team?: SlackTeamInfo;
    }
  | {
      type: "team.removed";
      teamId?: string;
    }
  | {
      type: "assignment.reply";
      pluginId?: string;
      assignmentId: string;
      sessionId: string;
      text: string;
      deliveryId?: string;
      createdAt?: string;
    }
  | {
      type: "snapshot" | "host.updated" | "board.activity" | "notice";
    };

export interface SlackPluginStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SlackPluginHostContext {
  readonly pluginId: string;
  onSessionEvent(handler: (event: SlackDaemonEvent) => void | Promise<void>): () => void;
  respondApprovalOnce(params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }): Promise<SlackPluginApprovalResponse>;
  getPluginApprovalConfig(): Promise<SlackPluginApprovalConfig>;
  listPendingInteractions(): Promise<SlackPendingInteractionItem[]>;
  listSessions?(): Promise<SlackAgentSessionInfo[]>;
  listTeams?(): Promise<SlackTeamInfo[]>;
  wakeSession?(
    sessionId: string,
    message: string,
    options?: {
      threadId?: string;
      channel?: string;
      assignmentId?: string;
      sourceMessageId?: string;
      isHuman?: boolean;
    },
  ): Promise<void>;
  publishLocalAssignments?(assignments: SlackLocalAssignmentSummary[]): Promise<void>;
  boardListThreads?(
    channel?: string,
    options?: { fresh?: boolean; limit?: number },
  ): Promise<SlackBoardThreadSummary[]>;
  boardReadThread?(
    threadId: string,
    options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean },
  ): Promise<SlackBoardThread | null>;
  boardPost?(params: {
    channel: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }): Promise<SlackBoardMessage | null>;
  boardReply?(params: {
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }): Promise<SlackBoardMessage | null>;
  registerRpc?(method: string, handler: (params: unknown) => Promise<unknown> | unknown): void;
  handleCli(
    subcommand: string,
    handler: (
      args: string[],
    ) => Promise<{ exitCode?: number; stdout?: string; stderr?: string } | string | void> | string | void,
  ): void;
  storage: SlackPluginStorage;
  log(message: string): void;
}
