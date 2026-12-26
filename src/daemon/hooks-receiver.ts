import type { AgentSession, HookEventPayload } from "../shared/protocol.js";

export interface HookApplyResult {
  changed: boolean;
  shouldScheduleWakeupFlush: boolean;
  sessionEnded: boolean;
}

/**
 * Pure state-transition handler for native harness lifecycle hooks
 * (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`,
 * `PermissionDenied`, `PostToolUse`, `Stop`, `SessionEnd`).
 */
export function applyHookEventToSession(
  session: AgentSession,
  payload: HookEventPayload,
  nowIso = new Date().toISOString(),
): HookApplyResult {
  let changed = false;
  let shouldScheduleWakeupFlush = false;
  let sessionEnded = false;

  if (payload.harnessSessionId && payload.harnessSessionId !== session.harnessSessionId) {
    session.harnessSessionId = payload.harnessSessionId;
    changed = true;
  }

  const prevStatus = session.status;
  const prevDetail = session.statusDetail;

  const ts = payload.timestamp ?? nowIso;

  switch (payload.event) {
    case "SessionStart": {
      if (session.status === "stopped" || session.status === "crashed" || session.status === "error") {
        session.status = "completed";
      }
      session.statusDetail = undefined;
      break;
    }
    case "UserPromptSubmit":
    case "PreInvocation": {
      session.status = "working";
      session.statusDetail = payload.message?.slice(0, 120) || "Working";
      session.lastMessageAt = ts;
      if (session.harnessSessionId && !session.harnessSessionPersisted) {
        session.harnessSessionPersisted = true;
      }
      changed = true;
      break;
    }
    case "PreToolUse": {
      session.status = "working";
      session.statusDetail = formatToolDetail(payload.toolName, payload.toolInputSummary);
      break;
    }
    case "PermissionRequest":
    case "PermissionDenied": {
      session.status = "waiting_for_input";
      session.statusDetail =
        formatToolDetail(payload.toolName, payload.toolInputSummary) ||
        payload.message?.slice(0, 120) ||
        "Permission required";
      session.lastMessageAt = ts;
      changed = true;
      break;
    }
    case "Notification": {
      const nType = payload.notificationType?.toLowerCase() ?? "";
      if (
        nType === "permission_prompt" ||
        nType === "elicitation_dialog" ||
        nType.includes("permission") ||
        nType.includes("input") ||
        nType.includes("question")
      ) {
        session.status = "waiting_for_input";
        session.statusDetail = payload.message?.slice(0, 120) || "Waiting for input";
        session.lastMessageAt = ts;
        changed = true;
      } else if (nType === "idle_prompt") {
        session.status = "completed";
        session.statusDetail = undefined;
        session.lastMessageAt = ts;
        changed = true;
        if (session.queuedWakeups.length > 0 && session.attachedClients === 0) {
          shouldScheduleWakeupFlush = true;
        }
      }
      break;
    }
    case "PostToolUse": {
      if (session.status === "waiting_for_input") {
        session.status = "working";
      }
      session.statusDetail = payload.toolName ? `Completed ${payload.toolName}` : undefined;
      break;
    }
    case "Stop": {
      session.status = "completed";
      session.statusDetail = undefined;
      session.lastMessageAt = ts;
      if (session.harnessSessionId && !session.harnessSessionPersisted) {
        session.harnessSessionPersisted = true;
      }
      changed = true;
      if (session.queuedWakeups.length > 0 && session.attachedClients === 0) {
        shouldScheduleWakeupFlush = true;
      }
      break;
    }
    case "SessionEnd": {
      sessionEnded = true;
      if (session.desiredState === "stopped") {
        session.status = "stopped";
      }
      break;
    }
  }

  if (session.status !== prevStatus || session.statusDetail !== prevDetail) {
    changed = true;
  }
  if (changed) {
    session.lastActivityAt = ts;
  }

  return { changed, shouldScheduleWakeupFlush, sessionEnded };
}

function formatToolDetail(toolName?: string, summary?: string): string | undefined {
  if (summary && summary.trim()) return summary.trim().slice(0, 140);
  if (toolName && toolName.trim()) return `Running ${toolName.trim()}`;
  return undefined;
}

/**
 * High-confidence interactive dialog patterns (folder trust, permission prompt,
 * or AskUserQuestion dialog chrome) checked ONLY against the bottom lines of the pane,
 * and NEVER when the harness's normal idle input bar is visible at the bottom.
 */
