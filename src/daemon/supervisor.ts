import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getEffectiveHomeDir, getHq2Paths } from "../shared/paths.js";

const execFileAsync = promisify(execFile);

export const MACOS_LAUNCH_AGENT_LABEL = "dev.expect2.hq2d";
export const LINUX_SYSTEMD_UNIT_NAME = "hq2d.service";

export type ServiceManagerKind = "launchd" | "systemd";

export type BootOwnershipRecord =
  | {
      mode: "managed";
      manager: ServiceManagerKind;
      serviceFilePath: string;
      confirmedAt: string;
    }
  | {
      mode: "on_demand";
      updatedAt: string;
    };

export function readBootOwnershipMarker(hq2Home: string): BootOwnershipRecord | null {
  const filePath = getHq2Paths(hq2Home).bootStatePath;
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    if (raw.mode === "managed") {
      const manager = raw.manager === "launchd" || raw.manager === "systemd" ? raw.manager : null;
      const serviceFilePath =
        typeof raw.serviceFilePath === "string" && raw.serviceFilePath.trim().length > 0
          ? raw.serviceFilePath.trim()
          : "";
      const confirmedAt =
        typeof raw.confirmedAt === "string" && raw.confirmedAt.trim().length > 0
          ? raw.confirmedAt.trim()
          : "";
      if (!manager || !serviceFilePath || !confirmedAt) return null;
      return { mode: "managed", manager, serviceFilePath, confirmedAt };
    }
    if (raw.mode === "on_demand") {
      const updatedAt =
        typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0
          ? raw.updatedAt.trim()
          : "";
      if (!updatedAt) return null;
      return { mode: "on_demand", updatedAt };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeBootOwnershipMarker(hq2Home: string, record: BootOwnershipRecord): void {
  const filePath = getHq2Paths(hq2Home).bootStatePath;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    renameSync(tmpPath, filePath);
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

export function clearBootOwnershipMarker(hq2Home: string): void {
  const filePath = getHq2Paths(hq2Home).bootStatePath;
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore unlink failure
  }
}

export function backfillManagedBootMarkerIfNeeded(options: {
  hq2Home: string;
  manager: ServiceManagerKind;
  serviceFilePath: string;
}): void {
  const existing = readBootOwnershipMarker(options.hq2Home);
  if (
    existing?.mode === "managed" &&
    existing.manager === options.manager &&
    existing.serviceFilePath === options.serviceFilePath
  ) {
    return;
  }
  writeBootOwnershipMarker(options.hq2Home, {
    mode: "managed",
    manager: options.manager,
    serviceFilePath: options.serviceFilePath,
    confirmedAt: new Date().toISOString(),
  });
}

export type SupervisorExecFile = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

const DEFAULT_SUPERVISOR_QUERY_TIMEOUT_MS = 5_000;

const defaultSupervisorExecFile: SupervisorExecFile = async (file, args, options) => {
  const res = await execFileAsync(file, args, {
    encoding: "utf8",
    timeout: options?.timeoutMs ?? DEFAULT_SUPERVISOR_QUERY_TIMEOUT_MS,
  });
  return {
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
};

export type EndpointSupervisorInspection =
  | {
      kind: "managed";
      manager: ServiceManagerKind;
      serviceId: string;
      serviceTarget: string;
      serviceFilePath: string;
      loaded: boolean;
      enabled: boolean;
      active: boolean;
      state: string;
      subState?: string;
      pid: number | null;
      bootMarker?: BootOwnershipRecord | null;
    }
  | {
      kind: "unmanaged";
      reason:
        | "preview_mode"
        | "unsupported_platform"
        | "service_not_installed"
        | "endpoint_mismatch"
        | "on_demand";
      serviceFilePath?: string;
      bootMarker?: BootOwnershipRecord | null;
    }
  | {
      kind: "manager_query_failed";
      manager: ServiceManagerKind;
      serviceId: string;
      serviceFilePath: string;
      error: string;
      errorCode?: string;
      bootMarker?: BootOwnershipRecord | null;
      unitEnabledOnDisk?: boolean;
      systemdBooted?: boolean;
    };

export interface InspectEndpointSupervisorOptions {
  hq2Home: string;
  socketPath: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  uid?: number | null;
  env?: NodeJS.ProcessEnv;
  execFile?: SupervisorExecFile;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
  /** Optional host systemd boot detector (defaults on real Linux hosts to `existsSync("/run/systemd/system")`). */
  isSystemdBooted?: () => boolean;
  timeoutMs?: number;
}

export interface NudgeEndpointSupervisorOptions {
  inspection: Extract<EndpointSupervisorInspection, { kind: "managed" }>;
  uid?: number | null;
  execFile?: SupervisorExecFile;
  timeoutMs?: number;
}

/**
 * Canonicalizes a filesystem path by resolving the deepest existing ancestor via `realpathSync`
 * and re-attaching any not-yet-created trailing segments (e.g. `hq2d.sock` before daemon startup).
 */
export function canonicalizeFilesystemPath(targetPath: string): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return trailing.length > 0 ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) {
        return abs;
      }
      trailing.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Compares two filesystem paths by inode identity (`dev` + `ino`) when both exist, falling back
 * to canonicalized realpath comparison (handling `/var` -> `/private/var`, symlinks, and
 * not-yet-created socket files).
 */
export function sameFilesystemEndpointPath(a: string, b: string): boolean {
  const absA = resolve(a);
  const absB = resolve(b);
  try {
    const stA = statSync(absA);
    const stB = statSync(absB);
    if (stA.dev === stB.dev && stA.ino === stB.ino) {
      return true;
    }
    return false;
  } catch {
    // One or both paths do not exist yet (e.g. hq2d.sock while daemon is down): compare canonical paths
    // and, when both parent directories exist, require matching parent dev+ino + basename.
  }
  const canonA = canonicalizeFilesystemPath(absA);
  const canonB = canonicalizeFilesystemPath(absB);
  if (canonA !== canonB) {
    return false;
  }
  try {
    const parentStA = statSync(dirname(absA));
    const parentStB = statSync(dirname(absB));
    if (parentStA.dev !== parentStB.dev || parentStA.ino !== parentStB.ino) {
      return false;
    }
  } catch {
    // Parent directory doesn't exist yet; canonical path equality is sufficient
  }
  return true;
}

function expandLeadingTilde(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return join(homeDir, value.slice(2));
  return value;
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseLaunchdPlistEnvVars(plistXml: string): Record<string, string> {
  const envDictMatch = plistXml.match(
    /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/i,
  );
  if (!envDictMatch) return {};
  const body = envDictMatch[1] ?? "";
  const vars: Record<string, string> = {};
  const pairRe = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/gi;
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(body)) !== null) {
    const key = unescapeXml((match[1] ?? "").trim());
    const val = unescapeXml((match[2] ?? "").trim());
    if (key) vars[key] = val;
  }
  return vars;
}

function parseSystemdUnitEnvVars(unitContent: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of unitContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const m = line.match(/^Environment\s*=\s*(.+)$/);
    if (!m) continue;
    const rest = (m[1] ?? "").trim();
    // Parse one or more quoted or bare KEY=VALUE tokens on the Environment= line
    const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(rest)) !== null) {
      const entry = tok[1] ?? tok[2] ?? tok[3] ?? "";
      const eq = entry.indexOf("=");
      if (eq > 0) {
        const key = entry.slice(0, eq).trim();
        const val = entry.slice(eq + 1);
        if (key) vars[key] = val;
      }
    }
  }
  return vars;
}

