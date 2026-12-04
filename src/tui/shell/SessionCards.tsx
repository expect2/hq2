/**
 * Reusable "needs-you" cards for agent surfaces (full-screen `SessionView`, the Agents preview pane
 * and the Assistant view). Every card is built on the shared rounded `Card` primitive with its label
 * in the border title, and keeps the choices that belong to it ON the card as two-tone `key label`
 * chips (`y Allow  n Deny`) — never `[k]` brackets.
 *
 * Row contract: every card renders exactly the rows reported by its `*_ROWS` constant /
 * `compute…Rows` helper (border top + content rows + border bottom) so callers can budget vertical
 * space for the conversation viewport precisely. No card adds margins.
 */
import type { PendingNotificationAuthRequest } from "../../shared/protocol.js";
import type { StyledSpan } from "../markdown.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import { QUOTA_GLYPH, T } from "../tokens.js";
import { Card, type CardTone } from "../ui/index.js";

/** One choice that belongs to a card: `key` in bold ink, `label` in the tone colour (default dim). */
export interface CardChoice {
  key: string;
  label: string;
  /** `working` = affirmative, `danger` = destructive / deny, `warn` = elevated grant, default neutral. */
  tone?: "working" | "danger" | "warn" | "focus" | "neutral";
}

/** A card body line: plain text (rendered in ink) or pre-styled spans. Always rendered on ONE row. */
export type CardLine = string | StyledSpan[];

const CHOICE_GAP = 2;

/** Foreground colour of a choice label for its tone. */
export function choiceColor(tone: CardChoice["tone"]): string {
  switch (tone) {
    case "working":
      return T.working;
    case "danger":
      return T.danger;
    case "warn":
      return T.warn;
    case "focus":
      return T.focus;
    default:
      return T.dim;
  }
}

/** Display width of a choice chip (`key label`). */
export function cardChoiceWidth(choice: CardChoice): number {
  return displayWidth(choice.key) + (choice.label ? 1 + displayWidth(choice.label) : 0);
}

/**
 * Greedy, order-preserving wrap of choice chips into rows of at most `width` columns.
 * A chip wider than `width` gets its own row (its label is truncated when rendered).
 * Returns `[]` for no choices.
 */
export function layoutCardChoices(choices: readonly CardChoice[], width: number): CardChoice[][] {
  const w = Math.max(1, Math.floor(width));
  const rows: CardChoice[][] = [];
  let current: CardChoice[] = [];
  let used = 0;
  for (const c of choices) {
    const cw = cardChoiceWidth(c);
    const need = current.length === 0 ? cw : used + CHOICE_GAP + cw;
    if (current.length > 0 && need > w) {
      rows.push(current);
      current = [c];
      used = cw;
    } else {
      current.push(c);
      used = need;
    }
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

/** Truncates a span list so its total display width is at most `width` (adds `…` on cut). */
export function fitSpans(spans: readonly StyledSpan[], width: number): StyledSpan[] {
  const out: StyledSpan[] = [];
  let left = Math.max(0, Math.floor(width));
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i]!;
    if (left <= 0) break;
    const w = displayWidth(sp.text);
    if (w <= left) {
      out.push(sp);
      left -= w;
      continue;
    }
    out.push({ ...sp, text: truncateToWidth(sp.text, left) });
    left = 0;
  }
  return out;
}

function SpanRow({ spans, width }: { spans: readonly StyledSpan[]; width: number }) {
  const fitted = fitSpans(spans, width);
  return (
    <text wrapMode="none" height={1} fg={T.ink}>
      {fitted.map((sp, i) => (
        <span key={i} fg={sp.fg ?? T.ink} bg={sp.bg}>
          {sp.bold ? <b>{sp.text}</b> : sp.text}
        </span>
      ))}
    </text>
  );
}

/** One row of choice chips, `key label  key label`. */
export function CardChoicesRow({ choices, width }: { choices: readonly CardChoice[]; width: number }) {
  const spans: StyledSpan[] = [];
  choices.forEach((c, i) => {
    if (i > 0) spans.push({ text: " ".repeat(CHOICE_GAP) });
    spans.push({ text: c.key, fg: T.ink, bold: true });
    if (c.label) spans.push({ text: ` ${c.label}`, fg: choiceColor(c.tone) });
  });
  return <SpanRow spans={spans} width={width} />;
}

/** Inner text width of a card whose outer width is `width` (rounded border 2 + padding 2). */
export function cardInnerWidth(width: number): number {
  return Math.max(8, Math.floor(width) - 4);
}

/** Rows rendered by `ActionCard` for `lineCount` body lines and `choices` at outer `width`. */
export function computeActionCardRows(lineCount: number, choices: readonly CardChoice[] = [], width = 80): number {
  return 2 + Math.max(0, lineCount) + layoutCardChoices(choices, cardInnerWidth(width)).length;
}

export interface ActionCardProps {
  /** Border title (keep it short; it is truncated to fit). */
  title: string;
  tone?: CardTone;
  /** Body lines; each is truncated to a single row. */
  lines?: CardLine[];
  /** Choices shown on the card, wrapped onto extra rows when they don't fit. */
  choices?: CardChoice[];
  /** Optional right-aligned bottom-border label. */
  bottomTitle?: string;
  /** Outer width in columns (used for truncation / chip wrapping; the card itself stretches). */
  width: number;
}