const WAITING_INPUT_DIALOG_PATTERNS: RegExp[] = [
  /Yes,\s+I\s+trust\s+this\s+folder/i,
  /Quick\s+safety\s+check.*trust/i,
  /Yes,\s+proceed\s+y\b/i,
  /Enter to confirm\s*·\s*Esc to cancel/i,
  /Enter to select\s*·.*(?:Esc|Tab)/i,
  /Do you want to (?:proceed|run|allow|make this edit)\??\s*$/im,
  /Yes,\s+allow\s+(?:once|always|for this session)/i,
  /Press\s+1\s+to\s+allow|^\s*[❯>]\s*1\.\s+Yes/im,
  /^\s*Permission\s+required\b/im,
  /Approve\s+(?:command|execution|edit|tool)\s*[:?]/i,
];

const WORKING_PANE_PATTERNS: RegExp[] = [
  /esc to interrupt/i,
  /esc to cancel/i,
  /ctrl\+c to interrupt/i,
  /ctrl\+c to cancel/i,
  /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✳✶✻✽✢]\s+\S+.*(?:…|\.\.\.)/,
  /^\s*(?:Thinking|Working|Running|Searching|Reading|Editing|Planning)(?:…|\.\.\.)/i,
  // Grok CLI: the boxed `❯` prompt stays on screen during a turn, so only the
  // running chrome tells a live turn apart. The footer gains `Ctrl+c:cancel`
  // and the activity line ends in `[stop]` until the turn ends; a blocking
  // wait shows `◎ … send a message to interrupt`.
  /\bCtrl\+c:cancel\b/i,
  /\[stop\]\s*$/m,
  /^◎\s.*send a message to interrupt/m,
];

const COMPLETED_IDLE_BAR_PATTERNS: RegExp[] = [
  // Claude Code idle input / status bar
  /^[❯]\s*$/,
  /auto mode on \(shift\+tab to cycle\)|bypass permissions on/i,
  // Codex CLI idle input / status bar
  /^›\s*(?:Ask Codex to do anything)?\s*$/i,
  /←\s*for agents\s*·\s*\?\s*for shortcuts/i,
  /\bgpt-[0-9a-z.-]+\s+(?:low|medium|high|xhigh)\s*·\s*[~\/]/i,
  // Antigravity (`agy`) idle input / status bar
  /^>\s*(?:Auto mode:.*)?$/i,
  /^\?\s*for shortcuts\b/i,
  // Grok CLI idle footer: exactly these two keys. A running turn adds
  // `Ctrl+c:cancel`, and a blocking card shows its own keys instead.
  /^Shift\+Tab:mode\s*│\s*Ctrl\+x:shortcuts$/i,
  // Generic completed prompts
  /^Type a message|^Ask anything|^Send a message/i,
];

function getCleanTailLines(paneOutput: string, maxLines: number): string[] {
  const plain = paneOutput.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  return plain
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[─━═\-]{6,}$/.test(l))
    .slice(-maxLines);
}

/**
 * Fallback detector for interactive permission, trust, or question dialogs on a live tmux pane.
 * Rejects false positives when the harness's normal idle input bar is visible at the bottom.
 */
export function detectPermissionPromptFromPane(paneOutput: string): {
  detected: boolean;
  summary?: string;
} {
  const bottom = getCleanTailLines(paneOutput, 8);
  const bottomJoined = bottom.join("\n");

  // If the normal idle input bar is at the very bottom (last 4 lines), no blocking modal is open!
  const veryBottom = bottom.slice(-4);
  if (veryBottom.some((l) => COMPLETED_IDLE_BAR_PATTERNS.some((re) => re.test(l)))) {
    return { detected: false };
  }

  // Codex's approval picker also contains "esc to cancel", a working-state
  // signal on its own. Check the numbered choices and active picker footer first.
  if (
    /^Press enter to confirm or esc to cancel\b/i.test(bottom.at(-1) ?? "") &&
    bottom.some((line) => /^(?:›\s*)?\d+\.\s+Yes,\s/i.test(line))
  ) {
    const detail = bottom.slice().reverse().find((line) => /^\$\s+|^(?:Would you like|Do you want)\b/i.test(line));
    return { detected: true, summary: detail?.slice(0, 120) ?? "Waiting for approval" };
  }

  for (const re of WAITING_INPUT_DIALOG_PATTERNS) {
    if (re.test(bottomJoined)) {
      const cmdLine =
        bottom.find((l) => /^(?:\$|Bash|Run|Command|Tool)\b/i.test(l)) ??
        bottom.find((l) => re.test(l)) ??
        "Waiting for input";
      return {
        detected: true,
        summary: cmdLine.slice(0, 120),
      };
    }
  }
  return { detected: false };
}

/**
 * Infers the live interactive status from the bottom lines of a captured tmux pane:
 * - `waiting_for_input`: blocked on permission, folder trust, or interactive question dialog
 * - `working`: actively streaming / running tools (`esc to interrupt`, `esc to cancel`, spinner)
 * - `completed`: calm at harness input prompt (`❯`, `› Ask Codex...`, `> Auto mode:...`)
 */
