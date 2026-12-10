import type { SlackBlock } from "./cards.js";
import type { SlackAppManifest } from "./manifest.js";
import { redactSecretsInText } from "./secrets.js";

export const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";

export interface SlackAuthTestResult {
  ok: true;
  userId: string;
  teamId: string;
  teamName?: string;
  botId?: string;
}

export interface SlackConfigTokenRotationResult {
  token: string;
  refreshToken: string;
  /** Expiry timestamp in epoch milliseconds. */
  expiresAt: number;
  teamId?: string;
  userId?: string;
}

export interface SlackManifestCreateResult {
  appId: string;
  credentials: {
    clientId: string;
    clientSecret: string;
    verificationToken?: string;
    signingSecret?: string;
  };
  oauthAuthorizeUrl: string;
}

export interface SlackOAuthAccessResult {
  accessToken: string;
  botUserId?: string;
  teamId: string;
  teamName?: string;
  authedUserId?: string;
  scope?: string;
}

export interface SlackChannelSummary {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember?: boolean;
  isArchived?: boolean;
}

export interface SlackUserSummary {
  id: string;
  name: string;
  realName?: string;
  isBot?: boolean;
  deleted?: boolean;
}

export interface SlackHistoryMessage {
  type?: string;
  subtype?: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  reply_count?: number;
  latest_reply?: string;
  metadata?: {
    event_type?: string;
    event_payload?: Record<string, unknown>;
  };
}

export interface SlackPostMessageParams {
  channel: string;
  text: string;
  blocks?: SlackBlock[];
  threadTs?: string;
  username?: string;
  iconEmoji?: string;
  iconUrl?: string;
  metadata?: {
    event_type: string;
    event_payload: Record<string, string | number | boolean>;
  };
}

export interface SlackPostMessageResult {
  channel: string;
  ts: string;
}

export interface SlackUpdateMessageParams {
  channel: string;
  ts: string;
  text: string;
  blocks?: SlackBlock[];
}

