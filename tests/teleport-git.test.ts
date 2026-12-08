import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportGitWorkspace,
  inspectGitWorkspace,
  isSecretEnvPath,
  materializeGitWorkspace,
  resolveTargetCwd,
  type TeleportGitPayload,
} from "../src/daemon/teleport-git.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "hq2-tp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.email", "test@hq2.local"]);
  git(dir, ["config", "user.name", "HQ2 Test"]);
}

function initBareOriginWithTwoClones(root: string): {
  origin: string;
  repoA: string;
  repoB: string;
  initialSha: string;
} {
  const origin = join(root, "origin.git");
  const repoA = join(root, "host-a");
  const repoB = join(root, "host-b");

  mkdirSync(origin, { recursive: true });
  git(origin, ["init", "--bare", "-b", "main"]);

  initRepo(repoA, "main");
  writeFileSync(join(repoA, "README.md"), "# Teleport Repo\n", "utf8");
  writeFileSync(join(repoA, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x7f, 0xff]));
  writeFileSync(join(repoA, "remove-me.txt"), "will be deleted\n", "utf8");
  git(repoA, ["add", "."]);
  git(repoA, ["commit", "-m", "initial commit"]);
  git(repoA, ["remote", "add", "origin", origin]);
  git(repoA, ["push", "-u", "origin", "main"]);
  const initialSha = git(repoA, ["rev-parse", "HEAD"]);

  execFileSync("git", ["clone", origin, repoB], { stdio: "pipe" });
  git(repoB, ["config", "user.email", "test@hq2.local"]);
  git(repoB, ["config", "user.name", "HQ2 Test"]);

  return { origin, repoA, repoB, initialSha };
}

