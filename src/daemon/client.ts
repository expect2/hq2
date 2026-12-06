import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHq2Paths } from "../shared/paths.js";
import type { DaemonEvent, DaemonSnapshot } from "../shared/protocol.js";
import { NdjsonRpcPeer } from "../shared/rpc-stdio.js";

export interface Hq2ClientOptions {
  hq2Home?: string;
  autoStart?: boolean;
  connectTimeoutMs?: number;
}

function inspectExistingDaemonPid(pidPath: string): {
  pid: number | null;
  alive: boolean;
  sandboxBlocked: boolean;
} {
  if (!existsSync(pidPath)) {
    return { pid: null, alive: false, sandboxBlocked: false };
  }
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) {
      return { pid: null, alive: false, sandboxBlocked: false };
    }
    try {
      process.kill(pid, 0);
      return { pid, alive: true, sandboxBlocked: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM") {
        // On macOS/Linux sandboxes (e.g. seatbelt), EPERM on kill(pid, 0) means the
        // unsandboxed daemon PID IS alive outside the sandbox (ESRCH means dead).
        return { pid, alive: true, sandboxBlocked: true };
      }
      return { pid, alive: false, sandboxBlocked: false };
    }
  } catch {
    return { pid: null, alive: false, sandboxBlocked: false };
  }
}

/**
 * Stateless NDJSON Unix-socket RPC client connecting any `hq2` CLI or TUI instance
 * to the local `hq2d` background daemon (auto-starting `hq2d` if not already running).
 */
export class Hq2Client {
  private socket: Socket | null = null;
  private peer: NdjsonRpcPeer | null = null;
  private readonly socketPath: string;
  private readonly pidPath: string;
  private readonly hq2Home: string;
  private readonly autoStart: boolean;
  private readonly connectTimeoutMs: number;
  private readonly eventListeners = new Set<(event: DaemonEvent) => void>();

  constructor(options?: Hq2ClientOptions) {
    const optHome = options?.hq2Home?.trim();
    if (optHome) {
      const paths = getHq2Paths(optHome);
      this.hq2Home = paths.home;
      this.socketPath = paths.socketPath;
      this.pidPath = paths.pidPath;
    } else {
      const envSocket = process.env.HQ2_SOCKET?.trim();
      const envHome = process.env.HQ2_HOME?.trim();
      const paths = getHq2Paths(envHome);
      if (envSocket && envHome) {
        const expectedSocket = resolve(paths.socketPath);
        const providedSocket = resolve(envSocket);
        if (expectedSocket !== providedSocket) {
          throw new Error(
            `hq2 endpoint mismatch: HQ2_SOCKET (${providedSocket}) disagrees with HQ2_HOME (${expectedSocket}). Unset one or use the preview launcher command.`,
          );
        }
      }
      this.hq2Home = envSocket && !envHome ? dirname(resolve(envSocket)) : paths.home;
      this.socketPath = envSocket ? resolve(envSocket) : paths.socketPath;
      this.pidPath = envSocket && !envHome ? resolve(this.hq2Home, "hq2d.pid") : paths.pidPath;
    }
    this.autoStart = options?.autoStart ?? true;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? 8_000;
  }

  async connect(): Promise<void> {
    if (this.peer && !this.peer.isClosed) return;

    let initialError: unknown;
    try {
      await this.tryConnectOnce();
      return;
    } catch (err) {
      initialError = err;
      if (!this.autoStart) throw err;
    }

    const existing = inspectExistingDaemonPid(this.pidPath);
    const errCode = (initialError as NodeJS.ErrnoException | undefined)?.code;
    if (existing.sandboxBlocked || errCode === "EPERM" || errCode === "EACCES") {
      const pidLabel = existing.pid ? ` (pid ${existing.pid})` : "";
      throw new Error(
        `Unable to connect to running hq2d${pidLabel} at ${this.socketPath}: socket access blocked by command sandbox. Re-run this hq2 command outside the sandbox (e.g. BypassSandbox: true).`,
      );
    }

    // Never spawn a second daemon if hq2d is already alive (e.g. still booting) or
    // when invoked from inside an agent session where hq2d is guaranteed to own us.
    if (!existing.alive && !process.env.HQ2_SESSION_ID) {
      this.spawnBackgroundDaemon();
    }

    const waitBudget = existing.alive ? Math.min(this.connectTimeoutMs, 2_500) : this.connectTimeoutMs;
    const deadline = Date.now() + waitBudget;
    let lastError: unknown = initialError;
    while (Date.now() < deadline) {
      await delay(120);
      try {
        await this.tryConnectOnce();
        return;
      } catch (err) {
        lastError = err;
      }
    }

    throw new Error(
      `Unable to connect to hq2d at ${this.socketPath}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    await this.connect();
    return this.peer!.call<T>(method, params, timeoutMs);
  }

  async snapshot(): Promise<DaemonSnapshot> {
    return this.call<DaemonSnapshot>("snapshot");
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  close(): void {
    if (this.peer) {
      this.peer.dispose();
      this.peer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  private async tryConnectOnce(): Promise<void> {
    if (!existsSync(this.socketPath)) {
      throw new Error("hq2d socket not found");
    }

    const socket = await new Promise<Socket>((resolveConn, rejectConn) => {
      const s = createConnection(this.socketPath);
      const onError = (err: Error) => {
        s.off("connect", onConnect);
        rejectConn(err);
      };
      const onConnect = () => {
        s.off("error", onError);
        resolveConn(s);
      };
      s.once("error", onError);
      s.once("connect", onConnect);
    });

    const peer = new NdjsonRpcPeer(socket, socket, {
      role: "client",
      requireHandshake: true,
    });

    peer.onEvent((evt) => {
      for (const listener of this.eventListeners) {
        listener(evt as DaemonEvent);
      }
    });

    try {
      const meta = await peer.waitForHandshake(5_000);
      // Preview CLI MUST refuse to talk to a non-preview (stable) daemon (reviews 472, 473, 474)!
      if (process.env.HQ2_PREVIEW === "1" && !meta.previewMode) {
        throw new Error(
          `Preview CLI reached a non-preview hq2 daemon (pid ${meta.pid}) at ${this.socketPath}. Refusing to mix versions — launch with \`hq2 preview\`.`,
        );
      }
      if (meta.previewMode) {
        await peer.call("client.hello", {
          previewMode: true,
          buildTag: "redesign-preview",
        });
      }
      this.socket = socket;
      this.peer = peer;
    } catch (err) {
      peer.dispose();
      socket.destroy();
      throw err;
    }
  }

  private spawnBackgroundDaemon(): void {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(here, "entry.ts"),
      resolve(here, "..", "..", "dist", "hq2d.mjs"),
      resolve(here, "hq2d.mjs"),
    ];
    const entry = candidates.find((c) => existsSync(c)) ?? candidates[0]!;
    const child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        HQ2_HOME: this.hq2Home,
      },
    });
    child.unref();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