export function resolveServiceFileEndpoint(options: {
  manager: ServiceManagerKind;
  content: string;
  homeDir: string;
}): { hq2Home: string; socketPath: string } {
  const envVars =
    options.manager === "launchd"
      ? parseLaunchdPlistEnvVars(options.content)
      : parseSystemdUnitEnvVars(options.content);

  const rawHome = envVars.HQ2_HOME?.trim();
  const rawSocket = envVars.HQ2_SOCKET?.trim();

  if (rawHome) {
    const hq2Home = resolve(expandLeadingTilde(rawHome, options.homeDir));
    const socketPath = rawSocket
      ? resolve(expandLeadingTilde(rawSocket, options.homeDir))
      : getHq2Paths(hq2Home).socketPath;
    return { hq2Home, socketPath };
  }

  if (rawSocket) {
    const socketPath = resolve(expandLeadingTilde(rawSocket, options.homeDir));
    return { hq2Home: dirname(socketPath), socketPath };
  }

  const defaultHome = resolve(join(options.homeDir, ".hq2"));
  return {
    hq2Home: defaultHome,
    socketPath: getHq2Paths(defaultHome).socketPath,
  };
}

export function parseLaunchctlPrintOutput(stdout: string): {
  state: string;
  pid: number | null;
  active: boolean;
} {
  const stateMatch = stdout.match(/^\s*state\s*=\s*([^\n\r]+)/im);
  const state = (stateMatch?.[1] ?? "").trim().toLowerCase();
  const pidMatch = stdout.match(/^\s*pid\s*=\s*(\d+)/im);
  const parsedPid = pidMatch ? Number.parseInt(pidMatch[1]!, 10) : null;
  const pid = parsedPid !== null && Number.isFinite(parsedPid) && parsedPid > 0 ? parsedPid : null;
  const inactiveState =
    state === "not running" ||
    state === "waiting" ||
    state === "inactive" ||
    state === "exited" ||
    state === "stopped";
  const active = state === "running" || (pid !== null && !inactiveState);
  return {
    state: state || (pid !== null ? "running" : "loaded"),
    pid: active ? pid : null,
    active,
  };
}

