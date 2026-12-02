import type {
  DeferredQuotaContext,
  HarnessId,
  HarnessQuotaState,
  QuotaConfig,
  QuotaSignal,
} from "../shared/protocol.js";

export const DEFAULT_QUOTA_WARNING_THRESHOLD_PCT = 90;
export const DEFAULT_QUOTA_RESET_BUFFER_SECONDS = 30;
const FALLBACK_BACKOFF_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const RETRY_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
export const MAX_POST_RESET_RETRIES = 3;

export function harnessQuotaKey(host: string, harness: HarnessId): string {
  return `${host}:${harness}`;
}

/**
 * Formats a human-readable countdown (e.g. `1h22m`, `14m`, `<1m`) from `nowMs` to `resetsAtIso`.
 */
export function formatQuotaCountdown(resetsAtIso: string | undefined, nowMs = Date.now()): string {
  if (!resetsAtIso) return "unknown";
  const target = Date.parse(resetsAtIso);
  if (!Number.isFinite(target)) return "unknown";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "now";
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 60) return "<1m";
  const totalMin = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/**
 * Formats a concise `HH:MM` UTC/local clock representation for status labels and notices.
 */
export function formatQuotaResetClock(resetsAtIso: string | undefined): string {
  if (!resetsAtIso) return "";
  const d = new Date(resetsAtIso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Parses relative reset durations such as:
 * - `Resets in 1h22m2s` / `Resets in 51m27s` / `Resets in 54s`
 * - `try again in 2 hours 15 minutes` / `retry after 120 seconds`
 * - `in 1d 3h`
 */
export function parseResetDurationMs(text: string): number | null {
  const clean = text.trim();
  if (!clean) return null;

  // Prefer phrases anchored by reset/retry/try-again/wait keywords
  const anchored =
    /(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|available\s+in|wait)\s+([0-9]+(?:\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?:\s*,?\s*(?:and\s+)?[0-9]+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?))*))/i.exec(
      clean,
    );
  const segment = anchored?.[1] ?? clean;

  // Match explicit compound/unit tokens (e.g. `1h22m2s`, `45m`, `2 hours 10 min`)
  const tokenRe =
    /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?=$|[^a-zA-Z])/gi;
  let totalMs = 0;
  let matchedAny = false;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(segment)) !== null) {
    const val = Number.parseInt(m[1]!, 10);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = m[2]!.toLowerCase();
    matchedAny = true;
    if (unit.startsWith("d")) totalMs += val * 86_400_000;
    else if (unit.startsWith("h")) totalMs += val * 3_600_000;
    else if (unit.startsWith("m")) totalMs += val * 60_000;
    else if (unit.startsWith("s")) totalMs += val * 1_000;
  }

  return matchedAny && totalMs > 0 ? totalMs : null;
}

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

/**
 * Parses a reset timestamp from harness text (relative duration, ISO timestamp,
 * or wall-clock time like `resets 5pm (UTC)` / `resets at 22:30` / `resets Dec 3 at 9am`).
 */
