import { ensureStandardUserPath } from "../shared/paths.js";
import { Hq2Daemon } from "./index.js";

export async function runDaemonCli(args: string[]): Promise<void> {
  process.title = "hq2d";
  if (!process.env.LANG) {
    process.env.LANG = "en_US.UTF-8";
  }
  ensureStandardUserPath(process.env, { probeLoginShell: true });
  const isStdio = args.includes("--stdio");
  const hostAliasIdx = args.indexOf("--host-alias");
  const hostAlias = hostAliasIdx >= 0 ? args[hostAliasIdx + 1] : undefined;
  const ide2BinIdx = args.indexOf("--ide2-bin");
  const ide2Bin = ide2BinIdx >= 0 ? args[ide2BinIdx + 1] : undefined;

  const daemon = new Hq2Daemon({
    hostAlias,
    ide2Bin,
  });

  // In --stdio mode, if a local Unix socket daemon is already running we still
  // run this host supervisor or bridge cleanly; starting with listenSocket: !isStdio
  // ensures zero socket collision when multiple SSH clients connect concurrently.
  await daemon.start({ listenSocket: !isStdio });

  if (isStdio) {
    const peer = daemon.attachStdioPeer(process.stdin, process.stdout);
    await new Promise<void>((resolve) => {
      peer.onClose(() => resolve());
    });
    await daemon.shutdown({ stopSessions: false });
    return;
  }

  const handleSignal = () => {
    void daemon.shutdown({ stopSessions: false }).finally(() => process.exit(0));
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
}

if (import.meta.main) {
  void runDaemonCli(process.argv.slice(2));
}
