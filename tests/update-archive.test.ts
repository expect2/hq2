import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const project = resolve(import.meta.dirname, "..");
const engine = join(project, "scripts/archive-install.ts");
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hq2-archive-test-")));
  scratch.push(dir);
  const home = join(dir, "home");
  const archive = join(home, "archive");
  const source = join(dir, "incoming/local/extracted/product-release");
  const bin = join(dir, "tools");
  const marker = join(dir, "local-dependency");
  for (const path of [home, source, bin, marker]) mkdirSync(path, { recursive: true });
  const env = {
    HOME: home, PATH: bin, HQ2_HOME: home, BUN_INSTALL_CACHE_DIR: join(dir, "cache"),
    NO_PROXY: "*", COPYFILE_DISABLE: "1", NPM_CONFIG_REGISTRY: "http://127.0.0.1:1/",
    ARCHIVE: join(dir, "fixture.tar.gz"), CURL_LOG: join(dir, "curl.log"),
  };
  for (const tool of ["bun", "tar"]) {
    symlinkSync(execFileSync("which", [tool], { encoding: "utf8" }).trim(), join(bin, tool));
  }
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bun
    import { appendFileSync, copyFileSync } from "node:fs";
    const args = process.argv.slice(2);
    appendFileSync(process.env.CURL_LOG, JSON.stringify(args) + "\\n");
    if (process.env.FAIL_DOWNLOAD) process.exit(22);
    copyFileSync(process.env.ARCHIVE, args[args.indexOf("--output") + 1]);
  `, { mode: 0o755 });
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), contents);
  };
  writeFileSync(join(marker, "package.json"), JSON.stringify({ name: "marker", version: "1.0.0" }));
  put("package.json", JSON.stringify({
    name: "hq2", version: "1.0.0", dependencies: { marker: "file:" + relative(source, marker) },
    scripts: { build: "bun scripts/build.ts" },
  }));
  put("scripts/build.ts", `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import marker from "marker/package.json";
    const version = readFileSync("src/version.ts", "utf8");
    mkdirSync("dist");
    writeFileSync("dist/cli.mjs", version + " " + marker.name);
    if (process.env.FAIL_BUILD) process.exit(1);
    if (process.env.GATE) {
      writeFileSync(process.env.GATE + ".started", "");
      while (!existsSync(process.env.GATE)) await Bun.sleep(10);
    }
    writeFileSync("dist/hq2d.mjs", version);
  `);
  put("src/version.ts", "one");
  put("bin/hq2.mjs", "#!/usr/bin/env bun\n");
  copyFileSync(engine, join(source, "scripts/archive-install.ts"));
  execFileSync("bun", ["install", "--lockfile-only", "--offline"], { cwd: source, env, stdio: "pipe" });

  const current = join(archive, "current");
  const cli = (args: string[], extra = {}) => {
    const result = spawnSync("bun", args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const repo = "example/hq2";
  const ref = "feature/release";
  const install = (targetRef = ref) => cli([engine, source, archive, repo, targetRef]);
  const runner = join(dir, "run-update.ts");
  writeFileSync(runner, `import { updateArchive } from ${JSON.stringify(engine)}; updateArchive(process.argv[2]);`);
  const update = (root = current, extra = {}) => cli([runner, root], extra);
  const pack = () => execFileSync("tar", ["-czf", env.ARCHIVE, "-C", dirname(source), basename(source)], { env });
  const releases = () => readdirSync(join(archive, "releases")).sort();
  return { dir, env, archive, current, source, put, cli, repo, ref, install, update, runner, pack, releases };
}

describe("Git-free managed archive releases", () => {
  it("installs product files from a local tree, switches releases and leaves the old daemon build usable", () => {
    const f = fixture();
    const excluded = [
      ".env", ".git/config", ".npmrc", "README.md", "tests/example.ts", "dist/untrusted",
      "src/.env.local", "src/credentials.json", "src/node_modules/demo/index.ts", "src/sample.test.ts",
      "scripts/unrelated.ts", "plugins/unrelated/src/server.ts",
    ];
    for (const path of excluded) f.put(path, "local");
    f.put("templates/system/example.md", "built in");
    f.put("plugins/slack/src/server.ts", "bundled");
    expect(f.install()).toMatchObject({ status: 0 });
    const old = realpathSync(f.current);
    for (const path of excluded) {
      expect(existsSync(join(old, path)), path).toBe(false);
      expect(readFileSync(join(f.source, path), "utf8")).toEqual("local");
    }
    expect(readFileSync(join(old, "templates/system/example.md"), "utf8")).toBe("built in");
    expect(readFileSync(join(old, "plugins/slack/src/server.ts"), "utf8")).toBe("bundled");
    expect(JSON.parse(readFileSync(join(old, ".hq2-archive.json"), "utf8"))).toMatchObject({ repo: f.repo, ref: f.ref });

    f.put("docs/Version (2) [draft]!.md", "docs");
    symlinkSync("Version (2) [draft]!.md", join(f.source, "docs", "current.md"));
    f.put("src/version.ts", "two");
    f.pack();
    const result = f.update(old, { HQ2_HOME: join(f.dir, "another-profile") });
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(join(f.current, "dist/cli.mjs"), "utf8")).toBe("two marker");
    expect(readFileSync(join(old, "dist/hq2d.mjs"), "utf8")).toBe("one");
    expect(f.releases()).toHaveLength(2);
    expect(JSON.parse(readFileSync(f.env.CURL_LOG, "utf8")).at(-1)).toBe("https://codeload.github.com/example/hq2/tar.gz/feature/release");
    expect(f.update(old).output).toContain("current managed archive");
    expect(readFileSync(f.env.CURL_LOG, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("keeps the current and previous release across updates, leaving unowned directories alone", () => {
    const f = fixture();
    expect(f.install().status).toBe(0);
    const first = realpathSync(f.current);
    const unrelated = join(dirname(first), "release-unmanaged");
    mkdirSync(unrelated);
    const releases: string[] = [first];
    for (const version of ["two", "three", "four"]) {
      f.put("src/version.ts", version);
      f.pack();
      const update = f.update();
      expect(update.status, update.output).toBe(0);
      releases.push(realpathSync(f.current));
      expect(f.releases()).toEqual([...releases.slice(-2).map(path => basename(path)), basename(unrelated)].sort());
    }
    f.put("src/version.ts", "five");
    f.pack();
    expect(f.update(f.current, { FAIL_BUILD: "1" }).status).not.toBe(0);
    expect(realpathSync(f.current)).toBe(releases.at(-1));
    expect(readFileSync(join(releases.at(-2)!, "dist/hq2d.mjs"), "utf8")).toBe("three");
  });

  it("reuses unchanged releases and records a different ref even when its product inputs match", () => {
    const f = fixture();
    expect(f.install().status).toBe(0);
    const first = realpathSync(f.current);
    const metadata = () => JSON.parse(readFileSync(join(f.current, ".hq2-archive.json"), "utf8"));
    const { inputDigest } = metadata();
    expect(inputDigest).toMatch(/^[a-f0-9]{64}$/);
    f.put("README.md", "documentation-only change");
    f.pack();
    for (let i = 0; i < 2; i++) {
      expect(f.update(first, { FAIL_BUILD: "1" }).status).toBe(0);
      expect(realpathSync(f.current)).toBe(first);
      expect(f.releases()).toHaveLength(1);
    }
    expect(f.install("v1.0").status).toBe(0);
    expect(realpathSync(f.current)).not.toBe(first);
    expect(metadata()).toMatchObject({ ref: "v1.0", inputDigest });
    expect(f.update().status).toBe(0);
    expect(readFileSync(f.env.CURL_LOG, "utf8").trim().split("\n").at(-1)).toContain("/tar.gz/v1.0");
    expect(f.releases()).toHaveLength(2);
  });

  it("repairs damaged dependencies and build output even when the archive is unchanged", () => {
    const f = fixture();
    expect(f.install().status).toBe(0);
    const first = realpathSync(f.current);
    rmSync(join(first, "node_modules/marker/package.json"));
    f.pack();
    expect(f.update(first, { FAIL_BUILD: "1" }).status).not.toBe(0);
    expect(realpathSync(f.current)).toBe(first);
    expect(f.releases()).toHaveLength(1);
    expect(f.update(first).status).toBe(0);
    const repaired = realpathSync(f.current);
    expect(repaired).not.toBe(first);
    expect(existsSync(join(repaired, "node_modules/marker/package.json"))).toBe(true);
    writeFileSync(join(repaired, "dist/cli.mjs"), "bad bundle");
    expect(f.update(repaired).status).toBe(0);
    expect(readFileSync(join(f.current, "dist/cli.mjs"), "utf8")).toBe("one marker");
  });

  it("retains the current release and cleans staging after download, extraction, dependency or build failures", () => {
    const f = fixture();
    expect(f.install().status).toBe(0);
    const old = realpathSync(f.current);
    const before = f.releases();
    const check = (extra = {}) => {
      expect(f.update(old, extra).status).not.toBe(0);
      expect(realpathSync(f.current)).toBe(old);
      expect(f.releases()).toEqual(before);
      expect(readdirSync(f.archive).sort()).toEqual(["current", "releases"]);
    };
    check({ FAIL_DOWNLOAD: "1" });
    f.put("src/version.ts", "two");
    f.pack();
    check({ FAIL_BUILD: "1" });
    symlinkSync(join(f.dir, "outside"), join(f.source, "src", "escape.ts"));
    f.pack();
    check();
    rmSync(join(f.source, "src", "escape.ts"));
    f.put("bun.lock", "invalid lockfile");
    f.pack();
    check();
    expect(readFileSync(join(old, "dist/cli.mjs"), "utf8")).toBe("one marker");
  });

  it("validates source arguments, managed directories and the invoked release before downloading", () => {
    const f = fixture();
    for (const [repo, ref] of [["example/..", "main"], ["example/hq2", "../ref"], ["evil:host/repo", "main"]]) {
      expect(f.cli([engine, f.source, f.archive, repo!, ref!]).status).not.toBe(0);
    }
    expect(existsSync(f.archive)).toBe(false);
    mkdirSync(f.archive);
    symlinkSync(f.source, join(f.archive, "releases"));
    expect(f.install().status).not.toBe(0);
    expect(readdirSync(f.source).some(name => name.startsWith("release-"))).toBe(false);
    rmSync(join(f.archive, "releases"));
    expect(f.install().status).toBe(0);
    const old = realpathSync(f.current);
    writeFileSync(join(old, ".hq2-archive.json"), JSON.stringify({ version: 1, release: basename(old), repo: "example/repo", ref: "../../elsewhere" }));
    expect(f.update(old).status).not.toBe(0);
    rmSync(f.current);
    symlinkSync(f.source, f.current);
    expect(f.update(old).status).not.toBe(0);
    expect(f.update(f.source).status).not.toBe(0);
    expect(existsSync(f.env.CURL_LOG)).toBe(false);
  });

  it("rejects a slower concurrent update if another release became current during its build", async () => {
    const f = fixture();
    expect(f.install().status).toBe(0);
    const old = realpathSync(f.current);
    f.put("src/version.ts", "slow");
    f.pack();
    const gate = join(f.dir, "continue");
    const slow = Bun.spawn(["bun", f.runner, old], {
      cwd: f.dir, env: { ...f.env, GATE: gate }, stdout: "ignore", stderr: "pipe",
    });
    try {
      await expect.poll(() => existsSync(gate + ".started"), { timeout: 5000 }).toBe(true);
      f.put("src/version.ts", "winner");
      f.pack();
      expect(f.update(old).status).toBe(0);
      writeFileSync(gate, "");
      expect(await slow.exited).not.toBe(0);
      expect(await new Response(slow.stderr).text()).toContain("current archive release changed");
      expect(readFileSync(join(f.current, "dist/cli.mjs"), "utf8")).toBe("winner marker");
      expect(f.releases()).toHaveLength(2);
    } finally {
      writeFileSync(gate, "");
      await slow.exited;
    }
  });
});
