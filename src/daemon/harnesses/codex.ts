import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentSession,
  ExternalSessionCandidate,
  HarnessProbeResult,
  HarnessSettings,
} from "../../shared/protocol.js";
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

export const CODEX_SAFE_COMMANDS_RULE =
  "You are permitted to run safe `hq2` coordination commands (`hq2 whoami`, `hq2 peers`, `hq2 send`, `hq2 broadcast`, `hq2 peek`, `hq2 decision`, `hq2 spawn`, `hq2 x`).";

export const CODEX_WORK_FORBIDDEN_RULE =
  "You are strictly forbidden from running `hq2 spawn`, `hq2 work`, `hq2 board`, `hq2 send`, `hq2 broadcast`, `hq2 decision`, or `vercel board`.";

function resolveCodexWorkspaceWritableRoots(homeDir: string, socketPath: string): string[] {
  const roots: string[] = [];
  if (socketPath) {
    roots.push(dirname(socketPath));
  }
  if (process.platform === "darwin") {
    roots.push(join(homeDir, "Library", "Application Support", "com.vercel.cli"));
  } else if (process.platform === "win32") {
    roots.push(join(process.env.APPDATA || join(homeDir, "AppData", "Roaming"), "com.vercel.cli"));
  } else {
    roots.push(join(process.env.XDG_DATA_HOME || join(homeDir, ".local", "share"), "com.vercel.cli"));
  }
  if (process.env.XDG_DATA_HOME) {
    roots.push(join(process.env.XDG_DATA_HOME, "com.vercel.cli"));
  }
  return [...new Set(roots.filter(Boolean))];
}

function shouldConfigureWorkspaceWriteSandbox(settings: HarnessSettings): boolean {
  if (settings.permissions === "bypass" || settings.permissions === "plan") return false;
  if (settings.sandbox === "off" || settings.sandbox === "read-only") return false;
  return true;
}

function appendCodexWorkspaceWriteSandboxArgs(
  args: string[],
  settings: HarnessSettings,
  options: { homeDir: string; socketPath: string },
): void {
  if (!shouldConfigureWorkspaceWriteSandbox(settings)) return;
  const writableRoots = resolveCodexWorkspaceWritableRoots(options.homeDir, options.socketPath);
  args.push("-c", "sandbox_workspace_write.network_access=true");
  if (writableRoots.length > 0) {
    args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
  }
}

function buildCodexCommonFlags(
  settings: HarnessSettings,
  options: {
    persistentRules?: string;
    isTeamSession: boolean;
    teamBoardRule?: string;
    homeDir: string;
    socketPath: string;
  },
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = { ...(settings.env ?? {}) };

  if (settings.model) args.push("-m", settings.model);
  if (settings.effort) {
    args.push("-c", `model_reasoning_effort="${settings.effort}"`);
  }

  let sandboxAlreadySet = false;
  switch (settings.permissions) {
    case "auto":
      args.push("--approve-for-me");
      sandboxAlreadySet = true;
      break;
    case "accept-edits":
      args.push("-a", "on-request", "-s", "workspace-write");
      sandboxAlreadySet = true;
      break;
    case "plan":
      args.push("-s", "read-only", "-a", "on-request");
      sandboxAlreadySet = true;
      break;
    case "bypass":
      args.push("--dangerously-bypass-approvals-and-sandbox");
      sandboxAlreadySet = true;
      break;
    default:
      break;
  }

  if (!sandboxAlreadySet && settings.sandbox && settings.sandbox !== "inherit") {
    const mapped =
      settings.sandbox === "workspace"
        ? "workspace-write"
        : settings.sandbox === "read-only"
          ? "read-only"
          : "danger-full-access";
    args.push("-s", mapped);
  }

  appendCodexWorkspaceWriteSandboxArgs(args, settings, {
    homeDir: options.homeDir,
    socketPath: options.socketPath,
  });

  if (settings.subagents === "off") {
    args.push("--disable", "multi_agent", "-c", "agents.enabled=false");
  }

  if (settings.swarmsAndWorkflows === "on") {
    args.push("--enable", "multi_agent_v2", "--enable", "goals");
  } else if (settings.swarmsAndWorkflows === "off") {
    args.push("--disable", "multi_agent_v2", "--disable", "goals");
  }

  const rulesParts: string[] = [
    "You are permitted to run safe `hq2` coordination commands (`hq2 whoami`, `hq2 peers`, `hq2 send`, `hq2 broadcast`, `hq2 peek`, `hq2 decision`, `hq2 x`).",
  ];
  if (options.isTeamSession) {
    const teamRule =
      options.teamBoardRule !== undefined
        ? options.teamBoardRule.trim()
        : "You are permitted to run `vercel board` commands to read and post team updates on Vercel Board.";
    if (teamRule) {
      rulesParts.push(teamRule);
    }
  }
  if (options.persistentRules) {
    rulesParts.push(options.persistentRules);
  }
  if (rulesParts.length > 0) {
    args.push("-c", `developer_instructions=${JSON.stringify(rulesParts.join("\n\n"))}`);
  }

  if (settings.extraArgs?.length) {
    args.push(...settings.extraArgs);
  }

  return { args, env };
}

