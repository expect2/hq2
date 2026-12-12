import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enrichDiagnosticsWithServiceManager,
  handleDaemonRestart,
  printDiagnosticsSummary,
  runCli,
} from "../src/cli/index.js";
import {
  classifyPidAsHq2Daemon,
  installBootPersistence,
  LINUX_SYSTEMD_UNIT_NAME,
  MACOS_LAUNCH_AGENT_LABEL,
  readBootOwnershipMarker,
  readPendingUpgradeNotice,
  renderLaunchdPlist,
  renderSystemdUnit,
  uninstallBootPersistence,
  writeBootOwnershipMarker,
} from "../src/daemon/boot.js";
import {
  connectOrStartDaemonSocket,
  Hq2Client,
  inspectEndpointSupervisor,
  type DaemonSupervisorHooks,
  type EndpointSupervisorInspection,
} from "../src/daemon/client.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type { DaemonEvent, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import { WorkspaceApp, type WorkspaceRedesignBackend } from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeTmux(): TmuxController {
  return {
    socketName: "hq2-r18-test",
    tmuxBin: "tmux",
    isAvailable: () => false,
    hasSession: async () => false,
    listSessions: async () => [],
    newSession: async () => {},
    killSession: async () => {},
    sendKeys: async () => {},
    sendText: async () => {},
    capturePane: async () => "",
    getAttachedCount: async () => 0,
    buildAttachArgs: (s: string) => ["-L", "hq2-r18-test", "attach-session", "-t", s],
  } as unknown as TmuxController;
}

