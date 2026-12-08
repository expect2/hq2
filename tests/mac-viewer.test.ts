import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import {
  readOperatorViewerIde2Bin,
  readOperatorViewerSurface,
  writeOperatorViewerIde2Bin,
  writeOperatorViewerSurface,
} from "../src/daemon/viewer-pref.js";
import {
  createReviewUrlOpener,
  ensureViewerBinary,
  isLocalViewerUrl,
  MacViewer,
  resolveViewerSourcePath,
  type CompileFn,
} from "../src/tui/viewer/mac-viewer.js";

// These tests NEVER start the real hq2 viewer: every MacViewer gets a fake viewer command
// or a fake compiler that "builds" a wrapper around tests/helpers/fake-hq2-viewer.mjs.
const FAKE_VIEWER = resolve(import.meta.dirname, "helpers", "fake-hq2-viewer.mjs");
const LOCAL_URL = "http://127.0.0.1:4317/a/A1/1/read";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hq2-viewer-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeViewer(opts: { mode?: string; replyTimeoutMs?: number } = {}) {
  const dir = tempDir();
  const logPath = join(dir, "commands.jsonl");
  const viewer = new MacViewer({
    platform: "darwin",
    command: {
      cmd: process.execPath,
      args: [FAKE_VIEWER, "--log", logPath, "--mode", opts.mode ?? "ok"],
    },
    replyTimeoutMs: opts.replyTimeoutMs ?? 5000,
  });
  cleanups.push(() => viewer.shutdown(500));
  const commands = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { pid: number; cmd: string; url?: string })
      : [];
  return { viewer, commands };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("isLocalViewerUrl", () => {
  it("accepts only http on 127.0.0.1 and localhost", () => {
    expect(isLocalViewerUrl("http://127.0.0.1:4317/a/A1")).toBe(true);
    expect(isLocalViewerUrl("http://localhost:3000/review?x=1")).toBe(true);
    expect(isLocalViewerUrl("http://LOCALHOST:3000/")).toBe(true);
    expect(isLocalViewerUrl("https://127.0.0.1:4317/")).toBe(false);
    expect(isLocalViewerUrl("http://127.0.0.1.evil.com/")).toBe(false);
    expect(isLocalViewerUrl("http://localhost.evil.com/")).toBe(false);
    expect(isLocalViewerUrl("http://10.0.0.5:4317/")).toBe(false);
    expect(isLocalViewerUrl("https://github.com/org/repo/pull/1")).toBe(false);
    expect(isLocalViewerUrl("file:///etc/passwd")).toBe(false);
    expect(isLocalViewerUrl("not a url")).toBe(false);
  });
});

