import { SyntaxStyle, type ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { getActiveThemeName, T } from "../tokens.js";

export const INITIAL_HISTORY_WINDOW = 40;
export const HISTORY_LOAD_STEP = 60;

function isScrollBoxScrolledUp(sb: ScrollBoxRenderable | null): boolean {
  if (!sb || sb.isDestroyed) return false;
  const max = Math.max(0, sb.scrollHeight - sb.viewport.height);
  return max > 0 && sb.scrollTop < max - 1;
}

/**
 * Shared OpenTUI native `SyntaxStyle` bound to the active renderer and pure-black
 * obsidian theme tokens (`T.*`). Used by native `<markdown>` renderables across
 * ConversationPane, ThreadDrawer, and AgentSessionPane (zero custom Markdown-to-lines).
 */
export function useHq2MarkdownStyle(): SyntaxStyle {
  const renderer = useRenderer();
  const themeName = getActiveThemeName();

  const style = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          default: { fg: T.dim },
          "markup.heading": { fg: T.ink, bold: true },
          "markup.strong": { fg: T.ink, bold: true },
          "markup.italic": { fg: T.dim, italic: true },
          "markup.strikethrough": { fg: T.muted, strikethrough: true },
          "markup.raw": { fg: T.focus, bg: T.elevated },
          "markup.raw.block": { fg: T.ink, bg: T.elevated },
          "markup.link": { fg: T.focus, underline: true },
          "markup.link.label": { fg: T.focus },
          "markup.link.url": { fg: T.muted },
          "markup.list": { fg: T.focus },
          "markup.quote": { fg: T.muted, italic: true },
          conceal: { fg: T.border },
        },
        renderer.nativeScene,
      ),
    [renderer, themeName],
  );

  useEffect(() => {
    return () => {
      try {
        style.destroy();
      } catch {
        // renderer already tearing down
      }
    };
  }, [style]);

  return style;
}

export interface WindowedHistoryBridge {
  ensureIndexMounted: (index: number, opts?: { scrollTop?: boolean }) => void;
  getStartIndex: () => number;
  /** Runs `cb` once after React commits the current/pending expansion and OpenTUI lays out. */
  runAfterMount: (cb: () => void, opts?: { afterLayoutOnly?: boolean; settled?: boolean }) => void;
}

/**
 * Waits for OpenTUI's public `scrollbox.afterLayout` to settle across two consecutive passes with
 * matching `scrollHeight` (capped at `maxPasses` so it can never spin), ensuring off-screen
 * Markdown table cells finish wrapping before first-use search/filter capture without touching any
 * private library internals (fable 810, astra 811).
 */
export function afterSettledLayout(
  sb: ScrollBoxRenderable,
  cb: () => void,
  maxPasses = 4,
): void {
  let passes = 0;
  let prevHeight: number | null = null;
  const step = () => {
    if (sb.isDestroyed) return;
    passes += 1;
    const h = Math.round(sb.scrollHeight);
    if ((prevHeight !== null && h === prevHeight) || passes >= maxPasses) {
      cb();
      return;
    }
    prevHeight = h;
    sb.afterLayout(step);
  };
  sb.afterLayout(step);
}

export interface WindowedHistoryHandle {
  /** Number of newest items currently mounted (starts at 40, grows by +60 when scrolling up). */
  visibleCount: number;
  /** Index of the first mounted item in the full list. Pinned while scrolled up so arrivals never shift view! */
  startIndex: number;
  /** Number of earlier items not yet mounted. */
  hiddenAboveCount: number;
  /** Expand by +60 earlier items while anchoring the first visible child so viewport never jumps. */
  loadMore: () => boolean;
  /** Ensure a specific item index (e.g. `0` for `g`/`Home`) is mounted immediately. */
  ensureIndexMounted: (index: number) => void;
}

/**
 * OpenCode-style progressive history slice for native `<scrollbox>` (`session/index.tsx:425–486`):
 * - Mounts the newest 40 items first so opening a 700-reply thread is instant.
 * - Pins `startIndex` whenever the reader leaves the bottom so new arrivals append at the
 *   bottom WITHOUT evicting older rows or shifting the reader's visible passage!
 * - Loads +60 older items when scrolling near the top, holding scroll position via OpenTUI's
 *   native `ScrollBoxRenderable.anchor()` + `afterLayout()`.
 */
