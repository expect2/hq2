import type { InputRenderable } from "@opentui/core";
import { type MutableRefObject, type ReactNode, useEffect, useState } from "react";
import { brailleSpinner, isReducedMotion } from "../animations.js";
import { displayWidth, truncateToWidth, wrapStyledSpans } from "../text-wrap.js";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { type KeyHint, KeyHints } from "../ui/KeyHints.js";
import { toneColor } from "../ui/ModePill.js";

/**
 * Shared dialog building blocks for every hq2 modal.
 *
 * `ModalHost` only provides the dimmed backdrop + centering, so each modal draws exactly ONE rounded,
 * titled frame (`DialogFrame`). Inside it: form rows (`FieldRow` / `InputFieldRow`) with a dim label
 * column, ink values and a `T.focus` rail on the focused row (no colour floods), list rows
 * (`ListRow`) with a `T.selection` surface + `▸` marker in `T.focus`, coral `ErrorLine`s, a spinner
 * `BusyLabel` for async work and a two-tone `KeyHints` footer (`DialogFooter`). Never `[k]` brackets.
 */

export type DialogTone = "neutral" | "focus" | "warn" | "danger";

/** Columns consumed by the frame: 2 border columns + 1 padding column on each side. */
export const DIALOG_CHROME_COLS = 4;
/** Rows consumed by the frame: top + bottom border. */
export const DIALOG_CHROME_ROWS = 2;

/**
 * Resolves a dialog width that always fits the terminal: `preferred` capped at `columns - 2`
 * (one column of backdrop on each side) and never below `min` unless the terminal is narrower.
 */
export function dialogWidth(columns: number, preferred: number, min = 40): number {
  const cap = Math.max(10, columns - 2);
  return Math.max(Math.min(min, cap), Math.min(preferred, cap));
}

/** Resolves a dialog height that fits the terminal (`rows - 2`), clamped to `[min, preferred]`. */
export function dialogHeight(rows: number, preferred: number, min = 10): number {
  const cap = Math.max(6, rows - 2);
  return Math.max(Math.min(min, cap), Math.min(preferred, cap));
}

export interface DialogFrameProps {
  /** Rendered in the top-left border. */
  title: string;
  /** Total width in columns (including borders). */
  width: number;
  /** Total height in rows (including borders). Omit to size to content. */
  height?: number;
  /** Plain hint rendered in the bottom-right border (e.g. `esc close`). */
  bottomTitle?: string;
  /** Border tone (default neutral `T.borderStrong`). */
  tone?: DialogTone;
  /**
   * Embedded inside another dialog (Settings sections): no frame of its own — just a column with a
   * bold ink title row, so frames never nest.
   */
  embedded?: boolean;
  /** Optional right-aligned text on the embedded title row (ignored when framed). */
  embeddedAside?: string;
  children?: ReactNode;
}

/** The single rounded, titled frame every modal draws. */
export function DialogFrame({ title, width, height, bottomTitle, tone = "neutral", embedded, embeddedAside, children }: DialogFrameProps) {
  if (embedded) {
    return (
      <box flexDirection="column" flexGrow={1} backgroundColor={T.elevated}>
        <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0} marginBottom={1}>
          <text fg={T.ink} wrapMode="none" height={1}>
            <b>{title}</b>
          </text>
          {embeddedAside ? (
            <text fg={T.muted} wrapMode="none" height={1}>
              {embeddedAside}
            </text>
          ) : null}
        </box>
        {children}
      </box>
    );
  }
  const border = tone === "neutral" ? T.borderStrong : toneColor(tone);
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={border}
      title={` ${truncateToWidth(title, Math.max(1, width - 6))} `}
      titleColor={T.ink}
      titleAlignment="left"
      bottomTitle={bottomTitle ? ` ${truncateToWidth(bottomTitle, Math.max(1, width - 6))} ` : undefined}
      bottomTitleAlignment="right"
      backgroundColor={T.elevated}
      width={width}
      height={height}
      maxWidth="100%"
      maxHeight="100%"
      paddingLeft={1}
      paddingRight={1}
      flexDirection="column"
      flexShrink={0}
    >
      {children}
    </box>
  );
}

/** Focus rail glyph shown left of the focused form row. */
export const FOCUS_RAIL = "▎";

