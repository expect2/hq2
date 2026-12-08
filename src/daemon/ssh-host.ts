import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type {
  DaemonEvent,
  DaemonSnapshot,
  HostConfig,
  HostRuntimeState,
} from "../shared/protocol.js";
import { type Hq2HandshakePayload, NdjsonRpcPeer } from "../shared/rpc-stdio.js";
import { shellQuote } from "./tmux.js";

const execFileAsync = promisify(execFile);

/**
 * Standard user toolchain bin directories prepended to remote SSH commands
 * (including mise shims) so `hq2`, `bun`, `claude`, `codex`, `agy`, `grok`, and
 * `vercel` resolve on Linux/macOS remote hosts even when non-interactive profile
 * scripts return early or `$SHELL` is non-POSIX (e.g. fish).
 */
export const REMOTE_STANDARD_USER_PATH_PREFIX =
  "$HOME/.local/bin:$HOME/.bun/bin:$HOME/.local/share/mise/shims:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin";

export const HQ2_DOCTOR_LINE_PREFIX = "@@HQ2_DOCTOR@@";

export function buildRemotePathPrefixCommand(): string {
  return `export PATH="${REMOTE_STANDARD_USER_PATH_PREFIX}:$PATH"`;
}

export function withRemoteStandardPath(command: string): string {
  return `${buildRemotePathPrefixCommand()}; ${command}`;
}

/**
 * Wraps a POSIX shell command for remote SSH execution so it runs under the user's
 * POSIX login shell (`bash -lc` / `zsh -lc`) when `$SHELL` is bash or zsh — picking up
 * user-configured tool managers (mise, nvm, asdf, volta, pyenv, homebrew, etc.) — while
 * falling back cleanly to `/bin/sh -c` for non-POSIX shells (e.g. fish) and always
 * prepending `REMOTE_STANDARD_USER_PATH_PREFIX`.
 *
 * Uses `sh -c '...' _ <quoted>` so the inner command is passed directly via `$1` with
 * single-layer quoting (zero double-escaping issues for nested single quotes).
 */
export function wrapRemoteLoginShell(command: string): string {
  const innerScript = withRemoteStandardPath(command);
  const launcher =
    'case "${SHELL##*/}" in bash|zsh) [ -x "$SHELL" ] && exec "$SHELL" -lc "$1" ;; esac; exec /bin/sh -c "$1"';
  return `sh -c '${launcher}' _ ${shellQuote(innerScript)}`;
}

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
  const remoteCmd = wrapRemoteLoginShell(`${cli} ${command} ${shellQuote(sessionIdOrName)}`);
  return [
    "-t",
    ...(host.sshOptions ?? []),
    host.target,
    remoteCmd,
  ];
}

/**
 * Builds the SSH diagnostic probe command used by `doctorSshHost`.
 * Every output line is anchored with `HQ2_DOCTOR_LINE_PREFIX` so stray login-shell
 * banners or MOTD noise are safely ignored.
 */
export function buildSshDoctorCommand(): string {
  const p = HQ2_DOCTOR_LINE_PREFIX;
  const probeScript = [
    'printf "\\n"',
    `printf "${p}PLATFORM=%s\\n" "$(uname -s)"`,
    `printf "${p}TMUX=%s\\n" "$(tmux -V 2>/dev/null || true)"`,
    `printf "${p}GIT=%s\\n" "$(git --version 2>/dev/null || true)"`,
    `printf "${p}HQ2=%s\\n" "$(command -v hq2 2>/dev/null || echo "")"`,
    `printf "${p}CLAUDE=%s\\n" "$(command -v claude >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `printf "${p}AGY=%s\\n" "$(command -v agy >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `printf "${p}GROK=%s\\n" "$(command -v grok >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `printf "${p}CODEX=%s\\n" "$(command -v codex >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `printf "${p}VERCEL=%s\\n" "$(command -v vercel >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `printf "${p}VERCEL_USER=%s\\n" "$(vercel whoami 2>/dev/null | tail -n 1 || echo "")"`,
  ].join("; ");
  return wrapRemoteLoginShell(probeScript);
}

/**
 * Parses anchored `@@HQ2_DOCTOR@@KEY=VALUE` lines from `doctorSshHost` stdout,
 * ignoring any stray login-shell MOTD, banner text, or unrelated `KEY=VALUE` lines.
 */
export function parseDoctorOutput(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const prefixIdx = rawLine.indexOf(HQ2_DOCTOR_LINE_PREFIX);
    if (prefixIdx < 0) continue;
    const line = rawLine.slice(prefixIdx + HQ2_DOCTOR_LINE_PREFIX.length);
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    out[key] = line.slice(idx + 1).trim();
  }
  return out;
}

/**
 * Builds the SSH command used by `bootstrapSshHost` to install boot persistence.
 */
export function buildSshBootstrapCommand(
  host: HostConfig,
  options?: { previewMode?: boolean },
): string {
  const cli = resolveRemoteHq2Cli(host, options?.previewMode);
  return wrapRemoteLoginShell(`${cli} internal install-boot`);
}

