import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { HarnessId, HarnessProbeResult } from "../../shared/protocol.js";

const execFileAsync = promisify(execFile);

export const BUILTIN_HARNESS_INSTALL_HINTS: Record<string, string> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  agy: "install Antigravity CLI (agy) and add it to PATH",
  grok: "install Grok Build CLI (grok) and add it to PATH",
};

export function getHarnessInstallHint(id: HarnessId, binary?: string): string {
  return (
    BUILTIN_HARNESS_INSTALL_HINTS[id] ??
    `install "${binary ?? id}" and ensure it is on PATH`
  );
}

export function formatMissingHarnessError(info: {
  id: HarnessId;
  name: string;
  binary: string;
}): string {
  return `${info.name} isn’t installed — install with: ${getHarnessInstallHint(info.id, info.binary)}`;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a harness CLI binary against PATH (or directly when `binary` contains a path separator).
 * Returns the resolved executable path if found, or `null` when missing.
 */
export function resolveHarnessBinary(
  binary: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  const trimmed = binary.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return isExecutableFile(trimmed) ? trimmed : null;
  }
  const dirs = (pathEnv ?? "").split(delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext ? `${trimmed}${ext}` : trimmed);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export interface ProbeBinaryCacheEntry {
  resolvedPath: string;
  mtimeMs: number;
  version?: string;
}

const versionProbeCache = new Map<string, ProbeBinaryCacheEntry>();

export function clearHarnessProbeCache(): void {
  versionProbeCache.clear();
}

export async function probeBinary(params: {
  id: HarnessId;
  name: string;
  binary: string;
  versionArgs?: string[];
  source?: "builtin" | "plugin";
  pluginId?: string;
  force?: boolean;
}): Promise<HarnessProbeResult> {
  const installHint = getHarnessInstallHint(params.id, params.binary);
  const versionArgs = params.versionArgs ?? ["--version"];
  const cacheKey = `${params.id}\0${params.binary}\0${versionArgs.join("\0")}`;
  const resolved = resolveHarnessBinary(params.binary);
  if (!resolved) {
    versionProbeCache.delete(cacheKey);
    return {
      id: params.id,
      name: params.name,
      available: false,
      binary: params.binary,
      installHint,
      source: params.source ?? "builtin",
      pluginId: params.pluginId,
    };
  }

  let mtimeMs = -1;
  try {
    mtimeMs = statSync(resolved).mtimeMs;
  } catch {
    mtimeMs = -1;
  }

  if (!params.force && mtimeMs >= 0) {
    const cached = versionProbeCache.get(cacheKey);
    if (cached && cached.resolvedPath === resolved && cached.mtimeMs === mtimeMs) {
      return {
        id: params.id,
        name: params.name,
        available: true,
        binary: params.binary,
        version: cached.version,
        installHint,
        source: params.source ?? "builtin",
        pluginId: params.pluginId,
      };
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync(resolved, versionArgs, { timeout: 5_000 });
    const firstLine = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (mtimeMs >= 0) {
      versionProbeCache.set(cacheKey, { resolvedPath: resolved, mtimeMs, version: firstLine });
    }
    return {
      id: params.id,
      name: params.name,
      available: true,
      binary: params.binary,
      version: firstLine,
      installHint,
      source: params.source ?? "builtin",
      pluginId: params.pluginId,
    };
  } catch {
    if (mtimeMs >= 0) {
      versionProbeCache.set(cacheKey, { resolvedPath: resolved, mtimeMs, version: undefined });
    }
    return {
      id: params.id,
      name: params.name,
      available: true,
      binary: params.binary,
      installHint,
      source: params.source ?? "builtin",
      pluginId: params.pluginId,
    };
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}