export class CodexHarnessAdapter implements HarnessAdapter {
  readonly id = "codex" as const;
  readonly name = "Codex CLI";
  readonly binary = "codex";
  readonly source = "builtin" as const;

  constructor(private readonly homeDir = homedir()) {}

  probe(options?: { force?: boolean }): Promise<HarnessProbeResult> {
    return probeBinary({ id: this.id, name: this.name, binary: this.binary, force: options?.force });
  }

  buildStartCommand(ctx: HarnessBuildContext): BuiltHarnessCommand {
    const { args, env } = buildCodexCommonFlags(ctx.settings, {
      persistentRules: ctx.persistentRules,
      isTeamSession: ctx.isTeamSession,
      teamBoardRule: ctx.teamBoardRule,
      homeDir: this.homeDir,
      socketPath: ctx.socketPath,
    });

    const argv = [this.binary, "-C", ctx.cwd, ...args];
    if (ctx.prompt) argv.push(ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
    };
  }

  buildResumeCommand(ctx: HarnessResumeContext): BuiltHarnessCommand {
    const { args, env } = buildCodexCommonFlags(ctx.session.settings, {
      persistentRules: ctx.session.persistentRules,
      isTeamSession: Boolean(ctx.session.teamId),
      teamBoardRule: ctx.teamBoardRule,
      homeDir: this.homeDir,
      socketPath: ctx.socketPath,
    });

    const argv = ctx.session.harnessSessionId
      ? [this.binary, "resume", ctx.session.harnessSessionId, ...args]
      : [this.binary, "-C", ctx.session.cwd, ...args];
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
    const { args, env } = buildCodexCommonFlags(ctx.settings, {
      persistentRules: ctx.persistentRules,
      isTeamSession: ctx.isTeamSession,
      teamBoardRule: ctx.teamBoardRule,
      homeDir: this.homeDir,
      socketPath: ctx.socketPath,
    });

    const subcmd = ctx.fork ? "fork" : "resume";
    const argv = [this.binary, subcmd, ctx.originalSessionId, ...args];
    if (ctx.prompt) argv.push(ctx.prompt);

    return {
      argv,
      env: {
        ...env,
        HQ2_SESSION_ID: ctx.hq2SessionId,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: ctx.fork ? undefined : ctx.originalSessionId,
    };
  }

  buildProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    const session = ctx.session;
    const settings = session.settings;
    const env: Record<string, string> = { ...(settings.env ?? {}) };
    const serverArgs: string[] = [];

    appendCodexWorkspaceWriteSandboxArgs(serverArgs, settings, {
      homeDir: this.homeDir,
      socketPath: ctx.socketPath,
    });

    if (settings.subagents === "off") {
      serverArgs.push("--disable", "multi_agent", "-c", "agents.enabled=false");
    }
    if (settings.swarmsAndWorkflows === "on") {
      serverArgs.push("--enable", "multi_agent_v2", "--enable", "goals");
    } else if (settings.swarmsAndWorkflows === "off") {
      serverArgs.push("--disable", "multi_agent_v2", "--disable", "goals");
    }

    const isWork = session.kind === "work";
    const workDeniedCommands = [
      "hq2 spawn",
      "hq2 work",
      "hq2 board",
      "hq2 send",
      "hq2 broadcast",
      "hq2 decision",
      "hq2 page",
      "vercel board",
    ];
    const rulesParts: string[] = isWork
      ? [CODEX_WORK_FORBIDDEN_RULE]
      : [CODEX_SAFE_COMMANDS_RULE];
    if (session.teamId && !isWork) {
      const teamRule =
        ctx.teamBoardRule !== undefined
          ? ctx.teamBoardRule.trim()
          : "You are permitted to run `vercel board` commands to read and post team updates on Vercel Board.";
      if (teamRule) rulesParts.push(teamRule);
    }
    const effectiveRules = ctx.persistentRules ?? session.persistentRules;
    if (effectiveRules) {
      rulesParts.push(effectiveRules);
    }

    const approvalPolicy: "never" | "on-request" =
      settings.permissions === "bypass" || settings.permissions === "auto"
        ? "never"
        : "on-request";
    const sandbox: "read-only" | "workspace-write" | "danger-full-access" =
      settings.permissions === "bypass" || settings.sandbox === "off"
        ? "danger-full-access"
        : settings.permissions === "plan" || settings.sandbox === "read-only"
          ? "read-only"
          : "workspace-write";

    const configOverrides: Record<string, unknown> = {};
    if (shouldConfigureWorkspaceWriteSandbox(settings)) {
      const writableRoots = resolveCodexWorkspaceWritableRoots(this.homeDir, ctx.socketPath);
      configOverrides.sandbox_workspace_write = {
        network_access: true,
        ...(writableRoots.length > 0 ? { writable_roots: writableRoots } : {}),
      };
    }

    // Incremental native hq2 HTTP MCP wiring for persistent Codex sessions (never work helpers)
    const attachMcp = !isWork && Boolean(ctx.hq2Mcp);
    if (attachMcp && ctx.hq2Mcp) {
      configOverrides.mcp_servers = {
        [ctx.hq2Mcp.serverName]: {
          url: ctx.hq2Mcp.url,
          http_headers: {
            Authorization: `Bearer ${ctx.hq2Mcp.token}`,
          },
        },
      };
    }

    return {
      transport: "persistent-codex-app-server",
      argv: [this.binary, "app-server", ...serverArgs],
      env: {
        ...env,
        HQ2_SESSION_ID: session.id,
        HQ2_SOCKET: ctx.socketPath,
      },
      preassignedSessionId: session.harnessSessionId,
      codexAppServerConfig: {
        model: settings.model,
        effort: settings.effort,
        approvalPolicy,
        sandbox,
        developerInstructions: rulesParts.join("\n\n"),
        ...(Object.keys(configOverrides).length > 0 ? { config: configOverrides } : {}),
        ...(isWork ? { deniedCommandPrefixes: workDeniedCommands } : {}),
      },
      ...(attachMcp && ctx.hq2Mcp?.onDriverRetired
        ? { onDriverRetired: ctx.hq2Mcp.onDriverRetired }
        : {}),
    };
  }

