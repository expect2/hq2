import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enrichDiagnosticsWithBuildInfo,
  formatDaemonConnectFailureDiagnosis,
  handleBoard,
  handleDaemonRestart,
  handleTeam,
  printDiagnosticsSummary,
  runCli,
  waitForSupervisedDaemonReady,
} from "../src/cli/index.js";
import { runPageCli } from "../src/cli/page.js";
import { writePendingUpgradeNotice } from "../src/daemon/boot.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Client } from "../src/daemon/client.js";
import {
  classifyPidAsHq2Daemon,
  isHq2DaemonCommand,
  isPidHq2Daemon,
  parseDaemonCliArgs,
  runDaemonCli,
} from "../src/daemon/entry.js";
import {
  clearHarnessProbeCache,
  formatMissingHarnessError,
  HarnessRegistry,
  resolveHarnessBinary,
} from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { ensureHq2AgentSkills } from "../src/daemon/skill-install.js";
import { getTuiLogPath } from "../src/shared/logger.js";
import {
  isBenignTerminalCloseError,
  isBenignTuiTeardownLog,
  mount,
  useApp,
} from "../src/tui/session.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  BoardMessage,
  CreateSessionParams,
  DaemonEvent,
  DaemonSnapshot,
  HarnessProbeResult,
  Hq2DaemonState,
  Team,
  TeamAddMemberParams,
} from "../src/shared/protocol.js";
import { HQ2_DAEMON_HANDSHAKE_PREFIX } from "../src/shared/rpc-stdio.js";
import {
  createEmptyWorkspaceState,
  DEFAULT_POINT_PERSON_RANKING,
  teamConversationId,
} from "../src/shared/workspace.js";
import { AddTeammateModal } from "../src/tui/modals/AddTeammateModal.js";
import { NewTeamModal } from "../src/tui/modals/NewTeamModal.js";
import { SettingsModal } from "../src/tui/modals/SettingsModal.js";
import {
  buildActivityItems,
  formatDaemonBuildMismatchBanner,
  formatDeliveryStatusToast,
  isDaemonBuildMismatch,
} from "../src/tui/redesign/model.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = "hq2-batch-b-"): string {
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

function makeFakeTmux(
  sentLog?: Array<{ session: string; text: string }>,
  liveSessions: string[] = [],
): TmuxController {
  return {
    listSessions: async () =>
      liveSessions.map((name) => ({ name, attachedClients: 0, paneDead: false })),
    hasSession: async (name: string) => liveSessions.includes(name),
    createSession: async () => {},
    killSession: async () => {},
    sendText: async (session: string, text: string) => {
      sentLog?.push({ session, text });
    },
    sendKey: async () => {},
    capturePane: async () => "",
    setWaitingBanner: async () => {},
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    getPaneCurrentPath: async () => null,
    switchClient: async () => {},
  } as unknown as TmuxController;
}

function makeFakeHarnessProbes(installed: Array<"claude" | "codex" | "agy" | "grok">): HarnessProbeResult[] {
  const set = new Set(installed);
  return [
    {
      id: "claude",
      name: "Claude Code",
      available: set.has("claude"),
      binary: "claude",
      version: set.has("claude") ? "2.1.0" : undefined,
      installHint: "npm install -g @anthropic-ai/claude-code",
      source: "builtin",
    },
    {
      id: "codex",
      name: "Codex CLI",
      available: set.has("codex"),
      binary: "codex",
      version: set.has("codex") ? "0.40.0" : undefined,
      installHint: "npm install -g @openai/codex",
      source: "builtin",
    },
    {
      id: "agy",
      name: "Antigravity",
      available: set.has("agy"),
      binary: "agy",
      version: set.has("agy") ? "1.0.0" : undefined,
      installHint: "install Antigravity CLI (agy) and add it to PATH",
      source: "builtin",
    },
    {
      id: "grok",
      name: "Grok Build",
      available: set.has("grok"),
      binary: "grok",
      version: set.has("grok") ? "0.5.0" : undefined,
      installHint: "install Grok Build CLI (grok) and add it to PATH",
      source: "builtin",
    },
  ];
}

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    daemonPid: 4242,
    hostAlias: "local",
    sessions: [],
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
    harnesses: makeFakeHarnessProbes([]),
    boardConfigured: false,
    pluginViews: [],
    plugins: [],
    workspace: createEmptyWorkspaceState(),
    artifacts: [],
    assistant: {
      config: { enabled: false, codeEditPolicy: "ask" },
      state: "unconfigured",
      bugReportRepo: "expect2/hq2",
    },
    ...overrides,
  };
}

