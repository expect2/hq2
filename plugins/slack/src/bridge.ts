import { randomBytes } from "node:crypto";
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
  SlackBoardMessage,
  SlackBridgeTransport,
  SlackInboundDelivery,
  SlackOutboundDelivery,
  SlackPluginConfig,
  SlackPluginHostContext,
  SlackTeamLink,
  SlackThreadBinding,
  SlackTokens,
} from "./types.js";

export const MAX_THREAD_BINDINGS = 500;
export const MAX_PROCESSED_SLACK_EVENTS = 1_000;
export const MAX_INBOUND_DELIVERIES = 1_000;
export const MAX_OUTBOUND_DELIVERIES = 1_000;
export const PAIRING_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_CATCHUP_PAGES = 25;

export const BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE =
  "Bounded reconnect catch-up recovers all unseen channel messages and replies in tracked threads, but cannot discover a brand-new first mention inside a previously untracked older thread. Re-mention @agent in that thread if a reply was missed.";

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

/**
 * Compares two Slack timestamp strings (e.g. `"1700000000.000100"`).
 * Returns negative if a < b, 0 if equal, positive if a > b.
 */
export function compareSlackTs(a?: string, b?: string): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const [aSec = "0", aMicro = "0"] = a.split(".");
  const [bSec = "0", bMicro = "0"] = b.split(".");
  const aSecNum = Number(aSec);
  const bSecNum = Number(bSec);
  if (aSecNum !== bSecNum) return aSecNum - bSecNum;
  const aMicroPad = aMicro.padEnd(6, "0");
  const bMicroPad = bMicro.padEnd(6, "0");
  return aMicroPad.localeCompare(bMicroPad);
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
 * Translates Slack `<@U...>` user mentions into hq2 Board mentions (`@hq2/<profile>`)
 * using registered Identity Apps, strips `<@U_HUB>`, and leaves untagged messages untagged
 * so `hq2d` routes them to the active point person with automatic quota failover.
 */
