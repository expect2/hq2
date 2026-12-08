import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type {
  DaemonEvent,
  DaemonSnapshot,
  HostConfig,
  HostRuntimeState,
} from "../shared/protocol.js";
import { NdjsonRpcPeer } from "../shared/rpc-stdio.js";
import { shellQuote } from "./tmux.js";

const execFileAsync = promisify(execFile);

export interface HostDoctorReport {
  alias: string;
  target: string;
  sshReachable: boolean;
  platform?: string;
  tmuxVersion?: string;
  gitVersion?: string;
  hq2Installed: boolean;
  harnesses: Record<string, boolean>;
  vercelAvailable: boolean;
  vercelUser?: string;
  error?: string;
}

export function buildSshBaseArgs(host: HostConfig): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...(host.sshOptions ?? []),
  ];
}

/**
 * Resolves the remote `hq2` CLI prefix for SSH commands.
 * In preview mode (`HQ2_PREVIEW=1` or `previewMode: true`), NEVER runs bare `hq2` against the
 * remote machine's live `~/.hq2` — requires an explicit isolated remote preview endpoint (review 484 #4).
 */
export function resolveRemoteHq2Cli(host: HostConfig, previewMode?: boolean): string {
  const isPreview = previewMode ?? process.env.HQ2_PREVIEW === "1";
  if (!isPreview) return "hq2";
  const isolated =
    host.remotePreviewCommand?.trim() || process.env.HQ2_REMOTE_PREVIEW_CMD?.trim();
  if (!isolated) {
    throw new Error(
      `Preview mode blocks SSH access to live remote host "${host.alias}". Configure an isolated remote preview endpoint (HQ2_REMOTE_PREVIEW_CMD or host.remotePreviewCommand) first.`,
    );
  }
  return isolated;
}

/**
 * Builds interactive `ssh -t` spawn arguments to step directly into a remote
 * agent's `tmux -L hq2` PTY with `-d` hand-over.
 */
export function buildSshAttachArgs(
  host: HostConfig,
  sessionIdOrName: string,
  options?: { previewMode?: boolean; nativePromptOnly?: boolean },
): string[] {
  const cli = resolveRemoteHq2Cli(host, options?.previewMode);
  // A remote CLI predating the strict handoff must fail before an ordinary attach can launch a runner.
  const command = options?.nativePromptOnly ? "attach-native-prompt" : "attach";
  const remoteCmd = `${cli} ${command} ${shellQuote(sessionIdOrName)}`;
  return [
    "-t",
    ...(host.sshOptions ?? []),
    host.target,
    remoteCmd,
  ];
}

/**
 * Runs a non-interactive diagnostic check against a remote SSH host.
 */
