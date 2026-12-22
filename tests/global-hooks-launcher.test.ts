import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isHq2HookCommand, mergeAgyHooksFile, mergeCodexHooksFile } from "../src/daemon/harnesses/hooks-install.js";
import { defaultInstallsGlobalHooks, findInstalledHq2Launcher, Hq2Daemon, isTemporaryPath } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"];
const AGY_EVENTS = ["SessionStart", "PreInvocation", "PostToolUse", "Stop"];
const STALE = "/private/tmp/deleted-checkout/bin/hq2.mjs";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A Codex hooks file as left by a daemon that ran from a since-deleted temp checkout, with user hooks around it. */
function seedStaleCodexHooks(filePath: string): void {
  const hq2 = (event: string) => ({ type: "command", command: `${STALE} internal hook-event --harness codex --event ${event}` });
  const hooks: Record<string, unknown[]> = {};
  for (const event of CODEX_EVENTS) hooks[event] = [{ hooks: [hq2(event)] }];
  hooks.Stop = [
    { hooks: [{ type: "command", command: "/usr/local/bin/cc-status stop" }] },
    // A user handler in the same group as hq2's must survive, and so must one that only mentions hq2's words.
    { matcher: "*", hooks: [{ type: "command", command: "/usr/local/bin/notify-done" }, hq2("Stop")] },
    { hooks: [{ type: "command", command: 'printf "internal hook-event --harness codex"', statusMessage: "hq2 internal hook-event" }] },
  ];
  writeFileSync(filePath, `${JSON.stringify({ description: "keep-me", hooks }, null, 2)}\n`);
}

function commandsIn(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        if (k === "command" && typeof child === "string") out.push(child);
        else walk(child);
      }
    }
  };
  walk(value);
  return out;
}

function fakeTmux(): TmuxController {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    createSession: async () => {},
    killSession: async () => {},
    sendText: async () => {},
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
  } as unknown as TmuxController;
}

describe("Codex hooks merge", () => {
  it("repoints every hq2 handler, keeps user handlers in place and order, and is stable on a second run", () => {
    const dir = tempDir("hq2-codex-merge-");
    const file = join(dir, "hooks.json");
    seedStaleCodexHooks(file);
    mergeCodexHooksFile(file, "/opt/hq2/bin/hq2");
    const once = readFileSync(file, "utf8");
    const parsed = JSON.parse(once);
    expect(parsed.description).toBe("keep-me");
    const hq2Commands = commandsIn(parsed.hooks).filter((c) => isHq2HookCommand(c, "codex"));
    expect(hq2Commands).toHaveLength(CODEX_EVENTS.length);
    expect(hq2Commands.every((c) => c.startsWith("/opt/hq2/bin/hq2 "))).toBe(true);
    expect(commandsIn(parsed.hooks.Stop)).toEqual([
      "/usr/local/bin/cc-status stop",
      "/usr/local/bin/notify-done",
      'printf "internal hook-event --harness codex"',
      "/opt/hq2/bin/hq2 internal hook-event --harness codex --event Stop",
    ]);
    expect(parsed.hooks.Stop[1].matcher).toBe("*");
    mergeCodexHooksFile(file, "/opt/hq2/bin/hq2");
    expect(readFileSync(file, "utf8")).toBe(once);
  });
});