describe("MacViewer launcher (fake viewer)", () => {
  it("starts one viewer for many opens and speaks the JSON-lines protocol", async () => {
    const { viewer, commands } = fakeViewer();
    expect(await viewer.open(LOCAL_URL)).toEqual({ ok: true });
    expect(await viewer.open("http://localhost:9000/x")).toEqual({ ok: true });
    expect(await viewer.hide()).toEqual({ ok: true });
    expect(viewer.launches).toBe(1);
    const seen = commands();
    expect(seen.map((c) => c.cmd)).toEqual(["open", "open", "hide"]);
    expect(seen[0]!.url).toBe(LOCAL_URL);
    expect(new Set(seen.map((c) => c.pid)).size).toBe(1);
  });

  it("refuses non-local URLs without starting the viewer", async () => {
    const { viewer } = fakeViewer();
    const res = await viewer.open("https://github.com/org/repo/pull/1");
    expect(res.ok).toBe(false);
    expect(viewer.launches).toBe(0);
  });

  it("hide before any open does not start the viewer", async () => {
    const { viewer } = fakeViewer();
    expect(await viewer.hide()).toEqual({ ok: true });
    expect(viewer.launches).toBe(0);
  });

  it("restarts the viewer when it died", async () => {
    const { viewer, commands } = fakeViewer();
    await viewer.open(LOCAL_URL);
    const firstPid = viewer.pid!;
    process.kill(firstPid, "SIGKILL");
    await waitFor(() => viewer.pid === undefined);
    expect(await viewer.open(LOCAL_URL)).toEqual({ ok: true });
    expect(viewer.launches).toBe(2);
    expect(viewer.pid).not.toBe(firstPid);
    expect(new Set(commands().map((c) => c.pid)).size).toBe(2);
  });

  it("shutdown sends quit and the viewer exits", async () => {
    const { viewer, commands } = fakeViewer();
    await viewer.open(LOCAL_URL);
    const pid = viewer.pid!;
    await viewer.shutdown();
    await waitFor(() => !isAlive(pid));
    expect(commands().map((c) => c.cmd)).toContain("quit");
    // After shutdown, opens fail fast (the caller falls back to the browser).
    expect((await viewer.open(LOCAL_URL)).ok).toBe(false);
    expect(viewer.launches).toBe(1);
  });

  it("reports an error reply as a failed open", async () => {
    const { viewer } = fakeViewer({ mode: "error-open" });
    expect(await viewer.open(LOCAL_URL)).toEqual({ ok: false, error: "fake viewer refused" });
  });

  it("treats a crash as a failed open, then disables itself after repeated crashes", async () => {
    const { viewer } = fakeViewer({ mode: "crash-on-open" });
    for (let i = 0; i < 3; i++) {
      const res = await viewer.open(LOCAL_URL);
      expect(res.ok).toBe(false);
    }
    expect(viewer.launches).toBe(3);
    expect(viewer.disabled).toMatch(/stopped 3 times/);
    expect((await viewer.open(LOCAL_URL)).ok).toBe(false);
    expect(viewer.launches).toBe(3);
  });

  it("times out a silent viewer and kills it", async () => {
    const { viewer } = fakeViewer({ mode: "silent", replyTimeoutMs: 300 });
    const res = await viewer.open(LOCAL_URL);
    expect(res).toEqual({ ok: false, error: "viewer did not reply in time" });
    await waitFor(() => viewer.pid === undefined);
  });
});

describe("createReviewUrlOpener", () => {
  const LOCAL = LOCAL_URL;

  it("sends local URLs to the viewer on macOS when surface is viewer", async () => {
    const { viewer, commands } = fakeViewer();
    const browser = vi.fn(() => true);
    const open = createReviewUrlOpener({
      viewer,
      platform: "darwin",
      readSurface: () => "viewer",
      openInBrowser: browser,
    });
    expect(open(LOCAL)).toBe(true);
    await waitFor(() => commands().length === 1);
    expect(browser).not.toHaveBeenCalled();
  });

  it("falls back to the browser when the viewer refuses or crashes", async () => {
    for (const mode of ["error-open", "crash-on-open"]) {
      const { viewer } = fakeViewer({ mode });
      const browser = vi.fn(() => true);
      const open = createReviewUrlOpener({
        viewer,
        platform: "darwin",
        readSurface: () => "viewer",
        openInBrowser: browser,
      });
      expect(open(LOCAL)).toBe(true);
      await waitFor(() => browser.mock.calls.length === 1);
      expect(browser).toHaveBeenCalledWith(LOCAL);
    }
  });

  it("uses the browser for non-local URLs, surface=browser, non-macOS, or a broken pref", () => {
    const viewer = { open: vi.fn(async () => ({ ok: true as const })) };
    const browser = vi.fn(() => true);
    const base = { viewer, openInBrowser: browser };
    createReviewUrlOpener({ ...base, platform: "darwin", readSurface: () => "viewer" })(
      "https://github.com/org/repo/pull/1",
    );
    createReviewUrlOpener({ ...base, platform: "darwin", readSurface: () => "browser" })(LOCAL);
    createReviewUrlOpener({ ...base, platform: "linux", readSurface: () => "viewer" })(LOCAL);
    createReviewUrlOpener({
      ...base,
      platform: "darwin",
      readSurface: () => {
        throw new Error("boom");
      },
    })(LOCAL);
    createReviewUrlOpener({ openInBrowser: browser, platform: "darwin", readSurface: () => "viewer" })(
      LOCAL,
    );
    expect(viewer.open).not.toHaveBeenCalled();
    expect(browser).toHaveBeenCalledTimes(5);
  });
});

