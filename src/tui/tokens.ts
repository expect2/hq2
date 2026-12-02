import type { AgentSession, SessionRuntimeStatus } from "../shared/protocol.js";

/**
 * Pure-black minimal visual tokens for hq2 aligned with the 4-color Expect2 / ide2 brand trail
 * (`#6dffa6` mint, `#ffe45c` gold, `#ff5d4d` coral, `#3d6bff` cobalt) on neutral charcoal-black ground.
 */
export const T = {
  paper: "#0a0a0c",
  pane: "#0d0d10",
  elevated: "#141419",
  selection: "#1c1c22",
  border: "#222228",
  ink: "#ededf0",
  dim: "#7e7e8a",
  muted: "#52525c",
  working: "#6dffa6",
  warn: "#ffe45c",
  danger: "#ff5d4d",
  cobalt: "#3d6bff",
  accent: "#6c92ff",
} as const;

export type Token = keyof typeof T;

export const HQ2_BADGE = "hq2";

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
      return { glyph: "⏳", color: T.warn, label: "quota limited" };
    case "crashed":
      return { glyph: "✕", color: T.danger, label: "crashed" };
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
