import { createConnection } from "node:net";
import type { Readable, Writable } from "node:stream";
import { ensureStandardUserPath, getHq2Paths } from "../shared/paths.js";
import { HQ2_DAEMON_HANDSHAKE_PREFIX } from "../shared/rpc-stdio.js";
import { isHq2DaemonCommand } from "./boot.js";
import {
  connectOrStartDaemonSocket,
  inspectExistingDaemonPid,
} from "./client.js";
import {
  classifyPidAsHq2Daemon,
  Hq2Daemon,
  isPidHq2Daemon,
  type PidDaemonClassification,
} from "./index.js";
import { inspectEndpointSupervisor, shouldAllowOnDemandOnQueryFailure } from "./supervisor.js";

export { classifyPidAsHq2Daemon, isHq2DaemonCommand, isPidHq2Daemon, type PidDaemonClassification };

export const DAEMON_CLI_USAGE = [
  "hq2 daemon — run the hq2d background supervisor daemon",
  "",
  "Usage:",
  "  hq2 daemon [options]",
  "",
  "Options:",
  "  --stdio               Bridge stdio to the running hq2d Unix socket (for SSH remote hosts)",
  "  --replace             Replace an existing healthy hq2d process (otherwise refuses and exits)",
  "  --host-alias <alias>  Override the local host alias reported by hq2d",
  "  --ide2-bin <path>     Override the ide2 review binary path",
  "  -h, --help            Show this help message and exit",
].join("\n");

export interface ParsedDaemonCliArgs {
  ok: true;
  help: boolean;
  stdio: boolean;
  replace: boolean;
  hostAlias?: string;
  ide2Bin?: string;
}

export interface InvalidDaemonCliArgs {
  ok: false;
  error: string;
}

export function parseDaemonCliArgs(args: string[]): ParsedDaemonCliArgs | InvalidDaemonCliArgs {
  let help = false;
  let stdio = false;
  let replace = false;
  let hostAlias: string | undefined;
  let ide2Bin: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--stdio") {
      stdio = true;
      continue;
    }
    if (arg === "--replace") {
      replace = true;
      continue;
    }
    if (arg === "--host-alias") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "Missing value for --host-alias" };
      }
      hostAlias = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--host-alias=")) {
      const val = arg.slice("--host-alias=".length);
      if (!val) {
        return { ok: false, error: "Missing value for --host-alias" };
      }
      hostAlias = val;
      continue;
    }
    if (arg === "--ide2-bin") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "Missing value for --ide2-bin" };
      }
      ide2Bin = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--ide2-bin=")) {
      const val = arg.slice("--ide2-bin=".length);
      if (!val) {
        return { ok: false, error: "Missing value for --ide2-bin" };
      }
      ide2Bin = val;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    }
    return { ok: false, error: `Unexpected argument: ${arg}` };
  }

  return { ok: true, help, stdio, replace, hostAlias, ide2Bin };
}

export async function probeHealthyDaemonSocket(
  socketPath: string,
  timeoutMs = 800,
): Promise<{ healthy: boolean; pid: number | null; sandboxBlocked: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (result: { healthy: boolean; pid: number | null; sandboxBlocked: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const sock = createConnection(socketPath);
    const timer = setTimeout(() => {
      finish({ healthy: false, pid: null, sandboxBlocked: false });
    }, timeoutMs);
    timer.unref?.();

    sock.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        finish({ healthy: true, pid: null, sandboxBlocked: true });
        return;
      }
      finish({ healthy: false, pid: null, sandboxBlocked: false });
    });

    sock.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      const jsonPart = line.startsWith(HQ2_DAEMON_HANDSHAKE_PREFIX)
        ? line.slice(HQ2_DAEMON_HANDSHAKE_PREFIX.length)
        : line;
      try {
        const msg = JSON.parse(jsonPart) as { pid?: number; meta?: { pid?: number } };
        const pid =
          typeof msg.pid === "number"
            ? msg.pid
            : typeof msg.meta?.pid === "number"
              ? msg.meta.pid
              : null;
        finish({ healthy: true, pid, sandboxBlocked: false });
        return;
      } catch {
        // Not valid JSON handshake; treat connected socket as healthy
      }
      finish({ healthy: true, pid: null, sandboxBlocked: false });
    });
  });
}

