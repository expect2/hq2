/**
 * hq2 TUI colour themes.
 *
 * Every theme is a dark palette on the SAME pure-black ground `paper = #0a0a0c` (AGENTS.md
 * invariant #1): neutral obsidian surfaces, never blue (or any tinted) backgrounds, and the brand
 * trail accents kept byte-identical across themes. Only the neutrals above the ground (pane /
 * elevated / selection surfaces, rules, text greys) move between presets.
 *
 * Semantic roles (apply consistently on every surface):
 * - `working` (mint `#6dffa6`)  — live / working / success / diff additions.
 * - `warn` (gold `#ffe45c`)     — needs-you / warning / quota ONLY (never tab identity or decoration).
 * - `danger` (coral `#ff5d4d`)  — errors / destructive actions / diff removals.
 * - `focus` (cobalt `#6c92ff`)  — focus rings, active markers, links and @mentions. `link` and the
 *   legacy `accent` key carry the same readable cobalt.
 * - `cobalt` (`#3d6bff`)        — brand-trail only (wordmark / trail pulse); never body text.
 * - `ink` > `dim` > `muted` are the readable text tiers (all ≥ 4.5:1 on every surface);
 *   `faint` is purely decorative (rules, placeholders) and may be low contrast.
 * - Surfaces step `paper` → `pane` → `elevated` → `selection`; `border` is the hairline rule and
 *   `borderStrong` is for floating chrome (dialogs, composer when unfocused on elevated surfaces).
 */
export interface Palette {
  /** Ground. Always pure black `#0a0a0c`, in every theme. */
  paper: string;
  /** Secondary pane / sidebar surface. */
  pane: string;
  /** Raised surface (cards, dialogs, popups). */
  elevated: string;
  /** Selected row / active item surface. */
  selection: string;
  /** Hairline rules and unfocused borders. */
  border: string;
  /** Stronger border for floating chrome. */
  borderStrong: string;
  /** Primary text. */
  ink: string;
  /** Secondary text (≥ 6:1 on paper). */
  dim: string;
  /** Tertiary text: hints, badges, metadata (≥ 4.5:1 on every surface). */
  muted: string;
  /** Decorative only: rules, placeholders. May be low contrast. */
  faint: string;
  /** Mint: live / working / success / diff+. */
  working: string;
  /** Gold: needs-you / warning / quota only. */
  warn: string;
  /** Coral: error / destructive / diff−. */
  danger: string;
  /** Brand-trail cobalt. Never body text. */
  cobalt: string;
  /** Legacy alias of `focus` (readable cobalt). Prefer `focus` / `link` in new code. */
  accent: string;
  /** Focus rings, active markers, mentions. */
  focus: string;
  /** Link text. */
  link: string;
  /** Inline / fenced code foreground (neutral-bright, deliberately not the link colour). */
  code: string;
  /** Inline / fenced code surface. */
  codeBg: string;
  /** String literals inside fenced code blocks (soft tint, decorative). */
  codeString: string;
  /** Tool output text. */
  output: string;
  /** Thinking / reasoning text. */
  think: string;
  /** Diff addition row tint (near-black green). */
  diffAddBg: string;
  /** Diff removal row tint (near-black red). */
  diffDelBg: string;
  /** User-turn row surface. */
  userBg: string;
  /** Modal backdrop: translucent black (`#rrggbbaa`) blended over the content behind dialogs. */
  backdrop: string;
}

export type ThemeName = "obsidian" | "high-contrast" | "soft";

const BRAND = {
  working: "#6dffa6",
  warn: "#ffe45c",
  danger: "#ff5d4d",
  cobalt: "#3d6bff",
  accent: "#6c92ff",
  focus: "#6c92ff",
  link: "#6c92ff",
} as const;

/** Default theme: pure-black `#0a0a0c` ground with retuned, readable neutrals. */
const OBSIDIAN: Palette = {
  paper: "#0a0a0c",
  pane: "#101014",
  elevated: "#19191f",
  selection: "#27272f",
  border: "#2e2e38",
  borderStrong: "#444452",
  ink: "#ededf0",
  dim: "#a4a4b0",
  muted: "#90909c",
  faint: "#5c5c68",
  ...BRAND,
  code: "#d4d4de",
  codeBg: "#141419",
  codeString: "#a8dcbc",
  output: "#b4b4be",
  think: "#9696a2",
  diffAddBg: "#0c1a12",
  diffDelBg: "#1e0f0e",
  userBg: "#16161c",
  backdrop: "#000000b0",
};

/** Brighter text tiers and rules for low-quality displays / accessibility. Ground stays pure black. */
const HIGH_CONTRAST: Palette = {
  paper: "#0a0a0c",
  pane: "#111115",
  elevated: "#1a1a21",
  selection: "#2b2b32",
  border: "#454552",
  borderStrong: "#6a6a7a",
  ink: "#fafafc",
  dim: "#c8c8d2",
  muted: "#adadb9",
  faint: "#70707e",
  ...BRAND,
  code: "#e6e6ee",
  codeBg: "#16161c",
  codeString: "#b8ecca",
  output: "#cdcdd6",
  think: "#b0b0bc",
  diffAddBg: "#0e2016",
  diffDelBg: "#261210",
  userBg: "#18181f",
  backdrop: "#000000c8",
};

/**
 * Gentler ink and slightly lifted pane / card surfaces over the SAME pure-black `#0a0a0c` ground
 * (the ground never moves between themes). Accents unchanged (desaturating brand accents is not allowed).
 */
const SOFT: Palette = {
  paper: "#0a0a0c",
  pane: "#121216",
  elevated: "#1a1a20",
  selection: "#28282f",
  border: "#33333d",
  borderStrong: "#4a4a58",
  ink: "#e4e4e9",
  dim: "#a6a6b2",
  muted: "#90909c",
  faint: "#60606c",
  ...BRAND,
  code: "#d2d2dc",
  codeBg: "#16161b",
  codeString: "#a8dcbc",
  output: "#b6b6c0",
  think: "#9a9aa6",
  diffAddBg: "#0f1d16",
  diffDelBg: "#211312",
  userBg: "#18181e",
  backdrop: "#000000a0",
};

export const THEMES: Readonly<Record<ThemeName, Readonly<Palette>>> = {
  obsidian: OBSIDIAN,
  "high-contrast": HIGH_CONTRAST,
  soft: SOFT,
};

export const DEFAULT_THEME: ThemeName = "obsidian";

export function isThemeName(name: unknown): name is ThemeName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(THEMES, name);
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of a `#rrggbb` (or `#rgb`) colour. */
export function relativeLuminance(hex: string): number {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  h = h.slice(0, 6);
  const n = Number.parseInt(h, 16);
  if (!Number.isFinite(n) || h.length !== 6) return 0;
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2.x contrast ratio between two colours (1 … 21). Order-independent. */
export function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const [hi, lo] = a >= b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}
