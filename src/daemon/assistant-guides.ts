import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getHq2Paths } from "../shared/paths.js";
import type { AssistantCodeEditGrant, AssistantCodeEditPolicy, HookEventPayload } from "../shared/protocol.js";

function isHq2SourceDir(dir: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath) || !existsSync(join(dir, "src"))) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
    return pkg.name === "hq2";
  } catch {
    return false;
  }
}

function walkUpForHq2Source(startPath: string): string | undefined {
  let cur = resolve(startPath);
  for (let i = 0; i < 6; i++) {
    if (isHq2SourceDir(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/**
 * Resolves the local `hq2` source repository directory when running from an editable checkout.
 */
export function detectHq2SourceRepoPath(configuredPath?: string): string | undefined {
  if (configuredPath?.trim()) {
    const abs = resolve(configuredPath.trim());
    if (existsSync(abs)) return abs;
  }

  const candidates: string[] = [];
  try {
    candidates.push(dirname(realpathSync(fileURLToPath(import.meta.url))));
  } catch {
    // ignore
  }
  if (process.argv[1]) {
    try {
      candidates.push(dirname(realpathSync(process.argv[1])));
    } catch {
      candidates.push(dirname(resolve(process.argv[1])));
    }
  }

  for (const start of candidates) {
    const found = walkUpForHq2Source(start);
    if (found) return found;
  }
  return undefined;
}

export interface AssistantGuidePaths {
  guidesDir: string;
  logsGuidePath: string;
  opsGuidePath: string;
  devGuidePath: string;
}

/**
 * Generates up-to-date on-demand playbooks for the hq2 Assistant under `~/.hq2/runtime/assistant-guides/`.
 * Kept separate from global `~/.agents/skills/` so regular coding agents never see privileged assistant docs.
 */
export function ensureAssistantGuides(options: {
  hq2Home?: string;
  sourceRepoPath?: string;
  bugReportRepo?: string;
  boardFlags?: string;
}): AssistantGuidePaths {
  const paths = getHq2Paths(options.hq2Home);
  const guidesDir = join(paths.runtimeDir, "assistant-guides");
  mkdirSync(guidesDir, { recursive: true });

  const logsGuidePath = join(guidesDir, "logs-and-state.md");
  const opsGuidePath = join(guidesDir, "setup-and-ops.md");
  const devGuidePath = join(guidesDir, "source-and-dev.md");

  const logsGuide = `# hq2 Logs, State & Transcript Map

## 1. Primary Diagnostic Commands
- \`hq2 diag\` (or \`hq2 diag --json\`) — one-shot health summary: daemon PID, socket, Board auth/polling, installed harnesses, active sessions, and recent errors.
- \`hq2 logs [--daemon | --tui] [--lines 100] [--grep <pattern>]\` — tail or filter daemon (\`hq2d.log\`) or TUI (\`tui.log\`) logs.
- \`hq2 logs --stream <session-id-or-name> [--lines 60]\` — inspect a session's normalized \`ConversationItem\` stream.
- \`hq2 ls --json\` / \`hq2 peers --json\` — inspect all live teams, sessions, statuses, models, branches, and Board profiles.
- \`hq2 peek <session> [--lines 60]\` — read a session's recent rendered output.

## 2. File Locations Under \`${paths.home}\`
- **Daemon log:** \`${paths.logPath}\`
  - Line format: \`<ISO-8601> [INFO|WARN|ERROR] [<scope>] <message>\`
  - Common scopes: \`daemon\`, \`board\`, \`protocol\`, \`hooks\`, \`tmux\`, \`ssh\`, \`plugins\`, \`assistant\`.
- **TUI client log:** \`${join(paths.home, "tui.log")}\` (client render/keybinding/RPC errors).
- **Persisted daemon state:** \`${paths.statePath}\`
  - JSON schema: \`{ version: 1, sessions: AgentSession[], teams: Team[], hosts: HostConfig[], boardCursor?: string, boardSeenMessageIds?: string[] }\`
- **Global config:** \`${paths.configPath}\` (Board scope/name/url, \`defaultHarness\`, \`assistant\`, \`callsigns\`, \`chatterLimit\`, \`hosts\`).
  - Repo overrides: \`<repo>/.hq2/config.json\`.
- **Normalized session streams:** \`${join(paths.home, "streams", "<sessionId>.items.jsonl")}\`
  - NDJSON of \`ConversationItem\` records (\`user\`, \`assistant\`, \`thinking\`, \`tool\`, \`turn_meta\`, \`info\`, \`error\`).
- **Templates & plugins:** \`${paths.templatesDir}\`, \`${paths.systemTemplatesDir}\`, \`${paths.pluginsLockPath}\`.
- **Daemon runtime:** \`${paths.socketPath}\`, \`${paths.pidPath}\`, \`${paths.tmuxConfPath}\`.

## 3. Native Harness Logs & OS Service Logs
- **Claude Code:** \`~/.claude/projects/<cwd-slug>/<harnessSessionId>.jsonl\` and live PID metadata \`~/.claude/sessions/<pid>.json\`.
- **Codex:** \`~/.codex/sessions/YYYY/MM/DD/*<harnessSessionId>.jsonl\`.
- **Antigravity (\`agy\`):** \`~/.gemini/antigravity-cli/brain/<harnessSessionId>/.system_generated/logs/transcript.jsonl\`.
- **tmux inspection:** \`tmux -L hq2 list-sessions\` / \`tmux -L hq2 capture-pane -p -t <tmuxSession>\`.
- **OS service:** macOS \`launchctl print gui/$(id -u)/dev.expect2.hq2d\` (and \`~/Library/LaunchAgents/dev.expect2.hq2d.plist\`); Linux \`journalctl --user -u hq2d -n 100\`.
`;

  const boardSuffix = options.boardFlags ? ` (${options.boardFlags})` : "";
  const opsGuide = `# hq2 Setup & Fleet Operations Playbook

Your environment carries \`$HQ2_SESSION_ID\` and \`HQ2_SESSION_KIND=assistant\`, allowing you to run \`hq2\` setup and fleet management commands directly (never run \`hq2 down\`, \`hq2\` TUI, or \`hq2 attach\`).

## Teams & Cooperation Models
Built-in cooperation models: \`jam\`, \`spotlight\`, \`red-team\`, \`delivery\`, \`investigate\` (or \`none\`).
\`\`\`bash
hq2 team create <name> [--template <model>] [--context "..."] [--copy-context-from <team>] [--cwd <dir>]
hq2 team add <team> [name] [--role <role>] [--harness claude|agy|codex|grok] [--host local] [--model <m>]
hq2 team mode <team> [<model> | none]
hq2 team context <team> ["<text>" | --file <path> | --clear]
\`\`\`

## Sessions & Lifecycle
\`\`\`bash
hq2 new "[prompt]" [--name <name>] [--harness claude] [--host local] [--cwd <dir>] [--model <m>] [--permissions auto]
hq2 import [--harness claude]                     # Discover unmanaged external sessions
hq2 import <session-id> [--harness claude] [--into-team <team>] [--role <r>] [--fork]
hq2 move <agent> --team <team> | --standalone
hq2 stop <session-or-team>
hq2 start <session-or-team>
hq2 rm <session-or-team>                          # Stop first before removing
\`\`\`

## Board, Hosts, Plugins & Templates
\`\`\`bash
hq2 board status | channels | setup --scope <scope> --name <name> [--ensure]
hq2 board post <channel> "<message>"              # Posts on Vercel Board${boardSuffix}
hq2 board reply <thread-id> "<message>"
hq2 host ls | add <alias> <user@host> | doctor <alias> | rm <alias>
hq2 plugin list | install <spec> [--link] [--yes] | disable <id> | remove <id>
hq2 template ls | init <name> | reset <name>
\`\`\`
`;

  const repoDisplay = options.sourceRepoPath ?? "(not detected — configure in [S] Settings)";
  const bugRepoDisplay = options.bugReportRepo ?? "expect2/hq2";
  const devGuide = `# hq2 Source Code & Self-Modification Guide

- **hq2 Source Repo:** \`${repoDisplay}\`
- **Public Bug Report Repo:** \`https://github.com/${bugRepoDisplay}/issues\`
- **Key directories:**
  - \`src/daemon/\` — \`hq2d\` supervisor daemon, \`protocol-runner.ts\`, \`board-router.ts\`, \`transcript-reader.ts\`, \`bug-report.ts\`, \`harnesses/\`, \`plugins/\`.
  - \`src/tui/\` — OpenTUI pure-black cockpit (\`App.tsx\`, \`BoardView.tsx\`, \`ConversationView.tsx\`, \`AssistantView.tsx\`, \`SessionView.tsx\`, \`modals/\`).
  - \`src/cli/\` — \`hq2\` CLI entrypoint, RPC client commands, \`hq2 peers\`, \`hq2 diag\`, \`hq2 logs\`.
  - \`src/shared/\` — \`protocol.ts\`, \`templates.ts\`, \`paths.ts\`, \`logger.ts\`, \`callsigns.ts\`.
  - \`templates/\` — built-in cooperation models and \`templates/system/*.md\` system prompts.
  - \`tests/\` — Vitest suites (MUST be run via \`bun --bun vitest run\`, not \`npx vitest\`).

## Filing Public GitHub Bug Reports
1. Investigate logs (\`hq2 diag\`, \`hq2 logs\`) and pinpoint the relevant file/line in \`${repoDisplay}\` if possible.
2. Submit a redacted report for user review & approval:
   \`\`\`bash
   hq2 assistant bug-report \\
     --title "Short descriptive title" \\
     --summary "What went wrong and under what conditions" \\
     --steps "1. ... 2. ..." \\
     --expected "Expected behavior" \\
     --actual "Actual behavior" \\
     --code "src/daemon/foo.ts:123 — root cause note"
   \`\`\`
   - Secrets, tokens, home paths, emails, SSH targets, Board scopes, and non-hq2 repo names are automatically redacted before the draft is saved to \`${join(paths.home, "bug-reports")}\`.
   - The command waits for the human to press \`[y] Submit\`, \`[e] Edit in $EDITOR\`, or \`[n] Cancel\` in the TUI, then submits via \`gh issue create\` (or opens a pre-filled GitHub issue URL in the browser).
   - Use \`--draft-only\` if you only want to save & preview the local redacted markdown draft without prompting to submit yet.

## Mandatory Explicit Authorization Workflow
1. **By default, \`hq2\` source code is READ-ONLY for you.** Always inspect the code/logs first and present a clear, concise plan of what you want to change and why.
2. **Request explicit authorization before editing any file in \`${repoDisplay}\`:**
   \`\`\`bash
   hq2 assistant request-code-edit --reason "<short summary of planned change>"
   \`\`\`
   Wait for the human operator to approve in the TUI before making edits. If denied (or if policy is \`read-only\`), do not modify \`hq2\` source files.
3. **Once authorized:**
   - Make minimal, cleanly scoped edits and add/update unit tests.
   - Verify with: \`bun run typecheck && bun run build && bun --bun vitest run\`.
   - Reload \`hq2d\` safely with \`hq2 assistant reload-daemon\` (NEVER run \`hq2 down\`, which kills active user teams and sessions!).
`;

  writeFileSync(logsGuidePath, logsGuide, "utf8");
  writeFileSync(opsGuidePath, opsGuide, "utf8");
  writeFileSync(devGuidePath, devGuide, "utf8");

  return { guidesDir, logsGuidePath, opsGuidePath, devGuidePath };
}

const MUTATING_FILE_TOOLS = new Set([
  "edit",
  "write",
  "write_file",
  "edit_file",
  "multiedit",
  "notebookedit",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_patch",
]);

const SHELL_TOOLS = new Set(["bash", "run_command", "shell", "exec", "terminal"]);

const MUTATING_SHELL_PATTERNS: RegExp[] = [
  /\b(?:sed\s+-i|perl\s+-i|tee\b|rm\b|mv\b|cp\b|git\s+(?:apply|checkout|commit|reset|clean|stash|merge|rebase)|bun\s+run\s+build|npm\s+run\s+build|launchctl\s+kickstart|systemctl\s+.*restart|patch\b)/i,
  /(?:^|[^0-9])>>?(?!&)/,
];

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  return absTarget === absRoot || absTarget.startsWith(`${absRoot}/`);
}

/**
 * Evaluates whether a `PreToolUse` hook invocation by the hq2 Assistant attempts to modify
 * `hq2` source code without an active explicit authorization grant.
 */
export function evaluateAssistantCodeEditGuard(params: {
  payload: HookEventPayload;
  sourceRepoPath?: string;
  policy: AssistantCodeEditPolicy;
  grant?: AssistantCodeEditGrant | null;
  sessionCwd?: string;
}): { decision: "allow" | "deny"; reason?: string } {
  if (params.payload.event !== "PreToolUse") return { decision: "allow" };
  if (!params.sourceRepoPath) return { decision: "allow" };

  const sourceRoot = resolve(params.sourceRepoPath);
  const toolLower = (params.payload.toolName ?? "").trim().toLowerCase();

  let targetsHq2Source = false;
  if (MUTATING_FILE_TOOLS.has(toolLower)) {
    const candidatePath = params.payload.toolInputPath ?? params.payload.toolInputSummary;
    if (candidatePath) {
      const resolvedPath = candidatePath.startsWith("/")
        ? resolve(candidatePath)
        : resolve(params.sessionCwd ?? process.cwd(), candidatePath);
      targetsHq2Source = isPathInsideDir(resolvedPath, sourceRoot);
    }
  } else if (SHELL_TOOLS.has(toolLower)) {
    const cmd = params.payload.toolCommand ?? params.payload.toolInputSummary ?? "";
    const referencesSource =
      cmd.includes(sourceRoot) ||
      (params.sessionCwd ? isPathInsideDir(params.sessionCwd, sourceRoot) : false);
    const isMutating = MUTATING_SHELL_PATTERNS.some((re) => re.test(cmd));
    // Always allow read-only `hq2 assistant request-code-edit` and `hq2 assistant bug-report`!
    const isAuthRequest = /\bhq2\s+assistant\s+(?:request-code-edit|bug-report)\b/.test(cmd);
    if (!isAuthRequest && referencesSource && isMutating) {
      targetsHq2Source = true;
    }
  }

  if (!targetsHq2Source) return { decision: "allow" };

  if (params.policy === "read-only") {
    return {
      decision: "deny",
      reason: `hq2 Assistant code-edit policy is set to "read-only" in [S] Settings. You may inspect ${sourceRoot} and propose changes, but may not modify hq2 source files.`,
    };
  }

  if (params.grant) {
    return { decision: "allow" };
  }

  return {
    decision: "deny",
    reason: `Modifying hq2 source code (${sourceRoot}) requires explicit human authorization. First explain your planned change to the user, then run \`hq2 assistant request-code-edit --reason "<summary>"\` and wait for approval.`,
  };
}
