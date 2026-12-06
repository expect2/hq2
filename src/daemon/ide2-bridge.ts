import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function isNodeScriptPath(filePath: string): boolean {
  return filePath.endsWith(".mjs") || filePath.endsWith(".js") || filePath.endsWith(".cjs");
}

/**
 * Validates and normalizes an explicit `ide2Bin` path:
 * - Expands `~` and resolves to an absolute path.
 * - Must exist and be a regular file (rejects directories, sockets, etc.).
 * - JS entrypoints (`.mjs`/`.js`/`.cjs`) must be readable; native/shell binaries must be executable.
 */
export function validateIde2BinPath(
  rawPath: string,
): { ok: true; absPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: "ide2 binary path cannot be empty." };
  }
  const absPath = resolve(expandHome(trimmed));
  if (!existsSync(absPath)) {
    return { ok: false, error: `ide2 binary path not found: ${absPath}` };
  }
  let stat;
  try {
    stat = statSync(absPath);
  } catch (err) {
    return {
      ok: false,
      error: `Cannot inspect ide2 binary path ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!stat.isFile()) {
    const kind = stat.isDirectory() ? "a directory" : "not a regular file";
    return {
      ok: false,
      error: `Invalid ide2 binary path (expected a file, got ${kind}): ${absPath}`,
    };
  }
  try {
    accessSync(absPath, isNodeScriptPath(absPath) ? constants.R_OK : constants.X_OK);
  } catch {
    return {
      ok: false,
      error: isNodeScriptPath(absPath)
        ? `Invalid ide2 binary path (file is not readable): ${absPath}`
        : `Invalid ide2 binary path (file is not executable): ${absPath}`,
    };
  }
  return { ok: true, absPath };
}

export function resolveBinEntry(rawPath: string): { command: string; prefixArgs: string[] } | null {
  const checked = validateIde2BinPath(rawPath);
  if (!checked.ok) return null;
  if (isNodeScriptPath(checked.absPath)) {
    return { command: process.execPath, prefixArgs: [checked.absPath] };
  }
  return { command: checked.absPath, prefixArgs: [] };
}

/**
 * Checks whether a resolved `ide2` binary advertises `serve --review-hq2`.
 * Only call AFTER enforcing operator authority (never on an agent-supplied candidate path).
 */
export function probeIde2SupportsReview(bin: {
  command: string;
  prefixArgs: string[];
}): boolean {
  try {
    const probe = spawnSync(bin.command, [...bin.prefixArgs, "serve", "--help"], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return probe.status === 0 && (probe.stdout ?? "").includes("--review-hq2");
  } catch {
    return false;
  }
}

export interface Ide2ReviewServerHandle {
  baseUrl: string;
  port: number;
  controlToken: string;
  process: ChildProcess;
}

export interface Ide2BridgeOpenResult {
  /** Final URL to open in a browser tab (or navigated URL when reused). */
  url: string;
  /** True when routed through ide2's focused review server; false when falling back to hq2's built-in page. */
  usedIde2: boolean;
  /** True when an already-open companion browser tab navigated over SSE (no new tab needed). */
  reusedTab: boolean;
}

export type Ide2ResolutionSource =
  | "flag"
  | "env"
  | "preference"
  | "preview"
  | "path"
  | "none";

/**
 * Resolves an installed `ide2` executable strictly from operator-owned inputs
 * (never from agent-writable `~/.hq2/config.json` or repo configs; reviews 681.1, 683, 688, 696):
 * 1. Explicit daemon launch flag (`hq2 daemon --ide2-bin <path>` / `Hq2DaemonOptions.ide2Bin`).
 * 2. `HQ2_IDE2_BIN` environment variable (shell/service override).
 * 3. Operator-owned preference file outside `~/.hq2` (`~/.config/hq2/viewer.json`, read at daemon start, never in Preview).
 * 4. When `HQ2_PREVIEW === "1"`, checks sibling `ide2-web/bin/ide2.mjs` relative to the
 *    compiled `dist/` dir (2 levels up), source `src/daemon/` dir (3 levels up), or `cwd`.
 * 5. `ide2` on `PATH` (if it supports `ide2 serve --review-hq2`).
 */
export function resolveIde2BinaryWithSource(opts?: {
  configuredBin?: string;
  preferenceBin?: string;
  searchBaseDirs?: readonly string[];
}): { bin: { command: string; prefixArgs: string[] } | null; source: Ide2ResolutionSource } {
  const flagBin = opts?.configuredBin?.trim();
  if (flagBin) {
    return { bin: resolveBinEntry(flagBin), source: "flag" };
  }

  const envBin = process.env.HQ2_IDE2_BIN?.trim();
  if (envBin) {
    return { bin: resolveBinEntry(envBin), source: "env" };
  }

  if (process.env.HQ2_PREVIEW !== "1") {
    const prefBin = opts?.preferenceBin?.trim();
    if (prefBin) {
      return { bin: resolveBinEntry(prefBin), source: "preference" };
    }
  }

  if (process.env.HQ2_PREVIEW === "1") {
    const siblingCandidates = opts?.searchBaseDirs
      ? opts.searchBaseDirs.map((dir) => resolve(dir, "ide2-web/bin/ide2.mjs"))
      : [
          // Compiled `dist/hq2d.mjs` -> 2 levels up to sibling workspace root
          resolve(import.meta.dirname, "../../ide2-web/bin/ide2.mjs"),
          // Source `src/daemon/ide2-bridge.ts` -> 3 levels up to sibling workspace root
          resolve(import.meta.dirname, "../../../ide2-web/bin/ide2.mjs"),
          resolve(process.cwd(), "../ide2-web/bin/ide2.mjs"),
        ];
    for (const candidate of siblingCandidates) {
      if (existsSync(candidate)) {
        return { bin: { command: process.execPath, prefixArgs: [candidate] }, source: "preview" };
      }
    }
  }

  const probe = spawnSync("ide2", ["serve", "--help"], {
    encoding: "utf8",
    timeout: 2500,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.status === 0 && (probe.stdout ?? "").includes("--review-hq2")) {
    return { bin: { command: "ide2", prefixArgs: [] }, source: "path" };
  }
  return { bin: null, source: "none" };
}

export function resolveIde2Binary(opts?: {
  configuredBin?: string;
  preferenceBin?: string;
  searchBaseDirs?: readonly string[];
}): { command: string; prefixArgs: string[] } | null {
  return resolveIde2BinaryWithSource(opts).bin;
}

/**
 * Manages a single lazy-started `ide2 serve --review-hq2` helper process for `hq2d`.
 * - Passes `HQ2_REVIEW_TOKEN` via environment (never CLI argv).
 * - Reuses an already-open companion browser tab via `/api/control/navigate` when connected.
 * - Ties both live handles and in-flight starts to the chosen binary + generation so changing
 *   `ide2Bin` while helper A is still starting invalidates and terminates A immediately (review 682).
 * - Falls back cleanly when `ide2` is not installed.
 */
export class Ide2BridgeManager {
  private handle: Ide2ReviewServerHandle | null = null;
  private starting: {
    binKey: string;
    generation: number;
    promise: Promise<Ide2ReviewServerHandle | null>;
  } | null = null;
  private startingChild: ChildProcess | null = null;
  private activeBinKey: string | null = null;
  private generation = 0;

  async ensureStarted(
    hq2BaseUrl: string,
    hq2Token: string,
    configuredBin?: string,
    preferenceBin?: string,
  ): Promise<Ide2ReviewServerHandle | null> {
    const nextBinKey =
      configuredBin?.trim() ||
      process.env.HQ2_IDE2_BIN?.trim() ||
      (process.env.HQ2_PREVIEW !== "1" ? preferenceBin?.trim() : "") ||
      "";

    if (this.handle && this.handle.process.exitCode === null && !this.handle.process.killed) {
      if (this.activeBinKey === nextBinKey) {
        return this.handle;
      }
      await this.shutdown();
    }

    if (this.starting) {
      if (this.starting.binKey === nextBinKey && this.starting.generation === this.generation) {
        return this.starting.promise;
      }
      await this.shutdown();
    }

    const myGeneration = this.generation;
    const promise = this.startInternal(
      hq2BaseUrl,
      hq2Token,
      configuredBin,
      preferenceBin,
      nextBinKey,
      myGeneration,
    ).finally(() => {
      if (
        this.starting &&
        this.starting.generation === myGeneration &&
        this.starting.binKey === nextBinKey
      ) {
        this.starting = null;
      }
    });
    this.starting = { binKey: nextBinKey, generation: myGeneration, promise };
    return promise;
  }

  private async startInternal(
    hq2BaseUrl: string,
    hq2Token: string,
    configuredBin: string | undefined,
    preferenceBin: string | undefined,
    binKey: string,
    myGeneration: number,
  ): Promise<Ide2ReviewServerHandle | null> {
    const bin = resolveIde2Binary({ configuredBin, preferenceBin });
    if (!bin) return null;
    if (this.generation !== myGeneration) return null;

    const child = spawn(
      bin.command,
      [
        ...bin.prefixArgs,
        "serve",
        "--review-hq2",
        hq2BaseUrl,
        "--parent-pid",
        String(process.pid),
        "--no-open",
        "--json",
        "--no-tour",
        "--no-plugins",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HQ2_REVIEW_TOKEN: hq2Token,
        },
      },
    );
    this.startingChild = child;

    try {
      const line = await new Promise<string>((resolveLine, rejectLine) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          rejectLine(new Error(`ide2 serve startup timed out: ${err}`));
        }, 10_000);

        child.stderr?.on("data", (d: Buffer) => {
          err += d.toString("utf8");
        });
        child.stdout?.on("data", (d: Buffer) => {
          out += d.toString("utf8");
          const nl = out.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolveLine(out.slice(0, nl));
          }
        });
        child.once("error", (spawnErr) => {
          clearTimeout(timer);
          rejectLine(spawnErr);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectLine(new Error(`ide2 serve exited early (${code}): ${err}`));
        });
      });

      if (this.startingChild === child) {
        this.startingChild = null;
      }

      if (this.generation !== myGeneration) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        return null;
      }

      const parsed = JSON.parse(line) as {
        baseUrl: string;
        port: number;
        controlToken: string;
      };
      if (!parsed.baseUrl || !parsed.port || !parsed.controlToken) {
        child.kill("SIGTERM");
        return null;
      }

      const handle: Ide2ReviewServerHandle = {
        baseUrl: parsed.baseUrl,
        port: parsed.port,
        controlToken: parsed.controlToken,
        process: child,
      };
      child.once("exit", () => {
        if (this.handle?.process === child) {
          this.handle = null;
          this.activeBinKey = null;
        }
      });
      this.handle = handle;
      this.activeBinKey = binKey;
      return handle;
    } catch {
      if (this.startingChild === child) {
        this.startingChild = null;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      return null;
    }
  }

  /**
   * Opens a focused ide2 review path (`/review/doc/...`, `/review/diff/...`, `/review/walkthrough/...`).
   * If a companion browser tab is already connected, sends SSE navigation so no new tab spawns;
   * otherwise mints a single-use `/auth?token=...&next=...` bootstrap URL.
   */
  async openFocusedReview(params: {
    hq2BaseUrl: string;
    hq2Token: string;
    reviewPath: string;
    fallbackUrl: string;
    preferReuseTab?: boolean;
    configuredBin?: string;
    preferenceBin?: string;
  }): Promise<Ide2BridgeOpenResult> {
    const handle = await this.ensureStarted(
      params.hq2BaseUrl,
      params.hq2Token,
      params.configuredBin,
      params.preferenceBin,
    );
    if (!handle) {
      return { url: params.fallbackUrl, usedIde2: false, reusedTab: false };
    }

    if (params.preferReuseTab !== false) {
      try {
        const navRes = await fetch(`${handle.baseUrl}/api/control/navigate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-IDE2-Control-Token": handle.controlToken,
          },
          body: JSON.stringify({ url: params.reviewPath }),
        });
        if (navRes.ok) {
          const navBody = (await navRes.json()) as { delivered?: number };
          if ((navBody.delivered ?? 0) > 0) {
            return {
              url: `${handle.baseUrl}${params.reviewPath}`,
              usedIde2: true,
              reusedTab: true,
            };
          }
        }
      } catch {
        // Fall through to minting a fresh bootstrap URL
      }
    }

    try {
      const mintRes = await fetch(`${handle.baseUrl}/api/control/mint-url`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-IDE2-Control-Token": handle.controlToken,
        },
        body: JSON.stringify({ next: params.reviewPath }),
      });
      if (mintRes.ok) {
        const minted = (await mintRes.json()) as { url?: string };
        if (minted.url) {
          return { url: minted.url, usedIde2: true, reusedTab: false };
        }
      }
    } catch {
      // Fall back to hq2's built-in page
    }

    return { url: params.fallbackUrl, usedIde2: false, reusedTab: false };
  }

  async notifyRevisionPublished(artifactRef: string, revisionNumber: number): Promise<void> {
    if (!this.handle || this.handle.process.exitCode !== null) return;
    try {
      await fetch(`${this.handle.baseUrl}/api/control/revision-published`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-IDE2-Control-Token": this.handle.controlToken,
        },
        body: JSON.stringify({ artifactRef, revisionNumber }),
      });
    } catch {
      // Non-fatal
    }
  }

  async shutdown(): Promise<void> {
    this.generation += 1;
    const h = this.handle;
    const inFlight = this.startingChild;
    this.handle = null;
    this.starting = null;
    this.startingChild = null;
    this.activeBinKey = null;

    const toStop: ChildProcess[] = [];
    if (h && h.process.exitCode === null) toStop.push(h.process);
    if (inFlight && inFlight !== h?.process && inFlight.exitCode === null) toStop.push(inFlight);
    if (toStop.length === 0) return;

    await Promise.all(
      toStop.map(
        (proc) =>
          new Promise<void>((resolveStop) => {
            const timer = setTimeout(() => {
              try {
                proc.kill("SIGKILL");
              } catch {
                // ignore
              }
              resolveStop();
            }, 2500);
            proc.once("exit", () => {
              clearTimeout(timer);
              resolveStop();
            });
            try {
              proc.kill("SIGTERM");
            } catch {
              clearTimeout(timer);
              resolveStop();
            }
          }),
      ),
    );
  }
}

