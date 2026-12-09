import type { HarnessId, HarnessQuotaState } from "./protocol.js";

export function normalizeQuotaBucket(bucket?: string): string | undefined {
  const clean = bucket?.trim().toLowerCase();
  if (!clean || clean === "general" || clean === "default" || clean === "all") return undefined;
  return clean;
}

export function harnessQuotaKey(host: string, harness: HarnessId, bucket?: string): string {
  const norm = normalizeQuotaBucket(bucket);
  return norm ? `${host}:${harness}:${norm}` : `${host}:${harness}`;
}

export function formatQuotaHarnessLabel(harness: HarnessId, bucket?: string): string {
  const norm = normalizeQuotaBucket(bucket);
  return norm ? `${harness} (${norm})` : harness;
}

/**
 * Infers a model-specific quota bucket from a harness rate-limit window identifier or error text.
 * Returns `undefined` when the quota applies to the general/shared harness subscription.
 *
 * Specifically, Anthropic Claude enforces separate model-specific buckets alongside the general
 * `five_hour` / `seven_day` limits:
 * - `seven_day_overage_included` (and `seven_day_fable`) -> `"fable"`
 * - `seven_day_opus` -> `"opus"`
 * - `seven_day_sonnet` -> `"sonnet"`
 */
export function inferQuotaBucketFromWindow(
  harness: HarnessId,
  window?: string,
  message?: string,
): string | undefined {
  if (harness !== "claude") return undefined;
  const win = window?.trim().toLowerCase();
  if (win) {
    if (win === "seven_day_overage_included" || win === "seven_day_fable" || /\bfable\b/.test(win)) {
      return "fable";
    }
    if (win === "seven_day_opus" || /\bopus\b/.test(win)) {
      return "opus";
    }
    if (win === "seven_day_sonnet" || /\bsonnet\b/.test(win)) {
      return "sonnet";
    }
    if (win === "seven_day_haiku" || /\bhaiku\b/.test(win)) {
      return "haiku";
    }
    // Explicit general windows (`five_hour`, `seven_day`, `overage`) apply to all Claude models
    if (win === "five_hour" || win === "seven_day" || win === "overage") {
      return undefined;
    }
  }
  const msg = message?.trim();
  if (msg) {
    if (/\bfable\s+(?:usage\s+|rate\s+)?limit\b/i.test(msg) || /\[seven_day_overage_included\]/i.test(msg)) {
      return "fable";
    }
    if (/\bopus\s+(?:usage\s+|rate\s+)?limit\b/i.test(msg) || /\[seven_day_opus\]/i.test(msg)) {
      return "opus";
    }
    if (/\bsonnet\s+(?:usage\s+|rate\s+)?limit\b/i.test(msg) || /\[seven_day_sonnet\]/i.test(msg)) {
      return "sonnet";
    }
  }
  return undefined;
}

/**
 * Infers which model-specific quota bucket an active session model belongs to.
 */
export function inferModelQuotaBucket(harness: HarnessId, model?: string): string | undefined {
  if (harness !== "claude" || !model) return undefined;
  const lower = model.trim().toLowerCase();
  if (!lower) return undefined;
  if (/\bfable\b/.test(lower)) return "fable";
  if (/\bopus\b/.test(lower)) return "opus";
  if (/\bsonnet\b/.test(lower)) return "sonnet";
  if (/\bhaiku\b/.test(lower)) return "haiku";
  return undefined;
}

export interface QuotaSessionRef {
  host: string;
  harness: HarnessId;
  model?: string;
  settings?: { model?: string };
}

/**
 * Returns true if `quota` applies to `session`.
 * - General buckets (`!quota.bucket`) apply to every session on that `(host, harness)`.
 * - Model-specific buckets (e.g. `bucket: "fable"`) apply ONLY to sessions running that model family.
 */
export function doesQuotaStateApplyToSession(
  quota: Pick<HarnessQuotaState, "host" | "harness" | "bucket">,
  session: QuotaSessionRef,
): boolean {
  if (quota.host !== session.host || quota.harness !== session.harness) return false;
  const qBucket = normalizeQuotaBucket(quota.bucket);
  if (!qBucket) return true;
  const sessionModel = session.model ?? session.settings?.model;
  return inferModelQuotaBucket(session.harness, sessionModel) === qBucket;
}

export function compareQuotaSeverity(a: HarnessQuotaState, b: HarnessQuotaState): number {
  const rank = (s: HarnessQuotaState["state"]) => (s === "exhausted" ? 2 : s === "warning" ? 1 : 0);
  const rd = rank(a.state) - rank(b.state);
  if (rd !== 0) return rd;
  if (a.state === "exhausted") {
    const aMs = a.resetsAt ? Date.parse(a.resetsAt) : 0;
    const bMs = b.resetsAt ? Date.parse(b.resetsAt) : 0;
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  }
  const aPct = a.utilizationPct ?? -1;
  const bPct = b.utilizationPct ?? -1;
  return aPct - bPct;
}

/**
 * Resolves the highest-severity quota state applicable to `session` from a `harnessQuotas` map.
 * Checks both the general `(host, harness)` bucket and any model-specific bucket matching the session's model.
 */
export function resolveEffectiveQuotaForSession(
  quotas: Record<string, HarnessQuotaState> | undefined,
  session: QuotaSessionRef,
): HarnessQuotaState | undefined {
  if (!quotas) return undefined;
  const candidates: HarnessQuotaState[] = [];
  const general = quotas[harnessQuotaKey(session.host, session.harness)];
  if (general && general.state !== "ok" && doesQuotaStateApplyToSession(general, session)) {
    candidates.push(general);
  }
  const modelBucket = inferModelQuotaBucket(session.harness, session.model ?? session.settings?.model);
  if (modelBucket) {
    const specific = quotas[harnessQuotaKey(session.host, session.harness, modelBucket)];
    if (specific && specific.state !== "ok" && doesQuotaStateApplyToSession(specific, session)) {
      candidates.push(specific);
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => compareQuotaSeverity(b, a));
  return candidates[0];
}

/**
 * Returns true when `session` is covered by a confirmed `exhausted` quota bucket (general or matching model bucket).
 * A `warning` state leaves the session eligible (returns false).
 */
export function isQuotaExhaustedForSession(
  quotas: Record<string, HarnessQuotaState> | undefined,
  session: QuotaSessionRef,
): boolean {
  return resolveEffectiveQuotaForSession(quotas, session)?.state === "exhausted";
}

/**
 * Returns true when a post-reset recovery probe is currently in flight for any quota bucket
 * matching `session` (either the general `(host, harness)` bucket or the session's model-specific bucket).
 */
export function isQuotaProbingForSession(
  probingQuotaKeys: ReadonlySet<string> | readonly string[] | undefined,
  session: QuotaSessionRef,
): boolean {
  if (!probingQuotaKeys) return false;
  const hasKey = (k: string) =>
    probingQuotaKeys instanceof Set ? probingQuotaKeys.has(k) : (probingQuotaKeys as readonly string[]).includes(k);
  if (hasKey(harnessQuotaKey(session.host, session.harness))) return true;
  const modelBucket = inferModelQuotaBucket(session.harness, session.model ?? session.settings?.model);
  if (modelBucket && hasKey(harnessQuotaKey(session.host, session.harness, modelBucket))) {
    return true;
  }
  return false;
}