/** Generic needs-you card: title in the border, one-row body lines, then choice chips. */
export function ActionCard({ title, tone = "warn", lines = [], choices = [], bottomTitle, width }: ActionCardProps) {
  const inner = cardInnerWidth(width);
  const choiceRows = layoutCardChoices(choices, inner);
  return (
    <Card title={truncateToWidth(title, Math.max(4, width - 6))} tone={tone} bottomTitle={bottomTitle}>
      {lines.map((line, i) =>
        typeof line === "string" ? (
          <text key={`l:${i}`} wrapMode="none" height={1} fg={T.ink}>
            {truncateToWidth(line, inner)}
          </text>
        ) : (
          <SpanRow key={`l:${i}`} spans={line} width={inner} />
        ),
      )}
      {choiceRows.map((row, i) => (
        <CardChoicesRow key={`c:${i}`} choices={row} width={inner} />
      ))}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Notification authorization
// ---------------------------------------------------------------------------------------------

/** Rows rendered by `NotificationAuthCard` (border 2 + message 1 + choices 1). */
export const NOTIFICATION_AUTH_CARD_ROWS = 4;

export interface NotificationAuthCardProps {
  request: PendingNotificationAuthRequest;
  /** Outer width in columns. Must be ≥ 40 for the choices to stay on one row. */
  width: number;
}

/** One-time "allow this agent to notify you" prompt with `y Allow` / `n Deny` on the card. */
export function NotificationAuthCard({ request, width }: NotificationAuthCardProps) {
  const msg = `${request.title ? `${request.title}: ` : ""}${request.message}`.replace(/\s+/g, " ").trim();
  const inner = cardInnerWidth(width);
  const choices: CardChoice[] = [
    { key: "y", label: `Allow ${request.agentName} (permanent)`, tone: "working" },
    { key: "n", label: "Deny", tone: "danger" },
  ];
  return (
    <Card
      title={truncateToWidth(`⚠ ALLOW USER NOTIFICATIONS — ${request.agentLabel}`, Math.max(4, width - 6))}
      tone="warn"
    >
      <text wrapMode="none" height={1} fg={T.ink}>
        {truncateToWidth(msg, inner)}
      </text>
      <CardChoicesRow choices={choices} width={inner} />
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Waiting for input (legacy tmux prompt without a structured interaction)
// ---------------------------------------------------------------------------------------------

/** Rows rendered by `WaitingForInputCard` (border 2 + detail 1 + choices 1). */
export const WAITING_FOR_INPUT_CARD_ROWS = 4;

export const DEFAULT_WAITING_CHOICES: CardChoice[] = [
  { key: "1", label: "Allow", tone: "working" },
  { key: "a", label: "Always", tone: "warn" },
  { key: "n", label: "Deny", tone: "danger" },
  { key: "t", label: "Open tmux", tone: "neutral" },
];

export interface WaitingForInputCardProps {
  /** `session.statusDetail` — what the agent is waiting on. */
  detail?: string;
  /** Override the default `1 Allow  a Always  n Deny  t Open tmux` choices (kept to ONE row). */
  choices?: CardChoice[];
  width: number;
}

/** Gold card for a session whose native CLI is blocked on a prompt hq2 can't parse structurally. */
export function WaitingForInputCard({ detail, choices = DEFAULT_WAITING_CHOICES, width }: WaitingForInputCardProps) {
  const inner = cardInnerWidth(width);
  return (
    <Card title="⚠ WAITING FOR INPUT" tone="warn">
      <text wrapMode="none" height={1} fg={detail ? T.ink : T.dim}>
        {truncateToWidth(detail?.replace(/\s+/g, " ").trim() || "The agent is waiting for your response.", inner)}
      </text>
      <CardChoicesRow choices={choices} width={inner} />
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Quota paused
// ---------------------------------------------------------------------------------------------

/** Rows rendered by `QuotaPausedCard` (border 2 + detail 1 + choices 1). */
export const QUOTA_PAUSED_CARD_ROWS = 4;

export interface QuotaPausedCardProps {
  harness: string;
  /** Model-family quota bucket (e.g. `fable`). */
  bucket?: string;
  /** `session.statusDetail` (e.g. reset time). */
  detail?: string;
  width: number;
}

/** Gold card for a session paused on a harness quota, with resume choices on the card. */
export function QuotaPausedCard({ harness, bucket, detail, width }: QuotaPausedCardProps) {
  const inner = cardInnerWidth(width);
  const scope = bucket ? `${harness}/${bucket}` : harness;
  const choices: CardChoice[] = [
    { key: "U", label: "Clear & resume", tone: "working" },
    { key: "↵", label: "Message to probe", tone: "neutral" },
  ];
  return (
    <Card title={`${QUOTA_GLYPH} QUOTA PAUSED (${scope})`} tone="warn">
      <text wrapMode="none" height={1} fg={detail ? T.ink : T.dim}>
        {truncateToWidth(detail?.replace(/\s+/g, " ").trim() || "Paused until the quota window resets.", inner)}
      </text>
      <CardChoicesRow choices={choices} width={inner} />
    </Card>
  );
}
