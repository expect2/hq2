import { useKeyboard } from "@opentui/react";
import { useMemo, useRef, useState } from "react";
import { useWindowSize } from "../session.js";
import { displayWidth, padToWidth, truncateToWidth, wrapStyledSpans } from "../text-wrap.js";
import { T } from "../tokens.js";
import { Scrollbar, SectionLabel } from "../ui/Feedback.js";
import { KeyHints } from "../ui/KeyHints.js";
import { Hq2Wordmark, WORDMARK_ROWS_WITH_TRAIL } from "../wordmark.js";
import { DIALOG_CHROME_COLS, DIALOG_CHROME_ROWS, DialogFrame, dialogHeight, dialogWidth } from "./dialog.js";

export interface HelpModalProps {
  onClose(): void;
}

/** One help row: `[key, description]`. An empty key renders the description as a muted note. */
export type HelpRow = readonly [key: string, description: string];

export interface HelpSection {
  title: string;
  rows: readonly HelpRow[];
}

/** Frame title (kept stable: tests and docs refer to it). */
export const HELP_TITLE = "hq2 Help — Keybindings Summary";

/**
 * The in-app cheat sheet, exported as data so tests and docs can check it.
 * Mode names: TYPING (composer focused) · READER (less-style reading) · KEYS (single-key shortcuts).
 */
export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    title: "Modes",
    rows: [
      ["TYPING", "The composer has focus: keys type text, Enter sends"],
      ["READER", "less-style reading of a conversation or thread"],
      ["KEYS", "Single-key shortcuts for lists, tabs and cards"],
      ["Esc", "Leave TYPING for READER / KEYS (on Board and Assistant, Esc in KEYS types again)"],
      ["r · → · Space", "Back to TYPING: r or → in READER (→ conversation only), Space or → in KEYS"],
    ],
  },
  {
    title: "Global",
    rows: [
      ["Ctrl+O · :", "Command palette (Ctrl+O anywhere, : in KEYS mode and READER)"],
      ["a · b · s", "Agents · Board · hq2 Assistant (KEYS; s also in READER)"],
      ["n · m · +", "New team/agent · Import session · Add teammate (+ on Agents)"],
      ["S · B T P H", "Settings · open Settings at Board / Templates / Plugins / Hosts"],
      ["Ctrl+]", "Jump to the next agent or Assistant request that needs you, even when a filter hides it"],
      ["Ctrl+Y", "Copy the latest reply — works in every mode, including TYPING and READER"],
      ["y · Y", "KEYS with no request card: copy the latest reply · the full view (READER: c)"],
      ["? · q · Ctrl+C", "Help · quit the client, hq2d keeps running (KEYS; in READER h is help, q leaves)"],
    ],
  },
  {
    title: "Approvals",
    rows: [
      ["1..N · y · a · n", "Answer the card on screen: option · allow · always · deny"],
      ["Esc first", "Answer from KEYS or READER mode — press Esc if you are typing"],
      ["U", "Clear the quota pause of the agent whose quota banner is shown"],
      ["", "Single keys typed into a focused composer are never treated as answers; text + Enter sends a note or answer."],
      ["", "Long requests: ↑/↓ pick an option, Enter answers; scroll keys are shown on the card."],
    ],
  },
  {
    title: "Agents",
    rows: [
      ["↑↓ · j k", "Select a team or agent"],
      ["→ · Tab · Enter", "Message the agent · full-screen view (team: open its Board channel)"],
      ["t · Ctrl+\\", "Native CLI in tmux · detach back to hq2"],
      ["v · o", "Compact/verbose tool output · full view (o from the preview reader)"],
      ["c · e · M", "Team cooperation model · edit team context · move agent"],
      ["x · r", "Stop · resume an agent or team (R resumes from READER)"],
      ["d", "Delete a stopped agent or team — y confirms, Enter does not"],
      ["i", "Open in ide2 (picker: Enter open · d diff · a all dirty)"],
      ["/", "Filter teams and agents"],
    ],
  },
  {
    title: "Composer (TYPING)",
    rows: [
      ["Enter · Ctrl+J", "Send · newline (also Shift+Enter / Opt+Enter)"],
      ["/ · @", "Slash commands (/steer, /auto-approve…) · @file picker"],
      ["Ctrl+G · Ctrl+C", "Steer the active turn now · clear the draft / interrupt (empty and idle: quit)"],
      ["Ctrl+P · Ctrl+X", "Pop the last queued message · clear the queue"],
      ["Opt+←/→ · Ctrl+W", "Jump a word (Alt+b/f) · delete a word back"],
      ["Ctrl+A/E · Ctrl+U/K", "Line start/end ($EDITOR at end of line) · kill (empty: ^U/^D scroll)"],
      ["Cmd+V · Ctrl+V", "Paste at the cursor (multi-line)"],
    ],
  },
  {
    title: "Board",
    rows: [
      ["Type + Enter", "Post to #channel (reply when a thread is open)"],
      ["↑↓ · j k", "Browse messages (newest at bottom) or channels"],
      ["[", "Jump to the nearest unread thread above (team threads)"],
      ["Enter · → · r", "Open the thread drawer (r: with the reply box focused)"],
      ["← · Tab", "Focus channels or close the drawer (Tab cycles #channel while drafting)"],
      ["p · R", "New post · refresh"],
      ["@", "Autocomplete @team, @agent or @all"],
      ["Ctrl+K · Ctrl+E", "Custom #channel (new post) · open $EDITOR — both at line end"],
      ["L", "Run vercel login"],
    ],
  },
  {
    title: "Conversation & Thread Reader (less keybindings)",
    rows: [
      ["j · ↓ · Enter · e", "Down one line (counts: 10j)"],
      ["k · ↑ · y · Ctrl+P", "Up one line (counts: 10k)"],
      ["d · u", "Down / up half a screen (Ctrl+D / Ctrl+U)"],
      ["Space · f · b · w", "Down / up a full screen (PgDn / PgUp)"],
      ["g · < · G · >", "Top (or line N) · bottom"],
      ["N%", "Jump N% into the history (e.g. 50%)"],
      ["/pat · ?pat", "Search forward / backward (!pat negates)"],
      ["n · N · Alt+u", "Next / previous match · toggle the highlight (Esc clears)"],
      ["&pat", "Filter to matching lines (& Enter clears)"],
      ["F", "Follow mode (tail and auto-scroll)"],
      ["c", "Copy the full conversation or thread"],
      ["r · h · q · ← · Tab", "Reply · help · leave the reader (→ also replies in a conversation)"],
    ],
  },
];