export function useWindowedHistory(params: {
  totalCount: number;
  resetKey: string;
  scrollRef: MutableRefObject<ScrollBoxRenderable | null>;
  anchorNodeIdPrefix: string;
  getItemId: (index: number) => string | undefined;
  onExpandRef?: MutableRefObject<((targetIndex: number) => void) | null>;
  historyBridgeRef?: MutableRefObject<WindowedHistoryBridge | null>;
}): WindowedHistoryHandle {
  const { totalCount, resetKey, scrollRef, anchorNodeIdPrefix, getItemId, onExpandRef, historyBridgeRef } = params;
  const [limit, setLimit] = useState(INITIAL_HISTORY_WINDOW);
  const lastResetKeyRef = useRef(resetKey);
  const pinnedStartRef = useRef<number | null>(null);
  const lastStartIndexRef = useRef<number | null>(null);
  const loadingMoreRef = useRef(false);
  const pendingScrollTopRef = useRef(false);
  const pendingMountCallbacksRef = useRef<Array<{ cb: () => void; afterLayoutOnly: boolean; settled: boolean }>>([]);
  const [mountSeq, setMountSeq] = useState(0);

  const resetChanged = resetKey !== lastResetKeyRef.current;
  if (resetChanged) {
    lastResetKeyRef.current = resetKey;
    pinnedStartRef.current = null;
    lastStartIndexRef.current = null;
    loadingMoreRef.current = false;
    pendingScrollTopRef.current = false;
    pendingMountCallbacksRef.current = [];
  }

  useEffect(() => {
    setLimit(INITIAL_HISTORY_WINDOW);
  }, [resetKey]);

  const scrolledUpNow = !resetChanged && isScrollBoxScrolledUp(scrollRef.current);
  if (scrolledUpNow) {
    if (pinnedStartRef.current === null && lastStartIndexRef.current !== null) {
      pinnedStartRef.current = lastStartIndexRef.current;
    }
  } else if (!resetChanged && !pendingScrollTopRef.current) {
    pinnedStartRef.current = null;
  }

  const effectiveBaseLimit = resetChanged
    ? INITIAL_HISTORY_WINDOW
    : Math.max(INITIAL_HISTORY_WINDOW, limit);
  const defaultStart = Math.max(0, totalCount - Math.min(totalCount, effectiveBaseLimit));
  const startIndex =
    pinnedStartRef.current !== null
      ? Math.max(0, Math.min(pinnedStartRef.current, Math.max(0, totalCount - 1)))
      : defaultStart;
  lastStartIndexRef.current = startIndex;

  const hiddenAboveCount = startIndex;
  const visibleCount = Math.max(0, totalCount - startIndex);

  const getItemIdRef = useRef(getItemId);
  getItemIdRef.current = getItemId;
  const totalCountRef = useRef(totalCount);
  totalCountRef.current = totalCount;
  const startIndexRef = useRef(startIndex);
  startIndexRef.current = startIndex;

  const loadMore = useCallback((): boolean => {
    const curStart = startIndexRef.current;
    if (curStart <= 0 || loadingMoreRef.current) return false;
    loadingMoreRef.current = true;
    const sb = scrollRef.current;
    const anchorId = getItemIdRef.current(curStart);
    let releaseAnchor: (() => void) | undefined;
    if (sb && !sb.isDestroyed && anchorId) {
      const anchorNode = sb.findDescendantById(`${anchorNodeIdPrefix}${anchorId}`);
      if (anchorNode) {
        releaseAnchor = sb.anchor(anchorNode);
      }
    }
    const nextStart = Math.max(0, curStart - HISTORY_LOAD_STEP);
    pinnedStartRef.current = nextStart;
    setLimit((prev) => Math.max(prev + HISTORY_LOAD_STEP, totalCountRef.current - nextStart));
    if (sb && !sb.isDestroyed) {
      sb.afterLayout(() => {
        releaseAnchor?.();
        loadingMoreRef.current = false;
      });
    } else {
      releaseAnchor?.();
      loadingMoreRef.current = false;
    }
    return true;
  }, [scrollRef, anchorNodeIdPrefix]);

  const ensureIndexMounted = useCallback((index: number, opts?: { scrollTop?: boolean }) => {
    const target = Math.max(0, Math.min(index, Math.max(0, totalCountRef.current - 1)));
    const wantScrollTop = opts?.scrollTop ?? true;
    if (target === 0) {
      if (wantScrollTop) {
        // Only defer scroll-to-top until mount commit when earlier items still need to mount;
        // otherwise `scrollPaneTo(..., "top")` already scrolled to 0 and leaving this armed would
        // yank the reader back to row 1 on the next live arrival (astra 821).
        pendingScrollTopRef.current = startIndexRef.current > 0;
      }
      pinnedStartRef.current = 0;
      startIndexRef.current = 0;
      setLimit(Number.MAX_SAFE_INTEGER);
      return;
    }
    if (target < startIndexRef.current) {
      pinnedStartRef.current = target;
      startIndexRef.current = target;
      setLimit((prev) => Math.max(prev, totalCountRef.current - target));
    }
  }, []);

  // Once g / Home finishes mounting index 0, land cleanly at scrollTop = 0 in one press (fable 756 #1)
  useEffect(() => {
    if (!pendingScrollTopRef.current || startIndex > 0) return;
    pendingScrollTopRef.current = false;
    const sb = scrollRef.current;
    if (!sb || sb.isDestroyed) return;
    sb.scrollTo(0);
    sb.afterLayout(() => {
      if (!sb.isDestroyed) sb.scrollTo(0);
    });
  }, [startIndex, totalCount, scrollRef]);

  const runAfterMount = useCallback((cb: () => void, opts?: { afterLayoutOnly?: boolean; settled?: boolean }) => {
    pendingMountCallbacksRef.current.push({
      cb,
      afterLayoutOnly: Boolean(opts?.afterLayoutOnly),
      settled: Boolean(opts?.settled),
    });
    setMountSeq((n) => n + 1);
  }, []);

  // Flush self-correcting jump/search/filter callbacks once React commits the expanded slice & OpenTUI finishes layout
  useEffect(() => {
    if (pendingMountCallbacksRef.current.length === 0) return;
    const entries = pendingMountCallbacksRef.current.splice(0);
    const sb = scrollRef.current;
    if (sb && !sb.isDestroyed) {
      const immediate: Array<() => void> = [];
      const singlePass: Array<() => void> = [];
      const settledPass: Array<() => void> = [];
      for (const e of entries) {
        if (!e.afterLayoutOnly) immediate.push(e.cb);
        if (e.settled) settledPass.push(e.cb);
        else singlePass.push(e.cb);
      }
      for (const fn of immediate) fn();
      if (singlePass.length > 0) {
        sb.afterLayout(() => {
          if (sb.isDestroyed) return;
          for (const fn of singlePass) fn();
        });
      }
      if (settledPass.length > 0) {
        afterSettledLayout(sb, () => {
          if (sb.isDestroyed) return;
          for (const fn of settledPass) fn();
        });
      }
    } else {
      for (const e of entries) e.cb();
    }
  }, [startIndex, totalCount, mountSeq, scrollRef]);

  // Expose synchronous expand callback + bridge for g / Home / N% / 20G / search navigation in WorkspaceApp
  useEffect(() => {
    if (onExpandRef) {
      onExpandRef.current = ensureIndexMounted;
    }
    if (historyBridgeRef) {
      historyBridgeRef.current = {
        ensureIndexMounted,
        getStartIndex: () => startIndexRef.current,
        runAfterMount,
      };
    }
    return () => {
      if (onExpandRef) onExpandRef.current = null;
      if (historyBridgeRef) historyBridgeRef.current = null;
    };
  }, [onExpandRef, historyBridgeRef, ensureIndexMounted, runAfterMount]);

  // Track bottom/scrolled-up transitions and auto-load +60 earlier items near top
  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb || sb.isDestroyed) return;
    const bar = sb.verticalScrollBar;
    const onScrollChange = () => {
      if (isScrollBoxScrolledUp(sb)) {
        if (pinnedStartRef.current === null && lastStartIndexRef.current !== null) {
          pinnedStartRef.current = lastStartIndexRef.current;
        }
        if (startIndexRef.current > 0 && sb.scrollTop <= 4) {
          loadMore();
        }
      } else if (!pendingScrollTopRef.current) {
        pinnedStartRef.current = null;
      }
    };
    bar.on("change", onScrollChange);
    return () => {
      bar.off("change", onScrollChange);
    };
  }, [scrollRef, loadMore, resetKey]);

  return {
    visibleCount,
    startIndex,
    hiddenAboveCount,
    loadMore,
    ensureIndexMounted,
  };
}

/**
 * Shared obsidian scrollbar styling for native `<scrollbox>` panes.
 */
export function nativeScrollbarOptions(ground: string = T.paper) {
  return {
    showArrows: false,
    trackOptions: {
      foregroundColor: T.borderStrong,
      backgroundColor: ground,
    },
  };
}
