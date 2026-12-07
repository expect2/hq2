import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { ArtifactStore, ReadArtifactResult } from "./artifacts.js";
import { locateAnnotationInText, type ArtifactAnnotation } from "../shared/artifacts.js";

export interface ReviewBatchNoteInput {
  idempotencyKey?: string;
  part?: string;
  side?: "old" | "new";
  quote?: string;
  occurrence?: number;
  contextBefore?: string;
  contextAfter?: string;
  startLine?: number;
  endLine?: number;
  stopId?: string;
  text: string;
}

export interface ArtifactServerCallbacks {
  onAnnotate: (params: {
    revisionRef: string;
    author: string;
    text: string;
    part?: string;
    quote?: string;
    occurrence?: number;
    contextBefore?: string;
    contextAfter?: string;
    startLine?: number;
    endLine?: number;
    stopId?: string;
  }) => Promise<{ ok: true; annotation: ArtifactAnnotation } | { ok: false; error: string }>;
  /** Batched Send from ide2 review views: posts each note once to thread, wakes author ONCE, and optionally settles matching revision review request. */
  onSendReviewBatch?: (params: {
    artifactRef: string;
    revisionNumber: number;
    author: string;
    notes: ReviewBatchNoteInput[];
    finishReview?: boolean;
  }) => Promise<{
    ok: boolean;
    annotations: ArtifactAnnotation[];
    reviewSettled?: boolean;
    settledRevision?: number;
    error?: string;
  }>;
  /** Optional host-aware revision comparison (preserves remote host prefix instead of reading Desk local store). */
  compareArtifactRevisions?: (
    artifactRef: string,
    fromRevision: number,
    toRevision: number,
  ) => Promise<ReturnType<ArtifactStore["compareRevisions"]>>;
  /** Optional live fleet agent list for ide2 worktree badges (Step 4). */
  getFleetAgents?: () => Array<{
    id: string;
    name: string;
    host: string;
    cwd: string;
    status: string;
    teamName?: string;
  }>;
  /** Optional open review request metadata + destination label for ide2 review header/Send button. */
  getReviewMeta?: (
    artifactRef: string,
    revisionNumber: number,
  ) => Promise<{
    destinationLabel?: string;
    openReviewRequest?: { decisionId: string; revisionNumber: number; requestedBy: string };
  }>;
  getThreadReplies?: (
    artifactRef: string,
    threadId?: string,
  ) => Promise<Array<{ id: string; author: string; text: string; createdAt: string }>>;
  /** Optional federated artifact reader so remote artifacts open on the operator's local 127.0.0.1 server (review 484 #3). */
  readArtifact?: (ref: string) => Promise<ReadArtifactResult>;
  /** Optional federated raw file reader for remote HTML/asset parts. */
  readRemoteRawFile?: (
    host: string,
    ref: string,
    revNum: number,
    relPath: string,
  ) => Promise<{ contentBase64: string; mime: string } | null>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        rejectBody(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolveBody(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * Local loopback HTTP server (`127.0.0.1`, ephemeral port) serving the read-only
 * pure-black obsidian Artifact Viewer inspired by `expect2/ide2`.
 * - Renders Markdown (headings, tables, code, Mermaid blocks, revision diffs).
 * - Renders HTML parts in a sandboxed iframe serving co-located immutable assets.
 * - Accepts text-selection annotations (with surrounding context) and whole-part HTML
 *   comments, posting them straight back to `hq2d` and the conversation thread.
 */
export class ArtifactBrowserServer {
  private server: Server | null = null;
  private port = 0;
  /** Per-server secret token injected ONLY into the same-origin viewer page (never into sandboxed iframes). */
  readonly csrfToken = randomBytes(24).toString("hex");
  /** Ephemeral read-only proposed-edit snapshots for waiting permission context (Step 4). */
  private readonly proposedEdits = new Map<
    string,
    {
      id: string;
      title: string;
      author: string;
      summary: string;
      filePath: string;
      oldText?: string;
      newText: string;
      createdAt: string;
    }
  >();

  constructor(
    private readonly store: ArtifactStore,
    private readonly callbacks: ArtifactServerCallbacks,
  ) {}

  registerProposedEdit(params: {
    id: string;
    title: string;
    author: string;
    summary: string;
    filePath: string;
    oldText?: string;
    newText: string;
  }): string {
    const cleanId = `P${params.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || randomBytes(4).toString("hex")}`;
    this.proposedEdits.set(cleanId, {
      ...params,
      id: cleanId,
      createdAt: new Date().toISOString(),
    });
    // Bound in-memory cache to 50 most recent proposed-edit previews
    if (this.proposedEdits.size > 50) {
      const oldest = this.proposedEdits.keys().next().value;
      if (oldest) this.proposedEdits.delete(oldest);
    }
    return cleanId;
  }

  async ensureStarted(): Promise<{ port: number; baseUrl: string }> {
    if (this.server && this.port > 0) {
      return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to bind local artifact viewer server");
    }
    this.server = server;
    this.port = addr.port;
    return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
  }

  getArtifactUrl(ref: string, revNumber?: number): string | null {
    if (!this.port) return null;
    const trimmed = ref.trim();
    const qualified = trimmed.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
    const clean = qualified ? `${qualified[1]}:${qualified[2]!.toUpperCase()}` : trimmed.toUpperCase();
    return revNumber !== undefined
      ? `http://127.0.0.1:${this.port}/a/${encodeURIComponent(clean)}/${revNumber}`
      : `http://127.0.0.1:${this.port}/a/${encodeURIComponent(clean)}`;
  }

  getBaseUrl(): string | null {
    return this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  private hasValidReviewToken(req: IncomingMessage): boolean {
    const provided = req.headers["x-hq2-csrf"] ?? req.headers["x-hq2-token"];
    if (typeof provided !== "string" || !provided) return false;
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(this.csrfToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    // Force-close keep-alive browser connections so daemon shutdown never stalls waiting on open tabs.
    try {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise<void>((resolveClose) => {
      const timer = setTimeout(resolveClose, 2_000);
      timer.unref?.();
      srv.close(() => {
        clearTimeout(timer);
        resolveClose();
      });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Reject foreign Host headers on EVERY route (DNS rebinding defense; review 476 #4)
    const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
    const allowedHosts = new Set([
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `[::1]:${this.port}`,
    ]);
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: invalid Host header");
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port || 80}`);
    const pathname = decodeURIComponent(url.pathname);

    // 1. Serve immutable stored file/asset for sandboxed HTML iframe or download (supports local + host:A1 remote proxy)
    const rawMatch = pathname.match(/^\/raw\/((?:[a-zA-Z0-9._-]+:)?A\d+)\/(\d+)\/(.+)$/i);
    if (req.method === "GET" && rawMatch) {
      const rawRef = rawMatch[1]!;
      const revNum = Number.parseInt(rawMatch[2]!, 10);
      const relPath = rawMatch[3]!;
      const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
      if (qualified && this.callbacks.readRemoteRawFile) {
        const remoteFile = await this.callbacks.readRemoteRawFile(
          qualified[1]!,
          qualified[2]!.toUpperCase(),
          revNum,
          relPath,
        );
        if (!remoteFile) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Asset not found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": remoteFile.mime,
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'",
        });
        res.end(Buffer.from(remoteFile.contentBase64, "base64"));
        return;
      }
      const ref = (qualified ? qualified[2]! : rawRef).toUpperCase();
      const fullPath = this.store.resolveStoredFilePath(ref, revNum, relPath);
      if (!fullPath) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Asset not found");
        return;
      }
      const mime = MIME_BY_EXT[extname(fullPath).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        // Block sandboxed artifact HTML/JS from calling /api/* or exfiltrating over network (review 453 C)
        "Content-Security-Policy":
          "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'",
      });
      res.end(readFileSync(fullPath));
      return;
    }

    // 2. JSON API: read artifact revision + anchored annotations + thread replies
    const apiReadMatch = pathname.match(/^\/api\/artifact\/((?:[a-zA-Z0-9._-]+:)?A\d+)(?:\/(\d+))?$/i);
    if (req.method === "GET" && apiReadMatch) {
      const rawRef = apiReadMatch[1]!;
      const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
      const ref = qualified ? `${qualified[1]}:${qualified[2]!.toUpperCase()}` : rawRef.toUpperCase();
      const revParam = apiReadMatch[2] ?? url.searchParams.get("rev");
      const target = revParam ? `${ref}@${revParam}` : ref;
      try {
        const data = this.callbacks.readArtifact
          ? await this.callbacks.readArtifact(target)
          : this.store.read(target);
        const prevRev =
          data.revision.number > 1
            ? data.artifact.revisions.find((r) => r.number === data.revision.number - 1)
            : undefined;
        const prevContents: Record<string, string> = {};
        if (prevRev && !qualified) {
          for (const p of prevRev.parts) {
            const txt = this.store.readPartText(data.artifact.ref, prevRev.number, p);
            if (txt !== undefined) prevContents[p.name] = txt;
          }
        }
        // Compute drift-resilient anchoring for earlier-revision annotations
        const earlierResolved = data.earlierAnnotations.map((ann) => {
          const partTxt = ann.anchor.part ? data.partContents[ann.anchor.part] : undefined;
          const loc =
            partTxt && ann.anchor.quote
              ? locateAnnotationInText(partTxt, ann.anchor)
              : { matched: false };
          return { annotation: ann, locatedInCurrent: loc };
        });
        const replies = this.callbacks.getThreadReplies
          ? await this.callbacks.getThreadReplies(data.artifact.ref, data.artifact.threadId)
          : [];
        sendJson(res, 200, {
          ...data,
          // Keep the viewer's qualified ref intact for raw asset & annotation URLs
          displayRef: ref,
          prevRevisionNumber: prevRev?.number ?? null,
          prevContents,
          earlierResolved,
          replies,
        });
      } catch (err) {
        sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 3. JSON API: create annotation from browser viewer (CSRF + same-origin protected; review 453 C)
    const apiAnnotateMatch = pathname.match(/^\/api\/artifact\/((?:[a-zA-Z0-9._-]+:)?A\d+)\/(\d+)\/annotate$/i);
    if (req.method === "POST" && apiAnnotateMatch) {
      const origin = req.headers.origin;
      const expectedOrigin = `http://127.0.0.1:${this.port}`;
      if (origin && origin !== expectedOrigin) {
        sendJson(res, 403, { error: "Cross-origin or sandboxed annotation requests are forbidden." });
        return;
      }
      const providedToken = req.headers["x-hq2-token"];
      if (providedToken !== this.csrfToken) {
        sendJson(res, 403, { error: "Missing or invalid viewer session token." });
        return;
      }
      const rawRef = apiAnnotateMatch[1]!;
      const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
      const ref = qualified ? `${qualified[1]}:${qualified[2]!.toUpperCase()}` : rawRef.toUpperCase();
      const revNum = Number.parseInt(apiAnnotateMatch[2]!, 10);
      const body = await readBodyJson(req);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) {
        sendJson(res, 400, { error: "Annotation text is required." });
        return;
      }
      // Server-stamped author — NEVER trust client-supplied body.author!
      const result = await this.callbacks.onAnnotate({
        revisionRef: `${ref}@${revNum}`,
        author: "you",
        text,
        part: typeof body.part === "string" ? body.part : undefined,
        quote: typeof body.quote === "string" ? body.quote : undefined,
        occurrence: typeof body.occurrence === "number" ? body.occurrence : undefined,
        contextBefore: typeof body.contextBefore === "string" ? body.contextBefore : undefined,
        contextAfter: typeof body.contextAfter === "string" ? body.contextAfter : undefined,
        startLine: typeof body.startLine === "number" ? body.startLine : undefined,
        endLine: typeof body.endLine === "number" ? body.endLine : undefined,
      });
      if (!result.ok) {
        sendJson(res, 400, { error: result.error });
        return;
      }
      sendJson(res, 201, { annotation: result.annotation });
      return;
    }

    // 3a. Live fleet agents endpoint for ide2 worktree badges (Step 4; CSRF-protected)
    if (req.method === "GET" && pathname === "/api/fleet/agents") {
      if (!this.hasValidReviewToken(req)) {
        sendJson(res, 403, { error: "Missing or invalid hq2 review token." });
        return;
      }
      const agents = this.callbacks.getFleetAgents ? this.callbacks.getFleetAgents() : [];
      sendJson(res, 200, { agents });
      return;
    }

    // 3b. Published review bridge API for ide2 serve (--review-hq2)
    if (pathname.startsWith("/api/review/")) {
      if (!this.hasValidReviewToken(req)) {
        sendJson(res, 403, { error: "Missing or invalid hq2 review token." });
        return;
      }

      // Read-only proposed-edit preview for a waiting permission (Step 4 — NEVER allows approval from browser!)
      const proposedGet = pathname.match(/^\/api\/review\/(P[a-zA-Z0-9_-]+)\/(latest|1)$/);
      if (req.method === "GET" && proposedGet) {
        const entry = this.proposedEdits.get(proposedGet[1]!);
        if (!entry) {
          sendJson(res, 404, { error: "Proposed edit preview not found or expired." });
          return;
        }
        sendJson(res, 200, {
          artifactRef: entry.id,
          revisionRef: `${entry.id}@1`,
          revisionNumber: 1,
          title: entry.title,
          author: entry.author,
          summary: entry.summary,
          destinationLabel: "Read-only proposed edit (answer permission in hq2)",
          revisions: [
            {
              number: 1,
              ref: `${entry.id}@1`,
              createdAt: entry.createdAt,
              author: entry.author,
              summary: entry.summary,
            },
          ],
          parts: [],
          change: {
            baseRef: "current file",
            headRef: "proposed edit",
            files: [
              {
                path: entry.filePath,
                status: entry.oldText === undefined ? "added" : "modified",
                additions: entry.newText.split("\n").length,
                deletions: entry.oldText ? entry.oldText.split("\n").length : 0,
                ...(entry.oldText !== undefined ? { baseText: entry.oldText } : {}),
                headText: entry.newText,
              },
            ],
          },
          annotations: [],
          earlierAnnotations: [],
        });
        return;
      }
      if (req.method === "POST" && /^\/api\/review\/P[a-zA-Z0-9_-]+\//.test(pathname)) {
        sendJson(res, 403, {
          error: "Proposed permission edits are strictly read-only; answer the permission in hq2.",
        });
        return;
      }

      const compareMatch = pathname.match(
        /^\/api\/review\/((?:[a-zA-Z0-9._-]+:)?A\d+)\/(\d+)\/compare\/(\d+)$/i,
      );
      if (req.method === "GET" && compareMatch) {
        const rawRef = compareMatch[1]!;
        const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
        const ref = qualified
          ? `${qualified[1]}:${qualified[2]!.toUpperCase()}`
          : rawRef.toUpperCase();
        const toRev = Number.parseInt(compareMatch[2]!, 10);
        const fromRev = Number.parseInt(compareMatch[3]!, 10);
        try {
          const compared = this.callbacks.compareArtifactRevisions
            ? await this.callbacks.compareArtifactRevisions(ref, fromRev, toRev)
            : qualified
              ? (() => {
                  throw new Error(`Remote host "${qualified[1]}" is unavailable for compare.`);
                })()
              : this.store.compareRevisions(ref, fromRev, toRev);
          sendJson(res, 200, compared);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = /offline|unavailable|not connected/i.test(msg) ? 503 : 404;
          sendJson(res, status, { error: msg });
        }
        return;
      }

      const sendMatch = pathname.match(
        /^\/api\/review\/((?:[a-zA-Z0-9._-]+:)?A\d+)\/(\d+)\/send$/i,
      );
      if (req.method === "POST" && sendMatch) {
        const rawRef = sendMatch[1]!;
        const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
        const ref = qualified
          ? `${qualified[1]}:${qualified[2]!.toUpperCase()}`
          : rawRef.toUpperCase();
        const revNum = Number.parseInt(sendMatch[2]!, 10);
        const body = await readBodyJson(req);
        const notes = Array.isArray(body.notes) ? (body.notes as ReviewBatchNoteInput[]) : [];
        const finishReview = body.finishReview === true;

        if (this.callbacks.onSendReviewBatch) {
          const result = await this.callbacks.onSendReviewBatch({
            artifactRef: ref,
            revisionNumber: revNum,
            author: "you",
            notes,
            finishReview,
          });
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }

        // Fallback: store notes sequentially via onAnnotate
        const created: ArtifactAnnotation[] = [];
        for (const n of notes) {
          if (!n.text?.trim()) continue;
          const r = await this.callbacks.onAnnotate({
            revisionRef: `${ref}@${revNum}`,
            author: "you",
            text: n.text,
            part: n.part,
            quote: n.quote,
            occurrence: n.occurrence,
            contextBefore: n.contextBefore,
            contextAfter: n.contextAfter,
            startLine: n.startLine,
            endLine: n.endLine,
            stopId: n.stopId,
          });
          if (!r.ok) {
            sendJson(res, 400, { ok: false, annotations: created, error: r.error });
            return;
          }
          created.push(r.annotation);
        }
        if (finishReview && !qualified) {
          this.store.markRevisionReviewed(ref, revNum);
        }
        sendJson(res, 200, {
          ok: true,
          annotations: created,
          reviewSettled: finishReview,
          settledRevision: finishReview ? revNum : undefined,
        });
        return;
      }

      const reviewGetMatch = pathname.match(
        /^\/api\/review\/((?:[a-zA-Z0-9._-]+:)?A\d+)\/(latest|\d+)$/i,
      );
      if (req.method === "GET" && reviewGetMatch) {
        const rawRef = reviewGetMatch[1]!;
        const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
        const ref = qualified
          ? `${qualified[1]}:${qualified[2]!.toUpperCase()}`
          : rawRef.toUpperCase();
        const revSeg = reviewGetMatch[2]!;
        const target = revSeg === "latest" ? ref : `${ref}@${revSeg}`;
        try {
          const data = this.callbacks.readArtifact
            ? await this.callbacks.readArtifact(target)
            : this.store.read(target);
          const meta = this.callbacks.getReviewMeta
            ? await this.callbacks.getReviewMeta(ref, data.revision.number)
            : {};
          const parts = data.revision.parts.map((p) => ({
            name: p.name,
            kind: p.kind,
            content: data.partContents[p.name],
            url: p.url,
            pinnedRef: p.pinnedRef,
            ...(p.kind === "html" && p.storedRelPath
              ? {
                  previewUrl: `http://127.0.0.1:${this.port}/raw/${encodeURIComponent(ref)}/${data.revision.number}/${p.storedRelPath}`,
                }
              : {}),
          }));
          const change = data.revision.change
            ? {
                baseRef: data.revision.change.baseRef,
                headRef: data.revision.change.headRef,
                baseSha: data.revision.change.baseSha,
                headSha: data.revision.change.headSha,
                repoName: data.revision.change.repoName,
                repoPath: data.revision.change.repoPath,
                files: data.revision.change.files.map((f) => {
                  const texts =
                    data.changeFileContents?.[f.path] ??
                    (qualified
                      ? {}
                      : this.store.readChangeFileTexts(data.artifact.ref, data.revision.number, f));
                  return {
                    path: f.path,
                    oldPath: f.oldPath,
                    status: f.status,
                    additions: f.additions,
                    deletions: f.deletions,
                    ...texts,
                  };
                }),
              }
            : undefined;
          sendJson(res, 200, {
            artifactRef: ref,
            revisionRef: `${ref}@${data.revision.number}`,
            revisionNumber: data.revision.number,
            title: data.artifact.title,
            author: data.revision.author,
            summary: data.revision.summary,
            destinationLabel:
              meta.destinationLabel ??
              `${data.artifact.channel ? `#${data.artifact.channel}` : data.artifact.conversationId} › ${data.artifact.title}`,
            revisions: data.artifact.revisions.map((r) => ({
              number: r.number,
              ref: `${ref}@${r.number}`,
              createdAt: r.createdAt,
              author: r.author,
              summary: r.summary,
            })),
            parts,
            ...(change ? { change } : {}),
            ...(data.revision.walkthrough ? { walkthrough: data.revision.walkthrough } : {}),
            annotations: data.annotations,
            earlierAnnotations: data.earlierAnnotations,
            lastReviewedRevision: data.artifact.lastReviewedRevision,
            openReviewRequest: meta.openReviewRequest,
          });
        } catch (err) {
          sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      sendJson(res, 404, { error: "Unknown review API route" });
      return;
    }

    // 3c. Built-in read-only HTML fallback for proposed permission edits when ide2 is unavailable (review 619 #3)
    const proposedPageMatch = pathname.match(/^\/a\/(P[a-zA-Z0-9_-]+)(?:\/1)?$/);
    if (req.method === "GET" && proposedPageMatch) {
      const entry = this.proposedEdits.get(proposedPageMatch[1]!);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Proposed edit preview not found or expired");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(buildProposedEditFallbackHtml(entry));
      return;
    }

    // 4. Viewer HTML page (accepts local `A1` and federated `builder:A1`)
    const pageMatch = pathname.match(/^\/a\/((?:[a-zA-Z0-9._-]+:)?A\d+)(?:\/(\d+))?$/i);
    if (req.method === "GET" && pageMatch) {
      const rawRef = pageMatch[1]!;
      const qualified = rawRef.match(/^([a-zA-Z0-9._-]+):(A\d+)$/i);
      const ref = qualified ? `${qualified[1]}:${qualified[2]!.toUpperCase()}` : rawRef.toUpperCase();
      const rev = pageMatch[2] ? Number.parseInt(pageMatch[2], 10) : undefined;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(buildArtifactViewerHtml(ref, this.csrfToken, rev));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

function buildArtifactViewerHtml(ref: string, csrfToken: string, initialRev?: number): string {
  const safeRef = JSON.stringify(ref);
  const safeToken = JSON.stringify(csrfToken);
  const safeRev = initialRev !== undefined ? String(initialRev) : "null";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>hq2 · ${ref}</title>
<style>
  :root {
    --paper: #0a0a0c;
    --pane: #101014;
    --elevated: #19191f;
    --selection: #27272f;
    --border: #2e2e38;
    --border-strong: #444452;
    --ink: #ededf0;
    --dim: #a4a4b0;
    --muted: #90909c;
    --faint: #5c5c68;
    --working: #6dffa6;
    --warn: #ffe45c;
    --danger: #ff5d4d;
    --focus: #6c92ff;
    --cobalt: #3d6bff;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%;
    background: var(--paper); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    font-size: 14px; line-height: 1.55;
  }
  a { color: var(--focus); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .shell { display: flex; flex-direction: column; height: 100vh; }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 12px 20px; background: var(--pane); border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .brand-badge {
    display: inline-flex; align-items: center; gap: 1px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px; line-height: 1; flex-shrink: 0;
  }
  .brand-hq { color: var(--ink); font-weight: 700; letter-spacing: -0.02em; }
  .brand-two {
    background: var(--ink); color: var(--paper); font-weight: 700;
    padding: 1px 3px; border-radius: 2px; margin-right: 2px;
  }
  .brand-bar { display: inline-block; width: 3px; height: 11px; border-radius: 1px; }
  .title-block { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .ref-pill {
    font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px; font-weight: 600;
    color: var(--focus); background: var(--selection); padding: 2px 8px; border-radius: 5px;
  }
  h1 { margin: 0; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta { color: var(--muted); font-size: 12px; }
  .revs { display: flex; align-items: center; gap: 6px; }
  .btn {
    background: var(--elevated); color: var(--ink); border: 1px solid var(--border-strong);
    border-radius: 6px; padding: 5px 11px; font-size: 12px; cursor: pointer; font-weight: 500;
  }
  .btn:hover { border-color: var(--focus); }
  .btn.active { background: var(--selection); border-color: var(--focus); color: var(--ink); }
  .btn.primary { background: var(--selection); border-color: var(--focus); color: var(--focus); }
  .parts-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 8px 20px; background: var(--paper); border-bottom: 1px solid var(--border);
    flex-shrink: 0; flex-wrap: wrap;
  }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .main { display: grid; grid-template-columns: minmax(0, 1fr) 380px; flex: 1; min-height: 0; }
  @media (max-width: 960px) { .main { grid-template-columns: 1fr; } }
  .doc-pane { overflow: auto; padding: 24px 32px 60px; background: var(--paper); }
  .summary-box {
    background: var(--elevated); border-left: 2px solid var(--focus);
    padding: 10px 14px; border-radius: 6px; margin-bottom: 20px; color: var(--dim);
  }
  .md-content { max-width: 820px; }
  .md-content h1, .md-content h2, .md-content h3 { color: var(--ink); margin-top: 22px; margin-bottom: 8px; }
  .md-content h2 { font-size: 17px; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
  .md-content p { color: var(--dim); margin: 0 0 12px; }
  .md-content pre {
    background: var(--pane); border: 1px solid var(--border); border-radius: 6px;
    padding: 12px 14px; overflow: auto; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12.5px; color: var(--ink);
  }
  .md-content code {
    font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12.5px;
    background: var(--elevated); padding: 1px 5px; border-radius: 4px; color: var(--ink);
  }
  .md-content pre code { background: none; padding: 0; }
  .md-content table { border-collapse: collapse; margin: 12px 0; width: 100%; }
  .md-content th, .md-content td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; font-size: 13px; }
  .md-content th { background: var(--pane); color: var(--ink); }
  .md-content blockquote { margin: 10px 0; padding: 6px 14px; border-left: 2px solid var(--border-strong); color: var(--muted); }
  .md-content ul, .md-content ol { color: var(--dim); padding-left: 22px; }
  .diff-view { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12.5px; white-space: pre-wrap; }
  .diff-add { background: #0f2419; color: var(--working); display: block; padding: 1px 8px; }
  .diff-del { background: #261214; color: var(--danger); display: block; padding: 1px 8px; }
  .diff-ctx { color: var(--muted); display: block; padding: 1px 8px; }
  iframe.html-preview {
    width: 100%; height: calc(100vh - 180px); border: 1px solid var(--border);
    border-radius: 8px; background: #fff;
  }
  .notes-pane {
    display: flex; flex-direction: column; background: var(--pane);
    border-left: 1px solid var(--border); min-height: 0;
  }
  .notes-header {
    padding: 12px 16px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; font-weight: 600; font-size: 13px;
  }
  .notes-list { flex: 1; overflow: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; }
  .note-card {
    background: var(--elevated); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
  }
  .note-card.earlier { border-color: var(--border); opacity: 0.92; }
  .note-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 12px; }
  .note-author { font-weight: 600; color: var(--ink); }
  .rev-tag { font-family: ui-monospace, monospace; font-size: 11px; color: var(--warn); background: var(--selection); padding: 1px 6px; border-radius: 4px; }
  .note-quote {
    font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px;
    color: var(--muted); border-left: 2px solid var(--focus); padding-left: 8px; margin: 4px 0 8px;
    white-space: pre-wrap; word-break: break-word;
  }
  .note-body { color: var(--ink); font-size: 13px; white-space: pre-wrap; }
  .composer {
    padding: 12px 16px; border-top: 1px solid var(--border); background: var(--pane);
    display: flex; flex-direction: column; gap: 8px;
  }
  .target-label { font-size: 12px; color: var(--focus); display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  textarea {
    width: 100%; min-height: 68px; resize: vertical;
    background: var(--elevated); color: var(--ink); border: 1px solid var(--border-strong);
    border-radius: 6px; padding: 8px 10px; font: inherit; font-size: 13px;
  }
  textarea:focus { outline: none; border-color: var(--focus); }
  .composer-actions { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .hint { font-size: 11px; color: var(--muted); }
  .selection-fab {
    position: fixed; display: none; z-index: 50;
    background: var(--elevated); color: var(--focus); border: 1px solid var(--focus);
    border-radius: 6px; padding: 5px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
    box-shadow: 0 8px 24px rgba(0,0,0,0.6);
  }
  .empty { color: var(--muted); font-size: 13px; padding: 8px 0; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <div class="title-block">
      <span class="brand-badge" aria-label="hq2" title="hq2"><strong class="brand-hq">hq</strong><span class="brand-two">2</span><span class="brand-bar" style="background:#6dffa6"></span><span class="brand-bar" style="background:#ffe45c"></span><span class="brand-bar" style="background:#ff5d4d"></span><span class="brand-bar" style="background:#3d6bff"></span></span>
      <span id="ref-pill" class="ref-pill">${ref}</span>
      <h1 id="title">Loading…</h1>
      <span id="meta" class="meta"></span>
    </div>
    <div id="revs" class="revs"></div>
  </header>
  <div class="parts-bar">
    <div id="part-tabs" class="tabs"></div>
    <div class="tabs">
      <button id="diff-toggle" class="btn" style="display:none">Changed since prev</button>
    </div>
  </div>
  <div class="main">
    <div class="doc-pane">
      <div id="summary" class="summary-box"></div>
      <div id="viewer"></div>
    </div>
    <aside class="notes-pane">
      <div class="notes-header">
        <span id="notes-title">Annotations</span>
        <button id="whole-part-btn" class="btn">Comment on whole part</button>
      </div>
      <div id="notes-list" class="notes-list"></div>
      <div class="composer">
        <div class="target-label">
          <span id="target-text">Annotate revision</span>
          <button id="clear-quote" class="btn" style="display:none;padding:2px 6px;font-size:11px">Clear selection</button>
        </div>
        <textarea id="note-input" placeholder="Add an annotation… (@mention wakes an agent; plain notes do not)"></textarea>
        <div class="composer-actions">
          <span id="status-msg" class="hint">Select text in the document to anchor a quote</span>
          <button id="submit-note" class="btn primary">Post annotation</button>
        </div>
      </div>
    </aside>
  </div>
</div>
<button id="selection-fab" class="selection-fab">Annotate selection</button>

<script>
const ARTIFACT_REF = ${safeRef};
const HQ2_TOKEN = ${safeToken};
let currentRev = ${safeRev};
let state = null;
let activePart = null;
let showDiff = false;
// Pinned annotation draft target: stays bound to the revision, part, quote and occurrence
// where the draft started, even if the reviewer opens another revision to compare (review 451 #1).
let pinnedTarget = null;

function esc(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

// Lightweight GFM Markdown renderer (headings, fenced code, tables, lists, blockquotes, inline formatting)
function renderMarkdown(md) {
  const lines = md.replace(/\\r\\n/g, "\\n").split("\\n");
  let out = [];
  let inCode = false, codeLines = [];
  let inList = null; // "ul" | "ol" | null
  let inTable = false, tableRows = [];

  const flushList = () => { if (inList) { out.push("</" + inList + ">"); inList = null; } };
  const flushTable = () => {
    if (!inTable) return;
    let html = "<table>";
    tableRows.forEach((row, idx) => {
      if (idx === 1 && row.every(c => /^:?-{2,}:?$/.test(c.trim()))) return;
      const tag = idx === 0 ? "th" : "td";
      html += "<tr>" + row.map(c => "<" + tag + ">" + inlineMd(c.trim()) + "</" + tag + ">").join("") + "</tr>";
    });
    html += "</table>";
    out.push(html);
    inTable = false; tableRows = [];
  };

  function inlineMd(s) {
    let x = esc(s);
    x = x.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
    x = x.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
    x = x.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return x;
  }

  for (const line of lines) {
    if (line.trim().startsWith("\`\`\`")) {
      flushList(); flushTable();
      if (!inCode) { inCode = true; codeLines = []; }
      else { out.push("<pre><code>" + esc(codeLines.join("\\n")) + "</code></pre>"); inCode = false; }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
      flushList();
      inTable = true;
      tableRows.push(line.trim().slice(1, -1).split("|"));
      continue;
    } else { flushTable(); }

    const h = line.match(/^(#{1,4})\\s+(.+)$/);
    if (h) {
      flushList();
      const lvl = h[1].length;
      out.push("<h" + lvl + ">" + inlineMd(h[2]) + "</h" + lvl + ">");
      continue;
    }
    const uli = line.match(/^\\s*[-*]\\s+(.+)$/);
    if (uli) {
      if (inList !== "ul") { flushList(); out.push("<ul>"); inList = "ul"; }
      out.push("<li>" + inlineMd(uli[1]) + "</li>");
      continue;
    }
    const oli = line.match(/^\\s*\\d+\\.\\s+(.+)$/);
    if (oli) {
      if (inList !== "ol") { flushList(); out.push("<ol>"); inList = "ol"; }
      out.push("<li>" + inlineMd(oli[1]) + "</li>");
      continue;
    }
    flushList();

    if (line.startsWith("> ")) {
      out.push("<blockquote>" + inlineMd(line.slice(2)) + "</blockquote>");
      continue;
    }
    if (line.trim() === "---") { out.push("<hr style=\\"border:none;border-top:1px solid var(--border)\\" />"); continue; }
    if (!line.trim()) continue;
    out.push("<p>" + inlineMd(line) + "</p>");
  }
  flushList(); flushTable();
  if (inCode) out.push("<pre><code>" + esc(codeLines.join("\\n")) + "</code></pre>");
  return '<div class="md-content">' + out.join("\\n") + "</div>";
}

function renderSimpleDiff(prevText, nextText) {
  const a = (prevText || "").split("\\n");
  const b = (nextText || "").split("\\n");
  const bSet = new Set(b);
  const aSet = new Set(a);
  const out = [];
  for (const line of a) {
    if (!bSet.has(line)) out.push('<span class="diff-del">- ' + esc(line) + "</span>");
  }
  for (const line of b) {
    if (!aSet.has(line)) out.push('<span class="diff-add">+ ' + esc(line) + "</span>");
    else out.push('<span class="diff-ctx">  ' + esc(line) + "</span>");
  }
  return '<div class="diff-view">' + out.join("") + "</div>";
}

async function load(rev) {
  const q = rev ? "?rev=" + rev : "";
  const res = await fetch("/api/artifact/" + encodeURIComponent(ARTIFACT_REF) + q);
  if (!res.ok) {
    document.getElementById("title").textContent = "Artifact not found";
    return;
  }
  state = await res.json();
  currentRev = state.revision.number;
  if (!activePart || !state.revision.parts.some(p => p.name === activePart)) {
    activePart = state.revision.parts[0]?.name || null;
  }
  render();
}

function getEffectiveTarget() {
  if (pinnedTarget) return pinnedTarget;
  return {
    revisionNumber: state ? state.revision.number : currentRev,
    revisionRef: state ? state.revision.ref : ARTIFACT_REF,
    part: activePart,
    quote: null,
    occurrence: undefined,
    contextBefore: undefined,
    contextAfter: undefined,
  };
}

function updateTargetLabel() {
  const label = document.getElementById("target-text");
  const clearBtn = document.getElementById("clear-quote");
  const submitBtn = document.getElementById("submit-note");
  const tgt = getEffectiveTarget();
  const revRef = tgt.revisionRef || ARTIFACT_REF;
  submitBtn.textContent = "Post on " + revRef;
  if (tgt.quote) {
    const short = tgt.quote.length > 42 ? tgt.quote.slice(0, 40) + "…" : tgt.quote;
    const occLabel = tgt.occurrence && tgt.occurrence > 1 ? " (#" + tgt.occurrence + ")" : "";
    label.textContent = "Annotate " + revRef + " · “" + short + "”" + occLabel + (tgt.part ? " in " + tgt.part : "");
    clearBtn.style.display = "inline-block";
  } else if (tgt.part) {
    label.textContent = "Annotate " + revRef + " · whole part (" + tgt.part + ")";
    clearBtn.style.display = pinnedTarget ? "inline-block" : "none";
  } else {
    label.textContent = "Annotate " + revRef + " (whole artifact)";
    clearBtn.style.display = "none";
  }
}

function render() {
  if (!state) return;
  document.getElementById("ref-pill").textContent = state.revision.ref;
  document.getElementById("title").textContent = state.artifact.title;
  document.getElementById("meta").textContent = state.revision.author + " · " + new Date(state.revision.createdAt).toLocaleString();
  document.getElementById("summary").textContent = state.revision.summary;

  // Revision switcher (NEVER drops an active pinned draft/anchor when comparing revisions!)
  const revsEl = document.getElementById("revs");
  revsEl.innerHTML = "";
  for (const r of state.artifact.revisions) {
    const b = document.createElement("button");
    b.className = "btn" + (r.number === state.revision.number ? " active" : "");
    b.textContent = "@" + r.number;
    b.onclick = () => {
      const draftVal = document.getElementById("note-input").value.trim();
      if (draftVal && !pinnedTarget) {
        pinnedTarget = getEffectiveTarget();
      }
      showDiff = false;
      load(r.number);
    };
    revsEl.appendChild(b);
  }

  // Part tabs
  const tabsEl = document.getElementById("part-tabs");
  tabsEl.innerHTML = "";
  for (const p of state.revision.parts) {
    if (p.kind === "link") {
      const a = document.createElement("a");
      a.className = "btn";
      a.href = p.url;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = p.name + (p.pinnedRef ? " (" + p.pinnedRef + ")" : "") + " ↗";
      tabsEl.appendChild(a);
      continue;
    }
    const b = document.createElement("button");
    b.className = "btn" + (p.name === activePart ? " active" : "");
    b.textContent = p.name;
    b.onclick = () => {
      const draftVal = document.getElementById("note-input").value.trim();
      if (draftVal && !pinnedTarget) {
        pinnedTarget = getEffectiveTarget();
      }
      activePart = p.name;
      showDiff = false;
      render();
    };
    tabsEl.appendChild(b);
  }

  // Diff toggle
  const diffBtn = document.getElementById("diff-toggle");
  const curPartObj = state.revision.parts.find(p => p.name === activePart);
  const canDiff = state.prevRevisionNumber && curPartObj && (curPartObj.kind === "markdown" || curPartObj.kind === "text") && state.prevContents[curPartObj.name] !== undefined;
  diffBtn.style.display = canDiff ? "inline-block" : "none";
  diffBtn.className = "btn" + (showDiff ? " active" : "");
  diffBtn.textContent = "Changed since @" + state.prevRevisionNumber;
  diffBtn.onclick = () => { showDiff = !showDiff; render(); };

  // Main viewer (preserve subdirectory path segments so relative HTML assets resolve cleanly)
  const viewer = document.getElementById("viewer");
  if (!curPartObj) {
    viewer.innerHTML = '<div class="empty">No readable part selected.</div>';
  } else if (curPartObj.kind === "html") {
    const encodedPath = (curPartObj.storedRelPath || curPartObj.name).split("/").map(encodeURIComponent).join("/");
    const src = "/raw/" + encodeURIComponent(state.displayRef || ARTIFACT_REF) + "/" + state.revision.number + "/" + encodedPath;
    viewer.innerHTML = '<iframe class="html-preview" sandbox="allow-scripts" src="' + src + '"></iframe>';
  } else if (showDiff && canDiff) {
    viewer.innerHTML = renderSimpleDiff(state.prevContents[curPartObj.name], state.partContents[curPartObj.name] || "");
  } else if (curPartObj.kind === "markdown") {
    viewer.innerHTML = renderMarkdown(state.partContents[curPartObj.name] || "");
  } else {
    viewer.innerHTML = '<pre style="background:var(--pane);padding:14px;border-radius:6px;overflow:auto">' + esc(state.partContents[curPartObj.name] || "") + "</pre>";
  }

  // Annotations list + thread replies (review 451 #3)
  const listEl = document.getElementById("notes-list");
  const totalNotes = state.annotations.length + (state.earlierResolved?.length || 0);
  document.getElementById("notes-title").textContent = "Annotations (" + totalNotes + ")";
  const cards = [];
  for (const ann of state.annotations) {
    cards.push(renderNoteCard(ann, false));
  }
  for (const item of (state.earlierResolved || [])) {
    cards.push(renderNoteCard(item.annotation, true, item.locatedInCurrent));
  }
  const replies = Array.isArray(state.replies) ? state.replies : [];
  const annIds = new Set([...state.annotations, ...(state.earlierResolved || []).map(x => x.annotation)].map(a => a.threadMessageId).filter(Boolean));
  const extraReplies = replies.filter(r => !annIds.has(r.id));
  if (extraReplies.length > 0) {
    cards.push('<div class="meta" style="margin-top:8px;text-transform:uppercase;letter-spacing:0.06em">Thread replies (' + extraReplies.length + ")</div>");
    for (const r of extraReplies) {
      cards.push(
        '<div class="note-card" style="border-left-color:var(--working)">' +
        '<div class="note-head"><span class="note-author">' + esc(r.author) + '</span><span class="meta">' + new Date(r.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "</span></div>" +
        '<div class="note-body">' + esc(r.text) + "</div></div>"
      );
    }
  }
  listEl.innerHTML = cards.length ? cards.join("") : '<div class="empty">No annotations yet. Select any text in the document to annotate it.</div>';

  // Wire "view @1" links
  listEl.querySelectorAll("[data-jump-rev]").forEach(el => {
    el.onclick = () => load(Number(el.getAttribute("data-jump-rev")));
  });

  updateTargetLabel();
}

function renderNoteCard(ann, isEarlier, loc) {
  const quoteHtml = ann.anchor?.quote
    ? '<div class="note-quote">' + esc(ann.anchor.quote) + "</div>"
    : (ann.anchor?.part ? '<div class="note-quote">on whole ' + esc(ann.anchor.part) + "</div>" : "");
  const badge = isEarlier
    ? '<button class="rev-tag" data-jump-rev="' + ann.revisionNumber + '" style="border:none;cursor:pointer">on @' + ann.revisionNumber + (loc && !loc.matched ? " · changed · view" : "") + "</button>"
    : '<span class="meta">@' + ann.revisionNumber + "</span>";
  return '<div class="note-card' + (isEarlier ? " earlier" : "") + '">' +
    '<div class="note-head"><span class="note-author">' + esc(ann.author) + "</span>" + badge + "</div>" +
    quoteHtml +
    '<div class="note-body">' + esc(ann.text) + "</div></div>";
}

function computeSelectionAnchor() {
  const sel = window.getSelection();
  const viewer = document.getElementById("viewer");
  if (!sel || !sel.rangeCount || !viewer.contains(sel.anchorNode)) return null;
  const txt = sel.toString().trim();
  if (!txt) return null;
  const range = sel.getRangeAt(0);
  // Compute exact 1-based occurrence & surrounding context from DOM Range before selection (review 451 #2)
  const preRange = document.createRange();
  preRange.selectNodeContents(viewer);
  preRange.setEnd(range.startContainer, range.startOffset);
  const beforeText = preRange.toString();
  let occurrence = 1;
  let idx = 0;
  while (true) {
    const hit = beforeText.indexOf(txt, idx);
    if (hit < 0) break;
    occurrence += 1;
    idx = hit + Math.max(1, txt.length);
  }
  const postRange = document.createRange();
  postRange.selectNodeContents(viewer);
  postRange.setStart(range.endContainer, range.endOffset);
  const afterText = postRange.toString();
  const beforeLines = beforeText.split(/\\r?\\n/).filter(Boolean);
  const afterLines = afterText.split(/\\r?\\n/).filter(Boolean);
  return {
    quote: txt,
    occurrence,
    contextBefore: beforeLines.slice(-2).join("\\n") || undefined,
    contextAfter: afterLines.slice(0, 2).join("\\n") || undefined,
    rect: range.getBoundingClientRect(),
  };
}

// Selection popover for both mouse AND keyboard selections (ide2 pattern; review 451 #2)
const fab = document.getElementById("selection-fab");
let pendingSelection = null;
function handleSelectionChange() {
  const anchor = computeSelectionAnchor();
  if (!anchor) {
    fab.style.display = "none";
    pendingSelection = null;
    return;
  }
  pendingSelection = anchor;
  fab.style.left = Math.max(12, Math.min(window.innerWidth - 160, anchor.rect.left)) + "px";
  fab.style.top = Math.max(12, anchor.rect.top - 36) + "px";
  fab.style.display = "block";
}
document.addEventListener("mouseup", handleSelectionChange);
document.addEventListener("keyup", handleSelectionChange);

fab.onclick = () => {
  const anchor = pendingSelection || computeSelectionAnchor();
  fab.style.display = "none";
  if (!anchor || !state) return;
  pinnedTarget = {
    revisionNumber: state.revision.number,
    revisionRef: state.revision.ref,
    part: activePart,
    quote: anchor.quote,
    occurrence: anchor.occurrence,
    contextBefore: anchor.contextBefore,
    contextAfter: anchor.contextAfter,
  };
  updateTargetLabel();
  document.getElementById("note-input").focus();
};

document.getElementById("note-input").addEventListener("input", () => {
  const val = document.getElementById("note-input").value.trim();
  if (val && !pinnedTarget && state) {
    pinnedTarget = getEffectiveTarget();
    updateTargetLabel();
  }
});

document.getElementById("whole-part-btn").onclick = () => {
  if (!state) return;
  pinnedTarget = {
    revisionNumber: state.revision.number,
    revisionRef: state.revision.ref,
    part: activePart,
    quote: null,
    occurrence: undefined,
    contextBefore: undefined,
    contextAfter: undefined,
  };
  updateTargetLabel();
  document.getElementById("note-input").focus();
};

document.getElementById("clear-quote").onclick = () => {
  pinnedTarget = null;
  updateTargetLabel();
};

document.getElementById("submit-note").onclick = async () => {
  if (!state) return;
  const input = document.getElementById("note-input");
  const status = document.getElementById("status-msg");
  const text = input.value.trim();
  if (!text) return;
  const tgt = getEffectiveTarget();
  status.textContent = "Posting annotation on " + (tgt.revisionRef || state.revision.ref) + "…";
  const postRef = state.displayRef || ARTIFACT_REF || state.artifact.ref;
  const res = await fetch("/api/artifact/" + encodeURIComponent(postRef) + "/" + tgt.revisionNumber + "/annotate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hq2-Token": HQ2_TOKEN,
    },
    body: JSON.stringify({
      part: tgt.part,
      quote: tgt.quote || undefined,
      occurrence: tgt.occurrence,
      contextBefore: tgt.contextBefore,
      contextAfter: tgt.contextAfter,
      text,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    status.textContent = data.error || "Failed to post annotation";
    return;
  }
  input.value = "";
  pinnedTarget = null;
  status.textContent = "Annotation posted on " + (tgt.revisionRef || state.revision.ref) + " and mirrored to thread.";
  await load(currentRev);
};

load(currentRev);
</script>
</body>
</html>`;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildProposedEditFallbackHtml(entry: {
  id: string;
  title: string;
  author: string;
  summary: string;
  filePath: string;
  oldText?: string;
  newText: string;
}): string {
  const oldLines = entry.oldText !== undefined ? entry.oldText.split("\n") : [];
  const newLines = entry.newText.split("\n");
  const rows: string[] = [];
  for (const line of oldLines) {
    rows.push(`<div class="line del"><span class="sig">-</span><span>${escapeHtmlText(line)}</span></div>`);
  }
  for (const line of newLines) {
    rows.push(`<div class="line add"><span class="sig">+</span><span>${escapeHtmlText(line)}</span></div>`);
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>hq2 · ${escapeHtmlText(entry.title)}</title>
<style>
  html, body { margin: 0; background: #0a0a0c; color: #ededf0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; font-size: 14px; }
  .wrap { max-width: 960px; margin: 0 auto; padding: 24px 20px; }
  .topbar { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
  .brand-badge {
    display: inline-flex; align-items: center; gap: 1px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1; flex-shrink: 0;
  }
  .brand-hq { color: #ededf0; font-weight: 700; letter-spacing: -0.02em; }
  .brand-two { background: #ededf0; color: #0a0a0c; font-weight: 700; padding: 1px 3px; border-radius: 2px; margin-right: 2px; }
  .brand-bar { display: inline-block; width: 3px; height: 11px; border-radius: 1px; }
  .banner { background: #19191f; border: 1px solid #444452; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; color: #ffe45c; font-size: 13px; }
  .hdr { margin-bottom: 12px; }
  .hdr h1 { margin: 0 0 4px; font-size: 18px; color: #ededf0; }
  .meta { color: #90909c; font-size: 13px; }
  .diff { background: #101014; border: 1px solid #2e2e38; border-radius: 8px; overflow: hidden; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  .file { padding: 8px 12px; background: #19191f; border-bottom: 1px solid #2e2e38; color: #ededf0; font-weight: 600; }
  .line { display: flex; gap: 10px; padding: 2px 12px; white-space: pre-wrap; word-break: break-word; }
  .line.del { background: rgba(255, 93, 77, 0.14); color: #ffb3aa; }
  .line.add { background: rgba(109, 255, 166, 0.12); color: #b8ffd3; }
  .sig { opacity: 0.7; user-select: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <span class="brand-badge" aria-label="hq2" title="hq2"><strong class="brand-hq">hq</strong><span class="brand-two">2</span><span class="brand-bar" style="background:#6dffa6"></span><span class="brand-bar" style="background:#ffe45c"></span><span class="brand-bar" style="background:#ff5d4d"></span><span class="brand-bar" style="background:#3d6bff"></span></span>
  </div>
  <div class="banner">Read-only proposed edit preview (hq2 built-in fallback) — approve or deny this permission inside hq2.</div>
  <div class="hdr">
    <h1>${escapeHtmlText(entry.title)}</h1>
    <div class="meta">Agent: ${escapeHtmlText(entry.author)} · ${escapeHtmlText(entry.summary)}</div>
  </div>
  <div class="diff">
    <div class="file">${escapeHtmlText(entry.filePath)}</div>
    ${rows.join("\n")}
  </div>
</div>
</body>
</html>`;
}
