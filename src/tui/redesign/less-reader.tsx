import type { InputRenderable, KeyEvent, Renderable, ScrollBoxRenderable } from "@opentui/core";
import { memo, useEffect, useState, type MutableRefObject } from "react";
import { SingleLineInput } from "../TextInputBox.js";
import { T } from "../tokens.js";
import { displayWidth, truncateToWidth } from "../text-wrap.js";
import type { FilteredDisplayRow } from "./native-search.js";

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
  | "reader.mine"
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
    description: "Scroll up 1 line (or N lines with count, e.g. 20k; aliases: y, ^P)",
    matches: (key, ctx) => {
      if (key.meta) return false;
      if (key.ctrl) return key.name === "p";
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
    id: "reader.mine",
    keys: "m",
    shortKey: "m",
    shortLabel: "only mine",
    description: "In a thread: show only the replies by you or to you",
    matches: (key) => !key.ctrl && !key.meta && key.sequence === "m",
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
  /** Where Esc leads from here, in words ("threads of #web", "the list"). */
  backLabel?: string;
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
      pick("reader.type", "write"),
      pick("reader.help", "all keys"),
    ];
  }

  // At most five, the ones needed to move, find, write and leave. `h` lists the rest.
  return [
    pick("reader.line-down"),
    pick("reader.search-fwd"),
    pick("reader.type", "write"),
    { key: "Esc", label: opts.backLabel ?? (opts.isThread ? "threads" : "the list") },
    pick("reader.help", "all keys"),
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
// 2. Single-pass native geometry measurement (0.1–0.2 ms, zero Markdown
//    stripping or custom line wrapping — per #776, #777, #778, #780)
// =========================================================================

export interface NativeItemGeometry {
  itemIndex: number;
  id: string;
  /** 0-based displayed terminal row offset relative to the full history. */
  globalTop: number;
  /** Displayed terminal row height (exact native height when mounted). */
  height: number;
  mounted: boolean;
}

export interface NativeScrollLayout {
  items: NativeItemGeometry[];
  startIndex: number;
  /** 0 whenever fully mounted (`startIndex === 0`); initial paint estimate only while windowed. */
  unmountedLinesAbove: number;
  mountedScrollHeight: number;
  viewportHeight: number;
  totalLines: number;
  maxGlobalScroll: number;
  /** True when every item in the history is natively mounted and measured (`startIndex === 0`). */
  exact: boolean;
}

interface CachedGeometryEntry {
  cacheKey: string;
  layout: NativeScrollLayout;
}

const GEOMETRY_CACHE = new WeakMap<ScrollBoxRenderable, CachedGeometryEntry>();

/**
 * Scroll-lag-invariant content origin Y for a native `<scrollbox>`.
 *
 * `sb.content.y` updates synchronously inside `sb.scrollTo()` (via `_scrollState().offset[1]`)
 * BEFORE the next native scene layout pass updates children's `screenY` (`node.y`). Using the
 * first content child's `y` (same scene layout pass as every descendant) minus any `content.paddingTop`
 * keeps `node.y - originY` exact even inside synchronous `verticalScrollBar.on("change")` callbacks (`astra 799`).
 */
export function scrollboxContentOriginY(sb: ScrollBoxRenderable): number {
  const first = sb.content.getChildren()[0];
  if (first && !first.isDestroyed) {
    const padTop =
      typeof (sb.content as unknown as { paddingTop?: unknown }).paddingTop === "number"
        ? (sb.content as unknown as { paddingTop: number }).paddingTop
        : 0;
    return first.y - padTop;
  }
  return sb.content.y;
}

/** The item at the top of the view and how many of its rows are already above it. */
export function captureTopPassage(
  sb: ScrollBoxRenderable,
  nodeIdPrefix: string,
): { id: string; offset: number } | null {
  if (sb.isDestroyed) return null;
  const top = Math.round(sb.scrollTop);
  let best: { id: string; offset: number } | null = null;
  let bestTop = -1;
  for (const [id, rect] of collectMountedItemRects(sb, nodeIdPrefix)) {
    if (rect.localTop + rect.height <= top) continue; // wholly above the view
    if (best === null || rect.localTop < bestTop) {
      best = { id, offset: Math.max(0, top - rect.localTop) };
      bestTop = rect.localTop;
    }
  }
  return best;
}

/** Ids of the items whose last row is inside the view (or above its bottom edge): what has been on screen. */
export function captureShownThrough(sb: ScrollBoxRenderable, nodeIdPrefix: string): Set<string> {
  const shown = new Set<string>();
  if (sb.isDestroyed) return shown;
  const bottom = Math.round(sb.scrollTop) + Math.max(1, Math.round(sb.viewport.height));
  for (const [id, rect] of collectMountedItemRects(sb, nodeIdPrefix)) {
    if (rect.localTop + rect.height <= bottom) shown.add(id);
  }
  return shown;
}

/** Puts that item back at the top of the view, the same rows above it. False when it is not mounted. */
export function restoreTopPassage(
  sb: ScrollBoxRenderable,
  nodeIdPrefix: string,
  passage: { id: string; offset: number },
): boolean {
  if (sb.isDestroyed) return false;
  const rect = collectMountedItemRects(sb, nodeIdPrefix).get(passage.id);
  if (!rect) return false;
  sb.scrollTo(rect.localTop + Math.min(passage.offset, Math.max(0, rect.height - 1)));
  return true;
}

/**
 * Walks the scrollbox's laid-out child tree ONCE in O(N) (~0.1–0.2 ms for 751 items; avoids O(N²)
 * `findDescendantById` loops) to collect exact native `(localTop, height)` for every rendered item row.
 */
export function collectMountedItemRects(
  sb: ScrollBoxRenderable,
  nodeIdPrefix: string,
): Map<string, { localTop: number; height: number }> {
  const rects = new Map<string, { localTop: number; height: number }>();
  const contentY = scrollboxContentOriginY(sb);
  const stack: Renderable[] = [...sb.content.getChildren()];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.isDestroyed) continue;
    const id = node.id;
    if (typeof id === "string" && id.startsWith(nodeIdPrefix)) {
      const itemId = id.slice(nodeIdPrefix.length);
      if (!rects.has(itemId) && node.height > 0) {
        rects.set(itemId, {
          localTop: Math.max(0, Math.round(node.y - contentY)),
          height: Math.max(1, Math.round(node.height)),
        });
      }
      // Item rows do not nest other item rows — skip descending into Markdown leaf subtrees!
      continue;
    }
    const children = node.getChildren();
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }
  return rects;
}

