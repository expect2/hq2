import {
  BoxRenderable,
  RGBA,
  TextAttributes,
  TextRenderable,
  type CodeRenderable,
  type MarkdownInlineHook,
  type MarkdownInlineSpan,
  type MarkdownOptions,
  type MarkdownRenderable,
  type OptimizedBuffer,
  type Renderable,
  type RenderContext,
  type ScrollBoxRenderable,
  type TextChunk,
} from "@opentui/core";
import { compileLessPattern, findLessPatternRanges } from "../less-pager.js";
import { displayWidth } from "../text-wrap.js";
import { T } from "../tokens.js";
import { scrollboxContentOriginY } from "./less-reader.js";

// =========================================================================
// Native Display-Row Index & Search Highlighting Engine
// Reuses verified primitives from December 4 native-transcript.patch:
// columnToIndexMap, rowsFromLineInfo, tableRowTop, tableColLeft,
// splitRunsAtRanges, matchRows, rowHitRanges, computeHighlights,
// activePiecesForRow, makeCodeSurfaceRenderer.
// =========================================================================

export type LeafKind = "text" | "prose" | "code" | "cell";

export interface LeafRef {
  itemId: string;
  /** Stable within the item: `X<i>` (standalone text), `P<i>` (prose), `C<i>` (code), `T<i>:<r>:<c>` (cell). */
  key: string;
  kind: LeafKind;
  /** Full visible text of the leaf (from native `plainText` / table cell chunks). */
  text: string;
  renderable?: Renderable;
  /** Parent `<markdown>` renderable if this leaf belongs to one. */
  markdown?: MarkdownRenderable;
  /** Columns a TAB occupies in this leaf (OpenTUI expands a tab to a fixed `getTabWidth()` cells). */
  tabWidth: number;
  /** Table cells: row / column of the cell. */
  cell?: { row: number; col: number };
}

export interface RowSegment {
  leaf: LeafRef;
  /** Character range of this visual row inside `leaf.text`. */
  start: number;
  end: number;
  text: string;
  /** Visual line index within the leaf (0-based). */
  line: number;
  /** Offset where this segment starts inside `DisplayRow.text`. */
  rowOffset: number;
}

export interface DisplayRow {
  /** 0-based displayed terminal row inside `scrollbox.content`. */
  row: number;
  text: string;
  segments: RowSegment[];
}

export interface HitRange {
  start: number;
  end: number;
  active: boolean;
}

export interface HitAnchor {
  itemId: string;
  key: string;
  kind: LeafKind;
  /** Character offset of the hit inside `leaf.text` (survives wrap/resize/zoom reflows). */
  offset: number;
}

export interface OverlayPiece {
  leaf: LeafRef;
  line: number;
  /** Display column inside the leaf's visual line. */
  col: number;
  text: string;
  active: boolean;
}

/** Marks hq2's padded code surface around a fenced code block's OpenTUI `Code` leaf. */
export const CODE_LEAF = Symbol("hq2.codeLeaf");

export function codeLeafOf(r: Renderable): Renderable {
  return (r as Renderable & { [CODE_LEAF]?: Renderable })[CODE_LEAF] ?? r;
}

export const leafId = (leaf: Pick<LeafRef, "itemId" | "key">): string => `${leaf.itemId}\u0000${leaf.key}`;

// -------------------------------------------------------------------------
// Columns <-> characters (exact Unicode & OpenTUI tab expansion)
// -------------------------------------------------------------------------

const SIMPLE_TEXT_RE = /^[\n\x20-\x7e]*$/;
export const DEFAULT_TAB_WIDTH = 2;

let segmenter: Intl.Segmenter | null = null;

export function graphemeColumns(g: string, tabWidth: number): number {
  if (g === "\n") return 1;
  if (g === "\t") return tabWidth;
  return Math.max(0, displayWidth(g));
}

export function textColumns(text: string, tabWidth: number): number {
  if (SIMPLE_TEXT_RE.test(text)) return text.length;
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let col = 0;
  for (const { segment } of segmenter.segment(text)) col += graphemeColumns(segment, tabWidth);
  return col;
}

export function columnToIndexMap(text: string, tabWidth = DEFAULT_TAB_WIDTH): (col: number) => number {
  if (SIMPLE_TEXT_RE.test(text)) return (col) => Math.max(0, Math.min(text.length, col));
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const starts: number[] = [];
  const cols: number[] = [];
  let col = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    starts.push(index);
    cols.push(col);
    col += graphemeColumns(segment, tabWidth);
  }
  starts.push(text.length);
  cols.push(col);
  return (target) => {
    if (target <= 0) return 0;
    let lo = 0;
    let hi = cols.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cols[mid]! <= target) lo = mid;
      else hi = mid - 1;
    }
    return starts[lo]!;
  };
}

