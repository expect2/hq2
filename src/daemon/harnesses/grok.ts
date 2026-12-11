import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  ExternalSessionCandidate,
  HarnessProbeResult,
  HarnessSettings,
} from "../../shared/protocol.js";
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


/**
 * Appended to a persistent grok session's rules when hq2's MCP server is attached. The server name
 * changes with every grant (`hq2_<8 hex>`), and grok keeps the rules it was created with, so the
 * text names the prefix, not the current name.
 */
export const GROK_MCP_TOOLS_GUIDANCE =
  "Built-in hq2 MCP tools: hq2 connects an MCP server whose name starts with `hq2_` (for example `hq2_1a2b3c4d`). Prefer its tools (`board_reply`, `board_post`, `board_read`, `send`, `peers`, `whoami`, `artifact_publish`) over shelling out to `hq2 board …` or `hq2 send …`: they are pre-authenticated and usually run without asking you; if the team has turned that off, they ask like any other tool. Call them with `use_tool` and the full name, such as `hq2_1a2b3c4d__board_reply`; `search_tool` with the query `hq2` lists the exact names. Give `artifact_publish` inline content, not `files`, or it waits for the human. The `hq2` shell commands stay available as a fallback.";

/**
 * Whether grok sessions run on persistent ACP (`grok agent stdio`), the default. The
 * `HQ2_GROK_TRANSPORT=print` fallback runs one-shot `grok -p` turns, which take no MCP servers,
 * so hq2's MCP listener, session grant and tool guidance apply only when this is true.
 */
export function grokUsesPersistentAcp(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HQ2_GROK_TRANSPORT !== "print";
}

/** Commands an ephemeral helper must never run (the daemon also refuses most of them). */
const GROK_WORK_DENIED_COMMANDS = [
  "hq2 spawn",
  "hq2 work",
  "hq2 board",
  "hq2 send",
  "hq2 broadcast",
  "hq2 decision",
  "vercel board",
];

function buildGrokCommonFlags(
  settings: HarnessSettings,
  options: {
    isTeamSession: boolean;
    isWorkSession?: boolean;
    persistentRules?: string;
  },
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = { ...(settings.env ?? {}) };

  if (settings.model) args.push("-m", settings.model);
  if (settings.effort) args.push("--effort", settings.effort);

  switch (settings.permissions) {
    case "auto":
      args.push("--permission-mode", "auto");
      break;
    case "accept-edits":
      args.push("--permission-mode", "acceptEdits");
      break;
    case "plan":
      args.push("--permission-mode", "plan", "--sandbox", "read-only");
      break;
    case "bypass":
      args.push("--always-approve");
      break;
    default:
      break;
  }

  if (settings.sandbox && settings.sandbox !== "inherit" && !args.includes("--sandbox")) {
    args.push("--sandbox", settings.sandbox);
  }

  if (settings.subagents === "off") {
    args.push("--no-subagents");
  }

  if (settings.swarmsAndWorkflows === "on") {
    env.GROK_WORKFLOWS = "1";
    env.GROK_SUBAGENTS = "1";
  } else if (settings.swarmsAndWorkflows === "off") {
    env.GROK_WORKFLOWS = "0";
    env.GROK_GOAL = "0";
  }

  if (options.isWorkSession) {
    const deniedForWork = [
      "Bash(hq2 spawn*)",
      "Bash(hq2 work*)",
      "Bash(hq2 board*)",
      "Bash(hq2 send*)",
      "Bash(hq2 broadcast*)",
      "Bash(hq2 decision*)",
      "Bash(vercel board*)",
    ];
    for (const rule of deniedForWork) {
      args.push("--deny", rule);
    }
  } else {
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
      "Bash(hq2 x *)",
    ];
    for (const rule of safeHq2Rules) {
      args.push("--allow", rule);
    }
    if (options.isTeamSession) {
      args.push("--allow", "Bash(vercel board *)");
    }
  }

  if (options.persistentRules) {
    args.push("--rules", options.persistentRules);
  }

  if (settings.extraArgs?.length) {
    args.push(...settings.extraArgs);
  }

  return { args, env };
}