export function parseSystemdShowOutput(stdout: string): {
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  mainPid: number | null;
} {
  const props: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) props[key] = val;
  }
  const rawPid = Number.parseInt(props.MainPID ?? "0", 10);
  const mainPid = Number.isFinite(rawPid) && rawPid > 0 ? rawPid : null;
  return {
    loadState: (props.LoadState ?? "").toLowerCase(),
    activeState: (props.ActiveState ?? "").toLowerCase(),
    subState: (props.SubState ?? "").toLowerCase(),
    unitFileState: (props.UnitFileState ?? "").toLowerCase(),
    mainPid,
  };
}

export function formatSupervisorQueryError(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string; code?: string | number };
  const detail = (e?.stderr?.trim() || e?.stdout?.trim() || e?.message?.trim() || String(err)).trim();
  return detail || "unknown supervisor query error";
}

export function extractSupervisorErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string | number; errno?: string | number; stderr?: string; message?: string };
  if (typeof e?.code === "string" && e.code.trim()) return e.code.trim();
  if (typeof e?.errno === "string" && e.errno.trim()) return e.errno.trim();
  const text = `${e?.stderr ?? ""}\n${e?.message ?? ""}`;
  if (/\bENOENT\b|not found:.*(?:systemctl|launchctl)|command not found/i.test(text)) {
    return "ENOENT";
  }
  if (/\bETIMEDOUT\b|timed out/i.test(text)) {
    return "ETIMEDOUT";
  }
  return undefined;
}

export function isLaunchctlNotFoundError(err: unknown): boolean {
  const e = err as { code?: string | number; status?: number; stderr?: string; stdout?: string; message?: string };
  if (e?.code === "ETIMEDOUT" || e?.code === "ENOENT") return false;
  const text = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
  if (/timed out/i.test(text)) return false;
  if (e?.code === 113 || e?.status === 113) return true;
  return /could not find service|service not found|not loaded/i.test(text);
}

/**
 * Returns true ONLY when a `systemctl --user is-active` error represents a genuine inactive/stopped
 * unit (standard exit code 3 or explicit inactive state string), NEVER on timeouts (`ETIMEDOUT`),
 * bus errors, or missing binaries.
 */
export function isSystemdInactiveError(err: unknown): boolean {
  const e = err as { code?: string | number; status?: number; stderr?: string; stdout?: string; message?: string };
  if (e?.code === "ETIMEDOUT" || e?.code === "ENOENT") return false;
  const text = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
  if (/timed out|failed to connect to bus|system has not been booted|no medium found|transport endpoint/i.test(text)) {
    return false;
  }
  if (e?.code === 3 || e?.status === 3) return true;
  const trimmedOut = (e?.stdout ?? "").trim();
  const trimmedMsg = (e?.message ?? "").trim();
  const trimmedErr = (e?.stderr ?? "").trim();
  const inactiveTokenRe = /^(inactive|failed|deactivating|dead|unknown|not-found)$/i;
  return (
    inactiveTokenRe.test(trimmedOut) ||
    inactiveTokenRe.test(trimmedMsg) ||
    inactiveTokenRe.test(trimmedErr)
  );
}

/**
 * Returns true when `systemctl --user` is genuinely unavailable on this host (no systemd user
 * manager: missing `systemctl` binary, D-Bus unavailable, not booted with systemd, or missing
 * `XDG_RUNTIME_DIR` causing bus failure). Never returns true on transient `ETIMEDOUT`.
 */
/**
 * Detects whether the systemd user unit has an on-disk enablement symlink in
 * `default.target.wants/hq2d.service` (as created by `systemctl --user enable hq2d.service`).
 * Uses `lstatSync` by default so symlinks (including relative or dangling links) are detected.
 */
