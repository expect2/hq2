import { spawn, type ChildProcess } from "node:child_process";
import type {
  ContextUsage,
  PendingInteraction,
  PermissionDecision,
  PlanStep,
  QuotaSignal,
  SessionPlanState,
  SlashCommandInfo,
  ToolDiffLine,
  ToolDiffPreview,
  UserMessageSource,
} from "../../shared/protocol.js";
import type { ProtocolTransportKind } from "../harnesses/types.js";

export type SpawnProcessFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe" | "ignore", "pipe", "pipe"];
    detached?: boolean;
  },
) => ChildProcess;

export interface InteractionResponsePayload {
  optionId?: string;
  decision?: PermissionDecision;
  comment?: string;
  answers?: Record<string, string[]>;
}

export interface ProtocolDriverCallbacks {
  onSessionId(harnessSessionId: string): void;
  onModel(model: string): void;
  onActiveAction(label: string | undefined): void;
  onThinkingDelta(delta: string): void;
  onThinkingComplete(text: string, durationMs?: number): void;
  onAssistantDelta(delta: string): void;
  onAssistantMessage(text: string): void;
  onToolStart(params: {
    callId?: string;
    name: string;
    input?: unknown;
    target?: string;
    subagent?: { role?: string; description?: string; toolCount?: number };
  }): void;
  onToolOutputDelta(callId: string, chunk: string): void;
  onToolResult(params: {
    callId?: string;
    output?: unknown;
    exitCode?: number;
    isError?: boolean;
    diff?: ToolDiffPreview;
  }): void;
  onPlanUpdate(plan: SessionPlanState): void;
  onContextUsage(usage: ContextUsage): void;
  onCompaction(info: { preTokens?: number; postTokens?: number; trigger?: string }): void;
  onCommandsDiscovered(commands: SlashCommandInfo[]): void;
  onInteractionRequest(interaction: PendingInteraction, toolInput?: Record<string, unknown>): void;
  onInteractionResolved(
    interactionId: string,
    status: "approved" | "denied" | "withdrawn",
    comment?: string,
  ): void;
  onTurnCompleted(meta?: {
    durationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    model?: string;
    interrupted?: boolean;
    /**
     * The harness ended the turn early for a reason the human must see (a cancelled or denied
     * approval, a refusal, a turn limit). The turn is not reported as completed; the session waits
     * for the human with this plain-language reason.
     */
    needsAttention?: string;
  }): void;
  onError(
    message: string,
    options?: { fatal?: boolean; headlessPermissionDenied?: string; steerFailure?: boolean },
  ): void;
  onQuotaSignal?(signal: QuotaSignal): void;
  /** Called if an accepted overlapping steer request is asynchronously refused as busy while the original run continues or just completed. */
  onSteerRejected?(
    prompt: string,
    reason: string,
    source?: UserMessageSource,
    steerSeq?: number,
  ): void;
  onNotice(message: string): void;
  onProcessExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrLines: string[],
  ): void;
}

export interface StartTurnOptions {
  /**
   * Synchronous hook invoked AFTER session/thread/process setup has succeeded and IMMEDIATELY
   * BEFORE the prompt RPC/frame is written to the child process stdin. Used to persist a
   * write-ahead `"submitting"` receipt so abrupt daemon termination (`SIGKILL`) after the wire
   * write never replays the prompt onto another agent.
   */
  onBeforePromptWrite?: () => void;
}

export interface ProtocolDriver {
  readonly transport: ProtocolTransportKind;
  readonly persistent: boolean;
  readonly supportsInterrupt: boolean;
  readonly supportsSteer: boolean;
  isAlive(): boolean;
  startTurn(prompt: string, opts?: StartTurnOptions): Promise<void>;
  /**
   * Attempts native in-place steering.
   * Returns `true` if accepted, `false` if unavailable/busy (caller should queue),
   * `{ rejected: true, error? }` if the driver already rejected the correction with a
   * non-overlap error (caller must NOT queue and must NOT emit a success notice), or
   * `{ uncertain: true, error? }` if the steer frame/RPC was already written to stdin
   * before the transport dropped/timed out (caller must NOT queue a duplicate).
   */
  steerTurn?(
    prompt: string,
    source?: UserMessageSource,
    steerSeq?: number,
    opts?: StartTurnOptions,
  ): Promise<boolean | { rejected: true; error?: string } | { uncertain: true; error?: string }>;
  interruptTurn?(options?: { withdrawBackgroundRequests?: boolean }): Promise<boolean>;
  respondInteraction(
    interactionId: string,
    response: InteractionResponsePayload,
  ): boolean;
  stop(force?: boolean): Promise<void>;
}

