import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineServerPlugin } from "@expect2/hq2-plugin/server";
import {
  ACTION_APPROVAL_ALLOW_ONCE,
  ACTION_APPROVAL_DENY,
  buildApprovalCard,
  buildNeedsYouDigestCard,
  buildPausedApprovalCard,
  buildSettledApprovalCard,
  extractApprovalCardSummary,
  type SlackCardPayload,
} from "./cards.js";
import {
  MAX_INBOUND_DELIVERIES,
  MAX_OUTBOUND_DELIVERIES,
  MAX_PENDING_OUTBOUND_VERDICTS,
  MAX_PRIVATE_ASSIGNMENTS,
  MAX_PROCESSED_SLACK_EVENTS,
  MAX_THREAD_BINDINGS,
  SlackChannelBridge,
  trimBoundedRecord,
  trimInboundDeliveries,
} from "./bridge.js";
import { buildSlackAppManifest, buildSlackManifestInstallUrl } from "./manifest.js";
import {
  createSlackSecretStore,
  redactSecretsInText,
  redactSlackToken,
  validateAppToken,
  validateBotToken,
  type SlackSecretStore,
} from "./secrets.js";
import {
  SlackApiClient,
  SlackSocketModeClient,
  type SlackEventsApiPayload,
  type SlackInteractivePayload,
  type WebSocketFactory,
} from "./socket-mode.js";
import {
  validateChannelMapping,
  writeVercelBoardSyncScaffold,
} from "./sync-scaffold.js";
import type {
  ActiveApprovalCard,
  SlackAgentIdentity,
  SlackAgentIdentityStatus,
  SlackBridgeTransport,
  SlackDaemonEvent,
  SlackInboundDelivery,
  SlackLocalAssignmentSummary,
  SlackOutboundDelivery,
  SlackPairingChallenge,
  SlackPendingInteractionItem,
  SlackPendingOutboundVerdict,
  SlackPendingThreadMaterialization,
  SlackPluginApprovalConfig,
  SlackPluginConfig,
  SlackPluginHostContext,
  SlackPrivateAssignment,
  SlackPrivateAssignmentStatus,
  SlackTeamIdentityMode,
  SlackTeamLink,
  SlackThreadBinding,
  SlackTokens,
} from "./types.js";

const CONFIG_STORAGE_KEY = "slack:config:v1";
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{6,}$/;
const DIGEST_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_RECENT_SETTLED_CARDS = 100;

export interface SlackCliResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

export interface SlackPluginRuntimeDeps {
  secretStore?: SlackSecretStore;
  api?: SlackApiClient;
  webSocketFactory?: WebSocketFactory;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  digestCheckIntervalMs?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  socketAckBudgetMs?: number;
  readStdin?: () => Promise<string>;
}

export interface SlackPluginRuntime {
  /**
   * Starts the bridge. By default it also waits for startup catch-up; pass
   * `awaitStartupRecovery: false` (as the hq2 plugin entry does) to run catch-up after
   * activation returns.
   */
  activate(options?: { awaitStartupRecovery?: boolean }): Promise<void>;
  dispose(): Promise<void>;
  handleEvent(event: SlackDaemonEvent): Promise<void>;
  handleInteractive(payload: SlackInteractivePayload): Promise<void>;
  handleEventsApi(payload: SlackEventsApiPayload): Promise<void>;
  handleAgentDmEventsApi(
    agentKey: string,
    payload: SlackEventsApiPayload,
  ): Promise<{ action: "wake" | "mute" | "ignore"; reason: string; assignmentId?: string }>;
  deliverPrivateAssignmentVerdict(params: {
    assignmentId: string;
    sessionId?: string;
    text: string;
    deliveryId?: string;
  }): Promise<{
    status: "delivered" | "uncertain_delivery" | "delivery_unavailable";
    deliveryId: string;
    assignmentId: string;
    slackTs?: string;
    reconciled?: boolean;
    error?: string;
  }>;
  listLocalAssignmentSummaries(): SlackLocalAssignmentSummary[];
  catchUpLinkedChannels(): Promise<void>;
  replayOutboundBoundThreads(): Promise<void>;
  reconcilePendingInteractions(): Promise<void>;
  checkAndSendDailyDigest(): Promise<boolean>;
  handleCli(args: string[]): Promise<SlackCliResult>;
  getConfig(): SlackPluginConfig;
  isSocketConnected(): boolean;
  isAgentDmSocketConnected(agentKey: string): boolean;
  readonly bridge: SlackChannelBridge;
}

function defaultConfig(): SlackPluginConfig {
  return {
    channelMappings: [],
    digestEnabled: false,
    activeCards: {},
    recentSettledCards: {},
    teamLinks: {},
    agentIdentities: {},
    threadBindings: {},
    pendingThreadMaterializations: {},
    processedSlackEvents: {},
    inboundDeliveries: {},
    outboundDeliveries: {},
    privateAssignments: {},
    pendingOutboundVerdicts: {},
  };
}