export function hasSystemdUserEnablementLink(
  serviceFilePath: string,
  checkExists?: (p: string) => boolean,
): boolean {
  const wantsLink = join(dirname(serviceFilePath), "default.target.wants", LINUX_SYSTEMD_UNIT_NAME);
  if (checkExists) {
    return checkExists(wantsLink);
  }
  try {
    lstatSync(wantsLink);
    return true;
  } catch {
    return false;
  }
}

export function isSystemdUserManagerUnavailableError(err: unknown): boolean {
  const e = err as { code?: string | number; stderr?: string; stdout?: string; message?: string };
  if (e?.code === "ETIMEDOUT") return false;
  if (e?.code === "ENOENT") return true;
  const text = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
  if (/timed out/i.test(text)) return false;
  return /ENOENT|command not found|failed to connect to bus|system has not been booted with systemd|no medium found|transport endpoint is not connected|cannot connect to user bus|XDG_RUNTIME_DIR/i.test(
    text,
  );
}

/**
 * Inspects whether the EXACT requested `(hq2Home, socketPath)` endpoint is managed by an
 * installed user-space boot service (`launchd` on macOS or `systemd --user` on Linux).
 *
 * Guarantees:
 * - Never matches preview (`HQ2_PREVIEW=1`) or custom `HQ2_HOME`/`HQ2_SOCKET` endpoints to the
 *   default production service (checked via realpath / stat dev+ino filesystem identity).
 * - Distinguishes `managed`, `unmanaged`, and `manager_query_failed` (known managed service file
 *   matches this endpoint, but `launchctl`/`systemctl` errored or timed out).
 */
