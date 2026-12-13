import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  diagnoseDoctorConnectFailure,
  formatDaemonConnectFailureDiagnosis,
  formatMissingLocalBoardChannelError,
  handleBoard,
} from "../src/cli/index.js";
import { runPageCli } from "../src/cli/page.js";
import {
  installBootPersistence,
  MACOS_LAUNCH_AGENT_LABEL,
  readBootOwnershipMarker,
  type EndpointSupervisorInspection,
} from "../src/daemon/boot.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import {
  connectOrStartDaemonSocket,
  detectMacPreLoginGuiDomain,
  formatMacPreLoginHint,
  Hq2Client,
  isMacPreLoginGuiDomainError,
} from "../src/daemon/client.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type { AgentSession, DaemonSnapshot, Team } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";

const cleanups: Array<() => Promise<void> | void> = [];
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HQ2_") && key !== "HQ2_TMUX_SOCKET") delete process.env[key];
  }
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

function makeTempDir(prefix = "hq2-batch-h-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function makeFakeTmux(liveSessions: string[] = []): TmuxController {
  return {
    listSessions: async () =>
      liveSessions.map((name) => ({ name, attachedClients: 0, paneDead: false })),
    hasSession: async (name: string) => liveSessions.includes(name),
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
}

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 4242,
    hostAlias: "local",
    sessions: [],
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
    harnesses: [],
    boardConfigured: false,
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    ...overrides,
  } as DaemonSnapshot;
}

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "team-foo",
    name: "foo",
    boardChannel: "hq/foo",
    cwd: "/tmp",
    createdAt: new Date().toISOString(),
    ...overrides,
  } as Team;
}

// ---------------------------------------------------------------------------
// R-marker: fresh activate writes managed boot.json once the new daemon is verified
// ---------------------------------------------------------------------------

