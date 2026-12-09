import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  ExternalSessionCandidate,
  HarnessProbeResult,
  HarnessSettings,
} from "../../shared/protocol.js";
import { shellQuote } from "../tmux.js";
import { isProcessAlive, probeBinary } from "./probe.js";
import type {
  BuiltHarnessCommand,
  BuiltProtocolCommand,
  HarnessAdapter,
  HarnessBuildContext,
  HarnessImportContext,
  HarnessProtocolContext,
  HarnessResumeContext,
} from "./types.js";

const GENERIC_MODEL_ALIASES = new Set(["default", "best", "auto", "opusplan"]);

/**
 * Normalizes a Claude display name or ID into a canonical model identifier
 * (e.g. `Opus 5.5` -> `claude-opus-5-5`, `Fable 5.2 (1M context)` -> `claude-fable-5-2`,
 * `default (Opus 5.5)` -> `claude-opus-5-5`, `claude-opus-5-5` -> `claude-opus-5-5`).
 */
export function normalizeClaudeModelName(raw: string): string | undefined {
  let clean = raw.trim().replace(/^`+|`+$/g, "").trim();
  if (!clean || clean === "<synthetic>") return undefined;

  // Unwrap e.g. `default (Fable 5.2)` -> `Fable 5.2`
  const wrapped = /^(?:default|best|auto)\s*\(([^)]+)\)$/i.exec(clean);
  if (wrapped?.[1]) {
    clean = wrapped[1].trim();
  }

  // Strip trailing parenthetical qualifiers like `(1M context)` or `(default)`
  clean = clean.replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!clean || GENERIC_MODEL_ALIASES.has(clean.toLowerCase())) return undefined;

  // Already a canonical `claude-...` model ID
  if (/^claude-[a-z0-9._[\]-]+$/i.test(clean)) {
    return clean.toLowerCase();
  }

  // Human display name like `Opus 5.5`, `Fable 5.2`, `Sonnet 4.6`, `Haiku 4.5`
  const display = /^(?:claude[\s-]+)?(opus|sonnet|haiku|fable)[\s-]+(\d+)(?:[.-](\d+))?$/i.exec(clean);
  if (display) {
    const family = display[1]!.toLowerCase();
    const major = display[2]!;
    const minor = display[3];
    return minor ? `claude-${family}-${major}-${minor}` : `claude-${family}-${major}`;
  }

  // Short family alias like `opus`, `sonnet`, `fable`, `haiku`
  const alias = /^(opus|sonnet|haiku|fable)(?:\[[^\]]+\])?$/i.exec(clean);
  if (alias) {
    return alias[1]!.toLowerCase();
  }

  return clean;
}

/**
 * Extracts a switched/current Claude model name from local `/model` command output
 * (e.g. `Set model to \`Opus 5.5\` for this session only`,
 * `Switched to Opus 5.5 for this session · /model to change`,
 * `Kept model as \`Opus 5.5\``, `Current model: \`Fable 5.2\``).
 */
export function extractClaudeModelFromCommandText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return undefined;

  const unwrapped = trimmed
    .replace(/^<local-command-stdout>\s*/i, "")
    .replace(/\s*<\/local-command-stdout>$/i, "")
    .trim();

  const patterns: RegExp[] = [
    /^Set model to\s+(?:`([^`]+)`|([^\n]+?))(?:\s+(?:for this session|and saved)|$)/i,
    /^Switched to\s+(?:`([^`]+)`|([^\n·]+?))(?:\s+for this session|\s*·|$)/i,
    /^Kept model as\s+(?:`([^`]+)`|([^\n]+?))(?:\s|$)/i,
    /^Current model:\s+(?:`([^`]+)`|([^\n]+?))(?:\n|$)/i,
  ];

  for (const re of patterns) {
    const m = re.exec(unwrapped);
    const raw = (m?.[1] ?? m?.[2])?.trim();
    if (raw) {
      const normalized = normalizeClaudeModelName(raw);
      if (normalized) return normalized;
    }
  }

  return undefined;
}

type ClaudeModelMetadata = { model?: string; modelExplicitlySelected?: boolean };

type CachedClaudeModel = {
  inode: number;
  size: number;
  mtimeMs: number;
  metadata: ClaudeModelMetadata;
};