describe("hook merges leave the user's settings alone", () => {
  it("recognises only commands hq2 generated", () => {
    expect(isHq2HookCommand("/Users/x/.local/bin/hq2 internal hook-event --harness codex --event Stop", "codex")).toBe(true);
    expect(isHq2HookCommand("'/Users/x/my apps/hq/bin/hq2.mjs' internal hook-event --harness agy --event Stop", "agy")).toBe(true);
    expect(isHq2HookCommand("hq2 internal hook-event --harness codex --event PreToolUse", "codex")).toBe(true);
    expect(isHq2HookCommand("hq2 internal hook-event --harness codex --event Stop", "agy")).toBe(false);
    expect(isHq2HookCommand('printf "internal hook-event --harness codex"', "codex")).toBe(false);
    expect(isHq2HookCommand("/usr/bin/logger internal hook-event --harness codex --event Stop", "codex")).toBe(false);
  });

  it("keeps Antigravity's enabled:false on hq2's set and the user's commands in a legacy set", () => {
    const dir = tempDir("hq2-agy-merge-");
    const file = join(dir, "hooks.json");
    writeFileSync(file, JSON.stringify({
      hq2: { enabled: false, Stop: [{ type: "command", command: `${STALE} internal hook-event --harness agy --event Stop` }] },
      hooks: { Stop: [
        { type: "command", command: `${STALE} internal hook-event --harness agy --event Stop` },
        { type: "command", command: "/usr/bin/true" },
      ] },
      mine: { Stop: [{ type: "command", command: "/usr/local/bin/mine" }] },
    }));
    mergeAgyHooksFile(file, "/opt/hq2/bin/hq2");
    const once = readFileSync(file, "utf8");
    const parsed = JSON.parse(once);
    expect(parsed.hq2.enabled).toBe(false);
    expect(commandsIn(parsed.hq2).every((c) => c.startsWith("/opt/hq2/bin/hq2 "))).toBe(true);
    expect(parsed.hooks).toEqual({ Stop: [{ type: "command", command: "/usr/bin/true" }] });
    expect(commandsIn(parsed.mine)).toEqual(["/usr/local/bin/mine"]);
    mergeAgyHooksFile(file, "/opt/hq2/bin/hq2");
    expect(readFileSync(file, "utf8")).toBe(once);
  });

  it("does not touch a hooks file it cannot read", () => {
    const dir = tempDir("hq2-bad-json-");
    for (const merge of [mergeAgyHooksFile, mergeCodexHooksFile]) {
      const file = join(dir, `${merge.name}.json`);
      writeFileSync(file, "{ not json");
      merge(file, "/opt/hq2/bin/hq2");
      expect(readFileSync(file, "utf8")).toBe("{ not json");
    }
  });
});

describe("installed launcher", () => {
  it("prefers an hq2 on PATH, falls back to ~/.local/bin/hq2, and never picks one in a temp directory", () => {
    const home = tempDir("hq2-launcher-home-");
    const pathDir = tempDir("hq2-launcher-path-");
    const target = join(home, "target.mjs");
    writeFileSync(target, "#!/bin/sh\n");
    chmodSync(target, 0o755);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(target, join(home, ".local", "bin", "hq2"));
    symlinkSync(target, join(pathDir, "hq2"));
    // Every fixture lives in a temp directory, which is exactly what must be refused.
    expect(isTemporaryPath(target)).toBe(true);
    expect(findInstalledHq2Launcher(home, pathDir)).toBeUndefined();
    // Judged as an installed location, the PATH entry wins, then ~/.local/bin, and a missing one is skipped.
    const installedAnywhere = () => false;
    expect(findInstalledHq2Launcher(home, `/nonexistent:${pathDir}`, installedAnywhere)).toBe(join(pathDir, "hq2"));
    expect(findInstalledHq2Launcher(home, "/nonexistent", installedAnywhere)).toBe(join(home, ".local", "bin", "hq2"));
    rmSync(target);
    expect(findInstalledHq2Launcher(home, pathDir, installedAnywhere)).toBeUndefined();
    expect(isTemporaryPath("/Users/someone/.local/bin/hq2")).toBe(false);
    expect(isTemporaryPath(resolve(tmpdir(), "x"))).toBe(true);
    // A temp symlink to a permanent file is still temp: it goes when its directory does.
    const tempLink = join(pathDir, "sh-link");
    symlinkSync("/bin/sh", tempLink);
    expect(isTemporaryPath(tempLink)).toBe(true);
  });
});