export interface SlackApiClientOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export class SlackApiError extends Error {
  readonly method: string;
  readonly slackError: string;
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    method: string,
    slackError: string,
    options?: { statusCode?: number; retryAfterSeconds?: number },
  ) {
    super(`Slack API "${method}" error: ${redactSecretsInText(slackError)}`);
    this.name = "SlackApiError";
    this.method = method;
    this.slackError = slackError;
    this.statusCode = options?.statusCode;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

/**
 * Zero-dependency Slack Web API client built on native `fetch`.
 * Always redacts tokens in error messages.
 */
export class SlackApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(options?: SlackApiClientOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options?.baseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(/\/+$/, "");
  }

  private async postApi<T extends Record<string, unknown>>(
    method: string,
    token: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    if (!token.trim()) {
      throw new Error(`Slack API "${method}" requires a non-empty token.`);
    }
    const url = `${this.baseUrl}/${method}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Slack API "${method}" request failed: ${redactSecretsInText(msg)}`);
    }

    if (res.status === 429) {
      const retryHeader = res.headers?.get?.("retry-after") ?? res.headers?.get?.("Retry-After");
      const parsedRetry = retryHeader ? Number.parseFloat(retryHeader) : NaN;
      const retryAfterSeconds =
        Number.isFinite(parsedRetry) && parsedRetry >= 0 ? parsedRetry : 1;
      throw new SlackApiError(method, "ratelimited", {
        statusCode: 429,
        retryAfterSeconds,
      });
    }

    if (!res.ok) {
      throw new Error(`Slack API "${method}" failed with HTTP ${res.status}`);
    }

    let data: Record<string, unknown>;
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new Error(`Slack API "${method}" returned invalid JSON.`);
    }

    if (data.ok !== true) {
      const slackErr = typeof data.error === "string" ? data.error : "unknown_error";
      const retryHeader = res.headers?.get?.("retry-after") ?? res.headers?.get?.("Retry-After");
      const parsedRetry = retryHeader ? Number.parseFloat(retryHeader) : NaN;
      throw new SlackApiError(method, slackErr, {
        statusCode: res.status,
        ...(Number.isFinite(parsedRetry) && parsedRetry >= 0
          ? { retryAfterSeconds: parsedRetry }
          : {}),
      });
    }

    return data as T;
  }

  private async postFormApi<T extends Record<string, unknown>>(
    method: string,
    params: Record<string, string>,
    token?: string,
  ): Promise<T> {
    const url = `${this.baseUrl}/${method}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    };
    if (token && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      form.set(k, v);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: form.toString(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Slack API "${method}" request failed: ${redactSecretsInText(msg)}`);
    }

    if (res.status === 429) {
      const retryHeader = res.headers?.get?.("retry-after") ?? res.headers?.get?.("Retry-After");
      const parsedRetry = retryHeader ? Number.parseFloat(retryHeader) : NaN;
      const retryAfterSeconds =
        Number.isFinite(parsedRetry) && parsedRetry >= 0 ? parsedRetry : 1;
      throw new SlackApiError(method, "ratelimited", {
        statusCode: 429,
        retryAfterSeconds,
      });
    }

    if (!res.ok) {
      throw new Error(`Slack API "${method}" failed with HTTP ${res.status}`);
    }

    let data: Record<string, unknown>;
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new Error(`Slack API "${method}" returned invalid JSON.`);
    }

    if (data.ok !== true) {
      const slackErr = typeof data.error === "string" ? data.error : "unknown_error";
      const retryHeader = res.headers?.get?.("retry-after") ?? res.headers?.get?.("Retry-After");
      const parsedRetry = retryHeader ? Number.parseFloat(retryHeader) : NaN;
      throw new SlackApiError(method, slackErr, {
        statusCode: res.status,
        ...(Number.isFinite(parsedRetry) && parsedRetry >= 0
          ? { retryAfterSeconds: parsedRetry }
          : {}),
      });
    }

    return data as T;
  }

  async authTest(botToken: string): Promise<SlackAuthTestResult> {
    const data = await this.postApi<{
      ok: true;
      user_id?: string;
      team_id?: string;
      team?: string;
      bot_id?: string;
    }>("auth.test", botToken);
    return {
      ok: true,
      userId: String(data.user_id ?? ""),
      teamId: String(data.team_id ?? ""),
      teamName: typeof data.team === "string" ? data.team : undefined,
      botId: typeof data.bot_id === "string" ? data.bot_id : undefined,
    };
  }

  async rotateConfigToken(refreshToken: string): Promise<SlackConfigTokenRotationResult> {
    const cleanRefresh = refreshToken.trim();
    if (!cleanRefresh) {
      throw new Error("Slack config refresh token is required.");
    }
    const data = await this.postFormApi<{
      ok: true;
      token?: string;
      refresh_token?: string;
      exp?: number;
      expires_at?: number;
      team_id?: string;
      user_id?: string;
    }>("tooling.tokens.rotate", { refresh_token: cleanRefresh });

    const token = typeof data.token === "string" ? data.token.trim() : "";
    const nextRefresh = typeof data.refresh_token === "string" ? data.refresh_token.trim() : "";
    if (!token || !nextRefresh) {
      throw new Error("Slack tooling.tokens.rotate did not return rotated tokens.");
    }
    const rawExp = typeof data.exp === "number" ? data.exp : typeof data.expires_at === "number" ? data.expires_at : 0;
    const expiresAt =
      rawExp > 0
        ? rawExp < 1_000_000_000_000
          ? rawExp * 1000
          : rawExp
        : Date.now() + 12 * 60 * 60 * 1000;

    return {
      token,
      refreshToken: nextRefresh,
      expiresAt,
      teamId: typeof data.team_id === "string" ? data.team_id : undefined,
      userId: typeof data.user_id === "string" ? data.user_id : undefined,
    };
  }

  async createAppFromManifest(
    configToken: string,
    manifest: SlackAppManifest,
  ): Promise<SlackManifestCreateResult> {
    const data = await this.postApi<{
      ok: true;
      app_id?: string;
      credentials?: {
        client_id?: string;
        client_secret?: string;
        verification_token?: string;
        signing_secret?: string;
      };
      oauth_authorize_url?: string;
    }>("apps.manifest.create", configToken, {
      manifest,
    });

    const appId = typeof data.app_id === "string" ? data.app_id.trim() : "";
    const clientId = typeof data.credentials?.client_id === "string" ? data.credentials.client_id.trim() : "";
    const clientSecret =
      typeof data.credentials?.client_secret === "string" ? data.credentials.client_secret.trim() : "";
    if (!appId || !clientId || !clientSecret) {
      throw new Error("Slack apps.manifest.create returned incomplete app credentials.");
    }

    return {
      appId,
      credentials: {
        clientId,
        clientSecret,
        verificationToken:
          typeof data.credentials?.verification_token === "string"
            ? data.credentials.verification_token
            : undefined,
        signingSecret:
          typeof data.credentials?.signing_secret === "string"
            ? data.credentials.signing_secret
            : undefined,
      },
      oauthAuthorizeUrl:
        typeof data.oauth_authorize_url === "string" && data.oauth_authorize_url.trim()
          ? data.oauth_authorize_url.trim()
          : `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(clientId)}`,
    };
  }

  async updateAppManifest(
    configToken: string,
    appId: string,
    manifest: SlackAppManifest,
  ): Promise<{ ok: true; appId: string }> {
    const cleanId = appId.trim();
    if (!cleanId) {
      throw new Error("Slack appId is required for apps.manifest.update.");
    }
    await this.postApi("apps.manifest.update", configToken, {
      app_id: cleanId,
      manifest,
    });
    return { ok: true, appId: cleanId };
  }

  async deleteApp(configToken: string, appId: string): Promise<{ ok: true }> {
    const cleanId = appId.trim();
    if (!cleanId) {
      throw new Error("Slack appId is required for apps.manifest.delete.");
    }
    await this.postApi("apps.manifest.delete", configToken, {
      app_id: cleanId,
    });
    return { ok: true };
  }

  async exchangeOAuthCode(params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri?: string;
  }): Promise<SlackOAuthAccessResult> {
    const formParams: Record<string, string> = {
      client_id: params.clientId.trim(),
      client_secret: params.clientSecret.trim(),
      code: params.code.trim(),
    };
    if (params.redirectUri?.trim()) {
      formParams.redirect_uri = params.redirectUri.trim();
    }
    const data = await this.postFormApi<{
      ok: true;
      access_token?: string;
      bot_user_id?: string;
      scope?: string;
      team?: { id?: string; name?: string };
      authed_user?: { id?: string };
    }>("oauth.v2.access", formParams);

    const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
    if (!accessToken) {
      throw new Error("Slack oauth.v2.access did not return an access_token.");
    }
    return {
      accessToken,
      botUserId: typeof data.bot_user_id === "string" ? data.bot_user_id : undefined,
      teamId: typeof data.team?.id === "string" ? data.team.id : "",
      teamName: typeof data.team?.name === "string" ? data.team.name : undefined,
      authedUserId: typeof data.authed_user?.id === "string" ? data.authed_user.id : undefined,
      scope: typeof data.scope === "string" ? data.scope : undefined,
    };
  }

  async openDmChannel(botToken: string, userId: string): Promise<string> {
    const cleanUser = userId.trim();
    if (!cleanUser) {
      throw new Error("Slack user ID is required to open a DM channel.");
    }
    const data = await this.postApi<{
      ok: true;
      channel?: { id?: string };
    }>("conversations.open", botToken, { users: cleanUser });
    const channelId = data.channel?.id;
    if (!channelId) {
      throw new Error("Slack conversations.open did not return a DM channel ID.");
    }
    return channelId;
  }

  async listChannels(
    botToken: string,
    opts?: { types?: string; excludeArchived?: boolean; limit?: number; cursor?: string },
  ): Promise<SlackChannelSummary[]> {
    const channels: SlackChannelSummary[] = [];
    let cursor = opts?.cursor;
    const paginateAll = opts?.cursor === undefined;
    const types = opts?.types ?? "public_channel,private_channel";
    const excludeArchived = opts?.excludeArchived ?? true;
    const limit = opts?.limit ?? 200;

    for (let page = 0; page < 20; page++) {
      const body: Record<string, unknown> = {
        types,
        exclude_archived: excludeArchived,
        limit,
      };
      if (cursor) body.cursor = cursor;
      const data = await this.postApi<{
        ok: true;
        channels?: Array<{
          id?: string;
          name?: string;
          is_private?: boolean;
          is_member?: boolean;
          is_archived?: boolean;
        }>;
        response_metadata?: { next_cursor?: string };
      }>("conversations.list", botToken, body);

      for (const ch of data.channels ?? []) {
        if (typeof ch.id === "string" && ch.id.trim()) {
          channels.push({
            id: ch.id.trim(),
            name: typeof ch.name === "string" ? ch.name : ch.id.trim(),
            isPrivate: Boolean(ch.is_private),
            isMember: typeof ch.is_member === "boolean" ? ch.is_member : undefined,
            isArchived: typeof ch.is_archived === "boolean" ? ch.is_archived : undefined,
          });
        }
      }
      const nextCursor = data.response_metadata?.next_cursor?.trim();
      if (!paginateAll || !nextCursor) break;
      cursor = nextCursor;
    }

    return channels;
  }

  async createChannel(
    botToken: string,
    params: { name: string; isPrivate?: boolean },
  ): Promise<SlackChannelSummary> {
    const cleanName = params.name
      .trim()
      .replace(/^#+/, "")
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
    if (!cleanName) {
      throw new Error("Slack channel name cannot be empty.");
    }
    const data = await this.postApi<{
      ok: true;
      channel?: { id?: string; name?: string; is_private?: boolean; is_member?: boolean };
    }>("conversations.create", botToken, {
      name: cleanName,
      is_private: Boolean(params.isPrivate),
    });
    const id = data.channel?.id?.trim();
    if (!id) {
      throw new Error("Slack conversations.create did not return a channel ID.");
    }
    return {
      id,
      name: data.channel?.name ?? cleanName,
      isPrivate: Boolean(data.channel?.is_private ?? params.isPrivate),
      isMember: true,
    };
  }

  async joinChannel(botToken: string, channel: string): Promise<{ ok: true }> {
    const cleanChannel = channel.trim();
    if (!cleanChannel) {
      throw new Error("Slack channel ID is required for conversations.join.");
    }
    try {
      await this.postApi("conversations.join", botToken, {
        channel: cleanChannel,
      });
    } catch (err) {
      if (err instanceof SlackApiError && err.slackError === "already_in_channel") {
        return { ok: true };
      }
      throw err;
    }
    return { ok: true };
  }

  async inviteUsers(botToken: string, channel: string, users: string[]): Promise<{ ok: true }> {
    const cleanChannel = channel.trim();
    const cleanUsers = [...new Set(users.map((u) => u.trim()).filter(Boolean))];
    if (!cleanChannel || cleanUsers.length === 0) {
      return { ok: true };
    }
    try {
      await this.postApi("conversations.invite", botToken, {
        channel: cleanChannel,
        users: cleanUsers.join(","),
      });
    } catch (err) {
      if (err instanceof SlackApiError && err.slackError === "already_in_channel") {
        return { ok: true };
      }
      // If batch invite fails with already_in_channel or partial user error when inviting multiple users,
      // try inviting individually so one already-present member does not block the rest.
      if (cleanUsers.length > 1) {
        for (const u of cleanUsers) {
          try {
            await this.postApi("conversations.invite", botToken, {
              channel: cleanChannel,
              users: u,
            });
          } catch (innerErr) {
            if (innerErr instanceof SlackApiError && innerErr.slackError === "already_in_channel") {
              continue;
            }
            throw innerErr;
          }
        }
        return { ok: true };
      }
      throw err;
    }
    return { ok: true };
  }

  async getChannelHistory(
    botToken: string,
    channel: string,
    opts?: { oldest?: string; latest?: string; limit?: number; inclusive?: boolean; cursor?: string },
  ): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean; nextCursor?: string }> {
    const body: Record<string, unknown> = {
      channel: channel.trim(),
      limit: opts?.limit ?? 100,
    };
    if (opts?.oldest) body.oldest = opts.oldest;
    if (opts?.latest) body.latest = opts.latest;
    if (opts?.inclusive !== undefined) body.inclusive = opts.inclusive;
    if (opts?.cursor) body.cursor = opts.cursor;

    const data = await this.postApi<{
      ok: true;
      messages?: SlackHistoryMessage[];
      has_more?: boolean;
      response_metadata?: { next_cursor?: string };
    }>("conversations.history", botToken, body);

    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
      hasMore: Boolean(data.has_more),
      nextCursor: data.response_metadata?.next_cursor?.trim() || undefined,
    };
  }

  async getThreadReplies(
    botToken: string,
    channel: string,
    ts: string,
    opts?: {
      oldest?: string;
      latest?: string;
      limit?: number;
      inclusive?: boolean;
      cursor?: string;
      includeAllMetadata?: boolean;
    },
  ): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean; nextCursor?: string }> {
    const body: Record<string, unknown> = {
      channel: channel.trim(),
      ts: ts.trim(),
      limit: opts?.limit ?? 100,
    };
    if (opts?.oldest) body.oldest = opts.oldest;
    if (opts?.latest) body.latest = opts.latest;
    if (opts?.inclusive !== undefined) body.inclusive = opts.inclusive;
    if (opts?.cursor) body.cursor = opts.cursor;
    if (opts?.includeAllMetadata) body.include_all_metadata = true;

    const data = await this.postApi<{
      ok: true;
      messages?: SlackHistoryMessage[];
      has_more?: boolean;
      response_metadata?: { next_cursor?: string };
    }>("conversations.replies", botToken, body);

    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
      hasMore: Boolean(data.has_more),
      nextCursor: data.response_metadata?.next_cursor?.trim() || undefined,
    };
  }

  async listUsers(botToken: string): Promise<SlackUserSummary[]> {
    const users: SlackUserSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const body: Record<string, unknown> = { limit: 200 };
      if (cursor) body.cursor = cursor;
      const data = await this.postApi<{
        ok: true;
        members?: Array<{
          id?: string;
          name?: string;
          real_name?: string;
          is_bot?: boolean;
          deleted?: boolean;
        }>;
        response_metadata?: { next_cursor?: string };
      }>("users.list", botToken, body);
      for (const m of data.members ?? []) {
        if (typeof m.id === "string" && m.id.trim()) {
          users.push({
            id: m.id.trim(),
            name: typeof m.name === "string" ? m.name : m.id.trim(),
            realName: typeof m.real_name === "string" ? m.real_name : undefined,
            isBot: Boolean(m.is_bot),
            deleted: Boolean(m.deleted),
          });
        }
      }
      const nextCursor = data.response_metadata?.next_cursor?.trim();
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    return users;
  }

  async postMessage(
    botToken: string,
    params: SlackPostMessageParams,
  ): Promise<SlackPostMessageResult> {
    const body: Record<string, unknown> = {
      channel: params.channel,
      text: params.text,
    };
    if (params.blocks !== undefined) body.blocks = params.blocks;
    if (params.threadTs !== undefined) body.thread_ts = params.threadTs;
    if (params.username !== undefined) body.username = params.username;
    if (params.iconEmoji !== undefined) body.icon_emoji = params.iconEmoji;
    if (params.iconUrl !== undefined) body.icon_url = params.iconUrl;
    if (params.metadata !== undefined) body.metadata = params.metadata;

    const data = await this.postApi<{
      ok: true;
      channel?: string;
      ts?: string;
    }>("chat.postMessage", botToken, body);
    if (!data.ts) {
      throw new Error("Slack chat.postMessage did not return a message timestamp.");
    }
    return {
      channel: data.channel ?? params.channel,
      ts: data.ts,
    };
  }

  async updateMessage(
    botToken: string,
    params: SlackUpdateMessageParams,
  ): Promise<{ ok: true }> {
    await this.postApi("chat.update", botToken, {
      channel: params.channel,
      ts: params.ts,
      text: params.text,
      blocks: params.blocks,
    });
    return { ok: true };
  }

  async addReaction(
    botToken: string,
    channel: string,
    timestamp: string,
    name: string,
  ): Promise<{ ok: true }> {
    try {
      await this.postApi("reactions.add", botToken, {
        channel: channel.trim(),
        timestamp: timestamp.trim(),
        name: name.trim().replace(/^:+|:+$/g, ""),
      });
    } catch (err) {
      if (err instanceof SlackApiError && err.slackError === "already_reacted") {
        return { ok: true };
      }
      throw err;
    }
    return { ok: true };
  }

  async openSocketConnection(appToken: string): Promise<{ url: string }> {
    const data = await this.postApi<{
      ok: true;
      url?: string;
    }>("apps.connections.open", appToken);
    if (!data.url) {
      throw new Error("Slack apps.connections.open did not return a WebSocket URL.");
    }
    return { url: data.url };
  }
}

