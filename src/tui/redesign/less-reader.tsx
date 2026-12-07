import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, useState, type MutableRefObject } from "react";
import { T } from "../tokens.js";
import { truncateToWidth, wrapTextLines } from "../text-wrap.js";

// =========================================================================
// 1. Declarative READER command table (single source of truth for dispatch,
//    footer hints, and Help dialog — per #754, #765, #767, #770, #773)
// =========================================================================

export type ReaderCommandId =
  | "reader.line-down"
  | "reader.line-up"
  | "reader.half-down"
  | "reader.half-up"
  | "reader.page-down"
  | "reader.page-up"
  | "reader.top-or-line"
  | "reader.bottom-or-line"
  | "reader.percent"
  | "reader.search-fwd"
  | "reader.search-bwd"
  | "reader.search-next"
  | "reader.search-prev"
  | "reader.search-toggle-hl"
  | "reader.filter"
  | "reader.follow"
  | "reader.zoom"
  | "reader.help"
  | "reader.type"
  | "reader.leave";

export interface ReaderKeyMatchContext {
  /** Whether arrows ↑/↓ are used for item selection (ConversationPane posts / Thread passages) instead of 1-line scroll. */
  arrowsSelectItems?: boolean;
  /** Whether Enter opens an item (ConversationPane / ThreadDrawer) vs scrolls down 1 line (Watching). */
  enterOpensItem?: boolean;
}

export interface ReaderCommandDef {
  id: ReaderCommandId;
  keys: string;
  shortKey: string;
  shortLabel: string;
  description: string;
  /** Show in standard footer hints when in READER mode. */
  footerGroup?: "core" | "nav" | "tools";
  matches: (key: KeyEvent, ctx: ReaderKeyMatchContext) => boolean;
}

