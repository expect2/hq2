import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { getHq2Paths } from "../shared/paths.js";
import {
  findQuoteOccurrences,
  parseArtifactRef,
  type ArtifactAnnotation,
  type ArtifactAnnotationAnchor,
  type ArtifactChangedFile,
  type ArtifactChangeSnapshot,
  type ArtifactPart,
  type ArtifactPartKind,
  type ArtifactRecord,
  type ArtifactRevision,
  type ArtifactRevisionCardSummary,
  type ArtifactSummary,
  type ArtifactWalkthroughStop,
  type QuoteMatchCandidate,
} from "../shared/artifacts.js";

export interface WalkthroughStopInput {
  target?: string;
  title: string;
  body: string;
  startLine?: number;
  endLine?: number;
  side?: "old" | "new";
}

export interface PublishArtifactInput {
  authorSessionId?: string;
  title?: string;
  summary: string;
  author: string;
  conversationId: string;
  channel: string;
  /** Optional existing thread ID (Board thread ID or `local_...` thread ID) to publish this artifact into as a reply. */
  threadId?: string;
  /** Optional base revision when revising an existing artifact (e.g. `A17@1` or `A17`). */
  revise?: string;
  /** Local file paths to snapshot into this revision. */
  files?: string[];
  /** Inline text/Markdown snippets to store as parts. */
  texts?: Array<{ name?: string; content: string }>;
  /** External links (PR, commit, run URL). */
  links?: Array<{ url: string; name?: string; pinnedRef?: string }>;
  /** Optional Git diff range (`<base>..<head>`) snapshotted immutably at publish time. */
  diffRange?: string;
  /** Optional repository directory for `--diff` (defaults to `cwd`). */
  repoPath?: string;
  /** Optional ordered walkthrough stops saved with this revision. */
  walkthroughStops?: WalkthroughStopInput[];
  /** Optional idempotency key so retries never create duplicate cards/revisions. */
  idempotencyKey?: string;
  /** Working directory for resolving relative `--file` paths. */
  cwd?: string;
}

export interface PublishArtifactResult {
  artifact: ArtifactRecord;
  revision: ArtifactRevision;
  deduplicated: boolean;
}

export interface AnnotateArtifactInput {
  revisionRef: string;
  author: string;
  text: string;
  part?: string;
  side?: "old" | "new";
  quote?: string;
  occurrence?: number;
  contextBefore?: string;
  contextAfter?: string;
  startLine?: number;
  endLine?: number;
  stopId?: string;
  /** CSS-like element path inside an HTML part (see `ArtifactAnnotationAnchor.elementPath`). */
  elementPath?: string;
  threadMessageId?: string;
  idempotencyKey?: string;
}

/** Maximum stored length of an HTML element path anchor. */
export const MAX_ELEMENT_PATH_LENGTH = 512;

export interface AnnotateArtifactResult {
  ok: true;
  artifact: ArtifactRecord;
  annotation: ArtifactAnnotation;
  deduplicated: boolean;
}

export interface AmbiguousQuoteResult {
  ok: false;
  ambiguous: true;
  part: string;
  quote: string;
  candidates: QuoteMatchCandidate[];
}

export interface ReadArtifactResult {
  artifact: ArtifactRecord;
  revision: ArtifactRevision;
  /** Exact opened revision reference, e.g. `A17@2`. */
  openedRef: string;
  /** Part contents (for text/markdown/html parts). */
  partContents: Record<string, string>;
  /** Snapshotted Git change file contents (`baseText`/`headText`) keyed by file path (enables federated diffs over SSH; review 619 #1). */
  changeFileContents?: Record<string, { baseText?: string; headText?: string }>;
  /** Annotations on this revision. */
  annotations: ArtifactAnnotation[];
  /** Annotations from earlier revisions when reading the latest revision. */
  earlierAnnotations: ArtifactAnnotation[];
}

/**
 * Extracts local relative asset references (img src, script src, link href) from an HTML file.
 * Ignores absolute URLs (`http://`, `https://`, `data:`, `//`, `#`, `mailto:`).
 */
