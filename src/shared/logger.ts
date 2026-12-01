import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHq2Paths } from "./paths.js";

export type LogLevel = "info" | "warn" | "error";

export function getTuiLogPath(hq2Home?: string): string {
  return join(getHq2Paths(hq2Home).home, "tui.log");
}

export function getDaemonLogPath(hq2Home?: string): string {
  return getHq2Paths(hq2Home).logPath;
}

export function appendLog(
  filePath: string,
  level: LogLevel,
  scope: string,
  message: string,
): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const ts = new Date().toISOString();
    const clean = message.replace(/\r?\n$/, "");
    appendFileSync(filePath, `${ts} [${level.toUpperCase()}] [${scope}] ${clean}\n`, "utf8");
  } catch {
    // Logging must never crash the daemon or TUI
  }
}

export function readRecentLogLines(filePath: string, maxLines = 100): string[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}