function craftTarGz(
  entries: Array<{
    name: string;
    typeflag?: string;
    content?: Buffer | string;
    linkname?: string;
    mode?: number;
  }>,
): string {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = e.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const header = Buffer.alloc(512, 0);
    Buffer.from(e.name, "utf8").copy(header, 0, 0, Math.min(Buffer.byteLength(e.name), 100));
    header.write(`${(e.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(e.typeflag ?? "0", 156, 1, "ascii");
    if (e.linkname) {
      Buffer.from(e.linkname, "utf8").copy(header, 157, 0, Math.min(Buffer.byteLength(e.linkname), 100));
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      const rem = data.length % 512;
      blocks.push(rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)]));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks)).toString("base64");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveTargetCwd", () => {
  it("supports explicit toCwd, per-host pathMappings with ~ expansion, and $HOME-relative mapping", () => {
    // 1. Explicit toCwd (absolute and ~)
    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/git/hq2",
        sourceHome: "/Users/alice",
        targetHome: "/home/alice",
        toCwd: "/srv/custom/hq2",
      }),
    ).toBe("/srv/custom/hq2");

    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/git/hq2",
        sourceHome: "/Users/alice",
        targetHome: "/home/alice",
        toCwd: "~/workspace/hq2",
      }),
    ).toBe("/home/alice/workspace/hq2");

    // 2. Per-host pathMappings (longest prefix wins, boundary-safe, ~ expanded)
    const mappings = {
      "~/git": "/Volumes/work/git",
      "~/git/special": "~/fast-ssd/special",
    };
    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/git/hq2",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
        pathMappings: mappings,
      }),
    ).toBe("/Volumes/work/git/hq2");

    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/git/special/sub",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
        pathMappings: mappings,
      }),
    ).toBe("/home/bob/fast-ssd/special/sub");

    // Boundary safety: ~/git must NOT match ~/github
    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/github/hq2",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
        pathMappings: mappings,
      }),
    ).toBe("/home/bob/github/hq2");

    // 3. Default $HOME-relative mapping
    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice/projects/app",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
      }),
    ).toBe("/home/bob/projects/app");

    expect(
      resolveTargetCwd({
        sourceCwd: "/Users/alice",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
      }),
    ).toBe("/home/bob");

    // 4. Outside $HOME stays as-is
    expect(
      resolveTargetCwd({
        sourceCwd: "/opt/shared/repo",
        sourceHome: "/Users/alice",
        targetHome: "/home/bob",
      }),
    ).toBe("/opt/shared/repo");
  });
});

describe("isSecretEnvPath", () => {
  it("flags all .env and .env.* files at any depth except explicit safe templates", () => {
    // Secret paths (must be true)
    expect(isSecretEnvPath(".env")).toBe(true);
    expect(isSecretEnvPath(".env.local")).toBe(true);
    expect(isSecretEnvPath(".env.production")).toBe(true);
    expect(isSecretEnvPath(".env.development.local")).toBe(true);
    expect(isSecretEnvPath("sub/.env")).toBe(true);
    expect(isSecretEnvPath("apps/web/.env.production")).toBe(true);
    expect(isSecretEnvPath("a/b/c/.env.staging")).toBe(true);
    expect(isSecretEnvPath("./.env")).toBe(true);
    expect(isSecretEnvPath(".ENV")).toBe(true);
    expect(isSecretEnvPath("Sub/.Env.Local")).toBe(true);
    expect(isSecretEnvPath(".env.example.local")).toBe(true);
    expect(isSecretEnvPath(".env/secrets.json")).toBe(true);

    // Safe templates & unrelated files (must be false)
    expect(isSecretEnvPath(".env.example")).toBe(false);
    expect(isSecretEnvPath(".env.sample")).toBe(false);
    expect(isSecretEnvPath(".env.template")).toBe(false);
    expect(isSecretEnvPath(".env.dist")).toBe(false);
    expect(isSecretEnvPath("apps/web/.env.example")).toBe(false);
    expect(isSecretEnvPath("packages/api/.env.sample")).toBe(false);
    expect(isSecretEnvPath("src/env.ts")).toBe(false);
    expect(isSecretEnvPath("README.md")).toBe(false);
    expect(isSecretEnvPath("config.env")).toBe(false);
    expect(isSecretEnvPath(".environment")).toBe(false);
  });
});

describe("inspectGitWorkspace", () => {
  it("reports non-git directories, clean repos, dirty/untracked/ahead counts, and detached HEAD", async () => {
    const base = makeTempDir();
    const nonGit = join(base, "plain");
    mkdirSync(nonGit, { recursive: true });

    const nonGitInfo = await inspectGitWorkspace(nonGit);
    expect(nonGitInfo.isGitRepo).toBe(false);
    expect(nonGitInfo.isDirty).toBe(false);

    const { origin, repoA, initialSha } = initBareOriginWithTwoClones(base);
    const clean = await inspectGitWorkspace(repoA);
    expect(clean.isGitRepo).toBe(true);
    expect(realpathSync(clean.repoRoot!)).toBe(realpathSync(repoA));
    expect(clean.originUrl).toBe(origin);
    expect(clean.branch).toBe("main");
    expect(clean.headSha).toBe(initialSha);
    expect(clean.isDetachedHead).toBe(false);
    expect(clean.isDirty).toBe(false);
    expect(clean.dirtyCount).toBe(0);
    expect(clean.untrackedCount).toBe(0);
    expect(clean.aheadCount).toBe(0);

    // Commit locally (aheadCount = 1), modify tracked file, add 2 untracked files
    writeFileSync(join(repoA, "committed.txt"), "local commit\n", "utf8");
    git(repoA, ["add", "committed.txt"]);
    git(repoA, ["commit", "-m", "local ahead"]);
    writeFileSync(join(repoA, "README.md"), "# Modified\n", "utf8");
    writeFileSync(join(repoA, "u1.txt"), "u1", "utf8");
    writeFileSync(join(repoA, "u2.txt"), "u2", "utf8");

    const dirty = await inspectGitWorkspace(repoA);
    expect(dirty.isDirty).toBe(true);
    expect(dirty.dirtyCount).toBe(3);
    expect(dirty.untrackedCount).toBe(2);
    expect(dirty.aheadCount).toBe(1);

    // Detached HEAD inspection
    git(repoA, ["checkout", "--", "README.md"]);
    rmSync(join(repoA, "u1.txt"));
    rmSync(join(repoA, "u2.txt"));
    git(repoA, ["checkout", "--detach", initialSha]);
    const detached = await inspectGitWorkspace(repoA);
    expect(detached.isDetachedHead).toBe(true);
    expect(detached.branch).toBeUndefined();
    expect(detached.headSha).toBe(initialSha);
  });
});

describe("branch mode & round-trip teleport", () => {
  it("transfers clean branch commits A -> B and round-trip B -> A, and refuses dirty tree unless forced", async () => {
    const base = makeTempDir();
    const { repoA, repoB } = initBareOriginWithTwoClones(base);

    // Dirty tree refused in branch mode unless force is set
    writeFileSync(join(repoA, "uncommitted.txt"), "dirty\n", "utf8");
    await expect(exportGitWorkspace({ cwd: repoA, gitMode: "branch" })).rejects.toThrow(/uncommitted/i);
    rmSync(join(repoA, "uncommitted.txt"));

    // Commit on A and teleport A -> B
    writeFileSync(join(repoA, "from-a.txt"), "written on A\n", "utf8");
    git(repoA, ["add", "from-a.txt"]);
    git(repoA, ["commit", "-m", "commit on A"]);
    const shaA = git(repoA, ["rev-parse", "HEAD"]);

    const payloadAB = await exportGitWorkspace({ cwd: repoA, gitMode: "branch" });
    expect(payloadAB.mode).toBe("branch");
    expect(payloadAB.headSha).toBe(shaA);
    expect(payloadAB.branch).toBe("main");

    const resB = await materializeGitWorkspace({ targetCwd: repoB, payload: payloadAB });
    expect(resB.ok).toBe(true);
    expect(resB.headSha).toBe(shaA);
    expect(resB.branch).toBe("main");
    expect(readFileSync(join(repoB, "from-a.txt"), "utf8")).toBe("written on A\n");
    expect(git(repoB, ["rev-parse", "HEAD"])).toBe(shaA);

    // Commit on B (on a new feature branch) and teleport B -> A
    git(repoB, ["checkout", "-b", "feat/round-trip"]);
    writeFileSync(join(repoB, "from-b.txt"), "written on B\n", "utf8");
    git(repoB, ["add", "from-b.txt"]);
    git(repoB, ["commit", "-m", "commit on B"]);
    const shaB = git(repoB, ["rev-parse", "HEAD"]);

    const payloadBA = await exportGitWorkspace({ cwd: repoB, gitMode: "branch" });
    expect(payloadBA.branch).toBe("feat/round-trip");
    expect(payloadBA.headSha).toBe(shaB);

    const resA = await materializeGitWorkspace({ targetCwd: repoA, payload: payloadBA });
    expect(resA.ok).toBe(true);
    expect(resA.headSha).toBe(shaB);
    expect(resA.branch).toBe("feat/round-trip");
    expect(readFileSync(join(repoA, "from-b.txt"), "utf8")).toBe("written on B\n");
    expect(git(repoA, ["rev-parse", "HEAD"])).toBe(shaB);

    // "none" mode is a no-op
    const nonePayload = await exportGitWorkspace({ cwd: repoA, gitMode: "none" });
    expect(nonePayload).toEqual({ mode: "none" });
    const noneRes = await materializeGitWorkspace({ targetCwd: repoB, payload: nonePayload });
    expect(noneRes.ok).toBe(true);
  });
});

describe("patch mode (text + binary diff + untracked files, zero wip commits)", () => {
  it("transfers tracked text, binary diffs, deletions, and untracked files byte-for-byte with zero wip commits", async () => {
    const base = makeTempDir();
    const { repoA, repoB, initialSha } = initBareOriginWithTwoClones(base);

    // Tracked text edit
    writeFileSync(join(repoA, "README.md"), "# Teleport Repo\n\nUpdated text line!\n", "utf8");
    // Tracked binary edit
    const modifiedBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xfe, 0xed, 0xfa, 0xce]);
    writeFileSync(join(repoA, "asset.bin"), modifiedBin);
    // Tracked deletion
    rmSync(join(repoA, "remove-me.txt"));
    // Untracked nested text, binary, executable script, safe relative symlink
    mkdirSync(join(repoA, "notes", "deep"), { recursive: true });
    writeFileSync(join(repoA, "notes", "deep", "todo.md"), "- ship teleport\n", "utf8");
    const untrackedBin = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]);
    writeFileSync(join(repoA, "notes", "blob.bin"), untrackedBin);
    const scriptPath = join(repoA, "run-check.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho ok\n", "utf8");
    chmodSync(scriptPath, 0o755);
    symlinkSync("deep/todo.md", join(repoA, "notes", "todo-link.md"));

    // Also add disallowed untracked items that must be silently filtered out (node_modules + escaping symlink)
    mkdirSync(join(repoA, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoA, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    const outsideSecret = join(base, "outside-secret.txt");
    writeFileSync(outsideSecret, "DO NOT EXPORT", "utf8");
    symlinkSync(outsideSecret, join(repoA, "escape-link.txt"));

    const payload = await exportGitWorkspace({
      cwd: repoA,
      gitMode: "patch",
      sessionName: "miles",
      sessionId: "sess-12345678",
    });
    expect(payload.mode).toBe("patch");
    expect(payload.headSha).toBe(initialSha);
    expect(payload.unstagedDiffBase64).toBeTruthy();
    expect(payload.untrackedTarGzBase64).toBeTruthy();
    expect(payload.skippedFiles).toContain("escape-link.txt");

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(res.ok).toBe(true);
    expect(res.headSha).toBe(initialSha);
    expect(res.appliedPatch).toBe(true);
    expect(res.extractedUntrackedCount).toBe(4);

    // Exact tracked & untracked contents
    expect(readFileSync(join(repoB, "README.md"), "utf8")).toBe("# Teleport Repo\n\nUpdated text line!\n");
    expect(Buffer.compare(readFileSync(join(repoB, "asset.bin")), modifiedBin)).toBe(0);
    expect(existsSync(join(repoB, "remove-me.txt"))).toBe(false);
    expect(readFileSync(join(repoB, "notes", "deep", "todo.md"), "utf8")).toBe("- ship teleport\n");
    expect(Buffer.compare(readFileSync(join(repoB, "notes", "blob.bin")), untrackedBin)).toBe(0);
    expect(lstatSync(join(repoB, "run-check.sh")).mode & 0o111).not.toBe(0);
    expect(lstatSync(join(repoB, "notes", "todo-link.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repoB, "notes", "todo-link.md"))).toBe("deep/todo.md");

    // Excluded untracked items were NOT transferred
    expect(existsSync(join(repoB, "node_modules"))).toBe(false);
    expect(existsSync(join(repoB, "escape-link.txt"))).toBe(false);

    // Zero wip: commits on both A and B
    const logA = git(repoA, ["log", "--pretty=%s"]);
    const logB = git(repoB, ["log", "--pretty=%s"]);
    expect(logA).not.toContain("wip:");
    expect(logB).not.toContain("wip:");
    expect(git(repoB, ["rev-parse", "HEAD"])).toBe(initialSha);
  });

  it("preserves separate staged vs. unstaged changes on the same file + binary untracked file while excluding ignored .env.local", async () => {
    const base = makeTempDir("hq2-staged-unstaged-");
    const { repoA, repoB, initialSha } = initBareOriginWithTwoClones(base);

    // Add .gitignore ignoring .env.local and commit on both via push/export
    writeFileSync(join(repoA, ".gitignore"), ".env.local\n", "utf8");
    writeFileSync(join(repoA, "app.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
    git(repoA, ["add", ".gitignore", "app.ts"]);
    git(repoA, ["commit", "-m", "add gitignore and app.ts"]);
    const baseSha = git(repoA, ["rev-parse", "HEAD"]);
    expect(baseSha).not.toBe(initialSha);

    // 1. Seed ONE file (`app.ts`) with staged content in index...
    writeFileSync(join(repoA, "app.ts"), "const a = 100; // staged\nconst b = 2;\nconst c = 3;\n", "utf8");
    // Also stage a binary change and a brand-new staged file
    writeFileSync(join(repoA, "asset.bin"), Buffer.from([0x00, 0xaa, 0xbb, 0xcc]));
    writeFileSync(join(repoA, "staged-new.txt"), "staged line 1\n", "utf8");
    git(repoA, ["add", "app.ts", "asset.bin", "staged-new.txt"]);

    // 2. ...and DIFFERENT unstaged working-tree content on the SAME files!
    writeFileSync(
      join(repoA, "app.ts"),
      "const a = 100; // staged\nconst b = 2;\nconst c = 300; // unstaged\n",
      "utf8",
    );
    writeFileSync(join(repoA, "asset.bin"), Buffer.from([0x00, 0xaa, 0xbb, 0xdd, 0xee]));
    writeFileSync(join(repoA, "staged-new.txt"), "staged line 1\nunstaged line 2\n", "utf8");

    // 3. Add a binary untracked file + an ignored .env.local sentinel
    const untrackedBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42]);
    writeFileSync(join(repoA, "untracked.bin"), untrackedBin);
    const IGNORED_SENTINEL = "HQ2_IGNORED_ENV_LOCAL_SENTINEL_777";
    writeFileSync(join(repoA, ".env.local"), `SECRET=${IGNORED_SENTINEL}\n`, "utf8");

    const srcStagedDiff = execFileSync("git", ["diff", "--cached", "--binary"], { cwd: repoA });
    const srcUnstagedDiff = execFileSync("git", ["diff", "--binary"], { cwd: repoA });
    expect(srcStagedDiff.length).toBeGreaterThan(0);
    expect(srcUnstagedDiff.length).toBeGreaterThan(0);

    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });
    expect(payload.stagedDiffBase64).toBeTruthy();
    expect(payload.unstagedDiffBase64).toBeTruthy();
    expect(JSON.stringify(payload)).not.toContain(IGNORED_SENTINEL);

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(res.ok).toBe(true);
    expect(res.appliedPatch).toBe(true);
    expect(res.headSha).toBe(baseSha);

    // Assert BOTH `git diff --cached` AND `git diff` match byte-for-byte on destination!
    const dstStagedDiff = execFileSync("git", ["diff", "--cached", "--binary"], { cwd: repoB });
    const dstUnstagedDiff = execFileSync("git", ["diff", "--binary"], { cwd: repoB });
    expect(Buffer.compare(dstStagedDiff, srcStagedDiff)).toBe(0);
    expect(Buffer.compare(dstUnstagedDiff, srcUnstagedDiff)).toBe(0);

    // Assert staged index content vs working-tree content on the same file
    expect(git(repoB, ["show", ":app.ts"])).toBe("const a = 100; // staged\nconst b = 2;\nconst c = 3;");
    expect(readFileSync(join(repoB, "app.ts"), "utf8")).toBe(
      "const a = 100; // staged\nconst b = 2;\nconst c = 300; // unstaged\n",
    );

    // Assert untracked binary file matches byte-for-byte and .env.local is absent
    expect(Buffer.compare(readFileSync(join(repoB, "untracked.bin")), untrackedBin)).toBe(0);
    expect(existsSync(join(repoB, ".env.local"))).toBe(false);
    expect(git(repoB, ["log", "--pretty=%s"])).not.toContain("wip:");
  });
});

describe("synthetic .env sentinel protection (patch & wip-commit modes)", () => {
  it("never exports or materializes .env, .env.local, or sub/.env.production while preserving .env.example", async () => {
    const SENTINEL_ROOT = "HQ2_SECRET_SENTINEL_ROOT_9a8b7c";
    const SENTINEL_LOCAL = "HQ2_SECRET_SENTINEL_LOCAL_1d2e3f";
    const SENTINEL_PROD = "HQ2_SECRET_SENTINEL_PROD_4f5e6d";

    // --- Test 1: patch mode ---
    {
      const base = makeTempDir("hq2-env-patch-");
      const { repoA, repoB } = initBareOriginWithTwoClones(base);

      mkdirSync(join(repoA, "sub"), { recursive: true });
      writeFileSync(join(repoA, ".env"), `API_KEY=${SENTINEL_ROOT}\n`, "utf8");
      writeFileSync(join(repoA, ".env.local"), `TOKEN=${SENTINEL_LOCAL}\n`, "utf8");
      writeFileSync(join(repoA, "sub", ".env.production"), `DB_PASS=${SENTINEL_PROD}\n`, "utf8");
      writeFileSync(join(repoA, ".env.example"), "API_KEY=your-key-here\n", "utf8");
      writeFileSync(join(repoA, "sub", ".env.sample"), "DB_PASS=changeme\n", "utf8");
      writeFileSync(join(repoA, "README.md"), "# Edited with env files present\n", "utf8");

      const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });

      // Assert zero sentinels in serialized payload or decoded archives
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(SENTINEL_ROOT);
      expect(serialized).not.toContain(SENTINEL_LOCAL);
      expect(serialized).not.toContain(SENTINEL_PROD);
      for (const diffB64 of [payload.stagedDiffBase64, payload.unstagedDiffBase64]) {
        if (diffB64) {
          const diffText = Buffer.from(diffB64, "base64").toString("utf8");
          expect(diffText).not.toContain(SENTINEL_ROOT);
          expect(diffText).not.toContain(SENTINEL_LOCAL);
          expect(diffText).not.toContain(SENTINEL_PROD);
        }
      }

      const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
      expect(res.ok).toBe(true);

      // Secret .env* MUST NOT exist on target
      expect(existsSync(join(repoB, ".env"))).toBe(false);
      expect(existsSync(join(repoB, ".env.local"))).toBe(false);
      expect(existsSync(join(repoB, "sub", ".env.production"))).toBe(false);

      // Safe templates MUST be preserved
      expect(readFileSync(join(repoB, ".env.example"), "utf8")).toBe("API_KEY=your-key-here\n");
      expect(readFileSync(join(repoB, "sub", ".env.sample"), "utf8")).toBe("DB_PASS=changeme\n");
      expect(readFileSync(join(repoB, "README.md"), "utf8")).toBe("# Edited with env files present\n");

      // Patch mode MUST refuse cleanly if a secret .env* file is staged in the index!
      git(repoA, ["add", "-f", ".env.local"]);
      await expect(exportGitWorkspace({ cwd: repoA, gitMode: "patch" })).rejects.toThrow(
        /secret \.env.*staged/i,
      );
    }

    // --- Test 2: wip-commit mode (including pre-staged .env!) ---
    {
      const base = makeTempDir("hq2-env-wip-");
      const { repoA, repoB } = initBareOriginWithTwoClones(base);

      mkdirSync(join(repoA, "sub"), { recursive: true });
      writeFileSync(join(repoA, ".env"), `API_KEY=${SENTINEL_ROOT}\n`, "utf8");
      writeFileSync(join(repoA, ".env.local"), `TOKEN=${SENTINEL_LOCAL}\n`, "utf8");
      writeFileSync(join(repoA, "sub", ".env.production"), `DB_PASS=${SENTINEL_PROD}\n`, "utf8");
      writeFileSync(join(repoA, ".env.example"), "API_KEY=example-only\n", "utf8");
      writeFileSync(join(repoA, "feature.ts"), "export const ok = true;\n", "utf8");
      writeFileSync(join(repoA, "README.md"), "# WIP edited\n", "utf8");

      // Even if a user accidentally staged `.env`, wip-commit must unstage it and never commit it
      git(repoA, ["add", "-f", ".env"]);

      const payload = await exportGitWorkspace({
        cwd: repoA,
        gitMode: "wip-commit",
        sessionName: "miles",
        sessionId: "abcd12349999",
      });

      expect(payload.mode).toBe("wip-commit");
      expect(payload.wipCommitCreated).toBe(true);

      const commitMsg = git(repoA, ["log", "-1", "--pretty=%s"]);
      expect(commitMsg).toBe("wip: teleport miles (abcd1234)");

      const committedFiles = git(repoA, ["show", "--name-only", "--pretty=format:", "HEAD"])
        .split(/\r?\n/)
        .filter(Boolean);
      expect(committedFiles).toContain("README.md");
      expect(committedFiles).toContain("feature.ts");
      expect(committedFiles).toContain(".env.example");
      expect(committedFiles).not.toContain(".env");
      expect(committedFiles).not.toContain(".env.local");
      expect(committedFiles).not.toContain("sub/.env.production");

      // Verify git history contains zero secret sentinels
      const commitDiff = git(repoA, ["show", "HEAD"]);
      expect(commitDiff).not.toContain(SENTINEL_ROOT);
      expect(commitDiff).not.toContain(SENTINEL_LOCAL);
      expect(commitDiff).not.toContain(SENTINEL_PROD);

      const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
      expect(res.ok).toBe(true);

      expect(existsSync(join(repoB, ".env"))).toBe(false);
      expect(existsSync(join(repoB, ".env.local"))).toBe(false);
      expect(existsSync(join(repoB, "sub", ".env.production"))).toBe(false);
      expect(readFileSync(join(repoB, ".env.example"), "utf8")).toBe("API_KEY=example-only\n");
      expect(readFileSync(join(repoB, "feature.ts"), "utf8")).toBe("export const ok = true;\n");
      expect(readFileSync(join(repoB, "README.md"), "utf8")).toBe("# WIP edited\n");
    }
  });
});

describe("auto-clone on missing targetCwd", () => {
  it("auto-clones cleanly from bare origin and applies uncommitted patch + untracked files", async () => {
    const base = makeTempDir();
    const { repoA } = initBareOriginWithTwoClones(base);
    const missingTarget = join(base, "fresh-host", "repo");

    git(repoA, ["checkout", "-b", "feat/auto-clone"]);
    writeFileSync(join(repoA, "committed.ts"), "export const v = 2;\n", "utf8");
    git(repoA, ["add", "committed.ts"]);
    git(repoA, ["commit", "-m", "feat commit"]);
    writeFileSync(join(repoA, "README.md"), "# Auto-cloned patch\n", "utf8");
    writeFileSync(join(repoA, "scratch.txt"), "untracked note\n", "utf8");

    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });

    // Refuses when allowAutoClone: false
    const refused = await materializeGitWorkspace({
      targetCwd: missingTarget,
      payload,
      allowAutoClone: false,
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/auto-clone is disabled/i);
    expect(existsSync(missingTarget)).toBe(false);

    // Succeeds with default allowAutoClone
    const res = await materializeGitWorkspace({ targetCwd: missingTarget, payload });
    expect(res.ok).toBe(true);
    expect(res.autoCloned).toBe(true);
    expect(res.branch).toBe("feat/auto-clone");
    expect(res.headSha).toBe(payload.headSha);
    expect(readFileSync(join(missingTarget, "committed.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(readFileSync(join(missingTarget, "README.md"), "utf8")).toBe("# Auto-cloned patch\n");
    expect(readFileSync(join(missingTarget, "scratch.txt"), "utf8")).toBe("untracked note\n");
  });
});

describe("fail-closed refusal guarantees (zero modification to target)", () => {
  it("refuses dirty target checkout without modifying any pre-existing file", async () => {
    const base = makeTempDir();
    const { repoA, repoB } = initBareOriginWithTwoClones(base);

    writeFileSync(join(repoA, "README.md"), "# From A\n", "utf8");
    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });

    // Dirty repoB
    writeFileSync(join(repoB, "README.md"), "# Local edits on B\n", "utf8");
    writeFileSync(join(repoB, "precious.txt"), "do not touch\n", "utf8");
    const headBefore = git(repoB, ["rev-parse", "HEAD"]);

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/dirty/i);

    // Pre-existing files on target remain 100% untouched
    expect(git(repoB, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(readFileSync(join(repoB, "README.md"), "utf8")).toBe("# Local edits on B\n");
    expect(readFileSync(join(repoB, "precious.txt"), "utf8")).toBe("do not touch\n");
  });

  it("refuses divergent target checkout and unrelated target repository without modifying any file", async () => {
    const base = makeTempDir();
    const { repoA, repoB } = initBareOriginWithTwoClones(base);

    // Commit on A and push
    writeFileSync(join(repoA, "from-a.txt"), "A commit\n", "utf8");
    git(repoA, ["add", "from-a.txt"]);
    git(repoA, ["commit", "-m", "A advance"]);
    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "branch" });

    // Divergent local commit on B's main
    writeFileSync(join(repoB, "local-b.txt"), "B divergent work\n", "utf8");
    git(repoB, ["add", "local-b.txt"]);
    git(repoB, ["commit", "-m", "B divergent"]);
    const shaB = git(repoB, ["rev-parse", "HEAD"]);

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/divergent/i);
    expect(git(repoB, ["rev-parse", "HEAD"])).toBe(shaB);
    expect(readFileSync(join(repoB, "local-b.txt"), "utf8")).toBe("B divergent work\n");
    expect(existsSync(join(repoB, "from-a.txt"))).toBe(false);

    // Completely unrelated git repository at target
    const unrelatedTarget = join(base, "unrelated-repo");
    initRepo(unrelatedTarget, "main");
    writeFileSync(join(unrelatedTarget, "other.txt"), "unrelated repo file\n", "utf8");
    git(unrelatedTarget, ["add", "other.txt"]);
    git(unrelatedTarget, ["commit", "-m", "unrelated init"]);
    const unrelatedSha = git(unrelatedTarget, ["rev-parse", "HEAD"]);

    // Use bundle so commit is fetchable into unrelated repo to test unrelated history refusal
    const noOriginSrc = join(base, "no-origin-src");
    initRepo(noOriginSrc, "main");
    writeFileSync(join(noOriginSrc, "src.txt"), "source content\n", "utf8");
    git(noOriginSrc, ["add", "src.txt"]);
    git(noOriginSrc, ["commit", "-m", "source init"]);
    const bundlePayload = await exportGitWorkspace({ cwd: noOriginSrc, gitMode: "branch" });

    const unrelatedRes = await materializeGitWorkspace({
      targetCwd: unrelatedTarget,
      payload: bundlePayload,
    });
    expect(unrelatedRes.ok).toBe(false);
    expect(unrelatedRes.error).toMatch(/divergent|unrelated/i);
    expect(git(unrelatedTarget, ["rev-parse", "HEAD"])).toBe(unrelatedSha);
    expect(readFileSync(join(unrelatedTarget, "other.txt"), "utf8")).toBe("unrelated repo file\n");
    expect(existsSync(join(unrelatedTarget, "src.txt"))).toBe(false);
  });

  it("refuses occupied non-git directory without touching any pre-existing file", async () => {
    const base = makeTempDir();
    const { repoA } = initBareOriginWithTwoClones(base);
    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "branch" });

    const occupied = join(base, "occupied-dir");
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, "keep.txt"), "important non-git data\n", "utf8");

    const res = await materializeGitWorkspace({ targetCwd: occupied, payload });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/occupied non-Git directory/i);
    expect(readFileSync(join(occupied, "keep.txt"), "utf8")).toBe("important non-git data\n");
    expect(existsSync(join(occupied, ".git"))).toBe(false);
  });

  it("restores target working tree and index cleanly when staged or unstaged patch fails to apply", async () => {
    const base = makeTempDir();
    const { repoA, repoB, initialSha } = initBareOriginWithTwoClones(base);

    // Stage a valid change on A so stagedDiffBase64 succeeds, then inject a broken unstagedDiffBase64
    writeFileSync(join(repoA, "new-staged.txt"), "staged file\n", "utf8");
    git(repoA, ["add", "new-staged.txt"]);
    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });
    expect(payload.stagedDiffBase64).toBeTruthy();

    const badPatch = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-THIS LINE DOES NOT MATCH",
      "+BROKEN",
      "",
    ].join("\n");
    const tampered: TeleportGitPayload = {
      ...payload,
      unstagedDiffBase64: Buffer.from(badPatch, "utf8").toString("base64"),
    };

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload: tampered });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/patch/i);
    expect(git(repoB, ["rev-parse", "HEAD"])).toBe(initialSha);
    expect(git(repoB, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(repoB, "new-staged.txt"))).toBe(false);
    expect(readFileSync(join(repoB, "README.md"), "utf8")).toBe("# Teleport Repo\n");
  });
});

describe("git bundle fallback (unpushed commits / no origin remote)", () => {
  it("transfers unpushed commits via git bundle when source has no origin remote", async () => {
    const base = makeTempDir();
    const repoA = join(base, "local-only-a");
    const repoB = join(base, "local-only-b");

    initRepo(repoA, "main");
    writeFileSync(join(repoA, "base.txt"), "v1\n", "utf8");
    git(repoA, ["add", "base.txt"]);
    git(repoA, ["commit", "-m", "v1"]);

    // Clone A -> B directly then remove B's origin so neither has an origin remote
    execFileSync("git", ["clone", repoA, repoB], { stdio: "pipe" });
    git(repoB, ["remote", "remove", "origin"]);

    // Make 2 unpushed commits + uncommitted edits on A
    writeFileSync(join(repoA, "base.txt"), "v2\n", "utf8");
    git(repoA, ["add", "base.txt"]);
    git(repoA, ["commit", "-m", "v2"]);
    writeFileSync(join(repoA, "extra.txt"), "v3\n", "utf8");
    git(repoA, ["add", "extra.txt"]);
    git(repoA, ["commit", "-m", "v3"]);
    const expectedSha = git(repoA, ["rev-parse", "HEAD"]);

    writeFileSync(join(repoA, "extra.txt"), "v3 + dirty\n", "utf8");
    writeFileSync(join(repoA, "new-untracked.txt"), "untracked on bundle\n", "utf8");

    // Fails when allowBundleFallback is explicitly false
    await expect(
      exportGitWorkspace({ cwd: repoA, gitMode: "patch", allowBundleFallback: false }),
    ).rejects.toThrow(/bundle fallback is disabled/i);

    // Succeeds with bundle fallback
    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });
    expect(payload.originUrl).toBeUndefined();
    expect(payload.gitBundleBase64).toBeTruthy();

    // 1. Materialize onto existing repoB
    const resExisting = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(resExisting.ok).toBe(true);
    expect(resExisting.usedBundle).toBe(true);
    expect(resExisting.headSha).toBe(expectedSha);
    expect(readFileSync(join(repoB, "base.txt"), "utf8")).toBe("v2\n");
    expect(readFileSync(join(repoB, "extra.txt"), "utf8")).toBe("v3 + dirty\n");
    expect(readFileSync(join(repoB, "new-untracked.txt"), "utf8")).toBe("untracked on bundle\n");

    // 2. Materialize onto a brand-new missing targetCwd directly from bundle
    const freshFromBundle = join(base, "fresh-from-bundle");
    const resFresh = await materializeGitWorkspace({ targetCwd: freshFromBundle, payload });
    expect(resFresh.ok).toBe(true);
    expect(resFresh.autoCloned).toBe(true);
    expect(resFresh.usedBundle).toBe(true);
    expect(resFresh.headSha).toBe(expectedSha);
    expect(readFileSync(join(freshFromBundle, "extra.txt"), "utf8")).toBe("v3 + dirty\n");
    expect(readFileSync(join(freshFromBundle, "new-untracked.txt"), "utf8")).toBe("untracked on bundle\n");
  });

  it("falls back to git bundle when origin push fails (unreachable remote)", async () => {
    const base = makeTempDir();
    const { repoA, repoB } = initBareOriginWithTwoClones(base);

    // Point A's origin to a non-existent path so push fails
    git(repoA, ["remote", "set-url", "origin", join(base, "missing-origin.git")]);
    writeFileSync(join(repoA, "offline.txt"), "committed offline\n", "utf8");
    git(repoA, ["add", "offline.txt"]);
    git(repoA, ["commit", "-m", "offline commit"]);
    const expectedSha = git(repoA, ["rev-parse", "HEAD"]);

    await expect(
      exportGitWorkspace({ cwd: repoA, gitMode: "branch", allowBundleFallback: false }),
    ).rejects.toThrow(/bundle fallback is disabled/i);

    const payload = await exportGitWorkspace({ cwd: repoA, gitMode: "branch" });
    expect(payload.gitBundleBase64).toBeTruthy();

    const res = await materializeGitWorkspace({ targetCwd: repoB, payload });
    expect(res.ok).toBe(true);
    expect(res.usedBundle).toBe(true);
    expect(res.headSha).toBe(expectedSha);
    expect(readFileSync(join(repoB, "offline.txt"), "utf8")).toBe("committed offline\n");
  });
});

describe("path-traversal rejection, import .env defense-in-depth, and size cap enforcement", () => {
  it("rejects crafted untracked tar archives containing .., absolute paths, escaping symlinks, hardlinks, or .env", async () => {
    const base = makeTempDir();
    const { repoA, repoB, initialSha } = initBareOriginWithTwoClones(base);
    const basePayload = await exportGitWorkspace({ cwd: repoA, gitMode: "patch" });

    const escapeFile = join(base, "pwned.txt");
    const absEvilPath = join(base, "abs-pwned.txt");

    const craftedCases: Array<{ label: string; tarB64: string; pattern: RegExp }> = [
      {
        label: "parent directory traversal (..)",
        tarB64: craftTarGz([
          { name: "benign.txt", content: "should not be written either" },
          { name: `../${basename(escapeFile)}`, content: "escaped!" },
        ]),
        pattern: /path traversal/i,
      },
      {
        label: "nested traversal (sub/../../escape)",
        tarB64: craftTarGz([{ name: "sub/../../pwned.txt", content: "escaped!" }]),
        pattern: /path traversal/i,
      },
      {
        label: "absolute path",
        tarB64: craftTarGz([{ name: absEvilPath, content: "absolute!" }]),
        pattern: /absolute path/i,
      },
      {
        label: "symlink escaping workspace via relative ..",
        tarB64: craftTarGz([
          { name: "bad-link", typeflag: "2", linkname: "../../outside-target" },
        ]),
        pattern: /escapes target workspace/i,
      },
      {
        label: "symlink with absolute target",
        tarB64: craftTarGz([{ name: "abs-link", typeflag: "2", linkname: "/etc/passwd" }]),
        pattern: /absolute target/i,
      },
      {
        label: "hardlink entry",
        tarB64: craftTarGz([{ name: "hard.txt", typeflag: "1", linkname: "README.md" }]),
        pattern: /disallowed tar entry type/i,
      },
      {
        label: "secret .env injected into tar",
        tarB64: craftTarGz([{ name: "sub/.env.local", content: "SECRET=1" }]),
        pattern: /secret \.env/i,
      },
      {
        label: ".git injection",
        tarB64: craftTarGz([{ name: ".git/hooks/pre-commit", content: "#!/bin/sh\necho pwn" }]),
        pattern: /disallowed path segment/i,
      },
    ];

    for (const tc of craftedCases) {
      const res = await materializeGitWorkspace({
        targetCwd: repoB,
        payload: {
          ...basePayload,
          mode: "patch",
          headSha: initialSha,
          untrackedTarGzBase64: tc.tarB64,
        },
      });
      expect(res.ok, `expected refusal for ${tc.label}`).toBe(false);
      expect(res.error, `expected error match for ${tc.label}`).toMatch(tc.pattern);
      // Neither escaped files nor earlier benign entries in the same tar were written!
      expect(existsSync(escapeFile)).toBe(false);
      expect(existsSync(absEvilPath)).toBe(false);
      expect(existsSync(join(repoB, "benign.txt"))).toBe(false);
      expect(existsSync(join(repoB, "sub", ".env.local"))).toBe(false);
      expect(git(repoB, ["status", "--porcelain"])).toBe("");
    }

    // Crafted staged or unstaged diff attempting to create .env on import is ALSO refused!
    const envPatch = [
      "diff --git a/.env b/.env",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/.env",
      "@@ -0,0 +1 @@",
      "+INJECTED=1",
      "",
    ].join("\n");
    const envPatchB64 = Buffer.from(envPatch, "utf8").toString("base64");
    for (const field of ["stagedDiffBase64", "unstagedDiffBase64"] as const) {
      const envPatchRes = await materializeGitWorkspace({
        targetCwd: repoB,
        payload: {
          ...basePayload,
          mode: "patch",
          headSha: initialSha,
          [field]: envPatchB64,
        },
      });
      expect(envPatchRes.ok).toBe(false);
      expect(envPatchRes.error).toMatch(/secret \.env/i);
      expect(existsSync(join(repoB, ".env"))).toBe(false);
    }
  });

  it("enforces maxUntrackedBytes on both export and import", async () => {
    const base = makeTempDir();
    const { repoA, repoB, initialSha } = initBareOriginWithTwoClones(base);

    writeFileSync(join(repoA, "big.bin"), Buffer.alloc(4096, 0x41));

    // Export rejects when untracked size exceeds cap
    await expect(
      exportGitWorkspace({
        cwd: repoA,
        gitMode: "patch",
        maxUntrackedBytes: 1024,
      }),
    ).rejects.toThrow(/maxUntrackedBytes/i);

    // Export succeeds with larger cap, then import rejects when target cap is smaller
    const payload = await exportGitWorkspace({
      cwd: repoA,
      gitMode: "patch",
      maxUntrackedBytes: 16_384,
    });
    expect(payload.untrackedTotalBytes).toBe(4096);

    const importRefused = await materializeGitWorkspace({
      targetCwd: repoB,
      payload: { ...payload, headSha: initialSha },
      maxUntrackedBytes: 1024,
    });
    expect(importRefused.ok).toBe(false);
    expect(importRefused.error).toMatch(/maxUntrackedBytes/i);
    expect(existsSync(join(repoB, "big.bin"))).toBe(false);
  });

  it("handles long (>100 byte) untracked paths via PAX headers and subdirectory cwd teleport", async () => {
    const base = makeTempDir();
    const { repoA } = initBareOriginWithTwoClones(base);

    const subDirA = join(repoA, "packages", "web");
    mkdirSync(subDirA, { recursive: true });
    writeFileSync(join(subDirA, "index.ts"), "export const web = 1;\n", "utf8");
    git(repoA, ["add", "packages/web/index.ts"]);
    git(repoA, ["commit", "-m", "add web package"]);

    // Create an untracked file whose relative path exceeds 100 bytes (exercises PAX extended headers)
    const deepRel =
      "packages/web/very-deeply-nested-directory-segment-alpha/very-deeply-nested-directory-segment-beta/long-filename-check.txt";
    expect(Buffer.byteLength(deepRel, "utf8")).toBeGreaterThan(100);
    const deepAbsA = join(repoA, deepRel);
    mkdirSync(join(deepAbsA, ".."), { recursive: true });
    writeFileSync(deepAbsA, "pax long path payload\n", "utf8");

    const payload = await exportGitWorkspace({ cwd: subDirA, gitMode: "patch" });
    expect(payload.repoSubdir).toBe("packages/web");

    const targetSubDir = join(base, "remote-clone", "packages", "web");
    const res = await materializeGitWorkspace({ targetCwd: targetSubDir, payload });
    expect(res.ok).toBe(true);
    expect(res.autoCloned).toBe(true);
    expect(realpathSync(res.targetCwd)).toBe(realpathSync(targetSubDir));
    expect(readFileSync(join(base, "remote-clone", deepRel), "utf8")).toBe("pax long path payload\n");
  });
});