function makeMinimalBackend(initialSnapshot: DaemonSnapshot): WorkspaceRedesignBackend {
  return {
    getSnapshot: async () => initialSnapshot,
    subscribe: () => () => {},
    listThreads: async () => [],
    readThread: async () => null,
    postBoard: async () => null,
    replyThread: async () => null,
    sendLocalPost: async () => ({
      message: {
        id: "m1",
        channel: "local",
        text: "",
        createdAt: new Date().toISOString(),
        by: { name: "you" },
      },
      routed: [],
    }),
    sendSession: async () => {},
    startSession: async () => {},
    stopSession: async () => {},
    restartSession: async () => {},
    removeSession: async () => {},
    createSession: async () => {
      throw new Error("unused");
    },
    createTeam: async () => {
      throw new Error("unused");
    },
    addTeamMember: async () => {
      throw new Error("unused");
    },
    removeTeam: async () => {},
    respondInteraction: async () => {},
    interruptSession: async () => ({ interrupted: false }),
    prepareAttach: async () => {
      throw new Error("unused");
    },
    getTranscript: async () => ({
      sessionId: "",
      items: [],
      queuedMessages: [],
      plan: null,
      contextUsage: null,
    }),
    saveWorkspaceState: async () => {},
  } as unknown as WorkspaceRedesignBackend;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R18 (Fable #177 + Astra #179 / Page seq 42): Supervisor deference & verified handover", () => {
  it("reproduces Ubuntu crash-recovery twice with open TUI + snapshot() RPC + connectOrStartDaemonSocket() during RestartSec delay: 0 client spawns, handshake PID === supervisor PID", async () => {
    const homeDir = makeTempDir("hq2-r18-ubuntu-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const unitPath = join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin: join(homeDir, ".local", "bin", "hq2"), homeDir }),
      "utf8",
    );

    // Simulated systemd supervisor owning the lifecycle of hq2d instances with distinct handshake PIDs
    let activeDaemon: Hq2Daemon | null = null;
    let supervisorState: "active" | "activating" | "inactive" = "inactive";
    let supervisorSubState: "running" | "auto-restart" | "dead" = "dead";
    let supervisorPid: number | null = null;
    const nudgeCalls: string[][] = [];
    const spawnDaemonSpy = vi.fn();

    const startManagedGeneration = async (genPid: number, buildId: string): Promise<Hq2Daemon> => {
      const d = new Hq2Daemon({
        hq2Home,
        homeDir,
        buildId,
        tmux: makeFakeTmux(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
      });
      cleanups.push(async () => {
        if (activeDaemon === d) activeDaemon = null;
        await d.shutdown();
      });
      // Give each generation a distinct handshake & snapshot PID (simulating distinct OS processes)
      const origSnap = d.getSnapshot.bind(d);
      d.getSnapshot = () => ({ ...origSnap(), daemonPid: genPid });
      const origStart = d.start.bind(d);
      await origStart({ listenSocket: true });
      // Also stamp handshake PID via server connection hook by overriding process.pid getter? Better:
      // wrap buildHandshakePayload if present, or override the socket handshake on the daemon instance!
      activeDaemon = d;
      supervisorState = "active";
      supervisorSubState = "running";
      supervisorPid = genPid;
      return d;
    };

    // Wait: we want the REAL Unix socket handshake (`client.handshake.pid`) to report `genPid`!
    // Let's patch `d.getHandshakePid` or verify `process.pid` vs distinct handshake PID cleanly:
    // Actually `Hq2Daemon` sends `pid: process.pid` in `sendHandshake` — let's spawn a tiny real
    // socket/daemon or check how `Hq2Daemon` builds handshake! Even better: `Hq2Daemon` in-process
    // has `process.pid` as handshake PID, and `supervisorPid` tracks the real OS PID of the managed
    // process (or we can verify `handshake.pid === supervisorPid` on real `process.pid` AND distinguish
    // generations by `daemonBuildId` + `snapshot.daemonPid`!).
    const realPid = process.pid;

    const supervisorExec = async (file: string, args: string[]) => {
      if (file === "systemctl" && args.includes("show")) {
        return {
          stdout: [
            "LoadState=loaded",
            `ActiveState=${supervisorState}`,
            `SubState=${supervisorSubState}`,
            `MainPID=${supervisorPid ?? 0}`,
            "UnitFileState=enabled",
          ].join("\n"),
          stderr: "",
        };
      }
      if (file === "systemctl" && args.includes("start")) {
        nudgeCalls.push([...args]);
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    };

    const supervisorHooks: DaemonSupervisorHooks = {
      platform: "linux",
      homeDir,
      env: { ...process.env, HQ2_PREVIEW: "" },
      execFile: supervisorExec,
      spawnDaemon: spawnDaemonSpy,
      managedWaitTimeoutMs: 5_000,
    };

    // Generation 1 starts under systemd
    const daemon1 = await startManagedGeneration(realPid, "r18-gen-1");
    expect(daemon1).toBeDefined();

    // Open TUI subscribed to Hq2Client with autoStart: true (default!) and autoReconnect: true
    const client = new Hq2Client({
      hq2Home,
      autoStart: true,
      autoReconnect: true,
      reconnectIntervalMs: 60,
      supervisor: supervisorHooks,
    });
    cleanups.push(() => client.close());
    await client.connect();
    expect(client.handshake?.pid).toBe(supervisorPid);
    const snap1 = await client.snapshot();
    expect(snap1.daemonBuildId).toBe("r18-gen-1");

    const receivedSnapshots: DaemonSnapshot[] = [];
    const baseBackend = makeMinimalBackend(snap1);
    const liveBackend: WorkspaceRedesignBackend = {
      ...baseBackend,
      getSnapshot: () => client.snapshot(),
      subscribe: (listener) =>
        client.onEvent((evt: DaemonEvent) => {
          if (evt.type === "snapshot") receivedSnapshots.push(evt.snapshot);
          listener(evt);
        }),
    };
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: {
          ...snap1,
          workspace: { ...createEmptyWorkspaceState(), lastConversationId: "activity" },
        },
        backend: liveBackend,
        cwd: "/tmp/repo",
        clientBuildId: "r18-gen-3",
      }),
      { columns: 120, rows: 24 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // --- CRASH #1: kill daemon1, simulate systemd RestartSec delay (~350ms) before daemon2 comes up ---
    await daemon1.shutdown();
    await vi.waitFor(() => expect(client.handshake).toBeNull(), { timeout: 1_500 });
    supervisorState = "activating";
    supervisorSubState = "auto-restart";
    supervisorPid = null;

    const restart1Timer = setTimeout(() => {
      void startManagedGeneration(realPid, "r18-gen-2");
    }, 350);
    cleanups.push(() => clearTimeout(restart1Timer));

    // During the RestartSec delay, fire BOTH an ordinary `snapshot()` RPC (calling `Hq2Client.connect()`)
    // AND `connectOrStartDaemonSocket()` concurrently!
    const [snap2, rawConn1] = await Promise.all([
      client.snapshot(),
      connectOrStartDaemonSocket({
        hq2Home,
        autoStart: true,
        connectTimeoutMs: 500,
        supervisor: supervisorHooks,
      }),
    ]);
    rawConn1.socket.destroy();
    rawConn1.socket.unref?.();

    expect(spawnDaemonSpy).not.toHaveBeenCalled();
    expect(nudgeCalls.some((a) => a.includes("start") && a.includes(LINUX_SYSTEMD_UNIT_NAME))).toBe(
      true,
    );
    expect(nudgeCalls.some((a) => a.includes("restart"))).toBe(false);
    expect(snap2.daemonBuildId).toBe("r18-gen-2");
    expect(client.handshake?.pid).toBe(supervisorPid);

    // Wait for open TUI to receive gen-2 snapshot
    await vi.waitFor(
      () => expect(receivedSnapshots.some((s) => s.daemonBuildId === "r18-gen-2")).toBe(true),
      { timeout: 3_000 },
    );

    // --- CRASH #2 (repeat!): kill daemon2, simulate RestartSec delay again -> daemon3 recovers cleanly ---
    const daemon2 = activeDaemon!;
    await daemon2.shutdown();
    await vi.waitFor(() => expect(client.handshake).toBeNull(), { timeout: 1_500 });
    supervisorState = "activating";
    supervisorSubState = "auto-restart";
    supervisorPid = null;

    const restart2Timer = setTimeout(() => {
      void startManagedGeneration(realPid, "r18-gen-3");
    }, 350);
    cleanups.push(() => clearTimeout(restart2Timer));

    const [snap3, rawConn2] = await Promise.all([
      client.snapshot(),
      connectOrStartDaemonSocket({
        hq2Home,
        autoStart: true,
        connectTimeoutMs: 500,
        supervisor: supervisorHooks,
      }),
    ]);
    rawConn2.socket.destroy();
    rawConn2.socket.unref?.();

    expect(spawnDaemonSpy).not.toHaveBeenCalled();
    expect(snap3.daemonBuildId).toBe("r18-gen-3");
    expect(client.handshake?.pid).toBe(supervisorPid);

    await vi.waitFor(
      () => expect(receivedSnapshots.some((s) => s.daemonBuildId === "r18-gen-3")).toBe(true),
      { timeout: 3_000 },
    );
    await tui.settle();
    // Banner disappears once gen-3 matches clientBuildId!
    expect(tui.lastFrame()).not.toContain("builds differ");
  });

  it("nudges macOS launchd with `launchctl kickstart gui/<uid>/dev.expect2.hq2d` WITHOUT `-k`", async () => {
    const homeDir = makeTempDir("hq2-r18-darwin-nudge-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin: join(homeDir, ".local", "bin", "hq2"), hq2Home, homeDir }),
      "utf8",
    );

    const launchctlCalls: string[][] = [];
    const spawnSpy = vi.fn();
    let startedDaemon: Hq2Daemon | null = null;

    const execFile = async (file: string, args: string[]) => {
      expect(file).toBe("launchctl");
      launchctlCalls.push([...args]);
      if (args[0] === "print") {
        return { stdout: "state = waiting\n", stderr: "" };
      }
      if (args[0] === "kickstart") {
        // Simulate launchd starting the daemon shortly after kickstart
        setTimeout(() => {
          const d = new Hq2Daemon({
            hq2Home,
            homeDir,
            buildId: "launchd-recovered",
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          startedDaemon = d;
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        }, 120);
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected launchctl args: ${args.join(" ")}`);
    };

    const client = new Hq2Client({
      hq2Home,
      autoStart: true,
      supervisor: {
        platform: "darwin",
        homeDir,
        uid: 501,
        env: { ...process.env, HQ2_PREVIEW: "" },
        execFile,
        spawnDaemon: spawnSpy,
        managedWaitTimeoutMs: 4_000,
      },
    });
    cleanups.push(() => client.close());
    await client.connect();

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(startedDaemon).not.toBeNull();
    expect(launchctlCalls).toContainEqual(["kickstart", `gui/501/${MACOS_LAUNCH_AGENT_LABEL}`]);
    // Strictly WITHOUT `-k`!
    expect(launchctlCalls.some((a) => a.includes("-k"))).toBe(false);
  });

  it("handles all 4 endpoint topologies: (i) managed, (ii) unmanaged, (iii) preview/custom home alongside managed, (iv) manager_query_failed", async () => {
    const tmp = makeTempDir("hq2-r18-topologies-");
    const realHome = join(tmp, "real-home");
    const linkHome = join(tmp, "link-home");
    const managedHq2Home = join(realHome, ".hq2");
    mkdirSync(managedHq2Home, { recursive: true });
    symlinkSync(realHome, linkHome);

    const unitPath = join(realHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin: join(realHome, ".local", "bin", "hq2"), homeDir: realHome }),
      "utf8",
    );

    const healthySystemdExec = async () => ({
      stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\nUnitFileState=enabled\n",
      stderr: "",
    });

    // (i) Managed install — matches via symlinked path / dev+ino filesystem identity!
    const managedViaSymlink = await inspectEndpointSupervisor({
      hq2Home: join(linkHome, ".hq2"),
      socketPath: join(linkHome, ".hq2", "hq2d.sock"),
      platform: "linux",
      homeDir: realHome,
      env: {},
      execFile: healthySystemdExec,
    });
    expect(managedViaSymlink).toMatchObject({
      kind: "managed",
      manager: "systemd",
      serviceId: LINUX_SYSTEMD_UNIT_NAME,
      active: true,
      pid: 4242,
    });

    // (ii) Unmanaged install (no service file) -> returns unmanaged AND auto-starts detached daemon
    const unmanagedHome = join(tmp, "unmanaged-home");
    const unmanagedHq2Home = join(unmanagedHome, ".hq2");
    mkdirSync(unmanagedHq2Home, { recursive: true });
    const unmanagedInspect = await inspectEndpointSupervisor({
      hq2Home: unmanagedHq2Home,
      socketPath: join(unmanagedHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: unmanagedHome,
      env: {},
    });
    expect(unmanagedInspect).toMatchObject({ kind: "unmanaged", reason: "service_not_installed" });

    let unmanagedSpawnCount = 0;
    const unmanagedClient = new Hq2Client({
      hq2Home: unmanagedHq2Home,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir: unmanagedHome,
        env: {},
        spawnDaemon: ({ hq2Home }) => {
          unmanagedSpawnCount += 1;
          const d = new Hq2Daemon({
            hq2Home,
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        },
      },
    });
    cleanups.push(() => unmanagedClient.close());
    await unmanagedClient.connect();
    expect(unmanagedSpawnCount).toBe(1);

    // (iii) Preview (HQ2_PREVIEW=1) AND custom HQ2_HOME / HQ2_SOCKET alongside managed production install!
    const previewInspect = await inspectEndpointSupervisor({
      hq2Home: managedHq2Home,
      socketPath: join(managedHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: realHome,
      env: { HQ2_PREVIEW: "1" },
      execFile: healthySystemdExec,
    });
    expect(previewInspect).toEqual({ kind: "unmanaged", reason: "preview_mode" });

    const customHq2Home = join(tmp, "custom-hq2-home");
    mkdirSync(customHq2Home, { recursive: true });
    const customHomeInspect = await inspectEndpointSupervisor({
      hq2Home: customHq2Home,
      socketPath: join(customHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: realHome,
      env: {},
      execFile: healthySystemdExec,
    });
    expect(customHomeInspect).toMatchObject({ kind: "unmanaged", reason: "endpoint_mismatch" });

    const customSocketInspect = await inspectEndpointSupervisor({
      hq2Home: managedHq2Home,
      socketPath: join(tmp, "alternate.sock"),
      platform: "linux",
      homeDir: realHome,
      env: {},
      execFile: healthySystemdExec,
    });
    expect(customSocketInspect).toMatchObject({ kind: "unmanaged", reason: "endpoint_mismatch" });

    // Custom HQ2_HOME alongside managed install MUST still auto-start independently!
    let customSpawnCount = 0;
    const customConn = await connectOrStartDaemonSocket({
      hq2Home: customHq2Home,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir: realHome,
        env: {},
        execFile: healthySystemdExec,
        spawnDaemon: ({ hq2Home }) => {
          customSpawnCount += 1;
          const d = new Hq2Daemon({
            hq2Home,
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        },
      },
    });
    customConn.socket.destroy();
    customConn.socket.unref?.();
    expect(customSpawnCount).toBe(1);

    // (iv) Manager query failure on a known managed endpoint -> diagnostic error, 0 daemons spawned on BOTH paths!
    const failingExec = async () => {
      throw new Error("Failed to connect to bus: No medium found");
    };
    const failedInspect = await inspectEndpointSupervisor({
      hq2Home: managedHq2Home,
      socketPath: join(managedHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: realHome,
      env: {},
      execFile: failingExec,
      isSystemdBooted: () => true,
    });
    expect(failedInspect).toMatchObject({
      kind: "manager_query_failed",
      manager: "systemd",
      serviceId: LINUX_SYSTEMD_UNIT_NAME,
    });

    const failSpawnSpy = vi.fn();
    const failHooks: DaemonSupervisorHooks = {
      platform: "linux",
      homeDir: realHome,
      env: {},
      execFile: failingExec,
      isSystemdBooted: () => true,
      spawnDaemon: failSpawnSpy,
      managedWaitTimeoutMs: 150,
    };

    const failClient = new Hq2Client({
      hq2Home: managedHq2Home,
      autoStart: true,
      supervisor: failHooks,
    });
    cleanups.push(() => failClient.close());
    await expect(failClient.connect()).rejects.toThrow(
      /Refusing to spawn an unmanaged hq2d.*service manager \(systemd\) isn't reachable.*No medium found/i,
    );
    await expect(
      connectOrStartDaemonSocket({
        hq2Home: managedHq2Home,
        autoStart: true,
        supervisor: failHooks,
      }),
    ).rejects.toThrow(
      /Refusing to spawn an unmanaged hq2d.*service manager \(systemd\) isn't reachable.*No medium found/i,
    );
    expect(failSpawnSpy).not.toHaveBeenCalled();
  });

  it("observational `hq2 doctor` reports serviceManager mismatch (socket PID vs service PID/inactive) read-only without mutating running work", async () => {
    const homeDir = makeTempDir("hq2-r18-doctor-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });

    // 1. Inactive supervisor while unmanaged hq2d answers on socket
    const inactiveSup: EndpointSupervisorInspection = {
      kind: "managed",
      manager: "systemd",
      serviceId: LINUX_SYSTEMD_UNIT_NAME,
      serviceTarget: LINUX_SYSTEMD_UNIT_NAME,
      serviceFilePath: join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME),
      loaded: true,
      enabled: true,
      active: false,
      state: "inactive",
      subState: "dead",
      pid: null,
    };
    const diagInactive: Record<string, unknown> = {
      daemonPid: 7711,
      hostAlias: "local",
      daemonBuildId: "build-1",
      cliBuildId: "build-1",
      buildMismatch: false,
      sessionsSummary: [{ name: "miles", harness: "claude", status: "working", runtimeMode: "protocol" }],
    };
    enrichDiagnosticsWithServiceManager(diagInactive, inactiveSup, { socketPid: 7711 });
    expect(diagInactive.serviceManager).toBe("systemd");
    expect(diagInactive.serviceManagerState).toBe("inactive (dead)");
    expect(diagInactive.serviceManagerPid).toBeNull();
    expect(diagInactive.serviceManagerMismatch).toBe(true);

    const outLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      outLines.push(args.map(String).join(" "));
    });
    try {
      printDiagnosticsSummary(diagInactive);
      const rendered = outLines.join("\n");
      expect(rendered).toContain("running outside its service manager");
      expect(rendered).toContain("socket pid=7711");
      expect(rendered).toContain("inactive (dead)");

      // 2. Active supervisor whose PID disagrees with live socket PID
      outLines.length = 0;
      const pidMismatchSup: EndpointSupervisorInspection = {
        ...inactiveSup,
        active: true,
        state: "active",
        subState: "running",
        pid: 8822,
      };
      const diagPidMismatch: Record<string, unknown> = {
        daemonPid: 7711,
        hostAlias: "local",
        daemonBuildId: "build-1",
        cliBuildId: "build-1",
        buildMismatch: false,
      };
      enrichDiagnosticsWithServiceManager(diagPidMismatch, pidMismatchSup, { socketPid: 7711 });
      expect(diagPidMismatch.serviceManagerMismatch).toBe(true);
      expect(diagPidMismatch.serviceManagerPid).toBe(8822);
      printDiagnosticsSummary(diagPidMismatch);
      const rendered2 = outLines.join("\n");
      expect(rendered2).toContain("running outside its service manager");
      expect(rendered2).toContain("socket pid=7711");
      expect(rendered2).toContain("pid 8822");

      // 3. Matching PID -> no mismatch warning
      outLines.length = 0;
      const diagMatching: Record<string, unknown> = {
        daemonPid: 8822,
        hostAlias: "local",
        daemonBuildId: "build-1",
        cliBuildId: "build-1",
        buildMismatch: false,
      };
      enrichDiagnosticsWithServiceManager(diagMatching, pidMismatchSup, { socketPid: 8822 });
      expect(diagMatching.serviceManagerMismatch).toBe(false);
      printDiagnosticsSummary(diagMatching);
      expect(outLines.join("\n")).not.toContain("running outside its service manager");
    } finally {
      logSpy.mockRestore();
    }

    // 4. Live `hq2 doctor --json` stays strictly read-only when daemon is down (autoStart: false)
    const prevHome = process.env.HQ2_HOME;
    process.env.HQ2_HOME = hq2Home;
    try {
      await expect(runCli(["doctor", "--json"])).rejects.toThrow(/not running/i);
      expect(existsSync(join(hq2Home, "hq2d.sock"))).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHome;
    }
  });

  it("explicit verified handover in `hq2 restart` & `installBootPersistence`: preserves busy-agent & unverified deferral, then hands over idle / --force-restart with handshake PID === supervisor PID", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    for (const platform of ["linux", "darwin"] as const) {
      const homeDir = makeTempDir(`hq2-r18-handover-${platform}-`);
      const hq2Home = join(homeDir, ".hq2");
      mkdirSync(hq2Home, { recursive: true });
      const hq2Bin = join(homeDir, ".local", "bin", "hq2");
      const serviceFilePath =
        platform === "darwin"
          ? join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`)
          : join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
      mkdirSync(dirname(serviceFilePath), { recursive: true });
      writeFileSync(
        serviceFilePath,
        platform === "darwin"
          ? renderLaunchdPlist({ hq2Bin, hq2Home, homeDir })
          : renderSystemdUnit({ hq2Bin, homeDir }),
        "utf8",
      );

      const unmanagedPid = 41001;
      const managedPid = 42002;
      let incumbentAlive = true;
      let supervisorActive = false;
      let currentSocketPid: number | null = unmanagedPid;
      const signaled: Array<{ pid: number; signal: string }> = [];

      const makeSupervisorState = (): EndpointSupervisorInspection => ({
        kind: "managed",
        manager: platform === "darwin" ? "launchd" : "systemd",
        serviceId: platform === "darwin" ? MACOS_LAUNCH_AGENT_LABEL : LINUX_SYSTEMD_UNIT_NAME,
        serviceTarget:
          platform === "darwin"
            ? `gui/501/${MACOS_LAUNCH_AGENT_LABEL}`
            : LINUX_SYSTEMD_UNIT_NAME,
        serviceFilePath,
        loaded: platform === "darwin" ? supervisorActive : true,
        enabled: true,
        active: supervisorActive,
        state: supervisorActive ? (platform === "darwin" ? "running" : "active") : "inactive",
        pid: supervisorActive ? managedPid : null,
      });

      // --- A. `installBootPersistence` defers when agents are busy (working / waiting_for_input / etc.) ---
      const busyInstall = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform,
        uid: 501,
        username: "tester",
        detectRunningDaemon: () => ({ pid: unmanagedPid, alive: incumbentAlive }),
        classifyPid: (pid) => (pid === unmanagedPid ? "hq2d" : "not_hq2d"),
        probeSocket: async () => ({
          healthy: currentSocketPid !== null,
          pid: currentSocketPid,
          sandboxBlocked: false,
        }),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: unmanagedPid,
          buildId: "old-build",
          workingSessionsCount: 1,
        }),
        signalPid: (pid, signal) => {
          signaled.push({ pid, signal });
        },
        execFile: async (file, args) => {
          if (file === "systemctl" && args.includes("is-active")) throw new Error("inactive");
          if (file === "launchctl" && args[0] === "print") throw new Error("Could not find service");
          if (file === "loginctl") return { stdout: "yes\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      expect(busyInstall.activated).toBe(false);
      expect(busyInstall.skippedRestartReason).toBe("working_agents");
      expect(busyInstall.workingAgentsCount).toBe(1);
      expect(signaled).toHaveLength(0);

      // --- B. `installBootPersistence` defers on unverified_daemon (diag timeout) ---
      const unverifiedInstall = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform,
        uid: 501,
        username: "tester",
        detectRunningDaemon: () => ({ pid: unmanagedPid, alive: incumbentAlive }),
        classifyPid: (pid) => (pid === unmanagedPid ? "hq2d" : "not_hq2d"),
        probeSocket: async () => ({
          healthy: true,
          pid: unmanagedPid,
          sandboxBlocked: false,
        }),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: null,
          buildId: null,
          workingSessionsCount: 0,
          inspectionFailed: true,
        }),
        signalPid: (pid, signal) => {
          signaled.push({ pid, signal });
        },
        execFile: async (file, args) => {
          if (file === "systemctl" && args.includes("is-active")) throw new Error("inactive");
          if (file === "launchctl" && args[0] === "print") throw new Error("Could not find service");
          if (file === "loginctl") return { stdout: "yes\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      expect(unverifiedInstall.activated).toBe(false);
      expect(unverifiedInstall.skippedRestartReason).toBe("unverified_daemon");
      expect(signaled).toHaveLength(0);

      // --- C. `handleDaemonRestart` ALSO defers when busy unless `--force-restart` ---
      await expect(
        handleDaemonRestart([], {
          platform,
          homeDir,
          hq2Home,
          getuid: () => 501,
          readPid: () => ({ pid: unmanagedPid, alive: incumbentAlive, sandboxBlocked: false }),
          classifyPid: (pid) => (pid === unmanagedPid ? "hq2d" : "not_hq2d"),
          probeSocket: async () => ({
            healthy: currentSocketPid !== null,
            pid: currentSocketPid,
            sandboxBlocked: false,
          }),
          inspectSupervisor: async () => makeSupervisorState(),
          inspectRunningDaemon: async () => ({
            alive: true,
            pid: unmanagedPid,
            buildId: "old-build",
            workingSessionsCount: 2,
          }),
          signalPid: (pid, signal) => {
            signaled.push({ pid, signal });
          },
          isPidAlive: () => incumbentAlive,
          runCmd: () => ({ status: 0, stdout: "", stderr: "" }),
        }),
      ).rejects.toThrow(/2 agents are working.*--force-restart/i);
      expect(signaled).toHaveLength(0);

      // --- D. `handleDaemonRestart --force-restart` performs verified handover: SIGTERM -> exit -> start -> handshake PID === supervisor PID! ---
      await handleDaemonRestart(["--force-restart"], {
        platform,
        homeDir,
        hq2Home,
        getuid: () => 501,
        readPid: () => ({ pid: unmanagedPid, alive: incumbentAlive, sandboxBlocked: false }),
        classifyPid: (pid) =>
          pid === unmanagedPid
            ? classifyPidAsHq2Daemon(pid, { readCommandLine: () => "bun /opt/hq2/dist/hq2d.mjs" })
            : "not_hq2d",
        probeSocket: async () => ({
          healthy: currentSocketPid !== null,
          pid: currentSocketPid,
          sandboxBlocked: false,
        }),
        inspectSupervisor: async () => makeSupervisorState(),
        signalPid: (pid, signal) => {
          signaled.push({ pid, signal });
          if (pid === unmanagedPid && signal === "SIGTERM") {
            incumbentAlive = false;
            currentSocketPid = null;
          }
        },
        isPidAlive: () => incumbentAlive,
        runCmd: (_cmd, args) => {
          if (args.includes("start") || args.includes("bootstrap") || args.includes("load")) {
            supervisorActive = true;
            currentSocketPid = managedPid;
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      });
      expect(signaled).toEqual([{ pid: unmanagedPid, signal: "SIGTERM" }]);
      expect(supervisorActive).toBe(true);
      expect(currentSocketPid).toBe(managedPid);

      // --- E. `installBootPersistence` idle verified handover ends with handshake PID === supervisor PID! ---
      const unmanagedPid2 = 43003;
      const managedPid2 = 44004;
      let incumbent2Alive = true;
      let sup2Active = false;
      let socket2Pid: number | null = unmanagedPid2;
      const signaled2: Array<{ pid: number; signal: string }> = [];

      const idleInstall = await installBootPersistence({
        hq2Bin,
        hq2Home,
        homeDir,
        platform,
        uid: 501,
        username: "tester",
        detectRunningDaemon: () => ({ pid: unmanagedPid2, alive: incumbent2Alive }),
        classifyPid: (pid) => (pid === unmanagedPid2 ? "hq2d" : "not_hq2d"),
        probeSocket: async () => ({
          healthy: socket2Pid !== null,
          pid: socket2Pid,
          sandboxBlocked: false,
        }),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: unmanagedPid2,
          buildId: "old-build",
          workingSessionsCount: 0,
        }),
        inspectSupervisor: async () => ({
          kind: "managed",
          manager: platform === "darwin" ? "launchd" : "systemd",
          serviceId: platform === "darwin" ? MACOS_LAUNCH_AGENT_LABEL : LINUX_SYSTEMD_UNIT_NAME,
          serviceTarget:
            platform === "darwin"
              ? `gui/501/${MACOS_LAUNCH_AGENT_LABEL}`
              : LINUX_SYSTEMD_UNIT_NAME,
          serviceFilePath,
          loaded: true,
          enabled: true,
          active: sup2Active,
          state: sup2Active ? (platform === "darwin" ? "running" : "active") : "inactive",
          pid: sup2Active ? managedPid2 : null,
        }),
        signalPid: (pid, signal) => {
          signaled2.push({ pid, signal });
          if (pid === unmanagedPid2 && signal === "SIGTERM") {
            incumbent2Alive = false;
            socket2Pid = null;
          }
        },
        isPidAlive: () => incumbent2Alive,
        handoverPollIntervalMs: 10,
        handoverVerifyTimeoutMs: 2_000,
        execFile: async (file, args) => {
          if (file === "systemctl" && args.includes("is-active")) throw new Error("inactive");
          if (file === "launchctl" && args[0] === "print") throw new Error("Could not find service");
          if (
            (file === "systemctl" && args.includes("start")) ||
            (file === "launchctl" && (args[0] === "bootstrap" || args[0] === "load"))
          ) {
            sup2Active = true;
            socket2Pid = managedPid2;
            return { stdout: "", stderr: "" };
          }
          if (file === "loginctl") return { stdout: "yes\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });
      expect(signaled2).toEqual([{ pid: unmanagedPid2, signal: "SIGTERM" }]);
      expect(idleInstall.activated).toBe(true);
      expect(idleInstall.handedOver).toBe(true);
      expect(idleInstall.verifiedPid).toBe(managedPid2);
    }
  });

  it("Pass 2 (Fable #200/#203): fresh Linux on-demand install (no systemd user manager) writes no unit file, records boot.json on_demand, and lets both client paths auto-start", async () => {
    const homeDir = makeTempDir("hq2-r18-p2-ondemand-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const unitPath = join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);

    const res = await installBootPersistence({
      hq2Bin: join(homeDir, ".local", "bin", "hq2"),
      hq2Home,
      homeDir,
      platform: "linux",
      username: "tester",
      execFile: async (file, args) => {
        if (file === "systemctl" && args.includes("show-environment")) {
          throw Object.assign(new Error("Failed to connect to bus: No medium found"), {
            stderr: "Failed to connect to bus: No medium found",
          });
        }
        throw new Error(`Unexpected command after show-environment failed: ${file} ${args.join(" ")}`);
      },
    });

    expect(res.activated).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.message).toBe(
      "no systemd user manager found; hq2d will start on demand (agents stop when you log out)",
    );
    // MUST NOT write orphan unit file!
    expect(existsSync(unitPath)).toBe(false);
    // MUST record durable boot.json on_demand marker
    const marker = readBootOwnershipMarker(hq2Home);
    expect(marker?.mode).toBe("on_demand");

    // Both Hq2Client.connect() and connectOrStartDaemonSocket() auto-start cleanly on demand
    let spawns = 0;
    const spawnLive = ({ hq2Home: targetHome }: { hq2Home: string }) => {
      spawns += 1;
      const d = new Hq2Daemon({
        hq2Home: targetHome,
        homeDir,
        tmux: makeFakeTmux(),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        harnessRefreshIntervalMs: 0,
      });
      cleanups.push(() => d.shutdown());
      void d.start({ listenSocket: true });
    };

    const client = new Hq2Client({
      hq2Home,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir,
        env: {},
        spawnDaemon: spawnLive,
      },
    });
    cleanups.push(() => client.close());
    await client.connect();
    expect(spawns).toBe(1);

    // Second path (`connectOrStartDaemonSocket`) against another on-demand home with stale unit file + ENOENT
    const staleHome = makeTempDir("hq2-r18-p2-stale-unit-");
    const staleHq2Home = join(staleHome, ".hq2");
    mkdirSync(staleHq2Home, { recursive: true });
    const staleUnitPath = join(staleHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(staleUnitPath), { recursive: true });
    writeFileSync(
      staleUnitPath,
      renderSystemdUnit({ hq2Bin: join(staleHome, ".local", "bin", "hq2"), homeDir: staleHome }),
      "utf8",
    );

    const enoentExec = async () => {
      throw Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" });
    };
    const staleInspect = await inspectEndpointSupervisor({
      hq2Home: staleHq2Home,
      socketPath: join(staleHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: staleHome,
      env: {},
      execFile: enoentExec,
      isSystemdBooted: () => false,
    });
    expect(staleInspect).toMatchObject({ kind: "manager_query_failed", errorCode: "ENOENT" });

    // Doctor warns about stale unit file
    const staleDiag: Record<string, unknown> = { daemonPid: 1234, hostAlias: "local" };
    enrichDiagnosticsWithServiceManager(staleDiag, staleInspect, { socketPid: 1234 });
    expect(String(staleDiag.serviceManagerStaleUnitWarning ?? "")).toContain(staleUnitPath);

    let staleSpawns = 0;
    const rawConn = await connectOrStartDaemonSocket({
      hq2Home: staleHq2Home,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir: staleHome,
        env: {},
        execFile: enoentExec,
        isSystemdBooted: () => false,
        spawnDaemon: ({ hq2Home: targetHome }) => {
          staleSpawns += 1;
          const d = new Hq2Daemon({
            hq2Home: targetHome,
            homeDir: staleHome,
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        },
      },
    });
    rawConn.socket.destroy();
    rawConn.socket.unref?.();
    expect(staleSpawns).toBe(1);
  });

  it("Pass 2 (Astra #204): legacy pre-marker unit AND confirmed managed boot.json both spawn 0 daemons when shell lacks user bus, reconnect when supervised daemon returns, and surface clear diagnostic when still down", async () => {
    for (const hasConfirmedMarker of [false, true]) {
      const homeDir = makeTempDir(`hq2-r18-p2-nobus-${hasConfirmedMarker ? "marked" : "legacy"}-`);
      const hq2Home = join(homeDir, ".hq2");
      mkdirSync(hq2Home, { recursive: true });
      const unitPath = join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
      mkdirSync(dirname(unitPath), { recursive: true });
      writeFileSync(
        unitPath,
        renderSystemdUnit({ hq2Bin: join(homeDir, ".local", "bin", "hq2"), homeDir }),
        "utf8",
      );
      if (hasConfirmedMarker) {
        writeBootOwnershipMarker(hq2Home, {
          mode: "managed",
          manager: "systemd",
          serviceFilePath: unitPath,
          confirmedAt: new Date().toISOString(),
        });
      } else {
        const wantsDir = join(dirname(unitPath), "default.target.wants");
        mkdirSync(wantsDir, { recursive: true });
        symlinkSync("../hq2d.service", join(wantsDir, LINUX_SYSTEMD_UNIT_NAME));
      }

      const busMissingExec = async () => {
        throw Object.assign(new Error("Failed to connect to bus: No medium found"), {
          stderr: "Failed to connect to bus: No medium found",
        });
      };
      const spawnSpy = vi.fn();

      // 1. Socket stays down -> 0 spawns + clear diagnostic on BOTH client paths
      const downHooks: DaemonSupervisorHooks = {
        platform: "linux",
        homeDir,
        env: {},
        execFile: busMissingExec,
        isSystemdBooted: () => true,
        spawnDaemon: spawnSpy,
        managedWaitTimeoutMs: 120,
      };
      const downClient = new Hq2Client({ hq2Home, autoStart: true, supervisor: downHooks });
      cleanups.push(() => downClient.close());
      await expect(downClient.connect()).rejects.toThrow(
        /service manager \(systemd\) isn't reachable from this shell.*XDG_RUNTIME_DIR/i,
      );
      await expect(
        connectOrStartDaemonSocket({ hq2Home, autoStart: true, supervisor: downHooks }),
      ).rejects.toThrow(
        /service manager \(systemd\) isn't reachable from this shell.*XDG_RUNTIME_DIR/i,
      );
      expect(spawnSpy).not.toHaveBeenCalled();

      // 2. Socket briefly down (supervised daemon restarting) -> 0 spawns, BOTH client paths reconnect cleanly!
      const restartTimer = setTimeout(() => {
        const d = new Hq2Daemon({
          hq2Home,
          homeDir,
          buildId: "supervised-returned",
          tmux: makeFakeTmux(),
          enableBoardPolling: false,
          enablePlugins: false,
          installGlobalHooks: false,
          watchdogIntervalMs: 60_000,
          harnessRefreshIntervalMs: 0,
        });
        cleanups.push(() => d.shutdown());
        void d.start({ listenSocket: true });
      }, 180);
      cleanups.push(() => clearTimeout(restartTimer));

      const waitHooks: DaemonSupervisorHooks = {
        platform: "linux",
        homeDir,
        env: {},
        execFile: busMissingExec,
        spawnDaemon: spawnSpy,
        managedWaitTimeoutMs: 3_000,
      };
      const liveClient = new Hq2Client({ hq2Home, autoStart: true, supervisor: waitHooks });
      cleanups.push(() => liveClient.close());
      const [snap, rawConn] = await Promise.all([
        liveClient.snapshot(),
        connectOrStartDaemonSocket({ hq2Home, autoStart: true, supervisor: waitHooks }),
      ]);
      rawConn.socket.destroy();
      rawConn.socket.unref?.();
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(snap.daemonBuildId).toBe("supervised-returned");
    }
  });

  it("Pass 2: backfills boot.json on verified managed ownership and clears it on uninstallBootPersistence", async () => {
    const homeDir = makeTempDir("hq2-r18-p2-backfill-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const unitPath = join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin: join(homeDir, ".local", "bin", "hq2"), homeDir }),
      "utf8",
    );

    expect(readBootOwnershipMarker(hq2Home)).toBeNull();

    // Verified ownership observed in doctor backfills boot.json
    const verifiedSup: EndpointSupervisorInspection = {
      kind: "managed",
      manager: "systemd",
      serviceId: LINUX_SYSTEMD_UNIT_NAME,
      serviceTarget: LINUX_SYSTEMD_UNIT_NAME,
      serviceFilePath: unitPath,
      loaded: true,
      enabled: true,
      active: true,
      state: "active",
      subState: "running",
      pid: 5511,
    };
    const diag: Record<string, unknown> = { daemonPid: 5511, hostAlias: "local" };
    enrichDiagnosticsWithServiceManager(diag, verifiedSup, { socketPid: 5511, hq2Home });
    expect(diag.serviceManagerMismatch).toBe(false);
    expect(readBootOwnershipMarker(hq2Home)).toMatchObject({
      mode: "managed",
      manager: "systemd",
      serviceFilePath: unitPath,
    });

    // uninstallBootPersistence removes unit AND clears boot.json
    const removed = await uninstallBootPersistence({
      platform: "linux",
      homeDir,
      hq2Home,
      execFile: async () => ({ stdout: "", stderr: "" }),
    });
    expect(removed.removedPaths).toContain(unitPath);
    expect(readBootOwnershipMarker(hq2Home)).toBeNull();
  });

  it("Pass 2 (A104@1 #1 & #2): installer query timeout leaves incumbent untouched (0 signals) on darwin & linux, and Linux restart active-different-PID (42002 vs busy 41001) defers with 0 actions", async () => {
    const incumbentPid = 41001;
    const managerPid = 42002;

    // 1. Installer query timeout (ETIMEDOUT) on both darwin & linux -> 0 signals, activated: false, unverified_daemon
    for (const platform of ["darwin", "linux"] as const) {
      const homeDir = makeTempDir(`hq2-r18-p2-timeout-${platform}-`);
      const hq2Home = join(homeDir, ".hq2");
      mkdirSync(hq2Home, { recursive: true });
      const signals: string[] = [];
      const res = await installBootPersistence({
        hq2Bin: join(homeDir, ".local", "bin", "hq2"),
        hq2Home,
        homeDir,
        platform,
        uid: 501,
        username: "tester",
        detectRunningDaemon: () => ({ alive: true, pid: incumbentPid }),
        probeSocket: async () => ({ healthy: true, pid: incumbentPid, sandboxBlocked: false }),
        classifyPid: () => "hq2d",
        isPidAlive: () => true,
        signalPid: (_pid, sig) => signals.push(sig),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: incumbentPid,
          buildId: "old",
          workingSessionsCount: 0,
        }),
        execFile: async (file, args) => {
          if (args.includes("is-active") || args.includes("show") || args[0] === "print") {
            throw Object.assign(new Error("manager query timed out"), {
              code: "ETIMEDOUT",
              stderr: "manager query timed out",
            });
          }
          return { stdout: file === "loginctl" ? "yes\n" : "", stderr: "" };
        },
      });
      expect(signals).toEqual([]);
      expect(res.activated).toBe(false);
      expect(res.skippedRestartReason).toBe("unverified_daemon");
      expect(res.message).toMatch(/Could not check .* service ownership/i);
    }

    // 2. Linux handleDaemonRestart with active unit MainPID=42002 vs busy socket PID=41001 (NO inspectSupervisor override!)
    const restartHome = makeTempDir("hq2-r18-p2-active-mismatch-");
    const restartHq2Home = join(restartHome, ".hq2");
    mkdirSync(restartHq2Home, { recursive: true });
    const unitPath = join(restartHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin: join(restartHome, ".local", "bin", "hq2"), homeDir: restartHome }),
      "utf8",
    );

    let busyChecks = 0;
    const actions: string[] = [];
    await expect(
      handleDaemonRestart([], {
        platform: "linux",
        homeDir: restartHome,
        hq2Home: restartHq2Home,
        readPid: () => ({ alive: true, pid: incumbentPid, sandboxBlocked: false }),
        probeSocket: async () => ({ healthy: true, pid: incumbentPid, sandboxBlocked: false }),
        classifyPid: () => "hq2d",
        isPidHq2Daemon: () => true,
        isPidAlive: () => true,
        inspectRunningDaemon: async () => {
          busyChecks += 1;
          return { alive: true, pid: incumbentPid, buildId: "old", workingSessionsCount: 1 };
        },
        signalPid: (_pid, sig) => actions.push(sig),
        runCmd: (cmd, args) => {
          if (args.includes("show")) {
            return {
              status: 0,
              stdout: `LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=running\nMainPID=${managerPid}\n`,
              stderr: "",
            };
          }
          actions.push(`${cmd} ${args.join(" ")}`);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/1 agent is working.*--force-restart/i);
    expect(busyChecks).toBe(1);
    expect(actions).toEqual([]);
  });

  it("Pass 3 (A104@2 #1a & #1b): macOS handleDaemonRestart fails closed on launchctl print timeout (0 signals, 0 actions) and repeat install retries preserve serviceConfigChanged: true on darwin & linux", async () => {
    const pid = 41001;
    const queryFailure = "service manager timed out";

    // 1. macOS: changed plist -> first install timeout saves serviceConfigChanged: true ->
    //    handleDaemonRestart during same timeout does 0 signals & 0 service actions ->
    //    second install retry (plist now matches disk) STILL preserves serviceConfigChanged: true!
    const macHome = makeTempDir("hq2-r18-p3-mac-timeout-");
    const macHq2Home = join(macHome, ".hq2");
    mkdirSync(macHq2Home, { recursive: true });
    const plistPath = join(macHome, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Bin: join(macHome, "old", "hq2"), hq2Home: macHq2Home, homeDir: macHome }),
      "utf8",
    );

    const macSignals: string[] = [];
    const macActions: string[] = [];
    const runMacInstall = () =>
      installBootPersistence({
        homeDir: macHome,
        hq2Home: macHq2Home,
        hq2Bin: join(macHome, "new", "hq2"),
        platform: "darwin",
        uid: 501,
        buildId: "build-p3",
        detectRunningDaemon: () => ({ alive: true, pid }),
        probeSocket: async () => ({ healthy: true, pid, sandboxBlocked: false }),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid,
          buildId: "build-p3",
          workingSessionsCount: 0,
        }),
        classifyPid: () => "hq2d",
        signalPid: (_p, sig) => macSignals.push(sig),
        isPidAlive: () => false,
        execFile: async (_file, args) => {
          if (args[0] === "print") {
            throw Object.assign(new Error(queryFailure), { code: "ETIMEDOUT", stderr: queryFailure });
          }
          macActions.push(args.join(" "));
          return { stdout: "", stderr: "" };
        },
      });

    const firstMac = await runMacInstall();
    expect(firstMac.activated).toBe(false);
    expect(firstMac.skippedRestartReason).toBe("unverified_daemon");
    expect(readPendingUpgradeNotice(macHq2Home)?.serviceConfigChanged).toBe(true);
    expect(macSignals).toEqual([]);
    expect(macActions).toEqual([]);

    await expect(
      handleDaemonRestart([], {
        homeDir: macHome,
        hq2Home: macHq2Home,
        platform: "darwin",
        getuid: () => 501,
        readPid: () => ({ alive: true, pid, sandboxBlocked: false }),
        classifyPid: () => "hq2d",
        isPidHq2Daemon: () => true,
        probeSocket: async () => ({ healthy: true, pid, sandboxBlocked: false }),
        inspectRunningDaemon: async () => ({
          alive: true,
          pid,
          buildId: "build-p3",
          workingSessionsCount: 0,
        }),
        signalPid: (_p, sig) => macSignals.push(sig),
        isPidAlive: () => false,
        timeoutMs: 50,
        pollIntervalMs: 5,
        unmanagedExitTimeoutMs: 50,
        runCmd: (_cmd, args) => {
          if (args[0] === "print") return { status: 1, stdout: "", stderr: queryFailure };
          macActions.push(args.join(" "));
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/could not check launchd service ownership.*service manager timed out/i);
    expect(macSignals).toEqual([]);
    expect(macActions).toEqual([]);

    // Repeat install while plist already matches disk -> MUST retain serviceConfigChanged: true
    await runMacInstall();
    expect(readPendingUpgradeNotice(macHq2Home)?.serviceConfigChanged).toBe(true);
    expect(macSignals).toEqual([]);
    expect(macActions).toEqual([]);

    // 2. Linux: repeat install during show-environment / is-active timeout ALSO preserves serviceConfigChanged: true
    const linuxHome = makeTempDir("hq2-r18-p3-linux-timeout-");
    const linuxHq2Home = join(linuxHome, ".hq2");
    mkdirSync(linuxHq2Home, { recursive: true });
    const unitPath = join(linuxHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUnit({ hq2Bin: join(linuxHome, "old", "hq2"), homeDir: linuxHome }),
      "utf8",
    );
    const runLinuxInstall = () =>
      installBootPersistence({
        homeDir: linuxHome,
        hq2Home: linuxHq2Home,
        hq2Bin: join(linuxHome, "new", "hq2"),
        platform: "linux",
        username: "tester",
        buildId: "build-p3",
        detectRunningDaemon: () => ({ alive: true, pid }),
        probeSocket: async () => ({ healthy: true, pid, sandboxBlocked: false }),
        classifyPid: () => "hq2d",
        execFile: async (_file, args) => {
          if (args.includes("is-active")) {
            throw Object.assign(new Error(queryFailure), { code: "ETIMEDOUT", stderr: queryFailure });
          }
          return { stdout: "", stderr: "" };
        },
      });
    await runLinuxInstall();
    expect(readPendingUpgradeNotice(linuxHq2Home)?.serviceConfigChanged).toBe(true);
    await runLinuxInstall();
    expect(readPendingUpgradeNotice(linuxHq2Home)?.serviceConfigChanged).toBe(true);
  });

  it("Pass 3 (A104@2 #2 & Fable #207): legacy enabled Linux unit on restricted PATH spawns 0 daemons (no doctor stale-unit hint), while unenabled WSL unit with isSystemdBooted=false spawns on demand and warns in doctor", async () => {
    // 1. Legacy enabled Linux unit (`default.target.wants/hq2d.service`) on a restricted PATH lacking `systemctl`
    const legacyHome = makeTempDir("hq2-r18-p3-legacy-enabled-");
    const legacyHq2Home = join(legacyHome, ".hq2");
    mkdirSync(legacyHq2Home, { recursive: true });
    const legacyUnitPath = join(legacyHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    const wantsDir = join(dirname(legacyUnitPath), "default.target.wants");
    mkdirSync(wantsDir, { recursive: true });
    writeFileSync(
      legacyUnitPath,
      renderSystemdUnit({ hq2Bin: join(legacyHome, "bin", "hq2"), homeDir: legacyHome }),
      "utf8",
    );
    symlinkSync("../hq2d.service", join(wantsDir, LINUX_SYSTEMD_UNIT_NAME));

    const emptyPathDir = makeTempDir("hq2-r18-p3-empty-path-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyPathDir;
    try {
      const legacyInspect = await inspectEndpointSupervisor({
        hq2Home: legacyHq2Home,
        socketPath: join(legacyHq2Home, "hq2d.sock"),
        platform: "linux",
        homeDir: legacyHome,
        env: {},
      });
      expect(legacyInspect).toMatchObject({
        kind: "manager_query_failed",
        manager: "systemd",
        errorCode: "ENOENT",
        unitEnabledOnDisk: true,
      });

      // Doctor MUST NOT suggest deleting an enabled unit as a stale/unactivated unit!
      const legacyDiag: Record<string, unknown> = { daemonPid: 3210, hostAlias: "local" };
      enrichDiagnosticsWithServiceManager(legacyDiag, legacyInspect, { socketPid: 3210 });
      expect(legacyDiag.serviceManagerState).toBe("query_failed");
      expect(legacyDiag.serviceManagerMismatch).toBe(true);
      expect(legacyDiag.serviceManagerStaleUnitWarning).toBeUndefined();

      // BOTH Hq2Client.connect() AND connectOrStartDaemonSocket() MUST spawn 0 daemons!
      const legacySpawnSpy = vi.fn();
      const legacyHooks: DaemonSupervisorHooks = {
        platform: "linux",
        homeDir: legacyHome,
        env: {},
        managedWaitTimeoutMs: 60,
        spawnDaemon: legacySpawnSpy,
      };
      const legacyClient = new Hq2Client({
        hq2Home: legacyHq2Home,
        autoStart: true,
        connectTimeoutMs: 60,
        supervisor: legacyHooks,
      });
      cleanups.push(() => legacyClient.close());
      await expect(legacyClient.connect()).rejects.toThrow(/service manager \(systemd\) isn't reachable/i);
      await expect(
        connectOrStartDaemonSocket({
          hq2Home: legacyHq2Home,
          autoStart: true,
          connectTimeoutMs: 60,
          supervisor: legacyHooks,
        }),
      ).rejects.toThrow(/service manager \(systemd\) isn't reachable/i);
      expect(legacySpawnSpy).not.toHaveBeenCalled();
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }

    // 2. Legacy unenabled WSL unit (no `default.target.wants/hq2d.service`, no `boot.json`) with `isSystemdBooted: () => false`
    const wslHome = makeTempDir("hq2-r18-p3-wsl-unbooted-");
    const wslHq2Home = join(wslHome, ".hq2");
    mkdirSync(wslHq2Home, { recursive: true });
    const wslUnitPath = join(wslHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(wslUnitPath), { recursive: true });
    writeFileSync(
      wslUnitPath,
      renderSystemdUnit({ hq2Bin: join(wslHome, "bin", "hq2"), homeDir: wslHome }),
      "utf8",
    );

    const wslBusFailExec = async () => {
      throw Object.assign(new Error("System has not been booted with systemd as init system (PID 1)."), {
        stderr: "System has not been booted with systemd as init system (PID 1).",
      });
    };
    const wslInspect = await inspectEndpointSupervisor({
      hq2Home: wslHq2Home,
      socketPath: join(wslHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: wslHome,
      env: {},
      execFile: wslBusFailExec,
      isSystemdBooted: () => false,
    });
    expect(wslInspect).toMatchObject({
      kind: "manager_query_failed",
      manager: "systemd",
      unitEnabledOnDisk: false,
      systemdBooted: false,
    });

    // Doctor warns about unactivated stale unit
    const wslDiag: Record<string, unknown> = { daemonPid: 4321, hostAlias: "local" };
    enrichDiagnosticsWithServiceManager(wslDiag, wslInspect, { socketPid: 4321 });
    expect(wslDiag.serviceManagerState).toBe("stale_unit");
    expect(String(wslDiag.serviceManagerStaleUnitWarning ?? "")).toContain(wslUnitPath);

    // BOTH Hq2Client.connect() AND connectOrStartDaemonSocket() spawn on demand!
    let wslClientSpawns = 0;
    const wslClient = new Hq2Client({
      hq2Home: wslHq2Home,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir: wslHome,
        env: {},
        execFile: wslBusFailExec,
        isSystemdBooted: () => false,
        spawnDaemon: ({ hq2Home: targetHome }) => {
          wslClientSpawns += 1;
          const d = new Hq2Daemon({
            hq2Home: targetHome,
            homeDir: wslHome,
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        },
      },
    });
    cleanups.push(() => wslClient.close());
    await wslClient.connect();
    expect(wslClientSpawns).toBe(1);

    // Separate unenabled WSL home for connectOrStartDaemonSocket()
    const wslHome2 = makeTempDir("hq2-r18-p3-wsl-sock-");
    const wslHq2Home2 = join(wslHome2, ".hq2");
    mkdirSync(wslHq2Home2, { recursive: true });
    const wslUnitPath2 = join(wslHome2, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    mkdirSync(dirname(wslUnitPath2), { recursive: true });
    writeFileSync(
      wslUnitPath2,
      renderSystemdUnit({ hq2Bin: join(wslHome2, "bin", "hq2"), homeDir: wslHome2 }),
      "utf8",
    );
    let wslSockSpawns = 0;
    const wslConn = await connectOrStartDaemonSocket({
      hq2Home: wslHq2Home2,
      autoStart: true,
      connectTimeoutMs: 2_000,
      supervisor: {
        platform: "linux",
        homeDir: wslHome2,
        env: {},
        execFile: wslBusFailExec,
        isSystemdBooted: () => false,
        spawnDaemon: ({ hq2Home: targetHome }) => {
          wslSockSpawns += 1;
          const d = new Hq2Daemon({
            hq2Home: targetHome,
            homeDir: wslHome2,
            tmux: makeFakeTmux(),
            enableBoardPolling: false,
            enablePlugins: false,
            installGlobalHooks: false,
            watchdogIntervalMs: 60_000,
            harnessRefreshIntervalMs: 0,
          });
          cleanups.push(() => d.shutdown());
          void d.start({ listenSocket: true });
        },
      },
    });
    wslConn.socket.destroy();
    wslConn.socket.unref?.();
    expect(wslSockSpawns).toBe(1);
  });

  it("Pass 5 (A104@4 #1 & #2): promoting Linux on_demand -> enabled systemd retires on_demand & gives enablement link precedence, and macOS LaunchAgent missing launchctl never spawns or suggests removal", async () => {
    // 1. Linux promotion: initial on-demand install -> later systemd enable --now before socket ready
    const linuxHome = makeTempDir("hq2-r18-p5-promote-");
    const linuxHq2Home = join(linuxHome, ".hq2");
    mkdirSync(linuxHq2Home, { recursive: true });
    const unitPath = join(linuxHome, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    const installOpts = {
      homeDir: linuxHome,
      hq2Home: linuxHq2Home,
      hq2Bin: join(linuxHome, "bin", "hq2"),
      platform: "linux" as const,
      username: "tester",
      detectRunningDaemon: () => ({ alive: false, pid: null }),
      probeSocket: async () => ({ healthy: false, pid: null, sandboxBlocked: false }),
    };

    const first = await installBootPersistence({
      ...installOpts,
      execFile: async () => {
        throw new Error("Failed to connect to bus: No medium found");
      },
    });
    expect(first.skipped).toBe(true);
    expect(readBootOwnershipMarker(linuxHq2Home)?.mode).toBe("on_demand");

    const later = await installBootPersistence({
      ...installOpts,
      execFile: async (file, args) => {
        if (args.includes("is-active")) {
          throw Object.assign(new Error("inactive"), { code: 3, stdout: "inactive" });
        }
        if (args.includes("enable") && args.includes("--now")) {
          const wantsDir = join(dirname(unitPath), "default.target.wants");
          mkdirSync(wantsDir, { recursive: true });
          symlinkSync("../hq2d.service", join(wantsDir, LINUX_SYSTEMD_UNIT_NAME));
        }
        return { stdout: file === "loginctl" ? "yes\n" : "", stderr: "" };
      },
    });
    expect(later.activated).toBe(true);
    // Stale on_demand marker retired immediately; managed/confirmedAt stays unset until PID match is verified
    expect(readBootOwnershipMarker(linuxHq2Home)).toBeNull();

    // Even if a crash left a stale on_demand marker alongside default.target.wants, filesystem enablement link MUST win!
    writeBootOwnershipMarker(linuxHq2Home, {
      mode: "on_demand",
      updatedAt: new Date().toISOString(),
    });
    const enoentExec = async () => {
      throw Object.assign(new Error("service client missing from this shell PATH"), {
        code: "ENOENT",
      });
    };
    const linuxSup = await inspectEndpointSupervisor({
      hq2Home: linuxHq2Home,
      socketPath: join(linuxHq2Home, "hq2d.sock"),
      platform: "linux",
      homeDir: linuxHome,
      execFile: enoentExec,
      isSystemdBooted: () => true,
    });
    expect(linuxSup).toMatchObject({
      kind: "manager_query_failed",
      manager: "systemd",
      unitEnabledOnDisk: true,
    });
    const linuxDiag: Record<string, unknown> = {};
    enrichDiagnosticsWithServiceManager(linuxDiag, linuxSup, {
      hq2Home: linuxHq2Home,
      socketPid: null,
    });
    expect(linuxDiag.serviceManagerState).toBe("query_failed");
    expect(linuxDiag.serviceManagerStaleUnitWarning).toBeUndefined();

    const linuxSpawnSpy = vi.fn();
    const linuxHooks: DaemonSupervisorHooks = {
      platform: "linux",
      homeDir: linuxHome,
      execFile: enoentExec,
      isSystemdBooted: () => true,
      managedWaitTimeoutMs: 50,
      spawnDaemon: linuxSpawnSpy,
    };
    const linuxClient = new Hq2Client({
      hq2Home: linuxHq2Home,
      autoStart: true,
      connectTimeoutMs: 60,
      supervisor: linuxHooks,
    });
    cleanups.push(() => linuxClient.close());
    await expect(linuxClient.connect()).rejects.toThrow(/service manager \(systemd\) isn't reachable/i);
    await expect(
      connectOrStartDaemonSocket({
        hq2Home: linuxHq2Home,
        autoStart: true,
        connectTimeoutMs: 60,
        supervisor: linuxHooks,
      }),
    ).rejects.toThrow(/service manager \(systemd\) isn't reachable/i);
    expect(linuxSpawnSpy).not.toHaveBeenCalled();

    // 2. macOS legacy LaunchAgent queried from a restricted shell missing `launchctl` (ENOENT):
    //    0 detached spawns on BOTH client paths and doctor MUST NOT mark stale_unit or suggest removing plist!
    const macHome = makeTempDir("hq2-r18-p5-mac-enoent-");
    const macHq2Home = join(macHome, ".hq2");
    mkdirSync(macHq2Home, { recursive: true });
    const plistPath = join(macHome, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(
      plistPath,
      renderLaunchdPlist({ hq2Home: macHq2Home, homeDir: macHome, hq2Bin: join(macHome, "bin", "hq2") }),
      "utf8",
    );
    const macSup = await inspectEndpointSupervisor({
      hq2Home: macHq2Home,
      socketPath: join(macHq2Home, "hq2d.sock"),
      platform: "darwin",
      homeDir: macHome,
      uid: 501,
      execFile: enoentExec,
    });
    expect(macSup).toMatchObject({
      kind: "manager_query_failed",
      manager: "launchd",
      errorCode: "ENOENT",
    });
    const macDiag: Record<string, unknown> = {};
    enrichDiagnosticsWithServiceManager(macDiag, macSup, {
      hq2Home: macHq2Home,
      socketPid: null,
    });
    expect(macDiag.serviceManagerState).toBe("query_failed");
    expect(macDiag.serviceManagerMismatch).toBe(true);
    expect(macDiag.serviceManagerStaleUnitWarning).toBeUndefined();

    const macSpawnSpy = vi.fn();
    const macHooks: DaemonSupervisorHooks = {
      platform: "darwin",
      homeDir: macHome,
      uid: 501,
      execFile: enoentExec,
      managedWaitTimeoutMs: 50,
      spawnDaemon: macSpawnSpy,
    };
    const macClient = new Hq2Client({
      hq2Home: macHq2Home,
      autoStart: true,
      connectTimeoutMs: 60,
      supervisor: macHooks,
    });
    cleanups.push(() => macClient.close());
    await expect(macClient.connect()).rejects.toThrow(/service manager \(launchd\) isn't reachable/i);
    await expect(
      connectOrStartDaemonSocket({
        hq2Home: macHq2Home,
        autoStart: true,
        connectTimeoutMs: 60,
        supervisor: macHooks,
      }),
    ).rejects.toThrow(/service manager \(launchd\) isn't reachable/i);
    expect(macSpawnSpy).not.toHaveBeenCalled();
  });
});