export interface StdioSocketBridgeOptions {
  hostAlias?: string;
  ide2Bin?: string;
  hq2Home?: string;
  connectTimeoutMs?: number;
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Transparently bridges stdio (`stdin <-> Unix socket <-> stdout`) to the host's
 * single persistent `hq2d` Unix socket daemon (auto-starting it if not yet listening).
 * Disconnecting stdio closes ONLY this client's Unix socket without shutting down `hq2d`.
 */
export async function bridgeStdioToDaemonSocket(
  options?: StdioSocketBridgeOptions,
): Promise<void> {
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;

  stdin.pause();

  const { socket } = await connectOrStartDaemonSocket({
    hq2Home: options?.hq2Home,
    autoStart: true,
    allowStartInsideSession: true,
    connectTimeoutMs: options?.connectTimeoutMs ?? 15_000,
    hostAlias: options?.hostAlias,
    ide2Bin: options?.ide2Bin,
  });

  await new Promise<void>((resolve) => {
    let settled = false;

    const cleanup = (destroySocket: boolean) => {
      if (settled) return;
      settled = true;

      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);

      stdin.off("end", onStdinClose);
      stdin.off("close", onStdinClose);
      stdin.off("error", onStdinError);
      stdout.off("error", onStdoutError);
      socket.off("end", onSocketEnd);
      socket.off("close", onSocketClose);
      socket.off("error", onSocketError);

      try {
        stdin.unpipe(socket);
      } catch {
        // ignore
      }
      try {
        socket.unpipe(stdout);
      } catch {
        // ignore
      }
      try {
        stdin.pause();
        (stdin as Readable & { unref?: () => void }).unref?.();
      } catch {
        // ignore
      }

      if (destroySocket && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }

      resolve();
    };

    const onSignal = () => cleanup(true);
    const onStdinClose = () => cleanup(true);
    const onStdinError = () => cleanup(true);
    const onStdoutError = () => cleanup(true);
    const onSocketError = () => cleanup(true);
    const onSocketEnd = () => {
      if (!stdout.writableEnded && stdout.writableNeedDrain) {
        stdout.once("drain", () => cleanup(true));
        return;
      }
      cleanup(true);
    };
    const onSocketClose = () => cleanup(false);

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    process.once("SIGHUP", onSignal);

    stdin.once("end", onStdinClose);
    stdin.once("close", onStdinClose);
    stdin.once("error", onStdinError);
    stdout.once("error", onStdoutError);
    socket.once("end", onSocketEnd);
    socket.once("close", onSocketClose);
    socket.once("error", onSocketError);

    if (stdin.readableEnded || stdin.destroyed) {
      cleanup(true);
      return;
    }

    stdin.pipe(socket, { end: false });
    socket.pipe(stdout, { end: false });
    stdin.resume();
  });
}

export interface RunDaemonCliOptions {
  hq2Home?: string;
  stdout?: Writable;
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
  /** When false, return exitCode without mutating process.exitCode (useful for tests). */
  setProcessExitCode?: boolean;
  /** Optional injectable PID ownership verifier (for tests). */
  isPidHq2Daemon?: (pid: number) => boolean;
  /** Optional injectable tri-state PID classifier (for tests). */
  classifyPid?: (pid: number) => PidDaemonClassification;
  /** Optional injectable PID inspector (for tests). */
  inspectExistingPid?: (pidPath: string) => {
    pid: number | null;
    alive: boolean;
    sandboxBlocked: boolean;
  };
}