/**
 * Builds the non-interactive SSH arguments used by `RemoteHostProxy.connect` to attach
 * to the remote host's single persistent `hq2d` via `hq2 daemon --stdio --host-alias <alias>`.
 */
export function buildSshDaemonStdioArgs(
  host: HostConfig,
  options?: { previewMode?: boolean },
): string[] {
  const remoteCli = resolveRemoteHq2Cli(host, options?.previewMode);
  const remoteCmd = wrapRemoteLoginShell(
    `${remoteCli} daemon --stdio --host-alias ${shellQuote(host.alias)}`,
  );
  return [
    ...buildSshBaseArgs(host),
    "-T",
    host.target,
    remoteCmd,
  ];
}

/**
 * Checks a remote daemon handshake against expected protocol version and capabilities.
 * Returns an actionable upgrade message identifying which side (remote vs local) needs upgrading,
 * or `null` when compatible.
 */
export function describeCapabilityMismatch(
  handshake: Hq2HandshakePayload,
  requiredCapabilities: readonly string[],
  hostLabel = handshake.hostAlias || "remote",
): string | null {
  if (typeof handshake.protocolVersion === "number" && handshake.protocolVersion > 1) {
    return `Remote host ${hostLabel} uses newer hq2 protocol v${handshake.protocolVersion} (local supports v1). Upgrade hq2 on the local machine.`;
  }
  const advertised = new Set(handshake.capabilities ?? []);
  const missing = requiredCapabilities.filter((cap) => !advertised.has(cap));
  if (missing.length === 0) return null;
  const versionLabel = handshake.version ? `v${handshake.version}` : "unknown version";
  const missingLabel = missing.map((cap) => `"${cap}"`).join(", ");
  return `Remote host ${hostLabel} is running an older hq2 (${versionLabel}) missing capability ${missingLabel}. Upgrade hq2 on the remote host.`;
}

/**
 * Preserves clear SSH stderr diagnostics (including Tailscale SSH browser-check URLs
 * and auth failures) alongside transport error messages.
 */
