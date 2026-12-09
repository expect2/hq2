import type { ChildProcess } from "node:child_process";
import type {
  InteractionOption,
  InteractionQuestion,
  PendingInteraction,
  PlanStep,
  UserMessageSource,
} from "../../shared/protocol.js";
import type { CodexAppServerProtocolConfig } from "../harnesses/types.js";
import {
  JsonRpcStdioTransport,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from "./jsonrpc.js";
import {
  killProcessTree,
  markPrePromptFailure,
  parseUnifiedDiffPreview,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
  type StartTurnOptions,
} from "./types.js";
import { detectQuotaSignalFromText, parseCodexRateLimitsUpdate } from "../quota.js";

type PendingCodexServerRequest = {
  rpcId: string | number;
} & (
  | { kind: "command_approval" | "file_approval" }
  | { kind: "permissions_approval"; permissions: object }
  | { kind: "user_input"; questions: InteractionQuestion[] }
);

export interface CodexAppServerDriverOptions {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  resumeThreadId?: string;
  config?: CodexAppServerProtocolConfig;
  spawnProcess: SpawnProcessFn;
  callbacks: ProtocolDriverCallbacks;
}

/**
 * Persistent OpenAI Codex `app-server` JSON-RPC 2.0 driver (v2 protocol).
 * Supports persistent threads, mid-turn steering (`turn/steer`), graceful cancellation
 * (`turn/interrupt`), interactive command & file approvals, structured user questions,
 * live plan updates, context-window token usage, and compaction notifications.
 */
export class CodexAppServerDriver implements ProtocolDriver {
  readonly transport = "persistent-codex-app-server" as const;
  readonly persistent = true;
  readonly supportsInterrupt = true;
  readonly supportsSteer = true;

  private child: ChildProcess | null = null;
  private rpc: JsonRpcStdioTransport | null = null;
  private threadId: string | null = null;
  private activeTurnId: string | null = null;
  private initPromise: Promise<void> | null = null;
  private turnStartedMs = 0;
  private lastInputTokens: number | undefined;
  private lastOutputTokens: number | undefined;
  private readonly streamedItemIds = new Set<string>();
  private readonly startedToolIds = new Set<string>();
  private readonly pendingRequests = new Map<string, PendingCodexServerRequest>();
  private stopping = false;

  constructor(private readonly opts: CodexAppServerDriverOptions) {}

  isAlive(): boolean {
    return Boolean(this.child && this.rpc && !this.rpc.isClosed);
  }

  private ensureProcess(): void {
    if (this.isAlive()) return;
    const [bin, ...args] = this.opts.argv;
    if (!bin) throw new Error("Codex app-server driver requires a binary in argv");

    this.stopping = false;
    this.threadId = null;
    this.activeTurnId = null;
    this.initPromise = null;
    this.pendingRequests.clear();
    this.streamedItemIds.clear();
    this.startedToolIds.clear();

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
        this.activeTurnId = null;
        this.threadId = null;
        this.initPromise = null;
        this.pendingRequests.clear();
        this.child = null;
        this.rpc = null;
        if (!this.stopping) {
          this.opts.callbacks.onProcessExit(code, signal, stderrLines);
        }
      },
    });
  }

  private async ensureThread(): Promise<string> {
    this.ensureProcess();
    if (this.threadId) return this.threadId;
    if (!this.initPromise) {
      this.initPromise = this.runHandshake().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    if (!this.threadId) throw new Error("Codex app-server handshake returned no threadId");
    return this.threadId;
  }

  private async runHandshake(): Promise<void> {
    if (!this.rpc) throw new Error("Codex app-server transport closed");

    await this.rpc.request(
      "initialize",
      {
        clientInfo: { name: "hq2", title: "hq2", version: "0.1.0" },
        capabilities: null,
      },
      15_000,
    );
    this.rpc.notify("initialized");

    const cfg = this.opts.config;
    const sharedParams: Record<string, unknown> = {
      cwd: this.opts.cwd,
      ...(cfg?.model ? { model: cfg.model } : {}),
      ...(cfg?.approvalPolicy ? { approvalPolicy: cfg.approvalPolicy } : {}),
      ...(cfg?.sandbox ? { sandbox: cfg.sandbox } : {}),
      ...(cfg?.developerInstructions ? { developerInstructions: cfg.developerInstructions } : {}),
      ...(cfg?.config ? { config: cfg.config } : {}),
    };

    let result: Record<string, unknown> | null = null;
    if (this.opts.resumeThreadId) {
      try {
        result = await this.rpc.request<Record<string, unknown>>(
          "thread/resume",
          {
            threadId: this.opts.resumeThreadId,
            ...sharedParams,
            excludeTurns: true,
          },
          20_000,
        );
      } catch {
        result = null;
      }
    }

    if (!result) {
      result = await this.rpc.request<Record<string, unknown>>(
        "thread/start",
        sharedParams,
        20_000,
      );
    }

    const threadObj = result?.thread as Record<string, unknown> | undefined;
    const tid =
      (typeof threadObj?.id === "string" && threadObj.id) ||
      (typeof result?.threadId === "string" && result.threadId) ||
      this.opts.resumeThreadId ||
      "";
    if (!tid) throw new Error("Codex app-server did not return a thread ID");
    this.threadId = tid;
    this.opts.callbacks.onSessionId(tid);

    const model = typeof result?.model === "string" ? result.model.trim() : "";
    if (model) this.opts.callbacks.onModel(model);
  }

  async startTurn(prompt: string, opts?: StartTurnOptions): Promise<void> {
    let threadId: string;
    try {
      threadId = await this.ensureThread();
    } catch (err) {
      // Handshake/thread setup failed before `turn/start` was written: stop child and mark pre-prompt.
      await this.stop(true);
      throw markPrePromptFailure(err);
    }
    if (!this.rpc || this.rpc.isClosed || !this.child?.stdin || this.child.stdin.destroyed) {
      throw markPrePromptFailure(new Error("Codex app-server transport closed"));
    }

    this.turnStartedMs = Date.now();
    this.lastInputTokens = undefined;
    this.lastOutputTokens = undefined;
    this.streamedItemIds.clear();
    this.startedToolIds.clear();
    this.opts.callbacks.onActiveAction("Thinking");

    opts?.onBeforePromptWrite?.();

    const res = await this.rpc.request<Record<string, unknown>>(
      "turn/start",
      {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        ...(this.opts.config?.effort ? { effort: this.opts.config.effort } : {}),
      },
      20_000,
    );

    const turnObj = res?.turn as Record<string, unknown> | undefined;
    if (typeof turnObj?.id === "string") {
      this.activeTurnId = turnObj.id;
    }
  }

  async steerTurn(
    prompt: string,
    _source?: UserMessageSource,
    _steerSeq?: number,
    opts?: StartTurnOptions,
  ): Promise<boolean | { uncertain: true; error?: string }> {
    if (!this.rpc || this.rpc.isClosed || !this.threadId || !this.activeTurnId) return false;
    if (this.pendingRequests.size > 0) return false;
    if (!this.child?.stdin || this.child.stdin.destroyed) return false;
    opts?.onBeforePromptWrite?.();
    try {
      await this.rpc.request(
        "turn/steer",
        {
          threadId: this.threadId,
          expectedTurnId: this.activeTurnId,
          input: [{ type: "text", text: prompt, text_elements: [] }],
        },
        10_000,
      );
      return true;
    } catch (err) {
      // Explicit JSON-RPC error response (numeric `.code`) means the server explicitly refused
      // `turn/steer` (e.g. turn already finished) -> safe to fall back to queueing.
      // Transport disconnect / timeout AFTER `turn/steer` was written to stdin -> post-write
      // `"uncertain"` so callers never enqueue a duplicate!
      const hasRpcCode =
        Boolean(err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "number");
      if (hasRpcCode) {
        return false;
      }
      return {
        uncertain: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async interruptTurn(): Promise<boolean> {
    if (!this.rpc || !this.threadId || !this.activeTurnId) return false;
    try {
      await this.rpc.request(
        "turn/interrupt",
        { threadId: this.threadId, turnId: this.activeTurnId },
        10_000,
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
    const pending = this.pendingRequests.get(interactionId);
    if (!pending || !this.rpc) return false;
    if (pending.kind === "permissions_approval") {
      const { decision } = response;
      const denied = decision === "deny";
      if (!denied && decision !== "allow" && decision !== "allow_session" && decision !== "allow_always") {
        return false;
      }
      const ok = this.rpc.respondResult(pending.rpcId, {
        permissions: denied ? {} : pending.permissions,
        scope: decision === "allow_session" ? "session" : "turn",
      });
      if (ok) {
        this.pendingRequests.delete(interactionId);
        this.opts.callbacks.onInteractionResolved(interactionId, denied ? "denied" : "approved", response.comment);
      }
      return ok;
    }
    this.pendingRequests.delete(interactionId);

    if (pending.kind === "user_input") {
      const answersMap: Record<string, { answers: string[] }> = {};
      if (response.answers && Object.keys(response.answers).length > 0) {
        for (const [qId, vals] of Object.entries(response.answers)) {
          answersMap[qId] = { answers: vals };
        }
      } else if (pending.questions && pending.questions.length > 0) {
        const firstQ = pending.questions[0]!;
        const text =
          response.comment?.trim() ||
          response.optionId?.trim() ||
          (response.decision === "deny" ? "Declined" : "Approved");
        answersMap[firstQ.id] = { answers: [text] };
      }
      const ok = this.rpc.respondResult(pending.rpcId, { answers: answersMap });
      this.opts.callbacks.onInteractionResolved(
        interactionId,
        response.decision === "deny" ? "denied" : "approved",
        response.comment,
      );
      return ok;
    }

    const decision =
      response.optionId === "acceptForSession" ||
      response.optionId === "allow_always" ||
      response.decision === "allow_session" ||
      response.decision === "allow_always"
        ? "acceptForSession"
        : response.optionId === "decline" || response.decision === "deny"
          ? "decline"
          : "accept";

    const ok = this.rpc.respondResult(pending.rpcId, { decision });
    this.opts.callbacks.onInteractionResolved(
      interactionId,
      decision === "decline" ? "denied" : "approved",
      response.comment,
    );
    return ok;
  }

  async stop(force = false): Promise<void> {
    this.stopping = true;
    if (this.activeTurnId && this.threadId && this.rpc && !force) {
      await this.rpc
        .request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurnId }, 1_500)
        .catch(() => {});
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
    this.threadId = null;
    this.activeTurnId = null;
    this.initPromise = null;
    this.pendingRequests.clear();
  }

  private handleNotification(msg: JsonRpcNotificationMessage): void {
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};
    const method = msg.method;

    if (method === "thread/started") {
      const thread = params.thread as Record<string, unknown> | undefined;
      if (typeof thread?.id === "string" && thread.id) {
        this.threadId = thread.id;
        this.opts.callbacks.onSessionId(thread.id);
      }
      return;
    }

    if (method === "turn/started") {
      const turn = params.turn as Record<string, unknown> | undefined;
      if (typeof turn?.id === "string") this.activeTurnId = turn.id;
      this.opts.callbacks.onActiveAction("Working");
      return;
    }

    if (method === "item/agentMessage/delta") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (itemId) this.streamedItemIds.add(itemId);
      if (delta) this.opts.callbacks.onAssistantDelta(delta);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (itemId) this.streamedItemIds.add(itemId);
      if (delta) this.opts.callbacks.onThinkingDelta(delta);
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (itemId && delta) this.opts.callbacks.onToolOutputDelta(itemId, delta);
      return;
    }

    if (method === "item/started") {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      this.handleThreadItem(item, false);
      return;
    }

    if (method === "item/completed") {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      this.handleThreadItem(item, true);
      return;
    }

    if (method === "turn/plan/updated") {
      const rawPlan = Array.isArray(params.plan) ? params.plan : [];
      const steps: PlanStep[] = [];
      for (const entry of rawPlan) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const step = typeof rec.step === "string" ? rec.step.trim() : "";
        if (!step) continue;
        const rawSt = typeof rec.status === "string" ? rec.status.toLowerCase() : "pending";
        steps.push({
          step,
          status:
            rawSt === "completed"
              ? "completed"
              : rawSt === "inprogress" || rawSt === "in_progress"
                ? "in_progress"
                : "pending",
        });
      }
      if (steps.length > 0) {
        this.opts.callbacks.onPlanUpdate({
          explanation: typeof params.explanation === "string" ? params.explanation : undefined,
          steps,
          updatedAt: new Date().toISOString(),
        });
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage as Record<string, unknown> | undefined;
      const last = usage?.last as Record<string, unknown> | undefined;
      const total = usage?.total as Record<string, unknown> | undefined;
      const windowSize =
        typeof usage?.modelContextWindow === "number" ? usage.modelContextWindow : undefined;
      const lastTotal =
        typeof last?.totalTokens === "number"
          ? last.totalTokens
          : typeof last?.inputTokens === "number"
            ? last.inputTokens
            : undefined;
      if (typeof total?.inputTokens === "number") this.lastInputTokens = total.inputTokens;
      if (typeof total?.outputTokens === "number") this.lastOutputTokens = total.outputTokens;
      const used = lastTotal ?? (typeof total?.totalTokens === "number" ? total.totalTokens : undefined);
      if (used !== undefined || windowSize !== undefined) {
        this.opts.callbacks.onContextUsage({
          usedTokens: used,
          contextWindow: windowSize,
          percentUsed:
            used !== undefined && windowSize && windowSize > 0
              ? Math.min(100, Math.round((used / windowSize) * 100))
              : undefined,
        });
      }
      return;
    }

    if (method === "thread/compacted") {
      this.opts.callbacks.onCompaction({
        preTokens: typeof params.preTokens === "number" ? params.preTokens : undefined,
        postTokens: typeof params.postTokens === "number" ? params.postTokens : undefined,
        trigger: "auto",
      });
      return;
    }

    if (method === "model/rerouted" || method === "thread/updated" || method === "turn/started") {
      const turn = params.turn as Record<string, unknown> | undefined;
      const thread = params.thread as Record<string, unknown> | undefined;
      const nextModel =
        (typeof params.toModel === "string" && params.toModel.trim()) ||
        (typeof params.model === "string" && params.model.trim()) ||
        (typeof turn?.model === "string" && turn.model.trim()) ||
        (typeof thread?.model === "string" && thread.model.trim()) ||
        "";
      if (nextModel) {
        this.opts.callbacks.onModel(nextModel);
      }
      return;
    }

    if (method === "account/rateLimits/updated") {
      const signal = parseCodexRateLimitsUpdate(params);
      if (signal) {
        this.opts.callbacks.onQuotaSignal?.(signal);
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = typeof turn?.status === "string" ? turn.status : "completed";
      this.activeTurnId = null;
      if (status === "failed") {
        const err = turn?.error as Record<string, unknown> | undefined;
        const errMsg =
          (typeof err?.message === "string" && err.message) || "Codex turn failed";
        const errInfo =
          typeof err?.codexErrorInfo === "string"
            ? err.codexErrorInfo
            : err?.codexErrorInfo && typeof err.codexErrorInfo === "object"
              ? JSON.stringify(err.codexErrorInfo)
              : "";
        const quotaSignal = detectQuotaSignalFromText(
          "codex",
          errInfo ? `${errInfo}: ${errMsg}` : errMsg,
        );
        if (quotaSignal) {
          this.opts.callbacks.onQuotaSignal?.(quotaSignal);
        } else {
          this.opts.callbacks.onError(errMsg);
        }
      }
      this.opts.callbacks.onTurnCompleted({
        durationMs: Math.max(0, Date.now() - this.turnStartedMs),
        inputTokens: this.lastInputTokens,
        outputTokens: this.lastOutputTokens,
        interrupted: status === "interrupted",
      });
      return;
    }

    if (method === "error") {
      const errObj = params.error as Record<string, unknown> | undefined;
      const errMsg =
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof params.message === "string" && params.message) ||
        "Codex app-server error";
      const errInfo =
        typeof errObj?.codexErrorInfo === "string"
          ? errObj.codexErrorInfo
          : errObj?.codexErrorInfo && typeof errObj.codexErrorInfo === "object"
            ? JSON.stringify(errObj.codexErrorInfo)
            : "";
      const quotaSignal = detectQuotaSignalFromText(
        "codex",
        errInfo ? `${errInfo}: ${errMsg}` : errMsg,
      );
      if (quotaSignal) {
        this.opts.callbacks.onQuotaSignal?.(quotaSignal);
      } else {
        this.opts.callbacks.onError(errMsg);
      }
    }
  }

  private handleThreadItem(item: Record<string, unknown>, completed: boolean): void {
    const itemType = typeof item.type === "string" ? item.type : "";
    const itemId = typeof item.id === "string" ? item.id : "";

    if (itemType === "agentMessage" && completed) {
      if (itemId && this.streamedItemIds.has(itemId)) return;
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text) this.opts.callbacks.onAssistantMessage(text);
      return;
    }

    if (itemType === "reasoning" && completed) {
      if (itemId && this.streamedItemIds.has(itemId)) return;
      const summary = Array.isArray(item.summary)
        ? (item.summary as string[]).filter(Boolean).join("\n")
        : "";
      const content = Array.isArray(item.content)
        ? (item.content as string[]).filter(Boolean).join("\n")
        : "";
      const text = (summary || content).trim();
      if (text) this.opts.callbacks.onThinkingComplete(text);
      return;
    }

    if (itemType === "commandExecution") {
      const cmd = typeof item.command === "string" ? item.command : "";
      const callId = itemId || `cmd:${cmd}`;
      if (!this.startedToolIds.has(callId)) {
        this.startedToolIds.add(callId);
        this.opts.callbacks.onToolStart({
          callId,
          name: "Bash",
          input: { command: cmd },
          target: cmd,
        });
      }
      if (completed) {
        const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined;
        const status = typeof item.status === "string" ? item.status : "";
        this.opts.callbacks.onToolResult({
          callId,
          output: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
          exitCode,
          isError: status === "failed" || status === "declined" || (exitCode !== undefined && exitCode !== 0),
        });
      }
      return;
    }

    if (itemType === "fileChange") {
      const changes = Array.isArray(item.changes)
        ? (item.changes as Array<{ path?: string; kind?: unknown; diff?: string }>)
        : [];
      const paths = changes.map((c) => c.path).filter(Boolean).join(", ");
      const callId = itemId || `edit:${paths}`;
      if (!this.startedToolIds.has(callId)) {
        this.startedToolIds.add(callId);
        this.opts.callbacks.onToolStart({
          callId,
          name: "Edit",
          input: { path: paths },
          target: paths,
        });
      }
      if (completed) {
        const combinedDiff = changes.map((c) => c.diff ?? "").filter(Boolean).join("\n");
        const status = typeof item.status === "string" ? item.status : "";
        this.opts.callbacks.onToolResult({
          callId,
          output: changes.map((c) => `${c.path ?? ""}`).filter(Boolean).join("\n"),
          diff: combinedDiff ? parseUnifiedDiffPreview(combinedDiff) : undefined,
          isError: status === "failed" || status === "declined",
        });
      }
      return;
    }

    if (itemType === "mcpToolCall") {
      const server = typeof item.server === "string" ? item.server : "mcp";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const callId = itemId || `mcp:${server}:${tool}`;
      if (!this.startedToolIds.has(callId)) {
        this.startedToolIds.add(callId);
        this.opts.callbacks.onToolStart({
          callId,
          name: `${server}:${tool}`,
          input: item.arguments,
        });
      }
      if (completed) {
        const err = item.error as Record<string, unknown> | undefined;
        this.opts.callbacks.onToolResult({
          callId,
          output: err?.message ?? item.result ?? "",
          isError: item.status === "failed" || Boolean(err),
        });
      }
      return;
    }

    if (itemType === "collabAgentToolCall") {
      const callId = itemId || `collab:${Date.now()}`;
      const prompt = typeof item.prompt === "string" ? item.prompt : "";
      if (!this.startedToolIds.has(callId)) {
        this.startedToolIds.add(callId);
        this.opts.callbacks.onToolStart({
          callId,
          name: "Agent",
          target: prompt || String(item.tool ?? "subagent"),
          subagent: {
            role: typeof item.model === "string" ? item.model : "subagent",
            description: prompt || undefined,
          },
        });
      }
      if (completed) {
        this.opts.callbacks.onToolResult({
          callId,
          isError: item.status === "failed",
        });
      }
    }
  }

  private handleServerRequest(req: JsonRpcRequestMessage): void {
    const params = (req.params as Record<string, unknown> | undefined) ?? {};
    const interactionId = `codex-req-${String(req.id)}`;

    if (req.method === "item/permissions/requestApproval") {
      const { permissions, reason } = params;
      if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
        this.rpc?.respondError(req.id, -32602, "Expected a Codex permission profile");
        return;
      }
      this.pendingRequests.set(interactionId, { rpcId: req.id, kind: "permissions_approval", permissions });
      this.opts.callbacks.onInteractionRequest({
        id: interactionId,
        kind: "permission",
        title: "Grant additional permissions?",
        detail: [JSON.stringify(permissions), typeof reason === "string" && reason].filter(Boolean).join(" — "),
        options: [
          { id: "allow", label: "Approve for this turn", decision: "allow" },
          { id: "allow_session", label: "Allow for this session", decision: "allow_session" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: new Date().toISOString(),
      });
      return;
    }

    if (req.method === "item/commandExecution/requestApproval") {
      const cmd = typeof params.command === "string" ? params.command : "";
      const deniedPrefixes = this.opts.config?.deniedCommandPrefixes;
      if (deniedPrefixes && deniedPrefixes.length > 0 && cmd.trim()) {
        const lowerCmd = cmd.trim().toLowerCase();
        const blocked = deniedPrefixes.some((p) => {
          const prefix = p.trim().toLowerCase();
          return Boolean(
            prefix &&
              (lowerCmd === prefix ||
                lowerCmd.startsWith(`${prefix} `) ||
                lowerCmd.includes(`&& ${prefix}`) ||
                lowerCmd.includes(`; ${prefix}`) ||
                lowerCmd.includes(`| ${prefix}`)),
          );
        });
        if (blocked) {
          this.rpc?.respondResult(req.id, { decision: "decline" });
          return;
        }
      }
      const reason = typeof params.reason === "string" ? params.reason : "";
      const detail = [cmd, reason].filter(Boolean).join(" — ");
      this.pendingRequests.set(interactionId, {
        rpcId: req.id,
        kind: "command_approval",
      });
      const options: InteractionOption[] = [
        { id: "accept", label: "Allow once", decision: "allow" },
        { id: "acceptForSession", label: "Allow command", decision: "allow_session" },
        { id: "allow_always", label: "Allow always", decision: "allow_always" },
        { id: "decline", label: "Deny", decision: "deny" },
      ];
      const interaction: PendingInteraction = {
        id: interactionId,
        kind: "permission",
        toolName: "Bash",
        title: "Approve command execution?",
        detail: detail || undefined,
        options,
        allowComment: true,
        requestedAt: new Date().toISOString(),
      };
      this.opts.callbacks.onInteractionRequest(interaction);
      return;
    }

    if (req.method === "item/fileChange/requestApproval") {
      const reason = typeof params.reason === "string" ? params.reason : "";
      const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot : "";
      this.pendingRequests.set(interactionId, {
        rpcId: req.id,
        kind: "file_approval",
      });
      const options: InteractionOption[] = [
        { id: "accept", label: "Allow once", decision: "allow" },
        { id: "acceptForSession", label: "Allow edits", decision: "allow_session" },
        { id: "allow_always", label: "Allow always", decision: "allow_always" },
        { id: "decline", label: "Deny", decision: "deny" },
      ];
      const interaction: PendingInteraction = {
        id: interactionId,
        kind: "permission",
        toolName: "Edit",
        title: "Approve file changes?",
        detail: [grantRoot, reason].filter(Boolean).join(" — ") || undefined,
        options,
        allowComment: true,
        requestedAt: new Date().toISOString(),
      };
      this.opts.callbacks.onInteractionRequest(interaction);
      return;
    }

    if (req.method === "item/tool/requestUserInput") {
      const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
      const questions: InteractionQuestion[] = rawQuestions
        .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
        .map((q, idx) => ({
          id: typeof q.id === "string" ? q.id : `q-${idx + 1}`,
          header: typeof q.header === "string" ? q.header : undefined,
          question: typeof q.question === "string" ? q.question : "Please respond:",
          isOther: q.isOther === true,
          options: Array.isArray(q.options)
            ? (q.options as Array<Record<string, unknown>>)
                .filter((o) => typeof o.label === "string")
                .map((o) => ({
                  label: o.label as string,
                  description: typeof o.description === "string" ? o.description : undefined,
                }))
            : undefined,
        }));

      this.pendingRequests.set(interactionId, {
        rpcId: req.id,
        kind: "user_input",
        questions,
      });

      const firstQ = questions[0];
      const options: InteractionOption[] = (firstQ?.options ?? []).map((o) => ({
        id: o.label,
        label: o.label,
        description: o.description,
      }));
      const interaction: PendingInteraction = {
        id: interactionId,
        kind: "question",
        title: firstQ?.header || "Agent Question",
        detail: firstQ?.question,
        options,
        questions,
        allowComment: true,
        requestedAt: new Date().toISOString(),
      };
      this.opts.callbacks.onInteractionRequest(interaction);
      return;
    }

    this.rpc?.respondError(req.id, -32601, `Unsupported Codex server request: ${req.method}`);
  }
}
