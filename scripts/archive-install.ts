import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

type Source = { repo: string; ref: string };
type Release = Source & { root: string; previousRelease?: string; inputDigest?: string; releaseDigest?: string };
export const ARCHIVE_METADATA = ".hq2-archive.json";

function validateSource(source: Source): void {
  if (typeof source?.repo !== "string" ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/i.test(source.repo) ||
      /^\.{1,2}$/.test(source.repo.split("/")[1]!)) {
    throw new Error("Expected a GitHub repository in owner/repo form.");
  }
  if (typeof source.ref !== "string" || source.ref.includes("..") ||
      !source.ref.split("/").every(part => /^[a-z0-9_][a-z0-9_.+-]*$/i.test(part))) {
    throw new Error("Expected a GitHub branch, tag or commit as the archive ref.");
  }
}

const fixedInputs = [
  "package.json", "bun.lock", "tsconfig.json", "tsconfig.web.json", "bin/hq2.mjs",
  "scripts/build.ts", "scripts/archive-install.ts", "native/macos/hq2-viewer/main.swift",
  "plugins/slack/hq2-plugin.json", "plugins/desktop-notify/hq2-plugin.json",
];
const sourceTrees = [
  ["src", /\.(tsx?|css)$/],
  ["plugins/slack/src", /\.tsx?$/],
  ["plugins/desktop-notify/src", /\.tsx?$/],
  ["templates", /^templates\/(?:system\/)?[^/]+\.md$/],
] as const;
const inputRoots = [...fixedInputs, ...sourceTrees.map(([root]) => root)];
const excludedDirs = new Set(["node_modules", "dist", "build", "coverage", "tests", "__tests__", "__fixtures__"]);

function isInputFile(path: string): boolean {
  return fixedInputs.includes(path) || (!/\.(?:test|spec)\.tsx?$/.test(path) &&
    sourceTrees.some(([root, pattern]) => path.startsWith(root + "/") && pattern.test(path)));
}

// Walk only directories containing product inputs. Never copy symlinks, device
// files, dotfiles, dependency trees or prebuilt output from a local checkout.
function copyInputs(source: string, stage: string, archiveHome: string, dir = ""): void {
  for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || excludedDirs.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (join(source, path) === archiveHome) continue;
    const tree = sourceTrees.find(([root]) => path === root || path.startsWith(root + "/"));
    if (entry.isDirectory()) {
      if (tree || inputRoots.some(input => input.startsWith(path + "/"))) {
        copyInputs(source, stage, archiveHome, path);
      }
    } else if (isInputFile(path)) {
      if (!entry.isFile()) throw new Error(`Expected a regular file at ${path}.`);
      const dest = join(stage, path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(source, path), dest);
      chmodSync(dest, path === "bin/hq2.mjs" ? 0o755 : 0o644);
    }
  }
}

