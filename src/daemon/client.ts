import { execFile as nodeExecFile, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHq2Paths } from "../shared/paths.js";
import type { DaemonEvent, DaemonSnapshot } from "../shared/protocol.js";
import { type Hq2HandshakePayload, NdjsonRpcPeer } from "../shared/rpc-stdio.js";
import {
  type BootOwnershipRecord,
  clearBootOwnershipMarker,
  type EndpointSupervisorInspection,
  type InspectEndpointSupervisorOptions,
  inspectEndpointSupervisor,
  nudgeEndpointSupervisor,
  readBootOwnershipMarker,
  sameFilesystemEndpointPath,
  type ServiceManagerKind,
  type SupervisorExecFile,
  writeBootOwnershipMarker,
} from "./supervisor.js";

export {
  clearBootOwnershipMarker,
  inspectEndpointSupervisor,
  nudgeEndpointSupervisor,
  readBootOwnershipMarker,
  sameFilesystemEndpointPath,
  writeBootOwnershipMarker,
  type BootOwnershipRecord,
  type EndpointSupervisorInspection,
  type InspectEndpointSupervisorOptions,
  type ServiceManagerKind,
  type SupervisorExecFile,
};

export interface DaemonSupervisorHooks {
  platform?: NodeJS.Platform;
  homeDir?: string;
  uid?: number | null;
  env?: NodeJS.ProcessEnv;
  execFile?: SupervisorExecFile;
  isSystemdBooted?: () => boolean;
  inspectSupervisor?: (endpoint: DaemonEndpoint) => Promise<EndpointSupervisorInspection>;
  nudgeSupervisor?: (
    inspection: Extract<EndpointSupervisorInspection, { kind: "managed" }>,
  ) => Promise<{ ok: boolean; error?: string }>;
  spawnDaemon?: (options: { hq2Home: string; hostAlias?: string; ide2Bin?: string }) => void;
  /** Override wait budget (ms) when deferring to a managed supervisor (default: Math.max(connectTimeoutMs, 15_000)). */
  managedWaitTimeoutMs?: number;
}

export interface Hq2ClientOptions {
  hq2Home?: string;
  autoStart?: boolean;
  connectTimeoutMs?: number;
  /** Automatically reconnect and emit a fresh snapshot when hq2d restarts while listeners are subscribed (default: true). */
  autoReconnect?: boolean;
  /** Base reconnect polling interval in ms after a daemon disconnect (default: 200). */
  reconnectIntervalMs?: number;
  /** Optional supervisor inspection/nudge/spawn overrides (primarily for testing and platform injection). */
  supervisor?: DaemonSupervisorHooks;
}

export interface DaemonEndpoint {
  hq2Home: string;
  socketPath: string;
  pidPath: string;
}

const START_LOCK_FILENAME = "hq2d.start.lock";
const START_LOCK_STALE_MS = 15_000;

export function resolveDaemonEndpoint(options?: { hq2Home?: string }): DaemonEndpoint {
  const optHome = options?.hq2Home?.trim();
  if (optHome) {
    const paths = getHq2Paths(optHome);
    return {
      hq2Home: paths.home,
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
    };
  }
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
  const hq2Home = envSocket && !envHome ? dirname(resolve(envSocket)) : paths.home;
  const socketPath = envSocket ? resolve(envSocket) : paths.socketPath;
  const pidPath = envSocket && !envHome ? resolve(hq2Home, "hq2d.pid") : paths.pidPath;
  return { hq2Home, socketPath, pidPath };
}

export function inspectExistingDaemonPid(pidPath: string): {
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

export function resolveDaemonEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "entry.ts"),
    resolve(here, "..", "..", "dist", "hq2d.mjs"),
    resolve(here, "hq2d.mjs"),
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

