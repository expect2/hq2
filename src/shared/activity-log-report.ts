/**
 * `hq2 analytics activity` (alias `hq2 activity-log`): which Activity rows appeared, what cleared them and how long
 * they stayed, built from the local `activity.item` analytics events.
 *
 * Several TUIs open at once each log the same row. Events are merged into episodes per row (`anonItemId`): an
 * episode opens with the first `appeared`/`present_at_open` from any client and closes with the first `cleared`;
 * further `cleared` events for the same row within `MERGE_WINDOW_MS` join that episode (any "you" wins, the longest
 * visible time wins). A row that comes back later is a new episode.
 */
import {
  type AnalyticsActivityKind,
  type AnalyticsEvent,
  computePercentile,
  getAnalyticsStatus,
  readAnalyticsEvents,
} from "./analytics.js";
import { getHq2Home } from "./paths.js";

type ActivityEvent = Extract<AnalyticsEvent, { type: "activity.item" }>;

const MERGE_WINDOW_MS = 60_000;

export interface ActivityKindSummary {
  kind: AnalyticsActivityKind;
  group: "awaiting" | "for_you";
  /** Rows that appeared while a TUI was open. */
  appeared: number;
  /** Rows already there when a TUI opened. */
  atOpen: number;
  clearedByYou: number;
  clearedElsewhere: number;
  /** Rows still showing at the end of the window (or when the TUI closed). */
  stillOpen: number;
  visibleP50Ms: number | null;
  visibleMaxMs: number | null;
}

export interface ActivityLogReport {
  generatedAt: string;
  days: number;
  analyticsEnabled: boolean;
  events: number;
  clients: number;
  kinds: ActivityKindSummary[];
}

interface Episode {
  kind: AnalyticsActivityKind;
  group: "awaiting" | "for_you";
  start: "appeared" | "present_at_open";
  closedAtMs?: number;
  clearedBy?: "you" | "elsewhere";
  visibleMs?: number;
}

export function summarizeActivityEvents(events: readonly AnalyticsEvent[], days: number, now = new Date()): ActivityLogReport {
  const items = events
    .filter((e): e is ActivityEvent => e.type === "activity.item")
    .map((e, i) => ({ e, t: Date.parse(e.ts), i }))
    .sort((a, b) => a.t - b.t || a.i - b.i);
  const clients = new Set<string>();
  const open = new Map<string, Episode>();
  const recentlyClosed = new Map<string, Episode>();
  const episodes: Episode[] = [];
  let anonCounter = 0;

  for (const { e, t } of items) {
    if (e.anonClientId) clients.add(e.anonClientId);
    const key = e.anonItemId ? `${e.group}|${e.itemKind}|${e.anonItemId}` : `anon:${anonCounter++}`;
    if (e.stage === "appeared" || e.stage === "present_at_open") {
      if (open.has(key)) continue;
      const ep: Episode = { kind: e.itemKind, group: e.group, start: e.stage };
      open.set(key, ep);
      recentlyClosed.delete(key);
      episodes.push(ep);
      continue;
    }
    // cleared
    let ep = open.get(key);
    if (ep) {
      open.delete(key);
      ep.closedAtMs = t;
      ep.clearedBy = e.clearedBy ?? "elsewhere";
      ep.visibleMs = e.visibleMs;
      recentlyClosed.set(key, ep);
      continue;
    }
    ep = recentlyClosed.get(key);
    if (ep && ep.closedAtMs !== undefined && t - ep.closedAtMs <= MERGE_WINDOW_MS) {
      if (e.clearedBy === "you") ep.clearedBy = "you";
      if (typeof e.visibleMs === "number") ep.visibleMs = Math.max(ep.visibleMs ?? 0, e.visibleMs);
      continue;
    }
    // A clear whose start fell outside the window: count it so the clear split stays honest.
    episodes.push({
      kind: e.itemKind,
      group: e.group,
      start: "present_at_open",
      closedAtMs: t,
      clearedBy: e.clearedBy ?? "elsewhere",
      visibleMs: e.visibleMs,
    });
  }

  const byKind = new Map<string, ActivityKindSummary & { visibles: number[] }>();
  for (const ep of episodes) {
    const k = `${ep.group}|${ep.kind}`;
    let s = byKind.get(k);
    if (!s) {
      s = {
        kind: ep.kind,
        group: ep.group,
        appeared: 0,
        atOpen: 0,
        clearedByYou: 0,
        clearedElsewhere: 0,
        stillOpen: 0,
        visibleP50Ms: null,
        visibleMaxMs: null,
        visibles: [],
      };
      byKind.set(k, s);
    }
    if (ep.start === "appeared") s.appeared += 1;
    else s.atOpen += 1;
    if (ep.clearedBy === "you") s.clearedByYou += 1;
    else if (ep.clearedBy === "elsewhere") s.clearedElsewhere += 1;
    else s.stillOpen += 1;
    if (typeof ep.visibleMs === "number") s.visibles.push(ep.visibleMs);
  }

  const kinds = [...byKind.values()]
    .map(({ visibles, ...s }) => ({
      ...s,
      visibleP50Ms: computePercentile(visibles, 0.5),
      visibleMaxMs: visibles.length ? Math.max(...visibles) : null,
    }))
    .sort(
      (a, b) =>
        (a.group === b.group ? 0 : a.group === "awaiting" ? -1 : 1) ||
        b.appeared + b.atOpen - (a.appeared + a.atOpen) ||
        a.kind.localeCompare(b.kind),
    );

  return {
    generatedAt: now.toISOString(),
    days,
    analyticsEnabled: true,
    events: items.length,
    clients: clients.size,
    kinds,
  };
}

