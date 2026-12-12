import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Effective user home directory (respects runtime `$HOME` overrides consistently across Node & Bun). */
export function getEffectiveHomeDir(): string {
  const envHome = process.env.HOME?.trim();
  if (envHome) return resolve(envHome);
  return homedir();
}

/** Root state directory for hq2 (overridable via HQ2_HOME for tests and isolated runs). */
export function getHq2Home(): string {
  const envHome = process.env.HQ2_HOME?.trim();
  if (envHome) return resolve(envHome);
  return join(getEffectiveHomeDir(), ".hq2");
}

/**
 * Single authoritative Preview-mode rule shared by `hq2d`, `hq2 config`, and `viewer-pref`:
 * true when `HQ2_PREVIEW=1` OR `hq2Home` is a non-default data home (`!== ~/.hq2`).
 */
export function isPreviewHq2Home(hq2Home = getHq2Home()): boolean {
  if (process.env.HQ2_PREVIEW === "1") return true;
  const defaultGlobalHome = resolve(join(getEffectiveHomeDir(), ".hq2"));
  return resolve(hq2Home) !== defaultGlobalHome;
}

export function getHq2Paths(home = getHq2Home()) {
  return {
    home,
    socketPath: join(home, "hq2d.sock"),
    statePath: join(home, "state.json"),
    workspacePath: join(home, "workspace.json"),
    artifactsDir: join(home, "artifacts"),
    pagesDir: join(home, "pages"),
    configPath: join(home, "config.json"),
    pidPath: join(home, "hq2d.pid"),
    bootStatePath: join(home, "boot.json"),
    pendingUpgradePath: join(home, "pending-upgrade.json"),
    logPath: join(home, "hq2d.log"),
    tmuxConfPath: join(home, "tmux.conf"),
    reposDir: join(home, "repos"),
    worktreesDir: join(home, "worktrees"),
    templatesDir: join(home, "templates"),
    systemTemplatesDir: join(home, "templates", "system"),
    presetsDir: join(home, "presets"),
    pluginsDir: join(home, "plugins"),
    pluginsLockPath: join(home, "plugins", "lock.json"),
    pluginStorageDir: join(home, "plugins", "storage"),
    hooksDir: join(home, "hooks"),
    runtimeDir: join(home, "runtime"),
    analyticsDir: join(home, "analytics"),
    analyticsEventsPath: join(home, "analytics", "events.jsonl"),
  } as const;
}

export function getTmuxSocketName(): string {
  return process.env.HQ2_TMUX_SOCKET?.trim() || "hq2";
}

const POSIX_BASE_SYSTEM_DIRS = [
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
] as const;

const DARWIN_HOMEBREW_DIRS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
] as const;

export function getStandardSystemPathDirs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin"
    ? [...DARWIN_HOMEBREW_DIRS, ...POSIX_BASE_SYSTEM_DIRS]
    : [...POSIX_BASE_SYSTEM_DIRS];
}

export function getStandardUserPathDirs(
  homeDir: string = getEffectiveHomeDir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return [
    ...(platform === "darwin" ? [join(homeDir, "Library", "pnpm")] : []),
    join(homeDir, ".local", "bin"),
    join(homeDir, ".bun", "bin"),
    join(homeDir, ".local", "share", "pnpm"),
    join(homeDir, ".pnpm"),
    join(homeDir, ".volta", "bin"),
    join(homeDir, ".fnm", "current", "bin"),
    join(homeDir, ".npm-global", "bin"),
    join(homeDir, ".yarn", "bin"),
    join(homeDir, ".cargo", "bin"),
  ];
}

/**
 * Builds a clean, deterministic bootstrap PATH for `launchd`/`systemd` service
 * definitions without freezing an ephemeral install-time `process.env.PATH` snapshot.
 * `hq2d` refreshes its live PATH at daemon startup via `ensureStandardUserPath()`.
 */