export function rowsFromLineInfo(
  text: string,
  lineStartCols: readonly number[],
  lineWidthCols: readonly number[],
  lineSources?: readonly number[],
  tabWidth = DEFAULT_TAB_WIDTH,
): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  if (!lineSources || lineSources.length !== lineStartCols.length) {
    const toIdx = columnToIndexMap(text, tabWidth);
    for (let k = 0; k < lineStartCols.length; k++) {
      const c0 = lineStartCols[k]!;
      const start = toIdx(c0);
      let end = Math.max(start, toIdx(c0 + (lineWidthCols[k] ?? 0)));
      let rowText = text.slice(start, end);
      if (rowText.endsWith("\n")) {
        rowText = rowText.slice(0, -1);
        end -= 1;
      }
      out.push({ start, end, text: rowText });
    }
    return out;
  }
  const srcStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") srcStarts.push(i + 1);
  let curSrc = -1;
  let srcFirstCol = 0;
  let toIdx: (col: number) => number = () => 0;
  let srcBase = 0;
  let srcText = "";
  for (let k = 0; k < lineStartCols.length; k++) {
    const src = lineSources[k]!;
    if (src !== curSrc) {
      curSrc = src;
      srcFirstCol = lineStartCols[k]!;
      srcBase = srcStarts[src] ?? text.length;
      const srcEnd = src + 1 < srcStarts.length ? srcStarts[src + 1]! - 1 : text.length;
      srcText = text.slice(srcBase, srcEnd);
      toIdx = columnToIndexMap(srcText, tabWidth);
    }
    const c0 = lineStartCols[k]! - srcFirstCol;
    const a = toIdx(c0);
    const b = Math.max(a, toIdx(c0 + (lineWidthCols[k] ?? 0)));
    out.push({ start: srcBase + a, end: srcBase + b, text: srcText.slice(a, b) });
  }
  return out;
}

function leafTabWidth(r: unknown): number {
  const tb = (r as { textBuffer?: { getTabWidth?: () => number } }).textBuffer;
  const w = tb?.getTabWidth?.();
  return typeof w === "number" && w > 0 ? w : DEFAULT_TAB_WIDTH;
}

// -------------------------------------------------------------------------
// Single-pass native display-row builder across ANY ScrollBox pane
// -------------------------------------------------------------------------

interface LineInfoLike {
  lineStartCols: number[];
  lineWidthCols: number[];
  lineSources?: number[];
}

type TextLeafLike = Renderable & { lineInfo?: LineInfoLike; plainText?: string };

interface TableLike {
  y: number;
  screenX: number;
  screenY: number;
  visible: boolean;
  ensureLayoutReady?: () => void;
  content?: Array<Array<Array<{ text: string }> | null | undefined>>;
  showBorders?: boolean;
  cellPaddingX?: number;
  cellPaddingY?: number;
  _layout?: { rowOffsets?: number[]; columnOffsets?: number[] };
  _cells?: Array<
    Array<{ textBufferView?: { lineInfo?: LineInfoLike }; textBuffer?: { getTabWidth?: () => number } } | null | undefined>
  >;
}

export function tableRowTop(t: { _layout?: { rowOffsets?: number[] }; cellPaddingY?: number }, ri: number): number {
  const off = t._layout?.rowOffsets?.[ri];
  return (off !== undefined ? off + 1 : ri) + (t.cellPaddingY ?? 0);
}

export function tableColLeft(t: { _layout?: { columnOffsets?: number[] }; cellPaddingX?: number }, ci: number): number {
  const off = t._layout?.columnOffsets?.[ci];
  return (off !== undefined ? off + 1 : 0) + (t.cellPaddingX ?? 0);
}

function isMarkdownRenderable(r: Renderable): r is MarkdownRenderable {
  const candidate = r as unknown as { blocks?: unknown; rerunInlineHook?: unknown };
  return Array.isArray(candidate.blocks) && typeof candidate.rerunInlineHook === "function";
}

function addTableRows(
  itemId: string,
  md: MarkdownRenderable,
  idx: number,
  t: TableLike,
  contentY: number,
  add: (row: number, seg: Omit<RowSegment, "rowOffset">, joiner?: string) => void,
): void {
  // Off-screen viewport-culled TableRenderables defer `ensureLayoutReady()` until `renderSelf()`,
  // leaving `_layout.rowOffsets` empty and cell lineInfo unwrapped on the first whole-history scan (fable 807).
  t.ensureLayoutReady?.();
  const content = t.content ?? [];
  const tableTop = Math.round(t.y - contentY);
  content.forEach((cells, ri) => {
    const rowStart = tableTop + tableRowTop(t, ri);
    cells.forEach((chunks, ci) => {
      const text = (chunks ?? []).map((c) => c.text).join("");
      const cellR = t._cells?.[ri]?.[ci];
      const tabWidth = leafTabWidth(cellR);
      const leaf: LeafRef = {
        itemId,
        key: `T${idx}:${ri}:${ci}`,
        kind: "cell",
        text,
        tabWidth,
        renderable: t as unknown as Renderable,
        markdown: md,
        cell: { row: ri, col: ci },
      };
      const info = cellR?.textBufferView?.lineInfo;
      const parts = info
        ? rowsFromLineInfo(text, info.lineStartCols, info.lineWidthCols, info.lineSources, tabWidth)
        : [{ start: 0, end: text.length, text }];
      parts.forEach((seg, k) => add(rowStart + k, { leaf, ...seg, line: k }, " │ "));
    });
  });
}

