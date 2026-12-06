/**
 * Minimal Artifact ontology (spec §7):
 * Three concepts — Artifact, Revision, Annotation — plus ordered Parts.
 * No kinds, no approval states, no resolved flags.
 */

export type ArtifactPartKind = "markdown" | "html" | "text" | "file" | "link";

export interface ArtifactPart {
  /** Stable part name within the revision (e.g. `walkthrough.md`, `preview.html`, `PR #142`). */
  name: string;
  kind: ArtifactPartKind;
  /** Relative path inside `<artifactsDir>/<ref>/v<N>/files/` when stored as a file/text/html part. */
  storedRelPath?: string;
  /** Co-located relative asset paths bundled alongside an HTML part. */
  bundledAssets?: string[];
  /** External URL (e.g. PR, commit, CI run) for `link` parts. */
  url?: string;
  /** Optional pinned commit SHA or run identifier for links to mutable targets. */
  pinnedRef?: string;
  /** Optional Board attachment filename/ID when synced via Vercel Board. */
  boardAttachmentName?: string;
  /** Byte size for file/text parts. */
  sizeBytes?: number;
}

export interface ArtifactRevision {
  number: number;
  /** Exact canonical reference, e.g. `A17@2`. */
  ref: string;
  createdAt: string;
  author: string;
  /** Required plain-text summary rendered directly on the terminal card. */
  summary: string;
  parts: ArtifactPart[];
  /** Optional idempotency key to prevent duplicate revisions on retry. */
  idempotencyKey?: string;
  /** True once this revision's conversation card/reply has been posted (allows safe retry if Board was offline). */
  cardPosted?: boolean;
}

export interface ArtifactAnnotationAnchor {
  /** Optional part name (`walkthrough.md`, `preview.html`); absent = whole revision. */
  part?: string;
  /** Quoted text passage (absent = whole part or whole revision). */
  quote?: string;
  /** 1-based occurrence index when `quote` appears multiple times in `part`. */
  occurrence?: number;
  /** Up to 2 lines before the quoted passage (ide2-inspired drift-resilient context). */
  contextBefore?: string;
  /** Up to 2 lines after the quoted passage (ide2-inspired drift-resilient context). */
  contextAfter?: string;
  /** 1-based source line numbers at the time the annotation was created. */
  startLine?: number;
  endLine?: number;
}

export interface ArtifactAnnotation {
  id: string;
  artifactRef: string;
  /** Exact revision reviewed (e.g. `A17@1`). Never mutates when `A17@2` is published. */
  revisionRef: string;
  revisionNumber: number;
  author: string;
  createdAt: string;
  anchor: ArtifactAnnotationAnchor;
  text: string;
  /** Linked message ID in the artifact card's thread so terminal and browser share one record. */
  threadMessageId?: string;
  /** Optional idempotency key to avoid duplicate annotations on retry. */
  idempotencyKey?: string;
}

export interface ArtifactRecord {
  /** Short readable reference, e.g. `A1`, `A17`. */
  ref: string;
  title: string;
  author: string;
  /** Home conversation ID (`team:<id>`, `group:<id>`, `standalone:<id>`, `assistant`). */
  conversationId: string;
  /** Board channel or local channel where the artifact card was posted. */
  channel: string;
  /** Thread root message ID of the artifact card in its conversation. */
  threadId?: string;
  /** Host alias where this artifact was published (used for cross-host lookup). */
  originHost?: string;
  createdAt: string;
  updatedAt: string;
  revisions: ArtifactRevision[];
  annotations: ArtifactAnnotation[];
}

export interface ArtifactSummary {
  ref: string;
  latestRevisionRef: string;
  latestRevisionNumber: number;
  title: string;
  author: string;
  conversationId: string;
  channel: string;
  threadId?: string;
  /** Host alias where this artifact was published (used to disambiguate identical refs across machines). */
  originHost?: string;
  summary: string;
  parts: ArtifactPart[];
  annotationCount: number;
  updatedAt: string;
}

export interface QuoteMatchCandidate {
  occurrence: number;
  line: number;
  snippet: string;
  contextBefore: string;
  contextAfter: string;
}

/**
 * Parses an artifact reference (`A17` or `A17@2`). Returns null if malformed.
 */
export function parseArtifactRef(raw: string): { ref: string; revision?: number } | null {
  const m = raw.trim().match(/^(A\d+)(?:@(\d+))?$/i);
  if (!m) return null;
  const ref = m[1]!.toUpperCase();
  const revision = m[2] !== undefined ? Number.parseInt(m[2], 10) : undefined;
  if (revision !== undefined && (!Number.isFinite(revision) || revision < 1)) return null;
  return { ref, revision };
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/^\s*[-*+]\s+/, "");
}