export class GrokHarnessAdapter implements HarnessAdapter {
  readonly id = "grok" as const;
  readonly name = "Grok Build";
  readonly binary = "grok";
  readonly source = "builtin" as const;

  constructor(private readonly homeDir = homedir()) {}

  probe(options?: { force?: boolean }): Promise<HarnessProbeResult> {
    return probeBinary({ id: this.id, name: this.name, binary: this.binary, force: options?.force });
  }

  buildStartCommand(ctx: HarnessBuildContext): BuiltHarnessCommand {
    const sessionUuid = randomUUID();
    const { args, env } = buildGrokCommonFlags(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
    });

    const argv = [this.binary, "-s", sessionUuid, ...args];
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

  buildResumeCommand(ctx: HarnessResumeContext): BuiltHarnessCommand {
    const { args, env } = buildGrokCommonFlags(ctx.session.settings, {
      isTeamSession: Boolean(ctx.session.teamId),
      persistentRules: ctx.session.persistentRules,
    });

    const argv = [this.binary];
    if (ctx.session.harnessSessionId) {
      argv.push("-r", ctx.session.harnessSessionId);
    }
    argv.push(...args);
    if (ctx.nudgePrompt) argv.push(ctx.nudgePrompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: ctx.session.harnessSessionId,
    };
  }

