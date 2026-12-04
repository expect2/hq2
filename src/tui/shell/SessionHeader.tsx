/**
 * Shared two-row header for agent conversation surfaces: the full-screen `SessionView`, the hq2
 * Assistant view and the Agents preview pane.
 *
 * ```
 * billing-v2 / miles · reviewer                      ● working · FOLLOW
 * opus-5.5 · garcia · hq/billing-v2/miles · stream · ctx 37% · 2 queued
 * ```
 *
 * - Line 1: title (bold ink) + optional dim suffix on the left; status (`glyph label · badge`) right.
 * - Line 2: dim metadata chips separated by faint `·`. Chips that don't fit are dropped by
 *   priority (lowest first) — the header never wraps and is always exactly `SESSION_HEADER_ROWS`.
 * - Surface: `T.pane` shade (no border) so it reads as a header band over the `T.paper` transcript.
 *
 * Use `buildSessionHeaderChips` to derive the standard agent chips from an `AgentSession`.
 */
import type { AgentSession, ContextUsage, HarnessQuotaState } from "../../shared/protocol.js";
import { formatContextUsageBadge } from "../ConversationOverlays.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { formatCompactModel, T } from "../tokens.js";

/** Exact rows rendered by `SessionHeader`. */
export const SESSION_HEADER_ROWS = 2;

/** One metadata chip on the header's second line. */
export interface SessionHeaderChip {
  text: string;
  /** Defaults to `T.muted`. Use `T.warn` only for needs-you / quota / auto-approve. */
  color?: string;
  /** Higher = kept longer when space runs out. Ties drop later chips first. Default 0. */
  priority?: number;
}

export interface SessionHeaderStatus {
  glyph: string;
  label: string;
  color: string;
}

export interface SessionHeaderProps {
  /** Total columns available to the header (including its 1-col horizontal padding each side). */
  width: number;
  /** Main title, e.g. `billing-v2 / miles` or a session title. Bold ink. */
  title: string;
  /** Dim suffix right after the title, e.g. `· reviewer`. Dropped before the title is truncated. */
  titleSuffix?: string;
  /** Small marker before the title (e.g. `&` when a `less` filter is active). Rendered in `T.focus`. */
  marker?: string;
  /** Right-aligned status (`● working`). */
  status: SessionHeaderStatus;
  /** Extra right-aligned badge after the status, e.g. `FOLLOW` or `12-40/200 (30%)`. */
  badge?: { text: string; color?: string };
  /** Second-line metadata chips. */
  chips?: SessionHeaderChip[];
  /** Header surface. Defaults to `T.pane`. */
  bg?: string;
}

const CHIP_SEP = " · ";

/** Returns the chips (original order) that fit in `width`, dropping lowest priority first. */
export function fitSessionHeaderChips(chips: readonly SessionHeaderChip[], width: number): SessionHeaderChip[] {
  const kept = chips.filter((c) => c.text).map((c, idx) => ({ c, idx }));
  const total = () =>
    kept.reduce((w, k, i) => w + displayWidth(k.c.text) + (i > 0 ? CHIP_SEP.length : 0), 0);
  while (kept.length > 0 && total() > width) {
    if (kept.length === 1) {
      // Last survivor: truncate rather than drop.
      const only = kept[0]!;
      if (width < 4) {
        kept.splice(0, 1);
        break;
      }
      only.c = { ...only.c, text: truncateToWidth(only.c.text, width) };
      break;
    }
    let drop = 0;
    for (let i = 1; i < kept.length; i++) {
      const pi = kept[i]!.c.priority ?? 0;
      const pd = kept[drop]!.c.priority ?? 0;
      if (pi < pd || (pi === pd && kept[i]!.idx > kept[drop]!.idx)) drop = i;
    }
    kept.splice(drop, 1);
  }
  return kept.map((k) => k.c);
}

/**
 * Lays out line 1. Returns the strings to render (already fitted to `inner` columns):
 * the right side keeps the status glyph and as much label as possible; the badge is dropped
 * first when space is tight; the title gets the remainder (suffix dropped before truncating).
 */
