import { truncateToWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { type KeyHint, KeyHints } from "./KeyHints.js";

export type ToastLevel = "info" | "warn" | "error";

export interface Toast {
  id: string;
  level: ToastLevel;
  text: string;
}

export interface ToastStackProps {
  /** Newest last. The caller owns expiry. */
  toasts: Toast[];
  /** Max toast width in columns (default 48). */
  width?: number;
  /** Max visible toasts; the newest are kept (default 4). */
  max?: number;
}

const TOAST_GLYPH: Record<ToastLevel, string> = { info: "●", warn: "⚠", error: "✕" };

function toastColor(level: ToastLevel): string {
  return level === "error" ? T.danger : level === "warn" ? T.warn : T.focus;
}

/** Top-right, absolutely-positioned stack of single-line toasts on `T.elevated`. */
export function ToastStack({ toasts, width = 48, max = 4 }: ToastStackProps) {
  if (toasts.length === 0) return null;
  const shown = toasts.slice(-max);
  const textW = Math.max(1, width - 4);
  return (
    <box position="absolute" top={0} right={0} zIndex={200} flexDirection="column" alignItems="flex-end">
      {shown.map((t) => (
        <box key={t.id} height={1} backgroundColor={T.elevated} flexShrink={0}>
          <text wrapMode="none" height={1}>
            <span fg={toastColor(t.level)}>{`▌${TOAST_GLYPH[t.level]} `}</span>
            <span fg={T.ink}>{truncateToWidth(t.text.replace(/\s+/g, " ").trim(), textW)}</span>
            <span fg={T.ink}> </span>
          </text>
        </box>
      ))}
    </box>
  );
}

export interface ScrollbarProps {
  /** Total number of rows/lines in the content. */
  total: number;
  /** Rows visible in the viewport. */
  visible: number;
  /** Index of the first visible row. */
  offset: number;
  /** Track height in rows. */
  height: number;
}

/** Pure thumb geometry: `{ start, size }` in rows, or `null` when everything fits. */
export function scrollbarThumb(p: ScrollbarProps): { start: number; size: number } | null {
  const height = Math.max(0, Math.floor(p.height));
  if (p.total <= p.visible || height <= 0) return null;
  const size = Math.max(1, Math.min(height, Math.round((height * p.visible) / p.total)));
  const maxOffset = Math.max(1, p.total - p.visible);
  const ratio = Math.max(0, Math.min(1, p.offset / maxOffset));
  const start = Math.round((height - size) * ratio);
  return { start, size };
}

/** 1-column vertical scrollbar (faint track + dim thumb). Renders nothing when content fits. */
export function Scrollbar(props: ScrollbarProps) {
  const thumb = scrollbarThumb(props);
  if (!thumb) return null;
  const rows = Array.from({ length: Math.floor(props.height) }, (_, i) => i >= thumb.start && i < thumb.start + thumb.size);
  return (
    <box width={1} height={Math.floor(props.height)} flexDirection="column" flexShrink={0}>
      {rows.map((isThumb, i) => (
        <text key={i} wrapMode="none" height={1} width={1} fg={isThumb ? T.dim : T.faint}>
          {isThumb ? "┃" : "│"}
        </text>
      ))}
    </box>
  );
}

export interface SectionLabelProps {
  label: string;
  count?: number;
  /** Count colour tone; defaults to muted. Use `T.warn` for NEEDS YOU style sections. */
  countColor?: string;
}

/** Small dim uppercase section label with optional count (`NEEDS YOU 2`). */
export function SectionLabel({ label, count, countColor }: SectionLabelProps) {
  return (
    <text wrapMode="none" height={1}>
      <span fg={T.dim}>
        <b>{label.toUpperCase()}</b>
      </span>
      {count !== undefined ? <span fg={countColor ?? T.muted}>{` ${count}`}</span> : null}
    </text>
  );
}

export interface RuleProps {
  /** Explicit width in columns; omit to stretch across the parent. */
  width?: number;
  color?: string;
}

/** Horizontal hairline rule in `T.border`. */
export function Rule({ width, color }: RuleProps) {
  if (width !== undefined) {
    return (
      <text wrapMode="none" height={1} fg={color ?? T.border}>
        {"─".repeat(Math.max(0, width))}
      </text>
    );
  }
  return <box border={["top"]} borderColor={color ?? T.border} height={1} flexShrink={0} />;
}

export interface EmptyStateProps {
  title: string;
  /** Muted hint lines under the title. */
  hints?: string[];
  keyHints?: KeyHint[];
  /** Available columns (used to truncate and fit key hints). */
  width: number;
}

/** Centred empty-state block: title, muted hint lines and optional key hints. */
export function EmptyState({ title, hints = [], keyHints, width }: EmptyStateProps) {
  const w = Math.max(1, width - 2);
  return (
    <box flexDirection="column" flexGrow={1} justifyContent="center" alignItems="center">
      <text fg={T.ink} wrapMode="none" height={1}>
        <b>{truncateToWidth(title, w)}</b>
      </text>
      {hints.map((h, i) => (
        <text key={i} fg={T.muted} wrapMode="none" height={1}>
          {truncateToWidth(h, w)}
        </text>
      ))}
      {keyHints && keyHints.length > 0 ? (
        <box height={1} marginTop={1}>
          <KeyHints hints={keyHints} width={w} />
        </box>
      ) : null}
    </box>
  );
}