export interface SlackBlockAction {
  action_id?: string;
  block_id?: string;
  value?: string;
  type?: string;
}

export interface SlackInteractivePayload {
  type?: string;
  team?: {
    id?: string;
    domain?: string;
  };
  user?: {
    id?: string;
    username?: string;
    name?: string;
  };
  channel?: {
    id?: string;
  };
  message?: {
    ts?: string;
    text?: string;
    blocks?: SlackBlock[];
  };
  actions?: SlackBlockAction[];
}

export interface SlackEventBody {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  event_ts?: string;
}

export interface SlackEventsApiPayload {
  type?: string;
  team_id?: string;
  event_id?: string;
  event_time?: number;
  event?: SlackEventBody;
}

export interface WebSocketLike {
  readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface SlackSocketModeClientOptions {
  api: SlackApiClient;
  getAppToken: () => Promise<string | undefined>;
  onInteractive: (payload: SlackInteractivePayload) => void | Promise<void>;
  onEvent?: (payload: SlackEventsApiPayload, envelopeId?: string) => void | Promise<void>;
  onConnected?: () => void | Promise<void>;
  onLog?: (message: string) => void;
  webSocketFactory?: WebSocketFactory;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
}

function decodeWsMessageData(event: unknown): string | null {
  const data =
    event && typeof event === "object" && "data" in event
      ? (event as { data: unknown }).data
      : event;
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) {
    return new TextDecoder().decode(data);
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  return null;
}

/**
 * Zero-dependency Slack Socket Mode client using native `WebSocket`.
 * AWAITS durable `onEvent` / `onInteractive` completion BEFORE acknowledging the
 * envelope so crashes or handler failures never lose messages. Reconnects with
 * bounded exponential backoff and cleans up all sockets/timers on `stop()`.
 */
export class SlackSocketModeClient {
  private readonly api: SlackApiClient;
  private readonly getAppToken: () => Promise<string | undefined>;
  private readonly onInteractive: (payload: SlackInteractivePayload) => void | Promise<void>;
  private readonly onEvent?: (payload: SlackEventsApiPayload, envelopeId?: string) => void | Promise<void>;
  private readonly onConnected?: () => void | Promise<void>;
  private readonly onLog?: (message: string) => void;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly initialReconnectMs: number;
  private readonly maxReconnectMs: number;

