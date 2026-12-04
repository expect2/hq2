import { displayWidth } from "../text-wrap.js";
import { T } from "../tokens.js";

/** One two-tone key hint: `key` in ink, `label` in muted. No square brackets. */
export interface KeyHint {
  key: string;
  label: string;
  /** Higher = more important. Lowest-priority hints are dropped first when space runs out. Default 0. */
  priority?: number;
}

export const KEY_HINT_GAP = 2;

function hintWidth(h: KeyHint): number {
  return displayWidth(h.key) + (h.label ? 1 + displayWidth(h.label) : 0);
}

/** Total display width of `hints` rendered as `key label  key label …`. */
export function keyHintsWidth(hints: readonly KeyHint[]): number {
  if (hints.length === 0) return 0;
  let w = 0;
  for (const h of hints) w += hintWidth(h);
  return w + KEY_HINT_GAP * (hints.length - 1);
}

/**
 * Returns the subset of `hints` (original order preserved) that fits in `width` columns,
 * dropping the lowest-priority hints first (later hints first on ties). Never cuts a hint mid-way.
 */
export function fitKeyHints(hints: readonly KeyHint[], width: number): KeyHint[] {
  const kept = hints.map((h, idx) => ({ h, idx }));
  while (kept.length > 0 && keyHintsWidth(kept.map((k) => k.h)) > width) {
    let drop = 0;
    for (let i = 1; i < kept.length; i++) {
      const pi = kept[i]!.h.priority ?? 0;
      const pd = kept[drop]!.h.priority ?? 0;
      if (pi < pd || (pi === pd && kept[i]!.idx > kept[drop]!.idx)) drop = i;
    }
    kept.splice(drop, 1);
  }
  return kept.map((k) => k.h);
}

export interface KeyHintsProps {
  hints: KeyHint[];
  /** Available columns. Hints that don't fit are dropped by priority. */
  width: number;
  /** Background behind the row (defaults to transparent). */
  bg?: string;
}

/** Single-line, two-tone key hint row (`↵ send  esc back  ? help`). */
export function KeyHints({ hints, width, bg }: KeyHintsProps) {
  const shown = fitKeyHints(hints, Math.max(0, width));
  return (
    <text wrapMode="none" height={1} bg={bg}>
      {shown.map((h, i) => (
        <span key={`${h.key}:${i}`}>
          {i > 0 ? <span fg={T.muted}>{" ".repeat(KEY_HINT_GAP)}</span> : null}
          <span fg={T.ink}>{h.key}</span>
          {h.label ? <span fg={T.muted}>{` ${h.label}`}</span> : null}
        </span>
      ))}
    </text>
  );
}