/**
 * Finds all exact occurrences of `quote` inside `content` with 1-based line numbers
 * and up to 2 lines of surrounding context (inspired by ide2's annotation anchor).
 * Falls back to Markdown-stripped text matching when a browser selection crosses
 * inline bold/code/link formatting (review 453 C).
 */
export function findQuoteOccurrences(content: string, quote: string): QuoteMatchCandidate[] {
  if (!quote) return [];
  const collect = (haystack: string, needle: string, origLines: string[]): QuoteMatchCandidate[] => {
    const results: QuoteMatchCandidate[] = [];
    let searchFrom = 0;
    let occ = 0;
    while (searchFrom <= haystack.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx < 0) break;
      occ += 1;
      const beforeAll = haystack.slice(0, idx);
      const lineIdx = beforeAll.split("\n").length - 1;
      const endLineIdx = haystack.slice(0, idx + needle.length).split("\n").length - 1;
      const contextBefore = origLines.slice(Math.max(0, lineIdx - 2), lineIdx).join("\n");
      const contextAfter = origLines.slice(endLineIdx + 1, endLineIdx + 3).join("\n");
      const rawLine = origLines[lineIdx] ?? "";
      const snippet =
        rawLine.length > 96
          ? `…${rawLine.slice(Math.max(0, rawLine.indexOf(needle.split("\n")[0] ?? "") - 20), Math.max(0, rawLine.indexOf(needle.split("\n")[0] ?? "") - 20) + 92)}…`
          : rawLine.trim();
      results.push({
        occurrence: occ,
        line: lineIdx + 1,
        snippet,
        contextBefore,
        contextAfter,
      });
      searchFrom = idx + Math.max(1, needle.length);
    }
    return results;
  };

  const rawLines = content.split("\n");
  const exact = collect(content, quote, rawLines);
  if (exact.length > 0) return exact;

  // Fallback for rendered Markdown selections crossing **bold**, `code`, or [links](url)
  const strippedContent = rawLines.map(stripInlineMarkdown).join("\n");
  const cleanQuote = quote.replace(/\r\n/g, "\n").trim();
  const stripped = collect(strippedContent, cleanQuote, rawLines);
  if (stripped.length > 0) return stripped;

  // Collapse multi-line whitespace differences between DOM text and Markdown source
  const normHaystack = strippedContent.replace(/[ \t]+/g, " ");
  const normNeedle = cleanQuote.replace(/[ \t]+/g, " ");
  return collect(normHaystack, normNeedle, rawLines);
}

/**
 * Resolves where an earlier annotation lands on a newer revision's part text
 * (ide2-inspired follow-the-edit check: exact quote + context match -> matched line;
 * otherwise returns `outdated: true` so the viewer displays it cleanly under "From @1").
 */
export function locateAnnotationInText(
  content: string,
  anchor: ArtifactAnnotationAnchor,
): { matched: boolean; line?: number; occurrence?: number } {
  if (!anchor.quote) return { matched: false };
  const matches = findQuoteOccurrences(content, anchor.quote);
  if (matches.length === 0) return { matched: false };
  if (matches.length === 1) {
    return { matched: true, line: matches[0]!.line, occurrence: 1 };
  }
  // Disambiguate using surrounding context (ide2 pattern) first, then occurrence index.
  if (anchor.contextBefore || anchor.contextAfter) {
    let best: QuoteMatchCandidate | undefined;
    let bestScore = -1;
    for (const m of matches) {
      let score = 0;
      if (anchor.contextBefore && m.contextBefore === anchor.contextBefore) score += 2;
      if (anchor.contextAfter && m.contextAfter === anchor.contextAfter) score += 2;
      if (anchor.occurrence && m.occurrence === anchor.occurrence) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    if (best && bestScore >= 2) {
      return { matched: true, line: best.line, occurrence: best.occurrence };
    }
  }
  // Ambiguous in the latest text -> keep in earlier-revision group rather than mis-anchoring.
  return { matched: false };
}

/**
 * Formats a concise channel post card text representing a published artifact revision
 * (used when posting/updating the card on Vercel Board or local conversation store).
 */
export function formatArtifactPostText(
  artifact: Pick<ArtifactRecord, "ref" | "title">,
  revision: ArtifactRevision,
  isRevisionUpdate: boolean,
): string {
  const partsList = revision.parts
    .map((p) => (p.kind === "link" && p.pinnedRef ? `${p.name} (${p.pinnedRef})` : p.name))
    .join(" · ");
  const verb = isRevisionUpdate ? "Updated artifact" : "Published artifact";
  const lines = [
    `${verb} **${revision.ref} · ${artifact.title}**`,
    revision.summary.trim(),
  ];
  if (partsList) lines.push(`Parts: ${partsList}`);
  return lines.join("\n");
}
