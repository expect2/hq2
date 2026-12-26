import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type {
  EffortLevel,
  HarnessId,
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
  markPrePromptFailure,
  parseUnifiedDiffPreview,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
  type StartTurnOptions,
} from "./types.js";
import { detectQuotaSignalFromText } from "../quota.js";
import { isAutoApprovableHq2Command } from "./hq2-command-allowlist.js";

interface PendingAcpPermission {
  rpcId: string | number;
  toolName: string;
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

/** Grok's `reasoning_effort` values, mapped from hq2's effort scale (falling back downwards). */
function grokEffortCandidates(effort: EffortLevel): string[] {
  switch (effort) {
    case "max":
      return ["max", "xhigh", "high"];
    case "xhigh":
      return ["xhigh", "high"];
    case "low":
      return ["low", "minimal"];
    default:
      return [effort];
  }
}

interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  values: string[];
}

function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    const values = Array.isArray(rec.options)
      ? (rec.options as unknown[])
          .map((o) =>
            typeof o === "string"
              ? o
              : o && typeof o === "object" && typeof (o as Record<string, unknown>).value === "string"
                ? ((o as Record<string, unknown>).value as string)
                : "",
          )
          .filter((v) => v.length > 0)
      : [];
    out.push({
      id: rec.id,
      category: typeof rec.category === "string" ? rec.category : undefined,
      currentValue: typeof rec.currentValue === "string" ? rec.currentValue : undefined,
      values,
    });
  }
  return out;
}

function findConfigOption(options: AcpConfigOption[], id: string, category: string): AcpConfigOption | undefined {
  return (
    options.find((o) => o.id.toLowerCase() === id) ??
    options.find((o) => o.category?.toLowerCase() === category)
  );
}

/** Shell-exec tools: the only ones whose command the hq2 allowlist may auto-approve. */
const SHELL_EXEC_TOOL_NAMES = new Set(["run_terminal_command", "bash", "run_command", "shell", "shell_command"]);

function extractAcpCommand(rawInput: unknown): string {
  if (typeof rawInput === "string") return rawInput;
  if (rawInput && typeof rawInput === "object") {
    const rec = rawInput as Record<string, unknown>;
    if (typeof rec.command === "string") return rec.command;
    if (typeof rec.CommandLine === "string") return rec.CommandLine;
  }
  return "";
}

/** Grok's `_meta["x.ai/tool"]` descriptor on tool calls and permission requests. */
function xaiToolName(rec: Record<string, unknown>): string | undefined {
  const meta = rec._meta as Record<string, unknown> | undefined;
  const tool = meta?.["x.ai/tool"] as Record<string, unknown> | undefined;
  return typeof tool?.name === "string" && tool.name.trim() ? tool.name.trim() : undefined;
}

