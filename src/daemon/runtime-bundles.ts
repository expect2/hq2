import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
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

const CODEMODE_WORKER_FILE = "page-codemode-worker.mjs";
const QUICKJS_ROOT_PKG = "quickjs-emscripten";
const QUICKJS_IMPORT_RE = /["']quickjs-emscripten["']/;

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

function copyDirAtomic(srcDir: string, dstDir: string): void {
  mkdirSync(dirname(dstDir), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const tmpDir = `${dstDir}.${suffix}.tmp`;
  const oldDir = `${dstDir}.${suffix}.old`;
  try {
    cpSync(srcDir, tmpDir, { recursive: true, dereference: true });
    if (existsSync(dstDir)) {
      renameSync(dstDir, oldDir);
    }
    try {
      renameSync(tmpDir, dstDir);
    } catch (err) {
      if (existsSync(oldDir) && !existsSync(dstDir)) {
        try {
          renameSync(oldDir, dstDir);
        } catch {
          // ignore rollback failure
        }
      }
      throw err;
    }
    if (existsSync(oldDir)) {
      try {
        rmSync(oldDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

interface PackageManifestLite {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readPackageManifest(pkgDir: string): PackageManifestLite | null {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as PackageManifestLite;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function walkAncestorsForPackage(startDir: string, pkgName: string): string | null {
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "node_modules", pkgName);
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolvePackageSourceDir(
  pkgName: string,
  sourceDistDir: string,
  parentPkgDir?: string,
): string | null {
  const startDirs: string[] = [];
  if (parentPkgDir) {
    startDirs.push(parentPkgDir);
    try {
      const realParent = realpathSync(parentPkgDir);
      if (realParent !== resolve(parentPkgDir)) {
        startDirs.push(realParent);
      }
    } catch {
      // ignore realpath error
    }
  }
  startDirs.push(sourceDistDir);
  try {
    const realDist = realpathSync(sourceDistDir);
    if (realDist !== resolve(sourceDistDir)) {
      startDirs.push(realDist);
    }
  } catch {
    // ignore realpath error
  }

  for (const startDir of startDirs) {
    const found = walkAncestorsForPackage(startDir, pkgName);
    if (found) return found;
  }
  return null;
}

/**
 * Copies the full transitive runtime dependency closure (`dependencies` + `optionalDependencies`)
 * starting from `rootPackages` into `<targetDir>/node_modules/` with dereferenced symlinks.
 * Returns `true` iff every required package in the closure was resolved and pinned cleanly.
 */
function pinPackageClosure(options: {
  rootPackages: readonly string[];
  sourceDistDir: string;
  targetDir: string;
  isDevBuild: boolean;
}): boolean {
  const targetNodeModules = join(options.targetDir, "node_modules");
  const visited = new Set<string>();
  const queue: Array<{ name: string; required: boolean; parentSrcDir?: string }> =
    options.rootPackages.map((name) => ({ name, required: true }));

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.name)) continue;

    const srcPkgDir = resolvePackageSourceDir(item.name, options.sourceDistDir, item.parentSrcDir);
    if (!srcPkgDir) {
      if (item.required) return false;
      continue;
    }
    const manifest = readPackageManifest(srcPkgDir);
    if (!manifest) {
      if (item.required) return false;
      continue;
    }

    visited.add(item.name);

    const dstPkgDir = join(targetNodeModules, item.name);
    if (options.isDevBuild || !existsSync(join(dstPkgDir, "package.json"))) {
      copyDirAtomic(srcPkgDir, dstPkgDir);
    }

    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (!visited.has(dep)) {
        queue.push({ name: dep, required: true, parentSrcDir: srcPkgDir });
      }
    }
    for (const optDep of Object.keys(manifest.optionalDependencies ?? {})) {
      if (!visited.has(optDep)) {
        queue.push({ name: optDep, required: false, parentSrcDir: srcPkgDir });
      }
    }
  }

  return verifyPinnedPackageClosure(targetNodeModules, options.rootPackages);
}

/**
 * Verifies that every required package in the transitive `dependencies` closure of `rootPackages`
 * is present under `targetNodeModules`.
 */
function verifyPinnedPackageClosure(
  targetNodeModules: string,
  rootPackages: readonly string[],
): boolean {
  const visited = new Set<string>();
  const queue = [...rootPackages];
  while (queue.length > 0) {
    const pkgName = queue.shift()!;
    if (visited.has(pkgName)) continue;
    visited.add(pkgName);
    const pkgDir = join(targetNodeModules, pkgName);
    const manifest = readPackageManifest(pkgDir);
    if (!manifest) return false;
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return true;
}

/**
 * Pins runtime helper bundles (`plugin-runner.mjs`, `page-codemode-worker.mjs`, `page-web.js`,
 * `page-web.css`) and any required external runtime dependencies (`quickjs-emscripten` transitive
 * closure for `page-codemode-worker.mjs`) into `<hq2Home>/run/<sanitizedBuildId>/` at daemon
 * startup so rebuilding `dist/` during a deferred upgrade never skews assets or workers of an
 * older live `hq2d`.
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
  const targetNodeModules = join(targetDir, "node_modules");
  const isDevBuild = sanitized === "dev" || options.buildId.includes("-dirty-");

  const sourceDistDir = resolveRuntimeDistDir(options.distDir);
  if (sourceDistDir) {
    mkdirSync(targetDir, { recursive: true });
    for (const filename of RUNTIME_BUNDLE_FILES) {
      if (filename === CODEMODE_WORKER_FILE) continue;
      const srcPath = join(sourceDistDir, filename);
      const dstPath = join(targetDir, filename);
      if (!existsSync(srcPath)) continue;
      if (!isDevBuild && existsSync(dstPath)) continue;
      copyFileAtomic(srcPath, dstPath);
    }

    // Pin page-codemode-worker.mjs ONLY after its required external dependency closure is pinned
    const srcWorkerPath = join(sourceDistDir, CODEMODE_WORKER_FILE);
    const dstWorkerPath = join(targetDir, CODEMODE_WORKER_FILE);
    if (existsSync(srcWorkerPath)) {
      const workerSrc = readFileSync(srcWorkerPath, "utf8");
      const requiresQuickJs = QUICKJS_IMPORT_RE.test(workerSrc);
      let depsReady = true;
      if (requiresQuickJs) {
        try {
          depsReady = pinPackageClosure({
            rootPackages: [QUICKJS_ROOT_PKG],
            sourceDistDir,
            targetDir,
            isDevBuild,
          });
        } catch {
          depsReady = false;
        }
      }
      if (depsReady) {
        if (isDevBuild || !existsSync(dstWorkerPath)) {
          copyFileAtomic(srcWorkerPath, dstWorkerPath);
        }
      }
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
  const codemodeWorkerPath = join(targetDir, CODEMODE_WORKER_FILE);
  const webJsPath = join(targetDir, "page-web.js");
  const webCssPath = join(targetDir, "page-web.css");

  // Safety guard: never return a pinned codemodeWorkerPath whose quickjs-emscripten closure is missing
  let validCodemodeWorkerPath: string | undefined;
  if (existsSync(codemodeWorkerPath)) {
    let workerHealthy = true;
    try {
      const pinnedWorkerSrc = readFileSync(codemodeWorkerPath, "utf8");
      if (QUICKJS_IMPORT_RE.test(pinnedWorkerSrc)) {
        workerHealthy = verifyPinnedPackageClosure(targetNodeModules, [QUICKJS_ROOT_PKG]);
      }
    } catch {
      workerHealthy = false;
    }
    if (workerHealthy) {
      validCodemodeWorkerPath = codemodeWorkerPath;
    }
  }

  return {
    dir: targetDir,
    ...(existsSync(pluginRunnerPath) ? { pluginRunnerPath } : {}),
    ...(validCodemodeWorkerPath ? { codemodeWorkerPath: validCodemodeWorkerPath } : {}),
    ...(existsSync(webJsPath) || existsSync(webCssPath) ? { webAssetsDir: targetDir } : {}),
  };
}