export const READER_COMMANDS: readonly ReaderCommandDef[] = [
  {
    id: "reader.line-down",
    keys: "j / e / ↓",
    shortKey: "j/k",
    shortLabel: "scroll",
    description: "Scroll down 1 line (or N lines with count, e.g. 10j; aliases: e, ^E, ^N, ^J)",
    footerGroup: "core",
    matches: (key, ctx) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "e" || key.name === "n" || key.name === "j";
      if (key.sequence === "j" || key.sequence === "e") return true;
      if (!ctx.arrowsSelectItems && key.name === "down") return true;
      if (!ctx.enterOpensItem && (key.name === "return" || key.name === "kpenter")) return true;
      return false;
    },
  },
  {
    id: "reader.line-up",
    keys: "k / y / ↑",
    shortKey: "k/y",
    shortLabel: "up",
    description: "Scroll up 1 line (or N lines with count, e.g. 20k; aliases: y, ^Y, ^P)",
    matches: (key, ctx) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "y" || key.name === "p";
      if (key.sequence === "k" || key.sequence === "y") return true;
      if (!ctx.arrowsSelectItems && key.name === "up") return true;
      return false;
    },
  },
  {
    id: "reader.half-down",
    keys: "d / ^D",
    shortKey: "u/d",
    shortLabel: "half",
    description: "Half a screen down (or N lines with count)",
    footerGroup: "core",
    matches: (key) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "d";
      return key.sequence === "d";
    },
  },
  {
    id: "reader.half-up",
    keys: "u / ^U",
    shortKey: "u",
    shortLabel: "half up",
    description: "Half a screen up (or N lines with count)",
    matches: (key) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "u";
      return key.sequence === "u";
    },
  },
  {
    id: "reader.page-down",
    keys: "Space / f / PgDn",
    shortKey: "f/b",
    shortLabel: "page",
    description: "Full screen down with 1-line overlap (or N lines with count, e.g. 3f; aliases: z, ^F, ^V)",
    matches: (key) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "f" || key.name === "v";
      return (
        key.name === "space" ||
        key.name === "pagedown" ||
        key.sequence === " " ||
        key.sequence === "f" ||
        key.sequence === "z"
      );
    },
  },
  {
    id: "reader.page-up",
    keys: "b / w / PgUp",
    shortKey: "b/w",
    shortLabel: "page up",
    description: "Full screen up with 1-line overlap (or N lines with count; aliases: ^B, Alt+v)",
    matches: (key) => {
      if (key.meta) return key.name === "v";
      if (key.ctrl) return key.name === "b";
      return key.name === "pageup" || key.sequence === "b" || key.sequence === "w";
    },
  },
  {
    id: "reader.top-or-line",
    keys: "g / < / Ng",
    shortKey: "g/G/%",
    shortLabel: "jump",
    description: "Top of full history, or displayed line N (e.g. 20g)",
    footerGroup: "core",
    matches: (key) => {
      if (key.ctrl || key.meta) return false;
      return key.sequence === "g" || key.sequence === "<" || key.name === "home";
    },
  },
  {
    id: "reader.bottom-or-line",
    keys: "G / > / NG",
    shortKey: "G",
    shortLabel: "bottom",
    description: "Bottom of full history, or displayed line N (e.g. 20G)",
    matches: (key) => {
      if (key.ctrl || key.meta) return false;
      return key.sequence === "G" || key.sequence === ">" || key.name === "end";
    },
  },
  {
    id: "reader.percent",
    keys: "N% / %",
    shortKey: "%",
    shortLabel: "percent",
    description: "Jump to N% of full history (bare % jumps to top)",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "%",
  },
  {
    id: "reader.search-fwd",
    keys: "/pat",
    shortKey: "/ ?",
    shortLabel: "search",
    description: "Search forward across full history (!pat negates; smart-case regex)",
    footerGroup: "tools",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "/",
  },
  {
    id: "reader.search-bwd",
    keys: "?pat",
    shortKey: "?",
    shortLabel: "search back",
    description: "Search backward from bottom of viewport (!pat negates)",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "?",
  },
  {
    id: "reader.search-next",
    keys: "n",
    shortKey: "n/N",
    shortLabel: "match",
    description: "Next match in last search direction (supports counts, wraps)",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "n",
  },
  {
    id: "reader.search-prev",
    keys: "N",
    shortKey: "N",
    shortLabel: "prev match",
    description: "Previous match (reverse of last search direction)",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "N",
  },
  {
    id: "reader.search-toggle-hl",
    keys: "Alt+u",
    shortKey: "Alt+u",
    shortLabel: "highlight",
    description: "Toggle search highlight on/off while keeping the search pattern",
    matches: (key) => Boolean(key.meta) && !key.ctrl && key.name === "u",
  },
  {
    id: "reader.filter",
    keys: "&pat",
    shortKey: "&",
    shortLabel: "filter",
    description: "Show only matching lines across full history (!pat negates, empty clears)",
    footerGroup: "tools",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "&",
  },
  {
    id: "reader.follow",
    keys: "F",
    shortKey: "F",
    shortLabel: "follow",
    description: "Follow new output at bottom (Esc, q, or ^C stops follow while staying in READER)",
    footerGroup: "tools",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "F",
  },
  {
    id: "reader.zoom",
    keys: "o",
    shortKey: "o",
    shortLabel: "zoom",
    description: "Toggle full-width zoom on the active reader pane",
    footerGroup: "tools",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "o",
  },
  {
    id: "reader.type",
    keys: "r / →",
    shortKey: "r/→",
    shortLabel: "type",
    description: "Return to TYPING mode in the message box",
    footerGroup: "nav",
    matches: (key) => !key.ctrl && !key.meta && (key.sequence === "r" || key.sequence === "i"),
  },
  {
    id: "reader.help",
    keys: "h",
    shortKey: "h",
    shortLabel: "help",
    description: "Open hq2 keyboard shortcuts help",
    footerGroup: "nav",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "h",
  },
  {
    id: "reader.leave",
    keys: "q / ←",
    shortKey: "q/←",
    shortLabel: "back",
    description: "Stop follow if active; otherwise close thread or move focus to sidebar",
    footerGroup: "nav",
    matches: (key) => !key.ctrl && !key.meta && (key.sequence === "q" || key.sequence === "Q"),
  },
];

export function matchReaderCommand(
  key: KeyEvent,
  ctx: ReaderKeyMatchContext = {},
): ReaderCommandDef | null {
  for (const cmd of READER_COMMANDS) {
    if (cmd.matches(key, ctx)) return cmd;
  }
  return null;
}

/**
 * Generates global footer `<KeyHints>` items directly from `READER_COMMANDS` (zero hand-duplicated drift).
 */
