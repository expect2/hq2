import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { buildUserPathEnv, getHq2Paths } from "../shared/paths.js";

const execFileAsync = promisify(execFile);

export const MACOS_LAUNCH_AGENT_LABEL = "dev.expect2.hq2d";

export function getLaunchdPlistPath(homeDir = homedir()): string {
  const override = process.env.HQ2_LAUNCHD_PLIST?.trim();
  if (override) return override;
  return join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCH_AGENT_LABEL}.plist`);
}

export function getSystemdUnitPath(homeDir = homedir()): string {
  const override = process.env.HQ2_SYSTEMD_UNIT?.trim();
  if (override) return override;
  return join(homeDir, ".config", "systemd", "user", "hq2d.service");
}

export interface BootInstallResult {
  method: "launchd" | "systemd" | "crontab" | "none";
  filePath?: string;
  activated: boolean;
  message: string;
}

export function renderLaunchdPlist(params: {
  hq2Bin: string;
  hq2Home?: string;
  ide2Bin?: string;
}): string {
  const paths = getHq2Paths(params.hq2Home);
  const daemonPath = buildUserPathEnv({ probeLoginShell: !process.env.VITEST });
  const ide2Entry = params.ide2Bin?.trim()
    ? `\n    <key>HQ2_IDE2_BIN</key>\n    <string>${escapeXml(params.ide2Bin.trim())}</string>`
    : "";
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
    <string>${escapeXml(daemonPath)}</string>${ide2Entry}
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.logPath)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit(params: { hq2Bin: string; ide2Bin?: string }): string {
  const daemonPath = buildUserPathEnv({ probeLoginShell: !process.env.VITEST });
  const ide2Line = params.ide2Bin?.trim()
    ? `\nEnvironment="HQ2_IDE2_BIN=${escapeSystemdEnvValue(params.ide2Bin.trim())}"`
    : "";
  return `[Unit]
Description=hq2 persistent agent headquarters daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${params.hq2Bin} daemon
Restart=on-failure
RestartSec=3
Environment="PATH=${daemonPath}"${ide2Line}