/** The model reported by a Claude transcript row. Local /model output can be stored
 * as a user message paired with a command, even before another assistant response. */
export function readClaudeTranscriptModel(
  row: Record<string, unknown>,
  previousRow?: Record<string, unknown>,
): { model: string; modelExplicitlySelected?: boolean } | undefined {
  if (row.isSidechain === true) return;
  if (row.type === "query_model_change" && typeof row.toModel === "string") {
    const model = normalizeClaudeModelName(row.toModel);
    if (model) return { model, modelExplicitlySelected: true };
  }
  const message = row.message as { content?: unknown; model?: unknown } | undefined;
  let output: string | undefined;
  if (row.type === "system" && row.subtype === "local_command" && typeof row.content === "string") {
    output = row.content;
  } else if (
    row.type === "user" && (row.rowSource === "local" || row.rowSource === undefined) &&
    typeof message?.content === "string" && message.content.startsWith("<local-command-stdout>")
  ) {
    const command = (previousRow?.message as { content?: unknown } | undefined)?.content;
    if (
      previousRow?.type === "user" && typeof command === "string" &&
      command.startsWith("<command-name>/model</command-name>") &&
      (!row.parentUuid || row.parentUuid === previousRow.uuid)
    ) {
      output = message.content;
    }
  }
  if (output) {
    const model = extractClaudeModelFromCommandText(output);
    if (model) {
      const modelExplicitlySelected = /^(?:<local-command-stdout>\s*)?(?:set model to|switched to)\s/i.test(output.trim());
      return { model, modelExplicitlySelected };
    }
  }
  const model = message?.model ?? row.model;
  if (typeof model === "string" && model.trim() && model !== "<synthetic>") return { model: model.trim() };
}

/** Read newest first without loading a whole session. Keep split UTF-8 records intact. */
function* reverseTranscriptLines(fd: number, end: number): Generator<{ offset: number; text: string }> {
  let fragments: Buffer[] = [];
  while (end > 0) {
    const offset = Math.max(0, end - 64 * 1024);
    const block = Buffer.allocUnsafe(end - offset);
    const bytes = readSync(fd, block, 0, block.length, offset);
    if (bytes !== block.length) return; // File was truncated during the read.
    let right = bytes;
    while (right > 0) {
      const newline = block.lastIndexOf(10, right - 1);
      const part = block.subarray(newline + 1, right);
      if (part.length) fragments.push(part);
      if (newline < 0) break;
      if (fragments.length) {
        const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments.reverse());
        yield { offset: offset + newline + 1, text: line.toString("utf8") };
        fragments = [];
      }
      right = newline;
    }
    end = offset;
  }
  if (fragments.length) yield { offset: 0, text: Buffer.concat(fragments.reverse()).toString("utf8") };
}

function findLatestClaudeModel(
  fd: number, size: number, configuredModel?: string, beforeAppend?: CachedClaudeModel,
): ClaudeModelMetadata {
  let newerRow: Record<string, unknown> | undefined;
  let observedModel: string | undefined;
  // A later assistant reply can corroborate an explicit selection before control returns.
  function inspect(modelInfo: ReturnType<typeof readClaudeTranscriptModel>): ClaudeModelMetadata | undefined {
    if (!modelInfo) return;
    observedModel ??= modelInfo.model;
    if (modelInfo.model !== observedModel) return { model: observedModel };
    if (modelInfo.modelExplicitlySelected || observedModel === configuredModel) return modelInfo;
  }
  for (const line of reverseTranscriptLines(fd, size)) {
    let row: Record<string, unknown> | undefined;
    try {
      row = JSON.parse(line.text);
    } catch {
      // Claude may still be writing the newest row.
    }
    const result = newerRow && inspect(readClaudeTranscriptModel(newerRow, row));
    if (result) return result;
    // Reuse the already-scanned prefix of this append-only file. A record crossing
    // the old EOF is reconsidered even if it was only partially written last time.
    if (beforeAppend && line.offset + Buffer.byteLength(line.text) < beforeAppend.size) {
      const prior = beforeAppend.metadata;
      if (!observedModel || observedModel === prior.model) return prior;
      return { model: observedModel };
    }
    newerRow = row;
  }
  return (newerRow && inspect(readClaudeTranscriptModel(newerRow))) ?? { model: observedModel };
}