export interface NativeDisplayIndex {
  rows: DisplayRow[];
  markdowns: Map<string, MarkdownRenderable[]>;
}

/**
 * Walks any native `<scrollbox>` ONCE in document order and extracts every displayed terminal row
 * from OpenTUI's real laid-out leaves (`<markdown>` paragraphs/headings/tables/code + standalone `<text>`).
 * Single text basis for search, match count, highlighting, and `&` filter.
 */
export function buildNativeDisplayIndex(
  scrollbox: ScrollBoxRenderable,
  itemPrefix: string,
): NativeDisplayIndex {
  const contentY = scrollboxContentOriginY(scrollbox);
  const byRow = new Map<number, DisplayRow>();
  const markdowns = new Map<string, MarkdownRenderable[]>();

  const add = (row: number, seg: Omit<RowSegment, "rowOffset">, joiner = " ") => {
    const existing = byRow.get(row);
    if (!existing) {
      byRow.set(row, { row, text: seg.text, segments: [{ ...seg, rowOffset: 0 }] });
      return;
    }
    const rowOffset = existing.text.length + joiner.length;
    existing.segments.push({ ...seg, rowOffset });
    existing.text = `${existing.text}${joiner}${seg.text}`;
  };

  let textSeq = 0;

  const walk = (node: Renderable, currentItemId: string) => {
    if (node.isDestroyed || !node.visible) return;
    let itemId = currentItemId;
    if (typeof node.id === "string" && node.id.startsWith(itemPrefix)) {
      itemId = node.id.slice(itemPrefix.length);
    }

    if (isMarkdownRenderable(node)) {
      let list = markdowns.get(itemId);
      if (!list) markdowns.set(itemId, (list = []));
      list.push(node);

      node.blocks.forEach((b, idx) => {
        const r = b.renderable && b.kind === "code" ? codeLeafOf(b.renderable) : b.renderable;
        if (!r || r.isDestroyed || !r.visible) return;
        if (b.kind === "table") {
          addTableRows(itemId, node, idx, r as unknown as TableLike, contentY, add);
          return;
        }
        if (b.kind !== "paragraph" && b.kind !== "heading" && b.kind !== "code" && b.kind !== "html") return;
        const leafR = r as TextLeafLike;
        const info = leafR.lineInfo;
        const text = leafR.plainText;
        if (!info || typeof text !== "string") return;
        const kind: LeafKind = b.kind === "code" ? "code" : "prose";
        const tabWidth = leafTabWidth(r);
        const leaf: LeafRef = {
          itemId,
          key: `${kind === "code" ? "C" : "P"}${idx}`,
          kind,
          text,
          renderable: r,
          markdown: node,
          tabWidth,
        };
        const leafTop = Math.round(r.y - contentY);
        rowsFromLineInfo(text, info.lineStartCols, info.lineWidthCols, info.lineSources, tabWidth).forEach(
          (seg, k) => {
            add(leafTop + k, { leaf, ...seg, line: k }, " ");
          },
        );
      });
      return;
    }

    const leafR = node as TextLeafLike;
    if (typeof leafR.plainText === "string" && leafR.lineInfo) {
      const text = leafR.plainText;
      const info = leafR.lineInfo;
      if (text.length > 0 && info.lineStartCols.length > 0) {
        const tabWidth = leafTabWidth(node);
        const leaf: LeafRef = {
          itemId,
          key: `X${textSeq++}`,
          kind: "text",
          text,
          renderable: node,
          tabWidth,
        };
        const leafTop = Math.round(node.y - contentY);
        rowsFromLineInfo(text, info.lineStartCols, info.lineWidthCols, info.lineSources, tabWidth).forEach(
          (seg, k) => {
            add(leafTop + k, { leaf, ...seg, line: k }, " ");
          },
        );
      }
      return;
    }

    for (const child of node.getChildren()) {
      walk(child, itemId);
    }
  };

  for (const child of scrollbox.content.getChildren()) {
    walk(child, "__root__");
  }

  const rows = [...byRow.values()].sort((a, b) => a.row - b.row);
  return { rows, markdowns };
}

// -------------------------------------------------------------------------
// Matching, hit-range mapping, and span splitting
// -------------------------------------------------------------------------

const BLANK_RE = /^\s*$/;
const isBlankRow = (row: DisplayRow) => BLANK_RE.test(row.text);

const matchMemo = new WeakMap<readonly DisplayRow[], { query: string; rows: number[] }>();

