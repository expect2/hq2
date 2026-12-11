import { createHash, randomBytes } from "node:crypto";
import { buildIdentityAppManifest } from "./manifest.js";
import { clearAgentTokenFromStore, redactSecretsInText, type SlackSecretStore } from "./secrets.js";
import {
  SlackApiClient,
  SlackApiError,
  type SlackEventBody,
  type SlackEventsApiPayload,
  type SlackHistoryMessage,
} from "./socket-mode.js";
import type {
  SlackAgentIdentity,
  SlackAgentIdentityStatus,
  SlackAgentSessionInfo,
  SlackBackfillResult,
  SlackBackfillThreadPreview,
  SlackBoardMessage,
  SlackBoardThreadSummary,
  SlackBridgeTransport,
  SlackInboundDelivery,
  SlackInboundDeliveryStatus,
  SlackLocalAssignmentSummary,
  SlackOutboundDelivery,
  SlackPendingOutboundVerdict,
  SlackPendingThreadMaterialization,
  SlackPluginConfig,
  SlackPluginHostContext,
  SlackPrivateAssignment,
  SlackPrivateAssignmentStatus,
  SlackTeamIdentityMode,
  SlackTeamLink,
  SlackThreadBinding,
  SlackTokens,
} from "./types.js";

export const MAX_THREAD_BINDINGS = 500;
export const MAX_PROCESSED_SLACK_EVENTS = 1_000;
export const MAX_INBOUND_DELIVERIES = 1_000;
export const MAX_OUTBOUND_DELIVERIES = 1_000;
/** Legacy export retained for compatibility; unretired IDs are never silently truncated. */
export const MAX_DELIVERED_AFTER_WATERMARK_IDS = 2_000;
/** Compact `deliveredAfterWatermarkIds` against verified ordered Board history every N live deliveries. */
export const WATERMARK_COMPACT_THRESHOLD = 250;
export const MAX_PRIVATE_ASSIGNMENTS = 500;
export const MAX_PENDING_OUTBOUND_VERDICTS = 500;
export const PAIRING_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_CATCHUP_PAGES = 25;

export const BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE =
  "Bounded reconnect catch-up recovers all unseen channel messages and replies in tracked threads, but cannot discover a brand-new first mention inside a previously untracked older thread. Re-mention @agent in that thread if a reply was missed.";

export const UNBOUND_PRE_CUTOVER_NOTICE_PREFIX = "Unbound pre-cutover Slack thread ";

export function formatUnboundPreCutoverThreadNotice(
  slackChannelId: string,
  rootThreadTs: string,
  replyTs: string,
): string {
  return `${UNBOUND_PRE_CUTOVER_NOTICE_PREFIX}${slackChannelId}:${rootThreadTs} has pending reply (${replyTs}). Link it to its existing Board root with: hq2 slack thread link ${slackChannelId} ${rootThreadTs} <boardThreadId>`;
}

export function isUnboundPreCutoverCoverageGap(notice?: string): boolean {
  return Boolean(notice && notice.startsWith(UNBOUND_PRE_CUTOVER_NOTICE_PREFIX));
}

export const SAFE_DM_PAIRING_HINT =
  "To pair this Slack account with hq2, run `hq2 slack setup` in your terminal and DM your single-use pairing code here.";

export function isMessageNonExportable(
  message: SlackBoardMessage,
  exportable?: boolean,
): boolean {
  if (exportable === false || message.noSync === true) return true;
  if (message.labels?.no_sync === "true" || message.labels?.hq2_no_sync === "true") {
    return true;
  }
  const profile = message.by?.profile?.trim().toLowerCase();
  if (profile === "hq2" && /^\[quota(?:\s+warning)?\]/i.test(message.text.trim())) {
    return true;
  }
  return false;
}

const DEFINITE_DELIVERY_UNAVAILABLE_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "channel_is_archived",
  "account_inactive",
  "invalid_auth",
  "token_revoked",
  "not_authed",
  "missing_scope",
]);

const IGNORED_MESSAGE_SUBTYPES = new Set([
  "bot_message",
  "message_changed",
  "message_deleted",
  "channel_join",
  "channel_leave",
  "group_join",
  "group_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
]);

export function makeAgentIdentityKey(teamId: string, agentName: string): string {
  return `${teamId.trim()}:${agentName.trim().toLowerCase()}`;
}

export function makeThreadBindingKey(slackChannelId: string, rootThreadTs: string): string {
  return `${slackChannelId.trim()}:${rootThreadTs.trim()}`;
}

export function makePrivateAssignmentId(
  workspaceTeamId: string,
  slackChannelId: string,
  rootThreadTs: string,
): string {
  const key = `${workspaceTeamId.trim()}:${slackChannelId.trim()}:${rootThreadTs.trim()}`;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `priv_${hash}`;
}

export function buildSlackAssignmentDeepLink(
  workspaceTeamId: string,
  slackChannelId: string,
  rootThreadTs?: string,
): string {
  const cleanChannel = slackChannelId.trim();
  const cleanTs = rootThreadTs?.trim();
  if (cleanChannel && cleanTs) {
    // Exact Slack thread permalink (`p` + ts without dot) so separate private assignments
    // in the same channel open their exact distinct thread!
    const compactTs = cleanTs.replace(".", "");
    return `https://slack.com/archives/${encodeURIComponent(cleanChannel)}/p${encodeURIComponent(compactTs)}`;
  }
  const params = new URLSearchParams();
  params.set("channel", cleanChannel);
  if (workspaceTeamId.trim()) {
    params.set("team", workspaceTeamId.trim());
  }
  return `https://slack.com/app_redirect?${params.toString()}`;
}

export function normalizeVerdictText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function hashVerdictText(text: string): string {
  return createHash("sha256").update(normalizeVerdictText(text)).digest("hex").slice(0, 24);
}

const PRIVATE_ASIDE_PREFIX_RE = /^\s*!aside(?:\s|$)/i;
const PRIVATE_MUTE_COMMAND_RE =
  /^(?:please\s+)?(?:leave\s+this\s+thread|leave\s+thread|mute(?:\s+this\s+thread)?|stand\s+down|stop\s+listening)[.!]?$/i;

export interface PrivateAddressingDecision {
  action: "wake" | "mute" | "ignore";
  reason: string;
  targetIdentity?: SlackAgentIdentity;
  targetSession?: SlackAgentSessionInfo;
  resumed?: boolean;
  /** Non-paired human who spoke in an active private thread (tracked for multi-human quiet side-chatter). */
  recordHumanUserId?: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure pre-reaction addressing gate evaluated BEFORE adding any 👀 reaction or waking an agent.
 * Enforces:
 * - Zero wakes and zero reactions on `!aside`, `<@U_OTHER>`, multi-human side chatter, and muted threads.
 * - Explicit mute (`"@agent leave this thread"`, `"leave this thread"`, `"mute"`, `"stand down"`) persists muted state.
 * - Explicit agent mention (`<@U_AGENT>` or `@agentName`) always wakes and resumes muted threads in place.
 * - Plain follow-ups in an active 1-human thread wake the assigned agent.
 */
export function evaluatePrivateAddressingGate(params: {
  text: string;
  userId: string;
  pairedUserId?: string;
  assignment?: SlackPrivateAssignment;
  hubBotUserId?: string;
  agentIdentities: Record<string, SlackAgentIdentity>;
  sessions: SlackAgentSessionInfo[];
  isDm?: boolean;
  dmAgentIdentity?: SlackAgentIdentity;
}): PrivateAddressingDecision {
  const text = params.text.trim();
  const isPairedOperator = Boolean(params.pairedUserId && params.userId === params.pairedUserId);

  // 1. `!aside` prefix is ALWAYS ignored (zero wakes, zero reactions)
  if (PRIVATE_ASIDE_PREFIX_RE.test(text)) {
    return { action: "ignore", reason: "aside" };
  }

  // Index known agent identities by botUserId and normalized name/profile
  const identities = Object.values(params.agentIdentities).filter((id) => id.status !== "deleting");
  const identityByBotUserId = new Map<string, SlackAgentIdentity>();
  for (const id of identities) {
    if (id.botUserId?.trim()) {
      identityByBotUserId.set(id.botUserId.trim(), id);
    }
  }
  const activeSessions = params.sessions.filter(
    (s) => s.kind !== "assistant" && s.kind !== "work",
  );

  // Scan Slack `<@U...>` user mentions
  const mentionedIdentities: SlackAgentIdentity[] = [];
  let hasOtherUserMention = false;
  const userMentionRe = /<@([UW][A-Z0-9_]+)(?:\|[^>]+)?>/g;
  let m: RegExpExecArray | null;
  while ((m = userMentionRe.exec(text)) !== null) {
    const uid = m[1]!;
    if (params.hubBotUserId && uid === params.hubBotUserId) continue;
    const matchedId = identityByBotUserId.get(uid);
    if (matchedId) {
      if (!mentionedIdentities.some((x) => x.agentKey === matchedId.agentKey)) {
        mentionedIdentities.push(matchedId);
      }
    } else {
      hasOtherUserMention = true;
    }
  }

  // Scan plain `@name` mentions (for unlinked channels where Identity App may not be invited yet)
  const mentionedSessionsByName: SlackAgentSessionInfo[] = [];
  let hasUnknownPlainMention = false;
  const plainMentionRe = /(?:^|[\s(])@([a-z0-9][a-z0-9_-]{0,48})\b/gi;
  while ((m = plainMentionRe.exec(text)) !== null) {
    const handle = m[1]!.toLowerCase();
    if (handle === "hq2" || handle === "here" || handle === "channel" || handle === "everyone") {
      continue;
    }
    const idMatch = identities.find(
      (id) =>
        id.agentName.trim().toLowerCase() === handle ||
        id.boardProfile?.trim().toLowerCase() === handle,
    );
    if (idMatch) {
      if (!mentionedIdentities.some((x) => x.agentKey === idMatch.agentKey)) {
        mentionedIdentities.push(idMatch);
      }
      continue;
    }
    const sessMatch = activeSessions.find(
      (s) =>
        s.name.trim().toLowerCase() === handle ||
        s.boardProfile?.trim().toLowerCase() === handle,
    );
    if (sessMatch) {
      if (!mentionedSessionsByName.some((x) => x.id === sessMatch.id)) {
        mentionedSessionsByName.push(sessMatch);
      }
      continue;
    }
    hasUnknownPlainMention = true;
  }

  const resolveSessionForIdentity = (
    identity?: SlackAgentIdentity,
  ): SlackAgentSessionInfo | undefined => {
    if (!identity) return undefined;
    if (identity.sessionId) {
      const exact = activeSessions.find((s) => s.id === identity.sessionId);
      if (exact) return exact;
    }
    return (
      activeSessions.find(
        (s) =>
          s.teamId === identity.teamId &&
          s.name.trim().toLowerCase() === identity.agentName.trim().toLowerCase(),
      ) ??
      activeSessions.find(
        (s) => s.name.trim().toLowerCase() === identity.agentName.trim().toLowerCase(),
      )
    );
  };

  const assignment = params.assignment;
  const assignedIdentity = assignment?.agentKey
    ? params.agentIdentities[assignment.agentKey]
    : params.dmAgentIdentity;
  const assignedSession = assignment
    ? activeSessions.find((s) => s.id === assignment.targetSessionId) ??
      resolveSessionForIdentity(assignedIdentity)
    : resolveSessionForIdentity(params.dmAgentIdentity);

  const isIdentityForAssignment = (id: SlackAgentIdentity): boolean => {
    if (!assignment) return false;
    if (assignedIdentity && id.agentKey === assignedIdentity.agentKey) return true;
    if (id.sessionId && id.sessionId === assignment.targetSessionId) return true;
    if (id.agentName.trim().toLowerCase() === assignment.agentName.trim().toLowerCase()) return true;
    return false;
  };
  const isSessionForAssignment = (s: SlackAgentSessionInfo): boolean => {
    if (!assignment) return false;
    return (
      s.id === assignment.targetSessionId ||
      s.name.trim().toLowerCase() === assignment.agentName.trim().toLowerCase()
    );
  };

  const explicitlyMentionsAssignedAgent = Boolean(
    mentionedIdentities.some(isIdentityForAssignment) ||
      mentionedSessionsByName.some(isSessionForAssignment) ||
      (params.dmAgentIdentity &&
        mentionedIdentities.some((id) => id.agentKey === params.dmAgentIdentity!.agentKey)),
  );
  const mentionsOtherAgent = Boolean(
    assignment &&
      (mentionedIdentities.some((id) => !isIdentityForAssignment(id)) ||
        mentionedSessionsByName.some((s) => !isSessionForAssignment(s))),
  );

  // Strip mentions of hub + assigned agent to test explicit mute commands
  const stripAgentMentionsForMute = (raw: string): string => {
    let cleaned = raw;
    if (params.hubBotUserId) {
      cleaned = cleaned.replace(
        new RegExp(`<@${escapeRegExp(params.hubBotUserId)}(?:\\|[^>]+)?>`, "g"),
        "",
      );
    }
    const botIds = new Set<string>();
    const names = new Set<string>();
    if (assignedIdentity?.botUserId) botIds.add(assignedIdentity.botUserId);
    if (assignedIdentity?.agentName) names.add(assignedIdentity.agentName);
    if (assignedIdentity?.boardProfile) names.add(assignedIdentity.boardProfile);
    if (assignment?.agentName) names.add(assignment.agentName);
    if (params.dmAgentIdentity?.botUserId) botIds.add(params.dmAgentIdentity.botUserId);
    if (params.dmAgentIdentity?.agentName) names.add(params.dmAgentIdentity.agentName);
    for (const bid of botIds) {
      cleaned = cleaned.replace(new RegExp(`<@${escapeRegExp(bid)}(?:\\|[^>]+)?>`, "g"), "");
    }
    for (const nm of names) {
      cleaned = cleaned.replace(
        new RegExp(`(?:^|[\\s(])@${escapeRegExp(nm.trim())}\\b`, "gi"),
        " ",
      );
    }
    return cleaned.replace(/^[\s,:;-]+|[\s,:;-]+$/g, "").replace(/\s+/g, " ").trim();
  };

  // 2. Explicit mute command check BEFORE wake/resume
  if (assignment && isPairedOperator) {
    const muteBody = stripAgentMentionsForMute(text);
    const canPlainMute =
      assignment.status === "active" &&
      !hasOtherUserMention &&
      assignment.activeHumanUserIds.length <= 1;
    if (
      muteBody &&
      PRIVATE_MUTE_COMMAND_RE.test(muteBody) &&
      (explicitlyMentionsAssignedAgent || canPlainMute || params.isDm)
    ) {
      return {
        action: "mute",
        reason: "explicit_mute",
        targetIdentity: assignedIdentity,
        targetSession: assignedSession,
      };
    }
  }

  // 3. Per-agent 1:1 DM inbox
  if (params.isDm) {
    if (!isPairedOperator) {
      return { action: "ignore", reason: "unpaired_user" };
    }
    if (!params.dmAgentIdentity) {
      return { action: "ignore", reason: "unknown_dm_agent" };
    }
    if (assignment?.status === "muted") {
      if (explicitlyMentionsAssignedAgent) {
        return {
          action: "wake",
          reason: "dm_resume",
          targetIdentity: params.dmAgentIdentity,
          targetSession: assignedSession,
          resumed: true,
        };
      }
      return { action: "ignore", reason: "muted" };
    }
    return {
      action: "wake",
      reason: "dm_direct",
      targetIdentity: params.dmAgentIdentity,
      targetSession: assignedSession,
      resumed: false,
    };
  }

  // 4. Unlinked private channel thread without an existing assignment
  if (!assignment) {
    if (!isPairedOperator) {
      return { action: "ignore", reason: "unpaired_user" };
    }
    const chosenIdentity = mentionedIdentities[0];
    const chosenSession =
      resolveSessionForIdentity(chosenIdentity) ?? mentionedSessionsByName[0];
    if (!chosenIdentity && !chosenSession) {
      return { action: "ignore", reason: "unaddressed" };
    }
    return {
      action: "wake",
      reason: "explicit_mention",
      targetIdentity: chosenIdentity,
      targetSession: chosenSession,
      resumed: false,
    };
  }

  // 5. Existing unlinked private channel assignment
  if (!isPairedOperator) {
    // Another human spoke in this thread -> record participant for multi-human detection, ZERO wakes/reactions
    return {
      action: "ignore",
      reason: "other_human_side_chatter",
      recordHumanUserId: params.userId,
    };
  }

  if (explicitlyMentionsAssignedAgent) {
    return {
      action: "wake",
      reason: assignment.status === "muted" ? "explicit_resume" : "explicit_mention",
      targetIdentity: assignedIdentity,
      targetSession: assignedSession,
      resumed: assignment.status === "muted",
    };
  }

  if (assignment.status === "muted") {
    return { action: "ignore", reason: "muted" };
  }

  if (mentionsOtherAgent) {
    return { action: "ignore", reason: "addressed_other_agent" };
  }

  if (hasOtherUserMention || hasUnknownPlainMention) {
    return { action: "ignore", reason: "addressed_other_user" };
  }

  if (assignment.activeHumanUserIds.length > 1) {
    return { action: "ignore", reason: "multi_human_side_chatter" };
  }

  return {
    action: "wake",
    reason: "single_human_followup",
    targetIdentity: assignedIdentity,
    targetSession: assignedSession,
    resumed: false,
  };
}

/**
 * Compares two Slack timestamp strings (e.g. `"1700000000.000100"`) numerically:
 * integer seconds first, then fractional microseconds numerically (never naive string compare).
 * Returns negative if a < b, 0 if equal, positive if a > b.
 */
export function compareSlackTs(a?: string, b?: string): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const [aSec = "0", aFrac = "0"] = a.trim().split(".");
  const [bSec = "0", bFrac = "0"] = b.trim().split(".");
  const aSecNum = Number.parseInt(aSec, 10) || 0;
  const bSecNum = Number.parseInt(bSec, 10) || 0;
  if (aSecNum !== bSecNum) return aSecNum - bSecNum;
  const width = Math.max(aFrac.length, bFrac.length, 6);
  const aMicroNum = Number.parseInt(aFrac.padEnd(width, "0"), 10) || 0;
  const bMicroNum = Number.parseInt(bFrac.padEnd(width, "0"), 10) || 0;
  return aMicroNum - bMicroNum;
}

export function formatSlackTsFromMs(ms: number): string {
  const cleanMs = Math.max(0, Math.floor(ms));
  return `${Math.floor(cleanMs / 1000)}.${String((cleanMs % 1000) * 1000).padStart(6, "0")}`;
}

export function maxSlackTs(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareSlackTs(a, b) >= 0 ? a : b;
}

export function trimBoundedRecord<T>(map: Record<string, T>, maxEntries: number): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;
  const trimmed: Record<string, T> = {};
  for (const key of keys.slice(keys.length - maxEntries)) {
    trimmed[key] = map[key]!;
  }
  return trimmed;
}

/**
 * Compacts `inboundDeliveries` while ALWAYS preserving every pending (`status !== "delivered"`)
 * record first, evicting only the oldest settled (`status === "delivered"`) entries.
 */
export function trimInboundDeliveries(
  map: Record<string, SlackInboundDelivery>,
  maxEntries: number = MAX_INBOUND_DELIVERIES,
): Record<string, SlackInboundDelivery> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;

  const pending: Array<[string, SlackInboundDelivery]> = [];
  const settled: Array<[string, SlackInboundDelivery]> = [];
  for (const entry of entries) {
    if (entry[1].status === "delivered") {
      settled.push(entry);
    } else {
      pending.push(entry);
    }
  }

  const maxSettled = Math.max(0, maxEntries - pending.length);
  const keptSettled = maxSettled > 0 ? settled.slice(settled.length - maxSettled) : [];

  const trimmed: Record<string, SlackInboundDelivery> = {};
  for (const [k, v] of pending) {
    trimmed[k] = v;
  }
  for (const [k, v] of keptSettled) {
    trimmed[k] = v;
  }
  return trimmed;
}

const AGENT_ICON_EMOJI_PALETTE: readonly string[] = [
  ":zap:",
  ":sparkles:",
  ":compass:",
  ":rocket:",
  ":bulb:",
  ":satellite:",
  ":gem:",
  ":fire:",
  ":star2:",
  ":crystal_ball:",
  ":gear:",
  ":wrench:",
  ":telescope:",
  ":microscope:",
  ":shield:",
  ":anchor:",
  ":owl:",
  ":fox_face:",
  ":octopus:",
  ":butterfly:",
  ":comet:",
  ":volcano:",
  ":atom_symbol:",
  ":musical_note:",
];

/**
 * Deterministically maps an agent or profile name to a distinct standard Slack `:icon_emoji:`
 * so teammates posting via the single Hub `@hq2` app (`chat:write.customize`) are visually distinct.
 */
export function deterministicAgentIconEmoji(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!normalized || normalized === "hq2 (operator)") {
    return ":speech_balloon:";
  }
  const digest = createHash("sha256").update(normalized).digest();
  const idx = digest.readUInt32BE(0) % AGENT_ICON_EMOJI_PALETTE.length;
  return AGENT_ICON_EMOJI_PALETTE[idx]!;
}

function formatUtcTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}-${mo}-${day} ${hh}:${mm} UTC`;
}

function summarizeThreadSnippet(text: string, maxLen = 100): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function doesBoardChannelMatchTeamLink(
  channel: string | undefined,
  link: SlackTeamLink,
): boolean {
  const cleanChannel = channel?.trim();
  if (!cleanChannel) return false;
  const normChannel = cleanChannel.replace(/^#+/, "").toLowerCase();
  const normLink = link.boardChannel.trim().replace(/^#+/, "").toLowerCase();
  const normLocalTeam = `team:${link.teamId.trim().toLowerCase()}`;
  return normChannel === normLink || normChannel === normLocalTeam;
}

const SLACK_TS_RE = /^\d+\.\d+$/;

function parseSlackSourceForChannel(
  message: SlackBoardMessage,
  expectedSlackChannelId: string,
): { channelId: string; ts: string } | null {
  const raw = message.labels?.slack_source?.trim();
  if (!raw) return null;
  const colonIdx = raw.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= raw.length - 1) return null;
  const channelId = raw.slice(0, colonIdx).trim();
  const ts = raw.slice(colonIdx + 1).trim();
  if (channelId !== expectedSlackChannelId.trim()) return null;
  if (!SLACK_TS_RE.test(ts)) return null;
  return { channelId, ts };
}

function isDefiniteRateLimitError(err: unknown): err is SlackApiError {
  return (
    err instanceof SlackApiError &&
    (err.statusCode === 429 || err.slackError === "ratelimited")
  );
}

function hasInstalledTeamIdentity(
  agentIdentities: Record<string, SlackAgentIdentity>,
  teamId: string,
): boolean {
  const cleanTeamId = teamId.trim();
  return Object.values(agentIdentities).some(
    (id) =>
      id.teamId === cleanTeamId &&
      id.status !== "deleting" &&
      (id.status === "active" || id.status === "installed_needs_invite" || Boolean(id.appId)),
  );
}

function compareIsoTimestamps(a?: string, b?: string): number {
  const cleanA = a?.trim() ?? "";
  const cleanB = b?.trim() ?? "";
  const msA = Date.parse(cleanA);
  const msB = Date.parse(cleanB);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA - msB;
  }
  return cleanA.localeCompare(cleanB);
}

function parseBoardMessageSeq(id?: string): { prefix: string; seq: number } | null {
  if (!id) return null;
  const match = /^(msg_[0-9a-fA-F-]+)_(\d+)$/.exec(id.trim());
  if (!match?.[1] || !match[2]) return null;
  return { prefix: match[1], seq: Number(match[2]) };
}

function isReplyBeforeReplayFloor(
  reply: SlackBoardMessage,
  index: number,
  floorIdx: number,
  binding: SlackThreadBinding,
  afterApplied = false,
): boolean {
  if (floorIdx !== -1) {
    return binding.replayFloorExclusive === true ? index <= floorIdx : index < floorIdx;
  }
  const replySeq = parseBoardMessageSeq(reply.id);
  const floorSeq = parseBoardMessageSeq(binding.replayFloorMessageId);
  if (replySeq && floorSeq && replySeq.prefix === floorSeq.prefix) {
    return binding.replayFloorExclusive === true
      ? replySeq.seq <= floorSeq.seq
      : replySeq.seq < floorSeq.seq;
  }
  const floorIso = binding.replayFloorCreatedAt?.trim();
  if (!floorIso) return false;
  const cmp = compareIsoTimestamps(reply.createdAt, floorIso);
  if (afterApplied && cmp === 0 && binding.deliveredThroughCreatedAt) {
    const wmVsFloor = compareIsoTimestamps(binding.deliveredThroughCreatedAt, floorIso);
    if (wmVsFloor >= 0) return false;
  }
  return binding.replayFloorExclusive === true ? cmp <= 0 : cmp < 0;
}

function isReplyAtOrBeforeDeliveryWatermark(
  reply: SlackBoardMessage,
  index: number,
  watermarkIdx: number,
  binding: SlackThreadBinding,
  afterApplied = false,
): boolean {
  if (watermarkIdx !== -1) {
    return index <= watermarkIdx;
  }
  if (binding.deliveredThroughMessageId && reply.id === binding.deliveredThroughMessageId) {
    return true;
  }
  if (afterApplied) {
    return false;
  }
  const replySeq = parseBoardMessageSeq(reply.id);
  const wmSeq = parseBoardMessageSeq(binding.deliveredThroughMessageId);
  if (replySeq && wmSeq && replySeq.prefix === wmSeq.prefix) {
    return replySeq.seq <= wmSeq.seq;
  }
  const wmIso = binding.deliveredThroughCreatedAt?.trim();
  if (!wmIso) return false;
  return compareIsoTimestamps(reply.createdAt, wmIso) <= 0;
}

interface MarkdownTextSegment {
  kind: "text" | "code";
  value: string;
}

/**
 * Splits Markdown text into alternating non-code text and protected code segments
 * (fenced code blocks `` ```...``` `` and inline code spans `` `...` ``) so mention
 * translation never mutates code snippets.
 */
function splitMarkdownCodeSegments(input: string): MarkdownTextSegment[] {
  const segments: MarkdownTextSegment[] = [];
  const len = input.length;
  let i = 0;
  let textStart = 0;

  const flushText = (end: number) => {
    if (end > textStart) {
      segments.push({ kind: "text", value: input.slice(textStart, end) });
    }
  };

  while (i < len) {
    // 1. Fenced code block at start of line (optional up to 3 leading spaces + 3+ backticks)
    if (i === 0 || input[i - 1] === "\n") {
      let spaceEnd = i;
      while (spaceEnd < len && spaceEnd - i < 3 && input[spaceEnd] === " ") {
        spaceEnd++;
      }
      if (
        spaceEnd + 2 < len &&
        input[spaceEnd] === "`" &&
        input[spaceEnd + 1] === "`" &&
        input[spaceEnd + 2] === "`"
      ) {
        let fenceLen = 0;
        while (spaceEnd + fenceLen < len && input[spaceEnd + fenceLen] === "`") {
          fenceLen++;
        }
        // Info string on opening fence line cannot contain backticks (CommonMark)
        const lineEnd = input.indexOf("\n", spaceEnd + fenceLen);
        const infoStr = lineEnd === -1 ? input.slice(spaceEnd + fenceLen) : input.slice(spaceEnd + fenceLen, lineEnd);
        if (!infoStr.includes("`")) {
          flushText(i);
          if (lineEnd === -1) {
            segments.push({ kind: "code", value: input.slice(i) });
            textStart = len;
            break;
          }
          let scan = lineEnd + 1;
          let blockEnd = len;
          while (scan < len) {
            const nextNl = input.indexOf("\n", scan);
            const curEnd = nextNl === -1 ? len : nextNl;
            const line = input.slice(scan, curEnd);
            const closeMatch = line.match(/^ {0,3}(`{3,})[ \t]*\r?$/);
            if (closeMatch && closeMatch[1]!.length >= fenceLen) {
              blockEnd = nextNl === -1 ? len : nextNl + 1;
              break;
            }
            if (nextNl === -1) break;
            scan = nextNl + 1;
          }
          segments.push({ kind: "code", value: input.slice(i, blockEnd) });
          i = blockEnd;
          textStart = blockEnd;
          continue;
        }
      }
    }

    // 2. Inline code span (`...`, ``...``, etc.)
    if (input[i] === "`") {
      let ticks = 0;
      while (i + ticks < len && input[i + ticks] === "`") {
        ticks++;
      }
      let scan = i + ticks;
      let closeIdx = -1;
      while (scan < len) {
        if (input[scan] === "`") {
          let run = 0;
          while (scan + run < len && input[scan + run] === "`") {
            run++;
          }
          if (run === ticks) {
            closeIdx = scan + run;
            break;
          }
          scan += run;
          continue;
        }
        scan++;
      }
      if (closeIdx !== -1) {
        flushText(i);
        segments.push({ kind: "code", value: input.slice(i, closeIdx) });
        i = closeIdx;
        textStart = closeIdx;
        continue;
      }
      i += ticks;
      continue;
    }

    i++;
  }

  flushText(len);
  return segments;
}

/**
 * Translates Slack `<@U...>` user mentions AND plain `@<name>` / `@<profile>` mentions matching
 * active team sessions or registered Identity Apps into hq2 Board mentions (`@hq2/<profile>`).
 * - Strips `<@U_HUB>` cleanly.
 * - Preserves `@all`, leaves untagged messages untagged, and never double-rewrites `@hq2/<profile>`.
 * - Never mutates inline code spans (`` `@neon` ``), fenced code blocks (```` ``` ````), or emails (`foo@neon.com`).
 */
export function translateSlackMentionsToBoard(params: {
  text: string;
  teamId: string;
  hubBotUserId?: string;
  agentIdentities: Record<string, SlackAgentIdentity>;
  teamSessions?: SlackAgentSessionInfo[];
}): string {
  const byBotUserId = new Map<string, SlackAgentIdentity>();
  for (const identity of Object.values(params.agentIdentities)) {
    if (!identity.botUserId) continue;
    const existing = byBotUserId.get(identity.botUserId);
    // Prefer an identity belonging to this team when resolving mentions
    if (!existing || identity.teamId === params.teamId) {
      byBotUserId.set(identity.botUserId, identity);
    }
  }

  // Build plain-text `@<name>` / `@<profile>` -> target profile lookup from active team sessions
  // first (works in single-app Hub-only mode with zero Identity Apps!), then team identities.
  const plainHandleToTarget = new Map<string, string>();
  for (const sess of params.teamSessions ?? []) {
    if (sess.kind === "assistant" || sess.kind === "work") continue;
    if (sess.teamId !== params.teamId) continue;
    const target = sess.boardProfile?.trim() || sess.name.trim();
    if (!target) continue;
    const lowerName = sess.name.trim().toLowerCase();
    if (lowerName && !plainHandleToTarget.has(lowerName)) {
      plainHandleToTarget.set(lowerName, target);
    }
    const lowerProfile = sess.boardProfile?.trim().toLowerCase();
    if (lowerProfile && !plainHandleToTarget.has(lowerProfile)) {
      plainHandleToTarget.set(lowerProfile, target);
    }
  }
  for (const identity of Object.values(params.agentIdentities)) {
    if (identity.status === "deleting" || identity.teamId !== params.teamId) continue;
    const target = identity.boardProfile?.trim() || identity.agentName.trim();
    if (!target) continue;
    const lowerName = identity.agentName.trim().toLowerCase();
    if (lowerName && !plainHandleToTarget.has(lowerName)) {
      plainHandleToTarget.set(lowerName, target);
    }
    const lowerProfile = identity.boardProfile?.trim().toLowerCase();
    if (lowerProfile && !plainHandleToTarget.has(lowerProfile)) {
      plainHandleToTarget.set(lowerProfile, target);
    }
  }

  const segments = splitMarkdownCodeSegments(params.text);
  const transformed = segments
    .map((seg) => {
      if (seg.kind === "code") return seg.value;

      // 1. Slack `<@U...>` bot-ID mentions
      let chunk = seg.value.replace(/<@([UW][A-Z0-9_]+)(?:\|[^>]+)?>/g, (full, userId: string) => {
        if (params.hubBotUserId && userId === params.hubBotUserId) {
          return "";
        }
        const identity = byBotUserId.get(userId);
        if (identity) {
          const target = identity.boardProfile?.trim() || identity.agentName.trim();
          return `@hq2/${target}`;
        }
        return full;
      });

      // 2. Plain `@<name>` / `@<profile>` mentions matching active team sessions/identities
      if (plainHandleToTarget.size > 0) {
        chunk = chunk.replace(
          /(^|[^A-Za-z0-9._%+\-/])@([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-]|\/|\.[A-Za-z0-9])/g,
          (full, prefix: string, handle: string) => {
            const lower = handle.toLowerCase();
            if (lower === "all" || lower === "hq2") {
              return full;
            }
            const target = plainHandleToTarget.get(lower);
            if (!target) {
              return full;
            }
            return `${prefix}@hq2/${target}`;
          },
        );
      }

      return chunk.replace(/[ \t]{2,}/g, " ");
    })
    .join("");

  return transformed.trim();
}

export function findAgentIdentityForMessage(params: {
  message: SlackBoardMessage;
  teamId: string;
  agentIdentities: Record<string, SlackAgentIdentity>;
}): SlackAgentIdentity | undefined {
  const profile = params.message.by?.profile?.trim().toLowerCase();
  const authorName = params.message.by?.name?.trim().toLowerCase();
  if (!profile && !authorName) return undefined;

  const teamIdentities = Object.values(params.agentIdentities).filter(
    (id) => id.teamId === params.teamId,
  );
  const pool = teamIdentities.length > 0 ? teamIdentities : Object.values(params.agentIdentities);

  if (profile) {
    const exactProfile = pool.find((id) => id.boardProfile?.trim().toLowerCase() === profile);
    if (exactProfile) return exactProfile;

    const exactName = pool.find((id) => id.agentName.trim().toLowerCase() === profile);
    if (exactName) return exactName;

    const suffixName = pool.find((id) => profile.endsWith(`-${id.agentName.trim().toLowerCase()}`));
    if (suffixName) return suffixName;
  }

  if (authorName) {
    const byName = pool.find((id) => id.agentName.trim().toLowerCase() === authorName);
    if (byName) return byName;
  }

  return undefined;
}

export interface SlackBridgeDeps {
  ctx: SlackPluginHostContext;
  api: SlackApiClient;
  secretStore: SlackSecretStore;
  now: () => number;
  getConfig: () => SlackPluginConfig;
  saveConfig: () => Promise<void>;
  /** Optional sleep hook (primarily for deterministic testing of backfill throttling & 429 Retry-After). */
  sleep?: (ms: number) => Promise<void>;
  /** Max time `handleEventsApi` waits for inline Board drain after inbox persistence before ACKing (clamped <= 1500ms). */
  socketAckBudgetMs?: number;
}

export class SlackChannelBridge {
  private readonly ctx: SlackPluginHostContext;
  private readonly api: SlackApiClient;
  private readonly secretStore: SlackSecretStore;
  private readonly now: () => number;
  private readonly getConfig: () => SlackPluginConfig;
  private readonly saveConfig: () => Promise<void>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly socketAckBudgetMs: number;

  private readonly inFlightInboxPersist = new Map<string, Promise<SlackInboundDelivery | null>>();
  private readonly inFlightDrainItems = new Map<string, Promise<boolean>>();
  private readonly inFlightInboundEvents = new Map<string, Promise<boolean>>();
  private readonly inFlightSlackThreads = new Map<string, Promise<void>>();
  private readonly inFlightCutovers = new Map<string, Promise<void>>();
  private readonly inFlightThreadBinds = new Map<string, Promise<void>>();
  private readonly inFlightOutboundMessages = new Map<string, Promise<boolean>>();
  private readonly inFlightOutboundThreads = new Map<string, Promise<void>>();
  private readonly inFlightThreadMaterializations = new Map<
    string,
    Promise<SlackThreadBinding | null>
  >();
  private readonly inFlightPrivateVerdicts = new Map<string, Promise<void>>();
  private readonly lastWatermarkCompactSize = new Map<string, number>();
  private catchUpPromise: Promise<void> | null = null;

  constructor(deps: SlackBridgeDeps) {
    this.ctx = deps.ctx;
    this.api = deps.api;
    this.secretStore = deps.secretStore;
    this.now = deps.now;
    this.getConfig = deps.getConfig;
    this.saveConfig = deps.saveConfig;
    this.sleepFn =
      deps.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, ms));
          if (typeof (timer as { unref?: () => void }).unref === "function") {
            (timer as { unref: () => void }).unref();
          }
        }));
    this.socketAckBudgetMs = Math.max(10, Math.min(deps.socketAckBudgetMs ?? 750, 1500));
  }

  private ensureMaps(): {
    teamLinks: Record<string, SlackTeamLink>;
    agentIdentities: Record<string, SlackAgentIdentity>;
    threadBindings: Record<string, SlackThreadBinding>;
    pendingThreadMaterializations: Record<string, SlackPendingThreadMaterialization>;
    processedSlackEvents: Record<string, string>;
    inboundDeliveries: Record<string, SlackInboundDelivery>;
    outboundDeliveries: Record<string, SlackOutboundDelivery>;
    privateAssignments: Record<string, SlackPrivateAssignment>;
    pendingOutboundVerdicts: Record<string, SlackPendingOutboundVerdict>;
  } {
    const cfg = this.getConfig();
    if (!cfg.teamLinks) cfg.teamLinks = {};
    if (!cfg.agentIdentities) cfg.agentIdentities = {};
    if (!cfg.threadBindings) cfg.threadBindings = {};
    if (!cfg.pendingThreadMaterializations) cfg.pendingThreadMaterializations = {};
    if (!cfg.processedSlackEvents) cfg.processedSlackEvents = {};
    if (!cfg.inboundDeliveries) cfg.inboundDeliveries = {};
    if (!cfg.outboundDeliveries) cfg.outboundDeliveries = {};
    if (!cfg.privateAssignments) cfg.privateAssignments = {};
    if (!cfg.pendingOutboundVerdicts) cfg.pendingOutboundVerdicts = {};
    return {
      teamLinks: cfg.teamLinks,
      agentIdentities: cfg.agentIdentities,
      threadBindings: cfg.threadBindings,
      pendingThreadMaterializations: cfg.pendingThreadMaterializations,
      processedSlackEvents: cfg.processedSlackEvents,
      inboundDeliveries: cfg.inboundDeliveries,
      outboundDeliveries: cfg.outboundDeliveries,
      privateAssignments: cfg.privateAssignments,
      pendingOutboundVerdicts: cfg.pendingOutboundVerdicts,
    };
  }

  private isBotOrSelfEvent(ev: SlackEventBody | SlackHistoryMessage): boolean {
    const cfg = this.getConfig();
    if (ev.subtype && IGNORED_MESSAGE_SUBTYPES.has(ev.subtype)) {
      return true;
    }
    const user = ev.user?.trim();
    const botId = ev.bot_id?.trim();

    if (botId) {
      if (cfg.hubBotId && botId === cfg.hubBotId) return true;
      for (const id of Object.values(cfg.agentIdentities ?? {})) {
        if (id.botId && id.botId === botId) return true;
      }
      // Messages sent by any bot (no human user or explicit bot_id) are never echoed back as human input
      return true;
    }
    if (!user) return true;
    if (cfg.hubBotUserId && user === cfg.hubBotUserId) return true;
    for (const id of Object.values(cfg.agentIdentities ?? {})) {
      if (id.botUserId && id.botUserId === user) return true;
    }
    return false;
  }

  private findTeamLinkBySlackChannel(slackChannelId: string): SlackTeamLink | undefined {
    const cfg = this.getConfig();
    return Object.values(cfg.teamLinks ?? {}).find((l) => l.slackChannelId === slackChannelId);
  }

  private findTeamLinkByBoardChannel(channel: string): SlackTeamLink | undefined {
    const cfg = this.getConfig();
    const clean = channel.trim().replace(/^#+/, "").toLowerCase();
    if (!clean) return undefined;
    return Object.values(cfg.teamLinks ?? {}).find(
      (l) =>
        l.boardChannel.trim().replace(/^#+/, "").toLowerCase() === clean ||
        `team:${l.teamId}`.toLowerCase() === clean,
    );
  }

  hasDeployedCloudMapping(boardChannel: string): boolean {
    const cfg = this.getConfig();
    if (!cfg.connector?.trim()) return false;
    const clean = boardChannel.trim().replace(/^#+/, "").toLowerCase();
    return cfg.channelMappings.some(
      (m) =>
        m.boardChannel.trim().replace(/^#+/, "").toLowerCase() === clean &&
        m.transport !== "local_socket",
    );
  }

  private findBindingByHq2ThreadId(hq2ThreadId: string): SlackThreadBinding | undefined {
    const cfg = this.getConfig();
    return Object.values(cfg.threadBindings ?? {}).find((b) => b.hq2ThreadId === hq2ThreadId);
  }

  private markProcessedSlackEvent(msgKey: string, eventId?: string): void {
    const cfg = this.getConfig();
    const { processedSlackEvents } = this.ensureMaps();
    const iso = new Date(this.now()).toISOString();
    delete processedSlackEvents[msgKey];
    processedSlackEvents[msgKey] = iso;
    if (eventId) {
      const evtKey = `event:${eventId}`;
      delete processedSlackEvents[evtKey];
      processedSlackEvents[evtKey] = iso;
    }
    cfg.processedSlackEvents = trimBoundedRecord(processedSlackEvents, MAX_PROCESSED_SLACK_EVENTS);
  }

  private hasProcessedSlackEvent(msgKey: string, eventId?: string): boolean {
    const map = this.getConfig().processedSlackEvents;
    if (!map) return false;
    if (msgKey in map) return true;
    if (eventId && `event:${eventId}` in map) return true;
    return false;
  }

  /**
   * Generates a short-lived, single-use operator pairing challenge (5-min TTL).
   * Operator must DM the exact code to `@hq2` and confirm locally before `slackUserId` is saved.
   */
  async startPairingChallenge(): Promise<{ code: string; expiresAt: number }> {
    const cfg = this.getConfig();
    const code = `HQ2-${randomBytes(3).toString("hex").toUpperCase()}`;
    const expiresAt = this.now() + PAIRING_CHALLENGE_TTL_MS;
    cfg.pairingChallenge = { code, expiresAt };
    await this.saveConfig();
    return { code, expiresAt };
  }

  /**
   * Confirms operator pairing from either verified OAuth (`authed_user.id` + `team.id`)
   * or a locally verified challenge candidate bound to the exact `(code, userId, teamId)`
   * shown at the operator terminal.
   */
  async confirmPairing(
    params:
      | { mode: "oauth"; userId: string; teamId?: string }
      | {
          mode: "challenge";
          expectedCode?: string;
          expectedUserId?: string;
          expectedTeamId?: string;
        },
  ): Promise<{
    slackUserId: string;
    workspaceTeamId?: string;
    previousUserId?: string;
    recipientChanged: boolean;
  }> {
    const cfg = this.getConfig();
    const previousUserId = cfg.slackUserId;
    if (params.mode === "oauth") {
      const userId = params.userId.trim();
      if (!userId) {
        throw new Error("OAuth pairing requires a non-empty Slack userId.");
      }
      const changed = Boolean(previousUserId && previousUserId !== userId);
      if (previousUserId !== userId) {
        cfg.dmChannelId = undefined;
        cfg.dmChannelUserId = undefined;
      }
      cfg.slackUserId = userId;
      if (params.teamId?.trim()) {
        cfg.workspaceTeamId = params.teamId.trim();
      }
      cfg.pairingChallenge = undefined;
      await this.saveConfig();
      return {
        slackUserId: cfg.slackUserId,
        workspaceTeamId: cfg.workspaceTeamId,
        previousUserId,
        recipientChanged: changed,
      };
    }

    const challenge = cfg.pairingChallenge;
    if (!challenge) {
      throw new Error("No active Slack pairing challenge. Start a challenge first.");
    }
    if (this.now() > challenge.expiresAt) {
      cfg.pairingChallenge = undefined;
      await this.saveConfig();
      throw new Error("Slack pairing challenge expired. Start a new challenge and try again.");
    }
    if (!challenge.candidate?.userId) {
      throw new Error("No operator has DM'd the pairing code yet.");
    }
    if (
      params.expectedCode !== undefined &&
      challenge.code.trim().toUpperCase() !== params.expectedCode.trim().toUpperCase()
    ) {
      throw new Error("Pairing challenge code no longer matches the code displayed in your terminal.");
    }
    if (
      params.expectedUserId !== undefined &&
      challenge.candidate.userId !== params.expectedUserId.trim()
    ) {
      throw new Error(
        `Pairing candidate mismatch: expected user "${params.expectedUserId}", but current candidate is "${challenge.candidate.userId}".`,
      );
    }
    if (
      params.expectedTeamId !== undefined &&
      challenge.candidate.teamId !== params.expectedTeamId.trim()
    ) {
      throw new Error(
        `Pairing workspace mismatch: expected workspace "${params.expectedTeamId}", but current candidate is "${challenge.candidate.teamId}".`,
      );
    }

    const nextUser = challenge.candidate.userId;
    const nextTeam = challenge.candidate.teamId || cfg.workspaceTeamId;
    const changed = Boolean(previousUserId && previousUserId !== nextUser);
    if (previousUserId !== nextUser) {
      cfg.dmChannelId = undefined;
      cfg.dmChannelUserId = undefined;
    }
    cfg.slackUserId = nextUser;
    if (nextTeam) {
      cfg.workspaceTeamId = nextTeam;
    }
    cfg.pairingChallenge = undefined;
    await this.saveConfig();
    return {
      slackUserId: cfg.slackUserId,
      workspaceTeamId: cfg.workspaceTeamId,
      previousUserId,
      recipientChanged: changed,
    };
  }

  /**
   * Handles incoming Slack Socket Mode `events_api` payloads.
   * Must complete all durable state writes BEFORE returning so `SlackSocketModeClient`
   * only sends `{ envelope_id }` ACK after durable persistence!
   */
  async handleEventsApi(payload: SlackEventsApiPayload): Promise<void> {
    const ev = payload.event;
    if (!ev || typeof ev.type !== "string") return;

    if (ev.type === "channel_left" || ev.type === "group_left") {
      const removedChannelId = ev.channel?.trim();
      if (removedChannelId) {
        await this.handleChannelOrIdentityRemoved({
          channelId: removedChannelId,
          removedHub: true,
          reason: `Hub removed from channel (${ev.type})`,
        });
      }
      return;
    }

    if (ev.type === "member_left_channel") {
      const removedChannelId = ev.channel?.trim();
      const removedUserId = ev.user?.trim();
      if (removedChannelId && removedUserId) {
        const cfg = this.getConfig();
        const removedHub = Boolean(cfg.hubBotUserId && removedUserId === cfg.hubBotUserId);
        await this.handleChannelOrIdentityRemoved({
          channelId: removedChannelId,
          removedUserId,
          removedHub,
          reason: removedHub
            ? "Hub bot removed from channel"
            : `Identity ${removedUserId} removed from channel`,
        });
      }
      return;
    }

    if (ev.type !== "message" && ev.type !== "app_mention") {
      return;
    }

    if (this.isBotOrSelfEvent(ev)) {
      return;
    }

    const channelId = ev.channel?.trim();
    const ts = ev.ts?.trim();
    const user = ev.user?.trim();
    const text = (ev.text ?? "").trim();
    if (!channelId || !ts || !user) return;

    // 1. Direct message (`im`) -> verified challenge pairing ONLY when unpaired; NEVER auto-pair!
    if (ev.channel_type === "im" || channelId.startsWith("D")) {
      await this.handleIncomingDm({
        channelId,
        ts,
        userId: user,
        teamId: payload.team_id?.trim() ?? "",
        text,
        eventId: payload.event_id,
      });
      return;
    }

    // 2. Unlinked private/non-team channel -> isolated private assignment path (NEVER touches Board!)
    if (!this.findTeamLinkBySlackChannel(channelId)) {
      await this.handleUnlinkedChannelEvent({
        channelId,
        ts,
        threadTs: ev.thread_ts?.trim(),
        userId: user,
        teamId: payload.team_id?.trim() || this.getConfig().workspaceTeamId || "",
        text,
        eventId: payload.event_id,
      });
      return;
    }

    // 3. Linked team channel message:
    //    If cutover confirmation is in flight: drop strictly pre-cutover events immediately,
    //    but AWAIT post-confirmation live events until cutover commits so they are never silently dropped!
    await this.awaitInFlightCutoverIfNeeded(channelId, ts);

    //    Step A: Durably persist full replayable event into inbox BEFORE Socket Mode ACK!
    const persisted = await this.persistInboundEvent({
      channelId,
      ts,
      threadTs: ev.thread_ts?.trim(),
      userId: user,
      teamId: payload.team_id?.trim(),
      text,
      eventId: payload.event_id,
    });
    if (!persisted || persisted.status === "delivered") {
      return;
    }

    //    Step B: Kick off inbox drain and race against fast ACK budget (<= 1.5s, well under Slack's 3s limit!)
    //    so slow/hung Board writes never delay Socket Mode ACK while the full event is ALREADY durable on disk!
    const includeUncertain = persisted.status === "uncertain";
    const drainPromise = this.drainInboundInbox({ includeUncertain }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(`Slack inbound inbox drain deferred: ${redactSecretsInText(msg)}`);
    });
    await this.raceWithAckBudget(drainPromise);
  }

  private async raceWithAckBudget(work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.socketAckBudgetMs);
          if (typeof (timer as { unref?: () => void }).unref === "function") {
            (timer as { unref: () => void }).unref();
          }
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async handleIncomingDm(params: {
    channelId: string;
    ts: string;
    userId: string;
    teamId: string;
    text: string;
    eventId?: string;
  }): Promise<void> {
    const cfg = this.getConfig();
    const msgKey = `${params.channelId}:${params.ts}`;
    if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
      return;
    }

    const challenge = cfg.pairingChallenge;
    if (challenge) {
      if (this.now() > challenge.expiresAt) {
        cfg.pairingChallenge = undefined;
        this.markProcessedSlackEvent(msgKey, params.eventId);
        await this.saveConfig();
        this.ctx.log("Ignored DM against expired Slack pairing challenge.");
        return;
      }
      if (params.text.trim().toUpperCase() === challenge.code.trim().toUpperCase()) {
        // Record candidate ONLY; operator must still confirm locally before `slackUserId` is saved!
        challenge.candidate = {
          userId: params.userId,
          teamId: params.teamId,
        };
        this.markProcessedSlackEvent(msgKey, params.eventId);
        await this.saveConfig();
        this.ctx.log(`Recorded Slack pairing candidate ${params.userId} (awaiting local operator confirmation).`);
        return;
      }
    }

    // Unpaired or unauthenticated random DM -> NEVER auto-pair, NEVER send or answer approval cards!
    if (!cfg.slackUserId || cfg.slackUserId !== params.userId) {
      this.markProcessedSlackEvent(msgKey, params.eventId);
      await this.saveConfig();
      this.ctx.log("Ignored unauthenticated Slack DM (never auto-pairing).");
      // Optionally reply with a safe plain-text onboarding hint (no buttons/cards) on plain greetings
      const tokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
      if (tokens.botToken && /^(?:hi|hello|hey|help|start|ping)[!.?]*$/i.test(params.text.trim())) {
        try {
          const posted = await this.api.postMessage(tokens.botToken, {
            channel: params.channelId,
            text: SAFE_DM_PAIRING_HINT,
          });
          this.markProcessedSlackEvent(`${params.channelId}:${posted.ts}`);
          await this.saveConfig();
        } catch {
          // Best-effort onboarding hint only
        }
      }
      return;
    }
  }

  private async awaitInFlightCutoverIfNeeded(channelId: string, ts: string): Promise<void> {
    const link = this.findTeamLinkBySlackChannel(channelId);
    if (!link) return;
    const inFlight = this.inFlightCutovers.get(link.teamId);
    if (!inFlight) return;
    if (link.cutoverAfterTs && compareSlackTs(ts, link.cutoverAfterTs) <= 0) {
      return;
    }
    await inFlight.catch(() => {});
  }

  private validateInboundChannelAuthorization(params: {
    channelId: string;
    ts: string;
    userId: string;
    teamId?: string;
  }): SlackTeamLink | null {
    const cfg = this.getConfig();
    const link = this.findTeamLinkBySlackChannel(params.channelId);
    if (!link) return null;
    if (link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) {
      // Cloud sync owns this channel or local bridge is paused awaiting cloud-sync disable
      return null;
    }

    // Durable cutover boundary (NEVER filter live events by lastHistoryTs!)
    if (link.cutoverAfterTs && compareSlackTs(params.ts, link.cutoverAfterTs) <= 0) {
      return null;
    }

    // Workspace & operator authorization (fail-closed)
    if (cfg.workspaceTeamId && params.teamId && params.teamId !== cfg.workspaceTeamId) {
      this.ctx.log("Ignored Slack channel message from mismatched workspace team_id.");
      return null;
    }
    if (cfg.slackUserId && params.userId !== cfg.slackUserId) {
      this.ctx.log(`Ignored Slack channel message from unpaired user ${params.userId}.`);
      return null;
    }
    if (!cfg.slackUserId) {
      this.ctx.log("Ignored Slack channel message while no operator is paired.");
      return null;
    }
    return link;
  }

  /**
   * Durably persists an authorized replayable Slack channel event to `inboundDeliveries[msgKey]`
   * BEFORE Socket Mode ACKs the envelope.
   * - Synchronously coalesces overlapping redeliveries via `inFlightInboxPersist` so NEITHER
   *   envelope ACKs until the durable `saveConfig()` finishes!
   * - Enforces `pausedAwaitingCloudDisable`, `cloud_sync`, operator auth, and `cutoverAfterTs`.
   */
  async persistInboundEvent(params: {
    channelId: string;
    ts: string;
    threadTs?: string;
    userId: string;
    teamId?: string;
    text: string;
    eventId?: string;
  }): Promise<SlackInboundDelivery | null> {
    const link = this.validateInboundChannelAuthorization(params);
    if (!link) return null;

    const msgKey = `${params.channelId}:${params.ts}`;
    const evtKey = params.eventId ? `event:${params.eventId}` : undefined;

    // Synchronously coalesce overlapping envelopes while saveConfig() is in flight!
    const existingPersist =
      this.inFlightInboxPersist.get(msgKey) ??
      (evtKey ? this.inFlightInboxPersist.get(evtKey) : undefined);
    if (existingPersist) {
      return await existingPersist;
    }

    const persistPromise = (async (): Promise<SlackInboundDelivery | null> => {
      const cfg = this.getConfig();
      if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
        return cfg.inboundDeliveries?.[msgKey] ?? null;
      }

      const { agentIdentities, threadBindings, inboundDeliveries } = this.ensureMaps();
      const existing = inboundDeliveries[msgKey];
      if (existing) {
        if (existing.status === "delivered") {
          return existing;
        }
        // Snapshot previous record so we can roll back cleanly if saveConfig() fails
        const snapshot: SlackInboundDelivery = { ...existing };
        // Backfill any missing replayable payload fields if an older record lacked them
        let dirty = false;
        if (existing.text === undefined) {
          existing.text = params.text;
          dirty = true;
        }
        if (!existing.userId) {
          existing.userId = params.userId;
          dirty = true;
        }
        if (!existing.teamId && params.teamId) {
          existing.teamId = params.teamId;
          dirty = true;
        }
        if (!existing.threadTs && params.threadTs) {
          existing.threadTs = params.threadTs;
          dirty = true;
        }
        if (!existing.eventId && params.eventId) {
          existing.eventId = params.eventId;
          dirty = true;
        }
        if (!existing.boardChannel) {
          existing.boardChannel = link.boardChannel;
          dirty = true;
        }
        if (!existing.teamIdRef) {
          existing.teamIdRef = link.teamId;
          dirty = true;
        }
        if (!existing.idempotencyKey) {
          existing.idempotencyKey = `slack:${msgKey}`;
          dirty = true;
        }
        if (dirty) {
          existing.updatedAt = new Date(this.now()).toISOString();
          try {
            await this.saveConfig();
          } catch (err) {
            if (cfg.inboundDeliveries) {
              cfg.inboundDeliveries[msgKey] = snapshot;
            }
            throw err;
          }
        }
        return existing;
      }

      const teamSessions = this.ctx.listSessions
        ? await this.ctx.listSessions().catch(() => [])
        : [];
      const translatedText = translateSlackMentionsToBoard({
        text: params.text,
        teamId: link.teamId,
        hubBotUserId: cfg.hubBotUserId,
        agentIdentities,
        teamSessions,
      });
      if (!translatedText) {
        const isUnboundPreCutoverChild = Boolean(
          params.threadTs &&
            params.threadTs !== params.ts &&
            !threadBindings[makeThreadBindingKey(params.channelId, params.threadTs)] &&
            link.cutoverAfterTs &&
            compareSlackTs(params.threadTs, link.cutoverAfterTs) <= 0,
        );
        const prevCoverageGap = link.lastCoverageGap;
        if (isUnboundPreCutoverChild) {
          link.lastCoverageGap = formatUnboundPreCutoverThreadNotice(
            params.channelId,
            params.threadTs!,
            params.ts,
          );
        }
        const hadMsgKey = Boolean(cfg.processedSlackEvents && msgKey in cfg.processedSlackEvents);
        const prevMsgVal = cfg.processedSlackEvents?.[msgKey];
        const evtProcessedKey = params.eventId ? `event:${params.eventId}` : undefined;
        const hadEvtKey = Boolean(
          evtProcessedKey && cfg.processedSlackEvents && evtProcessedKey in cfg.processedSlackEvents,
        );
        const prevEvtVal = evtProcessedKey ? cfg.processedSlackEvents?.[evtProcessedKey] : undefined;
        this.markProcessedSlackEvent(msgKey, params.eventId);
        try {
          await this.saveConfig();
        } catch (err) {
          if (isUnboundPreCutoverChild) {
            link.lastCoverageGap = prevCoverageGap;
          }
          const curProcessed = cfg.processedSlackEvents;
          if (curProcessed) {
            if (hadMsgKey && prevMsgVal !== undefined) {
              curProcessed[msgKey] = prevMsgVal;
            } else {
              delete curProcessed[msgKey];
            }
            if (evtProcessedKey) {
              if (hadEvtKey && prevEvtVal !== undefined) {
                curProcessed[evtProcessedKey] = prevEvtVal;
              } else {
                delete curProcessed[evtProcessedKey];
              }
            }
          }
          throw err;
        }
        return null;
      }

      // Backpressure: when all MAX_INBOUND_DELIVERIES slots are occupied by pending items,
      // reject BEFORE mutating config or ACKing so Slack retains/retries until backlog drains!
      const pendingCount = Object.values(inboundDeliveries).filter(
        (entry) => entry && entry.status !== "delivered",
      ).length;
      if (pendingCount >= MAX_INBOUND_DELIVERIES) {
        throw new Error("Slack inbound inbox full; deferring ACK until pending backlog drains");
      }

      const isChild = Boolean(params.threadTs && params.threadTs !== params.ts);
      const rootThreadTs = params.threadTs || params.ts;
      const bindingKey = makeThreadBindingKey(params.channelId, rootThreadTs);
      const parentBinding = isChild ? threadBindings[bindingKey] : undefined;
      const initialStatus: SlackInboundDeliveryStatus =
        isChild && !parentBinding ? "awaiting_parent" : "queued";

      const nowIso = new Date(this.now()).toISOString();
      const record: SlackInboundDelivery = {
        slackChannelId: params.channelId,
        ts: params.ts,
        ...(params.threadTs ? { threadTs: params.threadTs } : {}),
        ...(params.eventId ? { eventId: params.eventId } : {}),
        userId: params.userId,
        ...(params.teamId ? { teamId: params.teamId } : {}),
        text: params.text,
        boardChannel: link.boardChannel,
        teamIdRef: link.teamId,
        idempotencyKey: `slack:${msgKey}`,
        status: initialStatus,
        ...(parentBinding ? { hq2ThreadId: parentBinding.hq2ThreadId } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const hadPrev = Object.prototype.hasOwnProperty.call(inboundDeliveries, msgKey);
      const prevEntry = hadPrev ? inboundDeliveries[msgKey] : undefined;
      inboundDeliveries[msgKey] = record;
      cfg.inboundDeliveries = trimInboundDeliveries(inboundDeliveries, MAX_INBOUND_DELIVERIES);
      try {
        await this.saveConfig();
      } catch (err) {
        // Per-key rollback on the CURRENT cfg.inboundDeliveries map so concurrent accepted
        // writes (which may have compacted cfg.inboundDeliveries) are NEVER clobbered!
        const currentMap = cfg.inboundDeliveries;
        if (currentMap) {
          if (hadPrev && prevEntry !== undefined) {
            currentMap[msgKey] = prevEntry;
          } else {
            delete currentMap[msgKey];
          }
        }
        throw err;
      }
      return record;
    })();

    this.inFlightInboxPersist.set(msgKey, persistPromise);
    if (evtKey) this.inFlightInboxPersist.set(evtKey, persistPromise);

    try {
      return await persistPromise;
    } finally {
      if (this.inFlightInboxPersist.get(msgKey) === persistPromise) {
        this.inFlightInboxPersist.delete(msgKey);
      }
      if (evtKey && this.inFlightInboxPersist.get(evtKey) === persistPromise) {
        this.inFlightInboxPersist.delete(evtKey);
      }
    }
  }

  /**
   * Drains all durable non-delivered inbound inbox items in deterministic order:
   * roots BEFORE children, chronologically by `compareSlackTs(a.ts, b.ts)`.
   * - Never loses `"queued"` / `"submitting"` items on restart even if Slack history is empty!
   * - When `includeUncertain: true` (startup/reconnect recovery or redelivery) AND `item.idempotencyKey`
   *   is present AND `ctx.boardReadThread` is available, retries `"uncertain"` items with the exact
   *   saved `idempotencyKey` so pre-commit outages recover once while already-committed writes deduplicate!
   */
  async drainInboundInbox(options?: { includeUncertain?: boolean }): Promise<void> {
    const cfg = this.getConfig();
    const entries = Object.entries(cfg.inboundDeliveries ?? {});
    if (entries.length === 0) return;

    const includeUncertain = options?.includeUncertain === true;
    const candidates = entries
      .filter(([msgKey, item]) => {
        if (!item || item.status === "delivered") return false;
        // Never drain an entry whose initial inbox saveConfig() is still uncommitted in flight!
        if (this.inFlightInboxPersist.has(msgKey)) return false;
        if (this.hasProcessedSlackEvent(msgKey, item.eventId)) return false;
        if (item.kind === "private_assignment" || item.kind === "dm_assignment") {
          if (item.status === "uncertain" && !includeUncertain) return false;
          return Boolean(item.assignmentId && item.text !== undefined);
        }
        if (item.status === "uncertain") {
          if (!includeUncertain || !item.idempotencyKey || !this.ctx.boardReadThread || item.text === undefined) {
            return false;
          }
        }
        if (item.text === undefined) return false;
        const link =
          (item.teamIdRef ? cfg.teamLinks?.[item.teamIdRef] : undefined) ??
          this.findTeamLinkBySlackChannel(item.slackChannelId);
        if (!link || link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) {
          return false;
        }
        if (link.cutoverAfterTs && compareSlackTs(item.ts, link.cutoverAfterTs) <= 0) {
          return false;
        }
        return true;
      })
      .sort(([, a], [, b]) => {
        const aIsChild = Boolean(a.threadTs && a.threadTs !== a.ts) ? 1 : 0;
        const bIsChild = Boolean(b.threadTs && b.threadTs !== b.ts) ? 1 : 0;
        if (aIsChild !== bIsChild) return aIsChild - bIsChild;
        return compareSlackTs(a.ts, b.ts);
      });

    for (const [msgKey] of candidates) {
      await this.drainInboundItem(msgKey, {
        includeUncertain,
        rethrowOnError: false,
      }).catch(() => false);
    }
  }

  private async drainInboundItem(
    msgKey: string,
    options?: { includeUncertain?: boolean; rethrowOnError?: boolean },
  ): Promise<boolean> {
    const existingDrain = this.inFlightDrainItems.get(msgKey);
    if (existingDrain) {
      return await existingDrain;
    }

    const cfg = this.getConfig();
    const item = cfg.inboundDeliveries?.[msgKey];
    if (!item || item.status === "delivered") return false;

    const rootThreadTs = item.threadTs || item.ts;
    const slackThreadKey = makeThreadBindingKey(item.slackChannelId, rootThreadTs);
    const prevThreadTail = this.inFlightSlackThreads.get(slackThreadKey) ?? Promise.resolve();

    const runPromise = prevThreadTail
      .catch(() => {})
      .then(() =>
        this.executeDrainSingleItem(msgKey, {
          includeUncertain: options?.includeUncertain === true,
          rethrowOnError: options?.rethrowOnError === true,
          skipChildWake: false,
        }),
      );
    const tailVoid = runPromise.then(
      () => undefined,
      () => undefined,
    );

    this.inFlightDrainItems.set(msgKey, runPromise);
    this.inFlightSlackThreads.set(slackThreadKey, tailVoid);

    try {
      return await runPromise;
    } finally {
      if (this.inFlightDrainItems.get(msgKey) === runPromise) {
        this.inFlightDrainItems.delete(msgKey);
      }
      if (this.inFlightSlackThreads.get(slackThreadKey) === tailVoid) {
        this.inFlightSlackThreads.delete(slackThreadKey);
      }
    }
  }

  private async tryFetchAndDrainParentRoot(
    link: SlackTeamLink,
    channelId: string,
    parentTs: string,
  ): Promise<boolean> {
    const cfg = this.getConfig();
    if (!cfg.slackUserId) return false;
    if (link.cutoverAfterTs && compareSlackTs(parentTs, link.cutoverAfterTs) <= 0) {
      return false;
    }

    let botToken: string | undefined;
    try {
      const tokens = await this.secretStore.load();
      botToken = tokens.botToken;
    } catch {
      return false;
    }
    if (!botToken) return false;

    let parentMsg: SlackHistoryMessage | undefined;
    try {
      const res = await this.api.getThreadReplies(botToken, channelId, parentTs, { limit: 10 });
      parentMsg = res.messages.find((m) => m.ts === parentTs);
    } catch {
      return false;
    }
    if (!parentMsg || this.isBotOrSelfEvent(parentMsg) || !parentMsg.user) {
      return false;
    }
    if (parentMsg.user !== cfg.slackUserId) {
      return false;
    }

    const parentKey = `${channelId}:${parentTs}`;
    const { inboundDeliveries } = this.ensureMaps();
    if (!inboundDeliveries[parentKey]) {
      const nowIso = new Date(this.now()).toISOString();
      inboundDeliveries[parentKey] = {
        slackChannelId: channelId,
        ts: parentTs,
        userId: parentMsg.user,
        ...(cfg.workspaceTeamId ? { teamId: cfg.workspaceTeamId } : {}),
        text: parentMsg.text ?? "",
        boardChannel: link.boardChannel,
        teamIdRef: link.teamId,
        idempotencyKey: `slack:${parentKey}`,
        status: "queued",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      cfg.inboundDeliveries = trimInboundDeliveries(inboundDeliveries, MAX_INBOUND_DELIVERIES);
      await this.saveConfig();
    }

    return await this.executeDrainSingleItem(parentKey, {
      includeUncertain: false,
      rethrowOnError: false,
      skipChildWake: true,
    });
  }

  private async drainAwaitingChildrenDirect(channelId: string, rootTs: string): Promise<void> {
    const cfg = this.getConfig();
    const children = Object.entries(cfg.inboundDeliveries ?? {})
      .filter(
        ([, item]) =>
          item &&
          item.status === "awaiting_parent" &&
          item.slackChannelId === channelId &&
          item.threadTs === rootTs &&
          item.ts !== rootTs,
      )
      .sort(([, a], [, b]) => compareSlackTs(a.ts, b.ts));

    for (const [childKey] of children) {
      await this.executeDrainSingleItem(childKey, {
        includeUncertain: false,
        rethrowOnError: false,
        skipChildWake: true,
      }).catch(() => false);
    }
  }

  private async executeDrainSingleItem(
    msgKey: string,
    options: { includeUncertain: boolean; rethrowOnError: boolean; skipChildWake: boolean },
  ): Promise<boolean> {
    const cfg = this.getConfig();
    const { agentIdentities, threadBindings, inboundDeliveries } = this.ensureMaps();
    const item = inboundDeliveries[msgKey];
    if (!item || item.status === "delivered") return false;
    if (this.inFlightInboxPersist.has(msgKey)) return false;
    if (this.hasProcessedSlackEvent(msgKey, item.eventId)) return false;
    if (item.status === "uncertain" && !options.includeUncertain) return false;

    if (item.kind === "private_assignment" || item.kind === "dm_assignment") {
      return await this.executeDrainPrivateAssignmentItem(msgKey, item, options.rethrowOnError);
    }

    const link =
      (item.teamIdRef ? cfg.teamLinks?.[item.teamIdRef] : undefined) ??
      this.findTeamLinkBySlackChannel(item.slackChannelId);
    if (!link || link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) {
      return false;
    }
    if (link.cutoverAfterTs && compareSlackTs(item.ts, link.cutoverAfterTs) <= 0) {
      return false;
    }

    // Reconcile uncertain reply/root if hq2ThreadId is already known before retrying
    if (item.status === "uncertain" && item.hq2ThreadId && this.ctx.boardReadThread) {
      try {
        const thread = await this.ctx.boardReadThread(item.hq2ThreadId);
        const all = thread ? [thread.root, ...(thread.replies ?? [])] : [];
        const found = all.find((m) => m.labels?.slack_source === msgKey);
        if (found) {
          item.status = "delivered";
          item.hq2MessageId = found.id;
          item.updatedAt = new Date(this.now()).toISOString();
          this.markProcessedSlackEvent(msgKey, item.eventId);
          await this.saveConfig();
          return true;
        }
      } catch {
        // fall through to idempotent retry below
      }
    }

    const isChild = Boolean(item.threadTs && item.threadTs !== item.ts);
    const rootThreadTs = item.threadTs || item.ts;
    const bindingKey = makeThreadBindingKey(item.slackChannelId, rootThreadTs);
    let existingBinding = threadBindings[bindingKey];

    // NEVER turn a threaded Slack reply into a Board root!
    if (isChild && !existingBinding) {
      const parentKey = `${item.slackChannelId}:${item.threadTs}`;
      const parentInbound = inboundDeliveries[parentKey];
      const isPreCutoverParent = Boolean(
        link.cutoverAfterTs && compareSlackTs(item.threadTs!, link.cutoverAfterTs) <= 0,
      );

      if (isPreCutoverParent) {
        // Phase 1: keep unbound pre-cutover cloud-synced clarifications pending until
        // explicit operator `hq2 slack thread link` repair (never create a duplicate Board root!).
      } else if (!parentInbound) {
        await this.tryFetchAndDrainParentRoot(link, item.slackChannelId, item.threadTs!);
        existingBinding = threadBindings[bindingKey];
      } else if (parentInbound.status === "queued" || parentInbound.status === "submitting") {
        await this.executeDrainSingleItem(parentKey, {
          includeUncertain: false,
          rethrowOnError: false,
          skipChildWake: true,
        });
        existingBinding = threadBindings[bindingKey];
      }

      if (!existingBinding) {
        let dirty = false;
        if (item.status !== "awaiting_parent") {
          item.status = "awaiting_parent";
          item.updatedAt = new Date(this.now()).toISOString();
          dirty = true;
        }
        if (isPreCutoverParent) {
          const notice = formatUnboundPreCutoverThreadNotice(
            item.slackChannelId,
            item.threadTs!,
            item.ts,
          );
          if (link.lastCoverageGap !== notice) {
            link.lastCoverageGap = notice;
            dirty = true;
          }
        }
        if (dirty) {
          await this.saveConfig();
        }
        return false;
      }
    }

    const teamSessions = this.ctx.listSessions
      ? await this.ctx.listSessions().catch(() => [])
      : [];
    const translatedText = translateSlackMentionsToBoard({
      text: item.text ?? "",
      teamId: link.teamId,
      hubBotUserId: cfg.hubBotUserId,
      agentIdentities,
      teamSessions,
    });
    if (!translatedText) {
      item.status = "delivered";
      item.updatedAt = new Date(this.now()).toISOString();
      this.markProcessedSlackEvent(msgKey, item.eventId);
      await this.saveConfig();
      return false;
    }

    const labels = { slack_source: msgKey };
    const idempotencyKey = item.idempotencyKey || `slack:${msgKey}`;

    // Write-ahead persist `status: "submitting"` BEFORE calling Board post/reply
    item.status = "submitting";
    item.idempotencyKey = idempotencyKey;
    if (existingBinding) {
      item.hq2ThreadId = existingBinding.hq2ThreadId;
    }
    item.updatedAt = new Date(this.now()).toISOString();
    await this.saveConfig();

    try {
      let posted: SlackBoardMessage | null = null;
      let resolvedThreadId: string;
      const targetBoardChannel = item.boardChannel || link.boardChannel;

      if (existingBinding) {
        if (!this.ctx.boardReply) {
          throw new Error("Host context does not provide boardReply().");
        }
        posted = await this.ctx.boardReply({
          threadId: existingBinding.hq2ThreadId,
          text: translatedText,
          labels,
          idempotencyKey,
        });
        if (!posted || typeof posted.id !== "string" || posted.id.trim().length === 0) {
          throw new Error("boardReply() did not return a positive BoardMessage receipt with an ID.");
        }
        resolvedThreadId = existingBinding.hq2ThreadId;
        if (compareSlackTs(item.ts, existingBinding.lastSeenReplyTs) > 0) {
          existingBinding.lastSeenReplyTs = item.ts;
        }
        existingBinding.updatedAt = new Date(this.now()).toISOString();
      } else {
        if (!this.ctx.boardPost) {
          throw new Error("Host context does not provide boardPost().");
        }
        try {
          posted = await this.ctx.boardPost({
            channel: targetBoardChannel,
            text: translatedText,
            labels,
            idempotencyKey,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Fallback to local team conversation when hosted Board is unconfigured
          if (
            !targetBoardChannel.startsWith("team:") &&
            /not configured|no board|board.*unconfigured/i.test(errMsg)
          ) {
            posted = await this.ctx.boardPost({
              channel: `team:${link.teamId}`,
              text: translatedText,
              labels,
              idempotencyKey,
            });
          } else {
            throw err;
          }
        }
        if (!posted || typeof posted.id !== "string" || posted.id.trim().length === 0) {
          throw new Error("boardPost() did not return a positive BoardMessage receipt with an ID.");
        }
        resolvedThreadId = posted.id;
        const nowIso = new Date(this.now()).toISOString();
        threadBindings[bindingKey] = {
          slackChannelId: item.slackChannelId,
          rootThreadTs,
          hq2ThreadId: posted.id,
          teamId: link.teamId,
          boardChannel: posted.channel || targetBoardChannel,
          lastSeenReplyTs: item.ts,
          updatedAt: nowIso,
        };
        cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
      }

      // Advance channel history watermark only for top-level messages (or if unset)
      if (!isChild) {
        if (compareSlackTs(item.ts, link.lastHistoryTs) > 0) {
          link.lastHistoryTs = item.ts;
        }
      }

      const doneIso = new Date(this.now()).toISOString();
      const currentInbound = cfg.inboundDeliveries ?? (cfg.inboundDeliveries = {});
      currentInbound[msgKey] = {
        ...item,
        status: "delivered",
        hq2MessageId: posted.id,
        hq2ThreadId: resolvedThreadId,
        updatedAt: doneIso,
      };
      this.markProcessedSlackEvent(msgKey, item.eventId);
      await this.saveConfig();

      // Wake any out-of-order `"awaiting_parent"` children now that the root threadBinding exists!
      if (!isChild && !options.skipChildWake) {
        await this.drainAwaitingChildrenDirect(item.slackChannelId, item.ts);
      }
      return true;
    } catch (err) {
      const failIso = new Date(this.now()).toISOString();
      const currentInbound = cfg.inboundDeliveries ?? (cfg.inboundDeliveries = {});
      currentInbound[msgKey] = {
        ...item,
        status: "uncertain",
        updatedAt: failIso,
      };
      await this.saveConfig();
      if (options.rethrowOnError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(
        `Slack inbound delivery for ${msgKey} transitioned to "uncertain": ${redactSecretsInText(msg)}`,
      );
      return false;
    }
  }

  /**
   * Direct channel message handler (used by catch-up and direct callers like `LOST_BOARD_RESPONSE` & `PARALLEL_THREAD`).
   * - Enforces authorization, pause state, and `cutoverAfterTs` (never filtering live messages by `lastHistoryTs`).
   * - Serializes messages per Slack thread key `${channelId}:${threadTs ?? ts}` so a root and immediate
   *   reply never split into two Board threads.
   * - Preserves fail-closed `"uncertain"` protection on direct redelivery calls (never blindly duplicate-posting
   *   on a second `handleIncomingChannelMessage` call when mock/caller ignores `idempotencyKey`).
   */
  async handleIncomingChannelMessage(params: {
    channelId: string;
    ts: string;
    threadTs?: string;
    userId: string;
    teamId?: string;
    text: string;
    eventId?: string;
  }): Promise<boolean> {
    await this.awaitInFlightCutoverIfNeeded(params.channelId, params.ts);
    const link = this.validateInboundChannelAuthorization(params);
    if (!link) return false;

    const msgKey = `${params.channelId}:${params.ts}`;
    const evtKey = params.eventId ? `event:${params.eventId}` : undefined;

    const existingInFlight =
      this.inFlightInboundEvents.get(msgKey) ??
      (evtKey ? this.inFlightInboundEvents.get(evtKey) : undefined);
    if (existingInFlight) {
      return await existingInFlight;
    }

    const cfg = this.getConfig();
    if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
      return false;
    }

    const existingInbound = cfg.inboundDeliveries?.[msgKey];
    if (existingInbound) {
      if (existingInbound.status === "delivered") {
        return false;
      }
      if (existingInbound.status === "uncertain") {
        // Reconcile against Board thread if hq2ThreadId is known; otherwise NEVER blindly duplicate-post on direct retry!
        if (existingInbound.hq2ThreadId && this.ctx.boardReadThread) {
          try {
            const thread = await this.ctx.boardReadThread(existingInbound.hq2ThreadId);
            const all = thread ? [thread.root, ...(thread.replies ?? [])] : [];
            const found = all.find((m) => m.labels?.slack_source === msgKey);
            if (found) {
              existingInbound.status = "delivered";
              existingInbound.hq2MessageId = found.id;
              existingInbound.updatedAt = new Date(this.now()).toISOString();
              this.markProcessedSlackEvent(msgKey, params.eventId);
              await this.saveConfig();
              return false;
            }
          } catch {
            // keep uncertain fail-closed
          }
        }
        return false;
      }
      if (existingInbound.status === "submitting") {
        existingInbound.status = "uncertain";
        existingInbound.updatedAt = new Date(this.now()).toISOString();
        await this.saveConfig();
        return false;
      }
    }

    // Hold direct threaded replies whose root is explicitly in unresolved submitting/uncertain state
    // (without poisoning the child record in inboundDeliveries).
    const isChild = Boolean(params.threadTs && params.threadTs !== params.ts);
    if (isChild) {
      const bindingKey = makeThreadBindingKey(params.channelId, params.threadTs!);
      const existingBinding = cfg.threadBindings?.[bindingKey];
      if (!existingBinding) {
        const rootKey = `${params.channelId}:${params.threadTs}`;
        const rootInbound = cfg.inboundDeliveries?.[rootKey];
        if (rootInbound && (rootInbound.status === "submitting" || rootInbound.status === "uncertain")) {
          throw new Error(
            `Holding Slack reply ${msgKey} while root message ${rootKey} is ${rootInbound.status}.`,
          );
        }
      }
    }

    const runPromise = (async (): Promise<boolean> => {
      const persisted = await this.persistInboundEvent(params);
      if (!persisted || persisted.status === "delivered") {
        return false;
      }
      return await this.drainInboundItem(msgKey, {
        includeUncertain: false,
        rethrowOnError: true,
      });
    })();

    this.inFlightInboundEvents.set(msgKey, runPromise);
    if (evtKey) this.inFlightInboundEvents.set(evtKey, runPromise);

    try {
      return await runPromise;
    } finally {
      if (this.inFlightInboundEvents.get(msgKey) === runPromise) {
        this.inFlightInboundEvents.delete(msgKey);
      }
      if (evtKey && this.inFlightInboundEvents.get(evtKey) === runPromise) {
        this.inFlightInboundEvents.delete(evtKey);
      }
    }
  }

  /**
   * Delivers an hq2 Board/local message back to Slack with:
   * - Synchronous single-flight dedupe per `message.id` BEFORE any `await` (concurrent live + replay -> 1 Slack post)
   * - Per-`hq2ThreadId` serialization so hq2-originated roots create a `threadBinding` before follow-up replies post in-thread
   * - Strict `noSync` privacy enforcement and write-ahead durability (`submitting` -> `delivered` / `delivery_unavailable` / `uncertain`)
   * - Real per-agent Identity App posting and zero echo loops.
   */
  async handleOutboundBoardMessage(
    threadId: string,
    message: SlackBoardMessage,
    options?: { exportable?: boolean },
  ): Promise<boolean> {
    if (!message?.id || !message.text?.trim()) return false;

    // 1. Echo suppression + lost-root recovery:
    // If a Board event carries `slack_source`, reconcile/restore its threadBinding and inboundDelivery
    // BEFORE returning false so a previously lost Board root response recovers cleanly!
    const slackSource = message.labels?.slack_source?.trim();
    if (slackSource) {
      const colonIdx = slackSource.indexOf(":");
      if (colonIdx > 0 && colonIdx < slackSource.length - 1) {
        const srcChannel = slackSource.slice(0, colonIdx);
        const srcTs = slackSource.slice(colonIdx + 1);
        const srcLink = this.findTeamLinkBySlackChannel(srcChannel);
        if (
          srcLink &&
          srcLink.transport !== "cloud_sync" &&
          srcLink.pausedAwaitingCloudDisable !== true
        ) {
          const isRootMessage = !message.threadId || message.threadId === message.id;
          const cfg = this.getConfig();
          const { threadBindings, inboundDeliveries } = this.ensureMaps();
          const nowIso = new Date(this.now()).toISOString();
          let dirty = false;

          if (isRootMessage) {
            const bindingKey = makeThreadBindingKey(srcChannel, srcTs);
            const existing = threadBindings[bindingKey];
            if (!existing || existing.hq2ThreadId !== message.id) {
              threadBindings[bindingKey] = {
                slackChannelId: srcChannel,
                rootThreadTs: srcTs,
                hq2ThreadId: message.id,
                teamId: srcLink.teamId,
                boardChannel: message.channel || srcLink.boardChannel,
                lastSeenReplyTs: existing?.lastSeenReplyTs ?? srcTs,
                updatedAt: nowIso,
              };
              cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
              dirty = true;
            }
            if (compareSlackTs(srcTs, srcLink.lastHistoryTs) > 0) {
              srcLink.lastHistoryTs = srcTs;
              dirty = true;
            }
            const prevInbound = inboundDeliveries[slackSource];
            if (
              !prevInbound ||
              prevInbound.status !== "delivered" ||
              prevInbound.hq2MessageId !== message.id
            ) {
              inboundDeliveries[slackSource] = {
                ...(prevInbound ?? {}),
                slackChannelId: prevInbound?.slackChannelId ?? srcChannel,
                ts: prevInbound?.ts ?? srcTs,
                status: "delivered",
                hq2MessageId: message.id,
                hq2ThreadId: message.id,
                updatedAt: nowIso,
              };
              cfg.inboundDeliveries = trimInboundDeliveries(inboundDeliveries, MAX_INBOUND_DELIVERIES);
              this.markProcessedSlackEvent(slackSource, prevInbound?.eventId);
              dirty = true;
            }
          } else {
            const prevInbound = inboundDeliveries[slackSource];
            if (prevInbound && prevInbound.status !== "delivered") {
              inboundDeliveries[slackSource] = {
                ...prevInbound,
                status: "delivered",
                hq2MessageId: message.id,
                hq2ThreadId: message.threadId || threadId,
                updatedAt: nowIso,
              };
              cfg.inboundDeliveries = trimInboundDeliveries(inboundDeliveries, MAX_INBOUND_DELIVERIES);
              this.markProcessedSlackEvent(slackSource, prevInbound.eventId);
              dirty = true;
            }
          }

          if (dirty) {
            await this.saveConfig();
          }
          if (isRootMessage) {
            await this.drainAwaitingChildrenDirect(srcChannel, srcTs);
          }
        }
      }
      return false;
    }

    // 2. SYNCHRONOUSLY BEFORE ANY AWAIT: join in-flight promise or skip already-recorded delivery!
    const existingInFlight = this.inFlightOutboundMessages.get(message.id);
    if (existingInFlight) {
      return await existingInFlight;
    }
    const cfg = this.getConfig();
    if (cfg.outboundDeliveries?.[message.id]) {
      return false;
    }

    // 3. SYNCHRONOUSLY enqueue onto per-hq2ThreadId serializer & register in inFlightOutboundMessages!
    const prevThreadTail = this.inFlightOutboundThreads.get(threadId) ?? Promise.resolve();
    const runPromise = prevThreadTail
      .catch(() => {})
      .then(() => this.executeOutboundBoardMessage(threadId, message, options));
    const tailVoid = runPromise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightOutboundMessages.set(message.id, runPromise);
    this.inFlightOutboundThreads.set(threadId, tailVoid);

    try {
      return await runPromise;
    } finally {
      if (this.inFlightOutboundMessages.get(message.id) === runPromise) {
        this.inFlightOutboundMessages.delete(message.id);
      }
      if (this.inFlightOutboundThreads.get(threadId) === tailVoid) {
        this.inFlightOutboundThreads.delete(threadId);
      }
    }
  }

  private resolveOutboundSender(params: {
    message: SlackBoardMessage;
    teamId: string;
    agentIdentities: Record<string, SlackAgentIdentity>;
    tokens: SlackTokens;
  }): {
    senderToken?: string;
    matchedIdentity?: SlackAgentIdentity;
    useCustomizeFallback: boolean;
    fallbackUsername: string;
    fallbackIconEmoji: string;
  } {
    const authorProfile = params.message.by?.profile?.trim();
    const matchedIdentity = authorProfile
      ? findAgentIdentityForMessage({
          message: params.message,
          teamId: params.teamId,
          agentIdentities: params.agentIdentities,
        })
      : undefined;
    const agentBotToken =
      matchedIdentity && matchedIdentity.status === "active"
        ? params.tokens.agentTokens?.[matchedIdentity.agentKey]?.botToken
        : undefined;
    const senderToken = agentBotToken ?? params.tokens.botToken;
    const useCustomizeFallback = !agentBotToken;
    const fallbackUsername = authorProfile
      ? matchedIdentity?.agentName ?? params.message.by?.name ?? authorProfile
      : params.message.by?.name && params.message.by.name.toLowerCase() !== "you"
        ? params.message.by.name
        : "hq2 (operator)";
    const fallbackIconEmoji = deterministicAgentIconEmoji(fallbackUsername);
    return {
      senderToken,
      matchedIdentity,
      useCustomizeFallback,
      fallbackUsername,
      fallbackIconEmoji,
    };
  }

  private async postMessageWithRateLimitRetry(
    token: string,
    params: Parameters<SlackApiClient["postMessage"]>[1],
    options?: { maxRetries?: number },
  ): Promise<{ channel: string; ts: string }> {
    const maxRetries = options?.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.api.postMessage(token, params);
      } catch (err) {
        const isRateLimited =
          err instanceof SlackApiError &&
          (err.statusCode === 429 || err.slackError === "ratelimited");
        if (!isRateLimited || attempt >= maxRetries) {
          throw err;
        }
        const retrySec =
          typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds)
            ? Math.max(0, err.retryAfterSeconds)
            : 1;
        const waitMs = Math.min(Math.round(retrySec * 1000), 60_000);
        await this.sleepFn(waitMs);
      }
    }
  }

  private formatMaterializedRootText(root: SlackBoardMessage, link: SlackTeamLink): string {
    const baseText = root.text.trim();
    const rootMs = Date.parse(root.createdAt);
    const linkedMs = Date.parse(link.linkedAt);
    if (Number.isFinite(rootMs) && Number.isFinite(linkedMs) && rootMs < linkedMs) {
      return `${baseText}\n_[Original thread · ${formatUtcTimestamp(root.createdAt)}]_`;
    }
    return baseText;
  }

  /**
   * Materializes an unbound Board/local thread root into a linked Slack channel ONCE,
   * serialized via `inFlightThreadMaterializations` per `hq2ThreadId` so concurrent live
   * replies or concurrent backfill runs NEVER create duplicate Slack root messages.
   */
  private async materializeBoardThreadRoot(params: {
    hq2ThreadId: string;
    link: SlackTeamLink;
    rootMessage?: SlackBoardMessage;
    retryRateLimit?: boolean;
    replayFloor?: {
      createdAt?: string;
      messageId?: string;
      exclusive?: boolean;
    };
  }): Promise<SlackThreadBinding | null> {
    const existing = this.findBindingByHq2ThreadId(params.hq2ThreadId);
    if (existing) {
      return existing;
    }

    const inFlight = this.inFlightThreadMaterializations.get(params.hq2ThreadId);
    if (inFlight) {
      return await inFlight;
    }

    const materializePromise = (async (): Promise<SlackThreadBinding | null> => {
      const cfg = this.getConfig();
      const { agentIdentities, threadBindings, outboundDeliveries } = this.ensureMaps();

      const rechecked = this.findBindingByHq2ThreadId(params.hq2ThreadId);
      if (rechecked) {
        return rechecked;
      }

      if (
        params.link.transport === "cloud_sync" ||
        params.link.pausedAwaitingCloudDisable === true
      ) {
        return null;
      }

      let root = params.rootMessage;
      if (!root) {
        if (!this.ctx.boardReadThread) return null;
        const thread = await this.ctx
          .boardReadThread(params.hq2ThreadId, { tail: 10, authoritative: true, fresh: true })
          .catch(() => null);
        if (!thread?.root?.id || thread.authoritative === false) return null;
        root = thread.root;
      }

      if (!root.id || !root.text?.trim()) {
        return null;
      }

      // Fail-closed cross-channel isolation: never materialize a root belonging to a different channel/team!
      if (!doesBoardChannelMatchTeamLink(root.channel, params.link)) {
        this.ctx.log(
          `Refused to materialize Board thread "${root.id}" from mismatched channel "${root.channel ?? "(unknown)"}" into team "${params.link.teamName}" (${params.link.boardChannel}).`,
        );
        return null;
      }

      if (isMessageNonExportable(root)) {
        if (!outboundDeliveries[root.id]) {
          outboundDeliveries[root.id] = {
            hq2MessageId: root.id,
            slackChannelId: params.link.slackChannelId,
            rootThreadTs: "",
            status: "skipped_no_sync",
            updatedAt: new Date(this.now()).toISOString(),
          };
          cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
          await this.saveConfig();
        }
        return null;
      }

      const replayFloorPatch: Partial<SlackThreadBinding> = {
        ...(params.replayFloor?.createdAt
          ? { replayFloorCreatedAt: params.replayFloor.createdAt }
          : {}),
        ...(params.replayFloor?.messageId
          ? { replayFloorMessageId: params.replayFloor.messageId }
          : {}),
        ...(params.replayFloor?.exclusive === true ? { replayFloorExclusive: true } : {}),
      };

      // If this Board root originated from this exact Slack channel (`labels.slack_source`),
      // recover its original Slack parent binding without posting a duplicate root!
      const existingSlackSource = parseSlackSourceForChannel(root, params.link.slackChannelId);
      if (existingSlackSource) {
        const doneIso = new Date(this.now()).toISOString();
        const bindingKey = makeThreadBindingKey(params.link.slackChannelId, existingSlackSource.ts);
        const priorBinding = threadBindings[bindingKey];
        const recovered: SlackThreadBinding = {
          slackChannelId: params.link.slackChannelId,
          rootThreadTs: existingSlackSource.ts,
          hq2ThreadId: root.id,
          teamId: params.link.teamId,
          boardChannel: root.channel || params.link.boardChannel,
          lastSeenReplyTs:
            maxSlackTs(priorBinding?.lastSeenReplyTs, existingSlackSource.ts) ??
            existingSlackSource.ts,
          ...replayFloorPatch,
          updatedAt: doneIso,
        };
        threadBindings[bindingKey] = recovered;
        cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
        if (compareSlackTs(existingSlackSource.ts, params.link.lastHistoryTs) > 0) {
          params.link.lastHistoryTs = existingSlackSource.ts;
        }
        const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
        deliveries[root.id] = {
          hq2MessageId: root.id,
          slackChannelId: params.link.slackChannelId,
          rootThreadTs: existingSlackSource.ts,
          status: "delivered",
          slackTs: existingSlackSource.ts,
          updatedAt: doneIso,
        };
        cfg.outboundDeliveries = trimBoundedRecord(deliveries, MAX_OUTBOUND_DELIVERIES);
        this.markProcessedSlackEvent(`${params.link.slackChannelId}:${existingSlackSource.ts}`);
        await this.saveConfig();
        return recovered;
      }

      const prevDelivery = outboundDeliveries[root.id];
      if (prevDelivery) {
        if (prevDelivery.status === "delivered" && prevDelivery.slackTs) {
          const bindingKey = makeThreadBindingKey(params.link.slackChannelId, prevDelivery.slackTs);
          const restored: SlackThreadBinding = threadBindings[bindingKey] ?? {
            slackChannelId: params.link.slackChannelId,
            rootThreadTs: prevDelivery.slackTs,
            hq2ThreadId: root.id,
            teamId: params.link.teamId,
            boardChannel: root.channel || params.link.boardChannel,
            lastSeenReplyTs: prevDelivery.slackTs,
            ...replayFloorPatch,
            updatedAt: new Date(this.now()).toISOString(),
          };
          threadBindings[bindingKey] = restored;
          cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
          await this.saveConfig();
          return restored;
        }
        return null;
      }

      const tokens = await this.secretStore.load();
      const sender = this.resolveOutboundSender({
        message: root,
        teamId: params.link.teamId,
        agentIdentities,
        tokens,
      });
      if (!sender.senderToken) return null;

      const rootText = this.formatMaterializedRootText(root, params.link);

      try {
        const nowIso = new Date(this.now()).toISOString();
        outboundDeliveries[root.id] = {
          hq2MessageId: root.id,
          slackChannelId: params.link.slackChannelId,
          rootThreadTs: "",
          agentKey: sender.matchedIdentity?.agentKey,
          status: "submitting",
          updatedAt: nowIso,
        };
        cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
        await this.saveConfig();

        const postPayload = {
          channel: params.link.slackChannelId,
          text: rootText,
          ...(sender.useCustomizeFallback
            ? { username: sender.fallbackUsername, iconEmoji: sender.fallbackIconEmoji }
            : {}),
        };
        const posted = params.retryRateLimit
          ? await this.postMessageWithRateLimitRetry(sender.senderToken, postPayload)
          : await this.api.postMessage(sender.senderToken, postPayload);

        const doneIso = new Date(this.now()).toISOString();
        const bindingKey = makeThreadBindingKey(params.link.slackChannelId, posted.ts);
        const binding: SlackThreadBinding = {
          slackChannelId: params.link.slackChannelId,
          rootThreadTs: posted.ts,
          hq2ThreadId: root.id,
          teamId: params.link.teamId,
          boardChannel: root.channel || params.link.boardChannel,
          lastSeenReplyTs: posted.ts,
          ...replayFloorPatch,
          updatedAt: doneIso,
        };
        threadBindings[bindingKey] = binding;
        cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
        if (compareSlackTs(posted.ts, params.link.lastHistoryTs) > 0) {
          params.link.lastHistoryTs = posted.ts;
        }
        const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
        deliveries[root.id] = {
          ...deliveries[root.id]!,
          rootThreadTs: posted.ts,
          status: "delivered",
          slackTs: posted.ts,
          updatedAt: doneIso,
        };
        this.markProcessedSlackEvent(`${params.link.slackChannelId}:${posted.ts}`);
        await this.saveConfig();
        return binding;
      } catch (err) {
        const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
        if (isDefiniteRateLimitError(err)) {
          // HTTP 429 is a definite Slack refusal (message was definitely NOT posted):
          // clear the submitting receipt so subsequent retries or backfill can recover cleanly!
          delete deliveries[root.id];
          await this.saveConfig();
          const msg = err instanceof Error ? err.message : String(err);
          this.ctx.log(
            `Slack pre-link thread root materialization for ${root.id} rate-limited (retryable): ${redactSecretsInText(msg)}`,
          );
          return null;
        }
        const failIso = new Date(this.now()).toISOString();
        const status: SlackOutboundDelivery["status"] =
          err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)
            ? "delivery_unavailable"
            : "uncertain";
        const prev = deliveries[root.id];
        deliveries[root.id] = {
          hq2MessageId: prev?.hq2MessageId ?? root.id,
          slackChannelId: prev?.slackChannelId ?? params.link.slackChannelId,
          rootThreadTs: prev?.rootThreadTs ?? "",
          agentKey: prev?.agentKey ?? sender.matchedIdentity?.agentKey,
          status,
          updatedAt: failIso,
        };
        await this.saveConfig();
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Slack pre-link thread root materialization for ${root.id} failed ("${status}"): ${redactSecretsInText(msg)}`,
        );
        return null;
      }
    })();

    this.inFlightThreadMaterializations.set(params.hq2ThreadId, materializePromise);
    try {
      return await materializePromise;
    } finally {
      if (this.inFlightThreadMaterializations.get(params.hq2ThreadId) === materializePromise) {
        this.inFlightThreadMaterializations.delete(params.hq2ThreadId);
      }
    }
  }

  private recordDeliveredReplyProgress(
    binding: SlackThreadBinding,
    reply: SlackBoardMessage,
  ): void {
    if (!reply?.id) return;
    // ONLY verified ordered Board history (`backfillTeam`, `replayOutboundBoundThreads`,
    // and read-only `compactBindingWatermarkFromBoard`) may advance
    // `deliveredThroughCreatedAt` / `deliveredThroughMessageId`!
    // A single live notification never proves earlier offline replies were delivered, so it
    // records only its own message ID into `deliveredAfterWatermarkIds` and NEVER silently
    // truncates/drops unretired IDs before ordered Board history retires them.
    const existing = new Set<string>(binding.deliveredAfterWatermarkIds ?? []);
    existing.add(reply.id);
    binding.deliveredAfterWatermarkIds = [...existing];
  }

  /**
   * Read-only watermark compaction against verified ordered Board history.
   * Advances `deliveredThroughCreatedAt` / `deliveredThroughMessageId` ONLY through the
   * contiguous delivered/settled prefix (stopping strictly before any missing/offline reply!)
   * and prunes retired IDs from `deliveredAfterWatermarkIds`. Never posts to Slack.
   */
  private async compactBindingWatermarkFromBoard(
    binding: SlackThreadBinding,
  ): Promise<boolean> {
    if (!this.ctx.boardReadThread) return false;
    try {
      const thread = await this.ctx.boardReadThread(binding.hq2ThreadId, {
        authoritative: true,
        fresh: true,
        ...(binding.deliveredThroughMessageId ? { after: binding.deliveredThroughMessageId } : {}),
      });
      if (!thread || thread.authoritative === false) return false;
      const sortedReplies = [...(thread.replies ?? [])].sort((a, b) =>
        compareIsoTimestamps(a.createdAt, b.createdAt),
      );
      return this.advanceContiguousWatermark(
        binding,
        sortedReplies,
        this.getConfig().outboundDeliveries ?? {},
        binding.slackChannelId,
        { afterApplied: thread.afterApplied === true },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(
        `Slack watermark compaction read failed for thread ${binding.hq2ThreadId}: ${redactSecretsInText(msg)}`,
      );
      return false;
    }
  }

  private async maybeCompactBindingWatermark(
    binding: SlackThreadBinding,
  ): Promise<boolean> {
    if (!this.ctx.boardReadThread) return false;
    const size = binding.deliveredAfterWatermarkIds?.length ?? 0;
    if (size < WATERMARK_COMPACT_THRESHOLD) {
      this.lastWatermarkCompactSize.delete(binding.hq2ThreadId);
      return false;
    }
    const prev = this.lastWatermarkCompactSize.get(binding.hq2ThreadId) ?? 0;
    const baseline = size < prev ? 0 : prev;
    if (size - baseline < WATERMARK_COMPACT_THRESHOLD) {
      return false;
    }
    const dirty = await this.compactBindingWatermarkFromBoard(binding);
    const remaining = binding.deliveredAfterWatermarkIds?.length ?? 0;
    if (remaining < WATERMARK_COMPACT_THRESHOLD) {
      this.lastWatermarkCompactSize.delete(binding.hq2ThreadId);
    } else {
      this.lastWatermarkCompactSize.set(binding.hq2ThreadId, remaining);
    }
    return dirty;
  }

  private recordPendingRetryFloor(
    binding: SlackThreadBinding,
    reply: SlackBoardMessage,
  ): void {
    const replyCreatedAt = reply.createdAt?.trim();
    if (!replyCreatedAt || !reply.id) return;
    if (
      !binding.pendingRetryFloorCreatedAt ||
      compareIsoTimestamps(replyCreatedAt, binding.pendingRetryFloorCreatedAt) < 0
    ) {
      binding.pendingRetryFloorCreatedAt = replyCreatedAt;
      binding.pendingRetryFloorMessageId = reply.id;
      binding.updatedAt = new Date(this.now()).toISOString();
    }
  }

  private advanceContiguousWatermark(
    binding: SlackThreadBinding,
    sortedReplies: SlackBoardMessage[],
    outboundDeliveries: Record<string, SlackOutboundDelivery>,
    linkSlackChannelId: string,
    options?: { afterApplied?: boolean },
  ): boolean {
    if (sortedReplies.length === 0) return false;
    const afterApplied = options?.afterApplied === true;
    const floorIdx = binding.replayFloorMessageId
      ? sortedReplies.findIndex((r) => r.id === binding.replayFloorMessageId)
      : -1;
    const wmIdx = binding.deliveredThroughMessageId
      ? sortedReplies.findIndex((r) => r.id === binding.deliveredThroughMessageId)
      : -1;
    const afterSet = new Set<string>(binding.deliveredAfterWatermarkIds ?? []);

    let lastContiguousIdx = -1;
    for (let idx = 0; idx < sortedReplies.length; idx++) {
      const reply = sortedReplies[idx]!;
      const settled =
        !reply?.id ||
        !reply.text?.trim() ||
        isMessageNonExportable(reply) ||
        Boolean(parseSlackSourceForChannel(reply, linkSlackChannelId)) ||
        isReplyBeforeReplayFloor(reply, idx, floorIdx, binding, afterApplied) ||
        isReplyAtOrBeforeDeliveryWatermark(reply, idx, wmIdx, binding, afterApplied) ||
        afterSet.has(reply.id) ||
        Boolean(
          outboundDeliveries[reply.id] && outboundDeliveries[reply.id]!.status !== "submitting",
        );
      if (!settled) {
        break;
      }
      lastContiguousIdx = idx;
    }

    if (lastContiguousIdx < 0) return false;
    const target = sortedReplies[lastContiguousIdx]!;
    if (!target?.id || !target.createdAt?.trim()) return false;

    let dirty = false;
    const cmpExisting = binding.deliveredThroughCreatedAt
      ? compareIsoTimestamps(target.createdAt, binding.deliveredThroughCreatedAt)
      : 1;
    const targetSeq = parseBoardMessageSeq(target.id);
    const existingSeq = parseBoardMessageSeq(binding.deliveredThroughMessageId);
    const seqAdvances = Boolean(
      targetSeq && existingSeq && targetSeq.prefix === existingSeq.prefix && targetSeq.seq > existingSeq.seq,
    );
    if (
      cmpExisting > 0 ||
      seqAdvances ||
      (cmpExisting === 0 &&
        (afterApplied || lastContiguousIdx > wmIdx || binding.deliveredThroughMessageId !== target.id))
    ) {
      binding.deliveredThroughCreatedAt = target.createdAt;
      binding.deliveredThroughMessageId = target.id;
      dirty = true;
    }

    if (binding.deliveredAfterWatermarkIds && binding.deliveredAfterWatermarkIds.length > 0) {
      const coveredIds = new Set(
        sortedReplies.slice(0, lastContiguousIdx + 1).map((r) => r.id),
      );
      const nextAfter = binding.deliveredAfterWatermarkIds.filter((id) => !coveredIds.has(id));
      if (nextAfter.length !== binding.deliveredAfterWatermarkIds.length) {
        if (nextAfter.length === 0) {
          delete binding.deliveredAfterWatermarkIds;
        } else {
          binding.deliveredAfterWatermarkIds = nextAfter;
        }
        dirty = true;
      }
    }

    if (binding.pendingRetryFloorCreatedAt) {
      const retryIdx = binding.pendingRetryFloorMessageId
        ? sortedReplies.findIndex((r) => r.id === binding.pendingRetryFloorMessageId)
        : -1;
      const passedRetry =
        retryIdx !== -1
          ? lastContiguousIdx >= retryIdx
          : compareIsoTimestamps(target.createdAt, binding.pendingRetryFloorCreatedAt) >= 0;
      if (passedRetry) {
        delete binding.pendingRetryFloorCreatedAt;
        delete binding.pendingRetryFloorMessageId;
        dirty = true;
      }
    }

    if (dirty) {
      binding.updatedAt = new Date(this.now()).toISOString();
    }
    return dirty;
  }

  private async executeOutboundBoardMessage(
    threadId: string,
    message: SlackBoardMessage,
    options?: { exportable?: boolean },
  ): Promise<boolean> {
    const cfg = this.getConfig();
    const {
      agentIdentities,
      threadBindings,
      pendingThreadMaterializations,
      outboundDeliveries,
    } = this.ensureMaps();

    if (outboundDeliveries[message.id]) {
      return false;
    }

    let existingBinding = this.findBindingByHq2ThreadId(threadId);
    let targetTeamLink: SlackTeamLink | undefined;
    let isNewHq2Root = false;

    if (existingBinding) {
      targetTeamLink = cfg.teamLinks?.[existingBinding.teamId];
      if (
        targetTeamLink?.transport === "cloud_sync" ||
        targetTeamLink?.pausedAwaitingCloudDisable === true
      ) {
        return false;
      }
    } else {
      // hq2-first thread creation OR on-demand materialization of a pre-link Board thread!
      const candidateLink = this.findTeamLinkByBoardChannel(message.channel);
      if (
        !candidateLink ||
        candidateLink.transport === "cloud_sync" ||
        candidateLink.pausedAwaitingCloudDisable === true
      ) {
        return false;
      }
      const isRootMessage = !message.threadId || message.threadId === message.id;
      if (!isRootMessage) {
        // Strict privacy guard BEFORE materializing: non-exportable replies NEVER materialize a pre-link thread!
        if (isMessageNonExportable(message, options?.exportable)) {
          const nowIso = new Date(this.now()).toISOString();
          outboundDeliveries[message.id] = {
            hq2MessageId: message.id,
            slackChannelId: candidateLink.slackChannelId,
            rootThreadTs: "",
            status: "skipped_no_sync",
            updatedAt: nowIso,
          };
          cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
          await this.saveConfig();
          return false;
        }

        // Durably record/preserve the EARLIEST pending materialization trigger floor BEFORE calling Slack,
        // so a 429 refusal + restart followed by a later reply NEVER loses the earlier live reply!
        const existingPending = pendingThreadMaterializations[threadId];
        const useExistingPending = Boolean(
          existingPending &&
            compareIsoTimestamps(existingPending.createdAt, message.createdAt) <= 0,
        );
        const effectiveFloorCreatedAt = useExistingPending
          ? existingPending!.createdAt
          : message.createdAt;
        const effectiveFloorMessageId = useExistingPending
          ? existingPending!.messageId
          : message.id;
        if (!useExistingPending) {
          pendingThreadMaterializations[threadId] = {
            createdAt: effectiveFloorCreatedAt,
            messageId: effectiveFloorMessageId,
            teamId: candidateLink.teamId,
            boardChannel: candidateLink.boardChannel,
            updatedAt: new Date(this.now()).toISOString(),
          };
          cfg.pendingThreadMaterializations = trimBoundedRecord(
            pendingThreadMaterializations,
            MAX_THREAD_BINDINGS,
          );
          await this.saveConfig();
        }

        const materialized = await this.materializeBoardThreadRoot({
          hq2ThreadId: threadId,
          link: candidateLink,
          replayFloor: {
            createdAt: effectiveFloorCreatedAt,
            messageId: effectiveFloorMessageId,
            exclusive: false,
          },
        });
        if (!materialized) {
          return false;
        }
        // Only clear pending floor AFTER the binding is durably materialized!
        if (cfg.pendingThreadMaterializations?.[threadId]) {
          delete cfg.pendingThreadMaterializations[threadId];
          await this.saveConfig();
        }
        existingBinding = materialized;
        targetTeamLink = candidateLink;
        if (cfg.outboundDeliveries?.[message.id]) {
          return false;
        }
      } else {
        targetTeamLink = candidateLink;
        isNewHq2Root = true;
      }
    }

    const targetSlackChannelId = existingBinding?.slackChannelId ?? targetTeamLink!.slackChannelId;
    const targetTeamId = existingBinding?.teamId ?? targetTeamLink!.teamId;
    const targetRootThreadTs = existingBinding?.rootThreadTs;

    // Defense-in-depth: never repost a message that already carries a valid slack_source for this channel
    const selfSlackSource = parseSlackSourceForChannel(message, targetSlackChannelId);
    if (selfSlackSource) {
      const doneIso = new Date(this.now()).toISOString();
      outboundDeliveries[message.id] = {
        hq2MessageId: message.id,
        slackChannelId: targetSlackChannelId,
        rootThreadTs: targetRootThreadTs ?? selfSlackSource.ts,
        status: "delivered",
        slackTs: selfSlackSource.ts,
        updatedAt: doneIso,
      };
      cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
      if (existingBinding) {
        if (compareSlackTs(selfSlackSource.ts, existingBinding.lastSeenReplyTs) > 0) {
          existingBinding.lastSeenReplyTs = selfSlackSource.ts;
        }
        this.recordDeliveredReplyProgress(existingBinding, message);
        existingBinding.updatedAt = doneIso;
      }
      this.markProcessedSlackEvent(`${targetSlackChannelId}:${selfSlackSource.ts}`);
      await this.saveConfig();
      if (existingBinding && (await this.maybeCompactBindingWatermark(existingBinding))) {
        await this.saveConfig();
      }
      return false;
    }

    // Strict noSync / internal quota privacy rule: durably record skipped_no_sync and NEVER export!
    if (isMessageNonExportable(message, options?.exportable)) {
      const nowIso = new Date(this.now()).toISOString();
      outboundDeliveries[message.id] = {
        hq2MessageId: message.id,
        slackChannelId: targetSlackChannelId,
        rootThreadTs: targetRootThreadTs ?? "",
        status: "skipped_no_sync",
        updatedAt: nowIso,
      };
      cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
      await this.saveConfig();
      return false;
    }

    const tokens = await this.secretStore.load();
    const sender = this.resolveOutboundSender({
      message,
      teamId: targetTeamId,
      agentIdentities,
      tokens,
    });
    if (!sender.senderToken) return false;

    try {
      // Write-ahead persist `status: "submitting"` BEFORE calling Slack API
      const nowIso = new Date(this.now()).toISOString();
      outboundDeliveries[message.id] = {
        hq2MessageId: message.id,
        slackChannelId: targetSlackChannelId,
        rootThreadTs: targetRootThreadTs ?? "",
        agentKey: sender.matchedIdentity?.agentKey,
        status: "submitting",
        updatedAt: nowIso,
      };
      cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
      await this.saveConfig();

      const posted = await this.api.postMessage(sender.senderToken, {
        channel: targetSlackChannelId,
        ...(targetRootThreadTs ? { threadTs: targetRootThreadTs } : {}),
        text: message.text,
        ...(sender.useCustomizeFallback
          ? { username: sender.fallbackUsername, iconEmoji: sender.fallbackIconEmoji }
          : {}),
      });

      const doneIso = new Date(this.now()).toISOString();
      const effectiveRootTs = targetRootThreadTs ?? posted.ts;

      if (isNewHq2Root && targetTeamLink) {
        const bindingKey = makeThreadBindingKey(targetSlackChannelId, posted.ts);
        threadBindings[bindingKey] = {
          slackChannelId: targetSlackChannelId,
          rootThreadTs: posted.ts,
          hq2ThreadId: threadId,
          teamId: targetTeamLink.teamId,
          boardChannel: targetTeamLink.boardChannel,
          lastSeenReplyTs: posted.ts,
          updatedAt: doneIso,
        };
        cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
        if (compareSlackTs(posted.ts, targetTeamLink.lastHistoryTs) > 0) {
          targetTeamLink.lastHistoryTs = posted.ts;
        }
        if (cfg.pendingThreadMaterializations?.[threadId]) {
          delete cfg.pendingThreadMaterializations[threadId];
        }
      } else if (existingBinding) {
        if (compareSlackTs(posted.ts, existingBinding.lastSeenReplyTs) > 0) {
          existingBinding.lastSeenReplyTs = posted.ts;
        }
        this.recordDeliveredReplyProgress(existingBinding, message);
        existingBinding.updatedAt = doneIso;
      }

      const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
      deliveries[message.id] = {
        ...deliveries[message.id]!,
        rootThreadTs: effectiveRootTs,
        status: "delivered",
        slackTs: posted.ts,
        updatedAt: doneIso,
      };
      // Belt-and-suspenders echo suppression on the newly posted Slack message ts
      this.markProcessedSlackEvent(`${targetSlackChannelId}:${posted.ts}`);
      await this.saveConfig();
      if (existingBinding && (await this.maybeCompactBindingWatermark(existingBinding))) {
        await this.saveConfig();
      }
      return true;
    } catch (err) {
      const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
      if (isDefiniteRateLimitError(err)) {
        // Definite Slack 429 refusal: do NOT poison receipt as "uncertain" so later retry/replay succeeds!
        delete deliveries[message.id];
        if (existingBinding) {
          this.recordPendingRetryFloor(existingBinding, message);
        }
        await this.saveConfig();
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Slack outbound delivery for ${message.id} rate-limited (retryable): ${redactSecretsInText(msg)}`,
        );
        return false;
      }
      const failIso = new Date(this.now()).toISOString();
      const status: SlackOutboundDelivery["status"] =
        err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)
          ? "delivery_unavailable"
          : "uncertain";
      const prev = deliveries[message.id];
      deliveries[message.id] = {
        hq2MessageId: prev?.hq2MessageId ?? message.id,
        slackChannelId: prev?.slackChannelId ?? targetSlackChannelId,
        rootThreadTs: prev?.rootThreadTs ?? targetRootThreadTs ?? "",
        agentKey: prev?.agentKey ?? sender.matchedIdentity?.agentKey,
        status,
        updatedAt: failIso,
      };
      await this.saveConfig();
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(
        `Slack outbound delivery for ${message.id} transitioned to "${status}": ${redactSecretsInText(msg)}`,
      );
      return false;
    }
  }

  /**
   * Bounded, opt-in backfill of existing Board/local threads into a linked team's Slack channel.
   * - Lists recent threads via `ctx.boardListThreads(link.boardChannel, { fresh: true })` sorted newest-activity first,
   *   taking up to `limit` (default 10, clamped 1..50), or filters to explicit `threadIds`.
   * - Skips already-bound threads (`findBindingByHq2ThreadId`) and non-exportable roots (`noSync` / `[quota]`).
   * - In `dryRun` mode, returns preview metadata without posting anything to Slack.
   * - When posting, processes oldest-to-newest, truncates long threads to `maxRepliesPerThread` (default 10)
   *   with a compact earlier-replies context note, throttles with `delayMs` (default 1100ms), handles Slack
   *   429 `Retry-After` cleanly, and persists threadBindings so Slack replies sync back to the exact Board thread!
   */
  async backfillTeam(params: {
    teamId: string;
    limit?: number;
    maxRepliesPerThread?: number;
    threadIds?: string[];
    dryRun?: boolean;
    delayMs?: number;
  }): Promise<SlackBackfillResult> {
    const cfg = this.getConfig();
    const { teamLinks, agentIdentities, outboundDeliveries } = this.ensureMaps();
    const cleanTarget = params.teamId.trim();
    const link =
      teamLinks[cleanTarget] ??
      Object.values(teamLinks).find(
        (l) => l.teamName.trim().toLowerCase() === cleanTarget.toLowerCase(),
      );
    if (!link) {
      throw new Error(`Team "${params.teamId}" is not linked to Slack.`);
    }
    if (link.transport === "cloud_sync") {
      throw new Error(
        `Team "${link.teamName}" is currently owned by cloud_sync; switch it to local_socket before backfilling.`,
      );
    }
    if (link.pausedAwaitingCloudDisable === true) {
      throw new Error(
        `Team "${link.teamName}" is paused awaiting cloud-sync disable; confirm cloud disable before backfilling.`,
      );
    }

    const rawLimit = params.limit ?? 10;
    const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 10)));
    const rawMaxReplies = params.maxRepliesPerThread ?? 10;
    const maxRepliesPerThread = Math.max(
      0,
      Math.min(100, Math.floor(Number.isFinite(rawMaxReplies) ? rawMaxReplies : 10)),
    );
    const delayMs =
      params.delayMs !== undefined && Number.isFinite(params.delayMs)
        ? Math.max(0, Math.floor(params.delayMs))
        : 1100;
    const dryRun = params.dryRun === true;
    const requestedIds = (params.threadIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    const uniqueRequestedIds = [...new Set(requestedIds)];

    let listed: SlackBoardThreadSummary[] = [];
    if (this.ctx.boardListThreads) {
      listed = await this.ctx.boardListThreads(link.boardChannel, {
        fresh: true,
        limit: Math.max(limit * 2, 50),
      });
    } else if (uniqueRequestedIds.length === 0) {
      throw new Error("Host context does not provide boardListThreads().");
    }

    const sortedNewestFirst = [...listed].sort((a, b) =>
      (b.updatedAt || b.createdAt || "").localeCompare(a.updatedAt || a.createdAt || ""),
    );
    const byId = new Map<string, SlackBoardThreadSummary>(
      sortedNewestFirst.map((s) => [s.id, s]),
    );

    let selectedSummaries: SlackBoardThreadSummary[];
    if (uniqueRequestedIds.length > 0) {
      selectedSummaries = uniqueRequestedIds.map(
        (id) =>
          byId.get(id) ?? {
            id,
            channel: link.boardChannel,
            title: id,
            preview: "",
            authorLabel: "unknown",
            isHuman: false,
            labels: {},
            replyCount: 0,
            updatedAt: "",
            createdAt: "",
          },
      );
    } else {
      selectedSummaries = sortedNewestFirst.slice(0, limit);
    }

    // Order selected threads oldest-to-newest so chronological order reads naturally in Slack
    const chronological = [...selectedSummaries].sort((a, b) =>
      (a.createdAt || a.updatedAt || "").localeCompare(b.createdAt || b.updatedAt || ""),
    );

    const previews: SlackBackfillThreadPreview[] = [];
    let backfilledThreads = 0;
    let skippedAlreadyBound = 0;
    let skippedNonExportable = 0;
    let postedMessages = 0;
    const errors: Array<{ threadId: string; error: string }> = [];

    const throttleIfNeeded = async () => {
      if (postedMessages > 0 && delayMs > 0) {
        await this.sleepFn(delayMs);
      }
    };

    const tokens = dryRun ? ({} as SlackTokens) : await this.secretStore.load();
    if (!dryRun && !tokens.botToken) {
      throw new Error("Slack bot token is not configured.");
    }

    for (const summary of chronological) {
      const alreadyBound = Boolean(this.findBindingByHq2ThreadId(summary.id));
      const baseSnippet = summarizeThreadSnippet(
        summary.rootText || summary.preview || summary.title || summary.id,
      );
      const baseAuthor =
        summary.authorLabel?.trim() ||
        summary.authorBy?.name?.trim() ||
        summary.authorBy?.profile?.trim() ||
        "unknown";

      if (alreadyBound) {
        skippedAlreadyBound++;
        previews.push({
          threadId: summary.id,
          snippet: baseSnippet,
          author: baseAuthor,
          replyCount: summary.replyCount ?? 0,
          alreadyBound: true,
          updatedAt: summary.updatedAt || undefined,
          createdAt: summary.createdAt || undefined,
          skippedReason: "already_bound",
        });
        continue;
      }

      if (dryRun) {
        let snippet = baseSnippet;
        let author = baseAuthor;
        let replyCount = summary.replyCount ?? 0;
        let nonExportable =
          summary.labels?.no_sync === "true" || summary.labels?.hq2_no_sync === "true";

        if (this.ctx.boardReadThread) {
          const thread = await this.ctx
            .boardReadThread(summary.id, { authoritative: true, fresh: true })
            .catch(() => null);
          if (thread?.root?.id && thread.authoritative !== false) {
            snippet = summarizeThreadSnippet(thread.root.text || snippet);
            author =
              thread.root.by?.name?.trim() ||
              thread.root.by?.profile?.trim() ||
              author;
            if (!doesBoardChannelMatchTeamLink(thread.root.channel, link)) {
              errors.push({
                threadId: thread.root.id,
                error: `Board thread "${thread.root.id}" belongs to channel "${thread.root.channel ?? "(unknown)"}", which does not match linked channel "${link.boardChannel}".`,
              });
              previews.push({
                threadId: thread.root.id,
                snippet,
                author,
                replyCount: (thread.replies ?? []).length,
                alreadyBound: false,
                updatedAt: summary.updatedAt || thread.root.createdAt || undefined,
                createdAt: thread.root.createdAt || undefined,
                skippedReason: "channel_mismatch",
              });
              continue;
            }
            const exportableReplyCount = (thread.replies ?? []).filter(
              (r) => !isMessageNonExportable(r),
            ).length;
            replyCount = exportableReplyCount;
            if (isMessageNonExportable(thread.root)) {
              nonExportable = true;
            }
          } else if (uniqueRequestedIds.length > 0 && !byId.has(summary.id)) {
            previews.push({
              threadId: summary.id,
              snippet,
              author,
              replyCount,
              alreadyBound: false,
              updatedAt: summary.updatedAt || undefined,
              createdAt: summary.createdAt || undefined,
              skippedReason: "not_found",
            });
            continue;
          }
        } else if (!doesBoardChannelMatchTeamLink(summary.channel, link)) {
          errors.push({
            threadId: summary.id,
            error: `Board thread "${summary.id}" belongs to channel "${summary.channel ?? "(unknown)"}", which does not match linked channel "${link.boardChannel}".`,
          });
          previews.push({
            threadId: summary.id,
            snippet,
            author,
            replyCount,
            alreadyBound: false,
            updatedAt: summary.updatedAt || undefined,
            createdAt: summary.createdAt || undefined,
            skippedReason: "channel_mismatch",
          });
          continue;
        }

        if (nonExportable) {
          skippedNonExportable++;
          previews.push({
            threadId: summary.id,
            snippet,
            author,
            replyCount,
            alreadyBound: false,
            updatedAt: summary.updatedAt || undefined,
            createdAt: summary.createdAt || undefined,
            skippedReason: "non_exportable",
          });
          continue;
        }

        previews.push({
          threadId: summary.id,
          snippet,
          author,
          replyCount,
          alreadyBound: false,
          updatedAt: summary.updatedAt || undefined,
          createdAt: summary.createdAt || undefined,
        });
        continue;
      }

      if (!this.ctx.boardReadThread) {
        throw new Error("Host context does not provide boardReadThread().");
      }

      const thread = await this.ctx
        .boardReadThread(summary.id, { authoritative: true, fresh: true })
        .catch((err) => {
          const msg = err instanceof Error ? redactSecretsInText(err.message) : String(err);
          errors.push({ threadId: summary.id, error: msg });
          return null;
        });
      if (!thread?.root?.id || thread.authoritative === false || thread.hasMore === true) {
        if (thread && (thread.authoritative === false || thread.hasMore === true)) {
          errors.push({
            threadId: summary.id,
            error: "Board thread read was incomplete or non-authoritative; retry backfill once Board is healthy.",
          });
        }
        previews.push({
          threadId: summary.id,
          snippet: baseSnippet,
          author: baseAuthor,
          replyCount: summary.replyCount ?? 0,
          alreadyBound: false,
          updatedAt: summary.updatedAt || undefined,
          createdAt: summary.createdAt || undefined,
          skippedReason: "not_found",
        });
        continue;
      }

      const root = thread.root;
      const rootSnippet = summarizeThreadSnippet(root.text || baseSnippet);
      const rootAuthor =
        root.by?.name?.trim() || root.by?.profile?.trim() || baseAuthor;

      // Strict fail-closed cross-channel check: refuse threads belonging to another Board channel/team!
      if (!doesBoardChannelMatchTeamLink(root.channel, link)) {
        errors.push({
          threadId: root.id,
          error: `Board thread "${root.id}" belongs to channel "${root.channel ?? "(unknown)"}", which does not match linked channel "${link.boardChannel}".`,
        });
        previews.push({
          threadId: root.id,
          snippet: rootSnippet,
          author: rootAuthor,
          replyCount: (thread.replies ?? []).length,
          alreadyBound: false,
          updatedAt: summary.updatedAt || root.createdAt || undefined,
          createdAt: root.createdAt || undefined,
          skippedReason: "channel_mismatch",
        });
        continue;
      }

      if (isMessageNonExportable(root)) {
        skippedNonExportable++;
        if (!outboundDeliveries[root.id]) {
          outboundDeliveries[root.id] = {
            hq2MessageId: root.id,
            slackChannelId: link.slackChannelId,
            rootThreadTs: "",
            status: "skipped_no_sync",
            updatedAt: new Date(this.now()).toISOString(),
          };
          cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
          await this.saveConfig();
        }
        previews.push({
          threadId: root.id,
          snippet: rootSnippet,
          author: rootAuthor,
          replyCount: (thread.replies ?? []).length,
          alreadyBound: false,
          updatedAt: summary.updatedAt || root.createdAt || undefined,
          createdAt: root.createdAt || undefined,
          skippedReason: "non_exportable",
        });
        continue;
      }

      // Separate non-exportable & already-mirrored (`slack_source`) replies, and compute durable
      // truncation replay floor BEFORE materializing/recovering root!
      const sortedReplies = [...(thread.replies ?? [])].sort((a, b) =>
        compareIsoTimestamps(a.createdAt, b.createdAt),
      );
      const nonExportableReplies: SlackBoardMessage[] = [];
      const mirroredReplies: Array<{ reply: SlackBoardMessage; ts: string }> = [];
      const exportableReplies: SlackBoardMessage[] = [];
      for (const reply of sortedReplies) {
        if (!reply?.id || !reply.text?.trim()) continue;
        if (isMessageNonExportable(reply)) {
          nonExportableReplies.push(reply);
          continue;
        }
        const replySlackSource = parseSlackSourceForChannel(reply, link.slackChannelId);
        if (replySlackSource) {
          mirroredReplies.push({ reply, ts: replySlackSource.ts });
          continue;
        }
        if (outboundDeliveries[reply.id]) continue;
        exportableReplies.push(reply);
      }

      let repliesToPost = exportableReplies;
      let omittedCount = 0;
      let replayFloor:
        | { createdAt?: string; messageId?: string; exclusive?: boolean }
        | undefined;
      if (exportableReplies.length > maxRepliesPerThread) {
        omittedCount = exportableReplies.length - maxRepliesPerThread;
        const omittedReplies = exportableReplies.slice(0, omittedCount);
        repliesToPost =
          maxRepliesPerThread > 0 ? exportableReplies.slice(-maxRepliesPerThread) : [];
        if (repliesToPost.length > 0) {
          const earliestKept = repliesToPost[0]!;
          replayFloor = {
            createdAt: earliestKept.createdAt,
            messageId: earliestKept.id,
            exclusive: false,
          };
        } else if (omittedReplies.length > 0) {
          const lastOmitted = omittedReplies.at(-1)!;
          replayFloor = {
            createdAt: lastOmitted.createdAt,
            messageId: lastOmitted.id,
            exclusive: true,
          };
        }
      }

      // Materialize canonical root (or recover original Slack parent if `labels.slack_source` matches)
      const hadBindingBefore = Boolean(this.findBindingByHq2ThreadId(root.id));
      const rootAlreadyInSlack = Boolean(parseSlackSourceForChannel(root, link.slackChannelId));
      if (!hadBindingBefore && !rootAlreadyInSlack) {
        await throttleIfNeeded();
      }
      const binding = await this.materializeBoardThreadRoot({
        hq2ThreadId: root.id,
        link,
        rootMessage: root,
        retryRateLimit: true,
        replayFloor,
      });
      if (!binding) {
        errors.push({ threadId: root.id, error: "Failed to materialize Board thread root in Slack." });
        continue;
      }
      if (!hadBindingBefore && !rootAlreadyInSlack) {
        postedMessages++;
      }

      // Ensure durable replay floor is saved even if binding pre-existed without one
      if (replayFloor && !binding.replayFloorCreatedAt && !binding.replayFloorMessageId) {
        binding.replayFloorCreatedAt = replayFloor.createdAt;
        binding.replayFloorMessageId = replayFloor.messageId;
        if (replayFloor.exclusive) {
          binding.replayFloorExclusive = true;
        }
        binding.updatedAt = new Date(this.now()).toISOString();
        await this.saveConfig();
      }

      // Record non-exportable replies as skipped_no_sync and already-mirrored `slack_source` replies as delivered
      // (omitted historical replies stay out of outboundDeliveries thanks to durable replayFloor!)
      let metaDirty = false;
      const nowIso = new Date(this.now()).toISOString();
      for (const reply of nonExportableReplies) {
        if (!outboundDeliveries[reply.id]) {
          outboundDeliveries[reply.id] = {
            hq2MessageId: reply.id,
            slackChannelId: link.slackChannelId,
            rootThreadTs: binding.rootThreadTs,
            status: "skipped_no_sync",
            updatedAt: nowIso,
          };
          metaDirty = true;
        }
      }
      for (const { reply, ts } of mirroredReplies) {
        if (!outboundDeliveries[reply.id] || outboundDeliveries[reply.id]?.status !== "delivered") {
          outboundDeliveries[reply.id] = {
            hq2MessageId: reply.id,
            slackChannelId: link.slackChannelId,
            rootThreadTs: binding.rootThreadTs,
            status: "delivered",
            slackTs: ts,
            updatedAt: nowIso,
          };
          metaDirty = true;
        }
        if (compareSlackTs(ts, binding.lastSeenReplyTs) > 0) {
          binding.lastSeenReplyTs = ts;
          binding.updatedAt = nowIso;
          metaDirty = true;
        }
        this.markProcessedSlackEvent(`${link.slackChannelId}:${ts}`);
      }
      if (metaDirty) {
        cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
        await this.saveConfig();
      }

      if (omittedCount > 0) {
        try {
          await throttleIfNeeded();
          const noteText = `_...${omittedCount} earlier ${omittedCount === 1 ? "reply" : "replies"} on Board — showing latest ${repliesToPost.length}_`;
          const postedNote = await this.postMessageWithRateLimitRetry(tokens.botToken!, {
            channel: link.slackChannelId,
            threadTs: binding.rootThreadTs,
            text: noteText,
          });
          postedMessages++;
          this.markProcessedSlackEvent(`${link.slackChannelId}:${postedNote.ts}`);
          if (compareSlackTs(postedNote.ts, binding.lastSeenReplyTs) > 0) {
            binding.lastSeenReplyTs = postedNote.ts;
            binding.updatedAt = new Date(this.now()).toISOString();
          }
          await this.saveConfig();
        } catch (err) {
          const msg = err instanceof Error ? redactSecretsInText(err.message) : String(err);
          errors.push({ threadId: root.id, error: msg });
        }
      }

      for (const reply of repliesToPost) {
        if (cfg.outboundDeliveries?.[reply.id] || this.inFlightOutboundMessages.has(reply.id)) {
          continue;
        }
        const sender = this.resolveOutboundSender({
          message: reply,
          teamId: link.teamId,
          agentIdentities,
          tokens,
        });
        if (!sender.senderToken) continue;

        // Sleep OUTSIDE the per-thread queue so live deliveries never deadlock; then serialize
        // check + claim + post on the exact same per-thread queue & inFlightOutboundMessages map!
        await throttleIfNeeded();

        const liveInFlight = this.inFlightOutboundMessages.get(reply.id);
        if (liveInFlight) {
          await liveInFlight.catch(() => false);
          continue;
        }
        if (cfg.outboundDeliveries?.[reply.id]) {
          continue;
        }

        const prevThreadTail = this.inFlightOutboundThreads.get(root.id) ?? Promise.resolve();
        const deliverReplyPromise = prevThreadTail
          .catch(() => {})
          .then(async (): Promise<boolean> => {
            const curCfg = this.getConfig();
            const curDeliveries = curCfg.outboundDeliveries ?? (curCfg.outboundDeliveries = {});
            if (curDeliveries[reply.id]) {
              return false;
            }
            const mirrored = parseSlackSourceForChannel(reply, link.slackChannelId);
            if (mirrored) {
              const doneIso = new Date(this.now()).toISOString();
              curDeliveries[reply.id] = {
                hq2MessageId: reply.id,
                slackChannelId: link.slackChannelId,
                rootThreadTs: binding.rootThreadTs,
                status: "delivered",
                slackTs: mirrored.ts,
                updatedAt: doneIso,
              };
              curCfg.outboundDeliveries = trimBoundedRecord(curDeliveries, MAX_OUTBOUND_DELIVERIES);
              if (compareSlackTs(mirrored.ts, binding.lastSeenReplyTs) > 0) {
                binding.lastSeenReplyTs = mirrored.ts;
                binding.updatedAt = doneIso;
              }
              this.markProcessedSlackEvent(`${link.slackChannelId}:${mirrored.ts}`);
              await this.saveConfig();
              return false;
            }

            try {
              const subIso = new Date(this.now()).toISOString();
              curDeliveries[reply.id] = {
                hq2MessageId: reply.id,
                slackChannelId: link.slackChannelId,
                rootThreadTs: binding.rootThreadTs,
                agentKey: sender.matchedIdentity?.agentKey,
                status: "submitting",
                updatedAt: subIso,
              };
              curCfg.outboundDeliveries = trimBoundedRecord(curDeliveries, MAX_OUTBOUND_DELIVERIES);
              await this.saveConfig();

              const posted = await this.postMessageWithRateLimitRetry(sender.senderToken!, {
                channel: link.slackChannelId,
                threadTs: binding.rootThreadTs,
                text: reply.text,
                ...(sender.useCustomizeFallback
                  ? { username: sender.fallbackUsername, iconEmoji: sender.fallbackIconEmoji }
                  : {}),
              });
              postedMessages++;

              const doneIso = new Date(this.now()).toISOString();
              const deliveries = curCfg.outboundDeliveries ?? (curCfg.outboundDeliveries = {});
              deliveries[reply.id] = {
                ...deliveries[reply.id]!,
                rootThreadTs: binding.rootThreadTs,
                status: "delivered",
                slackTs: posted.ts,
                updatedAt: doneIso,
              };
              if (compareSlackTs(posted.ts, binding.lastSeenReplyTs) > 0) {
                binding.lastSeenReplyTs = posted.ts;
                binding.updatedAt = doneIso;
              }
              this.markProcessedSlackEvent(`${link.slackChannelId}:${posted.ts}`);
              await this.saveConfig();
              return true;
            } catch (err) {
              const deliveries = curCfg.outboundDeliveries ?? (curCfg.outboundDeliveries = {});
              if (isDefiniteRateLimitError(err)) {
                delete deliveries[reply.id];
                await this.saveConfig();
              } else {
                const failIso = new Date(this.now()).toISOString();
                const status: SlackOutboundDelivery["status"] =
                  err instanceof SlackApiError &&
                  DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)
                    ? "delivery_unavailable"
                    : "uncertain";
                deliveries[reply.id] = {
                  hq2MessageId: reply.id,
                  slackChannelId: link.slackChannelId,
                  rootThreadTs: binding.rootThreadTs,
                  agentKey: sender.matchedIdentity?.agentKey,
                  status,
                  updatedAt: failIso,
                };
                await this.saveConfig();
              }
              const msg = err instanceof Error ? redactSecretsInText(err.message) : String(err);
              errors.push({ threadId: root.id, error: msg });
              return false;
            }
          });
        const tailVoid = deliverReplyPromise.then(
          () => undefined,
          () => undefined,
        );
        this.inFlightOutboundMessages.set(reply.id, deliverReplyPromise);
        this.inFlightOutboundThreads.set(root.id, tailVoid);
        try {
          await deliverReplyPromise;
        } finally {
          if (this.inFlightOutboundMessages.get(reply.id) === deliverReplyPromise) {
            this.inFlightOutboundMessages.delete(reply.id);
          }
          if (this.inFlightOutboundThreads.get(root.id) === tailVoid) {
            this.inFlightOutboundThreads.delete(root.id);
          }
        }
      }

      // Advance durable per-binding delivery watermark across all settled replies (survives FIFO expiry!)
      if (cfg.pendingThreadMaterializations?.[root.id]) {
        delete cfg.pendingThreadMaterializations[root.id];
        await this.saveConfig();
      }
      if (
        this.advanceContiguousWatermark(
          binding,
          sortedReplies,
          cfg.outboundDeliveries ?? {},
          link.slackChannelId,
        )
      ) {
        await this.saveConfig();
      }

      backfilledThreads++;
      previews.push({
        threadId: root.id,
        snippet: rootSnippet,
        author: rootAuthor,
        replyCount: exportableReplies.length,
        alreadyBound: false,
        updatedAt: summary.updatedAt || root.createdAt || undefined,
        createdAt: root.createdAt || undefined,
      });
    }

    return {
      teamId: link.teamId,
      teamName: link.teamName,
      boardChannel: link.boardChannel,
      slackChannelId: link.slackChannelId,
      slackChannelName: link.slackChannelName,
      dryRun,
      threads: previews,
      backfilledThreads,
      skippedAlreadyBound,
      skippedNonExportable,
      postedMessages,
      errors,
    };
  }

  /**
   * Reconnect & startup catch-up for all linked channels.
   * Fetches unseen top-level channel history AND replies on BOTH recently active roots
   * AND every tracked threadBinding (including yesterday's roots!).
   */
  async catchUpLinkedChannels(): Promise<void> {
    if (this.catchUpPromise) {
      return this.catchUpPromise;
    }
    this.catchUpPromise = this.runCatchUpInternal().finally(() => {
      this.catchUpPromise = null;
    });
    return this.catchUpPromise;
  }

  /**
   * Replays bound hq2 threads on startup/reconnect so any unexported shareable replies
   * (human questions + agent replies) are delivered to Slack while `noSync` quota/internal
   * notices are durably marked `skipped_no_sync` and never exported.
   * - Also materializes any pending unbound threads recorded in `pendingThreadMaterializations`
   *   (e.g. after a definite HTTP 429 on an earlier live trigger) using their earliest stored floor.
   * - NEVER passes `thread.root` into `handleOutboundBoardMessage` for already-bound threads!
   * - Respects durable per-binding `replayFloor*`, `deliveredThrough*`, and `deliveredAfterWatermarkIds`
   *   so `outboundDeliveries` FIFO expiry never causes duplicate root or reply reposts!
   */
  async replayOutboundBoundThreads(): Promise<void> {
    if (!this.ctx.boardReadThread) return;
    const cfg = this.getConfig();
    const tokens = await this.secretStore.load();
    if (!tokens.botToken) return;

    // 1. Recover any pending pre-link thread materializations that failed earlier (e.g. HTTP 429)
    const pendingEntries = Object.entries({ ...(cfg.pendingThreadMaterializations ?? {}) });
    for (const [hq2ThreadId, pending] of pendingEntries) {
      const alreadyBound = this.findBindingByHq2ThreadId(hq2ThreadId);
      if (alreadyBound) {
        delete cfg.pendingThreadMaterializations?.[hq2ThreadId];
        await this.saveConfig();
        continue;
      }
      const link =
        cfg.teamLinks?.[pending.teamId] ?? this.findTeamLinkByBoardChannel(pending.boardChannel);
      if (!link || link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) {
        continue;
      }
      const materialized = await this.materializeBoardThreadRoot({
        hq2ThreadId,
        link,
        replayFloor: {
          createdAt: pending.createdAt,
          messageId: pending.messageId,
          exclusive: false,
        },
      });
      if (materialized && cfg.pendingThreadMaterializations?.[hq2ThreadId]) {
        delete cfg.pendingThreadMaterializations[hq2ThreadId];
        await this.saveConfig();
      }
    }

    const bindings = Object.values(cfg.threadBindings ?? {});
    if (bindings.length === 0) return;

    for (const binding of bindings) {
      const link = cfg.teamLinks?.[binding.teamId];
      if (link?.transport === "cloud_sync" || link?.pausedAwaitingCloudDisable === true) continue;
      try {
        const thread = await this.ctx.boardReadThread(binding.hq2ThreadId, {
          authoritative: true,
          fresh: true,
          ...(binding.deliveredThroughMessageId ? { after: binding.deliveredThroughMessageId } : {}),
        });
        if (!thread || thread.authoritative === false) continue;

        // NEVER pass `thread.root` for an already-bound thread: its root already lives at `binding.rootThreadTs`!
        const afterApplied = thread.afterApplied === true;
        const sortedReplies = [...(thread.replies ?? [])].sort((a, b) =>
          compareIsoTimestamps(a.createdAt, b.createdAt),
        );
        const floorIdx = binding.replayFloorMessageId
          ? sortedReplies.findIndex((r) => r.id === binding.replayFloorMessageId)
          : -1;
        const wmIdx = binding.deliveredThroughMessageId
          ? sortedReplies.findIndex((r) => r.id === binding.deliveredThroughMessageId)
          : -1;
        const deliveredAfterSet = new Set<string>(binding.deliveredAfterWatermarkIds ?? []);

        for (let idx = 0; idx < sortedReplies.length; idx++) {
          const reply = sortedReplies[idx]!;
          if (!reply?.id) continue;
          if (isReplyBeforeReplayFloor(reply, idx, floorIdx, binding, afterApplied)) {
            continue;
          }
          if (isReplyAtOrBeforeDeliveryWatermark(reply, idx, wmIdx, binding, afterApplied)) {
            continue;
          }
          if (deliveredAfterSet.has(reply.id)) {
            continue;
          }
          if (cfg.outboundDeliveries?.[reply.id]) {
            continue;
          }
          await this.handleOutboundBoardMessage(binding.hq2ThreadId, reply);
        }

        if (
          this.advanceContiguousWatermark(
            binding,
            sortedReplies,
            cfg.outboundDeliveries ?? {},
            binding.slackChannelId,
            { afterApplied },
          )
        ) {
          if ((binding.deliveredAfterWatermarkIds?.length ?? 0) < WATERMARK_COMPACT_THRESHOLD) {
            this.lastWatermarkCompactSize.delete(binding.hq2ThreadId);
          }
          await this.saveConfig();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Slack outbound replay failed for thread ${binding.hq2ThreadId}: ${redactSecretsInText(msg)}`,
        );
      }
    }
  }

  private async runCatchUpInternal(): Promise<void> {
    // 0. Always drain durable inbox items from disk FIRST (even if Slack history is empty or botToken absent!)
    await this.drainInboundInbox({ includeUncertain: true });

    const cfg = this.getConfig();
    const links = Object.values(cfg.teamLinks ?? {});
    if (links.length === 0 || !cfg.slackUserId) return;

    const tokens = await this.secretStore.load();
    if (!tokens.botToken) return;

    for (const link of links) {
      if (link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) continue;
      try {
        const threadRootsToCheck = new Set<string>();

        // 1. Tracked threadBindings for this channel (covers replies to yesterday's roots!)
        for (const binding of Object.values(cfg.threadBindings ?? {})) {
          if (binding.slackChannelId === link.slackChannelId) {
            threadRootsToCheck.add(binding.rootThreadTs);
          }
        }

        // 2. Paginated unseen top-level channel history (`response_metadata.next_cursor`)
        const allHistoryMessages: SlackHistoryMessage[] = [];
        let historyCursor: string | undefined;
        const effectiveOldest = link.lastHistoryTs ?? link.cutoverAfterTs;
        const hadBoundedOldest = Boolean(effectiveOldest);
        for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
          const history = await this.api.getChannelHistory(tokens.botToken, link.slackChannelId, {
            oldest: effectiveOldest,
            inclusive: false,
            cursor: historyCursor,
          });
          allHistoryMessages.push(...history.messages);
          if (!history.nextCursor) break;
          historyCursor = history.nextCursor;
        }

        if (hadBoundedOldest && !isUnboundPreCutoverCoverageGap(link.lastCoverageGap)) {
          link.lastCoverageGap = BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE;
        }

        const sortedHistory = [...allHistoryMessages].sort((a, b) => compareSlackTs(a.ts, b.ts));
        for (const msg of sortedHistory) {
          if (!msg.ts) continue;
          if (link.cutoverAfterTs && compareSlackTs(msg.ts, link.cutoverAfterTs) <= 0) {
            continue;
          }
          const isRoot = !msg.thread_ts || msg.thread_ts === msg.ts;
          if (isRoot && !this.isBotOrSelfEvent(msg) && msg.user) {
            await this.handleIncomingChannelMessage({
              channelId: link.slackChannelId,
              ts: msg.ts,
              userId: msg.user,
              teamId: cfg.workspaceTeamId,
              text: msg.text ?? "",
            });
          } else if (isRoot && compareSlackTs(msg.ts, link.lastHistoryTs) > 0) {
            link.lastHistoryTs = msg.ts;
          }

          if ((msg.reply_count ?? 0) > 0) {
            const binding = cfg.threadBindings?.[makeThreadBindingKey(link.slackChannelId, msg.ts)];
            if (
              !binding ||
              (msg.latest_reply && compareSlackTs(msg.latest_reply, binding.lastSeenReplyTs) > 0)
            ) {
              threadRootsToCheck.add(msg.ts);
            }
          }
        }

        // 3. Paginated thread replies for every active/tracked root (`response_metadata.next_cursor`)
        for (const rootTs of threadRootsToCheck) {
          const bindingKey = makeThreadBindingKey(link.slackChannelId, rootTs);
          const binding = cfg.threadBindings?.[bindingKey];
          const allReplies: SlackHistoryMessage[] = [];
          let repliesCursor: string | undefined;
          for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
            const repliesRes = await this.api.getThreadReplies(
              tokens.botToken,
              link.slackChannelId,
              rootTs,
              {
                oldest: binding?.lastSeenReplyTs,
                inclusive: false,
                cursor: repliesCursor,
              },
            );
            allReplies.push(...repliesRes.messages);
            if (!repliesRes.nextCursor) break;
            repliesCursor = repliesRes.nextCursor;
          }

          const sortedReplies = [...allReplies].sort((a, b) => compareSlackTs(a.ts, b.ts));
          for (const reply of sortedReplies) {
            if (!reply.ts) continue;
            if (link.cutoverAfterTs && compareSlackTs(reply.ts, link.cutoverAfterTs) <= 0) {
              continue;
            }
            // Skip the root message itself if we already have a binding (conversations.replies often includes root)
            if (reply.ts === rootTs && binding) continue;
            if (this.isBotOrSelfEvent(reply) || !reply.user) {
              if (binding && compareSlackTs(reply.ts, binding.lastSeenReplyTs) > 0) {
                binding.lastSeenReplyTs = reply.ts;
              }
              continue;
            }
            await this.handleIncomingChannelMessage({
              channelId: link.slackChannelId,
              ts: reply.ts,
              threadTs: reply.thread_ts ?? rootTs,
              userId: reply.user,
              teamId: cfg.workspaceTeamId,
              text: reply.text ?? "",
            });
          }
        }

        await this.saveConfig();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Slack catch-up failed for channel ${link.slackChannelId}: ${redactSecretsInText(msg)}`,
        );
      }
    }

    // Drain any awaiting_parent items whose roots may have just been fetched via catch-up
    await this.drainInboundInbox({ includeUncertain: false });

    // 4. Replay any unexported shareable outbound messages in bound threads
    await this.replayOutboundBoundThreads();

    // 5. Reconcile any submitting / uncertain private assignment outbound verdicts via conversations.replies
    await this.reconcileUncertainVerdicts();
  }

  /**
   * Returns a valid Slack App Configuration Access Token (`xoxe.xoxp-...`),
   * auto-rotating via `tooling.tokens.rotate` when expired or close to expiry.
   */
  async getValidConfigAccessToken(): Promise<string | undefined> {
    const tokens = await this.secretStore.load();
    const nowMs = this.now();
    const bufferMs = 60_000;

    if (
      tokens.configAccessToken &&
      tokens.configTokenExpiresAt &&
      tokens.configTokenExpiresAt > nowMs + bufferMs
    ) {
      return tokens.configAccessToken;
    }

    if (tokens.configRefreshToken) {
      const rotated = await this.api.rotateConfigToken(tokens.configRefreshToken);
      await this.secretStore.save({
        configAccessToken: rotated.token,
        configRefreshToken: rotated.refreshToken,
        configTokenExpiresAt: rotated.expiresAt,
      });
      return rotated.token;
    }

    return tokens.configAccessToken;
  }

  /**
   * Deletes an agent's Slack Identity App via `apps.manifest.delete` (auto-rotating
   * the App Config Token if expired), clears its per-agent secret, and removes its record.
   */
  async deleteAgentIdentity(agentKey: string): Promise<boolean> {
    const { agentIdentities } = this.ensureMaps();
    const identity = agentIdentities[agentKey];
    if (!identity) return false;

    identity.status = "deleting";
    identity.updatedAt = new Date(this.now()).toISOString();
    await this.saveConfig();

    if (identity.appId) {
      try {
        const configToken = await this.getValidConfigAccessToken();
        if (configToken) {
          await this.api.deleteApp(configToken, identity.appId);
        } else {
          this.ctx.log(
            `Skipped apps.manifest.delete for ${identity.agentName} (${identity.appId}): no App Configuration token stored.`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Failed to delete Slack Identity App ${identity.appId} for ${identity.agentName}: ${redactSecretsInText(msg)}`,
        );
      }
    }

    await clearAgentTokenFromStore(this.secretStore, agentKey);
    delete agentIdentities[agentKey];
    await this.saveConfig();
    return true;
  }

  /**
   * Reconciles a newly created/updated session against linked teams:
   * - In `per_agent` mode: if added to a linked team without an identity -> records `pending_oauth` cleanly.
   * - In `hub_only` mode (default): does NOT auto-queue `pending_oauth` records, keeping team readiness `"ready"`!
   * - Existing per-agent identities always stay updated (`sessionId`, `boardProfile`).
   * - If moved out of a linked team -> deletes the old team's Identity App cleanly.
   */
  async handleSessionUpdated(session: SlackAgentSessionInfo): Promise<void> {
    if (!session?.id) return;
    if (session.kind === "assistant" || session.kind === "work") return;

    const { teamLinks, agentIdentities } = this.ensureMaps();

    // Check if session previously belonged to a different linked team
    for (const [key, identity] of Object.entries({ ...agentIdentities })) {
      if (identity.sessionId === session.id && identity.teamId !== session.teamId) {
        await this.deleteAgentIdentity(key);
      }
    }

    if (!session.teamId || !teamLinks[session.teamId]) return;
    const link = teamLinks[session.teamId]!;
    const agentKey = makeAgentIdentityKey(session.teamId, session.name);
    const existing =
      agentIdentities[agentKey] ??
      Object.values(agentIdentities).find(
        (id) => id.sessionId === session.id && id.teamId === session.teamId,
      );

    const nowIso = new Date(this.now()).toISOString();
    if (!existing) {
      // Legacy upgrade safety: if `identityMode` was unset on an existing team that already has
      // installed per-agent identities, infer and persist `"per_agent"` before gating new members!
      if (!link.identityMode && hasInstalledTeamIdentity(agentIdentities, session.teamId)) {
        link.identityMode = "per_agent";
      }
      // Only auto-queue pending_oauth when the linked team opted into per-agent Identity Apps!
      if (link.identityMode !== "per_agent") {
        return;
      }
      agentIdentities[agentKey] = {
        agentKey,
        sessionId: session.id,
        teamId: session.teamId,
        teamName: link.teamName,
        agentName: session.name,
        boardProfile: session.boardProfile,
        status: "pending_oauth",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.computeTeamReadiness(link.teamId);
      await this.saveConfig();
      this.ctx.log(
        `New teammate "${session.name}" joined linked team "${link.teamName}". Run \`hq2 slack personas sync\` to authorize its Slack identity with 1 click.`,
      );
      return;
    }

    let dirty = false;
    if (existing.sessionId !== session.id) {
      existing.sessionId = session.id;
      dirty = true;
    }
    if (session.boardProfile && existing.boardProfile !== session.boardProfile) {
      existing.boardProfile = session.boardProfile;
      dirty = true;
    }
    if (dirty) {
      existing.updatedAt = nowIso;
      await this.saveConfig();
    }
  }

  /**
   * Explicitly queues a single teammate (or all teammates in a linked team) for per-agent
   * Identity App provisioning (`hq2 slack personas sync [<agent>]` opt-in from `hub_only` mode).
   */
  async queuePendingIdentitiesForSync(agentFilter?: string): Promise<SlackAgentIdentity[]> {
    const { teamLinks, agentIdentities } = this.ensureMaps();
    const cleanFilter = agentFilter?.trim().replace(/^@/, "").toLowerCase();
    const sessions = this.ctx.listSessions ? await this.ctx.listSessions().catch(() => []) : [];
    const nowIso = new Date(this.now()).toISOString();
    const queued: SlackAgentIdentity[] = [];
    let dirty = false;

    for (const link of Object.values(teamLinks)) {
      const teamMembers = sessions.filter(
        (s) => s.teamId === link.teamId && s.kind !== "assistant" && s.kind !== "work",
      );
      for (const s of teamMembers) {
        const agentKey = makeAgentIdentityKey(link.teamId, s.name);
        if (cleanFilter) {
          const matches =
            agentKey.toLowerCase() === cleanFilter ||
            s.name.trim().toLowerCase() === cleanFilter ||
            s.id.toLowerCase() === cleanFilter ||
            s.boardProfile?.trim().toLowerCase() === cleanFilter;
          if (!matches) continue;
        }
        const existing =
          agentIdentities[agentKey] ??
          Object.values(agentIdentities).find(
            (id) => id.sessionId === s.id && id.teamId === link.teamId,
          );
        if (!existing) {
          const rec: SlackAgentIdentity = {
            agentKey,
            sessionId: s.id,
            teamId: link.teamId,
            teamName: link.teamName,
            agentName: s.name,
            boardProfile: s.boardProfile,
            status: "pending_oauth",
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          agentIdentities[agentKey] = rec;
          queued.push(rec);
          dirty = true;
        } else {
          queued.push(existing);
        }
      }
      if (dirty) {
        this.computeTeamReadiness(link.teamId);
      }
    }

    if (dirty) {
      await this.saveConfig();
    }
    return queued;
  }

  async setTeamIdentityMode(
    teamId: string,
    identityMode: SlackTeamIdentityMode,
  ): Promise<SlackTeamLink | null> {
    const { teamLinks } = this.ensureMaps();
    const link = teamLinks[teamId];
    if (!link) return null;
    link.identityMode = identityMode;
    if (identityMode === "per_agent" && this.ctx.listSessions) {
      const sessions = await this.ctx.listSessions().catch(() => []);
      for (const s of sessions) {
        if (s.teamId === link.teamId && s.kind !== "assistant" && s.kind !== "work") {
          await this.handleSessionUpdated(s);
        }
      }
    }
    this.computeTeamReadiness(link.teamId);
    await this.saveConfig();
    return link;
  }

  async handleSessionRemoved(sessionId: string): Promise<void> {
    if (!sessionId?.trim()) return;
    const { agentIdentities } = this.ensureMaps();
    const matches = Object.values(agentIdentities).filter((id) => id.sessionId === sessionId);
    for (const identity of matches) {
      await this.deleteAgentIdentity(identity.agentKey);
    }
  }

  async handleTeamRemoved(teamId: string): Promise<void> {
    if (!teamId?.trim()) return;
    const { teamLinks, agentIdentities, threadBindings } = this.ensureMaps();
    const identitiesToDelete = Object.values(agentIdentities).filter((id) => id.teamId === teamId);
    for (const identity of identitiesToDelete) {
      await this.deleteAgentIdentity(identity.agentKey);
    }

    let dirty = false;
    if (teamId in teamLinks) {
      delete teamLinks[teamId];
      dirty = true;
    }
    for (const [k, b] of Object.entries({ ...threadBindings })) {
      if (b.teamId === teamId) {
        delete threadBindings[k];
        dirty = true;
      }
    }
    if (dirty) {
      await this.saveConfig();
    }
  }

  async handleTeamUpdated(team: { id: string; name: string; boardChannel: string }): Promise<void> {
    if (!team?.id) return;
    const { teamLinks } = this.ensureMaps();
    const link = teamLinks[team.id];
    if (!link) return;

    let dirty = false;
    if (team.name && link.teamName !== team.name) {
      link.teamName = team.name;
      dirty = true;
    }
    if (team.boardChannel && link.boardChannel !== team.boardChannel) {
      link.boardChannel = team.boardChannel;
      dirty = true;
    }
    if (dirty) {
      await this.saveConfig();
    }

    // Reconcile current sessions in this linked team
    if (this.ctx.listSessions) {
      const sessions = await this.ctx.listSessions().catch(() => []);
      const teamMembers = sessions.filter(
        (s) => s.teamId === team.id && s.kind !== "assistant" && s.kind !== "work",
      );
      const liveIds = new Set(teamMembers.map((s) => s.id));
      for (const member of teamMembers) {
        await this.handleSessionUpdated(member);
      }
      const { agentIdentities } = this.ensureMaps();
      for (const identity of Object.values({ ...agentIdentities })) {
        if (identity.teamId === team.id && identity.sessionId && !liveIds.has(identity.sessionId)) {
          await this.deleteAgentIdentity(identity.agentKey);
        }
      }
    }
  }

  computeTeamReadiness(teamId: string): {
    readiness: "ready" | "partial";
    readyAgents: string[];
    pendingAgents: string[];
  } {
    const { teamLinks, agentIdentities } = this.ensureMaps();
    const link = teamLinks[teamId];
    const teamMembers = Object.values(agentIdentities).filter(
      (a) => a.teamId === teamId && a.status !== "deleting",
    );
    const readyAgents: string[] = [];
    const pendingAgents: string[] = [];

    for (const member of teamMembers) {
      const joined = link ? (member.joinedChannelIds ?? []).includes(link.slackChannelId) : true;
      if (member.status === "active" && joined) {
        readyAgents.push(member.agentName);
      } else {
        pendingAgents.push(member.agentName);
      }
    }

    const readiness: "ready" | "partial" = pendingAgents.length === 0 ? "ready" : "partial";
    if (link) {
      link.readiness = readiness;
      link.pendingAgentNames = pendingAgents;
    }
    return { readiness, readyAgents, pendingAgents };
  }

  private async advanceCutoverHistoryCursor(
    link: SlackTeamLink,
    confirmNowMs: number = this.now(),
  ): Promise<void> {
    const cleanMs = Math.max(0, Math.floor(confirmNowMs));
    const confirmTs = formatSlackTsFromMs(cleanMs);
    // Freeze ownership cutoverAfterTs strictly at the exact recorded confirmation timestamp (0µs fudge!).
    // History scanning NEVER advances cutoverAfterTs; it may only advance lastHistoryTs up to <= confirmTs
    // so post-confirmation messages returned by an overlapping history scan (e.g. 20.100500 after 20.100000)
    // are NEVER swallowed as already scanned!
    link.cutoverAfterTs = maxSlackTs(link.cutoverAfterTs, confirmTs);

    const historyCandidates: string[] = [confirmTs];
    if (link.lastHistoryTs && compareSlackTs(link.lastHistoryTs, confirmTs) <= 0) {
      historyCandidates.push(link.lastHistoryTs);
    }

    try {
      const tokens = await this.secretStore.load();
      if (tokens.botToken) {
        const latest = await this.api.getChannelHistory(tokens.botToken, link.slackChannelId, {
          limit: 10,
        });
        for (const m of latest.messages) {
          if (
            typeof m.ts === "string" &&
            m.ts.trim() &&
            compareSlackTs(m.ts.trim(), confirmTs) <= 0
          ) {
            historyCandidates.push(m.ts.trim());
          }
          if (
            typeof m.latest_reply === "string" &&
            m.latest_reply.trim() &&
            compareSlackTs(m.latest_reply.trim(), confirmTs) <= 0
          ) {
            historyCandidates.push(m.latest_reply.trim());
          }
        }
      }
    } catch {
      // Fall back to confirmTs
    }

    const historyScanTs = historyCandidates.sort(compareSlackTs).at(-1) ?? confirmTs;
    link.lastHistoryTs = maxSlackTs(link.lastHistoryTs, historyScanTs);
  }

  async setTeamLinkTransport(
    boardChannel: string,
    transport: SlackBridgeTransport,
    options?: { confirmCloudDisabled?: boolean },
  ): Promise<{
    boardChannel: string;
    transport: SlackBridgeTransport;
    pausedAwaitingCloudDisable: boolean;
  }> {
    return this.setChannelTransport(boardChannel, transport, options);
  }

  async setChannelTransport(
    boardChannel: string,
    transport: SlackBridgeTransport,
    options?: { confirmCloudDisabled?: boolean },
  ): Promise<{
    boardChannel: string;
    transport: SlackBridgeTransport;
    pausedAwaitingCloudDisable: boolean;
  }> {
    const cfg = this.getConfig();
    const normalized = boardChannel.trim().replace(/^#+/, "").toLowerCase();
    const hadDeployedCloud = this.hasDeployedCloudMapping(normalized);
    const { teamLinks } = this.ensureMaps();
    // Capture confirmation clock synchronously BEFORE any await!
    const confirmNowMs = this.now();
    const confirmTs = formatSlackTsFromMs(confirmNowMs);
    let paused = false;

    for (const link of Object.values(teamLinks)) {
      if (link.boardChannel.trim().replace(/^#+/, "").toLowerCase() === normalized) {
        const wasPaused = link.pausedAwaitingCloudDisable === true;
        link.transport = transport;
        if (transport === "local_socket") {
          if (options?.confirmCloudDisabled === true) {
            if (wasPaused || hadDeployedCloud) {
              // Keep paused, enforce confirmTs boundary, AND register inFlightCutovers synchronously
              // BEFORE awaiting history so post-confirmation live events wait instead of being dropped!
              link.pausedAwaitingCloudDisable = true;
              link.cutoverAfterTs = maxSlackTs(link.cutoverAfterTs, confirmTs);
              const cutoverPromise = (async () => {
                await this.advanceCutoverHistoryCursor(link, confirmNowMs);
                link.pausedAwaitingCloudDisable = false;
                for (const mapping of cfg.channelMappings) {
                  if (mapping.boardChannel.trim().replace(/^#+/, "").toLowerCase() === normalized) {
                    mapping.transport = transport;
                  }
                }
                await this.saveConfig();
              })();
              this.inFlightCutovers.set(link.teamId, cutoverPromise);
              try {
                await cutoverPromise;
              } finally {
                if (this.inFlightCutovers.get(link.teamId) === cutoverPromise) {
                  this.inFlightCutovers.delete(link.teamId);
                }
              }
            } else {
              link.pausedAwaitingCloudDisable = false;
            }
          } else if (hadDeployedCloud || link.pausedAwaitingCloudDisable) {
            link.pausedAwaitingCloudDisable = true;
          } else {
            link.pausedAwaitingCloudDisable = false;
          }
          paused = Boolean(link.pausedAwaitingCloudDisable);
        } else {
          link.pausedAwaitingCloudDisable = false;
        }
      }
    }
    for (const mapping of cfg.channelMappings) {
      if (mapping.boardChannel.trim().replace(/^#+/, "").toLowerCase() === normalized) {
        mapping.transport = transport;
      }
    }
    await this.saveConfig();
    return { boardChannel: normalized, transport, pausedAwaitingCloudDisable: paused };
  }

  async linkTeam(params: {
    teamId: string;
    teamName: string;
    boardChannel: string;
    slackChannelId: string;
    slackChannelName?: string;
    transport?: SlackBridgeTransport;
    identityMode?: SlackTeamIdentityMode;
    pausedAwaitingCloudDisable?: boolean;
    confirmCloudDisabled?: boolean;
  }): Promise<SlackTeamLink> {
    const cfg = this.getConfig();
    const { teamLinks, agentIdentities } = this.ensureMaps();
    // Capture confirmation clock synchronously BEFORE any await!
    const confirmNowMs = this.now();
    const confirmTs = formatSlackTsFromMs(confirmNowMs);
    const nowIso = new Date(confirmNowMs).toISOString();
    const existing = teamLinks[params.teamId];
    const transport: SlackBridgeTransport = params.transport ?? existing?.transport ?? "local_socket";
    const cleanBoardChannel = params.boardChannel.trim().replace(/^#+/, "");
    const hadDeployedCloud = this.hasDeployedCloudMapping(cleanBoardChannel);
    const hasExistingTeamIdentities = Object.values(agentIdentities).some(
      (id) =>
        id.teamId === params.teamId.trim() &&
        id.status !== "deleting" &&
        (id.status === "active" || id.status === "installed_needs_invite" || Boolean(id.appId)),
    );
    const identityMode: SlackTeamIdentityMode =
      params.identityMode ??
      existing?.identityMode ??
      (hasExistingTeamIdentities ? "per_agent" : "hub_only");

    const targetPausedAwaitingCloudDisable =
      transport !== "local_socket"
        ? false
        : params.confirmCloudDisabled === true
          ? false
          : params.pausedAwaitingCloudDisable !== undefined
            ? params.pausedAwaitingCloudDisable
            : hadDeployedCloud
              ? true
              : Boolean(existing?.pausedAwaitingCloudDisable);

    const needsCutoverBoundary =
      transport === "local_socket" &&
      !targetPausedAwaitingCloudDisable &&
      (existing?.pausedAwaitingCloudDisable === true ||
        (hadDeployedCloud && params.confirmCloudDisabled === true));

    const link: SlackTeamLink = {
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      boardChannel: cleanBoardChannel,
      slackChannelId: params.slackChannelId.trim(),
      slackChannelName: params.slackChannelName?.trim() || existing?.slackChannelName,
      linkedAt: existing?.linkedAt ?? nowIso,
      lastHistoryTs: existing?.lastHistoryTs,
      cutoverAfterTs: needsCutoverBoundary
        ? maxSlackTs(existing?.cutoverAfterTs, confirmTs)
        : existing?.cutoverAfterTs,
      transport,
      identityMode,
      // Stay paused while cutover history fetch is in flight; unpause atomically only after finalized!
      pausedAwaitingCloudDisable: needsCutoverBoundary ? true : targetPausedAwaitingCloudDisable,
      readiness: existing?.readiness,
      pendingAgentNames: existing?.pendingAgentNames,
      lastCoverageGap: existing?.lastCoverageGap,
    };
    teamLinks[link.teamId] = link;

    if (needsCutoverBoundary) {
      const cutoverPromise = (async () => {
        await this.advanceCutoverHistoryCursor(link, confirmNowMs);
        link.pausedAwaitingCloudDisable = false;
        for (const mapping of cfg.channelMappings) {
          if (mapping.boardChannel.trim().replace(/^#+/, "").toLowerCase() === cleanBoardChannel.toLowerCase()) {
            mapping.transport = transport;
          }
        }
        await this.saveConfig();
      })();
      this.inFlightCutovers.set(link.teamId, cutoverPromise);
      try {
        await cutoverPromise;
      } finally {
        if (this.inFlightCutovers.get(link.teamId) === cutoverPromise) {
          this.inFlightCutovers.delete(link.teamId);
        }
      }
    }

    // Mutual exclusion: if local_socket takes ownership of this boardChannel, disable cloud_sync on matching legacy mappings
    for (const mapping of cfg.channelMappings) {
      if (mapping.boardChannel.trim().replace(/^#+/, "").toLowerCase() === cleanBoardChannel.toLowerCase()) {
        mapping.transport = transport;
      }
    }

    await this.saveConfig();

    // Only auto-queue pending_oauth teammate records when in `per_agent` mode;
    // in `hub_only` mode (default), update any existing opted-in identities without creating new pending_oauth rows.
    if (this.ctx.listSessions) {
      const sessions = await this.ctx.listSessions().catch(() => []);
      for (const s of sessions) {
        if (s.teamId === link.teamId && s.kind !== "assistant" && s.kind !== "work") {
          await this.handleSessionUpdated(s);
        }
      }
    }
    this.computeTeamReadiness(link.teamId);
    await this.saveConfig();
    return link;
  }

  private refreshUnboundPreCutoverCoverageGap(link: SlackTeamLink): void {
    const cfg = this.getConfig();
    const { threadBindings, inboundDeliveries } = this.ensureMaps();
    const remaining = Object.values(inboundDeliveries)
      .filter(
        (entry) =>
          entry &&
          entry.status === "awaiting_parent" &&
          entry.slackChannelId === link.slackChannelId &&
          Boolean(entry.threadTs && entry.threadTs !== entry.ts) &&
          Boolean(link.cutoverAfterTs && compareSlackTs(entry.threadTs!, link.cutoverAfterTs) <= 0) &&
          !threadBindings[makeThreadBindingKey(entry.slackChannelId, entry.threadTs!)],
      )
      .sort((a, b) => compareSlackTs(a.ts, b.ts));

    if (remaining.length > 0) {
      const first = remaining[0]!;
      link.lastCoverageGap = formatUnboundPreCutoverThreadNotice(
        first.slackChannelId,
        first.threadTs!,
        first.ts,
      );
      return;
    }
    if (isUnboundPreCutoverCoverageGap(link.lastCoverageGap)) {
      link.lastCoverageGap = undefined;
    }
  }

  /**
   * Operator command/RPC to bind an existing pre-cutover Slack root thread to its existing
   * Board root thread, clear its actionable coverage-gap notice, and immediately drain all
   * pending `"awaiting_parent"` replies in that Slack thread ONCE onto `hq2ThreadId`.
   */
  async bindExistingThread(params: {
    slackChannelId: string;
    rootThreadTs: string;
    hq2ThreadId: string;
  }): Promise<{ binding: SlackThreadBinding; drainedCount: number }> {
    const slackChannelId = params.slackChannelId.trim();
    const rootThreadTs = params.rootThreadTs.trim();
    const hq2ThreadId = params.hq2ThreadId.trim();
    if (!slackChannelId || !rootThreadTs || !hq2ThreadId) {
      throw new Error(
        "Usage: bindExistingThread requires non-empty slackChannelId, rootThreadTs, and hq2ThreadId.",
      );
    }

    const link = this.findTeamLinkBySlackChannel(slackChannelId);
    if (!link) {
      throw new Error(`No linked Slack team channel found for "${slackChannelId}".`);
    }
    if (link.transport === "cloud_sync") {
      throw new Error(
        `Channel "${slackChannelId}" is currently owned by cloud_sync; switch it to local_socket before binding local threads.`,
      );
    }

    const cfg = this.getConfig();
    const bindingKey = makeThreadBindingKey(slackChannelId, rootThreadTs);
    const earlyExisting = cfg.threadBindings?.[bindingKey];
    if (earlyExisting && earlyExisting.hq2ThreadId !== hq2ThreadId) {
      throw new Error(
        `Slack thread ${slackChannelId}:${rootThreadTs} is already bound to Board thread "${earlyExisting.hq2ThreadId}" (refusing to overwrite with "${hq2ThreadId}").`,
      );
    }

    let validatedBoardChannel = link.boardChannel;
    if (this.ctx.boardReadThread) {
      const thread = await this.ctx.boardReadThread(hq2ThreadId);
      if (!thread?.root?.id) {
        throw new Error(`Board thread "${hq2ThreadId}" was not found.`);
      }
      if (thread.root.id !== hq2ThreadId) {
        throw new Error(
          `Board thread "${hq2ThreadId}" resolved to mismatched root ID "${thread.root.id}".`,
        );
      }
      const rootParentId = thread.root.parentId?.trim();
      const rootThreadId = thread.root.threadId?.trim();
      if (
        (rootParentId && rootParentId !== thread.root.id) ||
        (rootThreadId && rootThreadId !== thread.root.id)
      ) {
        throw new Error(
          `Board message "${hq2ThreadId}" is a reply (parent "${rootParentId || rootThreadId}"), not a root thread. Pass the canonical root thread ID instead.`,
        );
      }
      const rootChannel = thread.root.channel?.trim();
      if (rootChannel) {
        const normRoot = rootChannel.replace(/^#+/, "").toLowerCase();
        const normLink = link.boardChannel.trim().replace(/^#+/, "").toLowerCase();
        const normLocalTeam = `team:${link.teamId.trim().toLowerCase()}`;
        if (normRoot !== normLink && normRoot !== normLocalTeam) {
          throw new Error(
            `Board thread "${hq2ThreadId}" belongs to channel "${rootChannel}", which does not match linked channel "${link.boardChannel}".`,
          );
        }
        validatedBoardChannel = rootChannel;
      }
    }

    // Serialize mutation + drain per Slack discussion key and RE-READ cfg.threadBindings[bindingKey]
    // immediately before assignment so concurrent bindExistingThread calls never overwrite the first confirmed binding!
    const prevBindTail = this.inFlightThreadBinds.get(bindingKey) ?? Promise.resolve();
    const bindCommitPromise = prevBindTail
      .catch(() => {})
      .then(async (): Promise<{ binding: SlackThreadBinding; drainedCount: number }> => {
        const currentCfg = this.getConfig();
        const { threadBindings, inboundDeliveries } = this.ensureMaps();
        const currentExisting = threadBindings[bindingKey];
        if (currentExisting && currentExisting.hq2ThreadId !== hq2ThreadId) {
          throw new Error(
            `Slack thread ${slackChannelId}:${rootThreadTs} is already bound to Board thread "${currentExisting.hq2ThreadId}" (refusing to overwrite with "${hq2ThreadId}").`,
          );
        }

        const nowIso = new Date(this.now()).toISOString();
        const binding: SlackThreadBinding = {
          slackChannelId,
          rootThreadTs,
          hq2ThreadId,
          teamId: link.teamId,
          boardChannel: validatedBoardChannel,
          lastSeenReplyTs: currentExisting?.lastSeenReplyTs ?? rootThreadTs,
          updatedAt: nowIso,
        };
        threadBindings[bindingKey] = binding;
        currentCfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
        this.refreshUnboundPreCutoverCoverageGap(link);
        await this.saveConfig();

        const pendingKeys = Object.entries(inboundDeliveries)
          .filter(
            ([, entry]) =>
              entry &&
              entry.status !== "delivered" &&
              entry.slackChannelId === slackChannelId &&
              entry.threadTs === rootThreadTs &&
              entry.ts !== rootThreadTs,
          )
          .map(([k]) => k);

        await this.drainInboundInbox({ includeUncertain: true });

        const drainedCount = pendingKeys.filter(
          (k) => currentCfg.inboundDeliveries?.[k]?.status === "delivered",
        ).length;

        return { binding, drainedCount };
      });

    const tailVoid = bindCommitPromise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightThreadBinds.set(bindingKey, tailVoid);
    try {
      return await bindCommitPromise;
    } finally {
      if (this.inFlightThreadBinds.get(bindingKey) === tailVoid) {
        this.inFlightThreadBinds.delete(bindingKey);
      }
    }
  }

  async unlinkTeam(teamId: string, options?: { deleteIdentityApps?: boolean }): Promise<boolean> {
    const { teamLinks, agentIdentities, threadBindings } = this.ensureMaps();
    if (!(teamId in teamLinks)) return false;

    if (options?.deleteIdentityApps) {
      const identitiesToDelete = Object.values(agentIdentities).filter((id) => id.teamId === teamId);
      for (const identity of identitiesToDelete) {
        await this.deleteAgentIdentity(identity.agentKey);
      }
    }

    delete teamLinks[teamId];
    for (const [k, b] of Object.entries({ ...threadBindings })) {
      if (b.teamId === teamId) {
        delete threadBindings[k];
      }
    }
    await this.saveConfig();
    return true;
  }

  /**
   * Persists a newly created Identity App (`appId`, `clientId`, and secret `clientSecret` in
   * secretStore) IMMEDIATELY after `apps.manifest.create` and BEFORE OAuth completes, so retries
   * after OAuth cancel/timeout/admin-approval reuse the app via `apps.manifest.update` without
   * burning another Slack Free-tier app slot!
   */
  async savePendingAgentApp(params: {
    agentKey?: string;
    sessionId?: string;
    teamId: string;
    teamName: string;
    agentName: string;
    boardProfile?: string;
    appId: string;
    clientId: string;
    clientSecret?: string;
  }): Promise<SlackAgentIdentity> {
    const { agentIdentities } = this.ensureMaps();
    const agentKey = params.agentKey?.trim() || makeAgentIdentityKey(params.teamId, params.agentName);
    const nowIso = new Date(this.now()).toISOString();
    const existing = agentIdentities[agentKey];

    if (params.clientSecret?.trim()) {
      const currentTokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
      const existingEntry = currentTokens.agentTokens?.[agentKey];
      await this.secretStore.save({
        agentTokens: {
          [agentKey]: {
            ...(existingEntry?.botToken ? { botToken: existingEntry.botToken } : {}),
            ...(existingEntry?.appToken ? { appToken: existingEntry.appToken } : {}),
            clientSecret: params.clientSecret.trim(),
          },
        },
      });
    }

    const record: SlackAgentIdentity = {
      agentKey,
      sessionId: params.sessionId ?? existing?.sessionId,
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      agentName: params.agentName.trim(),
      boardProfile: params.boardProfile?.trim() ?? existing?.boardProfile,
      appId: params.appId.trim(),
      clientId: params.clientId.trim(),
      botUserId: existing?.botUserId,
      botId: existing?.botId,
      status: "pending_oauth",
      joinedChannelIds: existing?.joinedChannelIds ?? [],
      ...(existing?.dmEnabled ? { dmEnabled: existing.dmEnabled } : {}),
      ...(existing?.dmEnabledAt ? { dmEnabledAt: existing.dmEnabledAt } : {}),
      lastError: undefined,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    agentIdentities[agentKey] = record;
    this.computeTeamReadiness(record.teamId);
    await this.saveConfig();
    return record;
  }

  async getPendingAgentClientSecret(agentKey: string): Promise<string | undefined> {
    const tokens = await this.secretStore.load();
    return tokens.agentTokens?.[agentKey]?.clientSecret;
  }

  async registerActiveAgentIdentity(params: {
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
    status?: Extract<SlackAgentIdentityStatus, "installed_needs_invite" | "active">;
    joinedChannelIds?: string[];
  }): Promise<SlackAgentIdentity> {
    const { agentIdentities } = this.ensureMaps();
    const agentKey = params.agentKey?.trim() || makeAgentIdentityKey(params.teamId, params.agentName);
    const nowIso = new Date(this.now()).toISOString();
    const existing = agentIdentities[agentKey];

    await this.secretStore.save({
      agentTokens: {
        [agentKey]: {
          botToken: params.botToken,
          ...(params.appToken ? { appToken: params.appToken } : {}),
        },
      },
    });

    const joinedSet = new Set<string>([
      ...(existing?.joinedChannelIds ?? []),
      ...(params.joinedChannelIds ?? []),
    ]);

    const record: SlackAgentIdentity = {
      agentKey,
      sessionId: params.sessionId ?? existing?.sessionId,
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      agentName: params.agentName.trim(),
      boardProfile: params.boardProfile?.trim() ?? existing?.boardProfile,
      appId: params.appId?.trim() ?? existing?.appId,
      clientId: params.clientId?.trim() ?? existing?.clientId,
      botUserId: params.botUserId?.trim() ?? existing?.botUserId,
      botId: params.botId?.trim() ?? existing?.botId,
      status: params.status ?? "active",
      joinedChannelIds: [...joinedSet],
      ...(existing?.dmEnabled ? { dmEnabled: existing.dmEnabled } : {}),
      ...(existing?.dmEnabledAt ? { dmEnabledAt: existing.dmEnabledAt } : {}),
      lastError: undefined,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    agentIdentities[agentKey] = record;
    this.computeTeamReadiness(record.teamId);
    await this.saveConfig();
    return record;
  }

  async markAgentIdentityJoined(
    agentKey: string,
    channelId: string,
  ): Promise<SlackAgentIdentity | null> {
    const { agentIdentities } = this.ensureMaps();
    const identity = agentIdentities[agentKey];
    if (!identity) return null;
    const joined = new Set<string>(identity.joinedChannelIds ?? []);
    if (channelId.trim()) joined.add(channelId.trim());
    identity.joinedChannelIds = [...joined];
    identity.status = "active";
    identity.lastError = undefined;
    identity.updatedAt = new Date(this.now()).toISOString();
    this.computeTeamReadiness(identity.teamId);
    await this.saveConfig();
    return identity;
  }

  async markAgentIdentityBlocked(params: {
    agentKey?: string;
    sessionId?: string;
    teamId: string;
    teamName: string;
    agentName: string;
    boardProfile?: string;
    status: "app_limit_reached" | "admin_approval_required";
    error?: string;
  }): Promise<SlackAgentIdentity> {
    const { agentIdentities } = this.ensureMaps();
    const agentKey = params.agentKey?.trim() || makeAgentIdentityKey(params.teamId, params.agentName);
    const nowIso = new Date(this.now()).toISOString();
    const existing = agentIdentities[agentKey];
    const record: SlackAgentIdentity = {
      agentKey,
      sessionId: params.sessionId ?? existing?.sessionId,
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      agentName: params.agentName.trim(),
      boardProfile: params.boardProfile?.trim() ?? existing?.boardProfile,
      appId: existing?.appId,
      clientId: existing?.clientId,
      botUserId: existing?.botUserId,
      botId: existing?.botId,
      status: params.status,
      joinedChannelIds: existing?.joinedChannelIds ?? [],
      lastError: params.error ? redactSecretsInText(params.error) : undefined,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    agentIdentities[agentKey] = record;
    this.computeTeamReadiness(record.teamId);
    await this.saveConfig();
    return record;
  }

  async saveHubSecretsAndMetadata(params: {
    tokens?: SlackTokens;
    workspaceTeamId?: string;
    hubAppId?: string;
    hubBotUserId?: string;
    hubBotId?: string;
    slackUserId?: string;
    dmChannelId?: string;
  }): Promise<void> {
    if (params.tokens && Object.keys(params.tokens).length > 0) {
      await this.secretStore.save(params.tokens);
    }
    const cfg = this.getConfig();
    if (params.workspaceTeamId?.trim()) cfg.workspaceTeamId = params.workspaceTeamId.trim();
    if (params.hubAppId?.trim()) cfg.hubAppId = params.hubAppId.trim();
    if (params.hubBotUserId?.trim()) cfg.hubBotUserId = params.hubBotUserId.trim();
    if (params.hubBotId?.trim()) cfg.hubBotId = params.hubBotId.trim();
    if (params.slackUserId?.trim()) {
      const nextUser = params.slackUserId.trim();
      if (cfg.slackUserId !== nextUser) {
        cfg.dmChannelId = undefined;
        cfg.dmChannelUserId = undefined;
      }
      cfg.slackUserId = nextUser;
    }
    if (params.dmChannelId?.trim()) {
      cfg.dmChannelId = params.dmChannelId.trim();
      cfg.dmChannelUserId = cfg.slackUserId;
    }
    await this.saveConfig();
  }

  // =========================================================================
  // Phase 2: Unlinked Private Channel Assignments, Pre-Reaction Gate,
  //          Outbound Verdict Reconciliation & Per-Agent 1:1 DM Inbox
  // =========================================================================

  /**
   * Returns privacy-safe operator-local summaries of all private assignments
   * (ZERO private message body or verdict text — strictly channel label, agent, status, and deep link).
   */
  listLocalAssignmentSummaries(): SlackLocalAssignmentSummary[] {
    const cfg = this.getConfig();
    const list = Object.values(cfg.privateAssignments ?? {}).map((a): SlackLocalAssignmentSummary => ({
      assignmentId: a.assignmentId,
      kind: a.kind,
      workspaceTeamId: a.workspaceTeamId,
      slackChannelId: a.slackChannelId,
      ...(a.slackChannelLabel ? { slackChannelLabel: a.slackChannelLabel } : {}),
      rootThreadTs: a.rootThreadTs,
      targetSessionId: a.targetSessionId,
      ...(a.agentKey ? { agentKey: a.agentKey } : {}),
      agentName: a.agentName,
      status: a.status,
      deepLink: buildSlackAssignmentDeepLink(a.workspaceTeamId, a.slackChannelId, a.rootThreadTs),
      updatedAt: a.updatedAt,
      ...(a.lastDeliveryReceipt?.lastError
        ? { lastError: redactSecretsInText(a.lastDeliveryReceipt.lastError) }
        : a.lastUndeliveredVerdict?.reason
          ? { lastError: redactSecretsInText(a.lastUndeliveredVerdict.reason) }
          : {}),
    }));
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return list;
  }

  async syncLocalAssignmentsToHost(): Promise<void> {
    if (!this.ctx.publishLocalAssignments) return;
    try {
      await this.ctx.publishLocalAssignments(this.listLocalAssignmentSummaries());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(`Failed to publish local Slack assignments: ${redactSecretsInText(msg)}`);
    }
  }

  /**
   * Handles incoming events on an UNLINKED Slack channel (typically a private channel).
   * - Evaluates pre-reaction addressing gate BEFORE adding any 👀 reaction or waking the agent.
   * - Durably persists accepted messages into `inboundDeliveries` BEFORE returning (pre-ACK durability).
   * - NEVER calls `boardPost` / `boardReply` / `conversations.history`!
   */
  async handleUnlinkedChannelEvent(params: {
    channelId: string;
    ts: string;
    threadTs?: string;
    userId: string;
    teamId: string;
    text: string;
    eventId?: string;
    channelLabel?: string;
  }): Promise<{ action: "wake" | "mute" | "ignore"; reason: string; assignmentId?: string }> {
    const cfg = this.getConfig();
    const workspaceTeamId = params.teamId.trim() || cfg.workspaceTeamId || "";

    // Strict workspace check (fail-closed)
    if (cfg.workspaceTeamId && workspaceTeamId && workspaceTeamId !== cfg.workspaceTeamId) {
      return { action: "ignore", reason: "mismatched_workspace" };
    }

    const msgKey = `${params.channelId}:${params.ts}`;
    if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
      return { action: "ignore", reason: "duplicate_event" };
    }

    const rootThreadTs = params.threadTs || params.ts;
    const assignmentId = makePrivateAssignmentId(workspaceTeamId, params.channelId, rootThreadTs);
    const { agentIdentities, privateAssignments } = this.ensureMaps();
    const existingAssignment = privateAssignments[assignmentId];
    const sessions = this.ctx.listSessions ? await this.ctx.listSessions().catch(() => []) : [];

    const decision = evaluatePrivateAddressingGate({
      text: params.text,
      userId: params.userId,
      pairedUserId: cfg.slackUserId,
      assignment: existingAssignment,
      hubBotUserId: cfg.hubBotUserId,
      agentIdentities,
      sessions,
      isDm: false,
    });

    if (decision.action === "ignore") {
      // If another human spoke in an active private thread, durably record their userId
      // so subsequent plain messages in this thread are recognized as multi-human side chatter!
      if (decision.recordHumanUserId && existingAssignment) {
        if (!existingAssignment.activeHumanUserIds.includes(decision.recordHumanUserId)) {
          existingAssignment.activeHumanUserIds = [
            ...existingAssignment.activeHumanUserIds,
            decision.recordHumanUserId,
          ];
          existingAssignment.updatedAt = new Date(this.now()).toISOString();
          await this.saveConfig();
        }
      }
      return { action: "ignore", reason: decision.reason, assignmentId: existingAssignment?.assignmentId };
    }

    if (decision.action === "mute") {
      if (existingAssignment) {
        existingAssignment.status = "muted";
        existingAssignment.lastSlackTs = maxSlackTs(existingAssignment.lastSlackTs, params.ts);
        existingAssignment.updatedAt = new Date(this.now()).toISOString();
        this.markProcessedSlackEvent(msgKey, params.eventId);
        await this.saveConfig();
        await this.syncLocalAssignmentsToHost();
        return { action: "mute", reason: decision.reason, assignmentId: existingAssignment.assignmentId };
      }
      return { action: "ignore", reason: "no_assignment_to_mute" };
    }

    // decision.action === "wake"
    const resolvedSessionId =
      existingAssignment?.targetSessionId ??
      decision.targetSession?.id ??
      decision.targetIdentity?.sessionId;
    const resolvedAgentName =
      existingAssignment?.agentName ??
      decision.targetSession?.name ??
      decision.targetIdentity?.agentName;
    const resolvedAgentKey = existingAssignment?.agentKey ?? decision.targetIdentity?.agentKey;

    if (!resolvedSessionId || !resolvedAgentName) {
      this.ctx.log(
        `Ignored private Slack mention in ${params.channelId}:${rootThreadTs}: target agent session not found.`,
      );
      return { action: "ignore", reason: "target_session_not_found" };
    }

    const persisted = await this.persistPrivateInboundEvent({
      kind: "private_assignment",
      assignmentId,
      workspaceTeamId,
      channelId: params.channelId,
      channelLabel: params.channelLabel,
      rootThreadTs,
      ts: params.ts,
      threadTs: params.threadTs,
      userId: params.userId,
      text: params.text,
      eventId: params.eventId,
      targetSessionId: resolvedSessionId,
      agentKey: resolvedAgentKey,
      agentName: resolvedAgentName,
      resumed: Boolean(decision.resumed),
    });

    if (!persisted || persisted.status === "delivered") {
      return { action: "wake", reason: decision.reason, assignmentId };
    }

    const drainPromise = this.drainInboundItem(msgKey, {
      includeUncertain: persisted.status === "uncertain",
      rethrowOnError: false,
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(`Private Slack assignment drain deferred: ${redactSecretsInText(msg)}`);
    });
    await this.raceWithAckBudget(drainPromise);

    return { action: "wake", reason: decision.reason, assignmentId };
  }

  /**
   * Handles incoming 1:1 DM events delivered on a DM-enabled agent Identity App's Socket Mode socket.
   * - Strictly routes ONLY to that agent as an isolated private DM assignment (`slack-dm:<assignmentId>`).
   * - ZERO Board leakage, ZERO approval card handling!
   */
  async handleAgentDmEventsApi(
    agentKey: string,
    payload: SlackEventsApiPayload,
  ): Promise<{ action: "wake" | "mute" | "ignore"; reason: string; assignmentId?: string }> {
    const ev = payload.event;
    if (!ev || (ev.type !== "message" && ev.type !== "app_mention")) {
      return { action: "ignore", reason: "unsupported_event_type" };
    }
    if (this.isBotOrSelfEvent(ev)) {
      return { action: "ignore", reason: "bot_or_self" };
    }

    const channelId = ev.channel?.trim();
    const ts = ev.ts?.trim();
    const user = ev.user?.trim();
    const text = (ev.text ?? "").trim();
    if (!channelId || !ts || !user) {
      return { action: "ignore", reason: "missing_fields" };
    }
    // Agent DM socket strictly processes 1:1 DM (`im`) messages only!
    if (ev.channel_type !== "im" && !channelId.startsWith("D")) {
      return { action: "ignore", reason: "non_dm_channel" };
    }

    const cfg = this.getConfig();
    const workspaceTeamId = payload.team_id?.trim() || cfg.workspaceTeamId || "";
    if (cfg.workspaceTeamId && workspaceTeamId && workspaceTeamId !== cfg.workspaceTeamId) {
      return { action: "ignore", reason: "mismatched_workspace" };
    }

    const { agentIdentities, privateAssignments } = this.ensureMaps();
    const identity = agentIdentities[agentKey];
    if (!identity || !identity.dmEnabled) {
      return { action: "ignore", reason: "dm_disabled" };
    }

    const msgKey = `${channelId}:${ts}`;
    if (this.hasProcessedSlackEvent(msgKey, payload.event_id)) {
      return { action: "ignore", reason: "duplicate_event" };
    }

    const rootThreadTs = ev.thread_ts?.trim() || ts;
    const assignmentId = makePrivateAssignmentId(workspaceTeamId, channelId, rootThreadTs);
    const existingAssignment = privateAssignments[assignmentId];
    const sessions = this.ctx.listSessions ? await this.ctx.listSessions().catch(() => []) : [];

    const decision = evaluatePrivateAddressingGate({
      text,
      userId: user,
      pairedUserId: cfg.slackUserId,
      assignment: existingAssignment,
      hubBotUserId: cfg.hubBotUserId,
      agentIdentities,
      sessions,
      isDm: true,
      dmAgentIdentity: identity,
    });

    if (decision.action === "ignore") {
      return { action: "ignore", reason: decision.reason, assignmentId: existingAssignment?.assignmentId };
    }

    if (decision.action === "mute") {
      if (existingAssignment) {
        existingAssignment.status = "muted";
        existingAssignment.lastSlackTs = maxSlackTs(existingAssignment.lastSlackTs, ts);
        existingAssignment.updatedAt = new Date(this.now()).toISOString();
        this.markProcessedSlackEvent(msgKey, payload.event_id);
        await this.saveConfig();
        await this.syncLocalAssignmentsToHost();
        return { action: "mute", reason: decision.reason, assignmentId: existingAssignment.assignmentId };
      }
      return { action: "ignore", reason: "no_assignment_to_mute" };
    }

    const resolvedSessionId =
      existingAssignment?.targetSessionId ??
      decision.targetSession?.id ??
      identity.sessionId;
    if (!resolvedSessionId) {
      this.ctx.log(`Ignored 1:1 Slack DM for ${identity.agentName}: no active sessionId bound.`);
      return { action: "ignore", reason: "target_session_not_found" };
    }

    const persisted = await this.persistPrivateInboundEvent({
      kind: "dm_assignment",
      assignmentId,
      workspaceTeamId,
      channelId,
      channelLabel: `DM @${identity.agentName}`,
      rootThreadTs,
      ts,
      threadTs: ev.thread_ts?.trim(),
      userId: user,
      text,
      eventId: payload.event_id,
      targetSessionId: resolvedSessionId,
      agentKey: identity.agentKey,
      agentName: identity.agentName,
      resumed: Boolean(decision.resumed),
    });

    if (!persisted || persisted.status === "delivered") {
      return { action: "wake", reason: decision.reason, assignmentId };
    }

    const drainPromise = this.drainInboundItem(msgKey, {
      includeUncertain: persisted.status === "uncertain",
      rethrowOnError: false,
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(`Private Slack DM assignment drain deferred: ${redactSecretsInText(msg)}`);
    });
    await this.raceWithAckBudget(drainPromise);

    return { action: "wake", reason: decision.reason, assignmentId };
  }

  private async persistPrivateInboundEvent(params: {
    kind: "private_assignment" | "dm_assignment";
    assignmentId: string;
    workspaceTeamId: string;
    channelId: string;
    channelLabel?: string;
    rootThreadTs: string;
    ts: string;
    threadTs?: string;
    userId: string;
    text: string;
    eventId?: string;
    targetSessionId: string;
    agentKey?: string;
    agentName: string;
    resumed: boolean;
  }): Promise<SlackInboundDelivery | null> {
    const msgKey = `${params.channelId}:${params.ts}`;
    const evtKey = params.eventId ? `event:${params.eventId}` : undefined;

    const existingPersist =
      this.inFlightInboxPersist.get(msgKey) ??
      (evtKey ? this.inFlightInboxPersist.get(evtKey) : undefined);
    if (existingPersist) {
      return await existingPersist;
    }

    const persistPromise = (async (): Promise<SlackInboundDelivery | null> => {
      const cfg = this.getConfig();
      if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
        return cfg.inboundDeliveries?.[msgKey] ?? null;
      }

      const { inboundDeliveries, privateAssignments } = this.ensureMaps();
      const existingInbound = inboundDeliveries[msgKey];
      if (existingInbound?.status === "delivered") {
        return existingInbound;
      }

      // Backpressure guard (same as linked channels)
      const pendingCount = Object.values(inboundDeliveries).filter(
        (entry) => entry && entry.status !== "delivered",
      ).length;
      if (!existingInbound && pendingCount >= MAX_INBOUND_DELIVERIES) {
        throw new Error("Slack inbound inbox full; deferring ACK until pending backlog drains");
      }

      const nowIso = new Date(this.now()).toISOString();
      const prevAssignment = privateAssignments[params.assignmentId];
      const hadPrevAssignment = Boolean(prevAssignment);
      const prevAssignmentSnapshot = prevAssignment
        ? { ...prevAssignment, activeHumanUserIds: [...prevAssignment.activeHumanUserIds] }
        : undefined;

      const humanIds = new Set<string>(prevAssignment?.activeHumanUserIds ?? []);
      humanIds.add(params.userId);

      const nextAssignment: SlackPrivateAssignment = {
        assignmentId: params.assignmentId,
        kind: params.kind === "dm_assignment" ? "dm" : "channel",
        targetSessionId: params.targetSessionId,
        ...(params.agentKey ? { agentKey: params.agentKey } : prevAssignment?.agentKey ? { agentKey: prevAssignment.agentKey } : {}),
        agentName: params.agentName,
        workspaceTeamId: params.workspaceTeamId,
        slackChannelId: params.channelId,
        ...(params.channelLabel
          ? { slackChannelLabel: params.channelLabel }
          : prevAssignment?.slackChannelLabel
            ? { slackChannelLabel: prevAssignment.slackChannelLabel }
            : {}),
        rootThreadTs: params.rootThreadTs,
        status: "active",
        activeHumanUserIds: [...humanIds],
        createdAt: prevAssignment?.createdAt ?? nowIso,
        updatedAt: nowIso,
        lastSlackTs: maxSlackTs(prevAssignment?.lastSlackTs, params.ts),
        lastTurnId: prevAssignment?.lastTurnId,
        lastDeliveryReceipt: prevAssignment?.lastDeliveryReceipt,
        lastUndeliveredVerdict: prevAssignment?.lastUndeliveredVerdict,
      };

      const hadPrevInbound = Object.prototype.hasOwnProperty.call(inboundDeliveries, msgKey);
      const prevInboundEntry = hadPrevInbound ? inboundDeliveries[msgKey] : undefined;

      const record: SlackInboundDelivery = existingInbound
        ? {
            ...existingInbound,
            kind: params.kind,
            assignmentId: params.assignmentId,
            targetSessionId: params.targetSessionId,
            text: params.text,
            userId: params.userId,
            teamId: params.workspaceTeamId,
            threadTs: params.rootThreadTs,
            updatedAt: nowIso,
          }
        : {
            slackChannelId: params.channelId,
            ts: params.ts,
            threadTs: params.rootThreadTs,
            ...(params.eventId ? { eventId: params.eventId } : {}),
            userId: params.userId,
            teamId: params.workspaceTeamId,
            text: params.text,
            kind: params.kind,
            assignmentId: params.assignmentId,
            targetSessionId: params.targetSessionId,
            idempotencyKey: `slack-priv:${msgKey}`,
            status: "queued",
            createdAt: nowIso,
            updatedAt: nowIso,
          };

      privateAssignments[params.assignmentId] = nextAssignment;
      cfg.privateAssignments = trimBoundedRecord(privateAssignments, MAX_PRIVATE_ASSIGNMENTS);
      inboundDeliveries[msgKey] = record;
      cfg.inboundDeliveries = trimInboundDeliveries(inboundDeliveries, MAX_INBOUND_DELIVERIES);

      try {
        await this.saveConfig();
      } catch (err) {
        // Per-key rollback on both maps so concurrent writes are never clobbered!
        const curInbound = cfg.inboundDeliveries;
        if (curInbound) {
          if (hadPrevInbound && prevInboundEntry !== undefined) {
            curInbound[msgKey] = prevInboundEntry;
          } else {
            delete curInbound[msgKey];
          }
        }
        const curAssign = cfg.privateAssignments;
        if (curAssign) {
          if (hadPrevAssignment && prevAssignmentSnapshot) {
            curAssign[params.assignmentId] = prevAssignmentSnapshot;
          } else {
            delete curAssign[params.assignmentId];
          }
        }
        throw err;
      }

      await this.syncLocalAssignmentsToHost();
      return record;
    })();

    this.inFlightInboxPersist.set(msgKey, persistPromise);
    if (evtKey) this.inFlightInboxPersist.set(evtKey, persistPromise);

    try {
      return await persistPromise;
    } finally {
      if (this.inFlightInboxPersist.get(msgKey) === persistPromise) {
        this.inFlightInboxPersist.delete(msgKey);
      }
      if (evtKey && this.inFlightInboxPersist.get(evtKey) === persistPromise) {
        this.inFlightInboxPersist.delete(evtKey);
      }
    }
  }

  private async executeDrainPrivateAssignmentItem(
    msgKey: string,
    item: SlackInboundDelivery,
    rethrowOnError: boolean,
  ): Promise<boolean> {
    const cfg = this.getConfig();
    const { privateAssignments, inboundDeliveries } = this.ensureMaps();
    const assignmentId = item.assignmentId;
    if (!assignmentId) return false;
    const assignment = privateAssignments[assignmentId];
    if (!assignment) return false;

    const tokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
    const agentBotToken = assignment.agentKey
      ? tokens.agentTokens?.[assignment.agentKey]?.botToken
      : undefined;
    const isDm = assignment.kind === "dm";

    // Strict thread-only context read via conversations.replies ONLY (NEVER conversations.history!)
    // Performed BEFORE waking so definite membership removal (`not_in_channel`, etc.) aborts dispatch!
    const readToken = isDm ? agentBotToken : tokens.botToken ?? agentBotToken;
    let threadLines: string[] = [];
    if (readToken) {
      try {
        const repliesRes = await this.api.getThreadReplies(
          readToken,
          assignment.slackChannelId,
          assignment.rootThreadTs,
          { limit: 50 },
        );
        const sorted = [...repliesRes.messages].sort((a, b) => compareSlackTs(a.ts, b.ts));
        let participantsChanged = false;
        for (const msg of sorted) {
          if (!msg.text?.trim()) continue;
          const isBot = this.isBotOrSelfEvent(msg);
          if (!isBot && msg.user?.trim() && !assignment.activeHumanUserIds.includes(msg.user.trim())) {
            assignment.activeHumanUserIds.push(msg.user.trim());
            participantsChanged = true;
          }
          const speaker = isBot ? `@${assignment.agentName}` : msg.user ?? "human";
          threadLines.push(`[${speaker} · ${msg.ts}] ${msg.text.trim()}`);
        }
        if (participantsChanged) {
          assignment.updatedAt = new Date(this.now()).toISOString();
        }
      } catch (err) {
        if (err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)) {
          const failIso = new Date(this.now()).toISOString();
          const errMsg = redactSecretsInText(err.message);
          assignment.status = "delivery_unavailable";
          assignment.lastUndeliveredVerdict = assignment.lastUndeliveredVerdict ?? {
            deliveryId: "",
            text: "",
            createdAt: failIso,
            reason: errMsg,
          };
          assignment.updatedAt = failIso;
          inboundDeliveries[msgKey] = {
            ...item,
            status: "uncertain",
            updatedAt: failIso,
          };
          await this.saveConfig();
          await this.syncLocalAssignmentsToHost();
          return false;
        }
        // Fall back to triggering message text only on transient thread read failure
      }
    }

    // Re-check current assignment state AFTER the async thread read (e.g. concurrent `channel_left` / `not_in_channel`)
    const liveAssignment = cfg.privateAssignments?.[assignmentId];
    if (!liveAssignment || liveAssignment.status === "delivery_unavailable") {
      return false;
    }

    // Pre-reaction gate ALREADY passed, membership confirmed, and inbox is ALREADY durable on disk!
    // Now add 👀 reaction (best-effort; never blocks agent wake).
    const reactionToken = isDm ? agentBotToken : tokens.botToken ?? agentBotToken;
    if (reactionToken) {
      await this.api.addReaction(reactionToken, item.slackChannelId, item.ts, "eyes").catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(`Slack 👀 reaction skipped for ${msgKey}: ${redactSecretsInText(msg)}`);
      });
    }

    const turnId = `turn_${randomBytes(6).toString("hex")}`;
    const threadKey = isDm ? `slack-dm:${assignmentId}` : `slack-private:${assignmentId}`;
    const sourceMessageId = `${isDm ? "slack-dm" : "slack-private"}:${item.slackChannelId}:${item.ts}`;
    const scopeLabel = isDm
      ? `Private 1:1 Slack DM with @${assignment.agentName} (channel ${assignment.slackChannelId}, thread ${assignment.rootThreadTs})`
      : `Unlinked Private Slack Thread (channel ${assignment.slackChannelLabel ?? assignment.slackChannelId}, thread ${assignment.rootThreadTs})`;

    const contextBlock =
      threadLines.length > 0
        ? `Thread context (strictly this thread only):\n${threadLines.join("\n")}\n\n`
        : "";

    const promptText = [
      `[Private Slack Assignment: ${assignmentId}]`,
      `Scope: ${scopeLabel}`,
      `Turn: ${turnId}`,
      "",
      contextBlock + `Latest message (${item.userId ?? "operator"} · ${item.ts}):\n${item.text ?? ""}`,
      "",
      "STRICT PRIVACY STAY-PUT RULES:",
      "- NEVER post, quote, summarize, or reference any content from this private Slack assignment on Vercel Board, team channels, or other conversations.",
      `- Reply EXCLUSIVELY to this private assignment via \`hq2 assignment reply ${assignmentId} "<your response>"\` (or MCP tool \`assignment_reply\` with \`assignmentId: "${assignmentId}"\`).`,
    ].join("\n");

    // Write-ahead persist `submitting` before waking the target session
    item.status = "submitting";
    item.updatedAt = new Date(this.now()).toISOString();
    await this.saveConfig();

    // Final re-check right before waking in case membership dropped during saveConfig()
    if (cfg.privateAssignments?.[assignmentId]?.status === "delivery_unavailable") {
      return false;
    }

    try {
      if (!this.ctx.wakeSession) {
        throw new Error("Host context does not provide wakeSession().");
      }
      await this.ctx.wakeSession(assignment.targetSessionId, promptText, {
        threadId: threadKey,
        channel: isDm ? "slack-dm" : "slack-private",
        assignmentId,
        sourceMessageId,
        isHuman: true,
      });

      const doneIso = new Date(this.now()).toISOString();
      assignment.lastTurnId = turnId;
      assignment.lastSlackTs = maxSlackTs(assignment.lastSlackTs, item.ts);
      assignment.updatedAt = doneIso;

      inboundDeliveries[msgKey] = {
        ...item,
        status: "delivered",
        updatedAt: doneIso,
      };
      this.markProcessedSlackEvent(msgKey, item.eventId);
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return true;
    } catch (err) {
      const failIso = new Date(this.now()).toISOString();
      inboundDeliveries[msgKey] = {
        ...item,
        status: "uncertain",
        updatedAt: failIso,
      };
      await this.saveConfig();
      if (rethrowOnError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.ctx.log(
        `Private Slack assignment wake for ${assignmentId} failed: ${redactSecretsInText(msg)}`,
      );
      return false;
    }
  }

  /**
   * Handles mid-task channel/identity removal (`channel_left`, `group_left`, `member_left_channel`).
   * Transitions affected private assignments to `"delivery_unavailable"` locally with ZERO destination spill.
   */
  async handleChannelOrIdentityRemoved(params: {
    channelId: string;
    removedUserId?: string;
    removedHub?: boolean;
    reason?: string;
  }): Promise<string[]> {
    const channelId = params.channelId.trim();
    if (!channelId) return [];
    const { agentIdentities, privateAssignments } = this.ensureMaps();
    const nowIso = new Date(this.now()).toISOString();
    const affected: string[] = [];

    // Also update joinedChannelIds if a registered agent identity left the channel
    const removedAgentKeys = new Set<string>();
    if (params.removedUserId) {
      for (const identity of Object.values(agentIdentities)) {
        if (identity.botUserId && identity.botUserId === params.removedUserId) {
          removedAgentKeys.add(identity.agentKey);
          if (identity.joinedChannelIds?.includes(channelId)) {
            identity.joinedChannelIds = identity.joinedChannelIds.filter((c) => c !== channelId);
            identity.updatedAt = nowIso;
          }
        }
      }
    }

    for (const assignment of Object.values(privateAssignments)) {
      if (assignment.kind !== "channel" || assignment.slackChannelId !== channelId) continue;
      const matchesAgent = Boolean(assignment.agentKey && removedAgentKeys.has(assignment.agentKey));
      if (!params.removedHub && !matchesAgent) continue;
      assignment.status = "delivery_unavailable";
      assignment.updatedAt = nowIso;
      if (assignment.lastDeliveryReceipt) {
        assignment.lastDeliveryReceipt = {
          ...assignment.lastDeliveryReceipt,
          lastError: params.reason ?? "Channel or identity removed",
          updatedAt: nowIso,
        };
      } else {
        assignment.lastUndeliveredVerdict = assignment.lastUndeliveredVerdict ?? {
          deliveryId: "",
          text: "",
          createdAt: nowIso,
          reason: params.reason ?? "Channel or identity removed",
        };
      }
      affected.push(assignment.assignmentId);
    }

    if (affected.length > 0 || removedAgentKeys.size > 0) {
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
    }
    return affected;
  }

  /**
   * Delivers an agent's final verdict strictly to its assigned private Slack thread/DM:
   * - Verifies strict `(sessionId, assignmentId)` ownership when `sessionId` is supplied.
   * - Persists write-ahead `pendingOutboundVerdicts[deliveryId]` BEFORE `chat.postMessage`.
   * - Tags `chat.postMessage` with `metadata: { event_type: "hq2_verdict", event_payload: { assignmentId, deliveryId } }`.
   * - On lost Slack ACK / network error: reconciles via `conversations.replies` BEFORE retrying!
   *   - Found in thread -> settles `delivered` with ZERO duplicate Slack posts!
   *   - Cannot confirm -> settles `uncertain_delivery` with ZERO duplicates and ZERO destination spill!
   *   - Conclusively absent -> performs one bounded retry!
   * - On channel/identity removal (`not_in_channel`, `channel_not_found`, `account_inactive`, `invalid_auth`, `missing_scope`, or prior `channel_left` event):
   *   - Settles `delivery_unavailable` locally, keeping verdict accessible locally with ZERO spill to Board, other channels, or DM!
   */
  async deliverPrivateAssignmentVerdict(params: {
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
  }> {
    const assignmentId = params.assignmentId.trim();
    const text = params.text.trim();
    if (!assignmentId) {
      throw new Error("deliverPrivateAssignmentVerdict requires a non-empty assignmentId.");
    }
    if (!text) {
      throw new Error("deliverPrivateAssignmentVerdict requires non-empty verdict text.");
    }

    const prevTail = this.inFlightPrivateVerdicts.get(assignmentId) ?? Promise.resolve();
    let result!: {
      status: "delivered" | "uncertain_delivery" | "delivery_unavailable";
      deliveryId: string;
      assignmentId: string;
      slackTs?: string;
      reconciled?: boolean;
      error?: string;
    };

    const run = prevTail
      .catch(() => {})
      .then(async () => {
        result = await this.executeDeliverPrivateAssignmentVerdict({
          assignmentId,
          sessionId: params.sessionId?.trim(),
          text,
          deliveryId: params.deliveryId?.trim(),
        });
      });

    this.inFlightPrivateVerdicts.set(assignmentId, run);
    try {
      await run;
      return result;
    } finally {
      if (this.inFlightPrivateVerdicts.get(assignmentId) === run) {
        this.inFlightPrivateVerdicts.delete(assignmentId);
      }
    }
  }

  private async executeDeliverPrivateAssignmentVerdict(params: {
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
  }> {
    const cfg = this.getConfig();
    const { agentIdentities, privateAssignments, pendingOutboundVerdicts } = this.ensureMaps();
    const assignment = privateAssignments[params.assignmentId];
    if (!assignment) {
      throw new Error(`Private Slack assignment "${params.assignmentId}" not found.`);
    }
    if (params.sessionId && assignment.targetSessionId !== params.sessionId) {
      throw new Error(
        `Refused: session "${params.sessionId}" does not own private assignment "${params.assignmentId}".`,
      );
    }

    const deliveryId = params.deliveryId || `verdict_${randomBytes(6).toString("hex")}`;
    const textHash = hashVerdictText(params.text);
    const nowIso = new Date(this.now()).toISOString();

    // If this deliveryId was already recorded, strictly verify (assignmentId, textHash) match!
    const existingPending = pendingOutboundVerdicts[deliveryId];
    if (existingPending) {
      if (
        existingPending.assignmentId !== assignment.assignmentId ||
        existingPending.textHash !== textHash
      ) {
        throw new Error(
          `Delivery ID "${deliveryId}" conflicts with an existing verdict (assignment or content mismatch).`,
        );
      }
      if (existingPending.status === "delivered") {
        return {
          status: "delivered",
          deliveryId,
          assignmentId: assignment.assignmentId,
          slackTs: existingPending.slackTs,
          reconciled: true,
        };
      }
      if (existingPending.status === "submitting" || existingPending.status === "uncertain_delivery") {
        return await this.reconcilePendingVerdict(deliveryId, { allowRetryIfAbsent: true });
      }
    }

    // If channel/identity was already removed mid-task, fail closed locally with ZERO spill!
    if (assignment.status === "delivery_unavailable") {
      const reason =
        assignment.lastDeliveryReceipt?.lastError ??
        assignment.lastUndeliveredVerdict?.reason ??
        "Channel or identity was removed before delivery";
      assignment.lastUndeliveredVerdict = {
        deliveryId,
        text: params.text,
        createdAt: nowIso,
        reason,
      };
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivery_unavailable",
        textHash,
        lastError: reason,
        updatedAt: nowIso,
      };
      pendingOutboundVerdicts[deliveryId] = {
        deliveryId,
        assignmentId: assignment.assignmentId,
        workspaceTeamId: assignment.workspaceTeamId,
        slackChannelId: assignment.slackChannelId,
        rootThreadTs: assignment.rootThreadTs,
        agentKey: assignment.agentKey,
        text: params.text,
        textHash,
        status: "delivery_unavailable",
        lastError: reason,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      cfg.pendingOutboundVerdicts = trimBoundedRecord(
        pendingOutboundVerdicts,
        MAX_PENDING_OUTBOUND_VERDICTS,
      );
      assignment.updatedAt = nowIso;
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivery_unavailable",
        deliveryId,
        assignmentId: assignment.assignmentId,
        error: reason,
      };
    }

    const tokens = await this.secretStore.load();
    const identity = assignment.agentKey ? agentIdentities[assignment.agentKey] : undefined;
    const agentBotToken =
      identity && identity.status !== "deleting"
        ? tokens.agentTokens?.[identity.agentKey]?.botToken
        : undefined;
    // Strictly same destination: DM uses agent token ONLY; channel uses agent token or Hub fallback (NEVER changes channel/thread!)
    const senderToken = assignment.kind === "dm" ? agentBotToken : agentBotToken ?? tokens.botToken;
    if (!senderToken) {
      const reason =
        assignment.kind === "dm"
          ? `Agent DM bot token unavailable for @${assignment.agentName}`
          : "No Slack bot token available for private assignment delivery";
      assignment.status = "delivery_unavailable";
      assignment.lastUndeliveredVerdict = {
        deliveryId,
        text: params.text,
        createdAt: nowIso,
        reason,
      };
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivery_unavailable",
        textHash,
        lastError: reason,
        updatedAt: nowIso,
      };
      pendingOutboundVerdicts[deliveryId] = {
        deliveryId,
        assignmentId: assignment.assignmentId,
        workspaceTeamId: assignment.workspaceTeamId,
        slackChannelId: assignment.slackChannelId,
        rootThreadTs: assignment.rootThreadTs,
        agentKey: assignment.agentKey,
        botUserId: identity?.botUserId ?? cfg.hubBotUserId,
        botId: identity?.botId ?? cfg.hubBotId,
        text: params.text,
        textHash,
        status: "delivery_unavailable",
        lastError: reason,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      cfg.pendingOutboundVerdicts = trimBoundedRecord(
        pendingOutboundVerdicts,
        MAX_PENDING_OUTBOUND_VERDICTS,
      );
      assignment.updatedAt = nowIso;
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivery_unavailable",
        deliveryId,
        assignmentId: assignment.assignmentId,
        error: reason,
      };
    }

    const useCustomizeFallback = assignment.kind === "channel" && !agentBotToken;
    const expectedBotUserId = agentBotToken ? identity?.botUserId : cfg.hubBotUserId;
    const expectedBotId = agentBotToken ? identity?.botId : cfg.hubBotId;

    // Write-ahead persist `status: "submitting"` BEFORE calling `chat.postMessage`!
    pendingOutboundVerdicts[deliveryId] = {
      deliveryId,
      assignmentId: assignment.assignmentId,
      workspaceTeamId: assignment.workspaceTeamId,
      slackChannelId: assignment.slackChannelId,
      rootThreadTs: assignment.rootThreadTs,
      agentKey: assignment.agentKey,
      botUserId: expectedBotUserId,
      botId: expectedBotId,
      text: params.text,
      textHash,
      status: "submitting",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    cfg.pendingOutboundVerdicts = trimBoundedRecord(
      pendingOutboundVerdicts,
      MAX_PENDING_OUTBOUND_VERDICTS,
    );
    assignment.lastDeliveryReceipt = {
      deliveryId,
      status: "submitting",
      textHash,
      updatedAt: nowIso,
    };
    assignment.updatedAt = nowIso;
    await this.saveConfig();

    try {
      const posted = await this.api.postMessage(senderToken, {
        channel: assignment.slackChannelId,
        threadTs: assignment.rootThreadTs,
        text: params.text,
        ...(useCustomizeFallback
          ? {
              username: assignment.agentName,
              iconEmoji: deterministicAgentIconEmoji(assignment.agentName),
            }
          : {}),
        metadata: {
          event_type: "hq2_verdict",
          event_payload: {
            assignmentId: assignment.assignmentId,
            deliveryId,
          },
        },
      });

      const doneIso = new Date(this.now()).toISOString();
      pendingOutboundVerdicts[deliveryId] = {
        ...pendingOutboundVerdicts[deliveryId]!,
        status: "delivered",
        slackTs: posted.ts,
        lastError: undefined,
        updatedAt: doneIso,
      };
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivered",
        slackTs: posted.ts,
        textHash,
        updatedAt: doneIso,
      };
      assignment.lastUndeliveredVerdict = undefined;
      assignment.lastSlackTs = maxSlackTs(assignment.lastSlackTs, posted.ts);
      if (assignment.status === "uncertain_delivery") {
        assignment.status = "active";
      }
      assignment.updatedAt = doneIso;
      this.markProcessedSlackEvent(`${assignment.slackChannelId}:${posted.ts}`);
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivered",
        deliveryId,
        assignmentId: assignment.assignmentId,
        slackTs: posted.ts,
        reconciled: false,
      };
    } catch (err) {
      if (err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)) {
        const failIso = new Date(this.now()).toISOString();
        const errMsg = redactSecretsInText(err.message);
        pendingOutboundVerdicts[deliveryId] = {
          ...pendingOutboundVerdicts[deliveryId]!,
          status: "delivery_unavailable",
          lastError: errMsg,
          updatedAt: failIso,
        };
        assignment.status = "delivery_unavailable";
        assignment.lastDeliveryReceipt = {
          deliveryId,
          status: "delivery_unavailable",
          textHash,
          lastError: errMsg,
          updatedAt: failIso,
        };
        assignment.lastUndeliveredVerdict = {
          deliveryId,
          text: params.text,
          createdAt: failIso,
          reason: errMsg,
        };
        assignment.updatedAt = failIso;
        await this.saveConfig();
        await this.syncLocalAssignmentsToHost();
        return {
          status: "delivery_unavailable",
          deliveryId,
          assignmentId: assignment.assignmentId,
          error: errMsg,
        };
      }

      // Network/timeout/lost-ACK failure: NEVER blindly duplicate-post!
      // Reconcile via `conversations.replies` first!
      const rawErr = err instanceof Error ? redactSecretsInText(err.message) : String(err);
      pendingOutboundVerdicts[deliveryId] = {
        ...pendingOutboundVerdicts[deliveryId]!,
        lastError: rawErr,
        updatedAt: new Date(this.now()).toISOString(),
      };
      await this.saveConfig();
      return await this.reconcilePendingVerdict(deliveryId, { allowRetryIfAbsent: true });
    }
  }

  /**
   * Reconciles a `"submitting"` or `"uncertain_delivery"` outbound verdict via `conversations.replies`:
   * - If matching verdict is found in thread -> settles `"delivered"` with ZERO duplicate posts.
   * - If `conversations.replies` fails with definite removal error -> settles `"delivery_unavailable"`.
   * - If `conversations.replies` fails transiently or truncates -> settles `"uncertain_delivery"`.
   * - Only if `conversations.replies` succeeds completely (`!hasMore`) AND confirms verdict is absent
   *   AND `allowRetryIfAbsent` is true -> retries `chat.postMessage` once!
   */
  async reconcilePendingVerdict(
    deliveryId: string,
    options?: { allowRetryIfAbsent?: boolean; forceRetry?: boolean },
  ): Promise<{
    status: "delivered" | "uncertain_delivery" | "delivery_unavailable";
    deliveryId: string;
    assignmentId: string;
    slackTs?: string;
    reconciled?: boolean;
    error?: string;
  }> {
    const cfg = this.getConfig();
    const { agentIdentities, privateAssignments, pendingOutboundVerdicts } = this.ensureMaps();
    const pending = pendingOutboundVerdicts[deliveryId];
    if (!pending) {
      throw new Error(`Pending outbound verdict "${deliveryId}" not found.`);
    }
    const assignment = privateAssignments[pending.assignmentId];
    if (!assignment) {
      throw new Error(`Private Slack assignment "${pending.assignmentId}" not found.`);
    }
    if (pending.status === "delivered") {
      return {
        status: "delivered",
        deliveryId,
        assignmentId: assignment.assignmentId,
        slackTs: pending.slackTs,
        reconciled: true,
      };
    }

    const tokens = await this.secretStore.load();
    const identity = assignment.agentKey ? agentIdentities[assignment.agentKey] : undefined;
    const agentBotToken =
      identity && identity.status !== "deleting"
        ? tokens.agentTokens?.[identity.agentKey]?.botToken
        : undefined;
    // Channel reconciliation prefers Hub token (which holds groups:history/channels:history),
    // falling back to agent token; DM reconciliation uses agent token (im:history).
    const readToken =
      assignment.kind === "dm" ? agentBotToken : tokens.botToken ?? agentBotToken;

    const markUncertain = async (reason: string) => {
      const failIso = new Date(this.now()).toISOString();
      pending.status = "uncertain_delivery";
      pending.lastError = reason;
      pending.updatedAt = failIso;
      assignment.status = "uncertain_delivery";
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "uncertain_delivery",
        textHash: pending.textHash,
        lastError: reason,
        updatedAt: failIso,
      };
      assignment.lastUndeliveredVerdict = {
        deliveryId,
        text: pending.text,
        createdAt: pending.createdAt,
        reason,
      };
      assignment.updatedAt = failIso;
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "uncertain_delivery" as const,
        deliveryId,
        assignmentId: assignment.assignmentId,
        error: reason,
      };
    };

    const markUnavailable = async (reason: string) => {
      const failIso = new Date(this.now()).toISOString();
      pending.status = "delivery_unavailable";
      pending.lastError = reason;
      pending.updatedAt = failIso;
      assignment.status = "delivery_unavailable";
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivery_unavailable",
        textHash: pending.textHash,
        lastError: reason,
        updatedAt: failIso,
      };
      assignment.lastUndeliveredVerdict = {
        deliveryId,
        text: pending.text,
        createdAt: pending.createdAt,
        reason,
      };
      assignment.updatedAt = failIso;
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivery_unavailable" as const,
        deliveryId,
        assignmentId: assignment.assignmentId,
        error: reason,
      };
    };

    if (!readToken) {
      return await markUncertain("Cannot reconcile verdict: Slack read token unavailable");
    }

    const allReplies: SlackHistoryMessage[] = [];
    let cursor: string | undefined;
    let exhausted = false;
    try {
      for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
        const res = await this.api.getThreadReplies(
          readToken,
          assignment.slackChannelId,
          assignment.rootThreadTs,
          { cursor, includeAllMetadata: true },
        );
        allReplies.push(...res.messages);
        if (!res.nextCursor && !res.hasMore) {
          exhausted = true;
          break;
        }
        if (!res.nextCursor) {
          break;
        }
        cursor = res.nextCursor;
      }
    } catch (err) {
      if (err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)) {
        return await markUnavailable(redactSecretsInText(err.message));
      }
      const msg = err instanceof Error ? redactSecretsInText(err.message) : String(err);
      return await markUncertain(`Reconciliation failed: ${msg}`);
    }

    const normalizedExpected = normalizeVerdictText(pending.text);
    // Collect Slack timestamps already owned by ANY OTHER deliveryId so a newer delivery
    // can NEVER falsely settle using an earlier delivery's message!
    const claimedByOtherTs = new Set<string>();
    let latestPriorDeliveredTs: string | undefined;
    for (const other of Object.values(pendingOutboundVerdicts)) {
      if (!other || other.deliveryId === deliveryId) continue;
      if (other.slackTs?.trim()) {
        claimedByOtherTs.add(other.slackTs.trim());
        if (other.assignmentId === assignment.assignmentId && other.status === "delivered") {
          latestPriorDeliveredTs = maxSlackTs(latestPriorDeliveredTs, other.slackTs.trim());
        }
      }
    }
    if (
      assignment.lastDeliveryReceipt?.deliveryId &&
      assignment.lastDeliveryReceipt.deliveryId !== deliveryId &&
      assignment.lastDeliveryReceipt.slackTs?.trim()
    ) {
      const priorReceiptTs = assignment.lastDeliveryReceipt.slackTs.trim();
      claimedByOtherTs.add(priorReceiptTs);
      latestPriorDeliveredTs = maxSlackTs(latestPriorDeliveredTs, priorReceiptTs);
    }

    const isExpectedBotAuthor = (msg: SlackHistoryMessage): boolean => {
      const msgBotId = msg.bot_id?.trim();
      const msgUser = msg.user?.trim();
      if (pending.botId && msgBotId && msgBotId === pending.botId) return true;
      if (pending.botUserId && msgUser && msgUser === pending.botUserId) return true;
      if (!pending.botId && !pending.botUserId && Boolean(msgBotId)) return true;
      return false;
    };

    // 1. Exact metadata match on BOTH (assignmentId, deliveryId)
    const exactMetadataMatch = allReplies.find((msg) => {
      if (msg.metadata?.event_type !== "hq2_verdict") return false;
      const metaPayload = msg.metadata?.event_payload;
      if (!metaPayload || metaPayload.deliveryId !== deliveryId) return false;
      if (
        typeof metaPayload.assignmentId === "string" &&
        metaPayload.assignmentId.trim() &&
        metaPayload.assignmentId.trim() !== assignment.assignmentId
      ) {
        return false;
      }
      return Boolean(msg.ts && !claimedByOtherTs.has(msg.ts.trim()));
    });

    // 2. Unambiguous untagged bot message fallback ONLY when:
    //    - message has NO `hq2_verdict` metadata (a message tagged with a DIFFERENT deliveryId NEVER falls back!)
    //    - ts is NOT claimed by any other deliveryId
    //    - ts is strictly newer than all prior delivered verdicts for this assignment
    //    - exact normalized text + expected bot author match
    const untaggedFallbackMatches = exactMetadataMatch
      ? []
      : allReplies.filter((msg) => {
          if (msg.metadata?.event_type === "hq2_verdict") return false;
          if (!msg.ts?.trim() || claimedByOtherTs.has(msg.ts.trim())) return false;
          if (latestPriorDeliveredTs && compareSlackTs(msg.ts.trim(), latestPriorDeliveredTs) <= 0) {
            return false;
          }
          if (!msg.text || normalizeVerdictText(msg.text) !== normalizedExpected) return false;
          return isExpectedBotAuthor(msg);
        });

    const matched =
      exactMetadataMatch ??
      (untaggedFallbackMatches.length === 1 ? untaggedFallbackMatches[0] : undefined);

    if (matched?.ts) {
      const doneIso = new Date(this.now()).toISOString();
      pending.status = "delivered";
      pending.slackTs = matched.ts;
      pending.lastError = undefined;
      pending.updatedAt = doneIso;
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivered",
        slackTs: matched.ts,
        textHash: pending.textHash,
        updatedAt: doneIso,
      };
      assignment.lastUndeliveredVerdict = undefined;
      assignment.lastSlackTs = maxSlackTs(assignment.lastSlackTs, matched.ts);
      if (assignment.status === "uncertain_delivery") {
        assignment.status = "active";
      }
      assignment.updatedAt = doneIso;
      this.markProcessedSlackEvent(`${assignment.slackChannelId}:${matched.ts}`);
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivered",
        deliveryId,
        assignmentId: assignment.assignmentId,
        slackTs: matched.ts,
        reconciled: true,
      };
    }

    if (!exhausted) {
      return await markUncertain(
        "Reconciliation incomplete (thread replies exceeded page limit); delivery status uncertain",
      );
    }

    // If the thread already contains a prior/conflicting bot message with identical text (e.g. a
    // second "Reviewed" round after an earlier "first-review" reply) or multiple ambiguous untagged
    // matches, keep the receipt visibly `uncertain_delivery` unless explicitly operator-retried!
    const hasAmbiguousBotMatch =
      untaggedFallbackMatches.length > 1 ||
      allReplies.some(
        (msg) =>
          Boolean(msg.text) &&
          normalizeVerdictText(msg.text!) === normalizedExpected &&
          isExpectedBotAuthor(msg),
      );
    if (hasAmbiguousBotMatch && !options?.forceRetry) {
      return await markUncertain(
        "Ambiguous prior reply with identical text exists in thread; delivery status uncertain (verify in Slack before retrying)",
      );
    }

    if (!options?.allowRetryIfAbsent) {
      return await markUncertain("Verdict not confirmed in thread; awaiting operator retry");
    }

    // Conclusively absent from thread -> perform ONE bounded retry with exact same deliveryId!
    const senderToken = assignment.kind === "dm" ? agentBotToken : agentBotToken ?? tokens.botToken;
    if (!senderToken) {
      return await markUnavailable("Slack bot token unavailable for retry");
    }
    const useCustomizeFallback = assignment.kind === "channel" && !agentBotToken;
    try {
      const posted = await this.api.postMessage(senderToken, {
        channel: assignment.slackChannelId,
        threadTs: assignment.rootThreadTs,
        text: pending.text,
        ...(useCustomizeFallback
          ? {
              username: assignment.agentName,
              iconEmoji: deterministicAgentIconEmoji(assignment.agentName),
            }
          : {}),
        metadata: {
          event_type: "hq2_verdict",
          event_payload: {
            assignmentId: assignment.assignmentId,
            deliveryId,
          },
        },
      });
      const doneIso = new Date(this.now()).toISOString();
      pending.status = "delivered";
      pending.slackTs = posted.ts;
      pending.lastError = undefined;
      pending.updatedAt = doneIso;
      assignment.lastDeliveryReceipt = {
        deliveryId,
        status: "delivered",
        slackTs: posted.ts,
        textHash: pending.textHash,
        updatedAt: doneIso,
      };
      assignment.lastUndeliveredVerdict = undefined;
      assignment.lastSlackTs = maxSlackTs(assignment.lastSlackTs, posted.ts);
      if (assignment.status === "uncertain_delivery") {
        assignment.status = "active";
      }
      assignment.updatedAt = doneIso;
      this.markProcessedSlackEvent(`${assignment.slackChannelId}:${posted.ts}`);
      await this.saveConfig();
      await this.syncLocalAssignmentsToHost();
      return {
        status: "delivered",
        deliveryId,
        assignmentId: assignment.assignmentId,
        slackTs: posted.ts,
        reconciled: true,
      };
    } catch (retryErr) {
      if (
        retryErr instanceof SlackApiError &&
        DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(retryErr.slackError)
      ) {
        return await markUnavailable(redactSecretsInText(retryErr.message));
      }
      const msg = retryErr instanceof Error ? redactSecretsInText(retryErr.message) : String(retryErr);
      return await markUncertain(`Retry failed after reconciliation: ${msg}`);
    }
  }

  async reconcileUncertainVerdicts(): Promise<void> {
    const cfg = this.getConfig();
    const pendingList = Object.values(cfg.pendingOutboundVerdicts ?? {}).filter(
      (v) => v.status === "submitting" || v.status === "uncertain_delivery",
    );
    for (const v of pendingList) {
      await this.reconcilePendingVerdict(v.deliveryId, { allowRetryIfAbsent: false }).catch(
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.ctx.log(
            `Failed to reconcile pending verdict ${v.deliveryId}: ${redactSecretsInText(msg)}`,
          );
        },
      );
    }
  }

  /**
   * Resolves a registered agent Identity App by agentKey, sessionId, agentName, or boardProfile.
   */
  resolveAgentIdentity(agentRef: string): SlackAgentIdentity | undefined {
    const clean = agentRef.trim().replace(/^@/, "");
    if (!clean) return undefined;
    const { agentIdentities } = this.ensureMaps();
    if (agentIdentities[clean]) return agentIdentities[clean];
    const lower = clean.toLowerCase();
    return Object.values(agentIdentities).find(
      (id) =>
        id.status !== "deleting" &&
        (id.agentKey.toLowerCase() === lower ||
          id.sessionId?.toLowerCase() === lower ||
          id.agentName.trim().toLowerCase() === lower ||
          id.boardProfile?.trim().toLowerCase() === lower),
    );
  }

  /**
   * Probes whether an agent's bot token actually holds live DM scopes (`im:read`, `im:history`, `im:write`).
   */
  async verifyAgentDmGrants(
    agentRef: string,
    overrideBotToken?: string,
  ): Promise<{ verified: boolean; dmChannelId?: string; error?: string }> {
    const identity = this.resolveAgentIdentity(agentRef);
    if (!identity) {
      return { verified: false, error: `No Slack Identity App found for "${agentRef}".` };
    }
    const tokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
    const botToken = overrideBotToken?.trim() || tokens.agentTokens?.[identity.agentKey]?.botToken;
    if (!botToken) {
      return { verified: false, error: `No bot token stored for @${identity.agentName}.` };
    }
    const cfg = this.getConfig();
    try {
      if (cfg.slackUserId) {
        const dmCh = await this.api.openDmChannel(botToken, cfg.slackUserId);
        await this.api.getChannelHistory(botToken, dmCh, { limit: 1 });
        return { verified: true, dmChannelId: dmCh };
      }
      await this.api.listChannels(botToken, { types: "im", limit: 1 });
      return { verified: true };
    } catch (err) {
      const msg = err instanceof Error ? redactSecretsInText(err.message) : String(err);
      return { verified: false, error: msg };
    }
  }

  /**
   * Enables optional per-agent 1:1 DM inbox by REUSING the agent's already-installed Identity App:
   * - Updates its manifest via `apps.manifest.update` (auto-rotating config token & persisting refresh token first!)
   *   to add `im:read`, `im:history`, `im:write`, `message.im`, and `socket_mode_enabled: true`
   *   while keeping `interactivity.is_enabled: false` (phone approvals stay strictly on Hub DM!).
   * - Verifies live DM grants unless already confirmed by OAuth reinstall (`verifiedDmScopes: true`).
   * - Saves the agent's Socket Mode `appToken` (`xapp-...`) and optional refreshed `botToken` (`xoxb-...`)
   *   into `secretStore` under `agentTokens[agentKey]`.
   */
  async enableAgentDm(params: {
    agentRef: string;
    appToken: string;
    botToken?: string;
    redirectUrls?: string[];
    skipManifestUpdate?: boolean;
    verifiedDmScopes?: boolean;
  }): Promise<SlackAgentIdentity> {
    const identity = this.resolveAgentIdentity(params.agentRef);
    if (!identity) {
      throw new Error(
        `No installed Slack Identity App found for "${params.agentRef}". Link the team and authorize the agent identity first with \`hq2 slack setup\` or \`hq2 slack personas sync\`.`,
      );
    }
    if (!identity.appId) {
      throw new Error(
        `Agent "${identity.agentName}" does not have a registered Slack Identity App ID yet. Run \`hq2 slack personas sync\` first.`,
      );
    }

    if (!params.skipManifestUpdate) {
      const configToken = await this.getValidConfigAccessToken();
      if (!configToken) {
        throw new Error(
          "Slack App Configuration token is required to update the agent's Identity App manifest for DM scopes.",
        );
      }
      const dmManifest = buildIdentityAppManifest({
        agentName: identity.agentName,
        teamName: identity.teamName,
        redirectUrls: params.redirectUrls,
        enableDmSocketMode: true,
      });
      await this.api.updateAppManifest(configToken, identity.appId, dmManifest);
    }

    if (!params.verifiedDmScopes) {
      const grantCheck = await this.verifyAgentDmGrants(identity.agentKey, params.botToken);
      if (!grantCheck.verified) {
        throw new Error(
          `DM scopes not verified for @${identity.agentName} (reinstall required at https://api.slack.com/apps/${identity.appId}/oauth): ${grantCheck.error ?? "missing_scope"}`,
        );
      }
    }

    await this.secretStore.save({
      agentTokens: {
        [identity.agentKey]: {
          appToken: params.appToken,
          ...(params.botToken ? { botToken: params.botToken } : {}),
        },
      },
    });

    const nowIso = new Date(this.now()).toISOString();
    identity.dmEnabled = true;
    identity.dmEnabledAt = nowIso;
    identity.updatedAt = nowIso;
    await this.saveConfig();
    return identity;
  }

  /**
   * Disables an agent's optional 1:1 DM inbox while preserving its channel Identity App (`botToken`).
   */
  async disableAgentDm(
    agentRef: string,
    options?: { updateManifest?: boolean },
  ): Promise<SlackAgentIdentity> {
    const identity = this.resolveAgentIdentity(agentRef);
    if (!identity) {
      throw new Error(`No Slack Identity App found for "${agentRef}".`);
    }

    if (options?.updateManifest !== false && identity.appId) {
      try {
        const configToken = await this.getValidConfigAccessToken();
        if (configToken) {
          const channelOnlyManifest = buildIdentityAppManifest({
            agentName: identity.agentName,
            teamName: identity.teamName,
            enableDmSocketMode: false,
          });
          await this.api.updateAppManifest(configToken, identity.appId, channelOnlyManifest);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.ctx.log(
          `Best-effort manifest downgrade for @${identity.agentName} DM disable skipped: ${redactSecretsInText(msg)}`,
        );
      }
    }

    // Clear ONLY appToken while preserving botToken & clientSecret!
    const tokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
    const existingEntry = tokens.agentTokens?.[identity.agentKey];
    if (existingEntry?.appToken) {
      if (existingEntry.botToken || existingEntry.clientSecret) {
        await this.secretStore.save({
          agentTokens: {
            [identity.agentKey]: {
              ...(existingEntry.botToken ? { botToken: existingEntry.botToken } : {}),
              ...(existingEntry.clientSecret ? { clientSecret: existingEntry.clientSecret } : {}),
              appToken: "",
            },
          },
        });
      } else {
        await clearAgentTokenFromStore(this.secretStore, identity.agentKey);
      }
    }

    const nowIso = new Date(this.now()).toISOString();
    identity.dmEnabled = false;
    identity.updatedAt = nowIso;
    await this.saveConfig();
    return identity;
  }
}
