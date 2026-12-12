import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AgentSession,
  EffortLevel,
  ExternalSessionCandidate,
  HarnessProbeResult,
  HarnessSettings,
} from "../../shared/protocol.js";
import { buildAgyHq2HookEntry } from "./hooks-install.js";
import { probeBinary } from "./probe.js";
import type {
  BuiltHarnessCommand,
  BuiltProtocolCommand,
  HarnessAdapter,
  HarnessBuildContext,
  HarnessImportContext,
  HarnessProtocolContext,
  HarnessResumeContext,
} from "./types.js";

const execFileAsync = promisify(execFile);

const AGY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export const AGY_MCP_TOOLS_GUIDANCE =
  "Built-in hq2 MCP tools: Prefer the built-in hq2 MCP tools (`board_reply`, `board_post`, `board_read`, `send`, `peers`, `whoami`, `artifact_publish`) over shelling out to `hq2 board …` or `hq2 send …` — they are pre-authenticated and auto-approved.";

/** Extracts the effective reasoning effort from an effort-suffixed Antigravity model ID (e.g. `gemini-4-carbon-high` -> `"high"`). */
export function extractAgyEffortFromModel(modelId?: string): EffortLevel | undefined {
  if (!modelId) return undefined;
  const match = AGY_EFFORT_SUFFIX_RE.exec(modelId.trim());
  if (!match?.[1]) return undefined;
  return match[1].toLowerCase() as EffortLevel;
}

function effortFallbackChain(effort: EffortLevel): EffortLevel[] {
  switch (effort) {
    case "max":
      return ["max", "xhigh", "high"];
    case "xhigh":
      return ["xhigh", "high"];
    default:
      return [effort];
  }
}

/**
 * Resolves an Antigravity (`agy`) model ID when `model` and/or `effort` is requested.
 *
 * Antigravity ACP encodes reasoning effort directly in model IDs
 * (e.g. `gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh`).
 * - If `availableModels` is provided, matches advertised IDs (stepping `max -> xhigh -> high`
 *   when a model family does not advertise `-max`).
 * - Without `availableModels` (CLI args / initial display), rewrites an existing effort suffix
 *   on `requestedModel` while leaving suffixless model IDs untouched for ACP runtime resolution.
 */
export function resolveAgyModelWithEffort(options: {
  requestedModel?: string;
  requestedEffort?: EffortLevel;
  currentModelId?: string;
  availableModels?: readonly string[];
}): string | undefined {
  const reqModel = options.requestedModel?.trim() || undefined;
  const reqEffort = options.requestedEffort;
  const current = options.currentModelId?.trim() || undefined;
  const available = (options.availableModels ?? []).filter((m) => m.trim().length > 0);
  const findAdvertised = (candidate: string): string | undefined => {
    const lower = candidate.toLowerCase();
    return available.find((m) => m.toLowerCase() === lower);
  };

  if (reqModel && reqEffort) {
    const hasSuffix = AGY_EFFORT_SUFFIX_RE.test(reqModel);
    const base = hasSuffix ? reqModel.replace(AGY_EFFORT_SUFFIX_RE, "") : reqModel;
    if (available.length > 0) {
      for (const eff of effortFallbackChain(reqEffort)) {
        const hit = findAdvertised(`${base}-${eff}`);
        if (hit) return hit;
      }
      const exact = findAdvertised(reqModel);
      if (exact) return exact;
    }
    return hasSuffix ? `${base}-${reqEffort}` : reqModel;
  }

  if (reqModel) {
    if (available.length > 0) {
      const exact = findAdvertised(reqModel);
      if (exact) return exact;
    }
    return reqModel;
  }

  if (reqEffort && current) {
    const hasSuffix = AGY_EFFORT_SUFFIX_RE.test(current);
    const base = hasSuffix ? current.replace(AGY_EFFORT_SUFFIX_RE, "") : current;
    if (available.length > 0) {
      for (const eff of effortFallbackChain(reqEffort)) {
        const hit = findAdvertised(`${base}-${eff}`);
        if (hit) return hit;
      }
    }
    if (hasSuffix) {
      return `${base}-${reqEffort}`;
    }
  }

  return undefined;
}

