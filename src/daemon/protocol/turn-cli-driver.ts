import type { ChildProcess } from "node:child_process";
import type { ProtocolTransportKind } from "../harnesses/types.js";
import {
  extractPlanFromToolInput,
  killProcessTree,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
} from "./types.js";
import { detectQuotaSignalFromText } from "../quota.js";

export interface TurnCliDriverOptions {
  transport: "turn-agy-stream-json" | "turn-codex-exec-json" | "turn-grok-stream-json";
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnProcess: SpawnProcessFn;
  callbacks: ProtocolDriverCallbacks;
}

/**
 * One-shot per-turn NDJSON CLI driver (used for Grok `streaming-json`, and retained
 * as a clean fallback driver for legacy `turn-agy-stream-json` / `turn-codex-exec-json`).
 */
export class TurnCliDriver implements ProtocolDriver {
  readonly transport: ProtocolTransportKind;
  readonly persistent = false;
  readonly supportsInterrupt = true;
  readonly supportsSteer = false;

  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private stderrBuf = "";
  private readonly stderrLines: string[] = [];
  private readonly renderedItemIds = new Set<string>();
  private streamedTextInTurn = false;
  private turnAssistantText = "";
  private turnStartedMs = 0;
  private currentModel: string | undefined;
  private stopping = false;
  private interrupted = false;

  constructor(private readonly opts: TurnCliDriverOptions) {
    this.transport = opts.transport;
  }

  isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async startTurn(_prompt: string): Promise<void> {
    const [bin, ...args] = this.opts.argv;
    if (!bin) throw new Error(`Turn driver (${this.transport}) requires a binary in argv`);

    this.stopping = false;
    this.interrupted = false;
    this.stdoutBuf = "";
    this.stderrBuf = "";
    this.stderrLines.length = 0;
    this.renderedItemIds.clear();
    this.streamedTextInTurn = false;
    this.turnAssistantText = "";
    this.turnStartedMs = Date.now();
    this.opts.callbacks.onActiveAction("Thinking");

    const child = this.opts.spawnProcess(bin, args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = this.stderrBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stderrBuf.slice(0, nl).trim();
        this.stderrBuf = this.stderrBuf.slice(nl + 1);
        if (line) this.handleStderrLine(line);
        nl = this.stderrBuf.indexOf("\n");
      }
    });

    child.on("close", (code, signal) => {
      if (this.stdoutBuf.trim()) {
        this.handleLine(this.stdoutBuf.trim());
        this.stdoutBuf = "";
      }
      if (this.stderrBuf.trim()) {
        this.handleStderrLine(this.stderrBuf.trim());
        this.stderrBuf = "";
      }
      this.child = null;
      if (this.interrupted) {
        this.opts.callbacks.onTurnCompleted({
          durationMs: Math.max(0, Date.now() - this.turnStartedMs),
          interrupted: true,
        });
        return;
      }
      if (!this.stopping) {
        this.opts.callbacks.onProcessExit(code, signal, [...this.stderrLines]);
      }
    });

    child.on("error", (err) => {
      this.opts.callbacks.onError(err.message);
    });
  }

  async interruptTurn(): Promise<boolean> {
    if (!this.child) return false;
    this.interrupted = true;
    killProcessTree(this.child, "SIGINT");
    return true;
  }

  respondInteraction(
    _interactionId: string,
    _response: InteractionResponsePayload,
  ): boolean {
    return false;
  }

  async stop(force = false): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    killProcessTree(child, force ? "SIGKILL" : "SIGTERM");
    this.child = null;
  }

  private handleStderrLine(line: string): void {
    this.stderrLines.push(line);
    if (this.stderrLines.length > 40) this.stderrLines.shift();

    const bgMatch = /waiting for\s+(\d+)\s+background task/i.exec(line);
    if (bgMatch?.[1]) {
      const count = Number.parseInt(bgMatch[1], 10);
      const label = `Waiting for ${count} background task${count === 1 ? "" : "s"}`;
      this.opts.callbacks.onActiveAction(label);
      return;
    }

    const permDeniedMatch =
      /no output produced\s*[—–-]\s*a tool required the\s+"([^"]+)"\s+permission/i.exec(line) ??
      /tool required the\s+"([^"]+)"\s+permission/i.exec(line) ??
      /permission(?:\s+was)?\s+denied\s+(?:for|on)\s+(.+?)(?:\.|$)/i.exec(line);
    if (permDeniedMatch?.[1]) {
      const deniedPerm = permDeniedMatch[1].trim();
      this.opts.callbacks.onError(
        `Tool required "${deniedPerm}" permission which was auto-denied in headless mode — press [Esc → t] to approve in native CLI.`,
        { headlessPermissionDenied: deniedPerm },
      );
      return;
    }

    const harness =
      this.opts.transport === "turn-agy-stream-json"
        ? "agy"
        : this.opts.transport === "turn-codex-exec-json"
          ? "codex"
          : "grok";
    const quotaSignal = detectQuotaSignalFromText(harness, line);
    if (quotaSignal) {
      this.opts.callbacks.onQuotaSignal?.(quotaSignal);
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith("{")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (this.opts.transport === "turn-agy-stream-json") {
      this.handleAgyEvent(obj);
    } else if (this.opts.transport === "turn-codex-exec-json") {
      this.handleCodexEvent(obj);
    } else if (this.opts.transport === "turn-grok-stream-json") {
      this.handleGrokEvent(obj);
    }
  }

  private handleAgyEvent(obj: Record<string, unknown>): void {
    const event = typeof obj.event === "string" ? obj.event : "";
    const convId =
      (typeof obj.conversation_id === "string" && obj.conversation_id) ||
      (typeof (obj.step_update as Record<string, unknown> | undefined)?.conversation_id === "string" &&
        ((obj.step_update as Record<string, unknown>).conversation_id as string)) ||
      (typeof (obj.result as Record<string, unknown> | undefined)?.conversation_id === "string" &&
        ((obj.result as Record<string, unknown>).conversation_id as string)) ||
      "";
    if (convId) this.opts.callbacks.onSessionId(convId);

    const agyModel =
      (typeof obj.model === "string" && obj.model.trim()) ||
      (typeof (obj.result as Record<string, unknown> | undefined)?.model === "string" &&
        ((obj.result as Record<string, unknown>).model as string).trim()) ||
      "";
    if (agyModel) {
      this.currentModel = agyModel;
      this.opts.callbacks.onModel(agyModel);
    }

    if (event === "step_update") {
      const su = obj.step_update as Record<string, unknown> | undefined;
      if (!su) return;
      const stepType = typeof su.step_type === "string" ? su.step_type : "";
      const stepTypeLower = stepType.toLowerCase();
      if (typeof su.thinking_delta === "string" && su.thinking_delta.length > 0) {
        this.opts.callbacks.onThinkingDelta(su.thinking_delta);
      } else if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
        this.streamedTextInTurn = true;
        if (this.turnAssistantText.length < 1024) this.turnAssistantText += su.text_delta;
        this.opts.callbacks.onAssistantDelta(su.text_delta);
      } else if (
        stepType &&
        stepTypeLower !== "user_input" &&
        stepTypeLower !== "agent_response" &&
        stepTypeLower !== "system_message"
      ) {
        const key = `agy:${String(su.step_index ?? stepType)}:${stepType}`;
        const rawToolName = typeof su.tool_name === "string" ? su.tool_name : stepType;
        const rawInput = su.tool_input ?? su.args ?? su.arguments ?? su.input ?? su.metadata;
        if (!this.renderedItemIds.has(key)) {
          this.renderedItemIds.add(key);
          const plan = extractPlanFromToolInput(rawToolName, rawInput);
          if (plan) this.opts.callbacks.onPlanUpdate(plan);
          this.opts.callbacks.onToolStart({
            callId: key,
            name: rawToolName,
            input: rawInput,
          });
        }
        const statusUpper = typeof su.status === "string" ? su.status.toUpperCase() : "";
        const isDone =
          statusUpper === "DONE" ||
          statusUpper === "COMPLETED" ||
          statusUpper === "SUCCESS" ||
          statusUpper === "SUCCEEDED";
        const isError =
          statusUpper === "ERROR" ||
          statusUpper === "FAILED" ||
          statusUpper === "CANCELED" ||
          statusUpper === "CANCELLED";
        if (su.output !== undefined || su.result !== undefined || isDone || isError) {
          this.opts.callbacks.onToolResult({
            callId: key,
            output: su.output ?? su.result ?? "",
            isError,
          });
        }
      }
      return;
    }

    if (event === "result") {
      const res = obj.result as Record<string, unknown> | undefined;
      const status = typeof res?.status === "string" ? res.status.toUpperCase() : "SUCCESS";
      if (status === "ERROR") {
        const errMsg =
          typeof res?.error === "string" && res.error ? res.error : "Antigravity turn failed";
        const quotaSignal = detectQuotaSignalFromText("agy", errMsg);
        if (quotaSignal) {
          this.opts.callbacks.onQuotaSignal?.(quotaSignal);
        } else {
          this.opts.callbacks.onError(errMsg);
        }
        return;
      }
      const response = typeof res?.response === "string" ? res.response.trim() : "";
      if (response && !this.streamedTextInTurn) {
        this.streamedTextInTurn = true;
        this.turnAssistantText = response;
        this.opts.callbacks.onAssistantMessage(response);
      }
      if (this.renderedItemIds.size === 0 && this.turnAssistantText.trim()) {
        const quotaSignal = detectQuotaSignalFromText("agy", this.turnAssistantText, {
          fromAssistantText: true,
        });
        if (quotaSignal) {
          this.opts.callbacks.onQuotaSignal?.(quotaSignal);
        }
      }
      const durSec = typeof res?.duration_seconds === "number" ? res.duration_seconds : undefined;
      this.opts.callbacks.onTurnCompleted({
        durationMs: durSec !== undefined ? Math.round(durSec * 1000) : undefined,
        model: this.currentModel,
      });
    }
  }

  private handleCodexEvent(obj: Record<string, unknown>): void {
    const type = typeof obj.type === "string" ? obj.type : "";
    if (typeof obj.model === "string" && obj.model.trim()) {
      this.currentModel = obj.model.trim();
      this.opts.callbacks.onModel(this.currentModel);
    }
    if (type === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id.trim()) {
      this.opts.callbacks.onSessionId(obj.thread_id.trim());
      return;
    }
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = obj.item as Record<string, unknown> | undefined;
      if (!item) return;
      const itemId = typeof item.id === "string" ? item.id : "";
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "agent_message" && type === "item.completed" && typeof item.text === "string") {
        if (itemId && this.renderedItemIds.has(itemId)) return;
        if (itemId) this.renderedItemIds.add(itemId);
        this.streamedTextInTurn = true;
        this.opts.callbacks.onAssistantMessage(item.text.trim());
      } else if (itemType === "command_execution") {
        const key = itemId || `cmd:${String(item.command ?? "")}`;
        const cmd = typeof item.command === "string" ? item.command : "";
        if (!this.renderedItemIds.has(key)) {
          this.renderedItemIds.add(key);
          this.opts.callbacks.onToolStart({ callId: key, name: "Bash", input: { command: cmd } });
        }
        if (type === "item.completed") {
          const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
          this.opts.callbacks.onToolResult({
            callId: key,
            output: item.aggregated_output ?? item.output ?? "",
            exitCode,
            isError: item.status === "failed" || (exitCode !== undefined && exitCode !== 0),
          });
        }
      } else if (itemType === "file_change" && type === "item.completed") {
        if (itemId && this.renderedItemIds.has(itemId)) return;
        if (itemId) this.renderedItemIds.add(itemId);
        const changes = Array.isArray(item.changes)
          ? (item.changes as Array<{ path?: string; kind?: string }>)
          : [];
        const paths = changes.map((c) => c.path).filter(Boolean).join(", ");
        this.opts.callbacks.onToolStart({ callId: itemId || undefined, name: "Edit", input: { path: paths } });
        this.opts.callbacks.onToolResult({
          callId: itemId || undefined,
          output: changes.map((c) => `${c.kind ?? "update"} ${c.path ?? ""}`.trim()).join("\n"),
          isError: item.status === "failed",
        });
      } else if (itemType === "reasoning" && type === "item.completed" && typeof item.text === "string") {
        if (itemId && this.renderedItemIds.has(itemId)) return;
        if (itemId) this.renderedItemIds.add(itemId);
        this.opts.callbacks.onThinkingComplete(item.text.trim());
      } else if (itemType === "error" && typeof item.message === "string") {
        if (!/clamping .* hook timeout/i.test(item.message)) {
          this.opts.callbacks.onError(item.message.trim());
        }
      }
      return;
    }

    if (type === "turn.completed") {
      const usage = obj.usage as Record<string, unknown> | undefined;
      this.opts.callbacks.onTurnCompleted({
        durationMs: Math.max(0, Date.now() - this.turnStartedMs),
        inputTokens: typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined,
        outputTokens: typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined,
        model: this.currentModel,
      });
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const errMsg =
        typeof obj.message === "string"
          ? obj.message
          : typeof (obj.error as Record<string, unknown> | undefined)?.message === "string"
            ? ((obj.error as Record<string, unknown>).message as string)
            : "Codex turn failed";
      const quotaSignal = detectQuotaSignalFromText("codex", errMsg);
      if (quotaSignal) {
        this.opts.callbacks.onQuotaSignal?.(quotaSignal);
      } else {
        this.opts.callbacks.onError(errMsg);
      }
    }
  }

  private handleGrokEvent(obj: Record<string, unknown>): void {
    const type = typeof obj.type === "string" ? obj.type : "";
    if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
      this.opts.callbacks.onSessionId(obj.sessionId.trim());
    }
    if (type === "text" && typeof obj.data === "string") {
      this.streamedTextInTurn = true;
      this.opts.callbacks.onAssistantDelta(obj.data);
      return;
    }
    if ((type === "tool_use" || type === "tool_call") && typeof obj.name === "string") {
      const callId = typeof obj.id === "string" ? obj.id : undefined;
      this.opts.callbacks.onToolStart({ callId, name: obj.name, input: obj.input ?? obj.args });
      return;
    }
    if (type === "tool_result") {
      const callId = typeof obj.id === "string" ? obj.id : undefined;
      this.opts.callbacks.onToolResult({
        callId,
        output: obj.output ?? obj.data ?? obj.result,
        isError: obj.is_error === true || obj.error === true,
      });
      return;
    }
    if (type === "error") {
      const errMsg =
        typeof obj.message === "string"
          ? obj.message
          : typeof obj.data === "string"
            ? obj.data
            : "Grok turn failed";
      const quotaSignal = detectQuotaSignalFromText("grok", errMsg);
      if (quotaSignal) {
        this.opts.callbacks.onQuotaSignal?.(quotaSignal);
      } else {
        this.opts.callbacks.onError(errMsg);
      }
      return;
    }
    if (type === "end") {
      this.opts.callbacks.onTurnCompleted({
        durationMs: Math.max(0, Date.now() - this.turnStartedMs),
        model: this.currentModel,
      });
    }
  }
}