function makeTuiBackend(snapshot: DaemonSnapshot): {
  backend: WorkspaceRedesignBackend;
  refreshHarnesses: ReturnType<typeof vi.fn>;
  updateConfig: ReturnType<typeof vi.fn>;
  emit: (event: DaemonEvent) => void;
} {
  const listeners = new Set<(e: DaemonEvent) => void>();
  const refreshHarnesses = vi.fn(async () => snapshot.harnesses);
  const updateConfig = vi.fn(async () => snapshot);
  const backend: WorkspaceRedesignBackend = {
    getSnapshot: async () => snapshot,
    refreshHarnesses,
    subscribe: (fn: (event: DaemonEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    capturePane: async () => "",
    getTranscript: async (sessionId: string) => ({
      sessionId,
      items: [],
      hasMoreBefore: false,
      totalCount: 0,
    }),
    sendInput: async () => ({ delivered: true, steered: false, queued: false }),
    createSession: async () => {
      throw new Error("not implemented");
    },
    createTeam: async () => {
      throw new Error("not implemented");
    },
    updateConfig,
    stopSession: async () => {},
    startSession: async () => {},
    removeSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    removeTeam: async () => {},
    addTeamMember: async () => {
      throw new Error("not implemented");
    },
    discoverExternalSessions: async () => [],
    importSession: async () => {
      throw new Error("not implemented");
    },
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    postBoardMessage: async () => null,
    replyBoardThread: async () => null,
    addHost: async () => {},
    removeHost: async () => {},
    listPlugins: async () => [],
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    attachSession: async () => {},
    getAssistantTranscript: async () => ({
      sessionId: "asst",
      items: [],
      hasMoreBefore: false,
      totalCount: 0,
    }),
    sendAssistantMessage: async () => {
      throw new Error("not configured");
    },
    resetAssistant: async () => {},
    listLocalMessages: async () => [],
    sendLocalPost: async () => ({
      message: {
        id: "local_1",
        channel: "local",
        text: "",
        createdAt: new Date().toISOString(),
        by: { name: "you" },
      },
      deliveredSessionIds: [],
      steeredSessionIds: [],
      queuedSessionIds: [],
      stoppedTargetNames: [],
    }),
    setPointPerson: async () => createEmptyWorkspaceState(),
    createGroup: async () => createEmptyWorkspaceState(),
    removeGroup: async () => createEmptyWorkspaceState(),
    getWorkspace: async () => createEmptyWorkspaceState(),
    savePaneLayout: async () => createEmptyWorkspaceState(),
    markActivityRead: async () => createEmptyWorkspaceState(),
    listArtifacts: async () => [],
    getArtifact: async () => null,
    openArtifactInBrowser: async () => ({ ok: true }),
  } as unknown as WorkspaceRedesignBackend;
  return {
    backend,
    refreshHarnesses,
    updateConfig,
    emit: (e) => {
      for (const fn of listeners) fn(e);
    },
  };
}

function captureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk: Buffer | string) => {
    text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  return { stream, read: () => text };
}

describe("N1 — Safe `hq2 daemon` CLI flags & never kill a healthy running daemon", () => {
  it("parses --help / -h and rejects unknown flags before touching socket or PID", async () => {
    const home = makeTempDir("hq2-n1-flags-");
    const pidFile = join(home, "hq2d.pid");
    writeFileSync(pidFile, "999999\n", "utf8");

    expect(parseDaemonCliArgs(["--help"])).toMatchObject({ ok: true, help: true });
    expect(parseDaemonCliArgs(["-h"])).toMatchObject({ ok: true, help: true });
    expect(parseDaemonCliArgs(["--replace", "--host-alias", "mini"])).toMatchObject({
      ok: true,
      replace: true,
      hostAlias: "mini",
    });
    expect(parseDaemonCliArgs(["--bogus"])).toMatchObject({
      ok: false,
      error: "Unknown flag: --bogus",
    });

    const outHelp = captureStream();
    const errHelp = captureStream();
    const helpRes = await runDaemonCli(["--help"], {
      hq2Home: home,
      stdout: outHelp.stream,
      stderr: errHelp.stream,
      setProcessExitCode: false,
    });
    expect(helpRes.exitCode).toBe(0);
    expect(outHelp.read()).toContain("hq2 daemon");
    expect(outHelp.read()).toContain("--replace");
    expect(errHelp.read()).toBe("");
    // Untouched PID file & no socket created
    expect(readFileSync(pidFile, "utf8")).toBe("999999\n");
    expect(existsSync(join(home, "hq2d.sock"))).toBe(false);

    const outBad = captureStream();
    const errBad = captureStream();
    const badRes = await runDaemonCli(["--definitely-unknown"], {
      hq2Home: home,
      stdout: outBad.stream,
      stderr: errBad.stream,
      setProcessExitCode: false,
    });
    expect(badRes.exitCode).toBe(1);
    expect(errBad.read()).toContain("Unknown flag: --definitely-unknown");
    expect(errBad.read()).toContain("Usage:");
    expect(readFileSync(pidFile, "utf8")).toBe("999999\n");
    expect(existsSync(join(home, "hq2d.sock"))).toBe(false);
  });

  it("refuses to kill a live running daemon without --replace, and --help leaves it alive", async () => {
    const home = makeTempDir("hq2-n1-live-");
    const daemon1 = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon1.shutdown());
    await daemon1.start({ listenSocket: true });

    // 1. `--help` never kills or disturbs the live daemon
    const outHelp = captureStream();
    const errHelp = captureStream();
    const helpRes = await runDaemonCli(["--help"], {
      hq2Home: home,
      stdout: outHelp.stream,
      stderr: errHelp.stream,
      setProcessExitCode: false,
    });
    expect(helpRes.exitCode).toBe(0);
    expect(outHelp.read()).toContain("--replace");

    // 2. Second `hq2 daemon` without `--replace` prints clear message and exits 0 without killing daemon1
    const outDup = captureStream();
    const errDup = captureStream();
    const dupRes = await runDaemonCli([], {
      hq2Home: home,
      stdout: outDup.stream,
      stderr: errDup.stream,
      setProcessExitCode: false,
    });
    expect(dupRes.exitCode).toBe(0);
    expect(outDup.read()).toContain("hq2d is already running");
    expect(outDup.read()).toContain("--replace");
    expect(outDup.read()).toContain("hq2 restart");

    // 3. Direct Hq2Daemon.start({ listenSocket: true }) without replace also refuses
    const daemon2 = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    await expect(daemon2.start({ listenSocket: true })).rejects.toThrow(
      /hq2d is already running.*--replace/,
    );

    // Original daemon is still alive and answering RPC
    const client = new Hq2Client({ hq2Home: home, autoStart: false });
    cleanups.push(() => client.close());
    await client.connect();
    const snap = await client.call<DaemonSnapshot>("snapshot");
    expect(snap.daemonPid).toBe(process.pid);
  });

  it("N13: running `bun dist/cli.mjs --version` directly exits 0 and NEVER starts a rogue hq2d", () => {
    const cliDist = resolve(process.cwd(), "dist", "cli.mjs");
    if (!existsSync(cliDist)) {
      const buildRes = spawnSync(process.execPath, ["run", "scripts/build.ts"], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
      expect(buildRes.status).toBe(0);
    }

    const home = makeTempDir("hq2-n13-dist-cli-");
    const tmuxSocket = `hq2-test-n13-${randomUUID().slice(0, 8)}`;
    cleanups.push(() => {
      try {
        spawnSync("tmux", ["-L", tmuxSocket, "kill-server"], { stdio: "ignore" });
      } catch {
        // ignore
      }
    });
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HQ2_HOME: home,
      HQ2_TMUX_SOCKET: tmuxSocket,
    };
    delete childEnv.HQ2_SOCKET;

    const res = spawnSync(process.execPath, [cliDist, "--version"], {
      cwd: process.cwd(),
      env: childEnv,
      encoding: "utf8",
      timeout: 10_000,
    });

    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("hq2 0.1.0");
    expect(existsSync(join(home, "hq2d.pid"))).toBe(false);
    expect(existsSync(join(home, "hq2d.sock"))).toBe(false);
  });

  it("recovers cleanly from a stale non-hq2d PID in hq2d.pid (live sleep process and EPERM) without signalling unrelated PIDs", async () => {
    expect(isPidHq2Daemon(123, () => "hq2d")).toBe(true);
    expect(isPidHq2Daemon(123, () => "/usr/local/bin/bun /repo/dist/hq2d.mjs")).toBe(true);
    expect(isPidHq2Daemon(123, () => "bun bin/hq2.mjs daemon --replace")).toBe(true);
    expect(isPidHq2Daemon(123, () => "bun src/daemon/entry.ts --stdio")).toBe(true);
    expect(isPidHq2Daemon(123, () => "bun /home/test-user/.local/bin/hq2 daemon")).toBe(true);
    expect(isHq2DaemonCommand("bun /home/test-user/.local/bin/hq2 daemon")).toBe(true);
    // Strict negative fixtures (Fable #42 + Astra #43): never misclassify log tailers, editors, unrelated entry.ts, or dist/cli.mjs
    expect(isPidHq2Daemon(123, () => "tail -f /var/log/hq2d.log")).toBe(false);
    expect(isPidHq2Daemon(123, () => "vim hq2-daemon-notes.md")).toBe(false);
    expect(isPidHq2Daemon(123, () => "bun /opt/example-service/src/entry.ts")).toBe(false);
    expect(isPidHq2Daemon(123, () => "bun dist/cli.mjs daemon")).toBe(false);
    expect(isPidHq2Daemon(123, () => "sleep 30")).toBe(false);
    expect(isPidHq2Daemon(123, () => "/sbin/launchd")).toBe(false);

    // 1. Live unrelated `sleep 30` PID in hq2d.pid with NO socket -> daemon starts cleanly AND sleep stays alive
    const home1 = makeTempDir("hq2-stale-pid-sleep-");
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    expect(sleeper.pid).toBeDefined();
    cleanups.push(() => {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    writeFileSync(join(home1, "hq2d.pid"), `${sleeper.pid}\n`, "utf8");

    const daemon1QueriedPids: number[] = [];
    const daemon1 = new Hq2Daemon({
      hq2Home: home1,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      classifyPid: (pid) => {
        daemon1QueriedPids.push(pid);
        return classifyPidAsHq2Daemon(pid, {
          readCommandLine: (q) => (q === sleeper.pid ? "sleep 30" : null),
        });
      },
    });
    cleanups.push(() => daemon1.shutdown());
    await daemon1.start({ listenSocket: true });

    // Sleeper is STILL alive (never received SIGTERM!) and daemon took over cleanly
    expect(daemon1QueriedPids).toContain(sleeper.pid);
    expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
    expect(readFileSync(join(home1, "hq2d.pid"), "utf8").trim()).toBe(String(process.pid));

    // 2. EPERM-simulated non-hq2d stale PID (e.g. recycled root/other-user PID after reboot) starts cleanly
    const home2 = makeTempDir("hq2-stale-pid-eperm-");
    writeFileSync(join(home2, "hq2d.pid"), "1\n", "utf8");
    const daemon2 = new Hq2Daemon({
      hq2Home: home2,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      inspectExistingPid: () => ({ pid: 1, alive: true, sandboxBlocked: true }),
      isPidHq2Daemon: () => false,
    });
    cleanups.push(() => daemon2.shutdown());
    await daemon2.start({ listenSocket: true });
    expect(readFileSync(join(home2, "hq2d.pid"), "utf8").trim()).toBe(String(process.pid));

    // 3. Conservative failed-ps handling: ps error returns "unknown", preserves hq2d.pid, and NEVER sends SIGTERM!
    expect(
      classifyPidAsHq2Daemon(4242, {
        platform: "darwin",
        execPs: () => ({ status: null, error: new Error("EPERM: ps blocked by sandbox") }),
      }),
    ).toBe("unknown");
    expect(
      classifyPidAsHq2Daemon(4242, {
        platform: "darwin",
        execPs: () => ({ status: 1, stdout: "", stderr: "Operation not permitted" }),
        probePidAlive: () => "alive",
      }),
    ).toBe("unknown");
    expect(
      classifyPidAsHq2Daemon(4242, {
        platform: "darwin",
        execPs: () => ({ status: 1, stdout: "", stderr: "" }),
        probePidAlive: () => "dead",
      }),
    ).toBe("dead");

    const homePsFail = makeTempDir("hq2-ps-fail-");
    const psFailSleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    expect(psFailSleeper.pid).toBeDefined();
    cleanups.push(() => {
      try {
        psFailSleeper.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    const psFailPidPath = join(homePsFail, "hq2d.pid");
    writeFileSync(psFailPidPath, `${psFailSleeper.pid}\n`, "utf8");

    // 3a. runDaemonCli preserves hq2d.pid when ps fails (errs on side of alive)
    const outPs = captureStream();
    const errPs = captureStream();
    const cliPsRes = await runDaemonCli([], {
      hq2Home: homePsFail,
      stdout: outPs.stream,
      stderr: errPs.stream,
      setProcessExitCode: false,
      classifyPid: () => "unknown",
    });
    // R4: exiting non-zero (1) on unknown-PID refusal lets systemd Restart=on-failure retry while preserving hq2d.pid
    expect(cliPsRes.exitCode).toBe(1);
    expect(errPs.read()).toContain("preserving hq2d.pid");
    expect(existsSync(psFailPidPath)).toBe(true);
    expect(readFileSync(psFailPidPath, "utf8").trim()).toBe(String(psFailSleeper.pid));

    // 3b. Hq2Daemon.start({ replace: true }) refuses to unlink or SIGTERM unverified PID when ps fails
    const daemonPsFail = new Hq2Daemon({
      hq2Home: homePsFail,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      classifyPid: () => "unknown",
    });
    await expect(daemonPsFail.start({ listenSocket: true, replace: true })).rejects.toThrow(
      /Refusing to replace unverified pid/,
    );
    expect(existsSync(psFailPidPath)).toBe(true);
    expect(() => process.kill(psFailSleeper.pid!, 0)).not.toThrow();

    // 3c. Unmanaged handleDaemonRestart preserves hq2d.pid and refuses to SIGTERM when ps fails
    const waitUnmanagedNever = vi.fn(async () => 8888);
    await expect(
      handleDaemonRestart([], {
        platform: "linux",
        homeDir: homePsFail,
        hq2Home: homePsFail,
        exists: () => false,
        classifyPid: () => "unknown",
        waitForUnmanagedReady: waitUnmanagedNever,
      }),
    ).rejects.toThrow(/Refusing to signal unverified pid/);
    expect(waitUnmanagedNever).not.toHaveBeenCalled();
    expect(existsSync(psFailPidPath)).toBe(true);
    expect(() => process.kill(psFailSleeper.pid!, 0)).not.toThrow();
  });

  it("Astra #45: preserves healthy incumbent when ps fails on --replace or when incumbent ignores SIGTERM (daemon & unmanaged restart)", async () => {
    // Spawn a real SIGTERM-ignoring incumbent listening on hq2d.sock with an hq2d handshake
    const home = makeTempDir("hq2-incumbent-control-");
    const sockPath = join(home, "hq2d.sock");
    const pidPath = join(home, "hq2d.pid");
    const readyPath = join(home, "ready");
    const sigtermLogPath = join(home, "sigterm.log");
    const incumbentScript = [
      `import { createServer } from "node:net";`,
      `import { appendFileSync, writeFileSync } from "node:fs";`,
      `process.on("SIGTERM", () => { appendFileSync(${JSON.stringify(sigtermLogPath)}, "SIGTERM\\n"); });`,
      `const srv = createServer((sock) => {`,
      `  sock.write(${JSON.stringify(HQ2_DAEMON_HANDSHAKE_PREFIX)} + JSON.stringify({ pid: process.pid, version: "0.1.0", protocolVersion: 1 }) + "\\n");`,
      `});`,
      `srv.listen(${JSON.stringify(sockPath)}, () => {`,
      `  writeFileSync(${JSON.stringify(pidPath)}, process.pid + "\\n");`,
      `  writeFileSync(${JSON.stringify(readyPath)}, "ok");`,
      `});`,
      `setInterval(() => {}, 1000);`,
    ].join("\n");

    const incumbent = spawn(process.execPath, ["-e", incumbentScript], { stdio: "ignore" });
    expect(incumbent.pid).toBeDefined();
    cleanups.push(() => {
      try {
        incumbent.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    await vi.waitFor(() => expect(existsSync(readyPath)).toBe(true), { timeout: 5_000 });
    const incumbentPid = incumbent.pid!;

    // 1. Healthy socket + replace: true + classifyPid returning "unknown" (ps failure):
    //    MUST throw, preserve hq2d.pid & hq2d.sock, send ZERO SIGTERM, and NOT start a second daemon!
    const daemonUnknown = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      classifyPid: () => "unknown",
      replaceExitTimeoutMs: 80,
    });
    cleanups.push(() => daemonUnknown.shutdown());
    await expect(daemonUnknown.start({ listenSocket: true, replace: true })).rejects.toThrow(
      /Refusing to replace unverified incumbent pid/,
    );
    expect(existsSync(sigtermLogPath)).toBe(false);
    expect(readFileSync(pidPath, "utf8").trim()).toBe(String(incumbentPid));
    expect(existsSync(sockPath)).toBe(true);

    // 2. Healthy socket + replace: true + confirmed hq2d incumbent that ignores SIGTERM past replaceExitTimeoutMs:
    //    MUST throw ("did not exit ... incumbent remains in control"), preserve hq2d.pid & hq2d.sock!
    const daemonStubborn = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      classifyPid: () => "hq2d",
      replaceExitTimeoutMs: 80,
    });
    cleanups.push(() => daemonStubborn.shutdown());
    await expect(daemonStubborn.start({ listenSocket: true, replace: true })).rejects.toThrow(
      /did not exit.*incumbent remains in control/,
    );
    expect(existsSync(sigtermLogPath)).toBe(true);
    expect(readFileSync(pidPath, "utf8").trim()).toBe(String(incumbentPid));
    expect(existsSync(sockPath)).toBe(true);
    expect(() => process.kill(incumbentPid, 0)).not.toThrow();

    // 3. Unmanaged handleDaemonRestart + confirmed hq2d incumbent ignoring SIGTERM past unmanagedExitTimeoutMs:
    //    MUST throw ("did not exit ... incumbent remains in control") and NEVER call waitUnmanaged!
    //    (Batch H N1a: the busy guard now runs first; this fake incumbent cannot answer
    //    `daemon.diag`, so without an injected idle inspection the restart is refused as unverified.)
    const waitUnmanaged = vi.fn(async () => 9999);
    await expect(
      handleDaemonRestart([], {
        platform: "linux",
        homeDir: home,
        hq2Home: home,
        exists: () => false,
        classifyPid: () => "hq2d",
        waitForUnmanagedReady: waitUnmanaged,
        unmanagedExitTimeoutMs: 80,
      }),
    ).rejects.toThrow(/Could not verify whether hq2d has working agents/);
    expect(waitUnmanaged).not.toHaveBeenCalled();
    await expect(
      handleDaemonRestart([], {
        platform: "linux",
        homeDir: home,
        hq2Home: home,
        exists: () => false,
        classifyPid: () => "hq2d",
        inspectRunningDaemon: async () => ({
          alive: true,
          pid: incumbentPid,
          buildId: null,
          workingSessionsCount: 0,
        }),
        waitForUnmanagedReady: waitUnmanaged,
        unmanagedExitTimeoutMs: 80,
      }),
    ).rejects.toThrow(/did not exit.*incumbent remains in control/);
    expect(waitUnmanaged).not.toHaveBeenCalled();
    expect(readFileSync(pidPath, "utf8").trim()).toBe(String(incumbentPid));
    expect(() => process.kill(incumbentPid, 0)).not.toThrow();
  });

  it("blocks `hq2 daemon --replace` inside managed agent and ephemeral work sessions", async () => {
    const home = makeTempDir("hq2-replace-blocked-");
    const pidFile = join(home, "hq2d.pid");
    writeFileSync(pidFile, "999999\n", "utf8");

    for (const envCase of [
      { HQ2_SESSION_ID: "sess-123" },
      { HQ2_BOARD_PROFILE: "core-fable" },
      { HQ2_SESSION_KIND: "work" },
    ]) {
      const out = captureStream();
      const err = captureStream();
      const res = await runDaemonCli(["--replace"], {
        hq2Home: home,
        env: envCase,
        stdout: out.stream,
        stderr: err.stream,
        setProcessExitCode: false,
      });
      expect(res.exitCode).toBe(1);
      expect(err.read()).toContain("Refused to run `hq2 daemon --replace`");
      expect(readFileSync(pidFile, "utf8")).toBe("999999\n");
    }
  });
});

describe("N2 — Validate installed CLI & surface missing-binary errors cleanly", () => {
  it("marks session status as error (never completed), avoids 'stdin unavailable', and surfaces Activity item", async () => {
    const home = makeTempDir("hq2-n2-missing-");
    const emptyBin = makeTempDir("hq2-n2-empty-bin-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    cleanups.push(() => {
      process.env.PATH = prevPath;
    });

    expect(resolveHarnessBinary("claude", emptyBin)).toBeNull();
    expect(
      formatMissingHarnessError({ id: "claude", name: "Claude Code", binary: "claude" }),
    ).toContain("Claude Code isn’t installed — install with:");

    const daemon = new Hq2Daemon({
      hq2Home: home,
      homeDir: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const { sessions } = await daemon.createTeam({
      name: "clean-team",
      cwd: home,
      slots: [{ name: "miles", harness: "claude" }],
    });
    const miles = sessions[0]!;
    expect(miles.status).toBe("error");
    expect(miles.status).not.toBe("completed");
    expect(miles.statusDetail).toContain("Claude Code isn’t installed — install with:");
    expect(miles.statusDetail).not.toContain("stdin unavailable");

    // startSession fails with clear install message and keeps status === "error"
    await expect(daemon.startSession(miles.id)).rejects.toThrow(
      /Claude Code isn’t installed — install with:/,
    );
    const liveMiles = daemon.getSnapshot().sessions.find((s) => s.id === miles.id)!;
    expect(liveMiles.status).toBe("error");

    // Transcript contains clear install error (never "stdin unavailable")
    const transcript = await daemon.getSessionTranscript(miles.id);
    expect(transcript.items.some((i) => i.kind === "error" && i.text.includes("isn’t installed"))).toBe(true);
    expect(
      transcript.items.some((i) => "text" in i && typeof i.text === "string" && i.text.includes("stdin unavailable")),
    ).toBe(false);

    // Activity feed surfaces an actionable session_error item in NEEDS YOU
    const activity = buildActivityItems({
      snapshot: daemon.getSnapshot(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    const errItem = activity.awaiting.find((a) => a.kind === "session_error" && a.sessionId === miles.id);
    expect(errItem).toBeDefined();
    expect(errItem!.title).toContain("miles");
    expect(errItem!.detail).toContain("Claude Code isn’t installed");
  });

  it("shows installed vs not-installed status in NewTeamModal, warns when 0 CLIs installed, and blocks uninstalled submit", async () => {
    const onCreateSession = vi.fn(async () => {});
    const onCreateTeam = vi.fn(async () => {});
    const tui = await renderTui(
      createElement(NewTeamModal, {
        cwd: "/tmp/repo",
        initialMode: "solo",
        templates: [],
        hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
        availableHarnesses: [],
        harnesses: makeFakeHarnessProbes([]),
        onCreateTeam,
        onCreateSession,
        onClose: () => {},
      }),
      { columns: 90, rows: 24 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).toContain("not installed");
    expect(frame).toContain("No coding CLIs detected on PATH");

    // Pressing Enter to launch an uninstalled harness shows clear install error and never calls onCreateSession
    for (let i = 0; i < 5; i += 1) {
      tui.stdin.write("\r");
      await tui.settle();
    }
    expect(onCreateSession).not.toHaveBeenCalled();
    expect(tui.lastFrame()).toContain("isn’t installed");
  });

  it("uses selected remote host harnesses in AddTeammateModal and solo NewTeamModal (while keeping local rejection intact)", async () => {
    const localProbes = makeFakeHarnessProbes([]);
    const builderProbes = makeFakeHarnessProbes(["claude"]);
    const emptyRemoteProbes = makeFakeHarnessProbes([]);
    const hosts = [
      { alias: "local", target: "local", status: "connected" as const, harnesses: localProbes },
      { alias: "builder", target: "builder", status: "connected" as const, harnesses: builderProbes },
      { alias: "empty-box", target: "empty-box", status: "connected" as const, harnesses: emptyRemoteProbes },
    ];

    // 1. AddTeammateModal: local blocked -> switching to builder allows submit with host="builder" -> empty-box blocked with remote hint
    const addCalls: TeamAddMemberParams[] = [];
    const addTui = await renderTui(
      createElement(AddTeammateModal, {
        team: { id: "demo", name: "demo", boardChannel: "hq/demo", cwd: "/tmp/repo", createdAt: new Date().toISOString() },
        availableHarnesses: [],
        harnesses: localProbes,
        hosts,
        onAdd: async (p: TeamAddMemberParams) => {
          addCalls.push(p);
        },
        onClose: () => {},
      }),
      { columns: 110, rows: 32 },
    );
    cleanups.push(() => addTui.unmount());
    await addTui.settle();

    // Submit on local -> blocked
    addTui.stdin.write("\r");
    await addTui.settle();
    expect(addCalls).toHaveLength(0);
    expect(addTui.lastFrame()).toContain("isn’t installed");

    // Move to Host field (Name -> Harness -> Host) and cycle to "empty-box" -> remote missing-CLI hint
    for (const k of ["\t", "\t", "\x1b[C", "\x1b[C"]) {
      addTui.stdin.write(k);
      await addTui.settle();
    }
    expect(addTui.lastFrame()).toContain("empty-box");
    addTui.stdin.write("\r");
    await addTui.settle();
    expect(addCalls).toHaveLength(0);
    expect(addTui.lastFrame()).toContain('on host "empty-box"');

    // Cycle back left to "builder" -> claude is installed there -> submit succeeds!
    addTui.stdin.write("\x1b[D");
    await addTui.settle();
    expect(addTui.lastFrame()).toContain("builder");
    addTui.stdin.write("\r");
    await addTui.settle();
    expect(addCalls.map((c) => ({ host: c.host, harness: c.harness }))).toEqual([
      { host: "builder", harness: "claude" },
    ]);

    // 2. Solo NewTeamModal: local blocked -> switching Host field to "builder" allows launch on builder!
    const soloCalls: CreateSessionParams[] = [];
    const soloTui = await renderTui(
      createElement(NewTeamModal, {
        cwd: "/tmp/repo",
        initialMode: "solo",
        templates: [],
        hosts,
        availableHarnesses: [],
        harnesses: localProbes,
        onCreateTeam: async () => {},
        onCreateSession: async (p: CreateSessionParams) => {
          soloCalls.push(p);
        },
        onClose: () => {},
      }),
      { columns: 110, rows: 32 },
    );
    cleanups.push(() => soloTui.unmount());
    await soloTui.settle();

    // Move from Harness (field 0) down to Host (field 1), switch right to "builder", then advance to submit
    soloTui.stdin.write("\x1b[B"); // Down -> Host
    await soloTui.settle();
    soloTui.stdin.write("\x1b[C"); // Right -> builder
    await soloTui.settle();
    expect(soloTui.lastFrame()).toContain("builder");
    expect(soloTui.lastFrame()).toContain("(installed)");

    for (let i = 0; i < 4; i += 1) {
      soloTui.stdin.write("\r");
      await soloTui.settle();
    }
    expect(soloCalls.map((c) => ({ host: c.host, harness: c.harness }))).toEqual([
      { host: "builder", harness: "claude" },
    ]);
  });
});

describe("N4 & N5 — Dynamic CLI re-detection, lazy skill linking, Assistant auto-enable, `hq2 restart`, and N11 `hq2 doctor`", () => {
  it("detects a newly installed fake CLI on PATH without restarting hq2d, lazily links skill, and auto-enables unconfigured Assistant", async () => {
    const fakeHome = makeTempDir("hq2-n4-home-");
    const hq2Home = join(fakeHome, ".hq2");
    const localBin = join(fakeHome, ".local", "bin");
    mkdirSync(localBin, { recursive: true });

    // Start with PATH containing NO coding CLIs (only empty localBin + basic system /bin)
    const emptyBin = makeTempDir("hq2-n4-empty-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    cleanups.push(() => {
      process.env.PATH = prevPath;
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      homeDir: fakeHome,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: true,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const beforeSnap = daemon.getSnapshot();
    expect(beforeSnap.harnesses.filter((h) => h.available)).toHaveLength(0);
    expect(beforeSnap.assistant?.state).toBe("unconfigured");
    expect(beforeSnap.assistant?.config.harness).toBeUndefined();

    // Now install a fake `codex` CLI into ~/.local/bin/codex AND create ~/.claude while hq2d is ALREADY running!
    const fakeCodex = join(localBin, "codex");
    writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex 9.9.9'\n", "utf8");
    chmodSync(fakeCodex, 0o755);
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });

    // Trigger RPC `harnesses.refresh` without restarting hq2d
    const refreshed = (await daemon.handleRpcRequest("harnesses.refresh", {})) as HarnessProbeResult[];
    const codexProbe = refreshed.find((p) => p.id === "codex");
    expect(codexProbe?.available).toBe(true);
    expect(codexProbe?.version).toContain("9.9.9");

    // Lazy skill linking linked ~/.claude/skills/hq2!
    expect(existsSync(join(fakeHome, ".claude", "skills", "hq2"))).toBe(true);

    // N5: Unconfigured Assistant transitioned automatically to ready with codex!
    const afterSnap = daemon.getSnapshot();
    expect(afterSnap.assistant?.state).toBe("ready");
    expect(afterSnap.assistant?.config.enabled).toBe(true);
    expect(afterSnap.assistant?.config.harness).toBe("codex");
  });

  it("NEVER overrides an explicitly disabled built-in Assistant when a CLI appears", async () => {
    const fakeHome = makeTempDir("hq2-n5-disabled-");
    const hq2Home = join(fakeHome, ".hq2");
    const localBin = join(fakeHome, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({ assistant: { enabled: false } }, null, 2),
      "utf8",
    );

    const emptyBin = makeTempDir("hq2-n5-empty-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    cleanups.push(() => {
      process.env.PATH = prevPath;
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      homeDir: fakeHome,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    expect(daemon.getSnapshot().assistant?.state).toBe("disabled");

    // Install fake `claude` CLI while running
    const fakeClaude = join(localBin, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\necho 'claude 3.0.0'\n", "utf8");
    chmodSync(fakeClaude, 0o755);

    await daemon.refreshHarnesses({ reason: "test" });
    const afterSnap = daemon.getSnapshot();
    expect(afterSnap.harnesses.find((h) => h.id === "claude")?.available).toBe(true);
    // Explicit disable MUST be preserved!
    expect(afterSnap.assistant?.state).toBe("disabled");
    expect(afterSnap.assistant?.config.enabled).toBe(false);
    expect(afterSnap.assistant?.config.harness).toBeUndefined();
  });

  it("SettingsModal exposes Ctrl+R refresh CLIs action and calls onRefreshHarnesses", async () => {
    const onRefreshHarnesses = vi.fn(async () => makeFakeHarnessProbes(["codex"]));
    const tui = await renderTui(
      createElement(SettingsModal, {
        initialSection: "assistant",
        initialFocus: "content",
        cwd: "/tmp/repo",
        harnesses: makeFakeHarnessProbes([]),
        templates: { team: [], system: [] },
        plugins: [],
        hosts: [{ alias: "local", target: "local", status: "connected", harnesses: [] }],
        onUpdateConfig: async () => {},
        onRefreshHarnesses,
        loadBoardStatus: async () => ({
          state: "unconfigured" as const,
          vercelCliAvailable: true,
          availableTeams: [],
          checkedAt: new Date().toISOString(),
        }),
        onRunVercelLogin: async () => {},
        onConfigureBoard: async () => ({
          state: "ready" as const,
          vercelCliAvailable: true,
          availableTeams: [],
          checkedAt: new Date().toISOString(),
        }),
        onEditTemplate: async () => {},
        onResetTemplate: async () => {},
        onRefreshTemplates: async () => {},
        onTogglePlugin: async () => {},
        onRemovePlugin: async () => {},
        onInstallPlugin: async () => {},
        onAddHost: async () => {},
        onRemoveHost: async () => {},
        onClose: () => {},
      }),
      { columns: 100, rows: 28 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();
    expect(tui.lastFrame()).toContain("refresh CLIs");

    // Press Ctrl+R (\x12)
    tui.stdin.write("\x12");
    await tui.settle();
    expect(onRefreshHarnesses).toHaveBeenCalledTimes(1);
    expect(tui.lastFrame()).toContain("Refreshed CLIs (1 installed: codex)");
  });

  it("hq2 restart --help prints usage and blocks agent sessions; hq2 doctor aliases hq2 diag (N11)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    await handleDaemonRestart(["--help"]);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("hq2 restart");

    const prevSess = process.env.HQ2_SESSION_ID;
    process.env.HQ2_SESSION_ID = "sess-agent-1";
    cleanups.push(() => {
      if (prevSess === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevSess;
    });
    await expect(handleDaemonRestart([])).rejects.toThrow(/blocked|operator|agent/i);

    // N11: `hq2 doctor --json` invokes `daemon.diag` RPC identically to `hq2 diag --json`
    const callSpy = vi
      .spyOn(Hq2Client.prototype, "call")
      .mockResolvedValue({ daemonPid: 1234, hostAlias: "local" });
    const closeSpy = vi.spyOn(Hq2Client.prototype, "close").mockImplementation(() => {});
    cleanups.push(() => {
      callSpy.mockRestore();
      closeSpy.mockRestore();
    });

    logSpy.mockClear();
    await runCli(["doctor", "--json"]);
    expect(callSpy).toHaveBeenCalledWith("daemon.diag");
    expect(logSpy.mock.calls.flat().join("\n")).toContain('"daemonPid": 1234');
  });

  it("supervised restart (launchd & systemd) polls without autoStart, waits for new PID, and detects systemd via is-active OR is-enabled", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => logSpy.mockRestore());

    const home = makeTempDir("hq2-supervised-restart-");
    const hq2Home = join(home, ".hq2");

    // 1. macOS launchd: waits through old PID -> brief downtime -> new PID, NEVER calls unmanaged autoStart
    const launchdCmds: Array<{ cmd: string; args: string[] }> = [];
    const waitUnmanagedLaunchd = vi.fn(async () => 9999);
    const launchdProbes = [
      { healthy: true, pid: 1111, sandboxBlocked: false },
      { healthy: false, pid: null, sandboxBlocked: false },
      { healthy: true, pid: 2222, sandboxBlocked: false },
    ];
    let launchdProbeIdx = 0;

    await handleDaemonRestart([], {
      platform: "darwin",
      homeDir: home,
      hq2Home,
      getuid: () => 501,
      exists: (p) => p.endsWith("dev.expect2.hq2d.plist"),
      runCmd: (cmd, args) => {
        launchdCmds.push({ cmd, args });
        return { status: 0, stdout: "", stderr: "" };
      },
      readPid: () => ({ pid: 1111, alive: true, sandboxBlocked: false }),
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 1111,
        buildId: "old",
        workingSessionsCount: 0,
      }),
      probeSocket: async () =>
        launchdProbes[Math.min(launchdProbeIdx++, launchdProbes.length - 1)]!,
      waitForUnmanagedReady: waitUnmanagedLaunchd,
      pollIntervalMs: 5,
      timeoutMs: 2_000,
    });

    expect(launchdCmds).toEqual([
      { cmd: "launchctl", args: ["print", "gui/501/dev.expect2.hq2d"] },
      { cmd: "launchctl", args: ["kickstart", "-k", "gui/501/dev.expect2.hq2d"] },
    ]);
    expect(waitUnmanagedLaunchd).not.toHaveBeenCalled();
    expect(launchdProbeIdx).toBe(3);
    expect(logSpy.mock.calls.flat().join("\n")).toContain("Restarted hq2d via launchd (pid 2222");

    // 2. Linux systemd: detected via shared inspectEndpointSupervisor (`systemctl --user show`, active even if disabled) AND never calls unmanaged autoStart
    logSpy.mockClear();
    const systemdActiveCmds: Array<{ cmd: string; args: string[] }> = [];
    const waitUnmanagedSystemd1 = vi.fn(async () => 9999);
    let systemdProbe1 = 0;

    await handleDaemonRestart([], {
      platform: "linux",
      homeDir: home,
      hq2Home,
      exists: (p) => p.endsWith("hq2d.service"),
      runCmd: (cmd, args) => {
        systemdActiveCmds.push({ cmd, args });
        if (args.includes("show")) {
          return {
            status: 0,
            stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=3333\nUnitFileState=disabled\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      readPid: () => ({ pid: 3333, alive: true, sandboxBlocked: false }),
      inspectRunningDaemon: async () => ({
        alive: true,
        pid: 3333,
        buildId: "old",
        workingSessionsCount: 0,
      }),
      probeSocket: async () =>
        systemdProbe1++ === 0
          ? { healthy: true, pid: 3333, sandboxBlocked: false }
          : systemdProbe1 === 2
            ? { healthy: false, pid: null, sandboxBlocked: false }
            : { healthy: true, pid: 4444, sandboxBlocked: false },
      waitForUnmanagedReady: waitUnmanagedSystemd1,
      pollIntervalMs: 5,
      timeoutMs: 2_000,
    });

    expect(systemdActiveCmds[0]).toEqual({
      cmd: "systemctl",
      args: [
        "--user",
        "show",
        "hq2d.service",
        "-p",
        "LoadState",
        "-p",
        "ActiveState",
        "-p",
        "SubState",
        "-p",
        "MainPID",
        "-p",
        "UnitFileState",
        "--no-pager",
      ],
    });
    expect(systemdActiveCmds).toContainEqual({
      cmd: "systemctl",
      args: ["--user", "restart", "hq2d.service"],
    });
    expect(waitUnmanagedSystemd1).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join("\n")).toContain("Restarted hq2d via systemd (pid 4444");

    // 3. Linux systemd: detected via `UnitFileState=enabled` when `ActiveState=inactive` (no live incumbent)
    logSpy.mockClear();
    const systemdEnabledCmds: Array<{ cmd: string; args: string[] }> = [];
    const waitUnmanagedSystemd2 = vi.fn(async () => 9999);

    await handleDaemonRestart([], {
      platform: "linux",
      homeDir: home,
      hq2Home,
      exists: (p) => p.endsWith("hq2d.service"),
      runCmd: (cmd, args) => {
        systemdEnabledCmds.push({ cmd, args });
        if (args.includes("show")) {
          return {
            status: 0,
            stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=enabled\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      readPid: () => ({ pid: null, alive: false, sandboxBlocked: false }),
      probeSocket: async () => ({ healthy: true, pid: 5555, sandboxBlocked: false }),
      waitForUnmanagedReady: waitUnmanagedSystemd2,
      pollIntervalMs: 5,
      timeoutMs: 2_000,
    });

    expect(systemdEnabledCmds[0]?.args).toContain("show");
    expect(systemdEnabledCmds).toContainEqual({
      cmd: "systemctl",
      args: ["--user", "restart", "hq2d.service"],
    });
    expect(waitUnmanagedSystemd2).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.flat().join("\n")).toContain("Restarted hq2d via systemd (pid 5555");

    // 4. waitForSupervisedDaemonReady strictly rejects timeout, unchanged old PID, and old-then-offline (A93@1)
    await expect(
      waitForSupervisedDaemonReady({
        hq2Home,
        previousPid: 1111,
        timeoutMs: 60,
        pollIntervalMs: 10,
        probeSocket: async () => ({ healthy: false, pid: null, sandboxBlocked: false }),
      }),
    ).rejects.toThrow(/Timed out.*replace pid 1111/);

    await expect(
      waitForSupervisedDaemonReady({
        hq2Home,
        previousPid: 1111,
        timeoutMs: 60,
        pollIntervalMs: 5,
        probeSocket: async () => ({ healthy: true, pid: 1111, sandboxBlocked: false }),
      }),
    ).rejects.toThrow(/Timed out.*replace pid 1111/);

    let offlineProbes = 0;
    await expect(
      waitForSupervisedDaemonReady({
        hq2Home,
        previousPid: 1111,
        timeoutMs: 60,
        pollIntervalMs: 5,
        probeSocket: async () => {
          offlineProbes += 1;
          return offlineProbes === 1
            ? { healthy: true, pid: 1111, sandboxBlocked: false }
            : { healthy: false, pid: null, sandboxBlocked: false };
        },
      }),
    ).rejects.toThrow(/Timed out.*replace pid 1111/);

    // 5. Unmanaged handleDaemonRestart never SIGTERMs a stale non-hq2d PID in hq2d.pid (Fable #30)
    const unmanagedHome = makeTempDir("hq2-unmanaged-stale-");
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    expect(sleeper.pid).toBeDefined();
    cleanups.push(() => {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    const stalePidPath = join(unmanagedHome, "hq2d.pid");
    writeFileSync(stalePidPath, `${sleeper.pid}\n`, "utf8");
    const waitUnmanaged = vi.fn(async () => 7777);

    const restartQueriedPids: number[] = [];
    await handleDaemonRestart([], {
      platform: "linux",
      homeDir: unmanagedHome,
      hq2Home: unmanagedHome,
      exists: () => false, // unmanaged fallback
      classifyPid: (pid) => {
        restartQueriedPids.push(pid);
        return classifyPidAsHq2Daemon(pid, {
          readCommandLine: (q) => (q === sleeper.pid ? "sleep 30" : null),
        });
      },
      waitForUnmanagedReady: waitUnmanaged,
    });

    // Unrelated sleep process MUST still be alive, stale PID file unlinked, and fresh daemon started!
    expect(restartQueriedPids).toContain(sleeper.pid);
    expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
    expect(existsSync(stalePidPath)).toBe(false);
    expect(waitUnmanaged).toHaveBeenCalledWith(unmanagedHome, 10_000);
  });

  it("caches harness --version probes by (resolvedPath, mtimeMs) and re-runs immediately when binary appears or mtime changes", async () => {
    clearHarnessProbeCache();
    const binDir = makeTempDir("hq2-probe-cache-bin-");
    const counterPath = join(binDir, "version-calls.log");
    const prevPath = process.env.PATH;
    process.env.PATH = binDir;
    cleanups.push(() => {
      process.env.PATH = prevPath;
      clearHarnessProbeCache();
    });

    const registry = new HarnessRegistry(binDir);
    const readCount = () =>
      existsSync(counterPath)
        ? readFileSync(counterPath, "utf8").split("\n").filter(Boolean).length
        : 0;

    // 1. Initially missing -> available: false, zero --version calls
    const firstMissing = await registry.probeAll();
    expect(firstMissing.find((p) => p.id === "codex")?.available).toBe(false);
    expect(readCount()).toBe(0);

    // 2. Binary appears -> runs --version once and caches by (resolvedPath, mtimeMs)
    const fakeCodex = join(binDir, "codex");
    writeFileSync(
      fakeCodex,
      `#!/bin/sh\necho tick >> ${JSON.stringify(counterPath)}\necho "codex 1.0.0"\n`,
      "utf8",
    );
    chmodSync(fakeCodex, 0o755);

    const p1 = await registry.probeAll();
    expect(p1.find((p) => p.id === "codex")).toMatchObject({ available: true, version: "codex 1.0.0" });
    expect(readCount()).toBe(1);

    // 3. Repeated probeAll() with unchanged path + mtime SKIPS --version execution!
    const p2 = await registry.probeAll();
    expect(p2.find((p) => p.id === "codex")).toMatchObject({ available: true, version: "codex 1.0.0" });
    expect(readCount()).toBe(1);

    // 4. Updating binary + mtime invalidates cache and re-runs --version immediately
    writeFileSync(
      fakeCodex,
      `#!/bin/sh\necho tick >> ${JSON.stringify(counterPath)}\necho "codex 2.0.0"\n`,
      "utf8",
    );
    chmodSync(fakeCodex, 0o755);
    const futureSec = Math.floor(Date.now() / 1000) + 60;
    utimesSync(fakeCodex, futureSec, futureSec);

    const p3 = await registry.probeAll();
    expect(p3.find((p) => p.id === "codex")).toMatchObject({ available: true, version: "codex 2.0.0" });
    expect(readCount()).toBe(2);

    // 5. Force probe bypasses cache
    const p4 = await registry.probeAll({ force: true });
    expect(p4.find((p) => p.id === "codex")).toMatchObject({ available: true, version: "codex 2.0.0" });
    expect(readCount()).toBe(3);

    // 6. Disappearing binary clears cache cleanly
    unlinkSync(fakeCodex);
    const p5 = await registry.probeAll();
    expect(p5.find((p) => p.id === "codex")?.available).toBe(false);
    expect(readCount()).toBe(3);
  });
});

describe("N3 — Fix 'covering for <agent>' point-person failover delivery & undelivered notices", () => {
  function seedTrioState(home: string, statuses: { fable: AgentSession["status"]; neon: AgentSession["status"] }) {
    const now = new Date().toISOString();
    const team: Team = {
      id: "team-core",
      name: "core",
      boardChannel: "hq/core",
      cwd: home,
      createdAt: now,
    };
    const fable: AgentSession = {
      id: "s-fable",
      name: "fable",
      teamId: team.id,
      boardProfile: "core-fable",
      host: "local",
      harness: "claude",
      model: "claude-opus-4-6-fable",
      settings: { model: "claude-opus-4-6-fable" },
      cwd: home,
      tmuxSession: "hq2-core-fable",
      runtimeMode: "protocol",
      desiredState: "running",
      status: statuses.fable,
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: now,
      lastActivityAt: now,
    };
    const neon: AgentSession = {
      id: "s-neon",
      name: "neon",
      teamId: team.id,
      boardProfile: "core-neon",
      host: "local",
      harness: "agy",
      model: "gemini-4-neon",
      settings: { model: "gemini-4-neon" },
      cwd: home,
      tmuxSession: "hq2-core-neon",
      runtimeMode: "protocol",
      desiredState: "running",
      status: statuses.neon,
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: now,
      lastActivityAt: now,
    };
    const state: Hq2DaemonState = {
      version: 1,
      teams: [team],
      sessions: [fable, neon],
      hosts: [],
    };
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "state.json"), JSON.stringify(state, null, 2), "utf8");
    return { team, fable, neon };
  }

  it("(a) delivers immediately to healthy covering alternate when primary crashes pre-acceptance (no stranding!)", async () => {
    const home = makeTempDir("hq2-n3-cover-");
    const { team, fable, neon } = seedTrioState(home, { fable: "completed", neon: "completed" });

    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const convId = teamConversationId(team.id);
    vi.spyOn(
      daemon as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue("Check production logs please");

    // Simulate primary (fable) failing pre-acceptance and transitioning to "crashed" during sendMessage
    // while `inFlightHeldMessageKeys` is active, and healthy covering alternate (neon) accepting!
    const deliveredTo: string[] = [];
    vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementation(async (session) => {
      if (session.id === fable.id) {
        const liveFable = daemon.getSnapshot().sessions.find((s) => s.id === fable.id)!;
        // Mark primary crashed (same state transition as dispatchTurn -> onStatusChange("crashed"))
        (daemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
          (s) => s.id === fable.id,
        )!.status = "crashed";
        void liveFable;
        return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
      }
      deliveredTo.push(session.id);
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    });

    const receipt = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Check production logs please",
    });

    // Without ANY manual reconcile call, covering alternate `neon` immediately received the message!
    expect(deliveredTo).toEqual([neon.id]);
    expect(receipt.deliveredSessionIds).toEqual([neon.id]);
    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(0);
    expect(daemon.resolvePointPersonForConversation(convId)).toMatchObject({
      isFallback: true,
      designated: expect.objectContaining({ id: fable.id }),
      effective: expect.objectContaining({ id: neon.id }),
    });
  });

  it("(b) surfaces explicit undelivered notice in receipt, daemon notice, Activity, and thread when ALL agents are unavailable", async () => {
    const home = makeTempDir("hq2-n3-all-down-");
    const { team } = seedTrioState(home, { fable: "crashed", neon: "error" });

    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const notices: Array<{ level: string; text: string }> = [];
    const origBroadcast = (daemon as unknown as { broadcast: (e: DaemonEvent) => void }).broadcast.bind(daemon);
    vi.spyOn(daemon as unknown as { broadcast: (e: DaemonEvent) => void }, "broadcast").mockImplementation(
      (evt) => {
        if (evt.type === "notice") notices.push({ level: evt.level, text: evt.text });
        origBroadcast(evt);
      },
    );

    const convId = teamConversationId(team.id);
    const receipt = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Anyone able to deploy?",
    });

    expect(receipt.deliveredSessionIds).toEqual([]);
    expect(receipt.held).toBe(true);
    expect(receipt.undeliveredReason).toContain("Undelivered in #core");
    expect(notices.some((n) => n.level === "warn" && n.text.includes("Undelivered in #core"))).toBe(true);

    // Toast formatter surfaces the undelivered notice
    expect(formatDeliveryStatusToast(receipt, daemon.getSnapshot().sessions)).toContain("Undelivered");

    // Snapshot exposes heldRoleMessages -> Activity surfaces undelivered_message item!
    const snap = daemon.getSnapshot();
    expect(snap.heldRoleMessages?.some((h) => h.sourceMessageId === receipt.message.id)).toBe(true);
    const activity = buildActivityItems({
      snapshot: snap,
      threads: [],
      transcriptsBySession: new Map(),
    });
    const undeliveredItem = activity.awaiting.find((a) => a.kind === "undelivered_message");
    expect(undeliveredItem).toBeDefined();
    expect(undeliveredItem!.title).toContain("Undelivered in #core");
    expect(undeliveredItem!.detail).toContain("Anyone able to deploy?");
  });

  it("refuses to bury role wakeups into an already-crashed primary's queuedWakeups", async () => {
    const home = makeTempDir("hq2-n3-no-bury-");
    const { team, fable } = seedTrioState(home, { fable: "crashed", neon: "completed" });
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const res = await daemon.sendWakeupToSession(fable.id, {
      id: "wk-1",
      threadId: "th-1",
      channel: team.boardChannel,
      reason: "human_reply",
      summary: "Hello team",
      messageId: "msg-1",
      isHuman: true,
      receivedAt: new Date().toISOString(),
      addressedToRole: true,
      roleConversationId: teamConversationId(team.id),
    });
    expect(res.delivered).toBe(false);
    expect(res.queued).toBe(false);
    expect(daemon.getSnapshot().sessions.find((s) => s.id === fable.id)!.queuedWakeups).toHaveLength(0);
  });

  it("delivers Board-routed role message to covering alternate immediately when primary fails pre-acceptance", async () => {
    const home = makeTempDir("hq2-n3-board-cover-");
    const { team, fable, neon } = seedTrioState(home, { fable: "completed", neon: "completed" });
    const daemon = new Hq2Daemon({
      hq2Home: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    vi.spyOn(
      daemon as unknown as { renderThreadNotes: () => Promise<string> },
      "renderThreadNotes",
    ).mockResolvedValue("Board question needing failover");

    const deliveredTo: string[] = [];
    vi.spyOn(daemon.protocolManager, "sendMessage").mockImplementation(async (session) => {
      if (session.id === fable.id) {
        (daemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
          (s) => s.id === fable.id,
        )!.status = "crashed";
        return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
      }
      deliveredTo.push(session.id);
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    });

    const boardMsg: BoardMessage = {
      id: "msg_board_failover_1",
      channel: team.boardChannel,
      text: "Board question needing failover",
      createdAt: new Date().toISOString(),
      by: { handle: "human" },
    };
    const wakeups = daemon.boardRouter.evaluateWakeups(
      [boardMsg],
      daemon.getSnapshot().sessions,
      daemon.getSnapshot().teams,
      Date.now(),
      daemon.buildWorkspaceRoutingContext(),
    );
    expect(wakeups[0]?.sessionId).toBe(fable.id);

    const delivery = await (
      daemon as unknown as {
        dispatchBoardWakeupBatch(
          w: typeof wakeups,
        ): Promise<{ deliveredSessionIds: string[]; queuedSessionIds: string[] }>;
      }
    ).dispatchBoardWakeupBatch(wakeups);

    expect(deliveredTo).toEqual([neon.id]);
    expect(delivery.deliveredSessionIds).toEqual([neon.id]);
    expect(daemon.getHeldRoleQueue(teamConversationId(team.id))).toHaveLength(0);
  });
});

describe("N10 & N9 — First-launch Welcome screen CLI guidance & Assistant two-tone hints + S shortcut", () => {
  it.each([
    { label: "80x24", columns: 80, rows: 24 },
    { label: "120x36", columns: 120, rows: 36 },
  ])("shows clear non-truncated missing-CLI guidance on Welcome screen at $label when 0 CLIs installed", async ({ columns, rows }) => {
    const snap = makeSnapshot({ harnesses: makeFakeHarnessProbes([]) });
    const { backend } = makeTuiBackend(snap);
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: snap,
        backend,
        cwd: "/tmp/repo",
      }),
      { columns, rows },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).toContain("Welcome to hq2.");
    expect(frame).toContain("No coding CLIs detected on PATH");
    expect(frame).toContain("claude");
    expect(frame).toContain("codex");
    expect(frame).toContain("agy");
    expect(frame).toContain("grok");
    expect(frame).toContain("automatically");
    // N9: zero bracketed key hints
    expect(frame).not.toContain("[Space]");
    expect(frame).not.toContain("[Enter]");
    expect(frame).not.toContain("[S]");
  });

  it("lists detected CLIs on Welcome screen when CLIs are installed", async () => {
    const snap = makeSnapshot({ harnesses: makeFakeHarnessProbes(["claude", "codex"]) });
    const { backend } = makeTuiBackend(snap);
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: snap,
        backend,
        cwd: "/tmp/repo",
      }),
      { columns: 100, rows: 28 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    expect(frame).toContain("Detected CLIs: claude, codex");
  });

  it("N9: pressing S (when not typing in composer) opens Settings from Assistant view with zero bracketed hints", async () => {
    const team: Team = {
      id: "t1",
      name: "alpha",
      boardChannel: "hq/alpha",
      cwd: "/tmp/repo",
      createdAt: new Date().toISOString(),
    };
    const snap = makeSnapshot({
      teams: [team],
      harnesses: makeFakeHarnessProbes(["claude"]),
      assistant: {
        config: { enabled: false, codeEditPolicy: "ask" },
        state: "disabled",
        bugReportRepo: "expect2/hq2",
      },
    });
    const { backend, refreshHarnesses } = makeTuiBackend(snap);
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: snap,
        backend,
        cwd: "/tmp/repo",
      }),
      { columns: 100, rows: 28 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Default target on a workspace with `#alpha` is `#alpha` (composer focused).
    // Esc -> READER -> Esc -> sidebar (focused on `#alpha`), then Up -> `hq2 assistant`, Enter -> opens Assistant!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("\x1b[A"); // Up from #alpha -> hq2 assistant
    await tui.settle();
    tui.stdin.write("\r"); // Open hq2 assistant (focuses composer)
    await tui.settle();

    const asstFrame = tui.lastFrame();
    expect(asstFrame).toContain("hq2 Assistant is disabled");
    expect(asstFrame).not.toContain("[S]");
    expect(asstFrame).not.toContain("[Space]");
    expect(asstFrame).not.toContain("[Enter]");

    // Leave composer via Esc (now in READER / main focus, not typing), then press S -> opens Settings!
    tui.stdin.write("\x1b");
    await tui.settle();
    tui.stdin.write("S");
    await tui.settle();

    const settingsFrame = tui.lastFrame();
    expect(settingsFrame).toContain("Assistant & General Settings");
    // N4: opening Settings triggered harnesses.refresh!
    expect(refreshHarnesses).toHaveBeenCalled();
  });
});

describe("Onboarding Batch D (R3, R4, R6)", () => {
  it("R3: holds messages when all team agents are crashed, surfaces crashed agent + undelivered message in Activity, and delivers once on hq2 start", async () => {
    const home = makeTempDir("hq2-r3-crashed-recover-");
    const deliveredPrompts: string[] = [];

    const daemon = new Hq2Daemon({
      hq2Home: home,
      homeDir: home,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
      spawnProtocolProcess: (_cmd, _args, _opts) => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += chunk.toString();
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              deliveredPrompts.push(line);
              stdout.write(
                `${JSON.stringify({
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  result: "ack",
                  session_id: "sess-r3-1",
                })}\n`,
              );
            }
            nl = buf.indexOf("\n");
          }
        });
        const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const fakeProc = {
          pid: 90001,
          stdin,
          stdout,
          stderr,
          killed: false,
          kill: () => {
            fakeProc.killed = true;
            for (const fn of listeners.get("close") ?? []) fn(0, null);
            return true;
          },
          on: (evt: string, fn: (...args: unknown[]) => void) => {
            const set = listeners.get(evt) ?? new Set();
            set.add(fn);
            listeners.set(evt, set);
            return fakeProc;
          },
          once: (evt: string, fn: (...args: unknown[]) => void) => {
            const wrap = (...args: unknown[]) => {
              listeners.get(evt)?.delete(wrap);
              fn(...args);
            };
            const set = listeners.get(evt) ?? new Set();
            set.add(wrap);
            listeners.set(evt, set);
            return fakeProc;
          },
          off: (evt: string, fn: (...args: unknown[]) => void) => {
            listeners.get(evt)?.delete(fn);
            return fakeProc;
          },
        };
        return fakeProc as unknown as import("node:child_process").ChildProcess;
      },
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const { team, sessions } = await daemon.createTeam({
      name: "outage",
      cwd: home,
      slots: [
        { name: "miles", harness: "claude" },
        { name: "monk", harness: "claude" },
      ],
    });
    const convId = teamConversationId(team.id);

    // Crash every agent in the team
    for (const s of sessions) {
      const live = (daemon as unknown as { state: Hq2DaemonState }).state.sessions.find(
        (x) => x.id === s.id,
      )!;
      live.status = "crashed";
      live.statusDetail = "CLI exited with status 1";
    }

    // 1. User posts while all agents are crashed -> held in unassignedRoleQueue
    const postRes = await daemon.sendLocalConversationPost({
      conversationId: convId,
      text: "Please check the deploy logs once you are back",
    });
    expect(postRes.held).toBe(true);
    expect(postRes.deliveredSessionIds).toEqual([]);
    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(1);
    expect(daemon.getSnapshot().heldRoleMessages).toHaveLength(1);

    // 2. Activity surfaces BOTH the undelivered message AND crashed agents!
    const beforeActivity = buildActivityItems({
      snapshot: daemon.getSnapshot(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    const undeliveredItem = beforeActivity.awaiting.find((a) => a.kind === "undelivered_message");
    expect(undeliveredItem).toBeDefined();
    expect(undeliveredItem!.detail).toContain("Please check the deploy logs");
    const crashedItems = beforeActivity.awaiting.filter((a) => a.kind === "session_error");
    expect(crashedItems).toHaveLength(2);
    expect(crashedItems.some((c) => c.title.includes("miles crashed"))).toBe(true);
    expect(crashedItems.some((c) => c.title.includes("monk crashed"))).toBe(true);

    // 3. `hq2 start miles` resumes the point person -> held message delivered EXACTLY ONCE and cleared!
    const miles = sessions.find((s) => s.name === "miles")!;
    await daemon.startSession(miles.id);

    expect(daemon.getHeldRoleQueue(convId)).toHaveLength(0);
    expect(daemon.getSnapshot().heldRoleMessages ?? []).toHaveLength(0);
    expect(
      deliveredPrompts.filter((p) => p.includes("Please check the deploy logs once you are back")),
    ).toHaveLength(1);

    // Reconciling again must NEVER duplicate delivery!
    await daemon.reconcileRoleAssignmentsAndHeldQueue();
    expect(
      deliveredPrompts.filter((p) => p.includes("Please check the deploy logs once you are back")),
    ).toHaveLength(1);

    // Activity clears the undelivered message and miles's crashed item
    const afterActivity = buildActivityItems({
      snapshot: daemon.getSnapshot(),
      threads: [],
      transcriptsBySession: new Map(),
    });
    expect(afterActivity.awaiting.filter((a) => a.kind === "undelivered_message")).toHaveLength(0);
    expect(
      afterActivity.awaiting.filter((a) => a.kind === "session_error" && a.sessionId === miles.id),
    ).toHaveLength(0);
  });

  it("R4: classifies Linux PIDs via /proc/<pid>/cmdline without ps and explains stale/unverified PIDs in hq2 doctor", () => {
    const missingPs = () => ({
      status: null,
      error: Object.assign(new Error("spawnSync ps ENOENT"), { code: "ENOENT" }),
    });

    // Stale recycled sleep 600 -> not_hq2d even with ps missing
    expect(
      classifyPidAsHq2Daemon(55501, {
        platform: "linux",
        readProcCmdline: () => "sleep\x00600\x00",
        execPs: missingPs,
      }),
    ).toBe("not_hq2d");

    // Live hq2d process -> hq2d even with ps missing
    expect(
      classifyPidAsHq2Daemon(55502, {
        platform: "linux",
        readProcCmdline: () => "/home/ubuntu/.bun/bin/bun\0/home/ubuntu/.hq2/app/dist/hq2d.mjs\0",
        execPs: missingPs,
      }),
    ).toBe("hq2d");

    // /proc ENOENT + kill(pid,0) ESRCH -> dead
    expect(
      classifyPidAsHq2Daemon(55503, {
        platform: "linux",
        readProcCmdline: () => {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
        probePidAlive: () => "dead",
        execPs: missingPs,
      }),
    ).toBe("dead");

    // /proc EACCES + ps missing -> unknown (conservative fail-safe)
    expect(
      classifyPidAsHq2Daemon(55504, {
        platform: "linux",
        readProcCmdline: () => {
          const err = new Error("EACCES") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
        probePidAlive: () => "alive",
        execPs: missingPs,
      }),
    ).toBe("unknown");

    // hq2 doctor actionable explanation when socket fails with ECONNREFUSED while hq2d.pid exists
    const home = makeTempDir("hq2-r4-doctor-");
    writeFileSync(join(home, "hq2d.pid"), "55504\n", "utf8");
    const connRefused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

    const unverifiedMsg = formatDaemonConnectFailureDiagnosis(connRefused, {
      hq2Home: home,
      platform: "linux",
      inspectPid: () => ({ pid: 55504, alive: true, sandboxBlocked: false }),
      classifyPid: () => "unknown",
    });
    expect(unverifiedMsg).toContain("unverified live PID (55504");
    expect(unverifiedMsg).toContain("procps/ps");
    expect(unverifiedMsg).toContain("hq2d.pid");

    const staleMsg = formatDaemonConnectFailureDiagnosis(connRefused, {
      hq2Home: home,
      platform: "linux",
      inspectPid: () => ({ pid: 55501, alive: true, sandboxBlocked: false }),
      classifyPid: () => "not_hq2d",
    });
    expect(staleMsg).toContain("stale/recycled PID (55501)");
    expect(staleMsg).toContain("hq2 restart");

    // When hq2d.pid does not exist and socket connect fails with ENOENT -> clear not-running diagnostic
    const emptyHome = makeTempDir("hq2-r4-doctor-empty-");
    const enoentErr = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
    const notRunningMsg = formatDaemonConnectFailureDiagnosis(enoentErr, {
      hq2Home: emptyHome,
      platform: "linux",
    });
    expect(notRunningMsg).toBe(
      `hq2d is not running at ${join(emptyHome, "hq2d.sock")}. Run hq2 or hq2 restart to start it.`,
    );
  });

  it("R4: `hq2 doctor` does not auto-start a failing daemon when hq2d is stopped and fails fast with a clear message", async () => {
    const emptyHome = makeTempDir("hq2-r4-doctor-nostart-");
    const prevHome = process.env.HQ2_HOME;
    process.env.HQ2_HOME = emptyHome;
    try {
      const startedAt = Date.now();
      await expect(runCli(["doctor"])).rejects.toThrow(
        new RegExp(`hq2d is not running at .*hq2d\\.sock\\. Run hq2 or hq2 restart to start it\\.`),
      );
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(existsSync(join(emptyHome, "hq2d.pid"))).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHome;
    }
  });

  it("R6: `hq2 team start` blocks uninstalled CLI with install hint unless --allow-missing-cli is passed", async () => {
    const createCalls: unknown[] = [];
    const makeMockClient = (installed: Array<"claude" | "codex" | "agy" | "grok">) =>
      ({
        snapshot: async () => makeSnapshot({ harnesses: makeFakeHarnessProbes(installed) }),
        call: async (method: string, params?: unknown) => {
          if (method === "team.create") {
            createCalls.push(params);
            return {
              team: {
                id: "t-r6",
                name: "alpha",
                boardChannel: "hq/alpha",
                cwd: "/tmp",
                createdAt: new Date().toISOString(),
              },
              sessions: [],
            };
          }
          return [];
        },
      }) as unknown as Hq2Client;

    // 1. Uninstalled claude -> fails non-zero with install hint and never calls team.create
    await expect(
      handleTeam(makeMockClient([]), ["start", "alpha", "--harness", "claude", "--agents", "2"]),
    ).rejects.toThrow(/Claude Code isn’t installed — install with:.*--allow-missing-cli/);
    expect(createCalls).toHaveLength(0);

    // 2. Explicit --allow-missing-cli override proceeds
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleTeam(makeMockClient([]), [
        "start",
        "alpha",
        "--harness",
        "claude",
        "--agents",
        "2",
        "--allow-missing-cli",
      ]);
      expect(createCalls).toHaveLength(1);

      // 3. Installed codex harness succeeds without override
      await handleTeam(makeMockClient(["codex"]), [
        "start",
        "beta",
        "--harness",
        "codex",
        "--agents",
        "1",
      ]);
      expect(createCalls).toHaveLength(2);

      // 4. Unconditionally calls harnesses.refresh even when snap.harnesses already has stale entries
      let refreshCount = 0;
      const staleFalseClient = {
        snapshot: async () => makeSnapshot({ harnesses: makeFakeHarnessProbes([]) }), // stale: claude available: false
        call: async (method: string, params?: unknown) => {
          if (method === "harnesses.refresh") {
            refreshCount += 1;
            return makeFakeHarnessProbes(["claude"]); // freshly installed claude!
          }
          if (method === "team.create") {
            createCalls.push(params);
            return {
              team: {
                id: "t-r6-fresh",
                name: "gamma",
                boardChannel: "hq/gamma",
                cwd: "/tmp",
                createdAt: new Date().toISOString(),
              },
              sessions: [],
            };
          }
          return [];
        },
      } as unknown as Hq2Client;
      await handleTeam(staleFalseClient, ["start", "gamma", "--harness", "claude", "--agents", "1"]);
      expect(refreshCount).toBe(1);
      expect(createCalls).toHaveLength(3);

      // 5. Conversely, catches newly uninstalled CLI when snap.harnesses still had stale available: true
      let removedRefreshCount = 0;
      const staleTrueClient = {
        snapshot: async () => makeSnapshot({ harnesses: makeFakeHarnessProbes(["claude"]) }), // stale: available: true
        call: async (method: string, params?: unknown) => {
          if (method === "harnesses.refresh") {
            removedRefreshCount += 1;
            return makeFakeHarnessProbes([]); // claude was uninstalled!
          }
          if (method === "team.create") {
            createCalls.push(params);
          }
          return [];
        },
      } as unknown as Hq2Client;
      await expect(
        handleTeam(staleTrueClient, ["start", "delta", "--harness", "claude", "--agents", "1"]),
      ).rejects.toThrow(/Claude Code isn’t installed — install with:/);
      expect(removedRefreshCount).toBe(1);
      expect(createCalls).toHaveLength(3);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("R6: excludes errored/crashed agents from sidebar 'N live' footer count and shows 'error'/'crashed' instead of 'asks you'", async () => {
    const team: Team = {
      id: "t-r6-ui",
      name: "ops",
      boardChannel: "hq/ops",
      cwd: "/tmp/repo",
      createdAt: new Date().toISOString(),
    };
    const mkSess = (id: string, name: string, status: AgentSession["status"]): AgentSession => ({
      id,
      name,
      teamId: team.id,
      harness: "claude",
      host: "local",
      cwd: "/tmp/repo",
      tmuxSession: `hq2-${id}`,
      desiredState: "running",
      status,
      statusDetail: status === "error" ? "Claude Code isn’t installed" : status === "crashed" ? "Exited 1" : undefined,
      runtimeMode: "protocol",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      settings: {},
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    });

    const snap = makeSnapshot({
      teams: [team],
      sessions: [
        mkSess("s-live", "miles", "completed"),
        mkSess("s-err", "monk", "error"),
        mkSess("s-crash", "coltrane", "crashed"),
      ],
      harnesses: makeFakeHarnessProbes(["claude"]),
    });
    const { backend } = makeTuiBackend(snap);
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: snap,
        backend,
        cwd: "/tmp/repo",
      }),
      { columns: 130, rows: 30 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    const frame = tui.lastFrame();
    // Only miles is live (not 3 live!)
    expect(frame).toContain("1 live");
    expect(frame).not.toContain("3 live");
    // Sidebar agent rows show 'error' and 'crashed', NEVER 'asks you' for those agents
    expect(frame).toMatch(/monk\s+error/);
    expect(frame).toMatch(/coltrane\s+crashed/);
    expect(frame).not.toMatch(/monk\s+asks you/);
    expect(frame).not.toMatch(/coltrane\s+asks you/);
  });

  it("R12 & R15: build ID equality checks all orders/dirty/missing without timestamp ordering, and hq2 doctor prints both builds + mismatch hint", async () => {
    // 1. Equality only: build-time vs commit-time timestamps, older vs newer, dirty IDs, missing daemonBuildId
    expect(isDaemonBuildMismatch("aaa1111-1700009999", "bbb2222-1700000100")).toBe(true);
    expect(isDaemonBuildMismatch("bbb2222-1700000100", "aaa1111-1700009999")).toBe(true);
    expect(isDaemonBuildMismatch("aaa1111-1000", "bbb2222-dirty-deadbeef")).toBe(true);
    expect(isDaemonBuildMismatch("aaa1111-1000", undefined)).toBe(true);
    expect(isDaemonBuildMismatch("aaa1111-1000", "")).toBe(true);
    expect(isDaemonBuildMismatch("aaa1111-1000", "aaa1111-1000")).toBe(false);
    expect(isDaemonBuildMismatch("dev", "bbb2222-2000")).toBe(false);
    expect(isDaemonBuildMismatch("dev", undefined)).toBe(false);

    // 2. Neutral action-first R20 banner copy in all orders, preview vs normal, fits cleanly at 120 cols, NEVER mentions kill, Older/updated, or bracketed key hints
    const cases = [
      {
        input: { daemonPid: 5150, daemonBuildId: "bbb2222-2000", clientBuildId: "aaa1111-1000", previewMode: false },
        expected: "▲ Run `hq2 restart` when idle (builds differ: daemon bbb2222-2000, TUI aaa1111-1000)",
      },
      {
        input: { daemonPid: 5150, daemonBuildId: "aaa1111-1000", clientBuildId: "bbb2222-2000", previewMode: false },
        expected: "▲ Run `hq2 restart` when idle (builds differ: daemon aaa1111-1000, TUI bbb2222-2000)",
      },
      {
        input: { daemonPid: 5150, daemonBuildId: "bbb2222-dirty-deadbeef", clientBuildId: "aaa1111-1000", previewMode: false },
        expected: "▲ Run `hq2 restart` when idle (builds differ: daemon bbb2222-dirty, TUI aaa1111-1000)",
      },
      {
        input: { daemonPid: 5150, daemonBuildId: undefined, clientBuildId: "aaa1111-1000", previewMode: false },
        expected: "▲ Run `hq2 restart` when idle (builds differ: daemon unknown, TUI aaa1111-1000)",
      },
    ];
    for (const c of cases) {
      const banner = formatDaemonBuildMismatchBanner(c.input);
      expect(banner).toBe(c.expected);
      expect(banner.length).toBeLessThanOrEqual(116); // fits cleanly inside 120 cols with 4-col padding
      expect(banner.startsWith("▲ Run `hq2 restart`")).toBe(true);
      expect(banner).not.toMatch(/\bkill\b/i);
      expect(banner).not.toMatch(/\[[a-z0-9]\]/i);
      expect(banner).not.toContain("Older daemon");
      expect(banner).not.toContain("Daemon updated");
    }
    const previewBanner = formatDaemonBuildMismatchBanner({
      daemonPid: 6160,
      daemonBuildId: undefined,
      clientBuildId: "aaa1111-1000",
      previewMode: true,
    });
    expect(previewBanner).toBe(
      "▲ Run `hq2 restart` when idle (preview builds differ: daemon unknown, TUI aaa1111-1000)",
    );
    expect(previewBanner.length).toBeLessThanOrEqual(116);

    // 3. R15: enrichDiagnosticsWithBuildInfo + printDiagnosticsSummary (mismatch, missing daemon build, matching)
    const mismatched = enrichDiagnosticsWithBuildInfo(
      { daemonPid: 9001, hostAlias: "local", daemonBuildId: "old-111" },
      "new-222",
    );
    expect(mismatched.daemonBuildId).toBe("old-111");
    expect(mismatched.cliBuildId).toBe("new-222");
    expect(mismatched.buildMismatch).toBe(true);

    const linesMismatch: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      linesMismatch.push(args.map(String).join(" "));
    });
    try {
      printDiagnosticsSummary(mismatched);
      expect(linesMismatch.join("\n")).toContain("Daemon build: old-111");
      expect(linesMismatch.join("\n")).toContain("CLI build: new-222");
      expect(linesMismatch.join("\n")).toContain(
        "Build mismatch — if you just upgraded, run `hq2 restart` when agents are idle.",
      );

      linesMismatch.length = 0;
      const missingDaemon = enrichDiagnosticsWithBuildInfo(
        { daemonPid: 9002, hostAlias: "local" },
        "new-222",
      );
      expect(missingDaemon.daemonBuildId).toBeNull();
      expect(missingDaemon.cliBuildId).toBe("new-222");
      expect(missingDaemon.buildMismatch).toBe(true);
      printDiagnosticsSummary(missingDaemon);
      expect(linesMismatch.join("\n")).toContain("Daemon build: unknown");
      expect(linesMismatch.join("\n")).toContain("CLI build: new-222");
      expect(linesMismatch.join("\n")).toContain("Build mismatch");

      linesMismatch.length = 0;
      const matching = enrichDiagnosticsWithBuildInfo(
        { daemonPid: 9003, hostAlias: "local", daemonBuildId: "same-333" },
        "same-333",
      );
      expect(matching.buildMismatch).toBe(false);
      printDiagnosticsSummary(matching);
      expect(linesMismatch.join("\n")).toContain("Daemon build: same-333");
      expect(linesMismatch.join("\n")).toContain("CLI build: same-333");
      expect(linesMismatch.join("\n")).not.toContain("Build mismatch");
    } finally {
      logSpy.mockRestore();
    }

    // 4. Live `hq2 doctor --json` against a real daemon exposes both daemonBuildId and cliBuildId
    const hq2Home = makeTempDir("hq2-r15-doctor-");
    const prevHome = process.env.HQ2_HOME;
    const daemon = new Hq2Daemon({
      hq2Home,
      buildId: "daemon-build-r15",
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: true });

    const jsonLines: string[] = [];
    const spy2 = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      jsonLines.push(args.map(String).join(" "));
    });
    try {
      process.env.HQ2_HOME = hq2Home;
      await runCli(["doctor", "--json"]);
      const parsed = JSON.parse(jsonLines.join("\n")) as Record<string, unknown>;
      expect(parsed.daemonBuildId).toBe("daemon-build-r15");
      expect(typeof parsed.cliBuildId).toBe("string");
      expect(typeof parsed.buildMismatch).toBe("boolean");
    } finally {
      spy2.mockRestore();
      if (prevHome === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHome;
    }
  });

  it("R13: deduplicates pending_upgrade Activity copy and refreshes an open TUI snapshot live across daemon restart", async () => {
    const hq2Home = makeTempDir("hq2-r13-restart-");
    writePendingUpgradeNotice(hq2Home, {
      buildId: "new-build-r13",
      installedAt: "2026-12-12T10:00:00.000Z",
      reason: "working_agents",
      workingAgentsCount: 1,
    });

    const daemonA = new Hq2Daemon({
      hq2Home,
      buildId: "old-build-r13",
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemonA.shutdown());
    await daemonA.start({ listenSocket: true });

    const client = new Hq2Client({
      hq2Home,
      autoStart: false,
      autoReconnect: true,
      reconnectIntervalMs: 40,
    });
    cleanups.push(() => client.close());
    await client.connect();
    const initialSnap = await client.snapshot();

    // Verify deduplicated pending_upgrade Activity item copy (requestText does NOT duplicate detail)
    const beforeActivity = buildActivityItems({
      snapshot: initialSnap,
      threads: [],
      transcriptsBySession: new Map(),
    });
    const upgradeItem = beforeActivity.awaiting.find((a) => a.kind === "pending_upgrade");
    expect(upgradeItem).toBeDefined();
    expect(upgradeItem!.title).toBe(
      "hq2 was upgraded to new-build-r13; restart when agents are idle",
    );
    expect(upgradeItem!.requestText).toBe(upgradeItem!.title);
    expect(upgradeItem!.detail).toBe(
      "Run hq2 restart when agents are idle (or install.sh --force-restart).",
    );
    expect(upgradeItem!.requestText).not.toContain(upgradeItem!.detail);

    // Mount an open TUI subscribed directly to Hq2Client (just like launchTui)
    const receivedSnapshots: DaemonSnapshot[] = [];
    const { backend: baseBackend } = makeTuiBackend(initialSnap);
    const liveBackend: WorkspaceRedesignBackend = {
      ...baseBackend,
      getSnapshot: () => client.snapshot(),
      subscribe: (listener) =>
        client.onEvent((evt) => {
          if (evt.type === "snapshot") receivedSnapshots.push(evt.snapshot);
          listener(evt);
        }),
    };
    const tui = await renderTui(
      createElement(WorkspaceApp, {
        initialSnapshot: {
          ...initialSnap,
          workspace: { ...createEmptyWorkspaceState(), lastConversationId: "activity" },
        },
        backend: liveBackend,
        cwd: "/tmp/repo",
        clientBuildId: "new-build-r13",
      }),
      { columns: 140, rows: 32 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // Before restart: mismatch banner AND pending_upgrade Activity item are visible
    expect(tui.lastFrame()).toContain("builds differ");
    expect(tui.lastFrame()).toContain("hq2 was upgraded to new-build-r13");

    // Simulate `hq2 restart`: stop daemonA and start daemonB with the upgraded buildId (clears pending-upgrade.json)
    await daemonA.shutdown();

    const daemonB = new Hq2Daemon({
      hq2Home,
      buildId: "new-build-r13",
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemonB.shutdown());
    // Override snapshot daemonPid on daemonB so we verify live PID refresh even inside the same test process
    const origGetSnapshot = daemonB.getSnapshot.bind(daemonB);
    daemonB.getSnapshot = () => ({ ...origGetSnapshot(), daemonPid: process.pid + 777 });
    await daemonB.start({ listenSocket: true });

    // Wait for Hq2Client's automatic reconnect to push the fresh snapshot into the open TUI
    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      !receivedSnapshots.some(
        (s) => s.daemonPid === process.pid + 777 && s.daemonBuildId === "new-build-r13",
      )
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    await tui.settle();

    const latestSnap = receivedSnapshots[receivedSnapshots.length - 1];
    expect(latestSnap).toBeDefined();
    expect(latestSnap!.daemonPid).toBe(process.pid + 777);
    expect(latestSnap!.daemonBuildId).toBe("new-build-r13");
    expect(latestSnap!.pendingUpgrade).toBeUndefined();

    // Open TUI automatically cleared BOTH the mismatch banner AND the resolved pending_upgrade Activity item!
    expect(tui.lastFrame()).not.toContain("builds differ");
    expect(tui.lastFrame()).not.toContain("hq2 was upgraded to new-build-r13");
  });

  it("R13 close() destroys the underlying Unix socket so one-shot CLI commands exit cleanly instead of hanging", async () => {
    const hq2Home = makeTempDir("hq2-r13-close-exit-");
    const daemon = new Hq2Daemon({
      hq2Home,
      buildId: "close-exit-build",
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: true });

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HQ2_HOME: hq2Home,
      HQ2_SOCKET: daemon.socketPath,
    };
    delete childEnv.HQ2_PREVIEW;

    const res = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolveExit) => {
        const child = spawn(
          process.execPath,
          ["run", resolve("src/cli/index.ts"), "ls"],
          { env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => {
          stdout += String(c);
        });
        child.stderr.on("data", (c) => {
          stderr += String(c);
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 5_000);
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          resolveExit({ code, signal, stdout, stderr });
        });
      },
    );

    expect(res.signal).toBeNull();
    expect(res.code).toBe(0);
  });
});

describe("Onboarding Batch F: M3 (local-only board CLI), M4 (immediate probe/skill refresh), M5 (page run --help & TTY), M7 (clean TUI exit)", () => {
  it("M3: local-only mode makes `hq2 board post` and `hq2 board read <channel>` work across #hq/foo, hq/foo, foo, team:<id>, group:<id> with --as & HQ2_SESSION_ID", async () => {
    const hq2Home = makeTempDir("hq2-batch-f-m3-");
    const team: Team = {
      id: "team-foo",
      name: "foo",
      boardChannel: "hq/foo",
      cwd: hq2Home,
      createdAt: new Date().toISOString(),
    };
    const agentSess: AgentSession = {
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
    };
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, teams: [team], sessions: [agentSess], hosts: [] }, null, 2),
      "utf8",
    );

    const vercelCalls: string[][] = [];
    const boardRouter = new BoardRouter({
      boardConfig: undefined, // local-only mode
      runner: async (_cmd, args) => {
        vercelCalls.push(args);
        throw new Error("spawn vercel ENOENT");
      },
      useDirectHttp: false,
    });
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(undefined, ["hq2-sess-foo-lead"]),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: true });

    // Create a local group conversation as well
    const group = daemon.workspaceStore.createGroup({
      name: "ops-sync",
      memberSessionIds: [agentSess.id],
    });

    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    await client.connect();

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    cleanups.push(() => logSpy.mockRestore());

    // 1. Human post via `#hq/foo`
    logs.length = 0;
    await handleBoard(client, ["post", "#hq/foo", "Human kickoff in local-only mode", "--json"]);
    const post1 = JSON.parse(logs.join("\n")) as BoardMessage;
    expect(post1.id).toMatch(/^local_/);
    expect(post1.channel).toBe("hq/foo");
    expect(post1.by?.name).toBe("you");

    // 2. Agent post via `hq/foo` with `--as foo-lead`
    logs.length = 0;
    await handleBoard(client, ["post", "hq/foo", "Agent reply via --as", "--as", "foo-lead", "--json"]);
    const post2 = JSON.parse(logs.join("\n")) as BoardMessage;
    expect(post2.id).toMatch(/^local_/);
    expect(post2.channel).toBe("hq/foo");
    expect(post2.by?.profile).toBe("foo-lead");

    // 3. Agent post via bare `foo` using HQ2_SESSION_ID attribution
    const prevSid = process.env.HQ2_SESSION_ID;
    const prevProf = process.env.HQ2_BOARD_PROFILE;
    try {
      process.env.HQ2_SESSION_ID = agentSess.id;
      delete process.env.HQ2_BOARD_PROFILE;
      logs.length = 0;
      await handleBoard(client, ["post", "foo", "Attributed via HQ2_SESSION_ID", "--json"]);
      const post3 = JSON.parse(logs.join("\n")) as BoardMessage;
      expect(post3.id).toMatch(/^local_/);
      expect(post3.channel).toBe("hq/foo");
      expect(post3.by?.profile).toBe("foo-lead");
    } finally {
      if (prevSid === undefined) delete process.env.HQ2_SESSION_ID;
      else process.env.HQ2_SESSION_ID = prevSid;
      if (prevProf === undefined) delete process.env.HQ2_BOARD_PROFILE;
      else process.env.HQ2_BOARD_PROFILE = prevProf;
    }

    // 4. Post via `team:<id>` and `group:<id>`
    logs.length = 0;
    await handleBoard(client, ["post", `team:${team.id}`, "Posted by team id", "--json"]);
    const postTeamId = JSON.parse(logs.join("\n")) as BoardMessage;
    expect(postTeamId.channel).toBe("hq/foo");

    logs.length = 0;
    await handleBoard(client, ["post", `group:${group.id}`, "Posted by group id", "--json"]);
    const postGroupId = JSON.parse(logs.join("\n")) as BoardMessage;
    expect(postGroupId.channel).toBe(group.boardChannel);

    // 5. Read back via `#hq/foo`, `hq/foo`, `foo`, `team:<id>`, `group:<id>`, and thread ID
    for (const selector of ["#hq/foo", "hq/foo", "foo", `team:${team.id}`]) {
      logs.length = 0;
      await handleBoard(client, ["read", selector, "--json"]);
      const threads = JSON.parse(logs.join("\n")) as Array<{ id: string; title: string; channel: string }>;
      expect(threads.length).toBeGreaterThanOrEqual(4);
      expect(threads.some((t) => t.id === post1.id)).toBe(true);
      expect(threads.some((t) => t.id === post2.id)).toBe(true);
      expect(threads.some((t) => t.id === postTeamId.id)).toBe(true);
    }

    logs.length = 0;
    await handleBoard(client, ["read", `group:${group.id}`, "--json"]);
    const groupThreads = JSON.parse(logs.join("\n")) as Array<{ id: string; channel: string }>;
    expect(groupThreads.some((t) => t.id === postGroupId.id)).toBe(true);

    logs.length = 0;
    await handleBoard(client, ["read", post2.id]);
    expect(logs.join("\n")).toContain("Agent reply via --as");
    expect(logs.join("\n")).toContain("@foo-lead");

    // 6. Unknown channel fails cleanly with local hint instead of invoking vercel
    await expect(
      handleBoard(client, ["post", "nonexistent-ch", "Should fail locally"]),
    ).rejects.toThrow(/No local team or group matches channel.*#hq\/foo/i);
    expect(vercelCalls).toHaveLength(0);
  });

  it("M3: preserves Vercel Board routing when Board IS configured", async () => {
    const hq2Home = makeTempDir("hq2-batch-f-m3-configured-");
    writeFileSync(
      join(hq2Home, "config.json"),
      JSON.stringify({ board: { url: "https://board.test.local" } }, null, 2),
      "utf8",
    );
    const runnerCalls: string[][] = [];
    const boardRouter = new BoardRouter({
      boardConfig: { url: "https://board.test.local" },
      runner: async (_cmd, args) => {
        runnerCalls.push(args);
        if (args[0] === "board" && args[1] === "post") {
          return {
            stdout: JSON.stringify({
              message: {
                id: "msg_remote_1",
                channel: args[2],
                text: args[3],
                createdAt: new Date().toISOString(),
                by: { name: "meir" },
              },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            messages: [
              {
                id: "msg_remote_1",
                channel: "hq/foo",
                text: "Remote board post",
                createdAt: new Date().toISOString(),
                by: { name: "meir" },
              },
            ],
          }),
          stderr: "",
        };
      },
      useDirectHttp: false,
    });
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: false });

    const posted = await daemon.postBoardMessage("hq/foo", "Remote board post");
    expect(posted?.id).toBe("msg_remote_1");
    const threads = await daemon.listBoardThreads("hq/foo");
    expect(threads.some((t) => t.id === "msg_remote_1")).toBe(true);
    expect(runnerCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("M4: `hq2 doctor` and `hq2 team start` refresh harness probes and trigger ensureHarnessSkillLinks immediately", async () => {
    const tmp = makeTempDir("hq2-batch-f-m4-");
    const fakeHome = join(tmp, "home");
    const hq2Home = join(fakeHome, ".hq2");
    mkdirSync(hq2Home, { recursive: true });
    // Pre-install primary skill (~/.agents/skills/hq2) while ~/.codex & ~/.grok do NOT exist yet
    ensureHq2AgentSkills({ homeDir: fakeHome, hq2Home });
    expect(existsSync(join(fakeHome, ".codex", "skills", "hq2"))).toBe(false);

    const daemon = new Hq2Daemon({
      hq2Home,
      homeDir: fakeHome,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: true,
      watchdogIntervalMs: 60_000,
      harnessRefreshIntervalMs: 0,
    });
    cleanups.push(() => daemon.shutdown());
    await daemon.start({ listenSocket: true });

    // User installs codex after hq2d started -> ~/.codex appears
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    expect(existsSync(join(fakeHome, ".codex", "skills", "hq2"))).toBe(false);

    // 1. Running `hq2 doctor --json` against live daemon triggers harnesses.refresh + ensureHarnessSkillLinks immediately
    const prevHq2Home = process.env.HQ2_HOME;
    const prevSocket = process.env.HQ2_SOCKET;
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    try {
      process.env.HQ2_HOME = hq2Home;
      process.env.HQ2_SOCKET = daemon.socketPath;
      await runCli(["doctor", "--json"]);
      expect(existsSync(join(fakeHome, ".codex", "skills", "hq2"))).toBe(true);
    } finally {
      logSpy.mockRestore();
      if (prevHq2Home === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHq2Home;
      if (prevSocket === undefined) delete process.env.HQ2_SOCKET;
      else process.env.HQ2_SOCKET = prevSocket;
    }

    // 2. User installs grok later -> `hq2 team start` (even with 0 agents!) refreshes harnesses and links ~/.grok/skills/hq2 immediately
    mkdirSync(join(fakeHome, ".grok"), { recursive: true });
    expect(existsSync(join(fakeHome, ".grok", "skills", "hq2"))).toBe(false);

    const client = new Hq2Client({ hq2Home, autoStart: false });
    cleanups.push(() => client.close());
    await client.connect();
    const logSpy2 = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleTeam(client, ["start", "m4-empty", "--cwd", fakeHome]);
      expect(existsSync(join(fakeHome, ".grok", "skills", "hq2"))).toBe(true);
    } finally {
      logSpy2.mockRestore();
    }
  });

  it("M5: `hq2 page run --help` / `-h` exits cleanly without reading stdin, and interactive TTY stdin refuses to hang", async () => {
    const stdinSpy = vi.fn(async () => '{"threadId":"t1","code":"return 1;"}');

    for (const flag of ["--help", "-h"]) {
      const out: string[] = [];
      await runPageCli(["run", flag], {
        stdout: (line) => out.push(line),
        stdinText: stdinSpy,
        stdinIsTTY: true,
      });
      expect(out.join("\n")).toContain("hq2 page run");
      expect(out.join("\n")).toContain("--json-stdin");
    }
    expect(stdinSpy).not.toHaveBeenCalled();

    // Interactive TTY stdin without piped input throws usage error immediately without calling stdinText
    await expect(
      runPageCli(["run"], {
        stdinIsTTY: true,
        stdinText: stdinSpy,
      }),
    ).rejects.toThrow(/interactive TTY[\s\S]*Usage:/i);
    expect(stdinSpy).not.toHaveBeenCalled();

    // `hq2 page apply` also guards interactive TTY stdin
    await expect(
      runPageCli(["apply"], {
        stdinIsTTY: true,
        stdinText: stdinSpy,
      }),
    ).rejects.toThrow(/interactive TTY[\s\S]*Usage:/i);
    expect(stdinSpy).not.toHaveBeenCalled();
  });

  it("M7: suppresses spurious `ot_session_post_stdout failed: OutputFailed` teardown errors on clean TUI exit while still logging real errors", async () => {
    const outputFailedErr = Object.assign(
      new Error("ot_session_post_stdout failed: OutputFailed"),
      { name: "NativeError", status: -15 },
    );
    expect(isBenignTerminalCloseError(outputFailedErr)).toBe(true);
    expect(isBenignTerminalCloseError(new Error("TypeError: undefined is not a function"))).toBe(
      false,
    );
    // Active filesystem EIO/EPIPE error must NEVER be suppressed (A103@1)
    const fsEioErr = Object.assign(new Error("Could not save draft to the local filesystem"), {
      code: "EIO",
      syscall: "write",
      path: "/tmp/draft.json",
    });
    expect(isBenignTerminalCloseError(fsEioErr)).toBe(false);
    expect(isBenignTerminalCloseError(fsEioErr, { tearingDown: true })).toBe(false);
    expect(isBenignTuiTeardownLog([outputFailedErr], false)).toBe(true);
    expect(
      isBenignTuiTeardownLog(["Error disabling raw mode:", new Error("setRawMode failed with errno: 1")], true),
    ).toBe(true);
    expect(isBenignTuiTeardownLog(["Real bug in component"], true)).toBe(false);

    // Mount with a real OpenTUI test renderer whose idle() and closed reject with OutputFailed on app.exit()
    const hq2Home = makeTempDir("hq2-batch-f-m7-");
    const prevHq2Home = process.env.HQ2_HOME;
    process.env.HQ2_HOME = hq2Home;
    try {
      const { createTestRenderer } = createRequire(import.meta.url)(
        "@opentui/core/testing",
      ) as typeof import("@opentui/core/testing");
      const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
      const testRenderer = setup.renderer;

      let rejectClosed!: (err: unknown) => void;
      const rejectingClosed = new Promise<void>((_res, rej) => {
        rejectClosed = rej;
      });
      const origDestroy = testRenderer.destroy.bind(testRenderer);
      testRenderer.idle = () => Promise.reject(outputFailedErr);
      Object.defineProperty(testRenderer, "closed", {
        configurable: true,
        get: () => rejectingClosed,
      });
      testRenderer.destroy = () => {
        // Simulate OpenTUI emitting OutputFailed + raw mode noise during teardown
        console.error(outputFailedErr);
        console.error("Error disabling raw mode:", new Error("setRawMode failed with errno: 1"));
        origDestroy();
        rejectClosed(outputFailedErr);
      };

      const crashExit = vi.fn();
      const crashWrite = vi.fn();
      let exitFn: (() => void) | null = null;
      function QuitHarness() {
        const app = useApp();
        exitFn = app.exit;
        return null;
      }

      const mounted = await mount(createElement(QuitHarness), {
        renderer: async () => testRenderer,
        crash: { write: crashWrite, exit: crashExit },
      });

      await vi.waitFor(() => expect(exitFn).not.toBeNull(), { timeout: 2_000 });
      exitFn!();
      await mounted.waitUntilExit();

      expect(crashExit).not.toHaveBeenCalled();
      expect(crashWrite).not.toHaveBeenCalled();
      const tuiLogPath = getTuiLogPath(hq2Home);
      const tuiLogContent = existsSync(tuiLogPath) ? readFileSync(tuiLogPath, "utf8") : "";
      expect(tuiLogContent).not.toContain("ot_session_post_stdout");
      expect(tuiLogContent).not.toContain("OutputFailed");
      expect(tuiLogContent).not.toContain("Error disabling raw mode");
    } finally {
      if (prevHq2Home === undefined) delete process.env.HQ2_HOME;
      else process.env.HQ2_HOME = prevHq2Home;
    }
  });

  it("Fable #184 #1: `hq2 board post` and `hq2 board reply` always surface a clear non-empty error when BOARD_URL is configured and the write fails", async () => {
    const prevBoardUrl = process.env.BOARD_URL;
    const hq2Home = makeTempDir("hq2-fable184-board-err-");
    process.env.BOARD_URL = "https://board.unauth.example.test";
    cleanups.push(() => {
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL;
      else process.env.BOARD_URL = prevBoardUrl;
    });

    // 1. Empty stderr / banner-only stderr (`Vercel CLI 50.1.0\n`) on `board post` and `board reply`
    const failingRouter = new BoardRouter({
      runner: async (_cmd, args) => {
        if (args[1] === "post") {
          const err = Object.assign(new Error(""), { stderr: "Vercel CLI 50.1.0\n", stdout: "" });
          throw err;
        }
        const err = Object.assign(new Error(""), { stderr: "   \n", stdout: "" });
        throw err;
      },
      useDirectHttp: false,
    });
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: makeFakeTmux(),
      boardRouter: failingRouter,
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

    await expect(handleBoard(client, ["post", "hq/foo", "Hello world"])).rejects.toThrow(
      /Board is configured \(https:\/\/board\.unauth\.example\.test\) but the post failed: .+/i,
    );
    await expect(handleBoard(client, ["reply", "msg_remote_99", "Follow up"])).rejects.toThrow(
      /Board is configured \(https:\/\/board\.unauth\.example\.test\) but the reply failed: .+/i,
    );

    // 2. Explicit Vercel auth failure message is preserved inside the clear Board-configured error
    const authFailRouter = new BoardRouter({
      runner: async () => {
        const err = Object.assign(new Error("Command failed"), {
          stderr: "Vercel CLI 50.1.0\nError: No existing credentials found. Please run `vercel login`\n",
          stdout: "",
        });
        throw err;
      },
      useDirectHttp: false,
    });
    await expect(
      authFailRouter.postMessage({ channel: "hq/foo", text: "Need auth" }),
    ).rejects.toThrow(
      /Board is configured \(https:\/\/board\.unauth\.example\.test\) but the post failed:.*vercel login/i,
    );
    await expect(
      authFailRouter.replyToThread({ threadId: "msg_1", text: "Need auth reply" }),
    ).rejects.toThrow(
      /Board is configured \(https:\/\/board\.unauth\.example\.test\) but the reply failed:.*vercel login/i,
    );
  });
});
