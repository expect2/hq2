import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type {
  InteractionOption,
  PendingInteraction,
  PlanStep,
  SlashCommandInfo,
  UserMessageSource,
} from "../../shared/protocol.js";
import type { AcpProtocolConfig } from "../harnesses/types.js";
import { resolveAgyModelWithEffort } from "../harnesses/agy.js";
import {
  JsonRpcStdioTransport,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from "./jsonrpc.js";
import {
  extractPlanFromToolInput,
  extractProposedEditFromToolInput,
  killProcessTree,
  parseUnifiedDiffPreview,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
} from "./types.js";
import { detectQuotaSignalFromText } from "../quota.js";

interface PendingAcpPermission {
  rpcId: string | number;
  alwaysOptionId?: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface AcpProtocolDriverOptions {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  resumeSessionId?: string;
  acpConfig?: AcpProtocolConfig;
  spawnProcess: SpawnProcessFn;
  callbacks: ProtocolDriverCallbacks;
}

function mapAcpOptionKind(kind: string): "allow" | "allow_session" | "deny" {
  const lower = kind.toLowerCase();
  if (lower === "allow_always" || lower === "allow_session") return "allow_session";
  if (lower.startsWith("allow")) return "allow";
  return "deny";
}

function extractAcpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!content) return "";
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractAcpContentText(rec.content);
  }
  return "";
}

function isExplicitAcpOverlapRefusal(err: unknown): boolean {
  const code =
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "number"
      ? (err as { code: number }).code
      : undefined;
  const msg = err instanceof Error ? err.message : String(err ?? "");

  // Never misclassify genuine provider/capacity/upstream/rate-limit/input-validation errors as
  // an overlapping-session prompt refusal (even if they mention "busy" or use -32602).
  if (
    /\b(model\s+provider|provider\s+busy|service\s+capacity|capacity\s+exhausted|rate[\s-]?limit|quota|upstream|overloaded|500|502|503|504|invalid\s+params?|content\s+block|schema|malformed)\b/i.test(
      msg,
    )
  ) {
    return false;
  }

  // Positive evidence of an explicit session-overlap refusal (including "not supported" and "unsupported"):
  if (
    /\b(concurrent\s+prompts?|overlapping\s+prompts?|cannot\s+accept\s+(?:this\s+)?prompt|session\s+is\s+(?:currently\s+)?busy|prompt\s+(?:is\s+)?already\s+(?:running|active|in\s+progress)|already\s+(?:handling|processing|running)\s+(?:a\s+)?(?:prompt|turn|request))\b/i.test(
      msg,
    )
  ) {
    return true;
  }

  // Exclude remaining generic unsupported-feature errors before the -32602 + busy check.
  if (/\bunsupported\b/i.test(msg)) {
    return false;
  }

  // JSON-RPC -32602 with a session-busy refusal message
  return code === -32602 && /\bbusy\b/i.test(msg);
}

/**
 * Persistent Agent Client Protocol (ACP v1) stdio JSON-RPC 2.0 driver.
 * Powers `agy acp --stdio` and any future ACP-compliant CLI harness.
 */
export class AcpProtocolDriver implements ProtocolDriver {
  readonly transport = "persistent-acp" as const;
  readonly persistent = true;
  readonly supportsInterrupt = true;
  readonly supportsSteer = true;

  private child: ChildProcess | null = null;
  private rpc: JsonRpcStdioTransport | null = null;
  private acpSessionId: string | null = null;
  private initialized = false;
  private pendingSessionId: string | null = null;
  private pendingSessionResp: Record<string, unknown> | null = null;
  private initPromise: Promise<void> | null = null;
  private turnActive = false;
  private cancellingTurn = false;
  private activePromptCount = 0;
  private hadPriorResolvedInTurn = false;
  private lastPriorResolvedResult: Record<string, unknown> | null = null;
  private turnStartedMs = 0;
  private turnAssistantText = "";
  private turnToolCount = 0;
  private readonly pendingPermissions = new Map<string, PendingAcpPermission>();
  private readonly startedTools = new Set<string>();
  private readonly handoffWaiters = new Set<() => void>();
  private stopping = false;

  constructor(private readonly opts: AcpProtocolDriverOptions) {}

  isAlive(): boolean {
    return Boolean(this.child && this.rpc && !this.rpc.isClosed);
  }