/** Rows matching a `less` pattern (whole-row match, `!` negates, smart-case regex/literal, blanks skipped). */
export function matchRows(rows: readonly DisplayRow[], query: string): number[] {
  if (!query) return [];
  const memo = matchMemo.get(rows);
  if (memo && memo.query === query) return memo.rows;
  const compiled = compileLessPattern(query);
  const out: number[] = [];
  for (const row of rows) {
    if (isBlankRow(row)) continue;
    if (compiled.match(row.text)) out.push(row.row);
  }
  matchMemo.set(rows, { query, rows: out });
  return out;
}

/**
 * Leaf-level hit ranges of a matching row. Runs ONCE over `row.text` (matching across bold/normal
 * and table-cell boundaries) and projects matched intervals back onto each leaf segment.
 * Negated (`!pat`) or zero-width regex matches (`/^/`) paint the whole row so they remain clearly visible.
 */
export function rowHitRanges(
  row: DisplayRow,
  query: string,
): Array<{ seg: RowSegment; start: number; end: number }> {
  const out: Array<{ seg: RowSegment; start: number; end: number }> = [];
  if (query.startsWith("!")) {
    for (const seg of row.segments) {
      if (seg.end > seg.start) out.push({ seg, start: seg.start, end: seg.end });
    }
    return out;
  }
  const ranges = findLessPatternRanges(query, row.text);
  if (ranges.length === 0) {
    // Zero-width match (e.g. `/^/`) matched this row with no char span: mark full row segments
    for (const seg of row.segments) {
      if (seg.end > seg.start) out.push({ seg, start: seg.start, end: seg.end });
    }
    return out;
  }
  for (const [a, b] of ranges) {
    for (const seg of row.segments) {
      const s0 = seg.rowOffset;
      const s1 = seg.rowOffset + seg.text.length;
      const lo = Math.max(a, s0);
      const hi = Math.min(b, s1);
      if (hi > lo) out.push({ seg, start: seg.start + (lo - s0), end: seg.start + (hi - s0) });
    }
  }
  return out;
}

export function computeHighlights(
  rows: readonly DisplayRow[],
  query: string,
  activeRow: number | null,
): Map<string, { leaf: LeafRef; ranges: HitRange[] }> {
  const out = new Map<string, { leaf: LeafRef; ranges: HitRange[] }>();
  if (!query) return out;
  const compiled = compileLessPattern(query);
  for (const row of rows) {
    if (isBlankRow(row) || !compiled.match(row.text)) continue;
    for (const hit of rowHitRanges(row, query)) {
      const id = leafId(hit.seg.leaf);
      let entry = out.get(id);
      if (!entry) {
        entry = { leaf: hit.seg.leaf, ranges: [] };
        out.set(id, entry);
      }
      entry.ranges.push({ start: hit.start, end: hit.end, active: row.row === activeRow });
    }
  }
  return out;
}

/** Stable identity of the active match on `row` (survives terminal resize and `o` zoom reflows). */
export function anchorForRow(rows: readonly DisplayRow[], row: number, query: string): HitAnchor | null {
  const r = rows.find((x) => x.row === row);
  if (!r || r.segments.length === 0) return null;
  const hits = rowHitRanges(r, query);
  const first = hits[0];
  if (first) {
    return {
      itemId: first.seg.leaf.itemId,
      key: first.seg.leaf.key,
      kind: first.seg.leaf.kind,
      offset: first.start,
    };
  }
  const seg = r.segments[0]!;
  return {
    itemId: seg.leaf.itemId,
    key: seg.leaf.key,
    kind: seg.leaf.kind,
    offset: seg.start,
  };
}

/** Re-resolves a saved `HitAnchor` to its new displayed terminal row after resize / zoom reflow. */
export function resolveAnchor(rows: readonly DisplayRow[], anchor: HitAnchor | null): number | null {
  if (!anchor) return null;
  let fallbackSameItem: number | null = null;
  for (const row of rows) {
    for (const seg of row.segments) {
      if (seg.leaf.itemId !== anchor.itemId) continue;
      if (fallbackSameItem === null && seg.leaf.kind === anchor.kind) {
        fallbackSameItem = row.row;
      }
      if (seg.leaf.key !== anchor.key) continue;
      if (
        anchor.offset >= seg.start &&
        (anchor.offset < seg.end || (anchor.offset === seg.end && seg.end === seg.leaf.text.length))
      ) {
        return row.row;
      }
    }
  }
  return fallbackSameItem;
}

export function splitRunsAtRanges<S extends { text: string }>(
  runs: readonly S[],
  ranges: readonly HitRange[],
  style: (run: S, active: boolean) => S,
): S[] {
  if (ranges.length === 0) return runs.slice();
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: S[] = [];
  let pos = 0;
  for (const run of runs) {
    const runStart = pos;
    const runEnd = pos + run.text.length;
    pos = runEnd;
    let cursor = runStart;
    for (const r of sorted) {
      if (r.end <= cursor || r.start >= runEnd) continue;
      const a = Math.max(cursor, r.start);
      const b = Math.min(runEnd, r.end);
      if (a > cursor) out.push({ ...run, text: run.text.slice(cursor - runStart, a - runStart) });
      out.push(style({ ...run, text: run.text.slice(a - runStart, b - runStart) }, r.active));
      cursor = b;
    }
    if (cursor < runEnd) {
      out.push(cursor === runStart ? run : { ...run, text: run.text.slice(cursor - runStart) });
    }
  }
  return out;
}

