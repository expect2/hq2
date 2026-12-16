import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "esbuild";

const rootDir = resolve(import.meta.dirname, "..");
const distDir = resolve(rootDir, "dist");
mkdirSync(distDir, { recursive: true });

function hashSourceTree(baseDir: string): string {
  const hash = createHash("sha256");
  const addPath = (relPath: string) => {
    const abs = join(baseDir, relPath);
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(abs).sort()) {
        if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
        addPath(join(relPath, entry));
      }
      return;
    }
    if (st.isFile()) {
      hash.update(relPath);
      hash.update("\0");
      hash.update(readFileSync(abs));
      hash.update("\0");
    }
  };
  addPath("package.json");
  addPath("bin");
  addPath("src");
  return hash.digest("hex").slice(0, 12);
}

function computeBuildId(): string {
  if (!existsSync(join(rootDir, ".git"))) return `nogit-${hashSourceTree(rootDir)}`;
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha) {
      const commitTs = execFileSync("git", ["show", "-s", "--format=%ct", "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const status = execFileSync("git", ["status", "--porcelain", "--", "src", "bin", "package.json"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!status) {
        return commitTs ? `${sha}-${commitTs}` : sha;
      }
      return `${sha}-dirty-${hashSourceTree(rootDir)}`;
    }
  } catch {
    // ignore outside git checkout (or worktree without parent .git access)
  }
  return `nogit-${hashSourceTree(rootDir)}`;
}

const buildId = computeBuildId();

// 1. Build daemon bundle (self-contained ESM for fast startup & remote SSH deployment)
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/daemon/entry.ts")],
  outfile: resolve(distDir, "hq2d.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  define: {
    __HQ2_BUILD_ID__: JSON.stringify(buildId),
  },
  external: ["esbuild", "typescript", "@opentui/core", "@opentui/react", "react"],
  banner: {
    js: "#!/usr/bin/env bun\n",
  },
});

// 2. Build plugin worker runner bundle
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/daemon/plugins/runner.ts")],
  outfile: resolve(distDir, "plugin-runner.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
});

// 2b. Build disposable Living Pages Code Mode QuickJS WASM worker bundle
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/pages/codemode-worker.ts")],
  outfile: resolve(distDir, "page-codemode-worker.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["quickjs-emscripten"],
});

// 2c. Build Living Pages collaborative web editor bundle (dist/page-web.js + dist/page-web.css)
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/pages/web/main.tsx")],
  outfile: resolve(distDir, "page-web.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  jsx: "automatic",
  jsxImportSource: "react",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});

// 3. Build CLI/TUI entry bundle (externals for native OpenTUI/React/esbuild)
await esbuild.build({
  entryPoints: [resolve(rootDir, "src/cli/index.ts")],
  outfile: resolve(distDir, "cli.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  jsx: "automatic",
  jsxImportSource: "@opentui/react",
  define: {
    "process.env.NODE_ENV": '"production"',
    __HQ2_BUILD_ID__: JSON.stringify(buildId),
  },
  external: [
    "@opentui/core",
    "@opentui/react",
    "react",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "string-width",
    "esbuild",
    "typescript",
  ],
});

try {
  chmodSync(resolve(distDir, "hq2d.mjs"), 0o755);
} catch {
  // ignore
}

console.log(
  "Built dist/hq2d.mjs, dist/plugin-runner.mjs, dist/page-codemode-worker.mjs, dist/page-web.js, dist/page-web.css, dist/cli.mjs",
);
