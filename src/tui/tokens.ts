import type { AgentSession, SessionRuntimeStatus } from "../shared/protocol.js";
import { DEFAULT_THEME, isThemeName, THEMES, type Palette, type ThemeName } from "./theme.js";

export { contrastRatio, relativeLuminance, THEMES, DEFAULT_THEME, isThemeName } from "./theme.js";
export type { Palette, ThemeName } from "./theme.js";

/**
 * Live, mutable colour tokens for hq2 — pure-black ground with the 4-colour Expect2 / ide2 brand
 * trail (`#6dffa6` mint, `#ffe45c` gold, `#ff5d4d` coral, `#3d6bff` cobalt).
 *
 * Components read `T.x` at render time, so `applyTheme(name)` followed by a re-render restyles
 * everything. Semantics (see `theme.ts` for the full contract):
 * - `working` mint  = live / working / success / diff+
 * - `warn` gold     = needs-you / warning / quota ONLY
 * - `danger` coral  = error / destructive / diff−
 * - `focus` cobalt  = focus rings, active markers, links (`link`), @mentions (`accent` is a legacy alias)
 * - `cobalt`        = brand trail only, never body text
 * - `ink` / `dim` / `muted` readable text tiers; `faint` decorative only
 *
 * Key order matters for test helpers that map hex → token name: legacy keys come first so they
 * win when several semantic keys share a hex (e.g. `accent` / `focus` / `link`).
 */
export const T: Palette = { ...THEMES[DEFAULT_THEME] };

export type Token = keyof Palette;

let activeThemeName: ThemeName = DEFAULT_THEME;

/**
 * Activates a theme by mutating `T` in place. Unknown names fall back to `obsidian`.
 * Returns the theme name that is now active. Callers must trigger a re-render afterwards.
 */
export function applyTheme(name: string | undefined | null): ThemeName {
  const resolved: ThemeName = isThemeName(name) ? name : DEFAULT_THEME;
  Object.assign(T, THEMES[resolved]);
  activeThemeName = resolved;
  return resolved;
}

export function getActiveThemeName(): ThemeName {
  return activeThemeName;
}

export const HQ2_BADGE = "hq2";

/**
 * Status glyph for `quota_limited` ("paused until the clock resets"). Single-width on purpose:
 * emoji-presentation glyphs (e.g. U+23F3 hourglass) render two columns wide and break row alignment.
 */
export const QUOTA_GLYPH = "◷";

/**
 * Glyphs used as UI chrome across the TUI. Every entry must be exactly one terminal column wide
 * (`tests/tui-foundation.test.tsx` enforces it) — never use emoji-presentation glyphs as chrome.
 */
export const UI_CHROME_GLYPHS = {
  working: "●",
  needsInput: "⚠",
  completed: "✓",
  quota: QUOTA_GLYPH,
  crashed: "✕",
  stopped: "·",
  selectionRail: "▎",
  matchMarker: "▌",
  composerLead: "›",
  composerScrolled: "↑",
  replies: "↳",
  scrollThumb: "┃",
  hairline: "│",
  rule: "─",
  cornerTopLeft: "╭",
  cornerTopRight: "╮",
  cornerBottomLeft: "╰",
  cornerBottomRight: "╯",
  allActivity: "≡",
  decisions: "◆",
  attention: "▲",
  breadcrumb: "▸",
  arrow: "→",
  move: "↕",
  ellipsis: "…",
  taskDone: "☑",
  taskOpen: "☐",
  bullet: "•",
} as const;

export function statusGlyph(
  status: string,
): { glyph: string; color: string; label: string } {
  switch (status) {
    case "working":
      return { glyph: "●", color: T.working, label: "working" };
    case "waiting_for_input":
      return { glyph: "⚠", color: T.warn, label: "waiting for input" };
    case "completed":
      return { glyph: "✓", color: T.dim, label: "completed" };
    case "quota_limited":
      return { glyph: QUOTA_GLYPH, color: T.warn, label: "quota limited" };
    case "crashed":
      return { glyph: "✕", color: T.danger, label: "crashed" };
    case "error":
      return { glyph: "✕", color: T.danger, label: "error" };
    case "stopped":
    default:
      return { glyph: "·", color: T.muted, label: "stopped" };
  }
}

export function truncate(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (text.length <= maxCols) return text;
  if (maxCols === 1) return "…";
  return `${text.slice(0, maxCols - 1)}…`;
}

/**
 * Formats an active LLM model into a compact, readable sidebar badge
 * (e.g. `claude-opus-5-5` -> `opus-5.5`, `Gemini 4 Neon` -> `gemini-4-neon`,
 * `GPT-6.2-Astra` -> `gpt-6.2-astra`), falling back to the harness name when unknown.
 */
export function formatCompactModel(model?: string, fallbackHarness?: string): string {
  const raw = model?.trim();
  if (!raw) return fallbackHarness ?? "";

  let s = raw
    .replace(/^claude-/i, "")
    .replace(/-\d{8}$/, "")
    .replace(/\s+/g, "-")
    .toLowerCase();

  // Convert minor version hyphens (`opus-5-5`, `fable-5-2`, `sonnet-4-6`) to dot notation (`opus-5.5`)
  s = s.replace(/^([a-z]+)-(\d+)-(\d+)$/, "$1-$2.$3");
  return truncate(s, 16);
}

/**
 * Sidebar status priority:
 * 0. `waiting_for_input` — waiting for human response (always first!)
 * 1. `working` — actively executing
 * 2. `completed` — idle / finished last turn
 * 3. `crashed` — errored
 * 4. `stopped` — manually stopped
 */
export function statusSortRank(status: SessionRuntimeStatus): number {
  switch (status) {
    case "waiting_for_input":
      return 0;
    case "working":
      return 1;
    case "completed":
      return 2;
    case "quota_limited":
      return 3;
    case "crashed":
    case "error":
      return 4;
    case "stopped":
    default:
      return 5;
  }
}

export function getSessionLastMessageMs(session: AgentSession): number {
  const iso = session.lastMessageAt ?? session.lastActivityAt ?? session.createdAt;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Sorts agents by status priority (waiting for user first) and then by
 * last message time descending (most recent -> least recent).
 */
export function compareSessionsForSidebar(a: AgentSession, b: AgentSession): number {
  const rankDiff = statusSortRank(a.status) - statusSortRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = getSessionLastMessageMs(b) - getSessionLastMessageMs(a);
  if (timeDiff !== 0) return timeDiff;
  const labelA = (a.title || a.name).toLowerCase();
  const labelB = (b.title || b.name).toLowerCase();
  return labelA.localeCompare(labelB);
}
