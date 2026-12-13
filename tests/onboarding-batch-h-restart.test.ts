import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleDaemonRestart, type DaemonRestartDeps } from "../src/cli/index.js";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE,
  writePendingUpgradeNotice,
} from "../src/daemon/boot.js";

// Batch H N1a: `hq2 restart` must never kill a busy (or unverifiable) live hq2d unless
// `--force-restart` / `--force` is passed — for launchd, systemd, PID-mismatch handover and the
// unmanaged direct-SIGTERM path alike. Every service command, signal and PID is simulated.

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Mode = "idle" | "busy" | "unverified" | "null-inspection" | "force-busy" | "force-flag-busy";
const MODES: Mode[] = ["idle", "busy", "unverified", "null-inspection", "force-busy", "force-flag-busy"];
const shouldRestart = (mode: Mode) => mode === "idle" || mode.startsWith("force");
const argsFor = (mode: Mode) =>
  mode === "force-busy" ? ["--force-restart"] : mode === "force-flag-busy" ? ["--force"] : [];

interface Harness {
  deps: DaemonRestartDeps;
  actions: string[];
  signals: string[];
  checks: () => number;
}

function makeHarness(
  mode: Mode,
  opts: {
    platform: "darwin" | "linux";
    serviceFile: "launchd" | "systemd" | "none";
    /** PID reported by the service manager (defaults to the live socket PID). */
    managerPid?: number | null;
    pendingConfigChange?: boolean;
  },
): Harness {
  const homeDir = mkdtempSync(join(tmpdir(), `hq2-h-restart-${opts.platform}-`));
  tempDirs.push(homeDir);
  const hq2Home = join(homeDir, ".hq2");
  const hq2Bin = join(homeDir, "bin/hq2");
  mkdirSync(hq2Home, { recursive: true });
  if (opts.serviceFile === "launchd") {
    const plist = join(homeDir, "Library/LaunchAgents/dev.expect2.hq2d.plist");
    mkdirSync(dirname(plist), { recursive: true });
    writeFileSync(plist, renderLaunchdPlist({ homeDir, hq2Bin, hq2Home }));
  } else if (opts.serviceFile === "systemd") {
    const unit = join(homeDir, ".config/systemd/user/hq2d.service");
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, renderSystemdUnit({ homeDir, hq2Bin }));
  }
  if (opts.pendingConfigChange) {
    writePendingUpgradeNotice(hq2Home, {
      buildId: "next",
      installedAt: new Date().toISOString(),
      reason: "working_agents",
      serviceConfigChanged: true,
    });
  }
  let pid = 41001;
  let alive = true;
  let checks = 0;
  const actions: string[] = [];
  const signals: string[] = [];
  const managerPid = () => (opts.managerPid === undefined ? pid : opts.managerPid);
  const deps: DaemonRestartDeps = {
    homeDir,
    hq2Home,
    platform: opts.platform,
    getuid: () => 501,
    timeoutMs: 60,
    pollIntervalMs: 2,
    unmanagedExitTimeoutMs: 60,
    readPid: () => ({ alive, pid, sandboxBlocked: false }),
    isPidHq2Daemon: () => true,
    classifyPid: () => "hq2d",
    isPidAlive: () => alive,
    probeSocket: async () => ({ healthy: true, pid, sandboxBlocked: false }),
    signalPid: (_pid, signal) => {
      signals.push(signal);
      alive = false;
    },
    waitForUnmanagedReady: async () => {
      alive = true;
      pid += 1;
      return pid;
    },
    inspectRunningDaemon: async () => {
      checks++;
      if (mode === "null-inspection") return null;
      return {
        alive: true,
        pid,
        buildId: "build",
        inspectionFailed: mode === "unverified",
        workingSessionsCount: mode.includes("busy") ? 2 : 0,
      };
    },
    runCmd: (cmd, args) => {
      const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
      if (args[0] === "print") {
        const mp = managerPid();
        return ok(mp === null ? "state = waiting\n" : `state = running\npid = ${mp}\n`);
      }
      if (args.includes("show")) {
        const mp = managerPid();
        return ok(
          `LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=${mp ?? 0}\n`,
        );
      }
      actions.push([cmd, ...args].join(" "));
      pid += 1;
      return ok("");
    },
  };
  return { deps, actions, signals, checks: () => checks };
}

