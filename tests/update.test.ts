import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const sourceRoot = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(layout: "managed" | "linked" = "linked") {
  const root = mkdtempSync(join(tmpdir(), "hq2-update-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const hq2Home = join(home, ".hq2");
  const bin = join(home, ".local/bin");
  const upstream = join(root, "upstream");
  const install = layout === "managed" ? join(hq2Home, "app") : join(root, "local clone");
  const caller = layout === "managed" ? join(root, "caller") : join(hq2Home, "app");
  for (const dir of [hq2Home, bin, upstream]) mkdirSync(dir, { recursive: true });

  // Limit subprocesses to the fixture's launcher, Bun and Git. Git may only use local remotes.
  for (const tool of ["bun", "git"]) {
    symlinkSync(execFileSync("which", [tool], { encoding: "utf8" }).trim(), join(bin, tool));
  }
  const env = {
    HOME: home, HQ2_HOME: hq2Home, PATH: bin, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Update Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Update Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (repo: string, value: string) => {
    writeFileSync(join(repo, "revision"), value);
    git(repo, "add", ".");
    git(repo, "commit", "-m", value);
    return git(repo, "rev-parse", "HEAD");
  };
  git(upstream, "init", "-b", "release");
  for (const file of ["bin/hq2.mjs", "src/cli/update.ts", "src/cli/operator.ts", "src/shared/source-repo.ts"]) {
    mkdirSync(join(upstream, dirname(file)), { recursive: true });
    cpSync(join(sourceRoot, file), join(upstream, file));
  }
  // Sentinel for the optional post-build step. All vendor processes stay outside this Git fixture.
  writeFileSync(join(upstream, "src/cli/update-harnesses.ts"), `
    import { writeFileSync } from "node:fs";
    export function updateHarnesses() {
      writeFileSync(process.env.HQ2_HOME + "/harness-check", "called");
      return !process.env.FAIL_HARNESS;
    }
  `);
  writeFileSync(join(upstream, ".gitignore"), "/dist/\n/node_modules/\n");
  writeFileSync(join(upstream, "package.json"), JSON.stringify({
    name: "hq2", version: "1.0.0", dependencies: { marker: "file:./marker" },
    scripts: { build: "bun build-fixture.ts" },
  }));
  mkdirSync(join(upstream, "marker"));
  writeFileSync(join(upstream, "marker/package.json"), JSON.stringify({ name: "marker", version: "1.0.0" }));
  writeFileSync(join(upstream, "build-fixture.ts"), `
    import marker from "marker/package.json";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    mkdirSync("dist", { recursive: true });
    if (process.env.FAIL_BUILD) {
      writeFileSync("dist/cli.mjs", "throw new Error('incomplete build')");
      process.exit(1);
    }
    writeFileSync("dist/asset", marker.name + " " + readFileSync("revision", "utf8"));
  `);
  execFileSync("bun", ["install", "--lockfile-only"], { cwd: upstream, env, stdio: "pipe" });
  const initial = commit(upstream, "initial");
  git(root, "clone", ...(layout === "managed" ? ["--depth=1"] : []), "-o", "publishing", pathToFileURL(upstream).href, install);
  git(install, "branch", "-m", "operator");
  git(root, "clone", upstream, caller);
  const hq2 = join(bin, "hq2");
  symlinkSync(join(install, "bin/hq2.mjs"), hq2);
  const invoke = (args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(hq2, ["update", ...args], { cwd: caller, env: { ...env, ...extraEnv }, encoding: "utf8" });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return { git, commit, install, caller, upstream, initial, invoke, hq2Home };
}

describe("hq2 update", { timeout: 90_000 }, () => {
  it.each(["managed", "linked"] as const)("fast-forwards and builds the invoked %s install", (layout) => {
    const { git, commit, install, caller, upstream, initial, invoke } = fixture(layout);
    const next = commit(upstream, "release two");
    if (layout === "linked") git(install, "config", "branch.operator.mergeOptions", "--squash");
    // Git hook environments can still point at the caller even after changing directory.
    const result = invoke([], layout === "linked" ? {
      GIT_DIR: join(caller, ".git"),
      GIT_WORK_TREE: caller,
      GIT_INDEX_FILE: join(caller, ".git/index"),
    } : {});
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("hq2 restart");
    expect(git(install, "rev-parse", "HEAD")).toBe(next);
    expect(git(install, "branch", "--show-current")).toBe("operator");
    expect(readFileSync(join(install, "dist/asset"), "utf8")).toBe("marker release two");
    expect(git(caller, "rev-parse", "HEAD")).toBe(initial);
    expect(existsSync(join(caller, "dist"))).toBe(false);
  });

  it("fast-forwards an untracked local branch from the origin default, preserving its name and untracked files", () => {
    const { git, commit, install, upstream, invoke } = fixture();
    git(install, "remote", "rename", "publishing", "origin");
    git(install, "branch", "--unset-upstream");
    git(install, "remote", "set-head", "origin", "--delete");
    const next = commit(upstream, "release from default branch");
    writeFileSync(join(install, "notes"), "local notes");
    const updated = invoke();
    expect(updated.status, updated.output).toBe(0);
    expect(git(install, "rev-parse", "HEAD")).toBe(next);
    expect(git(install, "branch", "--show-current")).toBe("operator");
    expect(git(install, "for-each-ref", "--format=%(upstream)", "refs/heads/operator")).toBe("");
    expect(readFileSync(join(install, "notes"), "utf8")).toBe("local notes");
    const local = commit(install, "private work");
    expect(invoke().status).not.toBe(0);
    expect(git(install, "rev-parse", "HEAD")).toBe(local);
  });

  it("refuses a broken tracking configuration even when origin is available", () => {
    const { git, commit, install, upstream, initial, invoke } = fixture();
    git(install, "remote", "rename", "publishing", "origin");
    git(install, "config", "branch.operator.remote", "missing-fork");
    commit(upstream, "wrong update source");
    const result = invoke();
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("invalid upstream");
    expect(git(install, "rev-parse", "HEAD")).toBe(initial);
  });

  it("can retry a failed build after HEAD has already fast-forwarded", () => {
    const { git, commit, install, upstream, invoke } = fixture();
    const next = commit(upstream, "build retry");
    expect(invoke([], { FAIL_BUILD: "1" }).status).not.toBe(0);
    expect(git(install, "rev-parse", "HEAD")).toBe(next);
    expect(existsSync(join(install, "dist/asset"))).toBe(false);
    const retry = invoke();
    expect(retry.status, retry.output).toBe(0);
    expect(readFileSync(join(install, "dist/asset"), "utf8")).toBe("marker build retry");
  });

  it("preserves staged, unstaged and untracked work", () => {
    const { git, commit, install, upstream, initial, invoke } = fixture();
    commit(upstream, "release two");
    writeFileSync(join(install, "revision"), "staged");
    git(install, "add", "revision");
    writeFileSync(join(install, "revision"), "unstaged");
    writeFileSync(join(install, "untracked"), "mine");
    const result = invoke();
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/dirty|changes|working tree/i);
    expect(git(install, "rev-parse", "HEAD")).toBe(initial);
    expect(git(install, "show", ":revision")).toBe("staged");
    expect(readFileSync(join(install, "revision"), "utf8")).toBe("unstaged");
    expect(readFileSync(join(install, "untracked"), "utf8")).toBe("mine");
    expect(existsSync(join(install, "dist"))).toBe(false);
  });

  it("builds a branch with local commits and preserves them if the upstream later diverges", () => {
    const { git, commit, install, upstream, invoke } = fixture();
    const local = commit(install, "local change");
    const ahead = invoke();
    expect(ahead.status, ahead.output).toBe(0);
    expect(readFileSync(join(install, "dist/asset"), "utf8")).toBe("marker local change");
    commit(upstream, "different change");
    const result = invoke();
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/diverg|fast.forward/i);
    expect(git(install, "rev-parse", "HEAD")).toBe(local);
    expect(git(install, "branch", "--show-current")).toBe("operator");
  });

  it("diagnoses a missing upstream and a detached pin without changing either", () => {
    const { git, install, upstream, initial, invoke } = fixture();
    git(upstream, "branch", "-m", "renamed-release");
    const deleted = invoke();
    expect(deleted.status).not.toBe(0);
    expect(deleted.output).toMatch(/upstream|release/i);
    git(install, "branch", "--unset-upstream");
    const missing = invoke();
    expect(missing.status).not.toBe(0);
    expect(missing.output).toMatch(/upstream|tracking/i);
    expect(git(install, "branch", "--show-current")).toBe("operator");
    git(install, "checkout", "--detach", initial);
    const pinned = invoke();
    expect(pinned.status).not.toBe(0);
    expect(pinned.output).toMatch(/detach|pin/i);
    expect(git(install, "branch", "--show-current")).toBe("");
    expect(git(install, "rev-parse", "HEAD")).toBe(initial);
    expect(existsSync(join(install, "dist"))).toBe(false);
  });

  it("runs the optional harness step only after a successful operator update and reports partial failure", () => {
    const { invoke, hq2Home } = fixture();
    const marker = join(hq2Home, "harness-check");
    expect(invoke().status).toBe(0);
    expect(invoke(["--harnesses"], { HQ2_SESSION_ID: "test-agent" }).status).not.toBe(0);
    expect(invoke(["--harnesses"], { FAIL_BUILD: "1" }).status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(invoke(["--harnesses"], { FAIL_HARNESS: "1" }).status).toBe(1);
    expect(readFileSync(marker, "utf8")).toBe("called");
  });

  it("shows command help and restricts mutation to the operator", () => {
    const { git, commit, install, upstream, initial, invoke } = fixture();
    commit(upstream, "pending change");
    const help = invoke(["--help"]);
    expect(help.status, help.output).toBe(0);
    expect(help.output).toMatch(/hq2 update/);
    const agent = invoke([], { HQ2_SESSION_ID: "test-agent" });
    expect(agent.status).not.toBe(0);
    expect(agent.output).toMatch(/operator|agent session/i);
    expect(git(install, "rev-parse", "HEAD")).toBe(initial);
    expect(existsSync(join(install, "dist"))).toBe(false);
  });
});
