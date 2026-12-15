/**
 * Activity log: works out, from one Activity computation to the next, which rows appeared, which left, and whether
 * the human cleared them in this TUI. Pure and clock-free (callers pass `nowMs`), so it is unit-tested directly;
 * `WorkspaceApp` feeds it the rows and records what it returns as `activity.item` analytics events.
 *
 * Row identity: a row is tracked by `activityLogKey(item)` — `group|kind|id`, with Board-thread rows whose id embeds
 * the thread's `updatedAt` (`board:<thread>:<updatedAt>`) normalised to `board:<thread>`. A mention or review row
 * that re-keys because its thread got a new reply is therefore the same row staying on screen, not a clear followed
 * by a new appearance. A row that changes group or kind is a different row (one clears, the other appears).
 *
 * Flapping: a row that goes missing is only reported cleared after `graceMs` without it coming back, so a Board
 * refresh that briefly drops rows logs nothing. `nextFlushAt()` tells the caller when to call `flush()`.
 *
 * Who cleared it: action handlers call `markClearedByYou(keys)` after this TUI answered or read something. A cleared
 * row whose clear keys (`activityClearKeys`) match a mark made within `markTtlMs` is `clearedBy: "you"`; otherwise
 * it left without action here (`"elsewhere"`: the agent moved on, it was answered in the terminal or another TUI…).
 *
 * Privacy: events carry only the kind, group, timings and raw ids that the analytics sanitizer hashes (session,
 * thread, team, row key). Never titles, detail, request text, paths or handles.
 */
import { randomBytes } from "node:crypto";
import type { AnalyticsEventInput } from "../../shared/analytics.js";
import type { ActivityItem } from "./model.js";

export type ActivityLogItem = Pick<
  ActivityItem,
  "id" | "group" | "kind" | "createdAt" | "threadId" | "sessionId" | "target"
>;

export interface ActivityLogEvent {
  stage: "appeared" | "cleared" | "present_at_open";
  group: ActivityItem["group"];
  itemKind: ActivityItem["kind"];
  /** Stable row key (raw; hashed before it is stored). */
  itemKey: string;
  /** When it happened (for `cleared`: when the row was first found missing). */
  atMs: number;
  ageMs?: number;
  visibleMs?: number;
  clearedBy?: "you" | "elsewhere";
  sessionId?: string;
  threadId?: string;
  teamId?: string;
}

export interface ActivityLogTracker {
  /** Diff the current rows against the last call; returns the events to record (empty when nothing changed). */
  update(items: readonly ActivityLogItem[], nowMs: number): ActivityLogEvent[];
  /** Reports rows missing for longer than the grace period. */
  flush(nowMs: number): ActivityLogEvent[];
  /** When `flush` next has something to report, or null. */
  nextFlushAt(): number | null;
  /** This TUI answered/read something: rows matching these clear keys that leave soon after were cleared by you. */
  markClearedByYou(keys: readonly string[], nowMs: number): void;
}

export const ACTIVITY_LOG_GRACE_MS = 5_000;
export const ACTIVITY_LOG_MARK_TTL_MS = 5 * 60_000;
const MAX_REMEMBERED_KEYS = 10_000;

/** Random per-process client id for de-duplicating several open TUIs. Not derived from anything about the user. */
export function newActivityLogClientId(): string {
  return `c_${randomBytes(6).toString("hex")}`;
}

/** `board:<thread>:<updatedAt>` → `board:<thread>`; other ids unchanged. */
export function normaliseActivityId(item: Pick<ActivityLogItem, "id" | "threadId">): string {
  if (item.threadId && item.id.startsWith(`board:${item.threadId}:`)) return `board:${item.threadId}`;
  return item.id;
}

export function activityLogKey(item: Pick<ActivityLogItem, "id" | "threadId" | "group" | "kind">): string {
  return `${item.group}|${item.kind}|${normaliseActivityId(item)}`;
}

/**
 * Marks that count as "you cleared this row". Awaiting rows match their own id (the handler knows it:
 * `interaction:<session>:<id>`, `decision:<thread>`, `work-cleanup:[<host>:]<id>`, `notify-auth:<id>`,
 * `asst-edit:<id>`, `asst-bug:<id>`). NEW FOR YOU rows also match `thread:<thread>`, marked when this TUI reads,
 * replies in or settles that thread.
 */
export function activityClearKeys(item: Pick<ActivityLogItem, "id" | "threadId" | "group">): string[] {
  const keys = [item.id, normaliseActivityId(item)];
  if (item.group === "for_you" && item.threadId) keys.push(`thread:${item.threadId}`);
  return keys;
}

function teamIdOf(target: ActivityLogItem["target"] | undefined): string | undefined {
  if (!target) return undefined;
  if (target.kind === "team") return target.teamId;
  if (target.kind === "session") return teamIdOf(target.returnTo);
  return undefined;
}

interface Tracked {
  item: ActivityLogItem;
  firstSeenAtMs: number;
  createdAtMs: number;
  /** Set while the row is missing but still inside the grace period. */
  missingSinceMs?: number;
}