function buildClaudeHooksObject(hq2Bin: string): Record<string, unknown[]> {
  const events = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "Notification",
    "PostToolUse",
    "Stop",
    "SessionEnd",
  ];
  const hooks: Record<string, unknown[]> = {};
  for (const event of events) {
    hooks[event] = [
      {
        hooks: [
          {
            type: "command",
            command: `${shellQuote(hq2Bin)} internal hook-event --harness claude --event ${event}`,
          },
        ],
      },
    ];
  }
  return hooks;
}

function buildCommonClaudeFlags(
  settings: HarnessSettings,
  options: {
    isTeamSession: boolean;
    isWorkSession?: boolean;
    persistentRules?: string;
    hq2Bin: string;
    includeHooks?: boolean;
  },
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = { ...(settings.env ?? {}) };

  if (settings.model) args.push("--model", settings.model);
  if (settings.effort) args.push("--effort", settings.effort);

  switch (settings.permissions) {
    case "auto":
      args.push("--permission-mode", "auto");
      break;
    case "accept-edits":
      args.push("--permission-mode", "acceptEdits");
      break;
    case "plan":
      args.push("--permission-mode", "plan");
      break;
    case "bypass":
      args.push("--dangerously-skip-permissions");
      break;
    default:
      break;
  }

  if (settings.subagents === "off") {
    args.push("--disallowedTools", "Agent");
  }

  if (settings.swarmsAndWorkflows === "on") {
    env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1";
  } else if (settings.swarmsAndWorkflows === "off") {
    env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "0";
    env.CLAUDE_CODE_DISABLE_WORKFLOWS = "1";
  }

  if (options.isWorkSession) {
    // Disallow spawning further works or posting to Board/peers (enforced even in bypass mode).
    const disallowedForWork = [
      "Bash(hq2 spawn*)",
      "Bash(hq2 work*)",
      "Bash(hq2 board*)",
      "Bash(hq2 send*)",
      "Bash(hq2 broadcast*)",
      "Bash(hq2 decision*)",
      "Bash(hq2 page*)",
      "Bash(vercel board*)",
    ];
    for (const rule of disallowedForWork) {
      args.push("--disallowedTools", rule);
    }
  } else {
    const isPlanMode = settings.permissions === "plan";
    const safeHq2Rules = [
      "Bash(hq2 whoami*)",
      "Bash(hq2 peers*)",
      "Bash(hq2 send*)",
      "Bash(hq2 broadcast*)",
      "Bash(hq2 peek*)",
      "Bash(hq2 decision*)",
      "Bash(hq2 board *)",
      "Bash(hq2 spawn*)",
      "Bash(hq2 work*)",
      "Bash(hq2 page read *)",
      ...(!isPlanMode ? ["Bash(hq2 page apply *)", "Bash(hq2 page run *)"] : []),
      "Bash(hq2 page list *)",
      "Bash(hq2 x *)",
    ];
    for (const rule of safeHq2Rules) {
      args.push("--allowedTools", rule);
    }
    if (options.isTeamSession) {
      args.push("--allowedTools", "Bash(vercel board *)");
    }
  }

  if (options.persistentRules) {
    args.push("--append-system-prompt", options.persistentRules);
  }

  const inlineSettings: Record<string, unknown> = {};
  if (options.includeHooks !== false) {
    inlineSettings.hooks = buildClaudeHooksObject(options.hq2Bin);
  }
  if (settings.sandbox === "workspace" || settings.sandbox === "read-only") {
    inlineSettings.sandbox = { enabled: true };
  } else if (settings.sandbox === "off") {
    inlineSettings.sandbox = { enabled: false };
  }
  if (Object.keys(inlineSettings).length > 0) {
    args.push("--settings", JSON.stringify(inlineSettings));
  }

  if (settings.extraArgs?.length) {
    args.push(...settings.extraArgs);
  }

  return { args, env };
}

export class ClaudeHarnessAdapter implements HarnessAdapter {
  readonly id = "claude" as const;
  readonly name = "Claude Code";
  readonly binary = "claude";
  readonly source = "builtin" as const;

  private readonly modelCache = new Map<string, CachedClaudeModel>();