/**
 * Builds the pane's native display-row layout in one cached O(N) traversal.
 * - When `startIndex === 0` (all items mounted, e.g. after `g`, `20G`, or `50%`): 100% exact native geometry.
 * - When `startIndex > 0` (initial fast 40-item window): uses exact native geometry for mounted items and
 *   a cheap average of mounted native heights ONLY for the initial position label paint (zero Markdown
 *   stripping or custom line wrapping).
 */
export function buildNativeScrollLayout(params: {
  itemIds: readonly string[];
  startIndex: number;
  scrollBox: ScrollBoxRenderable | null;
  nodeIdPrefix: string;
  widthKey: number;
  fallbackViewportHeight?: number;
}): NativeScrollLayout {
  const { itemIds, startIndex, scrollBox, nodeIdPrefix, widthKey, fallbackViewportHeight = 20 } = params;
  const sb = scrollBox && !scrollBox.isDestroyed ? scrollBox : null;
  const totalCount = itemIds.length;
  const clampedStart = Math.max(0, Math.min(startIndex, totalCount));
  const viewportHeight = Math.max(1, sb && sb.viewport.height > 0 ? Math.round(sb.viewport.height) : fallbackViewportHeight);
  const scrollHeight = sb && sb.scrollHeight > 0 ? Math.round(sb.scrollHeight) : 0;

  if (sb) {
    const firstId = totalCount > 0 ? itemIds[0] : "";
    const lastId = totalCount > 0 ? itemIds[totalCount - 1] : "";
    const cacheKey = `${nodeIdPrefix}|${clampedStart}|${totalCount}|${firstId}|${lastId}|${widthKey}|${scrollHeight}|${viewportHeight}`;
    const cached = GEOMETRY_CACHE.get(sb);
    if (cached && cached.cacheKey === cacheKey) {
      return cached.layout;
    }

    const rects = collectMountedItemRects(sb, nodeIdPrefix);
    let mountedSum = 0;
    let mountedCount = 0;
    let maxLocalBottom = 0;
    for (let i = clampedStart; i < totalCount; i++) {
      const r = rects.get(itemIds[i]!);
      if (r) {
        mountedSum += r.height;
        mountedCount += 1;
        if (r.localTop + r.height > maxLocalBottom) maxLocalBottom = r.localTop + r.height;
      }
    }
    const avgHeight = mountedCount > 0 ? Math.max(1, Math.round(mountedSum / mountedCount)) : 3;
    const unmountedLinesAbove = clampedStart === 0 ? 0 : clampedStart * avgHeight;

    const spans: NativeItemGeometry[] = new Array(totalCount);
    for (let i = 0; i < clampedStart; i++) {
      spans[i] = {
        itemIndex: i,
        id: itemIds[i]!,
        globalTop: i * avgHeight,
        height: avgHeight,
        mounted: false,
      };
    }
    let cursorLocal = 0;
    for (let i = clampedStart; i < totalCount; i++) {
      const id = itemIds[i]!;
      const r = rects.get(id);
      if (r) {
        spans[i] = {
          itemIndex: i,
          id,
          globalTop: unmountedLinesAbove + r.localTop,
          height: r.height,
          mounted: true,
        };
        cursorLocal = Math.max(cursorLocal, r.localTop + r.height);
      } else {
        spans[i] = {
          itemIndex: i,
          id,
          globalTop: unmountedLinesAbove + cursorLocal,
          height: avgHeight,
          mounted: false,
        };
        cursorLocal += avgHeight;
      }
    }

    const mountedScrollHeight = Math.max(scrollHeight, maxLocalBottom, cursorLocal);
    const totalLines = unmountedLinesAbove + mountedScrollHeight;
    const maxGlobalScroll = Math.max(0, totalLines - viewportHeight);
    const layout: NativeScrollLayout = {
      items: spans,
      startIndex: clampedStart,
      unmountedLinesAbove,
      mountedScrollHeight,
      viewportHeight,
      totalLines,
      maxGlobalScroll,
      exact: clampedStart === 0,
    };
    const expectedMounted = Math.max(0, totalCount - clampedStart);
    // Only cache when every expected mounted item has been laid out by OpenTUI and rects match scrollHeight (astra 799)
    if (
      mountedCount === expectedMounted &&
      (scrollHeight <= 2 || maxLocalBottom + 4 >= scrollHeight)
    ) {
      GEOMETRY_CACHE.set(sb, { cacheKey, layout });
    }
    return layout;
  }

  return {
    items: [],
    startIndex: clampedStart,
    unmountedLinesAbove: 0,
    mountedScrollHeight: 0,
    viewportHeight,
    totalLines: 0,
    maxGlobalScroll: 0,
    exact: clampedStart === 0,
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
  /** True when all items are natively mounted (`startIndex === 0`); false when line counts are approximate. */
  exact: boolean;
}

export function measureViewportPosition(
  layout: NativeScrollLayout,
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

  // Binary search for the first item whose bottom extends past globalTop (O(log N))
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
    exact: layout.exact,
  };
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
  /** Active inline `/`, `?`, or `&` prompt mode inside this reader pane. */
  promptMode?: "none" | "search-fwd" | "search-bwd" | "filter";
  /** Initial / synced text inside the native inline reader prompt. */
  promptText?: string;
  /** Monotonic key that resets the native `<input>` when a new prompt opens. */
  promptSyncKey?: number;
  /** Ref to the mounted native `InputRenderable` (for live submit value, cursor editing & paste). */
  promptInputRef?: MutableRefObject<InputRenderable | null>;
  /** Called when the native `<input>` value changes. */
  onPromptChange?: (next: string) => void;
  /** Active `&pat` line filter summary, when filtering is enabled on this pane. */
  filterInfo?: { pattern: string; matchedLines: number; totalLines: number } | null;
  /** Transient status message (e.g. "FOLLOW · Esc / q / Ctrl+C to stop", "/pat · match 1/4"). */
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
    promptMode = "none",
    promptText = "",
    promptSyncKey = 0,
    promptInputRef,
    onPromptChange,
    filterInfo,
    statusMessage,
    scrollboxRef,
    measurePosition,
    layoutRevision,
    ground = T.paper,
  } = props;

  const prompting = promptMode !== "none";
  const visible =
    prompting ||
    readerActive ||
    followMode ||
    Boolean(countPrefix) ||
    Boolean(statusMessage) ||
    Boolean(filterInfo) ||
    zoomed;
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
          prev.percent === next.percent &&
          prev.exact === next.exact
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
  if (prompting) {
    const prefix = promptMode === "search-fwd" ? "/" : promptMode === "search-bwd" ? "?" : "&";
    const hint =
      promptMode === "filter"
        ? innerW >= 58
          ? "↵ filter  !pat negates  empty clears  Esc cancel"
          : "↵ filter  Esc cancel"
        : innerW >= 54
          ? "↵ search  !pat negates  Esc cancel"
          : "↵ search  Esc cancel";
    const hintW = displayWidth(hint);
    const showHint = innerW - hintW >= 18;
    return (
      <box
        height={1}
        flexShrink={0}
        width={width}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        backgroundColor={T.elevated}
      >
        <text wrapMode="none" flexShrink={0} width={2}>
          <span fg={T.focus}>
            <b>{prefix}</b>
          </span>
        </text>
        <box flexGrow={1} height={1}>
          <SingleLineInput
            value={promptText}
            syncKey={promptSyncKey}
            onChange={(next) => onPromptChange?.(next)}
            focused={true}
            accentColor={T.focus}
            backgroundColor={T.elevated}
            focusedBackgroundColor={T.elevated}
            textColor={T.ink}
            focusedTextColor={T.ink}
            placeholder=""
            inputRef={promptInputRef}
          />
        </box>
        {showHint ? (
          <text wrapMode="none" flexShrink={0} width={hintW + 2} fg={T.muted}>
            {`  ${hint}`}
          </text>
        ) : null}
      </box>
    );
  }

  const filterBadge = filterInfo
    ? `&${filterInfo.pattern} (${filterInfo.matchedLines}/${filterInfo.totalLines})`
    : null;
  const leftText = countPrefix
    ? `${countPrefix}_`
    : followMode
      ? statusMessage ?? (filterBadge ? `FOLLOW · ${filterBadge}` : "FOLLOW · Esc / q / ^C to stop")
      : statusMessage ?? (filterBadge ?? (zoomed ? "ZOOM · o restore" : "READING"));

  const approxPrefix = pos && !pos.exact ? "~" : "";
  const filteredTotal = filterInfo ? filterInfo.matchedLines : 0;
  // Use `pos.itemIndex` (binary-searched against actual matching row rects) so top scrollbox padding
  // never causes an off-by-one between the first visible filtered row and the indicator (astra 805 #1).
  const filteredCur = pos && filteredTotal > 0 ? Math.max(1, Math.min(filteredTotal, pos.itemIndex)) : 1;
  const fullPosText = filterInfo
    ? filteredTotal > 0 && pos
      ? `line ${filteredCur}/${filteredTotal} (${pos.percent}%)`
      : "0 lines"
    : pos
      ? `${itemNoun} ${pos.itemIndex}/${pos.totalItems} · ${approxPrefix}line ${pos.currentLine}/${pos.totalLines} (${pos.percent}%)`
      : "";
  const compactPosText = filterInfo
    ? filteredTotal > 0 && pos
      ? `L${filteredCur}/${filteredTotal} (${pos.percent}%)`
      : "0 lines"
    : pos
      ? `${pos.itemIndex}/${pos.totalItems} · ${approxPrefix}L${pos.currentLine}/${pos.totalLines} (${pos.percent}%)`
      : "";
  const posText =
    (pos || filterInfo) && innerW >= 54 && innerW - fullPosText.length - 2 >= Math.min(leftText.length, 24)
      ? fullPosText
      : compactPosText;

  const leftBudget = Math.max(0, innerW - posText.length - 2);
  // Preserve ` · match i/N (wrapped)` suffix when status message is wider than `leftBudget`
  const formatStatusLeft = (raw: string, budget: number): string => {
    if (raw.length <= budget) return raw;
    const matchIdx = raw.indexOf(" · match ");
    if (matchIdx > 0) {
      const suffix = raw.slice(matchIdx);
      if (suffix.length + 3 <= budget) {
        return `${truncateToWidth(raw.slice(0, matchIdx), budget - suffix.length)}${suffix}`;
      }
      return truncateToWidth(suffix.trimStart(), budget);
    }
    return truncateToWidth(raw, budget);
  };
  const renderedLeft = formatStatusLeft(leftText, leftBudget);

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
            <b>{renderedLeft}</b>
          </span>
        ) : followMode ? (
          <span fg={T.working}>
            <b>{renderedLeft}</b>
          </span>
        ) : zoomed && !statusMessage ? (
          <span fg={T.focus}>{renderedLeft}</span>
        ) : filterInfo && !statusMessage ? (
          <span fg={T.focus}>{renderedLeft}</span>
        ) : (
          <span fg={T.muted}>{renderedLeft}</span>
        )}
        {filterInfo && statusMessage && !statusMessage.includes(`&${filterInfo.pattern}`) && leftBudget > renderedLeft.length + filterInfo.pattern.length + 5 ? (
          <span fg={T.focus}>{` · &${filterInfo.pattern}`}</span>
        ) : null}
        {zoomed && (followMode || Boolean(statusMessage) || Boolean(countPrefix)) && leftBudget > renderedLeft.length + 7 ? (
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

// =========================================================================
// 5. Filtered-lines native list (Commit (c): `&pat` inside same `<scrollbox>`)
// =========================================================================

export interface PaneFilterView {
  pattern: string;
  rows: readonly FilteredDisplayRow[];
  /** Optional first visible row offset when rendered as a 1-frame rebuild overlay (astra 806). */
  scrollRow?: number;
}

/**
 * Renders `&pat`-matched displayed rows inside the pane's existing native `<scrollbox>`.
 * Because every row is a native `<text>` leaf with `${itemPrefix}${row.id}`, `/` and `?` search,
 * `n`/`N`, `Alt+u`, `T.focus` + `T.selection` highlights + `▸` marker, `j`/`k`/`d`/`u`/`f`/`b`/`g`/`G`/`N%`,
 * and mouse/scrollbar scrolling all work natively on top of the filtered view.
 */
export const FilteredLinesList = memo(function FilteredLinesList(props: {
  filterView: PaneFilterView;
  itemPrefix: string;
  ground?: string;
  padX?: number;
}) {
  const { filterView, itemPrefix, ground = T.paper, padX = 2 } = props;
  if (filterView.rows.length === 0) {
    return (
      <box flexDirection="column" paddingLeft={padX} paddingRight={padX} paddingTop={1} backgroundColor={ground}>
        <text fg={T.dim} wrapMode="none" height={1}>
          No lines match filter <span fg={T.focus}>&amp;{filterView.pattern}</span>
        </text>
      </box>
    );
  }
  const sliceStart = Math.max(0, Math.min(filterView.scrollRow ?? 0, Math.max(0, filterView.rows.length - 1)));
  const rowsToRender = sliceStart > 0 ? filterView.rows.slice(sliceStart) : filterView.rows;
  return (
    <box flexDirection="column" paddingBottom={1} backgroundColor={ground}>
      {rowsToRender.map((row, idx) => (
        <box
          key={`${row.id}-${sliceStart + idx}`}
          id={`${itemPrefix}${row.id}`}
          height={1}
          paddingLeft={padX}
          paddingRight={padX}
          backgroundColor={ground}
        >
          <text wrapMode="none" fg={row.kind === "code" ? T.ink : T.dim}>
            {row.text}
          </text>
        </box>
      ))}
    </box>
  );
});