export async function runDaemonCli(
  args: string[],
  options?: RunDaemonCliOptions,
): Promise<{ exitCode: number }> {
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const env = options?.env ?? process.env;
  const setExitCode = (code: number) => {
    if (options?.setProcessExitCode !== false && code !== 0) {
      process.exitCode = code;
    }
    return { exitCode: code };
  };

  const parsed = parseDaemonCliArgs(args);
  if (!parsed.ok) {
    stderr.write(`Error: ${parsed.error}\n\n${DAEMON_CLI_USAGE}\n`);
    return setExitCode(1);
  }
  if (parsed.help) {
    stdout.write(`${DAEMON_CLI_USAGE}\n`);
    return { exitCode: 0 };
  }

  const isStdio = parsed.stdio;
  const hostAlias = parsed.hostAlias;
  const ide2Bin = parsed.ide2Bin;

  // Block `hq2 daemon --replace` inside managed agent or ephemeral work sessions
  // BEFORE touching socket, PID, or daemon (plain `hq2 daemon` and `--stdio` stay allowed).
  if (parsed.replace) {
    const inManagedSession = Boolean(
      env.HQ2_SESSION_ID?.trim() ||
        env.HQ2_BOARD_PROFILE?.trim() ||
        env.HQ2_SESSION_KIND?.trim().toLowerCase() === "work",
    );
    if (inManagedSession) {
      stderr.write(
        "Error: Refused to run `hq2 daemon --replace` inside a managed agent or work session. Replacing hq2d is reserved for the human operator.\n",
      );
      return setExitCode(1);
    }
  }

  const classifyPid: (pid: number) => PidDaemonClassification =
    options?.classifyPid ??
    (options?.isPidHq2Daemon
      ? (pid) => (options.isPidHq2Daemon!(pid) ? "hq2d" : "not_hq2d")
      : (pid) => classifyPidAsHq2Daemon(pid));
  const inspectPid = options?.inspectExistingPid ?? inspectExistingDaemonPid;

  const paths = getHq2Paths(options?.hq2Home);
  if (!isStdio && !parsed.replace) {
    // 1. Decide "already running" from the live socket handshake FIRST.
    const socketProbe = await probeHealthyDaemonSocket(paths.socketPath);
    const pidInfo = inspectPid(paths.pidPath);

    if (socketProbe.healthy) {
      const livePid = socketProbe.pid ?? (pidInfo.alive ? pidInfo.pid : null);
      const pidLabel = livePid ? `pid ${livePid}` : "active socket";
      stdout.write(
        `hq2d is already running (${pidLabel}); pass --replace to take over or run hq2 restart\n`,
      );
      return { exitCode: 0 };
    }

    if (pidInfo.pid && (pidInfo.alive || pidInfo.sandboxBlocked)) {
      // A dead socket with a live PID can also mean the incumbent is starting.
      const kind = classifyPid(pidInfo.pid);
      if (kind === "hq2d") {
        stdout.write(
          `hq2d is already running (pid ${pidInfo.pid}); pass --replace to take over or run hq2 restart\n`,
        );
        return { exitCode: 0 };
      }
      if (kind === "unknown") {
        // Conservative when PID cannot be verified via /proc or ps: preserve hq2d.pid,
        // write the error to stderr, and exit non-zero so systemd Restart=on-failure retries.
        stderr.write(
          `Error: hq2d could not verify existing pid ${pidInfo.pid} in ${paths.pidPath} (unable to inspect via /proc or ps, preserving hq2d.pid).\n`,
        );
        return setExitCode(1);
      }
    }
  }

  if (!isStdio) {
    // An already-running client may predate supervisor-aware startup and exec this
    // bundle directly. Verify the candidate before it can replace a PID or bind.
    const owner = await inspectEndpointSupervisor({
      hq2Home: paths.home,
      socketPath: paths.socketPath,
      env,
    });
    if (owner.kind === "managed" && owner.pid !== process.pid) {
      stderr.write(
        `Error: ${owner.manager} owns ${paths.socketPath} (${owner.state}). Run hq2 restart to start the managed daemon.\n`,
      );
      return setExitCode(1);
    }
    if (owner.kind === "manager_query_failed" && !shouldAllowOnDemandOnQueryFailure(paths.home, owner)) {
      stderr.write(
        `Error: Could not verify ${owner.manager} ownership of ${paths.socketPath}: ${owner.error}. Retry from a login session.\n`,
      );
      return setExitCode(1);
    }
  }

  process.title = isStdio ? "hq2d-stdio" : "hq2d";
  if (!process.env.LANG) {
    process.env.LANG = "en_US.UTF-8";
  }
  ensureStandardUserPath(process.env, { probeLoginShell: !isStdio });

  if (isStdio) {
    await bridgeStdioToDaemonSocket({
      hq2Home: options?.hq2Home,
      hostAlias,
      ide2Bin,
    });
    return { exitCode: 0 };
  }

  const daemon = new Hq2Daemon({
    hq2Home: options?.hq2Home,
    hostAlias,
    ide2Bin,
    isPidHq2Daemon: options?.isPidHq2Daemon,
    classifyPid: options?.classifyPid,
    inspectExistingPid: options?.inspectExistingPid,
  });

  await daemon.start({ listenSocket: true, replace: parsed.replace });

  let signalHandled = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    const failsafe = setTimeout(() => {
      process.stderr.write(`[hq2d] Forced exit after 10s shutdown timeout on ${signal}\n`);
      process.exit(0);
    }, 10_000);
    failsafe.unref?.();
    void daemon
      .shutdown({ stopSessions: false, reason: signal })
      .finally(() => {
        clearTimeout(failsafe);
        process.exit(0);
      });
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  return { exitCode: 0 };
}
