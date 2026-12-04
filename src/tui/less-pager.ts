import type { ThreadRenderLine } from "./BoardView.js";
import type { ConversationRenderLine } from "./ConversationView.js";

export type SearchDirection = "forward" | "backward";

export interface CompiledLessPattern {
  raw: string;
  negated: boolean;
  match(text: string): boolean;
}

/**
 * Compiles a `less`-style search or `&filter` pattern:
 * - Leading `!` negates the match (matches lines NOT containing the pattern).
 * - Smart-case regex (`less -I`): case-insensitive when all-lowercase, case-sensitive if uppercase present.
 * - Falls back safely to literal substring comparison if the regex is invalid.
 */
export function compileLessPattern(rawPattern: string): CompiledLessPattern {
  let negated = false;
  let pattern = rawPattern;
  if (pattern.startsWith("!")) {
    negated = true;
    pattern = pattern.slice(1);
  }

  if (!pattern) {
    return {
      raw: rawPattern,
      negated,
      match: () => !negated,
    };
  }

  const caseSensitive = /[A-Z]/.test(pattern);
  let tester: (text: string) => boolean;
  try {
    const re = new RegExp(pattern, caseSensitive ? "" : "i");
    tester = (text: string) => re.test(text);
  } catch {
    const needle = caseSensitive ? pattern : pattern.toLowerCase();
    tester = (text: string) =>
      caseSensitive ? text.includes(needle) : text.toLowerCase().includes(needle);
  }

  return {
    raw: rawPattern,
    negated,
    match: (text: string) => {
      const hit = tester(text);
      return negated ? !hit : hit;
    },
  };
}

export function getThreadLineSearchText(line: ThreadRenderLine): string {
  switch (line.kind) {
    case "header":
      return `${line.author} ${line.timestamp}`;
    case "labels":
      // Matches what the chips render (`status open  team billing`), not a bracketed form.
      return line.entries.map(([k, v]) => `${k} ${v}`).join("  ");
    case "body":
      return line.text;
    case "divider":
      return line.label;
    case "spacer":
      return "";
  }
}

export function filterThreadLines(
  lines: ThreadRenderLine[],
  filterPattern: string | null,
): ThreadRenderLine[] {
  if (!filterPattern || !filterPattern.trim()) return lines;
  const compiled = compileLessPattern(filterPattern);
  return lines.filter((line) => {
    if (line.kind === "spacer") return false;
    return compiled.match(getThreadLineSearchText(line));
  });
}

export function findMatchingLineIndices(
  lines: ThreadRenderLine[],
  searchPattern: string | null,
): number[] {
  if (!searchPattern) return [];
  const compiled = compileLessPattern(searchPattern);
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.kind === "spacer") continue;
    if (compiled.match(getThreadLineSearchText(line))) {
      out.push(i);
    }
  }
  return out;
}

export function isConversationSpacerLine(line: ConversationRenderLine): boolean {
  return line.spans.length === 1 && line.spans[0]?.text === " " && !line.bg;
}

export function getConversationLineSearchText(line: ConversationRenderLine): string {
  return line.spans.map((sp) => sp.text).join("");
}

export function filterConversationLines(
  lines: ConversationRenderLine[],
  filterPattern: string | null,
): ConversationRenderLine[] {
  if (!filterPattern || !filterPattern.trim()) return lines;
  const compiled = compileLessPattern(filterPattern);
  return lines.filter((line) => {
    if (isConversationSpacerLine(line)) return false;
    return compiled.match(getConversationLineSearchText(line));
  });
}

export function findMatchingConversationLineIndices(
  lines: ConversationRenderLine[],
  searchPattern: string | null,
): number[] {
  if (!searchPattern) return [];
  const compiled = compileLessPattern(searchPattern);
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isConversationSpacerLine(line)) continue;
    if (compiled.match(getConversationLineSearchText(line))) {
      out.push(i);
    }
  }
  return out;
}

/**
 * Finds the next matching line index in `less` direction order, skipping `count` matches
 * (default 1) and wrapping around when reaching the end/beginning of the thread.
 */
export function findNextMatch(params: {
  matchIndices: number[];
  fromLine: number;
  direction: SearchDirection;
  count?: number;
  inclusive?: boolean;
}): { lineIndex: number; matchPos: number; wrapped: boolean } | null {
  const { matchIndices, fromLine, direction, inclusive = false } = params;
  const steps = Math.max(1, params.count ?? 1);
  if (matchIndices.length === 0) return null;

  const total = matchIndices.length;
  let startPos = -1;
  let wrapped = false;

  if (direction === "forward") {
    startPos = matchIndices.findIndex((idx) => (inclusive ? idx >= fromLine : idx > fromLine));
    if (startPos === -1) {
      startPos = 0;
      wrapped = true;
    }
    const finalPos = (startPos + (steps - 1)) % total;
    if (startPos + (steps - 1) >= total) wrapped = true;
    return { lineIndex: matchIndices[finalPos]!, matchPos: finalPos, wrapped };
  }

  // Backward search
  for (let i = total - 1; i >= 0; i--) {
    const idx = matchIndices[i]!;
    if (inclusive ? idx <= fromLine : idx < fromLine) {
      startPos = i;
      break;
    }
  }
  if (startPos === -1) {
    startPos = total - 1;
    wrapped = true;
  }
  const rawPos = startPos - (steps - 1);
  if (rawPos < 0) wrapped = true;
  const finalPos = ((rawPos % total) + total) % total;
  return { lineIndex: matchIndices[finalPos]!, matchPos: finalPos, wrapped };
}
