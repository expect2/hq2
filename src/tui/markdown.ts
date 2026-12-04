import { T } from "./tokens.js";
import {
  displayWidth,
  mergeSpans,
  padToWidth,
  truncateToWidth,
  wrapStyledSpans,
} from "./text-wrap.js";

/**
 * One styled run of text inside a render line. All style fields are optional so callers can keep
 * emitting the original `{ text, fg, bold }` shape.
 */
export interface StyledSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  dim?: boolean;
  strike?: boolean;
}

/** One terminal row: a flat, width-wrapped list of styled spans (less-style search/filter/copy friendly). */
export interface ConversationRenderLine {
  key: string;
  bg?: string;
  spans: StyledSpan[];
}

export interface RenderMarkdownOptions {
  /** Prefix for React keys of the produced lines (e.g. the transcript item id). */
  keyPrefix: string;
  /** Span prepended to the first non-blank line (e.g. `● `). */
  firstLinePrefix?: StyledSpan;
  /** Span prepended to every later non-blank line. Defaults to spaces matching `firstLinePrefix`. */
  continuationPrefix?: StyledSpan;
  /** Paragraph foreground. Defaults to `T.ink`. */
  baseFg?: string;
  /** Highlight `@mentions` and `#channels` in `T.focus` (Board). */
  highlightMentions?: boolean;
  /** Appended to the very last line (e.g. a blinking streaming cursor). */
  streamingCursor?: StyledSpan;
}

type Style = Omit<StyledSpan, "text">;

const BULLETS = ["•", "◦", "▪", "‣"] as const;

// ---------------------------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------------------------

const INLINE_PARTS = [
  /* 1,2 */ "(`+)([^`]|[^`][\\s\\S]*?[^`])\\1(?!`)",
  /* 3 */ "\\*\\*(?=\\S)([\\s\\S]+?)(?<=\\S)\\*\\*",
  /* 4 */ "(?<![\\w])__(?=\\S)([\\s\\S]+?)(?<=\\S)__(?![\\w])",
  /* 5 */ "~~(?=\\S)([\\s\\S]+?)(?<=\\S)~~",
  /* 6,7 */ "\\[([^\\]\\n]+)\\]\\(([^)\\s]+)(?:\\s+\"[^\"]*\")?\\)",
  /* 8 */ "(?<![\\w*])\\*(?=[^\\s*])([^*\\n]*?[^\\s*])\\*(?![\\w*])",
  /* 9 */ "(?<![\\w_])_(?=[^\\s_])([^_\\n]*?[^\\s_])_(?![\\w_])",
  /* 10 */ "(https?:\\/\\/[^\\s<>]*[^\\s<>.,;:!?'\")\\]])",
];
// Handles and channels may be `/`-qualified (`@hq2/<profile>`, `#hq/<team>`); they must end on a
// word character so trailing punctuation (`.`, `/`, `-`) is never coloured. The lookbehind keeps
// emails (`a@b.co`), URL fragments and `a#b` out.
const MENTION_PART = /* 11 */ "(?<![\\w@#/&])([@#][A-Za-z][\\w./-]*[\\w]|[@#][A-Za-z])";

const INLINE_RE = new RegExp(INLINE_PARTS.join("|"), "g");
const INLINE_RE_MENTIONS = new RegExp([...INLINE_PARTS, MENTION_PART].join("|"), "g");

/**
 * Parses inline Markdown into styled spans: `**bold**`, `__bold__`, `*italic*`, `_italic_`,
 * `~~strike~~`, `` `code` ``, `[text](url)`, bare URLs and (opt-in) `@mentions` / `#channels`.
 * Emphasis nests (e.g. bold containing code); code spans are literal.
 */