function managedHome(archiveHome: string, create: boolean): string {
  if (!isAbsolute(archiveHome) || basename(resolve(archiveHome)) !== "archive") {
    throw new Error("Expected an absolute HQ2 archive directory ending in /archive.");
  }
  archiveHome = resolve(archiveHome);
  for (const dir of [archiveHome, join(archiveHome, "releases")]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a managed directory at ${dir}.`);
  }
  return realpathSync(archiveHome);
}

// Hash file bytes, names, executable bits and link targets, independent of
// enumeration order and timestamps. Never follow dependency symlinks.
function treeDigest(root: string): string {
  const hash = createHash("sha256");
  function visit(dir: string): void {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (!dir && name === ARCHIVE_METADATA) continue;
      const path = join(dir, name);
      const file = join(root, path);
      const stat = lstatSync(file);
      if (stat.isDirectory()) {
        hash.update(JSON.stringify([path, "dir"]));
        visit(path);
      } else if (stat.isFile()) {
        hash.update(JSON.stringify([path, "file", stat.mode & 0o111, stat.size]));
        hash.update(readFileSync(file));
      } else if (stat.isSymbolicLink()) {
        hash.update(JSON.stringify([path, "link", readlinkSync(file)]));
      } else {
        throw new Error(`Unexpected archive release file at ${file}.`);
      }
    }
  }
  visit("");
  return hash.digest("hex");
}

function currentRelease(home: string): Release | undefined {
  const current = join(home, "current");
  const stat = lstatSync(current, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isSymbolicLink()) throw new Error(`Expected a managed symlink at ${current}.`);
  const target = readlinkSync(current);
  if (!/^releases\/release-[a-zA-Z0-9]+$/.test(target)) throw new Error(`Invalid archive target at ${current}.`);
  const root = join(home, target);
  if (realpathSync(root) !== root) throw new Error(`Invalid managed release directory at ${root}.`);
  const path = join(root, ARCHIVE_METADATA);
  if (!lstatSync(path).isFile()) throw new Error(`Invalid archive metadata at ${path}.`);
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  if (metadata?.version !== 1 || metadata.release !== basename(root)) {
    throw new Error(`Invalid managed release metadata at ${path}.`);
  }
  validateSource(metadata);
  return { ...metadata, root };
}

// The predecessor comes only from a previously activated release. A concurrent
// build and unrelated directories under releases/ are never cleanup candidates.
function prunePredecessor(home: string, previous: Release): void {
  const name = previous.previousRelease;
  if (typeof name !== "string" || !/^release-[a-zA-Z0-9]+$/.test(name) || name === basename(previous.root)) return;
  const root = join(home, "releases", name);
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    const path = join(root, ARCHIVE_METADATA);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    const metadata = JSON.parse(readFileSync(path, "utf8"));
    if (metadata?.version === 1 && metadata.release === name) rmSync(root, { recursive: true });
  } catch (err) {
    console.warn(`Could not clean up old hq2 release at ${root}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function publish(sourceDir: string, home: string, source: Source, expected: Release | undefined): boolean {
  const stage = mkdtempSync(join(home, "releases", "release-"));
  let published = false;
  try {
    copyInputs(sourceDir, stage, home);
    for (const file of ["bun.lock", "bin/hq2.mjs", "scripts/archive-install.ts"]) {
      if (!lstatSync(join(stage, file)).isFile()) throw new Error(`Missing archive input ${file}.`);
    }
    if (JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).name !== "hq2") {
      throw new Error("Expected an hq2 source archive.");
    }
    const inputDigest = treeDigest(stage);
    if (expected && expected.inputDigest === inputDigest && expected.repo === source.repo && expected.ref === source.ref) {
      let intact = false;
      try { intact = expected.releaseDigest === treeDigest(expected.root); } catch { /* rebuild unreadable releases */ }
      if (intact) {
        if (currentRelease(home)?.root !== expected.root) throw new Error("The current archive release changed. Retry the update.");
        return false;
      }
    }
    for (const args of [["install", "--frozen-lockfile"], ["run", "build"]]) {
      execFileSync(process.execPath, args, { cwd: stage, stdio: "inherit" });
    }
    for (const output of ["dist/cli.mjs", "dist/hq2d.mjs"]) {
      if (!lstatSync(join(stage, output)).isFile()) throw new Error(`Missing archive build output ${output}.`);
    }
    writeFileSync(join(stage, ARCHIVE_METADATA), JSON.stringify({
      version: 1, release: basename(stage), previousRelease: expected && basename(expected.root),
      repo: source.repo, ref: source.ref, inputDigest, releaseDigest: treeDigest(stage),
    }) + "\n", { flag: "wx", mode: 0o600 });

    // Serialize just the compare-and-rename. A slow build cannot supersede a
    // release that was activated after this install/update began.
    const lock = join(home, ".switch-current");
    try {
      mkdirSync(lock, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      throw new Error(`Archive switch locked at ${lock}. Retry after the active installer finishes. If it exited, remove the stale lock.`);
    }
    try {
      if (currentRelease(home)?.root !== expected?.root) {
        throw new Error("The current archive release changed. Rerun from the current installation.");
      }
      const link = join(lock, "next");
      symlinkSync(relative(home, stage), link);
      renameSync(link, join(home, "current"));
      published = true;
      if (expected) prunePredecessor(home, expected);
      return true;
    } finally {
      rmSync(lock, { recursive: true });
    }
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true });
  }
}

