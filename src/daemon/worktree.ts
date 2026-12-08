import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { sanitizeSlug } from "../shared/callsigns.js";
import { getHq2Paths } from "../shared/paths.js";
import type { Ide2RepoCandidate } from "../shared/protocol.js";

const execFileAsync = promisify(execFile);

const GIT_LOCK_ERROR_RE =
  /\.lock|Unable to create .*lock|another git process|index\.lock|cannot lock ref/i;
const GIT_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;

const repoWorktreeQueues = new Map<string, Promise<unknown>>();

function canonicalRepoLockKey(repoRoot: string): string {
  const abs = resolve(repoRoot);
  let target = abs;
  try {
    const commonDir = execFileSync(
      "git",
      ["-C", abs, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    if (commonDir) {
      target = resolve(abs, commonDir);
    }
  } catch {
    try {
      const commonDir = execFileSync("git", ["-C", abs, "rev-parse", "--git-common-dir"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (commonDir) {
        target = resolve(abs, commonDir);
      }
    } catch {
      // Not a Git repository or git unavailable: fall back to canonical directory path.
    }
  }
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/**
 * Serializes mutating Git worktree/branch operations per repository within this daemon process
 * (keyed by Git's canonical common directory so linked worktrees share the same lock as their
 * primary checkout) so concurrent `hq2 spawn` / `hq2 spawn done` calls never contend on
 * `.git/worktrees` or locks.
 */
export async function withRepoWorktreeLock<T>(
  repoRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = canonicalRepoLockKey(repoRoot);
  const prev = repoWorktreeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  repoWorktreeQueues.set(key, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeQueues.get(key) === chained) {
      repoWorktreeQueues.delete(key);
    }
  }
}

export function isGitLockError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const combined = [e.stderr, e.stdout, e.message]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join("\n");
  return GIT_LOCK_ERROR_RE.test(combined);
}

async function execGitWithLockRetry(
  cwd: string,
  args: string[],
  options?: { maxBuffer?: number; retryDelaysMs?: readonly number[] },
): Promise<{ stdout: string; stderr: string }> {
  const delays = options?.retryDelaysMs ?? GIT_LOCK_RETRY_DELAYS_MS;
  let attempt = 0;
  while (true) {
    try {
      return await execFileAsync("git", args, {
        cwd,
        maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
      });
    } catch (err) {
      if (!isGitLockError(err) || attempt >= delays.length) {
        throw err;
      }
      const delayMs = delays[attempt]!;
      attempt += 1;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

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

export interface ManagedWorktreeResult {
  worktreePath: string;
  branch: string;
  baseRef: string;
}

export interface WorktreeInspection {
  exists: boolean;
  head?: string;
  diffStat?: string;
  porcelain: string;
  dirty: boolean;
  merged: boolean;
  mergeTarget: string;
  reason?: string;
}

async function resolveGitCommitSha(repoRoot: string, ref: string): Promise<string | null> {
  try {
    const sha = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return sha || null;
  } catch {
    return null;
  }
}

async function resolveGitRef(repoRoot: string, candidates: Array<string | undefined>): Promise<string> {
  for (const cand of candidates) {
    const ref = cand?.trim();
    if (!ref) continue;
    if (await resolveGitCommitSha(repoRoot, ref)) {
      return ref;
    }
  }
  return "HEAD";
}

function isPathInsideDir(targetPath: string, containerDir: string): boolean {
  const resolveWithRealpath = (p: string): string => {
    const abs = resolve(p);
    if (existsSync(abs)) {
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    }
    const parent = dirname(abs);
    if (existsSync(parent)) {
      try {
        return join(realpathSync(parent), basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  };
  const realContainer = resolveWithRealpath(containerDir);
  const realTarget = resolveWithRealpath(targetPath);
  const rel = relative(realContainer, realTarget);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !rel.startsWith("/"));
}

/**
 * Creates a managed Git worktree under `~/.hq2/worktrees/<workId>` on branch `hq2-work/<workId>`
 * for an ephemeral `hq2 spawn` work session. Never copies local `.env` or untracked files.
 */
export async function createManagedWorktree(params: {
  repoRoot: string;
  workId: string;
  baseRef?: string;
  hq2Home?: string;
}): Promise<ManagedWorktreeResult> {
  return withRepoWorktreeLock(params.repoRoot, async () => {
    const safeId = sanitizeSlug(params.workId) || "work";
    const paths = getHq2Paths(params.hq2Home);
    mkdirSync(paths.worktreesDir, { recursive: true });
    const worktreePath = join(paths.worktreesDir, safeId);
    if (!isPathInsideDir(worktreePath, paths.worktreesDir)) {
      throw new Error(`Refused to create worktree outside managed directory: ${worktreePath}`);
    }
    if (existsSync(worktreePath)) {
      throw new Error(`Worktree path already exists: ${worktreePath}`);
    }
    const branch = `hq2-work/${safeId}`;
    const resolvedBase = await resolveGitRef(params.repoRoot, [params.baseRef, "HEAD"]);
    await execGitWithLockRetry(
      params.repoRoot,
      ["worktree", "add", "-b", branch, worktreePath, resolvedBase],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    return { worktreePath, branch, baseRef: resolvedBase };
  });
}

/**
 * Inspects a managed worktree for git HEAD, diff stat, cleanliness (`git status --porcelain`),
 * and whether its HEAD is merged into `main`.
 * - Fails CLOSED on dirty check errors and includes all untracked files & submodules.
 * - Resolves `main` (`refs/heads/main`, else `refs/remotes/origin/main`) to a concrete SHA in
 *   `repoRoot`; never falls back to `HEAD` (which would vacuously pass `merge-base --is-ancestor`).
 *   If no `main` ref exists in `repoRoot`, treats the worktree as unmerged.
 */
export async function inspectWorktreeState(params: {
  repoRoot: string;
  worktreePath: string;
  branch?: string;
  baseRef?: string;
}): Promise<WorktreeInspection> {
  const mainRefCandidates = ["refs/heads/main", "refs/remotes/origin/main"];
  let mergeTarget = "main";
  let mergeTargetSha: string | null = null;
  for (const ref of mainRefCandidates) {
    const sha = await resolveGitCommitSha(params.repoRoot, ref);
    if (sha) {
      mergeTarget = ref === "refs/heads/main" ? "main" : "origin/main";
      mergeTargetSha = sha;
      break;
    }
  }

  if (!existsSync(params.worktreePath)) {
    return {
      exists: false,
      porcelain: "",
      dirty: false,
      merged: true,
      mergeTarget,
    };
  }

  let head: string | undefined;
  let headFull: string | undefined;
  try {
    head = await runGit(params.worktreePath, ["rev-parse", "--short", "HEAD"]);
    headFull = await runGit(params.worktreePath, ["rev-parse", "HEAD"]);
  } catch {
    head = undefined;
    headFull = undefined;
  }

  let porcelain = "";
  let dirty = false;
  let statusError: string | undefined;
  try {
    porcelain = await runGit(params.worktreePath, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    dirty = porcelain.length > 0;
  } catch (err) {
    // Fail CLOSED: an unreadable git status must NEVER be treated as clean!
    dirty = true;
    statusError = err instanceof Error ? err.message : String(err);
  }

  let diffStat: string | undefined;
  try {
    const diffBase =
      mergeTargetSha ??
      (params.baseRef ? await resolveGitCommitSha(params.repoRoot, params.baseRef) : null);
    const committed = diffBase
      ? await runGit(params.worktreePath, ["diff", "--stat", `${diffBase}...HEAD`])
      : "";
    const working = dirty && !statusError ? await runGit(params.worktreePath, ["diff", "--stat"]) : "";
    const parts = [committed, working ? `Uncommitted:\n${working}` : ""].filter(Boolean);
    diffStat = parts.join("\n") || undefined;
  } catch {
    diffStat = undefined;
  }

  let merged = false;
  if (mergeTargetSha && headFull) {
    try {
      await execFileAsync("git", ["merge-base", "--is-ancestor", headFull, mergeTargetSha], {
        cwd: params.repoRoot,
        maxBuffer: 4 * 1024 * 1024,
      });
      merged = true;
    } catch {
      merged = false;
    }
  } else {
    merged = false;
  }

  const reasons: string[] = [];
  if (statusError) {
    reasons.push("could not verify git status");
  } else if (dirty) {
    const fileCount = porcelain.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    reasons.push(`${fileCount} uncommitted ${fileCount === 1 ? "change" : "changes"}`);
  }
  if (!mergeTargetSha) {
    reasons.push("no main branch found in repo to verify merge against");
  } else if (!merged) {
    reasons.push(`branch ${params.branch ?? "work"} is not merged into ${mergeTarget}`);
  }

  return {
    exists: true,
    head,
    diffStat,
    porcelain,
    dirty,
    merged,
    mergeTarget,
    ...(reasons.length > 0 ? { reason: reasons.join(" and ") } : {}),
  };
}

/**
 * Removes a managed ephemeral worktree strictly inside `<hq2Home>/worktrees/`.
 * Refuses any path outside the managed worktrees directory (verified via realpath).
 */
export async function removeManagedWorktree(params: {
  repoRoot: string;
  worktreePath: string;
  branch?: string;
  force?: boolean;
  hq2Home?: string;
}): Promise<{ removed: boolean; reason?: string }> {
  const paths = getHq2Paths(params.hq2Home);
  if (!isPathInsideDir(params.worktreePath, paths.worktreesDir)) {
    return {
      removed: false,
      reason: `Refused to remove path outside managed worktrees directory: ${params.worktreePath}`,
    };
  }

  return withRepoWorktreeLock(params.repoRoot, async () => {
    if (!existsSync(params.worktreePath)) {
      if (params.branch) {
        await execGitWithLockRetry(params.repoRoot, [
          "branch",
          params.force ? "-D" : "-d",
          params.branch,
        ]).catch(() => {});
      }
      return { removed: true };
    }

    const removeArgs = params.force
      ? ["worktree", "remove", "--force", params.worktreePath]
      : ["worktree", "remove", params.worktreePath];

    try {
      await execGitWithLockRetry(params.repoRoot, removeArgs, {
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { removed: false, reason: msg };
    }

    if (params.branch) {
      await execGitWithLockRetry(params.repoRoot, [
        "branch",
        params.force ? "-D" : "-d",
        params.branch,
      ]).catch(() => {});
    }
    return { removed: true };
  });
}