export function spawnBackgroundDaemon(options: {
  hq2Home: string;
  hostAlias?: string;
  ide2Bin?: string;
}): void {
  const entry = resolveDaemonEntryPath();
  const args: string[] = [entry];
  if (options.hostAlias?.trim()) {
    args.push("--host-alias", options.hostAlias.trim());
  }
  if (options.ide2Bin?.trim()) {
    args.push("--ide2-bin", options.ide2Bin.trim());
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HQ2_HOME: options.hq2Home,
  };
  // Never inherit transient agent session identity into the persistent host supervisor
  delete childEnv.HQ2_SESSION_ID;
  delete childEnv.HQ2_SESSION_KIND;
  delete childEnv.HQ2_WORK_ID;
  delete childEnv.HQ2_BOARD_PROFILE;

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child.unref();
}

export function connectUnixSocket(socketPath: string): Promise<Socket> {
  if (!existsSync(socketPath)) {
    return Promise.reject(new Error("hq2d socket not found"));
  }
  return new Promise<Socket>((resolveConn, rejectConn) => {
    const s = createConnection(socketPath);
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
}

function isStartLockStale(lockPath: string): boolean {
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs > START_LOCK_STALE_MS) {
      return true;
    }
    const raw = readFileSync(lockPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPERM") return false;
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function tryAcquireStartLock(hq2Home: string): string | null {
  mkdirSync(hq2Home, { recursive: true });
  const lockPath = resolve(hq2Home, START_LOCK_FILENAME);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      return lockPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        return null;
      }
      if (!isStartLockStale(lockPath)) {
        return null;
      }
      try {
        unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function releaseStartLock(lockPath: string | null): void {
  if (!lockPath) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // ignore
  }
}

const MANAGED_SUPERVISOR_MIN_WAIT_MS = 15_000;

async function inspectSupervisorForClient(
  endpoint: DaemonEndpoint,
  hooks?: DaemonSupervisorHooks,
): Promise<EndpointSupervisorInspection> {
  if (hooks?.inspectSupervisor) {
    return hooks.inspectSupervisor(endpoint);
  }
  return inspectEndpointSupervisor({
    hq2Home: endpoint.hq2Home,
    socketPath: endpoint.socketPath,
    platform: hooks?.platform,
    homeDir: hooks?.homeDir,
    uid: hooks?.uid,
    env: hooks?.env,
    execFile: hooks?.execFile,
    isSystemdBooted: hooks?.isSystemdBooted,
  });
}

async function nudgeSupervisorForClient(
  inspection: Extract<EndpointSupervisorInspection, { kind: "managed" }>,
  hooks?: DaemonSupervisorHooks,
): Promise<{ ok: boolean; error?: string }> {
  if (hooks?.nudgeSupervisor) {
    return hooks.nudgeSupervisor(inspection);
  }
  return nudgeEndpointSupervisor({
    inspection,
    uid: hooks?.uid,
    execFile: hooks?.execFile,
  });
}

function shouldAllowOnDemandOnQueryFailure(
  endpoint: DaemonEndpoint,
  inspection: Extract<EndpointSupervisorInspection, { kind: "manager_query_failed" }>,
): boolean {
  // On-demand fallback on service-manager query failure is strictly Linux-only:
  // on macOS, a matching LaunchAgent plist always waits for its socket or reports the query failure
  // rather than spawning a detached daemon (A104@4 #2).
  if (inspection.manager !== "systemd") {
    return false;
  }
  // Filesystem enablement link (`default.target.wants/hq2d.service`) ALWAYS wins over any stale
  // `on_demand` marker (e.g. promotion from on-demand to enabled systemd before socket readiness,
  // or a crash between `systemctl enable` and retiring boot.json; A104@2 #2, A104@4 #1).
  if (inspection.unitEnabledOnDisk === true) {
    return false;
  }
  const marker =
    inspection.bootMarker !== undefined
      ? inspection.bootMarker
      : readBootOwnershipMarker(endpoint.hq2Home);
  if (marker?.mode === "on_demand") {
    return true;
  }
  if (marker?.mode === "managed") {
    return false;
  }
  // No confirmed managed marker and no on-disk enablement link (e.g. legacy unactivated WSL/container unit):
  // allow on-demand auto-start only when host is NOT booted with systemd (`systemdBooted === false`)
  // or manager binary is missing on a non-systemd-booted host.
  if (inspection.systemdBooted === false) {
    return true;
  }
  if (inspection.errorCode === "ENOENT" && inspection.systemdBooted !== true) {
    return true;
  }
  return false;
}

function formatManagerQueryFailedError(
  endpoint: DaemonEndpoint,
  inspection: Extract<EndpointSupervisorInspection, { kind: "manager_query_failed" }>,
  hooks?: DaemonSupervisorHooks,
): Error {
  if (inspection.manager === "launchd" && isMacPreLoginGuiDomainError(inspection.error)) {
    const uid = resolvePreLoginUid(inspection.error, hooks?.uid);
    return new Error(
      `Refusing to spawn an unmanaged hq2d for ${endpoint.socketPath}: ${formatMacPreLoginHint(uid)} (${inspection.error}).`,
    );
  }
  const hint =
    inspection.manager === "systemd" ? " (e.g. missing XDG_RUNTIME_DIR)" : "";
  return new Error(
    `Refusing to spawn an unmanaged hq2d for ${endpoint.socketPath}: hq2's service manager (${inspection.manager}) isn't reachable from this shell${hint} (${inspection.error}); start hq2d from a login session or run \`hq2 restart\`.`,
  );
}

/**
 * True when a `launchctl` error shows the per-user GUI domain (`gui/<uid>`) doesn't exist yet —
 * i.e. the Mac has booted but nobody has logged in at the console (typical over SSH right after a
 * reboot). The hq2 LaunchAgent only starts once that user logs in, so `hq2 restart` can't help.
 */
export function isMacPreLoginGuiDomainError(text: string | null | undefined): boolean {
  if (!text) return false;
  if (/Could not find domain|Domain does not support specified action|Bootstrap failed: 125\b/i.test(text)) {
    return true;
  }
  // `No such process` only counts when it is about the gui/<uid> domain itself.
  return /\bgui\/\d+/.test(text) && /No such process/i.test(text);
}

/** User-facing hint for the macOS pre-login case (never suggests `hq2 restart`). */
export function formatMacPreLoginHint(uid: number | string | null | undefined): string {
  const domain = uid === null || uid === undefined || uid === "" ? "gui/<uid>" : `gui/${uid}`;
  return `log in at the Mac (launchd ${domain} isn't active yet); the hq2 LaunchAgent starts hq2d once you log in`;
}

function resolvePreLoginUid(text: string, uid?: number | null): number | string | null {
  const fromText = /\bgui\/(\d+)/.exec(text)?.[1];
  if (fromText) return fromText;
  if (typeof uid === "number") return uid;
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function formatManagedPreLoginNote(
  supervisor: Extract<EndpointSupervisorInspection, { kind: "managed" }>,
  nudgeError: string | undefined,
  uid?: number | null,
): string {
  if (supervisor.manager !== "launchd" || !isMacPreLoginGuiDomainError(nudgeError)) return "";
  return ` — ${formatMacPreLoginHint(resolvePreLoginUid(`${supervisor.serviceTarget} ${nudgeError}`, uid))}`;
}

/**
 * Probes `launchctl print gui/<uid>` on macOS and returns the uid when the GUI domain is absent
 * (pre-login), otherwise `null`. Never throws.
 */
export async function detectMacPreLoginGuiDomain(options?: {
  platform?: NodeJS.Platform;
  uid?: number | null;
  execFile?: SupervisorExecFile;
  timeoutMs?: number;
}): Promise<number | null> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const uid =
    options?.uid !== undefined
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
  if (uid === null) return null;
  const exec: SupervisorExecFile =
    options?.execFile ??
    ((file, args, execOptions) =>
      new Promise((resolvePromise, reject) => {
        nodeExecFile(
          file,
          args,
          { encoding: "utf8", timeout: execOptions?.timeoutMs ?? 3_000 },
          (err, stdout, stderr) => {
            if (err) {
              reject(Object.assign(err, { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
              return;
            }
            resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          },
        );
      }));
  try {
    await exec("launchctl", ["print", `gui/${uid}`], { timeoutMs: options?.timeoutMs ?? 3_000 });
    return null;
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const text = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
    return isMacPreLoginGuiDomainError(text) ? uid : null;
  }
}

export async function connectOrStartDaemonSocket(options?: {
  hq2Home?: string;
  autoStart?: boolean;
  allowStartInsideSession?: boolean;
  connectTimeoutMs?: number;
  hostAlias?: string;
  ide2Bin?: string;
  supervisor?: DaemonSupervisorHooks;
}): Promise<{ socket: Socket; endpoint: DaemonEndpoint }> {
  const endpoint = resolveDaemonEndpoint({ hq2Home: options?.hq2Home });
  const autoStart = options?.autoStart ?? true;
  const connectTimeoutMs = options?.connectTimeoutMs ?? 8_000;
  const hooks = options?.supervisor;

  let initialError: unknown;
  try {
    const socket = await connectUnixSocket(endpoint.socketPath);
    return { socket, endpoint };
  } catch (err) {
    initialError = err;
    if (!autoStart) throw err;
  }

  const existing = inspectExistingDaemonPid(endpoint.pidPath);
  const errCode = (initialError as NodeJS.ErrnoException | undefined)?.code;
  if (existing.sandboxBlocked || errCode === "EPERM" || errCode === "EACCES") {
    const pidLabel = existing.pid ? ` (pid ${existing.pid})` : "";
    throw new Error(
      `Unable to connect to running hq2d${pidLabel} at ${endpoint.socketPath}: socket access blocked by command sandbox. Re-run this hq2 command outside the sandbox (e.g. BypassSandbox: true).`,
    );
  }

  const supervisor = await inspectSupervisorForClient(endpoint, hooks);
  if (
    supervisor.kind === "manager_query_failed" &&
    !shouldAllowOnDemandOnQueryFailure(endpoint, supervisor)
  ) {
    // Preserve managed ownership (0 client spawns!), while still polling the socket for the
    // managed wait window in case the supervised daemon is briefly restarting.
    const waitBudget =
      hooks?.managedWaitTimeoutMs ?? Math.max(connectTimeoutMs, MANAGED_SUPERVISOR_MIN_WAIT_MS);
    const deadline = Date.now() + waitBudget;
    while (true) {
      try {
        const socket = await connectUnixSocket(endpoint.socketPath);
        return { socket, endpoint };
      } catch {
        // Keep waiting until managed window expires
      }
      if (Date.now() >= deadline) break;
      await delay(Math.min(100, Math.max(1, deadline - Date.now())));
    }
    throw formatManagerQueryFailedError(endpoint, supervisor, hooks);
  }

  const canAct = options?.allowStartInsideSession === true || !process.env.HQ2_SESSION_ID;

  if (supervisor.kind === "managed") {
    let nudgeError: string | undefined;
    if (canAct) {
      const nudgeRes = await nudgeSupervisorForClient(supervisor, hooks);
      if (!nudgeRes.ok && nudgeRes.error) {
        nudgeError = nudgeRes.error;
      }
    }

    const waitBudget =
      hooks?.managedWaitTimeoutMs ?? Math.max(connectTimeoutMs, MANAGED_SUPERVISOR_MIN_WAIT_MS);
    const deadline = Date.now() + waitBudget;
    let lastError: unknown = initialError;

    while (true) {
      try {
        const socket = await connectUnixSocket(endpoint.socketPath);
        return { socket, endpoint };
      } catch (err) {
        lastError = err;
      }
      if (Date.now() >= deadline) break;
      await delay(Math.min(100, Math.max(1, deadline - Date.now())));
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    const nudgeNote = nudgeError ? `; supervisor nudge failed: ${nudgeError}` : "";
    throw new Error(
      `Unable to connect to ${supervisor.manager}-managed hq2d (${supervisor.serviceId}) at ${endpoint.socketPath} after waiting ${waitBudget}ms: ${detail}${nudgeNote}${formatManagedPreLoginNote(supervisor, nudgeError, hooks?.uid)}`,
    );
  }

  const canSpawn = !existing.alive && canAct;
  const doSpawn = hooks?.spawnDaemon ?? spawnBackgroundDaemon;

  let lockPath: string | null = null;
  let spawned = false;

  const maybeSpawnOnce = () => {
    if (spawned || !canSpawn) return;
    if (inspectExistingDaemonPid(endpoint.pidPath).alive) return;
    lockPath = tryAcquireStartLock(endpoint.hq2Home);
    if (!lockPath) return;
    if (!inspectExistingDaemonPid(endpoint.pidPath).alive) {
      doSpawn({
        hq2Home: endpoint.hq2Home,
        hostAlias: options?.hostAlias,
        ide2Bin: options?.ide2Bin,
      });
      spawned = true;
    }
  };

  maybeSpawnOnce();

  const waitBudget =
    existing.alive && !options?.allowStartInsideSession
      ? Math.min(connectTimeoutMs, 2_500)
      : connectTimeoutMs;
  const deadline = Date.now() + waitBudget;
  let lastError: unknown = initialError;

  try {
    while (Date.now() < deadline) {
      await delay(100);
      try {
        const socket = await connectUnixSocket(endpoint.socketPath);
        return { socket, endpoint };
      } catch (err) {
        lastError = err;
        if (!lockPath && canSpawn && !spawned) {
          maybeSpawnOnce();
        }
      }
    }
  } finally {
    releaseStartLock(lockPath);
  }

  throw new Error(
    `Unable to connect to hq2d at ${endpoint.socketPath}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/**
 * Stateless NDJSON Unix-socket RPC client connecting any `hq2` CLI or TUI instance
 * to the local `hq2d` background daemon (auto-starting `hq2d` if not already running).
 */
export class Hq2Client {
  private socket: Socket | null = null;
  private peer: NdjsonRpcPeer | null = null;
  private handshakeMeta: Hq2HandshakePayload | null = null;
  private readonly socketPath: string;
  private readonly pidPath: string;
  private readonly hq2Home: string;
  private readonly autoStart: boolean;
  private readonly connectTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectIntervalMs: number;
  private readonly supervisorHooks?: DaemonSupervisorHooks;
  private readonly eventListeners = new Set<(event: DaemonEvent) => void>();
  private closedByUser = false;
  private hasConnectedOnce = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connectAttemptPromise: Promise<void> | null = null;

  constructor(options?: Hq2ClientOptions) {
    const endpoint = resolveDaemonEndpoint({ hq2Home: options?.hq2Home });
    this.hq2Home = endpoint.hq2Home;
    this.socketPath = endpoint.socketPath;
    this.pidPath = endpoint.pidPath;
    this.autoStart = options?.autoStart ?? true;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? 8_000;
    this.autoReconnect = options?.autoReconnect ?? true;
    this.reconnectIntervalMs = Math.max(25, options?.reconnectIntervalMs ?? 200);
    this.supervisorHooks = options?.supervisor;
  }

  get handshake(): Hq2HandshakePayload | null {
    return this.handshakeMeta;
  }

  hasCapability(capability: string): boolean {
    return Boolean(this.handshakeMeta?.capabilities?.includes(capability));
  }

  async connect(): Promise<void> {
    this.closedByUser = false;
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

    const endpoint: DaemonEndpoint = {
      hq2Home: this.hq2Home,
      socketPath: this.socketPath,
      pidPath: this.pidPath,
    };
    const supervisor = await inspectSupervisorForClient(endpoint, this.supervisorHooks);
    if (
      supervisor.kind === "manager_query_failed" &&
      !shouldAllowOnDemandOnQueryFailure(endpoint, supervisor)
    ) {
      // Preserve managed ownership (0 client spawns!), while still polling the socket for the
      // managed wait window in case the supervised daemon is briefly restarting.
      const waitBudget =
        this.supervisorHooks?.managedWaitTimeoutMs ??
        Math.max(this.connectTimeoutMs, MANAGED_SUPERVISOR_MIN_WAIT_MS);
      const deadline = Date.now() + waitBudget;
      while (!this.closedByUser) {
        try {
          await this.tryConnectOnce();
          return;
        } catch {
          // Keep waiting until managed window expires
        }
        if (Date.now() >= deadline) break;
        await delay(Math.min(120, Math.max(1, deadline - Date.now())));
      }
      throw formatManagerQueryFailedError(endpoint, supervisor, this.supervisorHooks);
    }

    if (supervisor.kind === "managed") {
      let nudgeError: string | undefined;
      if (!process.env.HQ2_SESSION_ID) {
        const nudgeRes = await nudgeSupervisorForClient(supervisor, this.supervisorHooks);
        if (!nudgeRes.ok && nudgeRes.error) {
          nudgeError = nudgeRes.error;
        }
      }

      const waitBudget =
        this.supervisorHooks?.managedWaitTimeoutMs ??
        Math.max(this.connectTimeoutMs, MANAGED_SUPERVISOR_MIN_WAIT_MS);
      const deadline = Date.now() + waitBudget;
      let lastError: unknown = initialError;

      while (!this.closedByUser) {
        try {
          await this.tryConnectOnce();
          return;
        } catch (err) {
          lastError = err;
        }
        if (Date.now() >= deadline) break;
        await delay(Math.min(120, Math.max(1, deadline - Date.now())));
      }

      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      const nudgeNote = nudgeError ? `; supervisor nudge failed: ${nudgeError}` : "";
      throw new Error(
        `Unable to connect to ${supervisor.manager}-managed hq2d (${supervisor.serviceId}) at ${this.socketPath} after waiting ${waitBudget}ms: ${detail}${nudgeNote}${formatManagedPreLoginNote(supervisor, nudgeError, this.supervisorHooks?.uid)}`,
      );
    }

    // Never spawn a second daemon if hq2d is already alive (e.g. still booting) or
    // when invoked from inside an agent session where hq2d is guaranteed to own us.
    const canSpawn = !existing.alive && !process.env.HQ2_SESSION_ID;
    const doSpawn = this.supervisorHooks?.spawnDaemon ?? spawnBackgroundDaemon;
    let lockPath: string | null = null;
    let spawned = false;

    const maybeSpawnOnce = () => {
      if (spawned || !canSpawn) return;
      if (inspectExistingDaemonPid(this.pidPath).alive) return;
      lockPath = tryAcquireStartLock(this.hq2Home);
      if (!lockPath) return;
      if (!inspectExistingDaemonPid(this.pidPath).alive) {
        doSpawn({ hq2Home: this.hq2Home });
        spawned = true;
      }
    };

    maybeSpawnOnce();

    const waitBudget = existing.alive ? Math.min(this.connectTimeoutMs, 2_500) : this.connectTimeoutMs;
    const deadline = Date.now() + waitBudget;
    let lastError: unknown = initialError;
    try {
      while (!this.closedByUser && Date.now() < deadline) {
        await delay(120);
        try {
          await this.tryConnectOnce();
          return;
        } catch (err) {
          lastError = err;
          if (!lockPath && canSpawn && !spawned) {
            maybeSpawnOnce();
          }
        }
      }
    } finally {
      releaseStartLock(lockPath);
    }

    throw new Error(
      `Unable to connect to hq2d at ${this.socketPath}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    await this.connect();
    let effectiveParams = params;
    if (method.startsWith("session.teleport") || method === "session.restartAllForPrompt") {
      const callerSessionId = process.env.HQ2_SESSION_ID?.trim() || undefined;
      const callerSessionKind = process.env.HQ2_SESSION_KIND?.trim() || undefined;
      const callerProfile = process.env.HQ2_BOARD_PROFILE?.trim() || undefined;
      if (callerSessionId || callerSessionKind || callerProfile) {
        const base =
          params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        effectiveParams = {
          ...base,
          ...(callerSessionId ? { callerSessionId } : {}),
          ...(callerSessionKind ? { callerSessionKind } : {}),
          ...(callerProfile ? { callerProfile } : {}),
        };
      }
    }
    return this.peer!.call<T>(method, effectiveParams, timeoutMs);
  }

  async snapshot(): Promise<DaemonSnapshot> {
    return this.call<DaemonSnapshot>("snapshot");
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    if (
      !this.closedByUser &&
      this.autoReconnect &&
      this.hasConnectedOnce &&
      (!this.peer || this.peer.isClosed)
    ) {
      this.scheduleReconnect();
    }
    return () => {
      this.eventListeners.delete(listener);
      if (this.eventListeners.size === 0) {
        this.clearReconnectTimer();
      }
    };
  }

  close(): void {
    this.closedByUser = true;
    this.clearReconnectTimer();
    const peer = this.peer;
    const socket = this.socket;
    this.peer = null;
    this.socket = null;
    this.handshakeMeta = null;
    if (peer) {
      peer.dispose();
    }
    if (socket) {
      socket.destroy();
      socket.unref?.();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.closedByUser ||
      !this.autoReconnect ||
      this.eventListeners.size === 0 ||
      this.reconnectTimer ||
      (this.peer && !this.peer.isClosed)
    ) {
      return;
    }
    const backoff = Math.min(
      2_000,
      Math.round(this.reconnectIntervalMs * Math.pow(1.5, Math.min(this.reconnectAttempts, 6))),
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser || this.eventListeners.size === 0) return;
      if (this.peer && !this.peer.isClosed) return;
      this.reconnectAttempts += 1;
      void this.tryConnectOnce().catch(() => {
        if (!this.closedByUser && this.eventListeners.size > 0 && (!this.peer || this.peer.isClosed)) {
          this.scheduleReconnect();
        }
      });
    }, backoff);
    this.reconnectTimer.unref?.();
  }

  private async emitFreshSnapshot(peer: NdjsonRpcPeer): Promise<void> {
    if (this.closedByUser || this.peer !== peer || peer.isClosed || this.eventListeners.size === 0) {
      return;
    }
    try {
      const snapshot = await peer.call<DaemonSnapshot>("snapshot", undefined, 10_000);
      if (this.closedByUser || this.peer !== peer || peer.isClosed) return;
      for (const listener of this.eventListeners) {
        try {
          listener({ type: "snapshot", snapshot });
        } catch {
          // ignore subscriber errors
        }
      }
    } catch {
      // If the new daemon dropped immediately, peer.onClose will trigger another reconnect.
    }
  }

  private async tryConnectOnce(): Promise<void> {
    if (this.peer && !this.peer.isClosed) return;
    if (this.connectAttemptPromise) {
      return this.connectAttemptPromise;
    }
    const attempt = (async () => {
      const socket = await connectUnixSocket(this.socketPath);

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
        if (this.closedByUser) {
          peer.dispose();
          socket.destroy();
          socket.unref?.();
          return;
        }
        const wasReconnect = this.hasConnectedOnce;
        this.socket = socket;
        this.peer = peer;
        this.handshakeMeta = meta;
        this.hasConnectedOnce = true;
        this.reconnectAttempts = 0;
        this.clearReconnectTimer();

        peer.onClose(() => {
          if (this.peer === peer) {
            this.peer = null;
            this.socket = null;
            this.handshakeMeta = null;
          }
          if (!socket.destroyed) {
            socket.destroy();
          }
          socket.unref?.();
          if (!this.closedByUser && this.autoReconnect && this.eventListeners.size > 0) {
            this.scheduleReconnect();
          }
        });

        if (wasReconnect && this.eventListeners.size > 0) {
          void this.emitFreshSnapshot(peer);
        }
      } catch (err) {
        peer.dispose();
        socket.destroy();
        socket.unref?.();
        throw err;
      }
    })();

    this.connectAttemptPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectAttemptPromise === attempt) {
        this.connectAttemptPromise = null;
      }
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
