import type { HarnessProbeResult } from "../../shared/protocol.js";
import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { KeyHints, type KeyHint } from "../ui/index.js";
import { Hq2CompactBadge, Hq2Wordmark } from "../wordmark.js";

/** The big pixel wordmark needs at least this many terminal rows / columns. */
export const WELCOME_WORDMARK_MIN_ROWS = 26;
export const WELCOME_WORDMARK_MIN_COLS = 64;

export const WELCOME_TAGLINE = "Your agents, side by side — start a team or bring in a session.";

export const WELCOME_HINTS: KeyHint[] = [
  { key: "n", label: "new team or agent", priority: 4 },
  { key: "m", label: "import a session", priority: 3 },
  { key: "S", label: "settings", priority: 2 },
  { key: "^O", label: "commands", priority: 1 },
  { key: "?", label: "help", priority: 1 },
];

export interface WelcomePaneProps {
  /** Terminal columns. */
  columns: number;
  /** Terminal rows (decides the big wordmark vs. the compact badge). */
  rows: number;
  /** Detected harness probe results, when available. */
  harnesses?: readonly HarnessProbeResult[];
}

/** Full-width welcome shown on the Agents tab while there are no agents or teams at all. */
export function WelcomePane({ columns, rows, harnesses }: WelcomePaneProps) {
  const big = rows >= WELCOME_WORDMARK_MIN_ROWS && columns >= WELCOME_WORDMARK_MIN_COLS;
  const inner = Math.max(8, columns - 4);
  const installed = (harnesses ?? []).filter((h) => h.available);
  const noClis = harnesses !== undefined && installed.length === 0;
  return (
    <box flexDirection="column" flexGrow={1} justifyContent="center" alignItems="center" backgroundColor={T.paper}>
      {big ? <Hq2Wordmark ground={T.paper} /> : <Hq2CompactBadge ground={T.paper} />}
      <box height={1} />
      <text fg={T.dim} wrapMode="none" height={1}>
        {truncateToWidth(WELCOME_TAGLINE, inner)}
      </text>
      {installed.length > 0 ? (
        <text fg={T.dim} wrapMode="none" height={1}>
          {truncateToWidth(`Detected CLIs: ${installed.map((h) => h.id).join(", ")}`, inner)}
        </text>
      ) : noClis ? (
        <box flexDirection="column" alignItems="center" marginTop={1} paddingLeft={2} paddingRight={2}>
          <text fg={T.warn}>No coding CLIs detected on PATH.</text>
          <text fg={T.dim}>
            Supported: claude, codex, agy, grok — e.g. npm i -g @anthropic-ai/claude-code or @openai/codex.
          </text>
          <text fg={T.muted}>Install one and hq2 will detect it automatically.</text>
        </box>
      ) : null}
      <box height={1} />
      <box height={1}>
        <KeyHints hints={WELCOME_HINTS} width={inner} />
      </box>
    </box>
  );
}
