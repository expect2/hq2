import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANCHOR_LIMITS,
  ANCHOR_REPORTER_JS,
  ArtifactBrowserServer,
  RAW_ARTIFACT_CSP,
  createAnchorMessageValidator,
  createProposalGuard,
  injectAnchorReporter,
} from "../src/daemon/artifact-server.js";
import { ArtifactStore } from "../src/daemon/artifacts.js";
import { Hq2Daemon } from "../src/daemon/index.js";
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

const PAGE_HTML =
  "<!doctype html><html><head><link rel=\"stylesheet\" href=\"./demo.css\"></head><body>\n" +
  "<section id=\"pricing\"><p>Hello <b>bold</b> world</p>\n<p>Plan price</p>\n<p>Plan price</p></section>\n" +
  "</body></html>\n";

function publishHtmlArtifact(store: ArtifactStore) {
  const work = tempDir("hq2-anchor-work-");
  const htmlFile = join(work, "demo.html");
  const cssFile = join(work, "demo.css");
  writeFileSync(htmlFile, PAGE_HTML, "utf8");
  writeFileSync(cssFile, "p { color: #ededf0; }", "utf8");
  const pub = store.publish({
    title: "Interactive pricing page",
    summary: "Preview",
    conversationId: "team:alpha",
    channel: "hq/alpha",
    author: "alpha-neon",
    files: [htmlFile, cssFile],
  });
  const htmlPart = pub.revision.parts.find((p) => p.kind === "html")!;
  const cssPart = pub.revision.parts.find((p) => p.name === "demo.css")!;
  return { htmlPath: htmlPart.storedRelPath!, cssPath: cssPart.storedRelPath! };
}

