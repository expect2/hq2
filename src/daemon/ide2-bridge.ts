import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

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

/**
 * Resolves an installed `ide2` executable cleanly with zero hardcoded personal paths:
 * 1. `HQ2_IDE2_BIN` environment override (useful in tests, preview, or custom installs).
 * 2. When `HQ2_PREVIEW === "1"`, checks sibling `ide2-web/bin/ide2.mjs` relative to the
 *    compiled `dist/` dir (2 levels up), source `src/daemon/` dir (3 levels up), or `cwd`,
 *    so preview finds the companion worktree regardless of the working directory it is launched from.
 * 3. `ide2` on `PATH` (if it supports `ide2 serve --review-hq2`).
 */
export function resolveIde2Binary(opts?: {
  searchBaseDirs?: readonly string[];
}): { command: string; prefixArgs: string[] } | null {
  const override = process.env.HQ2_IDE2_BIN?.trim();
  if (override) {
    if (existsSync(override)) {
      if (override.endsWith(".mjs") || override.endsWith(".js") || override.endsWith(".cjs")) {
        return { command: process.execPath, prefixArgs: [override] };
      }
      return { command: override, prefixArgs: [] };
    }
    return null;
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
        return { command: process.execPath, prefixArgs: [candidate] };
      }
    }
  }

  const probe = spawnSync("ide2", ["serve", "--help"], {
    encoding: "utf8",
    timeout: 2500,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (probe.status === 0 && (probe.stdout ?? "").includes("--review-hq2")) {
    return { command: "ide2", prefixArgs: [] };
  }
  return null;
}

/**
 * Manages a single lazy-started `ide2 serve --review-hq2` helper process for `hq2d`.
 * - Passes `HQ2_REVIEW_TOKEN` via environment (never CLI argv).
 * - Reuses an already-open companion browser tab via `/api/control/navigate` when connected.
 * - Falls back cleanly when `ide2` is not installed.
 */
export class Ide2BridgeManager {
  private handle: Ide2ReviewServerHandle | null = null;
  private starting: Promise<Ide2ReviewServerHandle | null> | null = null;

  async ensureStarted(hq2BaseUrl: string, hq2Token: string): Promise<Ide2ReviewServerHandle | null> {
    if (this.handle && this.handle.process.exitCode === null && !this.handle.process.killed) {
      return this.handle;
    }
    if (this.starting) return this.starting;

    this.starting = this.startInternal(hq2BaseUrl, hq2Token).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInternal(
    hq2BaseUrl: string,
    hq2Token: string,
  ): Promise<Ide2ReviewServerHandle | null> {
    const bin = resolveIde2Binary();
    if (!bin) return null;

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
        }
      });
      this.handle = handle;
      return handle;
    } catch {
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
  }): Promise<Ide2BridgeOpenResult> {
    const handle = await this.ensureStarted(params.hq2BaseUrl, params.hq2Token);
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
    const h = this.handle;
    this.handle = null;
    if (!h || h.process.exitCode !== null) return;
    await new Promise<void>((resolveStop) => {
      const timer = setTimeout(() => {
        try {
          h.process.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolveStop();
      }, 2500);
      h.process.once("exit", () => {
        clearTimeout(timer);
        resolveStop();
      });
      try {
        h.process.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolveStop();
      }
    });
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
}): Promise<{ ok: boolean; url?: string; port?: number; pid?: number; error?: string }> {
  const bin = resolveIde2Binary();
  if (!bin) {
    return { ok: false, error: "ide2 CLI (with `ide2 serve`) is not installed on PATH." };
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
