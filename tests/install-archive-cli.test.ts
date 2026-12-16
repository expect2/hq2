import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each(["Download ZIP", "piped installer"])("installs via %s and updates through the launcher with no Git", mode => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hq2-archive-cli-")));
  dirs.push(root);
  const home = join(root, "home");
  const source = join(root, "incoming/from/github/zip/hq2-main");
  const tools = join(root, "tools");
  const binary = join(home, ".local/bin/hq2");
  for (const dir of [source, home, tools]) mkdirSync(dir, { recursive: true });
  for (const name of ["bun", "tar", "uname", "grep", "dirname", "mkdir", "mktemp", "ln", "chmod", "rm"]) {
    symlinkSync(execFileSync("which", [name], { encoding: "utf8" }).trim(), join(tools, name));
  }
  const stub = (name: string, script: string) => {
    const path = join(tools, name);
    writeFileSync(path, "#!/bin/sh\n" + script);
    chmodSync(path, 0o755);
  };
  stub("tmux", "exit 0\n");
  // Serve the exact same GitHub-shaped archive to the piped installer and updater.
  const archive = join(root, "upstream.tar.gz");
  stub("curl", [
    "while [ $# -gt 0 ]; do",
    '  case "$1" in --output|-o) out=$2; shift;; https://*) url=$1;; esac',
    "  shift",
    "done",
    '[ "$url" = "https://codeload.github.com/expect2/hq2/tar.gz/main" ] || exit 91',
    'exec /bin/cp "$FIXTURE_ARCHIVE" "$out"',
  ].join("\n"));
  const env = { HOME: home, PATH: tools, HQ2_SKIP_BOOT: "1", HQ2_NO_MODIFY_PATH: "1", FIXTURE_ARCHIVE: archive };
  for (const file of ["install.sh", "bin/hq2.mjs", "scripts/archive-install.ts", "src/cli/update.ts", "src/cli/operator.ts", "src/shared/source-repo.ts"]) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    copyFileSync(join(repo, file), join(source, file));
  }
  const marker = join(root, "marker");
  mkdirSync(marker);
  writeFileSync(join(marker, "package.json"), JSON.stringify({ name: "marker", version: "1.0.0" }));
  writeFileSync(join(source, "package.json"), JSON.stringify({
    name: "hq2", version: "1.0.0", dependencies: { marker: "file:" + marker }, scripts: { build: "bun scripts/build.ts" },
  }));
  writeFileSync(join(source, "scripts/build.ts"), `
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    if (process.env.FAIL_ARCHIVE_BUILD) process.exit(29);
    mkdirSync("dist");
    const version = readFileSync("src/version.ts", "utf8");
    writeFileSync("dist/cli.mjs", "export async function runCli() {console.log(" + JSON.stringify(version) + ")}");
    writeFileSync("dist/hq2d.mjs", "");
  `);
  writeFileSync(join(source, "src/version.ts"), "first");
  execFileSync("bun", ["install", "--lockfile-only"], { cwd: source, env, stdio: "pipe" });
  function pack() {
    execFileSync("tar", ["-czf", archive, "-C", dirname(source), "hq2-main"], { env: { ...env, COPYFILE_DISABLE: "1" } });
  }
  pack();
  const install = spawnSync("/bin/bash", mode === "piped installer" ? [] : [join(source, "install.sh")], {
    cwd: root, env, input: mode === "piped installer" ? readFileSync(join(source, "install.sh")) : undefined, encoding: "utf8",
  });
  expect(install.status, install.stdout + install.stderr).toBe(0);
  const version = () => execFileSync(binary, ["--version"], { cwd: root, env, encoding: "utf8" }).trim();
  expect(version()).toBe("first");
  const initial = realpathSync(binary);
  writeFileSync(join(source, "src/version.ts"), "second");
  pack();
  rmSync(source, { recursive: true });
  const failed = spawnSync(binary, ["update"], { cwd: root, env: { ...env, FAIL_ARCHIVE_BUILD: "1" }, encoding: "utf8" });
  expect(failed.status).not.toBe(0);
  expect(realpathSync(binary)).toBe(initial);
  expect(version()).toBe("first");
  const update = spawnSync(binary, ["update"], { cwd: root, env, encoding: "utf8" });
  expect(update.status, update.stdout + update.stderr).toBe(0);
  expect(version()).toBe("second");
}, 90_000);