export function installArchive(sourceDir: string, archiveHome: string, source: Source): void {
  validateSource(source);
  const home = managedHome(archiveHome, true);
  publish(realpathSync(sourceDir), home, source, currentRelease(home));
}

function downloadSource(temp: string, source: Source): string {
  const archive = join(temp, "source.tar.gz");
  const maxDownload = 64 * 1024 * 1024;
  const refPath = source.ref.split("/").map(encodeURIComponent).join("/");
  const url = `https://codeload.github.com/${source.repo}/tar.gz/${refPath}`;
  execFileSync("curl", [
    "-q", "--proto", "=https", "--fail", "--silent", "--show-error", "--max-filesize", String(maxDownload),
    "--output", archive, "--", url,
  ], { stdio: "inherit" });

  // Select regular product files by exact member name. Unrelated docs and
  // their links never reach the filesystem. List and extract the same set.
  if (lstatSync(archive).size > maxDownload) throw new Error("Source archive exceeds the download limit.");
  const tar = join(temp, "source.tar");
  writeFileSync(tar, gunzipSync(readFileSync(archive), { maxOutputLength: 128 * 1024 * 1024 }));
  const env = { PATH: process.env.PATH, LC_ALL: "C", COPYFILE_DISABLE: "1" };
  const options = { env, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" as const };
  const names = execFileSync("tar", ["-tf", tar], options).trimEnd().split("\n");
  const root = names[0]!.split("/")[0]!;
  if (!/^[a-z0-9_.-]+$/i.test(root)) throw new Error("Invalid source archive root.");
  const members = names.filter(name => {
    const [top, ...parts] = name.replace(/\/$/, "").split("/");
    if (top !== root || [top, ...parts].some(p => !p || p === "." || p === "..")) throw new Error("Unsafe archive path.");
    if (name.endsWith("/") || parts.some(p => p.startsWith(".") || excludedDirs.has(p))) return false;
    if (!isInputFile(parts.join("/"))) return false;
    // BSD tar treats member selectors as patterns. Admit only literal selectors.
    if (!/^[a-z0-9_.+@ /-]+$/i.test(name)) throw new Error("Unsupported product filename in source archive.");
    return true;
  });
  if (!members.length) throw new Error("Missing product files in source archive.");
  const list = join(temp, "members");
  writeFileSync(list, members.join("\0") + "\0");
  const selection = ["--no-recursion", "--null", "-T", list];
  const entries = execFileSync("tar", ["-tvf", tar, ...selection], options).trimEnd().split("\n");
  if (entries.some(line => !line.startsWith("-"))) throw new Error("Expected regular product files in source archive.");
  const extracted = join(temp, "source");
  mkdirSync(extracted, { mode: 0o700 });
  execFileSync("tar", ["-xf", tar, "--no-same-owner", "--no-same-permissions", "-C", extracted, ...selection], options);
  return join(extracted, root);
}

export function updateArchive(root: string): boolean {
  const invoked = realpathSync(root);
  const home = managedHome(dirname(dirname(invoked)), false);
  const current = currentRelease(home);
  if (current?.root !== invoked) throw new Error("Run hq2 update from the current managed archive release.");
  const temp = mkdtempSync(join(home, ".download-"));
  try {
    return publish(downloadSource(temp, current), home, current, current);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main && basename(import.meta.path) === "archive-install.ts") {
  try {
    const [dir, home, repo, ref] = process.argv.slice(2);
    if (process.argv.length !== 6 || !dir || !home || !repo || !ref) {
      throw new Error("Usage: bun scripts/archive-install.ts SOURCE_DIR ARCHIVE_HOME OWNER/REPO REF");
    }
    installArchive(dir, home, { repo, ref });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