// -------------------------------------------------------------------------
// Highlight styling (AGENTS.md invariant #1: neutral T.selection surface +
// T.focus active marker — NEVER gold T.warn!)
// -------------------------------------------------------------------------

const ACTIVE_ATTRS = TextAttributes.BOLD | TextAttributes.UNDERLINE;

function styleInlineSpan(sp: MarkdownInlineSpan, active: boolean): MarkdownInlineSpan {
  return active
    ? {
        ...sp,
        bg: RGBA.fromHex(T.selection),
        fg: RGBA.fromHex(T.focus),
        attributes: (sp.attributes ?? 0) | ACTIVE_ATTRS,
      }
    : { ...sp, bg: RGBA.fromHex(T.selection) };
}

function styleChunk(ch: TextChunk, active: boolean): TextChunk {
  return active
    ? {
        ...ch,
        bg: RGBA.fromHex(T.selection),
        fg: RGBA.fromHex(T.focus),
        attributes: (ch.attributes ?? 0) | ACTIVE_ATTRS,
      }
    : { ...ch, bg: RGBA.fromHex(T.selection) };
}

type CodeWrapper = BoxRenderable & { [CODE_LEAF]?: Renderable };

/**
 * Fenced code block surface renderer: wraps OpenTUI's native `CodeRenderable` in a neutral
 * elevated surface with the language label while exposing `CODE_LEAF` so `buildNativeDisplayIndex`
 * and `onChunks` highlight code blocks directly.
 */
export function makeCodeSurfaceRenderer(ctx: RenderContext): NonNullable<MarkdownOptions["renderBlock"]> {
  const wrappers = new WeakMap<Renderable, CodeWrapper>();
  return (block, context) => {
    if (block.kind !== "code") return undefined;
    const inner = context.defaultRender();
    if (!inner) return undefined;
    if ((inner as CodeWrapper)[CODE_LEAF]) return inner;
    const existing = wrappers.get(inner);
    if (existing && !existing.isDestroyed) return existing;
    const label = ` ${block.lang || "code"}`;
    const box: CodeWrapper = new BoxRenderable(ctx, {
      flexDirection: "column",
      backgroundColor: T.elevated,
      flexShrink: 0,
    });
    box.add(
      new TextRenderable(ctx, {
        content: label,
        fg: T.muted,
        bg: T.elevated,
        attributes: TextAttributes.ITALIC,
        height: 1,
        wrapMode: "none",
        flexShrink: 0,
      }),
    );
    const body = new BoxRenderable(ctx, {
      flexDirection: "column",
      paddingLeft: 1,
      backgroundColor: T.elevated,
      flexShrink: 0,
    });
    body.add(inner);
    box.add(body);
    box[CODE_LEAF] = inner;
    wrappers.set(inner, box);
    return box;
  };
}

// -------------------------------------------------------------------------
// Pane-scoped NativeSearchController (zero re-renders during typing!)
// -------------------------------------------------------------------------

export interface NativeSearchController {
  /** Per-itemId prose & table cell highlight ranges (read synchronously by `<markdown inlineHook>`). */
  proseHighlights: Map<string, Map<string, HitRange[]>>;
  proseSignatures: Map<MarkdownRenderable, string>;
  codeHighlights: WeakMap<object, HitRange[]>;
  codeSignatures: WeakMap<object, string>;
  /** Overlay pieces painted post-process (active match pieces + standalone `<text>` match pieces). */
  overlayPieces: OverlayPiece[];
  /** Currently active displayed row inside `scrollbox.content` (for `▸` focus marker). */
  activeRow: number | null;
  /** Scrollbox currently displaying highlights for this controller. */
  scrollbox: ScrollBoxRenderable | null;
  /** Cached display index for unchanged layout (`n` / `N` reuse it in <0.1 ms). */
  cachedIndex: NativeDisplayIndex | null;
  cachedIndexSig: string;
  /** Tracked markdown renderables that received highlights (so clearing always resets them). */
  touchedMarkdowns: Set<MarkdownRenderable>;
  touchedCodes: Set<CodeRenderable>;
}

export function createNativeSearchController(): NativeSearchController {
  return {
    proseHighlights: new Map(),
    proseSignatures: new Map(),
    codeHighlights: new WeakMap(),
    codeSignatures: new WeakMap(),
    overlayPieces: [],
    activeRow: null,
    scrollbox: null,
    cachedIndex: null,
    cachedIndexSig: "",
    touchedMarkdowns: new Set(),
    touchedCodes: new Set(),
  };
}

/**
 * Stable `<markdown inlineHook>` factory bound to a pane's `NativeSearchController` and item ID.
 * When no search is active, returns `spans` immediately in O(1) with zero allocations.
 */