export function createActivityLogTracker(options: {
  openedAtMs: number;
  graceMs?: number;
  markTtlMs?: number;
}): ActivityLogTracker {
  const graceMs = options.graceMs ?? ACTIVITY_LOG_GRACE_MS;
  const markTtlMs = options.markTtlMs ?? ACTIVITY_LOG_MARK_TTL_MS;
  const tracked = new Map<string, Tracked>();
  const everSeen = new Set<string>();
  const marks = new Map<string, number>();
  let initialised = false;

  const ids = (item: ActivityLogItem) => {
    const teamId = teamIdOf(item.target);
    return {
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(item.threadId ? { threadId: item.threadId } : {}),
      ...(teamId ? { teamId } : {}),
    };
  };
  const ageAt = (createdAtMs: number, atMs: number) =>
    Number.isFinite(createdAtMs) ? Math.max(0, atMs - createdAtMs) : undefined;

  const pruneMarks = (nowMs: number) => {
    for (const [k, at] of marks) if (nowMs - at > markTtlMs) marks.delete(k);
  };

  const flush = (nowMs: number): ActivityLogEvent[] => {
    pruneMarks(nowMs);
    const out: ActivityLogEvent[] = [];
    for (const [key, t] of tracked) {
      if (t.missingSinceMs === undefined || nowMs - t.missingSinceMs < graceMs) continue;
      tracked.delete(key);
      const clearKeys = activityClearKeys(t.item);
      const byYou = clearKeys.some((k) => {
        const at = marks.get(k);
        return at !== undefined && at >= t.firstSeenAtMs - graceMs;
      });
      if (byYou) for (const k of clearKeys) marks.delete(k);
      const ageMs = ageAt(t.createdAtMs, t.missingSinceMs);
      out.push({
        stage: "cleared",
        group: t.item.group,
        itemKind: t.item.kind,
        itemKey: key,
        atMs: t.missingSinceMs,
        ...(ageMs !== undefined ? { ageMs } : {}),
        visibleMs: Math.max(0, t.missingSinceMs - t.firstSeenAtMs),
        clearedBy: byYou ? "you" : "elsewhere",
        ...ids(t.item),
      });
    }
    return out;
  };

  return {
    update(items, nowMs) {
      const out = flush(nowMs);
      const present = new Set<string>();
      for (const item of items) {
        const key = activityLogKey(item);
        if (present.has(key)) continue;
        present.add(key);
        const existing = tracked.get(key);
        if (existing) {
          existing.missingSinceMs = undefined;
          existing.item = item;
          continue;
        }
        const createdAtMs = Date.parse(item.createdAt);
        // Already there when this TUI opened: the first computation, or a row that predates the TUI and only shows
        // up once its data loads (Board threads arrive after the first frame). Never for a row seen before.
        const atOpen =
          !initialised || (!everSeen.has(key) && Number.isFinite(createdAtMs) && createdAtMs < options.openedAtMs);
        tracked.set(key, { item, firstSeenAtMs: nowMs, createdAtMs });
        if (everSeen.size >= MAX_REMEMBERED_KEYS) everSeen.clear();
        everSeen.add(key);
        const ageMs = ageAt(createdAtMs, nowMs);
        out.push({
          stage: atOpen ? "present_at_open" : "appeared",
          group: item.group,
          itemKind: item.kind,
          itemKey: key,
          atMs: nowMs,
          ...(ageMs !== undefined ? { ageMs } : {}),
          ...ids(item),
        });
      }
      for (const [key, t] of tracked) {
        if (!present.has(key) && t.missingSinceMs === undefined) t.missingSinceMs = nowMs;
      }
      initialised = true;
      return out;
    },
    flush,
    nextFlushAt() {
      let next: number | null = null;
      for (const t of tracked.values()) {
        if (t.missingSinceMs === undefined) continue;
        const due = t.missingSinceMs + graceMs;
        if (next === null || due < next) next = due;
      }
      return next;
    },
    markClearedByYou(keys, nowMs) {
      for (const k of keys) if (k) marks.set(k, nowMs);
    },
  };
}

/** The analytics input for one event (the sanitizer hashes the ids and drops anything else). */
export function activityLogEventToAnalytics(
  ev: ActivityLogEvent,
  clientId: string,
): Omit<AnalyticsEventInput, "src" | "ui"> {
  return {
    type: "activity.item",
    ts: new Date(ev.atMs).toISOString(),
    stage: ev.stage,
    group: ev.group,
    itemKind: ev.itemKind,
    itemKey: ev.itemKey,
    anonClientId: clientId,
    ...(ev.ageMs !== undefined ? { ageMs: ev.ageMs } : {}),
    ...(ev.visibleMs !== undefined ? { visibleMs: ev.visibleMs } : {}),
    ...(ev.clearedBy ? { clearedBy: ev.clearedBy } : {}),
    ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
    ...(ev.threadId ? { threadId: ev.threadId } : {}),
    ...(ev.teamId ? { teamId: ev.teamId } : {}),
  };
}
