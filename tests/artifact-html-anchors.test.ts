import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANCHOR_LIMITS,
  ArtifactBrowserServer,
  RAW_ARTIFACT_CSP,
  createAnchorMessageValidator,
  injectAnchorReporter,
} from "../src/daemon/artifact-server.js";
import { ArtifactStore } from "../src/daemon/artifacts.js";
import { Hq2Daemon } from "../src/daemon/index.js";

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
