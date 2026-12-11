/**
 * Pure Board message bounding and chunking helpers for helper threads.
 *
 * Vercel Board enforces a 10,000-character hard limit per message. We use a
 * conservative ceiling (`BOARD_MAX_MESSAGE_CHARS = 9500`) so root posts,
 * continuation replies, work.send mirrors, pass reports, and issue notes never
 * fail Board delivery or silently fall back to `local_` threads.
 */

export const BOARD_MAX_MESSAGE_CHARS = 9500;
export const ROOT_BRIEF_PREVIEW_CHARS = 2000;

function truncateSingleLine(line: string, maxLen: number): string {
  if (line.length <= maxLen) return line;
  if (maxLen <= 1) return line.slice(0, Math.max(0, maxLen));
  let cut = maxLen - 1;
  if (cut > 0 && line.charCodeAt(cut - 1) >= 0xd800 && line.charCodeAt(cut - 1) <= 0xdbff) {
    cut -= 1;
  }
  return `${line.slice(0, cut)}…`;
}

/**
 * Pick a clean split point within `text` (whose length exceeds `maxLen`),
 * preferring a newline, then a whitespace word boundary, in the second half of
 * the window so chunks stay reasonably full without chopping words mid-token.
 */
function findSplitIndex(text: string, maxLen: number): { cut: number; next: number } {
  const minBoundary = Math.floor(maxLen * 0.5);

  const nlIdx = text.lastIndexOf("\n", maxLen);
  if (nlIdx >= minBoundary && nlIdx > 0) {
    return { cut: nlIdx, next: nlIdx + 1 };
  }

  for (let i = maxLen; i >= minBoundary && i > 0; i--) {
    const ch = text[i];
    if (ch === " " || ch === "\t") {
      return { cut: i, next: i + 1 };
    }
  }

  let cut = maxLen;
  if (cut > 1 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) {
    cut -= 1;
  }
  return { cut, next: cut };
}

function splitTextIntoRawChunks(text: string, bodyLimit: number): string[] {
  if (text.length <= bodyLimit) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (text.length - offset <= bodyLimit) {
      chunks.push(text.slice(offset));
      break;
    }
    const remaining = text.slice(offset);
    const { cut, next } = findSplitIndex(remaining, bodyLimit);
    chunks.push(remaining.slice(0, cut));
    offset += next;
  }
  return chunks;
}

export interface ChunkBoardMessageOptions {
  maxChars?: number;
  headerForPart?: (part: number, total: number) => string;
  alwaysIncludeHeader?: boolean;
}

/**
 * Split `text` into ordered chunks each strictly `<= maxChars`.
 * When `text.length <= maxChars` and `alwaysIncludeHeader` is false, returns
 * `[text]` unchanged with zero headers or extra messages.
 */
export function chunkBoardMessage(text: string, options?: ChunkBoardMessageOptions): string[] {
  const maxChars = Math.max(1, options?.maxChars ?? BOARD_MAX_MESSAGE_CHARS);
  const headerForPart =
    options?.headerForPart ?? ((part: number, total: number) => `(part ${part}/${total})\n\n`);
  const alwaysIncludeHeader = options?.alwaysIncludeHeader ?? false;

  if (!alwaysIncludeHeader && text.length <= maxChars) {
    return [text];
  }

  if (alwaysIncludeHeader) {
    const singleHeader = headerForPart(1, 1);
    if (singleHeader.length + text.length <= maxChars) {
      return [`${singleHeader}${text}`];
    }
  }

  let estTotal = Math.max(2, Math.ceil(text.length / Math.max(1, maxChars - 40)));
  let rawChunks: string[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const worstHeaderLen = headerForPart(estTotal, estTotal).length;
    const bodyLimit = maxChars - worstHeaderLen;
    if (bodyLimit < 1) {
      return splitTextIntoRawChunks(text, maxChars);
    }
    rawChunks = splitTextIntoRawChunks(text, bodyLimit);
    const actualTotal = rawChunks.length;
    const actualWorstHeaderLen = headerForPart(actualTotal, actualTotal).length;
    if (actualWorstHeaderLen <= worstHeaderLen) {
      break;
    }
    estTotal = actualTotal;
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => {
    const formatted = `${headerForPart(idx + 1, total)}${chunk}`;
    return formatted.length <= maxChars ? formatted : formatted.slice(0, maxChars);
  });
}