export async function inspectEndpointSupervisor(
  options: InspectEndpointSupervisorOptions,
): Promise<EndpointSupervisorInspection> {
  const env = options.env ?? process.env;
  if (env.HQ2_PREVIEW === "1") {
    return { kind: "unmanaged", reason: "preview_mode" };
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return { kind: "unmanaged", reason: "unsupported_platform" };
  }

  const homeDir = options.homeDir ?? getEffectiveHomeDir();
  const checkExists = options.exists ?? existsSync;
  const readContent = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const exec = options.execFile ?? defaultSupervisorExecFile;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUPERVISOR_QUERY_TIMEOUT_MS;

  const manager: ServiceManagerKind = platform === "darwin" ? "launchd" : "systemd";
  const serviceId =
    manager === "launchd" ? MACOS_LAUNCH_AGENT_LABEL : LINUX_SYSTEMD_UNIT_NAME;
  const serviceFilePath =
    manager === "launchd"
      ? join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`)
      : join(homeDir, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);

  const bootMarker = readBootOwnershipMarker(options.hq2Home);

  if (!checkExists(serviceFilePath)) {
    return {
      kind: "unmanaged",
      reason: bootMarker?.mode === "on_demand" ? "on_demand" : "service_not_installed",
      bootMarker,
    };
  }

  let fileContent = "";
  try {
    fileContent = readContent(serviceFilePath);
  } catch {
    // If service file exists on disk (or mocked via `exists`) but could not be read,
    // default endpoint resolution falls back to `$homeDir/.hq2`.
    fileContent = "";
  }

  const serviceEndpoint = resolveServiceFileEndpoint({
    manager,
    content: fileContent,
    homeDir,
  });

  const homeMatches = sameFilesystemEndpointPath(options.hq2Home, serviceEndpoint.hq2Home);
  const socketMatches = sameFilesystemEndpointPath(options.socketPath, serviceEndpoint.socketPath);
  if (!homeMatches || !socketMatches) {
    return {
      kind: "unmanaged",
      reason: "endpoint_mismatch",
      serviceFilePath,
      bootMarker,
    };
  }

  if (manager === "launchd") {
    const uid =
      options.uid !== undefined
        ? options.uid
        : typeof process.getuid === "function"
          ? process.getuid()
          : null;
    if (uid === null) {
      return {
        kind: "manager_query_failed",
        manager,
        serviceId,
        serviceFilePath,
        error: "Unable to determine user UID for launchctl query",
        bootMarker,
      };
    }
    const serviceTarget = `gui/${uid}/${MACOS_LAUNCH_AGENT_LABEL}`;
    try {
      const res = await exec("launchctl", ["print", serviceTarget], { timeoutMs });
      const parsed = parseLaunchctlPrintOutput(res.stdout);
      return {
        kind: "managed",
        manager,
        serviceId,
        serviceTarget,
        serviceFilePath,
        loaded: true,
        enabled: true,
        active: parsed.active,
        state: parsed.state,
        pid: parsed.pid,
        bootMarker,
      };
    } catch (err) {
      if (isLaunchctlNotFoundError(err)) {
        return {
          kind: "managed",
          manager,
          serviceId,
          serviceTarget,
          serviceFilePath,
          loaded: false,
          enabled: true,
          active: false,
          state: "unloaded",
          pid: null,
          bootMarker,
        };
      }
      return {
        kind: "manager_query_failed",
        manager,
        serviceId,
        serviceFilePath,
        error: formatSupervisorQueryError(err),
        errorCode: extractSupervisorErrorCode(err),
        bootMarker,
      };
    }
  }

  // Linux systemd --user
  try {
    const res = await exec(
      "systemctl",
      [
        "--user",
        "show",
        LINUX_SYSTEMD_UNIT_NAME,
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
      { timeoutMs },
    );
    const parsed = parseSystemdShowOutput(res.stdout);
    const active = parsed.activeState === "active";
    const enabled =
      parsed.unitFileState === "enabled" ||
      parsed.unitFileState === "enabled-runtime" ||
      parsed.unitFileState === "static" ||
      parsed.unitFileState === "linked";
    const runningPid =
      parsed.mainPid !== null &&
      (parsed.activeState === "active" ||
        parsed.activeState === "activating" ||
        parsed.activeState === "reloading")
        ? parsed.mainPid
        : null;
    return {
      kind: "managed",
      manager,
      serviceId,
      serviceTarget: LINUX_SYSTEMD_UNIT_NAME,
      serviceFilePath,
      loaded: parsed.loadState === "loaded",
      enabled,
      active,
      state: parsed.activeState || "unknown",
      ...(parsed.subState ? { subState: parsed.subState } : {}),
      pid: runningPid,
      bootMarker,
    };
  } catch (err) {
    const unitEnabledOnDisk = hasSystemdUserEnablementLink(serviceFilePath, options.exists);
    const systemdBooted = options.isSystemdBooted
      ? options.isSystemdBooted()
      : checkExists("/run/systemd/system");
    return {
      kind: "manager_query_failed",
      manager,
      serviceId,
      serviceFilePath,
      error: formatSupervisorQueryError(err),
      errorCode: extractSupervisorErrorCode(err),
      bootMarker,
      unitEnabledOnDisk,
      ...(systemdBooted !== undefined ? { systemdBooted } : {}),
    };
  }
}

export function shouldAllowOnDemandOnQueryFailure(
  hq2Home: string,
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
      : readBootOwnershipMarker(hq2Home);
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

/**
 * Non-destructively nudges the installed supervisor to start the managed `hq2d` service:
 * - macOS (`launchd`): `launchctl kickstart gui/<uid>/dev.expect2.hq2d` (strictly WITHOUT `-k`),
 *   or `launchctl bootstrap gui/<uid> <plistPath>` (fallback `load -w`) when unloaded.
 * - Linux (`systemd`): `systemctl --user start hq2d.service`.
 *
 * Never spawns an unmanaged detached daemon and never kills an already-starting service.
 */
export async function nudgeEndpointSupervisor(
  options: NudgeEndpointSupervisorOptions,
): Promise<{ ok: boolean; error?: string }> {
  const { inspection } = options;
  const exec = options.execFile ?? defaultSupervisorExecFile;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUPERVISOR_QUERY_TIMEOUT_MS;

  if (inspection.manager === "launchd") {
    const uid =
      options.uid !== undefined
        ? options.uid
        : typeof process.getuid === "function"
          ? process.getuid()
          : null;
    if (inspection.loaded) {
      try {
        await exec("launchctl", ["kickstart", inspection.serviceTarget], { timeoutMs });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: formatSupervisorQueryError(err) };
      }
    }
    if (uid !== null) {
      try {
        await exec("launchctl", ["bootstrap", `gui/${uid}`, inspection.serviceFilePath], {
          timeoutMs,
        });
        return { ok: true };
      } catch (bootstrapErr) {
        try {
          await exec("launchctl", ["load", "-w", inspection.serviceFilePath], { timeoutMs });
          return { ok: true };
        } catch (loadErr) {
          return {
            ok: false,
            error: `${formatSupervisorQueryError(bootstrapErr)}; fallback load: ${formatSupervisorQueryError(loadErr)}`,
          };
        }
      }
    }
    try {
      await exec("launchctl", ["load", "-w", inspection.serviceFilePath], { timeoutMs });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatSupervisorQueryError(err) };
    }
  }

  // Linux systemd --user
  try {
    await exec("systemctl", ["--user", "start", LINUX_SYSTEMD_UNIT_NAME], { timeoutMs });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: formatSupervisorQueryError(err) };
  }
}