function startServer(store: ArtifactStore) {
  return new ArtifactBrowserServer(store, {
    onAnnotate: async (params) => {
      try {
        const res = store.annotate(params);
        if (!res.ok) return { ok: false, error: "ambiguous" };
        return { ok: true, annotation: res.annotation };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });
}

describe("HTML artifact element/selection anchors", () => {
  it("injects the anchor reporter only into the review frame's HTML and keeps the raw CSP", async () => {
    const store = new ArtifactStore(tempDir("hq2-anchor-home-"));
    const { htmlPath, cssPath } = publishHtmlArtifact(store);
    const server = startServer(store);
    try {
      const { baseUrl } = await server.ensureStarted();

      // Plain /raw/ (e.g. opened directly or as a download) stays byte-for-byte as stored
      const plain = await fetch(`${baseUrl}/raw/A1/1/${htmlPath}`);
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-security-policy")).toBe(RAW_ARTIFACT_CSP);
      expect(await plain.text()).toBe(PAGE_HTML);

      // The review frame route gets the reporter, before </body>, with the SAME CSP and no long-lived cache
      const framed = await fetch(`${baseUrl}/raw/A1/1/${htmlPath}?hq2-review=1`);
      expect(framed.status).toBe(200);
      const csp = framed.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(RAW_ARTIFACT_CSP);
      expect(csp).toContain("sandbox allow-scripts");
      expect(csp).toContain("connect-src 'none'");
      expect(csp).not.toContain("allow-same-origin");
      expect(framed.headers.get("cache-control")).toBe("no-store");
      const framedHtml = await framed.text();
      expect(framedHtml).toContain("data-hq2-anchor-reporter");
      expect(framedHtml).toContain("hq2-anchor");
      expect(framedHtml.indexOf("data-hq2-anchor-reporter")).toBeLessThan(framedHtml.lastIndexOf("</body>"));
      expect(framedHtml.startsWith(PAGE_HTML.slice(0, PAGE_HTML.indexOf("</body>")))).toBe(true);

      // Non-HTML assets are never touched, even with the flag
      const css = await fetch(`${baseUrl}/raw/A1/1/${cssPath}?hq2-review=1`);
      expect(await css.text()).toBe("p { color: #ededf0; }");
      expect(css.headers.get("content-security-policy")).toBe(RAW_ARTIFACT_CSP);

      // The wrapper frames the part with allow-scripts only and asks for the reporter
      const page = await (await fetch(`${baseUrl}/a/A1/1?part=demo.html`)).text();
      const sandboxes = [...page.matchAll(/<iframe class="html-preview" sandbox="([^"]*)"/g)].map((m) => m[1]);
      expect(sandboxes).toEqual(["allow-scripts"]);
      expect(page).toContain("?hq2-review=1");
      expect(page).toContain("function hq2ValidateAnchorMessage");
      // The CSRF token is never sent into the framed document
      expect(framedHtml).not.toContain(server.csrfToken);
    } finally {
      await server.close();
    }
  });

  it("appends the reporter when the document has no </body>", () => {
    const out = injectAnchorReporter("<p>fragment</p>");
    expect(out.startsWith("<p>fragment</p><script data-hq2-anchor-reporter>")).toBe(true);
    expect(out.endsWith("</script>")).toBe(true);
    // The reporter must never close its own script element early
    expect(out.match(/<\/script>/gi)).toHaveLength(1);
  });

  it("accepts anchor messages only from the artifact frame and rejects oversize or malformed fields", () => {
    const validate = createAnchorMessageValidator();
    const frameWin = { name: "frame" };
    const otherWin = { name: "other" };
    const good = {
      type: "hq2-anchor",
      quote: "  Plan price  ",
      prefix: "Hello bold world\n",
      suffix: "\nPlan price",
      elementPath: "#pricing > p:nth-of-type(2)",
      elementId: "pricing",
      renderedOccurrence: 1,
      renderedTotal: 2,
    };

    expect(validate({ source: frameWin, data: good }, frameWin)).toEqual({
      quote: "Plan price",
      prefix: "Hello bold world\n",
      suffix: "\nPlan price",
      elementPath: "#pricing > p:nth-of-type(2)",
      elementId: "pricing",
      renderedOccurrence: 1,
      renderedTotal: 2,
    });
    // Element-only anchors (Alt-click on an image) are fine
    expect(validate({ source: frameWin, data: { type: "hq2-anchor", elementPath: "body > img:nth-of-type(1)" } }, frameWin))
      .toEqual({ elementPath: "body > img:nth-of-type(1)" });

    // Wrong sender: another window, the parent itself, or no frame at all
    expect(validate({ source: otherWin, data: good }, frameWin)).toBeNull();
    expect(validate({ source: undefined, data: good }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: good }, null)).toBeNull();

    // Wrong shape
    expect(validate({ source: frameWin, data: { ...good, type: "hq2-highlight" } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: "hq2-anchor" }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: [good] }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { type: "hq2-anchor", quote: "   " } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, quote: 42 } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, renderedOccurrence: 1.5 } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, renderedTotal: -1 } }, frameWin)).toBeNull();

    // Oversize fields are rejected outright, never silently accepted
    const over = (n: number) => "x".repeat(n + 1);
    expect(validate({ source: frameWin, data: { ...good, quote: over(ANCHOR_LIMITS.quote) } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, prefix: over(ANCHOR_LIMITS.prefix) } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, suffix: over(ANCHOR_LIMITS.suffix) } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, elementPath: over(ANCHOR_LIMITS.elementPath) } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, elementId: over(ANCHOR_LIMITS.elementId) } }, frameWin)).toBeNull();
    expect(validate({ source: frameWin, data: { ...good, renderedTotal: ANCHOR_LIMITS.count + 1 } }, frameWin)).toBeNull();
    // At the limit is fine
    expect(validate({ source: frameWin, data: { ...good, quote: "q".repeat(ANCHOR_LIMITS.quote) } }, frameWin)).not.toBeNull();
  });

  it("treats frame messages as proposals bound to the frame, part, revision and host on screen", () => {
    const guard = createProposalGuard();
    const frameWin = { name: "frame-window" };
    const frame = { contentWindow: frameWin };
    const binding = {
      id: 1,
      frame,
      src: "/raw/A1/1/parts/html-0/demo.html?hq2-review=1",
      part: "demo.html",
      revisionNumber: 1,
      revisionRef: "A1@1",
      displayRef: "A1",
      loaded: true,
      navigated: false,
    };
    const ok = {
      binding,
      frame,
      frameSrc: binding.src,
      eventSource: frameWin,
      current: { part: "demo.html", revisionNumber: 1, displayRef: "A1" },
      annotateMode: true,
      activeElement: frame,
    };
    expect(guard(ok)).toBeNull();

    // Not the bound frame / not loaded yet / navigated away since it loaded
    expect(guard({ ...ok, binding: null })).toBe("no-bound-frame");
    expect(guard({ ...ok, frame: { contentWindow: frameWin } })).toBe("no-bound-frame");
    expect(guard({ ...ok, binding: { ...binding, loaded: false } })).toBe("frame-not-loaded");
    expect(guard({ ...ok, binding: { ...binding, navigated: true } })).toBe("frame-navigated");
    // Sent by another window (a nested frame, a popup, the page itself)
    expect(guard({ ...ok, eventSource: { name: "other" } })).toBe("wrong-source");
    expect(guard({ ...ok, frameSrc: "/raw/A1/1/parts/html-0/other.html?hq2-review=1" })).toBe("frame-src-changed");
    // The view moved on since the frame loaded: part, revision or host changed
    expect(guard({ ...ok, current: { ...ok.current, part: "notes.md" } })).toBe("part-changed");
    expect(guard({ ...ok, current: { ...ok.current, revisionNumber: 2 } })).toBe("revision-changed");
    expect(guard({ ...ok, current: { ...ok.current, displayRef: "builder:A1" } })).toBe("host-changed");
    // Annotate mode off, or the reviewer is not interacting with the frame (e.g. typing in the editor)
    expect(guard({ ...ok, annotateMode: false })).toBe("not-annotating");
    expect(guard({ ...ok, activeElement: { tagName: "TEXTAREA" } })).toBe("frame-not-focused");
  });

  it("keeps the write token in the parent page only and never lets a frame message save", async () => {
    const store = new ArtifactStore(tempDir("hq2-anchor-home-"));
    const { htmlPath } = publishHtmlArtifact(store);
    const server = startServer(store);
    try {
      const { baseUrl } = await server.ensureStarted();
      const page = await (await fetch(`${baseUrl}/a/A1/1?part=demo.html`)).text();
      const script = page.slice(page.indexOf("<script>"), page.lastIndexOf("</script>"));
      // Token: declared once, used once as the POST header. Never in a postMessage or the iframe src.
      expect(script.match(/HQ2_TOKEN/g)).toHaveLength(2);
      expect(script).toContain('"X-Hq2-Token": HQ2_TOKEN');
      expect(script.match(new RegExp(server.csrfToken, "g"))).toHaveLength(1);
      // The only write path is the Post button handler; the message listener has no fetch.
      expect(script.match(/\/annotate"/g)).toHaveLength(1);
      const listener = script.slice(script.indexOf('window.addEventListener("message"'));
      expect(listener.slice(0, listener.indexOf("\n});"))).not.toMatch(/fetch\(|submit-note"\)\.click|HQ2_TOKEN/);
      // Proposals from a switched part/revision are dropped
      expect(script).toContain('clearProposal("Proposed selection cleared: part changed.")');
      expect(script).toContain('clearProposal("Proposed selection cleared: revision changed.")');
      // Framed document never sees the token
      const framed = await (await fetch(`${baseUrl}/raw/A1/1/${htmlPath}?hq2-review=1`)).text();
      expect(framed).not.toContain(server.csrfToken);
      expect(framed).not.toMatch(/hq2-token|HQ2_TOKEN|\/api\//i);
    } finally {
      await server.close();
    }
  });

  it("persists HTML annotations with quote, occurrence and element path through the review API", async () => {
    const home = tempDir("hq2-anchor-home-");
    const store = new ArtifactStore(home);
    publishHtmlArtifact(store);
    const server = startServer(store);
    try {
      const { baseUrl } = await server.ensureStarted();
      const post = (body: Record<string, unknown>) =>
        fetch(`${baseUrl}/api/artifact/A1/1/annotate`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: baseUrl, "x-hq2-token": server.csrfToken },
          body: JSON.stringify(body),
        });

      // Quote found verbatim in the HTML source -> stored with its source occurrence AND the element path
      const exact = await post({
        part: "demo.html",
        quote: "Plan price",
        occurrence: 2,
        elementPath: "#pricing > p:nth-of-type(3)",
        text: "Second price is stale",
      });
      expect(exact.status).toBe(201);

      // Rendered quote that spans tags (not in the source verbatim) -> kept, pinned by the element path
      const spanning = await post({
        part: "demo.html",
        quote: "Hello bold world",
        elementPath: "#pricing > p:nth-of-type(1)",
        text: "Too shouty",
      });
      expect(spanning.status).toBe(201);

      // Element-only anchor (Alt-click)
      const elementOnly = await post({ part: "demo.html", elementPath: "#pricing", text: "Whole block" });
      expect(elementOnly.status).toBe(201);

      // Without an element path the old strict rule still applies
      const strict = await post({ part: "demo.html", quote: "Hello bold world", text: "nope" });
      expect(strict.status).toBe(400);

      // Oversize / malformed element paths are refused
      const oversize = await post({ part: "demo.html", elementPath: "p".repeat(ANCHOR_LIMITS.elementPath + 1), text: "x" });
      expect(oversize.status).toBe(400);
      const malformed = await post({ part: "demo.html", elementPath: 7, text: "x" });
      expect(malformed.status).toBe(400);

      // Re-read from disk with a fresh store: anchors survive
      const anns = new ArtifactStore(home).read("A1@1").annotations;
      expect(anns).toHaveLength(3);
      expect(anns[0]!.anchor).toMatchObject({
        part: "demo.html",
        quote: "Plan price",
        occurrence: 2,
        elementPath: "#pricing > p:nth-of-type(3)",
      });
      expect(anns[0]!.anchor.startLine).toBe(4);
      expect(anns[1]!.anchor).toEqual({
        part: "demo.html",
        quote: "Hello bold world",
        elementPath: "#pricing > p:nth-of-type(1)",
      });
      expect(anns[2]!.anchor).toEqual({ part: "demo.html", elementPath: "#pricing" });
    } finally {
      await server.close();
    }
  });

  it("opens an HTML Preview in the trusted review page focused on that part", async () => {
    const home = tempDir("hq2-anchor-daemon-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      publishHtmlArtifact(daemon.artifactStore);
      const opened = await daemon.openArtifactUrl("A1", 1, { view: "preview", target: "demo.html" });
      expect(opened.usedIde2).toBe(false);
      const url = new URL(opened.url);
      expect(url.pathname).toBe("/a/A1/1");
      expect(url.searchParams.get("part")).toBe("demo.html");
      expect(opened.url).not.toContain("/raw/");
      const page = await (await fetch(opened.url)).text();
      expect(page).toContain('sandbox="allow-scripts"');

      // Reopening a note anchored inside the HTML part (e.g. from its thread reply) lands on the same
      // review page with the note id, so the page highlights its element
      const ann = daemon.artifactStore.annotate({
        revisionRef: "A1@1",
        author: "you",
        text: "Too shouty",
        part: "demo.html",
        quote: "Hello bold world",
        elementPath: "#pricing > p:nth-of-type(1)",
      });
      expect(ann.ok).toBe(true);
      const noteId = ann.ok ? ann.annotation.id : "";
      const reopened = new URL((await daemon.openArtifactUrl("A1", 1, { noteId })).url);
      expect(reopened.pathname).toBe("/a/A1/1");
      expect(reopened.searchParams.get("part")).toBe("demo.html");
      expect(reopened.searchParams.get("note")).toBe(noteId);
    } finally {
      await daemon.shutdown();
    }
  });
});

/**
 * Astra's requirements, exercised against the review page's REAL script (fake DOM, real server).
 * A message from the iframe is only a proposed anchor; only the parent's Post button saves.
 */
describe("review page: proposed in-page anchors (real page script)", () => {
  const ANCHOR = {
    type: "hq2-anchor",
    quote: "Plan price",
    prefix: "Hello bold world\n",
    suffix: "\n",
    elementPath: "#pricing > p:nth-of-type(2)",
    renderedOccurrence: 1,
    renderedTotal: 2,
  };

  async function openReview(query = "?part=demo.html") {
    const home = tempDir("hq2-anchor-page-");
    const store = new ArtifactStore(home);
    const work = tempDir("hq2-anchor-page-work-");
    writeFileSync(join(work, "demo.html"), PAGE_HTML, "utf8");
    writeFileSync(join(work, "demo.css"), "p { color: #ededf0; }", "utf8");
    writeFileSync(join(work, "notes.md"), "# Notes\n\nPlain notes.\n", "utf8");
    const files = [join(work, "demo.html"), join(work, "demo.css"), join(work, "notes.md")];
    const base = { title: "Pricing", conversationId: "team:alpha", channel: "hq/alpha", author: "alpha-neon", files };
    store.publish({ ...base, summary: "v1" });
    store.publish({ ...base, summary: "v2", revise: "A1@1" });
    const server = startServer(store);
    const { baseUrl } = await server.ensureStarted();
    const page = new ReviewPageHarness(baseUrl, `${baseUrl}/a/A1/1${query}`);
    await page.start();
    return { store, server, baseUrl, page };
  }

  /** Annotate mode on, the iframe has loaded and the reviewer clicked into it. */
  function readyFrame(page: ReviewPageHarness) {
    if (!page.el("annotate-toggle").textContent.startsWith("Annotating")) page.click("annotate-toggle");
    page.loadFrame();
    page.focusFrame();
  }

  it("binds a proposal to the frame, part, revision and host recorded at the iframe's load", async () => {
    const { server, page } = await openReview();
    try {
      page.click("annotate-toggle");
      const f1 = page.frame()!;
      expect(f1.getAttribute("sandbox")).toBe("allow-scripts");

      // Bound but not loaded yet -> ignored (see the dedicated test below)
      page.focusFrame();
      page.postFromFrame(ANCHOR);
      expect(page.label()).not.toContain("Proposed");

      // Loaded and focused -> proposal bound to demo.html @1 on the local host
      page.loadFrame();
      page.postFromFrame(ANCHOR);
      expect(page.label()).toBe("Proposed anchor on A1@1 · “Plan price” in demo.html · #pricing > p:nth-of-type(2)");
      page.click("clear-quote");

      // Wrong sender (another window), or the reviewer is not interacting with the frame -> ignored
      page.postFromFrame(ANCHOR, page.newFrameWindow());
      expect(page.label()).not.toContain("Proposed");
      page.el("note-input").focus();
      page.postFromFrame(ANCHOR);
      expect(page.label()).not.toContain("Proposed");

      // Switch to @2: the old frame is no longer the bound one, even after it (re)loads
      page.clickButton("revs", "@2");
      await page.settle();
      const f2 = page.frame()!;
      expect(f2).not.toBe(f1);
      expect(f2.getAttribute("src")).toContain("/raw/A1/2/");
      page.loadFrame(f1);
      page.focusFrame(f1);
      page.postFromFrame(ANCHOR, f1.contentWindow);
      expect(page.label()).not.toContain("Proposed");

      // The new frame, once loaded, proposes against @2
      page.loadFrame(f2);
      page.focusFrame(f2);
      page.postFromFrame(ANCHOR, f2.contentWindow);
      expect(page.label()).toContain("Proposed anchor on A1@2");

      // Malformed or oversize fields from the bound frame are still rejected
      page.click("clear-quote");
      page.postFromFrame({ ...ANCHOR, quote: "x".repeat(ANCHOR_LIMITS.quote + 1) }, f2.contentWindow);
      expect(page.label()).not.toContain("Proposed");
    } finally {
      await server.close();
    }
  });

  it("rejects a message that arrives before the frame's first load, even from the bound, focused frame", async () => {
    const { server, store, page } = await openReview();
    try {
      page.click("annotate-toggle");
      expect(page.el("annotate-toggle").textContent).toMatch(/^Annotating/);
      const frame = page.frame()!;
      // Everything else a valid proposal needs is in place: right sender, focus, annotate mode on.
      page.focusFrame(frame);
      page.postFromFrame(ANCHOR, frame.contentWindow);
      page.postFromFrame({ ...ANCHOR, quote: "Hello" }, frame.contentWindow);
      expect(page.label()).toBe("Annotate A1@1 · whole part (demo.html)");
      expect(page.status()).not.toContain("Proposed anchor");

      // Posting now saves a whole-part note: the pre-load message left no anchor behind.
      page.el("note-input").value = "Whole-part note";
      await page.click("submit-note");
      await page.settle();
      expect(JSON.parse(page.annotatePosts()[0]!.body!)).toEqual({ part: "demo.html", text: "Whole-part note" });
      expect(store.read("A1@1").annotations[0]!.anchor).toEqual({ part: "demo.html" });

      // The same message after the first load is accepted, so the load state was the only reason.
      page.loadFrame(frame);
      page.focusFrame(frame);
      page.postFromFrame(ANCHOR, frame.contentWindow);
      expect(page.label()).toContain("Proposed anchor on A1@1");
    } finally {
      await server.close();
    }
  });

  it("clears a pending proposal on part switch, revision switch and iframe reload", async () => {
    const { server, page } = await openReview();
    try {
      // Part switch
      readyFrame(page);
      page.postFromFrame(ANCHOR);
      expect(page.label()).toContain("Proposed anchor");
      page.clickButton("part-tabs", "notes.md");
      expect(page.label()).toBe("Annotate A1@1 · whole part (notes.md)");
      expect(page.status()).toBe("Proposed selection cleared: part changed.");

      // Revision switch: cleared immediately, before the new revision has even loaded
      page.clickButton("part-tabs", "demo.html");
      readyFrame(page);
      page.postFromFrame(ANCHOR);
      expect(page.label()).toContain("Proposed anchor on A1@1");
      page.clickButton("revs", "@2");
      expect(page.label()).not.toContain("Proposed");
      expect(page.status()).toBe("Proposed selection cleared: revision changed.");
      await page.settle();
      expect(page.label()).toBe("Annotate A1@2 · whole part (demo.html)");

      // Iframe reload/navigation: cleared, and that frame stops proposing until the part is reopened
      readyFrame(page);
      page.postFromFrame(ANCHOR);
      expect(page.label()).toContain("Proposed anchor on A1@2");
      page.loadFrame();
      expect(page.label()).not.toContain("Proposed");
      expect(page.status()).toContain("reloaded or navigated");
      page.focusFrame();
      page.postFromFrame(ANCHOR);
      expect(page.label()).not.toContain("Proposed");
      // Reopening the part tab creates and binds a fresh frame
      const stale = page.frame();
      page.clickButton("part-tabs", "demo.html");
      expect(page.frame()).not.toBe(stale);
      page.loadFrame();
      page.focusFrame();
      page.postFromFrame(ANCHOR);
      expect(page.label()).toContain("Proposed anchor on A1@2");

      // A typed draft is kept when its proposal is cleared (only the anchor goes)
      page.el("note-input").value = "my draft";
      page.clickButton("part-tabs", "notes.md");
      expect(page.el("note-input").value).toBe("my draft");
      expect(page.label()).not.toContain("Proposed");
    } finally {
      await server.close();
    }
  });

  it("saves only when the parent's Post button is clicked; no iframe message can trigger a save", async () => {
    const { server, store, page } = await openReview();
    try {
      readyFrame(page);
      page.el("note-input").value = "Second price is stale";
      // A barrage of messages, including ones shaped like save requests, with a note already typed
      const hostile = [
        ANCHOR,
        { ...ANCHOR, text: "injected", submit: true },
        { type: "hq2-submit", text: "injected" },
        { type: "hq2-post" },
        { type: "hq2-anchor", quote: "Plan price", autoPost: true },
        { type: "hq2-highlight-result", found: false },
        { type: "hq2-annotate-mode", on: false },
      ];
      for (const msg of hostile) page.postFromFrame(msg);
      page.postFromFrame(ANCHOR, page.newFrameWindow());
      await page.settle();
      expect(page.annotatePosts()).toHaveLength(0);
      expect(store.read("A1@1").annotations).toHaveLength(0);
      // The last valid proposal is what the editor shows; the typed note is untouched
      expect(page.label()).toContain("Proposed anchor on A1@1 · “Plan price”");
      expect(page.el("note-input").value).toBe("Second price is stale");

      // The reviewer clicks Post -> exactly one save, with the proposed anchor
      await page.click("submit-note");
      await page.settle();
      const posts = page.annotatePosts();
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe("/api/artifact/A1/1/annotate");
      expect(JSON.parse(posts[0]!.body!)).toEqual({
        part: "demo.html",
        quote: "Plan price",
        occurrence: 1,
        elementPath: "#pricing > p:nth-of-type(2)",
        text: "Second price is stale",
      });
      const saved = store.read("A1@1").annotations;
      expect(saved).toHaveLength(1);
      expect(saved[0]!.anchor).toMatchObject({ part: "demo.html", quote: "Plan price", occurrence: 1, elementPath: "#pricing > p:nth-of-type(2)" });

      // Messages after the save still never save anything
      readyFrame(page);
      for (const msg of hostile) page.postFromFrame(msg);
      await page.settle();
      expect(page.annotatePosts()).toHaveLength(1);
      expect(store.read("A1@1").annotations).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("never puts the write token in the iframe URL, the injected script, or any message to the iframe", async () => {
    const first = await openReview();
    let noteId = "";
    try {
      // Make a note so the second page sends a highlight into the iframe as well
      readyFrame(first.page);
      first.page.postFromFrame(ANCHOR);
      first.page.el("note-input").value = "Check this";
      await first.page.click("submit-note");
      await first.page.settle();
      noteId = first.store.read("A1@1").annotations[0]!.id;
    } finally {
      await first.server.close();
    }

    const store = first.store;
    const server = startServer(store);
    const { baseUrl } = await server.ensureStarted();
    const page = new ReviewPageHarness(baseUrl, `${baseUrl}/a/A1/1?part=demo.html&note=${noteId}`);
    try {
      await page.start();
      readyFrame(page); // annotate mode on + load -> mode message and the note's highlight are sent
      page.click("annotate-toggle"); // and off again -> another message
      const token = server.csrfToken;

      // Messages to the iframe: only mode toggles and the highlight, none carrying the token
      const sent = page.messagesToFrames();
      expect(sent.map((m) => (m as { type: string }).type).sort()).toEqual([
        "hq2-annotate-mode",
        "hq2-annotate-mode",
        "hq2-annotate-mode",
        "hq2-highlight",
      ]);
      expect(sent).toContainEqual({ type: "hq2-highlight", quote: "Plan price", elementPath: "#pricing > p:nth-of-type(2)", occurrence: 1 });
      expect(JSON.stringify(sent)).not.toContain(token);

      // Iframe URL
      for (const frame of page.frames) {
        expect(frame.getAttribute("src")).not.toContain(token);
        expect(frame.getAttribute("src")).not.toMatch(/token|csrf/i);
        expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
      }

      // Injected script and the document the iframe actually receives
      expect(ANCHOR_REPORTER_JS).not.toMatch(/token|csrf|\/api\//i);
      const framed = await (await fetch(`${baseUrl}${page.frame()!.getAttribute("src")}`)).text();
      expect(framed).toContain("data-hq2-anchor-reporter");
      expect(framed).not.toContain(token);

      // The token is used by the parent only, as the Post request header
      page.el("note-input").value = "parent-only token";
      await page.click("submit-note");
      await page.settle();
      expect(page.annotatePosts()[0]!.headers["X-Hq2-Token"]).toBe(token);
    } finally {
      await server.close();
    }
  });
});