  detectSessionMetadata(session: AgentSession): { model?: string; lastMessageAt?: string } | null {
    if (!session.harnessSessionId) return null;
    const sessionsDir = join(this.homeDir, ".codex", "sessions");
    if (!existsSync(sessionsDir)) return null;
    const files = collectJsonlFiles(sessionsDir, 3);
    const match = files.find((f) => f.includes(session.harnessSessionId!));
    if (!match) return null;
    try {
      const st = statSync(match);
      const lastMessageAt = st.mtime.toISOString();
      const tailBytes = Math.min(st.size, 64 * 1024);
      const fd = openSync(match, "r");
      let tailText = "";
      try {
        const buf = Buffer.alloc(tailBytes);
        readSync(fd, buf, 0, tailBytes, Math.max(0, st.size - tailBytes));
        tailText = buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
      let model: string | undefined;
      for (const line of tailText.split("\n").reverse()) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            type?: string;
            payload?: { model?: string };
          };
          if (typeof parsed.payload?.model === "string" && parsed.payload.model.trim()) {
            model = parsed.payload.model.trim();
            break;
          }
        } catch {
          // skip truncated line
        }
      }
      return { model, lastMessageAt };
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
    const sessionsDir = join(this.homeDir, ".codex", "sessions");
    if (!existsSync(sessionsDir)) return [];

    const sessionIndex = loadCodexSessionIndex(this.homeDir);
    const files = collectJsonlFiles(sessionsDir, 4);
    const candidates: ExternalSessionCandidate[] = [];

    for (const file of files) {
      const meta = parseCodexRollout(file);
      if (!meta?.sessionId || !meta.cwd || meta.isSubagent) continue;
      if (managed.has(meta.sessionId)) continue;
      const indexed = sessionIndex.get(meta.sessionId);
      const title = indexed?.title ?? meta.promptPreview;
      // Skip empty/abandoned rollouts that have neither an indexed title nor a user prompt
      if (!title) continue;
      candidates.push({
        harness: "codex",
        host,
        sessionId: meta.sessionId,
        cwd: meta.cwd,
        gitBranch: meta.gitBranch,
        title,
        promptPreview: meta.promptPreview ?? indexed?.title,
        updatedAt: meta.updatedAt,
        isLiveElsewhere: false,
        supportsFork: true,
      });
    }