export async function doctorSshHost(
  host: HostConfig,
  options?: { previewMode?: boolean },
): Promise<HostDoctorReport> {
  // Refuse probing live remote hosts from preview mode unless an isolated remote preview endpoint is configured (reviews 492 #1, 493)
  resolveRemoteHq2Cli(host, options?.previewMode);
  const probeScript = [
    'printf "PLATFORM=%s\\n" "$(uname -s)"',
    'printf "TMUX=%s\\n" "$(tmux -V 2>/dev/null || true)"',
    'printf "GIT=%s\\n" "$(git --version 2>/dev/null || true)"',
    'printf "HQ2=%s\\n" "$(command -v hq2 2>/dev/null || echo "")"',
    'printf "CLAUDE=%s\\n" "$(command -v claude >/dev/null 2>&1 && echo 1 || echo 0)"',
    'printf "AGY=%s\\n" "$(command -v agy >/dev/null 2>&1 && echo 1 || echo 0)"',
    'printf "GROK=%s\\n" "$(command -v grok >/dev/null 2>&1 && echo 1 || echo 0)"',
    'printf "CODEX=%s\\n" "$(command -v codex >/dev/null 2>&1 && echo 1 || echo 0)"',
    'printf "VERCEL=%s\\n" "$(command -v vercel >/dev/null 2>&1 && echo 1 || echo 0)"',
    'printf "VERCEL_USER=%s\\n" "$(vercel whoami 2>/dev/null | tail -n 1 || echo "")"',
  ].join("; ");

  try {
    const { stdout } = await execFileAsync(
      "ssh",
      [...buildSshBaseArgs(host), host.target, probeScript],
      { timeout: 15_000 },
    );
    const kv = parseKeyValueLines(stdout);
    return {
      alias: host.alias,
      target: host.target,
      sshReachable: true,
      platform: kv.PLATFORM || undefined,
      tmuxVersion: kv.TMUX || undefined,
      gitVersion: kv.GIT || undefined,
      hq2Installed: Boolean(kv.HQ2),
      harnesses: {
        claude: kv.CLAUDE === "1",
        agy: kv.AGY === "1",
        grok: kv.GROK === "1",
        codex: kv.CODEX === "1",
      },
      vercelAvailable: kv.VERCEL === "1",
      vercelUser: kv.VERCEL_USER || undefined,
    };
  } catch (err) {
    return {
      alias: host.alias,
      target: host.target,
      sshReachable: false,
      hq2Installed: false,
      harnesses: { claude: false, agy: false, grok: false, codex: false },
      vercelAvailable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Bootstraps `~/.hq2/` directories and installs user-space boot persistence on the remote host
 * if `hq2` is installed there.
 */
export async function bootstrapSshHost(
  host: HostConfig,
  options?: { previewMode?: boolean },
): Promise<{
  doctor: HostDoctorReport;
  bootMessage?: string;
}> {
  const isPreview = options?.previewMode ?? process.env.HQ2_PREVIEW === "1";
  resolveRemoteHq2Cli(host, isPreview);
  const doctor = await doctorSshHost(host, { previewMode: isPreview });
  if (!doctor.sshReachable) {
    throw new Error(`Unable to reach SSH host "${host.target}": ${doctor.error ?? "SSH failed"}`);
  }
  if (!doctor.tmuxVersion) {
    throw new Error(`Remote host "${host.alias}" does not have tmux installed.`);
  }

  // NEVER modify live remote boot persistence (launchd/systemd/crontab) from Preview mode (reviews 492 #1, 493)!
  if (isPreview) {
    return {
      doctor,
      bootMessage: "Skipped live remote boot persistence installation in preview mode.",
    };
  }

  let bootMessage: string | undefined;
  if (doctor.hq2Installed) {
    try {
      const { stdout } = await execFileAsync(
        "ssh",
        [...buildSshBaseArgs(host), host.target, "hq2 internal install-boot"],
        { timeout: 20_000 },
      );
      bootMessage = stdout.trim() || "Configured remote hq2d boot persistence";
    } catch (err) {
      bootMessage = `Boot persistence skipped: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else {
    bootMessage =
      "hq2 binary not found on remote PATH; install hq2 on the remote host so hq2d can run over stdio.";
  }

  return { doctor, bootMessage };
}

export interface RemoteHostConnectionOptions {
  host: HostConfig;
  /** Override spawn command for loopback/test harnesses (defaults to `ssh`). */
  spawnTransport?: (host: HostConfig) => ChildProcess;
  /** When true, blocks bare SSH `hq2` commands unless `host.remotePreviewCommand` / `HQ2_REMOTE_PREVIEW_CMD` is set. */
  previewMode?: boolean;
  onStateChange?: (state: HostRuntimeState) => void;
  onRemoteEvent?: (hostAlias: string, event: DaemonEvent) => void;
}

/**
 * Persistent multiplexed stdio RPC connection to a remote `hq2 daemon --stdio` host.
 * Automatically reconnects with exponential backoff and tracks live RTT.
 */
export class RemoteHostProxy {
  private child: ChildProcess | null = null;
  private peer: NdjsonRpcPeer | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 1_500;
  private disposed = false;
  private runtimeState: HostRuntimeState;

  constructor(private readonly options: RemoteHostConnectionOptions) {
    this.runtimeState = {
      alias: options.host.alias,
      target: options.host.target,
      status: "offline",
      harnesses: [],
    };
  }

  get config(): HostConfig {
    return this.options.host;
  }

  get state(): HostRuntimeState {
    return { ...this.runtimeState };
  }

  async connect(): Promise<DaemonSnapshot> {
    if (this.disposed) {
      throw new Error(`RemoteHostProxy "${this.options.host.alias}" is disposed`);
    }
    this.cleanupConnection();
    this.updateState({ status: "connecting", lastError: undefined });

    const child = this.options.spawnTransport
      ? this.options.spawnTransport(this.options.host)
      : (() => {
          const remoteCli = resolveRemoteHq2Cli(this.options.host, this.options.previewMode);
          return spawn(
            "ssh",
            [
              ...buildSshBaseArgs(this.options.host),
              "-T",
              this.options.host.target,
              `${remoteCli} daemon --stdio`,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
        })();

    this.child = child;
    let stderrBuf = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf = `${stderrBuf}${chunk}`.slice(-2000);
    });

    if (!child.stdout || !child.stdin) {
      this.updateState({ status: "error", lastError: "SSH transport missing stdio pipes" });
      throw new Error("SSH transport missing stdio pipes");
    }

    const peer = new NdjsonRpcPeer(child.stdout, child.stdin, {
      role: "client",
      requireHandshake: true,
    });
    this.peer = peer;

    peer.onEvent((evt) => {
      this.options.onRemoteEvent?.(this.options.host.alias, evt as DaemonEvent);
    });

    peer.onClose((err) => {
      if (this.peer === peer) {
        this.cleanupConnection();
        if (!this.disposed) {
          this.updateState({
            status: "offline",
            lastError: err?.message ?? (stderrBuf.trim() || "Disconnected"),
          });
          this.scheduleReconnect();
        }
      }
    });

    try {
      const start = Date.now();
      await peer.waitForHandshake(15_000);
      const snapshot = await peer.call<DaemonSnapshot>("snapshot", undefined, 15_000);
      const rttMs = Date.now() - start;
      this.backoffMs = 1_500;
      this.updateState({
        status: "connected",
        rttMs,
        harnesses: snapshot.harnesses,
        lastSeenAt: new Date().toISOString(),
        lastError: undefined,
      });
      this.startHeartbeat();
      return snapshot;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupConnection();
      this.updateState({
        status: "error",
        lastError: stderrBuf.trim() ? `${msg}: ${stderrBuf.trim()}` : msg,
      });
      if (!this.disposed) this.scheduleReconnect();
      throw err;
    }
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.peer || this.peer.isClosed) {
      await this.connect();
    }
    return this.peer!.call<T>(method, params, timeoutMs);
  }

  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupConnection();
  }

  private startHeartbeat(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(async () => {
      if (!this.peer || this.peer.isClosed) return;
      const t0 = Date.now();
      try {
        await this.peer.call("__ping", undefined, 8_000);
        this.updateState({
          status: "connected",
          rttMs: Date.now() - t0,
          lastSeenAt: new Date().toISOString(),
        });
      } catch {
        // peer close handler triggers reconnect
      }
    }, 20_000);
    this.pingTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.disposed) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => {});
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private cleanupConnection(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.peer) {
      const p = this.peer;
      this.peer = null;
      p.dispose();
    }
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.child = null;
    }
  }

  private updateState(patch: Partial<HostRuntimeState>): void {
    this.runtimeState = { ...this.runtimeState, ...patch };
    this.options.onStateChange?.(this.state);
  }
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}