export function layoutSessionHeaderTitle(
  p: Pick<SessionHeaderProps, "title" | "titleSuffix" | "marker" | "status" | "badge">,
  inner: number,
): { marker: string; title: string; suffix: string; status: string; badge: string } {
  const marker = p.marker ? `${p.marker} ` : "";
  const minTitle = Math.min(displayWidth(p.title), 12) + displayWidth(marker);
  let statusText = `${p.status.glyph} ${p.status.label}`.trim();
  let badge = p.badge?.text ? ` · ${p.badge.text}` : "";
  const rightBudget = Math.max(0, inner - minTitle - 2);
  if (displayWidth(statusText) + displayWidth(badge) > rightBudget) badge = "";
  if (displayWidth(statusText) > rightBudget) statusText = truncateToWidth(statusText, Math.max(1, rightBudget));
  const rightW = displayWidth(statusText) + displayWidth(badge);
  const leftBudget = Math.max(0, inner - rightW - (rightW > 0 ? 2 : 0) - displayWidth(marker));
  let suffix = p.titleSuffix ? ` ${p.titleSuffix}` : "";
  let title = p.title;
  if (displayWidth(title) + displayWidth(suffix) > leftBudget) {
    suffix = "";
    title = truncateToWidth(title, leftBudget);
  }
  return { marker, title, suffix, status: statusText, badge };
}

/** Two-row, width-aware session header (title + status, then metadata chips). Never wraps. */
export function SessionHeader(props: SessionHeaderProps) {
  const { width, status, badge, chips = [], bg = T.pane } = props;
  const inner = Math.max(1, Math.floor(width) - 2);
  const l = layoutSessionHeaderTitle(props, inner);
  const rightW = displayWidth(l.status) + displayWidth(l.badge);
  const leftW = Math.max(0, inner - rightW);
  const shownChips = fitSessionHeaderChips(chips, inner);
  return (
    <box
      flexDirection="column"
      height={SESSION_HEADER_ROWS}
      flexShrink={0}
      backgroundColor={bg}
      paddingLeft={1}
      paddingRight={1}
    >
      <box flexDirection="row" height={1}>
        <text wrapMode="none" height={1} width={leftW} fg={T.ink}>
          {l.marker ? (
            <span fg={T.focus}>
              <b>{l.marker}</b>
            </span>
          ) : null}
          <b>{l.title}</b>
          {l.suffix ? <span fg={T.dim}>{l.suffix}</span> : null}
        </text>
        {rightW > 0 ? (
          <text wrapMode="none" height={1} width={rightW} fg={status.color}>
            {l.status}
            {l.badge ? <span fg={badge?.color ?? T.muted}>{l.badge}</span> : null}
          </text>
        ) : null}
      </box>
      <text wrapMode="none" height={1} fg={T.muted}>
        {shownChips.map((c, i) => (
          <span key={`${c.text}:${i}`}>
            {i > 0 ? <span fg={T.faint}>{CHIP_SEP}</span> : null}
            <span fg={c.color ?? T.muted}>{c.text}</span>
          </span>
        ))}
      </text>
    </box>
  );
}

export interface BuildSessionHeaderChipsOptions {
  contextUsage?: ContextUsage | null;
  quota?: HarnessQuotaState;
  verbose?: boolean;
  /** Include the `tmux` / `stream` runtime-mode chip (default true). */
  includeMode?: boolean;
}

/**
 * Standard metadata chips for an agent session, in display order:
 * model · host (only when not local) · branch · mode · ctx% · quota warning · N queued ·
 * auto-approve · verbose. Priorities favour needs-you signals (auto-approve, quota, ctx).
 */
export function buildSessionHeaderChips(
  session: AgentSession,
  opts: BuildSessionHeaderChipsOptions = {},
): SessionHeaderChip[] {
  const chips: SessionHeaderChip[] = [];
  const model = formatCompactModel(session.model ?? session.settings?.model, session.harness);
  if (model) chips.push({ text: model, priority: 60 });
  if (session.host && session.host !== "local") chips.push({ text: session.host, priority: 55 });
  if (session.branch) chips.push({ text: session.branch, priority: 40 });
  if (opts.includeMode !== false) {
    chips.push({ text: session.runtimeMode === "interactive" ? "tmux" : "stream", priority: 30 });
  }
  const ctx = formatContextUsageBadge(opts.contextUsage);
  if (ctx) chips.push({ text: ctx.text, color: ctx.color, priority: 80 });
  const q = opts.quota;
  if (q?.state === "warning" && q.utilizationPct !== undefined) {
    chips.push({ text: `⚠ ${q.bucket ? `${q.bucket} ` : ""}${q.utilizationPct}%`, color: T.warn, priority: 85 });
  }
  const queued = session.queuedMessagesCount ?? 0;
  if (queued > 0) chips.push({ text: `${queued} queued`, color: T.dim, priority: 70 });
  if (session.autoApprovePermissions) chips.push({ text: "auto-approve", color: T.warn, priority: 90 });
  if (opts.verbose) chips.push({ text: "verbose", color: T.dim, priority: 20 });
  return chips;
}