export function inferSessionStateFromPane(paneOutput: string): {
  status: "waiting_for_input" | "working" | "completed" | "unknown";
  detail?: string;
} {
  const tail = getCleanTailLines(paneOutput, 10);
  const joined = tail.join("\n");

  // 1. Blocking permission / trust / question dialog (auto-suppressed if idle bar is at bottom)
  const perm = detectPermissionPromptFromPane(paneOutput);
  if (perm.detected) {
    return { status: "waiting_for_input", detail: perm.summary };
  }

  // 2. Active working chrome takes precedence over bottom `? for shortcuts` footer
  for (const re of WORKING_PANE_PATTERNS) {
    if (re.test(joined)) {
      return { status: "working" };
    }
  }

  // 3. Normal idle input bar at bottom -> completed
  const bottom = tail.slice(-5);
  if (bottom.some((line) => COMPLETED_IDLE_BAR_PATTERNS.some((re) => re.test(line)))) {
    return { status: "completed" };
  }

  return { status: "unknown" };
}

/**
 * Extracts the active LLM model name displayed in a harness's TUI footer or stream tail
 * (e.g. `Gemini 4 Neon`, `GPT-6.2-Astra`, `Opus 4.6`, `claude-opus-5-5`).
 */
export function inferModelFromPane(paneText: string, harness: string): string | undefined {
  if (!paneText) return undefined;
  // Strip ANSI escape sequences
  const clean = paneText.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return undefined;

  const bottom = lines.slice(-8).reverse();
  for (const line of bottom) {
    if (harness === "agy") {
      // e.g. "? for shortcuts   auto · Gemini 4 Neon · high"
      const m = line.match(
        /(?:·|•)\s*([A-Za-z][A-Za-z0-9 .-]{2,36}?)\s*(?:·|•)\s*(?:low|medium|high|max|minimal|off|auto)\b/i,
      );
      if (m?.[1]) return m[1].trim();
    }
    if (harness === "codex") {
      // e.g. "GPT-6.2-Astra medium · ~/git/expect2-ide"
      const m = line.match(
        /^([A-Za-z][A-Za-z0-9._-]{2,36})\s+(?:low|medium|high|xhigh|minimal)\s*(?:·|•)/i,
      );
      if (m?.[1]) return m[1].trim();
    }
    if (harness === "claude") {
      const m = line.match(
        /\b((?:claude-)?(?:opus|sonnet|haiku|fable)[-\s]+[0-9]+(?:[.-][0-9]+)?(?:\s*\([^)]+\))?)\b/i,
      );
      if (m?.[1]) return m[1].replace(/\s*\([^)]+\)/g, "").trim();
    }
    if (harness === "grok") {
      const m = line.match(/\b(grok-[a-z0-9.-]+)\b/i);
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

/**
 * Normalizes raw stdin JSON piped from `claude`, `agy`, `grok`, or `codex` hook invocations
 * into a clean `HookEventPayload`.
 */
export function parseRawHookStdin(params: {
  hq2SessionId: string;
  harness: string;
  event: HookEventPayload["event"];
  stdinText: string;
}): HookEventPayload {
  let parsed: Record<string, unknown> = {};
  const trimmed = params.stdinText.trim();
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  const harnessSessionId =
    pickString(parsed.session_id) ??
    pickString(parsed.sessionId) ??
    pickString(parsed.conversation_id) ??
    pickString(parsed.conversationId) ??
    pickString(parsed.thread_id) ??
    pickString(parsed.threadId);

  const toolName = pickString(parsed.tool_name) ?? pickString(parsed.toolName) ?? pickString(parsed.tool);
  const toolInput = parsed.tool_input ?? parsed.toolInput ?? parsed.input;
  let toolInputPath: string | undefined;
  let toolCommand = pickString(parsed.command);
  let toolInputSummary = toolCommand ?? pickString(parsed.summary);
  if (toolInput && typeof toolInput === "object") {
    const ti = toolInput as Record<string, unknown>;
    toolCommand = toolCommand ?? pickString(ti.command) ?? pickString(ti.CommandLine);
    toolInputPath = pickString(ti.file_path) ?? pickString(ti.path) ?? pickString(ti.Path);
    if (!toolInputSummary) {
      toolInputSummary = toolCommand ?? toolInputPath;
    }
  }
  if (!toolInputSummary && typeof toolInput === "string") {
    toolInputSummary = toolInput.slice(0, 120);
  }

  const message =
    pickString(parsed.prompt) ?? pickString(parsed.message) ?? pickString(parsed.reason);
  const notificationType =
    pickString(parsed.notification_type) ?? pickString(parsed.notificationType);

  return {
    hq2SessionId: params.hq2SessionId,
    harness: params.harness,
    event: params.event,
    harnessSessionId,
    notificationType,
    toolName,
    toolInputSummary,
    toolInputPath,
    toolCommand,
    message,
    timestamp: new Date().toISOString(),
  };
}

function pickString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}