export function generateActivityLogReport(
  hq2Home = getHq2Home(),
  options?: { days?: number; now?: Date },
): ActivityLogReport {
  const days = Math.max(1, Math.min(365, Math.round(options?.days ?? 7)));
  const now = options?.now ?? new Date();
  const sinceMs = now.getTime() - days * 24 * 60 * 60 * 1000;
  const events = readAnalyticsEvents(hq2Home, { sinceMs, untilMs: now.getTime() });
  const report = summarizeActivityEvents(events, days, now);
  report.analyticsEnabled = getAnalyticsStatus({ hq2Home }).enabled;
  return report;
}

export function formatActivityDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return mins % 60 ? `${hrs}h ${mins % 60}m` : `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

const GROUP_TITLES: Record<"awaiting" | "for_you", string> = {
  awaiting: "NEEDS YOU",
  for_you: "NEW FOR YOU",
};

/** A plain table that fits 80 columns. */
export function formatActivityLogReport(report: ActivityLogReport): string {
  const lines: string[] = [];
  lines.push(`Activity log — last ${report.days} day${report.days === 1 ? "" : "s"}`);
  if (!report.analyticsEnabled) {
    lines.push("Local analytics is off, so no new rows are logged (turn on: hq2 analytics on).");
  }
  if (report.kinds.length === 0) {
    lines.push("", "No Activity rows logged yet. Rows are logged while the hq2 TUI is open.");
    return lines.join("\n");
  }
  const header = ["kind", "new", "at open", "by you", "elsewhere", "still", "median", "max"];
  const widths = [20, 5, 8, 7, 10, 6, 8, 8];
  const row = (cells: string[]) =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join(" ").trimEnd();
  for (const group of ["awaiting", "for_you"] as const) {
    const kinds = report.kinds.filter((k) => k.group === group);
    if (kinds.length === 0) continue;
    lines.push("", GROUP_TITLES[group], row(header));
    for (const k of kinds) {
      lines.push(
        row([
          k.kind,
          String(k.appeared),
          String(k.atOpen),
          String(k.clearedByYou),
          String(k.clearedElsewhere),
          String(k.stillOpen),
          formatActivityDuration(k.visibleP50Ms),
          formatActivityDuration(k.visibleMaxMs),
        ]),
      );
    }
  }
  lines.push(
    "",
    "new: appeared while hq2 was open · at open: already there when it opened",
    "by you: answered or read in hq2 · elsewhere: left without action in hq2",
    "still: showing when hq2 closed or at the end · median/max: time on screen",
    `${report.events} events from ${report.clients} hq2 window${report.clients === 1 ? "" : "s"}.`,
  );
  return lines.join("\n");
}
