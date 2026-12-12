import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { HQ2_BUILD_ID } from "../shared/build-info.js";
import {
  buildBootServicePathEnv,
  getEffectiveHomeDir,
  getHq2Paths,
} from "../shared/paths.js";
import type { PendingUpgradeNotice } from "../shared/protocol.js";
import { Hq2Client, inspectExistingDaemonPid } from "./client.js";

const execFileAsync = promisify(execFile);

export const MACOS_LAUNCH_AGENT_LABEL = "dev.expect2.hq2d";
export const LINUX_SYSTEMD_UNIT_NAME = "hq2d.service";
export const HQ2_DAEMON_COMMAND_RE =
  /^(?:[^\s]*\/)?hq2d(?:\s|$)|^(?:[^\s]*\/)?(?:bun|node)\s+(?:run\s+)?(?:[^\s]*\/)?hq2d\.mjs(?:\s|$)|^(?:[^\s]*\/)?hq2d\.mjs(?:\s|$)|^(?:(?:[^\s]*\/)?(?:bun|node)\s+(?:run\s+)?)?(?:[^\s]*\/)?hq2(?:\.mjs)?\s+daemon(?:\s|$)|^(?:[^\s]*\/)?(?:bun|node)\s+(?:run\s+)?(?:[^\s]*\/)?src\/daemon\/entry\.ts(?:\s|$)/;

/**
 * Single authoritative classifier confirming whether a `ps -o command=` line
 * belongs to an `hq2d` supervisor process (rejects log tailers, editors, unrelated
 * `entry.ts`, and `dist/cli.mjs daemon`).
 */
export function isHq2DaemonCommand(cmdLine: string): boolean {
  const trimmed = cmdLine.trim();
  if (!trimmed) return false;
  return HQ2_DAEMON_COMMAND_RE.test(trimmed);
}

