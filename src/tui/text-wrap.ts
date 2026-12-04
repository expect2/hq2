import stringWidth from "string-width";

/**
 * Legacy word wrapper (character-count based) shared by the Board, overlays and conversation views.
 * Moved verbatim from `BoardView.tsx`; `BoardView` re-exports it for existing importers.
 */
export function wrapTextLines(text: string, width: number): string[] {
  const safeWidth = Math.max(12, width);
  const out: string[] = [];
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");

  for (const raw of rawLines) {
    if (!raw.trim()) {
      out.push("");
      continue;
    }
    const words = raw.split(/(\s+)/);
    let current = "";
    for (const token of words) {
      if (!token) continue;
      if (current.length + token.length <= safeWidth) {
        current += token;
      } else {
        if (current.trimEnd().length > 0) {
          out.push(current.trimEnd());
          current = "";
        }
        const trimmed = token.trimStart();
        if (trimmed.length <= safeWidth) {
          current = trimmed;
        } else {
          // Break long unbroken token (e.g. URL) cleanly across lines
          let rest = trimmed;
          while (rest.length > safeWidth) {
            out.push(rest.slice(0, safeWidth));
            rest = rest.slice(safeWidth);
          }
          current = rest;
        }
      }
    }
    if (current.trimEnd().length > 0) {
      out.push(current.trimEnd());
    }
  }
  return out.length > 0 ? out : [""];
}

/** Terminal display width (columns) of `text`, CJK / emoji aware. */
export function displayWidth(text: string): number {
  if (!text) return 0;
  // Fast path for printable ASCII.
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  return stringWidth(text);
}

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Splits `text` into user-perceived characters (grapheme clusters). */
export function graphemes(text: string): string[] {
  if (!text) return [];
  if (/^[\x20-\x7e]*$/.test(text)) return text.split("");
  if (!segmenter) return Array.from(text);
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/**
 * Truncates `text` to at most `maxCols` display columns, appending `…` when cut.
 * Never splits a grapheme cluster or a double-width character.
 */
export function truncateToWidth(text: string, maxCols: number, ellipsis = "…"): string {
  if (maxCols <= 0) return "";
  if (displayWidth(text) <= maxCols) return text;
  const ellW = displayWidth(ellipsis);
  if (maxCols <= ellW) return ellipsis.slice(0, maxCols);
  const budget = maxCols - ellW;
  let out = "";
  let w = 0;
  for (const g of graphemes(text)) {
    const gw = displayWidth(g);
    if (w + gw > budget) break;
    out += g;
    w += gw;
  }
  return out + ellipsis;
}

/** Pads `text` with spaces to exactly `cols` display columns (truncating with `…` if wider). */
export function padToWidth(text: string, cols: number, align: "left" | "right" | "center" = "left"): string {
  const t = truncateToWidth(text, cols);
  const gap = Math.max(0, cols - displayWidth(t));
  if (align === "right") return " ".repeat(gap) + t;
  if (align === "center") {
    const l = Math.floor(gap / 2);
    return " ".repeat(l) + t + " ".repeat(gap - l);
  }
  return t + " ".repeat(gap);
}

/** Minimal styled-span shape used by the width-aware wrapper. */
export interface WrappableSpan {
  text: string;
}

function sameStyle(a: object, b: object): boolean {
  const ka = Object.keys(a).filter((k) => k !== "text");
  const kb = Object.keys(b).filter((k) => k !== "text");
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) return false;
  }
  return true;
}

/** Merges adjacent spans with identical styling and drops empty spans. */
export function mergeSpans<S extends WrappableSpan>(spans: S[]): S[] {
  const out: S[] = [];
  for (const sp of spans) {
    if (!sp.text) continue;
    const prev = out[out.length - 1];
    if (prev && sameStyle(prev, sp)) {
      out[out.length - 1] = { ...prev, text: prev.text + sp.text };
    } else {
      out.push({ ...sp });
    }
  }
  return out;
}

/**
 * Wraps a styled span list to `width` display columns.
 *
 * - `mode: "word"` (default): greedy word wrap; whitespace at a wrap point is dropped, leading
 *   indentation of the first line is preserved, over-long words are split by grapheme.
 * - `mode: "hard"`: character wrap that preserves every column (for code blocks).
 *
 * Always returns at least one (possibly empty) line.
 */
export function wrapStyledSpans<S extends WrappableSpan>(
  spans: S[],
  width: number,
  mode: "word" | "hard" = "word",
): S[][] {
  const safeW = Math.max(1, Math.floor(width));
  const lines: S[][] = [];
  let cur: S[] = [];
  let curW = 0;

  const pushChunk = (base: S, text: string, w: number) => {
    cur.push({ ...base, text });
    curW += w;
  };
  const breakLine = () => {
    // Trim trailing whitespace on the finished line.
    while (cur.length > 0) {
      const last = cur[cur.length - 1]!;
      const trimmed = last.text.replace(/\s+$/, "");
      if (trimmed === last.text) break;
      if (trimmed) {
        cur[cur.length - 1] = { ...last, text: trimmed };
        break;
      }
      cur.pop();
    }
    lines.push(mergeSpans(cur));
    cur = [];
    curW = 0;
  };
  const pushGraphemes = (base: S, text: string) => {
    let chunk = "";
    let chunkW = 0;
    for (const g of graphemes(text)) {
      const gw = displayWidth(g);
      if (curW + chunkW + gw > safeW && curW + chunkW > 0) {
        if (chunk) pushChunk(base, chunk, chunkW);
        chunk = "";
        chunkW = 0;
        if (mode === "hard") {
          lines.push(mergeSpans(cur));
          cur = [];
          curW = 0;
        } else {
          breakLine();
        }
      }
      chunk += g;
      chunkW += gw;
    }
    if (chunk) pushChunk(base, chunk, chunkW);
  };

  if (mode === "hard") {
    for (const sp of spans) pushGraphemes(sp, sp.text);
    lines.push(mergeSpans(cur));
    return lines;
  }

  for (const sp of spans) {
    const tokens = sp.text.match(/\s+|\S+/g) ?? [];
    for (const tok of tokens) {
      const w = displayWidth(tok);
      const isSpace = /^\s+$/.test(tok);
      if (isSpace) {
        // Drop whitespace at the start of a continuation line.
        if (curW === 0 && lines.length > 0) continue;
        if (curW + w <= safeW) pushChunk(sp, tok, w);
        else breakLine();
        continue;
      }
      if (curW + w <= safeW) {
        pushChunk(sp, tok, w);
        continue;
      }
      if (curW > 0 && w <= safeW) {
        breakLine();
        pushChunk(sp, tok, w);
        continue;
      }
      // Word longer than the line: split by grapheme.
      pushGraphemes(sp, tok);
    }
  }
  if (cur.length > 0 || lines.length === 0) breakLine();
  return lines;
}