    return candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

function collectJsonlFiles(dir: string, maxDepth: number): string[] {
  if (maxDepth < 0) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsonlFiles(full, maxDepth - 1));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

function isSyntheticCodexContext(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    /^<(?:environment_context|permissions|collaboration_mode|AGENTS|INSTRUCTIONS|turn_aborted|user_instructions|system)/i.test(
      t,
    ) || t.startsWith("# AGENTS.md")
  );
}

function loadCodexSessionIndex(homeDir: string): Map<string, { title?: string; updatedAt?: string }> {
  const index = new Map<string, { title?: string; updatedAt?: string }>();
  const indexPath = join(homeDir, ".codex", "session_index.jsonl");
  if (!existsSync(indexPath)) return index;
  try {
    const raw = readFileSync(indexPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (typeof entry.id !== "string" || !entry.id) continue;
        const threadName =
          typeof entry.thread_name === "string" && entry.thread_name.trim()
            ? cleanSingleLine(entry.thread_name)
            : undefined;
        const updatedAt = typeof entry.updated_at === "string" ? entry.updated_at : undefined;
        const prev = index.get(entry.id);
        index.set(entry.id, {
          title: threadName ?? prev?.title,
          updatedAt: updatedAt ?? prev?.updatedAt,
        });
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore unreadable session index
  }
  return index;
}

function cleanSingleLine(text: string, maxLen = 140): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function cleanCodexPrompt(text: string, maxLen = 140): string {
  const withoutPlugins = text.replace(/^(?:\[@[^\]]+\]\([^)]+\)\s*)+/, "");
  return cleanSingleLine(withoutPlugins || text, maxLen);
}

function readHeadLines(filePath: string, fileSize: number, maxBytes = 128 * 1024): string[] {
  if (fileSize <= maxBytes) {
    return readFileSync(filePath, "utf8").split(/\r?\n/);
  }
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    lines.pop(); // drop potentially truncated final line
    return lines;
  } finally {
    closeSync(fd);
  }
}

function parseCodexRollout(filePath: string): {
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  promptPreview?: string;
  isSubagent?: boolean;
  updatedAt: string;
} | null {
  try {
    const stat = statSync(filePath);
    const updatedAt = stat.mtime.toISOString();
    const lines = readHeadLines(filePath, stat.size).slice(0, 120);

    let sessionId: string | undefined;
    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let isSubagent = false;
    let eventUserPrompt: string | undefined;
    let responseUserPrompt: string | undefined;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.type === "session_meta" && entry.payload && typeof entry.payload === "object") {
          const p = entry.payload as Record<string, unknown>;
          if (typeof p.id === "string") sessionId = p.id;
          if (typeof p.cwd === "string") cwd = p.cwd;
          if (
            typeof p.parent_thread_id === "string" && p.parent_thread_id.length > 0 ||
            (p.source && typeof p.source === "object" && "subagent" in (p.source as Record<string, unknown>))
          ) {
            isSubagent = true;
          }
          const git = p.git as Record<string, unknown> | undefined;
          if (typeof git?.branch === "string") gitBranch = git.branch;
        }
        if (
          !eventUserPrompt &&
          entry.type === "event_msg" &&
          entry.payload &&
          typeof entry.payload === "object"
        ) {
          const p = entry.payload as Record<string, unknown>;
          if (p.type === "user_message" && typeof p.message === "string" && !isSyntheticCodexContext(p.message)) {
            eventUserPrompt = cleanCodexPrompt(p.message);
          }
        }
        if (
          !responseUserPrompt &&
          entry.type === "response_item" &&
          entry.payload &&
          typeof entry.payload === "object"
        ) {
          const p = entry.payload as Record<string, unknown>;
          if (p.role === "user" && Array.isArray(p.content)) {
            for (const c of p.content) {
              if (c && typeof c === "object" && typeof (c as Record<string, unknown>).text === "string") {
                const txt = (c as { text: string }).text;
                if (!isSyntheticCodexContext(txt)) {
                  responseUserPrompt = cleanCodexPrompt(txt);
                  break;
                }
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    if (!sessionId) {
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(filePath);
      if (m) sessionId = m[1];
    }

    const promptPreview = eventUserPrompt ?? responseUserPrompt;
    return { sessionId, cwd, gitBranch, promptPreview, isSubagent, updatedAt };
  } catch {
    return null;
  }
}