export interface FieldRowProps {
  label: string;
  /** Label column width (columns, excluding the 2-col rail). */
  labelWidth?: number;
  focused: boolean;
  /** Plain value (ink). Ignored when `children` is given. */
  value?: string;
  /** Value colour override (e.g. `T.muted` for placeholders). */
  valueColor?: string;
  /** Max value width in columns (truncated with `…`). */
  valueWidth?: number;
  children?: ReactNode;
}

/** One single-line form row: `▎ Label        value`. Focus = `T.focus` rail, never a background flood. */
export function FieldRow({ label, labelWidth = 16, focused, value, valueColor, valueWidth, children }: FieldRowProps) {
  return (
    <box flexDirection="row" height={1} flexShrink={0}>
      <text width={2} height={1} wrapMode="none" fg={T.focus}>
        {focused ? `${FOCUS_RAIL} ` : "  "}
      </text>
      <text width={labelWidth} height={1} wrapMode="none" fg={focused ? T.ink : T.dim}>
        {focused ? <b>{truncateToWidth(label, labelWidth - 1)}</b> : truncateToWidth(label, labelWidth - 1)}
      </text>
      {children ?? (
        <text fg={valueColor ?? T.ink} height={1} wrapMode="none">
          {valueWidth !== undefined ? truncateToWidth(value ?? "", valueWidth) : (value ?? "")}
        </text>
      )}
    </box>
  );
}

/** Spans for a cycler value: `‹ value ›` with focus-coloured arrows when focused, plus an optional muted note. */
export function CycleValue({ value, note, focused, width }: { value: string; note?: string; focused: boolean; width?: number }) {
  const arrow = focused ? T.focus : T.faint;
  const max = width ?? 200;
  const valueText = truncateToWidth(value, Math.max(1, max - 4));
  const noteBudget = Math.max(0, max - displayWidth(valueText) - 5);
  return (
    <text height={1} wrapMode="none">
      <span fg={arrow}>{"‹ "}</span>
      <span fg={T.ink}>{valueText}</span>
      <span fg={arrow}>{" ›"}</span>
      {note && noteBudget > 2 ? <span fg={T.muted}>{` ${truncateToWidth(note, noteBudget)}`}</span> : null}
    </text>
  );
}

/** Toggle value: `◉ on` (ink) / `○ off` (muted). Never bracketed. */
export function ToggleValue({ on, onLabel = "on", offLabel = "off", note, width }: { on: boolean; onLabel?: string; offLabel?: string; note?: string; width?: number }) {
  const label = on ? onLabel : offLabel;
  const noteBudget = Math.max(0, (width ?? 200) - displayWidth(label) - 3);
  return (
    <text height={1} wrapMode="none">
      <span fg={on ? T.focus : T.muted}>{on ? "◉ " : "○ "}</span>
      <span fg={on ? T.ink : T.dim}>{label}</span>
      {note && noteBudget > 2 ? <span fg={T.muted}>{` ${truncateToWidth(note, noteBudget)}`}</span> : null}
    </text>
  );
}

export interface InputFieldRowProps {
  label: string;
  labelWidth?: number;
  focused: boolean;
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  inputRef: MutableRefObject<InputRenderable | null>;
}

/** Form row hosting a native single-line input on an inset `T.pane` well. */
export function InputFieldRow({ label, labelWidth = 16, focused, value, onChange, placeholder, inputRef }: InputFieldRowProps) {
  return (
    <FieldRow label={label} labelWidth={labelWidth} focused={focused}>
      <SingleLineInput
        value={value}
        onChange={onChange}
        focused={focused}
        placeholder={placeholder}
        backgroundColor={T.pane}
        focusedBackgroundColor={T.pane}
        textColor={T.ink}
        focusedTextColor={T.ink}
        accentColor={T.focus}
        inputRef={inputRef}
      />
    </FieldRow>
  );
}

export interface ListRowProps {
  selected: boolean;
  /** Surface behind unselected rows (default `T.elevated`). */
  background?: string;
  children?: ReactNode;
  height?: number;
}

/** Selectable list row: `T.selection` surface + `▸` in `T.focus` when selected. */
export function ListRow({ selected, background, children, height = 1 }: ListRowProps) {
  return (
    <box
      flexDirection="row"
      height={height}
      flexShrink={0}
      backgroundColor={selected ? T.selection : (background ?? T.elevated)}
    >
      <text width={2} height={1} wrapMode="none" fg={T.focus}>
        {selected ? "▸ " : "  "}
      </text>
      <box flexDirection="column" flexGrow={1}>
        {children}
      </box>
    </box>
  );
}

