import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverIde2Repos,
  ensureGitInfoExclude,
  findWorkspaceRoot,
  inspectGitRepo,
} from "../src/daemon/worktree.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Git repo inspection & info/exclude helper", () => {
  it("inspects repo metadata and appends session-local exclude rules idempotently without creating worktrees", async () => {
    const base = mkdtempSync(join(tmpdir(), "hq2-git-"));
    tempDirs.push(base);
    const repoRoot = join(base, "demo-repo");
    mkdirSync(repoRoot, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "test@hq2.local"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.name", "HQ2 Test"], { cwd: repoRoot });
    writeFileSync(join(repoRoot, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot });

    const info = await inspectGitRepo(repoRoot);
    expect(info).not.toBeNull();
    expect(realpathSync(info!.repoRoot)).toBe(realpathSync(repoRoot));
    expect(info!.repoName).toBe("demo-repo");
    expect(info!.currentBranch).toBe("main");

    await ensureGitInfoExclude(repoRoot, ".agents/rules/hq2-session.md");
    await ensureGitInfoExclude(repoRoot, ".agents/rules/hq2-session.md");
    const exclude = readFileSync(join(repoRoot, ".git", "info", "exclude"), "utf8");
    const matches = exclude.split(/\r?\n/).filter((l) => l === ".agents/rules/hq2-session.md");
    expect(matches).toHaveLength(1);
  });

  it("discovers multi-repo child folders sorted dirty-first and resolves .hq2 workspace roots without .git", async () => {
    const base = mkdtempSync(join(tmpdir(), "hq2-multi-"));
    tempDirs.push(base);

    const workspaceDir = join(base, "platform");
    const apiDir = join(workspaceDir, "z-api");
    const webDir = join(workspaceDir, "a-web");
    mkdirSync(join(workspaceDir, ".hq2", "templates"), { recursive: true });
    mkdirSync(apiDir, { recursive: true });
    mkdirSync(webDir, { recursive: true });

    for (const dir of [apiDir, webDir]) {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@hq2.local"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "HQ2 Test"], { cwd: dir });
      writeFileSync(join(dir, "README.md"), "# repo\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
    }

    // Dirty `z-api` so it sorts ahead of alphabetically-earlier clean `a-web`
    writeFileSync(join(apiDir, "dirty.ts"), "export const x = 1;\n", "utf8");

    // Workspace root finds `.hq2/` even when parent folder has no `.git`
    expect(realpathSync(findWorkspaceRoot(workspaceDir)!)).toBe(realpathSync(workspaceDir));
    // And from inside a subdirectory of the workspace
    expect(realpathSync(findWorkspaceRoot(apiDir)!)).toBe(realpathSync(workspaceDir));

    // Multi-repo discovery returns both repos, dirty repo first!
    const found = await discoverIde2Repos(workspaceDir);
    expect(found).toHaveLength(2);
    expect(found[0]!.name).toBe("z-api");
    expect(found[0]!.dirtyCount).toBe(1);
    expect(found[1]!.name).toBe("a-web");
    expect(found[1]!.dirtyCount).toBe(0);

    // Non-repo empty folder returns []
    const emptyDir = join(base, "scratch");
    mkdirSync(emptyDir, { recursive: true });
    expect(await discoverIde2Repos(emptyDir)).toEqual([]);
  });
});