export type BootExecFile = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: BootExecFile = async (file, args) => {
  const res = await execFileAsync(file, args, { encoding: "utf8" });
  return {
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
};

export interface LinuxLingerStatus {
  username: string;
  enabled: boolean;
  source: "loginctl" | "file" | "unknown";
}

export interface RunningDaemonUpgradeInfo {
  alive: boolean;
  pid: number | null;
  buildId?: string | null;
  workingSessionsCount: number;
  inspectionFailed?: boolean;
}

export interface BootInstallResult {
  method: "launchd" | "systemd" | "crontab" | "none";
  filePath?: string;
  activated: boolean;
  restarted?: boolean;
  skippedRestartReason?: "same_build" | "working_agents" | "unverified_daemon";
  workingAgentsCount?: number;
  unmanagedDaemonWarning?: string;
  lingerEnabled?: boolean;
  lingerWarning?: string;
  message: string;
}

export interface InstallBootPersistenceParams {
  hq2Bin: string;
  hq2Home?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  uid?: number;
  username?: string;
  lingerDir?: string;
  execFile?: BootExecFile;
  runtimeBinDir?: string;
  /** Optional injectable Linux `/proc/<pid>/cmdline` reader (for tests). */
  readProcCmdline?: (pid: number) => string | null;
  /** Target build ID being installed (defaults to `HQ2_BUILD_ID` when built, undefined in dev). */
  buildId?: string;
  /** Explicitly signals that the installed build/revision changed even if buildId matches. */
  changed?: boolean;
  /** Force restart even when running the same build or when agents are working. */
  forceRestart?: boolean;
  detectRunningDaemon?: () =>
    | { pid: number | null; alive: boolean }
    | Promise<{ pid: number | null; alive: boolean }>;
  /** Optional hook to inspect running daemon buildId and active working sessions (defaults to `daemon.diag`). */
  inspectRunningDaemon?: () =>
    | RunningDaemonUpgradeInfo
    | null
    | Promise<RunningDaemonUpgradeInfo | null>;
}

export function formatLinuxLingerWarning(username: string): string {
  return `User lingering is not enabled for ${username}; agents will stop ~10s after logout — run: sudo loginctl enable-linger ${username}`;
}

export async function checkLinuxLingerStatus(options?: {
  username?: string;
  lingerDir?: string;
  execFile?: BootExecFile;
}): Promise<LinuxLingerStatus> {
  const exec = options?.execFile ?? defaultExecFile;
  const lingerDir = options?.lingerDir ?? "/var/lib/systemd/linger";
  let username = options?.username?.trim() || process.env.USER?.trim() || "";
  if (!username) {
    try {
      username = userInfo().username;
    } catch {
      username = "unknown";
    }
  }

  try {
    const res = await exec("loginctl", ["show-user", username, "-p", "Linger", "--value"]);
    const val = res.stdout.trim().toLowerCase();
    if (val === "yes") {
      return { username, enabled: true, source: "loginctl" };
    }
    if (val === "no") {
      return { username, enabled: false, source: "loginctl" };
    }
  } catch {
    // Fall back to /var/lib/systemd/linger/<user>
  }

  if (existsSync(join(lingerDir, username))) {
    return { username, enabled: true, source: "file" };
  }
  if (existsSync(lingerDir)) {
    return { username, enabled: false, source: "file" };
  }
  return { username, enabled: false, source: "unknown" };
}

export function renderLaunchdPlist(params: {
  hq2Bin: string;
  hq2Home?: string;
  homeDir?: string;
  runtimeBinDir?: string;
}): string {
  const home = params.homeDir ?? getEffectiveHomeDir();
  const paths = getHq2Paths(params.hq2Home ?? join(home, ".hq2"));
  const runtimeBinDir =
    params.runtimeBinDir ?? (process.platform === "darwin" ? dirname(process.execPath) : undefined);
  const daemonPath = buildBootServicePathEnv({
    platform: "darwin",
    homeDir: home,
    hq2Bin: params.hq2Bin,
    runtimeBinDir,
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(params.hq2Bin)}</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
    <key>PATH</key>
    <string>${escapeXml(daemonPath)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.logPath)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit(params: {
  hq2Bin: string;
  homeDir?: string;
  runtimeBinDir?: string;
}): string {
  const home = params.homeDir ?? getEffectiveHomeDir();
  const runtimeBinDir =
    params.runtimeBinDir ?? (process.platform === "linux" ? dirname(process.execPath) : undefined);
  const daemonPath = buildBootServicePathEnv({
    platform: "linux",
    homeDir: home,
    hq2Bin: params.hq2Bin,
    runtimeBinDir,
  });
  return `[Unit]
Description=hq2 persistent agent headquarters daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${params.hq2Bin} daemon
Restart=on-failure
RestartSec=3
Environment="PATH=${daemonPath}"

[Install]
WantedBy=default.target
`;
}

function formatUnmanagedDaemonWarning(pid: number | null): string {
  const pidLabel = pid ? ` (pid ${pid})` : "";
  return `An unmanaged hq2d process${pidLabel} is already running; restart it (e.g. 'hq2 down && hq2') so it picks up the new build.`;
}

function tryUnlinkStalePid(pidPath: string): void {
  try {
    if (existsSync(pidPath)) {
      unlinkSync(pidPath);
    }
  } catch {
    // ignore unlink failure
  }
}

export type ProcCmdlineReadResult =
  | { ok: true; cmd: string }
  | { ok: false; code?: string };

/**
 * Reads `/proc/<pid>/cmdline` (or an injected test reader) and normalizes NUL-separated argv
 * into a single trimmed command line string.
 */
export function readLinuxProcCmdline(
  pid: number,
  readProcCmdline?: (pid: number) => string | null,
): ProcCmdlineReadResult {
  try {
    const raw = readProcCmdline
      ? readProcCmdline(pid)
      : readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (raw === null || raw === undefined) {
      return { ok: false };
    }
    const cmd = raw.replace(/\0+/g, " ").trim();
    return { ok: true, cmd };
  } catch (err) {
    return {
      ok: false,
      code: (err as NodeJS.ErrnoException | undefined)?.code,
    };
  }
}

function defaultProbePidAlive(pid: number): "alive" | "dead" | "eperm" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM" ? "eperm" : "dead";
  }
}

/**
 * Confirms whether an unmanaged `hq2d` is genuinely running for `hq2Home` via:
 *  1) A live `hq2d` Unix socket handshake, OR
 *  2) On Linux, `/proc/<pid>/cmdline` FIRST (requires no `procps`/`ps`), OR
 *  3) `ps -p <pid> -o command=` matching `HQ2_DAEMON_COMMAND_RE`.
 * Fails safe (preserves `hq2d.pid` and returns `{ alive: true }`) when sandboxed
 * or when both `/proc` and `ps` fail; only unlinks `hq2d.pid` when the PID is dead
 * or command inspection cleanly confirms an unrelated recycled process.
 */
export async function detectVerifiedRunningDaemon(options: {
  hq2Home: string;
  execFile?: BootExecFile;
  inspectPid?: typeof inspectExistingDaemonPid;
  platform?: NodeJS.Platform;
  readProcCmdline?: (pid: number) => string | null;
  probePidAlive?: (pid: number) => "alive" | "dead" | "eperm";
}): Promise<{ pid: number | null; alive: boolean }> {
  const paths = getHq2Paths(options.hq2Home);
  const exec = options.execFile ?? defaultExecFile;
  const pidInfo = (options.inspectPid ?? inspectExistingDaemonPid)(paths.pidPath);
  const probeAlive = options.probePidAlive ?? defaultProbePidAlive;

  if (existsSync(paths.socketPath)) {
    const client = new Hq2Client({
      hq2Home: paths.home,
      autoStart: false,
      connectTimeoutMs: 500,
    });
    try {
      await client.connect();
      return { pid: pidInfo.pid, alive: true };
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
      if (errCode === "EPERM" || errCode === "EACCES") {
        return { pid: pidInfo.pid, alive: true };
      }
      // Socket did not complete an hq2d handshake; fall through to PID verification
    } finally {
      client.close();
    }
  }

  if (pidInfo.sandboxBlocked) {
    return { pid: pidInfo.pid, alive: true };
  }

  if (!pidInfo.alive || pidInfo.pid === null) {
    if (existsSync(paths.pidPath)) {
      tryUnlinkStalePid(paths.pidPath);
    }
    return { pid: null, alive: false };
  }

  const effectivePlatform = options.platform ?? (options.readProcCmdline ? "linux" : process.platform);
  const tryProcFirst = Boolean(options.readProcCmdline) || effectivePlatform === "linux";

  if (tryProcFirst) {
    const procRes = readLinuxProcCmdline(pidInfo.pid, options.readProcCmdline);
    if (procRes.ok) {
      if (procRes.cmd) {
        if (isHq2DaemonCommand(procRes.cmd)) {
          return { pid: pidInfo.pid, alive: true };
        }
        // Live PID belongs to an unrelated recycled process -> treat hq2d.pid as stale
        tryUnlinkStalePid(paths.pidPath);
        return { pid: null, alive: false };
      }
      if (probeAlive(pidInfo.pid) === "dead") {
        tryUnlinkStalePid(paths.pidPath);
        return { pid: null, alive: false };
      }
      // Empty cmdline for a live PID (e.g. kernel/zombie): fall through to ps
    } else if (procRes.code === "ENOENT" && probeAlive(pidInfo.pid) === "dead") {
      tryUnlinkStalePid(paths.pidPath);
      return { pid: null, alive: false };
    }
    // EACCES/EPERM or unreadable /proc: fall back to ps below
  }

  try {
    const psRes = await exec("ps", ["-p", String(pidInfo.pid), "-o", "command="]);
    const cmd = psRes.stdout.trim();
    if (!cmd) {
      // ps exited cleanly with empty output -> process is already gone
      tryUnlinkStalePid(paths.pidPath);
      return { pid: null, alive: false };
    }
    if (isHq2DaemonCommand(cmd)) {
      return { pid: pidInfo.pid, alive: true };
    }
    // Live PID belongs to an unrelated recycled process -> treat hq2d.pid as stale
    tryUnlinkStalePid(paths.pidPath);
    return { pid: null, alive: false };
  } catch {
    // Any ps error (permission denied, timeout, missing binary): fail safe without unlinking
    return { pid: pidInfo.pid, alive: true };
  }
}

function isDiagSessionBusy(session: unknown): boolean {
  if (!session || typeof session !== "object") return false;
  const rec = session as Record<string, unknown>;
  return (
    rec.status === "working" ||
    rec.status === "needs_permission" ||
    rec.status === "waiting_for_input" ||
    Boolean(rec.pendingInteraction) ||
    (Array.isArray(rec.pendingInteractions) && rec.pendingInteractions.length > 0) ||
    rec.hasPendingInteraction === true
  );
}

/**
 * Counts busy/working sessions across both `diag.sessionsSummary` and `diag.assistant?.session`
 * (deduplicated by session id when present), including native `waiting_for_input` permission prompts
 * and pending interactions.
 */
export function countBusySessionsFromDiagnostics(diag: Record<string, unknown>): number {
  const seenIds = new Set<string>();
  const candidates: unknown[] = [];
  const addCandidate = (entry: unknown) => {
    if (!entry || typeof entry !== "object") return;
    const id = (entry as Record<string, unknown>).id;
    if (typeof id === "string" && id.trim().length > 0) {
      if (seenIds.has(id)) return;
      seenIds.add(id);
    }
    candidates.push(entry);
  };

  if (Array.isArray(diag.sessionsSummary)) {
    for (const s of diag.sessionsSummary) addCandidate(s);
  }
  const assistant = diag.assistant;
  if (assistant && typeof assistant === "object" && "session" in assistant) {
    addCandidate((assistant as { session?: unknown }).session);
  }

  return candidates.filter(isDiagSessionBusy).length;
}

export async function inspectRunningDaemonForUpgrade(options: {
  hq2Home: string;
  timeoutMs?: number;
  callDiag?: () => Promise<Record<string, unknown>>;
}): Promise<RunningDaemonUpgradeInfo> {
  const paths = getHq2Paths(options.hq2Home);
  if (!options.callDiag && !existsSync(paths.socketPath)) {
    return {
      alive: false,
      pid: null,
      buildId: null,
      workingSessionsCount: 0,
    };
  }
  const client = options.callDiag
    ? null
    : new Hq2Client({
        hq2Home: paths.home,
        autoStart: false,
        connectTimeoutMs: options.timeoutMs ?? 1_000,
      });
  try {
    const diag = options.callDiag
      ? await options.callDiag()
      : await client!.call<Record<string, unknown>>("daemon.diag", undefined, options.timeoutMs ?? 1_500);
    const pid = typeof diag.daemonPid === "number" ? diag.daemonPid : null;
    const buildId =
      typeof diag.daemonBuildId === "string" && diag.daemonBuildId.trim().length > 0
        ? diag.daemonBuildId.trim()
        : null;
    const workingSessionsCount = countBusySessionsFromDiagnostics(diag);
    return {
      alive: true,
      pid,
      buildId,
      workingSessionsCount,
    };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (
      errCode === "ECONNREFUSED" ||
      errCode === "ENOENT" ||
      /socket not found|ECONNREFUSED|ENOENT/i.test(errMsg)
    ) {
      return {
        alive: false,
        pid: null,
        buildId: null,
        workingSessionsCount: 0,
      };
    }
    return {
      alive: true,
      pid: null,
      buildId: null,
      workingSessionsCount: 0,
      inspectionFailed: true,
    };
  } finally {
    client?.close();
  }
}

export function formatWorkingAgentsSkipRestartMessage(workingCount: number): string {
  const subject = workingCount === 1 ? "1 agent is" : `${workingCount} agents are`;
  return `${subject} working; run \`hq2 restart\` when idle (or rerun with --force-restart).`;
}

export function readPendingUpgradeNotice(hq2Home: string): PendingUpgradeNotice | null {
  const filePath = getHq2Paths(hq2Home).pendingUpgradePath;
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    const buildId = typeof raw.buildId === "string" ? raw.buildId.trim() : "";
    const installedAt = typeof raw.installedAt === "string" ? raw.installedAt.trim() : "";
    const reason = raw.reason;
    if (!buildId || !installedAt) return null;
    if (reason !== "working_agents" && reason !== "unverified_daemon") return null;
    const workingAgentsCount =
      typeof raw.workingAgentsCount === "number" && Number.isFinite(raw.workingAgentsCount)
        ? raw.workingAgentsCount
        : undefined;
    const serviceConfigChanged = raw.serviceConfigChanged === true ? true : undefined;
    const deferredForPid =
      typeof raw.deferredForPid === "number" && Number.isFinite(raw.deferredForPid)
        ? raw.deferredForPid
        : undefined;
    return {
      buildId,
      installedAt,
      reason,
      ...(workingAgentsCount !== undefined ? { workingAgentsCount } : {}),
      ...(serviceConfigChanged ? { serviceConfigChanged } : {}),
      ...(deferredForPid !== undefined ? { deferredForPid } : {}),
    };
  } catch {
    return null;
  }
}