function normalizeConfig(raw: unknown): SlackPluginConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultConfig();
  }
  const obj = raw as Record<string, unknown>;
  const mappings: SlackPluginConfig["channelMappings"] = [];
  if (Array.isArray(obj.channelMappings)) {
    for (const item of obj.channelMappings) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { slackChannel?: unknown }).slackChannel === "string" &&
        typeof (item as { boardChannel?: unknown }).boardChannel === "string"
      ) {
        const rawTransport = (item as { transport?: unknown }).transport;
        mappings.push({
          slackChannel: (item as { slackChannel: string }).slackChannel,
          boardChannel: (item as { boardChannel: string }).boardChannel,
          ...(rawTransport === "local_socket" || rawTransport === "cloud_sync"
            ? { transport: rawTransport }
            : {}),
        });
      }
    }
  }
  const activeCards: Record<string, ActiveApprovalCard> = {};
  if (obj.activeCards && typeof obj.activeCards === "object" && !Array.isArray(obj.activeCards)) {
    for (const [key, val] of Object.entries(obj.activeCards as Record<string, unknown>)) {
      if (val && typeof val === "object") {
        const c = val as ActiveApprovalCard;
        if (typeof c.channel === "string" && typeof c.ts === "string" && typeof c.sessionId === "string" && typeof c.interactionId === "string") {
          activeCards[key] = c;
        }
      }
    }
  }
  const recentSettledCards: Record<string, string> = {};
  if (
    obj.recentSettledCards &&
    typeof obj.recentSettledCards === "object" &&
    !Array.isArray(obj.recentSettledCards)
  ) {
    const entries = Object.entries(obj.recentSettledCards as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
      .slice(-MAX_RECENT_SETTLED_CARDS);
    for (const [k, v] of entries) {
      recentSettledCards[k] = v as string;
    }
  }
  const slackUserId =
    typeof obj.slackUserId === "string" && obj.slackUserId.trim()
      ? obj.slackUserId.trim()
      : undefined;
  const rawDmChannelId =
    typeof obj.dmChannelId === "string" && obj.dmChannelId.trim()
      ? obj.dmChannelId.trim()
      : undefined;
  const rawDmChannelUserId =
    typeof obj.dmChannelUserId === "string" && obj.dmChannelUserId.trim()
      ? obj.dmChannelUserId.trim()
      : undefined;
  const dmMatchesUser =
    Boolean(rawDmChannelId) &&
    (rawDmChannelUserId ? Boolean(slackUserId) && rawDmChannelUserId === slackUserId : true);

  const teamLinks: Record<string, SlackTeamLink> = {};
  if (obj.teamLinks && typeof obj.teamLinks === "object" && !Array.isArray(obj.teamLinks)) {
    for (const [k, v] of Object.entries(obj.teamLinks as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.teamId === "string" &&
        typeof item.teamName === "string" &&
        typeof item.boardChannel === "string" &&
        typeof item.slackChannelId === "string"
      ) {
        teamLinks[k] = {
          teamId: item.teamId,
          teamName: item.teamName,
          boardChannel: item.boardChannel,
          slackChannelId: item.slackChannelId,
          slackChannelName: typeof item.slackChannelName === "string" ? item.slackChannelName : undefined,
          linkedAt: typeof item.linkedAt === "string" ? item.linkedAt : new Date().toISOString(),
          lastHistoryTs: typeof item.lastHistoryTs === "string" ? item.lastHistoryTs : undefined,
          cutoverAfterTs: typeof item.cutoverAfterTs === "string" ? item.cutoverAfterTs : undefined,
          transport:
            item.transport === "cloud_sync" || item.transport === "local_socket"
              ? item.transport
              : "local_socket",
          ...(item.identityMode === "hub_only" || item.identityMode === "per_agent"
            ? { identityMode: item.identityMode }
            : {}),
          pausedAwaitingCloudDisable: item.pausedAwaitingCloudDisable === true,
          readiness: item.readiness === "ready" || item.readiness === "partial" ? item.readiness : undefined,
          pendingAgentNames: Array.isArray(item.pendingAgentNames)
            ? item.pendingAgentNames.filter((n): n is string => typeof n === "string")
            : undefined,
          lastCoverageGap: typeof item.lastCoverageGap === "string" ? item.lastCoverageGap : undefined,
        };
      }
    }
  }

  const validIdentityStatuses = new Set<SlackAgentIdentityStatus>([
    "pending_oauth",
    "installed_needs_invite",
    "active",
    "app_limit_reached",
    "admin_approval_required",
    "deleting",
  ]);
  const agentIdentities: Record<string, SlackAgentIdentity> = {};
  if (obj.agentIdentities && typeof obj.agentIdentities === "object" && !Array.isArray(obj.agentIdentities)) {
    for (const [k, v] of Object.entries(obj.agentIdentities as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.agentKey === "string" &&
        typeof item.teamId === "string" &&
        typeof item.teamName === "string" &&
        typeof item.agentName === "string"
      ) {
        const status: SlackAgentIdentityStatus =
          typeof item.status === "string" && validIdentityStatuses.has(item.status as SlackAgentIdentityStatus)
            ? (item.status as SlackAgentIdentityStatus)
            : "pending_oauth";
        agentIdentities[k] = {
          agentKey: item.agentKey,
          sessionId: typeof item.sessionId === "string" ? item.sessionId : undefined,
          teamId: item.teamId,
          teamName: item.teamName,
          agentName: item.agentName,
          boardProfile: typeof item.boardProfile === "string" ? item.boardProfile : undefined,
          appId: typeof item.appId === "string" ? item.appId : undefined,
          clientId: typeof item.clientId === "string" ? item.clientId : undefined,
          botUserId: typeof item.botUserId === "string" ? item.botUserId : undefined,
          botId: typeof item.botId === "string" ? item.botId : undefined,
          status,
          joinedChannelIds: Array.isArray(item.joinedChannelIds)
            ? item.joinedChannelIds.filter((c): c is string => typeof c === "string")
            : [],
          ...(item.dmEnabled === true ? { dmEnabled: true } : {}),
          ...(typeof item.dmEnabledAt === "string" ? { dmEnabledAt: item.dmEnabledAt } : {}),
          lastError: typeof item.lastError === "string" ? item.lastError : undefined,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }

  // Upgrade-path inference: if a saved legacy teamLink has no explicit `identityMode`
  // yet already has active/installed per-agent identities, infer `"per_agent"` so newly added
  // teammates continue queueing for Identity App OAuth; otherwise keep Hub-only default.
  for (const link of Object.values(teamLinks)) {
    if (!link.identityMode) {
      const hasLegacyIdentity = Object.values(agentIdentities).some(
        (id) =>
          id.teamId === link.teamId &&
          id.status !== "deleting" &&
          (id.status === "active" || id.status === "installed_needs_invite" || Boolean(id.appId)),
      );
      if (hasLegacyIdentity) {
        link.identityMode = "per_agent";
      }
    }
  }

  const rawThreadBindings: Record<string, SlackThreadBinding> = {};
  if (obj.threadBindings && typeof obj.threadBindings === "object" && !Array.isArray(obj.threadBindings)) {
    for (const [k, v] of Object.entries(obj.threadBindings as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.slackChannelId === "string" &&
        typeof item.rootThreadTs === "string" &&
        typeof item.hq2ThreadId === "string" &&
        typeof item.teamId === "string" &&
        typeof item.boardChannel === "string"
      ) {
        rawThreadBindings[k] = {
          slackChannelId: item.slackChannelId,
          rootThreadTs: item.rootThreadTs,
          hq2ThreadId: item.hq2ThreadId,
          teamId: item.teamId,
          boardChannel: item.boardChannel,
          lastSeenReplyTs: typeof item.lastSeenReplyTs === "string" ? item.lastSeenReplyTs : undefined,
          ...(typeof item.replayFloorCreatedAt === "string"
            ? { replayFloorCreatedAt: item.replayFloorCreatedAt }
            : {}),
          ...(typeof item.replayFloorMessageId === "string"
            ? { replayFloorMessageId: item.replayFloorMessageId }
            : {}),
          ...(item.replayFloorExclusive === true ? { replayFloorExclusive: true } : {}),
          ...(typeof item.deliveredThroughCreatedAt === "string"
            ? { deliveredThroughCreatedAt: item.deliveredThroughCreatedAt }
            : {}),
          ...(typeof item.deliveredThroughMessageId === "string"
            ? { deliveredThroughMessageId: item.deliveredThroughMessageId }
            : {}),
          ...(Array.isArray(item.deliveredAfterWatermarkIds)
            ? {
                deliveredAfterWatermarkIds: [
                  ...new Set(
                    item.deliveredAfterWatermarkIds.filter(
                      (id): id is string => typeof id === "string" && id.trim().length > 0,
                    ),
                  ),
                ],
              }
            : {}),
          ...(typeof item.pendingRetryFloorCreatedAt === "string"
            ? { pendingRetryFloorCreatedAt: item.pendingRetryFloorCreatedAt }
            : {}),
          ...(typeof item.pendingRetryFloorMessageId === "string"
            ? { pendingRetryFloorMessageId: item.pendingRetryFloorMessageId }
            : {}),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }
  const threadBindings = trimBoundedRecord(rawThreadBindings, MAX_THREAD_BINDINGS);

  const rawPendingMat: Record<string, SlackPendingThreadMaterialization> = {};
  if (
    obj.pendingThreadMaterializations &&
    typeof obj.pendingThreadMaterializations === "object" &&
    !Array.isArray(obj.pendingThreadMaterializations)
  ) {
    for (const [k, v] of Object.entries(
      obj.pendingThreadMaterializations as Record<string, unknown>,
    )) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.createdAt === "string" &&
        typeof item.messageId === "string" &&
        typeof item.teamId === "string" &&
        typeof item.boardChannel === "string"
      ) {
        rawPendingMat[k] = {
          createdAt: item.createdAt,
          messageId: item.messageId,
          teamId: item.teamId,
          boardChannel: item.boardChannel,
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }
  const pendingThreadMaterializations = trimBoundedRecord(rawPendingMat, MAX_THREAD_BINDINGS);

  const rawProcessed: Record<string, string> = {};
  if (
    obj.processedSlackEvents &&
    typeof obj.processedSlackEvents === "object" &&
    !Array.isArray(obj.processedSlackEvents)
  ) {
    for (const [k, v] of Object.entries(obj.processedSlackEvents as Record<string, unknown>)) {
      if (typeof v === "string") rawProcessed[k] = v;
    }
  }
  const processedSlackEvents = trimBoundedRecord(rawProcessed, MAX_PROCESSED_SLACK_EVENTS);

  const validInboundStatuses = new Set<import("./types.js").SlackInboundDeliveryStatus>([
    "queued",
    "awaiting_parent",
    "submitting",
    "delivered",
    "uncertain",
  ]);
  const rawInbound: Record<string, SlackInboundDelivery> = {};
  if (
    obj.inboundDeliveries &&
    typeof obj.inboundDeliveries === "object" &&
    !Array.isArray(obj.inboundDeliveries)
  ) {
    for (const [k, v] of Object.entries(obj.inboundDeliveries as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.slackChannelId === "string" &&
        typeof item.ts === "string" &&
        typeof item.status === "string" &&
        validInboundStatuses.has(item.status as import("./types.js").SlackInboundDeliveryStatus)
      ) {
        rawInbound[k] = {
          slackChannelId: item.slackChannelId,
          ts: item.ts,
          threadTs: typeof item.threadTs === "string" ? item.threadTs : undefined,
          eventId: typeof item.eventId === "string" ? item.eventId : undefined,
          userId: typeof item.userId === "string" ? item.userId : undefined,
          teamId: typeof item.teamId === "string" ? item.teamId : undefined,
          text: typeof item.text === "string" ? item.text : undefined,
          boardChannel: typeof item.boardChannel === "string" ? item.boardChannel : undefined,
          teamIdRef: typeof item.teamIdRef === "string" ? item.teamIdRef : undefined,
          ...(item.kind === "linked_channel" ||
          item.kind === "private_assignment" ||
          item.kind === "dm_assignment"
            ? { kind: item.kind }
            : {}),
          ...(typeof item.assignmentId === "string" ? { assignmentId: item.assignmentId } : {}),
          ...(typeof item.targetSessionId === "string"
            ? { targetSessionId: item.targetSessionId }
            : {}),
          idempotencyKey: typeof item.idempotencyKey === "string" ? item.idempotencyKey : undefined,
          status: item.status as import("./types.js").SlackInboundDeliveryStatus,
          hq2MessageId: typeof item.hq2MessageId === "string" ? item.hq2MessageId : undefined,
          hq2ThreadId: typeof item.hq2ThreadId === "string" ? item.hq2ThreadId : undefined,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }
  const inboundDeliveries = trimInboundDeliveries(rawInbound, MAX_INBOUND_DELIVERIES);

  const rawOutbound: Record<string, SlackOutboundDelivery> = {};
  if (
    obj.outboundDeliveries &&
    typeof obj.outboundDeliveries === "object" &&
    !Array.isArray(obj.outboundDeliveries)
  ) {
    for (const [k, v] of Object.entries(obj.outboundDeliveries as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.hq2MessageId === "string" &&
        typeof item.slackChannelId === "string" &&
        typeof item.rootThreadTs === "string" &&
        (item.status === "skipped_no_sync" ||
          item.status === "submitting" ||
          item.status === "delivered" ||
          item.status === "delivery_unavailable" ||
          item.status === "uncertain")
      ) {
        rawOutbound[k] = {
          hq2MessageId: item.hq2MessageId,
          slackChannelId: item.slackChannelId,
          rootThreadTs: item.rootThreadTs,
          agentKey: typeof item.agentKey === "string" ? item.agentKey : undefined,
          status: item.status,
          slackTs: typeof item.slackTs === "string" ? item.slackTs : undefined,
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }
  const outboundDeliveries = trimBoundedRecord(rawOutbound, MAX_OUTBOUND_DELIVERIES);

  const validAssignmentStatuses = new Set<SlackPrivateAssignmentStatus>([
    "active",
    "muted",
    "delivery_unavailable",
    "uncertain_delivery",
  ]);
  const rawPrivateAssignments: Record<string, SlackPrivateAssignment> = {};
  if (
    obj.privateAssignments &&
    typeof obj.privateAssignments === "object" &&
    !Array.isArray(obj.privateAssignments)
  ) {
    for (const [k, v] of Object.entries(obj.privateAssignments as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.assignmentId === "string" &&
        typeof item.targetSessionId === "string" &&
        typeof item.agentName === "string" &&
        typeof item.slackChannelId === "string" &&
        typeof item.rootThreadTs === "string"
      ) {
        const status: SlackPrivateAssignmentStatus =
          typeof item.status === "string" &&
          validAssignmentStatuses.has(item.status as SlackPrivateAssignmentStatus)
            ? (item.status as SlackPrivateAssignmentStatus)
            : "active";
        const rawReceipt =
          item.lastDeliveryReceipt &&
          typeof item.lastDeliveryReceipt === "object" &&
          !Array.isArray(item.lastDeliveryReceipt)
            ? (item.lastDeliveryReceipt as Record<string, unknown>)
            : undefined;
        const rawUndelivered =
          item.lastUndeliveredVerdict &&
          typeof item.lastUndeliveredVerdict === "object" &&
          !Array.isArray(item.lastUndeliveredVerdict)
            ? (item.lastUndeliveredVerdict as Record<string, unknown>)
            : undefined;
        rawPrivateAssignments[k] = {
          assignmentId: item.assignmentId,
          kind: item.kind === "dm" ? "dm" : "channel",
          targetSessionId: item.targetSessionId,
          ...(typeof item.agentKey === "string" ? { agentKey: item.agentKey } : {}),
          agentName: item.agentName,
          workspaceTeamId: typeof item.workspaceTeamId === "string" ? item.workspaceTeamId : "",
          slackChannelId: item.slackChannelId,
          ...(typeof item.slackChannelLabel === "string"
            ? { slackChannelLabel: item.slackChannelLabel }
            : {}),
          rootThreadTs: item.rootThreadTs,
          status,
          activeHumanUserIds: Array.isArray(item.activeHumanUserIds)
            ? item.activeHumanUserIds.filter((u): u is string => typeof u === "string")
            : [],
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
          ...(typeof item.lastSlackTs === "string" ? { lastSlackTs: item.lastSlackTs } : {}),
          ...(typeof item.lastTurnId === "string" ? { lastTurnId: item.lastTurnId } : {}),
          ...(rawReceipt &&
          typeof rawReceipt.deliveryId === "string" &&
          typeof rawReceipt.textHash === "string" &&
          (rawReceipt.status === "submitting" ||
            rawReceipt.status === "delivered" ||
            rawReceipt.status === "uncertain_delivery" ||
            rawReceipt.status === "delivery_unavailable")
            ? {
                lastDeliveryReceipt: {
                  deliveryId: rawReceipt.deliveryId,
                  status: rawReceipt.status,
                  ...(typeof rawReceipt.slackTs === "string" ? { slackTs: rawReceipt.slackTs } : {}),
                  textHash: rawReceipt.textHash,
                  ...(typeof rawReceipt.lastError === "string"
                    ? { lastError: rawReceipt.lastError }
                    : {}),
                  updatedAt:
                    typeof rawReceipt.updatedAt === "string"
                      ? rawReceipt.updatedAt
                      : new Date().toISOString(),
                },
              }
            : {}),
          ...(rawUndelivered && typeof rawUndelivered.text === "string"
            ? {
                lastUndeliveredVerdict: {
                  deliveryId:
                    typeof rawUndelivered.deliveryId === "string" ? rawUndelivered.deliveryId : "",
                  text: rawUndelivered.text,
                  createdAt:
                    typeof rawUndelivered.createdAt === "string"
                      ? rawUndelivered.createdAt
                      : new Date().toISOString(),
                  ...(typeof rawUndelivered.reason === "string"
                    ? { reason: rawUndelivered.reason }
                    : {}),
                },
              }
            : {}),
        };
      }
    }
  }
  const privateAssignments = trimBoundedRecord(rawPrivateAssignments, MAX_PRIVATE_ASSIGNMENTS);

  const rawPendingVerdicts: Record<string, SlackPendingOutboundVerdict> = {};
  if (
    obj.pendingOutboundVerdicts &&
    typeof obj.pendingOutboundVerdicts === "object" &&
    !Array.isArray(obj.pendingOutboundVerdicts)
  ) {
    for (const [k, v] of Object.entries(obj.pendingOutboundVerdicts as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const item = v as Record<string, unknown>;
      if (
        typeof item.deliveryId === "string" &&
        typeof item.assignmentId === "string" &&
        typeof item.slackChannelId === "string" &&
        typeof item.rootThreadTs === "string" &&
        typeof item.text === "string" &&
        typeof item.textHash === "string" &&
        (item.status === "submitting" ||
          item.status === "delivered" ||
          item.status === "uncertain_delivery" ||
          item.status === "delivery_unavailable")
      ) {
        rawPendingVerdicts[k] = {
          deliveryId: item.deliveryId,
          assignmentId: item.assignmentId,
          workspaceTeamId: typeof item.workspaceTeamId === "string" ? item.workspaceTeamId : "",
          slackChannelId: item.slackChannelId,
          rootThreadTs: item.rootThreadTs,
          ...(typeof item.agentKey === "string" ? { agentKey: item.agentKey } : {}),
          ...(typeof item.botUserId === "string" ? { botUserId: item.botUserId } : {}),
          ...(typeof item.botId === "string" ? { botId: item.botId } : {}),
          text: item.text,
          textHash: item.textHash,
          status: item.status,
          ...(typeof item.slackTs === "string" ? { slackTs: item.slackTs } : {}),
          ...(typeof item.lastError === "string" ? { lastError: item.lastError } : {}),
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        };
      }
    }
  }

  const pendingOutboundVerdicts = trimBoundedRecord(
    rawPendingVerdicts,
    MAX_PENDING_OUTBOUND_VERDICTS,
  );

  let pairingChallenge: SlackPairingChallenge | undefined;
  if (obj.pairingChallenge && typeof obj.pairingChallenge === "object" && !Array.isArray(obj.pairingChallenge)) {
    const ch = obj.pairingChallenge as Record<string, unknown>;
    if (typeof ch.code === "string" && typeof ch.expiresAt === "number" && Number.isFinite(ch.expiresAt)) {
      const cand =
        ch.candidate && typeof ch.candidate === "object" && !Array.isArray(ch.candidate)
          ? (ch.candidate as Record<string, unknown>)
          : undefined;
      pairingChallenge = {
        code: ch.code,
        expiresAt: ch.expiresAt,
        ...(cand && typeof cand.userId === "string"
          ? {
              candidate: {
                userId: cand.userId,
                teamId: typeof cand.teamId === "string" ? cand.teamId : "",
                userName: typeof cand.userName === "string" ? cand.userName : undefined,
              },
            }
          : {}),
      };
    }
  }

  return {
    slackUserId,
    workspaceTeamId:
      typeof obj.workspaceTeamId === "string" && obj.workspaceTeamId.trim()
        ? obj.workspaceTeamId.trim()
        : undefined,
    hubAppId:
      typeof obj.hubAppId === "string" && obj.hubAppId.trim() ? obj.hubAppId.trim() : undefined,
    hubBotUserId:
      typeof obj.hubBotUserId === "string" && obj.hubBotUserId.trim()
        ? obj.hubBotUserId.trim()
        : undefined,
    hubBotId:
      typeof obj.hubBotId === "string" && obj.hubBotId.trim() ? obj.hubBotId.trim() : undefined,
    dmChannelId: dmMatchesUser ? rawDmChannelId : undefined,
    dmChannelUserId: dmMatchesUser ? rawDmChannelUserId ?? slackUserId : undefined,
    connector: typeof obj.connector === "string" && obj.connector.trim() ? obj.connector.trim() : undefined,
    boardName: typeof obj.boardName === "string" && obj.boardName.trim() ? obj.boardName.trim() : undefined,
    boardScope: typeof obj.boardScope === "string" && obj.boardScope.trim() ? obj.boardScope.trim() : undefined,
    channelMappings: mappings,
    digestEnabled: obj.digestEnabled === true,
    digestTime: typeof obj.digestTime === "string" && DIGEST_TIME_RE.test(obj.digestTime) ? obj.digestTime : undefined,
    lastDigestDate: typeof obj.lastDigestDate === "string" ? obj.lastDigestDate : undefined,
    activeCards,
    recentSettledCards,
    teamLinks,
    agentIdentities,
    threadBindings,
    pendingThreadMaterializations,
    processedSlackEvents,
    inboundDeliveries,
    outboundDeliveries,
    privateAssignments,
    pendingOutboundVerdicts,
    ...(pairingChallenge ? { pairingChallenge } : {}),
  };
}

export function approvalCardKey(host: string | undefined, sessionId: string, interactionId: string): string {
  return `${host?.trim() || "local"}:${sessionId}:${interactionId}`;
}

function isTeamPermitted(approvalCfg: SlackPluginApprovalConfig, teamId?: string): boolean {
  if (!approvalCfg.enabled) return false;
  if (approvalCfg.teamIds === undefined) return true;
  if (!teamId) return false;
  return approvalCfg.teamIds.includes(teamId);
}

function formatLocalDate(nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatLocalHHMM(nowMs: number): string {
  const d = new Date(nowMs);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

function parseTokensFromStdin(raw: string): SlackTokens {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("No tokens provided on stdin.");
  }

  // 1. JSON format: { "botToken": "xoxb-...", "appToken": "xapp-..." }
  if (trimmed.startsWith("{")) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error("Invalid JSON passed to --tokens-stdin.");
    }
    const out: SlackTokens = {};
    const bot = parsed.botToken ?? parsed.bot_token;
    const app = parsed.appToken ?? parsed.app_token;
    if (typeof bot === "string" && bot.trim()) out.botToken = validateBotToken(bot);
    if (typeof app === "string" && app.trim()) out.appToken = validateAppToken(app);
    if (!out.botToken && !out.appToken) {
      throw new Error("JSON on stdin must include botToken (xoxb-...) and/or appToken (xapp-...).");
    }
    return out;
  }

  // 2. Line-based KEY=VALUE or raw xoxb-/xapp- lines
  const out: SlackTokens = {};
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx > 0) {
      const k = line.slice(0, eqIdx).trim().toLowerCase();
      const v = line.slice(eqIdx + 1).trim();
      if (!v) continue;
      if (k === "bot_token" || k === "bottoken" || k === "slack_bot_token") {
        out.botToken = validateBotToken(v);
      } else if (k === "app_token" || k === "apptoken" || k === "slack_app_token") {
        out.appToken = validateAppToken(v);
      } else {
        throw new Error(`Unrecognized token key "${k}" on stdin.`);
      }
      continue;
    }
    if (line.startsWith("xoxb-")) {
      out.botToken = validateBotToken(line);
    } else if (line.startsWith("xapp-")) {
      out.appToken = validateAppToken(line);
    } else {
      throw new Error("Unrecognized token line on stdin (expected xoxb-... or xapp-...).");
    }
  }
  if (!out.botToken && !out.appToken) {
    throw new Error("No valid xoxb- or xapp- tokens found on stdin.");
  }
  return out;
}

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseButtonValue(
  raw: string | undefined,
): { sessionId: string; interactionId: string; host?: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.sessionId !== "string" || !parsed.sessionId.trim()) return null;
    if (typeof parsed.interactionId !== "string" || !parsed.interactionId.trim()) return null;
    return {
      sessionId: parsed.sessionId,
      interactionId: parsed.interactionId,
      host: typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : undefined,
    };
  } catch {
    return null;
  }
}

function validateSlackUserId(raw: string): string {
  const clean = raw.trim().replace(/^<@|>$/g, "");
  if (!SLACK_USER_ID_RE.test(clean)) {
    throw new Error(
      `Invalid Slack user ID "${raw}": expected a member ID like "U01234567" (find it in Slack Profile -> Copy member ID).`,
    );
  }
  return clean;
}

/**
 * Testable runtime factory for the first-party `plugins/slack` daemon plugin.
 * Injects secret store, Slack Web API, WebSocket factory, and clock cleanly for tests.
 */
export function createSlackPluginRuntime(
  ctx: SlackPluginHostContext,
  deps?: SlackPluginRuntimeDeps,
): SlackPluginRuntime {
  const secretStore = deps?.secretStore ?? createSlackSecretStore();
  const api = deps?.api ?? new SlackApiClient();
  const now = deps?.now ?? (() => Date.now());
  const readStdin = deps?.readStdin ?? readProcessStdin;

  interface InFlightPostEntry {
    key: string;
    gen: number;
    terminalStatus?: string;
    paused?: boolean;
  }

  let config: SlackPluginConfig = defaultConfig();
  let unsubscribeEvents: (() => void) | null = null;
  let digestTimer: ReturnType<typeof setInterval> | null = null;
  // During startup, approval events queue behind the approval reconciliation and then run
  // one at a time in arrival order, so a live request or resolution can't race its
  // pending-items snapshot or each other. Once that queue drains, approval events run
  // concurrently as before (with in-flight terminal handling). Board/Slack delivery never waits.
  let startupApprovalQueue: Promise<void> | null = null;
  let startupApprovalsReconciled = false;
  let queuedStartupApprovalEvents = 0;
  let releaseApprovals: () => void = () => {};
  let recipientGeneration = 0;
  const inFlightEntries = new Map<string, InFlightPostEntry>();
  const settledBySlackKeys = new Set<string>();

  async function saveConfig(): Promise<void> {
    await ctx.storage.set(CONFIG_STORAGE_KEY, config);
  }

  const bridge = new SlackChannelBridge({
    ctx,
    api,
    secretStore,
    now,
    sleep: deps?.sleep,
    getConfig: () => config,
    saveConfig,
    socketAckBudgetMs: deps?.socketAckBudgetMs,
  });

  const socketClient = new SlackSocketModeClient({
    api,
    getAppToken: async () => (await secretStore.load()).appToken,
    onInteractive: async (payload) => {
      await handleInteractive(payload);
    },
    onEvent: async (payload) => {
      await bridge.handleEventsApi(payload);
    },
    onConnected: async () => {
      await bridge.catchUpLinkedChannels();
    },
    onLog: (msg) => ctx.log(redactSecretsInText(msg)),
    webSocketFactory: deps?.webSocketFactory,
    initialReconnectMs: deps?.initialReconnectMs,
    maxReconnectMs: deps?.maxReconnectMs,
  });

  /** Per-agent 1:1 DM Socket Mode clients keyed by `agentKey`. Strictly isolated from Hub approvals! */
  const agentDmSockets = new Map<string, SlackSocketModeClient>();

  async function ensureDmChannel(
    botToken: string,
    expectedUserId?: string,
    expectedGen?: number,
  ): Promise<string | null> {
    const targetUser = expectedUserId ?? config.slackUserId;
    const targetGen = expectedGen ?? recipientGeneration;
    if (!targetUser) {
      throw new Error("Slack user ID is not configured. Run `hq2 x slack setup --user <U...>` first.");
    }
    if (recipientGeneration !== targetGen || config.slackUserId !== targetUser) {
      return null;
    }
    if (config.dmChannelId && (!config.dmChannelUserId || config.dmChannelUserId === targetUser)) {
      return config.dmChannelId;
    }
    const channelId = await api.openDmChannel(botToken, targetUser);
    if (recipientGeneration !== targetGen || config.slackUserId !== targetUser) {
      return null;
    }
    config.dmChannelId = channelId;
    config.dmChannelUserId = targetUser;
    await saveConfig();
    if (recipientGeneration !== targetGen || config.slackUserId !== targetUser) {
      return null;
    }
    return channelId;
  }

  function recordRecentSettledCard(channel: string, ts: string, statusLine: string): void {
    const map = config.recentSettledCards ?? {};
    const settledKey = `${channel}:${ts}`;
    delete map[settledKey];
    map[settledKey] = statusLine;
    const keys = Object.keys(map);
    if (keys.length > MAX_RECENT_SETTLED_CARDS) {
      for (const oldest of keys.slice(0, keys.length - MAX_RECENT_SETTLED_CARDS)) {
        delete map[oldest];
      }
    }
    config.recentSettledCards = map;
  }

  function findInFlightEntries(
    sessionId: string,
    interactionId: string,
    host?: string,
  ): InFlightPostEntry[] {
    const explicitHost = host?.trim();
    const out: InFlightPostEntry[] = [];
    if (explicitHost) {
      const exactKey = approvalCardKey(explicitHost, sessionId, interactionId);
      for (const entry of inFlightEntries.values()) {
        if (entry.key === exactKey) out.push(entry);
      }
      return out;
    }
    const localKey = approvalCardKey("local", sessionId, interactionId);
    for (const entry of inFlightEntries.values()) {
      if (entry.key === localKey) out.push(entry);
    }
    if (out.length > 0) return out;
    const suffix = `:${sessionId}:${interactionId}`;
    for (const entry of inFlightEntries.values()) {
      if (entry.key.endsWith(suffix)) out.push(entry);
    }
    return out;
  }

  function findActiveCard(
    sessionId: string,
    interactionId: string,
    host?: string,
  ): { key: string; card: ActiveApprovalCard } | null {
    const explicitHost = host?.trim();
    if (explicitHost) {
      const exactKey = approvalCardKey(explicitHost, sessionId, interactionId);
      const exact = config.activeCards[exactKey];
      return exact ? { key: exactKey, card: exact } : null;
    }
    const localKey = approvalCardKey("local", sessionId, interactionId);
    if (config.activeCards[localKey]) {
      return { key: localKey, card: config.activeCards[localKey]! };
    }
    for (const [key, card] of Object.entries(config.activeCards)) {
      if (card.sessionId === sessionId && card.interactionId === interactionId) {
        return { key, card };
      }
    }
    return null;
  }

  async function updateCardInPlace(
    botToken: string,
    channel: string,
    ts: string,
    card: SlackCardPayload,
  ): Promise<boolean> {
    try {
      await api.updateMessage(botToken, {
        channel,
        ts,
        text: card.text,
        blocks: card.blocks,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log(`Slack chat.update failed: ${redactSecretsInText(msg)}`);
      return false;
    }
  }

  async function retireCard(
    key: string,
    card: ActiveApprovalCard,
    statusLine: string,
    botToken: string | undefined,
    settledDisplayOverride?: string,
  ): Promise<boolean> {
    if (!botToken) {
      config.activeCards[key] = { ...card, pendingTerminalStatus: statusLine };
      await saveConfig();
      return false;
    }
    const ok = await updateCardInPlace(
      botToken,
      card.channel,
      card.ts,
      buildSettledApprovalCard(card.summary, statusLine),
    );
    if (ok) {
      recordRecentSettledCard(card.channel, card.ts, settledDisplayOverride ?? statusLine);
      delete config.activeCards[key];
      await saveConfig();
      return true;
    }
    config.activeCards[key] = { ...card, pendingTerminalStatus: statusLine };
    await saveConfig();
    return false;
  }

  async function postApprovalForItem(
    item: SlackPendingInteractionItem,
    approvalCfg: SlackPluginApprovalConfig,
  ): Promise<void> {
    if (!isTeamPermitted(approvalCfg, item.teamId)) return;
    if (!config.slackUserId) return;

    const key = approvalCardKey(item.host, item.sessionId, item.interaction.id);
    const startedGen = recipientGeneration;
    const startedUser = config.slackUserId;
    const inFlightId = `${startedGen}:${key}`;
    if (inFlightEntries.has(inFlightId)) return;

    const existing = config.activeCards[key];
    if (existing?.pendingTerminalStatus) return;
    if (existing && !existing.paused) return;

    // Reserve synchronously BEFORE any await so overlapping reconcile + event never double-post
    const entry: InFlightPostEntry = { key, gen: startedGen };
    inFlightEntries.set(inFlightId, entry);
    let triggerReconcileAfterGenChange = false;
    try {
      const tokens = await secretStore.load();
      if (!tokens.botToken) return;
      if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
        triggerReconcileAfterGenChange = true;
        return;
      }

      const card = buildApprovalCard(item);
      const actionable = card.blocks.some((b) => b.type === "actions");
      const summary = extractApprovalCardSummary(item);

      const retireForRecipientChange = async (
        targetCard: ActiveApprovalCard,
        deleteIfStored: boolean,
      ): Promise<void> => {
        if (
          deleteIfStored &&
          config.activeCards[key]?.channel === targetCard.channel &&
          config.activeCards[key]?.ts === targetCard.ts
        ) {
          delete config.activeCards[key];
          await saveConfig();
        }
        await updateCardInPlace(
          tokens.botToken!,
          targetCard.channel,
          targetCard.ts,
          buildSettledApprovalCard(summary, "Recipient changed — moved to updated DM"),
        );
        triggerReconcileAfterGenChange = true;
      };

      const persistAndDrain = async (
        initialCard: ActiveApprovalCard,
        initialPolicy: SlackPluginApprovalConfig,
        cardCurrentlyShowsButtons: boolean,
      ): Promise<void> => {
        let currentCard: ActiveApprovalCard = { ...initialCard };
        let showsButtons = cardCurrentlyShowsButtons;
        let policy = initialPolicy;

        for (let pass = 0; pass < 4; pass++) {
          if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
            await retireForRecipientChange(currentCard, pass > 0);
            return;
          }

          if (entry.terminalStatus !== undefined) {
            const terminalLine = entry.terminalStatus;
            entry.terminalStatus = undefined;
            await retireCard(key, currentCard, terminalLine, tokens.botToken);
            return;
          }

          const shouldPause = entry.paused === true || !isTeamPermitted(policy, item.teamId);
          if (shouldPause && (!currentCard.paused || showsButtons)) {
            await updateCardInPlace(
              tokens.botToken!,
              currentCard.channel,
              currentCard.ts,
              buildPausedApprovalCard(summary),
            );
            showsButtons = false;
            currentCard = { ...currentCard, paused: true };
            if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
              await retireForRecipientChange(currentCard, pass > 0);
              return;
            }
            if (entry.terminalStatus !== undefined) {
              const terminalLine = entry.terminalStatus;
              entry.terminalStatus = undefined;
              await retireCard(key, currentCard, terminalLine, tokens.botToken);
              return;
            }
          }

          config.activeCards[key] = currentCard;
          await saveConfig();

          // Re-check transitions that arrived while `saveConfig()` was awaiting storage!
          if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
            await retireForRecipientChange(currentCard, true);
            return;
          }
          if (entry.terminalStatus !== undefined) {
            const terminalLine = entry.terminalStatus;
            entry.terminalStatus = undefined;
            await retireCard(key, currentCard, terminalLine, tokens.botToken);
            return;
          }
          if (!currentCard.paused && entry.paused === true) {
            policy = { ...policy, enabled: false };
            continue;
          }
          return;
        }
      };

      if (existing && existing.paused) {
        // Restore previously paused card in place without posting a duplicate DM
        const restored = await updateCardInPlace(tokens.botToken, existing.channel, existing.ts, card);
        const restoredCard: ActiveApprovalCard = {
          ...existing,
          teamId: item.teamId,
          summary,
          actionable,
          paused: !restored,
        };

        if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
          await retireForRecipientChange(restoredCard, false);
          return;
        }

        if (entry.terminalStatus !== undefined) {
          const terminalLine = entry.terminalStatus;
          entry.terminalStatus = undefined;
          await retireCard(key, restoredCard, terminalLine, tokens.botToken);
          return;
        }

        const latestApprovalCfg = await ctx.getPluginApprovalConfig();
        if (!restored) {
          if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
            await retireForRecipientChange(restoredCard, false);
            return;
          }
          if (entry.terminalStatus !== undefined) {
            const terminalLine = entry.terminalStatus;
            entry.terminalStatus = undefined;
            await retireCard(key, restoredCard, terminalLine, tokens.botToken);
          }
          return;
        }

        await persistAndDrain(restoredCard, latestApprovalCfg, true);
        return;
      }

      const dmChannel = await ensureDmChannel(tokens.botToken, startedUser, startedGen);
      if (!dmChannel || recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
        triggerReconcileAfterGenChange = true;
        return;
      }

      const posted = await api.postMessage(tokens.botToken, {
        channel: dmChannel,
        text: card.text,
        blocks: card.blocks,
      });

      const baseCard: ActiveApprovalCard = {
        key,
        channel: posted.channel,
        ts: posted.ts,
        sessionId: item.sessionId,
        interactionId: item.interaction.id,
        host: item.host || "local",
        teamId: item.teamId,
        summary,
        actionable,
        paused: false,
        createdAt: new Date(now()).toISOString(),
      };

      // Recipient changed while postMessage was in flight: retire old-DM card and do NOT store under new recipient
      if (recipientGeneration !== startedGen || config.slackUserId !== startedUser) {
        await retireForRecipientChange(baseCard, false);
        return;
      }

      // Check if interaction resolved/withdrawn while postMessage was in flight
      if (entry.terminalStatus !== undefined) {
        const terminalLine = entry.terminalStatus;
        entry.terminalStatus = undefined;
        await retireCard(key, baseCard, terminalLine, tokens.botToken);
        return;
      }

      // Check if approvals were paused or team removed from allowlist while postMessage was in flight
      const latestApprovalCfg = await ctx.getPluginApprovalConfig();
      await persistAndDrain(baseCard, latestApprovalCfg, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log(`Failed to post Slack approval card: ${redactSecretsInText(msg)}`);
    } finally {
      inFlightEntries.delete(inFlightId);
    }

    if (triggerReconcileAfterGenChange && config.slackUserId && !config.activeCards[key]) {
      await reconcilePendingInteractions();
    }
  }

  async function pauseAllOpenCards(teamAllowlist?: string[]): Promise<void> {
    const tokens = await secretStore.load();
    let changed = false;
    for (const [key, card] of Object.entries(config.activeCards)) {
      if (card.paused || card.pendingTerminalStatus) continue;
      if (teamAllowlist !== undefined && card.teamId && teamAllowlist.includes(card.teamId)) {
        continue;
      }
      if (tokens.botToken) {
        const pausedCard = buildPausedApprovalCard(card.summary);
        await updateCardInPlace(tokens.botToken, card.channel, card.ts, pausedCard);
      }
      config.activeCards[key] = { ...card, paused: true };
      changed = true;
    }
    if (changed) {
      await saveConfig();
    }
  }

  async function reconcilePendingInteractions(): Promise<void> {
    const [pendingItems, approvalCfg, tokens] = await Promise.all([
      ctx.listPendingInteractions(),
      ctx.getPluginApprovalConfig(),
      secretStore.load(),
    ]);

    const liveByKey = new Map<string, SlackPendingInteractionItem>();
    for (const item of pendingItems) {
      liveByKey.set(approvalCardKey(item.host, item.sessionId, item.interaction.id), item);
    }

    // 1. Retire any persisted active cards with pending terminal edits or no longer live
    for (const [key, card] of Object.entries({ ...config.activeCards })) {
      if (card.pendingTerminalStatus || !liveByKey.has(key)) {
        const terminalStatus = card.pendingTerminalStatus ?? "Withdrawn — no longer pending";
        await retireCard(key, card, terminalStatus, tokens.botToken);
      }
    }

    // 2. If disabled, ensure any remaining open cards are paused without answering anything
    if (!approvalCfg.enabled) {
      await pauseAllOpenCards();
      return;
    }

    // 3. If team allowlist narrowed, pause any open cards outside the allowlist
    if (approvalCfg.teamIds !== undefined) {
      await pauseAllOpenCards(approvalCfg.teamIds);
    }

    // 4. Post missing cards or restore previously paused cards for permitted live items
    for (const item of pendingItems) {
      await postApprovalForItem(item, approvalCfg);
    }
  }

  async function handleEvent(event: SlackDaemonEvent): Promise<void> {
    const isApprovalEvent =
      event.type.startsWith("interaction.") || event.type === "plugin.approvals_toggled";
    if (!isApprovalEvent || !startupApprovalQueue) {
      await handleEventNow(event);
      return;
    }
    queuedStartupApprovalEvents += 1;
    const run = startupApprovalQueue.then(() => handleEventNow(event));
    startupApprovalQueue = run.catch(() => {});
    try {
      await run;
    } finally {
      queuedStartupApprovalEvents -= 1;
      if (queuedStartupApprovalEvents === 0 && startupApprovalsReconciled) {
        startupApprovalQueue = null;
      }
    }
  }

  async function handleEventNow(event: SlackDaemonEvent): Promise<void> {
    if (event.type === "interaction.requested") {
      const approvalCfg = await ctx.getPluginApprovalConfig();
      const item: SlackPendingInteractionItem = {
        sessionId: event.sessionId,
        agentName: event.agentName,
        teamId: event.teamId,
        teamName: event.teamName,
        host: event.host,
        interaction: event.interaction,
        singleActionEligible: event.singleActionEligible,
        scopeNote: event.scopeNote,
      };
      await postApprovalForItem(item, approvalCfg);
      return;
    }

    if (event.type === "interaction.resolved") {
      const statusLine =
        event.source === "Slack"
          ? event.outcome === "deny"
            ? "Denied via Slack"
            : "Approved once via Slack"
          : "Answered in hq2 Activity";
      const matchingInFlight = findInFlightEntries(event.sessionId, event.interactionId, event.host);
      if (matchingInFlight.length > 0) {
        for (const entry of matchingInFlight) {
          entry.terminalStatus = statusLine;
        }
        return;
      }
      const found = findActiveCard(event.sessionId, event.interactionId, event.host);
      const exactKey = found?.key ?? approvalCardKey(event.host, event.sessionId, event.interactionId);
      if (settledBySlackKeys.has(exactKey)) {
        settledBySlackKeys.delete(exactKey);
        if (found && !found.card.pendingTerminalStatus) {
          delete config.activeCards[found.key];
          await saveConfig();
        }
        return;
      }
      if (!found) return;
      const tokens = await secretStore.load();
      await retireCard(found.key, found.card, statusLine, tokens.botToken);
      return;
    }

    if (event.type === "interaction.withdrawn") {
      const matchingInFlight = findInFlightEntries(event.sessionId, event.interactionId, event.host);
      if (matchingInFlight.length > 0) {
        for (const entry of matchingInFlight) {
          entry.terminalStatus = "Withdrawn — no longer pending";
        }
        return;
      }
      const found = findActiveCard(event.sessionId, event.interactionId, event.host);
      if (!found) return;
      const tokens = await secretStore.load();
      await retireCard(found.key, found.card, "Withdrawn — no longer pending", tokens.botToken);
      return;
    }

    if (event.type === "plugin.approvals_toggled") {
      if (event.enabled === false) {
        for (const entry of inFlightEntries.values()) {
          entry.paused = true;
        }
        await pauseAllOpenCards();
      } else {
        for (const entry of inFlightEntries.values()) {
          entry.paused = false;
        }
        await reconcilePendingInteractions();
      }
      return;
    }

    if (event.type === "board.message_posted") {
      await bridge.handleOutboundBoardMessage(event.threadId, event.message, {
        exportable: event.exportable,
      });
      return;
    }

    if (event.type === "session.updated" && event.session) {
      await bridge.handleSessionUpdated(event.session);
      return;
    }

    if (event.type === "session.removed" && event.sessionId) {
      await bridge.handleSessionRemoved(event.sessionId);
      return;
    }

    if (event.type === "team.updated" && event.team) {
      await bridge.handleTeamUpdated(event.team);
      return;
    }

    if (event.type === "team.removed" && event.teamId) {
      await bridge.handleTeamRemoved(event.teamId);
      return;
    }

    if (event.type === "assignment.reply") {
      await bridge.deliverPrivateAssignmentVerdict({
        assignmentId: event.assignmentId,
        sessionId: event.sessionId,
        text: event.text,
        deliveryId: event.deliveryId,
      });
    }
  }

  async function handleInteractive(payload: SlackInteractivePayload): Promise<void> {
    // Strict caller + DM channel + message timestamp verification — fail closed on any missing or mismatched field
    const callerId = payload.user?.id?.trim();
    const payloadChannelId = payload.channel?.id?.trim();
    const payloadMessageTs = payload.message?.ts?.trim();
    if (
      !config.slackUserId ||
      !callerId ||
      callerId !== config.slackUserId ||
      !config.dmChannelId ||
      !payloadChannelId ||
      payloadChannelId !== config.dmChannelId ||
      !payloadMessageTs
    ) {
      ctx.log("Ignored Slack interactive action failing user/DM/timestamp verification.");
      return;
    }

    const actions = Array.isArray(payload.actions) ? payload.actions : [];
    const action = actions.find(
      (a) =>
        a.action_id === ACTION_APPROVAL_ALLOW_ONCE ||
        a.action_id === ACTION_APPROVAL_DENY,
    );
    if (!action) return;

    const decision: "allow_once" | "deny" =
      action.action_id === ACTION_APPROVAL_ALLOW_ONCE ? "allow_once" : "deny";

    const parsedValue = parseButtonValue(action.value);
    if (!parsedValue) {
      ctx.log("Ignored malformed Slack approval button payload.");
      return;
    }

    const found = findActiveCard(
      parsedValue.sessionId,
      parsedValue.interactionId,
      parsedValue.host,
    );

    const tokens = await secretStore.load();

    if (!found) {
      // Check bounded recentSettledCards so cached phone clients refresh cleanly WITHOUT calling respondApprovalOnce
      const settledKey = `${payloadChannelId}:${payloadMessageTs}`;
      const savedStatus = config.recentSettledCards?.[settledKey];
      if (savedStatus && tokens.botToken) {
        const baseCard: SlackCardPayload = {
          text: payload.message?.text ?? "Approval request",
          blocks: Array.isArray(payload.message?.blocks) ? payload.message.blocks : [],
        };
        await updateCardInPlace(
          tokens.botToken,
          payloadChannelId,
          payloadMessageTs,
          buildSettledApprovalCard(baseCard, savedStatus),
        );
      } else {
        ctx.log("Ignored Slack interactive action with no matching tracked card.");
      }
      return;
    }

    // Strict channel + ts binding to the exact tracked card
    if (found.card.channel !== payloadChannelId || found.card.ts !== payloadMessageTs) {
      ctx.log("Ignored Slack interactive action whose channel/ts did not match tracked card.");
      return;
    }

    // Refuse non-actionable cards (cards rendered without Allow once / Deny buttons)
    if (found.card.actionable === false) {
      ctx.log("Ignored Slack interactive action for a non-actionable card.");
      return;
    }

    // Card already has a pending terminal status (prior edit failed): retry settling WITHOUT approving
    if (found.card.pendingTerminalStatus) {
      await retireCard(
        found.key,
        found.card,
        found.card.pendingTerminalStatus,
        tokens.botToken,
      );
      return;
    }

    // Card is paused: refresh paused state in place WITHOUT calling respondApprovalOnce
    if (found.card.paused) {
      if (tokens.botToken) {
        await updateCardInPlace(
          tokens.botToken,
          found.card.channel,
          found.card.ts,
          buildPausedApprovalCard(found.card.summary),
        );
      }
      return;
    }

    const res = await ctx.respondApprovalOnce({
      sessionId: found.card.sessionId,
      interactionId: found.card.interactionId,
      decision,
      actorLabel: "Slack",
    });

    switch (res.status) {
      case "answered": {
        const statusLine =
          decision === "allow_once" ? "Approved once via Slack" : "Denied via Slack";
        settledBySlackKeys.add(found.key);
        await retireCard(
          found.key,
          found.card,
          statusLine,
          tokens.botToken,
          "Already answered",
        );
        return;
      }
      case "already_answered":
        await retireCard(found.key, found.card, "Already answered", tokens.botToken);
        return;
      case "withdrawn":
      case "not_found":
        await retireCard(
          found.key,
          found.card,
          "Withdrawn — no longer pending",
          tokens.botToken,
        );
        return;
      case "off":
        if (tokens.botToken) {
          await updateCardInPlace(
            tokens.botToken,
            found.card.channel,
            found.card.ts,
            buildPausedApprovalCard(found.card.summary),
          );
        }
        config.activeCards[found.key] = { ...found.card, paused: true };
        await saveConfig();
        return;
      case "scope_too_broad":
      case "not_allowed":
      default:
        await retireCard(
          found.key,
          found.card,
          "Cannot approve from Slack — decide in hq2 Activity",
          tokens.botToken,
        );
        return;
    }
  }

  async function listPermittedDigestItems(): Promise<SlackPendingInteractionItem[]> {
    const [pending, approvalCfg] = await Promise.all([
      ctx.listPendingInteractions(),
      ctx.getPluginApprovalConfig(),
    ]);
    return pending.filter((item) =>
      isTeamPermitted({ enabled: true, teamIds: approvalCfg.teamIds }, item.teamId),
    );
  }

  async function checkAndSendDailyDigest(): Promise<boolean> {
    if (!config.digestEnabled || !config.digestTime || !config.slackUserId) {
      return false;
    }
    const nowMs = now();
    const today = formatLocalDate(nowMs);
    if (config.lastDigestDate === today) {
      return false;
    }
    const currentHHMM = formatLocalHHMM(nowMs);
    if (currentHHMM < config.digestTime) {
      return false;
    }

    const pending = await listPermittedDigestItems();
    if (pending.length === 0) {
      return false;
    }

    const tokens = await secretStore.load();
    if (!tokens.botToken) {
      return false;
    }

    const targetUser = config.slackUserId;
    const targetGen = recipientGeneration;
    const dmChannel = await ensureDmChannel(tokens.botToken, targetUser, targetGen);
    if (!dmChannel) {
      return false;
    }
    const digest = buildNeedsYouDigestCard(pending, nowMs);
    await api.postMessage(tokens.botToken, {
      channel: dmChannel,
      text: digest.text,
      blocks: digest.blocks,
    });
    config.lastDigestDate = today;
    await saveConfig();
    return true;
  }

  async function syncSocketConnection(): Promise<void> {
    const tokens = await secretStore.load();
    const shouldConnect = Boolean(
      tokens.appToken &&
        tokens.botToken &&
        (config.slackUserId ||
          config.pairingChallenge ||
          Object.keys(config.teamLinks ?? {}).length > 0 ||
          Object.keys(config.privateAssignments ?? {}).length > 0),
    );
    if (shouldConnect) {
      if (!socketClient.isRunning()) {
        await socketClient.start();
      }
    } else if (socketClient.isRunning()) {
      socketClient.stop();
    }

    // Reconcile per-agent 1:1 DM Socket Mode clients (strictly isolated from Hub phone approvals!)
    const desiredDmAgentKeys = new Set<string>();
    for (const identity of Object.values(config.agentIdentities ?? {})) {
      if (!identity.dmEnabled || identity.status === "deleting") continue;
      const agentTok = tokens.agentTokens?.[identity.agentKey];
      if (!agentTok?.appToken || !agentTok?.botToken || !config.slackUserId) continue;
      desiredDmAgentKeys.add(identity.agentKey);
      let dmClient = agentDmSockets.get(identity.agentKey);
      if (!dmClient) {
        const boundAgentKey = identity.agentKey;
        dmClient = new SlackSocketModeClient({
          api,
          getAppToken: async () => (await secretStore.load()).agentTokens?.[boundAgentKey]?.appToken,
          // STRICT APPROVAL ISOLATION: agent DM sockets NEVER process or respond to approval cards!
          onInteractive: async () => {
            ctx.log(
              `Refused interactive approval action on agent DM socket (${boundAgentKey}): phone approvals are exclusively bound to Hub @hq2 DM.`,
            );
          },
          onEvent: async (payload) => {
            await bridge.handleAgentDmEventsApi(boundAgentKey, payload);
          },
          onConnected: async () => {
            await bridge.drainInboundInbox({ includeUncertain: true });
            await bridge.reconcileUncertainVerdicts();
          },
          onLog: (msg) => ctx.log(`[dm:${boundAgentKey}] ${redactSecretsInText(msg)}`),
          webSocketFactory: deps?.webSocketFactory,
          initialReconnectMs: deps?.initialReconnectMs,
          maxReconnectMs: deps?.maxReconnectMs,
        });
        agentDmSockets.set(identity.agentKey, dmClient);
      }
      if (!dmClient.isRunning()) {
        await dmClient.start();
      }
    }
    for (const [key, dmClient] of [...agentDmSockets.entries()]) {
      if (!desiredDmAgentKeys.has(key)) {
        dmClient.stop();
        agentDmSockets.delete(key);
      }
    }
  }

  function renderQuickstartChecklist(appName?: string): string {
    const manifest = buildSlackAppManifest({ appName });
    const installUrl = buildSlackManifestInstallUrl(manifest);
    return [
      "hq2 Slack Setup (3 quick steps)",
      "",
      "1. Create & install the Slack app in your workspace (2 clicks):",
      `   ${installUrl}`,
      "   - Click 'Create' -> 'Install to Workspace' -> copy Bot User OAuth Token (xoxb-...).",
      "   - Under Basic Information -> App-Level Tokens, generate a token with scope `connections:write` (xapp-...).",
      "",
      "2. Store tokens securely (macOS Keychain / 0600 file, never in shell history) & pair your Slack member ID:",
      "   TMP=$(mktemp -t hq2-slack.XXXXXX) && chmod 600 \"$TMP\"",
      "   read -rsp \"Bot token (xoxb-...): \" BOT && echo",
      "   read -rsp \"App token (xapp-...): \" APP && echo",
      "   printf 'BOT_TOKEN=%s\\nAPP_TOKEN=%s\\n' \"$BOT\" \"$APP\" > \"$TMP\" && unset BOT APP",
      "   hq2 x slack setup --user <U_SLACK_USER_ID> --tokens-file \"$TMP\" --delete-tokens-file",
      "",
      "3. (Optional) Scaffold Vercel Board <-> Slack channel sync & enable daily digest:",
      "   hq2 x slack setup --connector slack/<workspace> --board-name <board-name> --map '#team-core=hq/core' --scaffold-dir ./board-slack-sync --digest 09:00",
      "   hq2 x slack test",
    ].join("\n");
  }

  async function handleSetupCli(args: string[]): Promise<SlackCliResult> {
    if (args.length === 0) {
      return { exitCode: 0, stdout: `${renderQuickstartChecklist()}\n` };
    }

    let userId: string | undefined;
    let botToken: string | undefined;
    let appToken: string | undefined;
    let tokensFromStdin = false;
    let tokensFilePath: string | undefined;
    let deleteTokensFile = false;
    let connector: string | undefined;
    let boardName: string | undefined;
    let boardScope: string | undefined;
    const rawMaps: string[] = [];
    let scaffoldDir: string | undefined;
    let digestArg: string | undefined;
    let appName: string | undefined;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const next = (): string => {
        const val = args[++i];
        if (val === undefined) {
          throw new Error(`Missing value for flag "${arg}".`);
        }
        return val;
      };
      switch (arg) {
        case "--user":
          userId = validateSlackUserId(next());
          break;
        case "--bot-token":
          botToken = validateBotToken(next());
          break;
        case "--app-token":
          appToken = validateAppToken(next());
          break;
        case "--tokens-stdin":
          tokensFromStdin = true;
          break;
        case "--tokens-file":
          tokensFilePath = next().trim();
          break;
        case "--delete-tokens-file":
          deleteTokensFile = true;
          break;
        case "--connector":
          connector = next().trim();
          break;
        case "--board-name":
          boardName = next().trim();
          break;
        case "--board-scope":
          boardScope = next().trim();
          break;
        case "--map":
          rawMaps.push(next());
          break;
        case "--scaffold-dir":
          scaffoldDir = next().trim();
          break;
        case "--digest":
          digestArg = next().trim();
          break;
        case "--app-name":
          appName = next().trim();
          break;
        case "--help":
        case "-h":
          return { exitCode: 0, stdout: `${renderQuickstartChecklist(appName)}\n` };
        default:
          throw new Error(`Unknown setup option "${arg}".`);
      }
    }

    const tokenPatch: SlackTokens = {};
    let resolvedTokensFile: string | undefined;
    if (tokensFilePath) {
      const expanded = tokensFilePath.startsWith("~/")
        ? join(homedir(), tokensFilePath.slice(2))
        : tokensFilePath;
      resolvedTokensFile = resolve(expanded);
      if (!existsSync(resolvedTokensFile)) {
        throw new Error(`Tokens file not found: ${resolvedTokensFile}`);
      }
      const fileText = readFileSync(resolvedTokensFile, "utf8");
      const parsed = parseTokensFromStdin(fileText);
      if (parsed.botToken) tokenPatch.botToken = parsed.botToken;
      if (parsed.appToken) tokenPatch.appToken = parsed.appToken;
    }
    if (tokensFromStdin) {
      const stdinText = await readStdin();
      const parsed = parseTokensFromStdin(stdinText);
      if (parsed.botToken) tokenPatch.botToken = parsed.botToken;
      if (parsed.appToken) tokenPatch.appToken = parsed.appToken;
    }
    if (botToken) tokenPatch.botToken = botToken;
    if (appToken) tokenPatch.appToken = appToken;

    // Validate mappings before mutating persisted config
    const newMappings = rawMaps.map((entry) => {
      const eq = entry.indexOf("=");
      if (eq <= 0 || eq === entry.length - 1) {
        throw new Error(`Invalid --map "${entry}": expected format "#slack-channel=board/channel".`);
      }
      return validateChannelMapping(entry.slice(0, eq), entry.slice(eq + 1));
    });

    // Validate digest setting before mutating
    if (digestArg !== undefined) {
      if (digestArg.toLowerCase() === "off" || digestArg.toLowerCase() === "none") {
        config.digestEnabled = false;
        config.digestTime = undefined;
      } else if (DIGEST_TIME_RE.test(digestArg)) {
        config.digestEnabled = true;
        config.digestTime = digestArg;
      } else {
        throw new Error(`Invalid --digest "${digestArg}": expected HH:MM (24-hour, e.g. 09:00) or "off".`);
      }
    }

    const previousUserId = config.slackUserId;
    const recipientChanged = Boolean(userId && previousUserId && previousUserId !== userId);

    if (userId && previousUserId !== userId) {
      recipientGeneration++;
    }

    if (recipientChanged) {
      const oldCards = Object.values(config.activeCards);
      config.activeCards = {};
      config.recentSettledCards = {};
      config.dmChannelId = undefined;
      config.dmChannelUserId = undefined;
      config.slackUserId = userId;
      const existingTokens = await secretStore.load().catch(() => ({} as SlackTokens));
      const botForRetire = existingTokens.botToken ?? tokenPatch.botToken;
      if (botForRetire) {
        for (const card of oldCards) {
          await updateCardInPlace(
            botForRetire,
            card.channel,
            card.ts,
            buildPausedApprovalCard(card.summary),
          );
        }
      }
    } else if (userId) {
      if (config.slackUserId !== userId) {
        config.dmChannelId = undefined;
        config.dmChannelUserId = undefined;
      }
      config.slackUserId = userId;
    }
    if (connector !== undefined) {
      config.connector = connector || undefined;
    }
    if (boardName !== undefined) {
      config.boardName = boardName || undefined;
    }
    if (boardScope !== undefined) {
      config.boardScope = boardScope || undefined;
    }
    for (const mapping of newMappings) {
      const idx = config.channelMappings.findIndex((m) => m.slackChannel === mapping.slackChannel);
      if (idx >= 0) config.channelMappings[idx] = mapping;
      else config.channelMappings.push(mapping);
    }

    if (tokenPatch.botToken || tokenPatch.appToken) {
      await secretStore.save(tokenPatch);
      if (deleteTokensFile && resolvedTokensFile) {
        rmSync(resolvedTokensFile, { force: true });
      }
    }
    await saveConfig();

    const lines: string[] = ["Saved hq2 Slack configuration."];
    if (userId) lines.push(`- Paired Slack user: ${userId}`);
    if (tokenPatch.botToken) {
      lines.push(`- Bot token: ${redactSlackToken(tokenPatch.botToken)} (${secretStore.describeBackend()})`);
    }
    if (tokenPatch.appToken) {
      lines.push(`- App token: ${redactSlackToken(tokenPatch.appToken)} (${secretStore.describeBackend()})`);
    }
    if (deleteTokensFile && resolvedTokensFile && (tokenPatch.botToken || tokenPatch.appToken)) {
      lines.push(`- Deleted temporary tokens file: ${resolvedTokensFile}`);
    }
    if (connector) lines.push(`- Board sync connector: ${connector}`);
    if (boardName) lines.push(`- Board name: ${boardName}`);
    if (boardScope) lines.push(`- Board scope: ${boardScope}`);
    if (newMappings.length > 0) {
      lines.push(
        `- Mapped channels: ${newMappings.map((m) => `${m.slackChannel} -> ${m.boardChannel}`).join(", ")}`,
      );
    }
    if (digestArg !== undefined) {
      lines.push(
        config.digestEnabled && config.digestTime
          ? `- Daily Needs-You digest: ${config.digestTime}`
          : "- Daily Needs-You digest: off",
      );
    }

    if (scaffoldDir) {
      const effectiveConnector = config.connector ?? "slack/default";
      const scaffold = writeVercelBoardSyncScaffold(scaffoldDir, {
        connector: effectiveConnector,
        mappings: config.channelMappings,
        boardName: config.boardName,
        boardScope: config.boardScope,
      });
      lines.push("");
      lines.push(`Scaffolded Vercel Board <-> Slack sync project in: ${scaffold.targetDir}`);
      lines.push("Next commands after `vercel deploy --prod`:");
      for (const cmd of scaffold.setupCommands) {
        lines.push(`  ${cmd}`);
      }
    }

    await syncSocketConnection();
    const activeTokens = await secretStore.load().catch(() => ({} as SlackTokens));
    if (config.slackUserId && activeTokens.botToken) {
      await reconcilePendingInteractions();
    }
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  async function handleStatusCli(args: string[]): Promise<SlackCliResult> {
    const asJson = args.includes("--json");
    const [tokens, approvalCfg] = await Promise.all([
      secretStore.load(),
      ctx.getPluginApprovalConfig(),
    ]);
    const backend = secretStore.describeBackend();

    const summary = {
      configured: Boolean(config.slackUserId && tokens.botToken && tokens.appToken),
      slackUserId: config.slackUserId ?? null,
      workspaceTeamId: config.workspaceTeamId ?? null,
      hubAppId: config.hubAppId ?? null,
      hubBotUserId: config.hubBotUserId ?? null,
      dmChannelId: config.dmChannelId ?? null,
      socketConnected: socketClient.isConnected(),
      socketRunning: socketClient.isRunning(),
      secretBackend: backend,
      botToken: tokens.botToken ? `present (${backend})` : "not set",
      appToken: tokens.appToken ? `present (${backend})` : "not set",
      configToken: tokens.configRefreshToken || tokens.configAccessToken ? `present (${backend})` : "not set",
      connector: config.connector ?? null,
      boardName: config.boardName ?? null,
      boardScope: config.boardScope ?? null,
      channelMappings: config.channelMappings,
      teamLinks: Object.values(config.teamLinks ?? {}),
      agentIdentities: Object.values(config.agentIdentities ?? {}),
      dmEnabledAgents: Object.values(config.agentIdentities ?? {})
        .filter((a) => a.dmEnabled)
        .map((a) => ({
          agentKey: a.agentKey,
          agentName: a.agentName,
          appId: a.appId ?? null,
          socketConnected: agentDmSockets.get(a.agentKey)?.isConnected() ?? false,
        })),
      privateAssignments: bridge.listLocalAssignmentSummaries(),
      threadBindings: Object.keys(config.threadBindings ?? {}).length,
      digest: {
        enabled: config.digestEnabled,
        time: config.digestTime ?? null,
        lastDigestDate: config.lastDigestDate ?? null,
      },
      approvals: {
        enabled: approvalCfg.enabled,
        teamIds: approvalCfg.teamIds ?? null,
      },
      activeCards: Object.keys(config.activeCards).length,
    };

    if (asJson) {
      return { exitCode: 0, stdout: `${JSON.stringify(summary, null, 2)}\n` };
    }

    const lines = [
      "hq2 Slack Status",
      `  Paired user:   ${summary.slackUserId ?? "not set"}`,
      `  Workspace:     ${summary.workspaceTeamId ?? "not set"}`,
      `  DM channel:    ${summary.dmChannelId ?? "auto-open on first DM"}`,
      `  Bot token:     ${summary.botToken}`,
      `  App token:     ${summary.appToken}`,
      `  Config token:  ${summary.configToken}`,
      `  Socket Mode:   ${summary.socketConnected ? "connected" : summary.socketRunning ? "connecting" : "stopped"}`,
      `  Linked teams:  ${
        summary.teamLinks.length > 0
          ? summary.teamLinks
              .map(
                (l) =>
                  `${l.teamName} <-> ${l.slackChannelName ? `#${l.slackChannelName.replace(/^#/, "")}` : l.slackChannelId} [${l.transport ?? "local_socket"}, ${l.identityMode ?? "hub_only"}${l.pausedAwaitingCloudDisable ? ", paused: awaiting cloud disable" : ""}${l.readiness ? `, ${l.readiness}` : ""}${l.pendingAgentNames && l.pendingAgentNames.length > 0 ? `: pending ${l.pendingAgentNames.join(", ")}` : ""}]`,
              )
              .join(", ")
          : "none"
      }`,
      ...summary.teamLinks
        .filter((l) => Boolean(l.lastCoverageGap))
        .map((l) => `  Catch-up note: ${l.lastCoverageGap}`),
      `  Teammates:     ${
        summary.agentIdentities.length > 0
          ? summary.agentIdentities
              .map(
                (a) =>
                  `@${a.agentName} (${a.status}${a.dmEnabled ? ", DM on" : ""})`,
              )
              .join(", ")
          : "none"
      }`,
      `  Private tasks: ${
        summary.privateAssignments.length > 0
          ? summary.privateAssignments
              .map(
                (a) =>
                  `${a.assignmentId} @${a.agentName} [${a.status}] (${a.slackChannelLabel ?? a.slackChannelId})`,
              )
              .join(", ")
          : "none"
      }`,
      `  Approvals:     ${summary.approvals.enabled ? "on" : "off"}${summary.approvals.teamIds ? ` (teams: ${summary.approvals.teamIds.join(", ") || "none"})` : " (all teams)"}`,
      `  Active cards:  ${summary.activeCards}`,
      `  Digest:        ${summary.digest.enabled && summary.digest.time ? `daily at ${summary.digest.time}` : "off"}${summary.digest.lastDigestDate ? ` (last sent ${summary.digest.lastDigestDate})` : ""}`,
      `  Connector:     ${summary.connector ?? "not set"}`,
      `  Board target:  ${summary.boardName ?? "default (HQ2_BOARD_NAME)"}${summary.boardScope ? ` (scope: ${summary.boardScope})` : ""}`,
      `  Channel maps:  ${
        summary.channelMappings.length > 0
          ? summary.channelMappings.map((m) => `${m.slackChannel} -> ${m.boardChannel}`).join(", ")
          : "none"
      }`,
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  function normalizeTransportArg(raw?: string): SlackBridgeTransport | null {
    const clean = raw?.trim().toLowerCase();
    if (clean === "local" || clean === "local_socket") return "local_socket";
    if (clean === "cloud" || clean === "cloud_sync") return "cloud_sync";
    return null;
  }

  async function handleTransportCli(args: string[]): Promise<SlackCliResult> {
    const boardCh = args[0]?.trim();
    const transport = normalizeTransportArg(args[1]);
    const confirmCloudDisabled = args.includes("--confirm-cloud-disabled");
    if (!boardCh || !transport) {
      throw new Error(
        "Usage: hq2 slack transport <board/channel> <local|local_socket|cloud|cloud_sync> [--confirm-cloud-disabled]",
      );
    }
    const res = await bridge.setChannelTransport(boardCh, transport, { confirmCloudDisabled });
    if (res.transport === "local_socket" && !res.pausedAwaitingCloudDisable) {
      await bridge.replayOutboundBoundThreads();
    }
    const pauseNote = res.pausedAwaitingCloudDisable
      ? " (paused awaiting cloud disable; disable your Vercel cloud sync deployment, then run `hq2 slack transport " +
        res.boardChannel +
        " local --confirm-cloud-disabled`)"
      : "";
    return {
      exitCode: 0,
      stdout: `Set transport for ${res.boardChannel} to ${res.transport}${pauseNote}.\n`,
    };
  }

  async function handleChannelsCli(args: string[]): Promise<SlackCliResult> {
    const action = args[0] ?? "list";
    if (action === "list") {
      if (args.includes("--json")) {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ connector: config.connector ?? null, mappings: config.channelMappings }, null, 2)}\n`,
        };
      }
      if (config.channelMappings.length === 0) {
        return { exitCode: 0, stdout: "No Slack <-> Board channel mappings configured.\n" };
      }
      const lines = config.channelMappings.map((m) => `${m.slackChannel} -> ${m.boardChannel}`);
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    }

    if (action === "add") {
      const slackCh = args[1];
      const boardCh = args[2];
      if (!slackCh || !boardCh) {
        throw new Error("Usage: hq2 x slack channels add <#slack-channel> <board/channel>");
      }
      const mapping = validateChannelMapping(slackCh, boardCh);
      const idx = config.channelMappings.findIndex((m) => m.slackChannel === mapping.slackChannel);
      if (idx >= 0) config.channelMappings[idx] = mapping;
      else config.channelMappings.push(mapping);
      await saveConfig();
      return {
        exitCode: 0,
        stdout: `Added mapping: ${mapping.slackChannel} -> ${mapping.boardChannel}\n`,
      };
    }

    if (action === "remove") {
      const rawSlack = args[1];
      if (!rawSlack) {
        throw new Error("Usage: hq2 x slack channels remove <#slack-channel>");
      }
      const normalized = `#${rawSlack.trim().replace(/^#+/, "").toLowerCase()}`;
      const before = config.channelMappings.length;
      config.channelMappings = config.channelMappings.filter((m) => m.slackChannel !== normalized);
      if (config.channelMappings.length === before) {
        return { exitCode: 0, stdout: `No mapping found for ${normalized}.\n` };
      }
      await saveConfig();
      return { exitCode: 0, stdout: `Removed mapping for ${normalized}.\n` };
    }

    if (action === "transport") {
      return await handleTransportCli(args.slice(1));
    }

    if (action === "scaffold") {
      const targetDir = args[1];
      if (!targetDir) {
        throw new Error(
          "Usage: hq2 x slack channels scaffold <dir> [--connector <slack/...>] [--board-name <name>] [--board-scope <scope>] [--project-name <name>]",
        );
      }
      let connector = config.connector;
      let boardName = config.boardName;
      let boardScope = config.boardScope;
      let projectName: string | undefined;
      for (let i = 2; i < args.length; i++) {
        if (args[i] === "--connector") connector = args[++i];
        else if (args[i] === "--board-name") boardName = args[++i];
        else if (args[i] === "--board-scope") boardScope = args[++i];
        else if (args[i] === "--project-name") projectName = args[++i];
        else throw new Error(`Unknown scaffold option "${args[i]}".`);
      }
      if (!connector) {
        throw new Error(
          "Board sync connector is required. Pass --connector slack/<workspace> or configure via `hq2 x slack setup --connector ...`.",
        );
      }
      const cloudMappings = config.channelMappings.filter(
        (m) => m.transport !== "local_socket",
      );
      const result = writeVercelBoardSyncScaffold(targetDir, {
        connector,
        mappings: cloudMappings,
        projectName,
        boardName,
        boardScope,
      });
      const lines = [
        `Scaffolded Vercel Board <-> Slack sync project in: ${result.targetDir}`,
        `Files written: ${result.writtenFiles.length}`,
        "",
        "Next commands after `vercel deploy --prod`:",
        ...result.setupCommands.map((c) => `  ${c}`),
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    }

    throw new Error(
      "Usage: hq2 x slack channels <add <#slack> <board/channel> | remove <#slack> | list [--json] | scaffold <dir>>",
    );
  }

  async function handleDigestCli(args: string[]): Promise<SlackCliResult> {
    const dryRun = args.includes("--dry-run");
    const pending = await listPermittedDigestItems();
    const card = buildNeedsYouDigestCard(pending, now());

    if (dryRun) {
      const sectionLines = card.blocks
        .map((b) => {
          if (b.type === "header" || b.type === "section") return b.text.text;
          if (b.type === "context") return b.elements.map((e) => e.text).join(" ");
          if (b.type === "divider") return "---";
          return "";
        })
        .filter(Boolean);
      return { exitCode: 0, stdout: `${sectionLines.join("\n")}\n` };
    }

    if (pending.length === 0) {
      return { exitCode: 0, stdout: "No pending items waiting for you.\n" };
    }

    const tokens = await secretStore.load();
    if (!tokens.botToken) {
      throw new Error("Slack bot token is not configured. Run `hq2 x slack setup` first.");
    }
    const targetUser = config.slackUserId;
    const targetGen = recipientGeneration;
    const dmChannel = await ensureDmChannel(tokens.botToken, targetUser, targetGen);
    if (!dmChannel) {
      throw new Error("Slack recipient changed while opening DM channel; please retry.");
    }
    await api.postMessage(tokens.botToken, {
      channel: dmChannel,
      text: card.text,
      blocks: card.blocks,
    });
    return {
      exitCode: 0,
      stdout: `Sent Needs-You digest (${pending.length} waiting) to Slack DM ${dmChannel}.\n`,
    };
  }

  async function handleTestCli(): Promise<SlackCliResult> {
    const tokens = await secretStore.load();
    if (!tokens.botToken) {
      throw new Error("Slack bot token is not configured. Run `hq2 x slack setup` first.");
    }
    if (!config.slackUserId) {
      throw new Error("Paired Slack user ID is not configured. Run `hq2 x slack setup --user <U...>` first.");
    }
    const targetUser = config.slackUserId;
    const targetGen = recipientGeneration;
    const auth = await api.authTest(tokens.botToken);
    const dmChannel = await ensureDmChannel(tokens.botToken, targetUser, targetGen);
    if (!dmChannel) {
      throw new Error("Slack recipient changed while opening DM channel; please retry.");
    }
    await api.postMessage(tokens.botToken, {
      channel: dmChannel,
      text: "hq2 Slack test: connection verified. Single-action phone approvals will appear here.",
    });
    return {
      exitCode: 0,
      stdout: [
        `Slack auth verified (workspace: ${auth.teamName ?? auth.teamId}, bot user: ${auth.userId}).`,
        `Sent test DM to ${config.slackUserId} (channel ${dmChannel}).`,
        `Socket Mode token: ${tokens.appToken ? `present (${secretStore.describeBackend()})` : "not set"}.`,
      ].join("\n") + "\n",
    };
  }

  function handleManifestCli(args: string[]): SlackCliResult {
    let urlOnly = false;
    let appName: string | undefined;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--url-only") urlOnly = true;
      else if (args[i] === "--app-name") appName = args[++i];
      else throw new Error(`Unknown manifest option "${args[i]}".`);
    }
    const manifest = buildSlackAppManifest({ appName });
    const url = buildSlackManifestInstallUrl(manifest);
    if (urlOnly) {
      return { exitCode: 0, stdout: `${url}\n` };
    }
    return {
      exitCode: 0,
      stdout: `2-click install URL:\n${url}\n\nManifest JSON:\n${JSON.stringify(manifest, null, 2)}\n`,
    };
  }

  async function handleLinkCli(args: string[]): Promise<SlackCliResult> {
    const teamTarget = args[0]?.trim();
    const slackChannelId = args[1]?.trim();
    if (!teamTarget || !slackChannelId) {
      throw new Error(
        "Usage: hq2 slack link <team-id-or-name> <slack-channel-id> [--name <#channel>] [--per-agent | --hub-only]",
      );
    }
    let slackChannelName: string | undefined;
    let identityMode: SlackTeamIdentityMode | undefined;
    for (let i = 2; i < args.length; i++) {
      if (args[i] === "--name") slackChannelName = args[++i];
      else if (args[i] === "--per-agent") identityMode = "per_agent";
      else if (args[i] === "--hub-only") identityMode = "hub_only";
      else if (args[i] === "--identity-mode") {
        const modeVal = args[++i]?.trim().toLowerCase();
        if (modeVal !== "hub_only" && modeVal !== "per_agent") {
          throw new Error(`Invalid --identity-mode "${modeVal ?? ""}": expected "hub_only" or "per_agent".`);
        }
        identityMode = modeVal;
      } else throw new Error(`Unknown link option "${args[i]}".`);
    }
    const teams = ctx.listTeams ? await ctx.listTeams() : [];
    const team = teams.find(
      (t) => t.id === teamTarget || t.name.toLowerCase() === teamTarget.toLowerCase(),
    );
    if (!team) {
      throw new Error(`Team "${teamTarget}" not found.`);
    }
    const link = await bridge.linkTeam({
      teamId: team.id,
      teamName: team.name,
      boardChannel: team.boardChannel,
      slackChannelId,
      slackChannelName,
      identityMode,
    });
    await syncSocketConnection();
    return {
      exitCode: 0,
      stdout: `Linked team "${link.teamName}" (${link.boardChannel}) <-> Slack ${link.slackChannelName ? `#${link.slackChannelName.replace(/^#/, "")}` : link.slackChannelId} (${link.slackChannelId}) [${link.identityMode ?? "hub_only"}].\n`,
    };
  }

  async function handleUnlinkCli(args: string[]): Promise<SlackCliResult> {
    const teamTarget = args[0]?.trim();
    if (!teamTarget) {
      throw new Error("Usage: hq2 slack unlink <team-id-or-name> [--delete-apps]");
    }
    const deleteApps = args.includes("--delete-apps");
    const links = Object.values(config.teamLinks ?? {});
    const found = links.find(
      (l) => l.teamId === teamTarget || l.teamName.toLowerCase() === teamTarget.toLowerCase(),
    );
    if (!found) {
      return { exitCode: 0, stdout: `Team "${teamTarget}" is not linked to Slack.\n` };
    }
    await bridge.unlinkTeam(found.teamId, { deleteIdentityApps: deleteApps });
    return {
      exitCode: 0,
      stdout: `Unlinked team "${found.teamName}" from Slack channel ${found.slackChannelId}.\n`,
    };
  }

  async function handlePersonasCli(args: string[]): Promise<SlackCliResult> {
    const action = (args[0] ?? "list").trim().toLowerCase();
    if (action === "list") {
      const list = Object.values(config.agentIdentities ?? {});
      if (args.includes("--json")) {
        return { exitCode: 0, stdout: `${JSON.stringify(list, null, 2)}\n` };
      }
      if (list.length === 0) {
        return { exitCode: 0, stdout: "No Slack teammate identities registered.\n" };
      }
      const lines = list.map(
        (a) =>
          `${a.agentKey}  @${a.agentName}  team=${a.teamName}  status=${a.status}${a.botUserId ? `  user=${a.botUserId}` : ""}${a.appId ? `  app=${a.appId}` : ""}`,
      );
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    }
    if (action === "delete") {
      const target = args[1]?.trim();
      if (!target) {
        throw new Error("Usage: hq2 slack personas delete <agentKey>");
      }
      const deleted = await bridge.deleteAgentIdentity(target);
      return {
        exitCode: 0,
        stdout: deleted
          ? `Deleted Slack teammate identity "${target}".\n`
          : `No Slack teammate identity found for "${target}".\n`,
      };
    }
    if (action === "sync") {
      const agentFilter = args[1] && !args[1].startsWith("-") ? args[1].trim() : undefined;
      if (agentFilter) {
        const queued = await bridge.queuePendingIdentitiesForSync(agentFilter);
        if (queued.length === 0) {
          throw new Error(
            `No active linked-team teammate matched "${agentFilter}". Link a team first or check \`hq2 slack status\`.`,
          );
        }
      } else {
        const teams = ctx.listTeams ? await ctx.listTeams() : [];
        for (const link of Object.values(config.teamLinks ?? {})) {
          const team = teams.find((t) => t.id === link.teamId) ?? {
            id: link.teamId,
            name: link.teamName,
            boardChannel: link.boardChannel,
          };
          await bridge.handleTeamUpdated(team);
        }
        await bridge.queuePendingIdentitiesForSync();
      }
      const cleanFilter = agentFilter?.replace(/^@/, "").toLowerCase();
      const pending = Object.values(config.agentIdentities ?? {}).filter((a) => {
        if (a.status !== "pending_oauth") return false;
        if (!cleanFilter) return true;
        return (
          a.agentKey.toLowerCase() === cleanFilter ||
          a.agentName.trim().toLowerCase() === cleanFilter ||
          a.sessionId?.toLowerCase() === cleanFilter ||
          a.boardProfile?.trim().toLowerCase() === cleanFilter
        );
      });
      if (pending.length === 0) {
        return { exitCode: 0, stdout: "All linked teammates have active Slack identities.\n" };
      }
      return {
        exitCode: 0,
        stdout: [
          `Pending teammate Slack identities (${pending.length}):`,
          ...pending.map((a) => `  - ${a.agentName} (team ${a.teamName}, key ${a.agentKey})`),
          `Run \`hq2 slack personas sync${agentFilter ? ` ${agentFilter}` : ""}\` in an interactive terminal to authorize with 1 click.`,
        ].join("\n") + "\n",
      };
    }
    throw new Error("Usage: hq2 slack personas <list [--json] | sync [<agent>] | delete <agentKey>>");
  }

  async function handleClearTokensCli(): Promise<SlackCliResult> {
    socketClient.stop();
    for (const dmClient of agentDmSockets.values()) {
      dmClient.stop();
    }
    agentDmSockets.clear();
    await secretStore.clear();
    return {
      exitCode: 0,
      stdout: `Cleared stored Slack tokens (${secretStore.describeBackend()}) and disconnected Socket Mode.\n`,
    };
  }

  async function handleDmCli(args: string[]): Promise<SlackCliResult> {
    const action = (args[0] ?? "status").trim().toLowerCase();
    if (action === "status") {
      const asJson = args.includes("--json");
      const targetFilter = args[1] && !args[1].startsWith("-") ? args[1].trim() : undefined;
      const tokens = await secretStore.load();
      const identities = Object.values(config.agentIdentities ?? {}).filter((a) => {
        if (a.status === "deleting") return false;
        if (!targetFilter) return true;
        const clean = targetFilter.replace(/^@/, "").toLowerCase();
        return (
          a.agentKey.toLowerCase() === clean ||
          a.agentName.toLowerCase() === clean ||
          a.sessionId?.toLowerCase() === clean
        );
      });
      const rows = identities.map((a) => ({
        agentKey: a.agentKey,
        agentName: a.agentName,
        teamName: a.teamName,
        appId: a.appId ?? null,
        dmEnabled: Boolean(a.dmEnabled),
        hasAppToken: Boolean(tokens.agentTokens?.[a.agentKey]?.appToken),
        socketConnected: agentDmSockets.get(a.agentKey)?.isConnected() ?? false,
      }));
      if (asJson) {
        return { exitCode: 0, stdout: `${JSON.stringify(rows, null, 2)}\n` };
      }
      if (rows.length === 0) {
        return { exitCode: 0, stdout: "No agent Slack identities found.\n" };
      }
      const lines = rows.map(
        (r) =>
          `@${r.agentName} (${r.agentKey})  dm=${r.dmEnabled ? "enabled" : "disabled"}  socket=${r.socketConnected ? "connected" : r.dmEnabled ? "connecting" : "off"}  app=${r.appId ?? "none"}`,
      );
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    }

    if (action === "enable") {
      const agentRef = args[1]?.trim();
      if (!agentRef) {
        throw new Error(
          "Usage: hq2 slack dm enable <agent> --app-token <xapp-...> [--bot-token <xoxb-...>] [--skip-manifest-update]",
        );
      }
      let appToken: string | undefined;
      let botToken: string | undefined;
      let skipManifestUpdate = false;
      for (let i = 2; i < args.length; i++) {
        const flag = args[i]!;
        if (flag === "--app-token") {
          const val = args[++i];
          if (!val) throw new Error("Missing value for --app-token.");
          appToken = validateAppToken(val);
        } else if (flag === "--bot-token") {
          const val = args[++i];
          if (!val) throw new Error("Missing value for --bot-token.");
          botToken = validateBotToken(val);
        } else if (flag === "--skip-manifest-update") {
          skipManifestUpdate = true;
        } else {
          throw new Error(`Unknown dm enable option "${flag}".`);
        }
      }
      if (!appToken) {
        throw new Error(
          "Enabling 1:1 DM inbox non-interactively requires --app-token <xapp-...> (or run `hq2 slack dm enable <agent>` in an interactive terminal).",
        );
      }
      const updated = await bridge.enableAgentDm({
        agentRef,
        appToken,
        botToken,
        skipManifestUpdate,
      });
      await syncSocketConnection();
      return {
        exitCode: 0,
        stdout: `Enabled 1:1 DM inbox for @${updated.agentName} (reused app ${updated.appId ?? "existing"}). Phone approvals remain strictly on @hq2 Hub DM.\n`,
      };
    }

    if (action === "disable") {
      const agentRef = args[1]?.trim();
      if (!agentRef) {
        throw new Error("Usage: hq2 slack dm disable <agent> [--no-manifest-update]");
      }
      const updateManifest = !args.includes("--no-manifest-update");
      const updated = await bridge.disableAgentDm(agentRef, { updateManifest });
      await syncSocketConnection();
      return {
        exitCode: 0,
        stdout: `Disabled 1:1 DM inbox for @${updated.agentName} (channel identity preserved).\n`,
      };
    }

    throw new Error("Usage: hq2 slack dm <enable <agent> | disable <agent> | status [<agent>] [--json]>");
  }

  async function handleAssignmentsCli(args: string[]): Promise<SlackCliResult> {
    const asJson = args.includes("--json");
    const summaries = bridge.listLocalAssignmentSummaries();
    if (asJson) {
      return { exitCode: 0, stdout: `${JSON.stringify(summaries, null, 2)}\n` };
    }
    if (summaries.length === 0) {
      return { exitCode: 0, stdout: "No private Slack assignments recorded.\n" };
    }
    const lines = summaries.map(
      (a) =>
        `${a.assignmentId}  @${a.agentName}  [${a.status}]  ${a.kind === "dm" ? "DM" : (a.slackChannelLabel ?? a.slackChannelId)}  thread=${a.rootThreadTs}  ${a.deepLink}${a.lastError ? `  (${a.lastError})` : ""}`,
    );
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  async function handleThreadCli(args: string[]): Promise<SlackCliResult> {
    const action = (args[0] ?? "").trim().toLowerCase();
    if (action === "link") {
      const slackChannelId = args[1]?.trim();
      const rootThreadTs = args[2]?.trim();
      const hq2ThreadId = args[3]?.trim();
      if (!slackChannelId || !rootThreadTs || !hq2ThreadId) {
        throw new Error(
          "Usage: hq2 slack thread link <slackChannelId> <rootThreadTs> <boardThreadId>",
        );
      }
      const { binding, drainedCount } = await bridge.bindExistingThread({
        slackChannelId,
        rootThreadTs,
        hq2ThreadId,
      });
      return {
        exitCode: 0,
        stdout: `Linked Slack thread ${binding.slackChannelId}:${binding.rootThreadTs} -> Board thread ${binding.hq2ThreadId} (drained ${drainedCount} pending ${drainedCount === 1 ? "reply" : "replies"}).\n`,
      };
    }
    throw new Error(
      "Usage: hq2 slack thread link <slackChannelId> <rootThreadTs> <boardThreadId>",
    );
  }

  async function handleBackfillCli(args: string[]): Promise<SlackCliResult> {
    const teamTarget = args[0]?.trim();
    if (!teamTarget || teamTarget === "--help" || teamTarget === "-h") {
      return {
        exitCode: teamTarget ? 0 : 1,
        stdout: teamTarget
          ? "Usage: hq2 slack backfill <team> [--limit 10] [--replies 10] [--dry-run] [--threads id1,id2] [--json]\n"
          : undefined,
        stderr: teamTarget
          ? undefined
          : "Usage: hq2 slack backfill <team> [--limit 10] [--replies 10] [--dry-run] [--threads id1,id2] [--json]\n",
      };
    }
    let limit: number | undefined;
    let maxRepliesPerThread: number | undefined;
    let dryRun = false;
    let asJson = false;
    const threadIds: string[] = [];

    for (let i = 1; i < args.length; i++) {
      const flag = args[i]!;
      const nextVal = (): string => {
        const v = args[++i];
        if (v === undefined) throw new Error(`Missing value for "${flag}".`);
        return v;
      };
      if (flag === "--limit") {
        const parsed = Number.parseInt(nextVal(), 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          throw new Error("Invalid --limit: expected a positive integer (1..50).");
        }
        limit = parsed;
      } else if (flag === "--replies" || flag === "--max-replies") {
        const parsed = Number.parseInt(nextVal(), 10);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error(`Invalid ${flag}: expected a non-negative integer.`);
        }
        maxRepliesPerThread = parsed;
      } else if (flag === "--dry-run") {
        dryRun = true;
      } else if (flag === "--json") {
        asJson = true;
      } else if (flag === "--threads") {
        for (const id of nextVal().split(",")) {
          const clean = id.trim();
          if (clean) threadIds.push(clean);
        }
      } else {
        throw new Error(`Unknown backfill option "${flag}".`);
      }
    }

    const res = await bridge.backfillTeam({
      teamId: teamTarget,
      ...(limit !== undefined ? { limit } : {}),
      ...(maxRepliesPerThread !== undefined ? { maxRepliesPerThread } : {}),
      ...(threadIds.length > 0 ? { threadIds } : {}),
      dryRun,
    });

    if (asJson) {
      return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n` };
    }

    const channelLabel = res.slackChannelName
      ? `#${res.slackChannelName.replace(/^#/, "")}`
      : res.slackChannelId;
    if (dryRun) {
      const lines = [
        `Backfill preview for "${res.teamName}" (${res.boardChannel} -> ${channelLabel}):`,
      ];
      if (res.threads.length === 0) {
        lines.push("  (no threads found)");
      } else {
        for (const t of res.threads) {
          const statusTag = t.alreadyBound
            ? " [already bound — skip]"
            : t.skippedReason === "non_exportable"
              ? " [non-exportable — skip]"
              : t.skippedReason === "channel_mismatch"
                ? " [channel mismatch — refused]"
                : t.skippedReason === "not_found"
                  ? " [not found — skip]"
                  : "";
          lines.push(
            `  - ${t.threadId}  @${t.author} (${t.replyCount} ${t.replyCount === 1 ? "reply" : "replies"}): ${t.snippet}${statusTag}`,
          );
        }
      }
      const toBackfill = res.threads.filter((t) => !t.alreadyBound && !t.skippedReason).length;
      lines.push(
        `Summary: ${toBackfill} thread(s) eligible, ${res.skippedAlreadyBound} already bound, ${res.skippedNonExportable} non-exportable.`,
      );
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    }

    const lines = [
      `Backfilled ${res.backfilledThreads} thread(s) (${res.postedMessages} Slack message(s)) for "${res.teamName}" into ${channelLabel}.`,
      `Skipped: ${res.skippedAlreadyBound} already bound, ${res.skippedNonExportable} non-exportable.`,
    ];
    if (res.errors.length > 0) {
      lines.push(`Errors (${res.errors.length}):`);
      for (const e of res.errors) {
        lines.push(`  - ${e.threadId}: ${e.error}`);
      }
    }
    return {
      exitCode: res.errors.length > 0 && res.backfilledThreads === 0 ? 1 : 0,
      stdout: `${lines.join("\n")}\n`,
    };
  }

  async function handleCli(args: string[]): Promise<SlackCliResult> {
    const sub = args[0] ?? "help";
    const rest = args.slice(1);
    try {
      switch (sub) {
        case "setup":
          return await handleSetupCli(rest);
        case "status":
          return await handleStatusCli(rest);
        case "link":
          return await handleLinkCli(rest);
        case "unlink":
          return await handleUnlinkCli(rest);
        case "backfill":
          return await handleBackfillCli(rest);
        case "thread":
          return await handleThreadCli(rest);
        case "personas":
          return await handlePersonasCli(rest);
        case "dm":
          return await handleDmCli(rest);
        case "assignments":
          return await handleAssignmentsCli(rest);
        case "transport":
          return await handleTransportCli(rest);
        case "channels":
          return await handleChannelsCli(rest);
        case "digest":
          return await handleDigestCli(rest);
        case "test":
          return await handleTestCli();
        case "manifest":
          return handleManifestCli(rest);
        case "clear-tokens":
          return await handleClearTokensCli();
        case "help":
        case "--help":
        case "-h":
          return {
            exitCode: 0,
            stdout: [
              "Usage: hq2 slack <subcommand>  (or hq2 x slack <subcommand>)",
              "",
              "Subcommands:",
              "  setup [flags]          Interactive 1-app setup wizard (or flag-based setup)",
              "  status [--json]        Show Slack pairing, linked teams, teammates, Socket Mode, digest & approval status",
              "  link <team> <chId>     Link an hq2 team to a Slack channel (default: single-app Hub-only mode)",
              "  unlink <team>          Unlink an hq2 team from Slack",
              "  backfill <team> [--limit 10] [--replies 10] [--dry-run] [--threads id1,id2]  Backfill existing Board threads into Slack",
              "  thread link <chId> <rootTs> <boardId>  Bind a pre-cutover Slack thread to its existing Board root & drain pending replies",
              "  personas [list|sync [<agent>]|delete <key>]  Manage optional per-agent Slack Identity Apps",
              "  dm <enable|disable|status>   Manage optional per-agent 1:1 DM inboxes (reuses existing Identity App)",
              "  assignments [--json]         List private Slack thread/DM assignments locally",
              "  channels <subcommand>  Legacy Vercel Board <-> Slack sync mappings (add, remove, list, scaffold)",
              "  digest [--dry-run]     Preview or send the Needs-You digest DM now",
              "  test                   Verify Slack tokens with auth.test and send a test DM",
              "  manifest [--url-only]  Print the 2-click Slack App Manifest URL and JSON",
              "  clear-tokens           Delete stored tokens from Keychain/secret file and disconnect Socket Mode",
            ].join("\n") + "\n",
          };
        default:
          return {
            exitCode: 1,
            stderr: `Unknown slack subcommand "${sub}". Run \`hq2 slack help\` for usage.\n`,
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        stderr: `${redactSecretsInText(msg)}\n`,
      };
    }
  }

  function registerPluginRpcs(): void {
    if (!ctx.registerRpc) return;

    ctx.registerRpc("slack.getState", async () => {
      const [tokens, approvalCfg] = await Promise.all([
        secretStore.load(),
        ctx.getPluginApprovalConfig(),
      ]);
      return {
        configured: Boolean(config.slackUserId && tokens.botToken && tokens.appToken),
        slackUserId: config.slackUserId ?? null,
        workspaceTeamId: config.workspaceTeamId ?? null,
        hubAppId: config.hubAppId ?? null,
        hubBotUserId: config.hubBotUserId ?? null,
        hubBotId: config.hubBotId ?? null,
        dmChannelId: config.dmChannelId ?? null,
        socketConnected: socketClient.isConnected(),
        socketRunning: socketClient.isRunning(),
        secretBackend: secretStore.describeBackend(),
        hasBotToken: Boolean(tokens.botToken),
        hasAppToken: Boolean(tokens.appToken),
        hasConfigToken: Boolean(tokens.configRefreshToken || tokens.configAccessToken),
        configTokenExpiresAt: tokens.configTokenExpiresAt ?? null,
        connector: config.connector ?? null,
        channelMappings: config.channelMappings,
        teamLinks: Object.values(config.teamLinks ?? {}),
        agentIdentities: Object.values(config.agentIdentities ?? {}),
        privateAssignments: bridge.listLocalAssignmentSummaries(),
        agentDmSockets: Object.fromEntries(
          [...agentDmSockets.entries()].map(([k, client]) => [
            k,
            { connected: client.isConnected(), running: client.isRunning() },
          ]),
        ),
        pairingChallenge: config.pairingChallenge
          ? {
              code: config.pairingChallenge.code,
              expiresAt: config.pairingChallenge.expiresAt,
              candidate: config.pairingChallenge.candidate ?? null,
            }
          : null,
        approvals: approvalCfg,
      };
    });

    ctx.registerRpc("slack.saveHubSetup", async (raw) => {
      const p = (raw ?? {}) as {
        botToken?: string;
        appToken?: string;
        configAccessToken?: string;
        configRefreshToken?: string;
        configTokenExpiresAt?: number;
        workspaceTeamId?: string;
        hubAppId?: string;
        hubBotUserId?: string;
        hubBotId?: string;
        slackUserId?: string;
        dmChannelId?: string;
      };
      const tokensPatch: SlackTokens = {};
      if (p.botToken) tokensPatch.botToken = p.botToken;
      if (p.appToken) tokensPatch.appToken = p.appToken;
      if (p.configAccessToken) tokensPatch.configAccessToken = p.configAccessToken;
      if (p.configRefreshToken) tokensPatch.configRefreshToken = p.configRefreshToken;
      if (typeof p.configTokenExpiresAt === "number") {
        tokensPatch.configTokenExpiresAt = p.configTokenExpiresAt;
      }
      await bridge.saveHubSecretsAndMetadata({
        tokens: Object.keys(tokensPatch).length > 0 ? tokensPatch : undefined,
        workspaceTeamId: p.workspaceTeamId,
        hubAppId: p.hubAppId,
        hubBotUserId: p.hubBotUserId,
        hubBotId: p.hubBotId,
        slackUserId: p.slackUserId,
        dmChannelId: p.dmChannelId,
      });
      await syncSocketConnection();
      return { ok: true, secretBackend: secretStore.describeBackend() };
    });

    ctx.registerRpc("slack.startPairingChallenge", async () => {
      const challenge = await bridge.startPairingChallenge();
      await syncSocketConnection();
      return challenge;
    });

    ctx.registerRpc("slack.getPairingChallenge", async () => {
      const ch = config.pairingChallenge;
      if (!ch) return null;
      return {
        code: ch.code,
        expiresAt: ch.expiresAt,
        expired: now() > ch.expiresAt,
        candidate: ch.candidate ?? null,
      };
    });

    ctx.registerRpc("slack.confirmPairing", async (raw) => {
      const p = (raw ?? {}) as
        | { mode: "oauth"; userId: string; teamId?: string }
        | {
            mode: "challenge";
            expectedCode?: string;
            expectedUserId?: string;
            expectedTeamId?: string;
          };
      const oldCards = Object.values(config.activeCards);
      const prevUser = config.slackUserId;
      const result = await bridge.confirmPairing(p);
      if (prevUser !== result.slackUserId) {
        recipientGeneration++;
      }
      if (result.recipientChanged) {
        config.activeCards = {};
        config.recentSettledCards = {};
        await saveConfig();
        const existingTokens = await secretStore.load().catch(() => ({} as SlackTokens));
        if (existingTokens.botToken && oldCards.length > 0) {
          for (const card of oldCards) {
            await updateCardInPlace(
              existingTokens.botToken,
              card.channel,
              card.ts,
              buildPausedApprovalCard(card.summary),
            );
          }
        }
      }
      await syncSocketConnection();
      const activeTokens = await secretStore.load().catch(() => ({} as SlackTokens));
      if (config.slackUserId && activeTokens.botToken) {
        await reconcilePendingInteractions();
      }
      return result;
    });

    ctx.registerRpc("slack.linkTeam", async (raw) => {
      const p = raw as {
        teamId: string;
        teamName: string;
        boardChannel: string;
        slackChannelId: string;
        slackChannelName?: string;
        transport?: SlackBridgeTransport;
        identityMode?: SlackTeamIdentityMode;
        pausedAwaitingCloudDisable?: boolean;
        confirmCloudDisabled?: boolean;
      };
      const link = await bridge.linkTeam(p);
      await syncSocketConnection();
      return link;
    });

    ctx.registerRpc("slack.setTeamIdentityMode", async (raw) => {
      const p = (raw ?? {}) as { teamId: string; identityMode: SlackTeamIdentityMode };
      const mode: SlackTeamIdentityMode =
        p.identityMode === "per_agent" ? "per_agent" : "hub_only";
      return await bridge.setTeamIdentityMode(String(p.teamId ?? ""), mode);
    });

    ctx.registerRpc("slack.queuePersonasSync", async (raw) => {
      const p = (raw ?? {}) as { agentRef?: string };
      return await bridge.queuePendingIdentitiesForSync(
        typeof p.agentRef === "string" && p.agentRef.trim() ? p.agentRef.trim() : undefined,
      );
    });

    ctx.registerRpc("slack.backfillTeam", async (raw) => {
      const p = (raw ?? {}) as {
        teamId: string;
        limit?: number;
        maxRepliesPerThread?: number;
        threadIds?: string[];
        dryRun?: boolean;
        delayMs?: number;
      };
      return await bridge.backfillTeam({
        teamId: String(p.teamId ?? ""),
        ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        ...(typeof p.maxRepliesPerThread === "number"
          ? { maxRepliesPerThread: p.maxRepliesPerThread }
          : {}),
        ...(Array.isArray(p.threadIds)
          ? { threadIds: p.threadIds.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(typeof p.dryRun === "boolean" ? { dryRun: p.dryRun } : {}),
        ...(typeof p.delayMs === "number" ? { delayMs: p.delayMs } : {}),
      });
    });

    ctx.registerRpc("slack.setChannelTransport", async (raw) => {
      const p = raw as {
        boardChannel: string;
        transport: SlackBridgeTransport;
        confirmCloudDisabled?: boolean;
      };
      const res = await bridge.setChannelTransport(String(p?.boardChannel ?? ""), p.transport, {
        confirmCloudDisabled: Boolean(p?.confirmCloudDisabled),
      });
      if (res.transport === "local_socket" && !res.pausedAwaitingCloudDisable) {
        await bridge.replayOutboundBoundThreads();
      }
      return res;
    });

    ctx.registerRpc("slack.unlinkTeam", async (raw) => {
      const p = raw as { teamId: string; deleteIdentityApps?: boolean };
      const removed = await bridge.unlinkTeam(p.teamId, {
        deleteIdentityApps: Boolean(p.deleteIdentityApps),
      });
      return { ok: removed };
    });

    ctx.registerRpc("slack.registerAgentIdentity", async (raw) => {
      const p = raw as {
        agentKey?: string;
        sessionId?: string;
        teamId: string;
        teamName: string;
        agentName: string;
        boardProfile?: string;
        appId?: string;
        clientId?: string;
        botUserId?: string;
        botId?: string;
        botToken: string;
        appToken?: string;
        status?: "installed_needs_invite" | "active";
        joinedChannelIds?: string[];
      };
      return await bridge.registerActiveAgentIdentity(p);
    });

    ctx.registerRpc("slack.markAgentJoined", async (raw) => {
      const p = raw as { agentKey: string; channelId: string };
      return await bridge.markAgentIdentityJoined(String(p?.agentKey ?? ""), String(p?.channelId ?? ""));
    });

    ctx.registerRpc("slack.markAgentBlocked", async (raw) => {
      const p = raw as {
        agentKey?: string;
        sessionId?: string;
        teamId: string;
        teamName: string;
        agentName: string;
        boardProfile?: string;
        status: "app_limit_reached" | "admin_approval_required";
        error?: string;
      };
      return await bridge.markAgentIdentityBlocked(p);
    });

    ctx.registerRpc("slack.getTeamReadiness", async (raw) => {
      const p = raw as { teamId: string };
      return bridge.computeTeamReadiness(String(p?.teamId ?? ""));
    });

    ctx.registerRpc("slack.replayOutbound", async () => {
      await bridge.replayOutboundBoundThreads();
      return { ok: true };
    });

    ctx.registerRpc("slack.deleteAgentIdentity", async (raw) => {
      const p = raw as { agentKey: string };
      const deleted = await bridge.deleteAgentIdentity(String(p?.agentKey ?? ""));
      return { ok: deleted };
    });

    ctx.registerRpc("slack.listChannels", async () => {
      const tokens = await secretStore.load();
      if (!tokens.botToken) {
        throw new Error("Slack bot token is not configured.");
      }
      return await api.listChannels(tokens.botToken);
    });

    ctx.registerRpc("slack.createChannel", async (raw) => {
      const p = raw as { name: string; isPrivate?: boolean };
      const tokens = await secretStore.load();
      if (!tokens.botToken) {
        throw new Error("Slack bot token is not configured.");
      }
      return await api.createChannel(tokens.botToken, {
        name: String(p?.name ?? ""),
        isPrivate: p?.isPrivate !== false,
      });
    });

    ctx.registerRpc("slack.joinChannel", async (raw) => {
      const p = raw as { channelId: string };
      const tokens = await secretStore.load();
      if (!tokens.botToken) {
        throw new Error("Slack bot token is not configured.");
      }
      return await api.joinChannel(tokens.botToken, String(p?.channelId ?? ""));
    });

    ctx.registerRpc("slack.inviteUsers", async (raw) => {
      const p = raw as { channelId: string; userIds: string[] };
      const tokens = await secretStore.load();
      if (!tokens.botToken) {
        throw new Error("Slack bot token is not configured.");
      }
      return await api.inviteUsers(tokens.botToken, String(p?.channelId ?? ""), p?.userIds ?? []);
    });

    ctx.registerRpc("slack.savePendingAgentApp", async (raw) => {
      const p = raw as Parameters<typeof bridge.savePendingAgentApp>[0];
      return await bridge.savePendingAgentApp(p);
    });

    ctx.registerRpc("slack.getPendingAgentClientSecret", async (raw) => {
      const p = raw as { agentKey: string };
      const clientSecret = await bridge.getPendingAgentClientSecret(String(p?.agentKey ?? ""));
      return { clientSecret: clientSecret ?? null };
    });

    ctx.registerRpc("slack.createIdentityApp", async (raw) => {
      const p = raw as { manifest: import("./manifest.js").SlackAppManifest };
      const configToken = await bridge.getValidConfigAccessToken();
      if (!configToken) {
        throw new Error("Slack App Configuration token is not stored.");
      }
      return await api.createAppFromManifest(configToken, p.manifest);
    });

    ctx.registerRpc("slack.updateIdentityApp", async (raw) => {
      const p = raw as { appId: string; manifest: import("./manifest.js").SlackAppManifest };
      const configToken = await bridge.getValidConfigAccessToken();
      if (!configToken) {
        throw new Error("Slack App Configuration token is not stored.");
      }
      return await api.updateAppManifest(configToken, String(p?.appId ?? ""), p.manifest);
    });

    ctx.registerRpc("slack.sendTestDm", async () => {
      return await handleTestCli();
    });

    ctx.registerRpc("slack.bindThread", async (raw) => {
      const p = raw as { slackChannelId: string; rootThreadTs: string; hq2ThreadId: string };
      return await bridge.bindExistingThread({
        slackChannelId: String(p?.slackChannelId ?? ""),
        rootThreadTs: String(p?.rootThreadTs ?? ""),
        hq2ThreadId: String(p?.hq2ThreadId ?? ""),
      });
    });

    ctx.registerRpc("slack.catchUp", async () => {
      await bridge.catchUpLinkedChannels();
      return { ok: true };
    });

    ctx.registerRpc("slack.deliverAssignmentVerdict", async (raw) => {
      const p = (raw ?? {}) as {
        assignmentId: string;
        sessionId?: string;
        text: string;
        deliveryId?: string;
      };
      return await bridge.deliverPrivateAssignmentVerdict({
        assignmentId: String(p.assignmentId ?? ""),
        sessionId: typeof p.sessionId === "string" ? p.sessionId : undefined,
        text: String(p.text ?? ""),
        deliveryId: typeof p.deliveryId === "string" ? p.deliveryId : undefined,
      });
    });

    ctx.registerRpc("slack.listAssignments", async () => {
      return bridge.listLocalAssignmentSummaries();
    });

    ctx.registerRpc("slack.retryAssignmentVerdict", async (raw) => {
      const p = (raw ?? {}) as { deliveryId: string };
      return await bridge.reconcilePendingVerdict(String(p?.deliveryId ?? ""), {
        allowRetryIfAbsent: true,
        forceRetry: true,
      });
    });

    ctx.registerRpc("slack.verifyAgentDmGrants", async (raw) => {
      const p = (raw ?? {}) as { agentKey?: string; agentRef?: string; botToken?: string };
      return await bridge.verifyAgentDmGrants(
        String(p?.agentKey ?? p?.agentRef ?? ""),
        typeof p?.botToken === "string" ? p.botToken : undefined,
      );
    });

    ctx.registerRpc("slack.enableAgentDm", async (raw) => {
      const p = (raw ?? {}) as {
        agentRef: string;
        appToken: string;
        botToken?: string;
        redirectUrls?: string[];
        skipManifestUpdate?: boolean;
        verifiedDmScopes?: boolean;
      };
      const updated = await bridge.enableAgentDm({
        agentRef: String(p.agentRef ?? ""),
        appToken: String(p.appToken ?? ""),
        botToken: typeof p.botToken === "string" ? p.botToken : undefined,
        redirectUrls: Array.isArray(p.redirectUrls) ? p.redirectUrls : undefined,
        skipManifestUpdate: Boolean(p.skipManifestUpdate),
        verifiedDmScopes: Boolean(p.verifiedDmScopes),
      });
      await syncSocketConnection();
      return updated;
    });

    ctx.registerRpc("slack.disableAgentDm", async (raw) => {
      const p = (raw ?? {}) as { agentRef: string; updateManifest?: boolean };
      const updated = await bridge.disableAgentDm(String(p.agentRef ?? ""), {
        updateManifest: p.updateManifest !== false,
      });
      await syncSocketConnection();
      return updated;
    });
  }

  function finishStartupApprovalReconciliation(): void {
    startupApprovalsReconciled = true;
    releaseApprovals();
    if (queuedStartupApprovalEvents === 0) startupApprovalQueue = null;
  }

  async function runStartupRecovery(): Promise<void> {
    try {
      await reconcilePendingInteractions();
    } finally {
      finishStartupApprovalReconciliation();
    }
    if (config.slackUserId && Object.keys(config.teamLinks ?? {}).length > 0) {
      await bridge.catchUpLinkedChannels();
      return;
    }
    if (Object.keys(config.inboundDeliveries ?? {}).length > 0) {
      await bridge.drainInboundInbox({ includeUncertain: true });
    }
    if (
      Object.keys(config.threadBindings ?? {}).length > 0 ||
      Object.keys(config.pendingThreadMaterializations ?? {}).length > 0
    ) {
      await bridge.replayOutboundBoundThreads();
    }
    if (Object.keys(config.pendingOutboundVerdicts ?? {}).length > 0) {
      await bridge.reconcileUncertainVerdicts();
    }
  }

  async function activate(options?: { awaitStartupRecovery?: boolean }): Promise<void> {
    const rawStored = await ctx.storage.get(CONFIG_STORAGE_KEY);
    config = normalizeConfig(rawStored);

    // Persist any legacy teamLinks whose `identityMode` was inferred as `"per_agent"` on upgrade
    const rawTeamLinks =
      rawStored && typeof rawStored === "object" && !Array.isArray(rawStored)
        ? ((rawStored as Record<string, unknown>).teamLinks as
            | Record<string, Record<string, unknown>>
            | undefined)
        : undefined;
    const inferredLegacyMode = Object.entries(config.teamLinks ?? {}).some(
      ([k, link]) =>
        link.identityMode === "per_agent" && rawTeamLinks?.[k]?.identityMode !== "per_agent",
    );
    if (inferredLegacyMode) {
      await saveConfig();
    }

    startupApprovalsReconciled = false;
    startupApprovalQueue = new Promise<void>((resolve) => {
      releaseApprovals = resolve;
    });
    unsubscribeEvents = ctx.onSessionEvent(async (event) => {
      await handleEvent(event);
    });

    ctx.handleCli("slack", async (args) => await handleCli(args));
    registerPluginRpcs();

    try {
      await bridge.syncLocalAssignmentsToHost();
      await syncSocketConnection();
    } catch (err) {
      finishStartupApprovalReconciliation();
      throw err;
    }

    const recovery = runStartupRecovery();
    if (options?.awaitStartupRecovery === false) {
      // hq2 gives a plugin 10 s to activate and stops routing events and host calls to
      // it when that runs out. Catch-up posts one Slack message per missed reply, so a
      // backlog can take much longer than that; run it after activation instead.
      void recovery.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.log(`Slack startup catch-up error: ${redactSecretsInText(msg)}`);
      });
    } else {
      await recovery;
    }

    const intervalMs = Math.max(50, deps?.digestCheckIntervalMs ?? 60_000);
    digestTimer = setInterval(() => {
      void checkAndSendDailyDigest().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.log(`Slack daily digest error: ${redactSecretsInText(msg)}`);
      });
    }, intervalMs);
    if (typeof (digestTimer as { unref?: () => void }).unref === "function") {
      (digestTimer as { unref: () => void }).unref();
    }
  }

  async function dispose(): Promise<void> {
    if (digestTimer) {
      clearInterval(digestTimer);
      digestTimer = null;
    }
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    socketClient.stop();
    for (const dmClient of agentDmSockets.values()) {
      dmClient.stop();
    }
    agentDmSockets.clear();
  }

  return {
    activate,
    dispose,
    handleEvent,
    handleInteractive,
    handleEventsApi: (payload) => bridge.handleEventsApi(payload),
    handleAgentDmEventsApi: (agentKey, payload) => bridge.handleAgentDmEventsApi(agentKey, payload),
    deliverPrivateAssignmentVerdict: (params) => bridge.deliverPrivateAssignmentVerdict(params),
    listLocalAssignmentSummaries: () => bridge.listLocalAssignmentSummaries(),
    catchUpLinkedChannels: () => bridge.catchUpLinkedChannels(),
    replayOutboundBoundThreads: () => bridge.replayOutboundBoundThreads(),
    reconcilePendingInteractions,
    checkAndSendDailyDigest,
    handleCli,
    getConfig: () => config,
    isSocketConnected: () => socketClient.isConnected(),
    isAgentDmSocketConnected: (agentKey: string) =>
      agentDmSockets.get(agentKey)?.isConnected() ?? false,
    bridge,
  };
}

export default defineServerPlugin(async (ctx) => {
  const runtime = createSlackPluginRuntime(ctx);
  await runtime.activate({ awaitStartupRecovery: false });
  return () => runtime.dispose();
});
