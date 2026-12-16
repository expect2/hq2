/**
 * hq2 viewer for macOS: one native web-view window that shows hq2 review pages beside
 * the human's terminal instead of opening a new browser tab.
 *
 * - Builds `native/macos/hq2-viewer/main.swift` on demand with `xcrun swiftc` into
 *   `~/.hq2/bin/hq2-viewer`, rebuilding only when the source hash changes.
 * - Starts the viewer once per TUI process, talks to it with JSON lines on stdin/stdout
 *   (one reply per command, matched by a monotonic `id` the viewer echoes back), restarts it
 *   if it died, and shuts it down when the TUI exits.
 * - While the first build runs (it can take ~20 s), opens fall back to the browser after a
 *   short wait instead of leaving the human staring at nothing; the build finishes for next time.
 * - Any failure (not a Mac, build failed, viewer crashed, non-local URL, `surface: "browser"`)
 *   falls back to the browser: opening an artifact must never break.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ViewerSurface } from "../../daemon/viewer-pref.js";
import { getHq2Home } from "../../shared/paths.js";
import type { ItermViewer } from "./iterm-viewer.js";

export const VIEWER_SOURCE_RELATIVE = join("native", "macos", "hq2-viewer", "main.swift");

/** Bump when compiler flags change so existing binaries are rebuilt. */
const COMPILE_RECIPE = "swiftc -O -swift-version 5 -framework AppKit -framework WebKit v1";

const LOCAL_VIEWER_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** Redacts launch tokens and query credentials (`code`, `token`, `invite`) from URLs and error text. */
export function redactReviewUrlSecrets(text: string): string {
  return text
    .replace(/\/launch\/lnch_[a-f0-9]+/gi, "/launch/lnch_<redacted>")
    .replace(/\blnch_[a-f0-9]+/gi, "lnch_<redacted>")
    .replace(/([?&](?:code|token|invite)=)[^&\s"'<>]+/gi, "$1<redacted>");
}

/** True only for `http://127.0.0.1…` and `http://localhost…` — the only URLs the viewer shows. */
export function isLocalViewerUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === "http:" && LOCAL_VIEWER_HOSTS.has(url.hostname.toLowerCase());
}

/** Finds the Swift source next to the running code (works from `src/` and the `dist/` bundle). */
export function resolveViewerSourcePath(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "..", VIEWER_SOURCE_RELATIVE), // src/tui/viewer/
    resolve(here, "..", VIEWER_SOURCE_RELATIVE), // dist/
  ];
  return candidates.find((p) => existsSync(p));
}

export function getViewerBinPath(hq2Home = getHq2Home()): string {
  return join(hq2Home, "bin", "hq2-viewer");
}

export function viewerSourceHash(source: string | Buffer): string {
  return createHash("sha256").update(COMPILE_RECIPE).update("\0").update(source).digest("hex");
}

export type CompileResult = { ok: true } | { ok: false; error: string };
export type CompileFn = (sourcePath: string, outPath: string) => Promise<CompileResult>;

/**
 * True when Xcode or the Command Line Tools are installed. `xcode-select -p` never prompts,
 * whereas a bare `xcrun` on a machine without them pops the "install developer tools" dialog.
 */