export function writePendingUpgradeNotice(hq2Home: string, notice: PendingUpgradeNotice): void {
  const filePath = getHq2Paths(hq2Home).pendingUpgradePath;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(notice, null, 2)}\n`, "utf8");
    renameSync(tmpPath, filePath);
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

export function clearPendingUpgradeNotice(hq2Home: string): void {
  const filePath = getHq2Paths(hq2Home).pendingUpgradePath;
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore unlink failure
  }
}

export const UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE =
  "Could not verify whether hq2d has working agents (diagnostic check failed or timed out); skipping restart — run `hq2 restart` when idle (or rerun with --force-restart).";

type ManagedRestartDecision =
  | { action: "restart"; serviceConfigChanged: boolean; deferredForPid: number | null }
  | { action: "skip_same_build"; message: string }
  | {
      action: "skip_working_agents";
      workingAgentsCount: number;
      message: string;
      serviceConfigChanged: boolean;
      deferredForPid: number | null;
    }
  | {
      action: "skip_unverified";
      message: string;
      serviceConfigChanged: boolean;
      deferredForPid: number | null;
    };

async function decideManagedUpgradeRestart(options: {
  unitChanged: boolean;
  params: InstallBootPersistenceParams;
  hq2Home: string;
}): Promise<ManagedRestartDecision> {
  const existingPending = readPendingUpgradeNotice(options.hq2Home);
  if (options.params.forceRestart) {
    return {
      action: "restart",
      serviceConfigChanged: options.unitChanged || Boolean(existingPending?.serviceConfigChanged),
      deferredForPid: existingPending?.deferredForPid ?? null,
    };
  }
  const runningInfo = options.params.inspectRunningDaemon
    ? await options.params.inspectRunningDaemon()
    : await inspectRunningDaemonForUpgrade({ hq2Home: options.hq2Home });
  if (runningInfo && !runningInfo.alive) {
    return {
      action: "restart",
      serviceConfigChanged: options.unitChanged || Boolean(existingPending?.serviceConfigChanged),
      deferredForPid: null,
    };
  }
  if (!runningInfo || runningInfo.inspectionFailed) {
    return {
      action: "skip_unverified",
      message: UNVERIFIED_DAEMON_SKIP_RESTART_MESSAGE,
      serviceConfigChanged: options.unitChanged || Boolean(existingPending?.serviceConfigChanged),
      deferredForPid: runningInfo?.pid ?? existingPending?.deferredForPid ?? null,
    };
  }
  const serviceConfigChanged = options.unitChanged || Boolean(existingPending?.serviceConfigChanged);
  const expectedBuildId =
    options.params.buildId ?? (HQ2_BUILD_ID !== "dev" ? HQ2_BUILD_ID : undefined);
  const sameBuild =
    Boolean(expectedBuildId && runningInfo.buildId && runningInfo.buildId === expectedBuildId) &&
    options.params.changed !== true;
  if (!serviceConfigChanged && sameBuild) {
    return {
      action: "skip_same_build",
      message: "hq2d is already running this build; no restart needed",
    };
  }
  if (runningInfo.workingSessionsCount > 0) {
    return {
      action: "skip_working_agents",
      workingAgentsCount: runningInfo.workingSessionsCount,
      message: formatWorkingAgentsSkipRestartMessage(runningInfo.workingSessionsCount),
      serviceConfigChanged,
      deferredForPid: runningInfo.pid ?? null,
    };
  }
  return {
    action: "restart",
    serviceConfigChanged,
    deferredForPid: runningInfo.pid ?? null,
  };
}

export async function installBootPersistence(
  params: InstallBootPersistenceParams,
): Promise<BootInstallResult> {
  const platform = params.platform ?? process.platform;
  const home = params.homeDir ?? getEffectiveHomeDir();
  const paths = getHq2Paths(params.hq2Home ?? join(home, ".hq2"));
  const exec = params.execFile ?? defaultExecFile;
  const detectDaemon = async () =>
    params.detectRunningDaemon
      ? await params.detectRunningDaemon()
      : await detectVerifiedRunningDaemon({
          hq2Home: paths.home,
          execFile: exec,
          platform,
          ...(params.readProcCmdline ? { readProcCmdline: params.readProcCmdline } : {}),
        });

  if (platform === "darwin") {
    const plistPath = join(
      home,
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    const xml = renderLaunchdPlist({
      hq2Bin: params.hq2Bin,
      hq2Home: params.hq2Home ?? paths.home,
      homeDir: home,
      runtimeBinDir: params.runtimeBinDir,
    });
    if (params.dryRun) {
      return {
        method: "launchd",
        filePath: plistPath,
        activated: false,
        message: `Would write LaunchAgent to ${plistPath}`,
      };
    }
    const existingPlist = existsSync(plistPath) ? readFileSync(plistPath, "utf8") : null;
    const unitChanged = existingPlist !== xml;
    if (unitChanged) {
      mkdirSync(dirname(plistPath), { recursive: true });
      writeFileSync(plistPath, xml, "utf8");
    }

    const uid = params.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    const serviceTarget = uid !== undefined ? `gui/${uid}/${MACOS_LAUNCH_AGENT_LABEL}` : undefined;

    let managedByLaunchd = false;
    if (serviceTarget) {
      try {
        await exec("launchctl", ["print", serviceTarget]);
        managedByLaunchd = true;
      } catch {
        managedByLaunchd = false;
      }
    }

    if (managedByLaunchd && serviceTarget && uid !== undefined) {
      const expectedBuildId = params.buildId ?? (HQ2_BUILD_ID !== "dev" ? HQ2_BUILD_ID : undefined);
      const decision = await decideManagedUpgradeRestart({
        unitChanged,
        params,
        hq2Home: paths.home,
      });
      if (decision.action === "skip_same_build") {
        clearPendingUpgradeNotice(paths.home);
        return {
          method: "launchd",
          filePath: plistPath,
          activated: true,
          restarted: false,
          skippedRestartReason: "same_build",
          message: decision.message,
        };
      }
      if (decision.action === "skip_working_agents") {
        writePendingUpgradeNotice(paths.home, {
          buildId: expectedBuildId || "newer build",
          installedAt: new Date().toISOString(),
          reason: "working_agents",
          ...(decision.workingAgentsCount ? { workingAgentsCount: decision.workingAgentsCount } : {}),
          ...(decision.serviceConfigChanged ? { serviceConfigChanged: true } : {}),
          ...(decision.deferredForPid ? { deferredForPid: decision.deferredForPid } : {}),
        });
        return {
          method: "launchd",
          filePath: plistPath,
          activated: true,
          restarted: false,
          skippedRestartReason: "working_agents",
          workingAgentsCount: decision.workingAgentsCount,
          message: decision.message,
        };
      }
      if (decision.action === "skip_unverified") {
        writePendingUpgradeNotice(paths.home, {
          buildId: expectedBuildId || "newer build",
          installedAt: new Date().toISOString(),
          reason: "unverified_daemon",
          ...(decision.serviceConfigChanged ? { serviceConfigChanged: true } : {}),
          ...(decision.deferredForPid ? { deferredForPid: decision.deferredForPid } : {}),
        });
        return {
          method: "launchd",
          filePath: plistPath,
          activated: true,
          restarted: false,
          skippedRestartReason: "unverified_daemon",
          message: decision.message,
        };
      }
      const domainTarget = `gui/${uid}`;
      let activated = false;
      let reloadedPlist = false;
      let bootstrapFailed = false;
      try {
        await exec("launchctl", ["bootout", domainTarget, plistPath]);
        try {
          await exec("launchctl", ["bootstrap", domainTarget, plistPath]);
          activated = true;
          reloadedPlist = true;
        } catch {
          bootstrapFailed = true;
          throw new Error("launchctl bootstrap failed");
        }
      } catch {
        try {
          await exec("launchctl", ["unload", plistPath]).catch(() => {});
          await exec("launchctl", ["load", "-w", plistPath]);
          activated = true;
          reloadedPlist = true;
        } catch {
          if (bootstrapFailed) {
            try {
              await exec("launchctl", ["kickstart", "-k", serviceTarget]);
              activated = true;
            } catch {
              activated = false;
            }
          } else {
            activated = false;
          }
        }
      }
      if (activated && (!decision.serviceConfigChanged || reloadedPlist)) {
        clearPendingUpgradeNotice(paths.home);
      } else if (decision.serviceConfigChanged) {
        writePendingUpgradeNotice(paths.home, {
          buildId: expectedBuildId || "newer build",
          installedAt: new Date().toISOString(),
          reason: "unverified_daemon",
          serviceConfigChanged: true,
          ...(decision.deferredForPid ? { deferredForPid: decision.deferredForPid } : {}),
        });
      }
      return {
        method: "launchd",
        filePath: plistPath,
        activated,
        restarted: activated,
        message: activated
          ? `Updated & restarted macOS LaunchAgent (${plistPath})`
          : `Wrote macOS LaunchAgent (${plistPath}); failed to restart — run launchctl bootout ${domainTarget} ${plistPath} && launchctl bootstrap ${domainTarget} ${plistPath}`,
      };
    }

    const existing = await detectDaemon();
    if (existing.alive) {
      const warning = formatUnmanagedDaemonWarning(existing.pid);
      return {
        method: "launchd",
        filePath: plistPath,
        activated: false,
        restarted: false,
        unmanagedDaemonWarning: warning,
        message: `Wrote macOS LaunchAgent (${plistPath}); existing unmanaged hq2d${existing.pid ? ` (pid ${existing.pid})` : ""} was not restarted`,
      };
    }

    let activated = false;
    try {
      await exec("launchctl", ["unload", plistPath]).catch(() => {});
      await exec("launchctl", ["load", "-w", plistPath]);
      activated = true;
    } catch {
      activated = false;
    }
    if (activated) {
      clearPendingUpgradeNotice(paths.home);
    }
    return {
      method: "launchd",
      filePath: plistPath,
      activated,
      restarted: false,
      message: activated
        ? `Installed & loaded macOS LaunchAgent (${plistPath})`
        : `Wrote macOS LaunchAgent (${plistPath}); run launchctl load -w to activate`,
    };
  }

  if (platform === "linux") {
    const unitPath = join(home, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    const unit = renderSystemdUnit({
      hq2Bin: params.hq2Bin,
      homeDir: home,
      runtimeBinDir: params.runtimeBinDir,
    });
    if (params.dryRun) {
      return {
        method: "systemd",
        filePath: unitPath,
        activated: false,
        message: `Would write systemd user unit to ${unitPath}`,
      };
    }
    const existingUnit = existsSync(unitPath) ? readFileSync(unitPath, "utf8") : null;
    const unitChanged = existingUnit !== unit;
    if (unitChanged) {
      mkdirSync(dirname(unitPath), { recursive: true });
      writeFileSync(unitPath, unit, "utf8");
    }
    const expectedBuildId = params.buildId ?? (HQ2_BUILD_ID !== "dev" ? HQ2_BUILD_ID : undefined);
    const existingPendingOnEntry = readPendingUpgradeNotice(paths.home);
    let pendingServiceConfigChanged =
      unitChanged || Boolean(existingPendingOnEntry?.serviceConfigChanged);
    let pendingDeferredForPid: number | null = existingPendingOnEntry?.deferredForPid ?? null;
    try {
      await exec("systemctl", ["--user", "daemon-reload"]);

      let isManagedActive = false;
      try {
        const activeRes = await exec("systemctl", [
          "--user",
          "is-active",
          LINUX_SYSTEMD_UNIT_NAME,
        ]);
        const state = activeRes.stdout.trim().toLowerCase();
        isManagedActive = state !== "inactive" && state !== "failed" && state !== "deactivating";
      } catch {
        isManagedActive = false;
      }

      let activated = false;
      let restarted = false;
      let skippedRestartReason: "same_build" | "working_agents" | "unverified_daemon" | undefined;
      let workingAgentsCount: number | undefined;
      let unmanagedDaemonWarning: string | undefined;
      let message: string;

      if (isManagedActive) {
        await exec("systemctl", ["--user", "enable", LINUX_SYSTEMD_UNIT_NAME]);
        const decision = await decideManagedUpgradeRestart({
          unitChanged,
          params,
          hq2Home: paths.home,
        });
        if (decision.action === "skip_same_build") {
          clearPendingUpgradeNotice(paths.home);
          pendingServiceConfigChanged = false;
          activated = true;
          restarted = false;
          skippedRestartReason = "same_build";
          message = decision.message;
        } else if (decision.action === "skip_working_agents") {
          writePendingUpgradeNotice(paths.home, {
            buildId: expectedBuildId || "newer build",
            installedAt: new Date().toISOString(),
            reason: "working_agents",
            ...(decision.workingAgentsCount ? { workingAgentsCount: decision.workingAgentsCount } : {}),
            ...(decision.serviceConfigChanged ? { serviceConfigChanged: true } : {}),
            ...(decision.deferredForPid ? { deferredForPid: decision.deferredForPid } : {}),
          });
          pendingServiceConfigChanged = decision.serviceConfigChanged;
          pendingDeferredForPid = decision.deferredForPid;
          activated = true;
          restarted = false;
          skippedRestartReason = "working_agents";
          workingAgentsCount = decision.workingAgentsCount;
          message = decision.message;
        } else if (decision.action === "skip_unverified") {
          writePendingUpgradeNotice(paths.home, {
            buildId: expectedBuildId || "newer build",
            installedAt: new Date().toISOString(),
            reason: "unverified_daemon",
            ...(decision.serviceConfigChanged ? { serviceConfigChanged: true } : {}),
            ...(decision.deferredForPid ? { deferredForPid: decision.deferredForPid } : {}),
          });
          pendingServiceConfigChanged = decision.serviceConfigChanged;
          pendingDeferredForPid = decision.deferredForPid;
          activated = true;
          restarted = false;
          skippedRestartReason = "unverified_daemon";
          message = decision.message;
        } else {
          pendingServiceConfigChanged = decision.serviceConfigChanged;
          pendingDeferredForPid = decision.deferredForPid;
          await exec("systemctl", ["--user", "restart", LINUX_SYSTEMD_UNIT_NAME]);
          clearPendingUpgradeNotice(paths.home);
          pendingServiceConfigChanged = false;
          activated = true;
          restarted = true;
          message = `Updated & restarted systemd user service (${unitPath})`;
        }
      } else {
        const existing = await detectDaemon();
        if (existing.alive) {
          await exec("systemctl", ["--user", "enable", LINUX_SYSTEMD_UNIT_NAME]);
          activated = false;
          restarted = false;
          unmanagedDaemonWarning = formatUnmanagedDaemonWarning(existing.pid);
          message = `Enabled systemd user service (${unitPath}); existing unmanaged hq2d${existing.pid ? ` (pid ${existing.pid})` : ""} was not restarted`;
        } else {
          await exec("systemctl", ["--user", "enable", "--now", LINUX_SYSTEMD_UNIT_NAME]);
          clearPendingUpgradeNotice(paths.home);
          pendingServiceConfigChanged = false;
          activated = true;
          restarted = false;
          message = `Installed & started systemd user service (${unitPath})`;
        }
      }

      const linger = await checkLinuxLingerStatus({
        username: params.username,
        lingerDir: params.lingerDir,
        execFile: exec,
      });
      let lingerEnabled = linger.enabled;
      let lingerWarning: string | undefined;
      if (!lingerEnabled) {
        try {
          await exec("loginctl", ["enable-linger", linger.username]);
          lingerEnabled = true;
        } catch {
          lingerEnabled = false;
          lingerWarning = formatLinuxLingerWarning(linger.username);
        }
      }

      return {
        method: "systemd",
        filePath: unitPath,
        activated,
        restarted,
        ...(skippedRestartReason ? { skippedRestartReason } : {}),
        ...(workingAgentsCount !== undefined ? { workingAgentsCount } : {}),
        ...(unmanagedDaemonWarning ? { unmanagedDaemonWarning } : {}),
        lingerEnabled,
        ...(lingerWarning ? { lingerWarning } : {}),
        message,
      };
    } catch {
      if (pendingServiceConfigChanged) {
        writePendingUpgradeNotice(paths.home, {
          buildId: expectedBuildId || "newer build",
          installedAt: new Date().toISOString(),
          reason: "unverified_daemon",
          serviceConfigChanged: true,
          ...(pendingDeferredForPid ? { deferredForPid: pendingDeferredForPid } : {}),
        });
      }
      const existing = await detectDaemon();
      const unmanagedDaemonWarning = existing.alive
        ? formatUnmanagedDaemonWarning(existing.pid)
        : undefined;
      // Fallback: @reboot crontab
      return {
        method: "crontab",
        filePath: unitPath,
        activated: false,
        restarted: false,
        ...(unmanagedDaemonWarning ? { unmanagedDaemonWarning } : {}),
        message: `Wrote ${unitPath} (systemd --user unavailable; add "@reboot ${params.hq2Bin} daemon" to crontab for reboot auto-start)`,
      };
    }
  }

  return {
    method: "none",
    activated: false,
    message: `Unsupported platform "${platform}" for automatic boot persistence`,
  };
}

export async function uninstallBootPersistence(
  platformOrOptions?:
    | NodeJS.Platform
    | {
        platform?: NodeJS.Platform;
        homeDir?: string;
        uid?: number;
        execFile?: BootExecFile;
      },
): Promise<{ removedPaths: string[] }> {
  const opts =
    typeof platformOrOptions === "string"
      ? { platform: platformOrOptions }
      : (platformOrOptions ?? {});
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? getEffectiveHomeDir();
  const exec = opts.execFile ?? defaultExecFile;
  const removedPaths: string[] = [];

  if (platform === "darwin") {
    const plistPath = join(
      home,
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    if (existsSync(plistPath)) {
      const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
      if (uid !== undefined) {
        await exec("launchctl", ["bootout", `gui/${uid}`, plistPath]).catch(() =>
          exec("launchctl", ["unload", plistPath]).catch(() => {}),
        );
      } else {
        await exec("launchctl", ["unload", plistPath]).catch(() => {});
      }
      unlinkSync(plistPath);
      removedPaths.push(plistPath);
    }
  } else if (platform === "linux") {
    const unitPath = join(home, ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME);
    if (existsSync(unitPath)) {
      await exec("systemctl", ["--user", "disable", "--now", LINUX_SYSTEMD_UNIT_NAME]).catch(
        () => {},
      );
      unlinkSync(unitPath);
      await exec("systemctl", ["--user", "daemon-reload"]).catch(() => {});
      removedPaths.push(unitPath);
    }
  }

  return { removedPaths };
}

export const HQ2_INSTALLER_PATH_MARKER = "# Added by hq2 installer";
export const HQ2_SHELL_PROFILE_FILES = [".zprofile", ".bash_profile", ".profile"] as const;

/**
 * Strips the exact `# Added by hq2 installer` + `export PATH="$HOME/.local/bin:$PATH"`
 * (or custom `binDir`) block written by `install.sh` from a shell profile string,
 * strictly preserving all other user content and line endings.
 */