export function formatSshDiagnostic(baseMessage: string, stderr?: string): string {
  const cleanBase = baseMessage.trim();
  const cleanStderr = (stderr ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!cleanStderr) return cleanBase || "Disconnected";
  if (!cleanBase) return cleanStderr;
  if (cleanBase.includes(cleanStderr)) return cleanBase;
  return `${cleanBase}: ${cleanStderr}`;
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
  const probeScript = buildSshDoctorCommand();

  try {
    const { stdout } = await execFileAsync(
      "ssh",
      [...buildSshBaseArgs(host), host.target, probeScript],
      { timeout: 15_000 },
    );
    const kv = parseDoctorOutput(stdout);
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
    const baseMsg = err instanceof Error ? err.message : String(err);
    const errStderr =
      err && typeof err === "object" && "stderr" in err && typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr
        : undefined;
    return {
      alias: host.alias,
      target: host.target,
      sshReachable: false,
      hq2Installed: false,
      harnesses: { claude: false, agy: false, grok: false, codex: false },
      vercelAvailable: false,
      error: formatSshDiagnostic(baseMsg, errStderr),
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
        [
          ...buildSshBaseArgs(host),
          host.target,
          buildSshBootstrapCommand(host, { previewMode: isPreview }),
        ],
        { timeout: 20_000 },
      );
      bootMessage = stdout.trim() || "Configured remote hq2d boot persistence";
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const errStderr =
        err && typeof err === "object" && "stderr" in err && typeof (err as { stderr?: unknown }).stderr === "string"
          ? (err as { stderr: string }).stderr
          : undefined;
      bootMessage = `Boot persistence skipped: ${formatSshDiagnostic(baseMsg, errStderr)}`;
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
  /** Optional capabilities that must be advertised by the remote daemon handshake. */
  requiredCapabilities?: string[];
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
  private remoteHandshake: Hq2HandshakePayload | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 1_500;
  private connectAttempt = 0;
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

  get handshake(): Hq2HandshakePayload | null {
    return this.remoteHandshake;
  }

  get capabilities(): string[] {
    return [...(this.remoteHandshake?.capabilities ?? [])];
  }

  hasCapability(capability: string): boolean {
    return Boolean(this.remoteHandshake?.capabilities?.includes(capability));
  }

  assertCapability(capability: string): void {
    if (!this.remoteHandshake) {
      throw new Error(
        `Remote host "${this.options.host.alias}" (${this.options.host.target}) is not connected.`,
      );
    }
    const mismatch = describeCapabilityMismatch(
      this.remoteHandshake,
      [capability],
      `"${this.options.host.alias}" (${this.options.host.target})`,
    );
    if (mismatch) {
      throw new Error(mismatch);
    }
  }

  async connect(): Promise<DaemonSnapshot> {
    if (this.disposed) {
      throw new Error(`RemoteHostProxy "${this.options.host.alias}" is disposed`);
    }
    this.cleanupConnection();
    const attempt = ++this.connectAttempt;
    this.updateState({ status: "connecting", lastError: undefined });

    const child = this.options.spawnTransport
      ? this.options.spawnTransport(this.options.host)
      : spawn(
          "ssh",
          buildSshDaemonStdioArgs(this.options.host, {
            previewMode: this.options.previewMode,
          }),
          { stdio: ["pipe", "pipe", "pipe"] },
        );

    this.child = child;
    let stderrBuf = "";
    let stderrEnded = !child.stderr;
    let baseCloseMsg = "";
    const stderrEndWaiters: Array<() => void> = [];

    const markStderrEnded = () => {
      if (stderrEnded) return;
      stderrEnded = true;
      for (const resolve of stderrEndWaiters.splice(0)) {
        resolve();
      }
    };

    const waitForStderrDrain = (maxMs = 50): Promise<void> => {
      if (stderrEnded) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = stderrEndWaiters.indexOf(onEnd);
          if (idx >= 0) stderrEndWaiters.splice(idx, 1);
          resolve();
        }, maxMs);
        timer.unref?.();
        const onEnd = () => {
          clearTimeout(timer);
          resolve();
        };
        stderrEndWaiters.push(onEnd);
      });
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf = `${stderrBuf}${chunk}`.slice(-4096);
      // If disconnect/error already fired before final SSH stderr chunk arrived
      // (e.g. Tailscale SSH browser-check URL or auth failure), enrich lastError live.
      if (
        attempt === this.connectAttempt &&
        !this.disposed &&
        (this.runtimeState.status === "offline" || this.runtimeState.status === "error")
      ) {
        this.updateState({
          lastError: formatSshDiagnostic(baseCloseMsg || this.runtimeState.lastError || "", stderrBuf),
        });
      }
    });
    child.stderr?.once("end", markStderrEnded);
    child.stderr?.once("close", markStderrEnded);
    child.once("error", (err: Error) => {
      stderrBuf = `${stderrBuf}\n${err.message}`.slice(-4096);
      markStderrEnded();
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
          baseCloseMsg = err?.message || "Disconnected";
          this.updateState({
            status: "offline",
            lastError: formatSshDiagnostic(baseCloseMsg, stderrBuf),
          });
          this.scheduleReconnect();
        }
      }
    });

    try {
      const start = Date.now();
      const handshake = await peer.waitForHandshake(15_000);
      this.remoteHandshake = handshake;

      const hostLabel = `"${this.options.host.alias}" (${this.options.host.target})`;
      const isPreview = this.options.previewMode ?? process.env.HQ2_PREVIEW === "1";
      if (isPreview && !handshake.previewMode && !this.options.spawnTransport) {
        throw new Error(
          `Preview mode reached a non-preview hq2 daemon on remote host ${hostLabel} (pid ${handshake.pid}). Refusing to mix preview and live daemons.`,
        );
      }

      if (typeof handshake.protocolVersion === "number" && handshake.protocolVersion > 1) {
        throw new Error(describeCapabilityMismatch(handshake, [], hostLabel)!);
      }

      const requiredCaps = this.options.requiredCapabilities ?? [];
      if (requiredCaps.length > 0) {
        const mismatch = describeCapabilityMismatch(handshake, requiredCaps, hostLabel);
        if (mismatch) {
          throw new Error(mismatch);
        }
      }

      if (handshake.previewMode) {
        await peer.call(
          "client.hello",
          {
            previewMode: true,
            buildTag: "redesign-preview",
          },
          5_000,
        );
      }

      const rawSnapshot = await peer.call<DaemonSnapshot>("snapshot", undefined, 15_000);
      const snapshot: DaemonSnapshot = {
        ...rawSnapshot,
        hostAlias: this.options.host.alias,
      };
      const rttMs = Date.now() - start;
      this.backoffMs = 1_500;

      const bridgeWarning = describeCapabilityMismatch(
        handshake,
        ["stdio-socket-bridge"],
        hostLabel,
      );

      this.updateState({
        status: "connected",
        rttMs,
        harnesses: snapshot.harnesses,
        lastSeenAt: new Date().toISOString(),
        lastError: bridgeWarning ?? undefined,
      });
      this.startHeartbeat();
      return snapshot;
    } catch (err) {
      if (peer.isClosed && !stderrEnded) {
        await waitForStderrDrain(50);
      }
      const msg = err instanceof Error ? err.message : String(err);
      baseCloseMsg = msg;
      const diagnostic = formatSshDiagnostic(msg, stderrBuf);
      this.cleanupConnection();
      this.updateState({
        status: "error",
        lastError: diagnostic,
      });
      if (!this.disposed) this.scheduleReconnect();
      throw diagnostic !== msg ? new Error(diagnostic) : err;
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
    this.remoteHandshake = null;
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