function buildAgyCommon(
  settings: HarnessSettings,
  options: {
    isTeamSession: boolean;
    isAssistantSession?: boolean;
    isWorkSession?: boolean;
    persistentRules?: string;
    hq2Bin: string;
  },
): {
  args: string[];
  env: Record<string, string>;
  preLaunchFiles: Array<{ relativePath: string; content: string; gitExclude?: boolean }>;
  deniedTools: string[];
} {
  const args: string[] = [];
  const env: Record<string, string> = { ...(settings.env ?? {}) };
  const preLaunchFiles: Array<{ relativePath: string; content: string; gitExclude?: boolean }> = [];
  const isAssistantSession =
    Boolean(options.isAssistantSession) || env.HQ2_SESSION_KIND === "assistant";

  const resolvedModel = resolveAgyModelWithEffort({
    requestedModel: settings.model,
    requestedEffort: settings.effort,
  });
  if (resolvedModel) args.push("--model", resolvedModel);
  if (settings.effort) args.push("--effort", settings.effort);

  switch (settings.permissions) {
    case "auto":
      args.push("--mode", "auto");
      break;
    case "accept-edits":
      args.push("--mode", "accept-edits");
      break;
    case "plan":
      args.push("--mode", "plan", "--sandbox");
      break;
    case "bypass":
      args.push("--dangerously-skip-permissions");
      break;
    default:
      break;
  }

  if (
    (settings.sandbox === "workspace" || settings.sandbox === "read-only") &&
    !args.includes("--sandbox")
  ) {
    args.push("--sandbox");
  }

  const allow: string[] = options.isWorkSession
    ? []
    : [
        "command(hq2 whoami)",
        "command(hq2 peers)",
        "command(hq2 send)",
        "command(hq2 broadcast)",
        "command(hq2 peek)",
        "command(hq2 decision)",
        "command(hq2 spawn)",
        "command(hq2 work)",
        "command(hq2 x)",
      ];
  const deny: string[] = [];

  if (options.isWorkSession) {
    deny.push(
      "command(hq2 spawn)",
      "command(hq2 work)",
      "command(hq2 board)",
      "command(hq2 send)",
      "command(hq2 broadcast)",
      "command(hq2 decision)",
      "command(vercel board)",
    );
  }
  if (options.isTeamSession && !options.isWorkSession) {
    allow.push("command(vercel board)", "command(hq2 board)");
  }
  if (isAssistantSession) {
    // Allow Assistant diagnostic, setup, Board inspection, git read, and bug-report CLI commands in headless mode.
    // Destructive CLI commands remain blocked by HQ2_SESSION_KIND=assistant, and hq2 repo edits remain gated by PreToolUse.
    allow.push(
      "command(hq2)",
      "command(vercel board)",
      "command(vercel whoami)",
      "command(vercel teams)",
      "command(gh issue)",
      "command(gh repo)",
      "command(git status)",
      "command(git log)",
      "command(git diff)",
      "command(git branch)",
    );
  }
  if (settings.subagents === "off") {
    deny.push("invoke_subagent", "define_subagent");
  }
  if (settings.swarmsAndWorkflows === "off") {
    deny.push("swarm", "run_workflow");
  }

  if (allow.length > 0 || deny.length > 0) {
    const inlineSettings: Record<string, unknown> = {
      permissions: {
        ...(allow.length > 0 ? { allow } : {}),
        ...(deny.length > 0 ? { deny } : {}),
      },
    };
    args.push("--settings", JSON.stringify(inlineSettings));
  }

  if (options.persistentRules) {
    preLaunchFiles.push({
      relativePath: ".agents/rules/hq2-session.md",
      content: `${options.persistentRules.trim()}\n`,
      gitExclude: true,
    });
  }

  // Session-scoped lifecycle hooks for agy (Antigravity named-hook schema)
  const hooksConfig = {
    hq2: buildAgyHq2HookEntry(options.hq2Bin),
  };
  preLaunchFiles.push({
    relativePath: ".agents/hooks.json",
    content: `${JSON.stringify(hooksConfig, null, 2)}\n`,
    gitExclude: true,
  });

  if (settings.extraArgs?.length) {
    args.push(...settings.extraArgs);
  }

  return { args, env, preLaunchFiles, deniedTools: deny };
}