export function extractHtmlRelativeAssets(html: string): string[] {
  const found = new Set<string>();
  const attrRe = /(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (!raw) continue;
    if (
      raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("//") ||
      raw.startsWith("data:") ||
      raw.startsWith("mailto:") ||
      raw.startsWith("javascript:") ||
      raw.startsWith("#") ||
      raw.startsWith("/")
    ) {
      continue;
    }
    const clean = raw.split(/[?#]/, 1)[0]?.trim();
    if (clean) found.add(clean);
  }
  return [...found];
}

function detectPartKind(filePath: string): ArtifactPartKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
  if (ext === ".html" || ext === ".htm") return "html";
  if (
    ext === ".txt" ||
    ext === ".ts" ||
    ext === ".tsx" ||
    ext === ".js" ||
    ext === ".jsx" ||
    ext === ".json" ||
    ext === ".diff" ||
    ext === ".patch" ||
    ext === ".yaml" ||
    ext === ".yml" ||
    ext === ".sh"
  ) {
    return "text";
  }
  return "file";
}

function inferLinkName(url: string): string {
  const pr = url.match(/\/pull\/(\d+)/);
  if (pr) return `PR #${pr[1]}`;
  const commit = url.match(/\/commit\/([0-9a-f]{7,40})/i);
  if (commit) return `commit ${commit[1]!.slice(0, 7)}`;
  try {
    const u = new URL(url);
    const tail = u.pathname.split("/").filter(Boolean).slice(-2).join("/");
    return tail ? `${u.hostname}/${tail}` : u.hostname;
  } catch {
    return url.slice(0, 48);
  }
}

/**
 * Immutable artifact store under `<hq2Home>/artifacts/`.
 * - Used directly as the store for standalone / no-Board sessions.
 * - Acts as the immutable local cache for Board-backed teams so the browser viewer
 *   can serve remote-host artifacts and their relative assets reliably.
 */
export class ArtifactStore {
  readonly rootDir: string;
  private readonly indexPath: string;
  private nextNumber = 1;
  private readonly records = new Map<string, ArtifactRecord>();

  constructor(hq2Home?: string) {
    this.rootDir = getHq2Paths(hq2Home).artifactsDir;
    this.indexPath = join(this.rootDir, "index.json");
    this.loadIndex();
  }

  private loadIndex(): void {
    this.records.clear();
    this.nextNumber = 1;
    if (!existsSync(this.indexPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.indexPath, "utf8")) as {
        nextNumber?: number;
        refs?: string[];
      };
      if (typeof parsed.nextNumber === "number" && parsed.nextNumber >= 1) {
        this.nextNumber = parsed.nextNumber;
      }
      const refs = Array.isArray(parsed.refs) ? parsed.refs : [];
      for (const ref of refs) {
        const recPath = this.recordPath(ref);
        if (!existsSync(recPath)) continue;
        try {
          const rec = JSON.parse(readFileSync(recPath, "utf8")) as ArtifactRecord;
          if (rec && rec.ref) {
            this.records.set(rec.ref.toUpperCase(), rec);
            const num = Number.parseInt(rec.ref.slice(1), 10);
            if (Number.isFinite(num) && num >= this.nextNumber) {
              this.nextNumber = num + 1;
            }
          }
        } catch {
          // Skip malformed artifact record
        }
      }
    } catch {
      // Fall back to scanning directories if index.json is missing/corrupt
      if (existsSync(this.rootDir)) {
        for (const entry of readdirSync(this.rootDir)) {
          if (!/^A\d+$/i.test(entry)) continue;
          const recPath = this.recordPath(entry);
          if (!existsSync(recPath)) continue;
          try {
            const rec = JSON.parse(readFileSync(recPath, "utf8")) as ArtifactRecord;
            if (rec?.ref) {
              this.records.set(rec.ref.toUpperCase(), rec);
              const num = Number.parseInt(rec.ref.slice(1), 10);
              if (Number.isFinite(num) && num >= this.nextNumber) {
                this.nextNumber = num + 1;
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private recordPath(ref: string): string {
    return join(this.rootDir, ref.toUpperCase(), "artifact.json");
  }

  getRevisionFilesDir(ref: string, revNumber: number): string {
    return join(this.rootDir, ref.toUpperCase(), `v${revNumber}`, "files");
  }

  private saveRecord(record: ArtifactRecord): void {
    const dir = join(this.rootDir, record.ref);
    mkdirSync(dir, { recursive: true });
    const recPath = this.recordPath(record.ref);
    const tmp = `${recPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(tmp, recPath);

    mkdirSync(this.rootDir, { recursive: true });
    const idxTmp = `${this.indexPath}.${process.pid}.tmp`;
    const index = {
      nextNumber: this.nextNumber,
      refs: [...this.records.keys()].sort((a, b) => {
        const na = Number.parseInt(a.slice(1), 10) || 0;
        const nb = Number.parseInt(b.slice(1), 10) || 0;
        return na - nb;
      }),
    };
    writeFileSync(idxTmp, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    renameSync(idxTmp, this.indexPath);
  }

  get(ref: string): ArtifactRecord | undefined {
    return this.records.get(ref.trim().toUpperCase());
  }

  list(conversationId?: string): ArtifactSummary[] {
    const all = [...this.records.values()];
    const filtered = conversationId
      ? all.filter((a) => a.conversationId === conversationId)
      : all;
    return filtered
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((a) => {
        const latest = a.revisions[a.revisions.length - 1]!;
        const revisionCards: ArtifactRevisionCardSummary[] = a.revisions
          .filter((r) => Boolean(r.cardMessageId))
          .map((r) => ({
            revision: r.number,
            revisionRef: r.ref,
            messageId: r.cardMessageId!,
            summary: r.summary,
            parts: r.parts,
            ...(r.change?.files.length ? { changeFileCount: r.change.files.length } : {}),
            ...(r.walkthrough?.length ? { walkthroughStopCount: r.walkthrough.length } : {}),
            createdAt: r.createdAt,
          }));
        return {
          ref: a.ref,
          latestRevisionRef: latest.ref,
          latestRevisionNumber: latest.number,
          title: a.title,
          author: a.author,
          conversationId: a.conversationId,
          channel: a.channel,
          threadId: a.threadId,
          ...(a.cardMessageId ? { cardMessageId: a.cardMessageId } : {}),
          ...(a.publishedInThread ? { publishedInThread: true } : {}),
          ...(revisionCards.length > 0 ? { revisionCards } : {}),
          originHost: a.originHost,
          summary: latest.summary,
          parts: latest.parts,
          ...(latest.change?.files.length ? { changeFileCount: latest.change.files.length } : {}),
          ...(latest.walkthrough?.length ? { walkthroughStopCount: latest.walkthrough.length } : {}),
          ...(a.lastReviewedRevision !== undefined
            ? { lastReviewedRevision: a.lastReviewedRevision }
            : {}),
          annotationCount: a.annotations.length,
          updatedAt: a.updatedAt,
        };
      });
  }

  setThreadId(ref: string, threadId: string, publishedInThread?: boolean): void {
    const rec = this.get(ref);
    if (!rec) return;
    const changed =
      rec.threadId !== threadId ||
      (publishedInThread !== undefined && rec.publishedInThread !== publishedInThread);
    if (!changed) return;
    rec.threadId = threadId;
    if (publishedInThread !== undefined) {
      rec.publishedInThread = publishedInThread;
    }
    this.saveRecord(rec);
  }

  publish(input: PublishArtifactInput): PublishArtifactResult {
    const summary = input.summary?.trim();
    if (!summary) {
      throw new Error("Artifact --summary is required (plain text describing the work).");
    }

    const fileInputs = input.files ?? [];
    const textInputs = input.texts ?? [];
    const linkInputs = input.links ?? [];
    const diffRange = input.diffRange?.trim() || undefined;
    const walkthroughInputs = input.walkthroughStops ?? [];
    if (
      fileInputs.length === 0 &&
      textInputs.length === 0 &&
      linkInputs.length === 0 &&
      !diffRange &&
      walkthroughInputs.length === 0
    ) {
      throw new Error(
        "Artifact publish requires at least one --file, --text, --link, --diff, or --walkthrough.",
      );
    }

    const baseCwd = input.cwd ?? process.cwd();
    const stagedChange = diffRange
      ? this.prepareGitDiffSnapshot(diffRange, input.repoPath ?? baseCwd)
      : undefined;

    // Validate ALL local files and HTML relative assets BEFORE mutating any state!
    const stagedFiles: Array<{
      absPath: string;
      name: string;
      kind: ArtifactPartKind;
      assets: Array<{ rel: string; absPath: string }>;
    }> = [];
    const usedNames = new Set<string>();
    const uniqueName = (preferred: string): string => {
      if (!usedNames.has(preferred)) {
        usedNames.add(preferred);
        return preferred;
      }
      const ext = extname(preferred);
      const stem = ext ? preferred.slice(0, -ext.length) : preferred;
      let i = 2;
      while (usedNames.has(`${stem}-${i}${ext}`)) i++;
      const chosen = `${stem}-${i}${ext}`;
      usedNames.add(chosen);
      return chosen;
    };

    for (const rawFile of fileInputs) {
      const absPath = isAbsolute(rawFile) ? rawFile : resolve(baseCwd, rawFile);
      if (!existsSync(absPath)) {
        throw new Error(`Artifact file not found: ${rawFile}`);
      }
      const st = statSync(absPath);
      if (!st.isFile()) {
        throw new Error(`Artifact path is not a file: ${rawFile}`);
      }
      const kind = detectPartKind(absPath);
      const assets: Array<{ rel: string; absPath: string }> = [];
      if (kind === "html") {
        const html = readFileSync(absPath, "utf8");
        const relAssets = extractHtmlRelativeAssets(html);
        const htmlDir = dirname(absPath);
        for (const rel of relAssets) {
          const assetAbs = resolve(htmlDir, rel);
          const relFromHtml = relative(htmlDir, assetAbs);
          if (relFromHtml.startsWith("..") || isAbsolute(relFromHtml)) {
            throw new Error(
              `HTML asset "${rel}" referenced by "${basename(absPath)}" escapes the HTML file's directory (parent paths are not allowed). Publish refused.`,
            );
          }
          if (!existsSync(assetAbs) || !statSync(assetAbs).isFile()) {
            throw new Error(
              `Missing local asset "${rel}" referenced by HTML file "${basename(absPath)}". Publish refused.`,
            );
          }
          assets.push({ rel: relFromHtml, absPath: assetAbs });
        }
      }
      stagedFiles.push({
        absPath,
        name: uniqueName(basename(absPath)),
        kind,
        assets,
      });
    }

    const now = new Date().toISOString();

    // Case 1: Revising an existing artifact (`--revise A17@1` or `--revise A17`)
    if (input.revise) {
      const parsed = parseArtifactRef(input.revise);
      if (!parsed) {
        throw new Error(
          `Invalid --revise target "${input.revise}". Pass an artifact reference such as --revise A17@1.`,
        );
      }
      const existing = this.get(parsed.ref);
      if (!existing) {
        throw new Error(`Artifact "${parsed.ref}" not found.`);
      }
      const latest = existing.revisions[existing.revisions.length - 1]!;
      // Idempotent retry check (explicit key OR identical summary + part hashes against latest revision)
      if (input.idempotencyKey && latest.idempotencyKey === input.idempotencyKey) {
        return { artifact: existing, revision: latest, deduplicated: true };
      }
      if (parsed.revision !== undefined && latest.number !== parsed.revision) {
        throw new Error(
          `Stale base revision ${input.revise}: current revision is ${latest.ref}. Read ${latest.ref} before revising.`,
        );
      }

      // If retrying an identical revision right against the base (same author, summary, and exact part content),
      // treat it as an idempotent retry rather than spawning a duplicate revision.
      const incomingSignature = [
        ...stagedFiles.map((f) => `f:${f.name}:${readFileSync(f.absPath).toString("base64")}`),
        ...textInputs.map((t, i) => `t:${t.name ?? `note-${i + 1}.md`}:${t.content}`),
        ...linkInputs.map((l) => `l:${l.url}:${l.pinnedRef ?? ""}`),
      ];
      const latestFilesDir = this.getRevisionFilesDir(existing.ref, latest.number);
      const latestSignature = latest.parts.map((p) => {
        if (p.kind === "link") return `l:${p.url ?? ""}:${p.pinnedRef ?? ""}`;
        if (p.storedRelPath) {
          const full = join(latestFilesDir, p.storedRelPath);
          if (existsSync(full)) {
            return `f:${p.name}:${readFileSync(full).toString("base64")}`;
          }
        }
        return `t:${p.name}:`;
      });
      if (
        !stagedChange &&
        walkthroughInputs.length === 0 &&
        !latest.change &&
        !(latest.walkthrough?.length) &&
        latest.summary === summary &&
        latest.author === input.author &&
        incomingSignature.length === latestSignature.length &&
        incomingSignature.every((s, idx) => s === latestSignature[idx])
      ) {
        return { artifact: existing, revision: latest, deduplicated: true };
      }

      const nextNum = latest.number + 1;
      const revRef = `${existing.ref}@${nextNum}`;
      const parts = this.materializeParts(existing.ref, nextNum, stagedFiles, textInputs, linkInputs, uniqueName);
      const change = stagedChange
        ? this.materializeChangeSnapshot(existing.ref, nextNum, stagedChange)
        : undefined;
      const walkthrough =
        walkthroughInputs.length > 0
          ? this.materializeWalkthrough(
              existing.ref,
              nextNum,
              walkthroughInputs,
              parts,
              change,
              input.repoPath ?? baseCwd,
            )
          : undefined;
      const revision: ArtifactRevision = {
        ...(input.authorSessionId ? { authorSessionId: input.authorSessionId } : {}),
        number: nextNum,
        ref: revRef,
        createdAt: now,
        author: input.author,
        summary,
        parts,
        ...(change ? { change } : {}),
        ...(walkthrough ? { walkthrough } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      };
      if (input.title?.trim()) {
        existing.title = input.title.trim();
      }
      existing.revisions.push(revision);
      existing.updatedAt = now;
      this.saveRecord(existing);
      return { artifact: existing, revision, deduplicated: false };
    }

    // Case 2: Publishing a brand new artifact (`A17@1`)
    const title = input.title?.trim();
    if (!title) {
      throw new Error("Artifact --title is required when publishing a new artifact.");
    }
    if (input.idempotencyKey) {
      for (const rec of this.records.values()) {
        const rev1 = rec.revisions[0];
        if (rev1?.idempotencyKey === input.idempotencyKey) {
          return { artifact: rec, revision: rev1, deduplicated: true };
        }
      }
    }

    const ref = `A${this.nextNumber++}`;
    const revRef = `${ref}@1`;
    const parts = this.materializeParts(ref, 1, stagedFiles, textInputs, linkInputs, uniqueName);
    const change = stagedChange
      ? this.materializeChangeSnapshot(ref, 1, stagedChange)
      : undefined;
    const walkthrough =
      walkthroughInputs.length > 0
        ? this.materializeWalkthrough(
            ref,
            1,
            walkthroughInputs,
            parts,
            change,
            input.repoPath ?? baseCwd,
          )
        : undefined;
    const revision: ArtifactRevision = {
      ...(input.authorSessionId ? { authorSessionId: input.authorSessionId } : {}),
      number: 1,
      ref: revRef,
      createdAt: now,
      author: input.author,
      summary,
      parts,
      ...(change ? { change } : {}),
      ...(walkthrough ? { walkthrough } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    };
    const explicitThreadId = input.threadId?.trim() || undefined;
    const record: ArtifactRecord = {
      ref,
      title,
      author: input.author,
      conversationId: input.conversationId,
      channel: input.channel,
      ...(explicitThreadId ? { threadId: explicitThreadId, publishedInThread: true } : {}),
      createdAt: now,
      updatedAt: now,
      revisions: [revision],
      annotations: [],
    };
    this.records.set(ref, record);
    this.saveRecord(record);
    return { artifact: record, revision, deduplicated: false };
  }

  private assertSafePartDest(filesDir: string, relPath: string, label: string): string {
    const trimmed = relPath.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\") || isAbsolute(trimmed)) {
      throw new Error(`Invalid artifact part name "${label}": must be a safe relative filename.`);
    }
    const segs = trimmed.split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`Invalid artifact part name "${label}": path traversal is not allowed.`);
    }
    const dest = resolve(filesDir, trimmed);
    const check = relative(filesDir, dest);
    if (!check || check.startsWith("..") || isAbsolute(check)) {
      throw new Error(`Invalid artifact part name "${label}": escapes revision directory.`);
    }
    return dest;
  }

  private materializeParts(
    ref: string,
    revNumber: number,
    stagedFiles: Array<{
      absPath: string;
      name: string;
      kind: ArtifactPartKind;
      assets: Array<{ rel: string; absPath: string }>;
    }>,
    textInputs: Array<{ name?: string; content: string }>,
    linkInputs: Array<{ url: string; name?: string; pinnedRef?: string }>,
    uniqueName: (preferred: string) => string,
  ): ArtifactPart[] {
    const filesDir = this.getRevisionFilesDir(ref, revNumber);
    mkdirSync(filesDir, { recursive: true });
    const parts: ArtifactPart[] = [];

    for (const t of textInputs) {
      const rawName = t.name?.trim() || "note.md";
      // Validate BEFORE deduplicating or writing so `../../../../escaped.md` is always refused!
      this.assertSafePartDest(filesDir, rawName, rawName);
      const name = uniqueName(rawName);
      const dest = this.assertSafePartDest(filesDir, name, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, t.content, "utf8");
      parts.push({
        name,
        kind: detectPartKind(name) === "file" ? "markdown" : detectPartKind(name),
        storedRelPath: name,
        sizeBytes: Buffer.byteLength(t.content, "utf8"),
      });
    }

    let htmlSlotIdx = 0;
    for (const f of stagedFiles) {
      // Isolate each HTML part + its relative assets in its own subdirectory (`parts/html-N/`)
      // so `before/demo.html` + `./chart.js` and `after/demo.html` + `./chart.js` NEVER collide (review 449)!
      const baseRel =
        f.kind === "html" ? `parts/html-${htmlSlotIdx++}/${basename(f.absPath)}` : f.name;
      const dest = this.assertSafePartDest(filesDir, baseRel, f.name);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(f.absPath, dest);
      const baseDir = dirname(dest);
      const baseDirRel = dirname(baseRel);

      const bundledAssets: string[] = [];
      for (const asset of f.assets) {
        const assetRelNormalized = normalize(asset.rel).replace(/^\.\//, "");
        const assetDest = resolve(baseDir, assetRelNormalized);
        const checkWithinBase = relative(baseDir, assetDest);
        const checkWithinFiles = relative(filesDir, assetDest);
        if (
          checkWithinBase.startsWith("..") ||
          isAbsolute(checkWithinBase) ||
          checkWithinFiles.startsWith("..") ||
          isAbsolute(checkWithinFiles)
        ) {
          continue;
        }
        mkdirSync(dirname(assetDest), { recursive: true });
        copyFileSync(asset.absPath, assetDest);
        bundledAssets.push(
          baseDirRel === "." ? assetRelNormalized : `${baseDirRel}/${assetRelNormalized}`,
        );
      }
      parts.push({
        name: f.name,
        kind: f.kind,
        storedRelPath: baseRel,
        ...(bundledAssets.length > 0 ? { bundledAssets } : {}),
        sizeBytes: statSync(dest).size,
      });
    }

    for (const l of linkInputs) {
      const name = uniqueName(l.name?.trim() || inferLinkName(l.url));
      parts.push({
        name,
        kind: "link",
        url: l.url,
        ...(l.pinnedRef ? { pinnedRef: l.pinnedRef } : {}),
      });
    }

    return parts;
  }

  readPartText(ref: string, revNumber: number, part: ArtifactPart): string | undefined {
    if (!part.storedRelPath) return undefined;
    const full = join(this.getRevisionFilesDir(ref, revNumber), part.storedRelPath);
    if (!existsSync(full)) return undefined;
    if (part.kind === "file") return undefined;
    return readFileSync(full, "utf8");
  }

  resolveStoredFilePath(ref: string, revNumber: number, relPath: string): string | null {
    const base = this.getRevisionFilesDir(ref, revNumber);
    const full = resolve(base, relPath);
    const check = relative(base, full);
    if (check.startsWith("..") || isAbsolute(check)) return null;
    return existsSync(full) ? full : null;
  }

  read(refInput: string): ReadArtifactResult {
    const parsed = parseArtifactRef(refInput);
    if (!parsed) {
      throw new Error(`Invalid artifact reference "${refInput}". Expected e.g. A17 or A17@1.`);
    }
    const artifact = this.get(parsed.ref);
    if (!artifact) {
      throw new Error(`Artifact "${parsed.ref}" not found.`);
    }
    const latest = artifact.revisions[artifact.revisions.length - 1]!;
    const revision =
      parsed.revision !== undefined
        ? artifact.revisions.find((r) => r.number === parsed.revision)
        : latest;
    if (!revision) {
      throw new Error(
        `Revision ${parsed.ref}@${parsed.revision} not found (latest is ${latest.ref}).`,
      );
    }

    const partContents: Record<string, string> = {};
    for (const p of revision.parts) {
      const txt = this.readPartText(artifact.ref, revision.number, p);
      if (txt !== undefined) {
        partContents[p.name] = txt;
      }
    }

    let changeFileContents: Record<string, { baseText?: string; headText?: string }> | undefined;
    if (revision.change && revision.change.files.length > 0) {
      changeFileContents = {};
      for (const f of revision.change.files) {
        changeFileContents[f.path] = this.readChangeFileTexts(artifact.ref, revision.number, f);
      }
    }

    const annotations = artifact.annotations.filter((a) => a.revisionNumber === revision.number);
    const earlierAnnotations =
      revision.number === latest.number
        ? artifact.annotations.filter((a) => a.revisionNumber < revision.number)
        : [];

    return {
      artifact,
      revision,
      openedRef: revision.ref,
      partContents,
      ...(changeFileContents ? { changeFileContents } : {}),
      annotations,
      earlierAnnotations,
    };
  }

  annotate(input: AnnotateArtifactInput): AnnotateArtifactResult | AmbiguousQuoteResult {
    const parsed = parseArtifactRef(input.revisionRef);
    if (!parsed || parsed.revision === undefined) {
      throw new Error(
        `annotate requires an exact revision reference (e.g. A17@1), got "${input.revisionRef}".`,
      );
    }
    const text = input.text.trim();
    if (!text) {
      throw new Error("Annotation comment text cannot be empty.");
    }
    const artifact = this.get(parsed.ref);
    if (!artifact) {
      throw new Error(`Artifact "${parsed.ref}" not found.`);
    }
    const revision = artifact.revisions.find((r) => r.number === parsed.revision);
    if (!revision) {
      throw new Error(`Revision ${input.revisionRef} not found.`);
    }

    if (input.idempotencyKey) {
      const dup = artifact.annotations.find((a) => a.idempotencyKey === input.idempotencyKey);
      if (dup) {
        return { ok: true, artifact, annotation: dup, deduplicated: true };
      }
    }

    const anchor: ArtifactAnnotationAnchor = {};
    if (input.side) anchor.side = input.side;
    if (input.stopId) anchor.stopId = input.stopId;
    if (input.startLine !== undefined) anchor.startLine = input.startLine;
    if (input.endLine !== undefined) anchor.endLine = input.endLine;
    const elementPath = input.elementPath?.trim();
    if (elementPath) {
      if (elementPath.length > MAX_ELEMENT_PATH_LENGTH) {
        throw new Error(`Element path is longer than ${MAX_ELEMENT_PATH_LENGTH} characters.`);
      }
      anchor.elementPath = elementPath;
    }

    let partName = input.part?.trim();
    let matchedChangeFile: ArtifactChangedFile | undefined;
    if (partName) {
      const matchedPart = revision.parts.find((p) => p.name === partName);
      matchedChangeFile = revision.change?.files.find((f) => f.path === partName);
      if (!matchedPart && !matchedChangeFile) {
        const available = [
          ...revision.parts.map((p) => p.name),
          ...(revision.change?.files.map((f) => f.path) ?? []),
        ];
        throw new Error(
          `Part "${partName}" not found in ${revision.ref}. Available: ${available.join(", ") || "none"}.`,
        );
      }
      anchor.part = matchedPart ? matchedPart.name : matchedChangeFile!.path;
    } else if (input.quote) {
      // Infer the sole text/markdown part (or sole changed file) if only one exists
      const textParts = revision.parts.filter((p) => p.kind === "markdown" || p.kind === "text");
      if (textParts.length === 1) {
        partName = textParts[0]!.name;
        anchor.part = partName;
      } else if (textParts.length === 0 && revision.change?.files.length === 1) {
        matchedChangeFile = revision.change.files[0]!;
        partName = matchedChangeFile.path;
        anchor.part = partName;
      } else {
        const available = [
          ...revision.parts.map((p) => p.name),
          ...(revision.change?.files.map((f) => f.path) ?? []),
        ];
        throw new Error(
          `--quote requires --part when ${revision.ref} has multiple parts (${available.join(", ")}).`,
        );
      }
    }

    if (input.quote && partName) {
      const partObj = revision.parts.find((p) => p.name === partName);
      let content = partObj ? (this.readPartText(artifact.ref, revision.number, partObj) ?? "") : "";
      let candidates: QuoteMatchCandidate[] = [];
      if (!partObj && matchedChangeFile) {
        const snap = this.readChangeFileTexts(artifact.ref, revision.number, matchedChangeFile);
        if (input.side === "old") {
          content = snap.baseText ?? "";
          candidates = findQuoteOccurrences(content, input.quote);
          anchor.side = "old";
        } else if (input.side === "new") {
          content = snap.headText ?? "";
          candidates = findQuoteOccurrences(content, input.quote);
          anchor.side = "new";
        } else {
          // Search head first; fall back to base (removed lines) and stamp side="old" (review 606)
          content = snap.headText ?? "";
          candidates = findQuoteOccurrences(content, input.quote);
          if (candidates.length === 0 && snap.baseText !== undefined) {
            content = snap.baseText;
            candidates = findQuoteOccurrences(content, input.quote);
            if (candidates.length > 0) anchor.side = "old";
          }
        }
      } else {
        candidates = findQuoteOccurrences(content, input.quote);
      }
      // A quote picked from a rendered HTML part may not match its source verbatim (text split across
      // tags, entities, collapsed whitespace). When the element path pins the spot, keep the quote as-is.
      const anchoredByElement = Boolean(anchor.elementPath) && partObj?.kind === "html";
      const occurrenceOutOfRange =
        input.occurrence !== undefined && !candidates[input.occurrence - 1];
      const keepElementQuote =
        anchoredByElement &&
        (candidates.length === 0 ||
          (candidates.length > 1 && input.occurrence === undefined) ||
          occurrenceOutOfRange);
      if (keepElementQuote) {
        anchor.quote = input.quote;
      } else if (candidates.length === 0) {
        throw new Error(`Quoted text not found in ${revision.ref} (${partName}).`);
      } else if (candidates.length > 1 && input.occurrence === undefined) {
        return {
          ok: false,
          ambiguous: true,
          part: partName,
          quote: input.quote,
          candidates,
        };
      } else {
        const idx = (input.occurrence ?? 1) - 1;
        const chosen = candidates[idx];
        if (!chosen) {
          throw new Error(
            `Occurrence ${input.occurrence} out of range for quote in ${revision.ref} (${partName}); found ${candidates.length} match(es).`,
          );
        }
        anchor.quote = input.quote;
        anchor.occurrence = chosen.occurrence;
        anchor.contextBefore = input.contextBefore ?? chosen.contextBefore;
        anchor.contextAfter = input.contextAfter ?? chosen.contextAfter;
        anchor.startLine = input.startLine ?? chosen.line;
        anchor.endLine = input.endLine ?? chosen.line + input.quote.split("\n").length - 1;
      }
    }

    const annotation: ArtifactAnnotation = {
      id: `ann_${randomUUID().slice(0, 8)}`,
      artifactRef: artifact.ref,
      revisionRef: revision.ref,
      revisionNumber: revision.number,
      author: input.author,
      createdAt: new Date().toISOString(),
      anchor,
      text,
      ...(input.threadMessageId ? { threadMessageId: input.threadMessageId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    };
    artifact.annotations.push(annotation);
    artifact.updatedAt = annotation.createdAt;
    this.saveRecord(artifact);
    return { ok: true, artifact, annotation, deduplicated: false };
  }

  attachAnnotationThreadMessageId(ref: string, annotationId: string, threadMessageId: string): void {
    const rec = this.get(ref);
    if (!rec) return;
    const ann = rec.annotations.find((a) => a.id === annotationId);
    if (!ann) return;
    ann.threadMessageId = threadMessageId;
    this.saveRecord(rec);
  }

  markAnnotationsAuthorNotified(ref: string, annotationIds: readonly string[]): void {
    if (annotationIds.length === 0) return;
    const rec = this.get(ref);
    if (!rec) return;
    const idSet = new Set(annotationIds);
    let changed = false;
    for (const ann of rec.annotations) {
      if (idSet.has(ann.id) && !ann.authorNotified) {
        ann.authorNotified = true;
        changed = true;
      }
    }
    if (changed) {
      this.saveRecord(rec);
    }
  }

  markRevisionCardPosted(
    ref: string,
    revisionNumber: number,
    originHost?: string,
    cardMessageId?: string,
  ): void {
    const rec = this.get(ref);
    if (!rec) return;
    const rev = rec.revisions.find((r) => r.number === revisionNumber);
    if (rev) {
      rev.cardPosted = true;
      if (cardMessageId) rev.cardMessageId = cardMessageId;
    }
    if (cardMessageId) rec.cardMessageId = cardMessageId;
    if (originHost && !rec.originHost) rec.originHost = originHost;
    this.saveRecord(rec);
  }

  markRevisionReviewed(ref: string, revisionNumber: number): void {
    const rec = this.get(ref);
    if (!rec) return;
    if (!rec.revisions.some((r) => r.number === revisionNumber)) return;
    rec.lastReviewedRevision = Math.max(rec.lastReviewedRevision ?? 0, revisionNumber);
    this.saveRecord(rec);
  }

  private getRevisionDir(ref: string, revNumber: number): string {
    return join(this.rootDir, ref.toUpperCase(), `v${revNumber}`);
  }

  private runReadOnlyGit(cwd: string, args: string[]): string {
    return execFileSync("git", ["--no-optional-locks", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  private tryReadOnlyGit(cwd: string, args: string[]): string | null {
    try {
      return this.runReadOnlyGit(cwd, args);
    } catch {
      return null;
    }
  }

  private prepareGitDiffSnapshot(
    diffRange: string,
    repoDir: string,
  ): {
    baseRef: string;
    headRef: string;
    baseSha: string;
    headSha: string;
    repoName: string;
    repoPath: string;
    patch: string;
    files: Array<{
      path: string;
      oldPath?: string;
      status: "added" | "modified" | "deleted" | "renamed";
      additions: number;
      deletions: number;
      baseText?: string;
      headText?: string;
    }>;
  } {
    const dotsIdx = diffRange.indexOf("..");
    if (dotsIdx <= 0 || dotsIdx >= diffRange.length - 2) {
      throw new Error(
        `Invalid --diff range "${diffRange}". Use "<base>..<head>", e.g. --diff main..HEAD.`,
      );
    }
    const baseRef = diffRange.slice(0, dotsIdx).trim();
    const headRef = diffRange.slice(dotsIdx + 2).replace(/^\./, "").trim();
    if (!baseRef || !headRef || baseRef.startsWith("-") || headRef.startsWith("-")) {
      throw new Error(`Invalid --diff range "${diffRange}".`);
    }

    const topLevel = this.runReadOnlyGit(repoDir, ["rev-parse", "--show-toplevel"]).trim();
    const baseSha = this.runReadOnlyGit(topLevel, ["rev-parse", "--verify", `${baseRef}^{commit}`]).trim();
    const headSha = this.runReadOnlyGit(topLevel, ["rev-parse", "--verify", `${headRef}^{commit}`]).trim();
    const nameStatus = this.runReadOnlyGit(topLevel, ["diff", "--name-status", "-M", baseSha, headSha]);
    const numstat = this.runReadOnlyGit(topLevel, ["diff", "--numstat", "-M", baseSha, headSha]);
    const patch = this.runReadOnlyGit(topLevel, ["diff", "--no-ext-diff", "-M", "-U3", baseSha, headSha]);

    const resolveNumstatPath = (raw: string): string => {
      const brace = raw.match(/^(.*)\{[^}]* => ([^}]*)\}(.*)$/);
      if (brace) {
        return `${brace[1]}${brace[2]}${brace[3]}`.replace(/\/+/g, "/").replace(/^\//, "");
      }
      const arrow = raw.indexOf(" => ");
      return arrow >= 0 ? raw.slice(arrow + 4).trim() : raw.trim();
    };
    const statsMap = new Map<string, { additions: number; deletions: number }>();
    for (const line of numstat.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split("\t");
      const adds = cols[0] === "-" ? 0 : Number.parseInt(cols[0] ?? "0", 10) || 0;
      const dels = cols[1] === "-" ? 0 : Number.parseInt(cols[1] ?? "0", 10) || 0;
      const filePath = resolveNumstatPath(cols[cols.length - 1] ?? "");
      if (filePath) statsMap.set(filePath, { additions: adds, deletions: dels });
    }

    const files: Array<{
      path: string;
      oldPath?: string;
      status: "added" | "modified" | "deleted" | "renamed";
      additions: number;
      deletions: number;
      baseText?: string;
      headText?: string;
    }> = [];

    for (const line of nameStatus.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split("\t");
      const code = cols[0] ?? "";
      let status: "added" | "modified" | "deleted" | "renamed" = "modified";
      let path = cols[1] ?? "";
      let oldPath: string | undefined;
      if (code.startsWith("A")) {
        status = "added";
      } else if (code.startsWith("D")) {
        status = "deleted";
      } else if (code.startsWith("R")) {
        status = "renamed";
        oldPath = cols[1];
        path = cols[2] ?? cols[1] ?? "";
      }
      if (!path) continue;
      const counts = statsMap.get(path) ?? { additions: 0, deletions: 0 };
      const baseText =
        status === "added"
          ? undefined
          : (this.tryReadOnlyGit(topLevel, ["show", `${baseSha}:${oldPath ?? path}`]) ?? undefined);
      const headText =
        status === "deleted"
          ? undefined
          : (this.tryReadOnlyGit(topLevel, ["show", `${headSha}:${path}`]) ?? undefined);
      files.push({
        path,
        ...(oldPath ? { oldPath } : {}),
        status,
        additions: counts.additions,
        deletions: counts.deletions,
        ...(baseText !== undefined ? { baseText } : {}),
        ...(headText !== undefined ? { headText } : {}),
      });
    }

    return {
      baseRef,
      headRef,
      baseSha,
      headSha,
      repoName: basename(topLevel),
      repoPath: topLevel,
      patch,
      files,
    };
  }

  private materializeChangeSnapshot(
    ref: string,
    revNumber: number,
    staged: ReturnType<ArtifactStore["prepareGitDiffSnapshot"]>,
  ): ArtifactChangeSnapshot {
    const changeDir = join(this.getRevisionDir(ref, revNumber), "change");
    const baseDir = join(changeDir, "base");
    const headDir = join(changeDir, "head");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(headDir, { recursive: true });
    writeFileSync(join(changeDir, "diff.patch"), staged.patch, "utf8");

    const materializedFiles: ArtifactChangedFile[] = [];
    for (const f of staged.files) {
      let baseRelPath: string | undefined;
      let headRelPath: string | undefined;
      if (f.baseText !== undefined) {
        const safeDest = this.assertSafePartDest(baseDir, f.path, f.path);
        mkdirSync(dirname(safeDest), { recursive: true });
        writeFileSync(safeDest, f.baseText, "utf8");
        baseRelPath = `base/${f.path}`;
      }
      if (f.headText !== undefined) {
        const safeDest = this.assertSafePartDest(headDir, f.path, f.path);
        mkdirSync(dirname(safeDest), { recursive: true });
        writeFileSync(safeDest, f.headText, "utf8");
        headRelPath = `head/${f.path}`;
      }
      materializedFiles.push({
        path: f.path,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        ...(baseRelPath ? { baseRelPath } : {}),
        ...(headRelPath ? { headRelPath } : {}),
      });
    }

    return {
      baseRef: staged.baseRef,
      headRef: staged.headRef,
      baseSha: staged.baseSha,
      headSha: staged.headSha,
      repoName: staged.repoName,
      repoPath: staged.repoPath,
      files: materializedFiles,
      patchRelPath: "diff.patch",
    };
  }

  private materializeWalkthrough(
    ref: string,
    revNumber: number,
    inputs: WalkthroughStopInput[],
    parts: ArtifactPart[],
    change?: ArtifactChangeSnapshot,
    sourceDir?: string,
  ): ArtifactWalkthroughStop[] {
    const filesDir = this.getRevisionFilesDir(ref, revNumber);
    const stops: ArtifactWalkthroughStop[] = inputs.map((item, idx) => {
      const stepNumber = idx + 1;
      const rawTarget = (item.target ?? "overview").trim();
      let targetKind: ArtifactWalkthroughStop["targetKind"] = "overview";
      let targetPath: string | undefined;
      let startLine = item.startLine;
      let endLine = item.endLine;

      const parsePathLines = (spec: string): { path: string; start?: number; end?: number } => {
        const m = spec.match(/^(.+?):(\d+)(?:-(\d+))?$/);
        if (!m) return { path: spec };
        return {
          path: m[1]!,
          start: Number.parseInt(m[2]!, 10),
          end: m[3] ? Number.parseInt(m[3], 10) : Number.parseInt(m[2]!, 10),
        };
      };

      if (!rawTarget || rawTarget === "overview") {
        targetKind = "overview";
      } else if (rawTarget.startsWith("diff:")) {
        targetKind = "diff";
        const parsed = parsePathLines(rawTarget.slice("diff:".length));
        targetPath = parsed.path;
        startLine = startLine ?? parsed.start;
        endLine = endLine ?? parsed.end;
      } else if (rawTarget.startsWith("part:")) {
        targetKind = "part";
        const parsed = parsePathLines(rawTarget.slice("part:".length));
        targetPath = parsed.path;
        startLine = startLine ?? parsed.start;
        endLine = endLine ?? parsed.end;
      } else if (rawTarget.startsWith("preview:")) {
        targetKind = "preview";
        targetPath = rawTarget.slice("preview:".length).trim() || undefined;
      } else if (rawTarget.startsWith("link:")) {
        targetKind = "link";
        targetPath = rawTarget.slice("link:".length).trim() || undefined;
      } else if (rawTarget.startsWith("file:")) {
        const parsed = parsePathLines(rawTarget.slice("file:".length));
        targetPath = parsed.path;
        startLine = startLine ?? parsed.start;
        endLine = endLine ?? parsed.end;
        targetKind = change?.files.some((f) => f.path === parsed.path) ? "diff" : "file";
      } else {
        const parsed = parsePathLines(rawTarget);
        targetPath = parsed.path;
        startLine = startLine ?? parsed.start;
        endLine = endLine ?? parsed.end;
        if (parts.some((p) => p.name === parsed.path && p.kind === "html")) {
          targetKind = "preview";
        } else if (parts.some((p) => p.name === parsed.path)) {
          targetKind = "part";
        } else if (change?.files.some((f) => f.path === parsed.path)) {
          targetKind = "diff";
        } else {
          targetKind = "file";
        }
      }

      // Snapshot walkthrough-only `file` stop bytes at publish time so replay works after checkout removal (review 606)
      if (
        targetKind === "file" &&
        targetPath &&
        !parts.some((p) => p.name === targetPath) &&
        !change?.files.some((f) => f.path === targetPath) &&
        sourceDir
      ) {
        const cleanRel = targetPath.replace(/^\/+/, "");
        const candidate = resolve(sourceDir, cleanRel);
        const relCheck = relative(resolve(sourceDir), candidate);
        if (
          relCheck &&
          !relCheck.startsWith("..") &&
          !isAbsolute(relCheck) &&
          existsSync(candidate) &&
          statSync(candidate).isFile()
        ) {
          mkdirSync(filesDir, { recursive: true });
          const dest = this.assertSafePartDest(filesDir, cleanRel, cleanRel);
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(candidate, dest);
          parts.push({
            name: targetPath,
            kind: detectPartKind(candidate) === "markdown" ? "markdown" : "text",
            storedRelPath: cleanRel,
            sizeBytes: statSync(candidate).size,
          });
        }
      }

      return {
        id: `stop-${stepNumber}`,
        stepNumber,
        title: item.title.trim() || `Stop ${stepNumber}`,
        body: item.body ?? "",
        targetKind,
        ...(targetPath ? { targetPath } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(item.side ? { side: item.side } : {}),
      };
    });

    const revDir = this.getRevisionDir(ref, revNumber);
    mkdirSync(revDir, { recursive: true });
    writeFileSync(
      join(revDir, "review.json"),
      `${JSON.stringify({ ref: `${ref}@${revNumber}`, stops }, null, 2)}\n`,
      "utf8",
    );
    return stops;
  }

  readChangeFileTexts(
    ref: string,
    revNumber: number,
    file: ArtifactChangedFile,
  ): { baseText?: string; headText?: string } {
    const changeDir = join(this.getRevisionDir(ref, revNumber), "change");
    let baseText: string | undefined;
    let headText: string | undefined;
    if (file.baseRelPath) {
      const p = join(changeDir, file.baseRelPath);
      if (existsSync(p)) baseText = readFileSync(p, "utf8");
    }
    if (file.headRelPath) {
      const p = join(changeDir, file.headRelPath);
      if (existsSync(p)) headText = readFileSync(p, "utf8");
    }
    return { baseText, headText };
  }

  compareRevisions(
    ref: string,
    fromRevNum: number,
    toRevNum: number,
  ): {
    fromRevision: number;
    toRevision: number;
    files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      additions: number;
      deletions: number;
      baseText?: string;
      headText?: string;
    }>;
    earlierAnnotations: ArtifactAnnotation[];
  } {
    const artifact = this.get(ref);
    if (!artifact) throw new Error(`Artifact "${ref}" not found.`);
    const fromRev = artifact.revisions.find((r) => r.number === fromRevNum);
    const toRev = artifact.revisions.find((r) => r.number === toRevNum);
    if (!fromRev || !toRev) {
      throw new Error(`Revision @${fromRevNum} or @${toRevNum} not found for ${ref}.`);
    }

    const fromMap = new Map<string, string>();
    const toMap = new Map<string, string>();
    for (const p of fromRev.parts) {
      const txt = this.readPartText(artifact.ref, fromRev.number, p);
      if (txt !== undefined) fromMap.set(p.name, txt);
    }
    for (const f of fromRev.change?.files ?? []) {
      const txt = this.readChangeFileTexts(artifact.ref, fromRev.number, f).headText;
      if (txt !== undefined && !fromMap.has(f.path)) fromMap.set(f.path, txt);
    }
    for (const p of toRev.parts) {
      const txt = this.readPartText(artifact.ref, toRev.number, p);
      if (txt !== undefined) toMap.set(p.name, txt);
    }
    for (const f of toRev.change?.files ?? []) {
      const txt = this.readChangeFileTexts(artifact.ref, toRev.number, f).headText;
      if (txt !== undefined && !toMap.has(f.path)) toMap.set(f.path, txt);
    }

    const allKeys = new Set([...fromMap.keys(), ...toMap.keys()]);
    const files: Array<{
      path: string;
      status: "added" | "modified" | "deleted";
      additions: number;
      deletions: number;
      baseText?: string;
      headText?: string;
    }> = [];

    for (const path of allKeys) {
      const a = fromMap.get(path);
      const b = toMap.get(path);
      if (a === b) continue;
      if (a === undefined && b !== undefined) {
        files.push({
          path,
          status: "added",
          additions: b.split("\n").length,
          deletions: 0,
          headText: b,
        });
      } else if (a !== undefined && b === undefined) {
        files.push({
          path,
          status: "deleted",
          additions: 0,
          deletions: a.split("\n").length,
          baseText: a,
        });
      } else if (a !== undefined && b !== undefined) {
        files.push({
          path,
          status: "modified",
          additions: b.split("\n").length,
          deletions: a.split("\n").length,
          baseText: a,
          headText: b,
        });
      }
    }

    const earlierAnnotations = artifact.annotations.filter(
      (ann) => ann.revisionNumber === fromRevNum,
    );
    return { fromRevision: fromRevNum, toRevision: toRevNum, files, earlierAnnotations };
  }
}