export function buildBootServicePathEnv(options: {
  platform: NodeJS.Platform;
  homeDir?: string;
  hq2Bin?: string;
  runtimeBinDir?: string;
}): string {
  const { platform } = options;
  const home = options.homeDir ?? getEffectiveHomeDir();
  const entries: string[] = [];
  const seen = new Set<string>();
  const isDisallowedForPlatform = (dir: string) =>
    platform !== "darwin" && (dir === "/opt/homebrew/bin" || dir === "/opt/homebrew/sbin");

  const add = (dir?: string) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed) || isDisallowedForPlatform(trimmed)) return;
    seen.add(trimmed);
    entries.push(trimmed);
  };

  if (options.hq2Bin && isAbsolute(options.hq2Bin)) {
    add(dirname(options.hq2Bin));
  }
  if (options.runtimeBinDir && isAbsolute(options.runtimeBinDir)) {
    add(options.runtimeBinDir);
  }
  for (const dir of getStandardUserPathDirs(home, platform)) {
    add(dir);
  }
  for (const sysDir of getStandardSystemPathDirs(platform)) {
    add(sysDir);
  }

  return entries.join(":");
}

/**
 * Builds a complete user PATH suitable for `hq2d` background daemons,
 * merging non-system current PATH entries, fresh login-shell PATH (when available),
 * standard user toolchain directories (`~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`,
 * `~/.cargo/bin`, pnpm, volta, fnm, nvm, yarn), and platform-appropriate system directories
 * (Homebrew paths are included on macOS only, never on Linux).
 */
export function buildUserPathEnv(options?: {
  basePath?: string;
  homeDir?: string;
  probeLoginShell?: boolean;
  platform?: NodeJS.Platform;
}): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? getEffectiveHomeDir();
  const sysDirs = getStandardSystemPathDirs(platform);
  const sysDirSet = new Set<string>(sysDirs);
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (dir?: string) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    entries.push(trimmed);
  };

  const rawBasePath =
    options?.basePath !== undefined
      ? options.basePath
      : platform === process.platform
        ? (process.env.PATH ?? "")
        : "";

  const baseNonSys: string[] = [];
  const baseSys: string[] = [];
  for (const part of rawBasePath.split(":")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (sysDirSet.has(trimmed)) {
      baseSys.push(trimmed);
    } else {
      baseNonSys.push(trimmed);
    }
  }

  const loginNonSys: string[] = [];
  const loginSys: string[] = [];
  if (options?.probeLoginShell) {
    const shell =
      process.env.SHELL?.trim() || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    try {
      const out = execFileSync(shell, ["-lc", 'printf "%s" "$PATH"'], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const part of out.split(":")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (sysDirSet.has(trimmed)) {
          loginSys.push(trimmed);
        } else {
          loginNonSys.push(trimmed);
        }
      }
    } catch {
      // Fall back cleanly to filesystem candidate discovery below
    }
  }

  for (const dir of baseNonSys) add(dir);
  for (const dir of loginNonSys) add(dir);

  for (const dir of getStandardUserPathDirs(home, platform)) {
    if (existsSync(dir)) add(dir);
  }

  const nvmNodesDir = join(home, ".nvm", "versions", "node");
  if (existsSync(nvmNodesDir)) {
    try {
      const versions = readdirSync(nvmNodesDir).sort().reverse();
      for (const v of versions) {
        const binDir = join(nvmNodesDir, v, "bin");
        if (existsSync(binDir)) {
          add(binDir);
          break;
        }
      }
    } catch {
      // ignore
    }
  }

  for (const dir of baseSys) add(dir);
  for (const dir of loginSys) add(dir);
  for (const sysDir of sysDirs) add(sysDir);

  return entries.join(":");
}

export function ensureStandardUserPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: { probeLoginShell?: boolean; platform?: NodeJS.Platform; homeDir?: string },
): string {
  const merged = buildUserPathEnv({
    basePath: env.PATH,
    homeDir: options?.homeDir,
    platform: options?.platform,
    probeLoginShell: options?.probeLoginShell ?? !process.env.VITEST,
  });
  env.PATH = merged;
  return merged;
}