export function stripHq2InstallerPathBlock(
  content: string,
  options?: { binDir?: string },
): { content: string; changed: boolean } {
  const allowedExports = new Set<string>(['export PATH="$HOME/.local/bin:$PATH"']);
  const customBinDir = options?.binDir?.trim();
  if (customBinDir) {
    allowedExports.add(`export PATH="${customBinDir}:$PATH"`);
  }

  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = content.endsWith("\n");
  const rawLines = content.split(/\r?\n/);
  if (hadTrailingNewline) {
    rawLines.pop();
  }

  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const next = i + 1 < rawLines.length ? rawLines[i + 1]! : undefined;
    if (
      line.trim() === HQ2_INSTALLER_PATH_MARKER &&
      next !== undefined &&
      allowedExports.has(next.trim())
    ) {
      // Remove the single separator blank line written by `printf '\n# Added by hq2 installer\n'`
      // immediately preceding the marker, if present.
      if (out.length > 0 && out[out.length - 1] === "") {
        out.pop();
      }
      i += 1; // also consume the export line
      changed = true;
      continue;
    }
    out.push(line);
  }

  if (!changed) {
    return { content, changed: false };
  }
  if (out.length === 0) {
    return { content: "", changed: true };
  }
  return {
    content: out.join(lineEnding) + (hadTrailingNewline ? lineEnding : ""),
    changed: true,
  };
}

/**
 * Removes the exact `# Added by hq2 installer` PATH block from `~/.zprofile`,
 * `~/.bash_profile`, and `~/.profile` while strictly preserving all other content.
 */
export function removeHq2InstallerPathBlocks(options?: {
  homeDir?: string;
  binDir?: string;
}): { cleanedPaths: string[] } {
  const home = options?.homeDir ?? getEffectiveHomeDir();
  const cleanedPaths: string[] = [];

  for (const relName of HQ2_SHELL_PROFILE_FILES) {
    const filePath = join(home, relName);
    if (!existsSync(filePath)) continue;
    try {
      const st = lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const before = readFileSync(filePath, "utf8");
      const { content: after, changed } = stripHq2InstallerPathBlock(before, {
        binDir: options?.binDir,
      });
      if (changed) {
        writeFileSync(filePath, after, "utf8");
        cleanedPaths.push(filePath);
      }
    } catch {
      // Never fail uninstall on unwritable or unreadable profile files
    }
  }

  return { cleanedPaths };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
