import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHq2Home } from "../shared/paths.js";

/**
 * Client-local TUI preferences persisted in `<hq2 home>/tui.json` (never sent to `hq2d`).
 */
export interface TuiPrefs {
  theme?: string;
  mouse?: boolean;
  reducedMotion?: boolean;
}

/** Fully-resolved preferences (defaults + file + env overrides). */
export interface ResolvedTuiPrefs {
  theme: string;
  mouse: boolean;
  reducedMotion: boolean;
}

export const DEFAULT_TUI_PREFS: Readonly<ResolvedTuiPrefs> = {
  theme: "obsidian",
  mouse: true,
  reducedMotion: false,
};

export function getTuiPrefsPath(home: string = getHq2Home()): string {
  return join(home, "tui.json");
}

/** Reads only the persisted file (no env overrides). Missing / malformed → `{}`. */
export function readTuiPrefsFile(path: string = getTuiPrefsPath()): TuiPrefs {
  try {
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const raw = parsed as Record<string, unknown>;
    const out: TuiPrefs = {};
    if (typeof raw.theme === "string" && raw.theme.trim()) out.theme = raw.theme.trim();
    if (typeof raw.mouse === "boolean") out.mouse = raw.mouse;
    if (typeof raw.reducedMotion === "boolean") out.reducedMotion = raw.reducedMotion;
    return out;
  } catch {
    return {};
  }
}

function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "") return undefined;
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

/**
 * Loads TUI prefs: defaults ← `tui.json` ← env overrides (`HQ2_THEME`, `HQ2_MOUSE=1|0`,
 * `HQ2_REDUCED_MOTION=1|0`). Pure and synchronous; never throws.
 */
export function loadTuiPrefs(env: NodeJS.ProcessEnv = process.env): ResolvedTuiPrefs {
  const file = readTuiPrefsFile();
  const resolved: ResolvedTuiPrefs = { ...DEFAULT_TUI_PREFS, ...file };
  const envTheme = env.HQ2_THEME?.trim();
  if (envTheme) resolved.theme = envTheme;
  const envMouse = envFlag(env.HQ2_MOUSE);
  if (envMouse !== undefined) resolved.mouse = envMouse;
  const envReduced = envFlag(env.HQ2_REDUCED_MOTION);
  if (envReduced !== undefined) resolved.reducedMotion = envReduced;
  return resolved;
}

/**
 * Merges `partial` into the persisted `tui.json` (env overrides are never written) and returns the
 * new persisted object. Creates the hq2 home directory if needed.
 */
export function saveTuiPrefs(partial: TuiPrefs): TuiPrefs {
  const home = getHq2Home();
  const path = getTuiPrefsPath(home);
  const next: TuiPrefs = { ...readTuiPrefsFile(path) };
  for (const key of ["theme", "mouse", "reducedMotion"] as const) {
    if (partial[key] !== undefined) (next as Record<string, unknown>)[key] = partial[key];
  }
  mkdirSync(home, { recursive: true });
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}