export function parseResetAtMs(
  text: string,
  nowMs = Date.now(),
): { resetsAtMs: number; confidence: "exact" | "fallback" } | null {
  if (!text.trim()) return null;

  // 1. Relative duration (`Resets in 1h22m2s`, `try again in 45m`, etc.)
  const durationMs = parseResetDurationMs(text);
  if (durationMs !== null) {
    return { resetsAtMs: nowMs + durationMs, confidence: "exact" };
  }

  // 2. ISO-8601 timestamp (`2026-12-02T14:30:00Z`)
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
    text,
  );
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed)) {
      return { resetsAtMs: parsed, confidence: "exact" };
    }
  }

  // 3. Month + day + optional clock time (`resets Dec 3 at 9am (UTC)`, `resets Dec 3, 14:30`)
  const monthDayMatch =
    /(?:resets?|try\s+again|available|until)\s+(?:on\s+|at\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:(?:st|nd|rd|th))?(?:\s*,?\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?(?:\s*\(?(UTC|GMT)\)?)?/i.exec(
      text,
    );
  if (monthDayMatch?.[1] && monthDayMatch[2]) {
    const month = MONTH_MAP[monthDayMatch[1].toLowerCase()];
    const day = Number.parseInt(monthDayMatch[2], 10);
    if (month !== undefined && day >= 1 && day <= 31) {
      let hour = monthDayMatch[3] ? Number.parseInt(monthDayMatch[3], 10) : 0;
      const minute = monthDayMatch[4] ? Number.parseInt(monthDayMatch[4], 10) : 0;
      const ampm = monthDayMatch[5]?.toLowerCase();
      if (ampm === "pm" && hour < 12) hour += 12;
      if (ampm === "am" && hour === 12) hour = 0;
      const isUtc = Boolean(monthDayMatch[6]);
      const now = new Date(nowMs);
      const year = isUtc ? now.getUTCFullYear() : now.getFullYear();
      let candidate = isUtc
        ? Date.UTC(year, month, day, hour, minute, 0, 0)
        : new Date(year, month, day, hour, minute, 0, 0).getTime();
      if (candidate <= nowMs - 60_000) {
        candidate = isUtc
          ? Date.UTC(year + 1, month, day, hour, minute, 0, 0)
          : new Date(year + 1, month, day, hour, minute, 0, 0).getTime();
      }
      return { resetsAtMs: candidate, confidence: "exact" };
    }
  }

  // 4. Clock time (`resets 5pm (UTC)`, `resets at 5:30pm`, `try again at 22:30 UTC`)
  const clockMatch =
    /(?:resets?|try\s+again|available|until)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?(UTC|GMT)\)?)?/i.exec(
      text,
    );
  if (clockMatch?.[1] && (clockMatch[2] || clockMatch[3])) {
    let hour = Number.parseInt(clockMatch[1], 10);
    const minute = clockMatch[2] ? Number.parseInt(clockMatch[2], 10) : 0;
    const ampm = clockMatch[3]?.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const isUtc = Boolean(clockMatch[4]);
      const now = new Date(nowMs);
      let candidate = isUtc
        ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0)
        : new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0).getTime();
      if (candidate <= nowMs) {
        candidate += 86_400_000;
      }
      return { resetsAtMs: candidate, confidence: "exact" };
    }
  }

  return null;
}

/**
 * Normalizes a numeric epoch (seconds or milliseconds) into an ISO string.
 */
export function normalizeEpochToIso(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && /^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeEpochToIso(asNum);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  // Epoch seconds are ~1.7e9; epoch ms are ~1.7e12
  const ms = raw < 1e11 ? raw * 1000 : raw;
  return new Date(ms).toISOString();
}

