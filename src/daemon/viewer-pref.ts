import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getEffectiveHomeDir, getHq2Home, isPreviewHq2Home } from "../shared/paths.js";

export interface OperatorViewerPreference {
  version: 1;
  ide2Bin?: string;
}

/**
 * Resolves the operator-owned viewer preference file path strictly OUTSIDE `~/.hq2`
 * and outside any directory handed to sandboxed agents (`codex.ts` `writable_roots`).
 *
 * Precedence:
 * 1. `HQ2_VIEWER_PREF_PATH` (explicit override, e.g. isolated tests)
 * 2. `$XDG_CONFIG_HOME/hq2/viewer.json` (when `XDG_CONFIG_HOME` is set)
 * 3. `~/.config/hq2/viewer.json`
 */
export function getOperatorViewerPrefPath(homeDir = getEffectiveHomeDir()): string {
  const explicit = process.env.HQ2_VIEWER_PREF_PATH?.trim();
  if (explicit) return resolve(explicit);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? resolve(xdg) : join(homeDir, ".config");
  return join(base, "hq2", "viewer.json");
}

function shouldSkipHostPrefInVitest(customPath?: string, hq2Home?: string): boolean {
  if (customPath) return false;
  if (isPreviewHq2Home(hq2Home ?? getHq2Home())) return true;
  return Boolean(
    process.env.VITEST &&
      !process.env.HQ2_VIEWER_PREF_PATH?.trim() &&
      !process.env.XDG_CONFIG_HOME?.trim() &&
      !process.env.HQ2_TEST_ALLOW_HOME_PREF,
  );
}

/**
 * Strictly parses an existing operator viewer preference file.
 * Returns `{}` only when the file does not exist yet; throws on unreadable,
 * malformed, or non-object JSON so existing files are NEVER overwritten.
 */
export function readOperatorViewerPrefStrict(prefPath?: string): {
  prefPath: string;
  data: Partial<OperatorViewerPreference>;
  exists: boolean;
  mode?: number;
} {
  const targetPath = prefPath ? resolve(prefPath) : getOperatorViewerPrefPath();
  if (!existsSync(targetPath)) {
    return { prefPath: targetPath, data: {}, exists: false };
  }
  let raw: string;
  let mode: number;
  try {
    mode = statSync(targetPath).mode & 0o777;
    raw = readFileSync(targetPath, "utf8");
  } catch (err) {
    throw new Error(
      `Refusing to modify ${targetPath}: cannot read existing file (${err instanceof Error ? err.message : String(err)}); existing file preserved untouched.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to modify ${targetPath}: existing file is malformed JSON (${err instanceof Error ? err.message : String(err)}); existing file preserved untouched.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to modify ${targetPath}: expected a JSON object; existing file preserved untouched.`,
    );
  }
  return {
    prefPath: targetPath,
    data: parsed as Partial<OperatorViewerPreference>,
    exists: true,
    mode,
  };
}

/**
 * Reads the operator-owned `ide2Bin` preference on daemon startup (or `config show`).
 * Returns `undefined` in Preview mode (`HQ2_PREVIEW === "1"` or non-default `HQ2_HOME`),
 * when missing, or when unreadable/invalid.
 */
export function readOperatorViewerIde2Bin(opts?: {
  prefPath?: string;
  hq2Home?: string;
  ignorePreview?: boolean;
}): { prefPath: string; ide2Bin?: string } {
  const prefPath = opts?.prefPath ? resolve(opts.prefPath) : getOperatorViewerPrefPath();
  if (!opts?.ignorePreview && isPreviewHq2Home(opts?.hq2Home ?? getHq2Home())) {
    return { prefPath, ide2Bin: undefined };
  }
  if (shouldSkipHostPrefInVitest(opts?.prefPath, opts?.hq2Home)) {
    return { prefPath, ide2Bin: undefined };
  }
  if (!existsSync(prefPath)) {
    return { prefPath, ide2Bin: undefined };
  }
  try {
    const { data } = readOperatorViewerPrefStrict(prefPath);
    const val = typeof data.ide2Bin === "string" ? data.ide2Bin.trim() : "";
    return { prefPath, ide2Bin: val || undefined };
  } catch {
    return { prefPath, ide2Bin: undefined };
  }
}

/**
 * Atomically updates or clears `ide2Bin` in the operator-owned preference file outside `~/.hq2`.
 * - Preserves malformed/unreadable existing files untouched.
 * - Creates directory with `0o700` and file with `0o600` (preserving existing mode if already present).
 * - Verifies readback before returning.
 */
export function writeOperatorViewerIde2Bin(
  nextValue: string | null,
  opts?: { prefPath?: string },
): { prefPath: string; ide2Bin?: string } {
  const { prefPath, data, exists, mode } = readOperatorViewerPrefStrict(opts?.prefPath);
  const expected = nextValue?.trim() || undefined;

  if (!expected && !exists) {
    return { prefPath, ide2Bin: undefined };
  }

  const nextObj: Record<string, unknown> = { ...data, version: 1 };
  if (expected) {
    nextObj.ide2Bin = expected;
  } else {
    delete nextObj.ide2Bin;
  }

  const targetDir = dirname(prefPath);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  }
  const targetMode = mode ?? 0o600;
  const tmpPath = `${prefPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(nextObj, null, 2)}\n`, {
      encoding: "utf8",
      mode: targetMode,
    });
    chmodSync(tmpPath, targetMode);
    renameSync(tmpPath, prefPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  const verified = readOperatorViewerPrefStrict(prefPath);
  const actual =
    typeof verified.data.ide2Bin === "string" && verified.data.ide2Bin.trim()
      ? verified.data.ide2Bin.trim()
      : undefined;
  if (actual !== expected) {
    throw new Error(
      `Failed to verify persisted ide2Bin in ${prefPath} (expected ${expected ?? "(unset)"}, found ${actual ?? "(unset)"}).`,
    );
  }
  return { prefPath, ide2Bin: actual };
}
