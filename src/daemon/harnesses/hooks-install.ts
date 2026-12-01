import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { shellQuote } from "../tmux.js";

/**
 * Builds Antigravity's real named-hook entry (`"hq2"`), matching `agy-customizations/docs/hooks.md`:
 * - `SessionStart`, `PreInvocation`, `Stop` are flat handler arrays
 * - `PostToolUse` is grouped with `{ matcher: ".*", hooks: [...] }`
 * - Deliberately omits `PreToolUse` so `hq2` never interferes with `agy`'s permission decisions.
 */
export function buildAgyHq2HookEntry(hq2Bin: string): Record<string, unknown> {
  const bin = shellQuote(hq2Bin);
  const cmd = (event: string) => `${bin} internal hook-event --harness agy --event ${event}`;
  return {
    SessionStart: [{ type: "command", command: cmd("SessionStart") }],
    PreInvocation: [{ type: "command", command: cmd("PreInvocation") }],
    PostToolUse: [
      {
        matcher: ".*",
        hooks: [{ type: "command", command: cmd("PostToolUse") }],
      },
    ],
    Stop: [{ type: "command", command: cmd("Stop") }],
  };
}

/**
 * Non-destructively merges `hq2`'s named hook into an Antigravity `hooks.json` file
 * (preserving every other named hook the user or plugins have configured).
 */
export function mergeAgyHooksFile(filePath: string, hq2Bin: string): void {
  let existing: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  // Clean up legacy mistaken top-level "hooks" key if it only contained hq2 commands
  if (existing.hooks && typeof existing.hooks === "object") {
    const rawStr = JSON.stringify(existing.hooks);
    if (rawStr.includes("internal hook-event --harness agy")) {
      delete existing.hooks;
    }
  }

  existing.hq2 = buildAgyHq2HookEntry(hq2Bin);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
}

/**
 * Non-destructively merges `hq2` lifecycle hook entries into `~/.codex/hooks.json`
 * (preserving all existing user hooks such as `iterm2/cc-status`).
 * Commands guard on `HQ2_SESSION_ID` inside `hq2 internal hook-event`, so Codex sessions
 * started outside `hq2` experience zero side effects.
 */
export function mergeCodexHooksFile(filePath: string, hq2Bin: string): void {
  const bin = shellQuote(hq2Bin);
  const events = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "Stop",
    "SessionEnd",
  ];

  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      root = {};
    }
  }

  const hooksObj: Record<string, unknown[]> =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? { ...(root.hooks as Record<string, unknown[]>) }
      : {};

  for (const event of events) {
    const command = `${bin} internal hook-event --harness codex --event ${event}`;
    const list = Array.isArray(hooksObj[event]) ? [...hooksObj[event]!] : [];

    // Replace any existing hq2 hook entry for this event (idempotent), keeping all user entries intact
    const filtered = list.filter((group) => !JSON.stringify(group).includes("internal hook-event --harness codex"));
    filtered.push({
      hooks: [
        {
          type: "command",
          command,
        },
      ],
    });
    hooksObj[event] = filtered;
  }

  root.hooks = hooksObj;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

/**
 * Installs/updates global non-destructive hooks for Codex (`~/.codex/hooks.json`)
 * and Antigravity (`~/.gemini/config/hooks.json`) when their respective config dirs exist.
 */
export function ensureGlobalHarnessHooks(hq2Bin: string, homeDir = homedir()): void {
  try {
    const codexDir = join(homeDir, ".codex");
    if (existsSync(codexDir)) {
      mergeCodexHooksFile(join(codexDir, "hooks.json"), hq2Bin);
    }
  } catch {
    // Non-fatal: pane reconciliation still acts as fallback
  }

  try {
    const geminiDir = join(homeDir, ".gemini");
    if (existsSync(geminiDir)) {
      mergeAgyHooksFile(join(geminiDir, "config", "hooks.json"), hq2Bin);
    }
  } catch {
    // Non-fatal
  }
}
