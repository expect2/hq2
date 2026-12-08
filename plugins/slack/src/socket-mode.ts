import type { SlackBlock } from "./cards.js";
import { redactSecretsInText } from "./secrets.js";

export const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";

export interface SlackAuthTestResult {
  ok: true;
  userId: string;
  teamId: string;
  teamName?: string;
  botId?: string;
}

export interface SlackPostMessageParams {
  channel: string;
  text: string;
  blocks?: SlackBlock[];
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
      throw new Error(`Slack API "${method}" error: ${redactSecretsInText(slackErr)}`);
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

  async postMessage(
    botToken: string,
    params: SlackPostMessageParams,
  ): Promise<SlackPostMessageResult> {
    const data = await this.postApi<{
      ok: true;
      channel?: string;
      ts?: string;
    }>("chat.postMessage", botToken, {
      channel: params.channel,
      text: params.text,
      blocks: params.blocks,
    });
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
 * Immediately acknowledges every envelope, dispatches `interactive` (`block_actions`)
 * payloads, reconnects with bounded exponential backoff, and cleans up all sockets/timers on `stop()`.
 */
export class SlackSocketModeClient {
  private readonly api: SlackApiClient;
  private readonly getAppToken: () => Promise<string | undefined>;
  private readonly onInteractive: (payload: SlackInteractivePayload) => void | Promise<void>;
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
          payload?: SlackInteractivePayload;
          reason?: string;
        };
        try {
          frame = JSON.parse(raw) as typeof frame;
        } catch {
          return;
        }

        // Immediately acknowledge every Socket Mode envelope
        if (typeof frame.envelope_id === "string" && frame.envelope_id.length > 0) {
          try {
            ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
          } catch {
            // ignore send failure; close handler will reconnect
          }
        }

        if (frame.type === "hello") {
          this.connected = true;
          this.reconnectAttempt = 0;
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

        if (frame.type === "interactive" && frame.payload && frame.payload.type === "block_actions") {
          void Promise.resolve(this.onInteractive(frame.payload)).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.onLog?.(`Slack interactive handler error: ${redactSecretsInText(msg)}`);
          });
        }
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