  private ensureProcess(): void {
    if (this.isAlive()) return;
    const [bin, ...args] = this.opts.argv;
    if (!bin) throw new Error("ACP driver requires a binary in argv");

    this.stopping = false;
    this.acpSessionId = null;
    this.initialized = false;
    this.pendingSessionId = null;
    this.pendingSessionResp = null;
    this.initPromise = null;
    this.pendingPermissions.clear();
    this.startedTools.clear();

    const child = this.opts.spawnProcess(bin, args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.rpc = new JsonRpcStdioTransport(child, {
      onNotification: (msg) => this.handleNotification(msg),
      onServerRequest: (msg) => this.handleServerRequest(msg),
      onExit: (code, signal, stderrLines) => {
        this.turnActive = false;
        this.activePromptCount = 0;
        this.hadPriorResolvedInTurn = false;
        this.lastPriorResolvedResult = null;
        this.handoffWaiters.clear();
        this.pendingPermissions.clear();
        this.acpSessionId = null;
        this.initialized = false;
        this.pendingSessionId = null;
        this.pendingSessionResp = null;
        this.initPromise = null;
        this.child = null;
        this.rpc = null;
        if (!this.stopping) {
          this.opts.callbacks.onProcessExit(code, signal, stderrLines);
        }
      },
    });
  }

  private async ensureSession(): Promise<string> {
    this.ensureProcess();
    if (this.acpSessionId) return this.acpSessionId;
    if (!this.initPromise) {
      this.initPromise = this.runHandshake().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    if (!this.acpSessionId) {
      throw new Error("ACP handshake completed without a sessionId");
    }
    return this.acpSessionId;
  }

  private async runHandshake(): Promise<void> {
    if (!this.rpc) throw new Error("ACP transport unavailable");

    if (!this.initialized) {
      await this.rpc.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "hq2", version: "0.1.0" },
      }, 15_000);
      this.initialized = true;
    }

    const cfg = this.opts.acpConfig;
    const mcpServers = cfg?.mcpServers ?? [];
    const metaPayload = cfg?.systemPromptAppend
      ? {
          antigravity: {
            systemPrompt: { append: cfg.systemPromptAppend },
          },
        }
      : undefined;

    let sid = this.pendingSessionId;
    let sessionResp: Record<string, unknown> | null = this.pendingSessionResp;

    if (!sid && this.opts.resumeSessionId) {
      try {
        const loaded = await this.rpc.request<Record<string, unknown>>(
          "session/load",
          {
            sessionId: this.opts.resumeSessionId,
            cwd: this.opts.cwd,
            mcpServers,
            ...(metaPayload ? { _meta: metaPayload } : {}),
          },
          20_000,
        );
        sessionResp = loaded ?? { sessionId: this.opts.resumeSessionId };
        sid =
          (typeof sessionResp.sessionId === "string" && sessionResp.sessionId) ||
          this.opts.resumeSessionId;
      } catch {
        try {
          const resumed = await this.rpc.request<Record<string, unknown>>(
            "session/resume",
            {
              sessionId: this.opts.resumeSessionId,
              cwd: this.opts.cwd,
              mcpServers,
              ...(metaPayload ? { _meta: metaPayload } : {}),
            },
            20_000,
          );
          sessionResp = resumed ?? { sessionId: this.opts.resumeSessionId };
          sid =
            (typeof sessionResp.sessionId === "string" && sessionResp.sessionId) ||
            this.opts.resumeSessionId;
        } catch {
          // Fall back to starting a fresh ACP session
          sid = null;
          sessionResp = null;
        }
      }
    }

    if (!sid) {
      const created = await this.rpc.request<Record<string, unknown>>(
        "session/new",
        {
          cwd: this.opts.cwd,
          mcpServers,
          ...(metaPayload ? { _meta: metaPayload } : {}),
        },
        20_000,
      );
      sessionResp = created ?? {};
      const createdSid = typeof sessionResp.sessionId === "string" ? sessionResp.sessionId : "";
      if (!createdSid) {
        throw new Error("ACP session/new returned no sessionId");
      }
      sid = createdSid;
    }

    // Hold the unconfigured session ID privately so a failed configuration attempt
    // retries configuration on the next turn rather than bypassing it!
    this.pendingSessionId = sid;
    this.pendingSessionResp = sessionResp;

    // Inspect discovered model / modes / commands if returned (do NOT emit `onModel`
    // until requested model/effort configuration has succeeded!)
    const modelsObj = sessionResp?.models as Record<string, unknown> | undefined;
    const currentModel =
      (typeof modelsObj?.currentModelId === "string" && modelsObj.currentModelId) ||
      (typeof sessionResp?.model === "string" && sessionResp.model) ||
      undefined;

    // Best-effort mode configuration (only when advertised by the ACP server)
    if (cfg?.mode && sessionResp?.modes) {
      await this.rpc
        .request("session/set_mode", { sessionId: sid, modeId: cfg.mode }, 2_000)
        .catch(() => {});
    }