describe("on-demand viewer build", () => {
  /** Fake compiler: "builds" a shell wrapper that runs the fake viewer. */
  function fakeCompiler(log: string[], fail = false): CompileFn {
    return async (sourcePath, outPath) => {
      log.push(sourcePath);
      if (fail) return { ok: false, error: "swiftc: error: boom" };
      writeFileSync(outPath, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_VIEWER}" "$@"\n`, "utf8");
      return { ok: true };
    };
  }

  it("builds once, reuses the binary while the source hash matches, rebuilds on change", async () => {
    const dir = tempDir();
    const sourcePath = join(dir, "main.swift");
    const binPath = join(dir, "bin", "hq2-viewer");
    writeFileSync(sourcePath, "print(1)\n");
    const compiled: string[] = [];
    const compile = fakeCompiler(compiled);

    expect(await ensureViewerBinary({ sourcePath, binPath, compile })).toEqual({ ok: true, binPath, built: true });
    expect(statSync(binPath).mode & 0o111).not.toBe(0);
    expect(await ensureViewerBinary({ sourcePath, binPath, compile })).toEqual({ ok: true, binPath, built: false });
    writeFileSync(sourcePath, "print(2)\n");
    expect(await ensureViewerBinary({ sourcePath, binPath, compile })).toEqual({ ok: true, binPath, built: true });
    expect(compiled).toHaveLength(2);
  });

  it("reports compile failures and leaves no partial binary", async () => {
    const dir = tempDir();
    const sourcePath = join(dir, "main.swift");
    const binPath = join(dir, "bin", "hq2-viewer");
    writeFileSync(sourcePath, "print(1)\n");
    const res = await ensureViewerBinary({ sourcePath, binPath, compile: fakeCompiler([], true) });
    expect(res).toEqual({ ok: false, error: "swiftc: error: boom" });
    expect(existsSync(binPath)).toBe(false);
  });

  it("builds then launches the built viewer, and falls back to the browser when the build fails", async () => {
    const dir = tempDir();
    const sourcePath = join(dir, "main.swift");
    writeFileSync(sourcePath, "print(1)\n");

    const good = new MacViewer({
      platform: "darwin",
      hq2Home: join(dir, "home-ok"),
      sourcePath,
      compile: fakeCompiler([]),
    });
    cleanups.push(() => good.shutdown(500));
    expect(await good.open(LOCAL_URL)).toEqual({ ok: true });
    expect(existsSync(join(dir, "home-ok", "bin", "hq2-viewer"))).toBe(true);

    const compiled: string[] = [];
    const broken = new MacViewer({
      platform: "darwin",
      hq2Home: join(dir, "home-broken"),
      sourcePath,
      compile: fakeCompiler(compiled, true),
    });
    const browser = vi.fn(() => true);
    const open = createReviewUrlOpener({
      viewer: broken,
      platform: "darwin",
      readSurface: () => "viewer",
      openInBrowser: browser,
    });
    open(LOCAL_URL);
    await waitFor(() => browser.mock.calls.length === 1);
    open(LOCAL_URL);
    await waitFor(() => browser.mock.calls.length === 2);
    expect(compiled).toHaveLength(1); // a failed build is not retried in the same TUI
    expect(broken.launches).toBe(0);
    expect(broken.disabled).toContain("boom");
  });

  it("is unavailable off macOS without building", async () => {
    const compiled: string[] = [];
    const viewer = new MacViewer({ platform: "linux", compile: fakeCompiler(compiled) });
    expect((await viewer.open(LOCAL_URL)).ok).toBe(false);
    expect(compiled).toHaveLength(0);
  });

  it("ships the Swift source with the protocol, host allowlist and accessory policy", () => {
    const sourcePath = resolveViewerSourcePath();
    expect(sourcePath).toBeDefined();
    const src = readFileSync(sourcePath!, "utf8");
    for (const needle of [
      'case "open"',
      'case "hide"',
      'case "quit"',
      '["127.0.0.1", "localhost"]',
      "setActivationPolicy(.accessory)",
      "orderFrontRegardless",
      "kAXFocusedWindowAttribute",
      "AXIsProcessTrustedWithOptions",
    ]) {
      expect(src).toContain(needle);
    }
  });
});

