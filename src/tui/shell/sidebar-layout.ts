/**
 * Pure layout for the Agents sidebar: turns `LeftRow[]` (the selectable model) into display
 * lines (section labels, blank spacers between groups, selectable rows), picks the visible
 * window, and fits single-line agent / team rows to a column budget.
 *
 * Selection always stays an index into `LeftRow[]`; labels and spacers are never selectable.
 */
import { formatQuotaCountdown, resolveEffectiveQuotaForSession } from "../../daemon/quota.js";
import type { AgentSession, DaemonSnapshot } from "../../shared/protocol.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { statusGlyph } from "../tokens.js";
import type { LeftRow } from "./left-rows.js";
import type { MoveModeState } from "./types.js";

export type SidebarLine =
  | {
      kind: "label";
      key: string;
      /** Upper-case section label (`NEEDS YOU`, `STANDALONE`). */
      label: string;
      count: number;
      /** `warn` only for the NEEDS YOU group. */
      tone: "warn" | "muted";
    }
  | { kind: "spacer"; key: string }
  | {
      kind: "row";
      key: string;
      /** Index into the `LeftRow[]` the lines were built from (= selection index). */
      rowIdx: number;
      row: LeftRow;
      /** Index (into the line list) of this row's group start: its label or team header line. */
      groupStart: number;
    };

export const NEEDS_YOU_LABEL = "NEEDS YOU";
export const STANDALONE_LABEL = "STANDALONE";

function groupKey(row: LeftRow): string {
  if (row.kind === "team") return `team:${row.team.id}`;
  if (row.group === "needs-you") return "needs-you";
  if (row.group === "solo") return "solo";
  return `team:${row.team?.id ?? "?"}`;
}

/**
 * Builds display lines: `NEEDS YOU n` label (only when that group exists) + its rows, each team
 * header + members, then a `STANDALONE n` label + solo rows — with ONE blank spacer between groups.
 */
export function buildSidebarLines(rows: readonly LeftRow[]): SidebarLine[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const g = groupKey(r);
    if (r.kind === "agent") counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  const out: SidebarLine[] = [];
  let prev: string | null = null;
  let groupStart = 0;
  rows.forEach((row, rowIdx) => {
    const g = groupKey(row);
    if (g !== prev) {
      if (prev !== null) out.push({ kind: "spacer", key: `sp:${rowIdx}` });
      groupStart = out.length;
      if (g === "needs-you") {
        out.push({ kind: "label", key: "lbl:needs-you", label: NEEDS_YOU_LABEL, count: counts.get(g) ?? 0, tone: "warn" });
      } else if (g === "solo") {
        out.push({ kind: "label", key: "lbl:solo", label: STANDALONE_LABEL, count: counts.get(g) ?? 0, tone: "muted" });
      }
      prev = g;
    }
    out.push({ kind: "row", key: row.id, rowIdx, row, groupStart });
  });
  return out;
}

export interface SidebarWindow {
  /** First visible line index. */
  start: number;
  /** Visible lines (`lines.slice(start, start + height)`). */
  lines: SidebarLine[];
  total: number;
}

/**
 * Picks the visible window of `height` lines. The selected row is always visible (with one line of
 * look-ahead below when possible) and its group label / team header stays in view whenever the
 * group start and the selection fit in the window together.
 */
export function computeSidebarWindow(
  lines: readonly SidebarLine[],
  selectedIdx: number,
  height: number,
): SidebarWindow {
  const h = Math.max(1, Math.floor(height));
  const total = lines.length;
  if (total <= h) return { start: 0, lines: lines.slice(), total };
  const sel = Math.max(
    0,
    lines.findIndex((l) => l.kind === "row" && l.rowIdx === selectedIdx),
  );
  const maxStart = total - h;
  let start = sel < h - 1 ? 0 : sel - h + 2;
  start = Math.max(0, Math.min(maxStart, start));
  const selLine = lines[sel];
  const gs = selLine?.kind === "row" ? selLine.groupStart : sel;
  if (gs < start && sel - gs < h) start = gs;
  start = Math.max(0, Math.min(maxStart, start));
  // Safety: the selection must be inside the window.
  if (sel < start) start = sel;
  if (sel >= start + h) start = sel - h + 1;
  return { start, lines: lines.slice(start, start + h), total };
}

