import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type {
  NotificationLogEntry,
  NotificationPriority,
  NotificationsConfig,
} from "../shared/protocol.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
export const DEFAULT_NOTIFICATIONS_MAX_PER_HOUR = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60_000;
const MAX_RECENT_LOG = 30;

export type NotifyFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; statusText?: string; text?: () => Promise<string> }>;

export type MacosNotifyFn = (params: { title: string; message: string }) => Promise<boolean>;

export function generateNtfyTopic(): string {
  return `hq2-${randomBytes(12).toString("hex")}`;
}

export function normalizeNtfyServer(raw?: string): string {
  const clean = raw?.trim().replace(/\/+$/, "");
  return clean || DEFAULT_NTFY_SERVER;
}

export function normalizeNotificationPriority(raw?: string): NotificationPriority {
  const lower = raw?.trim().toLowerCase();
  if (lower === "low" || lower === "normal" || lower === "high" || lower === "urgent") {
    return lower;
  }
  return "normal";
}

export function mapPriorityToNtfy(priority: NotificationPriority): string {
  switch (priority) {
    case "low":
      return "2";
    case "high":
      return "4";
    case "urgent":
      return "5";
    case "normal":
    default:
      return "3";
  }
}

function sanitizeHeaderValue(value: string): string {
  // HTTP headers must be single-line ASCII-safe without CR/LF/control chars
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, 140);
}

export async function sendNtfyNotification(params: {
  server?: string;
  topic: string;
  token?: string;
  title: string;
  message: string;
  priority: NotificationPriority;
  tags?: string[];
  fetchImpl?: NotifyFetchFn;
}): Promise<void> {
  const topic = params.topic.trim();
  if (!topic) throw new Error("ntfy topic is required.");
  const server = normalizeNtfyServer(params.server);
  const url = `${server}/${encodeURIComponent(topic)}`;
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    Priority: mapPriorityToNtfy(params.priority),
  };
  const safeTitle = sanitizeHeaderValue(params.title);
  if (safeTitle) {
    headers.Title = safeTitle;
  }
  if (params.tags && params.tags.length > 0) {
    headers.Tags = params.tags.join(",");
  }
  if (params.token?.trim()) {
    headers.Authorization = `Bearer ${params.token.trim()}`;
  }

  const doFetch: NotifyFetchFn =
    params.fetchImpl ??
    ((u, init) => fetch(u, init) as Promise<{ ok: boolean; status: number; statusText?: string; text?: () => Promise<string> }>);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref?.();
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers,
      body: params.message,
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = res.text ? (await res.text().catch(() => "")).trim().slice(0, 180) : "";
      throw new Error(
        `ntfy delivery failed (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${detail ? `: ${detail}` : ""})`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

export const defaultMacosNotify: MacosNotifyFn = async ({ title, message }) => {
  if (process.platform !== "darwin") return false;
  try {
    await execFileAsync(
      "osascript",
      [
        "-e",
        "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
        title.slice(0, 120),
        message.replace(/\s+/g, " ").trim().slice(0, 260),
      ],
      { timeout: 5_000 },
    );
    return true;
  } catch {
    return false;
  }
};

export interface NotificationServiceOptions {
  config?: NotificationsConfig;
  fetchImpl?: NotifyFetchFn;
  macosNotifyImpl?: MacosNotifyFn;
  now?: () => number;
}

export class NotificationService {
  private config: NotificationsConfig | undefined;
  private readonly fetchImpl?: NotifyFetchFn;
  private readonly macosNotifyImpl: MacosNotifyFn;
  private readonly now: () => number;
  private readonly sentBySession = new Map<string, number[]>();
  private readonly recentLog: NotificationLogEntry[] = [];

  constructor(opts?: NotificationServiceOptions) {
    this.config = opts?.config;
    this.fetchImpl = opts?.fetchImpl;
    this.macosNotifyImpl = opts?.macosNotifyImpl ?? defaultMacosNotify;
    this.now = opts?.now ?? (() => Date.now());
  }

  setConfig(config?: NotificationsConfig): void {
    this.config = config;
  }

  getConfig(): NotificationsConfig | undefined {
    return this.config;
  }

  isEnabled(): boolean {
    return this.config?.enabled !== false;
  }

  isConfigured(): boolean {
    return this.isEnabled() && Boolean(this.config?.ntfy?.topic?.trim());
  }

  getMaxPerHour(): number {
    const raw = this.config?.rateLimit?.maxPerHour;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : DEFAULT_NOTIFICATIONS_MAX_PER_HOUR;
  }

  isMacosBannerEnabled(): boolean {
    return this.config?.macosBanner !== false && process.platform === "darwin";
  }

  getRecentLog(): NotificationLogEntry[] {
    return [...this.recentLog];
  }

  checkRateLimit(sessionId: string, priority: NotificationPriority): boolean {
    const nowMs = this.now();
    const list = (this.sentBySession.get(sessionId) ?? []).filter(
      (ts) => nowMs - ts <= RATE_LIMIT_WINDOW_MS,
    );
    this.sentBySession.set(sessionId, list);
    const baseCap = this.getMaxPerHour();
    const effectiveCap = priority === "urgent" ? Math.max(baseCap * 2, 10) : baseCap;
    return list.length < effectiveCap;
  }

  async deliver(params: {
    senderSessionId?: string;
    senderLabel: string;
    title?: string;
    message: string;
    priority: NotificationPriority;
  }): Promise<{ entry: NotificationLogEntry }> {
    const ntfy = this.config?.ntfy;
    if (!this.isConfigured() || !ntfy?.topic?.trim()) {
      throw new Error("Notifications are not configured. Run `hq2 notify setup` first.");
    }

    const cleanMessage = params.message.trim();
    if (!cleanMessage) {
      throw new Error("Notification message cannot be empty.");
    }

    const fullTitle = params.title?.trim()
      ? `[${params.senderLabel}] ${params.title.trim()}`
      : `[hq2] ${params.senderLabel}`;

    const tags =
      params.priority === "urgent"
        ? ["rotating_light", "hq2"]
        : params.priority === "high"
          ? ["bell", "hq2"]
          : ["speech_balloon", "hq2"];

    await sendNtfyNotification({
      server: ntfy.server,
      topic: ntfy.topic,
      token: ntfy.token,
      title: fullTitle,
      message: cleanMessage,
      priority: params.priority,
      tags,
      fetchImpl: this.fetchImpl,
    });

    let macosDelivered = false;
    if (this.config?.macosBanner !== false) {
      macosDelivered = await this.macosNotifyImpl({
        title: fullTitle,
        message: cleanMessage,
      });
    }

    const nowMs = this.now();
    if (params.senderSessionId) {
      const list = (this.sentBySession.get(params.senderSessionId) ?? []).filter(
        (ts) => nowMs - ts <= RATE_LIMIT_WINDOW_MS,
      );
      list.push(nowMs);
      this.sentBySession.set(params.senderSessionId, list);
    }

    const entry: NotificationLogEntry = {
      id: randomUUID(),
      senderSessionId: params.senderSessionId,
      senderLabel: params.senderLabel,
      title: fullTitle,
      message: cleanMessage,
      priority: params.priority,
      provider: "ntfy",
      macosDelivered,
      sentAt: new Date(nowMs).toISOString(),
    };
    this.recentLog.unshift(entry);
    if (this.recentLog.length > MAX_RECENT_LOG) {
      this.recentLog.length = MAX_RECENT_LOG;
    }

    return { entry };
  }
}
