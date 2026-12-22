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
  const existing = readJsonObjectFile(filePath);
  if (!existing) return; // unreadable: leave the user's file alone rather than replace it

  // An older hq2 wrote its commands into a set named "hooks": take out only those, keeping the user's.
  if (existing.hooks !== undefined) {
    const cleaned = withoutHq2Commands(existing.hooks, "agy");
    if (cleaned === undefined) delete existing.hooks;
    else existing.hooks = cleaned;
  }

  // Keep the user's switch on hq2's set (agy documents `enabled: false`), and nothing else of the old set.
  const previous = existing.hq2 && typeof existing.hq2 === "object" ? (existing.hq2 as Record<string, unknown>) : undefined;
  existing.hq2 = {
    ...(previous && "enabled" in previous ? { enabled: previous.enabled } : {}),
    ...buildAgyHq2HookEntry(hq2Bin),
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
}

/**
 * Whether `command` is one hq2 generated: an `hq2` / `hq2.mjs` executable (any path, maybe shell-quoted) called
 * with exactly `internal hook-event --harness <harness> --event <Event>`. A user command that merely mentions
 * those words (an echo, a status message) is not.
 */
export function isHq2HookCommand(command: unknown, harness: string): boolean {
  if (typeof command !== "string") return false;
  const m = /^('(?:[^']|'"'"')*'|"[^"]*"|\S+) internal hook-event --harness ([a-z0-9-]+) --event [A-Za-z]+$/.exec(command.trim());
  if (!m || m[2] !== harness) return false;
  const bin = m[1]!.startsWith("'") ? m[1]!.slice(1, -1).replace(/'"'"'/g, "'") : m[1]!.replace(/^"|"$/g, "");
  return /(^|\/)hq2(\.mjs)?$/.test(bin);
}

function isHq2Handler(handler: unknown, harness: string): boolean {
  return !!handler && typeof handler === "object" && isHq2HookCommand((handler as { command?: unknown }).command, harness);
}

/** The JSON object in `filePath`, `{}` when there is no file, or null when it exists but is not a JSON object. */
function readJsonObjectFile(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `value` without the handlers (`{ command }` objects) that hq2 generated for `harness`, dropping arrays,
 * groups and events left empty by that; undefined when nothing of the user's remains.
 */
function withoutHq2Commands(value: unknown, harness: string): unknown {
  if (Array.isArray(value)) {
    const kept = value.map((v) => withoutHq2Commands(v, harness)).filter((v) => v !== undefined);
    return value.length > 0 && kept.length === 0 ? undefined : kept;
  }
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  if (typeof obj.command === "string") return isHq2HookCommand(obj.command, harness) ? undefined : obj;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(obj)) {
    const next = withoutHq2Commands(child, harness);
    if (next !== undefined) out[key] = next;
  }
  // A group whose handlers all went (only a matcher left), or a set left empty, goes too.
  if ("hooks" in obj && !("hooks" in out)) return undefined;
  return Object.keys(obj).length > 0 && Object.keys(out).length === 0 ? undefined : out;
}


/** `group` without hq2's handlers: dropped when only hq2's were in it, otherwise kept with the rest in order. */
function withoutHq2CodexHandlers(group: unknown): unknown[] {
  if (isHq2Handler(group, "codex")) return [];
  const handlers =
    group && typeof group === "object" && Array.isArray((group as { hooks?: unknown }).hooks)
      ? ((group as { hooks: unknown[] }).hooks)
      : null;
  if (!handlers || !handlers.some((handler) => isHq2Handler(handler, "codex"))) return [group];
  const kept = handlers.filter((handler) => !isHq2Handler(handler, "codex"));
  return kept.length > 0 ? [{ ...(group as Record<string, unknown>), hooks: kept }] : [];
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

  const root = readJsonObjectFile(filePath);
  if (!root) return; // unreadable: leave the user's file alone rather than replace it

  const hooksObj: Record<string, unknown[]> =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? { ...(root.hooks as Record<string, unknown[]>) }
      : {};

  for (const event of events) {
    const command = `${bin} internal hook-event --harness codex --event ${event}`;
    const list = Array.isArray(hooksObj[event]) ? [...hooksObj[event]!] : [];

    // Replace hq2's own handlers for this event (idempotent, whatever path they named), keeping every other
    // handler where it was, including any the user added to the same group as an hq2 handler.
    const filtered = list.flatMap((group) => withoutHq2CodexHandlers(group));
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
