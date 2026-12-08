import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactBrowserServer } from "../src/daemon/artifact-server.js";
import { ArtifactStore } from "../src/daemon/artifacts.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { AgentSession, Team } from "../src/shared/protocol.js";
import { ReviewPageHarness } from "./helpers/review-page-harness.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("Artifacts store, CLI semantics, browser server & wakeup discipline", () => {
  it("publishes, enforces stale-base revision checks, deduplicates retries, and validates HTML relative assets", () => {
    const home = tempDir("hq2-art-home-");
    const work = tempDir("hq2-art-work-");
    const store = new ArtifactStore(home);

    const specV1 = join(work, "spec.md");
    writeFileSync(
      specV1,
      "# Migration Plan\n\nStep 1: drain queue.\nStep 2: cutover traffic.\nStep 3: drain queue.\n",
      "utf8",
    );

    // 1. Initial publish -> A1@1
    const pub1 = store.publish({
      title: "Migration Plan",
      summary: "Initial rollout plan",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-ella",
      files: [specV1],
    });
    expect(pub1.artifact.ref).toBe("A1");
    expect(pub1.revision.number).toBe(1);
    expect(pub1.deduplicated).toBe(false);

    // 2. Idempotent retry with identical content -> deduplicated, still @1!
    const retry = store.publish({
      title: "Migration Plan",
      summary: "Initial rollout plan",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-ella",
      revise: "A1@1",
      files: [specV1],
    });
    expect(retry.deduplicated).toBe(true);
    expect(retry.revision.number).toBe(1);

    // 3. Annotate with repeated quote -> returns AmbiguousQuoteResult with candidates
    const ambig = store.annotate({
      revisionRef: "A1@1",
      part: "spec.md",
      quote: "drain queue",
      text: "Verify timeout here",
      author: "meir",
    });
    expect(ambig.ok).toBe(false);
    if (!ambig.ok) {
      expect(ambig.candidates).toHaveLength(2);
    }

    // 4. Disambiguate with --occurrence 2 -> succeeds with context lines
    const pinned = store.annotate({
      revisionRef: "A1@1",
      part: "spec.md",
      quote: "drain queue",
      occurrence: 2,
      text: "Second drain needs 30s grace",
      author: "meir",
    });
    expect(pinned.ok).toBe(true);
    if (pinned.ok) {
      expect(pinned.annotation.revisionNumber).toBe(1);
      expect(pinned.annotation.anchor.occurrence).toBe(2);
    }

    // 5. Publish revision @2 based on A1@1
    const specV2 = join(work, "spec-v2.md");
    writeFileSync(
      specV2,
      "# Migration Plan (v2)\n\nIntro paragraph added.\n\nStep 1: drain queue.\nStep 2: cutover traffic.\nStep 3: drain queue.\n",
      "utf8",
    );
    const pub2 = store.publish({
      title: "Migration Plan",
      summary: "Added intro + grace period",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-ella",
      revise: "A1@1",
      files: [specV2],
    });
    expect(pub2.deduplicated).toBe(false);
    expect(pub2.revision.number).toBe(2);

    // 6. Stale-base refusal: trying --revise A1@1 now MUST fail and name current revision @2!
    const specV3 = join(work, "spec-v3.md");
    writeFileSync(specV3, "# Competing edit\n", "utf8");
    expect(() =>
      store.publish({
        title: "Migration Plan",
        summary: "Stale edit",
        conversationId: "team:alpha",
        channel: "hq/alpha",
        author: "alpha-neon",
        revise: "A1@1",
        files: [specV3],
      }),
    ).toThrow(/A1@2/);

    // 7. Read exact @1 vs latest (@2) carrying forward @1 annotations
    const readV1 = store.read("A1@1");
    expect(readV1.revision.number).toBe(1);
    expect(readV1.partContents["spec.md"]).not.toContain("Intro paragraph added");
    expect(readV1.annotations).toHaveLength(1);

    const readLatest = store.read("A1");
    expect(readLatest.revision.number).toBe(2);
    expect(readLatest.partContents["spec-v2.md"]).toContain("Intro paragraph added");
    expect(readLatest.earlierAnnotations).toHaveLength(1);
    expect(readLatest.earlierAnnotations[0]!.revisionNumber).toBe(1);

    // 8. HTML relative asset check: missing asset MUST be refused by name!
    const badHtml = join(work, "mockup.html");
    writeFileSync(
      badHtml,
      `<html><head><link rel="stylesheet" href="./styles.css"></head><body><img src="./hero.png"></body></html>`,
      "utf8",
    );
    expect(() =>
      store.publish({
        title: "UI Mockup",
        summary: "Broken asset ref",
        conversationId: "team:alpha",
        channel: "hq/alpha",
        author: "alpha-neon",
        files: [badHtml],
      }),
    ).toThrow(/styles\.css/);

    // Adding both referenced assets allows publish to succeed!
    const cssFile = join(work, "styles.css");
    const pngFile = join(work, "hero.png");
    writeFileSync(cssFile, "body { background: #0a0a0c; }", "utf8");
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const goodHtmlPub = store.publish({
      title: "UI Mockup",
      summary: "Complete HTML + assets",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-neon",
      files: [badHtml, cssFile, pngFile],
    });
    expect(goodHtmlPub.artifact.ref).toBe("A2");
    expect(goodHtmlPub.revision.parts.map((p) => p.name)).toEqual([
      "mockup.html",
      "styles.css",
      "hero.png",
    ]);

    // 9. Review 449: two HTML parts with identically named `./chart.js` MUST NOT collide!
    const beforeDir = join(work, "before");
    const afterDir = join(work, "after");
    rmSync(beforeDir, { recursive: true, force: true });
    rmSync(afterDir, { recursive: true, force: true });
    const { mkdirSync, readFileSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(beforeDir, { recursive: true });
    mkdirSync(afterDir, { recursive: true });
    writeFileSync(join(beforeDir, "demo.html"), `<script src="./chart.js"></script><div>BEFORE</div>`, "utf8");
    writeFileSync(join(beforeDir, "chart.js"), `console.log("BEFORE_CHART");`, "utf8");
    writeFileSync(join(afterDir, "demo.html"), `<script src="./chart.js"></script><div>AFTER</div>`, "utf8");
    writeFileSync(join(afterDir, "chart.js"), `console.log("AFTER_CHART");`, "utf8");

    const pairPub = store.publish({
      title: "Before vs After",
      summary: "Two HTML pages with same relative asset name",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-neon",
      files: [join(beforeDir, "demo.html"), join(afterDir, "demo.html")],
    });
    const part0 = pairPub.revision.parts[0]!;
    const part1 = pairPub.revision.parts[1]!;
    expect(part0.storedRelPath).not.toBe(part1.storedRelPath);
    const js0 = store.resolveStoredFilePath(pairPub.artifact.ref, 1, part0.bundledAssets![0]!);
    const js1 = store.resolveStoredFilePath(pairPub.artifact.ref, 1, part1.bundledAssets![0]!);
    expect(readFileSync(js0!, "utf8")).toContain("BEFORE_CHART");
    expect(readFileSync(js1!, "utf8")).toContain("AFTER_CHART");

    // 10. Review 453 C: path traversal in text part name MUST be refused!
    expect(() =>
      store.publish({
        title: "Traversal Attempt",
        summary: "Malicious name",
        conversationId: "team:alpha",
        channel: "hq/alpha",
        author: "alpha-neon",
        texts: [{ name: "../../../../escaped.md", content: "bad" }],
      }),
    ).toThrow(/traversal|safe relative/i);

    // 11. Review 453 C: selecting text crossing **bold** and [link](url) anchors cleanly!
    const fmtDoc = join(work, "formatted.md");
    writeFileSync(fmtDoc, "Check **strict mode** and [the docs](https://example.com) first.\n", "utf8");
    const fmtPub = store.publish({
      title: "Formatted",
      summary: "Markdown inline formatting",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-neon",
      files: [fmtDoc],
    });
    const fmtAnn = store.annotate({
      revisionRef: `${fmtPub.artifact.ref}@1`,
      part: "formatted.md",
      quote: "strict mode and the docs",
      text: "Cross-tag quote works!",
      author: "you",
    });
    expect(fmtAnn.ok).toBe(true);
  });

  it("serves obsidian HTML viewer, JSON API, immutable raw assets, and browser annotations over loopback HTTP", async () => {
    const home = tempDir("hq2-art-srv-");
    const work = tempDir("hq2-art-srv-work-");
    const store = new ArtifactStore(home);

    const htmlFile = join(work, "demo.html");
    const cssFile = join(work, "demo.css");
    writeFileSync(htmlFile, `<!doctype html><link rel="stylesheet" href="./demo.css"><p>Hello viewer</p>`, "utf8");
    writeFileSync(cssFile, "p { color: #ededf0; }", "utf8");

    store.publish({
      title: "Interactive Demo",
      summary: "Preview",
      conversationId: "team:alpha",
      channel: "hq/alpha",
      author: "alpha-neon",
      files: [htmlFile, cssFile],
    });

    const server = new ArtifactBrowserServer(store, {
      onAnnotate: async (params) => {
        const res = store.annotate(params);
        if (!res.ok) return { ok: false, error: "ambiguous" };
        return { ok: true, annotation: res.annotation };
      },
    });
    try {
      const started = await server.ensureStarted();
      const baseUrl = started.baseUrl;
      expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const pageRes = await fetch(`${baseUrl}/a/A1/1`);
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain("#0a0a0c");
      expect(html).toContain("sandbox");

      const apiRes = await fetch(`${baseUrl}/api/artifact/A1/1`);
      expect(apiRes.status).toBe(200);
      const json = (await apiRes.json()) as { artifact: { ref: string }; revision: { parts: Array<{ name: string }> } };
      expect(json.artifact.ref).toBe("A1");
      expect(json.revision.parts.map((p) => p.name)).toEqual(["demo.html", "demo.css"]);

      const rawCss = await fetch(`${baseUrl}/raw/A1/1/demo.css`);
      expect(rawCss.status).toBe(200);
      expect(rawCss.headers.get("content-type")).toContain("text/css");
      expect(rawCss.headers.get("content-security-policy")).toContain("connect-src 'none'");
      expect(await rawCss.text()).toContain("#ededf0");

      // Review 453 C: POST without CSRF token or from cross-origin / sandboxed iframe MUST be rejected (403)!
      const noToken = await fetch(`${baseUrl}/api/artifact/A1/1/annotate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ part: "demo.html", author: "meir", text: "unauthorized" }),
      });
      expect(noToken.status).toBe(403);

      const crossOrigin = await fetch(`${baseUrl}/api/artifact/A1/1/annotate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "null",
          "x-hq2-token": server.csrfToken,
        },
        body: JSON.stringify({ part: "demo.html", author: "meir", text: "from iframe" }),
      });
      expect(crossOrigin.status).toBe(403);

      // Valid same-origin token succeeds and stamps server-side author ("you"), ignoring spoofed author!
      const postAnn = await fetch(`${baseUrl}/api/artifact/A1/1/annotate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          "x-hq2-token": server.csrfToken,
        },
        body: JSON.stringify({
          part: "demo.html",
          author: "spoofed-attacker",
          text: "Tighten spacing on the header",
        }),
      });
      expect(postAnn.status).toBe(201);
      const annJson = (await postAnn.json()) as { annotation?: { text: string; author: string } };
      expect(annJson.annotation?.text).toBe("Tighten spacing on the header");
      expect(annJson.annotation?.author).toBe("you");
      expect(store.read("A1@1").annotations).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("wakes agents on annotations ONLY when explicitly @mentioned", async () => {
    const home = tempDir("hq2-art-wake-");
    const work = tempDir("hq2-art-wake-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    const team: Team = {
      id: "t1",
      name: "alpha",
      boardChannel: "hq/alpha",
      createdAt: "2026-12-06T10:00:00Z",
    };
    const ella: AgentSession = {
      id: "s_ella",
      name: "ella",
      teamId: "t1",
      boardProfile: "alpha-ella",
      host: "local",
      harness: "claude",
      model: "claude-sonnet-4-6",
      settings: {},
      cwd: work,
      tmuxSession: "hq2-alpha-ella",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: "2026-12-06T10:00:00Z",
      lastActivityAt: "2026-12-06T10:00:00Z",
    };
    (daemon as unknown as { state: { teams: Team[]; sessions: AgentSession[] } }).state.teams.push(team);
    (daemon as unknown as { state: { teams: Team[]; sessions: AgentSession[] } }).state.sessions.push(ella);

    const woken: string[] = [];
    (daemon as unknown as { sendWakeupToSession: (id: string) => Promise<void> }).sendWakeupToSession =
      async (id: string) => {
        woken.push(id);
      };

    const doc = join(work, "plan.md");
    writeFileSync(doc, "# Plan\n\nRun benchmark before merge.\n", "utf8");
    const pub = await daemon.publishArtifact({
      title: "Plan",
      summary: "Benchmark plan",
      conversationId: "team:t1",
      channel: "hq/alpha",
      author: "alpha-ella",
      files: [doc],
    });
    expect(pub.artifact.ref).toBe("A1");

    // Plain annotation without @mention -> ZERO wakeups
    const plain = await daemon.annotateArtifact({
      revisionRef: "A1@1",
      part: "plan.md",
      quote: "Run benchmark",
      text: "Note to self: check P95 too",
      author: "meir",
    });
    expect(plain.ok).toBe(true);
    expect(woken).toEqual([]);

    // Annotation with explicit @hq2/alpha-ella -> wakes ONLY ella
    const tagged = await daemon.annotateArtifact({
      revisionRef: "A1@1",
      part: "plan.md",
      quote: "Run benchmark",
      text: "@hq2/alpha-ella please add P99 latency",
      author: "meir",
    });
    expect(tagged.ok).toBe(true);
    expect(woken).toEqual(["s_ella"]);

    await daemon.shutdown();
  });

  it("retries posting the Board card on an idempotent retry after Board reconnects (review 468 #3)", async () => {
    const home = tempDir("hq2-art-retry-");
    const work = tempDir("hq2-art-retry-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const doc = join(work, "spec.md");
      writeFileSync(doc, "# Spec\n\nContent.\n", "utf8");

      let failBoard = true;
      let postAttempts = 0;
      const router = (daemon as unknown as {
        boardRouter: {
          getResolvedTarget: () => { configured: boolean };
          postMessage: (p: unknown) => Promise<{ id: string }>;
          seedSeenMessageIds: (ids: string[]) => void;
        };
      }).boardRouter;
      router.getResolvedTarget = () => ({ configured: true });
      router.postMessage = async () => {
        postAttempts += 1;
        if (failBoard) throw new Error("Board temporarily offline");
        return { id: "msg_board_card_1" };
      };
      router.seedSeenMessageIds = () => {};

      // First publish: Board is offline -> artifact persisted locally, card NOT posted yet
      const first = await daemon.publishArtifact({
        title: "Spec",
        summary: "Initial spec",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-ella",
        files: [doc],
        idempotencyKey: "k_retry_1",
      });
      expect(first.artifact.ref).toBe("A1");
      expect(first.artifact.threadId).toBeUndefined();
      expect(first.revision.cardPosted).toBeFalsy();
      expect(postAttempts).toBe(1);

      // Board reconnects -> idempotent retry MUST NOT create A2, MUST deliver the missing Board card!
      failBoard = false;
      const second = await daemon.publishArtifact({
        title: "Spec",
        summary: "Initial spec",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-ella",
        files: [doc],
        idempotencyKey: "k_retry_1",
      });
      expect(second.deduplicated).toBe(true);
      expect(second.artifact.ref).toBe("A1");
      expect(second.artifact.threadId).toBe("msg_board_card_1");
      expect(second.revision.cardPosted).toBe(true);
      expect(postAttempts).toBe(2);

      // Third retry after card is already posted -> MUST NOT double-post to Board!
      const third = await daemon.publishArtifact({
        title: "Spec",
        summary: "Initial spec",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-ella",
        files: [doc],
        idempotencyKey: "k_retry_1",
      });
      expect(third.deduplicated).toBe(true);
      expect(postAttempts).toBe(2);
    } finally {
      await daemon.shutdown();
    }
  });

  it("refuses HTML parent-folder asset references at publish time (review 476 #3) and rejects foreign Host headers (review 476 #4)", async () => {
    const home = tempDir("hq2-art-sec-");
    const work = tempDir("hq2-art-sec-work-");
    const subDir = join(work, "nested");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(work, "secret.js"), "console.log('parent');", "utf8");
    const escapingHtml = join(subDir, "page.html");
    writeFileSync(escapingHtml, '<script src="../secret.js"></script>', "utf8");

    const store = new ArtifactStore(home);
    expect(() =>
      store.publish({
        title: "Escaping HTML",
        summary: "Should fail",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "ella",
        files: [escapingHtml],
      }),
    ).toThrow(/escapes the HTML file's directory/i);

    // Valid artifact + foreign Host header check on ArtifactBrowserServer
    const goodHtml = join(subDir, "good.html");
    writeFileSync(goodHtml, "<h1>Safe</h1>", "utf8");
    store.publish({
      title: "Safe HTML",
      summary: "OK",
      conversationId: "team:t1",
      channel: "hq/alpha",
      author: "ella",
      files: [goodHtml],
    });
    const server = new ArtifactBrowserServer(store, {
      onAnnotate: async () => ({ ok: false, error: "noop" }),
    });
    const { port } = await server.ensureStarted();
    try {
      // Raw HTTP request with foreign Host header (DNS rebinding simulation) MUST get 403 on viewer & API!
      const rawHttp = (path: string, hostHeader: string) =>
        new Promise<string>((resolveHttp, rejectHttp) => {
          const sock = createConnection(port, "127.0.0.1", () => {
            sock.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
          });
          let data = "";
          sock.on("data", (d) => (data += d.toString("utf8")));
          sock.on("end", () => resolveHttp(data));
          sock.on("error", rejectHttp);
        });

      const evilViewer = await rawHttp("/a/A1/1", `evil.example:${port}`);
      expect(evilViewer).toMatch(/^HTTP\/1\.1 403 /);
      expect(evilViewer).not.toContain(server.csrfToken);

      const evilApi = await rawHttp("/api/artifact/A1/1", `evil.example:${port}`);
      expect(evilApi).toMatch(/^HTTP\/1\.1 403 /);

      const validViewer = await rawHttp("/a/A1/1", `127.0.0.1:${port}`);
      expect(validViewer).toMatch(/^HTTP\/1\.1 200 /);
    } finally {
      await server.close();
    }
  });

  it("opens and annotates colliding remote artifacts (builder:A1@1) via the desk's own local loopback server (review 484 #3)", async () => {
    const deskHome = tempDir("hq2-art-desk-");
    const builderHome = tempDir("hq2-art-builder-");
    const work = tempDir("hq2-art-fed-work-");

    const desk = new Hq2Daemon({
      hq2Home: deskHome,
      hostAlias: "local",
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const builder = new Hq2Daemon({
      hq2Home: builderHome,
      hostAlias: "builder",
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    try {
      const deskDoc = join(work, "desk.md");
      const builderDoc = join(work, "builder.md");
      writeFileSync(deskDoc, "# Desk Study\n\nDesk only content.\n", "utf8");
      writeFileSync(builderDoc, "# Builder Study\n\n1. First step\n2. Second step\n\nBuilder only content.\n", "utf8");

      const dPub = await desk.publishArtifact({
        title: "Desk study",
        summary: "Desk summary",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "ella",
        files: [deskDoc],
      });
      const bPub = await builder.publishArtifact({
        title: "Builder study",
        summary: "Builder summary",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "parker",
        files: [builderDoc],
      });
      expect(dPub.artifact.ref).toBe("A1");
      expect(bPub.artifact.ref).toBe("A1");

      // Connect Desk -> Builder proxy stub forwarding real artifact RPCs
      (desk as unknown as {
        remoteProxies: Map<string, { state: { status: string }; call: (m: string, p: Record<string, unknown>) => Promise<unknown>; dispose: () => void }>;
      }).remoteProxies.set("builder", {
        state: { status: "connected" },
        call: async (method, params) => {
          if (method === "artifact.read") return builder.readArtifactWithFederation(String(params.ref));
          if (method === "artifact.list") return builder.listArtifactsWithFederation(params.conversationId as string | undefined);
          if (method === "artifact.annotate") return builder.annotateArtifact(params as never);
          if (method === "artifact.readRaw") {
            return builder.readArtifactRawFile(String(params.ref), Number(params.revision), String(params.relPath));
          }
          throw new Error(`unexpected ${method}`);
        },
        dispose: () => {},
      });

      // Opening `builder:A1@1` on Desk returns Desk's OWN loopback URL (not Builder's port!)
      const opened = await desk.openArtifactUrl("builder:A1@1");
      expect(opened.ref).toBe("builder:A1@1");
      expect(opened.url).toContain("/a/builder%3AA1/1");

      // Browser HTML viewer's Post MUST go to `builder:A1` (its displayRef), NOT the bare local `A1`
      // (review 492 #2). Run the page's real script, type a note and click Post, then check where the
      // note actually landed: on Builder, never on Desk's own colliding A1.
      const viewer = new ReviewPageHarness(new URL(opened.url).origin, opened.url);
      const pageHtml = await viewer.start();
      viewer.el("note-input").value = "Posted from the Desk viewer";
      await viewer.click("submit-note");
      await viewer.settle();
      expect(viewer.annotatePosts().map((f) => f.url)).toEqual(["/api/artifact/builder%3AA1/1/annotate"]);
      expect(viewer.status()).toContain("Annotation posted on A1@1");
      const builderNotes = builder.artifactStore.read("A1@1").annotations;
      expect(builderNotes.map((a) => a.text)).toEqual(["Posted from the Desk viewer"]);
      expect(desk.artifactStore.read("A1@1").annotations).toHaveLength(0);

      // Fetching Desk's own local API for `builder:A1` returns Builder's document (NOT Desk's!)
      const apiUrl = opened.url.replace("/a/builder%3AA1/1", "/api/artifact/builder%3AA1/1");
      const apiRes = await fetch(apiUrl);
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as {
        displayRef: string;
        artifact: { title: string };
        partContents: Record<string, string>;
      };
      expect(apiJson.displayRef).toBe("builder:A1");
      expect(apiJson.artifact.title).toBe("Builder study");
      expect(apiJson.partContents["builder.md"]).toContain("Builder only content.");

      // Annotating `builder:A1@1` through Desk's HTTP API forwards ONLY to Builder (review 492 #2)!
      const postUrl = opened.url.replace("/a/builder%3AA1/1", "/api/artifact/builder%3AA1/1/annotate");
      const tokenMatch = pageHtml.match(/const HQ2_TOKEN = "([a-f0-9]+)"/);
      expect(tokenMatch?.[1]).toBeTruthy();
      const postRes = await fetch(postUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(opened.url).origin,
          "x-hq2-token": tokenMatch![1]!,
        },
        body: JSON.stringify({
          part: "builder.md",
          quote: "Builder only content.",
          text: "Looks great on builder!",
        }),
      });
      expect(postRes.status).toBe(201);
      expect(builder.artifactStore.read("A1@1").annotations).toHaveLength(2);
      expect(desk.artifactStore.read("A1@1").annotations).toHaveLength(0);
    } finally {
      await desk.shutdown();
      await builder.shutdown();
    }
  });

  it("retains remote host alias on open and Post when Desk store is empty and Builder uses default hostAlias (review 500 #1)", async () => {
    const deskHome = tempDir("hq2-art-empty-desk-");
    const builderHome = tempDir("hq2-art-only-builder-");
    const work = tempDir("hq2-art-only-work-");

    // Both daemons use default hostAlias ("local") — Desk has ZERO local artifacts!
    const desk = new Hq2Daemon({
      hq2Home: deskHome,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    const builder = new Hq2Daemon({
      hq2Home: builderHome,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });

    try {
      const builderDoc = join(work, "only-builder.md");
      writeFileSync(builderDoc, "# Remote Only Study\n\nExclusive builder paragraph.\n", "utf8");
      const bPub = await builder.publishArtifact({
        title: "Remote only study",
        summary: "Published only on builder",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "parker",
        files: [builderDoc],
      });
      expect(bPub.artifact.ref).toBe("A1");

      (desk as unknown as {
        remoteProxies: Map<string, { state: { status: string }; call: (m: string, p: Record<string, unknown>) => Promise<unknown>; dispose: () => void }>;
      }).remoteProxies.set("builder", {
        state: { status: "connected" },
        call: async (method, params) => {
          if (method === "artifact.read") return builder.readArtifactWithFederation(String(params.ref));
          if (method === "artifact.list") return builder.listArtifactsWithFederation(params.conversationId as string | undefined);
          if (method === "artifact.annotate") return builder.annotateArtifact(params as never);
          throw new Error(`unexpected ${method}`);
        },
        dispose: () => {},
      });

      // Even with zero collision on Desk, federated list MUST keep `builder:A1`!
      const listed = await desk.listArtifactsWithFederation();
      expect(listed).toHaveLength(1);
      expect(listed[0]!.ref).toBe("builder:A1");
      expect(listed[0]!.originHost).toBe("builder");

      // Opening bare "A1" (or "builder:A1") on Desk MUST produce `/a/builder%3AA1/1`, NOT `/a/A1/1`!
      const opened = await desk.openArtifactUrl("A1");
      expect(opened.ref).toBe("builder:A1@1");
      expect(opened.url).toContain("/a/builder%3AA1/1");

      const pageHtml = await (await fetch(opened.url)).text();
      const tokenMatch = pageHtml.match(/const HQ2_TOKEN = "([a-f0-9]+)"/);
      expect(tokenMatch?.[1]).toBeTruthy();

      // Viewer Post submits to `/api/artifact/builder%3AA1/1/annotate` and stores 1 annotation on Builder!
      const postUrl = opened.url.replace("/a/builder%3AA1/1", "/api/artifact/builder%3AA1/1/annotate");
      const postRes = await fetch(postUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(opened.url).origin,
          "x-hq2-token": tokenMatch![1]!,
        },
        body: JSON.stringify({
          part: "only-builder.md",
          quote: "Exclusive builder paragraph.",
          text: "Remote-only annotation succeeded!",
        }),
      });
      expect(postRes.status).toBe(201);
      expect(builder.artifactStore.read("A1@1").annotations).toHaveLength(1);
    } finally {
      await desk.shutdown();
      await builder.shutdown();
    }
  });

  it("validates every fenced `hq2 artifact` CLI example in docs/artifacts.md against supported flags (review 521)", () => {
    const docPath = resolve(process.cwd(), "docs/artifacts.md");
    const md = readFileSync(docPath, "utf8");
    const fencedBlocks = [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    expect(fencedBlocks.length).toBeGreaterThan(0);

    const allowedFlags: Record<string, Set<string>> = {
      publish: new Set([
        "title",
        "summary",
        "revise",
        "file",
        "link",
        "text",
        "diff",
        "repo",
        "walkthrough",
        "to",
        "thread",
        "idempotency-key",
        "json",
      ]),
      annotate: new Set(["part", "quote", "occurrence", "idempotency-key"]),
      read: new Set(["json"]),
      list: new Set(["to", "json"]),
      ls: new Set(["to", "json"]),
      open: new Set([]),
    };
    const booleanFlags = new Set(["json"]);

    const commands: string[] = [];
    for (const block of fencedBlocks) {
      const joined = block.replace(/\\\r?\n/g, " ");
      for (const rawLine of joined.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith("hq2 artifact ")) commands.push(line);
      }
    }
    expect(commands.length).toBeGreaterThanOrEqual(5);

    for (const cmd of commands) {
      // Tokenize respecting double-quoted strings
      const tokens = [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
        (m) => m[1] ?? m[2] ?? m[3] ?? "",
      );
      expect(tokens[0]).toBe("hq2");
      expect(tokens[1]).toBe("artifact");
      const sub = tokens[2]!;
      const allowed = allowedFlags[sub];
      expect(allowed, `Unsupported subcommand "${sub}" in: ${cmd}`).toBeDefined();

      const positionals: string[] = [];
      for (let i = 3; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok.startsWith("--")) {
          const flagName = tok.slice(2);
          expect(allowed!.has(flagName), `Unknown flag "--${flagName}" in: ${cmd}`).toBe(true);
          if (!booleanFlags.has(flagName)) i += 1;
        } else {
          positionals.push(tok);
        }
      }
      if (sub === "annotate") {
        expect(positionals.length, `annotate example must have <ref> and positional comment: ${cmd}`).toBeGreaterThanOrEqual(2);
      }
      if (sub === "read" || sub === "open") {
        expect(positionals.length, `${sub} example must have <ref>: ${cmd}`).toBeGreaterThanOrEqual(1);
      }
    }
  });
});
