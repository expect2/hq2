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
  type SlackInteractivePayload,
  type WebSocketFactory,
} from "./socket-mode.js";
import {
  validateChannelMapping,
  writeVercelBoardSyncScaffold,
} from "./sync-scaffold.js";
import type {
  ActiveApprovalCard,
  SlackDaemonEvent,
  SlackPendingInteractionItem,
  SlackPluginApprovalConfig,
  SlackPluginConfig,
  SlackPluginHostContext,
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
  digestCheckIntervalMs?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  readStdin?: () => Promise<string>;
}

export interface SlackPluginRuntime {
  activate(): Promise<void>;
  dispose(): Promise<void>;
  handleEvent(event: SlackDaemonEvent): Promise<void>;
  handleInteractive(payload: SlackInteractivePayload): Promise<void>;
  reconcilePendingInteractions(): Promise<void>;
  checkAndSendDailyDigest(): Promise<boolean>;
  handleCli(args: string[]): Promise<SlackCliResult>;
  getConfig(): SlackPluginConfig;
  isSocketConnected(): boolean;
}

function defaultConfig(): SlackPluginConfig {
  return {
    channelMappings: [],
    digestEnabled: false,
    activeCards: {},
    recentSettledCards: {},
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
        mappings.push({
          slackChannel: (item as { slackChannel: string }).slackChannel,
          boardChannel: (item as { boardChannel: string }).boardChannel,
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

  return {
    slackUserId,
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
  let recipientGeneration = 0;
  const inFlightEntries = new Map<string, InFlightPostEntry>();
  const settledBySlackKeys = new Set<string>();

  const socketClient = new SlackSocketModeClient({
    api,
    getAppToken: async () => (await secretStore.load()).appToken,
    onInteractive: async (payload) => {
      await handleInteractive(payload);
    },
    onLog: (msg) => ctx.log(redactSecretsInText(msg)),
    webSocketFactory: deps?.webSocketFactory,
    initialReconnectMs: deps?.initialReconnectMs,
    maxReconnectMs: deps?.maxReconnectMs,
  });

  async function saveConfig(): Promise<void> {
    await ctx.storage.set(CONFIG_STORAGE_KEY, config);
  }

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
    if (config.slackUserId && tokens.appToken && tokens.botToken) {
      if (!socketClient.isRunning()) {
        await socketClient.start();
      }
    } else if (socketClient.isRunning()) {
      socketClient.stop();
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
      dmChannelId: config.dmChannelId ?? null,
      socketConnected: socketClient.isConnected(),
      socketRunning: socketClient.isRunning(),
      secretBackend: backend,
      botToken: tokens.botToken ? `present (${backend})` : "not set",
      appToken: tokens.appToken ? `present (${backend})` : "not set",
      connector: config.connector ?? null,
      boardName: config.boardName ?? null,
      boardScope: config.boardScope ?? null,
      channelMappings: config.channelMappings,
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
      `  DM channel:    ${summary.dmChannelId ?? "auto-open on first DM"}`,
      `  Bot token:     ${summary.botToken}`,
      `  App token:     ${summary.appToken}`,
      `  Socket Mode:   ${summary.socketConnected ? "connected" : summary.socketRunning ? "connecting" : "stopped"}`,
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
      const result = writeVercelBoardSyncScaffold(targetDir, {
        connector,
        mappings: config.channelMappings,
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

  async function handleClearTokensCli(): Promise<SlackCliResult> {
    socketClient.stop();
    await secretStore.clear();
    return {
      exitCode: 0,
      stdout: `Cleared stored Slack tokens (${secretStore.describeBackend()}) and disconnected Socket Mode.\n`,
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
              "Usage: hq2 x slack <subcommand>",
              "",
              "Subcommands:",
              "  setup [flags]          Guided 3-step setup (or configure --user, --tokens-file, --delete-tokens-file, --map, --scaffold-dir, --digest)",
              "  status [--json]        Show Slack pairing, token, Socket Mode, digest, and approval status",
              "  channels <subcommand>  Manage Slack <-> Board mappings (add, remove, list, scaffold)",
              "  digest [--dry-run]     Preview or send the Needs-You digest DM now",
              "  test                   Verify Slack tokens with auth.test and send a test DM",
              "  manifest [--url-only]  Print the 2-click Slack App Manifest URL and JSON",
              "  clear-tokens           Delete stored tokens from Keychain/secret file and disconnect Socket Mode",
            ].join("\n") + "\n",
          };
        default:
          return {
            exitCode: 1,
            stderr: `Unknown slack subcommand "${sub}". Run \`hq2 x slack help\` for usage.\n`,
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

  async function activate(): Promise<void> {
    config = normalizeConfig(await ctx.storage.get(CONFIG_STORAGE_KEY));

    unsubscribeEvents = ctx.onSessionEvent(async (event) => {
      await handleEvent(event);
    });

    ctx.handleCli("slack", async (args) => await handleCli(args));

    const tokens = await secretStore.load().catch(() => ({} as SlackTokens));
    if (config.slackUserId && tokens.botToken && tokens.appToken) {
      await socketClient.start();
    }

    await reconcilePendingInteractions();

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
  }

  return {
    activate,
    dispose,
    handleEvent,
    handleInteractive,
    reconcilePendingInteractions,
    checkAndSendDailyDigest,
    handleCli,
    getConfig: () => config,
    isSocketConnected: () => socketClient.isConnected(),
  };
}

export default defineServerPlugin(async (ctx) => {
  const runtime = createSlackPluginRuntime(ctx);
  await runtime.activate();
  return () => runtime.dispose();
});