export interface HelperRootThreadMessageParams {
  workId: string;
  title: string;
  brief: string;
  branch: string;
  startedBy: string;
  issueThreadId?: string;
}

export interface FormattedHelperRootThreadMessages {
  /** Unbounded full root text (used for local_ fallback threads). */
  fullRootText: string;
  /** Board-safe root text, strictly `<= maxChars`. */
  rootText: string;
  /** Ordered Board-safe continuation replies (empty when `fullRootText` fits). */
  continuationReplies: string[];
}

/**
 * Build the root message and any ordered brief continuation replies for a
 * helper thread. Short briefs that fit within `maxChars` stay a single
 * unchanged root message with zero continuation replies.
 */
export function formatHelperRootThreadMessages(
  params: HelperRootThreadMessageParams,
  options?: { maxChars?: number; previewChars?: number },
): FormattedHelperRootThreadMessages {
  const maxChars = Math.max(1, options?.maxChars ?? BOARD_MAX_MESSAGE_CHARS);
  const previewChars = Math.max(0, options?.previewChars ?? ROOT_BRIEF_PREVIEW_CHARS);

  const issueSuffix = params.issueThreadId ? ` · Issue: ${params.issueThreadId}` : "";
  const line1 = `Helper ${params.workId}: ${params.title}`;
  const line2 = `Started by: ${params.startedBy} · Branch: ${params.branch}${issueSuffix}`;
  const fullRootText = [line1, line2, "", params.brief].join("\n");

  if (fullRootText.length <= maxChars) {
    return {
      fullRootText,
      rootText: fullRootText,
      continuationReplies: [],
    };
  }

  const maxHeaderLineChars = Math.min(500, Math.max(40, Math.floor(maxChars * 0.2)));
  const safeLine1 = truncateSingleLine(line1, maxHeaderLineChars);
  const safeLine2 = truncateSingleLine(line2, maxHeaderLineChars);
  let boundedHeader = `${safeLine1}\n${safeLine2}`;
  if (boundedHeader.length > maxChars) {
    boundedHeader = truncateSingleLine(boundedHeader, maxChars);
  }

  const makeNotice = (count: number) =>
    `\n\n… (brief truncated — full brief continues in ${count} ${count === 1 ? "reply" : "replies"} below)`;
  const reserveNoticeLen = makeNotice(999).length;

  const maxPreviewBudget = Math.max(0, maxChars - boundedHeader.length - 2 - reserveNoticeLen);
  const effectivePreviewLimit = Math.min(previewChars, maxPreviewBudget);

  if (params.brief.length <= effectivePreviewLimit) {
    const candidate = `${boundedHeader}\n\n${params.brief}`;
    return {
      fullRootText,
      rootText: candidate.length <= maxChars ? candidate : candidate.slice(0, maxChars),
      continuationReplies: [],
    };
  }

  let preview = "";
  let remainder = params.brief;
  if (effectivePreviewLimit > 0) {
    const { cut, next } = findSplitIndex(params.brief, effectivePreviewLimit);
    preview = params.brief.slice(0, cut);
    remainder = params.brief.slice(next);
  }

  if (remainder.length === 0) {
    const candidate = preview ? `${boundedHeader}\n\n${preview}` : boundedHeader;
    return {
      fullRootText,
      rootText: candidate.length <= maxChars ? candidate : candidate.slice(0, maxChars),
      continuationReplies: [],
    };
  }

  const continuationReplies = chunkBoardMessage(remainder, {
    maxChars,
    alwaysIncludeHeader: true,
    headerForPart: (part, total) => `Brief (continued, part ${part}/${total}):\n\n`,
  });
  const notice = makeNotice(continuationReplies.length);
  const candidate = preview ? `${boundedHeader}\n\n${preview}${notice}` : `${boundedHeader}${notice}`;
  const rootText = candidate.length <= maxChars ? candidate : candidate.slice(0, maxChars);

  return {
    fullRootText,
    rootText,
    continuationReplies,
  };
}
