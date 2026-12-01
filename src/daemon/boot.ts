import { execFile } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { buildUserPathEnv, getHq2Paths } from "../shared/paths.js";

const execFileAsync = promisify(execFile);

export const MACOS_LAUNCH_AGENT_LABEL = "dev.expect2.hq2d";

export interface BootInstallResult {
  method: "launchd" | "systemd" | "crontab" | "none";
  filePath?: string;
  activated: boolean;
  message: string;
}

export function renderLaunchdPlist(params: {
  hq2Bin: string;
  hq2Home?: string;
}): string {
  const paths = getHq2Paths(params.hq2Home);
  const daemonPath = buildUserPathEnv({ probeLoginShell: !process.env.VITEST });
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

export function renderSystemdUnit(params: { hq2Bin: string }): string {
  const daemonPath = buildUserPathEnv({ probeLoginShell: !process.env.VITEST });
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

export async function installBootPersistence(params: {
  hq2Bin: string;
  hq2Home?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
}): Promise<BootInstallResult> {
  const platform = params.platform ?? process.platform;

  if (platform === "darwin") {
    const plistPath = join(
      homedir(),
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    const xml = renderLaunchdPlist({ hq2Bin: params.hq2Bin, hq2Home: params.hq2Home });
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
    let activated = false;
    try {
      await execFileAsync("launchctl", ["unload", plistPath]).catch(() => {});
      await execFileAsync("launchctl", ["load", "-w", plistPath]);
      activated = true;
    } catch {
      activated = false;
    }
    return {
      method: "launchd",
      filePath: plistPath,
      activated,
      message: activated
        ? `Installed & loaded macOS LaunchAgent (${plistPath})`
        : `Wrote macOS LaunchAgent (${plistPath}); run launchctl load -w to activate`,
    };
  }

  if (platform === "linux") {
    const unitPath = join(homedir(), ".config", "systemd", "user", "hq2d.service");
    const unit = renderSystemdUnit({ hq2Bin: params.hq2Bin });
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
      await execFileAsync("systemctl", ["--user", "daemon-reload"]);
      await execFileAsync("systemctl", ["--user", "enable", "--now", "hq2d.service"]);
      return {
        method: "systemd",
        filePath: unitPath,
        activated: true,
        message: `Installed & started systemd user service (${unitPath})`,
      };
    } catch {
      // Fallback: @reboot crontab
      return {
        method: "crontab",
        filePath: unitPath,
        activated: false,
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

export async function uninstallBootPersistence(platform = process.platform): Promise<void> {
  if (platform === "darwin") {
    const plistPath = join(
      homedir(),
      "Library",
      "LaunchAgents",
      `${MACOS_LAUNCH_AGENT_LABEL}.plist`,
    );
    if (existsSync(plistPath)) {
      await execFileAsync("launchctl", ["unload", plistPath]).catch(() => {});
      unlinkSync(plistPath);
    }
  } else if (platform === "linux") {
    const unitPath = join(homedir(), ".config", "systemd", "user", "hq2d.service");
    if (existsSync(unitPath)) {
      await execFileAsync("systemctl", ["--user", "disable", "--now", "hq2d.service"]).catch(
        () => {},
      );
      unlinkSync(unitPath);
    }
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