export function parseInlineMarkdown(
  text: string,
  base: Style = {},
  highlightMentions = false,
): StyledSpan[] {
  const out: StyledSpan[] = [];
  const re = new RegExp((highlightMentions ? INLINE_RE_MENTIONS : INLINE_RE).source, "g");
  let last = 0;
  let m: RegExpExecArray | null;
  const baseFg = base.fg ?? T.ink;
  const plain = (s: string) => {
    if (s) out.push({ ...base, fg: baseFg, text: s });
  };
  const nested = (inner: string, style: Style) => {
    out.push(...parseInlineMarkdown(inner, { ...base, fg: baseFg, ...style }, highlightMentions));
  };

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) plain(text.slice(last, m.index));
    if (m[2] !== undefined) {
      const code = m[2].length > 2 && m[2].startsWith(" ") && m[2].endsWith(" ") ? m[2].slice(1, -1) : m[2];
      const codeSpan: StyledSpan = { text: code, fg: T.code, bg: T.codeBg };
      if (base.bold) codeSpan.bold = true;
      if (base.italic) codeSpan.italic = true;
      out.push(codeSpan);
    } else if (m[3] !== undefined) {
      nested(m[3], { bold: true, fg: base.fg ?? T.ink });
    } else if (m[4] !== undefined) {
      nested(m[4], { bold: true, fg: base.fg ?? T.ink });
    } else if (m[5] !== undefined) {
      nested(m[5], { strike: true });
    } else if (m[6] !== undefined) {
      nested(m[6], { fg: T.link, underline: true });
    } else if (m[8] !== undefined) {
      nested(m[8], { italic: true });
    } else if (m[9] !== undefined) {
      nested(m[9], { italic: true });
    } else if (m[10] !== undefined) {
      out.push({ ...base, text: m[10], fg: T.link, underline: true });
    } else if (m[11] !== undefined) {
      out.push({ ...base, text: m[11], fg: T.focus, bold: true });
    } else {
      plain(m[0]);
    }
    last = re.lastIndex;
  }
  if (last < text.length) plain(text.slice(last));
  return mergeSpans(out);
}

// ---------------------------------------------------------------------------------------------
// Code tinting (tiny, best-effort)
// ---------------------------------------------------------------------------------------------

const KEYWORDS = new Set(
  (
    "abstract as async await break case catch class const continue def default defer del do elif else " +
    "enum export extends false fi fn for from func function go if impl import in interface let loop " +
    "match mod module mut new nil None null package pass private protected pub public raise return " +
    "self static struct super switch then this throw true True False try type typeof undefined use var " +
    "void while with yield done esac local echo"
  ).split(" "),
);
const HASH_COMMENT_LANGS = new Set([
  "py", "python", "sh", "bash", "zsh", "shell", "console", "yaml", "yml", "toml", "rb", "ruby",
  "conf", "ini", "dockerfile", "make", "makefile", "r", "perl", "pl", "elixir", "ex", "nix",
]);
const SLASH_COMMENT_LANGS = new Set([
  "", "js", "javascript", "jsx", "ts", "typescript", "tsx", "mjs", "cjs", "go", "rust", "rs", "c",
  "cpp", "c++", "h", "hpp", "java", "kotlin", "kt", "swift", "cs", "csharp", "scala", "zig", "dart",
  "php", "json5", "jsonc", "css", "scss", "less", "proto", "groovy",
]);
const SQL_LANGS = new Set(["sql", "lua", "haskell", "hs"]);

/** Tints one line of code: keywords bold, strings soft-mint, comments muted italic. */
export function tintCodeLine(line: string, lang: string): StyledSpan[] {
  const l = lang.toLowerCase();
  const base: Style = { fg: T.code, bg: T.codeBg };
  if (["text", "txt", "plain", "diff", "patch", "md", "markdown", "log"].includes(l)) {
    if ((l === "diff" || l === "patch") && line.length > 0) {
      const ch = line[0];
      if (ch === "+" && !line.startsWith("+++")) return [{ ...base, text: line, fg: T.working }];
      if (ch === "-" && !line.startsWith("---")) return [{ ...base, text: line, fg: T.danger }];
      if (ch === "@") return [{ ...base, text: line, fg: T.muted }];
    }
    return [{ ...base, text: line }];
  }
  const commentAlts: string[] = [];
  if (SLASH_COMMENT_LANGS.has(l)) commentAlts.push("\\/\\/.*$");
  if (HASH_COMMENT_LANGS.has(l)) commentAlts.push("(?<![\\w$])#.*$");
  if (SQL_LANGS.has(l)) commentAlts.push("--.*$");
  const commentRe = commentAlts.length ? `(${commentAlts.join("|")})` : "(\\b\\B)";
  const re = new RegExp(
    `${commentRe}|("(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`[^\`]*\`?)|\\b([A-Za-z_][\\w]*)\\b`,
    "g",
  );
  const out: StyledSpan[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m[0] === "") {
      re.lastIndex++;
      continue;
    }
    if (m[3] !== undefined && !KEYWORDS.has(m[3])) continue;
    if (m.index > last) out.push({ ...base, text: line.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ ...base, text: m[1], fg: T.muted, italic: true });
    else if (m[2] !== undefined) out.push({ ...base, text: m[2], fg: T.codeString });
    else out.push({ ...base, text: m[3]!, fg: T.ink, bold: true });
    last = re.lastIndex;
  }
  if (last < line.length) out.push({ ...base, text: line.slice(last) });
  return mergeSpans(out);
}

