import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HarnessId, HarnessProbeResult } from "../../shared/protocol.js";

const execFileAsync = promisify(execFile);

export async function probeBinary(params: {
  id: HarnessId;
  name: string;
  binary: string;
  versionArgs?: string[];
  source?: "builtin" | "plugin";
  pluginId?: string;
}): Promise<HarnessProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      params.binary,
      params.versionArgs ?? ["--version"],
      { timeout: 5_000 },
    );
    const firstLine = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return {
      id: params.id,
      name: params.name,
      available: true,
      binary: params.binary,
      version: firstLine,
      source: params.source ?? "builtin",
      pluginId: params.pluginId,
    };
  } catch {
    return {
      id: params.id,
      name: params.name,
      available: false,
      binary: params.binary,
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