export function makeSearchInlineHook(
  controller: NativeSearchController | undefined,
  itemId: string,
): MarkdownInlineHook | undefined {
  if (!controller) return undefined;
  return (spans) => {
    const reg = controller.proseHighlights.get(itemId);
    if (!reg || reg.size === 0) return spans;
    const ranges = reg.get(spans.map((s) => s.text).join(""));
    return ranges && ranges.length > 0 ? splitRunsAtRanges(spans, ranges, styleInlineSpan) : spans;
  };
}

export interface ViewportAnchor {
  nodeId: string;
  offsetWithinNode: number;
}

/** Captures the topmost visible item node and row offset before expanding older history (`astra 797 #1`). */
export function captureViewportAnchor(
  scrollbox: ScrollBoxRenderable,
  itemPrefix: string,
): ViewportAnchor | null {
  if (scrollbox.isDestroyed) return null;
  const curTop = Math.max(0, Math.round(scrollbox.scrollTop));
  const contentY = scrollboxContentOriginY(scrollbox);
  let bestNodeId: string | null = null;
  let bestOffset = 0;
  let bestTop = Infinity;
  const walk = (node: Renderable) => {
    if (node.isDestroyed || !node.visible) return;
    if (typeof node.id === "string" && node.id.startsWith(itemPrefix)) {
      const top = Math.round(node.y - contentY);
      const bottom = top + Math.max(1, Math.round(node.height));
      if (bottom > curTop && top < bestTop) {
        bestNodeId = node.id;
        bestOffset = curTop - top;
        bestTop = top;
      }
      return;
    }
    for (const child of node.getChildren()) walk(child);
  };
  for (const child of scrollbox.content.getChildren()) walk(child);
  return bestNodeId !== null ? { nodeId: bestNodeId, offsetWithinNode: bestOffset } : null;
}

/** Resolves a captured `ViewportAnchor` after older items mount above it, returning the preserved `scrollTop`. */
export function resolveViewportAnchor(
  scrollbox: ScrollBoxRenderable,
  anchor: ViewportAnchor | null,
): number | null {
  if (!anchor || scrollbox.isDestroyed) return null;
  const node = scrollbox.findDescendantById(anchor.nodeId);
  if (!node || node.isDestroyed) return null;
  const newTop = Math.round(node.y - scrollboxContentOriginY(scrollbox));
  const maxScroll = Math.max(
    0,
    Math.round(scrollbox.scrollHeight) - Math.max(1, Math.round(scrollbox.viewport.height)),
  );
  return Math.max(0, Math.min(maxScroll, newTop + anchor.offsetWithinNode));
}

/** Clears the cached display index so newly streamed/edited text on existing lines is always re-indexed (`astra 797 #2`). */
export function invalidateNativeDisplayIndex(controller: NativeSearchController): void {
  controller.cachedIndex = null;
  controller.cachedIndexSig = "";
}

/** Gets or rebuilds the cached native display index for `scrollbox`. */
export function getNativeDisplayIndex(
  controller: NativeSearchController,
  scrollbox: ScrollBoxRenderable,
  itemPrefix: string,
  force = false,
): NativeDisplayIndex {
  const sig = `${itemPrefix}|${scrollbox.scrollHeight}|${scrollbox.content.width}|${scrollbox.content.getChildren().length}`;
  if (!force && controller.cachedIndex && controller.cachedIndexSig === sig && controller.scrollbox === scrollbox) {
    return controller.cachedIndex;
  }
  const index = buildNativeDisplayIndex(scrollbox, itemPrefix);
  controller.scrollbox = scrollbox;
  controller.cachedIndex = index;
  controller.cachedIndexSig = sig;
  return index;
}

/**
 * Applies (or clears) native `<markdown inlineHook>`, `CodeRenderable.onChunks`, and post-process
 * overlay highlights for the given `query` and `activeRow`.
 */