// ---------------------------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------------------------

const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function spansWidth(spans: StyledSpan[]): number {
  let w = 0;
  for (const s of spans) w += displayWidth(s.text);
  return w;
}

/** Truncates a span list to `cols` columns (adding `…` when cut) and pads with spaces. */
function fitSpans(spans: StyledSpan[], cols: number, align: "left" | "right" | "center", padStyle: Style): StyledSpan[] {
  const total = spansWidth(spans);
  let out: StyledSpan[] = [];
  if (total <= cols) {
    out = spans.slice();
  } else {
    let used = 0;
    for (const sp of spans) {
      const w = displayWidth(sp.text);
      if (used + w <= cols - 1) {
        out.push(sp);
        used += w;
        continue;
      }
      const room = cols - used;
      const cut = truncateToWidth(sp.text, room);
      if (cut) out.push({ ...sp, text: cut });
      used = cols;
      break;
    }
    if (spansWidth(out) < cols && !out.some((s) => s.text.endsWith("…"))) {
      out.push({ ...padStyle, text: "…" });
    }
  }
  const gap = Math.max(0, cols - spansWidth(out));
  if (gap === 0) return out;
  if (align === "right") return [{ ...padStyle, text: " ".repeat(gap) }, ...out];
  if (align === "center") {
    const l = Math.floor(gap / 2);
    return [
      ...(l > 0 ? [{ ...padStyle, text: " ".repeat(l) }] : []),
      ...out,
      { ...padStyle, text: " ".repeat(gap - l) },
    ];
  }
  return [...out, { ...padStyle, text: " ".repeat(gap) }];
}

function renderTable(
  rows: string[][],
  aligns: Array<"left" | "right" | "center">,
  width: number,
  highlightMentions: boolean,
  baseFg: string,
): StyledSpan[][] {
  const nCols = Math.max(1, ...rows.map((r) => r.length), aligns.length);
  const parsed = rows.map((r, ri) =>
    Array.from({ length: nCols }, (_, ci) =>
      parseInlineMarkdown(r[ci] ?? "", ri === 0 ? { fg: T.ink, bold: true } : { fg: baseFg }, highlightMentions),
    ),
  );
  const colW = Array.from({ length: nCols }, (_, ci) =>
    Math.max(1, ...parsed.map((r) => spansWidth(r[ci]!))),
  );
  const sepW = 3; // " │ "
  const budget = Math.max(nCols, width - sepW * (nCols - 1));
  // Shrink the widest column until the table fits (min 3 cols per column where possible).
  while (colW.reduce((a, b) => a + b, 0) > budget) {
    let wi = 0;
    for (let i = 1; i < nCols; i++) if (colW[i]! > colW[wi]!) wi = i;
    if (colW[wi]! <= 1) break;
    colW[wi]! -= 1;
  }
  const sep: StyledSpan = { text: " │ ", fg: T.border };
  const lines: StyledSpan[][] = [];
  parsed.forEach((cells, ri) => {
    const line: StyledSpan[] = [];
    cells.forEach((cell, ci) => {
      if (ci > 0) line.push(sep);
      line.push(...fitSpans(cell, colW[ci]!, aligns[ci] ?? "left", { fg: baseFg }));
    });
    lines.push(mergeSpans(line));
    if (ri === 0) {
      const rule = colW.map((w) => "─".repeat(w)).join("─┼─");
      lines.push([{ text: truncateToWidth(rule, width, ""), fg: T.border }]);
    }
  });
  return lines.map((l) => {
    // Hard guarantee: never exceed the available width.
    if (spansWidth(l) <= width) return l;
    return fitSpans(l, width, "left", { fg: baseFg });
  });
}

// ---------------------------------------------------------------------------------------------
// Block renderer
// ---------------------------------------------------------------------------------------------