export function translateSlackMentionsToBoard(params: {
  text: string;
  teamId: string;
  hubBotUserId?: string;
  agentIdentities: Record<string, SlackAgentIdentity>;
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

  const replaced = params.text.replace(/<@([UW][A-Z0-9_]+)(?:\|[^>]+)?>/g, (full, userId: string) => {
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

  return replaced.replace(/[ \t]{2,}/g, " ").trim();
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
}

export class SlackChannelBridge {
  private readonly ctx: SlackPluginHostContext;
  private readonly api: SlackApiClient;
  private readonly secretStore: SlackSecretStore;
  private readonly now: () => number;
  private readonly getConfig: () => SlackPluginConfig;
  private readonly saveConfig: () => Promise<void>;

  private readonly inFlightInboundEvents = new Map<string, Promise<boolean>>();
  private readonly inFlightSlackThreads = new Map<string, Promise<void>>();
  private readonly inFlightOutboundMessages = new Map<string, Promise<boolean>>();
  private readonly inFlightOutboundThreads = new Map<string, Promise<void>>();
  private catchUpPromise: Promise<void> | null = null;

  constructor(deps: SlackBridgeDeps) {
    this.ctx = deps.ctx;
    this.api = deps.api;
    this.secretStore = deps.secretStore;
    this.now = deps.now;
    this.getConfig = deps.getConfig;
    this.saveConfig = deps.saveConfig;
  }

  private ensureMaps(): {
    teamLinks: Record<string, SlackTeamLink>;
    agentIdentities: Record<string, SlackAgentIdentity>;
    threadBindings: Record<string, SlackThreadBinding>;
    processedSlackEvents: Record<string, string>;
    inboundDeliveries: Record<string, SlackInboundDelivery>;
    outboundDeliveries: Record<string, SlackOutboundDelivery>;
  } {
    const cfg = this.getConfig();
    if (!cfg.teamLinks) cfg.teamLinks = {};
    if (!cfg.agentIdentities) cfg.agentIdentities = {};
    if (!cfg.threadBindings) cfg.threadBindings = {};
    if (!cfg.processedSlackEvents) cfg.processedSlackEvents = {};
    if (!cfg.inboundDeliveries) cfg.inboundDeliveries = {};
    if (!cfg.outboundDeliveries) cfg.outboundDeliveries = {};
    return {
      teamLinks: cfg.teamLinks,
      agentIdentities: cfg.agentIdentities,
      threadBindings: cfg.threadBindings,
      processedSlackEvents: cfg.processedSlackEvents,
      inboundDeliveries: cfg.inboundDeliveries,
      outboundDeliveries: cfg.outboundDeliveries,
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

    // 2. Linked team channel message
    await this.handleIncomingChannelMessage({
      channelId,
      ts,
      threadTs: ev.thread_ts?.trim(),
      userId: user,
      teamId: payload.team_id?.trim(),
      text,
      eventId: payload.event_id,
    });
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

  /**
   * Processes a single Slack message from a linked team channel (live Socket Mode or catch-up).
   * - Serializes messages per Slack thread key `${channelId}:${threadTs ?? ts}` so a root and immediate
   *   reply never split into two Board threads.
   * - Awaits any already in-flight promise for the same `(channel, ts)` or `eventId` so overlapping
   *   Socket Mode redeliveries NEVER ACK early while the first Board write is still pending!
   * - Uses write-ahead `inboundDeliveries` ledger so lost Board responses transition to `"uncertain"`
   *   and never create duplicate Board roots on redelivery or restart.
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
    const cfg = this.getConfig();
    const link = this.findTeamLinkBySlackChannel(params.channelId);
    if (!link) return false;
    if (link.transport === "cloud_sync" || link.pausedAwaitingCloudDisable === true) {
      // Cloud sync owns this channel or local bridge is paused awaiting cloud-sync disable
      return false;
    }

    // Workspace & operator authorization (fail-closed)
    if (cfg.workspaceTeamId && params.teamId && params.teamId !== cfg.workspaceTeamId) {
      this.ctx.log("Ignored Slack channel message from mismatched workspace team_id.");
      return false;
    }
    if (cfg.slackUserId && params.userId !== cfg.slackUserId) {
      this.ctx.log(`Ignored Slack channel message from unpaired user ${params.userId}.`);
      return false;
    }
    if (!cfg.slackUserId) {
      this.ctx.log("Ignored Slack channel message while no operator is paired.");
      return false;
    }

    const msgKey = `${params.channelId}:${params.ts}`;
    const evtKey = params.eventId ? `event:${params.eventId}` : undefined;

    // 1. Overlapping redelivery while first Board write is pending -> AWAIT in-flight promise (NO early ACK!)
    const existingInFlight =
      this.inFlightInboundEvents.get(msgKey) ??
      (evtKey ? this.inFlightInboundEvents.get(evtKey) : undefined);
    if (existingInFlight) {
      return await existingInFlight;
    }

    // 2. Durable idempotency check
    if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
      return false;
    }
    const existingInbound = cfg.inboundDeliveries?.[msgKey];
    if (existingInbound) {
      if (existingInbound.status === "delivered") {
        return false;
      }
      // Reconcile against Board thread if we know the thread ID; otherwise NEVER blindly create a duplicate Board root!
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
      if (existingInbound.status === "submitting") {
        existingInbound.status = "uncertain";
        existingInbound.updatedAt = new Date(this.now()).toISOString();
        await this.saveConfig();
      }
      return false;
    }

    // 3. Synchronously enqueue onto per-Slack-thread serializer AND register in inFlightInboundEvents BEFORE any await!
    const rootThreadTs = params.threadTs || params.ts;
    const slackThreadKey = makeThreadBindingKey(params.channelId, rootThreadTs);
    const prevThreadTail = this.inFlightSlackThreads.get(slackThreadKey) ?? Promise.resolve();

    const runPromise = prevThreadTail
      .catch(() => {})
      .then(() => this.executeIncomingChannelMessage(params, link, msgKey, rootThreadTs));
    const tailVoid = runPromise.then(
      () => undefined,
      () => undefined,
    );

    this.inFlightInboundEvents.set(msgKey, runPromise);
    if (evtKey) this.inFlightInboundEvents.set(evtKey, runPromise);
    this.inFlightSlackThreads.set(slackThreadKey, tailVoid);

    try {
      return await runPromise;
    } finally {
      if (this.inFlightInboundEvents.get(msgKey) === runPromise) {
        this.inFlightInboundEvents.delete(msgKey);
      }
      if (evtKey && this.inFlightInboundEvents.get(evtKey) === runPromise) {
        this.inFlightInboundEvents.delete(evtKey);
      }
      if (this.inFlightSlackThreads.get(slackThreadKey) === tailVoid) {
        this.inFlightSlackThreads.delete(slackThreadKey);
      }
    }
  }

  private async executeIncomingChannelMessage(
    params: {
      channelId: string;
      ts: string;
      threadTs?: string;
      userId: string;
      teamId?: string;
      text: string;
      eventId?: string;
    },
    link: SlackTeamLink,
    msgKey: string,
    rootThreadTs: string,
  ): Promise<boolean> {
    const cfg = this.getConfig();
    if (this.hasProcessedSlackEvent(msgKey, params.eventId)) {
      return false;
    }
    const { agentIdentities, threadBindings, inboundDeliveries } = this.ensureMaps();
    if (inboundDeliveries[msgKey]) {
      return false;
    }

    const translatedText = translateSlackMentionsToBoard({
      text: params.text,
      teamId: link.teamId,
      hubBotUserId: cfg.hubBotUserId,
      agentIdentities,
    });
    if (!translatedText) {
      this.markProcessedSlackEvent(msgKey, params.eventId);
      await this.saveConfig();
      return false;
    }

    const bindingKey = makeThreadBindingKey(params.channelId, rootThreadTs);
    const existingBinding = threadBindings[bindingKey];
    const isThreadedReply = Boolean(params.threadTs && params.threadTs !== params.ts);

    // Hold threaded replies while their root's Board binding is still unresolved (submitting/uncertain)
    // so we NEVER create a second Board root for a follow-up reply!
    if (isThreadedReply && !existingBinding) {
      const rootKey = `${params.channelId}:${params.threadTs}`;
      const rootInbound = inboundDeliveries[rootKey];
      if (rootInbound && (rootInbound.status === "submitting" || rootInbound.status === "uncertain")) {
        throw new Error(
          `Holding Slack reply ${msgKey} while root message ${rootKey} is ${rootInbound.status}.`,
        );
      }
    }

    const labels = { slack_source: msgKey };
    const idempotencyKey = `slack:${msgKey}`;

    // Write-ahead persist `status: "submitting"` BEFORE calling Board post/reply!
    const submitIso = new Date(this.now()).toISOString();
    inboundDeliveries[msgKey] = {
      slackChannelId: params.channelId,
      ts: params.ts,
      ...(params.threadTs ? { threadTs: params.threadTs } : {}),
      ...(params.eventId ? { eventId: params.eventId } : {}),
      status: "submitting",
      ...(existingBinding ? { hq2ThreadId: existingBinding.hq2ThreadId } : {}),
      updatedAt: submitIso,
    };
    cfg.inboundDeliveries = trimBoundedRecord(inboundDeliveries, MAX_INBOUND_DELIVERIES);
    await this.saveConfig();

    try {
      let posted: SlackBoardMessage | null = null;
      let resolvedThreadId: string;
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
        if (compareSlackTs(params.ts, existingBinding.lastSeenReplyTs) > 0) {
          existingBinding.lastSeenReplyTs = params.ts;
        }
        existingBinding.updatedAt = new Date(this.now()).toISOString();
      } else {
        if (!this.ctx.boardPost) {
          throw new Error("Host context does not provide boardPost().");
        }
        try {
          posted = await this.ctx.boardPost({
            channel: link.boardChannel,
            text: translatedText,
            labels,
            idempotencyKey,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // Fallback to local team conversation when hosted Board is unconfigured
          if (
            !link.boardChannel.startsWith("team:") &&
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
          slackChannelId: params.channelId,
          rootThreadTs,
          hq2ThreadId: posted.id,
          teamId: link.teamId,
          boardChannel: posted.channel || link.boardChannel,
          lastSeenReplyTs: params.ts,
          updatedAt: nowIso,
        };
        cfg.threadBindings = trimBoundedRecord(threadBindings, MAX_THREAD_BINDINGS);
      }

      // Advance channel history watermark only for top-level messages (or if unset)
      if (!params.threadTs || params.threadTs === params.ts) {
        if (compareSlackTs(params.ts, link.lastHistoryTs) > 0) {
          link.lastHistoryTs = params.ts;
        }
      }

      const doneIso = new Date(this.now()).toISOString();
      const currentInbound = cfg.inboundDeliveries ?? (cfg.inboundDeliveries = {});
      currentInbound[msgKey] = {
        ...currentInbound[msgKey]!,
        status: "delivered",
        hq2MessageId: posted.id,
        hq2ThreadId: resolvedThreadId,
        updatedAt: doneIso,
      };
      // Durably persist dedupe + binding + delivered ledger BEFORE returning (so Socket Mode ACKs only after durable write!)
      this.markProcessedSlackEvent(msgKey, params.eventId);
      await this.saveConfig();
      return true;
    } catch (err) {
      const failIso = new Date(this.now()).toISOString();
      const currentInbound = cfg.inboundDeliveries ?? (cfg.inboundDeliveries = {});
      const prev = currentInbound[msgKey];
      currentInbound[msgKey] = {
        slackChannelId: prev?.slackChannelId ?? params.channelId,
        ts: prev?.ts ?? params.ts,
        ...(prev?.threadTs ? { threadTs: prev.threadTs } : {}),
        ...(prev?.eventId ? { eventId: prev.eventId } : {}),
        ...(prev?.hq2ThreadId ? { hq2ThreadId: prev.hq2ThreadId } : {}),
        status: "uncertain",
        updatedAt: failIso,
      };
      await this.saveConfig();
      throw err;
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
                slackChannelId: prevInbound?.slackChannelId ?? srcChannel,
                ts: prevInbound?.ts ?? srcTs,
                ...(prevInbound?.threadTs ? { threadTs: prevInbound.threadTs } : {}),
                ...(prevInbound?.eventId ? { eventId: prevInbound.eventId } : {}),
                status: "delivered",
                hq2MessageId: message.id,
                hq2ThreadId: message.id,
                updatedAt: nowIso,
              };
              cfg.inboundDeliveries = trimBoundedRecord(inboundDeliveries, MAX_INBOUND_DELIVERIES);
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
              cfg.inboundDeliveries = trimBoundedRecord(inboundDeliveries, MAX_INBOUND_DELIVERIES);
              this.markProcessedSlackEvent(slackSource, prevInbound.eventId);
              dirty = true;
            }
          }

          if (dirty) {
            await this.saveConfig();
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

  private async executeOutboundBoardMessage(
    threadId: string,
    message: SlackBoardMessage,
    options?: { exportable?: boolean },
  ): Promise<boolean> {
    const cfg = this.getConfig();
    const { agentIdentities, threadBindings, outboundDeliveries } = this.ensureMaps();

    if (outboundDeliveries[message.id]) {
      return false;
    }

    const existingBinding = this.findBindingByHq2ThreadId(threadId);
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
      // hq2-first thread creation in a linked team channel!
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
        return false;
      }
      targetTeamLink = candidateLink;
      isNewHq2Root = true;
    }

    const targetSlackChannelId = existingBinding?.slackChannelId ?? targetTeamLink!.slackChannelId;
    const targetTeamId = existingBinding?.teamId ?? targetTeamLink!.teamId;
    const targetRootThreadTs = existingBinding?.rootThreadTs;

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

    const authorProfile = message.by?.profile?.trim();
    const tokens = await this.secretStore.load();
    const matchedIdentity = authorProfile
      ? findAgentIdentityForMessage({
          message,
          teamId: targetTeamId,
          agentIdentities,
        })
      : undefined;
    const agentBotToken =
      matchedIdentity && matchedIdentity.status === "active"
        ? tokens.agentTokens?.[matchedIdentity.agentKey]?.botToken
        : undefined;

    const senderToken = agentBotToken ?? tokens.botToken;
    if (!senderToken) return false;

    const useCustomizeFallback = !agentBotToken;
    const fallbackUsername = authorProfile
      ? matchedIdentity?.agentName ?? message.by?.name ?? authorProfile
      : message.by?.name && message.by.name.toLowerCase() !== "you"
        ? message.by.name
        : "hq2 (operator)";

    try {
      // Write-ahead persist `status: "submitting"` BEFORE calling Slack API
      const nowIso = new Date(this.now()).toISOString();
      outboundDeliveries[message.id] = {
        hq2MessageId: message.id,
        slackChannelId: targetSlackChannelId,
        rootThreadTs: targetRootThreadTs ?? "",
        agentKey: matchedIdentity?.agentKey,
        status: "submitting",
        updatedAt: nowIso,
      };
      cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
      await this.saveConfig();

      const posted = await this.api.postMessage(senderToken, {
        channel: targetSlackChannelId,
        ...(targetRootThreadTs ? { threadTs: targetRootThreadTs } : {}),
        text: message.text,
        ...(useCustomizeFallback ? { username: fallbackUsername } : {}),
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
      } else if (existingBinding && compareSlackTs(posted.ts, existingBinding.lastSeenReplyTs) > 0) {
        existingBinding.lastSeenReplyTs = posted.ts;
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
      return true;
    } catch (err) {
      const failIso = new Date(this.now()).toISOString();
      const status: SlackOutboundDelivery["status"] =
        err instanceof SlackApiError && DEFINITE_DELIVERY_UNAVAILABLE_ERRORS.has(err.slackError)
          ? "delivery_unavailable"
          : "uncertain";
      const deliveries = cfg.outboundDeliveries ?? (cfg.outboundDeliveries = {});
      const prev = deliveries[message.id];
      deliveries[message.id] = {
        hq2MessageId: prev?.hq2MessageId ?? message.id,
        slackChannelId: prev?.slackChannelId ?? targetSlackChannelId,
        rootThreadTs: prev?.rootThreadTs ?? targetRootThreadTs ?? "",
        agentKey: prev?.agentKey ?? matchedIdentity?.agentKey,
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
   * Replays bound hq2 threads on startup/reconnect so any unexported shareable messages
   * (human questions + agent replies) are delivered to Slack while `noSync` quota/internal
   * notices are durably marked `skipped_no_sync` and never exported.
   */
  async replayOutboundBoundThreads(): Promise<void> {
    if (!this.ctx.boardReadThread) return;
    const cfg = this.getConfig();
    const bindings = Object.values(cfg.threadBindings ?? {});
    if (bindings.length === 0) return;

    const tokens = await this.secretStore.load();
    if (!tokens.botToken) return;

    for (const binding of bindings) {
      const link = cfg.teamLinks?.[binding.teamId];
      if (link?.transport === "cloud_sync" || link?.pausedAwaitingCloudDisable === true) continue;
      try {
        const thread = await this.ctx.boardReadThread(binding.hq2ThreadId);
        if (!thread) continue;
        const allMsgs: SlackBoardMessage[] = [thread.root, ...(thread.replies ?? [])];
        for (const msg of allMsgs) {
          await this.handleOutboundBoardMessage(binding.hq2ThreadId, msg);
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
        const hadBoundedOldest = Boolean(link.lastHistoryTs);
        for (let page = 0; page < MAX_CATCHUP_PAGES; page++) {
          const history = await this.api.getChannelHistory(tokens.botToken, link.slackChannelId, {
            oldest: link.lastHistoryTs,
            inclusive: false,
            cursor: historyCursor,
          });
          allHistoryMessages.push(...history.messages);
          if (!history.nextCursor) break;
          historyCursor = history.nextCursor;
        }

        if (hadBoundedOldest) {
          link.lastCoverageGap = BOUNDED_CATCHUP_COVERAGE_GAP_NOTICE;
        }

        const sortedHistory = [...allHistoryMessages].sort((a, b) => compareSlackTs(a.ts, b.ts));
        for (const msg of sortedHistory) {
          if (!msg.ts) continue;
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

    // 4. Replay any unexported shareable outbound messages in bound threads
    await this.replayOutboundBoundThreads();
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
   * - If added to a linked team without an identity -> records `pending_oauth` cleanly.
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

  private async advanceCutoverHistoryCursor(link: SlackTeamLink): Promise<void> {
    let cutoverTs: string | undefined;
    try {
      const tokens = await this.secretStore.load();
      if (tokens.botToken) {
        const latest = await this.api.getChannelHistory(tokens.botToken, link.slackChannelId, {
          limit: 1,
        });
        const newestTs = latest.messages
          .map((m) => m.ts)
          .filter((ts): ts is string => typeof ts === "string" && ts.trim().length > 0)
          .sort(compareSlackTs)
          .at(-1);
        if (newestTs) {
          cutoverTs = newestTs;
        }
      }
    } catch {
      // Fall back to current epoch timestamp below
    }
    if (!cutoverTs) {
      cutoverTs = `${Math.floor(this.now() / 1000)}.000000`;
    }
    if (compareSlackTs(cutoverTs, link.lastHistoryTs) > 0) {
      link.lastHistoryTs = cutoverTs;
    }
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
    let paused = false;

    for (const link of Object.values(teamLinks)) {
      if (link.boardChannel.trim().replace(/^#+/, "").toLowerCase() === normalized) {
        const wasPaused = link.pausedAwaitingCloudDisable === true;
        link.transport = transport;
        if (transport === "local_socket") {
          if (options?.confirmCloudDisabled === true) {
            link.pausedAwaitingCloudDisable = false;
            if (wasPaused) {
              await this.advanceCutoverHistoryCursor(link);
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
    pausedAwaitingCloudDisable?: boolean;
    confirmCloudDisabled?: boolean;
  }): Promise<SlackTeamLink> {
    const cfg = this.getConfig();
    const { teamLinks } = this.ensureMaps();
    const nowIso = new Date(this.now()).toISOString();
    const existing = teamLinks[params.teamId];
    const transport: SlackBridgeTransport = params.transport ?? existing?.transport ?? "local_socket";
    const cleanBoardChannel = params.boardChannel.trim().replace(/^#+/, "");
    const hadDeployedCloud = this.hasDeployedCloudMapping(cleanBoardChannel);

    const pausedAwaitingCloudDisable =
      transport !== "local_socket"
        ? false
        : params.confirmCloudDisabled === true
          ? false
          : params.pausedAwaitingCloudDisable !== undefined
            ? params.pausedAwaitingCloudDisable
            : hadDeployedCloud
              ? true
              : Boolean(existing?.pausedAwaitingCloudDisable);

    const link: SlackTeamLink = {
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      boardChannel: cleanBoardChannel,
      slackChannelId: params.slackChannelId.trim(),
      slackChannelName: params.slackChannelName?.trim() || existing?.slackChannelName,
      linkedAt: existing?.linkedAt ?? nowIso,
      lastHistoryTs: existing?.lastHistoryTs,
      transport,
      pausedAwaitingCloudDisable,
      readiness: existing?.readiness,
      pendingAgentNames: existing?.pendingAgentNames,
      lastCoverageGap: existing?.lastCoverageGap,
    };
    if (existing?.pausedAwaitingCloudDisable === true && !pausedAwaitingCloudDisable && transport === "local_socket") {
      await this.advanceCutoverHistoryCursor(link);
    }
    teamLinks[link.teamId] = link;

    // Mutual exclusion: if local_socket takes ownership of this boardChannel, disable cloud_sync on matching legacy mappings
    for (const mapping of cfg.channelMappings) {
      if (mapping.boardChannel.trim().replace(/^#+/, "").toLowerCase() === cleanBoardChannel.toLowerCase()) {
        mapping.transport = transport;
      }
    }

    await this.saveConfig();

    // Queue any existing team members as pending_oauth if not already tracked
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
    const tokens = await this.secretStore.load().catch(() => ({} as SlackTokens));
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
}