const SYNTHETIC_ASSISTANT_QUOTA_PATTERNS: RegExp[] = [
  /^\s*(?:⚠\s*)?individual\s+quota\s+reached\b/i,
  /^\s*(?:⚠\s*)?you['’]ve\s+hit\s+your\s+(?:usage\s+)?limit\b/i,
  /^\s*(?:⚠\s*)?(?:\d+-hour|daily|weekly|monthly|session)\s+limit\s+reached\b/i,
  /^\s*(?:⚠\s*)?(?:usage|rate)\s+limit\s+(?:reached|exceeded)\b/i,
  /^\s*(?:⚠\s*)?quota\s+(?:exceeded|exhausted|reached)\b/i,
  /^\s*(?:⚠\s*)?out\s+of\s+(?:extra\s+)?usage\b/i,
];

const ERROR_QUOTA_PATTERNS: RegExp[] = [
  /\bindividual\s+quota\s+reached\b/i,
  /\bquota\s+(?:exceeded|exhausted|reached|limit)\b/i,
  /\bresource[_\s-]?exhausted\b/i,
  /\busage[_\s-]?limit(?:_exceeded|\s+reached|\s+exceeded)?\b/i,
  /\busageLimitExceeded\b/,
  /\brate[_\s-]?limit(?:_error|_exceeded|\s+reached|\s+exceeded)?\b/i,
  /\byou['’]ve\s+hit\s+your\s+(?:usage\s+)?limit\b/i,
  /\b(?:5-hour|daily|weekly)\s+limit\s+reached\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b(?:http\s*|status(?:\s+code)?\s*[:=]?\s*)429\b/i,
];

/**
 * Detects a quota exhaustion signal from harness text.
 * When `fromAssistantText` is true, applies strict anchored patterns + short-length check
 * so normal agent prose discussing quotas or rate limits never false-triggers.
 */
export function detectQuotaSignalFromText(
  harness: HarnessId,
  text: string,
  options?: { nowMs?: number; fromAssistantText?: boolean },
): QuotaSignal | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const nowMs = options?.nowMs ?? Date.now();

  if (options?.fromAssistantText) {
    // Synthetic harness quota banners (like agy ACP's `⚠ Individual quota reached...`) are short single-block notices.
    if (trimmed.length > 500) return null;
    const matched = SYNTHETIC_ASSISTANT_QUOTA_PATTERNS.some((re) => re.test(trimmed));
    if (!matched) return null;
  } else {
    const matched = ERROR_QUOTA_PATTERNS.some((re) => re.test(trimmed));
    if (!matched) return null;
  }

  const parsedReset = parseResetAtMs(trimmed, nowMs);
  return {
    severity: "exhausted",
    harness,
    resetsAt: parsedReset ? new Date(parsedReset.resetsAtMs).toISOString() : undefined,
    resetConfidence: parsedReset?.confidence ?? "fallback",
    message: trimmed.slice(0, 320),
  };
}

/**
 * Parses Claude Code stream-json `rate_limit_event` frames into proactive warning or exhausted signals.
 */
export function parseClaudeRateLimitEvent(
  obj: Record<string, unknown>,
  warningThresholdPct = DEFAULT_QUOTA_WARNING_THRESHOLD_PCT,
): QuotaSignal | null {
  if (obj.type !== "rate_limit_event") return null;
  const info = (obj.rate_limit_info as Record<string, unknown> | undefined) ?? obj;
  const status = typeof info.status === "string" ? info.status.toLowerCase() : "";
  const rawUtil =
    typeof info.utilization === "number"
      ? info.utilization
      : typeof info.utilization_pct === "number"
        ? info.utilization_pct
        : undefined;
  const utilizationPct =
    rawUtil !== undefined
      ? rawUtil <= 1
        ? Math.round(rawUtil * 100)
        : Math.round(rawUtil)
      : undefined;
  const resetsAt = normalizeEpochToIso(info.resetsAt ?? info.resets_at);
  const window =
    typeof info.rateLimitType === "string"
      ? info.rateLimitType
      : typeof info.rate_limit_type === "string"
        ? info.rate_limit_type
        : undefined;

  if (status === "rejected" || status === "blocked" || status === "exhausted") {
    return {
      severity: "exhausted",
      harness: "claude",
      resetsAt,
      resetConfidence: resetsAt ? "exact" : "fallback",
      utilizationPct: utilizationPct ?? 100,
      window,
      message: `Claude rate limit reached${window ? ` (${window})` : ""}${resetsAt ? `, resets at ${formatQuotaResetClock(resetsAt)}` : ""}`,
    };
  }

  if (
    status === "allowed_warning" ||
    (utilizationPct !== undefined && utilizationPct >= warningThresholdPct)
  ) {
    return {
      severity: "warning",
      harness: "claude",
      resetsAt,
      resetConfidence: resetsAt ? "exact" : undefined,
      utilizationPct,
      window,
      message: `Claude approaching quota${utilizationPct !== undefined ? ` (${utilizationPct}%)` : ""}${window ? ` [${window}]` : ""}`,
    };
  }

  return null;
}

/**
 * Parses Codex app-server `account/rateLimits/updated` notifications into proactive warning or exhausted signals.
 */
export function parseCodexRateLimitsUpdate(
  params: Record<string, unknown>,
  warningThresholdPct = DEFAULT_QUOTA_WARNING_THRESHOLD_PCT,
): QuotaSignal | null {
  const rl = (params.rateLimits as Record<string, unknown> | undefined) ?? params;
  const candidates: Array<{ label: string; bucket: Record<string, unknown> }> = [];
  if (rl.primary && typeof rl.primary === "object") {
    candidates.push({ label: "primary", bucket: rl.primary as Record<string, unknown> });
  }
  if (rl.secondary && typeof rl.secondary === "object") {
    candidates.push({ label: "secondary", bucket: rl.secondary as Record<string, unknown> });
  }
  if (candidates.length === 0) return null;

  let highest: {
    label: string;
    usedPercent: number;
    resetsAt?: string;
  } | null = null;

  for (const { label, bucket } of candidates) {
    const rawPct =
      typeof bucket.usedPercent === "number"
        ? bucket.usedPercent
        : typeof bucket.used_percent === "number"
          ? bucket.used_percent
          : undefined;
    if (rawPct === undefined || !Number.isFinite(rawPct)) continue;
    const usedPercent = Math.round(rawPct);
    const resetsAt = normalizeEpochToIso(bucket.resetsAt ?? bucket.resets_at);
    if (!highest || usedPercent > highest.usedPercent) {
      highest = { label, usedPercent, resetsAt };
    }
  }

  if (!highest) return null;

  if (highest.usedPercent >= 100) {
    return {
      severity: "exhausted",
      harness: "codex",
      resetsAt: highest.resetsAt,
      resetConfidence: highest.resetsAt ? "exact" : "fallback",
      utilizationPct: highest.usedPercent,
      window: highest.label,
      message: `Codex usage limit reached (${highest.label}, ${highest.usedPercent}%)`,
    };
  }

  if (highest.usedPercent >= warningThresholdPct) {
    return {
      severity: "warning",
      harness: "codex",
      resetsAt: highest.resetsAt,
      resetConfidence: highest.resetsAt ? "exact" : undefined,
      utilizationPct: highest.usedPercent,
      window: highest.label,
      message: `Codex approaching usage limit (${highest.label}, ${highest.usedPercent}%)`,
    };
  }

  return null;
}

export interface QuotaManagerOptions {
  config?: QuotaConfig;
  now?: () => number;
  onResetReady: (host: string, harness: HarnessId, state: HarnessQuotaState) => void | Promise<void>;
  onStateChanged?: () => void;
}

export interface RecordQuotaResult {
  state: HarnessQuotaState;
  transitionedToExhausted: boolean;
  transitionedToWarning: boolean;
  /** True when the caller still needs to notify `dedupeKey` for this reset window. */
  shouldNotify: boolean;
  dedupeKey: string;
}

/**
 * Tracks shared per-(host, harness) quota states, preserves deferred session context,
 * deduplicates team channel notices per reset window, and schedules persistent post-reset timers.
 */
export class QuotaManager {
  private readonly quotas = new Map<string, HarnessQuotaState>();
  private readonly deferred = new Map<string, DeferredQuotaContext>();
  private readonly resetTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private config: QuotaConfig;

  constructor(private readonly opts: QuotaManagerOptions) {
    this.config = opts.config ?? {};
    this.now = opts.now ?? (() => Date.now());
  }

  setConfig(config?: QuotaConfig): void {
    this.config = config ?? {};
  }

  isEnabled(): boolean {
    return this.config.enabled !== false;
  }

  getWarningThresholdPct(): number {
    return this.config.warningThresholdPct ?? DEFAULT_QUOTA_WARNING_THRESHOLD_PCT;
  }

  getResetBufferMs(): number {
    const sec = this.config.resetBufferSeconds ?? DEFAULT_QUOTA_RESET_BUFFER_SECONDS;
    return Math.max(0, sec) * 1000;
  }

  shouldNotifyTeamChannel(): boolean {
    return this.config.notifyTeamChannel !== false;
  }

  shouldAutoResumeOnReset(): boolean {
    return this.config.autoResumeOnReset !== false;
  }

  loadState(
    persistedQuotas?: Record<string, HarnessQuotaState>,
    persistedDeferred?: Record<string, DeferredQuotaContext>,
  ): void {
    this.dispose();
    this.quotas.clear();
    this.deferred.clear();
    if (persistedQuotas) {
      for (const [key, st] of Object.entries(persistedQuotas)) {
        if (st && typeof st.host === "string" && typeof st.harness === "string") {
          this.quotas.set(key, {
            ...st,
            notifiedKeys: st.notifiedKeys ? [...st.notifiedKeys] : [],
          });
        }
      }
    }
    if (persistedDeferred) {
      for (const [sid, ctx] of Object.entries(persistedDeferred)) {
        if (ctx && typeof ctx.sessionId === "string") {
          this.deferred.set(sid, {
            ...ctx,
            deferredNotes: ctx.deferredNotes ? [...ctx.deferredNotes] : undefined,
          });
        }
      }
    }
  }

  /**
   * Re-arms reset timers for any persisted `exhausted` harnesses on daemon boot.
   * Harnesses whose `resetsAt` already passed while `hq2d` was down fire shortly after boot.
   */
  armTimersOnBoot(): void {
    if (!this.isEnabled() || !this.shouldAutoResumeOnReset()) return;
    for (const state of this.quotas.values()) {
      if (state.state === "exhausted") {
        this.scheduleResetTimer(state.host, state.harness);
      }
    }
  }

  exportState(): {
    harnessQuotas?: Record<string, HarnessQuotaState>;
    deferredQuotaContext?: Record<string, DeferredQuotaContext>;
  } {
    const qObj: Record<string, HarnessQuotaState> = {};
    for (const [k, v] of this.quotas.entries()) {
      if (v.state !== "ok") {
        qObj[k] = {
          ...v,
          notifiedKeys: v.notifiedKeys ? [...v.notifiedKeys] : undefined,
        };
      }
    }
    const dObj: Record<string, DeferredQuotaContext> = {};
    for (const [k, v] of this.deferred.entries()) {
      dObj[k] = {
        ...v,
        deferredNotes: v.deferredNotes ? [...v.deferredNotes] : undefined,
      };
    }
    return {
      harnessQuotas: Object.keys(qObj).length > 0 ? qObj : undefined,
      deferredQuotaContext: Object.keys(dObj).length > 0 ? dObj : undefined,
    };
  }

  getState(host: string, harness: HarnessId): HarnessQuotaState | undefined {
    return this.quotas.get(harnessQuotaKey(host, harness));
  }

  getAllStates(): Record<string, HarnessQuotaState> {
    const out: Record<string, HarnessQuotaState> = {};
    for (const [k, v] of this.quotas.entries()) {
      out[k] = { ...v };
    }
    return out;
  }

  isExhausted(host: string, harness: HarnessId): boolean {
    if (!this.isEnabled()) return false;
    const st = this.quotas.get(harnessQuotaKey(host, harness));
    return st?.state === "exhausted";
  }

  isWarning(host: string, harness: HarnessId): boolean {
    if (!this.isEnabled()) return false;
    const st = this.quotas.get(harnessQuotaKey(host, harness));
    return st?.state === "warning";
  }

  /**
   * Computes a stable reset-window bucket identifier (~5-minute granularity) so repeated
   * countdown messages (`Resets in 1h22m2s`, `1h21m59s`, ...) map to the same dedupe window.
   */
  private resetWindowToken(resetsAtIso: string | undefined): string {
    if (!resetsAtIso) return "unknown";
    const ms = Date.parse(resetsAtIso);
    if (!Number.isFinite(ms)) return "unknown";
    return String(Math.round(ms / (5 * 60_000)));
  }

  recordSignal(params: {
    host: string;
    harness: HarnessId;
    sessionId: string;
    teamId?: string;
    signal: QuotaSignal;
    isPostResetProbe?: boolean;
    priorState?: HarnessQuotaState;
  }): RecordQuotaResult {
    const key = harnessQuotaKey(params.host, params.harness);
    const prev = this.quotas.get(key) ?? params.priorState;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const wasExhausted = prev?.state === "exhausted";
    const wasWarning = prev?.state === "warning";

    // Never downgrade an active `exhausted` state back to `warning` before reset
    const effectiveSeverity: "warning" | "exhausted" =
      wasExhausted && params.signal.severity === "warning" ? "exhausted" : params.signal.severity;

    let retryCount = prev?.retryCount ?? 0;
    if (effectiveSeverity === "exhausted" && params.isPostResetProbe) {
      retryCount += 1;
    }

    let resetsAt = params.signal.resetsAt ?? prev?.resetsAt;
    let resetConfidence: "exact" | "fallback" | undefined =
      params.signal.resetsAt ? (params.signal.resetConfidence ?? "exact") : prev?.resetConfidence;

    if (effectiveSeverity === "exhausted") {
      const parsedMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
      if (!Number.isFinite(parsedMs) || parsedMs <= nowMs) {
        const table = params.isPostResetProbe ? RETRY_BACKOFF_MS : FALLBACK_BACKOFF_MS;
        const backoff = table[Math.min(retryCount, table.length - 1)]!;
        resetsAt = new Date(nowMs + backoff).toISOString();
        resetConfidence = "fallback";
      }
    }

    const next: HarnessQuotaState = {
      host: params.host,
      harness: params.harness,
      state: effectiveSeverity,
      utilizationPct: params.signal.utilizationPct ?? prev?.utilizationPct,
      window: params.signal.window ?? prev?.window,
      resetsAt,
      resetConfidence,
      detectedAt: wasExhausted ? (prev?.detectedAt ?? nowIso) : nowIso,
      sourceSessionId: params.sessionId,
      rawMessage: params.signal.message,
      retryCount,
      notifiedKeys: prev?.notifiedKeys ? [...prev.notifiedKeys] : [],
    };

    this.quotas.set(key, next);

    if (effectiveSeverity === "exhausted" && this.isEnabled() && this.shouldAutoResumeOnReset()) {
      if (retryCount <= MAX_POST_RESET_RETRIES) {
        this.scheduleResetTimer(params.host, params.harness);
      }
    }

    const windowToken = this.resetWindowToken(resetsAt);
    const scopeId = params.teamId ?? "standalone";
    const dedupeKey = `${effectiveSeverity}:${scopeId}:${params.sessionId}:${windowToken}`;
    const alreadyNotified = next.notifiedKeys?.includes(dedupeKey) ?? false;

    this.opts.onStateChanged?.();

    return {
      state: next,
      transitionedToExhausted: effectiveSeverity === "exhausted" && !wasExhausted,
      transitionedToWarning: effectiveSeverity === "warning" && !wasWarning && !wasExhausted,
      shouldNotify: !alreadyNotified,
      dedupeKey,
    };
  }

  hasNotified(host: string, harness: HarnessId, dedupeKey: string): boolean {
    const st = this.quotas.get(harnessQuotaKey(host, harness));
    return st?.notifiedKeys?.includes(dedupeKey) ?? false;
  }

  markNotified(host: string, harness: HarnessId, dedupeKey: string): void {
    const st = this.quotas.get(harnessQuotaKey(host, harness));
    if (!st) return;
    if (!st.notifiedKeys) st.notifiedKeys = [];
    if (!st.notifiedKeys.includes(dedupeKey)) {
      st.notifiedKeys.push(dedupeKey);
      if (st.notifiedKeys.length > 64) {
        st.notifiedKeys = st.notifiedKeys.slice(-64);
      }
      this.opts.onStateChanged?.();
    }
  }

  saveDeferred(sessionId: string, patch: Partial<DeferredQuotaContext> & { harness: HarnessId }): DeferredQuotaContext {
    const prev = this.deferred.get(sessionId);
    const mergedNotes = [
      ...(prev?.deferredNotes ?? []),
      ...(patch.deferredNotes ?? []),
    ].slice(-12);
    const next: DeferredQuotaContext = {
      sessionId,
      harness: patch.harness,
      pausedAt: prev?.pausedAt ?? patch.pausedAt ?? new Date(this.now()).toISOString(),
      resetsAt: patch.resetsAt ?? prev?.resetsAt,
      interruptedPrompt: prev?.interruptedPrompt ?? patch.interruptedPrompt,
      originThreadId: prev?.originThreadId ?? patch.originThreadId,
      handoffChannel: patch.handoffChannel ?? prev?.handoffChannel,
      handoffThreadId: patch.handoffThreadId ?? prev?.handoffThreadId,
      deferredNotes: mergedNotes.length > 0 ? mergedNotes : undefined,
    };
    this.deferred.set(sessionId, next);
    this.opts.onStateChanged?.();
    return next;
  }

  getDeferred(sessionId: string): DeferredQuotaContext | undefined {
    return this.deferred.get(sessionId);
  }

  getAllDeferred(): Record<string, DeferredQuotaContext> {
    const out: Record<string, DeferredQuotaContext> = {};
    for (const [k, v] of this.deferred.entries()) {
      out[k] = {
        ...v,
        deferredNotes: v.deferredNotes ? [...v.deferredNotes] : undefined,
      };
    }
    return out;
  }

  takeDeferred(sessionId: string): DeferredQuotaContext | undefined {
    const existing = this.deferred.get(sessionId);
    if (existing) {
      this.deferred.delete(sessionId);
      this.opts.onStateChanged?.();
    }
    return existing;
  }

  clearDeferred(sessionId: string): void {
    if (this.deferred.delete(sessionId)) {
      this.opts.onStateChanged?.();
    }
  }

  /**
   * Marks a `(host, harness)` bucket healthy again (called on successful post-reset turn or manual `hq2 quota clear`).
   */
  clearHarness(host: string, harness: HarnessId): boolean {
    const key = harnessQuotaKey(host, harness);
    this.clearResetTimer(key);
    const existed = this.quotas.delete(key);
    if (existed) {
      this.opts.onStateChanged?.();
    }
    return existed;
  }

  scheduleResetTimer(host: string, harness: HarnessId): void {
    const key = harnessQuotaKey(host, harness);
    this.clearResetTimer(key);
    const st = this.quotas.get(key);
    if (!st || st.state !== "exhausted") return;

    const nowMs = this.now();
    const targetMs = st.resetsAt ? Date.parse(st.resetsAt) : Number.NaN;
    const bufferMs = this.getResetBufferMs();
    const delayMs = Number.isFinite(targetMs)
      ? Math.max(1_000, targetMs + bufferMs - nowMs)
      : FALLBACK_BACKOFF_MS[0];

    // Clamp single setTimeout to Node's 32-bit signed int limit (~24.8 days)
    const safeDelay = Math.min(delayMs, 2_147_000_000);
    const timer = setTimeout(() => {
      this.resetTimers.delete(key);
      const current = this.quotas.get(key);
      if (!current || current.state !== "exhausted") return;
      if (Number.isFinite(targetMs) && this.now() < targetMs + bufferMs - 500) {
        this.scheduleResetTimer(host, harness);
        return;
      }
      void this.opts.onResetReady(host, harness, { ...current });
    }, safeDelay);
    timer.unref?.();
    this.resetTimers.set(key, timer);
  }

  private clearResetTimer(key: string): void {
    const existing = this.resetTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.resetTimers.delete(key);
    }
  }

  dispose(): void {
    for (const timer of this.resetTimers.values()) {
      clearTimeout(timer);
    }
    this.resetTimers.clear();
  }
}
