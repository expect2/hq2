import { displayWidth, graphemes, truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";

export interface TabItem {
  id: string;
  label: string;
  /** Shorter label used first when the strip is too narrow (e.g. `Asst` for `Assistant`). */
  shortLabel?: string;
  /** Optional trailing badge (attention glyph, spinner, count). */
  badge?: string;
  badgeColor?: string;
}

export interface TabsProps {
  tabs: TabItem[];
  activeId: string;
  /** Available columns. */
  width: number;
}

const MARKER = "▸ ";
const GAP = 2;

export interface TabLayoutCell {
  id: string;
  active: boolean;
  label: string;
  badge?: string;
  badgeColor?: string;
}

function cellWidth(c: TabLayoutCell): number {
  return displayWidth(MARKER) + displayWidth(c.label) + (c.badge ? 1 + displayWidth(c.badge) : 0);
}

function rowWidth(cells: TabLayoutCell[]): number {
  if (cells.length === 0) return 0;
  return cells.reduce((a, c) => a + cellWidth(c), 0) + GAP * (cells.length - 1);
}

function shorten(label: string, cols: number): string {
  if (cols <= 1) return graphemes(label)[0] ?? "?";
  return truncateToWidth(label, cols);
}

/**
 * Pure layout for `Tabs`. Degrades progressively: short labels for inactive tabs → short labels
 * everywhere → truncate the longest labels (min 1 visible character, never empty) → drop badges.
 */
export function layoutTabs(tabs: TabItem[], activeId: string, width: number): TabLayoutCell[] {
  const mk = (useShort: (t: TabItem) => boolean, badges = true): TabLayoutCell[] =>
    tabs.map((t) => ({
      id: t.id,
      active: t.id === activeId,
      label: (useShort(t) ? t.shortLabel || t.label : t.label) || t.id || "?",
      badge: badges ? t.badge : undefined,
      badgeColor: t.badgeColor,
    }));

  const attempts = [
    mk(() => false),
    mk((t) => t.id !== activeId),
    mk(() => true),
  ];
  for (const a of attempts) if (rowWidth(a) <= width) return a;

  const truncateUntilFits = (cells: TabLayoutCell[]): TabLayoutCell[] => {
    const out = cells.map((c) => ({ ...c }));
    const full = out.map((c) => c.label);
    let cap = Math.max(...out.map((c) => displayWidth(c.label)));
    while (rowWidth(out) > width && cap > 1) {
      cap -= 1;
      out.forEach((c, i) => {
        if (displayWidth(full[i]!) > cap) c.label = shorten(full[i]!, cap);
      });
    }
    return out;
  };

  const withBadges = truncateUntilFits(mk(() => true));
  if (rowWidth(withBadges) <= width) return withBadges;
  return truncateUntilFits(mk(() => true, false));
}

/**
 * Neutral single-line tab strip. Active tab = `T.ink` bold with a `T.focus` marker; inactive tabs
 * are `T.dim`. Labels shrink (never to empty) when the strip is narrow.
 */
export function Tabs({ tabs, activeId, width }: TabsProps) {
  const cells = layoutTabs(tabs, activeId, Math.max(0, width));
  return (
    <text wrapMode="none" height={1}>
      {cells.map((c, i) => (
        <span key={c.id}>
          {i > 0 ? <span fg={T.muted}>{" ".repeat(GAP)}</span> : null}
          <span fg={c.active ? T.focus : T.faint}>{c.active ? MARKER : "  "}</span>
          {c.active ? (
            <span fg={T.ink}>
              <b>{c.label}</b>
            </span>
          ) : (
            <span fg={T.dim}>{c.label}</span>
          )}
          {c.badge ? <span fg={c.badgeColor ?? T.warn}>{` ${c.badge}`}</span> : null}
        </span>
      ))}
    </text>
  );
}
