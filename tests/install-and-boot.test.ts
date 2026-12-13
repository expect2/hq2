import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSafePurgeTarget,
  formatUninstallKeptDataHint,
  handleDaemonRestart,
  performUninstall,
  printDiagnosticsSummary,
  runCli,
} from "../src/cli/index.js";
import {
  type BootExecFile,
  checkLinuxLingerStatus,
  countBusySessionsFromDiagnostics,
  detectVerifiedRunningDaemon,
  HQ2_DAEMON_COMMAND_RE,
  inspectRunningDaemonForUpgrade,
  installBootPersistence,
  MACOS_LAUNCH_AGENT_LABEL,
  readBootOwnershipMarker,
  readPendingUpgradeNotice,
  removeHq2InstallerPathBlocks,
  renderLaunchdPlist,
  renderSystemdUnit,
  stripHq2InstallerPathBlock,
  uninstallBootPersistence,
  UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE,
} from "../src/daemon/boot.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { PluginHost } from "../src/daemon/plugins/plugin-host.js";
import { HQ2_DAEMON_HANDSHAKE_PREFIX } from "../src/shared/rpc-stdio.js";
import { pinRuntimeBundles } from "../src/daemon/runtime-bundles.js";
import {
  ensureHarnessSkillLinks,
  ensureHq2AgentSkills,
  HQ2_MANAGED_SKILL_MARKER,
  uninstallHq2Skill,
} from "../src/daemon/skill-install.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import { resolveCodemodeWorkerPath } from "../src/pages/codemode.js";
import { PageAuthorityServer, PageAuthorityStore, runPageCodeMode } from "../src/pages/index.js";
import { buildUserPathEnv, ensureStandardUserPath } from "../src/shared/paths.js";
import { buildActivityItems } from "../src/tui/redesign/model.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const INSTALL_SH = join(REPO_ROOT, "install.sh");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

describe("N8: Platform-aware PATH & non-frozen boot service units", () => {
  it("excludes /opt/homebrew on Linux and includes it on macOS", () => {
    const tmp = makeTempDir("hq2-path-n8-");
    const homeDir = join(tmp, "home");
    for (const sub of [".local/bin", ".bun/bin", ".npm-global/bin", ".cargo/bin"]) {
      mkdirSync(join(homeDir, sub), { recursive: true });
    }

    const linuxPath = buildUserPathEnv({
      platform: "linux",
      homeDir,
      basePath: "/usr/bin:/bin",
      probeLoginShell: false,
    });
    const linuxParts = linuxPath.split(":");
    expect(linuxParts).not.toContain("/opt/homebrew/bin");
    expect(linuxParts).not.toContain("/opt/homebrew/sbin");
    expect(linuxParts).toContain(join(homeDir, ".local", "bin"));
    expect(linuxParts).toContain(join(homeDir, ".bun", "bin"));
    expect(linuxParts).toContain(join(homeDir, ".npm-global", "bin"));
    expect(linuxParts).toContain(join(homeDir, ".cargo", "bin"));
    // User tool dirs take precedence over /usr/bin
    expect(linuxParts.indexOf(join(homeDir, ".local", "bin"))).toBeLessThan(
      linuxParts.indexOf("/usr/bin"),
    );

    const darwinPath = buildUserPathEnv({
      platform: "darwin",
      homeDir,
      basePath: "/usr/bin:/bin",
      probeLoginShell: false,
    });
    const darwinParts = darwinPath.split(":");
    expect(darwinParts).toContain("/opt/homebrew/bin");
    expect(darwinParts).toContain("/opt/homebrew/sbin");
    expect(darwinParts).toContain(join(homeDir, ".local", "bin"));
  });

  it("ensureStandardUserPath picks up newly created user tool dirs dynamically", () => {
    const tmp = makeTempDir("hq2-path-refresh-");
    const homeDir = join(tmp, "home");
    mkdirSync(homeDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };

    const first = ensureStandardUserPath(env, {
      platform: "linux",
      homeDir,
      probeLoginShell: false,
    });
    expect(first.split(":")).not.toContain(join(homeDir, ".cargo", "bin"));

    mkdirSync(join(homeDir, ".cargo", "bin"), { recursive: true });
    const second = ensureStandardUserPath(env, {
      platform: "linux",
      homeDir,
      probeLoginShell: false,
    });
    expect(second.split(":")).toContain(join(homeDir, ".cargo", "bin"));
    expect(second.split(":")).not.toContain("/opt/homebrew/bin");
  });

  it("renderSystemdUnit omits /opt/homebrew and does not freeze stale install-time PATH", () => {
    const tmp = makeTempDir("hq2-unit-");
    const homeDir = join(tmp, "home");
    const prevPath = process.env.PATH;
    process.env.PATH = `/tmp/ephemeral-install-only-venv/bin:/opt/homebrew/bin:${prevPath ?? ""}`;
    try {
      const unit = renderSystemdUnit({
        hq2Bin: join(homeDir, ".local", "bin", "hq2"),
        homeDir,
        runtimeBinDir: join(homeDir, ".bun", "bin"),
      });
      expect(unit).toContain(`ExecStart=${join(homeDir, ".local", "bin", "hq2")} daemon`);
      expect(unit).not.toContain("/opt/homebrew");
      expect(unit).not.toContain("/tmp/ephemeral-install-only-venv/bin");
      expect(unit).toContain(join(homeDir, ".local", "bin"));
      expect(unit).toContain(join(homeDir, ".bun", "bin"));
      expect(unit).toContain(join(homeDir, ".npm-global", "bin"));
      expect(unit).toContain(join(homeDir, ".cargo", "bin"));
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it("renderLaunchdPlist includes macOS Homebrew + user dirs without freezing stale install-time PATH", () => {
    const tmp = makeTempDir("hq2-plist-");
    const homeDir = join(tmp, "home");
    const prevPath = process.env.PATH;
    process.env.PATH = `/tmp/ephemeral-install-only-venv/bin:${prevPath ?? ""}`;
    try {
      const plist = renderLaunchdPlist({
        hq2Bin: join(homeDir, ".local", "bin", "hq2"),
        hq2Home: join(homeDir, ".hq2"),
        homeDir,
        runtimeBinDir: "/opt/homebrew/bin",
      });
      expect(plist).toContain(`<string>${MACOS_LAUNCH_AGENT_LABEL}</string>`);
      expect(plist).toContain("/opt/homebrew/bin");
      expect(plist).toContain(join(homeDir, ".local", "bin"));
      expect(plist).toContain(join(homeDir, ".bun", "bin"));
      expect(plist).not.toContain("/tmp/ephemeral-install-only-venv/bin");
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe("F5 & F10: Linux linger, diag reporting, and managed/unmanaged upgrade restarts", () => {
  it("checks Linux linger via loginctl and falls back to /var/lib/systemd/linger/<user>", async () => {
    const tmp = makeTempDir("hq2-linger-");
    const lingerDir = join(tmp, "linger");
    mkdirSync(lingerDir, { recursive: true });

    const enabledRes = await checkLinuxLingerStatus({
      username: "alice",
      lingerDir,
      execFile: async () => ({ stdout: "yes\n", stderr: "" }),
    });
    expect(enabledRes).toEqual({ username: "alice", enabled: true, source: "loginctl" });

    writeFileSync(join(lingerDir, "bob"), "", "utf8");
    const fileRes = await checkLinuxLingerStatus({
      username: "bob",
      lingerDir,
      execFile: async () => {
        throw new Error("loginctl unavailable");
      },
    });
    expect(fileRes).toEqual({ username: "bob", enabled: true, source: "file" });

    const disabledRes = await checkLinuxLingerStatus({
      username: "carol",
      lingerDir,
      execFile: async () => {
        throw new Error("loginctl unavailable");
      },
    });
    expect(disabledRes).toEqual({ username: "carol", enabled: false, source: "file" });
  });

  it("attempts enable-linger on Linux and emits ONE actionable warning if polkit/sudo denies it", async () => {
    const tmp = makeTempDir("hq2-boot-linger-");
    const homeDir = join(tmp, "home");
    const calls: string[] = [];

    const mockExec: BootExecFile = async (file, args) => {
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "systemctl" && args[1] === "is-active") {
        throw new Error("inactive");
      }
      if (file === "loginctl" && args[0] === "show-user") {
        return { stdout: "no\n", stderr: "" };
      }
      if (file === "loginctl" && args[0] === "enable-linger") {
        throw new Error("Access denied");
      }
      return { stdout: "", stderr: "" };
    };

    const res = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "linux",
      username: "ubuntu",
      lingerDir: join(tmp, "empty-linger"),
      execFile: mockExec,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
    });

    expect(res.method).toBe("systemd");
    expect(res.activated).toBe(true);
    expect(res.restarted).toBe(false);
    expect(res.lingerEnabled).toBe(false);
    expect(res.lingerWarning).toBeDefined();
    expect(res.lingerWarning).toContain("~10s after logout");
    expect(res.lingerWarning).toContain("sudo loginctl enable-linger ubuntu");
    expect(res.lingerWarning!.split("\n")).toHaveLength(1);
    expect(calls).toContain("systemctl --user enable --now hq2d.service");
    expect(calls).toContain("loginctl enable-linger ubuntu");
  });

  it("reports Linux linger status clearly in hq2 diag summary", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
    try {
      printDiagnosticsSummary({
        daemonPid: 4242,
        hostAlias: "linux-box",
        hq2Home: "/home/ubuntu/.hq2",
        socketPath: "/home/ubuntu/.hq2/hq2d.sock",
        harnesses: [],
        sessionsSummary: [],
        linuxLinger: { username: "ubuntu", enabled: false, source: "loginctl" },
      });
      const out = lines.join("\n");
      expect(out).toContain("linger:");
      expect(out).toContain("disabled (ubuntu)");
      expect(out).toContain("sudo loginctl enable-linger ubuntu");

      lines.length = 0;
      printDiagnosticsSummary({
        daemonPid: 4242,
        hostAlias: "linux-box",
        hq2Home: "/home/ubuntu/.hq2",
        socketPath: "/home/ubuntu/.hq2/hq2d.sock",
        harnesses: [],
        sessionsSummary: [],
        linuxLinger: { username: "ubuntu", enabled: true, source: "loginctl" },
      });
      expect(lines.join("\n")).toContain("linger:      enabled (ubuntu)");
    } finally {
      spy.mockRestore();
    }
  });

  it("restarts already-running systemd hq2d cleanly on upgrade and preserves running session process across two distinct builds", async () => {
    const tmp = makeTempDir("hq2-upgrade-v1-v2-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(join(homeDir, ".local", "bin"), { recursive: true });
    mkdirSync(hq2Home, { recursive: true });

    const hq2Bin = join(homeDir, ".local", "bin", "hq2");
    const versionFile = join(tmp, "running-version.txt");

    // Simulate an independent tmux/agent process that must survive hq2d restart
    const fakeSession = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        fakeSession.kill("SIGKILL");
      } catch {
        // already dead
      }
    });

    const writeFakeDaemonBuild = (version: string) => {
      writeExecutable(
        hq2Bin,
        `#!/usr/bin/env bash
set -euo pipefail
printf "%s:%s" "${version}" "$$" > "${versionFile}"
trap 'exit 0' TERM INT
while true; do sleep 0.1; done
`,
      );
    };

    const waitForVersion = async (expectedPrefix: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(versionFile)) {
          const content = readFileSync(versionFile, "utf8").trim();
          if (content.startsWith(expectedPrefix)) return content;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${expectedPrefix}`);
    };

    let managedChild: ChildProcess | null = null;
    const stopManaged = async () => {
      if (!managedChild) return;
      const child = managedChild;
      managedChild = null;
      await new Promise<void>((resolveStop) => {
        child.once("exit", () => resolveStop());
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolveStop();
        }, 2_000);
      });
    };
    cleanups.push(stopManaged);

    const startManaged = () => {
      managedChild = spawn(hq2Bin, ["daemon"], { stdio: "ignore" });
    };

    const calls: string[] = [];
    const systemdMock: BootExecFile = async (file, args) => {
      calls.push(`${file} ${args.join(" ")}`);
      if (file === "systemctl" && args[1] === "is-active") {
        if (managedChild && managedChild.exitCode === null) {
          return { stdout: "active\n", stderr: "" };
        }
        throw new Error("inactive");
      }
      if (file === "systemctl" && args[1] === "enable" && args[2] === "--now") {
        startManaged();
        return { stdout: "", stderr: "" };
      }
      if (file === "systemctl" && args[1] === "restart") {
        await stopManaged();
        startManaged();
        return { stdout: "", stderr: "" };
      }
      if (file === "loginctl" && args[0] === "show-user") {
        return { stdout: "yes\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    // 1. Fresh install with build v1
    writeFakeDaemonBuild("build-v1");
    const firstInstall = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "tester",
      execFile: systemdMock,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
    });
    expect(firstInstall.activated).toBe(true);
    expect(firstInstall.restarted).toBe(false);
    expect(firstInstall.lingerEnabled).toBe(true);

    const v1Running = await waitForVersion("build-v1:");
    const v1Pid = v1Running.split(":")[1];

    // 2. Upgrade binary to build v2 and rerun installBootPersistence
    writeFakeDaemonBuild("build-v2");
    const upgradeInstall = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "tester",
      execFile: systemdMock,
      detectRunningDaemon: () => ({ pid: managedChild?.pid ?? null, alive: Boolean(managedChild) }),
    });
    expect(upgradeInstall.activated).toBe(true);
    expect(upgradeInstall.restarted).toBe(true);
    expect(upgradeInstall.message).toContain("restarted");
    expect(calls).toContain("systemctl --user restart hq2d.service");

    const v2Running = await waitForVersion("build-v2:");
    const v2Pid = v2Running.split(":")[1];
    expect(v2Pid).not.toBe(v1Pid);

    // Simulated tmux/agent process survived the daemon upgrade restart untouched!
    expect(fakeSession.exitCode).toBeNull();
    expect(() => process.kill(fakeSession.pid!, 0)).not.toThrow();
  });

  it("reloads loaded macOS LaunchAgent via bootout + bootstrap (with unload+load and kickstart fallbacks)", async () => {
    const tmp = makeTempDir("hq2-darwin-upgrade-");
    const homeDir = join(tmp, "home");
    const plistPath = join(
      homeDir,
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    const calls: string[] = [];

    const res = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        calls.push(`${file} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      detectRunningDaemon: () => ({ pid: null, alive: false }),
    });

    expect(res.method).toBe("launchd");
    expect(res.activated).toBe(true);
    expect(res.restarted).toBe(true);
    expect(calls).toEqual([
      `launchctl print gui/501/${MACOS_LAUNCH_AGENT_LABEL}`,
      `launchctl bootout gui/501 ${plistPath}`,
      `launchctl bootstrap gui/501 ${plistPath}`,
    ]);

    // Fallback 1: bootout/bootstrap fails -> unload + load -w
    const fallbackCalls: string[] = [];
    const fallbackRes = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        fallbackCalls.push(`${file} ${args.join(" ")}`);
        if (args[0] === "bootout" || args[0] === "bootstrap") {
          throw new Error("bootout/bootstrap unsupported");
        }
        return { stdout: "", stderr: "" };
      },
      detectRunningDaemon: () => ({ pid: null, alive: false }),
    });
    expect(fallbackRes.activated).toBe(true);
    expect(fallbackRes.restarted).toBe(true);
    expect(fallbackCalls).toContain(`launchctl unload ${plistPath}`);
    expect(fallbackCalls).toContain(`launchctl load -w ${plistPath}`);
    expect(fallbackCalls.some((c) => c.startsWith("launchctl kickstart"))).toBe(false);

    // Fallback 2: bootstrap fails (job still loaded) and unload+load fails -> kickstart -k
    const kickstartCalls: string[] = [];
    const kickstartRes = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        kickstartCalls.push(`${file} ${args.join(" ")}`);
        if (args[0] === "bootstrap" || args[0] === "load") {
          throw new Error("service already loaded");
        }
        return { stdout: "", stderr: "" };
      },
      detectRunningDaemon: () => ({ pid: null, alive: false }),
    });
    expect(kickstartRes.activated).toBe(true);
    expect(kickstartRes.restarted).toBe(true);
    expect(kickstartCalls).toContain(`launchctl kickstart -k gui/501/${MACOS_LAUNCH_AGENT_LABEL}`);
  });

  it("warns instead of claiming 'started' when an unmanaged hq2d is already running", async () => {
    const tmp = makeTempDir("hq2-unmanaged-");
    const homeDir = join(tmp, "home");

    const linuxRes = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "linux",
      username: "dev",
      execFile: async (file, args) => {
        if (file === "systemctl" && args[1] === "is-active") throw new Error("inactive");
        if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      detectRunningDaemon: () => ({ pid: 99999, alive: true }),
    });
    expect(linuxRes.activated).toBe(false);
    expect(linuxRes.restarted).toBe(false);
    expect(linuxRes.message).not.toContain("started systemd");
    expect(linuxRes.unmanagedDaemonWarning).toContain("99999");
    expect(linuxRes.unmanagedDaemonWarning).toContain("restart");

    const darwinRes = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home: join(homeDir, ".hq2"),
      homeDir,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        if (file === "launchctl" && args[0] === "print") throw new Error("not loaded");
        return { stdout: "", stderr: "" };
      },
      detectRunningDaemon: () => ({ pid: 88888, alive: true }),
    });
    expect(darwinRes.activated).toBe(false);
    expect(darwinRes.restarted).toBe(false);
    expect(darwinRes.unmanagedDaemonWarning).toContain("88888");
    expect(darwinRes.unmanagedDaemonWarning).toContain("restart");
  });

  it("Fable #30: ignores a stale recycled non-hq2d PID in hq2d.pid, unlinks it, and proceeds with boot install", async () => {
    const tmp = makeTempDir("hq2-stale-pid-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const pidPath = join(hq2Home, "hq2d.pid");

    // Spawn a real unrelated live process whose PID gets written into hq2d.pid
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        unrelated.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    writeFileSync(pidPath, `${unrelated.pid}\n`, "utf8");

    // 1. Recycled non-hq2d PID -> unlinked as stale; LaunchAgent install activates cleanly
    const darwinCalls: string[] = [];
    const darwinRes = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        darwinCalls.push(`${file} ${args.join(" ")}`);
        if (file === "launchctl" && args[0] === "print") throw new Error("not loaded");
        if (file === "ps") return { stdout: "/bin/sleep 3600\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(darwinRes.activated).toBe(true);
    expect(darwinRes.unmanagedDaemonWarning).toBeUndefined();
    expect(existsSync(pidPath)).toBe(false);
    expect(darwinCalls.some((c) => c.startsWith("launchctl load -w "))).toBe(true);

    // 2. Live PID whose ps command matches hq2d -> recognized as unmanaged running daemon
    writeFileSync(pidPath, `${unrelated.pid}\n`, "utf8");
    const verified = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "darwin",
      execFile: async (file) => {
        if (file === "ps") return { stdout: "bun /Users/dev/.hq2/app/dist/hq2d.mjs\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(verified).toEqual({ pid: unrelated.pid, alive: true });
    expect(existsSync(pidPath)).toBe(true);
  });

  it("Fable #32 & A94@2 #3: preserves hq2d.pid on ps error/sandboxBlocked and strictly classifies daemon commands", async () => {
    expect(HQ2_DAEMON_COMMAND_RE.test("vim hq2-daemon-notes.md")).toBe(false);
    expect(HQ2_DAEMON_COMMAND_RE.test("cat /tmp/entry.ts")).toBe(false);
    expect(HQ2_DAEMON_COMMAND_RE.test("bun /opt/example-service/src/entry.ts")).toBe(false);
    expect(HQ2_DAEMON_COMMAND_RE.test("tail -f /var/log/hq2d.log")).toBe(false);
    expect(HQ2_DAEMON_COMMAND_RE.test("cat /repo/src/daemon/entry.ts")).toBe(false);
    expect(HQ2_DAEMON_COMMAND_RE.test("hq2d")).toBe(true);
    expect(HQ2_DAEMON_COMMAND_RE.test("bun /Users/dev/.hq2/app/dist/hq2d.mjs")).toBe(true);
    expect(HQ2_DAEMON_COMMAND_RE.test("/Users/dev/.local/bin/hq2 daemon")).toBe(true);
    expect(HQ2_DAEMON_COMMAND_RE.test("bun /repo/bin/hq2.mjs daemon")).toBe(true);
    expect(HQ2_DAEMON_COMMAND_RE.test("bun /repo/src/daemon/entry.ts")).toBe(true);

    const tmp = makeTempDir("hq2-pid-failsafe-");
    const hq2Home = join(tmp, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const pidPath = join(hq2Home, "hq2d.pid");

    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        unrelated.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    writeFileSync(pidPath, `${unrelated.pid}\n`, "utf8");

    // 1. When ps throws (e.g. permission error / timeout / missing binary), keep hq2d.pid and report alive: true
    const onPsError = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "darwin",
      execFile: async () => {
        throw new Error("ps EPERM");
      },
    });
    expect(onPsError).toEqual({ pid: unrelated.pid, alive: true });
    expect(existsSync(pidPath)).toBe(true);

    // 2. When inspectExistingDaemonPid reports sandboxBlocked: true, keep hq2d.pid and report alive: true
    const onSandboxBlocked = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "darwin",
      inspectPid: () => ({ pid: unrelated.pid!, alive: true, sandboxBlocked: true }),
      execFile: async () => {
        throw new Error("should not even need ps when sandboxBlocked");
      },
    });
    expect(onSandboxBlocked).toEqual({ pid: unrelated.pid, alive: true });
    expect(existsSync(pidPath)).toBe(true);

    // 3. When ps cleanly reports an unrelated command like "vim hq2-daemon-notes.md", unlink stale hq2d.pid
    const onUnrelatedCmd = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "darwin",
      execFile: async () => ({ stdout: "vim hq2-daemon-notes.md\n", stderr: "" }),
    });
    expect(onUnrelatedCmd).toEqual({ pid: null, alive: false });
    expect(existsSync(pidPath)).toBe(false);
  });
});