describe("global hooks after a temp checkout was deleted (isolated HOME)", () => {
  it("repoints Codex and Antigravity hooks to the live install, and each event reaches the daemon exactly once", async () => {
    const fakeHome = tempDir("hq2-hooks-home-");
    const hq2Home = join(fakeHome, ".hq2");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
    const codexFile = join(fakeHome, ".codex", "hooks.json");
    const agyFile = join(fakeHome, ".gemini", "config", "hooks.json");
    seedStaleCodexHooks(codexFile);
    writeFileSync(agyFile, JSON.stringify({ mine: { Stop: [{ type: "command", command: "/usr/local/bin/mine" }] }, hq2: { Stop: [{ type: "command", command: `${STALE} internal hook-event --harness agy --event Stop` }] } }));
    // The live install's launcher, standing in for ~/.local/bin/hq2.
    const liveBin = resolve(process.cwd(), "bin", "hq2.mjs");

    const boot = async () => {
      const daemon = new Hq2Daemon({
        hq2Home,
        homeDir: fakeHome,
        hq2Bin: liveBin,
        tmux: fakeTmux(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: true,
        watchdogIntervalMs: 60_000,
      });
      await daemon.start({ listenSocket: true });
      return daemon;
    };

    let previous: { codex: string; agy: string } | undefined;
    for (let run = 0; run < 2; run++) {
      const daemon = await boot();
      try {
        const codex = readFileSync(codexFile, "utf8");
        const agy = readFileSync(agyFile, "utf8");
        if (previous) expect({ codex, agy }).toEqual(previous);
        previous = { codex, agy };
        const hq2Codex = commandsIn(JSON.parse(codex).hooks).filter((c) => isHq2HookCommand(c, "codex"));
        const hq2Agy = commandsIn(JSON.parse(agy).hq2);
        expect(hq2Codex).toHaveLength(CODEX_EVENTS.length);
        expect(hq2Agy).toHaveLength(AGY_EVENTS.length);
        expect(JSON.parse(agy).mine).toBeDefined();
        expect(commandsIn(JSON.parse(codex).hooks.Stop)).toContain("/usr/local/bin/notify-done");
        for (const command of [...hq2Codex, ...hq2Agy]) {
          expect(command).not.toContain(STALE);
          expect(existsSync(command.split(" ")[0]!.replace(/^'|'$/g, ""))).toBe(true);
        }

        const received = vi.spyOn(daemon, "handleHookEvent");
        for (const command of hq2Codex) {
          // Asynchronously: the daemon answering the hook runs in this process.
          const status = await new Promise<number | null>((done) => {
            const child = spawn("/bin/sh", ["-c", command], {
              env: {
                ...process.env,
                HOME: fakeHome,
                HQ2_HOME: hq2Home,
                HQ2_SOCKET: join(hq2Home, "hq2d.sock"),
                HQ2_SESSION_ID: "s-hook-check",
              },
              stdio: ["pipe", "ignore", "ignore"],
            });
            child.stdin.end("{}");
            child.on("close", done);
          });
          expect(status).toBe(0);
        }
        const events = received.mock.calls.map((call) => call[0].event);
        expect(events.sort()).toEqual([...CODEX_EVENTS].sort());
        received.mockRestore();
      } finally {
        await daemon.shutdown({ stopSessions: true });
      }
    }
  }, 120_000);

  it("never writes global hooks by default from a temp checkout, in preview, under tests or when opted out", () => {
    const installed = "/Users/someone/.local/bin/hq2";
    const temp = join(tmpdir(), "checkout", "bin", "hq2.mjs");
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: installed, env: {} })).toBe(true);
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: temp, env: {} })).toBe(false);
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: "/private/tmp/x/bin/hq2.mjs", env: {} })).toBe(false);
    expect(defaultInstallsGlobalHooks({ previewMode: true, hq2Bin: installed, env: {} })).toBe(false);
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: installed, env: { VITEST: "true" } })).toBe(false);
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: installed, env: { HQ2_NO_GLOBAL_HOOKS: "1" } })).toBe(false);
    // hq2's own spawn worktrees are removed by `hq2 spawn done`.
    const worktrees = "/Users/someone/.hq2/worktrees";
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: `${worktrees}/w1/bin/hq2.mjs`, env: {}, disposableRoots: [worktrees] })).toBe(false);
    expect(defaultInstallsGlobalHooks({ previewMode: false, hq2Bin: "/Users/someone/git/hq/bin/hq2.mjs", env: {}, disposableRoots: [worktrees] })).toBe(true);
  });

  it("writes no project .agents/hooks.json naming a temp checkout when no installed launcher exists", async () => {
    const fakeHome = tempDir("hq2-project-hooks-");
    const project = join(fakeHome, "project");
    mkdirSync(project, { recursive: true });
    const daemon = new Hq2Daemon({
      hq2Home: join(fakeHome, "preview-home"),
      homeDir: fakeHome,
      hq2Bin: join(fakeHome, "checkout", "bin", "hq2.mjs"),
      tmux: fakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    const savedPath = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin";
    cleanups.push(() => {
      process.env.PATH = savedPath;
    });
    await (daemon as unknown as { writePreLaunchFiles(cwd: string, files: unknown[]): Promise<void> }).writePreLaunchFiles(
      project,
      [{ relativePath: ".agents/hooks.json", content: "" }],
    );
    expect(existsSync(join(project, ".agents", "hooks.json"))).toBe(false);
  });
});
