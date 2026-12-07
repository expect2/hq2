import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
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

  probe(): Promise<HarnessProbeResult> {
    return probeBinary({ id: this.id, name: this.name, binary: this.binary });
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

  buildProtocolCommand(ctx: HarnessProtocolContext): BuiltProtocolCommand {
    const session = ctx.session;
    const { args, env } = buildGrokCommonFlags(session.settings, {
      isTeamSession: Boolean(session.teamId) && session.kind !== "work",
      isWorkSession: session.kind === "work",
      persistentRules: ctx.persistentRules ?? session.persistentRules,
    });

    const argv = [
      this.binary,
      "--output-format",
      "streaming-json",
      "--include-partial-messages",
    ];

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