describe("F9 & F6: Skill linking clarity, ensureHarnessSkillLinks, and hq2 uninstall", () => {
  it("reports missing harness config dirs and links them idempotently later via ensureHarnessSkillLinks", () => {
    const tmp = makeTempDir("hq2-skill-links-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });

    const first = ensureHq2AgentSkills({ homeDir, hq2Home });
    expect(first.linkedPaths).toEqual([join(homeDir, ".claude", "skills", "hq2")]);
    expect(first.skippedHarnessRoots).toEqual([
      join(homeDir, ".codex"),
      join(homeDir, ".grok"),
    ]);

    // Later, user installs codex and ~/.codex appears
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    const later = ensureHarnessSkillLinks({ homeDir });
    expect(later.linkedPaths).toContain(join(homeDir, ".claude", "skills", "hq2"));
    expect(later.linkedPaths).toContain(join(homeDir, ".codex", "skills", "hq2"));
    expect(later.skippedHarnessRoots).toEqual([join(homeDir, ".grok")]);
    expect(lstatSync(join(homeDir, ".codex", "skills", "hq2")).isSymbolicLink()).toBe(true);

    // Uninstalling skills removes hq2 links & primary dir without touching unrelated skills
    const unrelated = join(homeDir, ".claude", "skills", "other-skill");
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, "SKILL.md"), "---\nname: other\n---\n", "utf8");

    const removed = uninstallHq2Skill({ homeDir });
    expect(removed.removedPaths).toContain(join(homeDir, ".agents", "skills", "hq2"));
    expect(removed.removedPaths).toContain(join(homeDir, ".claude", "skills", "hq2"));
    expect(removed.removedPaths).toContain(join(homeDir, ".codex", "skills", "hq2"));
    expect(existsSync(join(homeDir, ".agents", "skills", "hq2"))).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
  });

  it("preserves user-authored hq2-* skills across link/uninstall while removing marker-owned and legacy lockfile plugin skills", () => {
    const tmp = makeTempDir("hq2-skill-ownership-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    const agentsRoot = join(homeDir, ".agents", "skills");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(join(hq2Home, "plugins"), { recursive: true });

    // Primary hq2 skill (written by ensureHq2AgentSkills with marker)
    ensureHq2AgentSkills({ homeDir, hq2Home });
    expect(existsSync(join(agentsRoot, "hq2", HQ2_MANAGED_SKILL_MARKER))).toBe(true);

    // Independently authored user skill prefixed with hq2- (NO marker, NOT in lock.json)
    const userSkillDir = join(agentsRoot, "hq2-team-notes");
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      join(userSkillDir, "SKILL.md"),
      "---\nname: team-notes\n---\nUser notes created separately.\n",
      "utf8",
    );

    // Marker-owned hq2 plugin skill
    const markedPluginDir = join(agentsRoot, "hq2-marked-plugin");
    mkdirSync(markedPluginDir, { recursive: true });
    writeFileSync(join(markedPluginDir, "SKILL.md"), "---\nname: hq2-marked-plugin\n---\n", "utf8");
    writeFileSync(join(markedPluginDir, HQ2_MANAGED_SKILL_MARKER), "managed-by=hq2\n", "utf8");

    // Legacy installed plugin skill (NO marker, plugin ships a matching SKILL.md)
    const legacyInstallDir = join(tmp, "legacy-plugin");
    mkdirSync(legacyInstallDir, { recursive: true });
    const legacySkillContent = "---\nname: hq2-legacy-plugin\n---\n# Legacy Plugin Skill\n";
    writeFileSync(
      join(legacyInstallDir, "hq2-plugin.json"),
      JSON.stringify({
        id: "legacy-plugin",
        name: "Legacy Plugin",
        version: "0.1.0",
        host: "daemon",
        permissions: [],
        skill: "./SKILL.md",
      }),
      "utf8",
    );
    writeFileSync(join(legacyInstallDir, "SKILL.md"), legacySkillContent, "utf8");

    const legacyPluginDir = join(agentsRoot, "hq2-legacy-plugin");
    mkdirSync(legacyPluginDir, { recursive: true });
    writeFileSync(join(legacyPluginDir, "SKILL.md"), legacySkillContent, "utf8");

    // A94@2 #1: Installed plugin that ships NO skill while user authored ~/.agents/skills/hq2-calendar/SKILL.md
    const noSkillPluginInstallDir = join(tmp, "calendar-plugin");
    mkdirSync(noSkillPluginInstallDir, { recursive: true });
    writeFileSync(
      join(noSkillPluginInstallDir, "hq2-plugin.json"),
      JSON.stringify({
        id: "calendar",
        name: "Calendar",
        version: "1.0.0",
        host: "daemon",
        permissions: [],
        server: "./main.ts",
      }),
      "utf8",
    );
    writeFileSync(join(noSkillPluginInstallDir, "main.ts"), "export default () => {};\n", "utf8");
    const userCalendarSkillDir = join(agentsRoot, "hq2-calendar");
    mkdirSync(userCalendarSkillDir, { recursive: true });
    writeFileSync(join(userCalendarSkillDir, "SKILL.md"), "# My own calendar notes\n", "utf8");

    writeFileSync(
      join(hq2Home, "plugins", "lock.json"),
      JSON.stringify(
        {
          version: 1,
          plugins: {
            "legacy-plugin": {
              id: "legacy-plugin",
              version: "0.1.0",
              source: "local",
              installDir: legacyInstallDir,
              enabled: true,
              approvedPermissions: [],
              installedAt: "2026-01-01T00:00:00Z",
            },
            calendar: {
              id: "calendar",
              version: "1.0.0",
              source: "local",
              installDir: noSkillPluginInstallDir,
              enabled: true,
              approvedPermissions: [],
              installedAt: "2026-01-01T00:00:00Z",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // ensureHarnessSkillLinks links managed + matching legacy plugin skills, NEVER user-authored notes
    ensureHarnessSkillLinks({ homeDir, hq2Home });
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-marked-plugin"))).toBe(true);
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-legacy-plugin"))).toBe(true);
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-team-notes"))).toBe(false);
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-calendar"))).toBe(false);

    // User manually linked their own skills into ~/.claude/skills — uninstall must preserve them
    symlinkSync(userSkillDir, join(homeDir, ".claude", "skills", "hq2-team-notes"));
    symlinkSync(userCalendarSkillDir, join(homeDir, ".claude", "skills", "hq2-calendar"));

    const res = uninstallHq2Skill({ homeDir, hq2Home });
    expect(existsSync(join(agentsRoot, "hq2"))).toBe(false);
    expect(existsSync(markedPluginDir)).toBe(false);
    expect(existsSync(legacyPluginDir)).toBe(false);
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-marked-plugin"))).toBe(false);
    expect(existsSync(join(homeDir, ".claude", "skills", "hq2-legacy-plugin"))).toBe(false);
    expect(existsSync(join(userSkillDir, "SKILL.md"))).toBe(true);
    expect(readFileSync(join(userCalendarSkillDir, "SKILL.md"), "utf8")).toBe(
      "# My own calendar notes\n",
    );
    expect(lstatSync(join(homeDir, ".claude", "skills", "hq2-team-notes")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(homeDir, ".claude", "skills", "hq2-calendar")).isSymbolicLink()).toBe(true);
    expect(res.removedPaths).not.toContain(userSkillDir);
    expect(res.removedPaths).not.toContain(userCalendarSkillDir);
  });

  it("hq2 uninstall keeps ~/.hq2 by default, removes boot unit/symlink/skills, and --purge deletes ~/.hq2 safely", async () => {
    const tmp = makeTempDir("hq2-uninstall-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    const binDir = join(homeDir, ".local", "bin");
    const appBin = join(hq2Home, "app", "bin", "hq2.mjs");

    mkdirSync(join(hq2Home, "app", "bin"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(appBin, "#!/usr/bin/env bun\n", "utf8");
    writeFileSync(join(hq2Home, "state.json"), '{"keep":true}', "utf8");
    symlinkSync(appBin, join(binDir, "hq2"));

    ensureHq2AgentSkills({ homeDir, hq2Home });

    // Create a systemd unit file
    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(unitPath, "[Unit]\nDescription=hq2\n", "utf8");

    const bootCalls: string[] = [];
    const eventOrder: string[] = [];
    const resKeep = await performUninstall({
      purge: false,
      homeDir,
      hq2Home,
      binDir,
      platform: "linux",
      stopDaemon: async () => {
        eventOrder.push("stopDaemon");
        return true;
      },
      execFile: async (file, args) => {
        bootCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "disable") {
          eventOrder.push("uninstallBootPersistence");
        }
        return { stdout: "", stderr: "" };
      },
    });

    expect(eventOrder).toEqual(["uninstallBootPersistence", "stopDaemon"]);
    expect(resKeep.daemonStopped).toBe(true);
    expect(resKeep.removedBootPaths).toEqual([unitPath]);
    expect(bootCalls).toContain("systemctl --user disable --now hq2d.service");
    expect(existsSync(unitPath)).toBe(false);
    expect(resKeep.removedBinPath).toBe(join(binDir, "hq2"));
    expect(existsSync(join(binDir, "hq2"))).toBe(false);
    expect(resKeep.removedSkillPaths).toContain(join(homeDir, ".agents", "skills", "hq2"));
    expect(resKeep.removedSkillPaths).toContain(join(homeDir, ".claude", "skills", "hq2"));
    expect(resKeep.keptHq2Home).toBe(hq2Home);
    expect(existsSync(join(hq2Home, "state.json"))).toBe(true);

    // Non-hq2 symlink in binDir must NOT be removed
    const unrelatedBin = join(tmp, "other-tool");
    writeFileSync(unrelatedBin, "#!/bin/sh\n", "utf8");
    symlinkSync(unrelatedBin, join(binDir, "hq2"));

    // Purge removes ~/.hq2 cleanly while keeping unrelated symlink
    const resPurge = await performUninstall({
      purge: true,
      homeDir,
      hq2Home,
      binDir,
      platform: "linux",
      stopDaemon: async () => false,
      execFile: async () => ({ stdout: "", stderr: "" }),
    });
    expect(resPurge.keptBinPath).toBe(join(binDir, "hq2"));
    expect(lstatSync(join(binDir, "hq2")).isSymbolicLink()).toBe(true);
    expect(resPurge.purgedHq2Home).toBe(hq2Home);
    expect(existsSync(hq2Home)).toBe(false);
  });

  it("refuses unsafe --purge targets and blocks hq2 uninstall inside managed agent/work sessions", async () => {
    const tmp = makeTempDir("hq2-uninstall-guard-");
    const homeDir = join(tmp, "home");

    expect(() => assertSafePurgeTarget("", homeDir)).toThrow(/empty/i);
    expect(() => assertSafePurgeTarget(join(homeDir, ".hq2"), homeDir, "")).toThrow(/empty/i);
    expect(() => assertSafePurgeTarget(homeDir, homeDir)).toThrow(/home directory/i);
    expect(() => assertSafePurgeTarget("/", homeDir)).toThrow(/filesystem root/i);

    const prevSid = process.env.HQ2_SESSION_ID;
    const prevKind = process.env.HQ2_SESSION_KIND;
    try {
      process.env.HQ2_SESSION_ID = "sess-123";
      delete process.env.HQ2_SESSION_KIND;
      await expect(runCli(["uninstall"])).rejects.toThrow(
        /Refused to run `hq2 uninstall` from inside an agent session/,
      );

      delete process.env.HQ2_SESSION_ID;
      process.env.HQ2_SESSION_KIND = "work";
      await expect(runCli(["uninstall"])).rejects.toThrow(/Refused to run `hq2 uninstall`/);

      process.env.HQ2_SESSION_KIND = "assistant";
      await expect(runCli(["uninstall"])).rejects.toThrow(
        /Refused to run `hq2 uninstall` from inside the hq2 Assistant session/,
      );
    } finally {
      if (prevSid === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevSid;
      if (prevKind === undefined) delete process.env.HQ2_SESSION_KIND;
      else process.env.HQ2_SESSION_KIND = prevKind;
    }

    // uninstallBootPersistence also works cleanly on darwin
    const plistPath = join(
      homeDir,
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, "<plist/>", "utf8");
    const bootRemoved = await uninstallBootPersistence({
      platform: "darwin",
      homeDir,
      uid: 501,
      execFile: async () => ({ stdout: "", stderr: "" }),
    });
    expect(bootRemoved.removedPaths).toEqual([plistPath]);
    expect(existsSync(plistPath)).toBe(false);
  });
});

describe("install.sh: syntax, F11b unzip check, F8 PATH rc, F9 warnings, and HQ2_REF/detached HEAD", () => {
  it("passes bash -n syntax validation", () => {
    const res = spawnSync("bash", ["-n", INSTALL_SH], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
  });

  it("F11b: reports missing unzip on Linux when bun is missing (and ignores unzip when bun is installed)", () => {
    const tmp = makeTempDir("hq2-f11b-");
    const stubBin = join(tmp, "stub-bin");
    mkdirSync(stubBin, { recursive: true });

    // Symlink essential coreutils needed by install.sh, plus fake uname=Linux, git, tmux (NO bun, NO unzip)
    writeExecutable(stubBin + "/uname", "#!/bin/sh\necho Linux\n");
    writeExecutable(stubBin + "/git", "#!/bin/sh\necho 'git version 2.40.0'\n");
    writeExecutable(stubBin + "/tmux", "#!/bin/sh\necho 'tmux 3.4'\n");
    for (const tool of ["grep", "mkdir", "chmod", "ln", "rm", "tr", "sed", "dirname", "cat"]) {
      const found = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
      if (found) symlinkSync(found, join(stubBin, tool));
    }

    const resMissing = spawnSync("/bin/bash", [INSTALL_SH], {
      encoding: "utf8",
      env: {
        HOME: join(tmp, "home"),
        PATH: stubBin,
      },
    });
    expect(resMissing.status).toBe(1);
    const strippedStderr = resMissing.stderr.replace(/\x1b\[[0-9;]*m/g, "");
    expect(strippedStderr).toContain("Missing required prerequisite(s): bun unzip");
    expect(strippedStderr).toContain("sudo apt install -y unzip");
    expect(strippedStderr).toContain("sudo dnf install -y unzip");
    expect(strippedStderr).toContain("sudo pacman -S unzip");

    // When bun >= 1.4.4 IS installed on Linux without unzip, unzip is NOT required
    const fakeCheckout = join(tmp, "checkout-with-bun");
    mkdirSync(join(fakeCheckout, "bin"), { recursive: true });
    copyFileSync(INSTALL_SH, join(fakeCheckout, "install.sh"));
    writeFileSync(join(fakeCheckout, "package.json"), '{"name":"hq2"}\n', "utf8");
    writeExecutable(join(fakeCheckout, "bin", "hq2.mjs"), "#!/bin/sh\nexit 0\n");
    writeExecutable(
      stubBin + "/bun",
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; fi\nexit 0\n',
    );
    const resWithBun = spawnSync("/bin/bash", [join(fakeCheckout, "install.sh")], {
      encoding: "utf8",
      env: {
        HOME: join(tmp, "home-with-bun"),
        PATH: stubBin,
        HQ2_SKIP_BOOT: "1",
        HQ2_NO_MODIFY_PATH: "1",
      },
    });
    expect(resWithBun.status).toBe(0);
    expect(resWithBun.stderr).not.toContain("unzip");
  });

  it("F8 & F9: updates ~/.zprofile (macOS) and ~/.profile (Linux) idempotently, shows non-PATH hint, and surfaces warnings instead of swallowing errors", () => {
    const tmp = makeTempDir("hq2-f8-f9-");
    const fakeCheckout = join(tmp, "checkout");
    const stubBin = join(tmp, "stub-bin");
    mkdirSync(join(fakeCheckout, "bin"), { recursive: true });
    mkdirSync(stubBin, { recursive: true });

    copyFileSync(INSTALL_SH, join(fakeCheckout, "install.sh"));
    writeFileSync(join(fakeCheckout, "package.json"), '{"name":"hq2"}\n', "utf8");
    writeExecutable(
      join(fakeCheckout, "bin", "hq2.mjs"),
      `#!/usr/bin/env bash
if [ "$1" = "install-skill" ]; then
  if [ "\${FAKE_FAIL_SKILL:-0}" = "1" ]; then
    echo "simulated skill failure" >&2
    exit 2
  fi
  echo "Installed hq2 agent skill"
  exit 0
fi
if [ "$1" = "internal" ] && [ "$2" = "install-boot" ]; then
  if [ "\${FAKE_FAIL_BOOT:-0}" = "1" ]; then
    echo "simulated boot failure" >&2
    exit 3
  fi
  echo "Installed boot persistence"
  if [ "\${FAKE_WARN_BOOT:-0}" = "1" ]; then
    echo "Warning: systemd linger is not enabled for tester — run: sudo loginctl enable-linger tester" >&2
  fi
  exit 0
fi
exit 0
`,
    );

    writeExecutable(stubBin + "/uname", '#!/bin/sh\necho "${FAKE_OS:-Darwin}"\n');
    writeExecutable(stubBin + "/git", "#!/bin/sh\nexit 0\n");
    writeExecutable(stubBin + "/tmux", "#!/bin/sh\nexit 0\n");
    writeExecutable(
      stubBin + "/ps",
      '#!/bin/sh\necho "${FAKE_PS_CMD:-/bin/sleep 3600}"\n',
    );
    writeExecutable(
      stubBin + "/bun",
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; fi\nexit 0\n',
    );
    for (const tool of ["bash", "grep", "mkdir", "chmod", "ln", "rm", "tr", "sed", "dirname", "cat", "kill"]) {
      const found = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
      if (found && !existsSync(join(stubBin, tool))) symlinkSync(found, join(stubBin, tool));
    }

    // 1. macOS zsh: adds marker to ~/.zprofile, idempotent on rerun, prints Open a new terminal hint
    const macHome = join(tmp, "mac-home");
    mkdirSync(macHome, { recursive: true });
    const runMac = (extraEnv?: Record<string, string>) =>
      spawnSync("bash", [join(fakeCheckout, "install.sh")], {
        encoding: "utf8",
        env: {
          HOME: macHome,
          SHELL: "/bin/zsh",
          PATH: stubBin,
          FAKE_OS: "Darwin",
          ...extraEnv,
        },
      });

    const macRun1 = runMac();
    expect(macRun1.status).toBe(0);
    expect(macRun1.stdout).toContain("Open a new terminal");
    expect(macRun1.stdout).toContain(`export PATH="${join(macHome, ".local", "bin")}:$PATH"`);

    const zprofilePath = join(macHome, ".zprofile");
    expect(existsSync(zprofilePath)).toBe(true);
    const zprofile1 = readFileSync(zprofilePath, "utf8");
    expect(zprofile1).toContain("# Added by hq2 installer");
    expect(zprofile1).toContain('export PATH="$HOME/.local/bin:$PATH"');

    // Rerun is idempotent (no duplicate entry)
    const macRun2 = runMac();
    expect(macRun2.status).toBe(0);
    const zprofile2 = readFileSync(zprofilePath, "utf8");
    expect(zprofile2.match(/# Added by hq2 installer/g)?.length).toBe(1);

    // 2. Linux: adds marker to ~/.profile, respects HQ2_NO_MODIFY_PATH=1
    const linuxNoModHome = join(tmp, "linux-nomod-home");
    mkdirSync(linuxNoModHome, { recursive: true });
    const linuxNoMod = spawnSync("bash", [join(fakeCheckout, "install.sh")], {
      encoding: "utf8",
      env: {
        HOME: linuxNoModHome,
        SHELL: "/bin/bash",
        PATH: stubBin,
        FAKE_OS: "Linux",
        HQ2_NO_MODIFY_PATH: "1",
      },
    });
    expect(linuxNoMod.status).toBe(0);
    expect(existsSync(join(linuxNoModHome, ".profile"))).toBe(false);

    const linuxHome = join(tmp, "linux-home");
    mkdirSync(linuxHome, { recursive: true });
    const linuxRun = spawnSync("bash", [join(fakeCheckout, "install.sh")], {
      encoding: "utf8",
      env: {
        HOME: linuxHome,
        SHELL: "/bin/bash",
        PATH: stubBin,
        FAKE_OS: "Linux",
      },
    });
    expect(linuxRun.status).toBe(0);
    expect(readFileSync(join(linuxHome, ".profile"), "utf8")).toContain("# Added by hq2 installer");

    // 3. F9: non-silent warnings when install-skill or internal install-boot fail
    const failRun = runMac({ FAKE_FAIL_SKILL: "1", FAKE_FAIL_BOOT: "1" });
    expect(failRun.status).toBe(0);
    expect(failRun.stderr).toContain("[hq2] warning:");
    expect(failRun.stderr).toContain("install-skill failed (exit 2)");
    expect(failRun.stderr).toContain("internal install-boot failed (exit 3)");
    expect(failRun.stdout).toContain("2 warning(s)");

    // 3b. R7 (Fable #235 / Astra #236): exit-0 install-boot emitting a Warning: line (e.g. linger)
    // carries that warning into the final summary instead of ending with bare "Done!" (keeping exit 0).
    const warnBootRun = runMac({ FAKE_WARN_BOOT: "1" });
    expect(warnBootRun.status).toBe(0);
    expect(warnBootRun.stdout).toContain("Warning: systemd linger is not enabled for tester");
    expect(warnBootRun.stdout).toContain("Done (with 1 warning(s) above)");
    expect(warnBootRun.stdout).not.toContain("[hq2] Done!");

    // 4. F10 & Fable #30: HQ2_SKIP_BOOT=1 ignores stale recycled non-hq2d PIDs, warns for real hq2d
    const hq2Home = join(macHome, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(join(hq2Home, "hq2d.pid"), `${process.pid}\n`, "utf8");

    const stalePidRun = runMac({ HQ2_SKIP_BOOT: "1", FAKE_PS_CMD: "tail -f /var/log/hq2d.log" });
    expect(stalePidRun.status).toBe(0);
    expect(stalePidRun.stderr).not.toContain("HQ2_SKIP_BOOT=1");

    const staleServiceRun = runMac({
      HQ2_SKIP_BOOT: "1",
      FAKE_PS_CMD: "bun /opt/example-service/src/entry.ts",
    });
    expect(staleServiceRun.status).toBe(0);
    expect(staleServiceRun.stderr).not.toContain("HQ2_SKIP_BOOT=1");

    const liveHq2dRun = runMac({
      HQ2_SKIP_BOOT: "1",
      FAKE_PS_CMD: "bun /Users/dev/.hq2/app/dist/hq2d.mjs",
    });
    expect(liveHq2dRun.status).toBe(0);
    expect(liveHq2dRun.stderr).toContain("[hq2] warning:");
    expect(liveHq2dRun.stderr).toContain("HQ2_SKIP_BOOT=1");
    expect(liveHq2dRun.stderr).toContain(String(process.pid));
  });

  it("HQ2_REF: clones/updates by commit SHA, branch, and tag, and upgrades cleanly from detached HEAD", () => {
    const tmp = makeTempDir("hq2-ref-");
    const remoteRepo = join(tmp, "remote-repo");
    const standaloneScript = join(tmp, "install.sh");
    const stubBin = join(tmp, "stub-bin");
    const homeDir = join(tmp, "home");

    mkdirSync(join(remoteRepo, "bin"), { recursive: true });
    mkdirSync(stubBin, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    copyFileSync(INSTALL_SH, standaloneScript);

    const git = (args: string[], cwd = remoteRepo) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git(["init", "-b", "main"]);
    writeFileSync(join(remoteRepo, "package.json"), '{"name":"hq2"}\n', "utf8");
    writeFileSync(join(remoteRepo, "VERSION"), "v1\n", "utf8");
    writeExecutable(join(remoteRepo, "bin", "hq2.mjs"), "#!/usr/bin/env bash\nexit 0\n");
    git(["add", "."]);
    git(["commit", "-m", "v1"]);
    const sha1 = git(["rev-parse", "HEAD"]);
    git(["tag", "v0.1.0"]);

    writeFileSync(join(remoteRepo, "VERSION"), "v2\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "v2"]);
    const sha2 = git(["rev-parse", "HEAD"]);

    git(["checkout", "-b", "feat/test"]);
    writeFileSync(join(remoteRepo, "VERSION"), "v3-feat\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "v3-feat"]);
    const sha3 = git(["rev-parse", "HEAD"]);
    git(["checkout", "main"]);

    writeExecutable(
      stubBin + "/bun",
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; fi\nexit 0\n',
    );
    writeExecutable(stubBin + "/tmux", "#!/bin/sh\nexit 0\n");

    const installDir = join(homeDir, ".hq2", "app");
    const runInstall = (hq2Ref?: string) =>
      spawnSync("/bin/bash", [standaloneScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          HQ2_HOME: join(homeDir, ".hq2"),
          HQ2_BIN_DIR: join(homeDir, ".local", "bin"),
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          HQ2_REPO_URL: remoteRepo,
          HQ2_SKIP_BOOT: "1",
          HQ2_NO_MODIFY_PATH: "1",
          ...(hq2Ref !== undefined ? { HQ2_REF: hq2Ref } : { HQ2_REF: "" }),
        },
      });

    // 1. Fresh clone by commit SHA -> detached HEAD at sha1
    const r1 = runInstall(sha1);
    expect(r1.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha1);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v1");

    // 2. Upgrade WITHOUT HQ2_REF while on detached HEAD -> switches cleanly to main (sha2)
    const r2 = runInstall("");
    expect(r2.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha2);
    expect(git(["symbolic-ref", "--short", "HEAD"], installDir)).toBe("main");
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v2");

    // 3. Switch to feature branch via HQ2_REF=feat/test -> sha3
    const r3 = runInstall("feat/test");
    expect(r3.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha3);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v3-feat");

    // 4. Switch to tag via HQ2_REF=v0.1.0 -> sha1
    const r4 = runInstall("v0.1.0");
    expect(r4.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha1);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v1");

    // 5. Astra A94@1 #1: Nonexistent HQ2_REF fails non-zero WITHOUT touching checkout even when origin/main is ahead
    const r5 = runInstall("misspelled-nonexistent-ref");
    expect(r5.status).not.toBe(0);
    expect(r5.stderr).toContain("misspelled-nonexistent-ref");
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha1);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v1");

    // 5b. Astra A94@2 #2: Deleted remote branch (still cached locally from step 3!) MUST fail non-zero and preserve HEAD
    git(["branch", "-D", "feat/test"]);
    const rDeletedBranch = runInstall("feat/test");
    expect(rDeletedBranch.status).not.toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(sha1);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("v1");

    // 6. Fresh clone with nonexistent HQ2_REF also fails non-zero and leaves no broken checkout
    const freshHome = join(tmp, "fresh-bad-ref-home");
    mkdirSync(freshHome, { recursive: true });
    const r6 = spawnSync("/bin/bash", [standaloneScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: freshHome,
        HQ2_HOME: join(freshHome, ".hq2"),
        HQ2_BIN_DIR: join(freshHome, ".local", "bin"),
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        HQ2_REPO_URL: remoteRepo,
        HQ2_SKIP_BOOT: "1",
        HQ2_NO_MODIFY_PATH: "1",
        HQ2_REF: "definitely-does-not-exist",
      },
    });
    expect(r6.status).not.toBe(0);
    expect(r6.stderr).toContain("definitely-does-not-exist");
    expect(existsSync(join(freshHome, ".hq2", "app"))).toBe(false);
  });
});

describe("R2 & R4: Safe upgrade restarts and Linux /proc/<pid>/cmdline PID recovery", () => {
  it("R2 (Linux & macOS): skips restart on same build + unchanged unit/plist", async () => {
    const tmp = makeTempDir("hq2-r2-same-build-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");

    // Pre-write identical systemd unit so unitChanged === false
    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: "/usr/local/bin" }),
      "utf8",
    );

    const linuxCalls: string[] = [];
    const linuxRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "abc1234-1700000000",
      execFile: async (file, args) => {
        linuxCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") {
          return { stdout: "active\n", stderr: "" };
        }
        if (file === "loginctl" && args[0] === "show-user") {
          return { stdout: "yes\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 0,
      }),
    });

    expect(linuxRes.activated).toBe(true);
    expect(linuxRes.restarted).toBe(false);
    expect(linuxRes.skippedRestartReason).toBe("same_build");
    expect(linuxRes.message).toBe("hq2d is already running this build; no restart needed");
    expect(linuxCalls).not.toContain("systemctl --user restart hq2d.service");

    // macOS LaunchAgent same-build skip
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: "/opt/homebrew/bin" }),
      "utf8",
    );
    const darwinCalls: string[] = [];
    const darwinRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "abc1234-1700000000",
      execFile: async (file, args) => {
        darwinCalls.push(`${file} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 0,
      }),
    });
    expect(darwinRes.activated).toBe(true);
    expect(darwinRes.restarted).toBe(false);
    expect(darwinRes.skippedRestartReason).toBe("same_build");
    expect(darwinRes.message).toBe("hq2d is already running this build; no restart needed");
    expect(darwinCalls.some((c) => c.includes("bootout") || c.includes("bootstrap"))).toBe(false);
  });

  it("R2: restarts cleanly on changed build with 0 working agents, defers when agents are working, and honors --force-restart", async () => {
    const tmp = makeTempDir("hq2-r2-changed-build-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");

    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: "/usr/local/bin" }),
      "utf8",
    );

    // 1. Changed build with 0 working agents -> restarts cleanly
    const idleCalls: string[] = [];
    const idleRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "def5678-1700000500",
      execFile: async (file, args) => {
        idleCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") {
          return { stdout: "active\n", stderr: "" };
        }
        if (file === "loginctl" && args[0] === "show-user") {
          return { stdout: "yes\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 0,
      }),
    });
    expect(idleRes.activated).toBe(true);
    expect(idleRes.restarted).toBe(true);
    expect(idleCalls).toContain("systemctl --user restart hq2d.service");

    // 2. Changed build with 2 working agents -> skips restart and prints exact guidance
    const busyCalls: string[] = [];
    const busyRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "def5678-1700000500",
      execFile: async (file, args) => {
        busyCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") {
          return { stdout: "active\n", stderr: "" };
        }
        if (file === "loginctl" && args[0] === "show-user") {
          return { stdout: "yes\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 2,
      }),
    });
    expect(busyRes.activated).toBe(true);
    expect(busyRes.restarted).toBe(false);
    expect(busyRes.skippedRestartReason).toBe("working_agents");
    expect(busyRes.workingAgentsCount).toBe(2);
    expect(busyRes.message).toBe(
      "2 agents are working; run `hq2 restart` when idle (or rerun with --force-restart).",
    );
    expect(busyCalls).not.toContain("systemctl --user restart hq2d.service");

    // 3. Same on macOS with 1 working agent -> skips bootout/bootstrap and prints singular guidance
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: "/opt/homebrew/bin" }),
      "utf8",
    );
    const macBusyCalls: string[] = [];
    const macBusyRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "def5678-1700000500",
      execFile: async (file, args) => {
        macBusyCalls.push(`${file} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 1,
      }),
    });
    expect(macBusyRes.restarted).toBe(false);
    expect(macBusyRes.skippedRestartReason).toBe("working_agents");
    expect(macBusyRes.message).toBe(
      "1 agent is working; run `hq2 restart` when idle (or rerun with --force-restart).",
    );
    expect(macBusyCalls.some((c) => c.includes("bootout") || c.includes("bootstrap"))).toBe(false);

    // 4. forceRestart: true overrides working-agents guard and restarts immediately
    const forcedCalls: string[] = [];
    const forcedRes = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "def5678-1700000500",
      forceRestart: true,
      execFile: async (file, args) => {
        forcedCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") {
          return { stdout: "active\n", stderr: "" };
        }
        if (file === "loginctl" && args[0] === "show-user") {
          return { stdout: "yes\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "abc1234-1700000000",
        workingSessionsCount: 2,
      }),
    });
    expect(forcedRes.restarted).toBe(true);
    expect(forcedCalls).toContain("systemctl --user restart hq2d.service");
  });

  it("R4: detectVerifiedRunningDaemon reads Linux /proc/<pid>/cmdline first even when ps is missing (ENOENT)", async () => {
    const tmp = makeTempDir("hq2-r4-proc-");
    const hq2Home = join(tmp, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const pidPath = join(hq2Home, "hq2d.pid");

    const psMissing: BootExecFile = async () => {
      const err = new Error("spawn ps ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    // 1. Stale recycled sleep 600 PID -> /proc/<pid>/cmdline cleanly unlinks hq2d.pid without needing ps!
    writeFileSync(pidPath, "43210\n", "utf8");
    const staleRes = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "linux",
      inspectPid: () => ({ pid: 43210, alive: true, sandboxBlocked: false }),
      readProcCmdline: () => "sleep\x00600\x00",
      execFile: psMissing,
    });
    expect(staleRes).toEqual({ pid: null, alive: false });
    expect(existsSync(pidPath)).toBe(false);

    // 2. Live hq2d PID -> /proc/<pid>/cmdline recognizes daemon without needing ps!
    writeFileSync(pidPath, "43211\n", "utf8");
    const liveRes = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "linux",
      inspectPid: () => ({ pid: 43211, alive: true, sandboxBlocked: false }),
      readProcCmdline: () => "/home/ubuntu/.bun/bin/bun\0/home/ubuntu/.hq2/app/dist/hq2d.mjs\0",
      execFile: psMissing,
    });
    expect(liveRes).toEqual({ pid: 43211, alive: true });
    expect(existsSync(pidPath)).toBe(true);

    // 3. EACCES on /proc AND missing ps -> fail safe, preserve hq2d.pid
    const eaccesRes = await detectVerifiedRunningDaemon({
      hq2Home,
      platform: "linux",
      inspectPid: () => ({ pid: 43211, alive: true, sandboxBlocked: false }),
      readProcCmdline: () => {
        const err = new Error("EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
      execFile: psMissing,
    });
    expect(eaccesRes).toEqual({ pid: 43211, alive: true });
    expect(existsSync(pidPath)).toBe(true);
  });

  it("Astra #92 R2 #1 & #2: detects waiting_for_input, pendingInteraction, and working assistant in daemon.diag on both launchd and systemd", async () => {
    const tmp = makeTempDir("hq2-astra92-r2-busy-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");

    // Pre-write unit & plist so build change drives restart evaluation
    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: "/usr/local/bin" }),
      "utf8",
    );
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: "/opt/homebrew/bin" }),
      "utf8",
    );

    // 1. Native PermissionRequest session (status: "waiting_for_input") + pendingInteraction
    const permDiag = {
      daemonPid: 4242,
      daemonBuildId: "aaa1111-1700000000",
      sessionsSummary: [
        { id: "s1", name: "miles", status: "waiting_for_input", hasPendingInteraction: true },
        { id: "s2", name: "monk", status: "completed", hasPendingInteraction: false },
      ],
      assistant: { session: { id: "asst-1", status: "completed" } },
    };
    expect(countBusySessionsFromDiagnostics(permDiag)).toBe(1);

    const permInfo = await inspectRunningDaemonForUpgrade({
      hq2Home,
      callDiag: async () => permDiag,
    });
    expect(permInfo).toEqual({
      alive: true,
      pid: 4242,
      buildId: "aaa1111-1700000000",
      workingSessionsCount: 1,
    });

    // Also counts idle session that still carries a pendingInteraction object
    expect(
      countBusySessionsFromDiagnostics({
        sessionsSummary: [{ id: "s1", status: "completed", pendingInteraction: { id: "p1" } }],
      }),
    ).toBe(1);

    // 2. Working onboarding assistant in diag.assistant.session (absent from sessionsSummary)
    const assistantWorkingDiag = {
      daemonPid: 4242,
      daemonBuildId: "aaa1111-1700000000",
      sessionsSummary: [{ id: "s1", name: "miles", status: "completed" }],
      assistant: {
        session: { id: "asst-1", name: "hq2", status: "working" },
      },
    };
    expect(countBusySessionsFromDiagnostics(assistantWorkingDiag)).toBe(1);

    // Deduplicates if assistant session ever also appears in sessionsSummary
    expect(
      countBusySessionsFromDiagnostics({
        sessionsSummary: [{ id: "asst-1", status: "working" }],
        assistant: { session: { id: "asst-1", status: "working" } },
      }),
    ).toBe(1);

    const assistantInfo = await inspectRunningDaemonForUpgrade({
      hq2Home,
      callDiag: async () => assistantWorkingDiag,
    });
    expect(assistantInfo.workingSessionsCount).toBe(1);

    // Verify BOTH systemd and launchd skip upgrade restart for waiting_for_input & working assistant,
    // and restart cleanly when forceRestart: true!
    for (const scenario of [
      { label: "waiting_for_input", info: permInfo },
      { label: "working assistant", info: assistantInfo },
    ]) {
      // systemd skip
      const linuxSkipCalls: string[] = [];
      const linuxSkip = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform: "linux",
        username: "ubuntu",
        runtimeBinDir: "/usr/local/bin",
        buildId: "bbb2222-1700000500",
        execFile: async (file, args) => {
          linuxSkipCalls.push(`${file} ${args.join(" ")}`);
          if (file === "systemctl" && args[1] === "is-active") return { stdout: "active\n", stderr: "" };
          if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        inspectRunningDaemon: async () => scenario.info,
      });
      expect(linuxSkip.restarted, `systemd ${scenario.label}`).toBe(false);
      expect(linuxSkip.skippedRestartReason, `systemd ${scenario.label}`).toBe("working_agents");
      expect(linuxSkipCalls).not.toContain("systemctl --user restart hq2d.service");

      // systemd forceRestart
      const linuxForceCalls: string[] = [];
      const linuxForce = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform: "linux",
        username: "ubuntu",
        runtimeBinDir: "/usr/local/bin",
        buildId: "bbb2222-1700000500",
        forceRestart: true,
        execFile: async (file, args) => {
          linuxForceCalls.push(`${file} ${args.join(" ")}`);
          if (file === "systemctl" && args[1] === "is-active") return { stdout: "active\n", stderr: "" };
          if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        inspectRunningDaemon: async () => scenario.info,
      });
      expect(linuxForce.restarted, `systemd force ${scenario.label}`).toBe(true);
      expect(linuxForceCalls).toContain("systemctl --user restart hq2d.service");

      // launchd skip
      const macSkipCalls: string[] = [];
      const macSkip = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform: "darwin",
        uid: 501,
        runtimeBinDir: "/opt/homebrew/bin",
        buildId: "bbb2222-1700000500",
        execFile: async (file, args) => {
          macSkipCalls.push(`${file} ${args.join(" ")}`);
          return { stdout: "", stderr: "" };
        },
        inspectRunningDaemon: async () => scenario.info,
      });
      expect(macSkip.restarted, `launchd ${scenario.label}`).toBe(false);
      expect(macSkip.skippedRestartReason, `launchd ${scenario.label}`).toBe("working_agents");
      expect(macSkipCalls.some((c) => c.includes("bootout") || c.includes("bootstrap"))).toBe(false);

      // launchd forceRestart
      const macForceCalls: string[] = [];
      const macForce = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform: "darwin",
        uid: 501,
        runtimeBinDir: "/opt/homebrew/bin",
        buildId: "bbb2222-1700000500",
        forceRestart: true,
        execFile: async (file, args) => {
          macForceCalls.push(`${file} ${args.join(" ")}`);
          return { stdout: "", stderr: "" };
        },
        inspectRunningDaemon: async () => scenario.info,
      });
      expect(macForce.restarted, `launchd force ${scenario.label}`).toBe(true);
      expect(macForceCalls).toContain(`launchctl bootout gui/501 ${plistPath}`);
      expect(macForceCalls).toContain(`launchctl bootstrap gui/501 ${plistPath}`);
    }
  });

  it("Astra #92 R2 #3: fails safe (skips restart with unverified_daemon) when daemon.diag times out on a live managed daemon, and restarts with forceRestart", async () => {
    const tmp = makeTempDir("hq2-astra92-r2-timeout-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");

    // 1. Missing socket -> alive: false (safe to restart)
    const missingSockInfo = await inspectRunningDaemonForUpgrade({ hq2Home });
    expect(missingSockInfo).toEqual({
      alive: false,
      pid: null,
      buildId: null,
      workingSessionsCount: 0,
    });

    // 2. ECONNREFUSED -> alive: false (safe to restart)
    const refusedInfo = await inspectRunningDaemonForUpgrade({
      hq2Home,
      callDiag: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
    });
    expect(refusedInfo.alive).toBe(false);

    // 3. Timeout on live socket -> alive: true, inspectionFailed: true (must NOT restart!)
    const timedOutInfo = await inspectRunningDaemonForUpgrade({
      hq2Home,
      callDiag: async () => {
        throw new Error("RPC timeout waiting for daemon.diag");
      },
    });
    expect(timedOutInfo).toEqual({
      alive: true,
      pid: null,
      buildId: null,
      workingSessionsCount: 0,
      inspectionFailed: true,
    });

    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: "/usr/local/bin" }),
      "utf8",
    );
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: "/opt/homebrew/bin" }),
      "utf8",
    );

    // systemd skips restart on inspection timeout
    const linuxCalls: string[] = [];
    const linuxSkip = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "bbb2222-1700000500",
      execFile: async (file, args) => {
        linuxCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") return { stdout: "active\n", stderr: "" };
        if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => timedOutInfo,
    });
    expect(linuxSkip.activated).toBe(true);
    expect(linuxSkip.restarted).toBe(false);
    expect(linuxSkip.skippedRestartReason).toBe("unverified_daemon");
    expect(linuxSkip.message).toBe(UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE);
    expect(linuxCalls).not.toContain("systemctl --user restart hq2d.service");

    // systemd forceRestart overrides unverified_daemon
    const linuxForceCalls: string[] = [];
    const linuxForce = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "bbb2222-1700000500",
      forceRestart: true,
      execFile: async (file, args) => {
        linuxForceCalls.push(`${file} ${args.join(" ")}`);
        if (file === "systemctl" && args[1] === "is-active") return { stdout: "active\n", stderr: "" };
        if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => timedOutInfo,
    });
    expect(linuxForce.restarted).toBe(true);
    expect(linuxForceCalls).toContain("systemctl --user restart hq2d.service");

    // launchd skips restart on inspection timeout
    const macCalls: string[] = [];
    const macSkip = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "bbb2222-1700000500",
      execFile: async (file, args) => {
        macCalls.push(`${file} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => timedOutInfo,
    });
    expect(macSkip.activated).toBe(true);
    expect(macSkip.restarted).toBe(false);
    expect(macSkip.skippedRestartReason).toBe("unverified_daemon");
    expect(macSkip.message).toBe(UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE);
    expect(macCalls.some((c) => c.includes("bootout") || c.includes("bootstrap"))).toBe(false);

    // launchd forceRestart overrides unverified_daemon
    const macForceCalls: string[] = [];
    const macForce = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "bbb2222-1700000500",
      forceRestart: true,
      execFile: async (file, args) => {
        macForceCalls.push(`${file} ${args.join(" ")}`);
        return { stdout: "", stderr: "" };
      },
      inspectRunningDaemon: async () => timedOutInfo,
    });
    expect(macForce.restarted).toBe(true);
    expect(macForceCalls).toContain(`launchctl bootout gui/501 ${plistPath}`);
    expect(macForceCalls).toContain(`launchctl bootstrap gui/501 ${plistPath}`);
  });

  it("Astra #92 R4 #4: installBootPersistence on minimal Linux (no procps/ps) reads /proc/<pid>/cmdline, unlinks stale recycled PID, and enables/starts hq2d.service", async () => {
    const tmp = makeTempDir("hq2-astra92-r4-linux-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const pidPath = join(hq2Home, "hq2d.pid");

    // Spawn a real live unrelated sleeper process whose PID is sitting in stale hq2d.pid
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    writeFileSync(pidPath, `${sleeper.pid}\n`, "utf8");

    const calls: string[] = [];
    const res = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      readProcCmdline: (pid) => (pid === sleeper.pid ? "sleep\x00600\x00" : null),
      execFile: async (file, args) => {
        calls.push(`${file} ${args.join(" ")}`);
        if (file === "ps") {
          throw Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" });
        }
        if (file === "systemctl" && args[1] === "is-active") {
          throw new Error("inactive");
        }
        if (file === "loginctl" && args[0] === "show-user") {
          return { stdout: "yes\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    expect(res.method).toBe("systemd");
    expect(res.activated).toBe(true);
    expect(res.unmanagedDaemonWarning).toBeUndefined();
    expect(existsSync(pidPath)).toBe(false);
    expect(calls).toContain("systemctl --user enable --now hq2d.service");
    expect(calls.some((c) => c.startsWith("ps "))).toBe(false);
  });
});

describe("Fable #88/#93: Runtime bundle pinning & deferred-restart Activity item", () => {
  it("pins runtime bundles per buildId, prunes stale sibling dirs, and keeps serving pinned assets/workers after dist/ is overwritten or deleted", async () => {
    const tmp = makeTempDir("hq2-pin-bundles-");
    const hq2Home = join(tmp, ".hq2");
    const fakeDist = join(tmp, "dist");
    mkdirSync(hq2Home, { recursive: true });
    mkdirSync(fakeDist, { recursive: true });

    // Seed a stale sibling build directory under <hq2Home>/run/
    const staleDir = join(hq2Home, "run", "old-build-000");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, "plugin-runner.mjs"), "// stale\n", "utf8");

    // Seed v1 runtime bundles in fake dist/
    const v1PluginRunner = "// plugin-runner v1\nexport {};\n";
    const v1CodemodeWorker = "// codemode-worker v1\nexport {};\n";
    const v1WebJs = "console.log('page-web v1');\n";
    const v1WebCss = "/* page-web css v1 */\nbody { color: #ededf0; }\n";
    writeFileSync(join(fakeDist, "plugin-runner.mjs"), v1PluginRunner, "utf8");
    writeFileSync(join(fakeDist, "page-codemode-worker.mjs"), v1CodemodeWorker, "utf8");
    writeFileSync(join(fakeDist, "page-web.js"), v1WebJs, "utf8");
    writeFileSync(join(fakeDist, "page-web.css"), v1WebCss, "utf8");

    const pinned = pinRuntimeBundles({
      hq2Home,
      buildId: "abc1234-1700000100",
      distDir: fakeDist,
    });

    expect(pinned.dir).toBe(join(hq2Home, "run", "abc1234-1700000100"));
    expect(pinned.pluginRunnerPath).toBe(join(pinned.dir, "plugin-runner.mjs"));
    expect(pinned.codemodeWorkerPath).toBe(join(pinned.dir, "page-codemode-worker.mjs"));
    expect(pinned.webAssetsDir).toBe(pinned.dir);
    // Stale sibling build dir was pruned!
    expect(existsSync(staleDir)).toBe(false);

    // Wire PluginHost, resolveCodemodeWorkerPath, and PageAuthorityServer against pinned bundles
    const pluginHost = new PluginHost(
      new HarnessRegistry(),
      {
        listSessions: () => [],
        listTeams: () => [],
        wakeSession: async () => {},
        sendKeys: async () => {},
        spawnTeam: async () => {
          throw new Error("not used");
        },
        postBoard: async () => {},
      },
      { hq2Home, runnerPath: pinned.pluginRunnerPath },
    );
    expect(pluginHost.getRunnerPath()).toBe(pinned.pluginRunnerPath);
    expect(resolveCodemodeWorkerPath(pinned.codemodeWorkerPath)).toBe(pinned.codemodeWorkerPath);

    const pageStore = new PageAuthorityStore({ dataDir: join(hq2Home, "pages") });
    const pageSrv = new PageAuthorityServer({
      store: pageStore,
      host: "127.0.0.1",
      port: 0,
      webAssetsDir: pinned.webAssetsDir,
      codeModeOptions: { workerPath: pinned.codemodeWorkerPath },
    });
    await pageSrv.start();
    cleanups.push(() => pageSrv.close());

    // Now simulate an upgrade overwriting and deleting dist/ files while v1 daemon stays running!
    writeFileSync(join(fakeDist, "plugin-runner.mjs"), "// plugin-runner v2\n", "utf8");
    writeFileSync(join(fakeDist, "page-codemode-worker.mjs"), "// codemode-worker v2\n", "utf8");
    writeFileSync(join(fakeDist, "page-web.js"), "console.log('page-web v2');\n", "utf8");
    rmSync(join(fakeDist, "page-web.css"), { force: true });

    // Pinned copies retain exact v1 contents!
    expect(readFileSync(pluginHost.getRunnerPath(), "utf8")).toBe(v1PluginRunner);
    expect(readFileSync(resolveCodemodeWorkerPath(pinned.codemodeWorkerPath), "utf8")).toBe(
      v1CodemodeWorker,
    );

    const baseUrl = pageSrv.getBaseUrl()!;
    const jsRes = await fetch(`${baseUrl}/p/assets/page-web.js`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toBe(v1WebJs);

    const cssRes = await fetch(`${baseUrl}/p/assets/page-web.css`);
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toBe(v1WebCss);

    // Gracefully returns undefined paths when distDir has no built bundles
    const emptyDist = join(tmp, "empty-dist");
    mkdirSync(emptyDist, { recursive: true });
    const unbuilt = pinRuntimeBundles({
      hq2Home: join(tmp, "hq2-unbuilt"),
      buildId: "dev",
      distDir: emptyDist,
    });
    expect(unbuilt.pluginRunnerPath).toBeUndefined();
    expect(unbuilt.codemodeWorkerPath).toBeUndefined();
    expect(unbuilt.webAssetsDir).toBeUndefined();
  });

  it("writes/clears pending-upgrade.json in installBootPersistence, exposes snapshot.pendingUpgrade, emits one Activity item, and clears on upgraded daemon start", async () => {
    const tmp = makeTempDir("hq2-pending-upgrade-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");

    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    mkdirSync(join(homeDir, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: "/usr/local/bin" }),
      "utf8",
    );
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(join(homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: "/opt/homebrew/bin" }),
      "utf8",
    );

    const systemdExec: BootExecFile = async (file, args) => {
      if (file === "systemctl" && args[1] === "is-active") return { stdout: "active\n", stderr: "" };
      if (file === "loginctl" && args[0] === "show-user") return { stdout: "yes\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const launchdExec: BootExecFile = async () => ({ stdout: "", stderr: "" });

    // 1. Deferred restart (working_agents) on systemd writes pending-upgrade.json
    const deferred = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "bbb2222-1700000500",
      execFile: systemdExec,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "aaa1111-1700000000",
        workingSessionsCount: 2,
      }),
    });
    expect(deferred.restarted).toBe(false);
    expect(deferred.skippedRestartReason).toBe("working_agents");
    const writtenWorking = readPendingUpgradeNotice(hq2Home);
    expect(writtenWorking).toMatchObject({
      buildId: "bbb2222-1700000500",
      reason: "working_agents",
      workingAgentsCount: 2,
    });

    // 2. Running older daemon exposes snapshot.pendingUpgrade -> buildActivityItems emits ONE pending_upgrade item
    const fakeTmux = {
      listSessions: async () => [],
      hasSession: async () => false,
      createSession: async () => {},
      killSession: async () => {},
      sendText: async () => {},
      sendKey: async () => {},
      capturePane: async () => "",
      setWaitingBanner: async () => {},
      setSessionOption: async () => {},
      setSessionEnv: async () => {},
      getPaneCurrentPath: async () => null,
      switchClient: async () => {},
    } as unknown as TmuxController;

    const oldDaemon = new Hq2Daemon({
      hq2Home,
      homeDir,
      buildId: "aaa1111-1700000000",
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => oldDaemon.shutdown());
    await oldDaemon.start({ listenSocket: false });

    const oldSnap = oldDaemon.getSnapshot();
    expect(oldSnap.pendingUpgrade).toMatchObject({
      buildId: "bbb2222-1700000500",
      reason: "working_agents",
      workingAgentsCount: 2,
    });
    const activityBefore = buildActivityItems({
      snapshot: oldSnap,
      threads: [],
      transcriptsBySession: new Map(),
    });
    const upgradeItems = activityBefore.awaiting.filter((a) => a.kind === "pending_upgrade");
    expect(upgradeItems).toHaveLength(1);
    expect(upgradeItems[0]!.id).toBe("pending-upgrade");
    expect(upgradeItems[0]!.title).toBe(
      "hq2 was upgraded to bbb2222-1700000500; restart when agents are idle",
    );
    expect(upgradeItems[0]!.detail).toContain("hq2 restart");
    await oldDaemon.shutdown();

    // 3. Starting upgraded daemon with matching buildId clears pending-upgrade.json and removes Activity item
    const newDaemon = new Hq2Daemon({
      hq2Home,
      homeDir,
      buildId: "bbb2222-1700000500",
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => newDaemon.shutdown());
    await newDaemon.start({ listenSocket: false });

    expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
    const newSnap = newDaemon.getSnapshot();
    expect(newSnap.pendingUpgrade).toBeUndefined();
    const activityAfter = buildActivityItems({
      snapshot: newSnap,
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(activityAfter.awaiting.filter((a) => a.kind === "pending_upgrade")).toHaveLength(0);
    await newDaemon.shutdown();

    // 4. unverified_daemon on launchd writes pending-upgrade.json, and restart / same_build clears it
    const macDeferred = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "ccc3333-1700000900",
      execFile: launchdExec,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: null,
        buildId: null,
        workingSessionsCount: 0,
        inspectionFailed: true,
      }),
    });
    expect(macDeferred.skippedRestartReason).toBe("unverified_daemon");
    expect(readPendingUpgradeNotice(hq2Home)).toMatchObject({
      buildId: "ccc3333-1700000900",
      reason: "unverified_daemon",
    });

    // same_build clears pending-upgrade.json
    const macSame = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      runtimeBinDir: "/opt/homebrew/bin",
      buildId: "ccc3333-1700000900",
      execFile: launchdExec,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "ccc3333-1700000900",
        workingSessionsCount: 0,
      }),
    });
    expect(macSame.skippedRestartReason).toBe("same_build");
    expect(readPendingUpgradeNotice(hq2Home)).toBeNull();

    // Re-create via unverified_daemon then verify actual restart clears it
    await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "ddd4444-1700001200",
      execFile: systemdExec,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: null,
        buildId: null,
        workingSessionsCount: 0,
        inspectionFailed: true,
      }),
    });
    expect(readPendingUpgradeNotice(hq2Home)?.buildId).toBe("ddd4444-1700001200");

    const restarted = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "linux",
      username: "ubuntu",
      runtimeBinDir: "/usr/local/bin",
      buildId: "ddd4444-1700001200",
      execFile: systemdExec,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4242,
        buildId: "ccc3333-1700000900",
        workingSessionsCount: 0,
      }),
    });
    expect(restarted.restarted).toBe(true);
    expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
  });

  it("never prunes an incumbent daemon's pinned run/<buildA>/ dir or clears pending-upgrade.json when a second Hq2Daemon (buildB) is constructed and refused without --replace", async () => {
    const tmp = makeTempDir("hq2-incumbent-pin-guard-");
    const hq2Home = join(tmp, ".hq2");
    const fakeDist = join(tmp, "dist");
    mkdirSync(hq2Home, { recursive: true });
    mkdirSync(fakeDist, { recursive: true });

    writeFileSync(join(fakeDist, "plugin-runner.mjs"), "// runner A\n", "utf8");
    writeFileSync(join(fakeDist, "page-codemode-worker.mjs"), "// worker A\n", "utf8");
    writeFileSync(join(fakeDist, "page-web.js"), "// web A\n", "utf8");
    writeFileSync(join(fakeDist, "page-web.css"), "/* css A */\n", "utf8");

    const fakeTmux = {
      listSessions: async () => [],
      hasSession: async () => false,
      createSession: async () => {},
      killSession: async () => {},
      sendText: async () => {},
      sendKey: async () => {},
      capturePane: async () => "",
      setWaitingBanner: async () => {},
      setSessionOption: async () => {},
      setSessionEnv: async () => {},
      getPaneCurrentPath: async () => null,
      switchClient: async () => {},
    } as unknown as TmuxController;

    const buildA = "aaa1111-1700000100";
    const buildB = "bbb2222-1700000200";

    // 1. Start live incumbent daemon on build A (pins <hq2Home>/run/<buildA>/ and listens on hq2d.sock)
    const daemonA = new Hq2Daemon({
      hq2Home,
      homeDir: tmp,
      buildId: buildA,
      distDir: fakeDist,
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemonA.shutdown());
    await daemonA.start({ listenSocket: true });

    const pinnedDirA = join(hq2Home, "run", buildA);
    expect(existsSync(join(pinnedDirA, "plugin-runner.mjs"))).toBe(true);
    expect(daemonA.pluginHost.getRunnerPath()).toBe(join(pinnedDirA, "plugin-runner.mjs"));

    // Simulate deferred upgrade to build B writing pending-upgrade.json and updating dist/
    writeFileSync(
      join(hq2Home, "pending-upgrade.json"),
      JSON.stringify({
        buildId: buildB,
        installedAt: new Date().toISOString(),
        reason: "working_agents",
        workingAgentsCount: 1,
      }),
      "utf8",
    );
    writeFileSync(join(fakeDist, "plugin-runner.mjs"), "// runner B\n", "utf8");

    // 2. Construct a second Hq2Daemon on build B for the same hq2Home -> constructor MUST NOT prune buildA or clear pending-upgrade.json!
    const daemonB = new Hq2Daemon({
      hq2Home,
      homeDir: tmp,
      buildId: buildB,
      distDir: fakeDist,
      tmux: fakeTmux,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });

    expect(existsSync(join(pinnedDirA, "plugin-runner.mjs"))).toBe(true);
    expect(readFileSync(join(pinnedDirA, "plugin-runner.mjs"), "utf8")).toBe("// runner A\n");
    expect(readPendingUpgradeNotice(hq2Home)?.buildId).toBe(buildB);

    // 3. start() without --replace refuses takeover AND still leaves buildA's pinned dir and pending-upgrade.json intact!
    await expect(daemonB.start({ listenSocket: true })).rejects.toThrow(
      /hq2d is already running.*--replace/,
    );
    expect(existsSync(join(pinnedDirA, "plugin-runner.mjs"))).toBe(true);
    expect(readFileSync(join(pinnedDirA, "plugin-runner.mjs"), "utf8")).toBe("// runner A\n");
    expect(existsSync(join(hq2Home, "run", buildB))).toBe(false);
    expect(readPendingUpgradeNotice(hq2Home)?.buildId).toBe(buildB);
  });

  it("Astra #112: pins transitive quickjs-emscripten closure + .wasm assets so real built page-codemode-worker.mjs runs offline from an unrelated project cwd, and omits codemodeWorkerPath when deps are missing", async () => {
    const tmp = makeTempDir("hq2-astra112-qjs-pin-");

    // 1. Safety guard: fake distDir importing quickjs-emscripten with NO node_modules anywhere above it -> omits codemodeWorkerPath
    const brokenDist = join(tmp, "broken-dist");
    mkdirSync(brokenDist, { recursive: true });
    writeFileSync(
      join(brokenDist, "page-codemode-worker.mjs"),
      'import { getQuickJS } from "quickjs-emscripten";\nconsole.log(getQuickJS);\n',
      "utf8",
    );
    const brokenPinned = pinRuntimeBundles({
      hq2Home: join(tmp, "hq2-broken"),
      buildId: "broken-qjs-1",
      distDir: brokenDist,
    });
    expect(brokenPinned.codemodeWorkerPath).toBeUndefined();

    // 2. Real built dist/page-codemode-worker.mjs pinned into an isolated hq2Home
    const builtDistDir = join(REPO_ROOT, "dist");
    const builtWorkerPath = join(builtDistDir, "page-codemode-worker.mjs");
    if (!existsSync(builtWorkerPath)) {
      return;
    }

    const hq2Home = join(tmp, "hq2-real");
    const pinned = pinRuntimeBundles({
      hq2Home,
      buildId: "test-pinned-qjs",
      distDir: builtDistDir,
    });
    expect(pinned.codemodeWorkerPath).toBe(
      join(hq2Home, "run", "test-pinned-qjs", "page-codemode-worker.mjs"),
    );
    expect(
      existsSync(join(pinned.dir, "node_modules", "quickjs-emscripten", "package.json")),
    ).toBe(true);
    const wasmPkgDir = join(
      pinned.dir,
      "node_modules",
      "@jitl",
      "quickjs-wasmfile-release-sync",
    );
    expect(existsSync(join(wasmPkgDir, "package.json"))).toBe(true);
    const hasWasmFile = (dir: string): boolean => {
      for (const entry of execFileSync("find", [dir, "-name", "*.wasm"], { encoding: "utf8" })
        .split("\n")
        .filter(Boolean)) {
        if (entry.endsWith(".wasm")) return true;
      }
      return false;
    };
    expect(hasWasmFile(wasmPkgDir)).toBe(true);

    // 3. Execute real runPageCodeMode("return 6 * 7;") from an unrelated project cwd with bunfig auto-install disabled
    const unrelatedCwd = join(tmp, "unrelated-project");
    mkdirSync(join(unrelatedCwd, "node_modules", "some-unrelated-pkg"), { recursive: true });
    writeFileSync(
      join(unrelatedCwd, "node_modules", "some-unrelated-pkg", "package.json"),
      JSON.stringify({ name: "some-unrelated-pkg", version: "1.0.0" }),
      "utf8",
    );
    writeFileSync(join(unrelatedCwd, "bunfig.toml"), '[install]\nauto = "disable"\n', "utf8");

    const pageStore = new PageAuthorityStore({ dataDir: join(hq2Home, "pages") });
    const actor = { actorId: "human:tester", kind: "human" as const, handle: "Tester" };
    pageStore.setStandingTeamAdmission({
      teamId: "team-pin",
      workspaceId: "ws-pin",
      designatedHumanOwner: { actorId: actor.actorId, handle: actor.handle },
      humanMembers: [{ actorId: actor.actorId, handle: actor.handle, role: "editor" }],
      agents: [],
      grantedBy: actor.actorId,
      grantedAt: new Date().toISOString(),
    });
    const created = await pageStore.humanMutateBlocks(actor, {
      threadBinding: {
        workspaceId: "ws-pin",
        source: "board",
        threadId: "thr-pin-qjs",
        teamId: "team-pin",
      },
      title: "Pinned QuickJS Test",
      addBlocks: [{ block: { type: "paragraph", text: "hi" } }],
    });

    const prevCwd = process.cwd();
    process.chdir(unrelatedCwd);
    try {
      const runResult = await runPageCodeMode(
        pageStore,
        actor,
        {
          pageId: created.pageId,
          opId: "op-pinned-qjs-1",
          code: "return 6 * 7;",
        },
        { workerPath: pinned.codemodeWorkerPath },
      );
      expect(runResult.ok).toBe(true);
      expect(runResult.result).toBe(42);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("Astra A101@2: remembers deferred same-build service unit/plist changes across busy reinstalls, shows Activity notice, and restarts once when idle on both linux and darwin", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const homeDir = makeTempDir(`hq2-astra101v2-unit-${platform}-`);
      const hq2Home = join(homeDir, ".hq2");
      const buildId = "same-build-unit-cfg-1";
      const hq2Bin = join(homeDir, ".local", "bin", "hq2");
      const oldRuntimeDir = join(homeDir, "old-bun", "bin");
      const newRuntimeDir = join(homeDir, "new-bun", "bin");
      const unitPath =
        platform === "darwin"
          ? join(homeDir, "Library", "LaunchAgents", "dev.expect2.hq2d.plist")
          : join(homeDir, ".config", "systemd", "user", "hq2d.service");
      mkdirSync(dirname(unitPath), { recursive: true });
      const prevUnit =
        platform === "darwin"
          ? renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: oldRuntimeDir })
          : renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: oldRuntimeDir });
      writeFileSync(unitPath, prevUnit, "utf8");

      let busy = true;
      let restarts = 0;
      const daemon = new Hq2Daemon({
        hq2Home,
        buildId,
        enablePlugins: false,
        installGlobalHooks: false,
        enableBoardPolling: false,
      });

      const runInstall = () =>
        installBootPersistence({
          hq2Home,
          homeDir,
          platform,
          hq2Bin,
          runtimeBinDir: newRuntimeDir,
          buildId,
          username: "tester",
          uid: 501,
          inspectRunningDaemon: async () => ({
            alive: true,
            pid: 4567,
            buildId,
            workingSessionsCount: busy ? 1 : 0,
          }),
          execFile: async (cmd, args) => {
            if (args.includes("restart") || args.includes("bootout")) restarts += 1;
            return {
              stdout: args.includes("is-active") ? "active\n" : cmd === "loginctl" ? "yes\n" : "",
              stderr: "",
            };
          },
        });

      // 1. First install updates unit while busy -> defers restart and surfaces Activity notice
      const first = await runInstall();
      expect(first.restarted).toBe(false);
      expect(first.skippedRestartReason).toBe("working_agents");
      const notice = readPendingUpgradeNotice(hq2Home);
      expect(notice?.serviceConfigChanged).toBe(true);
      const activity = buildActivityItems({
        snapshot: daemon.getSnapshot(),
        threads: [],
        transcriptsBySession: new Map(),
      });
      const pendingItems = activity.awaiting.filter((item) => item.kind === "pending_upgrade");
      expect(pendingItems).toHaveLength(1);
      expect(pendingItems[0]?.title).toContain("service configuration changed");

      // 2. Second install while STILL busy -> unit file already matches, but pending notice survives
      const second = await runInstall();
      expect(second.restarted).toBe(false);
      expect(second.skippedRestartReason).toBe("working_agents");
      expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);
      expect(restarts).toBe(0);

      // 3. Third install once idle -> restarts ONCE and clears notice
      busy = false;
      const idle = await runInstall();
      expect(idle.restarted).toBe(true);
      expect(restarts).toBe(1);
      expect(readPendingUpgradeNotice(hq2Home)).toBeNull();

      // 4. Fourth install with unchanged unit and build -> skips restart cleanly
      const unchanged = await runInstall();
      expect(unchanged.restarted).toBe(false);
      expect(unchanged.skippedRestartReason).toBe("same_build");
      expect(restarts).toBe(1);
    }
  });

  it("Astra #120: retains pending serviceConfigChanged when idle activation fails once, and activates on retry across darwin and linux", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const homeDir = makeTempDir(`hq2-astra120-retry-${platform}-`);
      const hq2Home = join(homeDir, ".hq2");
      const buildId = "same-build-retry-1";
      const hq2Bin = join(homeDir, ".local", "bin", "hq2");
      const oldRuntimeDir = join(homeDir, "old-bun", "bin");
      const newRuntimeDir = join(homeDir, "new-bun", "bin");
      const unitPath =
        platform === "darwin"
          ? join(homeDir, "Library", "LaunchAgents", "dev.expect2.hq2d.plist")
          : join(homeDir, ".config", "systemd", "user", "hq2d.service");
      mkdirSync(dirname(unitPath), { recursive: true });
      writeFileSync(
        unitPath,
        platform === "darwin"
          ? renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: oldRuntimeDir })
          : renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: oldRuntimeDir }),
        "utf8",
      );

      let shouldFailActivation = true;
      let successfulActivations = 0;
      const runInstall = () =>
        installBootPersistence({
          hq2Home,
          homeDir,
          platform,
          hq2Bin,
          runtimeBinDir: newRuntimeDir,
          buildId,
          username: "tester",
          uid: 501,
          detectRunningDaemon: async () => ({ pid: 4567, alive: true }),
          inspectRunningDaemon: async () => ({
            alive: true,
            pid: 4567,
            buildId,
            workingSessionsCount: 0,
          }),
          execFile: async (cmd, args) => {
            if (platform === "darwin") {
              if (args[0] === "print") return { stdout: "state = running\n", stderr: "" };
              if (
                shouldFailActivation &&
                (args[0] === "bootout" || args[0] === "bootstrap" || args[0] === "load")
              ) {
                throw new Error(`simulated launchctl ${args[0]} failure`);
              }
              if (args[0] === "bootstrap") successfulActivations += 1;
              return { stdout: "", stderr: "" };
            }
            if (args.includes("is-active")) return { stdout: "active\n", stderr: "" };
            if (cmd === "loginctl") return { stdout: "yes\n", stderr: "" };
            if (shouldFailActivation && args.includes("restart")) {
              throw new Error("simulated systemctl restart failure");
            }
            if (args.includes("restart")) successfulActivations += 1;
            return { stdout: "", stderr: "" };
          },
        });

      // 1. First idle install updates plist/unit, then activation fails -> pending notice MUST be recorded
      const failed = await runInstall();
      expect(failed.activated).toBe(false);
      expect(failed.restarted).toBe(false);
      expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);
      expect(successfulActivations).toBe(0);

      // 2. Retry install once service manager recovers -> MUST NOT skip with same_build; activates & clears notice
      shouldFailActivation = false;
      const retried = await runInstall();
      expect(retried.activated).toBe(true);
      expect(retried.restarted).toBe(true);
      expect(retried.skippedRestartReason).toBeUndefined();
      expect(successfulActivations).toBe(1);
      expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
    }
  });

  it("Astra #120: handleDaemonRestart reloads updated plist via bootout+bootstrap on macOS and daemon-reload+restart on Linux, then clears pending-upgrade.json", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const homeDir = makeTempDir(`hq2-astra120-restart-${platform}-`);
      const hq2Home = join(homeDir, ".hq2");
      const buildId = "same-build-restart-1";
      const hq2Bin = join(homeDir, ".local", "bin", "hq2");
      const oldRuntimeDir = join(homeDir, "old-bun", "bin");
      const newRuntimeDir = join(homeDir, "new-bun", "bin");
      const unitPath =
        platform === "darwin"
          ? join(homeDir, "Library", "LaunchAgents", "dev.expect2.hq2d.plist")
          : join(homeDir, ".config", "systemd", "user", "hq2d.service");
      mkdirSync(dirname(unitPath), { recursive: true });
      writeFileSync(
        unitPath,
        platform === "darwin"
          ? renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: oldRuntimeDir })
          : renderSystemdUnit({ hq2Bin, homeDir, runtimeBinDir: oldRuntimeDir }),
        "utf8",
      );

      // 1. Busy install defers plist/unit change and writes pending-upgrade.json with serviceConfigChanged: true
      const deferred = await installBootPersistence({
        hq2Home,
        homeDir,
        platform,
        hq2Bin,
        runtimeBinDir: newRuntimeDir,
        buildId,
        username: "tester",
        uid: 501,
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: 4567,
          buildId,
          workingSessionsCount: 1,
        }),
        execFile: async (cmd, args) => ({
          stdout: args.includes("is-active") ? "active\n" : cmd === "loginctl" ? "yes\n" : "",
          stderr: "",
        }),
      });
      expect(deferred.skippedRestartReason).toBe("working_agents");
      expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);

      // 2. Operator runs handleDaemonRestart -> reloads updated service config and clears pending-upgrade.json
      const calls: Array<{ cmd: string; args: string[] }> = [];
      let currentPid = 4567;
      await handleDaemonRestart([], {
        hq2Home,
        homeDir,
        platform,
        getuid: () => 501,
        exists: (p) => p === unitPath,
        runCmd: (cmd, args) => {
          calls.push({ cmd, args });
          if (args.includes("bootstrap") || args.includes("restart")) {
            currentPid = 8901;
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        readPid: () => ({ pid: currentPid, alive: true, sandboxBlocked: false }),
        isPidHq2Daemon: () => true,
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: currentPid,
          buildId,
          workingSessionsCount: 0,
        }),
        probeSocket: async () => ({ healthy: true, pid: currentPid, sandboxBlocked: false }),
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });

      if (platform === "darwin") {
        expect(calls).toContainEqual({
          cmd: "launchctl",
          args: ["bootout", "gui/501", unitPath],
        });
        expect(calls).toContainEqual({
          cmd: "launchctl",
          args: ["bootstrap", "gui/501", unitPath],
        });
        expect(calls.some((c) => c.args.includes("kickstart"))).toBe(false);
      } else {
        const reloadIdx = calls.findIndex(
          (c) => c.cmd === "systemctl" && c.args.includes("daemon-reload"),
        );
        const restartIdx = calls.findIndex(
          (c) => c.cmd === "systemctl" && c.args.includes("restart"),
        );
        expect(reloadIdx).toBeGreaterThanOrEqual(0);
        expect(restartIdx).toBeGreaterThan(reloadIdx);
      }
      expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
    }
  });

  it("Astra #126 (failed-bootstrap): recovers an unregistered macOS LaunchAgent on retry handleDaemonRestart without falling back to unmanaged startup", async () => {
    const homeDir = makeTempDir("hq2-astra126-failed-bootstrap-");
    const hq2Home = join(homeDir, ".hq2");
    const buildId = "same-build-recover-1";
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");
    const oldRuntimeDir = join(homeDir, "old-bun", "bin");
    const newRuntimeDir = join(homeDir, "new-bun", "bin");
    const plistPath = join(homeDir, "Library", "LaunchAgents", "dev.expect2.hq2d.plist");
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: oldRuntimeDir }),
      "utf8",
    );

    // 1. Busy install defers plist change
    const deferred = await installBootPersistence({
      hq2Home,
      homeDir,
      platform: "darwin",
      hq2Bin,
      runtimeBinDir: newRuntimeDir,
      buildId,
      uid: 501,
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 4567,
        buildId,
        workingSessionsCount: 1,
      }),
      execFile: async () => ({ stdout: "", stderr: "" }),
    });
    expect(deferred.skippedRestartReason).toBe("working_agents");
    expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);

    // 2. First handleDaemonRestart boots out the agent, then fails bootstrap + load -> LaunchAgent left unregistered
    let registered = true;
    let loadedPlist: string | null = "old";
    let currentPid: number | null = 4567;
    let failBootstrap = true;
    let unmanagedCalls = 0;

    const runRestart = () =>
      handleDaemonRestart([], {
        hq2Home,
        homeDir,
        platform: "darwin",
        getuid: () => 501,
        exists: (p) => p === plistPath,
        runCmd: (_cmd, args) => {
          if (args[0] === "print") {
            return { status: registered ? 0 : 113, stdout: "", stderr: "" };
          }
          if (args[0] === "bootout") {
            registered = false;
            loadedPlist = null;
            currentPid = null;
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "bootstrap" || args[0] === "load") {
            if (failBootstrap) {
              return { status: 5, stdout: "", stderr: "bootstrap refused" };
            }
            registered = true;
            loadedPlist = readFileSync(plistPath, "utf8");
            currentPid = 9102;
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        readPid: () => ({ pid: currentPid, alive: currentPid !== null, sandboxBlocked: false }),
        isPidHq2Daemon: () => true,
        inspectRunningDaemon: async () => ({
          alive: currentPid !== null,
          pid: currentPid,
          buildId,
          workingSessionsCount: 0,
        }),
        probeSocket: async () => ({
          healthy: currentPid !== null,
          pid: currentPid,
          sandboxBlocked: false,
        }),
        waitForUnmanagedReady: async () => {
          unmanagedCalls += 1;
          return 9999;
        },
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });

    await expect(runRestart()).rejects.toThrow(/launchctl reload failed/);
    expect(registered).toBe(false);
    expect(unmanagedCalls).toBe(0);
    expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);

    // 3. Retry handleDaemonRestart bootstraps unregistered LaunchAgent with new plist & clears notice
    failBootstrap = false;
    await runRestart();
    expect(registered).toBe(true);
    expect(unmanagedCalls).toBe(0);
    expect(loadedPlist).toContain(newRuntimeDir);
    expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
  });

  it("Astra #126 (keepalive): keeps serviceConfigChanged pending when launchd KeepAlive respawns old service with a new PID", async () => {
    const homeDir = makeTempDir("hq2-astra126-keepalive-");
    const hq2Home = join(homeDir, ".hq2");
    const buildId = "same-build-keepalive-1";
    const hq2Bin = join(homeDir, ".local", "bin", "hq2");
    const oldRuntimeDir = join(homeDir, "old-bun", "bin");
    const newRuntimeDir = join(homeDir, "new-bun", "bin");
    const plistPath = join(homeDir, "Library", "LaunchAgents", "dev.expect2.hq2d.plist");
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin, hq2Home, homeDir, runtimeBinDir: oldRuntimeDir }),
      "utf8",
    );

    let busy = true;
    let currentPid = 4567;
    let loadedPlist = readFileSync(plistPath, "utf8");
    const runInstall = () =>
      installBootPersistence({
        hq2Home,
        homeDir,
        platform: "darwin",
        hq2Bin,
        runtimeBinDir: newRuntimeDir,
        buildId,
        uid: 501,
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: currentPid,
          buildId,
          workingSessionsCount: busy ? 1 : 0,
        }),
        execFile: async (_cmd, args) => {
          if (args[0] === "bootstrap") {
            loadedPlist = readFileSync(plistPath, "utf8");
            currentPid += 1;
          }
          return { stdout: "", stderr: "" };
        },
      });

    // 1. Busy install defers plist change
    const deferred = await runInstall();
    expect(deferred.skippedRestartReason).toBe("working_agents");
    expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);

    // 2. Simulate launchd KeepAlive respawn of the STILL-LOADED old service -> new PID + daemon start on same build
    currentPid = 4568;
    const respawnedDaemon = new Hq2Daemon({
      hq2Home,
      buildId,
      enablePlugins: false,
      installGlobalHooks: false,
      enableBoardPolling: false,
    });
    await respawnedDaemon.start({ listenSocket: false });
    await respawnedDaemon.shutdown();
    expect(readPendingUpgradeNotice(hq2Home)?.serviceConfigChanged).toBe(true);

    // 3. Retry install once idle -> MUST reload new plist instead of skipping with same_build
    busy = false;
    const reloaded = await runInstall();
    expect(reloaded.restarted).toBe(true);
    expect(reloaded.skippedRestartReason).toBeUndefined();
    expect(loadedPlist).toContain(newRuntimeDir);
    expect(readPendingUpgradeNotice(hq2Home)).toBeNull();
  });

  it("R11: honors explicit HQ2_REPO_URL override over an existing install without clobbering origin or origin tracking refs", () => {
    const tmp = makeTempDir("hq2-r11-override-");
    const originRepo = join(tmp, "origin-repo");
    const overrideRepo = join(tmp, "override-repo");
    const homeDir = join(tmp, "home");
    const stubBin = join(tmp, "stub-bin");
    mkdirSync(originRepo, { recursive: true });
    mkdirSync(overrideRepo, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stubBin, { recursive: true });

    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "hq2-test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "hq2-test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    const initRepo = (dir: string, versionTag: string) => {
      git(["init", "-b", "main"], dir);
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hq2-stub" }), "utf8");
      writeFileSync(join(dir, "bin", "hq2.mjs"), "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(join(dir, "bin", "hq2.mjs"), 0o755);
      writeFileSync(join(dir, "VERSION"), `${versionTag}\n`, "utf8");
      git(["add", "."], dir);
      git(["commit", "-m", `commit ${versionTag}`], dir);
      return git(["rev-parse", "HEAD"], dir);
    };

    const originMainSha = initRepo(originRepo, "origin-main-v1");
    const overrideMainSha = initRepo(overrideRepo, "override-main-v2");
    expect(overrideMainSha).not.toBe(originMainSha);

    // Add a second branch on overrideRepo to test explicit HQ2_REF on override as well
    git(["checkout", "-b", "override-feat"], overrideRepo);
    writeFileSync(join(overrideRepo, "VERSION"), "override-feat-v3\n", "utf8");
    git(["add", "VERSION"], overrideRepo);
    git(["commit", "-m", "override feat"], overrideRepo);
    const overrideFeatSha = git(["rev-parse", "HEAD"], overrideRepo);
    git(["checkout", "main"], overrideRepo);

    const standaloneScript = join(tmp, "install-standalone.sh");
    writeFileSync(standaloneScript, readFileSync(INSTALL_SH, "utf8"), "utf8");
    chmodSync(standaloneScript, 0o755);

    writeExecutable(
      join(stubBin, "bun"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.4.4"; exit 0; fi
exit 0
`,
    );
    writeExecutable(join(stubBin, "tmux"), "#!/bin/sh\nexit 0\n");

    const installDir = join(homeDir, ".hq2", "app");
    const runInstall = (envOverrides: Record<string, string | undefined>) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        HQ2_HOME: join(homeDir, ".hq2"),
        HQ2_BIN_DIR: join(homeDir, ".local", "bin"),
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        HQ2_SKIP_BOOT: "1",
        HQ2_NO_MODIFY_PATH: "1",
      };
      delete env.HQ2_REPO_URL;
      delete env.HQ2_REF;
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      return spawnSync("/bin/bash", [standaloneScript], { encoding: "utf8", env });
    };

    // 1. Initial clone from originRepo (branch main at originMainSha)
    const rInit = runInstall({ HQ2_REPO_URL: originRepo });
    expect(rInit.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(originMainSha);
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);

    // 2. Override HQ2_REPO_URL with HQ2_REF unset -> both repos have `main`, override commit MUST win!
    const rOverrideDefault = runInstall({ HQ2_REPO_URL: overrideRepo });
    expect(rOverrideDefault.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideMainSha);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("override-main-v2");
    // origin URL & tracking refs remain completely intact and temporary remote is cleaned up
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean)).toEqual(["origin"]);

    // 3. Override HQ2_REPO_URL with explicit HQ2_REF="override-feat" -> checks out overrideFeatSha
    const rOverrideFeat = runInstall({ HQ2_REPO_URL: overrideRepo, HQ2_REF: "override-feat" });
    expect(rOverrideFeat.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideFeatSha);
    expect(readFileSync(join(installDir, "VERSION"), "utf8").trim()).toBe("override-feat-v3");
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean)).toEqual(["origin"]);

    // 4. Override HQ2_REPO_URL with explicit HQ2_REF="main" -> override `main` commit wins over origin `main`
    const rOverrideMain = runInstall({ HQ2_REPO_URL: overrideRepo, HQ2_REF: "main" });
    expect(rOverrideMain.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideMainSha);
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean)).toEqual(["origin"]);

    // 5. Missing ref on overrideRepo -> fails non-zero, preserves existing HEAD, names overrideRepo (NOT originRepo), cleans up temp remote
    const rMissing = runInstall({ HQ2_REPO_URL: overrideRepo, HQ2_REF: "nonexistent-override-ref" });
    expect(rMissing.status).not.toBe(0);
    expect(rMissing.stderr).toContain("nonexistent-override-ref");
    expect(rMissing.stderr).toContain(overrideRepo);
    expect(rMissing.stderr).not.toContain(originRepo);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideMainSha);
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean)).toEqual(["origin"]);

    // 6. A102@1: Pre-existing user remote literally named `hq2-override` + its tracking ref MUST survive untouched
    //    across BOTH valid override installs AND missing-ref error exits!
    const userRepo = join(tmp, "user-override-repo");
    mkdirSync(userRepo, { recursive: true });
    const userMainSha = initRepo(userRepo, "user-custom-v9");
    git(["remote", "add", "hq2-override", userRepo], installDir);
    git(["fetch", "--no-tags", "hq2-override", "+refs/heads/main:refs/remotes/hq2-override/main"], installDir);
    expect(git(["remote", "get-url", "hq2-override"], installDir)).toBe(userRepo);
    expect(git(["rev-parse", "refs/remotes/hq2-override/main"], installDir)).toBe(userMainSha);

    const rWithUserRemoteOk = runInstall({ HQ2_REPO_URL: overrideRepo, HQ2_REF: "override-feat" });
    expect(rWithUserRemoteOk.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideFeatSha);
    expect(git(["remote", "get-url", "hq2-override"], installDir)).toBe(userRepo);
    expect(git(["rev-parse", "refs/remotes/hq2-override/main"], installDir)).toBe(userMainSha);
    expect(git(["remote", "get-url", "origin"], installDir)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], installDir)).toBe(originMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean).sort()).toEqual([
      "hq2-override",
      "origin",
    ]);

    const rWithUserRemoteErr = runInstall({ HQ2_REPO_URL: overrideRepo, HQ2_REF: "still-missing-ref" });
    expect(rWithUserRemoteErr.status).not.toBe(0);
    expect(git(["rev-parse", "HEAD"], installDir)).toBe(overrideFeatSha);
    expect(git(["remote", "get-url", "hq2-override"], installDir)).toBe(userRepo);
    expect(git(["rev-parse", "refs/remotes/hq2-override/main"], installDir)).toBe(userMainSha);
    expect(git(["remote"], installDir).split(/\s+/).filter(Boolean).sort()).toEqual([
      "hq2-override",
      "origin",
    ]);
  });
});