export type HelpLine =
  | { kind: "label"; text: string }
  | { kind: "row"; key: string; desc: string }
  | { kind: "note"; text: string }
  | { kind: "blank" };

const KEY_COL_MAX = 22;

/** Width of the aligned key column (longest key, capped) plus a 2-column gutter. */
export function helpKeyColumnWidth(sections: readonly HelpSection[] = HELP_SECTIONS): number {
  let w = 0;
  for (const s of sections) for (const [k] of s.rows) w = Math.max(w, displayWidth(k));
  return Math.min(KEY_COL_MAX, w) + 2;
}

/** Lays out sections into display lines for a column `width` wide (descriptions wrap under themselves). */
export function layoutHelpLines(sections: readonly HelpSection[], width: number, keyW = helpKeyColumnWidth()): HelpLine[] {
  const descW = Math.max(8, width - keyW);
  const out: HelpLine[] = [];
  sections.forEach((sec, i) => {
    if (i > 0) out.push({ kind: "blank" });
    out.push({ kind: "label", text: sec.title });
    for (const [key, desc] of sec.rows) {
      if (!key) {
        for (const line of wrapStyledSpans([{ text: desc }], Math.max(8, width - 2))) {
          out.push({ kind: "note", text: line.map((s) => s.text).join("") });
        }
        continue;
      }
      const wrapped = wrapStyledSpans([{ text: desc }], descW);
      wrapped.forEach((line, li) => {
        out.push({ kind: "row", key: li === 0 ? key : "", desc: line.map((s) => s.text).join("") });
      });
    }
  });
  return out;
}

/** Splits sections into two columns with roughly balanced line counts (order preserved). */
function splitColumns(sections: readonly HelpSection[], width: number, keyW: number): [HelpSection[], HelpSection[]] {
  const total = layoutHelpLines(sections, width, keyW).length;
  let best = 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 1; i < sections.length; i++) {
    const left = layoutHelpLines(sections.slice(0, i), width, keyW).length;
    const diff = Math.abs(left - (total - left));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return [sections.slice(0, best), sections.slice(best)];
}

function HelpLineView({ line, width, keyW }: { line: HelpLine; width: number; keyW: number }) {
  if (line.kind === "blank") return <box height={1} flexShrink={0} />;
  if (line.kind === "label") {
    return (
      <box height={1} flexShrink={0}>
        <SectionLabel label={truncateToWidth(line.text, width)} />
      </box>
    );
  }
  if (line.kind === "note") {
    return (
      <text fg={T.muted} wrapMode="none" height={1}>
        {truncateToWidth(line.text, width)}
      </text>
    );
  }
  return (
    <text wrapMode="none" height={1}>
      <span fg={T.ink}>{padToWidth(line.key, keyW)}</span>
      <span fg={T.dim}>{truncateToWidth(line.desc, Math.max(1, width - keyW))}</span>
    </text>
  );
}