[Install]
WantedBy=default.target
`;
}

export async function installBootPersistence(params: {
  hq2Bin: string;
  hq2Home?: string;
  /** Pass a string to set `HQ2_IDE2_BIN`, `null` to clear it, or omit (`undefined`) to preserve any existing saved choice. */
  ide2Bin?: string | null;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  /** Set `false` in tests to write/validate the service file without calling `launchctl`/`systemctl`. */
  activate?: boolean;
}): Promise<BootInstallResult> {
  const platform = params.platform ?? process.platform;

  if (platform === "darwin") {
    const plistPath = getLaunchdPlistPath();
    const effectiveIde2Bin =
      params.ide2Bin === undefined
        ? readBootServiceIde2Bin({ platform: "darwin", servicePath: plistPath }).ide2Bin
        : params.ide2Bin || undefined;
    const xml = renderLaunchdPlist({
      hq2Bin: params.hq2Bin,
      hq2Home: params.hq2Home,
      ide2Bin: effectiveIde2Bin,
    });
    if (params.dryRun) {
      return {
        method: "launchd",
        filePath: plistPath,
        activated: false,
        message: `Would write LaunchAgent to ${plistPath}`,
      };
    }
    const existingMode = existsSync(plistPath) ? statSync(plistPath).mode & 0o777 : undefined;
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileAtomicWithValidation({
      targetPath: plistPath,
      content: xml,
      mode: existingMode,
      validatePlist: true,
    });
    let activated = false;
    if (params.activate !== false) {
      try {
        await execFileAsync("launchctl", ["unload", plistPath]).catch(() => {});
        await execFileAsync("launchctl", ["load", "-w", plistPath]);
        activated = true;
      } catch {
        activated = false;
      }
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
    const unitPath = getSystemdUnitPath();
    const effectiveIde2Bin =
      params.ide2Bin === undefined
        ? readBootServiceIde2Bin({ platform: "linux", servicePath: unitPath }).ide2Bin
        : params.ide2Bin || undefined;
    const unit = renderSystemdUnit({ hq2Bin: params.hq2Bin, ide2Bin: effectiveIde2Bin });
    if (params.dryRun) {
      return {
        method: "systemd",
        filePath: unitPath,
        activated: false,
        message: `Would write systemd user unit to ${unitPath}`,
      };
    }
    const existingMode = existsSync(unitPath) ? statSync(unitPath).mode & 0o777 : undefined;
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileAtomicWithValidation({
      targetPath: unitPath,
      content: unit,
      mode: existingMode,
      validatePlist: false,
    });
    if (params.activate === false) {
      return {
        method: "systemd",
        filePath: unitPath,
        activated: false,
        message: `Wrote ${unitPath}`,
      };
    }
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

function unescapeXml(text: string): string {
  return text
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function escapeSystemdEnvValue(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function unescapeSystemdEnvValue(text: string): string {
  return text.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

const ENV_VAR_NAME_RE = /^[A-Z0-9_]+$/;

function assertValidPlistXml(xml: string, filePath?: string): void {
  if (!/<plist\b[\s\S]*<dict>[\s\S]*<\/dict>[\s\S]*<\/plist>/.test(xml)) {
    throw new Error(
      `Refusing to modify ${filePath ?? "launchd plist"}: malformed XML plist (preserved untouched).`,
    );
  }
}

export function readLaunchdPlistEnvVar(xml: string, key: string): string | undefined {
  if (!ENV_VAR_NAME_RE.test(key)) return undefined;
  const envDictMatch = xml.match(
    /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/,
  );
  if (!envDictMatch) return undefined;
  const pairRe = new RegExp(`<key>${key}<\\/key>\\s*<string>([\\s\\S]*?)<\\/string>`);
  const m = envDictMatch[1]!.match(pairRe);
  return m ? unescapeXml(m[1]!).trim() || undefined : undefined;
}

export function setLaunchdPlistEnvVar(
  xml: string,
  key: string,
  value: string | null,
  filePath?: string,
): string {
  assertValidPlistXml(xml, filePath);
  if (!ENV_VAR_NAME_RE.test(key)) {
    throw new Error(`Invalid environment variable key: ${key}`);
  }
  const envDictRe = /(<key>EnvironmentVariables<\/key>\s*<dict>)([\s\S]*?)(<\/dict>)/;
  const envMatch = xml.match(envDictRe);
  const existingPairRe = new RegExp(
    `[ \\t]*<key>${key}<\\/key>\\s*<string>[\\s\\S]*?<\\/string>\\r?\\n?`,
    "g",
  );

  if (envMatch) {
    const [, openTag, body, closeTag] = envMatch;
    const stripped = body!.replace(existingPairRe, "");
    if (value === null) {
      const nextBlock = `${openTag}${stripped}${closeTag}`;
      return xml.replace(envDictRe, () => nextBlock);
    }
    const cleanTail = stripped.endsWith("\n") ? stripped : `${stripped}\n`;
    const entry = `    <key>${key}</key>\n    <string>${escapeXml(value)}</string>\n  `;
    const nextBlock = `${openTag}${cleanTail}${entry}${closeTag}`;
    return xml.replace(envDictRe, () => nextBlock);
  }

  if (value === null) {
    return xml;
  }

  const closingIdx = xml.lastIndexOf("</dict>");
  if (closingIdx < 0) {
    throw new Error(
      `Refusing to modify ${filePath ?? "launchd plist"}: missing root </dict> (preserved untouched).`,
    );
  }
  const envBlock =
    `  <key>EnvironmentVariables</key>\n` +
    `  <dict>\n` +
    `    <key>${key}</key>\n` +
    `    <string>${escapeXml(value)}</string>\n` +
    `  </dict>\n`;
  return `${xml.slice(0, closingIdx)}${envBlock}${xml.slice(closingIdx)}`;
}

export function readSystemdUnitEnvVar(unit: string, key: string): string | undefined {
  if (!ENV_VAR_NAME_RE.test(key)) return undefined;
  // Support double-quoted, single-quoted, and unquoted Environment=KEY=... lines (review 693 #3)
  const quotedDouble = new RegExp(`^\\s*Environment\\s*=\\s*"${key}=((?:\\\\.|[^"\\n])*)"\\s*$`, "gm");
  const quotedSingle = new RegExp(`^\\s*Environment\\s*=\\s*'${key}=([^'\\n]*)'\\s*$`, "gm");
  const unquoted = new RegExp(`^\\s*Environment\\s*=\\s*${key}=([^\\r\\n]*?)\\s*$`, "gm");

  let lastValue: string | undefined;
  for (const line of unit.split(/\r?\n/)) {
    quotedDouble.lastIndex = 0;
    quotedSingle.lastIndex = 0;
    unquoted.lastIndex = 0;
    const md = quotedDouble.exec(line);
    if (md) {
      lastValue = unescapeSystemdEnvValue(md[1]!).trim() || undefined;
      continue;
    }
    const ms = quotedSingle.exec(line);
    if (ms) {
      lastValue = ms[1]!.trim() || undefined;
      continue;
    }
    const mu = unquoted.exec(line);
    if (mu) {
      lastValue = mu[1]!.trim() || undefined;
    }
  }
  return lastValue;
}

