import type { ChildProcess } from "node:child_process";
import type {
  InteractionOption,
  InteractionQuestion,
  PendingInteraction,
  SlashCommandInfo,
  UserMessageSource,
} from "../../shared/protocol.js";
import {
  estimateModelContextWindow,
  extractPlanFromToolInput,
  extractProposedEditFromToolInput,
  killProcessTree,
  markPrePromptFailure,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
  type StartTurnOptions,
} from "./types.js";
import {
  detectQuotaSignalFromText,
  parseClaudeRateLimitEvents,
} from "../quota.js";
import {
  extractClaudeModelFromCommandText,
  normalizeClaudeModelName,
} from "../harnesses/claude.js";

interface PendingClaudeControl {
  requestId: string;
  toolName: string;
  input?: Record<string, unknown>;
  questions?: ClaudeQuestion[];
}

interface ClaudeQuestion extends InteractionQuestion {
  multiSelect: boolean;
}

function parseClaudeQuestions(input?: Record<string, unknown>): ClaudeQuestion[] {
  if (!Array.isArray(input?.questions)) return [];
  const questions: ClaudeQuestion[] = [];
  for (const raw of input.questions) {
    if (!raw || typeof raw.question !== "string" || !raw.question.trim()) return [];
    questions.push({
      id: `q-${questions.length + 1}`,
      header: typeof raw.header === "string" ? raw.header : undefined,
      question: raw.question,
      multiSelect: raw.multiSelect === true,
      options: Array.isArray(raw.options) ? raw.options.filter(
        (opt: unknown) => opt && typeof opt === "object" && "label" in opt && typeof opt.label === "string",
      ).map((opt: Record<string, unknown>) => ({
        label: opt.label as string,
        description: typeof opt.description === "string" ? opt.description : undefined,
      })) : undefined,
    });
  }
  return questions;
}

export interface ClaudeStreamDriverOptions {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnProcess: SpawnProcessFn;
  callbacks: ProtocolDriverCallbacks;
}

/**
 * Persistent Claude Code `--input-format stream-json --output-format stream-json` driver.
 * Supports bidirectional `control_request` permissions (including deny-with-comment),
 * graceful `interrupt` control requests, `TodoWrite` plan extraction, `compact_boundary`
 * compaction markers, discovered slash commands, and subagent tool metadata.
 */
export class ClaudeStreamDriver implements ProtocolDriver {
  readonly transport = "persistent-claude-stream-json" as const;
  readonly persistent = true;
  readonly supportsInterrupt = true;
  readonly supportsSteer = true;

  private child: ChildProcess | null = null;
  private stdoutBuf = "";
  private stderrBuf = "";
  private readonly stderrLines: string[] = [];
  private readonly pendingControls = new Map<string, PendingClaudeControl>();
  private readonly renderedToolIds = new Set<string>();
  private streamedTextInTurn = false;
  private currentModel: string | undefined;
  private controlSeq = 1;
  private stopping = false;

  constructor(private readonly opts: ClaudeStreamDriverOptions) {}

  isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  private ensureProcess(): void {
    if (this.isAlive()) return;
    const [bin, ...args] = this.opts.argv;
    if (!bin) throw new Error("Claude stream driver requires a binary in argv");

    this.stopping = false;
    this.stdoutBuf = "";
    this.stderrBuf = "";
    this.stderrLines.length = 0;
    this.pendingControls.clear();
    this.renderedToolIds.clear();

    const child = this.opts.spawnProcess(bin, args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ["pipe", "pipe", "pipe"],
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
        if (line) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 40) this.stderrLines.shift();
        }
        nl = this.stderrBuf.indexOf("\n");
      }
    });

    child.on("close", (code, signal) => {
      if (this.stdoutBuf.trim()) {
        this.handleLine(this.stdoutBuf.trim());
        this.stdoutBuf = "";
      }
      if (this.stderrBuf.trim()) {
        this.stderrLines.push(this.stderrBuf.trim());
        this.stderrBuf = "";
      }
      this.pendingControls.clear();
      this.child = null;
      if (!this.stopping) {
        this.opts.callbacks.onProcessExit(code, signal, [...this.stderrLines]);
      }
    });

    child.on("error", (err) => {
      this.opts.callbacks.onError(err.message);
    });
  }

  async startTurn(prompt: string, opts?: StartTurnOptions): Promise<void> {
    try {
      this.ensureProcess();
    } catch (err) {
      throw markPrePromptFailure(err);
    }
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      throw markPrePromptFailure(new Error("Claude stream stdin unavailable"));
    }
    this.streamedTextInTurn = false;
    this.renderedToolIds.clear();
    this.opts.callbacks.onActiveAction("Thinking");

    const frame = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: prompt,
      },
    });
    opts?.onBeforePromptWrite?.();
    this.child.stdin.write(`${frame}\n`);
  }

  /**
   * Steers an active Claude Code run in place by writing a second `user` NDJSON frame to stdin
   * without interrupting or resetting active tool tracking (`renderedToolIds`). Claude delivers
   * the correction to the very next model call after any in-flight tool finishes.
   */
  async steerTurn(
    prompt: string,
    _source?: UserMessageSource,
    _steerSeq?: number,
    opts?: StartTurnOptions,
  ): Promise<boolean | { uncertain: true; error?: string }> {
    if (!this.isAlive() || !this.child?.stdin || this.child.stdin.destroyed) return false;
    if (this.pendingControls.size > 0) return false;
    const frame = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: prompt,
      },
    });
    opts?.onBeforePromptWrite?.();
    try {
      this.child.stdin.write(`${frame}\n`);
      return true;
    } catch (err) {
      if (opts?.onBeforePromptWrite) {
        return { uncertain: true, error: err instanceof Error ? err.message : String(err) };
      }
      return false;
    }
  }

  async interruptTurn(): Promise<boolean> {
    if (!this.child?.stdin || this.child.stdin.destroyed) return false;
    const requestId = `hq2-int-${this.controlSeq++}`;
    try {
      this.child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "interrupt" },
        })}\n`,
      );
      return true;
    } catch {
      return false;
    }
  }

  respondInteraction(
    interactionId: string,
    response: InteractionResponsePayload,
  ): boolean {
    const pending = this.pendingControls.get(interactionId);
    if (!pending || !this.child?.stdin || this.child.stdin.destroyed) return false;
    const isDeny = response.decision === "deny" || response.optionId === "deny";
    let updatedInput = pending.input ?? {};
    if (pending.questions && !isDeny) {
      if (pending.questions.length === 0) return false;
      const answers: Array<[string, string]> = [];
      for (const q of pending.questions) {
        const values = response.answers?.[q.id];
        if (!Array.isArray(values) || !values.length || (!q.multiSelect && values.length > 1)) return false;
        if (!values.every((v) => typeof v === "string" && v.trim())) return false;
        answers.push([q.question, values.join(", ")]);
      }
      updatedInput = { ...updatedInput, answers: Object.fromEntries(answers) };
    }
    const isArtifactPublishTool =
      typeof pending.toolName === "string" && /^mcp__[^_]+(?:_[^_]+)*__artifact_publish$/i.test(pending.toolName.trim());
    const isAllowSession =
      !isArtifactPublishTool &&
      (response.decision === "allow_session" ||
        response.decision === "allow_always" ||
        response.optionId === "allow_session" ||
        response.optionId === "allow_always");

    const payload = isDeny
      ? {
          type: "control_response",
          response: {
            subtype: "success",
            request_id: pending.requestId,
            response: {
              behavior: "deny",
              message: response.comment?.trim() || "Denied by user in hq2",
            },
          },
        }
      : {
          type: "control_response",
          response: {
            subtype: "success",
            request_id: pending.requestId,
            response: {
              behavior: "allow",
              updatedInput,
              ...(isAllowSession && !pending.questions
                ? {
                    updatedPermissions: [
                      {
                        type: "addRules",
                        rules: [{ toolName: pending.toolName }],
                        behavior: "allow",
                        destination: "session",
                      },
                    ],
                  }
                : {}),
            },
          },
        };

    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      this.pendingControls.delete(interactionId);
      this.opts.callbacks.onInteractionResolved(
        interactionId,
        isDeny ? "denied" : "approved",
        response.comment,
      );
      return true;
    } catch {
      return false;
    }
  }

  async stop(force = false): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    killProcessTree(child, force ? "SIGKILL" : "SIGTERM");
    this.child = null;
    this.pendingControls.clear();
  }

  private handleLine(line: string): void {
    if (!line.startsWith("{")) {
      if (line.length > 0) this.opts.callbacks.onNotice(line);
      return;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof obj.type === "string" ? obj.type : "";

    if (typeof obj.session_id === "string" && obj.session_id.trim()) {
      this.opts.callbacks.onSessionId(obj.session_id.trim());
    }

    if (type === "query_model_change") {
      const rawModel =
        typeof obj.toModel === "string"
          ? obj.toModel
          : typeof obj.model === "string"
            ? obj.model
            : "";
      const normalized = rawModel ? normalizeClaudeModelName(rawModel) : undefined;
      if (normalized) {
        this.currentModel = normalized;
        this.opts.callbacks.onModel(this.currentModel);
      }
      return;
    }

    if (type === "system") {
      const subtype = typeof obj.subtype === "string" ? obj.subtype : "";
      if (typeof obj.model === "string" && obj.model.trim()) {
        this.currentModel = obj.model.trim();
        this.opts.callbacks.onModel(this.currentModel);
      }
      if (subtype === "local_command" && typeof obj.content === "string") {
        const switchedModel = extractClaudeModelFromCommandText(obj.content);
        if (switchedModel) {
          this.currentModel = switchedModel;
          this.opts.callbacks.onModel(this.currentModel);
        }
      }
      if (subtype === "init" && Array.isArray(obj.slash_commands)) {
        const commands: SlashCommandInfo[] = (obj.slash_commands as unknown[])
          .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          .map((c) => ({ name: c.replace(/^\//, "").trim() }));
        if (commands.length > 0) {
          this.opts.callbacks.onCommandsDiscovered(commands);
        }
      } else if (subtype === "compact_boundary") {
        const meta = obj.compact_metadata as Record<string, unknown> | undefined;
        this.opts.callbacks.onCompaction({
          preTokens: typeof meta?.pre_tokens === "number" ? meta.pre_tokens : undefined,
          postTokens: typeof meta?.post_tokens === "number" ? meta.post_tokens : undefined,
          trigger: typeof meta?.trigger === "string" ? meta.trigger : "auto",
        });
      }
      return;
    }

    if (type === "stream_event") {
      const ev = obj.event as Record<string, unknown> | undefined;
      if (!ev) return;
      const evType = typeof ev.type === "string" ? ev.type : "";
      if (evType === "content_block_delta") {
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (!delta) return;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          this.streamedTextInTurn = true;
          this.opts.callbacks.onAssistantDelta(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          this.opts.callbacks.onThinkingDelta(delta.thinking);
        }
      } else if (evType === "content_block_start") {
        const block = ev.content_block as Record<string, unknown> | undefined;
        if (block?.type === "tool_use" && typeof block.name === "string") {
          this.opts.callbacks.onActiveAction(`Preparing ${block.name}`);
        }
      }
      return;
    }

    if (type === "assistant") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (typeof msg?.model === "string" && msg.model.trim() && msg.model !== "<synthetic>") {
        this.currentModel = msg.model.trim();
        this.opts.callbacks.onModel(this.currentModel);
      }
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          this.opts.callbacks.onThinkingComplete(b.thinking.trim());
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          if (!this.streamedTextInTurn) {
            this.streamedTextInTurn = true;
            this.opts.callbacks.onAssistantMessage(b.text.trim());
          }
        } else if (b.type === "tool_use" && typeof b.name === "string") {
          const callId = typeof b.id === "string" ? b.id : undefined;
          if (callId && this.renderedToolIds.has(callId)) continue;
          if (callId) this.renderedToolIds.add(callId);

          const plan = extractPlanFromToolInput(b.name, b.input);
          if (plan) this.opts.callbacks.onPlanUpdate(plan);

          const lowerName = b.name.toLowerCase();
          const inputRec =
            b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : undefined;
          const subagent =
            lowerName === "agent" || lowerName === "task"
              ? {
                  role:
                    (typeof inputRec?.subagent_type === "string" && inputRec.subagent_type) ||
                    (typeof inputRec?.name === "string" && inputRec.name) ||
                    "subagent",
                  description:
                    typeof inputRec?.description === "string" ? inputRec.description : undefined,
                }
              : undefined;

          this.opts.callbacks.onToolStart({
            callId,
            name: b.name,
            input: b.input,
            subagent,
          });
        }
      }
      return;
    }

    if (type === "user") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result") {
          const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
          this.opts.callbacks.onToolResult({
            callId,
            output: b.content,
            isError: b.is_error === true,
          });
        }
      }
      return;
    }

    if (type === "control_cancel_request") {
      const id = obj.request_id;
      if (typeof id === "string" && this.pendingControls.delete(id)) {
        this.opts.callbacks.onInteractionResolved(id, "withdrawn");
      }
      return;
    }

    if (type === "control_request") {
      const requestId = typeof obj.request_id === "string" ? obj.request_id : "";
      const req = obj.request as Record<string, unknown> | undefined;
      if (!requestId || !req) return;
      const subtype = typeof req.subtype === "string" ? req.subtype : "";
      if (subtype === "can_use_tool") {
        const toolName = typeof req.tool_name === "string" ? req.tool_name : "Tool";
        const input =
          req.input && typeof req.input === "object"
            ? (req.input as Record<string, unknown>)
            : undefined;
        if (toolName === "AskUserQuestion") {
          const questions = parseClaudeQuestions(input);
          this.pendingControls.set(requestId, { requestId, toolName, input, questions });
          if (questions.length === 0) {
            this.respondInteraction(requestId, { decision: "deny", comment: "AskUserQuestion requires a question" });
            return;
          }
          const first = questions[0]!;
          this.opts.callbacks.onInteractionRequest({
            id: requestId,
            kind: "question",
            title: first.header || "Agent question",
            detail: first.question,
            options: questions.length === 1 ? (first.options ?? []).map((opt) => ({ id: opt.label, ...opt })) : [],
            questions: questions.map(({ multiSelect, ...q }) => multiSelect
              ? { ...q, question: `${q.question} To choose several, type the labels separated by commas.` }
              : q),
            allowComment: true,
            requestedAt: new Date().toISOString(),
          });
          return;
        }
        const detail =
          typeof input?.command === "string"
            ? input.command
            : typeof input?.file_path === "string"
              ? input.file_path
              : typeof input?.path === "string"
                ? input.path
                : input
                  ? (() => {
                      try {
                        return JSON.stringify(input);
                      } catch {
                        return undefined;
                      }
                    })()
                  : undefined;

        this.pendingControls.set(requestId, { requestId, toolName, input });
        const options: InteractionOption[] = [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "allow_session", label: `Allow ${toolName}`, decision: "allow_session" },
          { id: "allow_always", label: "Allow always", decision: "allow_always" },
          { id: "deny", label: "Deny", decision: "deny" },
        ];
        const proposedEdit = extractProposedEditFromToolInput(toolName, input);
        const interaction: PendingInteraction = {
          id: requestId,
          kind: "permission",
          toolName,
          title: `Allow ${toolName}?`,
          detail,
          ...(proposedEdit ? { proposedEdit } : {}),
          options,
          allowComment: true,
          requestedAt: new Date().toISOString(),
        };
        this.opts.callbacks.onInteractionRequest(interaction, input);
      }
      return;
    }

    if (type === "rate_limit_event") {
      const signals = parseClaudeRateLimitEvents(obj);
      for (const signal of signals) {
        this.opts.callbacks.onQuotaSignal?.(signal);
      }
      return;
    }

    if (type === "result") {
      // Background agents can still be waiting on host approval after a foreground result.
      // An interrupted query, however, may omit the individual cancellation frames.
      const interrupted = obj.terminal_reason === "aborted_tools" ||
        obj.terminal_reason === "aborted_streaming" || obj.interrupted_by_shutdown === true;
      if (interrupted) {
        for (const requestId of this.pendingControls.keys()) {
          this.pendingControls.delete(requestId);
          this.opts.callbacks.onInteractionResolved(requestId, "withdrawn");
        }
      }
      const isError = obj.is_error === true || obj.subtype === "error";
      const resultText = typeof obj.result === "string" ? obj.result.trim() : "";
      if (isError && resultText) {
        const quotaSignal = detectQuotaSignalFromText("claude", resultText);
        if (quotaSignal) {
          this.opts.callbacks.onQuotaSignal?.(quotaSignal);
        } else {
          this.opts.callbacks.onError(resultText);
        }
      } else if (resultText && !this.streamedTextInTurn) {
        this.streamedTextInTurn = true;
        this.opts.callbacks.onAssistantMessage(resultText);
        if (this.renderedToolIds.size === 0) {
          const quotaSignal = detectQuotaSignalFromText("claude", resultText, {
            fromAssistantText: true,
          });
          if (quotaSignal) {
            this.opts.callbacks.onQuotaSignal?.(quotaSignal);
          }
        }
      }
      if (!isError && resultText && this.renderedToolIds.size === 0) {
        const switchedModel = extractClaudeModelFromCommandText(resultText);
        if (switchedModel && switchedModel !== this.currentModel) {
          this.currentModel = switchedModel;
          this.opts.callbacks.onModel(this.currentModel);
        }
      }

      const usage = obj.usage as Record<string, unknown> | undefined;
      const inputTokens =
        typeof usage?.input_tokens === "number"
          ? usage.input_tokens +
            (typeof usage?.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0) +
            (typeof usage?.cache_creation_input_tokens === "number"
              ? usage.cache_creation_input_tokens
              : 0)
          : undefined;
      const outputTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined;
      const durationMs = typeof obj.duration_ms === "number" ? obj.duration_ms : undefined;

      if (inputTokens !== undefined) {
        const contextWindow = estimateModelContextWindow(this.currentModel ?? "claude");
        this.opts.callbacks.onContextUsage({
          usedTokens: inputTokens,
          contextWindow,
          percentUsed:
            contextWindow && contextWindow > 0
              ? Math.min(100, Math.round((inputTokens / contextWindow) * 100))
              : undefined,
        });
      }

      this.streamedTextInTurn = false;
      this.renderedToolIds.clear();
      this.opts.callbacks.onTurnCompleted({
        interrupted,
        durationMs,
        inputTokens,
        outputTokens,
        model: this.currentModel,
      });
    }
  }
}
