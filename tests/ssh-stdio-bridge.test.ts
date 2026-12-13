import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { LINUX_SYSTEMD_UNIT_NAME, MACOS_LAUNCH_AGENT_LABEL, renderLaunchdPlist, renderSystemdUnit } from "../src/daemon/boot.js";
import { Hq2Client } from "../src/daemon/client.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { TmuxController } from "../src/daemon/tmux.js";
import {
  buildSshAttachArgs,
  buildSshBootstrapCommand,
  buildSshDaemonStdioArgs,
  buildSshDoctorCommand,
  describeCapabilityMismatch,
  formatSshDiagnostic,
  HQ2_DOCTOR_LINE_PREFIX,
  parseDoctorOutput,
  REMOTE_STANDARD_USER_PATH_PREFIX,
  RemoteHostProxy,
  wrapRemoteLoginShell,
} from "../src/daemon/ssh-host.js";
import { shellQuote } from "../src/daemon/tmux.js";
import type {
  AgentSession,
  DaemonSnapshot,
  HostConfig,
  Hq2DaemonState,
  PendingWorkCleanupRequest,
} from "../src/shared/protocol.js";
import {
  HQ2_DAEMON_HANDSHAKE_PREFIX,
  type Hq2HandshakePayload,
  NdjsonRpcPeer,
} from "../src/shared/rpc-stdio.js";

const entryTs = resolve(process.cwd(), "src/daemon/entry.ts");