const PRE_PROMPT_FAILURE_SYMBOL = Symbol.for("hq2.protocol.prePromptFailure");

/**
 * Marks an error as a definite pre-prompt failure thrown BEFORE any prompt frame/RPC
 * was written to the child process stdin (e.g. handshake/auth/thread creation refusal or
 * closed transport before writing). Only marked failures are safe for automatic retry;
 * unmarked failures after prompt submission are treated as `"uncertain"`.
 */
export function markPrePromptFailure(err: unknown): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  (error as Error & { [PRE_PROMPT_FAILURE_SYMBOL]?: boolean })[PRE_PROMPT_FAILURE_SYMBOL] = true;
  return error;
}

export function isPrePromptFailure(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      (err as { [PRE_PROMPT_FAILURE_SYMBOL]?: unknown })[PRE_PROMPT_FAILURE_SYMBOL] === true,
  );
}

export function defaultSpawnProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe" | "ignore", "pipe", "pipe"];
    detached?: boolean;
  },
): ChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
    detached: options.detached ?? process.platform !== "win32",
  });
}

/**
 * Reaps the entire spawned process group (`-pid` on POSIX) so descendant MCP servers,
 * test runners, and dev servers never leak as zombies when a protocol session stops.
 */
export function killProcessTree(
  child: ChildProcess | null | undefined,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  if (!child) return;
  const pid = child.pid;
  if (pid && pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process may not be a group leader (e.g. unit-test mock or already exited); fall back below.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore already-exited child
  }
}

/**
 * Extracts a structured `SessionPlanState` from Claude `TodoWrite` / Codex `update_plan` tool inputs.
 */