export function hasDeveloperTools(): boolean {
  try {
    const res = spawnSync("xcode-select", ["-p"], { stdio: "ignore", timeout: 5000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

/** Compiles with `xcrun swiftc` (Xcode Command Line Tools are enough). */
export const compileWithXcrun: CompileFn = (sourcePath, outPath) =>
  new Promise((resolveCompile) => {
    if (!hasDeveloperTools()) {
      resolveCompile({
        ok: false,
        error: "Xcode Command Line Tools not found (run `xcode-select --install` to enable the hq2 viewer)",
      });
      return;
    }
    let stderr = "";
    let settled = false;
    const finish = (res: CompileResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveCompile(res);
    };
    let child: ChildProcess;
    try {
      child = spawn(
        "xcrun",
        [
          "swiftc",
          "-O",
          "-swift-version",
          "5",
          "-framework",
          "AppKit",
          "-framework",
          "WebKit",
          "-o",
          outPath,
          sourcePath,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
    } catch (err) {
      resolveCompile({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, error: "xcrun swiftc timed out after 180s" });
    }, 180_000);
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish({ ok: false, error: `xcrun swiftc failed: ${err.message}` }));
    child.on("exit", (code, signal) => {
      if (code === 0) finish({ ok: true });
      else
        finish({
          ok: false,
          error: `xcrun swiftc exited with ${code ?? signal}: ${stderr.trim().split("\n").slice(-5).join(" | ")}`,
        });
    });
  });

export type EnsureBinaryResult =
  | { ok: true; binPath: string; built: boolean }
  | { ok: false; error: string };

/**
 * Makes sure `binPath` holds a viewer compiled from the current `sourcePath`.
 * The source hash is stored beside the binary (`<bin>.sha256`); a mismatch triggers a rebuild.
 * Builds into a temp file and renames, so a concurrent TUI never runs a half-written binary.
 */
export async function ensureViewerBinary(opts: {
  sourcePath: string;
  binPath: string;
  compile?: CompileFn;
}): Promise<EnsureBinaryResult> {
  const { sourcePath, binPath } = opts;
  const compile = opts.compile ?? compileWithXcrun;
  let source: Buffer;
  try {
    source = readFileSync(sourcePath);
  } catch (err) {
    return { ok: false, error: `viewer source unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  const hash = viewerSourceHash(source);
  const stampPath = `${binPath}.sha256`;
  try {
    if (existsSync(binPath) && readFileSync(stampPath, "utf8").trim() === hash) {
      return { ok: true, binPath, built: false };
    }
  } catch {
    // no stamp: rebuild
  }
  const tmpOut = `${binPath}.build-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(binPath), { recursive: true, mode: 0o700 });
    const res = await compile(sourcePath, tmpOut);
    if (!res.ok) return res;
    if (!existsSync(tmpOut)) return { ok: false, error: "compiler produced no binary" };
    chmodSync(tmpOut, 0o755);
    renameSync(tmpOut, binPath);
    // Stamp atomically too: a torn stamp would only force a rebuild, but a reader must never
    // see a stamp that matches a binary that isn't there yet.
    const tmpStamp = `${stampPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmpStamp, `${hash}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpStamp, stampPath);
    } finally {
      try {
        if (existsSync(tmpStamp)) unlinkSync(tmpStamp);
      } catch {
        // ignore
      }
    }
    return { ok: true, binPath, built: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      if (existsSync(tmpOut)) unlinkSync(tmpOut);
    } catch {
      // ignore
    }
  }
}

/**
 * `building: true` marks the "viewer is still being built" refusal: the caller should use the
 * browser this time; the build keeps running and later opens use the viewer.
 */
export type ViewerResult = { ok: true } | { ok: false; error: string; building?: boolean };

/** Message for the open that falls back to the browser while the first build runs. */
export const VIEWER_BUILDING_MESSAGE = "Building hq2 viewer… opened in browser this time";

export interface MacViewerOptions {
  platform?: NodeJS.Platform;
  hq2Home?: string;
  sourcePath?: string;
  binPath?: string;
  compile?: CompileFn;
  /** Launch this instead of the compiled viewer (tests use a fake viewer script); skips the build. */
  command?: { cmd: string; args: string[] };
  /** How long to wait for a reply before treating the viewer as broken (default 8s). */
  replyTimeoutMs?: number;
  /**
   * How long an open waits for the viewer binary to be ready (built or verified) before
   * giving up for this open so the caller can use the browser (default 1.5s). The build
   * keeps running in the background.
   */
  buildWaitMs?: number;
  /** Unexpected exits allowed within a minute before the viewer is disabled for this TUI. */
  maxCrashesPerMinute?: number;
  log?: (message: string) => void;
}

interface PendingReply {
  id: number;
  /** The viewer process this command was written to. */
  child: ChildProcess;
  resolve: (res: ViewerResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One viewer process per TUI process. Every method resolves; none throws. */
export class MacViewer {
  private readonly opts: MacViewerOptions;
  private child?: ChildProcess;
  private pending = new Map<number, PendingReply>();
  private nextId = 1;
  private preparePromise?: Promise<ViewerResult>;
  private prepared?: ViewerResult;
  private launchCommand?: { cmd: string; args: string[] };
  private disabledReason?: string;
  private crashTimes: number[] = [];
  private shuttingDown = false;
  private exitHook?: () => void;
  /** Number of viewer processes started (for diagnostics and tests). */
  launches = 0;

  constructor(opts: MacViewerOptions = {}) {
    this.opts = opts;
  }

  get platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  /** Why the viewer is unusable in this TUI process (build failed, keeps crashing), if it is. */
  get disabled(): string | undefined {
    return this.disabledReason;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Builds (or verifies) the viewer binary once; later calls reuse the first result. */
  prepare(): Promise<ViewerResult> {
    if (!this.preparePromise) {
      this.preparePromise = this.doPrepare().then((res) => {
        this.prepared = res;
        if (!res.ok) {
          this.disabledReason = res.error;
          this.log(`viewer unavailable: ${res.error}`);
        }
        return res;
      });
    }
    return this.preparePromise;
  }

  private async doPrepare(): Promise<ViewerResult> {
    if (this.opts.command) {
      this.launchCommand = this.opts.command;
      return { ok: true };
    }
    if (this.platform !== "darwin") return { ok: false, error: "the hq2 viewer needs macOS" };
    const sourcePath = this.opts.sourcePath ?? resolveViewerSourcePath();
    if (!sourcePath) return { ok: false, error: `viewer source not found (${VIEWER_SOURCE_RELATIVE})` };
    const hq2Home = this.opts.hq2Home ?? getHq2Home();
    const binPath = this.opts.binPath ?? getViewerBinPath(hq2Home);
    const built = await ensureViewerBinary({ sourcePath, binPath, compile: this.opts.compile });
    if (!built.ok) return built;
    if (built.built) this.log(`built hq2 viewer at ${binPath}`);
    this.launchCommand = {
      cmd: binPath,
      args: ["--ax-prompt-marker", join(hq2Home, "viewer-ax-prompted")],
    };
    return { ok: true };
  }

  /** Shows `url` (must be local) in the viewer window. Resolves `{ ok: false }` instead of throwing. */
  async open(url: string): Promise<ViewerResult> {
    if (!isLocalViewerUrl(url)) {
      return { ok: false, error: "the hq2 viewer only shows http://127.0.0.1 and http://localhost URLs" };
    }
    return this.send({ cmd: "open", url });
  }

  async hide(): Promise<ViewerResult> {
    if (!this.child) return { ok: true };
    return this.send({ cmd: "hide" });
  }

  /**
   * Shows the window again if it still holds a page — a hidden page kept because it had
   * unsaved input, which ide2 then steered in place (`reusedTab`). Never starts a viewer.
   */
  async reveal(): Promise<ViewerResult> {
    if (!this.child) return { ok: false, error: "viewer is not running" };
    return this.send({ cmd: "show" });
  }

  /** True once the binary is built (or verified) and usable. */
  get ready(): boolean {
    return this.prepared?.ok === true;
  }

  /**
   * Waits up to `buildWaitMs` for `prepare()`. A slow first build must not leave an open
   * hanging for ~20 s: give up for this open (the caller uses the browser) and let the
   * build finish in the background for the next one.
   */
  private async prepareWithin(): Promise<ViewerResult> {
    if (this.prepared) return this.prepared;
    const preparing = this.prepare();
    const waitMs = this.opts.buildWaitMs ?? 1500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<"slow">((done) => {
      timer = setTimeout(() => done("slow"), waitMs);
    });
    const outcome = await Promise.race([preparing, slow]);
    if (timer) clearTimeout(timer);
    if (outcome === "slow") {
      this.log("viewer still building; this open uses the browser");
      return { ok: false, error: VIEWER_BUILDING_MESSAGE, building: true };
    }
    return outcome;
  }

  private async send(command: Record<string, unknown>): Promise<ViewerResult> {
    if (this.shuttingDown) return { ok: false, error: "viewer is shutting down" };
    const ready = await this.prepareWithin();
    if (!ready.ok) return ready;
    if (this.shuttingDown) return { ok: false, error: "viewer is shutting down" };
    if (this.disabledReason) return { ok: false, error: this.disabledReason };
    const child = this.ensureRunning();
    if (!child) return { ok: false, error: this.disabledReason ?? "viewer failed to start" };
    const id = this.nextId++;
    return new Promise<ViewerResult>((resolveReply) => {
      const entry: PendingReply = {
        id,
        child,
        resolve: resolveReply,
        timer: setTimeout(() => {
          this.failPending(entry, "viewer did not reply in time");
          // That process is out of step: kill it (not whichever viewer is current now);
          // the next command starts a fresh one.
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, this.opts.replyTimeoutMs ?? 8000),
      };
      this.pending.set(id, entry);
      try {
        child.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
      } catch (err) {
        this.failPending(
          entry,
          redactReviewUrlSecrets(err instanceof Error ? err.message : String(err)),
        );
      }
    });
  }

  private failPending(entry: PendingReply, error: string): void {
    if (this.pending.get(entry.id) !== entry) return;
    this.pending.delete(entry.id);
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error });
  }

  private ensureRunning(): ChildProcess | undefined {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child;
    }
    const command = this.launchCommand;
    if (!command) return undefined;
    let child: ChildProcess;
    try {
      child = spawn(command.cmd, command.args, { stdio: ["pipe", "pipe", "ignore"] });
    } catch (err) {
      this.noteCrash(`viewer failed to start: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    this.launches += 1;
    this.child = child;
    child.stdin?.on("error", () => {
      // EPIPE after the viewer died: the exit handler reports it.
    });
    child.stdout?.setEncoding("utf8");
    // Per-process buffer: a dying viewer's last bytes never mix with its successor's.
    let stdoutBuffer = "";
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line) this.onReply(line);
        newline = stdoutBuffer.indexOf("\n");
      }
    });
    let gone = false;
    const onGone = (reason: string) => {
      if (gone) return;
      gone = true;
      // Fail only the commands written to this process; a newer viewer keeps its own.
      for (const entry of [...this.pending.values()]) {
        if (entry.child === child) this.failPending(entry, reason);
      }
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.shuttingDown) this.noteCrash(reason);
    };
    child.on("error", (err) => onGone(`viewer process error: ${err.message}`));
    child.on("exit", (code, signal) => onGone(`viewer exited (${code ?? signal})`));
    this.installExitHook();
    return child;
  }

  private noteCrash(reason: string): void {
    const safeReason = redactReviewUrlSecrets(reason);
    this.log(safeReason);
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < 60_000);
    this.crashTimes.push(now);
    if (this.crashTimes.length >= (this.opts.maxCrashesPerMinute ?? 3)) {
      this.disabledReason = `viewer stopped ${this.crashTimes.length} times in a minute (${safeReason}); using the browser`;
      this.log(this.disabledReason);
    }
  }

  private onReply(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log(`viewer: ignoring non-JSON output: ${redactReviewUrlSecrets(line.slice(0, 200))}`);
      return;
    }
    const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const entry = typeof obj.id === "number" ? this.pending.get(obj.id) : undefined;
    if (!entry) {
      this.log(`viewer: ignoring reply without a matching id: ${redactReviewUrlSecrets(line.slice(0, 200))}`);
      return;
    }
    this.pending.delete(entry.id);
    clearTimeout(entry.timer);
    if (obj.ok === true) entry.resolve({ ok: true });
    else
      entry.resolve({
        ok: false,
        error: redactReviewUrlSecrets(
          typeof obj.error === "string" ? obj.error : "viewer refused the command",
        ),
      });
  }

  private installExitHook(): void {
    if (this.exitHook) return;
    this.exitHook = () => this.killNow();
    process.once("exit", this.exitHook);
  }

  /** Synchronous last resort for `process.on("exit")`. */
  killNow(): void {
    const child = this.child;
    if (!child) return;
    this.shuttingDown = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  /** Asks the viewer to quit, then kills it if it hasn't exited within `timeoutMs`. */
  async shutdown(timeoutMs = 1500): Promise<void> {
    if (this.exitHook) {
      process.removeListener("exit", this.exitHook);
      this.exitHook = undefined;
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.shuttingDown = true;
      return;
    }
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    this.shuttingDown = true;
    try {
      // Written synchronously: `quit`, then EOF (which also quits the viewer).
      child.stdin?.write(`${JSON.stringify({ cmd: "quit" })}\n`);
      child.stdin?.end();
    } catch {
      // ignore: the kill below covers it
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((done) => {
      timer = setTimeout(() => done("timeout"), timeoutMs);
    });
    const outcome = await Promise.race([exited.then(() => "exited" as const), timedOut]);
    if (timer) clearTimeout(timer);
    if (outcome === "timeout") {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  private log(message: string): void {
    this.opts.log?.(message);
  }
}

export interface ReviewUrlOpenerDeps {
  openInBrowser: (url: string) => boolean;
  /** Read on every open so `hq2 config viewer-surface` applies without restarting the TUI. */
  readSurface: () => ViewerSurface;
  viewer?: Pick<MacViewer, "open">;
  itermViewer?: Pick<ItermViewer, "open">;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
  /** Short human-facing notice (e.g. a toast) — used when fallback opens in the browser. */
  notify?: (message: string) => void;
}

/** Opens `url` in the platform's default browser without blocking the caller. */
export function openUrlInDefaultBrowser(url: string): boolean {
  try {
    const opener =
      process.platform === "darwin"
        ? { cmd: "open", args: [url] }
        : process.platform === "win32"
          ? { cmd: "cmd", args: ["/c", "start", "", url] }
          : { cmd: "xdg-open", args: [url] };
    const child = spawn(opener.cmd, opener.args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      // opener missing: nothing more we can do
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the TUI's `openUrlInBrowser` replacement: local review URLs go to the hq2 viewer
 * when `surface` is `"viewer"` on macOS, or to an iTerm2 Web Browser tab when `surface` is
 * `"iterm"` on macOS; everything else, and every viewer failure, falls back to the browser.
 * Returns synchronously (the viewer reply arrives later).
 */
export function createReviewUrlOpener(deps: ReviewUrlOpenerDeps): (url: string) => boolean {
  const platform = deps.platform ?? process.platform;
  return (url: string) => {
    let surface: ViewerSurface = "browser";
    try {
      surface = deps.readSurface();
    } catch {
      surface = "browser";
    }
    if (platform === "darwin" && surface === "iterm" && isLocalViewerUrl(url) && deps.itermViewer) {
      const itermViewer = deps.itermViewer;
      const safeUrl = redactReviewUrlSecrets(url);
      const fallback = (reason: string) => {
        const safeReason = redactReviewUrlSecrets(reason);
        deps.log?.(`iTerm2 browser tab could not open ${safeUrl}: ${safeReason}; opening the browser instead`);
        deps.notify?.(`iTerm2 tab unavailable (${safeReason}); opened in browser`);
        deps.openInBrowser(url);
      };
      void itermViewer.open(url).then(
        (res) => {
          if (res.ok) return;
          fallback(res.error);
        },
        (err: unknown) => fallback(err instanceof Error ? err.message : String(err)),
      );
      return true;
    }
    const viewer = deps.viewer;
    if (platform !== "darwin" || !viewer || surface !== "viewer" || !isLocalViewerUrl(url)) {
      return deps.openInBrowser(url);
    }
    const safeUrl = redactReviewUrlSecrets(url);
    const fallback = (reason: string) => {
      const safeReason = redactReviewUrlSecrets(reason);
      deps.log?.(`hq2 viewer could not open ${safeUrl}: ${safeReason}; opening the browser instead`);
      deps.openInBrowser(url);
    };
    // Resolves within `buildWaitMs` (default 1.5s) plus one reply: while the first build runs
    // the viewer refuses with `building`, so the page shows up in the browser right away
    // instead of ~20 s later in the viewer.
    void viewer.open(url).then(
      (res) => {
        if (res.ok) return;
        if (res.building) deps.notify?.(VIEWER_BUILDING_MESSAGE);
        fallback(res.error);
      },
      (err: unknown) => fallback(err instanceof Error ? err.message : String(err)),
    );
    return true;
  };
}