/** Coral error line(s): `✕ message`, word-wrapped. */
export function ErrorLine({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return (
    <box marginTop={1} flexShrink={0}>
      <text fg={T.danger} wrapMode="word">
        {`✕ ${text}`}
      </text>
    </box>
  );
}

/** Mint success / status line: `✓ message` (single line, truncated). */
export function StatusLine({ text, width }: { text: string | null | undefined; width: number }) {
  if (!text) return null;
  return (
    <box marginTop={1} height={1} flexShrink={0}>
      <text fg={T.working} wrapMode="none" height={1}>
        {truncateToWidth(`✓ ${text}`, Math.max(1, width))}
      </text>
    </box>
  );
}

/** Spinner frame counter that ticks only while `active` (frozen under reduced motion). */
export function useSpinnerFrame(active: boolean, intervalMs = 90): number {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!active || isReducedMotion()) return;
    const id = setInterval(() => setFrame((f) => f + 1), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return frame;
}

/** Inline async progress: `⠋ Installing…` in `T.working` (spinner) + ink label. Renders nothing when idle. */
export function BusyLabel({ busy, label }: { busy: boolean; label: string }) {
  const frame = useSpinnerFrame(busy);
  if (!busy) return null;
  return (
    <text wrapMode="none" height={1}>
      <span fg={T.working}>{`${brailleSpinner(frame)} `}</span>
      <span fg={T.ink}>{label}</span>
    </text>
  );
}

export interface DialogFooterProps {
  hints: KeyHint[];
  /** Inner width of the dialog (columns). */
  width: number;
  /** Optional async-progress label shown on the right with a spinner while `busy`. */
  busy?: boolean;
  busyLabel?: string;
  marginTop?: number;
}

/** Two-tone key-hint footer row, with a spinner status on the right while busy. */
export function DialogFooter({ hints, width, busy = false, busyLabel = "Working…", marginTop = 1 }: DialogFooterProps) {
  const busyW = busy ? displayWidth(busyLabel) + 3 : 0;
  return (
    <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0} marginTop={marginTop}>
      <KeyHints hints={hints} width={Math.max(0, width - busyW)} />
      <BusyLabel busy={busy} label={busyLabel} />
    </box>
  );
}

/** Word-wrapped rows of a `Note` at `width` columns (exactly the rows `Note` renders). */
export function wrapNoteLines(text: string, width: number): string[] {
  return wrapStyledSpans([{ text }], Math.max(1, Math.floor(width))).map((l) => l.map((s) => s.text).join(""));
}

/** Rows a wrapping `Note` occupies — use it when budgeting dialog rows. */
export function noteRows(text: string, width: number): number {
  return wrapNoteLines(text, width).length;
}

/**
 * Muted helper text. Word-wraps to `width` by default (height = `noteRows(text, width)`);
 * `wrap={false}` keeps it to one truncated row.
 */
export function Note({ text, width, color, wrap = true }: { text: string; width: number; color?: string; wrap?: boolean }) {
  const fg = color ?? T.muted;
  if (!wrap) {
    return (
      <text fg={fg} wrapMode="none" height={1}>
        {truncateToWidth(text, Math.max(1, width))}
      </text>
    );
  }
  const lines = wrapNoteLines(text, width);
  return (
    <box flexDirection="column" height={lines.length} flexShrink={0}>
      {lines.map((line, i) => (
        <text key={i} fg={fg} wrapMode="none" height={1}>
          {truncateToWidth(line, Math.max(1, width))}
        </text>
      ))}
    </box>
  );
}

/**
 * Viewport math for a selectable list: keeps `selected` inside a window of `visible` rows.
 * Returns the first visible index.
 */
export function windowStart(total: number, visible: number, selected: number, current = 0): number {
  if (total <= visible) return 0;
  const maxStart = Math.max(0, total - visible);
  let start = Math.min(Math.max(0, current), maxStart);
  if (selected < start) start = selected;
  else if (selected >= start + visible) start = selected - visible + 1;
  return Math.max(0, Math.min(start, maxStart));
}