  buildImportCommand(ctx: HarnessImportContext): BuiltHarnessCommand {
    const { args, env } = buildGrokCommonFlags(ctx.settings, {
      isTeamSession: ctx.isTeamSession,
      persistentRules: ctx.persistentRules,
    });

    const newSessionId = ctx.fork ? randomUUID() : ctx.originalSessionId;
    const argv = [this.binary, "-r", ctx.originalSessionId];
    if (ctx.fork) {
      argv.push("--fork-session", "-s", newSessionId);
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

  /**
   * Grok's sessions live under `~/.grok/sessions/<url-encoded cwd>/<session id>/`. Grok may record
   * the canonical path (e.g. `/private/tmp` for `/tmp`), so both spellings are checked.
   */
  private grokSessionDir(cwd: string, sessionId: string): string | undefined {
    const roots = new Set<string>([cwd]);
    try {
      roots.add(realpathSync(cwd));
    } catch {
      // cwd may not exist on this host
    }
    for (const root of roots) {
      const dir = join(this.homeDir, ".grok", "sessions", encodeURIComponent(root), sessionId);
      if (isDirectory(dir)) return dir;
    }
    return undefined;
  }

  hasConversationOnDisk(session: AgentSession): boolean {
    return Boolean(session.harnessSessionId && this.grokSessionDir(session.cwd, session.harnessSessionId));
  }

  /**
   * Grok stores the system prompt (with `_meta.rules`) when a session is created and ignores new
   * rules on resume. When the stored prompt lacks hq2's current rules (team or identity changed,
   * or it can't be read), the rules are prefixed to the first prompt after the resume instead.
   */
  private resumeRulesPreamble(cwd: string, sessionId: string, rules: string | undefined): string | undefined {
    const trimmed = rules?.trim();
    if (!trimmed) return undefined;
    const dir = this.grokSessionDir(cwd, sessionId);
    if (dir) {
      try {
        if (readFileSync(join(dir, "system_prompt.txt"), "utf8").includes(trimmed)) return undefined;
      } catch {
        // unreadable: fall through and resend the rules
      }
    }
    return `[hq2 session rules, updated since this conversation started. They replace any earlier hq2 rules.]\n${trimmed}\n[end of hq2 session rules]`;
  }

  /**
   * Persistent ACP over `grok agent stdio`.
   *
   * Permission mapping (verified live with grok 1.0.106; see the commit message):
   * - Grok never runs in always-approve under hq2: `_meta.yoloMode` is always `false`, overriding
   *   a user's `[ui] permission_mode = "always-approve"`, and top-level `--allow`/`--deny` are
   *   ignored by `agent stdio`, so hq2 decides every approval request itself.
   * - `inherit` → grok Ask: `GROK_AUTO_PERMISSION_MODE=0` turns off the auto-review classifier a
   *   user's config or Claude `defaultMode` would otherwise apply; non-read-only calls reach
   *   Activity as `session/request_permission`.
   * - `auto` → grok Auto (`_meta.autoMode: true`); calls its classifier won't allow reach Activity.
   * - `accept-edits` → Ask (grok refuses `--permission-mode acceptEdits` outside its daemon route).
   * - `plan` → `grok --permission-mode plan` with a read-only sandbox; the finished plan is shown
   *   and the agent holds in plan mode (needs-you) until permissions change.
   * - `bypass` → Ask, with hq2 approving every request after its deny rules (so helper denies and
   *   subagents-off still hold).
   */
  buildProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    if (!grokUsesPersistentAcp()) return this.buildPrintProtocolCommand(ctx);
    const session = ctx.session;
    const settings = session.settings;
    const isWorkSession = session.kind === "work";
    // hq2's loopback MCP server (per-session token, per-grant server name); never for helpers.
    const acpMcp = !isWorkSession && ctx.acpMcp && ctx.acpMcp.mcpServers.length > 0 ? ctx.acpMcp : undefined;
    const baseRules = ctx.persistentRules ?? session.persistentRules;
    const rules = acpMcp
      ? baseRules?.trim()
        ? baseRules.includes(GROK_MCP_TOOLS_GUIDANCE)
          ? baseRules.trim()
          : `${baseRules.trim()}\n\n${GROK_MCP_TOOLS_GUIDANCE}`
        : GROK_MCP_TOOLS_GUIDANCE
      : baseRules;

    const env: Record<string, string> = { ...(settings.env ?? {}) };
    if (settings.swarmsAndWorkflows === "on") {
      env.GROK_WORKFLOWS = "1";
      env.GROK_SUBAGENTS = "1";
    } else if (settings.swarmsAndWorkflows === "off") {
      env.GROK_WORKFLOWS = "0";
      env.GROK_GOAL = "0";
    }
    const deniedTools: string[] = [];
    if (settings.subagents === "off") {
      env.GROK_SUBAGENTS = "0";
      deniedTools.push("spawn_subagent");
    }
    if (isWorkSession) {
      deniedTools.push(...GROK_WORK_DENIED_COMMANDS.map((c) => `command(${c})`));
    }
    // Fallback to the MCP tools: hq2 board reply|post|read, send, peers, whoami and peek in exact
    // shapes are approved without asking (never for helpers or in plan mode, and only while the live
    // "post & message without asking" switch is on); see protocol/hq2-command-allowlist.ts.
    const autoApproveHq2Commands = !isWorkSession && settings.permissions !== "plan";

    env.GROK_AUTO_PERMISSION_MODE = settings.permissions === "auto" ? "1" : "0";
    const sandbox =
      settings.permissions === "plan"
        ? "read-only"
        : settings.sandbox && settings.sandbox !== "inherit"
          ? settings.sandbox
          : undefined;
    if (sandbox) env.GROK_SANDBOX = sandbox;

    // Top-level flags precede the `agent` subcommand; `--no-leader` keeps this agent off a shared
    // leader process the human's own grok windows may use.
    const argv = [this.binary];
    if (settings.permissions === "plan") argv.push("--permission-mode", "plan");
    if (settings.extraArgs?.length) argv.push(...settings.extraArgs);
    argv.push("agent", "--no-leader", "stdio");

    const forkFrom =
      session.importedFrom?.forked && !session.harnessSessionPersisted && !this.hasConversationOnDisk(session)
        ? session.importedFrom.originalSessionId
        : undefined;
    const resumeSessionId =
      !forkFrom &&
      session.harnessSessionId &&
      (session.harnessSessionPersisted || session.importedFrom || this.hasConversationOnDisk(session))
        ? session.harnessSessionId
        : undefined;
    const resumeFrom = forkFrom ?? resumeSessionId;
    const resumePromptPreamble = resumeFrom ? this.resumeRulesPreamble(session.cwd, resumeFrom, rules) : undefined;

    return {
      transport: "persistent-acp",
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: session.harnessSessionId,
      acpConfig: {
        harness: "grok",
        systemPromptAppend: rules,
        sessionMeta: { yoloMode: false, autoMode: settings.permissions === "auto" },
        ...(settings.model ? { model: settings.model } : {}),
        ...(settings.effort ? { effort: settings.effort } : {}),
        bypassPermissions: settings.permissions === "bypass",
        ...(deniedTools.length > 0 ? { deniedTools } : {}),
        ...(autoApproveHq2Commands ? { autoApproveHq2Commands } : {}),
        ...(autoApproveHq2Commands && acpMcp?.isHq2AutoApproveEnabled
          ? { isHq2AutoApproveEnabled: acpMcp.isHq2AutoApproveEnabled }
          : {}),
        ...(acpMcp
          ? {
              mcpServers: acpMcp.mcpServers,
              ...(acpMcp.hq2McpServerName ? { hq2McpServerName: acpMcp.hq2McpServerName } : {}),
              ...(acpMcp.autoApproveMcpTools ? { autoApproveMcpTools: acpMcp.autoApproveMcpTools } : {}),
              ...(acpMcp.shouldAutoApproveMcpTool
                ? { shouldAutoApproveMcpTool: acpMcp.shouldAutoApproveMcpTool }
                : {}),
              ...(acpMcp.onDriverRetired ? { onDriverRetired: acpMcp.onDriverRetired } : {}),
            }
          : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(forkFrom ? { forkFromSessionId: forkFrom } : {}),
        ...(resumePromptPreamble ? { resumePromptPreamble } : {}),
        // An overlapping `session/prompt` is not verified to steer grok in place; queue instead.
        supportsSteer: false,
      },
    };
  }

  /**
   * Fallback one-shot `grok -p` turn (`HQ2_GROK_TRANSPORT=print` on the daemon). Kept as insurance
   * while the ACP path beds in. Approvals can't be answered here: a tool that needs one is
   * cancelled by grok, and the turn surfaces as needs-you (see `TurnCliDriver`).
   */
  private buildPrintProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    const session = ctx.session;
    const { args, env } = buildGrokCommonFlags(session.settings, {
      isTeamSession: Boolean(session.teamId) && session.kind !== "work",
      isWorkSession: session.kind === "work",
      persistentRules: ctx.persistentRules ?? session.persistentRules,
    });

    const argv = [this.binary, "--output-format", "streaming-json"];

    let preassignedSessionId = session.harnessSessionId;
    if (session.importedFrom?.forked && !session.harnessSessionPersisted) {
      preassignedSessionId = session.harnessSessionId ?? randomUUID();
      argv.push("-r", session.importedFrom.originalSessionId, "--fork-session", "-s", preassignedSessionId);
    } else if (session.harnessSessionId && (session.harnessSessionPersisted || session.importedFrom)) {
      argv.push("-r", session.harnessSessionId);
    } else {
      preassignedSessionId = session.harnessSessionId ?? randomUUID();
      argv.push("-s", preassignedSessionId);
    }

    argv.push(...args, "-p", ctx.prompt);

    return {
      transport: "turn-grok-stream-json",
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId,
    };
  }

  async discoverExternalSessions(options?: {
    host?: string;
    managedIds?: Set<string>;
  }): Promise<ExternalSessionCandidate[]> {
    const host = options?.host ?? "local";
    const managed = options?.managedIds ?? new Set<string>();
    const grokDir = join(this.homeDir, ".grok");
    const sessionsRoot = join(grokDir, "sessions");

    const activePids = new Map<string, number>();
    const activeFile = join(grokDir, "active_sessions.json");
    if (existsSync(activeFile)) {
      try {
        const parsed = JSON.parse(readFileSync(activeFile, "utf8")) as
          | Record<string, { pid?: number }>
          | Array<{ sessionId?: string; id?: string; pid?: number }>;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const id = item.sessionId ?? item.id;
            if (id && typeof item.pid === "number" && isProcessAlive(item.pid)) {
              activePids.set(id, item.pid);
            }
          }
        } else if (parsed && typeof parsed === "object") {
          for (const [id, info] of Object.entries(parsed)) {
            if (typeof info?.pid === "number" && isProcessAlive(info.pid)) {
              activePids.set(id, info.pid);
            }
          }
        }
      } catch {
        // ignore
      }
    }