/** An MCP tool call named by a permission request's structured fields (never its title). */
export interface AcpMcpToolCallIdentity {
  serverName: string;
  toolName: string;
  arguments?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Antigravity: `rawInput: { ServerName, ToolName, Arguments }`. */
function extractAgyMcpToolCall(toolCall: Record<string, unknown>): AcpMcpToolCallIdentity | null {
  const rawRec = toolCall.rawInput;
  if (!isPlainRecord(rawRec)) return null;
  const serverName = typeof rawRec.ServerName === "string" ? rawRec.ServerName : undefined;
  const toolName = typeof rawRec.ToolName === "string" ? rawRec.ToolName : undefined;
  if (serverName === undefined || toolName === undefined) return null;
  const args = Object.prototype.hasOwnProperty.call(rawRec, "Arguments")
    ? rawRec.Arguments
    : Object.prototype.hasOwnProperty.call(rawRec, "arguments")
      ? rawRec.arguments
      : undefined;
  return { serverName, toolName, arguments: args };
}

const GROK_USE_TOOL_KEYS = new Set(["variant", "tool_name", "tool_input"]);

/**
 * Grok 1.0.106 asks for MCP calls through its `use_tool` meta-tool (captured live):
 * `toolCall._meta["x.ai/tool"].name === "use_tool"` and
 * `rawInput: { variant: "UseTool", tool_name: "<server>__<tool>", tool_input: {…} }`.
 * Grok admits catalog keys with exactly one `__`, so the split is unambiguous. Only the inline
 * form matches: the file forms (`file`, `tool_input_file`) or any extra key fall through to Activity.
 */
function extractGrokMcpToolCall(toolCall: Record<string, unknown>): AcpMcpToolCallIdentity | null {
  const meta = toolCall._meta;
  if (!isPlainRecord(meta)) return null;
  const xaiTool = meta["x.ai/tool"];
  if (!isPlainRecord(xaiTool) || xaiTool.name !== "use_tool") return null;
  const rawRec = toolCall.rawInput;
  if (!isPlainRecord(rawRec)) return null;
  const keys = Object.keys(rawRec);
  if (keys.length !== GROK_USE_TOOL_KEYS.size || !keys.every((k) => GROK_USE_TOOL_KEYS.has(k))) return null;
  if (rawRec.variant !== "UseTool") return null;
  const qualified = rawRec.tool_name;
  if (typeof qualified !== "string") return null;
  const sep = qualified.indexOf("__");
  if (sep <= 0 || qualified.indexOf("__", sep + 1) !== -1) return null;
  const serverName = qualified.slice(0, sep);
  const toolName = qualified.slice(sep + 2);
  if (!toolName || toolName.startsWith("_") || serverName.endsWith("_")) return null;
  if (!isPlainRecord(rawRec.tool_input)) return null;
  return { serverName, toolName, arguments: rawRec.tool_input };
}

/**
 * The structured MCP call identity for this harness's permission-request shape, or `null`.
 * Fails closed: only `agy` and `grok` have a captured shape; any other harness (e.g. a plugin
 * ACP harness) gets `null`, so its MCP calls always go to Activity.
 */
export function extractAcpMcpToolCall(
  harness: HarnessId,
  toolCall: Record<string, unknown>,
): AcpMcpToolCallIdentity | null {
  if (harness === "agy") return extractAgyMcpToolCall(toolCall);
  if (harness === "grok") return extractGrokMcpToolCall(toolCall);
  return null;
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

  private child: ChildProcess | null = null;
  private rpc: JsonRpcStdioTransport | null = null;
  private acpSessionId: string | null = null;
  private initialized = false;
  private pendingSessionId: string | null = null;
  private pendingSessionResp: Record<string, unknown> | null = null;
  private initPromise: Promise<void> | null = null;
  private turnActive = false;
  /** Grok may submit a synthetic prompt without an hq2 session/prompt RPC. */
  private grokNativeTurn?: { promptId?: string; startedAtMs?: number; synthetic: boolean; hadOutput: boolean };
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
  /** True while `session/load` replays history as `session/update` notifications. */
  private replayingHistory = false;
  private resumePreamblePending = false;
  /** Per-turn facts used to explain an unexpected `stopReason: "cancelled"`. */
  private turnPlanHeld: string | null = null;
  private turnRefusedClientRequest: string | null = null;
  private turnDenial: { tool: string; byPolicy: boolean } | null = null;

  constructor(private readonly opts: AcpProtocolDriverOptions) {}

  private get harness(): HarnessId {
    return this.opts.acpConfig?.harness ?? "agy";
  }

  private get harnessLabel(): string {
    return this.harness === "agy" ? "Antigravity" : this.harness === "grok" ? "Grok" : this.harness;
  }

  get supportsSteer(): boolean {
    return this.opts.acpConfig?.supportsSteer ?? true;
  }

  isAlive(): boolean {
    return Boolean(this.child && this.rpc && !this.rpc.isClosed);
  }

  private ensureProcess(): void {
    if (this.isAlive()) return;
    const [bin, ...args] = this.opts.argv;
    if (!bin) throw new Error("ACP driver requires a binary in argv");

    this.stopping = false;
    this.grokNativeTurn = undefined;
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
        // A late exit from a child this driver already replaced must not tear down the new one.
        if (this.child !== child) return;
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
    const isGrok = this.harness === "grok";
    const meta: Record<string, unknown> = { ...(cfg?.sessionMeta ?? {}) };
    if (cfg?.systemPromptAppend) {
      if (isGrok) {
        // Grok appends `_meta.rules` to the system prompt it stores with the session.
        meta.rules = cfg.systemPromptAppend;
      } else {
        meta.antigravity = { systemPrompt: { append: cfg.systemPromptAppend } };
      }
    }
    const metaPayload = Object.keys(meta).length > 0 ? meta : undefined;

    let sid = this.pendingSessionId;
    let sessionResp: Record<string, unknown> | null = this.pendingSessionResp;

    let resumeId = this.opts.resumeSessionId;
    if (!sid && cfg?.forkFromSessionId) {
      // Fork the imported conversation first; never silently continue the original instead.
      const forked = await this.rpc.request<Record<string, unknown>>(
        "_x.ai/session/fork",
        {
          sourceSessionId: cfg.forkFromSessionId,
          sourceCwd: this.opts.cwd,
          newCwd: this.opts.cwd,
        },
        30_000,
      );
      const newId = typeof forked?.newSessionId === "string" ? forked.newSessionId : "";
      if (!newId) throw new Error(`${this.harnessLabel} did not return a forked session id.`);
      resumeId = newId;
    }

    if (!sid && resumeId) {
      // Grok replays the whole history on `session/load`; `session/resume` reattaches silently.
      const methods = isGrok ? ["session/resume", "session/load"] : ["session/load", "session/resume"];
      for (const method of methods) {
        try {
          this.replayingHistory = true;
          const resumed = await this.rpc.request<Record<string, unknown>>(
            method,
            {
              sessionId: resumeId,
              cwd: this.opts.cwd,
              mcpServers,
              ...(metaPayload ? { _meta: metaPayload } : {}),
            },
            20_000,
          );
          sessionResp = resumed ?? { sessionId: resumeId };
          sid = (typeof sessionResp.sessionId === "string" && sessionResp.sessionId) || resumeId;
          break;
        } catch {
          sid = null;
          sessionResp = null;
        } finally {
          this.replayingHistory = false;
        }
      }
      if (sid) {
        if (cfg?.resumePromptPreamble) this.resumePreamblePending = true;
      } else if (isGrok) {
        this.opts.callbacks.onNotice(
          `Couldn't reopen the earlier ${this.harnessLabel} conversation (${resumeId}); starting a new one.`,
        );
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
    if ((cfg?.model || cfg?.effort) && this.harness !== "agy") {
      effectiveModel = await this.applyConfigOptions(sid, sessionResp ?? {}, currentModel);
    } else if (cfg?.model || cfg?.effort) {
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

  /**
   * Applies hq2's model and effort through standard ACP `configOptions`
   * (`session/set_config_option`), as Grok advertises them (`model`, and `reasoning_effort` in
   * category `thought_level`). Returns the effective model id.
   */
  private async applyConfigOptions(
    sid: string,
    sessionResp: Record<string, unknown>,
    currentModel: string | undefined,
  ): Promise<string | undefined> {
    const cfg = this.opts.acpConfig;
    if (!this.rpc) throw new Error("ACP transport unavailable");
    let options = parseAcpConfigOptions(sessionResp.configOptions);
    const label = this.harnessLabel;
    let effectiveModel = findConfigOption(options, "model", "model")?.currentValue ?? currentModel;
    const setOption = async (configId: string, value: string): Promise<void> => {
      const res = await this.rpc!.request<Record<string, unknown>>(
        "session/set_config_option",
        { sessionId: sid, configId, value },
        10_000,
      );
      const next = parseAcpConfigOptions(res?.configOptions);
      if (next.length > 0) options = next;
    };

    if (cfg?.model) {
      const modelOpt = findConfigOption(options, "model", "model");
      if (!modelOpt) {
        throw new Error(`${label} ACP server did not advertise model selection while model "${cfg.model}" was requested.`);
      }
      const wanted = cfg.model.trim().toLowerCase();
      const value = modelOpt.values.find((v) => v.toLowerCase() === wanted);
      if (!value) {
        throw new Error(
          `${label} does not offer model "${cfg.model}" (available: ${modelOpt.values.join(", ") || "none"}).`,
        );
      }
      if (value !== modelOpt.currentValue) {
        try {
          await setOption(modelOpt.id, value);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Failed to switch ${label} model to "${value}" (active model remains "${effectiveModel ?? "unknown"}"): ${reason}`,
          );
        }
      }
      effectiveModel = value;
    }

    if (cfg?.effort) {
      const effortOpt = findConfigOption(options, "reasoning_effort", "thought_level");
      const value = effortOpt
        ? grokEffortCandidates(cfg.effort)
            .map((c) => effortOpt.values.find((v) => v.toLowerCase() === c))
            .find((v): v is string => Boolean(v))
        : undefined;
      if (!effortOpt || !value) {
        this.opts.callbacks.onNotice(
          `${label} model ${effectiveModel ?? ""} doesn't offer effort "${cfg.effort}"; using its default.`.replace(/\s+/g, " "),
        );
      } else if (value !== effortOpt.currentValue) {
        try {
          await setOption(effortOpt.id, value);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(`Failed to set ${label} reasoning effort to "${value}": ${reason}`);
        }
      }
    }
    return effectiveModel;
  }

  private resetTurnActivity(): void {
    this.cancellingTurn = false;
    this.turnStartedMs = Date.now();
    this.turnAssistantText = "";
    this.turnToolCount = 0;
    this.turnPlanHeld = null;
    this.turnRefusedClientRequest = null;
    this.turnDenial = null;
    this.startedTools.clear();
  }

  async startTurn(prompt: string, opts?: StartTurnOptions): Promise<void> {
    let sessionId: string;
    try {
      sessionId = await this.ensureSession();
    } catch (err) {
      // Session startup failed before `session/prompt` was written: stop child and mark pre-prompt.
      await this.stop(true);
      throw markPrePromptFailure(err);
    }
    if (!this.rpc || this.rpc.isClosed) {
      throw markPrePromptFailure(new Error("ACP transport closed"));
    }

    this.grokNativeTurn = undefined;
    this.turnActive = true;
    this.hadPriorResolvedInTurn = false;
    this.lastPriorResolvedResult = null;
    this.resetTurnActivity();
    this.opts.callbacks.onActiveAction("Thinking");

    let text = prompt;
    const preamble = this.opts.acpConfig?.resumePromptPreamble?.trim();
    if (this.resumePreamblePending && preamble) {
      text = `${preamble}\n\n${prompt}`;
    }
    this.resumePreamblePending = false;

    opts?.onBeforePromptWrite?.();

    const promptPromise = this.rpc.request<Record<string, unknown>>("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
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
    opts?: StartTurnOptions,
  ): Promise<boolean | { rejected: true; error?: string } | { uncertain: true; error?: string }> {
    if (!this.rpc || this.rpc.isClosed || !this.acpSessionId || !this.turnActive) return false;
    if (this.pendingPermissions.size > 0) return false;
    let writeTriggered = false;
    try {
      let settled:
        | boolean
        | { rejected: true; error?: string }
        | { uncertain: true; error?: string }
        | null = null;
      let resolveOutcome!: (
        outcome:
          | boolean
          | { rejected: true; error?: string }
          | { uncertain: true; error?: string },
      ) => void;
      const outcome = new Promise<
        boolean | { rejected: true; error?: string } | { uncertain: true; error?: string }
      >((resolve) => {
        resolveOutcome = resolve;
      });
      const onHandoff = () => {
        if (settled === null) {
          settled = true;
          resolveOutcome(true);
        }
      };
      this.handoffWaiters.add(onHandoff);

      opts?.onBeforePromptWrite?.();
      writeTriggered = true;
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
            // Transport drop/close without a JSON-RPC error code -> `{ uncertain: true }` so we never duplicate.
            // Genuine input/provider JSON-RPC error -> `{ rejected: true, error }` so callers neither
            // queue nor emit a success receipt, while trackPromptRequest records the error once.
            const errMsg = err instanceof Error ? err.message : String(err);
            const hasRpcCode = Boolean(
              err &&
                typeof err === "object" &&
                "code" in err &&
                typeof (err as { code?: unknown }).code === "number",
            );
            const nextOutcome:
              | boolean
              | { rejected: true; error?: string }
              | { uncertain: true; error?: string } = isExplicitAcpOverlapRefusal(err)
              ? false
              : !hasRpcCode && /exited before|timed out|transport closed/i.test(errMsg)
                ? { uncertain: true, error: errMsg }
                : { rejected: true, error: errMsg };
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
        new Promise<
          boolean | { rejected: true; error?: string } | { uncertain: true; error?: string }
        >((resolve) => {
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
    } catch (err) {
      if (writeTriggered) {
        return { uncertain: true, error: err instanceof Error ? err.message : String(err) };
      }
      return false;
    }
  }

  /** Plain-language reason for a `stopReason: "cancelled"` the human did not ask for. */
  private describeUnexpectedCancel(resMeta: Record<string, unknown> | undefined): string {
    const label = this.harnessLabel;
    if (this.turnPlanHeld !== null) {
      return `${label} finished a plan and is holding in plan mode. Review it above, then change this agent's permissions or reply to continue.`;
    }
    if (this.turnRefusedClientRequest) {
      return `${label} stopped: it asked for "${this.turnRefusedClientRequest}", which hq2 can't show yet. Use /control to answer it in the native CLI.`;
    }
    const category = typeof resMeta?.cancellationCategory === "string" ? resMeta.cancellationCategory : "";
    const ctx = resMeta?.cancellationContext as Record<string, unknown> | undefined;
    const tool =
      this.turnDenial?.tool ||
      (typeof ctx?.tool_name === "string" && ctx.tool_name) ||
      "a tool";
    if (/permissionrejected/i.test(category) || this.turnDenial) {
      return this.turnDenial?.byPolicy
        ? `${label} stopped: hq2 blocked ${tool} for this session.`
        : `${label} stopped after you denied ${tool}. Reply to tell it what to do instead.`;
    }
    if (/permission/i.test(category)) {
      return `${label} stopped: the approval for ${tool} was cancelled before anyone answered it.`;
    }
    const reason = typeof ctx?.reason === "string" && ctx.reason.trim() ? `: ${ctx.reason.trim()}` : "";
    return `${label} cancelled the turn before it finished${category ? ` (${category})` : ""}${reason}.`;
  }

  private emitPromptCompletion(res: Record<string, unknown>, options?: { fromHandoff?: boolean; nativeFollowup?: boolean; durationMs?: number }): void {
    const stopReason = typeof res.stopReason === "string" ? res.stopReason : "";
    const resMeta = res._meta && typeof res._meta === "object" ? (res._meta as Record<string, unknown>) : undefined;
    if (stopReason === "cancelled") this.cancelPendingPermissions();
    if (this.turnToolCount === 0 && this.turnAssistantText.trim()) {
      const quotaSignal = detectQuotaSignalFromText(this.harness, this.turnAssistantText, {
        fromAssistantText: true,
      });
      if (quotaSignal) {
        this.opts.callbacks.onQuotaSignal?.(quotaSignal);
      }
    }
    // Grok reports the turn's totals in `_meta.usage` (all model calls) and the model in `_meta.modelId`.
    const usage =
      (res.usage as Record<string, unknown> | undefined) ??
      (resMeta?.usage as Record<string, unknown> | undefined) ??
      resMeta;
    const model = typeof resMeta?.modelId === "string" && resMeta.modelId.trim() ? resMeta.modelId.trim() : undefined;
    if (model) this.opts.callbacks.onModel(model);

    const userInterrupted = this.cancellingTurn || Boolean(options?.fromHandoff);
    let needsAttention: string | undefined;
    if (stopReason === "cancelled" && !userInterrupted) {
      needsAttention = this.describeUnexpectedCancel(resMeta);
    } else if (stopReason === "refusal") {
      needsAttention = `${this.harnessLabel} refused to continue this turn.`;
    } else if (stopReason === "max_tokens") {
      needsAttention = `${this.harnessLabel} stopped at the model's output limit before finishing.`;
    } else if (stopReason === "max_turn_requests") {
      needsAttention = `${this.harnessLabel} stopped after reaching its limit of model requests for one turn.`;
    } else if (options?.nativeFollowup && stopReason !== "end_turn") {
      needsAttention = `${this.harnessLabel} ended the background turn with an unrecognized outcome. Review the transcript before continuing.`;
    }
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
      durationMs: options?.durationMs ?? Math.max(0, Date.now() - this.turnStartedMs),
      inputTokens,
      outputTokens,
      ...(model ? { model } : {}),
      interrupted: stopReason === "cancelled" && userInterrupted,
      ...(needsAttention ? { needsAttention } : {}),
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
            const quotaSignal = detectQuotaSignalFromText(this.harness, errMsg);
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
          this.emitPromptCompletion(priorRes, { fromHandoff: true });
          return;
        }
        const quotaSignal = detectQuotaSignalFromText(this.harness, errMsg);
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
    if (!approved && this.turnActive) this.turnDenial = { tool: pending.toolName, byPolicy: false };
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
    const grokExtension = this.harness === "grok" && msg.method === "_x.ai/session/update";
    if (msg.method !== "session/update" && !grokExtension) return;
    const params = msg.params as Record<string, unknown> | undefined;
    const update = (params?.update as Record<string, unknown> | undefined) ?? params;
    if (!update || typeof update !== "object") return;

    const kind =
      (typeof update.sessionUpdate === "string" && update.sessionUpdate) ||
      (typeof update.type === "string" && update.type) ||
      "";

    // Grok streams ordinary content over ACP and emits lifecycle events on its own method.
    if (grokExtension && kind !== "hook_execution" && kind !== "turn_completed") return;

    if (
      this.replayingHistory &&
      (kind === "agent_message_chunk" ||
        kind === "agent_thought_chunk" ||
        kind === "user_message_chunk" ||
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "plan")
    ) {
      // History replayed by `session/load` is already in hq2's transcript.
      return;
    }

    // A normal prompt is owned exclusively by its RPC response. Resume/load also emit
    // session updates, but replay must never settle a live turn or release queued work.
    const liveGrok =
      this.harness === "grok" && !this.replayingHistory && !this.stopping &&
      !this.turnActive && this.acpSessionId !== null && params?.sessionId === this.acpSessionId;
    if (liveGrok && kind === "hook_execution" && update.event_name === "user_prompt_submit") {
      this.grokNativeTurn = typeof update.prompt_id === "string" && update.prompt_id.trim()
        ? { promptId: update.prompt_id, synthetic: false, hadOutput: false }
        : undefined;
      return;
    }
    const nativeTurn = liveGrok ? this.grokNativeTurn : undefined;
    const envelope = params?._meta;
    const emittedAtMs = isPlainRecord(envelope) && typeof envelope.agentTimestampMs === "number"
      ? envelope.agentTimestampMs : undefined;
    if (liveGrok && kind === "user_message_chunk") {
      if (isPlainRecord(update._meta) && update._meta.syntheticPrompt === true) {
        if (!nativeTurn?.synthetic) {
          this.resetTurnActivity();
          this.grokNativeTurn = {
            promptId: nativeTurn?.promptId,
            startedAtMs: emittedAtMs,
            synthetic: true,
            hadOutput: false,
          };
        }
      } else {
        this.grokNativeTurn = undefined;
      }
      return;
    }
    if (nativeTurn && kind === "turn_completed") {
      if (nativeTurn.promptId !== undefined) {
        if (nativeTurn.promptId !== update.prompt_id) return;
      } else {
        // Without a submit hook, the synthetic message has no prompt ID. Grok stamps
        // each notification when emitted, so an older helper's late end can be ignored.
        const isLaterHelperEnd =
          typeof update.prompt_id === "string" && update.prompt_id.startsWith("subagent-completed-") &&
          nativeTurn.startedAtMs !== undefined && emittedAtMs !== undefined && emittedAtMs > nativeTurn.startedAtMs;
        if (!isLaterHelperEnd) return;
      }
      this.grokNativeTurn = undefined;
      if (nativeTurn.hadOutput) {
        const elapsed = update.elapsed_ms;
        this.emitPromptCompletion({ stopReason: update.stop_reason, usage: update.usage, _meta: update._meta }, {
          nativeFollowup: true,
          durationMs: typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined,
        });
      }
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) {
        if (nativeTurn?.synthetic) nativeTurn.hadOutput = true;
        if (this.turnAssistantText.length < 1024) {
          this.turnAssistantText += text;
        }
        this.opts.callbacks.onAssistantDelta(text);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractAcpContentText(update.content ?? update.text);
      if (text) {
        if (nativeTurn?.synthetic) nativeTurn.hadOutput = true;
        this.opts.callbacks.onThinkingDelta(text);
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId =
        (typeof update.toolCallId === "string" && update.toolCallId) ||
        (typeof update.id === "string" && update.id) ||
        undefined;
      const rawTitle =
        xaiToolName(update) ||
        (typeof update.title === "string" && update.title.trim()) ||
        (typeof update.name === "string" && update.name.trim()) ||
        (typeof update.kind === "string" && update.kind.trim()) ||
        "Tool";
      const rawInput = update.rawInput ?? update.input ?? update.arguments;
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";

      if (callId && !this.startedTools.has(callId)) {
        if (nativeTurn?.synthetic) nativeTurn.hadOutput = true;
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
        const rawOutRec =
          update.rawOutput && typeof update.rawOutput === "object"
            ? (update.rawOutput as Record<string, unknown>)
            : undefined;
        // Grok's shell results carry raw bytes in `output`; the readable text is `output_for_prompt`.
        const rawOut =
          typeof rawOutRec?.output_for_prompt === "string"
            ? rawOutRec.output_for_prompt
            : update.rawOutput ?? (textParts.length > 0 ? textParts.join("\n") : undefined);
        const exitCode = typeof rawOutRec?.exit_code === "number" ? rawOutRec.exit_code : undefined;
        this.opts.callbacks.onToolResult({
          callId,
          output: rawOut,
          ...(exitCode !== undefined ? { exitCode } : {}),
          isError:
            status === "failed" ||
            status === "error" ||
            status === "cancelled" ||
            (exitCode !== undefined && exitCode !== 0),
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
      const params = (req.params as Record<string, unknown> | undefined) ?? {};
      if (/exit_plan_mode$/.test(req.method)) {
        // Grok asks its client to approve a finished plan. hq2 has no plan-approval card yet, so the
        // plan is shown in the transcript and declining keeps the agent in plan mode; the turn then
        // ends `cancelled`, which surfaces as needs-you with the reason.
        const plan = typeof params.planContent === "string" ? params.planContent.trim() : "";
        this.turnPlanHeld = plan;
        if (plan) this.opts.callbacks.onAssistantMessage(`Plan ready for review:\n\n${plan}`);
      } else if (this.turnActive) {
        this.turnRefusedClientRequest = req.method.replace(/^_?x\.ai\//, "").replace(/_/g, " ");
      }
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
    const nativeToolName = xaiToolName(toolCall);
    const toolKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
    const rawCmdForDeny = extractAcpCommand(toolCall.rawInput);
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
        return lowerName === dl || toolKind === dl || nativeToolName?.toLowerCase() === dl;
      });
      if (matchedDenied) {
        if (this.turnActive) this.turnDenial = { tool: nativeToolName ?? toolName, byPolicy: true };
        const denyOpt =
          acpOptions.find((o) => o.kind.toLowerCase() === "reject_once") ??
          acpOptions.find((o) => mapAcpOptionKind(o.kind) === "deny");
        this.rpc?.respondResult(
          req.id,
          denyOpt
            ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
            : { outcome: { outcome: "cancelled" } },
        );
        return;
      }
    }

    // hq2 coordination commands in an exact allowlisted shape (see hq2-command-allowlist.ts), and
    // only from a shell-exec tool: when grok names the tool it must be a shell tool, otherwise the
    // ACP kind must be `execute`. Everything else goes to the human.
    const isShellExec = nativeToolName
      ? SHELL_EXEC_TOOL_NAMES.has(nativeToolName.toLowerCase())
      : toolKind === "execute";
    if (
      this.opts.acpConfig?.autoApproveHq2Commands &&
      isShellExec &&
      isAutoApprovableHq2Command(rawCmdForDeny) &&
      (this.opts.acpConfig.isHq2AutoApproveEnabled?.() ?? true) === true
    ) {
      const allowOnce = acpOptions.find((o) => o.kind.toLowerCase() === "allow_once");
      if (allowOnce) {
        this.rpc?.respondResult(req.id, { outcome: { outcome: "selected", optionId: allowOnce.optionId } });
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
    // The server and tool names come from the harness's structured fields, never the title.
    const acpCfg = this.opts.acpConfig;
    const mcpCall =
      acpCfg?.hq2McpServerName &&
      acpCfg.autoApproveMcpTools &&
      acpCfg.autoApproveMcpTools.length > 0 &&
      typeof acpCfg.shouldAutoApproveMcpTool === "function"
        ? // The declared harness only, not the getter's `agy` default: an ACP harness that doesn't
          // say which one it is never inherits a captured shape.
          extractAcpMcpToolCall(acpCfg.harness ?? "", toolCall)
        : null;
    if (acpCfg?.hq2McpServerName && acpCfg.autoApproveMcpTools && acpCfg.shouldAutoApproveMcpTool && mcpCall) {
      const { serverName, toolName: toolArgName, arguments: rawArgs } = mcpCall;
      if (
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
      ...(typeof o.kind === "string" && o.kind.trim() ? { nativeKind: o.kind.trim() } : {}),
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
    this.pendingPermissions.set(interactionId, {
      rpcId: req.id,
      toolName: nativeToolName ?? toolName,
      options: acpOptions,
      alwaysOptionId,
    });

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
