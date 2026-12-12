import { execFile } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  buildBootServicePathEnv,
  getEffectiveHomeDir,
  getHq2Paths,
} from "../shared/paths.js";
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

export interface BootInstallResult {
  method: "launchd" | "systemd" | "crontab" | "none";
  filePath?: string;
  activated: boolean;
  restarted?: boolean;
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
  detectRunningDaemon?: () =>
    | { pid: number | null; alive: boolean }
    | Promise<{ pid: number | null; alive: boolean }>;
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

/**
 * Confirms whether an unmanaged `hq2d` is genuinely running for `hq2Home` via:
 *  1) A live `hq2d` Unix socket handshake, OR
 *  2) `ps -p <pid> -o command=` matching `HQ2_DAEMON_COMMAND_RE`.
 * Fails safe (preserves `hq2d.pid` and returns `{ alive: true }`) when sandboxed
 * or when `ps` fails; only unlinks `hq2d.pid` when the PID is dead or `ps` cleanly
 * confirms an unrelated recycled process.
 */
export async function detectVerifiedRunningDaemon(options: {
  hq2Home: string;
  execFile?: BootExecFile;
  inspectPid?: typeof inspectExistingDaemonPid;
}): Promise<{ pid: number | null; alive: boolean }> {
  const paths = getHq2Paths(options.hq2Home);
  const exec = options.execFile ?? defaultExecFile;
  const pidInfo = (options.inspectPid ?? inspectExistingDaemonPid)(paths.pidPath);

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
      : await detectVerifiedRunningDaemon({ hq2Home: paths.home, execFile: exec });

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
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, xml, "utf8");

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
      const domainTarget = `gui/${uid}`;
      let activated = false;
      let bootstrapFailed = false;
      try {
        await exec("launchctl", ["bootout", domainTarget, plistPath]);
        try {
          await exec("launchctl", ["bootstrap", domainTarget, plistPath]);
          activated = true;
        } catch {
          bootstrapFailed = true;
          throw new Error("launchctl bootstrap failed");
        }
      } catch {
        try {
          await exec("launchctl", ["unload", plistPath]).catch(() => {});
          await exec("launchctl", ["load", "-w", plistPath]);
          activated = true;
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
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, unit, "utf8");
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
      let unmanagedDaemonWarning: string | undefined;
      let message: string;

      if (isManagedActive) {
        await exec("systemctl", ["--user", "enable", LINUX_SYSTEMD_UNIT_NAME]);
        await exec("systemctl", ["--user", "restart", LINUX_SYSTEMD_UNIT_NAME]);
        activated = true;
        restarted = true;
        message = `Updated & restarted systemd user service (${unitPath})`;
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
        ...(unmanagedDaemonWarning ? { unmanagedDaemonWarning } : {}),
        lingerEnabled,
        ...(lingerWarning ? { lingerWarning } : {}),
        message,
      };
    } catch {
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

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