  constructor(private readonly homeDir = homedir()) {}

  probe(): Promise<HarnessProbeResult> {
    return probeBinary({ id: this.id, name: this.name, binary: this.binary });
  }

  buildStartCommand(ctx: HarnessBuildContext): BuiltHarnessCommand {
    const sessionUuid = ctx.preassignedSessionId ?? randomUUID();
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env } = buildCommonClaudeFlags(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
      hq2Bin,
    });

    const argv = [this.binary, "--session-id", sessionUuid, "-n", ctx.name, ...args];
    if (ctx.prompt) argv.push(ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: sessionUuid,
    };
  }

  /**
   * Claude Code only creates `<sessionId>.jsonl` under `~/.claude/projects/` after the
   * first turn is submitted. Calling `--resume <id>` before any turn has been persisted
   * exits immediately with "No conversation found with session ID".
   */
  private findTranscriptFile(sessionId: string, cwd?: string): string | null {
    const projectsDir = join(this.homeDir, ".claude", "projects");
    if (!existsSync(projectsDir)) return null;
    const targetFile = `${sessionId}.jsonl`;
    if (cwd) {
      const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
      const direct = join(projectsDir, encoded, targetFile);
      if (existsSync(direct)) return direct;
    }
    for (const projDir of safeReaddir(projectsDir)) {
      const candidate = join(projectsDir, projDir, targetFile);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  /**
   * Resume when hq2 recorded the session as persisted (and the transcript is there), or when
   * the transcript is on disk even though hq2 never recorded it: hq2 only sets
   * `harnessSessionPersisted` when a turn ends, so a daemon restart during the first turn
   * leaves the flag unset while Claude already wrote `<id>.jsonl`. Starting again with
   * `--session-id <id>` then fails with "Session ID … is already in use".
   */
  private canResumeSession(session: AgentSession): boolean {
    const sessionId = session.harnessSessionId;
    if (!sessionId) return false;
    if (session.harnessSessionPersisted || session.importedFrom) {
      return this.hasPersistedTranscript(sessionId, session.cwd);
    }
    return this.hasConversationOnDisk(session);
  }

  /** `<harnessSessionId>.jsonl` exists, whether or not hq2 recorded a finished turn. */
  hasConversationOnDisk(session: AgentSession): boolean {
    const sessionId = session.harnessSessionId;
    if (!sessionId) return false;
    return this.findTranscriptFile(sessionId, session.cwd) !== null;
  }

  private hasPersistedTranscript(sessionId: string, cwd?: string): boolean {
    const projectsDir = join(this.homeDir, ".claude", "projects");
    if (!existsSync(projectsDir)) {
      // No local Claude projects directory (e.g. isolated unit tests); trust metadata.
      return true;
    }
    return this.findTranscriptFile(sessionId, cwd) !== null;
  }

  detectSessionMetadata(session: AgentSession): { model?: string; modelExplicitlySelected?: boolean; lastMessageAt?: string } | null {
    if (!session.harnessSessionId) return null;
    const filePath = this.findTranscriptFile(session.harnessSessionId, session.cwd);
    if (!filePath) return null;
    try {
      const st = statSync(filePath);
      const lastMessageAt = st.mtime.toISOString();
      const cached = this.modelCache.get(filePath);
      if (cached?.inode === st.ino && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        return { ...cached.metadata, lastMessageAt };
      }
      const beforeAppend = cached?.inode === st.ino && cached.size < st.size ? cached : undefined;
      const fd = openSync(filePath, "r");
      try {
        const metadata = findLatestClaudeModel(fd, st.size, session.settings.model, beforeAppend);
        this.modelCache.set(filePath, { inode: st.ino, size: st.size, mtimeMs: st.mtimeMs, metadata });
        return { ...metadata, lastMessageAt };
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  buildResumeCommand(ctx: HarnessResumeContext): BuiltHarnessCommand {
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env } = buildCommonClaudeFlags(ctx.session.settings, {
      isTeamSession: Boolean(ctx.session.teamId),
      persistentRules: ctx.session.persistentRules,
      hq2Bin,
    });

    const argv = [this.binary];
    let preassignedSessionId = ctx.session.harnessSessionId;
    const canResume = this.canResumeSession(ctx.session);
    if (canResume && ctx.session.harnessSessionId) {
      argv.push("--resume", ctx.session.harnessSessionId);
    } else {
      preassignedSessionId = ctx.session.harnessSessionId ?? randomUUID();
      argv.push("--session-id", preassignedSessionId);
    }
    argv.push("-n", ctx.session.title ?? ctx.session.name, ...args);
    if (ctx.nudgePrompt) argv.push(ctx.nudgePrompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId,
    };
  }

  buildImportCommand(ctx: HarnessImportContext): BuiltHarnessCommand {
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env } = buildCommonClaudeFlags(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
      hq2Bin,
    });

    const newSessionId = ctx.fork ? (ctx.preassignedSessionId ?? randomUUID()) : ctx.originalSessionId;
    const argv = [this.binary, "--resume", ctx.originalSessionId];
    if (ctx.fork) {
      argv.push("--fork-session", "--session-id", newSessionId);
    }
    const label = ctx.title?.trim() || (ctx.fork ? ctx.name : undefined);
    if (label) {
      argv.push("-n", label);
    }
    argv.push(...args);
    if (ctx.prompt) argv.push(ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: newSessionId,
    };
  }

  buildProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    const session = ctx.session;
    const hq2Bin = ctx.hq2Bin ?? "hq2";
    const { args, env } = buildCommonClaudeFlags(session.settings, {
      isTeamSession: Boolean(session.teamId) && session.kind !== "work",
      isWorkSession: session.kind === "work",
      persistentRules: ctx.persistentRules ?? session.persistentRules,
      hq2Bin,
      includeHooks: false,
    });

    const argv = [
      this.binary,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompts",
      "host",
      // The host also needs a transport to receive can_use_tool requests.
      "--permission-prompt-tool",
      "stdio",
    ];

    let preassignedSessionId = session.harnessSessionId;
    // Fork from the original only until the fork has its own conversation; after that (even if a
    // restart interrupted its first turn) resume the fork itself: forking again collides with its id.
    if (session.importedFrom?.forked && !session.harnessSessionPersisted && !this.hasConversationOnDisk(session)) {
      preassignedSessionId = session.harnessSessionId ?? randomUUID();
      argv.push(
        "--resume",
        session.importedFrom.originalSessionId,
        "--fork-session",
        "--session-id",
        preassignedSessionId,
      );
      const label = session.title?.trim() || session.name;
      if (label) argv.push("-n", label);
    } else if (this.canResumeSession(session)) {
      argv.push("--resume", session.harnessSessionId!);
    } else {
      preassignedSessionId = session.harnessSessionId ?? randomUUID();
      argv.push("--session-id", preassignedSessionId, "-n", session.title?.trim() || session.name);
    }

    argv.push(...args);

    // Incremental native hq2 HTTP MCP wiring for persistent Claude sessions (never work helpers).
    // Never grant a blanket wildcard across all MCP tools: preserve live permission mode and
    // exclude `artifact_publish` from launch-time auto-allow so file-backed publishing stays reviewed.
    const attachMcp = session.kind !== "work" && Boolean(ctx.hq2Mcp);
    if (attachMcp && ctx.hq2Mcp) {
      const mcpConfig = {
        mcpServers: {
          [ctx.hq2Mcp.serverName]: {
            type: "http",
            url: ctx.hq2Mcp.url,
            headers: {
              Authorization: `Bearer ${ctx.hq2Mcp.token}`,
            },
          },
        },
      };
      argv.push("--mcp-config", JSON.stringify(mcpConfig));
      if (ctx.hq2Mcp.autoApprove === true && session.settings.permissions !== "plan") {
        const safeAutoMcpTools = [
          "whoami",
          "peers",
          "board_read",
          "board_reply",
          "board_post",
          "send",
          "page_read",
          "page_apply",
          "page_run",
        ] as const;
        for (const tool of safeAutoMcpTools) {
          argv.push("--allowedTools", `mcp__${ctx.hq2Mcp.serverName}__${tool}`);
        }
      }
    }

    return {
      transport: "persistent-claude-stream-json",
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId,
      ...(attachMcp && ctx.hq2Mcp?.onDriverRetired
        ? { onDriverRetired: ctx.hq2Mcp.onDriverRetired }
        : {}),
    };
  }

  async discoverExternalSessions(options?: {
    host?: string;
    managedIds?: Set<string>;
  }): Promise<ExternalSessionCandidate[]> {
    const host = options?.host ?? "local";
    const managed = options?.managedIds ?? new Set<string>();
    const claudeDir = join(this.homeDir, ".claude");
    const projectsDir = join(claudeDir, "projects");
    const sessionsDir = join(claudeDir, "sessions");

    // Detect live PIDs and session names from ~/.claude/sessions/*.json
    const liveSessionPids = new Map<string, { pid: number; isBg?: boolean }>();
    const sessionFileNames = new Map<string, string>();
    if (existsSync(sessionsDir)) {
      for (const file of safeReaddir(sessionsDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as {
            pid?: number;
            sessionId?: string;
            kind?: string;
            name?: string;
          };
          if (parsed.sessionId && typeof parsed.name === "string" && parsed.name.trim()) {
            sessionFileNames.set(parsed.sessionId, cleanSingleLine(parsed.name));
          }
          if (parsed.sessionId && typeof parsed.pid === "number" && isProcessAlive(parsed.pid)) {
            liveSessionPids.set(parsed.sessionId, {
              pid: parsed.pid,
              isBg: parsed.kind === "bg" || parsed.kind === "background",
            });
          }
        } catch {
          // ignore unreadable session file
        }
      }
    }

    const candidates: ExternalSessionCandidate[] = [];
    if (!existsSync(projectsDir)) return candidates;

    for (const projDir of safeReaddir(projectsDir)) {
      const fullProjDir = join(projectsDir, projDir);
      if (!isDirectory(fullProjDir)) continue;
      for (const file of safeReaddir(fullProjDir)) {
        if (!file.endsWith(".jsonl")) continue;
        const sessionId = file.slice(0, -".jsonl".length);
        if (managed.has(sessionId)) continue;
        const fullPath = join(fullProjDir, file);
        const meta = parseClaudeJsonlMeta(fullPath, sessionFileNames.get(sessionId));
        if (!meta?.cwd) continue;
        const live = liveSessionPids.get(sessionId);
        candidates.push({
          harness: "claude",
          host,
          sessionId,
          cwd: meta.cwd,
          gitBranch: meta.gitBranch,
          title: meta.title,
          promptPreview: meta.promptPreview,
          updatedAt: meta.updatedAt,
          isLiveElsewhere: Boolean(live),
          isBackgroundRunner: live?.isBg,
          pid: live?.pid,
          supportsFork: true,
        });
      }
    }

    return candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

function isSyntheticClaudePrompt(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    /^<(?:local-command-caveat|command-name|command-message|local-command-stdout|system-reminder|teammate-message)/i.test(
      t,
    ) || t.startsWith("This session is being continued from a previous conversation")
  );
}

function cleanSingleLine(text: string, maxLen = 140): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function readHeadAndTailLines(
  filePath: string,
  fileSize: number,
  headBytes = 64 * 1024,
  tailBytes = 128 * 1024,
): string[] {
  if (fileSize <= headBytes + tailBytes) {
    return readFileSync(filePath, "utf8").split(/\r?\n/);
  }
  const fd = openSync(filePath, "r");
  try {
    const headBuf = Buffer.allocUnsafe(headBytes);
    const headRead = readSync(fd, headBuf, 0, headBytes, 0);
    const headText = headBuf.subarray(0, headRead).toString("utf8");
    const headLines = headText.split(/\r?\n/);
    headLines.pop(); // drop potentially truncated final line

    const tailOffset = Math.max(0, fileSize - tailBytes);
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const tailRead = readSync(fd, tailBuf, 0, tailBytes, tailOffset);
    const tailText = tailBuf.subarray(0, tailRead).toString("utf8");
    const tailLines = tailText.split(/\r?\n/);
    if (tailOffset > 0) tailLines.shift(); // drop potentially truncated first line

    return [...headLines, ...tailLines];
  } finally {
    closeSync(fd);
  }
}

function parseClaudeJsonlMeta(
  filePath: string,
  sessionFileName?: string,
): {
  cwd?: string;
  gitBranch?: string;
  title?: string;
  promptPreview?: string;
  updatedAt: string;
} | null {
  try {
    const stat = statSync(filePath);
    const updatedAt = stat.mtime.toISOString();
    const lines = readHeadAndTailLines(filePath, stat.size);
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let customTitle: string | undefined;
    let agentName: string | undefined;
    let aiTitle: string | undefined;
    let summary: string | undefined;
    let promptPreview: string | undefined;
    let fallbackPrompt: string | undefined;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (!cwd && typeof entry.cwd === "string") cwd = entry.cwd;
        if (!gitBranch && typeof entry.gitBranch === "string") gitBranch = entry.gitBranch;
        if (entry.type === "custom-title" && typeof entry.customTitle === "string" && entry.customTitle.trim()) {
          customTitle = cleanSingleLine(entry.customTitle);
        } else if (entry.type === "agent-name" && typeof entry.agentName === "string" && entry.agentName.trim()) {
          agentName = cleanSingleLine(entry.agentName);
        } else if (entry.type === "ai-title" && typeof entry.aiTitle === "string" && entry.aiTitle.trim()) {
          aiTitle = cleanSingleLine(entry.aiTitle);
        } else if (typeof entry.summary === "string" && entry.summary.trim()) {
          summary = cleanSingleLine(entry.summary);
        }
        if (!promptPreview && entry.type === "user" && entry.isMeta !== true) {
          const msg = entry.message as Record<string, unknown> | undefined;
          const content = msg?.content;
          let candidate: string | undefined;
          if (typeof content === "string" && content.trim()) {
            candidate = content.trim();
          } else if (Array.isArray(content)) {
            const textBlock = content.find(
              (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text",
            ) as { text?: string } | undefined;
            if (textBlock?.text) candidate = textBlock.text.trim();
          }
          if (candidate) {
            if (!fallbackPrompt) fallbackPrompt = cleanSingleLine(candidate);
            if (!isSyntheticClaudePrompt(candidate)) {
              promptPreview = cleanSingleLine(candidate);
            }
          }
        }
      } catch {
        // ignore malformed jsonl line
      }
    }
    const chosenPrompt = promptPreview ?? fallbackPrompt;
    const title = customTitle ?? agentName ?? aiTitle ?? sessionFileName ?? summary ?? chosenPrompt;
    return { cwd, gitBranch, title, promptPreview: chosenPrompt, updatedAt };
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface ClaudeLiveSessionState {
  pid: number;
  sessionId: string;
  tmuxSession?: string;
  name?: string;
  status?: string;
  updatedAt?: number;
}

/**
 * Reads live Claude Code runtime files (`~/.claude/sessions/<pid>.json`) for active PIDs.
 * Exposes Claude's own live `status` ("busy"/"blocked"/"idle") and live `name` (including `/rename` updates).
 */
export function readClaudeLiveSessionStates(homeDir = homedir()): {
  byTmux: Map<string, ClaudeLiveSessionState>;
  bySessionId: Map<string, ClaudeLiveSessionState>;
} {
  const byTmux = new Map<string, ClaudeLiveSessionState>();
  const bySessionId = new Map<string, ClaudeLiveSessionState>();
  const sessionsDir = join(homeDir, ".claude", "sessions");
  if (!existsSync(sessionsDir)) return { byTmux, bySessionId };

  for (const file of safeReaddir(sessionsDir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as {
        pid?: number;
        sessionId?: string;
        tmux?: string;
        name?: string;
        status?: string;
        updatedAt?: number;
      };
      if (!parsed.sessionId || typeof parsed.pid !== "number" || !isProcessAlive(parsed.pid)) {
        continue;
      }
      const tmuxSession =
        typeof parsed.tmux === "string" ? parsed.tmux.split(":")[0]?.trim() || undefined : undefined;
      const entry: ClaudeLiveSessionState = {
        pid: parsed.pid,
        sessionId: parsed.sessionId,
        tmuxSession,
        name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined,
        status: typeof parsed.status === "string" ? parsed.status.toLowerCase() : undefined,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : undefined,
      };
      bySessionId.set(entry.sessionId, entry);
      if (tmuxSession) {
        byTmux.set(tmuxSession, entry);
      }
    } catch {
      // ignore unreadable/in-flight file
    }
  }

  return { byTmux, bySessionId };
}