/**
 * Helper to launch `ide2 serve` on a live repository workspace (Steps 3 & 4:
 * "Open workspace in ide2" and live interactive walkthroughs).
 */
export async function launchIde2WorkspaceBrowser(params: {
  repoPath: string;
  diff?: boolean;
  base?: string;
  worktree?: string;
  hq2BaseUrl?: string;
  hq2Token?: string;
  tourRunDir?: string;
  noOpen?: boolean;
  configuredBin?: string;
  preferenceBin?: string;
}): Promise<{ ok: boolean; url?: string; port?: number; pid?: number; error?: string }> {
  const bin = resolveIde2Binary({
    configuredBin: params.configuredBin,
    preferenceBin: params.preferenceBin,
  });
  if (!bin) {
    return {
      ok: false,
      error:
        "ide2 CLI (with `ide2 serve`) is not configured or installed on PATH. Set it with `hq2 config ide2-bin <path>`.",
    };
  }
  const absRepo = resolve(params.repoPath);
  const args = [...bin.prefixArgs, "serve", absRepo, "--json"];
  if (params.noOpen) args.push("--no-open");
  if (params.diff) args.push("--diff");
  if (params.base) args.push("--base", params.base);
  if (params.worktree) args.push("--worktree", params.worktree);
  if (params.hq2BaseUrl) args.push("--review-hq2", params.hq2BaseUrl);
  if (params.tourRunDir) args.push("--tour-run-dir", params.tourRunDir);

  const child = spawn(bin.command, args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...(params.hq2Token ? { HQ2_REVIEW_TOKEN: params.hq2Token } : {}),
    },
  });

  try {
    const line = await new Promise<string>((resolveLine, rejectLine) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        rejectLine(new Error(`Timed out starting ide2 serve: ${err}`));
      }, 10_000);
      child.stderr?.on("data", (d: Buffer) => {
        err += d.toString("utf8");
      });
      child.stdout?.on("data", (d: Buffer) => {
        out += d.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolveLine(out.slice(0, nl));
        }
      });
      child.once("error", (e) => {
        clearTimeout(timer);
        rejectLine(e);
      });
    });
    child.unref();
    const parsed = JSON.parse(line) as { url?: string; port?: number; pid?: number };
    return { ok: true, url: parsed.url, port: parsed.port, pid: parsed.pid };
  } catch (err) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
