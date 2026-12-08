import type { Readable, Writable } from "node:stream";
import { ensureStandardUserPath } from "../shared/paths.js";
import { connectOrStartDaemonSocket } from "./client.js";
import { Hq2Daemon } from "./index.js";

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

export async function runDaemonCli(args: string[]): Promise<void> {
  const isStdio = args.includes("--stdio");
  process.title = isStdio ? "hq2d-stdio" : "hq2d";
  if (!process.env.LANG) {
    process.env.LANG = "en_US.UTF-8";
  }
  ensureStandardUserPath(process.env, { probeLoginShell: !isStdio });
  const hostAliasIdx = args.indexOf("--host-alias");
  const hostAlias = hostAliasIdx >= 0 ? args[hostAliasIdx + 1] : undefined;
  const ide2BinIdx = args.indexOf("--ide2-bin");
  const ide2Bin = ide2BinIdx >= 0 ? args[ide2BinIdx + 1] : undefined;

  if (isStdio) {
    await bridgeStdioToDaemonSocket({
      hostAlias,
      ide2Bin,
    });
    return;
  }

  const daemon = new Hq2Daemon({
    hostAlias,
    ide2Bin,
  });

  await daemon.start({ listenSocket: true });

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
}

if (import.meta.main) {
  runDaemonCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[hq2d] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