describe("viewer.json surface preference", () => {
  function prefFile(): string {
    return join(tempDir(), "hq2", "viewer.json");
  }

  it("defaults to viewer on macOS and browser elsewhere", () => {
    const prefPath = prefFile();
    expect(readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "darwin", env: {} })).toMatchObject({
      surface: "viewer",
      source: "default",
    });
    expect(readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "linux", env: {} })).toMatchObject({
      surface: "browser",
      source: "default",
    });
  });

  it("saves, reads, overrides with HQ2_VIEWER_SURFACE, and clears without touching ide2Bin", () => {
    const prefPath = prefFile();
    writeOperatorViewerIde2Bin("/opt/ide2", { prefPath });
    expect(writeOperatorViewerSurface("browser", { prefPath })).toEqual({ prefPath, surface: "browser" });
    expect(statSync(prefPath).mode & 0o777).toBe(0o600);
    expect(readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "darwin", env: {} })).toMatchObject({
      surface: "browser",
      source: "preference",
    });
    expect(
      readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "darwin", env: { HQ2_VIEWER_SURFACE: "viewer" } }),
    ).toMatchObject({ surface: "viewer", source: "env", saved: "browser" });
    expect(readOperatorViewerIde2Bin({ prefPath, ignorePreview: true }).ide2Bin).toBe("/opt/ide2");

    writeOperatorViewerSurface(null, { prefPath });
    const data = JSON.parse(readFileSync(prefPath, "utf8")) as Record<string, unknown>;
    expect(data).toEqual({ version: 1, ide2Bin: "/opt/ide2" });
  });

  it("ignores an invalid saved value and refuses to overwrite a malformed file", () => {
    const prefPath = prefFile();
    mkdirSync(resolve(prefPath, ".."), { recursive: true });
    writeFileSync(prefPath, JSON.stringify({ version: 1, surface: "tab" }));
    expect(readOperatorViewerSurface({ prefPath, ignorePreview: true, platform: "darwin", env: {} }).source).toBe("default");
    writeFileSync(prefPath, "{ nope");
    expect(() => writeOperatorViewerSurface("viewer", { prefPath })).toThrow(/malformed JSON/);
    expect(readFileSync(prefPath, "utf8")).toBe("{ nope");
  });

  it("hq2 config viewer-surface saves and shows the choice", async () => {
    const saved = {
      HOME: process.env.HOME,
      HQ2_HOME: process.env.HQ2_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      HQ2_PREVIEW: process.env.HQ2_PREVIEW,
      HQ2_VIEWER_PREF_PATH: process.env.HQ2_VIEWER_PREF_PATH,
      HQ2_VIEWER_SURFACE: process.env.HQ2_VIEWER_SURFACE,
    };
    cleanups.push(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const home = tempDir();
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, "xdg");
    delete process.env.HQ2_HOME;
    delete process.env.HQ2_PREVIEW;
    delete process.env.HQ2_VIEWER_PREF_PATH;
    delete process.env.HQ2_VIEWER_SURFACE;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    await runCli(["config", "viewer-surface", "browser"]);
    const prefPath = join(home, "xdg", "hq2", "viewer.json");
    expect(JSON.parse(readFileSync(prefPath, "utf8"))).toEqual({ version: 1, surface: "browser" });
    logSpy.mockClear();
    await runCli(["config", "viewer-surface"]);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("browser (preference)");
    await expect(runCli(["config", "viewer-surface", "tab"])).rejects.toThrow(/Usage/);
    await runCli(["config", "viewer-surface", "--clear"]);
    expect(JSON.parse(readFileSync(prefPath, "utf8"))).toEqual({ version: 1 });
  });
});
