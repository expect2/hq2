import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

/**
 * Builds a complete user PATH suitable for `launchd`/`systemd` background daemons,
 * merging the current PATH, login-shell PATH (when available), and standard user
 * toolchain directories (pnpm, bun, local/bin, volta, fnm, nvm, npm-global, cargo, homebrew).
 */
export function buildUserPathEnv(options?: {
  basePath?: string;
  homeDir?: string;
  probeLoginShell?: boolean;
}): string {
  const home = options?.homeDir ?? homedir();
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (dir?: string) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    entries.push(trimmed);
  };

  for (const part of (options?.basePath ?? process.env.PATH ?? "").split(":")) {
    add(part);
  }

  if (options?.probeLoginShell) {
    const shell = process.env.SHELL?.trim() || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    try {
      const out = execFileSync(shell, ["-lc", 'printf "%s" "$PATH"'], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const part of out.split(":")) {
        add(part);
      }
    } catch {
      // Fall back cleanly to filesystem candidate discovery below
    }
  }

  const userCandidates = [
    join(home, "Library", "pnpm"),
    join(home, ".local", "share", "pnpm"),
    join(home, ".pnpm"),
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".fnm", "current", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".yarn", "bin"),
    join(home, ".cargo", "bin"),
  ];
  for (const dir of userCandidates) {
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

  for (const sysDir of [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]) {
    add(sysDir);
  }

  return entries.join(":");
}

export function ensureStandardUserPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: { probeLoginShell?: boolean },
): string {
  const merged = buildUserPathEnv({
    basePath: env.PATH,
    probeLoginShell: options?.probeLoginShell ?? !process.env.VITEST,
  });
  env.PATH = merged;
  return merged;
}