function makeIsolatedEnv(hq2Home: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HQ2_HOME: hq2Home,
    HQ2_NO_GLOBAL_HOOKS: "1",
  };
  delete env.HQ2_SOCKET;
  delete env.HQ2_SESSION_ID;
  delete env.HQ2_SESSION_KIND;
  delete env.HQ2_WORK_ID;
  delete env.HQ2_PREVIEW;
  return {
    ...env,
    ...(extra ?? {}),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(child: ChildProcess, timeoutMs = 5_000): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise<number | null>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      rejectExit(new Error(`Timed out waiting for child pid ${child.pid} to exit`));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function stopDaemonInHome(hq2Home: string): Promise<void> {
  const pidPath = join(hq2Home, "hq2d.pid");
  if (!existsSync(pidPath)) return;
  const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  await waitForPidExit(pid, 4_000);
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function waitForSocketReady(hq2Home: string, timeoutMs = 12_000): Promise<number> {
  const sockPath = join(hq2Home, "hq2d.sock");
  const pidPath = join(hq2Home, "hq2d.pid");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(sockPath) && existsSync(pidPath)) {
      const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
      if (Number.isFinite(pid) && pid > 0 && isPidAlive(pid)) {
        const probe = new Hq2Client({ hq2Home, autoStart: false, connectTimeoutMs: 1_000 });
        try {
          await probe.connect();
          const handshakePid = probe.handshake?.pid ?? pid;
          probe.close();
          return handshakePid;
        } catch {
          probe.close();
        }
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for socket daemon in ${hq2Home}`);
}

interface StdioBridgeHandle {
  child: ChildProcess;
  peer: NdjsonRpcPeer;
  handshake: Hq2HandshakePayload;
  closeClient: () => Promise<number | null>;
}

async function launchStdioBridge(
  hq2Home: string,
  extraArgs: string[] = [],
  extraEnv?: Record<string, string>,
): Promise<StdioBridgeHandle> {
  const child = spawn(process.execPath, [entryTs, "--stdio", ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    env: makeIsolatedEnv(hq2Home, extraEnv),
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const peer = new NdjsonRpcPeer(child.stdout!, child.stdin!, {
    role: "client",
    requireHandshake: true,
  });

  try {
    const handshake = await peer.waitForHandshake(15_000);
    return {
      child,
      peer,
      handshake,
      closeClient: async () => {
        peer.dispose();
        child.stdin?.end();
        return waitForExit(child, 5_000);
      },
    };
  } catch (err) {
    peer.dispose();
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    throw new Error(
      `Stdio bridge handshake failed: ${err instanceof Error ? err.message : String(err)}${stderr ? `\nstderr: ${stderr}` : ""}`,
    );
  }
}

describe("Phase 0: SSH --stdio single-daemon socket bridge & non-login PATH", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        try {
          await fn();
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });

  it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "reserves the restart gap for the supervisor when a pre-upgrade client launches the daemon directly",
    async () => {
      const home = mkdtempSync("/tmp/hq2-owner-");
      const hq2Home = join(home, ".hq2");
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      mkdirSync(hq2Home);
      const cli = resolve("bin/hq2.mjs");
      const mac = process.platform === "darwin";
      const service = mac
        ? join(home, "Library/LaunchAgents", MACOS_LAUNCH_AGENT_LABEL + ".plist")
        : join(home, ".config/systemd/user", LINUX_SYSTEMD_UNIT_NAME);
      mkdirSync(dirname(service), { recursive: true });
      writeFileSync(service, (mac ? renderLaunchdPlist : renderSystemdUnit)({ homeDir: home, hq2Bin: cli }));
      // Only the OS manager is simulated. It reports no PID during the gap, and
      // subsequently the PID it launched. No live service commands may run here.
      const manager = mac ? "launchctl" : "systemctl";
      writeFileSync(join(home, manager), [
        "#!/bin/sh",
        'pid=$(cat "$HOME/manager-pid") || exit 1',
        mac
          ? 'test "$1" = print || exit 2; if [ "$pid" = 0 ]; then echo "state = spawn scheduled"; else echo "state = running"; echo "pid = $pid"; fi'
          : 'test "$2" = show || exit 2; echo "LoadState=loaded"; echo "ActiveState=activating"; echo "MainPID=$pid"',
      ].join("\n"), { mode: 0o755 });
      const env = makeIsolatedEnv(hq2Home, {
        HOME: home, PATH: `${home}:${process.env.PATH}`, HQ2_DEV: "1",
        HQ2_TMUX_SOCKET: `hq2-owner-${process.pid}-${Date.now()}`,
      });
      delete env.NODE_ENV; // An installed service does not set this, even in source mode.
      const managerPid = join(home, "manager-pid");
      writeFileSync(managerPid, "0");

      // The Dec 10 client execs the entry directly and passes no supervisor flag.
      const detached = spawn(process.execPath, [entryTs], { env, stdio: "ignore" });
      cleanups.push(() => { if (detached.exitCode === null) detached.kill("SIGKILL"); });
      expect(await waitForExit(detached)).toBe(1);
      expect(existsSync(join(hq2Home, "hq2d.pid"))).toBe(false);
      expect(existsSync(join(hq2Home, "hq2d.sock"))).toBe(false);

      // An inherited service environment is not evidence of process ownership.
      env.XPC_SERVICE_NAME = MACOS_LAUNCH_AGENT_LABEL;
      env.INVOCATION_ID = "ab".repeat(16);
      writeFileSync(join(hq2Home, "boot.json"), JSON.stringify({
        mode: "managed", manager: mac ? "launchd" : "systemd", confirmedAt: new Date().toISOString(),
      }));
      rmSync(managerPid);
      const unverified = spawn(process.execPath, [entryTs], { env, stdio: "ignore" });
      cleanups.push(() => { if (unverified.exitCode === null) unverified.kill("SIGKILL"); });
      expect(await waitForExit(unverified)).toBe(1);
      expect(existsSync(join(hq2Home, "hq2d.pid"))).toBe(false);
      expect(existsSync(join(hq2Home, "hq2d.sock"))).toBe(false);

      // Publish the job PID before exec, as a supervisor does. The child can now
      // query immediately without racing a write in this test process.
      const supervised = spawn("/bin/sh", [
        "-c", 'echo "$$" > "$HOME/manager-pid" && exec "$@"',
        "hq2-test-manager", process.execPath, cli, "daemon",
      ], { env, stdio: "ignore" });
      cleanups.push(async () => {
        if (supervised.exitCode === null && supervised.signalCode === null) {
          supervised.kill("SIGTERM");
          await waitForExit(supervised).catch(() => supervised.kill("SIGKILL"));
        }
      });
      expect(await waitForSocketReady(hq2Home)).toBe(supervised.pid);
      expect(Number(readFileSync(join(hq2Home, "hq2d.pid"), "utf8"))).toBe(supervised.pid);

      const intruder = spawn(process.execPath, [entryTs, "--replace"], { env, stdio: "ignore" });
      cleanups.push(() => { if (intruder.exitCode === null) intruder.kill("SIGKILL"); });
      expect(await waitForExit(intruder)).toBe(1);
      expect(await waitForSocketReady(hq2Home)).toBe(supervised.pid);
    },
  );

  it("bridges simultaneous --stdio clients to one persistent socket daemon without shutting it down on disconnect", async () => {
    const hq2Home = mkdtempSync(join("/tmp", "hq2-bridge-"));
    const tmuxSock = `hq2-bridge-${process.pid}-${Date.now()}`;
    const daemonChild = spawn(process.execPath, [entryTs, "--host-alias", "builder"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: makeIsolatedEnv(hq2Home, { HQ2_TMUX_SOCKET: tmuxSock }),
    });

    cleanups.push(async () => {
      try {
        daemonChild.kill("SIGTERM");
      } catch {
        // ignore
      }
      await stopDaemonInHome(hq2Home);
      rmSync(hq2Home, { recursive: true, force: true });
    });

    const daemonPid = await waitForSocketReady(hq2Home);
    expect(daemonPid).toBe(daemonChild.pid);

    // Launch two simultaneous --stdio bridge clients against the same HQ2_HOME
    const [client1, client2] = await Promise.all([
      launchStdioBridge(hq2Home, ["--host-alias", "mini-a"], { HQ2_TMUX_SOCKET: tmuxSock }),
      launchStdioBridge(hq2Home, ["--host-alias", "mini-b"], { HQ2_TMUX_SOCKET: tmuxSock }),
    ]);

    cleanups.push(async () => {
      try {
        client1.child.kill("SIGTERM");
      } catch {}
      try {
        client2.child.kill("SIGTERM");
      } catch {}
    });

    // Both handshakes must match the exact persistent socket daemon PID & advertise capabilities
    expect(client1.handshake.pid).toBe(daemonPid);
    expect(client2.handshake.pid).toBe(daemonPid);
    expect(client1.handshake.capabilities).toContain("stdio-socket-bridge");
    expect(client1.handshake.capabilities).toContain("teleport-v1");
    expect(client2.handshake.capabilities).toContain("stdio-socket-bridge");
    expect(client2.handshake.capabilities).toContain("teleport-v1");

    // Mutate daemon state through client 1 so we can verify state persists across reconnects
    await client1.peer.call("workspace.setLastConversation", {
      conversationId: "group:bridge-persistence-check",
    });
    const ws1 = await client1.peer.call<{ lastConversationId?: string }>("workspace.get");
    expect(ws1.lastConversationId).toBe("group:bridge-persistence-check");

    // Close client 1 via stdin EOF -> bridge exits cleanly with 0, persistent daemon stays alive!
    const exitCode1 = await client1.closeClient();
    expect(exitCode1).toBe(0);
    expect(isPidAlive(daemonPid)).toBe(true);

    // Client 2 must remain completely healthy and able to call snapshot and __ping
    const pong = await client2.peer.call<{ pong: number }>("__ping");
    expect(typeof pong.pong).toBe("number");
    const snap2 = await client2.peer.call<DaemonSnapshot>("snapshot");
    expect(snap2.hostAlias).toBe("builder");
    const ws2 = await client2.peer.call<{ lastConversationId?: string }>("workspace.get");
    expect(ws2.lastConversationId).toBe("group:bridge-persistence-check");

    // Close client 2 as well -> persistent daemon must STILL stay alive
    const exitCode2 = await client2.closeClient();
    expect(exitCode2).toBe(0);
    expect(isPidAlive(daemonPid)).toBe(true);

    // Reconnect a 3rd --stdio client -> exact same daemon PID and preserved state!
    const client3 = await launchStdioBridge(hq2Home, ["--host-alias", "mini-c"], {
      HQ2_TMUX_SOCKET: tmuxSock,
    });
    cleanups.push(async () => {
      try {
        client3.child.kill("SIGTERM");
      } catch {}
    });

    expect(client3.handshake.pid).toBe(daemonPid);
    const snap3 = await client3.peer.call<DaemonSnapshot>("snapshot");
    expect(snap3.hostAlias).toBe("builder");
    const ws3 = await client3.peer.call<{ lastConversationId?: string }>("workspace.get");
    expect(ws3.lastConversationId).toBe("group:bridge-persistence-check");

    const exitCode3 = await client3.closeClient();
    expect(exitCode3).toBe(0);
    expect(isPidAlive(daemonPid)).toBe(true);
  }, 25_000);

  it("auto-starts one persistent socket daemon in a fresh HQ2_HOME and joins a second --stdio client to the same PID", async () => {
    const hq2Home = mkdtempSync(join("/tmp", "hq2-autostart-"));
    const tmuxSock = `hq2-auto-${process.pid}-${Date.now()}`;

    cleanups.push(async () => {
      await stopDaemonInHome(hq2Home);
      rmSync(hq2Home, { recursive: true, force: true });
    });

    // Cold auto-start via --stdio (two simultaneous clients racing on a fresh HQ2_HOME)
    const [clientA, clientB] = await Promise.all([
      launchStdioBridge(hq2Home, ["--host-alias", "remote-auto"], { HQ2_TMUX_SOCKET: tmuxSock }),
      launchStdioBridge(hq2Home, ["--host-alias", "remote-auto"], { HQ2_TMUX_SOCKET: tmuxSock }),
    ]);

    cleanups.push(async () => {
      try {
        clientA.child.kill("SIGTERM");
      } catch {}
      try {
        clientB.child.kill("SIGTERM");
      } catch {}
    });

    expect(clientA.handshake.pid).toBeGreaterThan(0);
    expect(clientB.handshake.pid).toBe(clientA.handshake.pid);
    expect(clientA.handshake.pid).not.toBe(clientA.child.pid);
    expect(clientB.handshake.pid).not.toBe(clientB.child.pid);
    expect(clientA.handshake.hostAlias).toBe("remote-auto");
    expect(clientA.handshake.capabilities).toContain("stdio-socket-bridge");

    // Verify pidfile matches the single auto-started daemon
    const recordedPid = Number.parseInt(readFileSync(join(hq2Home, "hq2d.pid"), "utf8").trim(), 10);
    expect(recordedPid).toBe(clientA.handshake.pid);

    // Closing client A leaves daemon running and client B working
    expect(await clientA.closeClient()).toBe(0);
    expect(isPidAlive(recordedPid)).toBe(true);
    const pong = await clientB.peer.call<{ pong: number }>("__ping");
    expect(typeof pong.pong).toBe("number");
    expect(await clientB.closeClient()).toBe(0);
    expect(isPidAlive(recordedPid)).toBe(true);
  }, 25_000);

  it("builds login-shell PATH-safe SSH commands (including mise shims) and passes --host-alias in RemoteHostProxy", () => {
    const host: HostConfig = {
      alias: "gpu box",
      target: "ops@gpu.tailnet",
      sshOptions: ["-p", "2222"],
      addedAt: "2026-12-08T00:00:00Z",
    };

    expect(REMOTE_STANDARD_USER_PATH_PREFIX).toContain("$HOME/.local/share/mise/shims");
    const expectedPathExport = `export PATH="${REMOTE_STANDARD_USER_PATH_PREFIX}:$PATH"`;

    // 1. doctorSshHost command (wrapped in POSIX login shell + anchored output lines)
    const doctorCmd = buildSshDoctorCommand();
    expect(doctorCmd).toContain('exec "$SHELL" -lc "$1"');
    expect(doctorCmd).toContain(expectedPathExport);
    expect(doctorCmd).toContain(`${HQ2_DOCTOR_LINE_PREFIX}PLATFORM=`);
    expect(doctorCmd).toContain("command -v hq2");
    expect(doctorCmd).toContain("command -v claude");
    expect(doctorCmd).toContain("command -v codex");
    expect(doctorCmd).toContain("command -v agy");
    expect(doctorCmd).toContain("command -v grok");
    expect(doctorCmd).toContain("command -v vercel");

    // 2. bootstrapSshHost command
    const bootstrapCmd = buildSshBootstrapCommand(host, { previewMode: false });
    expect(bootstrapCmd).toBe(wrapRemoteLoginShell("hq2 internal install-boot"));

    // 3. RemoteHostProxy.connect command (--stdio + quoted --host-alias + login shell wrapper)
    const stdioArgs = buildSshDaemonStdioArgs(host, { previewMode: false });
    expect(stdioArgs).toContain("-T");
    expect(stdioArgs).toContain("BatchMode=yes");
    expect(stdioArgs).toContain("-p");
    expect(stdioArgs).toContain("2222");
    expect(stdioArgs[stdioArgs.length - 2]).toBe("ops@gpu.tailnet");
    expect(stdioArgs.at(-1)).toBe(
      wrapRemoteLoginShell("hq2 daemon --stdio --host-alias 'gpu box'"),
    );

    // 4. buildSshAttachArgs command (login shell wrapper + quoted session)
    const attachArgs = buildSshAttachArgs(host, "s_miles", { previewMode: false });
    expect(attachArgs[0]).toBe("-t");
    expect(attachArgs.at(-1)).toBe(wrapRemoteLoginShell("hq2 attach s_miles"));

    // 5. Preview mode keeps isolated remotePreviewCommand inside login shell wrapper
    const previewHost: HostConfig = {
      ...host,
      alias: "builder",
      remotePreviewCommand: "HQ2_HOME=/tmp/p HQ2_PREVIEW=1 /opt/hq2-preview/bin/hq2",
    };
    const previewStdioArgs = buildSshDaemonStdioArgs(previewHost, { previewMode: true });
    expect(previewStdioArgs.at(-1)).toBe(
      wrapRemoteLoginShell(
        "HQ2_HOME=/tmp/p HQ2_PREVIEW=1 /opt/hq2-preview/bin/hq2 daemon --stdio --host-alias builder",
      ),
    );
    const previewAttachArgs = buildSshAttachArgs(previewHost, "s_miles", { previewMode: true });
    expect(previewAttachArgs.at(-1)).toBe(
      wrapRemoteLoginShell("HQ2_HOME=/tmp/p HQ2_PREVIEW=1 /opt/hq2-preview/bin/hq2 attach s_miles"),
    );
  });

  it("executes wrapRemoteLoginShell under bash/zsh login profiles, fish fallback, and nested single quotes", () => {
    const fakeHome = mkdtempSync(join("/tmp", "hq2-login-shell-"));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));

    // Tool installed behind a custom manager dir (like nvm/asdf/volta) sourced only in login profile
    const profileToolDir = join(fakeHome, ".custom-nvm", "bin");
    // Tool installed in mise shims dir (resolved even when falling back to /bin/sh)
    const miseShimDir = join(fakeHome, ".local", "share", "mise", "shims");
    mkdirSync(profileToolDir, { recursive: true });
    mkdirSync(miseShimDir, { recursive: true });

    const fakeHq2 = join(miseShimDir, "hq2");
    writeFileSync(fakeHq2, "#!/bin/sh\necho hq2-from-mise\n", "utf8");
    chmodSync(fakeHq2, 0o755);

    const fakeClaude = join(profileToolDir, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\necho claude-from-profile\n", "utf8");
    chmodSync(fakeClaude, 0o755);

    // Noisy login profiles with MOTD + decoy KEY=VALUE lines + banner without trailing newline
    const noisyProfile = [
      'echo "Welcome to Garcia (Omarchy Linux)"',
      'echo "PLATFORM=BOGUS_MOTD"',
      'echo "HQ2=/wrong/path"',
      'echo "CLAUDE=0"',
      'printf "Loading mise..."',
      `export PATH="${profileToolDir}:$PATH"`,
    ].join("\n");
    writeFileSync(join(fakeHome, ".bash_profile"), `${noisyProfile}\n`, "utf8");
    writeFileSync(join(fakeHome, ".zprofile"), `${noisyProfile}\n`, "utf8");

    const baseEnv = {
      HOME: fakeHome,
      PATH: "/usr/bin:/bin",
    };

    // 1. bash login shell: loads .bash_profile (resolves claude + mise hq2) and ignores MOTD noise
    if (existsSync("/bin/bash")) {
      const doctorOut = execFileSync("/bin/sh", ["-c", buildSshDoctorCommand()], {
        encoding: "utf8",
        env: { ...baseEnv, SHELL: "/bin/bash" },
      });
      expect(doctorOut).toContain("Welcome to Garcia (Omarchy Linux)");
      const parsed = parseDoctorOutput(doctorOut);
      expect(parsed.PLATFORM).toBeTruthy();
      expect(parsed.PLATFORM).not.toBe("BOGUS_MOTD");
      expect(parsed.HQ2).toBe(fakeHq2);
      expect(parsed.CLAUDE).toBe("1");
    }

    // 2. zsh login shell: loads .zprofile (resolves claude + mise hq2) and ignores MOTD noise
    if (existsSync("/bin/zsh")) {
      const doctorOut = execFileSync("/bin/sh", ["-c", buildSshDoctorCommand()], {
        encoding: "utf8",
        env: { ...baseEnv, SHELL: "/bin/zsh", ZDOTDIR: fakeHome },
      });
      const parsed = parseDoctorOutput(doctorOut);
      expect(parsed.PLATFORM).toBeTruthy();
      expect(parsed.PLATFORM).not.toBe("BOGUS_MOTD");
      expect(parsed.HQ2).toBe(fakeHq2);
      expect(parsed.CLAUDE).toBe("1");
    }

    // 3. Non-POSIX login shell (e.g. fish): falls back cleanly to /bin/sh and still resolves mise shims
    const fishFallbackOut = execFileSync("/bin/sh", ["-c", buildSshDoctorCommand()], {
      encoding: "utf8",
      env: { ...baseEnv, SHELL: "/usr/bin/fish" },
    });
    const fishParsed = parseDoctorOutput(fishFallbackOut);
    expect(fishParsed.HQ2).toBe(fakeHq2);
    expect(fishParsed.PLATFORM).toBeTruthy();

    // 4. Nested single quotes, spaces, and $ literals survive intact without breaking shell parsing
    const trickyAlias = "meir's gpu $box";
    const nestedCmd = wrapRemoteLoginShell(`printf 'ALIAS=<%s>\\n' ${shellQuote(trickyAlias)}`);
    for (const shellPath of ["/bin/bash", "/bin/zsh", "/usr/bin/fish"]) {
      if (shellPath !== "/usr/bin/fish" && !existsSync(shellPath)) continue;
      const out = execFileSync("/bin/sh", ["-c", nestedCmd], {
        encoding: "utf8",
        env: { ...baseEnv, SHELL: shellPath, ZDOTDIR: fakeHome },
      });
      expect(out).toContain(`ALIAS=<${trickyAlias}>`);
    }
  });

  it("ignores stray MOTD/banner lines and unprefixed KEY=VALUE pairs in parseDoctorOutput", () => {
    const noisyStdout = [
      "Welcome to Arch Linux (Omarchy)!",
      "=== System Info ===",
      "PLATFORM=evil",
      "TMUX=fake 0.0",
      "HQ2=/fake/hq2",
      "CLAUDE=1",
      `Loading shims...${HQ2_DOCTOR_LINE_PREFIX}PLATFORM=Linux`,
      `${HQ2_DOCTOR_LINE_PREFIX}TMUX=tmux 3.5a`,
      `${HQ2_DOCTOR_LINE_PREFIX}GIT=git version 2.48.0`,
      `${HQ2_DOCTOR_LINE_PREFIX}HQ2=/home/meir/.local/share/mise/shims/hq2`,
      `${HQ2_DOCTOR_LINE_PREFIX}CLAUDE=1`,
      `${HQ2_DOCTOR_LINE_PREFIX}CODEX=1`,
      `${HQ2_DOCTOR_LINE_PREFIX}AGY=0`,
      `${HQ2_DOCTOR_LINE_PREFIX}GROK=1`,
      `${HQ2_DOCTOR_LINE_PREFIX}VERCEL=1`,
      `${HQ2_DOCTOR_LINE_PREFIX}VERCEL_USER=meir`,
      "Trailing banner line with=equals",
    ].join("\n");

    const parsed = parseDoctorOutput(noisyStdout);
    expect(parsed).toEqual({
      PLATFORM: "Linux",
      TMUX: "tmux 3.5a",
      GIT: "git version 2.48.0",
      HQ2: "/home/meir/.local/share/mise/shims/hq2",
      CLAUDE: "1",
      CODEX: "1",
      AGY: "0",
      GROK: "1",
      VERCEL: "1",
      VERCEL_USER: "meir",
    });
  });

  it("surfaces clear upgrade guidance when remote capabilities or protocol version mismatch", async () => {
    const oldHandshake: Hq2HandshakePayload = {
      version: "0.0.9",
      protocolVersion: 1,
      pid: 4242,
      platform: "linux",
      hostAlias: "legacy-box",
    };
    const remoteMsg = describeCapabilityMismatch(
      oldHandshake,
      ["stdio-socket-bridge"],
      '"legacy-box" (meir@legacy)',
    );
    expect(remoteMsg).toMatch(/older hq2/i);
    expect(remoteMsg).toContain("stdio-socket-bridge");
    expect(remoteMsg).toMatch(/upgrade hq2 on the remote host/i);

    const futureHandshake = {
      ...oldHandshake,
      protocolVersion: 2 as unknown as 1,
    };
    const localMsg = describeCapabilityMismatch(futureHandshake, [], '"future-box" (meir@future)');
    expect(localMsg).toMatch(/protocol v2/i);
    expect(localMsg).toMatch(/upgrade hq2 on the local machine/i);

    // End-to-end check on RemoteHostProxy with a mock legacy remote process lacking `capabilities`
    const makeLegacyTransport = () => {
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const stderr = new PassThrough();
      const serverPeer = new NdjsonRpcPeer(stdin, stdout, {
        role: "server",
        onRequest: (method) => {
          if (method === "snapshot") {
            return {
              hostAlias: "legacy-box",
              sessions: [],
              teams: [],
              hosts: [],
              harnesses: [],
              plugins: [],
              artifacts: [],
            } satisfies Partial<DaemonSnapshot>;
          }
          return { ok: true };
        },
      });
      setImmediate(() => {
        stdout.write(`${HQ2_DAEMON_HANDSHAKE_PREFIX}${JSON.stringify(oldHandshake)}\n`);
      });
      const fakeChild = Object.assign(new PassThrough(), {
        stdin,
        stdout,
        stderr,
        kill: () => {
          serverPeer.dispose();
          stdout.end();
          stderr.end();
          return true;
        },
      }) as unknown as ChildProcess;
      return fakeChild;
    };

    // Default connect succeeds with non-fatal upgrade warning in HostRuntimeState.lastError
    const softProxy = new RemoteHostProxy({
      host: { alias: "legacy-box", target: "meir@legacy", addedAt: "2026-12-08T00:00:00Z" },
      spawnTransport: makeLegacyTransport,
    });
    cleanups.push(() => softProxy.dispose());
    await softProxy.connect();
    expect(softProxy.state.status).toBe("connected");
    expect(softProxy.state.lastError).toMatch(/upgrade hq2 on the remote host/i);
    expect(() => softProxy.assertCapability("stdio-socket-bridge")).toThrow(
      /upgrade hq2 on the remote host/i,
    );

    // Strict connect with requiredCapabilities fails fast with clear remote-upgrade error
    const strictProxy = new RemoteHostProxy({
      host: { alias: "legacy-box", target: "meir@legacy", addedAt: "2026-12-08T00:00:00Z" },
      requiredCapabilities: ["stdio-socket-bridge"],
      spawnTransport: makeLegacyTransport,
    });
    cleanups.push(() => strictProxy.dispose());
    await expect(strictProxy.connect()).rejects.toThrow(/upgrade hq2 on the remote host/i);
    expect(strictProxy.state.status).toBe("error");
    expect(strictProxy.state.lastError).toMatch(/stdio-socket-bridge/);
  });

  it("preserves Tailscale SSH browser-check URLs and auth failure stderr in HostRuntimeState.lastError", async () => {
    const tailscaleUrl = "https://login.tailscale.com/a/1a2b3c4d5e";
    const tailscaleStderr = [
      "# Tailscale SSH requires an additional check.",
      `# To authenticate, visit: ${tailscaleUrl}`,
      "Permission denied (tailscale).",
    ].join("\n");

    expect(formatSshDiagnostic("RPC stream ended", tailscaleStderr)).toContain(tailscaleUrl);
    expect(formatSshDiagnostic("RPC stream ended", tailscaleStderr)).toContain(
      "Permission denied (tailscale).",
    );

    const proxy = new RemoteHostProxy({
      host: { alias: "ts-box", target: "meir@ts-box.tailnet", addedAt: "2026-12-08T00:00:00Z" },
      spawnTransport: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `process.stderr.write(${JSON.stringify(`${tailscaleStderr}\n`)}); process.exit(255);`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    cleanups.push(() => proxy.dispose());

    await expect(proxy.connect()).rejects.toThrow(tailscaleUrl);
    expect(proxy.state.status).toBe("error");
    expect(proxy.state.lastError).toContain(tailscaleUrl);
    expect(proxy.state.lastError).toContain("Permission denied (tailscale).");
  });

  it("respects HQ2_SOCKET and HQ2_PREVIEW=1 over the --stdio socket bridge", async () => {
    const hq2Home = mkdtempSync(join("/tmp", "hq2-preview-bridge-"));
    const sockPath = join(hq2Home, "hq2d.sock");
    const tmuxSock = `hq2-prev-${process.pid}-${Date.now()}`;

    cleanups.push(async () => {
      await stopDaemonInHome(hq2Home);
      rmSync(hq2Home, { recursive: true, force: true });
    });

    // Spawn RemoteHostProxy against a preview --stdio endpoint configured via HQ2_SOCKET + HQ2_PREVIEW=1
    const envOnlySocket: NodeJS.ProcessEnv = {
      ...makeIsolatedEnv(hq2Home, {
        HQ2_SOCKET: sockPath,
        HQ2_PREVIEW: "1",
        HQ2_TMUX_SOCKET: tmuxSock,
      }),
    };
    delete envOnlySocket.HQ2_HOME;

    const proxy = new RemoteHostProxy({
      host: { alias: "prev-box", target: "loopback", addedAt: "2026-12-08T00:00:00Z" },
      previewMode: true,
      spawnTransport: () =>
        spawn(process.execPath, [entryTs, "--stdio", "--host-alias", "prev-box"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: envOnlySocket,
        }),
    });
    cleanups.push(() => proxy.dispose());

    const snap = await proxy.connect();
    expect(snap.previewMode).toBe(true);
    expect(snap.hostAlias).toBe("prev-box");
    expect(proxy.handshake?.previewMode).toBe(true);
    expect(proxy.hasCapability("stdio-socket-bridge")).toBe(true);
    expect(proxy.hasCapability("teleport-v1")).toBe(true);
    expect(proxy.state.status).toBe("connected");
    expect(proxy.state.lastError).toBeUndefined();
  }, 20_000);

  it("merges remote work.list and forwards work.cleanupAnswer while preserving requests when remote is offline", async () => {
    const base = mkdtempSync(join("/tmp", "hq2-remote-helper-hub-"));
    const localHome = join(base, "local-hq2");
    const remoteHome = join(base, "remote-hq2");
    mkdirSync(localHome, { recursive: true });
    mkdirSync(remoteHome, { recursive: true });
    mkdirSync(join(base, "wt-r1"), { recursive: true });

    const now = new Date().toISOString();
    const remoteWorkSession: AgentSession = {
      id: "s_remote_work",
      name: "work-r1",
      kind: "work",
      title: "Remote helper task",
      host: "remote",
      harness: "claude",
      settings: {},
      cwd: join(base, "wt-r1"),
      repoRoot: base,
      tmuxSession: "hq2-work-r1",
      runtimeMode: "protocol",
      desiredState: "stopped",
      status: "completed",
      attachedClients: 0,
      queuedWakeups: [],
      restartCountWindow: [],
      createdAt: now,
      lastActivityAt: now,
      lastMessageAt: now,
      work: {
        workId: "w_rem01",
        title: "Remote helper task",
        brief: "Run checks on remote host",
        ownerSessionId: "s_owner",
        ownerName: "miles",
        worktreePath: join(base, "wt-r1"),
        branch: "hq2-work/w_rem01",
        baseRef: "main",
        state: "done",
        cleanupBlockedReason: "Uncommitted changes",
        subagentsAllowed: false,
        passSeq: 1,
      },
    };
    const cleanupReq: PendingWorkCleanupRequest = {
      id: "work-cleanup-w_rem01",
      workId: "w_rem01",
      workSessionId: remoteWorkSession.id,
      workTitle: "Remote helper task",
      ownerSessionId: "s_owner",
      ownerName: "miles",
      host: "remote",
      worktreePath: join(base, "wt-r1"),
      branch: "hq2-work/w_rem01",
      baseRef: "main",
      dirty: true,
      unmerged: true,
      reason: "Uncommitted changes",
      requestedAt: now,
    };
    const remoteSeed: Hq2DaemonState = {
      version: 1,
      sessions: [remoteWorkSession],
      teams: [],
      hosts: [],
      pendingWorkCleanups: [cleanupReq],
    };
    writeFileSync(join(remoteHome, "state.json"), `${JSON.stringify(remoteSeed, null, 2)}\n`, "utf8");

    const makeFakeReg = () => {
      const r = new HarnessRegistry();
      r.probeAll = async () => [];
      return r;
    };

    const remoteDaemon = new Hq2Daemon({
      hq2Home: remoteHome,
      hostAlias: "remote",
      registry: makeFakeReg(),
      tmux: new TmuxController({ socketName: `hq2-rh-rem-${process.pid}-${Date.now()}`, hq2Home: remoteHome }),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });

    let offline = false;
    const disconnects = new Set<() => void>();
    const spawnTransport = (): ChildProcess => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const stderr = new PassThrough();
      if (offline) {
        setImmediate(() => {
          stderr.write("ssh: connection refused\n");
          stderr.end();
          s2c.end();
          c2s.end();
        });
        return Object.assign(new PassThrough(), {
          stdin: c2s,
          stdout: s2c,
          stderr,
          kill: () => true,
        }) as unknown as ChildProcess;
      }
      let closed = false;
      const disconnect = () => {
        if (closed) return;
        closed = true;
        disconnects.delete(disconnect);
        serverPeer.dispose(new Error("disconnected"));
        s2c.end();
        c2s.end();
        stderr.end();
      };
      disconnects.add(disconnect);
      const serverPeer = new NdjsonRpcPeer(c2s, s2c, {
        role: "server",
        onRequest: (m, p) =>
          (
            remoteDaemon as unknown as {
              handleRpcRequest: (method: string, params: unknown) => Promise<unknown>;
            }
          ).handleRpcRequest(m, p),
      });
      setImmediate(() => {
        if (!closed) {
          serverPeer.sendHandshake({
            version: "0.1.0",
            protocolVersion: 1,
            pid: process.pid,
            platform: process.platform,
            hostAlias: "remote",
            capabilities: ["stdio-socket-bridge"],
          });
        }
      });
      return Object.assign(new PassThrough(), {
        stdin: c2s,
        stdout: s2c,
        stderr,
        kill: () => {
          disconnect();
          return true;
        },
      }) as unknown as ChildProcess;
    };

    const localDaemon = new Hq2Daemon({
      hq2Home: localHome,
      hostAlias: "local",
      registry: makeFakeReg(),
      tmux: new TmuxController({ socketName: `hq2-rh-loc-${process.pid}-${Date.now()}`, hq2Home: localHome }),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
      spawnRemoteTransport: spawnTransport,
    });

    cleanups.push(async () => {
      await localDaemon.shutdown({ stopSessions: true });
      await remoteDaemon.shutdown({ stopSessions: true });
      rmSync(base, { recursive: true, force: true });
    });

    await remoteDaemon.start({ listenSocket: false });
    await localDaemon.start({ listenSocket: false });
    await localDaemon.addHost(
      { alias: "remote", target: "ops@remote.tailnet", addedAt: now },
      { skipBootstrap: true },
    );

    // 1. Hub work.list includes remote helper tagged with host: "remote"
    const works = await localDaemon.listWorks({ includeDone: true });
    expect(works.map((w) => ({ workId: w.workId, host: w.host }))).toContainEqual({
      workId: "w_rem01",
      host: "remote",
    });

    // 2. Hub snapshot merges remote pendingWorkCleanups
    expect(localDaemon.getSnapshot().pendingWorkCleanups?.map((c) => c.id)).toContain(
      "work-cleanup-w_rem01",
    );

    // 3. Offline remote: answering cleanup fails safely & preserves remote cleanup untouched
    offline = true;
    for (const d of [...disconnects]) d();
    await new Promise((r) => setTimeout(r, 30));
    const offlineRes = await localDaemon.respondWorkCleanup({
      requestId: "work-cleanup-w_rem01",
      action: "keep",
    });
    expect(offlineRes.ok).toBe(false);
    expect(remoteDaemon.getSnapshot().pendingWorkCleanups?.map((c) => c.id)).toEqual([
      "work-cleanup-w_rem01",
    ]);

    // 4. Reconnect remote: answering cleanup forwards to remote and resolves it cleanly
    offline = false;
    await localDaemon["remoteProxies"].get("remote")!.connect();
    const okRes = await localDaemon.respondWorkCleanup({
      requestId: "work-cleanup-w_rem01",
      action: "keep",
    });
    expect(okRes.ok).toBe(true);
    expect(remoteDaemon.getSnapshot().pendingWorkCleanups ?? []).toHaveLength(0);
    expect(localDaemon.getSnapshot().pendingWorkCleanups ?? []).toHaveLength(0);
  }, 20_000);
});