    let effectiveModel = currentModel;
    if (cfg?.model || cfg?.effort) {
      if (!sessionResp?.models) {
        throw new Error(
          `Antigravity ACP server did not advertise model selection while explicit model/effort (${[cfg.model, cfg.effort].filter(Boolean).join(" / ")}) was requested.`,
        );
      }
      const rawAvailable = Array.isArray(modelsObj?.availableModels)
        ? (modelsObj.availableModels as unknown[])
        : [];
      const availableModelIds = rawAvailable
        .map((entry) => {
          if (typeof entry === "string") return entry;
          if (entry && typeof entry === "object") {
            const rec = entry as Record<string, unknown>;
            if (typeof rec.modelId === "string") return rec.modelId;
            if (typeof rec.id === "string") return rec.id;
          }
          return "";
        })
        .filter((id) => id.length > 0);
      const targetModel = resolveAgyModelWithEffort({
        requestedModel: cfg.model,
        requestedEffort: cfg.effort,
        currentModelId: currentModel,
        availableModels: availableModelIds,
      });
      if (!targetModel) {
        throw new Error(
          `Unable to resolve Antigravity model for requested configuration (${[cfg.model, cfg.effort].filter(Boolean).join(" / ")}).`,
        );
      }
      if (targetModel !== currentModel) {
        try {
          await this.rpc.request(
            "session/set_model",
            { sessionId: sid, modelId: targetModel },
            2_000,
          );
          effectiveModel = targetModel;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Failed to switch Antigravity model to "${targetModel}" (active model remains "${currentModel ?? "unknown"}"): ${reason}`,
          );
        }
      }
    }

    // Configuration confirmed — publish session ID & effective model!
    this.acpSessionId = sid;
    this.pendingSessionId = null;
    this.pendingSessionResp = null;
    this.opts.callbacks.onSessionId(sid);
    if (effectiveModel) {
      this.opts.callbacks.onModel(effectiveModel);
    }
  }

  async startTurn(prompt: string): Promise<void> {
    const sessionId = await this.ensureSession();
    if (!this.rpc) throw new Error("ACP transport closed");

    this.turnActive = true;
    this.cancellingTurn = false;
    this.hadPriorResolvedInTurn = false;
    this.lastPriorResolvedResult = null;
    this.turnStartedMs = Date.now();
    this.turnAssistantText = "";
    this.turnToolCount = 0;
    this.startedTools.clear();
    this.opts.callbacks.onActiveAction("Thinking");

    const promptPromise = this.rpc.request<Record<string, unknown>>("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: prompt }],
    });
    // Return once `session/prompt` has been dispatched (matching Claude & Codex startTurn semantics)
    // so callers don't block for the entire duration of the agent's run and can steer mid-run.
    void this.trackPromptRequest(promptPromise);
  }

  /**
   * Steers an active ACP run (`agy acp`) in place by sending an overlapping `session/prompt`
   * on the same `sessionId`. Antigravity hands off turn ownership (resolving the earlier
   * `session/prompt` immediately while keeping in-flight tool calls running) and resolves the
   * latest prompt once the full run completes. `activePromptCount` ensures `onTurnCompleted`
   * fires exactly once when the final overlapping prompt finishes.
   */
  async steerTurn(
    prompt: string,
    source?: UserMessageSource,
    steerSeq?: number,
  ): Promise<boolean | { rejected: true; error?: string }> {
    if (!this.rpc || !this.acpSessionId || !this.turnActive) return false;
    if (this.pendingPermissions.size > 0) return false;
    try {
      let settled: boolean | { rejected: true; error?: string } | null = null;
      let resolveOutcome!: (outcome: boolean | { rejected: true; error?: string }) => void;
      const outcome = new Promise<boolean | { rejected: true; error?: string }>((resolve) => {
        resolveOutcome = resolve;
      });
      const onHandoff = () => {
        if (settled === null) {
          settled = true;
          resolveOutcome(true);
        }
      };
      this.handoffWaiters.add(onHandoff);

      const promptPromise = this.rpc.request<Record<string, unknown>>("session/prompt", {
        sessionId: this.acpSessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      const guarded = promptPromise.then(
        (res) => {
          if (settled === null) {
            settled = true;
            resolveOutcome(true);
          }
          return res;
        },
        (err) => {
          if (settled === null) {
            // Explicit session-overlap refusal -> return `false` so sendMessage queues & replays once.
            // Genuine input/provider error -> return `{ rejected: true, error }` so callers neither
            // queue nor emit a success receipt, while trackPromptRequest records the error once.
            const errMsg = err instanceof Error ? err.message : String(err);
            const nextOutcome: boolean | { rejected: true; error?: string } =
              isExplicitAcpOverlapRefusal(err) ? false : { rejected: true, error: errMsg };
            settled = nextOutcome;
            resolveOutcome(nextOutcome);
          }
          throw err;
        },
      );
      void this.trackPromptRequest(guarded, {
        steerPrompt: prompt,
        steerSource: source,
        steerSeq,
        wasRejectedBeforeReturn: () => settled === false,
      });

      // Give the ACP server a brief window to either hand off the earlier prompt (2–10ms in agy acp)
      // or explicitly reject the overlapping `session/prompt` (overlap refusal or input error).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const accepted = await Promise.race([
        outcome,
        new Promise<boolean | { rejected: true; error?: string }>((resolve) => {
          timer = setTimeout(() => {
            if (settled === null) {
              settled = true;
            }
            resolve(true);
          }, 35);
        }),
      ]);
      if (timer) clearTimeout(timer);
      this.handoffWaiters.delete(onHandoff);
      return accepted;
    } catch {
      return false;
    }
  }

  private emitPromptCompletion(res: Record<string, unknown>): void {
    const stopReason = typeof res.stopReason === "string" ? res.stopReason : "";
    if (stopReason === "cancelled") this.cancelPendingPermissions();
    if (this.turnToolCount === 0 && this.turnAssistantText.trim()) {
      const quotaSignal = detectQuotaSignalFromText("agy", this.turnAssistantText, {
        fromAssistantText: true,
      });
      if (quotaSignal) {
        this.opts.callbacks.onQuotaSignal?.(quotaSignal);
      }
    }
    const usage = res.usage as Record<string, unknown> | undefined;
    const inputTokens =
      typeof usage?.inputTokens === "number"
        ? usage.inputTokens
        : typeof usage?.input_tokens === "number"
          ? usage.input_tokens
          : undefined;
    const outputTokens =
      typeof usage?.outputTokens === "number"
        ? usage.outputTokens
        : typeof usage?.output_tokens === "number"
          ? usage.output_tokens
          : undefined;

    this.opts.callbacks.onTurnCompleted({
      durationMs: Math.max(0, Date.now() - this.turnStartedMs),
      inputTokens,
      outputTokens,
      interrupted: stopReason === "cancelled",
    });
  }

  private async trackPromptRequest(
    promptPromise: Promise<Record<string, unknown>>,
    options?: {
      steerPrompt?: string;
      steerSource?: UserMessageSource;
      steerSeq?: number;
      wasRejectedBeforeReturn?: () => boolean;
    },
  ): Promise<void> {
    this.activePromptCount += 1;
    try {
      const res = (await promptPromise) ?? {};
      this.activePromptCount = Math.max(0, this.activePromptCount - 1);
      if (this.activePromptCount > 0) {
        // An overlapping steering `session/prompt` is still pending; remember that the earlier
        // prompt resolved cleanly in case the overlapping prompt subsequently rejects as busy.
        this.hadPriorResolvedInTurn = true;
        this.lastPriorResolvedResult = res;
        for (const notify of [...this.handoffWaiters]) {
          notify();
        }
        return;
      }

      this.turnActive = false;
      this.hadPriorResolvedInTurn = false;
      this.lastPriorResolvedResult = null;
      this.emitPromptCompletion(res);
    } catch (err) {
      this.activePromptCount = Math.max(0, this.activePromptCount - 1);
      const errMsg = err instanceof Error ? err.message : String(err);
      const isOverlapRefusal = Boolean(options?.steerPrompt) && isExplicitAcpOverlapRefusal(err);
      if (this.activePromptCount > 0) {
        if (!this.stopping) {
          if (isOverlapRefusal) {
            // Explicit session-overlap refusal while another prompt in this run is still active:
            // re-queue in original send order if steerTurn() already returned `true`.
            if (!options?.wasRejectedBeforeReturn?.()) {
              this.opts.callbacks.onSteerRejected?.(
                options!.steerPrompt!,
                errMsg,
                options!.steerSource,
                options!.steerSeq,
              );
            }
          } else {
            // Genuine provider/input error on the rejected correction while the original request is
            // still running: record the correction's error once without failing the original run!
            const quotaSignal = detectQuotaSignalFromText("agy", errMsg);
            if (quotaSignal) {
              this.opts.callbacks.onQuotaSignal?.(quotaSignal);
            } else {
              this.opts.callbacks.onError(errMsg, { steerFailure: true });
            }
          }
        }
        return;
      }
      const hadPriorResolved = this.hadPriorResolvedInTurn;
      const priorRes = this.lastPriorResolvedResult ?? {};
      this.turnActive = false;
      this.hadPriorResolvedInTurn = false;
      this.lastPriorResolvedResult = null;
      if (!this.stopping) {
        // Same error classification in reverse response order: only an explicit session-overlap
        // refusal after the original prompt resolved cleanly triggers a single queued replay!
        if (isOverlapRefusal && hadPriorResolved) {
          if (!options?.wasRejectedBeforeReturn?.()) {
            this.opts.callbacks.onSteerRejected?.(
              options!.steerPrompt!,
              errMsg,
              options!.steerSource,
              options!.steerSeq,
            );
          }
          this.emitPromptCompletion(priorRes);
          return;
        }
        const quotaSignal = detectQuotaSignalFromText("agy", errMsg);
        if (quotaSignal) {
          this.opts.callbacks.onQuotaSignal?.(quotaSignal);
        } else {
          this.opts.callbacks.onError(errMsg);
        }
        this.opts.callbacks.onTurnCompleted({
          durationMs: Math.max(0, Date.now() - this.turnStartedMs),
        });
      }
    }
  }

  async interruptTurn(options?: { withdrawBackgroundRequests?: boolean }): Promise<boolean> {
    if (!this.rpc || !this.acpSessionId) return false;
    if (!this.turnActive) {
      // Background requests can outlive session/prompt. Withdraw only the open
      // requests on explicit Interrupt, leaving future requests actionable.
      if (!options?.withdrawBackgroundRequests || this.pendingPermissions.size === 0) return false;
      this.cancelPendingPermissions();
      return this.pendingPermissions.size === 0;
    }
    if (!this.rpc.notify("session/cancel", { sessionId: this.acpSessionId })) return false;
    this.cancellingTurn = true;
    this.cancelPendingPermissions();
    return true;
  }

  private cancelPendingPermissions(): void {
    for (const [id, pending] of this.pendingPermissions) {
      if (this.rpc?.respondResult(pending.rpcId, { outcome: { outcome: "cancelled" } })) {
        this.pendingPermissions.delete(id);
        this.opts.callbacks.onInteractionResolved(id, "withdrawn");
      }
    }
  }

  respondInteraction(
    interactionId: string,
    response: InteractionResponsePayload,
  ): boolean {
    const pending = this.pendingPermissions.get(interactionId);
    if (!pending || !this.rpc) return false;
    const nativeOption = pending.options.find((o) => o.optionId === response.optionId);
    const syntheticAlways = response.optionId !== undefined && response.optionId === pending.alwaysOptionId;
    if (response.optionId !== undefined && !nativeOption && !syntheticAlways) return false;
    if (nativeOption && response.decision && response.decision !== mapAcpOptionKind(nativeOption.kind)) return false;
    if (syntheticAlways && response.decision && response.decision !== "allow_always") return false;

    let chosenOptionId = nativeOption?.optionId;
    if (!chosenOptionId) {
      const allowOnce = pending.options.find((o) => mapAcpOptionKind(o.kind) === "allow");
      const scoped = pending.options.find((o) => mapAcpOptionKind(o.kind) === "allow_session");
      if (syntheticAlways || response.decision === "allow_always") {
        chosenOptionId = (allowOnce ?? scoped)?.optionId;
      } else if (response.decision === "allow_session") {
        chosenOptionId = (scoped ?? allowOnce)?.optionId;
      } else if (response.decision === "allow") {
        chosenOptionId = pending.options.find((o) => o.kind.toLowerCase() === "allow_once")?.optionId;
      } else if (response.decision === "deny") {
        chosenOptionId = pending.options.find((o) => o.kind === "reject_once")?.optionId;
      }
    }

    if (!chosenOptionId) return false;
    const ok = this.rpc.respondResult(pending.rpcId, {
      outcome: {
        outcome: "selected",
        optionId: chosenOptionId,
        ...(response.comment ? { comment: response.comment } : {}),
      },
    });
    if (!ok) return false;
    this.pendingPermissions.delete(interactionId);
    const chosenOpt = pending.options.find((o) => o.optionId === chosenOptionId);
    const approved = chosenOpt ? mapAcpOptionKind(chosenOpt.kind) !== "deny" : false;
    this.opts.callbacks.onInteractionResolved(
      interactionId,
      approved ? "approved" : "denied",
      response.comment,
    );
    return true;
  }

  async stop(force = false): Promise<void> {
    this.stopping = true;
    this.cancellingTurn = true;
    this.cancelPendingPermissions();
    if (this.turnActive && this.rpc && this.acpSessionId && !force) {
      this.rpc.notify("session/cancel", { sessionId: this.acpSessionId });
    }
    const child = this.child;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    killProcessTree(child, force ? "SIGKILL" : "SIGTERM");
    this.child = null;
    this.rpc = null;
    this.acpSessionId = null;
    this.initPromise = null;
    this.turnActive = false;
    this.activePromptCount = 0;
    this.pendingPermissions.clear();
  }

  private handleNotification(msg: JsonRpcNotificationMessage): void {
    if (msg.method !== "session/update") return;
    const params = msg.params as Record<string, unknown> | undefined;
    const update = (params?.update as Record<string, unknown> | undefined) ?? params;
    if (!update || typeof update !== "object") return;

    const kind =
      (typeof update.sessionUpdate === "string" && update.sessionUpdate) ||
      (typeof update.type === "string" && update.type) ||
      "";

    if (kind === "agent_message_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) {
        if (this.turnAssistantText.length < 1024) {
          this.turnAssistantText += text;
        }
        this.opts.callbacks.onAssistantDelta(text);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) this.opts.callbacks.onThinkingDelta(text);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId =
        (typeof update.toolCallId === "string" && update.toolCallId) ||
        (typeof update.id === "string" && update.id) ||
        undefined;
      const rawTitle =
        (typeof update.title === "string" && update.title.trim()) ||
        (typeof update.name === "string" && update.name.trim()) ||
        (typeof update.kind === "string" && update.kind.trim()) ||
        "Tool";
      const rawInput = update.rawInput ?? update.input ?? update.arguments;
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";

      if (callId && !this.startedTools.has(callId)) {
        this.startedTools.add(callId);
        this.turnToolCount += 1;
        const planFromTool = extractPlanFromToolInput(rawTitle, rawInput);
        if (planFromTool) {
          this.opts.callbacks.onPlanUpdate(planFromTool);
        }
        const locations = Array.isArray(update.locations)
          ? (update.locations as Array<{ path?: string }>)
              .map((l) => l.path)
              .filter(Boolean)
              .join(", ")
          : undefined;
        this.opts.callbacks.onToolStart({
          callId,
          name: rawTitle,
          input: rawInput,
          target: locations || undefined,
        });
      }

      if (status === "completed" || status === "failed" || status === "error" || status === "cancelled") {
        const contentArr = Array.isArray(update.content) ? update.content : [];
        let diffText = "";
        const textParts: string[] = [];
        for (const c of contentArr) {
          if (c && typeof c === "object") {
            const rec = c as Record<string, unknown>;
            if (rec.type === "diff" && typeof rec.newText === "string") {
              const oldLines = typeof rec.oldText === "string" ? rec.oldText.split("\n") : [];
              const newLines = rec.newText.split("\n");
              diffText = [
                ...oldLines.map((l) => `-${l}`),
                ...newLines.map((l) => `+${l}`),
              ].join("\n");
            } else {
              const t = extractAcpContentText(rec);
              if (t) textParts.push(t);
            }
          }
        }
        const rawOut = update.rawOutput ?? (textParts.length > 0 ? textParts.join("\n") : undefined);
        this.opts.callbacks.onToolResult({
          callId,
          output: rawOut,
          isError: status === "failed" || status === "error" || status === "cancelled",
          diff: diffText ? parseUnifiedDiffPreview(diffText) : undefined,
        });
      }
      return;
    }

    if (kind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const steps: PlanStep[] = [];
      for (const e of entries) {
        if (!e || typeof e !== "object") continue;
        const rec = e as Record<string, unknown>;
        const text = typeof rec.content === "string" ? rec.content.trim() : "";
        if (!text) continue;
        const st = typeof rec.status === "string" ? rec.status.toLowerCase() : "pending";
        steps.push({
          step: text,
          status:
            st === "completed" || st === "done"
              ? "completed"
              : st === "in_progress" || st === "inprogress"
                ? "in_progress"
                : "pending",
        });
      }
      if (steps.length > 0) {
        this.opts.callbacks.onPlanUpdate({
          steps,
          updatedAt: new Date().toISOString(),
        });
      }
      return;
    }

    if (kind === "available_commands_update") {
      const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      const commands: SlashCommandInfo[] = [];
      for (const c of rawCmds) {
        if (!c || typeof c !== "object") continue;
        const rec = c as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name.replace(/^\//, "").trim() : "";
        if (!name) continue;
        commands.push({
          name,
          description: typeof rec.description === "string" ? rec.description.trim() : undefined,
        });
      }
      if (commands.length > 0) {
        this.opts.callbacks.onCommandsDiscovered(commands);
      }
      return;
    }

    if (kind === "usage_update") {
      const used = typeof update.used === "number" ? update.used : undefined;
      const size = typeof update.size === "number" ? update.size : undefined;
      if (used !== undefined || size !== undefined) {
        this.opts.callbacks.onContextUsage({
          usedTokens: used,
          contextWindow: size,
          percentUsed: used !== undefined && size && size > 0 ? Math.min(100, Math.round((used / size) * 100)) : undefined,
        });
      }
      return;
    }

    if (kind === "context_compacted" || kind === "compaction") {
      this.opts.callbacks.onCompaction({
        preTokens: typeof update.preTokens === "number" ? update.preTokens : undefined,
        postTokens: typeof update.postTokens === "number" ? update.postTokens : undefined,
        trigger: typeof update.trigger === "string" ? update.trigger : "auto",
      });
      return;
    }

    if (
      kind === "current_model_update" ||
      kind === "model_update" ||
      kind === "config_option_update"
    ) {
      let nextModel: string | undefined;
      if (typeof update.currentModelId === "string" && update.currentModelId.trim()) {
        nextModel = update.currentModelId.trim();
      } else if (typeof update.modelId === "string" && update.modelId.trim()) {
        nextModel = update.modelId.trim();
      } else if (typeof update.model === "string" && update.model.trim()) {
        nextModel = update.model.trim();
      } else if (Array.isArray(update.configOptions)) {
        for (const opt of update.configOptions) {
          if (!opt || typeof opt !== "object") continue;
          const rec = opt as Record<string, unknown>;
          const id = typeof rec.id === "string" ? rec.id.toLowerCase() : "";
          const cat = typeof rec.category === "string" ? rec.category.toLowerCase() : "";
          if ((id === "model" || cat === "model") && typeof rec.currentValue === "string" && rec.currentValue.trim()) {
            nextModel = rec.currentValue.trim();
            break;
          }
        }
      }
      if (nextModel) {
        this.opts.callbacks.onModel(nextModel);
      }
    }
  }

  private handleServerRequest(req: JsonRpcRequestMessage): void {
    if (req.method !== "session/request_permission") {
      this.rpc?.respondError(req.id, -32601, `Unsupported client method: ${req.method}`);
      return;
    }

    const params = (req.params as Record<string, unknown> | undefined) ?? {};
    const toolCall = (params.toolCall as Record<string, unknown> | undefined) ?? {};
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const acpOptions = rawOptions
      .filter((o): o is { optionId: string; name: string; kind: string } =>
        typeof o?.optionId === "string" && o.optionId.length > 0 &&
        typeof o.name === "string" && typeof o.kind === "string")
      .map(({ optionId, name, kind }) => ({ optionId, name, kind }));
    if (this.cancellingTurn || acpOptions.length === 0) {
      this.rpc?.respondResult(req.id, { outcome: { outcome: "cancelled" } });
      return;
    }

    const toolName =
      (typeof toolCall.title === "string" && toolCall.title.trim()) ||
      (typeof toolCall.kind === "string" && toolCall.kind.trim()) ||
      "Tool";
    const toolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
    const rawInputForDeny = toolCall.rawInput;
    const rawCmdForDeny =
      typeof rawInputForDeny === "string"
        ? rawInputForDeny
        : rawInputForDeny && typeof rawInputForDeny === "object"
          ? (() => {
              const rec = rawInputForDeny as Record<string, unknown>;
              if (typeof rec.command === "string") return rec.command;
              if (typeof rec.CommandLine === "string") return rec.CommandLine;
              return "";
            })()
          : "";
    const deniedTools = this.opts.acpConfig?.deniedTools;
    if (deniedTools && deniedTools.length > 0) {
      const lowerName = toolName.toLowerCase();
      const lowerCmd = rawCmdForDeny.trim().toLowerCase();
      const matchedDenied = deniedTools.some((d) => {
        const dl = d.trim().toLowerCase();
        if (!dl) return false;
        const cmdMatch = /^command\((.+)\)$/.exec(dl);
        if (cmdMatch) {
          const prefix = cmdMatch[1]!.trim();
          return Boolean(
            prefix &&
              lowerCmd &&
              (lowerCmd === prefix ||
                lowerCmd.startsWith(`${prefix} `) ||
                lowerCmd.includes(`&& ${prefix}`) ||
                lowerCmd.includes(`; ${prefix}`) ||
                lowerCmd.includes(`| ${prefix}`)),
          );
        }
        return lowerName === dl || toolKind === dl;
      });
      if (matchedDenied) {
        const denyOpt = acpOptions.find((o) => mapAcpOptionKind(o.kind) === "deny");
        this.rpc?.respondResult(
          req.id,
          denyOpt
            ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
            : { outcome: { outcome: "cancelled" } },
        );
        return;
      }
    }

    // Auto-approve only when explicitly configured with bypass permissions
    if (this.opts.acpConfig?.bypassPermissions) {
      const allowOpt =
        acpOptions.find((o) => mapAcpOptionKind(o.kind) === "allow") ??
        acpOptions.find((o) => mapAcpOptionKind(o.kind) === "allow_session") ??
        acpOptions[0];
      if (allowOpt) {
        this.rpc?.respondResult(req.id, {
          outcome: { outcome: "selected", optionId: allowOpt.optionId },
        });
        return;
      }
    }

    // Selective auto-approval strictly for built-in hq2 coordination MCP tools:
    // requires exact server name, allowlisted tool name, an affirmative verifier callback,
    // and the exact native `allow_once` option (unknown/broader scopes always go to Activity).
    const acpCfg = this.opts.acpConfig;
    if (
      acpCfg?.hq2McpServerName &&
      acpCfg.autoApproveMcpTools &&
      acpCfg.autoApproveMcpTools.length > 0 &&
      typeof acpCfg.shouldAutoApproveMcpTool === "function" &&
      toolCall.rawInput &&
      typeof toolCall.rawInput === "object" &&
      !Array.isArray(toolCall.rawInput)
    ) {
      const rawRec = toolCall.rawInput as Record<string, unknown>;
      const serverName = typeof rawRec.ServerName === "string" ? rawRec.ServerName : undefined;
      const toolArgName = typeof rawRec.ToolName === "string" ? rawRec.ToolName : undefined;
      const rawArgs =
        Object.prototype.hasOwnProperty.call(rawRec, "Arguments")
          ? rawRec.Arguments
          : Object.prototype.hasOwnProperty.call(rawRec, "arguments")
            ? rawRec.arguments
            : undefined;
      if (
        serverName !== undefined &&
        toolArgName !== undefined &&
        serverName === acpCfg.hq2McpServerName &&
        acpCfg.autoApproveMcpTools.includes(toolArgName) &&
        acpCfg.shouldAutoApproveMcpTool({ serverName, toolName: toolArgName, arguments: rawArgs }) === true
      ) {
        const allowOnceOpt = acpOptions.find((o) => o.kind.toLowerCase() === "allow_once");
        if (allowOnceOpt) {
          this.rpc?.respondResult(req.id, {
            outcome: { outcome: "selected", optionId: allowOnceOpt.optionId },
          });
          return;
        }
      }
    }

    // A JSON-RPC id is scoped to a single outstanding request on this connection.
    // Activity clients may reconnect and submit an older request after agy reuses its id.
    const interactionId = `acp-perm-${randomUUID()}`;

    const rawInput = toolCall.rawInput;
    const detail =
      typeof rawInput === "string"
        ? rawInput
        : rawInput && typeof rawInput === "object"
          ? (() => {
              const rec = rawInput as Record<string, unknown>;
              if (typeof rec.command === "string") return rec.command;
              if (typeof rec.CommandLine === "string") return rec.CommandLine;
              if (typeof rec.path === "string") return rec.path;
              if (typeof rec.file_path === "string") return rec.file_path;
              try {
                return JSON.stringify(rawInput);
              } catch {
                return undefined;
              }
            })()
          : undefined;

    const options: InteractionOption[] = acpOptions.map((o) => ({
      id: o.optionId,
      label: o.name,
      decision: mapAcpOptionKind(o.kind),
    }));
    let alwaysOptionId: string | undefined;
    if (options.some((o) => o.decision !== "deny")) {
      alwaysOptionId = options.some((o) => o.id === "hq2_allow_always")
        ? `hq2_allow_always-${interactionId}` : "hq2_allow_always";
      const firstDeny = options.findIndex((o) => o.decision === "deny");
      options.splice(firstDeny < 0 ? options.length : firstDeny, 0, {
        id: alwaysOptionId,
        label: options.some((o) => o.decision === "allow_session") ? "Allow always (all)" : "Allow always",
        decision: "allow_always",
      });
    }
    this.pendingPermissions.set(interactionId, { rpcId: req.id, options: acpOptions, alwaysOptionId });

    const proposedEdit = extractProposedEditFromToolInput(toolName, rawInput);
    const interaction: PendingInteraction = {
      id: interactionId,
      kind: "permission",
      toolName,
      title: `Allow ${toolName}?`,
      detail,
      ...(proposedEdit ? { proposedEdit } : {}),
      options,
      allowComment: true,
      requestedAt: new Date().toISOString(),
    };

    this.opts.callbacks.onInteractionRequest(interaction);
  }
}
