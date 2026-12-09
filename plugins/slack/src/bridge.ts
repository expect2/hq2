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
  SlackAgentSessionInfo,
  SlackBoardMessage,
  SlackOutboundDelivery,
  SlackPluginConfig,
  SlackPluginHostContext,
  SlackTeamLink,
  SlackThreadBinding,
  SlackTokens,
} from "./types.js";

export const MAX_THREAD_BINDINGS = 500;
export const MAX_PROCESSED_SLACK_EVENTS = 1_000;
export const MAX_OUTBOUND_DELIVERIES = 1_000;
export const PAIRING_CHALLENGE_TTL_MS = 5 * 60 * 1000;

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

  private readonly inFlightIngressKeys = new Set<string>();
  private readonly inFlightOutboundIds = new Set<string>();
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
    outboundDeliveries: Record<string, SlackOutboundDelivery>;
  } {
    const cfg = this.getConfig();
    if (!cfg.teamLinks) cfg.teamLinks = {};
    if (!cfg.agentIdentities) cfg.agentIdentities = {};
    if (!cfg.threadBindings) cfg.threadBindings = {};
    if (!cfg.processedSlackEvents) cfg.processedSlackEvents = {};
    if (!cfg.outboundDeliveries) cfg.outboundDeliveries = {};
    return {
      teamLinks: cfg.teamLinks,
      agentIdentities: cfg.agentIdentities,
      threadBindings: cfg.threadBindings,
      processedSlackEvents: cfg.processedSlackEvents,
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
   * or a locally verified challenge candidate.
   */
  async confirmPairing(params:
    | { mode: "oauth"; userId: string; teamId?: string }
    | { mode: "challenge" }): Promise<{ slackUserId: string; workspaceTeamId?: string }> {
    const cfg = this.getConfig();
    if (params.mode === "oauth") {
      const userId = params.userId.trim();
      if (!userId) {
        throw new Error("OAuth pairing requires a non-empty Slack userId.");
      }
      const changed = cfg.slackUserId !== userId;
      cfg.slackUserId = userId;
      if (params.teamId?.trim()) {
        cfg.workspaceTeamId = params.teamId.trim();
      }
      if (changed) {
        cfg.dmChannelId = undefined;
        cfg.dmChannelUserId = undefined;
      }
      cfg.pairingChallenge = undefined;
      await this.saveConfig();
      return { slackUserId: cfg.slackUserId, workspaceTeamId: cfg.workspaceTeamId };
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
    const nextUser = challenge.candidate.userId;
    const nextTeam = challenge.candidate.teamId || cfg.workspaceTeamId;
    const changed = cfg.slackUserId !== nextUser;
    cfg.slackUserId = nextUser;
    if (nextTeam) {
      cfg.workspaceTeamId = nextTeam;
    }
    if (changed) {
      cfg.dmChannelId = undefined;
      cfg.dmChannelUserId = undefined;
    }
    cfg.pairingChallenge = undefined;
    await this.saveConfig();
    return { slackUserId: cfg.slackUserId, workspaceTeamId: cfg.workspaceTeamId };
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
    const challenge = cfg.pairingChallenge;
    if (challenge) {
      if (this.now() > challenge.expiresAt) {
        cfg.pairingChallenge = undefined;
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
        await this.saveConfig();
        this.ctx.log(`Recorded Slack pairing candidate ${params.userId} (awaiting local operator confirmation).`);
        return;
      }
    }

    // Unpaired or unauthenticated random DM -> strictly ignore (never auto-pair, never send approval cards)
    if (!cfg.slackUserId || cfg.slackUserId !== params.userId) {
      this.ctx.log("Ignored unauthenticated Slack DM (never auto-pairing).");
      return;
    }
  }

  /**
   * Processes a single Slack message from a linked team channel (live Socket Mode or catch-up).
   * Idempotent on `${channelId}:${ts}` and `event:${eventId}`.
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

    // Workspace & operator authorization (fail-closed)
    if (cfg.workspaceTeamId && params.teamId && params.teamId !== cfg.workspaceTeamId) {
      this.ctx.log("Ignored Slack channel message from mismatched workspace team_id.");
      return false;
    }
    if (cfg.slackUserId && params.userId !== cfg.slackUserId) {
      // Allow only paired operator unless explicitly matched
      this.ctx.log(`Ignored Slack channel message from unpaired user ${params.userId}.`);
      return false;
    }
    if (!cfg.slackUserId) {
      this.ctx.log("Ignored Slack channel message while no operator is paired.");
      return false;
    }

    const msgKey = `${params.channelId}:${params.ts}`;
    if (this.hasProcessedSlackEvent(msgKey, params.eventId) || this.inFlightIngressKeys.has(msgKey)) {
      return false;
    }

    const { agentIdentities, threadBindings } = this.ensureMaps();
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

    const rootThreadTs = params.threadTs || params.ts;
    const bindingKey = makeThreadBindingKey(params.channelId, rootThreadTs);
    const existingBinding = threadBindings[bindingKey];
    const labels = { slack_source: msgKey };

    this.inFlightIngressKeys.add(msgKey);
    try {
      let posted: SlackBoardMessage | null = null;
      if (existingBinding) {
        if (!this.ctx.boardReply) {
          throw new Error("Host context does not provide boardReply().");
        }
        posted = await this.ctx.boardReply({
          threadId: existingBinding.hq2ThreadId,
          text: translatedText,
          labels,
        });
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
            });
          } else {
            throw err;
          }
        }
        if (!posted?.id) {
          throw new Error("boardPost() did not return a posted BoardMessage ID.");
        }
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

      // Durably persist dedupe + binding + watermark BEFORE returning (so Socket Mode ACKs only after durable write!)
      this.markProcessedSlackEvent(msgKey, params.eventId);
      await this.saveConfig();
      return true;
    } finally {
      this.inFlightIngressKeys.delete(msgKey);
    }
  }

  /**
   * Delivers an hq2 Board/local message back to its bound Slack thread with write-ahead durability
   * and real per-agent Identity App posting (zero echo loop!).
   */
  async handleOutboundBoardMessage(threadId: string, message: SlackBoardMessage): Promise<boolean> {
    if (!message?.id || !message.text?.trim()) return false;

    // 1. Echo suppression: never mirror messages that originated from Slack!
    if (message.labels?.slack_source) {
      return false;
    }

    // 2. Skip non-agent messages (human posts already originated from Slack or TUI)
    const authorProfile = message.by?.profile?.trim();
    if (!authorProfile) {
      return false;
    }

    const binding = this.findBindingByHq2ThreadId(threadId);
    if (!binding) return false;

    const cfg = this.getConfig();
    const { agentIdentities, outboundDeliveries } = this.ensureMaps();

    // 3. Write-ahead idempotency check: never double-post delivered, submitting, uncertain, or unavailable items
    if (this.inFlightOutboundIds.has(message.id)) return false;
    const existing = outboundDeliveries[message.id];
    if (existing) {
      return false;
    }

    const tokens = await this.secretStore.load();
    const matchedIdentity = findAgentIdentityForMessage({
      message,
      teamId: binding.teamId,
      agentIdentities,
    });
    const agentBotToken =
      matchedIdentity && matchedIdentity.status === "active"
        ? tokens.agentTokens?.[matchedIdentity.agentKey]?.botToken
        : undefined;

    const senderToken = agentBotToken ?? tokens.botToken;
    if (!senderToken) return false;

    const useCustomizeFallback = !agentBotToken;
    const fallbackUsername = matchedIdentity?.agentName ?? message.by?.name ?? authorProfile;

    this.inFlightOutboundIds.add(message.id);
    try {
      // 4. Write-ahead persist `status: "submitting"` BEFORE calling Slack API
      const nowIso = new Date(this.now()).toISOString();
      outboundDeliveries[message.id] = {
        hq2MessageId: message.id,
        slackChannelId: binding.slackChannelId,
        rootThreadTs: binding.rootThreadTs,
        agentKey: matchedIdentity?.agentKey,
        status: "submitting",
        updatedAt: nowIso,
      };
      cfg.outboundDeliveries = trimBoundedRecord(outboundDeliveries, MAX_OUTBOUND_DELIVERIES);
      await this.saveConfig();

      const posted = await this.api.postMessage(senderToken, {
        channel: binding.slackChannelId,
        threadTs: binding.rootThreadTs,
        text: message.text,
        ...(useCustomizeFallback ? { username: fallbackUsername } : {}),
      });

      const doneIso = new Date(this.now()).toISOString();
      cfg.outboundDeliveries[message.id] = {
        ...cfg.outboundDeliveries[message.id]!,
        status: "delivered",
        slackTs: posted.ts,
        updatedAt: doneIso,
      };
      // Belt-and-suspenders echo suppression on the newly posted Slack message ts
      this.markProcessedSlackEvent(`${binding.slackChannelId}:${posted.ts}`);
      if (compareSlackTs(posted.ts, binding.lastSeenReplyTs) > 0) {
        binding.lastSeenReplyTs = posted.ts;
      }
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
        slackChannelId: prev?.slackChannelId ?? binding.slackChannelId,
        rootThreadTs: prev?.rootThreadTs ?? binding.rootThreadTs,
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
    } finally {
      this.inFlightOutboundIds.delete(message.id);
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

  private async runCatchUpInternal(): Promise<void> {
    const cfg = this.getConfig();
    const links = Object.values(cfg.teamLinks ?? {});
    if (links.length === 0 || !cfg.slackUserId) return;

    const tokens = await this.secretStore.load();
    if (!tokens.botToken) return;

    for (const link of links) {
      try {
        const threadRootsToCheck = new Set<string>();

        // 1. Tracked threadBindings for this channel (covers replies to yesterday's roots!)
        for (const binding of Object.values(cfg.threadBindings ?? {})) {
          if (binding.slackChannelId === link.slackChannelId) {
            threadRootsToCheck.add(binding.rootThreadTs);
          }
        }

        // 2. Unseen top-level channel history
        const history = await this.api.getChannelHistory(tokens.botToken, link.slackChannelId, {
          oldest: link.lastHistoryTs,
          inclusive: false,
        });
        const sortedHistory = [...history.messages].sort((a, b) => compareSlackTs(a.ts, b.ts));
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

        // 3. Thread replies for every active/tracked root
        for (const rootTs of threadRootsToCheck) {
          const bindingKey = makeThreadBindingKey(link.slackChannelId, rootTs);
          const binding = cfg.threadBindings?.[bindingKey];
          const repliesRes = await this.api.getThreadReplies(
            tokens.botToken,
            link.slackChannelId,
            rootTs,
            {
              oldest: binding?.lastSeenReplyTs,
              inclusive: false,
            },
          );
          const sortedReplies = [...repliesRes.messages].sort((a, b) => compareSlackTs(a.ts, b.ts));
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

  async linkTeam(params: {
    teamId: string;
    teamName: string;
    boardChannel: string;
    slackChannelId: string;
    slackChannelName?: string;
  }): Promise<SlackTeamLink> {
    const { teamLinks } = this.ensureMaps();
    const nowIso = new Date(this.now()).toISOString();
    const existing = teamLinks[params.teamId];
    const link: SlackTeamLink = {
      teamId: params.teamId.trim(),
      teamName: params.teamName.trim(),
      boardChannel: params.boardChannel.trim().replace(/^#+/, ""),
      slackChannelId: params.slackChannelId.trim(),
      slackChannelName: params.slackChannelName?.trim() || existing?.slackChannelName,
      linkedAt: existing?.linkedAt ?? nowIso,
      lastHistoryTs: existing?.lastHistoryTs,
    };
    teamLinks[link.teamId] = link;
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
      status: "active",
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    agentIdentities[agentKey] = record;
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