export function syncNativeSearchHighlights(params: {
  controller: NativeSearchController;
  scrollbox: ScrollBoxRenderable | null;
  index: NativeDisplayIndex | null;
  query: string | null;
  highlightOn: boolean;
  activeRow: number | null;
}): void {
  const { controller, scrollbox, index, query, highlightOn, activeRow } = params;
  controller.scrollbox = scrollbox;
  const effectiveQuery = query && highlightOn ? query : null;
  controller.activeRow = effectiveQuery ? activeRow : null;

  if (!effectiveQuery || !index || !scrollbox || scrollbox.isDestroyed) {
    // Clear all highlights cleanly
    controller.proseHighlights.clear();
    controller.overlayPieces = [];
    for (const md of controller.touchedMarkdowns) {
      if (!md.isDestroyed) {
        controller.proseSignatures.delete(md);
        md.rerunInlineHook(() => true);
      }
    }
    controller.touchedMarkdowns.clear();
    for (const c of controller.touchedCodes) {
      if (!c.isDestroyed) {
        controller.codeHighlights.set(c, []);
        controller.codeSignatures.set(c, "[]");
        c.onChunks = undefined;
      }
    }
    controller.touchedCodes.clear();
    if (scrollbox && !scrollbox.isDestroyed) scrollbox.requestRender();
    return;
  }

  const hl = computeHighlights(index.rows, effectiveQuery, null);
  const proseByItem = new Map<string, Map<string, HitRange[]>>();
  const codeByLeaf = new Map<object, HitRange[]>();

  for (const { leaf, ranges } of hl.values()) {
    if ((leaf.kind === "prose" || leaf.kind === "cell") && ranges.length > 0) {
      let m = proseByItem.get(leaf.itemId);
      if (!m) proseByItem.set(leaf.itemId, (m = new Map()));
      if (!m.has(leaf.text)) m.set(leaf.text, ranges);
    } else if (leaf.kind === "code" && leaf.renderable) {
      codeByLeaf.set(leaf.renderable, ranges);
    }
  }

  // Update `<markdown>` inlineHook highlight tables ONLY on affected markdown nodes
  controller.proseHighlights.clear();
  for (const [itemId, map] of proseByItem) {
    controller.proseHighlights.set(itemId, map);
  }

  const seenMds = new Set<MarkdownRenderable>();
  const seenCodes = new Set<CodeRenderable>();
  for (const [itemId, mdList] of index.markdowns) {
    const nextMap = proseByItem.get(itemId);
    const sig = nextMap ? JSON.stringify([...nextMap]) : "";
    for (const md of mdList) {
      if (md.isDestroyed) continue;
      seenMds.add(md);
      if (sig !== (controller.proseSignatures.get(md) ?? "")) {
        controller.proseSignatures.set(md, sig);
        if (sig) controller.touchedMarkdowns.add(md);
        md.rerunInlineHook(() => true);
      }
      for (const b of md.blocks) {
        if (b.kind !== "code" || !b.renderable || b.renderable.isDestroyed) continue;
        const c = codeLeafOf(b.renderable) as CodeRenderable;
        seenCodes.add(c);
        const ranges = codeByLeaf.get(c) ?? [];
        const csig = JSON.stringify(ranges);
        if (csig === (controller.codeSignatures.get(c) ?? "[]")) continue;
        controller.codeSignatures.set(c, csig);
        controller.codeHighlights.set(c, ranges);
        if (ranges.length > 0) {
          controller.touchedCodes.add(c);
          // Ensure unlabelled code fences run through onChunks
          if (!c.filetype) c.filetype = "text";
          c.onChunks = (chunks) => {
            const r = controller.codeHighlights.get(c) ?? [];
            return r.length ? splitRunsAtRanges(chunks, r, styleChunk) : chunks;
          };
        } else {
          c.onChunks = undefined;
        }
      }
    }
  }

  // Clear any previously highlighted markdowns/codes no longer in the index
  for (const md of [...controller.touchedMarkdowns]) {
    if (!seenMds.has(md)) {
      if (!md.isDestroyed) md.rerunInlineHook(() => true);
      controller.proseSignatures.delete(md);
      controller.touchedMarkdowns.delete(md);
    }
  }
  for (const c of [...controller.touchedCodes]) {
    if (!seenCodes.has(c)) {
      if (!c.isDestroyed) c.onChunks = undefined;
      controller.codeHighlights.delete(c);
      controller.codeSignatures.delete(c);
      controller.touchedCodes.delete(c);
    }
  }

  // Build post-process overlay pieces:
  // (a) Active row pieces (across prose, table cells, code, AND standalone text) painted in T.focus on T.selection
  // (b) Non-active standalone `<text>` pieces painted on T.selection (since `<text>` has no inlineHook)
  const pieces: OverlayPiece[] = [];
  const compiled = compileLessPattern(effectiveQuery);
  for (const row of index.rows) {
    if (isBlankRow(row) || !compiled.match(row.text)) continue;
    const isActive = activeRow !== null && row.row === activeRow;
    for (const hit of rowHitRanges(row, effectiveQuery)) {
      const { seg } = hit;
      if (!isActive && seg.leaf.kind !== "text") continue;
      pieces.push({
        leaf: seg.leaf,
        line: seg.line,
        col: textColumns(seg.leaf.text.slice(seg.start, hit.start), seg.leaf.tabWidth),
        text: seg.leaf.text.slice(hit.start, hit.end).replace(/\t/g, " ".repeat(seg.leaf.tabWidth)),
        active: isActive,
      });
    }
  }
  controller.overlayPieces = pieces;
  scrollbox.requestRender();
}

function pieceScreenPosition(p: OverlayPiece): { x: number; y: number } | null {
  const r = p.leaf.renderable;
  if (!r || r.isDestroyed || !r.visible) return null;
  if (p.leaf.kind === "cell" && p.leaf.cell) {
    const t = r as unknown as TableLike;
    return {
      x: Math.round(r.screenX) + tableColLeft(t, p.leaf.cell.col) + p.col,
      y: Math.round(r.screenY) + tableRowTop(t, p.leaf.cell.row) + p.line,
    };
  }
  return { x: Math.round(r.screenX) + p.col, y: Math.round(r.screenY) + p.line };
}