describe("R-marker: installBootPersistence writes managed boot.json on fresh activate", () => {
  const SUPERVISOR_PID = 55_555;

  function setup() {
    const homeDir = makeTempDir("hq2-h-rmarker-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const hq2Bin = join(homeDir, "bin", "hq2");
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
    return { homeDir, hq2Home, hq2Bin, plistPath };
  }

  function managedInspection(plistPath: string, active: boolean): EndpointSupervisorInspection {
    return {
      kind: "managed",
      manager: "launchd",
      serviceId: MACOS_LAUNCH_AGENT_LABEL,
      serviceTarget: `gui/501/${MACOS_LAUNCH_AGENT_LABEL}`,
      serviceFilePath: plistPath,
      loaded: true,
      enabled: true,
      active,
      state: active ? "running" : "waiting",
      pid: active ? SUPERVISOR_PID : null,
    };
  }

  const freshMacExec = (loads: string[][]) => async (file: string, args: string[]) => {
    if (file === "launchctl" && args[0] === "print") {
      throw Object.assign(new Error("Could not find service"), { code: 113 });
    }
    if (file === "launchctl") loads.push(args);
    return { stdout: "", stderr: "" };
  };

  it("polls until the socket handshake PID matches the supervisor PID, then writes the marker once", async () => {
    const { homeDir, hq2Home, hq2Bin, plistPath } = setup();
    let probes = 0;
    let inspections = 0;
    const loads: string[][] = [];
    const started = Date.now();
    const result = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
      probeSocket: async () => {
        probes += 1;
        // Socket binds on the third poll
        return probes >= 3
          ? { healthy: true, pid: SUPERVISOR_PID, sandboxBlocked: false }
          : { healthy: false, pid: null, sandboxBlocked: false };
      },
      inspectSupervisor: async () => {
        inspections += 1;
        return managedInspection(plistPath, true);
      },
      markerBackfillTimeoutMs: 1_000,
      execFile: freshMacExec(loads),
    });
    const elapsed = Date.now() - started;

    expect(result.activated).toBe(true);
    expect(loads.some((a) => a[0] === "load")).toBe(true);
    expect(probes).toBe(3); // stops polling right after the marker is written
    expect(inspections).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
    const marker = readBootOwnershipMarker(hq2Home);
    expect(marker?.mode).toBe("managed");
    expect(marker && marker.mode === "managed" ? marker.manager : null).toBe("launchd");
    expect(marker && marker.mode === "managed" ? marker.serviceFilePath : null).toBe(plistPath);
    const confirmedAt = marker && marker.mode === "managed" ? marker.confirmedAt : undefined;
    expect(typeof confirmedAt).toBe("string");
    expect(Number.isNaN(Date.parse(confirmedAt!))).toBe(false);
  });

  it("keeps polling while the supervisor PID doesn't match yet, and never writes on a mismatch", async () => {
    const { homeDir, hq2Home, hq2Bin, plistPath } = setup();
    let probes = 0;
    await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
      probeSocket: async () => {
        probes += 1;
        return { healthy: true, pid: 77_777, sandboxBlocked: false };
      },
      inspectSupervisor: async () => managedInspection(plistPath, true),
      markerBackfillTimeoutMs: 250,
      execFile: freshMacExec([]),
    });
    expect(probes).toBeGreaterThan(1);
    expect(readBootOwnershipMarker(hq2Home)).toBeNull();
  });

  it("with an injected probeSocket and no markerBackfillTimeoutMs, checks once and leaves marker null when the socket is down", async () => {
    const { homeDir, hq2Home, hq2Bin, plistPath } = setup();
    let probes = 0;
    const started = Date.now();
    const result = await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
      probeSocket: async () => {
        probes += 1;
        return { healthy: false, pid: null, sandboxBlocked: false };
      },
      inspectSupervisor: async () => managedInspection(plistPath, true),
      execFile: freshMacExec([]),
    });
    expect(result.activated).toBe(true);
    expect(probes).toBe(1);
    expect(Date.now() - started).toBeLessThan(500);
    expect(readBootOwnershipMarker(hq2Home)).toBeNull();
  });

  it("gives up after the window when the socket never binds (no marker, no hang)", async () => {
    const { homeDir, hq2Home, hq2Bin, plistPath } = setup();
    let probes = 0;
    const started = Date.now();
    await installBootPersistence({
      hq2Bin,
      hq2Home,
      homeDir,
      platform: "darwin",
      uid: 501,
      detectRunningDaemon: () => ({ pid: null, alive: false }),
      probeSocket: async () => {
        probes += 1;
        return { healthy: false, pid: null, sandboxBlocked: false };
      },
      inspectSupervisor: async () => managedInspection(plistPath, false),
      markerBackfillTimeoutMs: 300,
      execFile: freshMacExec([]),
    });
    const elapsed = Date.now() - started;
    expect(probes).toBeGreaterThanOrEqual(2);
    expect(probes).toBeLessThanOrEqual(6);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(1_500);
    expect(readBootOwnershipMarker(hq2Home)).toBeNull();
  });

  it("also backfills on Linux fresh `enable --now` once the systemd MainPID answers the socket", async () => {
    const homeDir = makeTempDir("hq2-h-rmarker-linux-");
    const hq2Home = join(homeDir, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    const unitPath = join(homeDir, ".config", "systemd", "user", "hq2d.service");
    let probes = 0;
    await installBootPersistence({
      hq2Bin: join(homeDir, "bin", "hq2"),
      hq2Home,
      homeDir,
      platform: "linux",
      username: "tester",
      detectRunningDaemon: () => ({ pid: null, alive: false }),
      probeSocket: async () => {
        probes += 1;
        return probes >= 2
          ? { healthy: true, pid: SUPERVISOR_PID, sandboxBlocked: false }
          : { healthy: false, pid: null, sandboxBlocked: false };
      },
      inspectSupervisor: async () => ({
        kind: "managed",
        manager: "systemd",
        serviceId: "hq2d.service",
        serviceTarget: "hq2d.service",
        serviceFilePath: unitPath,
        loaded: true,
        enabled: true,
        active: true,
        state: "active",
        pid: SUPERVISOR_PID,
      }),
      markerBackfillTimeoutMs: 1_000,
      execFile: async (file, args) => {
        if (file === "systemctl" && args.includes("is-active")) {
          throw Object.assign(new Error("inactive"), { code: 3, stdout: "inactive" });
        }
        if (file === "loginctl") return { stdout: "yes\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    const marker = readBootOwnershipMarker(hq2Home);
    expect(marker?.mode).toBe("managed");
    expect(marker && marker.mode === "managed" ? marker.manager : null).toBe("systemd");
    expect(typeof (marker && marker.mode === "managed" ? marker.confirmedAt : undefined)).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// N2: macOS pre-login (no gui/<uid> domain yet) hint
// ---------------------------------------------------------------------------

describe("N2: macOS pre-login launchd GUI domain hint", () => {
  it("detects the pre-login launchctl error shapes and ignores unrelated failures", () => {
    for (const text of [
      "Bad request.\nCould not find domain for: gui/501",
      "Domain does not support specified action",
      "Bootstrap failed: 125: Domain does not support specified action",
      "launchctl print gui/501: No such process",
    ]) {
      expect(isMacPreLoginGuiDomainError(text)).toBe(true);
    }
    for (const text of [
      "",
      undefined,
      null,
      "Could not find service \"dev.expect2.hq2d\" in domain for port",
      "spawnSync launchctl ETIMEDOUT",
      "kill: No such process",
      "Bootstrap failed: 5: Input/output error",
    ]) {
      expect(isMacPreLoginGuiDomainError(text)).toBe(false);
    }
  });

  it("formats the login hint without suggesting `hq2 restart`", () => {
    const hint = formatMacPreLoginHint(501);
    expect(hint).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(hint).not.toContain("hq2 restart");
    expect(formatMacPreLoginHint(null)).toContain("launchd gui/<uid> isn't active yet");
  });

  it("detectMacPreLoginGuiDomain probes `launchctl print gui/<uid>` only on macOS", async () => {
    const calls: string[][] = [];
    const preLogin = await detectMacPreLoginGuiDomain({
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        calls.push([file, ...args]);
        throw Object.assign(new Error("Command failed"), {
          stderr: "Bad request.\nCould not find domain for: gui/501\n",
        });
      },
    });
    expect(preLogin).toBe(501);
    expect(calls).toEqual([["launchctl", "print", "gui/501"]]);

    const loggedIn = await detectMacPreLoginGuiDomain({
      platform: "darwin",
      uid: 501,
      execFile: async () => ({ stdout: "gui/501 = {\n}\n", stderr: "" }),
    });
    expect(loggedIn).toBeNull();

    const otherFailure = await detectMacPreLoginGuiDomain({
      platform: "darwin",
      uid: 501,
      execFile: async () => {
        throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
      },
    });
    expect(otherFailure).toBeNull();

    const linuxExec = vi.fn(async () => ({ stdout: "", stderr: "" }));
    expect(await detectMacPreLoginGuiDomain({ platform: "linux", uid: 1000, execFile: linuxExec })).toBeNull();
    expect(linuxExec).not.toHaveBeenCalled();
  });

  function queryFailed(error: string): EndpointSupervisorInspection {
    return {
      kind: "manager_query_failed",
      manager: "launchd",
      serviceId: MACOS_LAUNCH_AGENT_LABEL,
      serviceFilePath: "/Users/tester/Library/LaunchAgents/dev.expect2.hq2d.plist",
      error,
    };
  }

  it("connectOrStartDaemonSocket: manager_query_failed pre-login error tells the user to log in at the Mac", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-client-");
    const spawnDaemon = vi.fn();
    const err = await connectOrStartDaemonSocket({
      hq2Home,
      autoStart: true,
      connectTimeoutMs: 50,
      supervisor: {
        platform: "darwin",
        uid: 501,
        managedWaitTimeoutMs: 30,
        inspectSupervisor: async () =>
          queryFailed("Bad request.\nCould not find domain for: gui/501"),
        spawnDaemon,
      },
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(err!.message).not.toContain("hq2 restart");
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it("Hq2Client.connect: same pre-login hint; non-pre-login query failures keep the existing wording", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-hq2client-");
    const preLoginClient = new Hq2Client({
      hq2Home,
      autoStart: true,
      autoReconnect: false,
      connectTimeoutMs: 50,
      supervisor: {
        platform: "darwin",
        uid: 501,
        managedWaitTimeoutMs: 30,
        inspectSupervisor: async () =>
          queryFailed("Bootstrap failed: 125: Domain does not support specified action"),
        spawnDaemon: () => {
          throw new Error("must not spawn");
        },
      },
    });
    cleanups.push(() => preLoginClient.close());
    const preLoginErr = await preLoginClient.connect().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(preLoginErr?.message).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(preLoginErr?.message).not.toContain("hq2 restart");

    const timeoutClient = new Hq2Client({
      hq2Home,
      autoStart: true,
      autoReconnect: false,
      connectTimeoutMs: 50,
      supervisor: {
        platform: "darwin",
        uid: 501,
        managedWaitTimeoutMs: 30,
        inspectSupervisor: async () => queryFailed("spawnSync launchctl ETIMEDOUT"),
        spawnDaemon: () => {
          throw new Error("must not spawn");
        },
      },
    });
    cleanups.push(() => timeoutClient.close());
    const timeoutErr = await timeoutClient.connect().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(timeoutErr?.message).toContain("isn't reachable from this shell");
    expect(timeoutErr?.message).toContain("hq2 restart");
    expect(timeoutErr?.message).not.toContain("log in at the Mac");
  });

  it("managed LaunchAgent whose bootstrap fails pre-login appends the login hint to the nudge failure", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-nudge-");
    const err = await connectOrStartDaemonSocket({
      hq2Home,
      autoStart: true,
      connectTimeoutMs: 50,
      supervisor: {
        platform: "darwin",
        uid: 501,
        managedWaitTimeoutMs: 30,
        inspectSupervisor: async () => ({
          kind: "managed",
          manager: "launchd",
          serviceId: MACOS_LAUNCH_AGENT_LABEL,
          serviceTarget: `gui/501/${MACOS_LAUNCH_AGENT_LABEL}`,
          serviceFilePath: "/Users/tester/Library/LaunchAgents/dev.expect2.hq2d.plist",
          loaded: false,
          enabled: true,
          active: false,
          state: "unloaded",
          pid: null,
        }),
        nudgeSupervisor: async () => ({
          ok: false,
          error: "Bootstrap failed: 125: Domain does not support specified action",
        }),
      },
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("supervisor nudge failed");
    expect(err?.message).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(err?.message).not.toContain("hq2 restart");
  });

  function connRefused(): Error {
    return Object.assign(new Error("connect ECONNREFUSED /tmp/hq2d.sock"), { code: "ECONNREFUSED" });
  }

  it("doctor: pre-login Mac replaces the `hq2 restart` hint with the login hint", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-doctor-");
    const execCalls: string[][] = [];
    const diagnosis = await diagnoseDoctorConnectFailure(connRefused(), {
      hq2Home,
      platform: "darwin",
      uid: 501,
      execFile: async (file, args) => {
        execCalls.push([file, ...args]);
        throw Object.assign(new Error("Command failed"), {
          stderr: "Bad request.\nCould not find domain for: gui/501\n",
        });
      },
    });
    expect(execCalls).toEqual([["launchctl", "print", "gui/501"]]);
    expect(diagnosis).toContain("hq2d is not running at");
    expect(diagnosis).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(diagnosis).not.toContain("hq2 restart");
  });

  it("doctor: stale dead pidfile pre-login still avoids `hq2 restart`", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-doctor-stale-");
    writeFileSync(join(hq2Home, "hq2d.pid"), "999999\n", "utf8");
    const diagnosis = await diagnoseDoctorConnectFailure(connRefused(), {
      hq2Home,
      platform: "darwin",
      uid: 501,
      inspectPid: () => ({ pid: 999_999, alive: false, sandboxBlocked: false }),
      execFile: async () => {
        throw Object.assign(new Error("Command failed"), { stderr: "Could not find domain for: gui/501" });
      },
    });
    expect(diagnosis).toContain("log in at the Mac (launchd gui/501 isn't active yet)");
    expect(diagnosis).toContain("hq2d.pid can be removed");
    expect(diagnosis).not.toContain("hq2 restart");
  });

  it("doctor: logged-in Mac and Linux keep the existing `hq2 restart` wording", async () => {
    const hq2Home = makeTempDir("hq2-h-n2-doctor-normal-");
    const loggedIn = await diagnoseDoctorConnectFailure(connRefused(), {
      hq2Home,
      platform: "darwin",
      uid: 501,
      execFile: async () => ({ stdout: "gui/501 = {\n}\n", stderr: "" }),
    });
    expect(loggedIn).toBe(`hq2d is not running at ${join(hq2Home, "hq2d.sock")}. Run hq2 or hq2 restart to start it.`);
    expect(loggedIn).toBe(formatDaemonConnectFailureDiagnosis(connRefused(), { hq2Home }));

    const linuxExec = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const linux = await diagnoseDoctorConnectFailure(connRefused(), {
      hq2Home,
      platform: "linux",
      uid: 1000,
      execFile: linuxExec,
    });
    expect(linux).toContain("Run hq2 or hq2 restart to start it.");
    expect(linuxExec).not.toHaveBeenCalled();

    // Non-socket errors are untouched and never probe launchctl
    const darwinExec = vi.fn(async () => ({ stdout: "", stderr: "" }));
    expect(
      await diagnoseDoctorConnectFailure(new Error("Unknown RPC method daemon.diag"), {
        hq2Home,
        platform: "darwin",
        uid: 501,
        execFile: darwinExec,
      }),
    ).toBeNull();
    expect(darwinExec).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// N3: local-only `board read <channel>` parity and `page run` positional clarity
// ---------------------------------------------------------------------------

describe("N3: local-only `hq2 board read <channel>` errors like `board post` on unknown channels", () => {
  it("formatMissingLocalBoardChannelError matches team/group channels, names, ids and skips explicit refs", () => {
    const snap = makeSnapshot({
      teams: [makeTeam()],
      workspace: {
        ...createEmptyWorkspaceState(),
        groups: [
          {
            id: "grp_1",
            name: "ops-sync",
            boardChannel: "hq/ops-sync-1",
          } as never,
        ],
      },
    });
    for (const ch of ["hq/foo", "foo", "team-foo", "hq/ops-sync-1", "ops-sync", "grp_1", "team:whatever", "group:x", "standalone:abc"]) {
      expect(formatMissingLocalBoardChannelError(snap, ch)).toBeNull();
    }
    const msg = formatMissingLocalBoardChannelError(snap, "nonexistent-ch");
    expect(msg).toBe(
      'No local team or group matches channel "nonexistent-ch" (Vercel Board is not configured). Available local channels: #hq/foo, #hq/ops-sync-1.',
    );
    // Board configured => never a local-channel error
    expect(formatMissingLocalBoardChannelError({ ...snap, boardConfigured: true }, "nonexistent-ch")).toBeNull();
    expect(formatMissingLocalBoardChannelError({ ...snap, boardStatus: "acme/board" }, "nonexistent-ch")).toBeNull();
    // No teams/groups => setup hint
    expect(formatMissingLocalBoardChannelError(makeSnapshot(), "x")).toContain("hq2 team start <name>");
  });

  it("handleBoard read: unknown channel rejects with the clear message; known-but-empty channel still prints", async () => {
    const snap = makeSnapshot({ teams: [makeTeam()] });
    const calls: string[] = [];
    const client = {
      call: async (method: string) => {
        calls.push(method);
        if (method === "board.listThreads") return [];
        throw new Error(`unexpected ${method}`);
      },
      snapshot: async () => snap,
    } as unknown as Hq2Client;
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    cleanups.push(() => logSpy.mockRestore());

    await expect(handleBoard(client, ["read", "nonexistent-ch"])).rejects.toThrow(
      'No local team or group matches channel "nonexistent-ch" (Vercel Board is not configured). Available local channels: #hq/foo.',
    );
    await expect(handleBoard(client, ["read", "#nonexistent-ch", "--json"])).rejects.toThrow(
      /No local team or group matches channel "nonexistent-ch"/,
    );
    expect(logs.join("\n")).not.toContain("No threads in #nonexistent-ch");

    logs.length = 0;
    await handleBoard(client, ["read", "foo"]);
    expect(logs.join("\n")).toContain("No threads in #foo.");

    // Board configured: the old "No threads" output is preserved
    const configuredClient = {
      call: async () => [],
      snapshot: async () => makeSnapshot({ boardConfigured: true, boardStatus: "acme/board" }),
    } as unknown as Hq2Client;
    logs.length = 0;
    await handleBoard(configuredClient, ["read", "anything"]);
    expect(logs.join("\n")).toContain("No threads in #anything.");
  });

  it("end to end against a local-only hq2d: `board read` matches `board post` for unknown channels", async () => {
    const hq2Home = makeTempDir("hq2-h-n3-");
    const team = makeTeam({ cwd: hq2Home });
    const agentSess = {
      id: "sess-foo-lead",
      name: "lead",
      teamId: team.id,
      boardProfile: "foo-lead",
      host: "local",
      harness: "claude",
      settings: {},
      cwd: hq2Home,
      tmuxSession: "hq2-sess-foo-lead",
      runtimeMode: "interactive",
      desiredState: "running",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    } as AgentSession;
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, teams: [team], sessions: [agentSess], hosts: [] }, null, 2),
      "utf8",
    );
    const vercelCalls: string[][] = [];
    const boardRouter = new BoardRouter({
      boardConfig: undefined,
      runner: async (_cmd, args) => {
        vercelCalls.push(args);
        throw new Error("spawn vercel ENOENT");
      },
      useDirectHttp: false,
    });
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(["hq2-sess-foo-lead"]),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: true });

    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    await client.connect();

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    cleanups.push(() => logSpy.mockRestore());

    const postErr = await handleBoard(client, ["post", "nonexistent-ch", "hello"]).then(
      () => null,
      (e: unknown) => e as Error,
    );
    const readErr = await handleBoard(client, ["read", "nonexistent-ch"]).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(postErr?.message).toMatch(/No local team or group matches channel "nonexistent-ch"/);
    expect(readErr?.message).toBe(postErr?.message);

    // Existing local channel still reads fine
    logs.length = 0;
    await handleBoard(client, ["post", "foo", "kickoff", "--json"]);
    logs.length = 0;
    await handleBoard(client, ["read", "foo", "--json"]);
    const threads = JSON.parse(logs.join("\n")) as Array<{ title: string }>;
    expect(threads.length).toBeGreaterThanOrEqual(1);
    expect(vercelCalls).toHaveLength(0);
  });
});

describe("N3: `hq2 page run` rejects positional code clearly", () => {
  it("throws a clear error with the --json-stdin example and --help pointer, without reading stdin", async () => {
    const stdinSpy = vi.fn(async () => '{"code":"return 1;"}');
    const client = { call: vi.fn(async () => ({ ok: true })) };
    const err = await runPageCli(["run", "return 6 * 7"], {
      stdinText: stdinSpy,
      stdinIsTTY: false,
      client: client as never,
      env: {},
      stdout: () => {},
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("does not accept positional code");
    expect(err!.message).toContain('"return 6 * 7"');
    expect(err!.message).toContain("| hq2 page run --json-stdin");
    expect(err!.message).toContain("run `hq2 page run --help` for usage");
    expect(stdinSpy).not.toHaveBeenCalled();
    expect(client.call).not.toHaveBeenCalled();

    // Positional code on an interactive TTY gets the same positional error (not the TTY one)
    await expect(
      runPageCli(["run", "return", "1"], { stdinText: stdinSpy, stdinIsTTY: true, env: {} }),
    ).rejects.toThrow(/does not accept positional code/);
  });

  it("--json-stdin path is unaffected", async () => {
    const out: string[] = [];
    const call = vi.fn(async (_method: string, params: Record<string, unknown>) => ({ ok: true, echo: params }));
    await runPageCli(["run", "--json-stdin"], {
      stdinText: async () => '{"threadId":"t1","code":"return 6 * 7;"}',
      stdinIsTTY: false,
      client: { call } as never,
      env: {},
      stdout: (line) => out.push(line),
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![0]).toBe("page.run");
    expect(call.mock.calls[0]![1]).toMatchObject({ threadId: "t1", code: "return 6 * 7;" });
    expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: true });
  });
});
