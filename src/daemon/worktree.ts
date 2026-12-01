import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { sanitizeSlug } from "../shared/callsigns.js";
import { getHq2Paths } from "../shared/paths.js";
import type { Ide2RepoCandidate } from "../shared/protocol.js";

const execFileAsync = promisify(execFile);

export interface GitRepoInfo {
  repoRoot: string;
  repoName: string;
  originUrl?: string;
  currentBranch?: string;
  defaultBaseRef: string;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function inspectGitRepo(cwd: string): Promise<GitRepoInfo | null> {
  try {
    const repoRoot = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const repoName = basename(repoRoot);
    let originUrl: string | undefined;
    try {
      originUrl = await runGit(repoRoot, ["remote", "get-url", "origin"]);
    } catch {
      originUrl = undefined;
    }
    let currentBranch: string | undefined;
    try {
      currentBranch = await runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (currentBranch === "HEAD") currentBranch = undefined;
    } catch {
      currentBranch = undefined;
    }

    let defaultBaseRef = currentBranch ?? "HEAD";
    try {
      const originHead = await runGit(repoRoot, [
        "symbolic-ref",
        "--short",
        "refs/remotes/origin/HEAD",
      ]);
      if (originHead) defaultBaseRef = originHead.replace(/^origin\//, "");
    } catch {
      // Keep currentBranch / HEAD
    }

    return {
      repoRoot,
      repoName,
      originUrl,
      currentBranch,
      defaultBaseRef,
    };
  } catch {
    return null;
  }
}

/**
 * Ensures a remote repository clone exists on this host at `~/.hq2/repos/<slug>-<hash8>`
 * when spawning cross-host agents without a pre-cloned checkout.
 * Note: Never uploads local `.env` files across SSH.
 */
export async function ensureRemoteRepoClone(params: {
  originUrl: string;
  hq2Home?: string;
}): Promise<string> {
  const paths = getHq2Paths(params.hq2Home);
  mkdirSync(paths.reposDir, { recursive: true });
  const cleanedName = params.originUrl
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .filter(Boolean)
    .slice(-2)
    .join("-");
  const slug = sanitizeSlug(cleanedName) || "repo";
  const hash8 = createHash("sha256").update(params.originUrl).digest("hex").slice(0, 8);
  const targetDir = join(paths.reposDir, `${slug}-${hash8}`);

  if (existsSync(join(targetDir, ".git"))) {
    await execFileAsync("git", ["fetch", "--all", "--prune"], { cwd: targetDir }).catch(() => {});
    return targetDir;
  }

  await execFileAsync("git", ["clone", params.originUrl, targetDir], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return targetDir;
}

/**
 * Ensures `.git/info/exclude` contains `pattern` so session-local rule files
 * (e.g. `.agents/rules/hq2-session.md`) stay invisible to `git status`.
 */
export async function ensureGitInfoExclude(cwd: string, pattern: string): Promise<void> {
  try {
    const gitCommonDir = await runGit(cwd, ["rev-parse", "--git-common-dir"]);
    const resolvedGitDir = resolve(cwd, gitCommonDir);
    const excludePath = join(resolvedGitDir, "info", "exclude");
    mkdirSync(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/);
    if (!lines.includes(pattern)) {
      const next =
        existing.endsWith("\n") || existing === ""
          ? `${existing}${pattern}\n`
          : `${existing}\n${pattern}\n`;
      writeFileSync(excludePath, next, "utf8");
    }
  } catch {
    // Non-git cwd: nothing to exclude
  }
}

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
  ".cache",
  "Library",
  "Applications",
]);

/**
 * Resolves the nearest workspace / project root for `.hq2/` config & templates.
 * Works for BOTH single Git repositories AND multi-repo parent folders that contain `.hq2/`.
 * Never treats `$HOME` itself as a workspace (because `~/.hq2` is the global hq2 home).
 */
export function findWorkspaceRoot(startDir: string): string | null {
  if (!startDir || !existsSync(startDir)) return null;
  const home = resolve(homedir());
  let current = resolve(startDir);

  // If a file path was passed, start at its directory
  try {
    if (!statSync(current).isDirectory()) {
      current = dirname(current);
    }
  } catch {
    return null;
  }

  let nearestGitRoot: string | null = null;

  while (true) {
    if (current !== home) {
      if (existsSync(join(current, ".hq2"))) {
        return current;
      }
      if (!nearestGitRoot && existsSync(join(current, ".git"))) {
        nearestGitRoot = current;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return nearestGitRoot;
}

async function getGitDirtyCount(repoPath: string): Promise<number> {
  try {
    const out = await runGit(repoPath, ["status", "--porcelain"]);
    if (!out) return 0;
    return out.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/**
 * Discovers Git repository targets suitable for `ide2` starting from `dir`:
 * 1. If `dir` is inside a Git repo (or worktree), returns `[thatRepo]`.
 * 2. Otherwise (e.g. a multi-repo parent folder), scans child directories up to `maxDepth`
 *    (default 2, skipping `$HOME` and `/` to avoid scanning an entire home directory)
 *    for `.git` repos, annotated with branch & dirty count and sorted dirty-first.
 */
export async function discoverIde2Repos(
  dir: string,
  options?: { host?: string; maxDepth?: number; maxRepos?: number },
): Promise<Ide2RepoCandidate[]> {
  if (!dir || !existsSync(dir)) return [];
  const absDir = resolve(dir);
  const host = options?.host ?? "local";
  const maxDepth = options?.maxDepth ?? 2;
  const maxRepos = options?.maxRepos ?? 24;

  // 1. Direct git repo or worktree
  const direct = await inspectGitRepo(absDir);
  if (direct) {
    const dirtyCount = await getGitDirtyCount(direct.repoRoot);
    return [
      {
        host,
        path: direct.repoRoot,
        name: direct.repoName,
        branch: direct.currentBranch,
        dirtyCount,
      },
    ];
  }

  // 2. Skip scanning $HOME or filesystem root (not a multi-repo project folder)
  const home = resolve(homedir());
  if (absDir === home || absDir === dirname(absDir)) {
    return [];
  }

  // 3. Breadth-first scan of child directories for `.git` repos
  const repoRoots: string[] = [];
  const queue: Array<{ path: string; depth: number }> = [{ path: absDir, depth: 0 }];

  while (queue.length > 0 && repoRoots.length < maxRepos) {
    const item = queue.shift()!;
    if (item.depth >= maxDepth) continue;

    let entries;
    try {
      entries = readdirSync(item.path, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || IGNORED_SCAN_DIRS.has(entry.name)) continue;

      const childPath = join(item.path, entry.name);
      if (existsSync(join(childPath, ".git"))) {
        repoRoots.push(childPath);
        if (repoRoots.length >= maxRepos) break;
      } else if (item.depth + 1 < maxDepth) {
        queue.push({ path: childPath, depth: item.depth + 1 });
      }
    }
  }

  const candidates = await Promise.all(
    repoRoots.map(async (repoPath): Promise<Ide2RepoCandidate> => {
      const info = await inspectGitRepo(repoPath);
      const dirtyCount = await getGitDirtyCount(repoPath);
      return {
        host,
        path: info?.repoRoot ?? repoPath,
        name: info?.repoName ?? basename(repoPath),
        branch: info?.currentBranch,
        dirtyCount,
      };
    }),
  );

  return sortIde2RepoCandidates(candidates);
}

export function sortIde2RepoCandidates(candidates: Ide2RepoCandidate[]): Ide2RepoCandidate[] {
  const byKey = new Map<string, Ide2RepoCandidate>();
  for (const c of candidates) {
    const key = `${c.host}:${resolve(c.path)}`;
    const prev = byKey.get(key);
    if (!prev || c.dirtyCount > prev.dirtyCount) {
      byKey.set(key, c);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    if (b.dirtyCount !== a.dirtyCount) return b.dirtyCount - a.dirtyCount;
    return a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
  });
}