export function extractPlanFromToolInput(
  toolName: string,
  input: unknown,
): SessionPlanState | null {
  const lower = toolName.toLowerCase();
  if (
    lower !== "todowrite" &&
    lower !== "update_plan" &&
    lower !== "update_steps" &&
    lower !== "plan"
  ) {
    return null;
  }
  if (!input || typeof input !== "object") return null;
  const rec = input as Record<string, unknown>;
  const rawList = Array.isArray(rec.todos)
    ? rec.todos
    : Array.isArray(rec.plan)
      ? rec.plan
      : Array.isArray(rec.steps)
        ? rec.steps
        : null;
  if (!rawList || rawList.length === 0) return null;

  const steps: PlanStep[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const text =
      (typeof row.content === "string" && row.content.trim()) ||
      (typeof row.step === "string" && row.step.trim()) ||
      (typeof row.title === "string" && row.title.trim()) ||
      (typeof row.activeForm === "string" && row.activeForm.trim()) ||
      "";
    if (!text) continue;
    const rawStatus = typeof row.status === "string" ? row.status.toLowerCase() : "pending";
    const status: PlanStep["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "active"
          ? "in_progress"
          : "pending";
    steps.push({ step: text, status });
  }
  if (steps.length === 0) return null;
  const explanation = typeof rec.explanation === "string" ? rec.explanation.trim() : undefined;
  return {
    explanation: explanation || undefined,
    steps,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Parses a unified diff string (e.g. from Codex `FileUpdateChange.diff`) into `ToolDiffPreview`.
 */
export function parseUnifiedDiffPreview(diffText: string): ToolDiffPreview | undefined {
  if (!diffText || !diffText.trim()) return undefined;
  const lines: ToolDiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const raw of diffText.replace(/\r\n/g, "\n").split("\n")) {
    if (
      raw.startsWith("diff --git ") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("@@ ")
    ) {
      continue;
    }
    if (raw.startsWith("+")) {
      added += 1;
      lines.push({ kind: "add", text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      removed += 1;
      lines.push({ kind: "del", text: raw.slice(1) });
    } else if (raw.startsWith(" ")) {
      lines.push({ kind: "ctx", text: raw.slice(1) });
    }
  }
  if (added === 0 && removed === 0) return undefined;
  return { added, removed, lines: lines.slice(0, 60) };
}

export function estimateModelContextWindow(model?: string): number | undefined {
  if (!model) return undefined;
  const lower = model.toLowerCase();
  if (lower.includes("claude")) return 200_000;
  if (lower.includes("gemini")) return 1_000_000;
  if (lower.includes("gpt-5") || lower.includes("codex") || lower.includes("o3") || lower.includes("o4")) {
    return 200_000;
  }
  if (lower.includes("grok")) return 131_072;
  return undefined;
}

/**
 * Extracts structured `{ filePath, oldText?, newText }` from a file-edit permission request
 * (`Edit`, `Write`, `MultiEdit`, `edit_file`, `write_file`, etc.) so `RequestReviewDialog`
 * can open a read-only proposed-edit diff in ide2 (Step 4, review 616).
 * Returns `undefined` for non-edit tools (e.g. `Bash`, `Read`, web fetches).
 */
export function extractProposedEditFromToolInput(
  toolName: string,
  input: unknown,
): PendingInteraction["proposedEdit"] | undefined {
  if (!input || typeof input !== "object") return undefined;
  const rec = input as Record<string, unknown>;
  const lowerTool = toolName.toLowerCase();
  if (
    lowerTool.includes("bash") ||
    lowerTool.includes("shell") ||
    lowerTool.includes("command") ||
    lowerTool === "read" ||
    lowerTool === "read_file"
  ) {
    return undefined;
  }

  const filePath =
    (typeof rec.file_path === "string" && rec.file_path.trim()) ||
    (typeof rec.path === "string" && rec.path.trim()) ||
    (typeof rec.Path === "string" && rec.Path.trim()) ||
    "";
  if (!filePath) return undefined;

  const directNew =
    typeof rec.new_string === "string"
      ? rec.new_string
      : typeof rec.newText === "string"
        ? rec.newText
        : typeof rec.replacement === "string"
          ? rec.replacement
          : typeof rec.Replacement === "string"
            ? rec.Replacement
            : typeof rec.content === "string"
              ? rec.content
              : typeof rec.Content === "string"
                ? rec.Content
                : undefined;

  const directOld =
    typeof rec.old_string === "string"
      ? rec.old_string
      : typeof rec.oldText === "string"
        ? rec.oldText
        : typeof rec.Target === "string"
          ? rec.Target
          : typeof rec.original === "string"
            ? rec.original
            : undefined;

  const topReplaceAll = rec.replace_all === true || rec.replaceAll === true;

  if (directNew !== undefined) {
    return {
      filePath,
      ...(directOld !== undefined ? { oldText: directOld } : {}),
      newText: directNew,
      ...(topReplaceAll ? { replaceAll: true } : {}),
    };
  }

  // Handle MultiEdit / batched edits arrays (`edits: [{ old_string, new_string }]` or `{ Target, Replacement }`)
  const edits = Array.isArray(rec.edits)
    ? rec.edits
    : Array.isArray(rec.Edits)
      ? rec.Edits
      : null;
  if (edits && edits.length > 0) {
    const oldParts: string[] = [];
    const newParts: string[] = [];
    const parsedEdits: Array<{ oldText?: string; newText: string; replaceAll?: boolean }> = [];
    let anyReplaceAll = topReplaceAll;
    for (const item of edits) {
      if (!item || typeof item !== "object") {
        // Fail closed — never silently drop an entry from a batched edit
        return undefined;
      }
      const e = item as Record<string, unknown>;
      const o =
        typeof e.old_string === "string"
          ? e.old_string
          : typeof e.oldText === "string"
            ? e.oldText
            : typeof e.Target === "string"
              ? e.Target
              : undefined;
      const n =
        typeof e.new_string === "string"
          ? e.new_string
          : typeof e.newText === "string"
            ? e.newText
            : typeof e.Replacement === "string"
              ? e.Replacement
              : undefined;
      if (n === undefined) {
        // Fail closed — never silently drop an incomplete entry from a batched edit
        return undefined;
      }
      const itemReplaceAll = topReplaceAll || e.replace_all === true || e.replaceAll === true;
      if (itemReplaceAll) {
        anyReplaceAll = true;
      }
      parsedEdits.push({
        ...(o !== undefined ? { oldText: o } : {}),
        newText: n,
        ...(itemReplaceAll ? { replaceAll: true } : {}),
      });
      oldParts.push(o ?? "");
      newParts.push(n);
    }
    if (parsedEdits.length > 0) {
      return {
        filePath,
        oldText: oldParts.join("\n...\n"),
        newText: newParts.join("\n...\n"),
        ...(anyReplaceAll ? { replaceAll: true } : {}),
        edits: parsedEdits,
      };
    }
  }

  return undefined;
}