describe("Onboarding Batch F: M1, M8, M9 (macOS bare-machine installer prereqs) & M2, R7 (uninstall polish)", () => {
  function setupBareMacInstallerEnv(prefix: string) {
    const tmp = makeTempDir(prefix);
    const stubBin = join(tmp, "stub-bin");
    const home = join(tmp, "home");
    mkdirSync(stubBin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeExecutable(join(stubBin, "uname"), "#!/bin/sh\necho Darwin\n");
    for (const tool of ["grep", "mkdir", "chmod", "ln", "rm", "tr", "sed", "dirname", "cat"]) {
      const found = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
      if (found && !existsSync(join(stubBin, tool))) symlinkSync(found, join(stubBin, tool));
    }
    const standaloneScript = join(tmp, "install.sh");
    copyFileSync(INSTALL_SH, standaloneScript);
    return { tmp, stubBin, home, standaloneScript };
  }

  it("M9 + M8 + M1: detects executable git CLT shim (exit 69), missing brew, and missing tmux/bun on bare macOS before any clone", () => {
    const { stubBin, home, standaloneScript } = setupBareMacInstallerEnv("hq2-batch-f-bare-mac-");
    const gitCallsLog = join(home, "git-calls.log");
    writeExecutable(
      join(stubBin, "git"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${gitCallsLog}"
echo "xcode-select: note: No developer tools were found" >&2
exit 69
`,
    );

    const res = spawnSync("/bin/bash", [standaloneScript], {
      encoding: "utf8",
      env: { HOME: home, PATH: stubBin },
    });
    expect(res.status).toBe(1);
    const stderr = res.stderr.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stderr).toContain("Missing required prerequisite(s): git tmux bun");
    // M9: CLT message printed and NO git clone/fetch ever attempted
    expect(stderr).toContain(
      "macOS needs Apple's Command Line Tools: run xcode-select --install, then re-run this installer",
    );
    const gitCalls = readFileSync(gitCallsLog, "utf8").trim().split("\n");
    expect(gitCalls).toEqual(["--version"]);
    expect(existsSync(join(home, ".hq2", "app"))).toBe(false);

    // M8: brew is absent -> print Homebrew install one-liner BEFORE brew install tmux, never bare brew install git/bun
    const brewInstallCmd =
      '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';
    expect(stderr).toContain(brewInstallCmd);
    expect(stderr.indexOf(brewInstallCmd)).toBeLessThan(stderr.indexOf("brew install tmux"));
    expect(stderr).not.toContain("brew install git");
    expect(stderr).not.toContain("brew install oven-sh/bun/bun");

    // M1: bun missing without brew -> curl installer + ~/.zprofile export line + source ~/.zprofile
    expect(stderr).toContain("curl -fsSL https://bun.sh/install | bash");
    expect(stderr).toContain("~/.zprofile");
    expect(stderr).toContain('export PATH="$HOME/.bun/bin:$PATH"');
    expect(stderr).toContain("source ~/.zprofile");
  });

  it("M9: fails at prerequisite check when git stub exits 69 even when tmux and bun are present", () => {
    const { stubBin, home, standaloneScript } = setupBareMacInstallerEnv("hq2-batch-f-git69-only-");
    const gitCallsLog = join(home, "git-calls.log");
    writeExecutable(
      join(stubBin, "git"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${gitCallsLog}"
exit 69
`,
    );
    writeExecutable(join(stubBin, "tmux"), "#!/bin/sh\necho 'tmux 3.4'\n");
    writeExecutable(
      join(stubBin, "bun"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; fi\nexit 0\n',
    );

    const res = spawnSync("/bin/bash", [standaloneScript], {
      encoding: "utf8",
      env: { HOME: home, PATH: stubBin },
    });
    expect(res.status).toBe(1);
    const stderr = res.stderr.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stderr).toContain("Missing required prerequisite(s): git");
    expect(stderr).toContain(
      "macOS needs Apple's Command Line Tools: run xcode-select --install, then re-run this installer",
    );
    expect(readFileSync(gitCallsLog, "utf8").trim().split("\n")).toEqual(["--version"]);
    expect(existsSync(join(home, ".hq2", "app"))).toBe(false);
  });

  it("M1: on macOS with brew installed and bun missing, recommends brew install oven-sh/bun/bun first plus curl fallback with ~/.zprofile PATH", () => {
    const { stubBin, home, standaloneScript } = setupBareMacInstallerEnv("hq2-batch-f-mac-brew-");
    writeExecutable(join(stubBin, "git"), "#!/bin/sh\necho 'git version 2.45.0'\n");
    writeExecutable(join(stubBin, "tmux"), "#!/bin/sh\necho 'tmux 3.4'\n");
    writeExecutable(join(stubBin, "brew"), "#!/bin/sh\necho 'Homebrew 4.3.0'\n");

    const res = spawnSync("/bin/bash", [standaloneScript], {
      encoding: "utf8",
      env: { HOME: home, PATH: stubBin },
    });
    expect(res.status).toBe(1);
    const stderr = res.stderr.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stderr).toContain("Missing required prerequisite(s): bun");
    const brewBunIdx = stderr.indexOf("brew install oven-sh/bun/bun");
    const curlBunIdx = stderr.indexOf("curl -fsSL https://bun.sh/install | bash");
    expect(brewBunIdx).toBeGreaterThan(-1);
    expect(curlBunIdx).toBeGreaterThan(brewBunIdx);
    expect(stderr).toContain("~/.zprofile");
    expect(stderr).toContain('export PATH="$HOME/.bun/bin:$PATH"');
    expect(stderr).toContain("source ~/.zprofile");
  });

  it("M2: kept-data uninstall hint guards protected targets, quotes special paths, and prefers the guarded purge entry point", () => {
    const tmp = makeTempDir("hq2-batch-f-m2-");
    const homeDir = join(tmp, "home");
    mkdirSync(homeDir, { recursive: true });
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });

    // Protected target (home directory itself) must NEVER suggest `rm -rf` or `--purge` (A103@1)
    const hintProtected = formatUninstallKeptDataHint(homeDir, { homeDir });
    expect(hintProtected).toBe(`Kept hq2 data & state at ${homeDir}.`);
    expect(hintProtected).not.toContain("rm -rf");
    expect(hintProtected).not.toContain("--purge");

    // Symlink alias to the same home inode must also be refused by purge guard and hint (A103@2)
    const loginHomeAlias = join(tmp, "login-home");
    symlinkSync(homeDir, loginHomeAlias);
    expect(() => assertSafePurgeTarget(homeDir, loginHomeAlias, homeDir)).toThrow(/home directory/i);
    const hintAlias = formatUninstallKeptDataHint(homeDir, {
      homeDir: loginHomeAlias,
      envHq2Home: homeDir,
    });
    expect(hintAlias).toBe(`Kept hq2 data & state at ${homeDir}.`);
    expect(hintAlias).not.toContain("rm -rf");
    expect(hintAlias).not.toContain("--purge");

    // Unrecognized custom directory (e.g. Documents with personal notes) prints only kept-data notice (A103@2)
    const docsDir = join(homeDir, "Documents");
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "notes.txt"), "Personal notes", "utf8");
    const hintDocs = formatUninstallKeptDataHint(docsDir, { homeDir, envHq2Home: docsDir });
    expect(hintDocs).toBe(`Kept hq2 data & state at ${docsDir}.`);
    expect(hintDocs).not.toContain("rm -rf");
    expect(hintDocs).not.toContain("--purge");

    // Without ~/.hq2/app/bin/hq2.mjs (e.g. local checkout install)
    const hintLocal = formatUninstallKeptDataHint(hq2Home, { homeDir });
    expect(hintLocal).toContain(`rm -rf ${hq2Home}`);
    expect(hintLocal).not.toContain("`hq2 uninstall --purge`");

    // With ~/.hq2/app/bin/hq2.mjs present (standard installer layout): prefers guarded purge command
    const appEntry = join(hq2Home, "app", "bin", "hq2.mjs");
    mkdirSync(dirname(appEntry), { recursive: true });
    writeFileSync(appEntry, "#!/usr/bin/env bun\n", "utf8");

    const hintApp = formatUninstallKeptDataHint(hq2Home, { homeDir });
    expect(hintApp).toContain(`${appEntry} uninstall --purge`);
    expect(hintApp).not.toContain("rm -rf");
    expect(hintApp).not.toContain("`hq2 uninstall --purge`");

    // Custom directory with spaces and apostrophe is single-quoted safely as one literal argument
    const trickyHome = join(tmp, "Meir's Custom Dir", ".hq2");
    const trickyApp = join(trickyHome, "app", "bin", "hq2.mjs");
    mkdirSync(dirname(trickyApp), { recursive: true });
    writeFileSync(trickyApp, "#!/usr/bin/env bun\n", "utf8");
    const hintTricky = formatUninstallKeptDataHint(trickyHome, { homeDir, envHq2Home: trickyHome });
    expect(hintTricky).toContain("Meir'\\''s Custom Dir");
    expect(hintTricky).toContain("uninstall --purge");
    expect(hintTricky).not.toContain("rm -rf");
  });

  it("R7: hq2 uninstall strips exact installer PATH blocks from shell profiles and removes empty skill dirs only", async () => {
    const tmp = makeTempDir("hq2-batch-f-r7-");
    const homeDir = join(tmp, "home");
    const hq2Home = join(homeDir, ".hq2");
    const binDir = join(homeDir, ".local", "bin");
    const appBin = join(hq2Home, "app", "bin", "hq2.mjs");
    mkdirSync(dirname(appBin), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    // Pre-existing empty ~/.grok/skills without hq2 installed -> must NOT be removed
    mkdirSync(join(homeDir, ".grok", "skills"), { recursive: true });
    writeFileSync(appBin, "#!/usr/bin/env bun\n", "utf8");
    symlinkSync(appBin, join(binDir, "hq2"));

    // Install skills for claude & codex (NOT grok — simulate grok having no hq2 entry)
    ensureHq2AgentSkills({ homeDir, hq2Home });
    // Remove grok link so grok/skills is pre-existing empty with no hq2 entry
    rmSync(join(homeDir, ".grok", "skills", "hq2"), { recursive: true, force: true });

    // Add a user skill inside ~/.claude/skills so ~/.claude/skills is NON-EMPTY and MUST be kept
    const userSkill = join(homeDir, ".claude", "skills", "my-custom-skill");
    mkdirSync(userSkill, { recursive: true });
    writeFileSync(join(userSkill, "SKILL.md"), "# custom\n", "utf8");

    // Seed shell profiles:
    // 1. ~/.zprofile has user lines before & after the exact installer block
    const zprofilePath = join(homeDir, ".zprofile");
    writeFileSync(
      zprofilePath,
      [
        'export EDITOR="vim"',
        "",
        "# Added by hq2 installer",
        'export PATH="$HOME/.local/bin:$PATH"',
        'export FOO="bar"',
        "",
      ].join("\n"),
      "utf8",
    );

    // 2. ~/.profile has ONLY the installer block (as written by install.sh on fresh machine)
    const profilePath = join(homeDir, ".profile");
    writeFileSync(
      profilePath,
      '\n# Added by hq2 installer\nexport PATH="$HOME/.local/bin:$PATH"\n',
      "utf8",
    );

    // 3. ~/.bash_profile has an un-marked user PATH export -> MUST remain untouched
    const bashProfilePath = join(homeDir, ".bash_profile");
    const bashProfileOriginal = 'export PATH="$HOME/.local/bin:$PATH"\nexport USER_KEEP=1\n';
    writeFileSync(bashProfilePath, bashProfileOriginal, "utf8");

    // Verify stripHq2InstallerPathBlock ignores mismatched export line even under marker
    const customUnderMarker = '# Added by hq2 installer\nexport PATH="/custom/user/only:$PATH"\n';
    expect(stripHq2InstallerPathBlock(customUnderMarker)).toEqual({
      content: customUnderMarker,
      changed: false,
    });

    const res = await performUninstall({
      purge: false,
      homeDir,
      hq2Home,
      binDir,
      platform: "darwin",
      stopDaemon: async () => false,
      execFile: async () => ({ stdout: "", stderr: "" }),
    });

    // Shell profile cleanup
    expect(res.cleanedProfilePaths).toEqual([zprofilePath, profilePath]);
    expect(readFileSync(zprofilePath, "utf8")).toBe('export EDITOR="vim"\nexport FOO="bar"\n');
    expect(readFileSync(profilePath, "utf8")).toBe("");
    expect(readFileSync(bashProfilePath, "utf8")).toBe(bashProfileOriginal);

    // Empty skill dirs cleanup:
    // - ~/.agents/skills & ~/.agents became empty after removing hq2 -> removed
    expect(existsSync(join(homeDir, ".agents", "skills"))).toBe(false);
    expect(existsSync(join(homeDir, ".agents"))).toBe(false);
    // - ~/.codex/skills became empty after removing hq2 -> removed, while ~/.codex itself stays
    expect(existsSync(join(homeDir, ".codex", "skills"))).toBe(false);
    expect(existsSync(join(homeDir, ".codex"))).toBe(true);
    // - ~/.claude/skills has my-custom-skill -> kept untouched
    expect(existsSync(join(homeDir, ".claude", "skills"))).toBe(true);
    expect(existsSync(join(userSkill, "SKILL.md"))).toBe(true);
    // - ~/.grok/skills had no hq2 entry -> NOT removed
    expect(existsSync(join(homeDir, ".grok", "skills"))).toBe(true);

    // Running removeHq2InstallerPathBlocks a second time is a no-op
    expect(removeHq2InstallerPathBlocks({ homeDir, binDir }).cleanedPaths).toEqual([]);

    // Symlinked dotfile profile (A103@1): cleans installer block in place while preserving symlink & user lines
    const linkHome = makeTempDir("hq2-batch-f-r7-symlink-");
    const backing = join(linkHome, "zprofile.dotfile");
    const linkedProfile = join(linkHome, ".zprofile");
    writeFileSync(
      backing,
      'export EDITOR=vi\n\n# Added by hq2 installer\nexport PATH="$HOME/.local/bin:$PATH"\n',
      "utf8",
    );
    symlinkSync(backing, linkedProfile);
    const linkRes = removeHq2InstallerPathBlocks({ homeDir: linkHome });
    expect(linkRes.cleanedPaths).toEqual([linkedProfile]);
    expect(readFileSync(linkedProfile, "utf8")).toBe("export EDITOR=vi\n");
    expect(readFileSync(backing, "utf8")).toBe("export EDITOR=vi\n");
  });

  it("R19 (Fable #177): HQ2_REF=<branch> checks out a local branch (never detached HEAD) on fresh clone, update, and R11 override, while tags & SHAs detach cleanly", () => {
    const tmp = makeTempDir("hq2-r19-branch-checkout-");
    const originRepo = join(tmp, "origin-repo");
    const overrideRepo = join(tmp, "override-repo");
    const standaloneScript = join(tmp, "install.sh");
    const stubBin = join(tmp, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    copyFileSync(INSTALL_SH, standaloneScript);
    writeExecutable(
      join(stubBin, "bun"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; fi\nexit 0\n',
    );
    writeExecutable(join(stubBin, "tmux"), "#!/bin/sh\nexit 0\n");

    const git = (args: string[], cwd: string) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    const currentBranchOrNull = (cwd: string): string | null => {
      const res = spawnSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
        cwd,
        encoding: "utf8",
      });
      return res.status === 0 ? res.stdout.trim() : null;
    };

    const seedRepo = (dir: string, tag: string) => {
      mkdirSync(join(dir, "bin"), { recursive: true });
      git(["init", "-b", "main"], dir);
      writeFileSync(join(dir, "package.json"), '{"name":"hq2"}\n', "utf8");
      writeFileSync(join(dir, "VERSION"), `${tag}-main\n`, "utf8");
      writeExecutable(join(dir, "bin", "hq2.mjs"), "#!/usr/bin/env bash\nexit 0\n");
      git(["add", "."], dir);
      git(["commit", "-m", `${tag}-main`], dir);
      const mainSha = git(["rev-parse", "HEAD"], dir);
      git(["tag", "v0.2.0"], dir);

      git(["checkout", "-b", "feat/foo"], dir);
      writeFileSync(join(dir, "VERSION"), `${tag}-feat\n`, "utf8");
      git(["add", "."], dir);
      git(["commit", "-m", `${tag}-feat`], dir);
      const featSha = git(["rev-parse", "HEAD"], dir);
      git(["checkout", "main"], dir);
      return { mainSha, featSha };
    };

    const origin = seedRepo(originRepo, "origin");
    const override = seedRepo(overrideRepo, "override");

    const runInstall = (homeDir: string, extraEnv: Record<string, string>) =>
      spawnSync("/bin/bash", [standaloneScript], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          HQ2_HOME: join(homeDir, ".hq2"),
          HQ2_BIN_DIR: join(homeDir, ".local", "bin"),
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          HQ2_SKIP_BOOT: "1",
          HQ2_NO_MODIFY_PATH: "1",
          ...extraEnv,
        },
      });

    // 1. Fresh clone with HQ2_REF=feat/foo -> local branch feat/foo (NOT detached HEAD)
    const home1 = join(tmp, "home-fresh-feat");
    mkdirSync(home1, { recursive: true });
    const app1 = join(home1, ".hq2", "app");
    const rFreshFeat = runInstall(home1, { HQ2_REPO_URL: originRepo, HQ2_REF: "feat/foo" });
    expect(rFreshFeat.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(origin.featSha);
    expect(currentBranchOrNull(app1)).toBe("feat/foo");

    // 2. Update existing checkout to HQ2_REF=main -> local branch main (NOT detached HEAD)
    const rUpdateMain = runInstall(home1, { HQ2_REPO_URL: originRepo, HQ2_REF: "main" });
    expect(rUpdateMain.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(origin.mainSha);
    expect(currentBranchOrNull(app1)).toBe("main");

    // 3. Override remote HQ2_REPO_URL + HQ2_REF=feat/foo -> local branch feat/foo AND preserves origin (R11)!
    const rOverrideFeat = runInstall(home1, { HQ2_REPO_URL: overrideRepo, HQ2_REF: "feat/foo" });
    expect(rOverrideFeat.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(override.featSha);
    expect(currentBranchOrNull(app1)).toBe("feat/foo");
    expect(git(["remote", "get-url", "origin"], app1)).toBe(originRepo);
    expect(git(["rev-parse", "refs/remotes/origin/main"], app1)).toBe(origin.mainSha);
    expect(git(["remote"], app1).split(/\s+/).filter(Boolean)).toEqual(["origin"]);

    // 4. Tag HQ2_REF=v0.2.0 detaches cleanly
    const rTag = runInstall(home1, { HQ2_REPO_URL: originRepo, HQ2_REF: "v0.2.0" });
    expect(rTag.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(origin.mainSha);
    expect(currentBranchOrNull(app1)).toBeNull();

    // 5. Commit SHA detaches cleanly
    const rSha = runInstall(home1, { HQ2_REPO_URL: originRepo, HQ2_REF: origin.featSha });
    expect(rSha.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(origin.featSha);
    expect(currentBranchOrNull(app1)).toBeNull();

    // 6. Switching back from detached HEAD via HQ2_REF=main attaches local branch main again
    const rReattach = runInstall(home1, { HQ2_REPO_URL: originRepo, HQ2_REF: "main" });
    expect(rReattach.status).toBe(0);
    expect(git(["rev-parse", "HEAD"], app1)).toBe(origin.mainSha);
    expect(currentBranchOrNull(app1)).toBe("main");
  });

  it("Batch J R7 & R9: uninstall removes installer PATH blocks from ~/.profile, and installBootPersistence verifies real hq2d.pid == socket == supervisor PID (warning when missing or stale)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hq2-batch-j-r7r9-"));
    try {
      // R7: installer PATH block in ~/.profile (expanded home/.local/bin) is stripped while preserving unrelated lines
      const profilePath = join(tmp, ".profile");
      writeFileSync(
        profilePath,
        [
          'export PATH="$HOME/my-tools:$PATH"',
          "",
          "# Added by hq2 installer",
          `export PATH="${join(tmp, ".local", "bin")}:$PATH"`,
          "export EDITOR=vim",
          "",
        ].join("\n"),
        "utf8",
      );
      const cleaned = removeHq2InstallerPathBlocks({ homeDir: tmp });
      expect(cleaned.cleanedPaths).toContain(profilePath);
      const afterProfile = readFileSync(profilePath, "utf8");
      expect(afterProfile).not.toContain("# Added by hq2 installer");
      expect(afterProfile).not.toContain(join(tmp, ".local", "bin"));
      expect(afterProfile).toContain('export PATH="$HOME/my-tools:$PATH"');
      expect(afterProfile).toContain("export EDITOR=vim");

      // R9: real production socket probe + hq2d.pid convergence (delayed, missing, stale, invalid, denied)
      const runMode = async (mode: "delayed" | "missing" | "stale" | "invalid" | "denied") => {
        const userHome = join(tmp, mode);
        const hq2Home = join(userHome, ".hq2");
        mkdirSync(hq2Home, { recursive: true });
        const pidFile = join(hq2Home, "hq2d.pid");
        const managerPid = 31741;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const server = createServer((sock) => {
          const meta = {
            version: "test",
            protocolVersion: 1,
            pid: managerPid,
            platform: "linux",
            capabilities: [],
          };
          sock.write(`${HQ2_DAEMON_HANDSHAKE_PREFIX}${JSON.stringify(meta)}\n`);
        });
        try {
          const res = await installBootPersistence({
            hq2Bin: join(tmp, "hq2"),
            hq2Home,
            homeDir: userHome,
            platform: "linux",
            username: "ubuntu",
            runtimeBinDir: "/usr/local/bin",
            markerBackfillTimeoutMs: 450,
            ...(mode === "denied"
              ? { probeSocket: async () => ({ healthy: true, pid: null, sandboxBlocked: true }) }
              : {}),
            execFile: async (file, args) => {
              if (file === "systemctl" && args.includes("is-active")) {
                throw new Error("inactive");
              }
              if (file === "systemctl" && args.includes("--now")) {
                await new Promise<void>((done, fail) =>
                  server.once("error", fail).listen(join(hq2Home, "hq2d.sock"), done),
                );
                if (mode === "delayed") {
                  timer = setTimeout(() => writeFileSync(pidFile, `${managerPid}\n`, "utf8"), 90);
                }
                if (mode === "stale") {
                  writeFileSync(pidFile, "31740\n", "utf8");
                }
                if (mode === "invalid") {
                  writeFileSync(pidFile, "31741\n31740\n", "utf8");
                }
                if (mode === "denied") {
                  writeFileSync(pidFile, `${managerPid}\n`, "utf8");
                }
              }
              return {
                stdout: args.includes("show") ? `ActiveState=active\nMainPID=${managerPid}\n` : "",
                stderr: "",
              };
            },
          });
          return { res, marker: readBootOwnershipMarker(hq2Home) };
        } finally {
          clearTimeout(timer);
          if (server.listening) {
            await new Promise<void>((done) => server.close(() => done()));
          }
        }
      };

      const delayed = await runMode("delayed");
      expect(delayed.res.activated).toBe(true);
      expect(delayed.res.readinessWarning).toBeUndefined();
      expect(delayed.res.message).toContain("Installed & started systemd user service");
      expect(delayed.marker?.mode).toBe("managed");

      const missing = await runMode("missing");
      expect(missing.res.activated).toBe(true);
      expect(missing.res.readinessWarning).toMatch(/readiness unverified/i);
      expect(missing.res.message).toMatch(/readiness unverified/i);
      expect(missing.marker).toBeNull();

      const stale = await runMode("stale");
      expect(stale.res.activated).toBe(true);
      expect(stale.res.readinessWarning).toMatch(/31740.*31741|readiness unverified/i);
      expect(stale.res.message).toMatch(/readiness unverified/i);
      expect(stale.marker).toBeNull();

      const invalid = await runMode("invalid");
      expect(invalid.res.activated).toBe(true);
      expect(invalid.res.readinessWarning).toMatch(/malformed|readiness unverified/i);
      expect(invalid.res.message).toMatch(/readiness unverified/i);
      expect(invalid.marker).toBeNull();

      const denied = await runMode("denied");
      expect(denied.res.activated).toBe(true);
      expect(denied.res.readinessWarning).toMatch(/denied|readiness unverified/i);
      expect(denied.res.message).toMatch(/readiness unverified/i);
      expect(denied.marker).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