/**
 * Post-process renderer hook painting:
 * - Active match spans (`T.focus` bold+underline on neutral `T.selection`)
 * - Standalone `<text>` match spans (neutral `T.selection`)
 * - Active row gutter marker (`▸` in `T.focus` on `T.selection`), ensuring even inverted (`/!pat`)
 *   and zero-width (`/^/`) active hits are unmistakably visible.
 */
export function paintNativeSearchOverlay(
  buffer: OptimizedBuffer,
  controllers: readonly NativeSearchController[],
): void {
  const focusFg = RGBA.fromHex(T.focus);
  const inkFg = RGBA.fromHex(T.ink);
  const selBg = RGBA.fromHex(T.selection);

  for (const ctrl of controllers) {
    const sb = ctrl.scrollbox;
    if (!sb || sb.isDestroyed || !sb.visible) continue;
    if (ctrl.overlayPieces.length === 0 && ctrl.activeRow === null) continue;

    const vx = Math.round(sb.viewport.screenX);
    const vy = Math.round(sb.viewport.screenY);
    const vw = Math.round(sb.viewport.width);
    const vh = Math.round(sb.viewport.height);
    if (vw <= 0 || vh <= 0) continue;

    for (const p of ctrl.overlayPieces) {
      const at = pieceScreenPosition(p);
      if (!at || at.y < vy || at.y >= vy + vh) continue;
      let x = at.x;
      let text = p.text;
      if (x < vx) {
        text = text.slice(vx - x);
        x = vx;
      }
      if (x >= vx + vw || !text) continue;
      buffer.drawText(
        text.slice(0, vx + vw - x),
        x,
        at.y,
        p.active ? focusFg : inkFg,
        selBg,
        p.active ? ACTIVE_ATTRS : 0,
      );
    }

    // Always draw crisp `▸` focus marker on the active matching row's viewport gutter
    if (ctrl.activeRow !== null) {
      const activeScreenY = Math.round(sb.content.screenY) + ctrl.activeRow;
      if (activeScreenY >= vy && activeScreenY < vy + vh) {
        buffer.drawText("▸", vx, activeScreenY, focusFg, selBg, TextAttributes.BOLD);
      }
    }
  }
}

// =========================================================================
// Commit (c): Native `&pat` line filter over the exact same displayed-row basis
// =========================================================================

export interface FilteredDisplayRow {
  /** Stable row ID for native geometry & search indexing inside the filtered scrollbox. */
  id: string;
  /** Original itemId from the laid-out native leaf. */
  itemId: string;
  /** Original 0-based displayed row index in the full unfiltered history. */
  sourceRow: number;
  /** Exact displayed terminal text of this row (concealed Markdown, visible links, joined table cells, code lines). */
  text: string;
  /** Leaf kind for subtle neutral text tone. */
  kind: LeafKind;
}

export interface ActivePaneFilter {
  pattern: string;
  /** Full snapshot of unfiltered non-blank native displayed rows (so `&pat2` refilters immediately). */
  allRows: readonly FilteredDisplayRow[];
  /** Rows from `allRows` matching `compileLessPattern(pattern)`. */
  matchedRows: readonly FilteredDisplayRow[];
  /** Total non-blank lines in `allRows`. */
  totalNonBlankLines: number;
  /** Signature (`contentSig|paneWidth`) used to auto-refresh on resize, zoom, or new arrivals. */
  captureSig: string;
}

/**
 * Extracts non-blank displayed terminal rows from OpenTUI's native layout (`buildNativeDisplayIndex`)
 * so `&pat` line filtering shares the exact same rendered-text basis as `/` and `?` search.
 */
export function extractFilteredSourceRows(index: NativeDisplayIndex): FilteredDisplayRow[] {
  const out: FilteredDisplayRow[] = [];
  const seqByItem = new Map<string, number>();
  for (let i = 0; i < index.rows.length; i++) {
    const row = index.rows[i]!;
    if (isBlankRow(row)) continue;
    const firstLeaf = row.segments[0]?.leaf;
    const itemId = firstLeaf?.itemId ?? "__root__";
    const seq = seqByItem.get(itemId) ?? 0;
    seqByItem.set(itemId, seq + 1);
    out.push({
      id: `filt-${itemId}-${seq}`,
      itemId,
      sourceRow: row.row,
      text: row.text,
      kind: firstLeaf?.kind ?? "prose",
    });
  }
  return out;
}

/**
 * Filters extracted native displayed rows using `compileLessPattern` (smart-case regex,
 * `!pat` negation, invalid-regex literal fallback — identical to `less` `&pat`).
 */
export function applyLessLineFilter(
  allRows: readonly FilteredDisplayRow[],
  pattern: string,
  captureSig: string,
): ActivePaneFilter {
  const compiled = compileLessPattern(pattern);
  const matchedRows = allRows.filter((row) => compiled.match(row.text));
  return {
    pattern,
    allRows,
    matchedRows,
    totalNonBlankLines: allRows.length,
    captureSig,
  };
}