async function runRestart(mode: Mode, h: Harness): Promise<string> {
  try {
    await handleDaemonRestart(argsFor(mode), h.deps);
    return "";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function expectRefused(mode: Mode, h: Harness, error: string) {
  expect(h.actions).toEqual([]);
  expect(h.signals).toEqual([]);
  expect(h.checks()).toBeGreaterThan(0);
  if (mode === "busy") {
    expect(error).toContain("2 agents are working");
    expect(error).toContain("--force-restart");
  } else {
    expect(error).toBe(UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE);
  }
}

describe("Batch H N1a — busy-agent guard for every `hq2 restart` path", () => {
  // Restart prints a one-line success summary; keep test output readable.
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  for (const mode of MODES) {
    it(`macOS launchd kickstart -k (${mode})`, async () => {
      const h = makeHarness(mode, { platform: "darwin", serviceFile: "launchd" });
      const error = await runRestart(mode, h);
      if (shouldRestart(mode)) {
        expect(error).toBe("");
        expect(h.actions).toEqual(["launchctl kickstart -k gui/501/dev.expect2.hq2d"]);
        expect(h.checks()).toBe(mode === "idle" ? 1 : 0);
      } else {
        expectRefused(mode, h, error);
      }
    });

    it(`macOS launchd bootout+bootstrap pending-config reload (${mode})`, async () => {
      const h = makeHarness(mode, {
        platform: "darwin",
        serviceFile: "launchd",
        pendingConfigChange: true,
      });
      const error = await runRestart(mode, h);
      if (shouldRestart(mode)) {
        expect(error).toBe("");
        expect(h.actions.map((a) => a.split(" ").slice(0, 2).join(" "))).toEqual([
          "launchctl bootout",
          "launchctl bootstrap",
        ]);
      } else {
        expectRefused(mode, h, error);
      }
    });

    it(`Linux systemctl --user restart (${mode})`, async () => {
      const h = makeHarness(mode, { platform: "linux", serviceFile: "systemd" });
      const error = await runRestart(mode, h);
      if (shouldRestart(mode)) {
        expect(error).toBe("");
        expect(h.actions).toEqual(["systemctl --user restart hq2d.service"]);
      } else {
        expectRefused(mode, h, error);
      }
    });

    it(`unmanaged direct SIGTERM restart, no service manager installed (${mode})`, async () => {
      const h = makeHarness(mode, { platform: "linux", serviceFile: "none" });
      const error = await runRestart(mode, h);
      if (shouldRestart(mode)) {
        expect(error).toBe("");
        expect(h.signals).toEqual(["SIGTERM"]);
        expect(h.actions).toEqual([]);
      } else {
        expectRefused(mode, h, error);
      }
    });

    it(`unmanaged direct SIGTERM restart on macOS without a LaunchAgent (${mode})`, async () => {
      const h = makeHarness(mode, { platform: "darwin", serviceFile: "none" });
      const error = await runRestart(mode, h);
      if (shouldRestart(mode)) {
        expect(error).toBe("");
        expect(h.signals).toEqual(["SIGTERM"]);
      } else {
        expectRefused(mode, h, error);
      }
    });
  }

  for (const platform of ["darwin", "linux"] as const) {
    for (const mode of ["busy", "unverified", "null-inspection", "force-busy"] as Mode[]) {
      it(`${platform} PID-mismatch handover reuses the same guard (${mode})`, async () => {
        const h = makeHarness(mode, {
          platform,
          serviceFile: platform === "darwin" ? "launchd" : "systemd",
          managerPid: 50_000,
        });
        const error = await runRestart(mode, h);
        if (mode === "force-busy") {
          // Forced: the verified incumbent is signalled before the manager takes over.
          expect(h.signals).toEqual(["SIGTERM"]);
          expect(h.checks()).toBe(0);
        } else {
          expectRefused(mode, h, error);
        }
      });
    }
  }

  it("a dead managed service restarts without needing a busy check when nothing answers", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "hq2-h-restart-dead-"));
    tempDirs.push(homeDir);
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const unit = join(homeDir, ".config/systemd/user/hq2d.service");
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, renderSystemdUnit({ homeDir, hq2Bin: join(homeDir, "bin/hq2") }));
    const actions: string[] = [];
    let pid: number | null = null;
    // No injected inspector: the real `inspectRunningDaemonForUpgrade` sees no socket and reports
    // `alive: false`, which is safe to restart.
    await handleDaemonRestart([], {
      homeDir,
      hq2Home,
      platform: "linux",
      timeoutMs: 60,
      pollIntervalMs: 2,
      readPid: () => ({ alive: pid !== null, pid, sandboxBlocked: false }),
      isPidHq2Daemon: () => true,
      classifyPid: () => "hq2d",
      probeSocket: async () => ({ healthy: pid !== null, pid, sandboxBlocked: false }),
      runCmd: (cmd, args) => {
        if (args.includes("show")) {
          return {
            status: 0,
            stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=enabled\nMainPID=0\n",
            stderr: "",
          };
        }
        actions.push([cmd, ...args].join(" "));
        pid = 43_000;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(actions).toEqual(["systemctl --user restart hq2d.service"]);
  });

  for (const platform of ["darwin", "linux"] as const) {
    for (const mode of ["socket-lost", "different-pid"] as const) {
      it(`A105@2 #3 (${platform} ${mode}): fails closed with 0 service commands when diagnostics lose socket or answer for a different PID`, async () => {
        const homeDir = mkdtempSync(join(tmpdir(), `hq2-h-id-${platform}-${mode}-`));
        tempDirs.push(homeDir);
        const hq2Home = join(homeDir, ".hq2");
        mkdirSync(hq2Home, { recursive: true });
        const servicePath =
          platform === "linux"
            ? join(homeDir, ".config/systemd/user/hq2d.service")
            : join(homeDir, "Library/LaunchAgents/dev.expect2.hq2d.plist");
        mkdirSync(dirname(servicePath), { recursive: true });
        writeFileSync(
          servicePath,
          platform === "linux"
            ? renderSystemdUnit({ homeDir, hq2Bin: join(homeDir, "bin/hq2") })
            : renderLaunchdPlist({ homeDir, hq2Bin: join(homeDir, "bin/hq2"), hq2Home }),
        );
        const pid = 41_001;
        let checks = 0;
        const actions: string[] = [];
        await expect(
          handleDaemonRestart([], {
            homeDir,
            hq2Home,
            platform,
            getuid: () => 501,
            timeoutMs: 80,
            pollIntervalMs: 5,
            readPid: () => ({ alive: true, pid, sandboxBlocked: false }),
            isPidHq2Daemon: () => true,
            classifyPid: () => "hq2d",
            probeSocket: async () => ({ healthy: true, pid, sandboxBlocked: false }),
            signalPid: () => {
              actions.push("unexpected-signal");
            },
            inspectRunningDaemon: async () => {
              checks += 1;
              if (mode === "socket-lost") {
                return { alive: false, pid: null, buildId: null, workingSessionsCount: 0 };
              }
              return { alive: true, pid: pid + 100, buildId: "other", workingSessionsCount: 0 };
            },
            runCmd: (cmd, args) => {
              if (args[0] === "print") return { status: 0, stdout: `state = running\npid = ${pid}\n`, stderr: "" };
              if (args.includes("show")) {
                return {
                  status: 0,
                  stdout: `LoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=${pid}\n`,
                  stderr: "",
                };
              }
              actions.push([cmd, ...args].join(" "));
              return { status: 0, stdout: "", stderr: "" };
            },
          }),
        ).rejects.toThrow(/Could not verify whether hq2d has working agents/i);
        expect(checks).toBe(1);
        expect(actions).toEqual([]);
      });
    }
  }
});