export function buildReaderFooterHints(opts: {
  narrow: boolean;
  isThread: boolean;
  isWatching: boolean;
  followMode: boolean;
  zoomed: boolean;
  enterLabel?: string;
}): Array<{ key: string; label: string }> {
  const byId = new Map(READER_COMMANDS.map((c) => [c.id, c]));
  const pick = (id: ReaderCommandId, labelOverride?: string) => {
    const cmd = byId.get(id)!;
    return { key: cmd.shortKey, label: labelOverride ?? cmd.shortLabel };
  };

  if (opts.followMode) {
    return [
      { key: "Esc/q/^C", label: "stop follow" },
      pick("reader.zoom", opts.zoomed ? "unzoom" : "zoom"),
      pick("reader.type"),
      pick("reader.help"),
    ];
  }

  if (opts.narrow) {
    return [
      pick("reader.line-down"),
      pick("reader.top-or-line"),
      pick("reader.follow"),
      pick("reader.type"),
      { key: "Esc", label: opts.isThread ? "close" : "back" },
    ];
  }

  return [
    pick("reader.line-down"),
    pick("reader.half-down"),
    pick("reader.top-or-line"),
    pick("reader.follow"),
    pick("reader.zoom", opts.zoomed ? "unzoom" : "zoom"),
    ...(!opts.isWatching && opts.enterLabel ? [{ key: "↵", label: opts.enterLabel }] : []),
    pick("reader.type"),
    pick("reader.help"),
    { key: "q/←", label: opts.isThread ? "channel" : opts.isWatching ? "back" : "sidebar" },
  ];
}

/**
 * Generates READER help modal rows directly from `READER_COMMANDS`.
 */
export function buildReaderHelpRows(): Array<{ keys: string; description: string }> {
  return READER_COMMANDS.map((cmd) => ({
    keys: cmd.keys,
    description: cmd.description,
  }));
}

// =========================================================================
// 2. Single rendered-text basis + width-cached displayed-row estimation
// =========================================================================

/**
 * Converts Markdown source into the plain visible lines that OpenTUI `<markdown conceal={true}>`
 * renders on screen (stripping syntax markers like `**`, `` ` ``, `[label](url)` -> `label`,
 * `# `, `> `, and fence delimiter lines while preserving code block content and table cell text).
 *
 * Used as the single shared text basis for displayed-row counting, whole-history search, and `&` filter.
 */