    const candidates: ExternalSessionCandidate[] = [];
    if (!existsSync(sessionsRoot)) return candidates;

    for (const encodedCwd of safeReaddir(sessionsRoot)) {
      const cwdDir = join(sessionsRoot, encodedCwd);
      if (!isDirectory(cwdDir)) continue;
      let decodedCwd = encodedCwd;
      try {
        decodedCwd = decodeURIComponent(encodedCwd);
      } catch {
        // leave as-is
      }

      for (const entry of safeReaddir(cwdDir)) {
        if (entry.startsWith(".")) continue;
        const sessionId = entry.replace(/\.jsonl?$/, "");
        if (sessionId === "prompt_history" || sessionId === "history" || !sessionId) continue;
        if (managed.has(sessionId)) continue;
        const full = join(cwdDir, entry);
        let updatedAt: string;
        try {
          updatedAt = statSync(full).mtime.toISOString();
        } catch {
          continue;
        }

        const meta = readGrokSessionMeta(full);
        const pid = activePids.get(sessionId);
        candidates.push({
          harness: "grok",
          host,
          sessionId,
          cwd: meta.cwd ?? decodedCwd,
          gitBranch: meta.gitBranch,
          title: meta.title ?? sessionId.slice(0, 8),
          promptPreview: meta.promptPreview,
          updatedAt: meta.updatedAt ?? updatedAt,
          isLiveElsewhere: pid !== undefined,
          pid,
          supportsFork: true,
        });
      }
    }