export class AgyHarnessAdapter implements HarnessAdapter {
  readonly id = "agy" as const;
  readonly name = "Antigravity";
  readonly binary = "agy";
  readonly source = "builtin" as const;

  constructor(
    private readonly homeDir = homedir(),
    private readonly listConversations?: () => Promise<string>,
  ) {}

  probe(options?: { force?: boolean }): Promise<HarnessProbeResult> {
    return probeBinary({ id: this.id, name: this.name, binary: this.binary, force: options?.force });
  }

  buildStartCommand(ctx: HarnessBuildContext): BuiltHarnessCommand {
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env, preLaunchFiles } = buildAgyCommon(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
      hq2Bin,
    });

    const argv = [this.binary, ...args];
    if (ctx.prompt) argv.push("-i", ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
      preLaunchFiles,
    };
  }

  buildResumeCommand(ctx: HarnessResumeContext): BuiltHarnessCommand {
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env, preLaunchFiles } = buildAgyCommon(ctx.session.settings, {
      isTeamSession: Boolean(ctx.session.teamId),
      isAssistantSession: ctx.session.kind === "assistant",
      persistentRules: ctx.session.persistentRules,
      hq2Bin,
    });

    const argv = [this.binary];
    if (ctx.session.harnessSessionId) {
      argv.push("--resume", ctx.session.harnessSessionId);
    }
    argv.push(...args);
    if (ctx.nudgePrompt) argv.push("-i", ctx.nudgePrompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: ctx.session.harnessSessionId,
      preLaunchFiles,
    };
  }

  buildImportCommand(ctx: HarnessImportContext): BuiltHarnessCommand {
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env, preLaunchFiles } = buildAgyCommon(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
      hq2Bin,
    });

    const argv = [this.binary, "--resume", ctx.originalSessionId, ...args];
    if (ctx.prompt) argv.push("-i", ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: ctx.originalSessionId,
      preLaunchFiles,
    };
  }

  buildProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    const session = ctx.session;
    const settings = session.settings;
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { env, preLaunchFiles, deniedTools } = buildAgyCommon(settings, {
      isTeamSession: Boolean(session.teamId) && session.kind !== "work",
      isAssistantSession: session.kind === "assistant",
      isWorkSession: session.kind === "work",
      // Protocol mode injects persistentRules via acpConfig.systemPromptAppend;
      // skip writing .agents/rules/hq2-session.md to avoid double-injection.
      hq2Bin,
    });

    const argv = [this.binary, "acp", "--stdio"];
    if (settings.permissions === "bypass") {
      argv.push("--dangerously-skip-permissions");
    }
    if (settings.sandbox === "workspace" || settings.sandbox === "read-only") {
      argv.push("--sandbox");
    }

    const mode =
      settings.permissions === "auto"
        ? "auto"
        : settings.permissions === "accept-edits"
          ? "accept-edits"
          : settings.permissions === "plan"
            ? "plan"
            : undefined;

    const isWorkSession = session.kind === "work";
    const attachMcp = !isWorkSession && Boolean(ctx.acpMcp && ctx.acpMcp.mcpServers.length > 0);
    const baseSystemPrompt = ctx.persistentRules ?? session.persistentRules;
    const systemPromptAppend = attachMcp
      ? baseSystemPrompt?.trim()
        ? baseSystemPrompt.includes(AGY_MCP_TOOLS_GUIDANCE)
          ? baseSystemPrompt.trim()
          : `${baseSystemPrompt.trim()}\n\n${AGY_MCP_TOOLS_GUIDANCE}`
        : AGY_MCP_TOOLS_GUIDANCE
      : baseSystemPrompt;

    return {
      transport: "persistent-acp",
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: session.harnessSessionId,
      preLaunchFiles,
      acpConfig: {
        harness: "agy",
        systemPromptAppend,
        mode,
        model: resolveAgyModelWithEffort({
          requestedModel: settings.model,
          requestedEffort: settings.effort,
        }) ?? settings.model,
        ...(settings.effort ? { effort: settings.effort } : {}),
        bypassPermissions: settings.permissions === "bypass",
        ...(deniedTools.length > 0 ? { deniedTools } : {}),
        ...(attachMcp && ctx.acpMcp
          ? {
              mcpServers: ctx.acpMcp.mcpServers,
              ...(ctx.acpMcp.hq2McpServerName ? { hq2McpServerName: ctx.acpMcp.hq2McpServerName } : {}),
              ...(ctx.acpMcp.autoApproveMcpTools ? { autoApproveMcpTools: ctx.acpMcp.autoApproveMcpTools } : {}),
              ...(ctx.acpMcp.shouldAutoApproveMcpTool
                ? { shouldAutoApproveMcpTool: ctx.acpMcp.shouldAutoApproveMcpTool }
                : {}),
              ...(ctx.acpMcp.onDriverRetired
                ? { onDriverRetired: ctx.acpMcp.onDriverRetired }
                : {}),
            }
          : {}),
      },
    };
  }

  detectSessionMetadata(session: AgentSession): { model?: string; lastMessageAt?: string } | null {
    if (!session.harnessSessionId) return null;
    const convDir = join(this.homeDir, ".gemini", "antigravity-cli", "brain", session.harnessSessionId);
    const transcript = join(convDir, ".system_generated", "logs", "transcript.jsonl");
    const targetPath = existsSync(transcript) ? transcript : existsSync(convDir) ? convDir : null;
    if (!targetPath) return null;
    try {
      const st = statSync(targetPath);
      return { lastMessageAt: st.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  async discoverExternalSessions(options?: {
    host?: string;
    managedIds?: Set<string>;
  }): Promise<ExternalSessionCandidate[]> {
    const host = options?.host ?? "local";
    const managed = options?.managedIds ?? new Set<string>();
    const results = new Map<string, ExternalSessionCandidate>();
    const subagentIds = new Set<string>();
    const brainMtimes = new Map<string, string>();

    // 1. Scan ~/.gemini/antigravity-cli/brain/<conv-id>/ metadata & transcript header
    const brainDir = join(this.homeDir, ".gemini", "antigravity-cli", "brain");
    if (existsSync(brainDir)) {
      let entries: string[] = [];
      try {
        entries = readdirSync(brainDir);
      } catch {
        entries = [];
      }
      for (const convId of entries) {
        if (managed.has(convId)) continue;
        const convPath = join(brainDir, convId);
        let mtimeIso: string;
        try {
          const st = statSync(convPath);
          if (!st.isDirectory()) continue;
          mtimeIso = st.mtime.toISOString();
        } catch {
          continue;
        }
        const meta = readAgyBrainMetadata(convPath);
        if (meta.isSubagent) {
          subagentIds.add(convId);
          continue;
        }
        const updatedAt = meta.updatedAt ?? mtimeIso;
        brainMtimes.set(convId, updatedAt);
        const title = meta.title ?? meta.promptPreview;
        if (title) {
          results.set(convId, {
            harness: "agy",
            host,
            sessionId: convId,
            cwd: meta.cwd ?? this.homeDir,
            title,
            promptPreview: meta.promptPreview ?? meta.title,
            updatedAt,
            isLiveElsewhere: meta.running ?? false,
            supportsFork: false,
          });
        }
      }
    }

    // 2. Enrich from `agy conversations list --limit 0` (all conversations, not just the 20 oldest)
    const canQueryCli = Boolean(this.listConversations) || this.homeDir === homedir();
    if (canQueryCli) {
      try {
        const stdout = this.listConversations
          ? await this.listConversations()
          : (
              await execFileAsync(this.binary, ["conversations", "list", "--limit", "0"], {
                timeout: 10_000,
              })
            ).stdout;
        for (const parsed of parseAgyConversationsListOutput(stdout, host, this.homeDir)) {
          if (managed.has(parsed.sessionId) || subagentIds.has(parsed.sessionId)) continue;
          const existing = results.get(parsed.sessionId);
          const resolvedTitle = parsed.title ?? existing?.title ?? existing?.promptPreview;
          // Skip untitled entries with no user-initiated prompt (typically internal subagents)
          if (!resolvedTitle) continue;
          const brainUpdatedAt = existing?.updatedAt ?? brainMtimes.get(parsed.sessionId);
          const updatedAt =
            brainUpdatedAt && brainUpdatedAt > parsed.updatedAt ? brainUpdatedAt : parsed.updatedAt;
          results.set(parsed.sessionId, {
            ...existing,
            ...parsed,
            title: resolvedTitle,
            promptPreview: existing?.promptPreview ?? parsed.title ?? existing?.title,
            cwd: parsed.cwd !== this.homeDir ? parsed.cwd : existing?.cwd ?? parsed.cwd,
            updatedAt,
          });
        }
      } catch {
        // agy CLI absent or unavailable in test/sandbox environment
      }
    }

    return [...results.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

function cleanSingleLine(text: string, maxLen = 140): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function readFirstLine(filePath: string, maxBytes = 16 * 1024): string | null {
  try {
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.indexOf("\n");
      return (nl >= 0 ? text.slice(0, nl) : text).trim() || null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function extractUserRequestText(content: string): string | undefined {
  const tagMatch = /<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(content);
  const raw = tagMatch ? tagMatch[1]! : content;
  const cleaned = cleanSingleLine(raw);
  return cleaned || undefined;
}

function readAgyTranscriptMeta(convDir: string): {
  isSubagent?: boolean;
  promptPreview?: string;
  updatedAt?: string;
} {
  const transcriptPath = join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (!existsSync(transcriptPath)) return {};
  let updatedAt: string | undefined;
  try {
    updatedAt = statSync(transcriptPath).mtime.toISOString();
  } catch {
    // ignore
  }
  const firstLine = readFirstLine(transcriptPath);
  if (!firstLine) return { updatedAt };
  try {
    const entry = JSON.parse(firstLine) as Record<string, unknown>;
    const source = typeof entry.source === "string" ? entry.source : "";
    const type = typeof entry.type === "string" ? entry.type : "";
    const content = typeof entry.content === "string" ? entry.content : "";
    if (source === "SYSTEM" || type === "SYSTEM_MESSAGE") {
      return { isSubagent: true, updatedAt };
    }
    if (source === "USER_EXPLICIT" || type === "USER_INPUT") {
      return {
        isSubagent: false,
        promptPreview: content ? extractUserRequestText(content) : undefined,
        updatedAt,
      };
    }
    return { updatedAt };
  } catch {
    // Line 1 may have exceeded 16 KB (very long prompt or subagent message) — inspect prefix
    if (/"source"\s*:\s*"SYSTEM"|"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine)) {
      return { isSubagent: true, updatedAt };
    }
    const contentMatch = /"content"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(firstLine);
    if (contentMatch) {
      const unescaped = contentMatch[1]!.replace(/\\n/g, " ").replace(/\\"/g, '"');
      return { isSubagent: false, promptPreview: extractUserRequestText(unescaped), updatedAt };
    }
    return { updatedAt };
  }
}

function readAgyBrainMetadata(convDir: string): {
  cwd?: string;
  title?: string;
  promptPreview?: string;
  updatedAt?: string;
  running?: boolean;
  isSubagent?: boolean;
} {
  const transcript = readAgyTranscriptMeta(convDir);
  if (transcript.isSubagent) {
    return { isSubagent: true, updatedAt: transcript.updatedAt };
  }

  for (const name of ["metadata.json", "conversation.json", "state.json"]) {
    const file = join(convDir, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      return {
        cwd:
          typeof parsed.cwd === "string"
            ? parsed.cwd
            : typeof parsed.workspace === "string"
              ? parsed.workspace
              : undefined,
        title:
          typeof parsed.title === "string" && parsed.title.trim()
            ? cleanSingleLine(parsed.title)
            : typeof parsed.summary === "string" && parsed.summary.trim()
              ? cleanSingleLine(parsed.summary)
              : undefined,
        promptPreview: transcript.promptPreview,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : transcript.updatedAt,
        running: parsed.status === "running" || parsed.running === true,
        isSubagent: false,
      };
    } catch {
      // continue
    }
  }
  return {
    promptPreview: transcript.promptPreview,
    updatedAt: transcript.updatedAt,
    isSubagent: false,
  };
}

export function parseAgyConversationsListOutput(
  stdout: string,
  host: string,
  fallbackCwd: string,
): ExternalSessionCandidate[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as Array<Record<string, unknown>>;
      return arr
        .filter((item) => typeof item.id === "string")
        .map((item) => {
          const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
          const title = rawTitle && rawTitle !== "(untitled)" ? cleanSingleLine(rawTitle, 120) : undefined;
          return {
            harness: "agy" as const,
            host,
            sessionId: String(item.id),
            cwd: String(item.workspace ?? item.cwd ?? fallbackCwd),
            title,
            promptPreview: title,
            updatedAt:
              typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
            isLiveElsewhere: item.status === "running" || item.status === "active",
            supportsFork: false,
          };
        });
    } catch {
      return [];
    }
  }

  // Fallback: tabular lines: <uuid>  <size> <unit>  <YYYY-MM-DD HH:MM>  <status>  <title>
  const out: ExternalSessionCandidate[] = [];
  const rowRe =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\S+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;
  const uuidRe = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    const row = rowRe.exec(line);
    if (row) {
      const id = row[1]!;
      // `agy conversations list` formats MODIFIED in local wall-clock time
      const localDateStr = `${row[2]!.replace(" ", "T")}:00`;
      const parsedDate = Number.isNaN(Date.parse(localDateStr))
        ? new Date(0).toISOString()
        : new Date(localDateStr).toISOString();
      const status = row[3]!.toLowerCase();
      const rawTitle = row[4]!.trim();
      const title =
        rawTitle && rawTitle !== "(untitled)" ? cleanSingleLine(rawTitle, 120) : undefined;
      out.push({
        harness: "agy",
        host,
        sessionId: id,
        cwd: fallbackCwd,
        title,
        promptPreview: title,
        updatedAt: parsedDate,
        isLiveElsewhere: status === "running" || status === "active",
        supportsFork: false,
      });
      continue;
    }
    const match = uuidRe.exec(line);
    if (!match) continue;
    const id = match[1]!;
    const rest = line.replace(id, "").trim();
    const title = rest && rest !== "(untitled)" ? cleanSingleLine(rest, 120) : undefined;
    out.push({
      harness: "agy",
      host,
      sessionId: id,
      cwd: fallbackCwd,
      title,
      promptPreview: title,
      updatedAt: new Date(0).toISOString(),
      isLiveElsewhere: /\b(?:running|active)\b/i.test(line),
      supportsFork: false,
    });
  }
  return out;
}
