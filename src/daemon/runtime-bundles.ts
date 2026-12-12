import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_BUNDLE_FILES = [
  "plugin-runner.mjs",
  "page-codemode-worker.mjs",
  "page-web.js",
  "page-web.css",
] as const;

export interface PinnedRuntimeBundles {
  dir: string;
  pluginRunnerPath?: string;
  codemodeWorkerPath?: string;
  webAssetsDir?: string;
}

export function sanitizeBuildId(buildId: string): string {
  const cleaned = buildId
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "_");
  return cleaned || "dev";
}

function hasAnyRuntimeBundle(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  return RUNTIME_BUNDLE_FILES.some((f) => existsSync(join(dirPath, f)));
}

/**
 * Resolves the built `dist/` directory containing runtime helper bundles.
 * Checks `customDistDir` first when provided, else checks the directory beside the running
 * bundle (`dist/hq2d.mjs`) and `../../dist` (TS source checkout). Returns `null` if no built
 * runtime bundles exist (e.g., running from TypeScript source in dev/vitest without `dist/`).
 */
export function resolveRuntimeDistDir(customDistDir?: string): string | null {
  if (customDistDir) {
    const abs = resolve(customDistDir);
    return hasAnyRuntimeBundle(abs) ? abs : null;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [here, resolve(here, "..", "..", "dist")];
  for (const dir of candidates) {
    if (hasAnyRuntimeBundle(dir)) return dir;
  }
  return null;
}

function copyFileAtomic(srcPath: string, dstPath: string): void {
  const tmpPath = `${dstPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    const content = readFileSync(srcPath);
    writeFileSync(tmpPath, content);
    renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Pins runtime helper bundles (`plugin-runner.mjs`, `page-codemode-worker.mjs`, `page-web.js`,
 * `page-web.css`) into `<hq2Home>/run/<sanitizedBuildId>/` at daemon startup so rebuilding `dist/`
 * during a deferred upgrade never skews assets or workers of an older live `hq2d`.
 *
 * Prunes stale sibling build directories inside `<hq2Home>/run/` best-effort.
 */
export function pinRuntimeBundles(options: {
  hq2Home: string;
  buildId: string;
  distDir?: string;
}): PinnedRuntimeBundles {
  const sanitized = sanitizeBuildId(options.buildId);
  const runRoot = join(resolve(options.hq2Home), "run");
  const targetDir = join(runRoot, sanitized);
  const isDevBuild = sanitized === "dev" || options.buildId.includes("-dirty-");

  const sourceDistDir = resolveRuntimeDistDir(options.distDir);
  if (sourceDistDir) {
    mkdirSync(targetDir, { recursive: true });
    for (const filename of RUNTIME_BUNDLE_FILES) {
      const srcPath = join(sourceDistDir, filename);
      const dstPath = join(targetDir, filename);
      if (!existsSync(srcPath)) continue;
      if (!isDevBuild && existsSync(dstPath)) continue;
      copyFileAtomic(srcPath, dstPath);
    }
  }

  // Prune stale sibling directories inside <hq2Home>/run/ best-effort
  if (existsSync(runRoot)) {
    try {
      for (const entry of readdirSync(runRoot)) {
        if (entry === sanitized) continue;
        try {
          rmSync(join(runRoot, entry), { recursive: true, force: true });
        } catch {
          // ignore individual prune errors
        }
      }
    } catch {
      // ignore readdir failure
    }
  }

  const pluginRunnerPath = join(targetDir, "plugin-runner.mjs");
  const codemodeWorkerPath = join(targetDir, "page-codemode-worker.mjs");
  const webJsPath = join(targetDir, "page-web.js");
  const webCssPath = join(targetDir, "page-web.css");

  return {
    dir: targetDir,
    ...(existsSync(pluginRunnerPath) ? { pluginRunnerPath } : {}),
    ...(existsSync(codemodeWorkerPath) ? { codemodeWorkerPath } : {}),
    ...(existsSync(webJsPath) || existsSync(webCssPath) ? { webAssetsDir: targetDir } : {}),
  };
}