// ---------------------------------------------------------------------------------------------
// Row content
// ---------------------------------------------------------------------------------------------

/** Compact relative age (`now`, `4m`, `2h`, `3d`, `5w`). Empty for unparsable input. */
export function formatSidebarAge(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 14) return `${day}d`;
  return `${Math.floor(day / 7)}w`;
}

/** Row label: `team/name` in the Needs-you group, `name` inside a team, `title || name` when solo. */
export function agentRowName(row: Extract<LeftRow, { kind: "agent" }>): string {
  const s = row.session;
  if (row.group === "needs-you" && row.team) return `${row.team.name}/${s.name}`;
  if (row.team) return s.name;
  return s.title || s.name;
}

/** Dim suffix after the name: role and `@host` (only when not local). */
export function agentRowSuffix(session: AgentSession): string {
  const role = session.role && session.role !== session.name ? session.role : "";
  return [role, session.host && session.host !== "local" ? `@${session.host}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** What the agent is doing: `statusDetail` (tool summary / wait reason) else the status label. */
export function agentRowActivity(session: AgentSession): string {
  const detail = session.statusDetail?.replace(/\s+/g, " ").trim();
  return detail || statusGlyph(session.status).label;
}

/**
 * Right-aligned tag. Precedence: move-mode destination, quota countdown / warning (gold), else
 * the relative age of the last message / activity (muted).
 */
export function agentRowRightTag(
  row: Extract<LeftRow, { kind: "agent" }>,
  opts: { moveMode?: MoveModeState | null; harnessQuotas?: DaemonSnapshot["harnessQuotas"]; nowMs?: number },
): { text: string; tone: "warn" | "muted" } {
  const s = row.session;
  const mm = opts.moveMode;
  if (mm && mm.sessionId === s.id) {
    const text =
      mm.targetTeamId === mm.originalTeamId ? "↕ move" : mm.targetTeamId ? `→ ${row.team?.name ?? "team"}` : "→ solo";
    return { text, tone: "warn" };
  }
  const quota = resolveEffectiveQuotaForSession(opts.harnessQuotas, s);
  if (s.status === "quota_limited") {
    // The row's status glyph already says "quota"; the tag is just the gold countdown.
    return { text: formatQuotaCountdown(s.quotaLimitedUntil ?? quota?.resetsAt, opts.nowMs), tone: "warn" };
  }
  if (quota?.state === "warning" && quota.utilizationPct !== undefined) {
    return { text: `⚠ ${quota.utilizationPct}%`, tone: "warn" };
  }
  return { text: formatSidebarAge(s.lastMessageAt ?? s.lastActivityAt, opts.nowMs), tone: "muted" };
}

export interface AgentRowLayoutInput {
  /** Leading indent in columns (2 for team members). */
  indent: number;
  glyph: string;
  name: string;
  suffix: string;
  activity: string;
  right: string;
}

export interface AgentRowLayout {
  indent: string;
  glyph: string;
  name: string;
  /** Includes its leading space when non-empty. */
  suffix: string;
  /** Includes its two leading spaces when non-empty. */
  activity: string;
  gap: string;
  right: string;
}

/** Names are never truncated below this many columns (the right tag is dropped first). */
export const MIN_NAME_COLS = 8;
const MIN_ACTIVITY_COLS = 6;
const MIN_SUFFIX_COLS = 3;

/**
 * Fits one agent row into exactly `width` columns (when it can): `indent glyph name suffix  activity … right`.
 * Truncation priority: activity first (then dropped), then the suffix (role / host), then the name
 * (never below {@link MIN_NAME_COLS} — the right tag is dropped before that).
 */
export function layoutAgentRow(input: AgentRowLayoutInput, width: number): AgentRowLayout {
  const w = Math.max(0, Math.floor(width));
  const indent = " ".repeat(Math.max(0, input.indent));
  const glyph = input.glyph;
  const lead = indent.length + displayWidth(glyph) + 1;
  let right = input.right;
  let budget = w - lead - (right ? displayWidth(right) + 1 : 0);
  const nameW = displayWidth(input.name);
  if (right && budget < Math.min(nameW, MIN_NAME_COLS)) {
    right = "";
    budget = w - lead;
  }
  const name = truncateToWidth(input.name, Math.max(0, budget));
  let rem = budget - displayWidth(name);
  let suffix = "";
  let activity = "";
  const suffixFull = input.suffix ? ` ${input.suffix}` : "";
  const suffixW = displayWidth(suffixFull);
  if (input.activity && rem >= suffixW + 2 + MIN_ACTIVITY_COLS) {
    suffix = suffixFull;
    activity = `  ${truncateToWidth(input.activity, rem - suffixW - 2)}`;
  } else if (suffixFull && rem >= suffixW) {
    suffix = suffixFull;
  } else if (suffixFull && rem >= 1 + MIN_SUFFIX_COLS) {
    suffix = ` ${truncateToWidth(input.suffix, rem - 1)}`;
  }
  rem -= displayWidth(suffix) + displayWidth(activity);
  const gap = right ? " ".repeat(Math.max(1, rem + 1)) : " ".repeat(Math.max(0, rem));
  return { indent, glyph, name, suffix, activity, gap, right };
}

/** Total display width of a laid-out agent row. */
export function agentRowLayoutWidth(l: AgentRowLayout): number {
  return (
    l.indent.length +
    displayWidth(l.glyph) +
    1 +
    displayWidth(l.name) +
    displayWidth(l.suffix) +
    displayWidth(l.activity) +
    l.gap.length +
    displayWidth(l.right)
  );
}

export interface TeamRowLayout {
  name: string;
  /** Cooperation mode with its leading space, or empty. */
  mode: string;
  gap: string;
  members: string;
  /** ` · ⚠ n` (gold) or empty. */
  waiting: string;
  /** ` · n working` or empty. */
  working: string;
}

/** Fits a team header line (`name mode … 3 · ⚠ 1 · 1 working`) into `width` columns. Mode is dropped first. */
export function layoutTeamRow(
  input: { name: string; mode?: string; memberCount: number; waitingCount: number; workingCount: number },
  width: number,
): TeamRowLayout {
  const w = Math.max(0, Math.floor(width));
  const members = String(input.memberCount);
  let waiting = input.waitingCount > 0 ? ` · ⚠ ${input.waitingCount}` : "";
  let working = input.workingCount > 0 ? ` · ${input.workingCount} working` : "";
  const countsW = () => displayWidth(members) + displayWidth(waiting) + displayWidth(working);
  const nameW = displayWidth(input.name);
  const minName = Math.min(nameW, MIN_NAME_COLS);
  if (w - countsW() - 1 < minName && working) working = ` · ●${input.workingCount}`;
  if (w - countsW() - 1 < minName && waiting) waiting = ` ⚠${input.waitingCount}`;
  const budget = w - countsW() - 1;
  const name = truncateToWidth(input.name, Math.max(0, budget));
  let rem = budget - displayWidth(name);
  const modeFull = input.mode ? ` ${input.mode}` : "";
  let mode = "";
  if (modeFull && rem >= displayWidth(modeFull)) mode = modeFull;
  else if (modeFull && rem >= 1 + 4) mode = ` ${truncateToWidth(input.mode!, rem - 1)}`;
  rem -= displayWidth(mode);
  return { name, mode, gap: " ".repeat(Math.max(1, rem + 1)), members, waiting, working };
}