export function setSystemdUnitEnvVar(
  unit: string,
  key: string,
  value: string | null,
  filePath?: string,
): string {
  if (!/^\[Service\]\s*$/m.test(unit)) {
    throw new Error(
      `Refusing to modify ${filePath ?? "systemd unit"}: missing [Service] section (preserved untouched).`,
    );
  }
  // Remove ALL existing quoted (double/single) AND unquoted Environment=KEY=... lines (review 693 #3)
  const anyLineRe = new RegExp(
    `^[ \\t]*Environment\\s*=\\s*(?:"${key}=(?:\\\\.|[^"\\n])*"|'${key}=[^'\\n]*'|${key}=[^\\r\\n]*)[ \\t]*\\r?\\n?`,
    "gm",
  );
  const stripped = unit.replace(anyLineRe, "");
  if (value === null) return stripped;
  const newLine = `Environment="${key}=${escapeSystemdEnvValue(value)}"\n`;
  return stripped.replace(/^(\[Service\]\r?\n)/m, `$1${newLine}`);
}

function writeFileAtomicWithValidation(params: {
  targetPath: string;
  content: string;
  mode?: number;
  validatePlist: boolean;
}): void {
  const tmpPath = `${params.targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, params.content, {
      encoding: "utf8",
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
    });
    if (params.mode !== undefined) {
      chmodSync(tmpPath, params.mode);
    }
    if (params.validatePlist && process.platform === "darwin") {
      const lint = spawnSync("plutil", ["-lint", tmpPath], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (lint.error || lint.status !== 0) {
        const detail =
          (lint.stderr || lint.stdout || lint.error?.message || `exit ${lint.status}`).trim();
        throw new Error(
          `Refusing to modify ${params.targetPath}: plist failed plutil validation (${detail}); existing file preserved untouched.`,
        );
      }
    }
    renameSync(tmpPath, params.targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface BootServiceIde2Info {
  platform: "darwin" | "linux" | "other";
  servicePath: string | null;
  exists: boolean;
  ide2Bin?: string;
}

export function readBootServiceIde2Bin(opts?: {
  platform?: NodeJS.Platform;
  servicePath?: string;
}): BootServiceIde2Info {
  const platform = opts?.platform ?? process.platform;
  if (platform === "darwin") {
    const servicePath = opts?.servicePath ?? getLaunchdPlistPath();
    if (!existsSync(servicePath)) {
      return { platform: "darwin", servicePath, exists: false };
    }
    try {
      const xml = readFileSync(servicePath, "utf8");
      return {
        platform: "darwin",
        servicePath,
        exists: true,
        ide2Bin: readLaunchdPlistEnvVar(xml, "HQ2_IDE2_BIN"),
      };
    } catch {
      return { platform: "darwin", servicePath, exists: true };
    }
  }
  if (platform === "linux") {
    const servicePath = opts?.servicePath ?? getSystemdUnitPath();
    if (!existsSync(servicePath)) {
      return { platform: "linux", servicePath, exists: false };
    }
    try {
      const unit = readFileSync(servicePath, "utf8");
      return {
        platform: "linux",
        servicePath,
        exists: true,
        ide2Bin: readSystemdUnitEnvVar(unit, "HQ2_IDE2_BIN"),
      };
    } catch {
      return { platform: "linux", servicePath, exists: true };
    }
  }
  return { platform: "other", servicePath: null, exists: false };
}

/**
 * Updates `HQ2_IDE2_BIN` in the operator-owned background service definition
 * (`~/Library/LaunchAgents/dev.expect2.hq2d.plist` on macOS, `~/.config/systemd/user/hq2d.service`
 * on Linux) strictly OUTSIDE `~/.hq2` (which sandboxed Codex agents have in `writable_roots`).
 * Verifies readback before returning and preserves unreadable/malformed service files untouched.
 */
export function updateBootServiceIde2Bin(
  nextValue: string | null,
  opts?: { platform?: NodeJS.Platform; servicePath?: string },
): { servicePath: string; reloadCommand: string } {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(
      `No background service file is managed on "${platform}". Pass \`HQ2_IDE2_BIN=<path>\` or \`hq2 daemon --ide2-bin <path>\` directly.`,
    );
  }
  const servicePath =
    opts?.servicePath ?? (platform === "darwin" ? getLaunchdPlistPath() : getSystemdUnitPath());
  if (!existsSync(servicePath)) {
    throw new Error(
      `Background service file not found at ${servicePath}. Run \`hq2 internal install-boot${nextValue ? ` --ide2-bin ${nextValue}` : ""}\` first, or start the daemon with \`HQ2_IDE2_BIN=...\` / \`--ide2-bin\`.`,
    );
  }
  let raw: string;
  let existingMode: number;
  try {
    existingMode = statSync(servicePath).mode & 0o777;
    raw = readFileSync(servicePath, "utf8");
  } catch (err) {
    throw new Error(
      `Refusing to modify ${servicePath}: cannot read existing file (${err instanceof Error ? err.message : String(err)}); existing file preserved untouched.`,
    );
  }
  const updated =
    platform === "darwin"
      ? setLaunchdPlistEnvVar(raw, "HQ2_IDE2_BIN", nextValue, servicePath)
      : setSystemdUnitEnvVar(raw, "HQ2_IDE2_BIN", nextValue, servicePath);

  writeFileAtomicWithValidation({
    targetPath: servicePath,
    content: updated,
    mode: existingMode,
    validatePlist: platform === "darwin",
  });

  const verifiedRaw = readFileSync(servicePath, "utf8");
  const verifiedValue =
    platform === "darwin"
      ? readLaunchdPlistEnvVar(verifiedRaw, "HQ2_IDE2_BIN")
      : readSystemdUnitEnvVar(verifiedRaw, "HQ2_IDE2_BIN");
  const expected = nextValue ?? undefined;
  if (verifiedValue !== expected) {
    throw new Error(
      `Failed to verify HQ2_IDE2_BIN in ${servicePath} (expected ${expected ?? "(unset)"}, found ${verifiedValue ?? "(unset)"}).`,
    );
  }

  const reloadCommand =
    platform === "darwin"
      ? `launchctl bootout gui/$(id -u) ${JSON.stringify(servicePath)} && launchctl bootstrap gui/$(id -u) ${JSON.stringify(servicePath)}`
      : "systemctl --user daemon-reload && systemctl --user restart hq2d.service";
  return { servicePath, reloadCommand };
}