export function stripMarkdownSyntaxToPlainLines(raw: string): string[] {
  const inputLines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < inputLines.length; i++) {
    const line = inputLines[i]!;
    const trimmed = line.trim();

    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Markdown table delimiter row (e.g. |---|---|) is drawn as a border, not prose text
    if (/^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)) {
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push("───");
      continue;
    }

    let plain = line;
    // Strip leading blockquote markers
    plain = plain.replace(/^\s*(?:>\s*)+/, "");
    // Strip ATX heading markers
    plain = plain.replace(/^\s*#{1,6}\s+/, "");
    // Markdown links & images: ![alt](url) / [label](url) -> label
    plain = plain.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
    // Inline code spans: `code` -> code
    plain = plain.replace(/`([^`]+)`/g, "$1");
    // Bold / italic / strikethrough markers (preserve inner text cleanly)
    plain = plain.replace(/\*\*([^*]+)\*\*/g, "$1");
    plain = plain.replace(/__([^_]+)__/g, "$1");
    plain = plain.replace(/~~([^~]+)~~/g, "$1");
    plain = plain.replace(/(?<!\w)\*([^*]+)\*(?!\w)/g, "$1");
    plain = plain.replace(/(?<!\w)_([^_]+)_(?!\w)/g, "$1");

    // Table row: join cells cleanly
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      plain = trimmed
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim())
        .join("  ");
    }

    out.push(plain);
  }

  return out;
}

export interface ReaderHistoryItem {
  id: string;
  /** Optional 1-line header (author + role + time) rendered above the body. */
  headerText?: string;
  /** Raw Markdown or plain body text. */
  bodyText: string;
  /** Whether bodyText is rendered via `<markdown>` (default true). */
  isMarkdown?: boolean;
  /** Extra chrome rows (e.g., top margin spacing, reply count link, artifact card rows). */
  extraChromeRows?: number;
}

const DISPLAY_ROW_CACHE = new Map<string, number>();
const DISPLAY_ROW_CACHE_MAX = 8000;

/**
 * Computes wrapped terminal row count for a single item at active content width `innerW`.
 * Cached by `(id, innerW, textLength, headerLength, extraChromeRows)` and invalidated naturally
 * whenever terminal width, zoom, or message content changes.
 */
export function estimateItemDisplayRows(item: ReaderHistoryItem, innerW: number): number {
  const safeW = Math.max(12, innerW);
  const chrome = item.extraChromeRows ?? 0;
  const headerRows = item.headerText ? 1 : 0;
  const key = `${item.id}@${safeW}:${item.bodyText.length}:${headerRows}:${chrome}:${item.isMarkdown === false ? 0 : 1}`;
  const cached = DISPLAY_ROW_CACHE.get(key);
  if (cached !== undefined) return cached;

  const plainLines =
    item.isMarkdown === false
      ? item.bodyText.replace(/\r\n/g, "\n").split("\n")
      : stripMarkdownSyntaxToPlainLines(item.bodyText);

  let bodyRows = 0;
  for (const line of plainLines) {
    if (line.length === 0) {
      bodyRows += 1;
    } else {
      bodyRows += wrapTextLines(line, safeW).length;
    }
  }
  const total = Math.max(1, headerRows + Math.max(1, bodyRows) + chrome);

  if (DISPLAY_ROW_CACHE.size >= DISPLAY_ROW_CACHE_MAX) {
    DISPLAY_ROW_CACHE.clear();
  }
  DISPLAY_ROW_CACHE.set(key, total);
  return total;
}

// =========================================================================
// 3. Hybrid exact (mounted native geometry) + estimated (unmounted) layout
// =========================================================================

export interface HybridItemSpan {
  itemIndex: number;
  id: string;
  /** 0-based displayed terminal row offset from top of the FULL history. */
  globalTop: number;
  /** Displayed terminal row height (exact native height when mounted, wrapped estimate when unmounted). */
  height: number;
  mounted: boolean;
}

export interface HybridLineLayout {
  items: HybridItemSpan[];
  startIndex: number;
  unmountedLinesAbove: number;
  mountedScrollHeight: number;
  viewportHeight: number;
  totalLines: number;
  maxGlobalScroll: number;
  /** Leading rows inside scrollbox before the first mounted item (e.g. Thread root + divider + hidden banner). */
  leadingMountedRows: number;
}

export function buildHybridLineLayout(params: {
  items: readonly ReaderHistoryItem[];
  startIndex: number;
  scrollBox: ScrollBoxRenderable | null;
  nodeIdPrefix: string;
  innerW: number;
  fallbackViewportHeight?: number;
}): HybridLineLayout {
  const { items, startIndex, scrollBox, nodeIdPrefix, innerW, fallbackViewportHeight = 20 } = params;
  const sb = scrollBox && !scrollBox.isDestroyed ? scrollBox : null;
  const clampedStart = Math.max(0, Math.min(startIndex, items.length));
  const viewportHeight = Math.max(1, sb && sb.viewport.height > 0 ? sb.viewport.height : fallbackViewportHeight);
  const contentY = sb ? sb.content.y : 0;

  // 1. Estimate displayed terminal rows for unmounted items strictly above `clampedStart`
  const spans: HybridItemSpan[] = new Array(items.length);
  let unmountedLinesAbove = 0;
  for (let i = 0; i < clampedStart; i++) {
    const h = estimateItemDisplayRows(items[i]!, innerW);
    spans[i] = {
      itemIndex: i,
      id: items[i]!.id,
      globalTop: unmountedLinesAbove,
      height: h,
      mounted: false,
    };
    unmountedLinesAbove += h;
  }

  // 2. Measure exact native geometry for mounted items `[clampedStart .. items.length - 1]`
  let leadingMountedRows = 0;
  let runningY = 0;
  let measuredAnyMounted = false;
  for (let i = clampedStart; i < items.length; i++) {
    const item = items[i]!;
    const node = sb ? sb.findDescendantById(`${nodeIdPrefix}${item.id}`) : null;
    if (node && !node.isDestroyed && node.height > 0) {
      const localTop = Math.max(0, Math.round(node.y - contentY));
      if (!measuredAnyMounted) {
        leadingMountedRows = localTop;
        measuredAnyMounted = true;
      }
      const h = Math.max(1, Math.round(node.height));
      spans[i] = {
        itemIndex: i,
        id: item.id,
        globalTop: unmountedLinesAbove + localTop,
        height: h,
        mounted: true,
      };
      runningY = Math.max(runningY, localTop + h);
    } else {
      const h = estimateItemDisplayRows(item, innerW);
      spans[i] = {
        itemIndex: i,
        id: item.id,
        globalTop: unmountedLinesAbove + runningY,
        height: h,
        mounted: false,
      };
      runningY += h;
    }
  }

  const mountedScrollHeight =
    sb && sb.scrollHeight > 0 ? Math.max(Math.round(sb.scrollHeight), runningY) : runningY;
  const totalLines = unmountedLinesAbove + mountedScrollHeight;
  const maxGlobalScroll = Math.max(0, totalLines - viewportHeight);

  return {
    items: spans,
    startIndex: clampedStart,
    unmountedLinesAbove,
    mountedScrollHeight,
    viewportHeight,
    totalLines,
    maxGlobalScroll,
    leadingMountedRows,
  };
}

export interface ReaderPositionInfo {
  /** 1-based current top displayed line across the FULL history. */
  currentLine: number;
  /** Total displayed terminal lines across the FULL history. */
  totalLines: number;
  /** 1-based item (reply / post / turn) currently at the top of the viewport. */
  itemIndex: number;
  /** Total items in the full history. */
  totalItems: number;
  /** 0–100 scroll percentage across the full history. */
  percent: number;
}

export function measureViewportPosition(
  layout: HybridLineLayout,
  scrollBox: ScrollBoxRenderable | null,
): ReaderPositionInfo | null {
  const totalItems = layout.items.length;
  if (totalItems === 0 || layout.totalLines === 0) return null;
  const sb = scrollBox && !scrollBox.isDestroyed ? scrollBox : null;
  const localTop = sb ? Math.max(0, Math.round(sb.scrollTop)) : 0;
  const globalTop = layout.unmountedLinesAbove + localTop;
  const currentLine = Math.max(1, Math.min(layout.totalLines, globalTop + 1));
  const percent =
    layout.maxGlobalScroll <= 0
      ? 100
      : Math.max(0, Math.min(100, Math.round((globalTop / layout.maxGlobalScroll) * 100)));

  // Find the first item whose bottom extends past globalTop (binary search on globalTop)
  let lo = 0;
  let hi = totalItems - 1;
  let found = totalItems - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = layout.items[mid]!;
    if (span.globalTop + span.height > globalTop) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  return {
    currentLine,
    totalLines: layout.totalLines,
    itemIndex: found + 1,
    totalItems,
    percent,
  };
}

export interface GlobalLineJumpTarget {
  targetGlobalLine: number;
  itemIndex: number;
  /** Suggested startIndex to mount so target item has clean headroom above it. */
  mountFromIndex: number;
}

export function resolveGlobalLineTarget(
  layout: HybridLineLayout,
  zeroBasedLine: number,
): GlobalLineJumpTarget {
  const clampedLine = Math.max(0, Math.min(layout.maxGlobalScroll, Math.round(zeroBasedLine)));
  const totalItems = layout.items.length;
  if (totalItems === 0) {
    return { targetGlobalLine: 0, itemIndex: 0, mountFromIndex: 0 };
  }
  let lo = 0;
  let hi = totalItems - 1;
  let found = totalItems - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = layout.items[mid]!;
    if (span.globalTop + span.height > clampedLine) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  // If jumping near the top (first ~15 items), mount all the way from 0 so line numbers are 100% exact!
  const mountFromIndex = found <= 15 ? 0 : Math.max(0, found - 6);
  return {
    targetGlobalLine: clampedLine,
    itemIndex: found,
    mountFromIndex,
  };
}

export function resolvePercentTarget(layout: HybridLineLayout, pct: number): GlobalLineJumpTarget {
  const clampedPct = Math.max(0, Math.min(100, pct));
  if (clampedPct === 0) {
    return { targetGlobalLine: 0, itemIndex: 0, mountFromIndex: 0 };
  }
  const targetLine = Math.round((clampedPct / 100) * layout.maxGlobalScroll);
  return resolveGlobalLineTarget(layout, targetLine);
}

// =========================================================================
// 4. Isolated ReaderStatusBar leaf (updates on scroll events without ever
//    re-rendering the message list or composer during typing!)
// =========================================================================

export interface ReaderPaneStatusProps {
  width: number;
  /** Noun for items: "post" | "reply" | "turn" */
  itemNoun: string;
  /** True when this pane is actively in READER mode. */
  readerActive: boolean;
  /** Explicit `F` follow mode active. */
  followMode: boolean;
  /** Full-width `o` zoom active. */
  zoomed: boolean;
  /** Pending numeric count prefix (e.g. "20", "50"). */
  countPrefix: string;
  /** Transient status message (e.g. "FOLLOW · Esc / q / Ctrl+C to stop", "Follow mode stopped"). */
  statusMessage: string | null;
  /** Scrollbox ref to subscribe to native `verticalScrollBar` changes. */
  scrollboxRef: MutableRefObject<ScrollBoxRenderable | null>;
  /** Callback returning the current whole-history position snapshot. */
  measurePosition: () => ReaderPositionInfo | null;
  /** Monotonic revision bumped when items or layout/startIndex change so badge refreshes. */
  layoutRevision: number;
  /** Background surface (T.paper for main/watching, T.pane for ThreadDrawer). */
  ground?: string;
}

export const ReaderStatusBar = memo(function ReaderStatusBar(props: ReaderPaneStatusProps) {
  const {
    width,
    itemNoun,
    readerActive,
    followMode,
    zoomed,
    countPrefix,
    statusMessage,
    scrollboxRef,
    measurePosition,
    layoutRevision,
    ground = T.paper,
  } = props;

  const visible = readerActive || followMode || Boolean(countPrefix) || Boolean(statusMessage) || zoomed;
  const [pos, setPos] = useState<ReaderPositionInfo | null>(() => (visible ? measurePosition() : null));

  useEffect(() => {
    if (!visible) return;
    const refresh = () => {
      const next = measurePosition();
      setPos((prev) => {
        if (
          prev &&
          next &&
          prev.currentLine === next.currentLine &&
          prev.totalLines === next.totalLines &&
          prev.itemIndex === next.itemIndex &&
          prev.totalItems === next.totalItems &&
          prev.percent === next.percent
        ) {
          return prev;
        }
        return next;
      });
    };
    refresh();
    const sb = scrollboxRef.current;
    if (!sb || sb.isDestroyed) return;
    const bar = sb.verticalScrollBar;
    bar.on("change", refresh);
    sb.afterLayout(refresh);
    return () => {
      bar.off("change", refresh);
    };
  }, [visible, scrollboxRef, measurePosition, layoutRevision]);

  if (!visible) return null;

  const innerW = Math.max(16, width - 4);
  const leftText = countPrefix
    ? `${countPrefix}_`
    : followMode
      ? statusMessage ?? "FOLLOW · Esc / q / ^C to stop"
      : statusMessage ?? (zoomed ? "ZOOM · o restore" : "READER");

  const fullPosText = pos
    ? `${itemNoun} ${pos.itemIndex}/${pos.totalItems} · line ${pos.currentLine}/${pos.totalLines} (${pos.percent}%)`
    : "";
  const compactPosText = pos
    ? `${pos.itemIndex}/${pos.totalItems} · L${pos.currentLine}/${pos.totalLines} (${pos.percent}%)`
    : "";
  const posText =
    pos && innerW >= 54 && innerW - fullPosText.length - 2 >= Math.min(leftText.length, 24)
      ? fullPosText
      : compactPosText;

  const leftBudget = Math.max(0, innerW - posText.length - 2);

  return (
    <box
      height={1}
      flexShrink={0}
      width={width}
      paddingLeft={2}
      paddingRight={2}
      flexDirection="row"
      justifyContent="space-between"
      backgroundColor={ground}
    >
      <text wrapMode="none" flexShrink={0}>
        {countPrefix ? (
          <span fg={T.ink}>
            <b>{truncateToWidth(leftText, leftBudget)}</b>
          </span>
        ) : followMode ? (
          <span fg={T.working}>
            <b>{truncateToWidth(leftText, leftBudget)}</b>
          </span>
        ) : zoomed && !statusMessage ? (
          <span fg={T.focus}>{truncateToWidth(leftText, leftBudget)}</span>
        ) : (
          <span fg={T.muted}>{truncateToWidth(leftText, leftBudget)}</span>
        )}
        {zoomed && (followMode || Boolean(statusMessage) || Boolean(countPrefix)) && leftBudget > leftText.length + 7 ? (
          <span fg={T.focus}>{" · ZOOM"}</span>
        ) : null}
      </text>
      {posText ? (
        <text wrapMode="none" flexShrink={0} fg={T.muted}>
          {posText}
        </text>
      ) : null}
    </box>
  );
});