    return candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

function cleanSingleLine(text: string, maxLen = 140): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function firstNonEmptyString(values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string" && val.trim()) {
      return cleanSingleLine(val);
    }
  }
  return undefined;
}

function parseJsonOrFirstLine(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to first JSONL line
  }
  const firstLine = raw.trim().split(/\r?\n/)[0] ?? "";
  if (!firstLine) return null;
  try {
    const parsed = JSON.parse(firstLine) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function readGrokSessionMeta(targetPath: string): {
  cwd?: string;
  gitBranch?: string;
  title?: string;
  promptPreview?: string;
  updatedAt?: string;
} {
  try {
    const st = statSync(targetPath);
    let metaFile: string | undefined;
    if (st.isDirectory()) {
      for (const candidate of ["summary.json", "meta.json"]) {
        const p = join(targetPath, candidate);
        if (existsSync(p)) {
          metaFile = p;
          break;
        }
      }
    } else {
      metaFile = targetPath;
    }
    if (!metaFile || !existsSync(metaFile)) return {};
    const raw = readFileSync(metaFile, "utf8");
    const parsed = parseJsonOrFirstLine(raw);
    if (!parsed) return {};

    const info =
      parsed.info && typeof parsed.info === "object"
        ? (parsed.info as Record<string, unknown>)
        : undefined;
    const rawUpdatedAt = firstNonEmptyString([
      parsed.updated_at,
      parsed.last_active_at,
      parsed.updatedAt,
    ]);
    const updatedAt =
      rawUpdatedAt && !Number.isNaN(Date.parse(rawUpdatedAt))
        ? new Date(rawUpdatedAt).toISOString()
        : undefined;

    return {
      cwd:
        typeof parsed.cwd === "string"
          ? parsed.cwd
          : typeof info?.cwd === "string"
            ? info.cwd
            : undefined,
      gitBranch: firstNonEmptyString([parsed.head_branch, parsed.gitBranch, parsed.git_branch]),
      title: firstNonEmptyString([
        parsed.generated_title,
        parsed.session_summary,
        parsed.title,
        parsed.summary,
      ]),
      promptPreview: firstNonEmptyString([parsed.session_summary, parsed.prompt]),
      updatedAt,
    };
  } catch {
    return {};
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