  private running = false;
  private connecting = false;
  private connected = false;
  private ws: WebSocketLike | null = null;
  private detachWs: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(options: SlackSocketModeClientOptions) {
    this.api = options.api;
    this.getAppToken = options.getAppToken;
    this.onInteractive = options.onInteractive;
    this.onEvent = options.onEvent;
    this.onConnected = options.onConnected;
    this.onLog = options.onLog;
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url: string) => {
        if (typeof globalThis.WebSocket !== "function") {
          throw new Error("Global WebSocket is unavailable in this runtime.");
        }
        return new globalThis.WebSocket(url) as unknown as WebSocketLike;
      });
    this.initialReconnectMs = Math.max(10, options.initialReconnectMs ?? 1_000);
    this.maxReconnectMs = Math.max(this.initialReconnectMs, options.maxReconnectMs ?? 30_000);
  }

  isRunning(): boolean {
    return this.running;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.reconnectAttempt = 0;
    await this.connectOnce();
  }

  stop(): void {
    this.running = false;
    this.connecting = false;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSocket();
  }

  private teardownSocket(): void {
    const ws = this.ws;
    const detach = this.detachWs;
    this.ws = null;
    this.detachWs = null;
    this.connected = false;
    if (detach) {
      try {
        detach();
      } catch {
        // ignore
      }
    }
    if (ws) {
      try {
        ws.close(1000, "hq2-slack-stop");
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect(immediate = false): void {
    if (!this.running) return;
    if (this.reconnectTimer) return;
    const delayMs = immediate
      ? Math.min(this.initialReconnectMs, 250)
      : Math.min(this.maxReconnectMs, this.initialReconnectMs * 2 ** Math.min(this.reconnectAttempt, 10));
    if (!immediate) {
      this.reconnectAttempt++;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running) return;
      void this.connectOnce();
    }, delayMs);
    if (typeof (this.reconnectTimer as { unref?: () => void }).unref === "function") {
      (this.reconnectTimer as { unref: () => void }).unref();
    }
  }

  private sendAck(ws: WebSocketLike, envelopeId?: string): void {
    if (!envelopeId || this.ws !== ws || !this.running) return;
    try {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    } catch {
      // ignore send failure; close handler will reconnect
    }
  }

  private async connectOnce(): Promise<void> {
    if (!this.running || this.connecting) return;
    this.connecting = true;
    try {
      const appToken = await this.getAppToken();
      if (!this.running) return;
      if (!appToken) {
        this.onLog?.("Slack Socket Mode skipped: app token not configured.");
        return;
      }

      const { url } = await this.api.openSocketConnection(appToken);
      if (!this.running) return;

      this.teardownSocket();
      const ws = this.webSocketFactory(url);
      this.ws = ws;

      let fastReconnect = false;

      const onOpen = () => {
        if (this.ws !== ws || !this.running) return;
        this.connected = true;
        this.reconnectAttempt = 0;
      };

      const onMessage = (event: unknown) => {
        if (this.ws !== ws || !this.running) return;
        const raw = decodeWsMessageData(event);
        if (!raw) return;
        let frame: {
          envelope_id?: string;
          type?: string;
          payload?: unknown;
          reason?: string;
        };
        try {
          frame = JSON.parse(raw) as typeof frame;
        } catch {
          return;
        }

        const envelopeId =
          typeof frame.envelope_id === "string" && frame.envelope_id.length > 0
            ? frame.envelope_id
            : undefined;

        if (frame.type === "hello") {
          this.connected = true;
          this.reconnectAttempt = 0;
          if (this.onConnected) {
            void Promise.resolve(this.onConnected()).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              this.onLog?.(`Slack onConnected hook error: ${redactSecretsInText(msg)}`);
            });
          }
          return;
        }

        if (frame.type === "disconnect") {
          fastReconnect = true;
          this.onLog?.(`Slack Socket Mode disconnect requested (${frame.reason ?? "refresh"}); reconnecting.`);
          try {
            ws.close(1000, "slack-disconnect-refresh");
          } catch {
            // ignore
          }
          return;
        }

        if (frame.type === "interactive") {
          const payload = frame.payload as SlackInteractivePayload | undefined;
          if (payload && payload.type === "block_actions") {
            void Promise.resolve(this.onInteractive(payload))
              .then(() => {
                this.sendAck(ws, envelopeId);
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                this.onLog?.(`Slack interactive handler error: ${redactSecretsInText(msg)}`);
              });
            return;
          }
          // Fast ACK for unhandled interactive subtypes
          this.sendAck(ws, envelopeId);
          return;
        }

        if (frame.type === "events_api") {
          const payload = frame.payload as SlackEventsApiPayload | undefined;
          if (payload && this.onEvent) {
            void Promise.resolve(this.onEvent(payload, envelopeId))
              .then(() => {
                this.sendAck(ws, envelopeId);
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                this.onLog?.(`Slack events_api handler error: ${redactSecretsInText(msg)}`);
              });
            return;
          }
          this.sendAck(ws, envelopeId);
          return;
        }

        // Fast ACK for any other unrecognized envelope type
        this.sendAck(ws, envelopeId);
      };

      const onError = (err: unknown) => {
        if (this.ws !== ws || !this.running) return;
        const msg =
          err && typeof err === "object" && "message" in err
            ? String((err as { message?: unknown }).message ?? "socket error")
            : "socket error";
        this.onLog?.(`Slack Socket Mode error: ${redactSecretsInText(msg)}`);
      };

      const onClose = () => {
        if (this.ws !== ws) return;
        this.teardownSocket();
        if (this.running) {
          this.scheduleReconnect(fastReconnect);
        }
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
        this.detachWs = () => {
          ws.removeEventListener?.("open", onOpen);
          ws.removeEventListener?.("message", onMessage);
          ws.removeEventListener?.("error", onError);
          ws.removeEventListener?.("close", onClose);
        };
      } else {
        ws.onopen = onOpen;
        ws.onmessage = onMessage;
        ws.onerror = onError;
        ws.onclose = onClose;
        this.detachWs = () => {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onLog?.(`Slack Socket Mode connect failed: ${redactSecretsInText(msg)}`);
      if (this.running) {
        this.scheduleReconnect(false);
      }
    } finally {
      this.connecting = false;
    }
  }
}
