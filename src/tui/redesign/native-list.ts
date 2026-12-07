import { SyntaxStyle, type ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { getActiveThemeName, T } from "../tokens.js";

export const INITIAL_HISTORY_WINDOW = 40;
export const HISTORY_LOAD_STEP = 60;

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

export interface WindowedHistoryHandle {
  /** Number of newest items currently mounted (starts at 40, grows by +60 when scrolling up). */
  visibleCount: number;
  /** Index of the first mounted item in the full list (`Math.max(0, totalCount - visibleCount)`). */
  startIndex: number;
  /** Number of earlier items not yet mounted. */
  hiddenAboveCount: number;
  /** Expand by +60 earlier items while anchoring the first visible child so viewport never jumps. */
  loadMore: () => boolean;
  /** Ensure a specific item index (e.g. `0` for `g`/`Home`) is mounted immediately. */
  ensureIndexMounted: (index: number) => void;
}

/**
 * OpenCode-style progressive history slice for native `<scrollbox>`:
 * - Mounts the newest 40 items first so opening a 700-reply thread is instant.
 * - Loads +60 older items when the user scrolls near the top, holding scroll position
 *   via OpenTUI's native `ScrollBoxRenderable.anchor()` + `afterLayout()`.
 */
export function useWindowedHistory(params: {
  totalCount: number;
  resetKey: string;
  scrollRef: MutableRefObject<ScrollBoxRenderable | null>;
  anchorNodeIdPrefix: string;
  firstMountedItemId?: string;
  onExpandRef?: MutableRefObject<((targetIndex: number) => void) | null>;
}): WindowedHistoryHandle {
  const { totalCount, resetKey, scrollRef, anchorNodeIdPrefix, firstMountedItemId, onExpandRef } = params;
  const [limit, setLimit] = useState(INITIAL_HISTORY_WINDOW);
  const lastResetKeyRef = useRef(resetKey);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    if (resetKey !== lastResetKeyRef.current) {
      lastResetKeyRef.current = resetKey;
      setLimit(INITIAL_HISTORY_WINDOW);
    }
  }, [resetKey]);

  const effectiveLimit = Math.min(totalCount, Math.max(INITIAL_HISTORY_WINDOW, limit));
  const startIndex = Math.max(0, totalCount - effectiveLimit);
  const hiddenAboveCount = startIndex;

  const firstIdRef = useRef(firstMountedItemId);
  firstIdRef.current = firstMountedItemId;
  const totalCountRef = useRef(totalCount);
  totalCountRef.current = totalCount;
  const hiddenRef = useRef(hiddenAboveCount);
  hiddenRef.current = hiddenAboveCount;

  const loadMore = useCallback((): boolean => {
    if (hiddenRef.current <= 0 || loadingMoreRef.current) return false;
    loadingMoreRef.current = true;
    const sb = scrollRef.current;
    let releaseAnchor: (() => void) | undefined;
    if (sb && !sb.isDestroyed && firstIdRef.current) {
      const anchorNode = sb.findDescendantById(`${anchorNodeIdPrefix}${firstIdRef.current}`);
      if (anchorNode) {
        releaseAnchor = sb.anchor(anchorNode);
      }
    }
    setLimit((prev) => Math.min(totalCountRef.current, prev + HISTORY_LOAD_STEP));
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

  const ensureIndexMounted = useCallback((index: number) => {
    const needed = totalCountRef.current - Math.max(0, index);
    if (needed > 0) {
      setLimit((prev) => (needed > prev ? Math.min(totalCountRef.current, needed) : prev));
    }
  }, []);

  // Expose synchronous expand callback for g / Home / ↑ navigation in WorkspaceApp
  useEffect(() => {
    if (!onExpandRef) return;
    onExpandRef.current = ensureIndexMounted;
    return () => {
      onExpandRef.current = null;
    };
  }, [onExpandRef, ensureIndexMounted]);

  // Auto-load +60 earlier items whenever native scrollbox approaches the top (wheel, PgUp, k, u, b)
  useEffect(() => {
    const sb = scrollRef.current;
    if (!sb || sb.isDestroyed) return;
    const bar = sb.verticalScrollBar;
    const onScrollChange = () => {
      if (hiddenRef.current <= 0) return;
      if (sb.scrollTop <= 4) {
        loadMore();
      }
    };
    bar.on("change", onScrollChange);
    return () => {
      bar.off("change", onScrollChange);
    };
  }, [scrollRef, loadMore, resetKey]);

  return {
    visibleCount: effectiveLimit,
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