/** Scrollable keybinding reference. Two columns at ≥ 110 columns; wordmark header only when there is room. */
export function HelpModal(props: HelpModalProps) {
  const { columns, rows } = useWindowSize();
  const width = dialogWidth(columns, 124, 40);
  const height = dialogHeight(rows, 48, 10);
  const innerW = width - DIALOG_CHROME_COLS;
  const showWordmark = rows >= 34 && columns >= 100;
  const twoColumns = columns >= 110;
  const headerRows = showWordmark ? WORDMARK_ROWS_WITH_TRAIL + 1 : 0;
  const footerRows = 2;
  const viewport = Math.max(1, height - DIALOG_CHROME_ROWS - headerRows - footerRows);
  // Content leaves 1 column for the scrollbar + 1 gap.
  const contentW = Math.max(10, innerW - 2);
  const colGap = 3;
  const colW = twoColumns ? Math.floor((contentW - colGap) / 2) : contentW;
  const keyW = Math.min(helpKeyColumnWidth(), Math.max(6, Math.floor(colW / 2)));

  const columnsLines = useMemo(() => {
    if (!twoColumns) return [layoutHelpLines(HELP_SECTIONS, colW, keyW)];
    const [left, right] = splitColumns(HELP_SECTIONS, colW, keyW);
    return [layoutHelpLines(left, colW, keyW), layoutHelpLines(right, colW, keyW)];
  }, [twoColumns, colW, keyW]);
  const total = Math.max(...columnsLines.map((c) => c.length));
  const maxOffset = Math.max(0, total - viewport);

  const [offset, setOffset] = useState(0);
  const offsetRef = useRef(0);
  const scrollTo = (next: number) => {
    const clamped = Math.max(0, Math.min(maxOffset, next));
    offsetRef.current = clamped;
    setOffset(clamped);
  };
  const clampedOffset = Math.min(offset, maxOffset);

  useKeyboard((key) => {
    if (
      key.name === "escape" ||
      key.name === "return" ||
      key.sequence === "q" ||
      key.sequence === "Q" ||
      key.sequence === "?" ||
      key.sequence === "h"
    ) {
      props.onClose();
      return;
    }
    const cur = Math.min(offsetRef.current, maxOffset);
    const page = Math.max(1, viewport - 1);
    if (key.name === "down" || key.sequence === "j") scrollTo(cur + 1);
    else if (key.name === "up" || key.sequence === "k") scrollTo(cur - 1);
    else if (key.name === "pagedown" || key.name === "space" || (key.ctrl && key.name === "d")) scrollTo(cur + page);
    else if (key.name === "pageup" || (key.ctrl && key.name === "u")) scrollTo(cur - page);
    else if (key.sequence === "g" || key.name === "home") scrollTo(0);
    else if (key.sequence === "G" || key.name === "end") scrollTo(maxOffset);
  });

  const scrollable = maxOffset > 0;
  const position = scrollable ? `${Math.min(total, clampedOffset + viewport)}/${total}` : undefined;

  return (
    <DialogFrame title={HELP_TITLE} width={width} height={height} bottomTitle={position}>
      {showWordmark ? (
        <box flexDirection="row" height={WORDMARK_ROWS_WITH_TRAIL} marginBottom={1} gap={3} flexShrink={0}>
          <Hq2Wordmark ground={T.elevated} />
          <box flexDirection="column" justifyContent="center">
            <text fg={T.ink} wrapMode="none" height={1}>
              <b>Terminal HQ for long-lived coding agents</b>
            </text>
            <text fg={T.muted} wrapMode="none" height={1}>
              {truncateToWidth("Press ? anytime (h inside the reader) to come back here.", Math.max(1, innerW - 26))}
            </text>
          </box>
        </box>
      ) : null}
      <box flexDirection="row" height={viewport} flexShrink={0} gap={1}>
        <box flexDirection="row" flexGrow={1} gap={colGap}>
          {columnsLines.map((lines, ci) => (
            <box key={ci} flexDirection="column" width={colW} height={viewport}>
              {lines.slice(clampedOffset, clampedOffset + viewport).map((line, i) => (
                <HelpLineView key={clampedOffset + i} line={line} width={colW} keyW={keyW} />
              ))}
            </box>
          ))}
        </box>
        <Scrollbar total={total} visible={viewport} offset={clampedOffset} height={viewport} />
      </box>
      <box height={1} marginTop={1} flexShrink={0}>
        <KeyHints
          width={innerW}
          hints={[
            ...(scrollable
              ? [
                  { key: "j/k", label: "scroll", priority: 2 },
                  { key: "PgUp/PgDn", label: "page", priority: 1 },
                  { key: "g/G", label: "top/bottom", priority: 0 },
                ]
              : []),
            { key: "esc", label: "close", priority: 3 },
          ]}
        />
      </box>
    </DialogFrame>
  );
}