const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)?.*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}((?:>\s?)+)(.*)$/;
const TASK_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const NUM_RE = /^(\s*)(\d{1,9})([.)])\s+(.*)$/;

/**
 * Renders Markdown `text` into flat, width-wrapped render lines (never wider than `width`
 * columns including prefixes). Pure: same input → same output.
 *
 * Supports headings (`#`–`####`+), nested bullets, numbered and task lists, blockquotes,
 * horizontal rules, fenced code (language label, `codeBg` surface, light tinting), pipe tables,
 * and inline bold / italic / strike / code / links / bare URLs / optional mentions.
 */
export function renderMarkdownLines(
  text: string,
  width: number,
  opts: RenderMarkdownOptions,
): ConversationRenderLine[] {
  const lines: ConversationRenderLine[] = [];
  const baseFg = opts.baseFg ?? T.ink;
  const mentions = opts.highlightMentions === true;
  const firstPfx = opts.firstLinePrefix;
  const pfxW = firstPfx ? displayWidth(firstPfx.text) : opts.continuationPrefix ? displayWidth(opts.continuationPrefix.text) : 0;
  const contPfx: StyledSpan | undefined =
    opts.continuationPrefix ?? (pfxW > 0 ? { text: " ".repeat(pfxW), fg: baseFg } : undefined);
  const bodyW = Math.max(4, Math.floor(width) - pfxW);
  let usedFirst = !firstPfx;
  let counter = 0;

  const takePrefix = (): StyledSpan[] => {
    if (!usedFirst) {
      usedFirst = true;
      return [firstPfx!];
    }
    return contPfx ? [contPfx] : [];
  };
  const push = (kind: string, spans: StyledSpan[], bg?: string) => {
    const line: ConversationRenderLine = {
      key: `${opts.keyPrefix}:${kind}:${++counter}`,
      spans: [...takePrefix(), ...spans],
    };
    if (bg) line.bg = bg;
    lines.push(line);
  };
  /** Wraps `content` under a hanging `lead` (first line) / `hang` (continuations). */
  const pushWrapped = (kind: string, lead: StyledSpan[], hang: StyledSpan[], content: StyledSpan[], bg?: string) => {
    const leadW = spansWidth(lead);
    const avail = Math.max(1, bodyW - leadW);
    const wrapped = wrapStyledSpans(content.length ? content : [{ text: "" }], avail);
    wrapped.forEach((wl, i) => push(kind, [...(i === 0 ? lead : hang), ...wl], bg));
  };

  const src = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < src.length; i++) {
    const raw = src[i]!.replace(/\t/g, "    ");
    const trimmed = raw.trim();

    // Fenced code block (unterminated fences run to the end of the text).
    const fence = FENCE_RE.exec(raw);
    if (fence && fence[2]) {
      const marker = fence[2];
      const lang = (fence[3] ?? "").trim();
      const indent = fence[1]?.length ?? 0;
      const label = lang || "code";
      push("cf", [
        { text: " ", bg: T.codeBg },
        { text: truncateToWidth(label, Math.max(1, bodyW - 2)), fg: T.muted, bg: T.codeBg, italic: true },
      ], T.codeBg);
      let j = i + 1;
      for (; j < src.length; j++) {
        const codeRaw = src[j]!;
        const t = codeRaw.trim();
        if (t.startsWith(marker[0]!.repeat(marker.length)) && /^[`~]+$/.test(t)) break;
        const deindented = codeRaw.replace(/\t/g, "    ").replace(new RegExp(`^ {0,${indent}}`), "");
        const tinted = tintCodeLine(deindented, lang);
        const wrapped = wrapStyledSpans(tinted.length ? tinted : [{ text: "", bg: T.codeBg }], Math.max(1, bodyW - 2), "hard");
        for (const wl of wrapped) {
          push("cd", [{ text: "  ", bg: T.codeBg }, ...wl], T.codeBg);
        }
      }
      i = j; // skip closing fence (or run past the end when unterminated)
      continue;
    }

    if (!trimmed) {
      lines.push({ key: `${opts.keyPrefix}:sp:${++counter}`, spans: [{ text: " " }] });
      continue;
    }

    // Pipe table: header row + separator row.
    if (raw.includes("|") && i + 1 < src.length && TABLE_SEP_RE.test(src[i + 1]!) && src[i + 1]!.includes("-")) {
      const header = splitTableRow(raw);
      const sepCells = splitTableRow(src[i + 1]!);
      if (sepCells.length >= 1 && (header.length > 1 || raw.trim().startsWith("|"))) {
        const aligns = sepCells.map((c): "left" | "right" | "center" => {
          const l = c.startsWith(":");
          const r = c.endsWith(":");
          return l && r ? "center" : r ? "right" : "left";
        });
        const rows = [header];
        let j = i + 2;
        for (; j < src.length; j++) {
          const r = src[j]!;
          if (!r.trim() || !r.includes("|")) break;
          rows.push(splitTableRow(r));
        }
        for (const tl of renderTable(rows, aligns, bodyW, mentions, baseFg)) push("tb", tl);
        i = j - 1;
        continue;
      }
    }

    if (HR_RE.test(raw)) {
      push("hr", [{ text: "─".repeat(bodyW), fg: T.faint }]);
      continue;
    }

    const heading = HEADING_RE.exec(raw);
    if (heading?.[2] !== undefined) {
      const level = heading[1]!.length;
      const style: Style =
        level === 1
          ? { fg: T.ink, bold: true, underline: true }
          : level === 2
            ? { fg: T.ink, bold: true }
            : level === 3
              ? { fg: T.dim, bold: true }
              : { fg: T.dim, italic: true };
      const content = parseInlineMarkdown(heading[2], style, mentions);
      pushWrapped("hd", [], [], content);
      continue;
    }

    const quote = QUOTE_RE.exec(raw);
    if (quote) {
      const depth = (quote[1]!.match(/>/g) ?? []).length;
      const rail: StyledSpan = { text: "▎ ".repeat(depth), fg: T.borderStrong };
      const content = parseInlineMarkdown(quote[2] ?? "", { fg: T.dim, italic: true }, mentions);
      pushWrapped("bq", [rail], [rail], content);
      continue;
    }

    const task = TASK_RE.exec(raw);
    if (task) {
      const level = Math.min(4, Math.floor((task[1]?.length ?? 0) / 2));
      const indent = "  ".repeat(level);
      const done = task[2] !== " ";
      const box: StyledSpan = { text: `${indent}${done ? "☑" : "☐"} `, fg: done ? T.working : T.dim };
      const content = parseInlineMarkdown(task[3] ?? "", done ? { fg: T.dim } : { fg: baseFg }, mentions);
      pushWrapped("tk", [box], [{ text: " ".repeat(displayWidth(box.text)) }], content);
      continue;
    }

    const bullet = BULLET_RE.exec(raw);
    if (bullet) {
      const level = Math.min(4, Math.floor((bullet[1]?.length ?? 0) / 2));
      const indent = "  ".repeat(level);
      const glyph = BULLETS[Math.min(level, BULLETS.length - 1)]!;
      const lead: StyledSpan = { text: `${indent}${glyph} `, fg: T.dim };
      const content = parseInlineMarkdown(bullet[2] ?? "", { fg: baseFg }, mentions);
      pushWrapped("bl", [lead], [{ text: " ".repeat(displayWidth(lead.text)) }], content);
      continue;
    }

    const num = NUM_RE.exec(raw);
    if (num) {
      const level = Math.min(4, Math.floor((num[1]?.length ?? 0) / 2));
      const indent = "  ".repeat(level);
      const lead: StyledSpan = { text: `${indent}${num[2]}${num[3]} `, fg: T.dim };
      const content = parseInlineMarkdown(num[4] ?? "", { fg: baseFg }, mentions);
      pushWrapped("nl", [lead], [{ text: " ".repeat(displayWidth(lead.text)) }], content);
      continue;
    }

    // Paragraph line (each source line is its own row group; leading indentation preserved).
    const content = parseInlineMarkdown(raw.replace(/\s+$/, ""), { fg: baseFg }, mentions);
    pushWrapped("tx", [], [], content);
  }

  if (opts.streamingCursor) {
    if (lines.length === 0) push("tx", []);
    const last = lines[lines.length - 1]!;
    last.spans = [...last.spans, opts.streamingCursor];
  }
  return lines;
}

/** Plain-text projection of a render line (for search / copy / tests). */
export function renderLineText(line: ConversationRenderLine): string {
  return line.spans.map((s) => s.text).join("");
}

/** Re-exported for callers that only need padding helpers alongside markdown. */
export { padToWidth };
