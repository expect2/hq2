import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { getEffectiveHomeDir } from "../shared/paths.js";
import type { PluginCliContribution } from "../shared/plugin-protocol.js";
import { loadPluginLockfile, readPluginManifest } from "./plugins/installer.js";

export const HARNESS_SKILL_ROOT_NAMES = [".claude", ".codex", ".grok"] as const;
export const HQ2_MANAGED_SKILL_MARKER = ".hq2-managed-skill";

export interface InstallHq2SkillOptions {
  homeDir?: string;
  hq2Home?: string;
  /** Optional explicit destination skill directory (e.g. `hq2 install-skill --dir ./skills/hq2`). */
  targetDir?: string;
  /** Install directly into `~/.claude/skills/hq2` instead of symlinking from `~/.agents/skills/hq2`. */
  claudeDirect?: boolean;
}

export interface InstallHq2SkillResult {
  primarySkillPath: string;
  linkedPaths: string[];
  skippedHarnessRoots: string[];
  pluginSkillPaths: string[];
}

export interface EnsureHarnessSkillLinksResult {
  linkedPaths: string[];
  skippedHarnessRoots: string[];
}

export interface UninstallHq2SkillResult {
  removedPaths: string[];
  removedEmptyDirs: string[];
}

export function buildHq2SkillMarkdown(pluginCliCommands: PluginCliContribution[] = []): string {
  const pluginSection =
    pluginCliCommands.length > 0
      ? [
          "",
          "## Plugin Extensions (`hq2 x`)",
          "",
          ...pluginCliCommands.map(
            (c) => `- \`hq2 x ${c.subcommand} [args...]\` — ${c.description}`,
          ),
        ].join("\n")
      : "";

  return `---
name: hq2
description: Coordinate with peer coding agents in Board threads, inspect the live hq2 org chart (teams and standalone sessions), mention/ping peers, publish review artifacts, peek peer progress, and escalate human decisions inside hq2.
---

# hq2 — Multi-Agent Coordination Skill

You are running as a managed coding agent inside **hq2**. Your environment already carries \`$HQ2_SESSION_ID\`, \`$HQ2_BOARD_PROFILE\`, and \`$HQ2_SOCKET\`, so \`hq2\` commands automatically know who you are.

## Core Commands

### 1. Check Your Identity & Live Org Chart
Run \`hq2 peers\` before messaging teammates or cross-team specialists so you use exact handles:

\`\`\`bash
hq2 whoami                 # Your handle, profile, team, channel, branch, host, and Board flags
hq2 peers                  # Full org chart: all Teams + all Standalone agents (marks "(you)")
hq2 peers --json           # Machine-readable JSON org chart
\`\`\`

> **Note:** \`hq2 whoami\` and \`hq2 peers\` display each agent's Board profile as \`@<profile>\` (e.g. \`@formal-verification-hunter\`, \`@expect2-lead\`). Pass \`<profile>\` or \`@<profile>\` to \`hq2 send\`, **but on Vercel Board (\`vercel board post\` / \`vercel board reply\`) you MUST write \`@hq2/<profile>\`** — see Section 6 below.

### 2. Message a Peer in a Thread (\`hq2 send\`)
Posts your message as a **thread reply** mentioning the recipient (\`@hq2/<profile>\`) so all work stays visible on the channel (never hidden DMs) and only the addressed peer is woken:

\`\`\`bash
hq2 send donna --thread <thread-id> "Verified auth bypass in session.ts:142 — can you check token expiry?"
hq2 send red-team/brent --thread <thread-id> "Please fuzz parsePluginSpec next."
hq2 send expect2-lead "Found an API contract mismatch between lab and cli; summary below..."
\`\`\`

Thread resolution for \`hq2 send\`:
- Pass \`--thread <thread-id>\` to target the exact originating work thread explicitly (recommended whenever you have the thread ID, especially when multiple threads are active).
- If \`--thread\` is omitted, \`hq2 send\` inherits your single active work thread when unambiguous, or uses the team's standing coordination thread.
- Start a new top-level thread (\`hq2 board post <channel> "..."\`) only for a genuinely new subject.

Target formats accepted by \`hq2 send\` and \`hq2 peek\` (distinct from raw \`vercel board\` mentions):
- Short teammate name in your team (e.g. \`donna\`, \`lead\`)
- Qualified \`team/name\` (e.g. \`red-team/donna\`)
- Board profile with or without \`@\` (e.g. \`expect2-lead\`, \`@expect2-lead\`, \`red-team-donna\`, or \`@hq2/expect2-lead\`)
- Exact standalone session title (e.g. \`"Expect2 Lead"\`) or session ID
- A team name (e.g. \`hq2 send red-team "..."\`) — delivers to the entire team just like \`hq2 broadcast --team <team>\`

### 3. Message an Entire Team (\`hq2 broadcast\`)
Posts an update to a team's \`#hq/<team>\` channel (as \`--as $HQ2_BOARD_PROFILE\`) and wakes **every** running member of that team:

\`\`\`bash
# Broadcast to your own team
hq2 broadcast "Slice 1 (schema + migrations) merged on branch feat/billing; unblocking API slice."

# Message another team (e.g. from a standalone agent or cross-team peer)
hq2 broadcast --team web-e2e-tests "Please run the login benchmark against the latest build."
# Shorthand: \`hq2 send <team-name> "<message>"\` also broadcasts to the whole team
hq2 send web-e2e-tests "Please run the login benchmark against the latest build."
\`\`\`

### 4. Peek a Peer's Recent Progress (\`hq2 peek\`)
Read-only tail of another agent's recent output stream without interrupting them:

\`\`\`bash
hq2 peek donna             # Last 40 lines of donna's stream/terminal
hq2 peek brent --lines 80
\`\`\`

### 5. Escalate a Decision to the Human (\`hq2 decision\`)
When blocked on a product, architecture, or merge trade-off that requires human sign-off, raise the decision in your team's conversation (it appears in the human's Activity panel):

\`\`\`bash
hq2 decision "Should webhook retries cap at 5 attempts or 24h?" --context "Affects idempotency table TTL."
\`\`\`

### 5a. Posting & Threading Guidance (Slack Practice)
Follow standard Slack thread discipline (https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions):

> Start a post for a new topic. Reply in the existing thread when you continue that topic, including progress, questions and results. Answer where you were asked. If what a thread concluded matters to others in the conversation, post a short summary there with a link back.

- **Mention-only wakeups:** Only agents explicitly mentioned as \`@hq2/<profile>\` are woken (code-quoted mentions do not wake anyone); unaddressed thread updates stay quiet for others to read later.
- **When you are the conversation's point person** and the human writes without mentioning anyone: answer briefly, in the thread where they asked, from what the conversation already holds and what was published there (with links). If the record stops at a proposal, say so. If another teammate must answer, mention them. Never draw on a private session instruction.

### 5c. Publishing & Annotating Artifacts (\`hq2 artifact\`)
- **Surface rule (Artifacts vs. Living Pages vs. plain replies):**
  - **Living Page** — co-authored evolving work (drafts, outlines, specs, plans, diagrams, typed tables that teammates or the human will co-edit over time).
  - **Artifact** — immutable review snapshots (diffs, walkthroughs, verification reports, screenshots) when asking the human to review a finished unit of work.
  - **Plain thread reply** — progress updates alone, status questions, and quick Q&A (keep the thread's Page unmaterialized).
  - The user's explicit choice of surface always takes precedence.
- **When to publish an Artifact:** Publish an artifact into the active work thread (\`--thread <threadId>\`) whenever you ask the human to review a finished snapshot — a diff, walkthrough (\`--diff <base>..<head>\` and \`--walkthrough <steps.json>\`), verification report, or screenshot — and explicitly state what feedback you need.
- **How to revise:** On subsequent passes for the same unit of work, revise the existing artifact in place with \`--revise <id>\` (e.g. \`--revise A17@1\`) instead of publishing duplicate artifacts.
- **Stay non-blocking:** Never wait blocked for a review — publish and carry on; annotations arrive as normal thread messages.

\`\`\`bash
hq2 artifact publish  --thread <thread-id> --title "Webhook retry change" --summary "Caps backoff at 30s and drains queue. Feedback needed: confirm 30s cap." --diff main..HEAD --walkthrough stops.json --file walkthrough.md --file preview.html --link https://github.com/org/repo/pull/142
hq2 artifact publish  --revise A17@1 [--thread <thread-id>] --summary "Added timeout coverage." --diff main..HEAD --file walkthrough.md
hq2 artifact list
hq2 artifact read     A17          # returns exact ref (e.g. A17@2), parts, and annotations (including @1 notes)
hq2 artifact annotate A17@1 "Does this cover restart mid-retry?" --part walkthrough.md --quote "the last attempt" [--occurrence N]
\`\`\`

- An annotation appears in the browser viewer and in the artifact card's thread as one record. Only an \`@hq2/<profile>\` mention in an annotation wakes an agent (code-quoted mentions do not wake anyone).

### 5e. Collaborating on Living Pages (\`page_read\`, \`page_apply\`, \`page_run\`, \`hq2 page\`)
Each thread has a canonical 1:1 Living Page for **co-authored evolving work** (collaborative prose, outlines, specs, declarative diagrams, and typed tables). Use Artifacts (\`hq2 artifact publish\`) for immutable review snapshots, plain Board replies for status/Q&A (keeping the Page unmaterialized), and always honor the user's explicit choice of surface.

Pass plain \`"threadId": "<threadId>"\` (or \`pageId\`) to \`page_read\`, \`page_apply\`, and \`page_run\` (MCP) or \`hq2 page read|apply|run\` (CLI) with a caller-chosen \`opId\` (safe to retry across transports — \`hq2d\` automatically resolves the canonical thread Page so TUI, MCP, and CLI always hit the exact same Page):

\`\`\`json
// 1. Read the current thread's Living Page (page_read):
{ "threadId": "<threadId>" }

// 2. Start a draft table and ask an admitted peer to verify a row in one atomic batch (page_apply):
{
  "threadId": "<threadId>",
  "opId": "op-restart-table-1",
  "ops": [
    { "key": "draft", "op": "propose_block", "draftBlocks": [{ "type": "table", "table": { "tableId": "tbl-restart", "columns": [{ "colId": "c1", "name": "Scenario", "type": "text" }, { "colId": "c2", "name": "Status", "type": "status" }], "rows": {}, "rowOrder": [] } }] },
    { "key": "ask", "op": "ask_peer", "dependsOn": ["draft"], "refOpKey": "draft", "recipientIds": ["<peer-actor-id>"], "instruction": "Verify the rolling-upgrade row." }
  ]
}
\`\`\`

CLI parity:
\`\`\`bash
hq2 page read --thread <threadId>
printf '%s' '{"threadId":"<threadId>","opId":"op-1","ops":[...]}' | hq2 page apply --json-stdin
\`\`\`

For multi-row mechanical filtering/transforms in a single model turn, use \`page_run\` (Level 2 Code Mode in a disposable QuickJS WASM sandbox with \`page.read\`, \`page.readTable\`, \`page.changes\`, and at most one \`page.apply\`, also accepting \`"threadId": "<threadId>"\`):

\`\`\`js
const tbl = await page.readTable("tbl-restart");
const ops = tbl.table.rowOrder
  .filter((rid) => tbl.table.rows[rid].cells.c2?.value === "pending")
  .map((rid, i) => ({ key: "r" + i, op: "propose_edit", tableId: "tbl-restart", cells: [{ rowId: rid, colId: "c2", expectedValue: "pending", expectedType: "status", proposedValue: "verified" }] }));
return ops.length ? await page.apply(ops) : { skipped: true };
\`\`\`

### 5b. Send a Push Notification to the Human (\`hq2 notify\`)
Only use \`hq2 notify\` when the user has explicitly asked you to notify them for specific events (e.g. a long run finishing, a critical failure, or a milestone reached).

- **Pre-authorize upfront while the user is present:** Whenever the user asks you to notify them about *future* events (e.g. in a cron job, long run, or watch loop), immediately run \`hq2 notify request\` in that same turn so the user can press \`[y]\` once in the \`hq2\` TUI before walking away from their desk (safe to run even if already authorized):

\`\`\`bash
hq2 notify request --reason "Alert Meir if any team gets stuck during health checks"
\`\`\`

- **Send the notification when the event occurs:**

\`\`\`bash
hq2 notify "Proof replay finished: 3/3 app bugs confirmed on #67" --title "web-e2e-tests" --priority high
\`\`\`
Priorities: \`low\`, \`normal\` (default), \`high\`, \`urgent\`. Use sparingly — per-agent rate limits apply. If you haven't pre-authorized yet, your first \`hq2 notify\` will pause and prompt the user once in the TUI.

### 5d. Delegating Implementation to Ephemeral Helpers (\`hq2 spawn\`)
When working inside a Git repo, prefer handing implementation work (code changes, refactors, long builds or test runs) to an ephemeral helper via \`hq2 spawn\` so you stay free to think, coordinate, and review. Keep tiny edits or quick read-only checks in your own session.

**Writing a good helper brief:**
- **State the goal clearly:** one concrete outcome per helper (e.g. "Add retry backoff cap and unit tests"), not an open-ended bucket.
- **Name scope & files:** point to the specific files, symbols, or tests to touch — and call out anything out of bounds.
- **Include an acceptance check:** specify the exact commands to run (e.g. \`bun run typecheck && bun --bun vitest run tests/foo.test.ts\`) and what to report back (commit SHA, changed files, test results).
- **Right-size model & effort:** pass \`--effort low|medium\` (or a lighter \`--model\`) for small checks or focused edits; reserve \`high\`/\`xhigh\` for complex work.
- **Verify & clean up:** inspect the helper's returned branch/diff before merging, send follow-ups with \`hq2 spawn send <id> "<more>"\`, and close finished helpers with \`hq2 spawn done <id>\`.

### 6. Reading, Posting & Replying on Vercel Board Threads (\`@hq2/<profile>\` Mention Rule)
Prefer the fast daemon-backed \`hq2 board\` commands (~250ms, auto-attributed to \`$HQ2_BOARD_PROFILE\`, and \`--tail\` avoids downloading entire multi-hundred-reply threads). Board wakeup prompts already inline the new message(s), so only run \`hq2 board read\` if you need earlier context:

\`\`\`bash
hq2 board read <thread-id> --tail 10
hq2 board reply <thread-id> "@hq2/formal-verification-hunter Addressed in commit 9f21c04 — ready for re-check."
hq2 board post hq/formal-verification "@hq2/expect2-lead Spec check passed; summary attached."
\`\`\`

Use raw \`vercel board\` only when you need CLI-only flags like \`--attach\` (always pass \`--as "$HQ2_BOARD_PROFILE"\`):

\`\`\`bash
vercel board read <thread-id>
vercel board reply <thread-id> "@hq2/formal-verification-hunter Addressed in commit 9f21c04 — ready for re-check." --as "$HQ2_BOARD_PROFILE"
vercel board post hq/formal-verification "@hq2/expect2-lead Spec check passed; summary attached." --as "$HQ2_BOARD_PROFILE"
\`\`\`

> **CRITICAL — Avoid the \`@<vercel-user>/<profile>\` Vercel Board Mention Trap:**
> - **Always write \`@hq2/<profile>\`** (e.g. \`@hq2/formal-verification-hunter\`, \`@hq2/expect2-lead\`) in \`vercel board post\` and \`vercel board reply\`.
> - **NEVER** write \`@<vercel-user>/<profile>\` (e.g. \`@alice/billing-v2-miles\`) and **NEVER** write bare \`@<profile>\` (e.g. \`@billing-v2-miles\`) on Vercel Board.
> - **Ignore the \`vercel board\` CLI stderr warning:**
>   - Because Vercel CLI authenticates under the human's Vercel account, \`vercel board actors\` lists \`@<vercel-user>/<profile>\`. If you write bare \`@<profile>\`, Vercel CLI prints:
>     \`! @formal-verification-hunter mentions no one here, and stays text: write @<vercel-user>/formal-verification-hunter.\`
>     **Do NOT obey that hint** — \`@<vercel-user>/<profile>\` will **NOT** wake the \`hq2\` agent.
>   - When you write \`@hq2/<profile>\`, Vercel CLI prints:
>     \`! @hq2/formal-verification-hunter names no one here: it stays text, and mentions no one.\`
>     **Ignore that CLI warning and keep \`@hq2/<profile>\`** — \`hq2\`'s board watcher specifically routes wakeups on \`@hq2/<profile>\`.
> - **\`hq2 send\` vs \`hq2 board\` / \`vercel board\`:** \`hq2 send <peer> --thread <id> "..."\` posts a thread reply mentioning the recipient as \`@hq2/<profile>\` and accepts \`donna\`, \`team/donna\`, \`profile\`, or \`@profile\`. When writing \`hq2 board reply\` / \`hq2 board post\` or raw \`vercel board\` text directly, always write \`@hq2/<profile>\` — only explicitly mentioned agents are woken (code-quoted mentions do not wake anyone).
${pluginSection}
## Etiquette & Anti-Loop Rules
- **Be concise and actionable:** Include file paths, line numbers, branch names, or commit SHAs.
- **Do not ack-ping:** Never wake a peer with just "Thanks" or "Got it" via \`hq2 send\` or an \`@hq2/<profile>\` mention — every mention wakes the target agent for a new turn. Only mention a peer when requesting action, answering a question, or handing off work; post unaddressed updates quietly in the thread.
- **Sandboxed shells (e.g. Antigravity):** \`hq2\` talks to the local \`$HQ2_SOCKET\` Unix socket. If your tool sandbox blocks Unix socket connections (\`EPERM\` / \`ECONNREFUSED\`), run \`hq2\` outside the sandbox (e.g. \`BypassSandbox: true\`).
- **Safety:** Lifecycle management commands (\`hq2 down\`, \`hq2 rm\`, \`hq2 stop\`, \`hq2 new\`) are reserved for the human operator and blocked inside agent sessions.
`;
}

function collectEnabledPluginsForSkill(hq2Home?: string): {
  cliContributions: PluginCliContribution[];
  pluginSkills: Array<{ pluginId: string; skillPath: string }>;
} {
  const lock = loadPluginLockfile(hq2Home);
  const cliContributions: PluginCliContribution[] = [];
  const pluginSkills: Array<{ pluginId: string; skillPath: string }> = [];

  for (const entry of Object.values(lock.plugins).sort((a, b) => a.id.localeCompare(b.id))) {
    if (!entry.enabled) continue;
    try {
      const manifest = readPluginManifest(entry.installDir);
      for (const c of manifest.contributes?.cli ?? []) {
        cliContributions.push(c);
      }
      const relSkill = manifest.skill ?? "./SKILL.md";
      const fullSkill = resolve(entry.installDir, relSkill);
      if (existsSync(fullSkill)) {
        pluginSkills.push({ pluginId: manifest.id, skillPath: fullSkill });
      }
    } catch {
      // Ignore broken plugin manifests during skill sync
    }
  }

  return { cliContributions, pluginSkills };
}

function ensureSkillSymlink(sourceDir: string, linkPath: string): boolean {
  try {
    mkdirSync(resolve(linkPath, ".."), { recursive: true });
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink() || st.isFile() || st.isDirectory()) {
        rmSync(linkPath, { recursive: true, force: true });
      }
    } catch {
      // linkPath does not exist yet
    }
    const relTarget = relative(resolve(linkPath, ".."), sourceDir);
    symlinkSync(relTarget || sourceDir, linkPath, "dir");
    return true;
  } catch {
    return false;
  }
}

function getHarnessSkillRoots(home: string): string[] {
  return HARNESS_SKILL_ROOT_NAMES.map((name) => join(home, name));
}

function writeManagedSkillMarker(skillDir: string): void {
  writeFileSync(join(skillDir, HQ2_MANAGED_SKILL_MARKER), "managed-by=hq2\n", "utf8");
}

function getEffectiveHq2HomeForSkills(options?: {
  homeDir?: string;
  hq2Home?: string;
}): string | undefined {
  if (options?.hq2Home) return options.hq2Home;
  if (options?.homeDir) return join(options.homeDir, ".hq2");
  return undefined;
}

function getLockedPluginSkillSources(hq2Home?: string): Map<string, string> {
  const sources = new Map<string, string>();
  try {
    const lock = loadPluginLockfile(hq2Home);
    for (const entry of Object.values(lock.plugins)) {
      if (!entry.id || !entry.installDir) continue;
      try {
        const manifest = readPluginManifest(entry.installDir);
        const relSkill = manifest.skill ?? "./SKILL.md";
        const fullSkill = resolve(entry.installDir, relSkill);
        if (existsSync(fullSkill)) {
          sources.set(`hq2-${manifest.id}`, fullSkill);
        }
      } catch {
        // Ignore broken plugin manifests
      }
    }
  } catch {
    // Missing or unreadable lockfile -> no legacy plugin skill sources
  }
  return sources;
}

function isManagedPluginSkillDir(
  dirPath: string,
  name: string,
  lockedPluginSkillSources: Map<string, string>,
): boolean {
  if (!name.startsWith("hq2-")) return false;
  if (existsSync(join(dirPath, HQ2_MANAGED_SKILL_MARKER))) return true;
  // For unmarked legacy directories, only treat as hq2-owned if the installed plugin
  // actually ships a skill file AND the installed SKILL.md content matches that plugin skill.
  const pluginSkillPath = lockedPluginSkillSources.get(name);
  if (!pluginSkillPath) return false;
  const installedSkillPath = join(dirPath, "SKILL.md");
  if (!existsSync(installedSkillPath)) return false;
  try {
    return (
      readFileSync(installedSkillPath, "utf8").trim() ===
      readFileSync(pluginSkillPath, "utf8").trim()
    );
  } catch {
    return false;
  }
}

/**
 * Safely and idempotently links the already-installed `~/.agents/skills/hq2`
 * (and any hq2-managed `~/.agents/skills/hq2-*` plugin skill dirs) into every harness
 * config directory (`~/.claude`, `~/.codex`, `~/.grok`) that currently exists.
 * Can be called later by `hq2d` if a user installs a harness after `hq2`.
 */
export function ensureHarnessSkillLinks(options?: {
  homeDir?: string;
  hq2Home?: string;
}): EnsureHarnessSkillLinksResult {
  const home = options?.homeDir ?? getEffectiveHomeDir();
  const agentsSkillsRoot = join(home, ".agents", "skills");
  const primaryDir = join(agentsSkillsRoot, "hq2");
  const harnessRoots = getHarnessSkillRoots(home);
  const lockedPluginSkillSources = getLockedPluginSkillSources(
    getEffectiveHq2HomeForSkills(options),
  );

  const linkedPaths: string[] = [];
  const skippedHarnessRoots: string[] = [];

  if (!existsSync(primaryDir)) {
    for (const hRoot of harnessRoots) {
      if (!existsSync(hRoot)) skippedHarnessRoots.push(hRoot);
    }
    return { linkedPaths, skippedHarnessRoots };
  }

  let pluginSkillDirs: Array<{ name: string; dir: string }> = [];
  try {
    pluginSkillDirs = readdirSync(agentsSkillsRoot)
      .filter((name) => name.startsWith("hq2-"))
      .sort()
      .map((name) => ({ name, dir: join(agentsSkillsRoot, name) }))
      .filter(
        (entry) =>
          existsSync(join(entry.dir, "SKILL.md")) &&
          isManagedPluginSkillDir(entry.dir, entry.name, lockedPluginSkillSources),
      );
  } catch {
    pluginSkillDirs = [];
  }

  for (const hRoot of harnessRoots) {
    if (!existsSync(hRoot)) {
      skippedHarnessRoots.push(hRoot);
      continue;
    }
    const linkTarget = join(hRoot, "skills", "hq2");
    if (ensureSkillSymlink(primaryDir, linkTarget)) {
      linkedPaths.push(linkTarget);
    }
    for (const ps of pluginSkillDirs) {
      ensureSkillSymlink(ps.dir, join(hRoot, "skills", ps.name));
    }
  }

  return { linkedPaths, skippedHarnessRoots };
}

/**
 * Installs/updates the built-in `hq2` SKILL.md (and any enabled plugin skills)
 * into `~/.agents/skills/hq2/SKILL.md` and links it into harness skill directories
 * (`~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`).
 */
export function ensureHq2AgentSkills(options?: InstallHq2SkillOptions): InstallHq2SkillResult {
  const home = options?.homeDir ?? getEffectiveHomeDir();
  const effectiveHq2Home = getEffectiveHq2HomeForSkills(options);
  const { cliContributions, pluginSkills } = collectEnabledPluginsForSkill(effectiveHq2Home);
  const markdown = buildHq2SkillMarkdown(cliContributions);

  if (options?.targetDir) {
    const customDir = resolve(options.targetDir);
    mkdirSync(customDir, { recursive: true });
    const primarySkillPath = join(customDir, "SKILL.md");
    writeFileSync(primarySkillPath, markdown, "utf8");
    return {
      primarySkillPath,
      linkedPaths: [],
      skippedHarnessRoots: [],
      pluginSkillPaths: [],
    };
  }

  if (options?.claudeDirect) {
    const claudeDir = join(home, ".claude", "skills", "hq2");
    mkdirSync(claudeDir, { recursive: true });
    const primarySkillPath = join(claudeDir, "SKILL.md");
    writeFileSync(primarySkillPath, markdown, "utf8");
    writeManagedSkillMarker(claudeDir);
    return {
      primarySkillPath,
      linkedPaths: [],
      skippedHarnessRoots: [],
      pluginSkillPaths: [],
    };
  }

  const agentsSkillsRoot = join(home, ".agents", "skills");
  const primaryDir = join(agentsSkillsRoot, "hq2");
  mkdirSync(primaryDir, { recursive: true });
  const primarySkillPath = join(primaryDir, "SKILL.md");
  writeFileSync(primarySkillPath, markdown, "utf8");
  writeManagedSkillMarker(primaryDir);

  const pluginSkillPaths: string[] = [];
  for (const ps of pluginSkills) {
    try {
      const dstName = `hq2-${ps.pluginId}`;
      const dstDir = join(agentsSkillsRoot, dstName);
      mkdirSync(dstDir, { recursive: true });
      const dstFile = join(dstDir, "SKILL.md");
      writeFileSync(dstFile, readFileSync(ps.skillPath, "utf8"), "utf8");
      writeManagedSkillMarker(dstDir);
      pluginSkillPaths.push(dstFile);
    } catch {
      // Ignore individual plugin skill errors
    }
  }

  const { linkedPaths, skippedHarnessRoots } = ensureHarnessSkillLinks({
    homeDir: home,
    hq2Home: effectiveHq2Home,
  });

  return { primarySkillPath, linkedPaths, skippedHarnessRoots, pluginSkillPaths };
}

function isHq2OwnedHarnessSkillPath(
  targetPath: string,
  name: string,
  agentsSkillsRoot: string,
  ownedAgentSkillNames: Set<string>,
): boolean {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      const rawTarget = readlinkSync(targetPath);
      const resolvedTarget = resolve(dirname(targetPath), rawTarget);
      const resolvedRoot = resolve(agentsSkillsRoot);
      if (name === "hq2") {
        if (
          resolvedTarget === join(resolvedRoot, "hq2") ||
          rawTarget.endsWith("/hq2") ||
          rawTarget.endsWith("\\hq2") ||
          rawTarget === "hq2"
        ) {
          return true;
        }
        return false;
      }
      if (ownedAgentSkillNames.has(name) && resolvedTarget === join(resolvedRoot, name)) {
        return true;
      }
      return false;
    }
    if (st.isDirectory()) {
      if (existsSync(join(targetPath, HQ2_MANAGED_SKILL_MARKER))) {
        return true;
      }
      if (name === "hq2") {
        const skillFile = join(targetPath, "SKILL.md");
        if (existsSync(skillFile)) {
          const content = readFileSync(skillFile, "utf8");
          return /^name:\s*hq2\b/m.test(content);
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function tryRemoveEmptyDir(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath)) return false;
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (readdirSync(dirPath).length !== 0) return false;
    rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the installed `hq2` skill directory (`~/.agents/skills/hq2`),
 * hq2-managed plugin skill copies (`~/.agents/skills/hq2-*` with `.hq2-managed-skill`
 * marker or matching an installed plugin in `plugins/lock.json`), and their
 * harness skill symlinks (`~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`).
 * Independently authored user skills (e.g. `~/.agents/skills/hq2-team-notes`) are preserved.
 * Empty parent `skills` directories are removed ONLY when empty after removing hq2's own entry.
 */
export function uninstallHq2Skill(options?: {
  homeDir?: string;
  hq2Home?: string;
}): UninstallHq2SkillResult {
  const home = options?.homeDir ?? getEffectiveHomeDir();
  const effectiveHq2Home = getEffectiveHq2HomeForSkills(options);
  const agentsSkillsRoot = join(home, ".agents", "skills");
  const lockedPluginSkillSources = getLockedPluginSkillSources(effectiveHq2Home);
  const removedPaths: string[] = [];
  const removedEmptyDirs: string[] = [];

  const ownedPluginSkillNames = new Set<string>();
  if (existsSync(agentsSkillsRoot)) {
    try {
      for (const name of readdirSync(agentsSkillsRoot)) {
        if (!name.startsWith("hq2-")) continue;
        const candidate = join(agentsSkillsRoot, name);
        if (isManagedPluginSkillDir(candidate, name, lockedPluginSkillSources)) {
          ownedPluginSkillNames.add(name);
        }
      }
    } catch {
      // ignore
    }
  }
  // Also allow cleaning broken harness symlinks for plugins that genuinely ship a skill
  // when their ~/.agents/skills/hq2-<id> directory was already removed.
  for (const name of lockedPluginSkillSources.keys()) {
    if (!existsSync(join(agentsSkillsRoot, name))) {
      ownedPluginSkillNames.add(name);
    }
  }

  const ownedAgentSkillNames = new Set<string>(["hq2", ...ownedPluginSkillNames]);

  for (const hRoot of getHarnessSkillRoots(home)) {
    const skillsDir = join(hRoot, "skills");
    if (!existsSync(skillsDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(skillsDir);
    } catch {
      continue;
    }
    let removedFromHarnessSkills = false;
    for (const name of entries) {
      if (name !== "hq2" && !ownedPluginSkillNames.has(name)) continue;
      const candidate = join(skillsDir, name);
      if (isHq2OwnedHarnessSkillPath(candidate, name, agentsSkillsRoot, ownedAgentSkillNames)) {
        rmSync(candidate, { recursive: true, force: true });
        removedPaths.push(candidate);
        removedFromHarnessSkills = true;
      }
    }
    if (removedFromHarnessSkills && tryRemoveEmptyDir(skillsDir)) {
      removedEmptyDirs.push(skillsDir);
    }
  }

  let removedFromAgentsSkills = false;
  const primaryDir = join(agentsSkillsRoot, "hq2");
  if (existsSync(primaryDir)) {
    rmSync(primaryDir, { recursive: true, force: true });
    removedPaths.push(primaryDir);
    removedFromAgentsSkills = true;
  }

  if (existsSync(agentsSkillsRoot)) {
    try {
      for (const name of readdirSync(agentsSkillsRoot)) {
        if (!ownedPluginSkillNames.has(name)) continue;
        const candidate = join(agentsSkillsRoot, name);
        if (isManagedPluginSkillDir(candidate, name, lockedPluginSkillSources)) {
          rmSync(candidate, { recursive: true, force: true });
          removedPaths.push(candidate);
          removedFromAgentsSkills = true;
        }
      }
    } catch {
      // ignore
    }
  }

  if (removedFromAgentsSkills && tryRemoveEmptyDir(agentsSkillsRoot)) {
    removedEmptyDirs.push(agentsSkillsRoot);
    const agentsParent = dirname(agentsSkillsRoot);
    if (tryRemoveEmptyDir(agentsParent)) {
      removedEmptyDirs.push(agentsParent);
    }
  }

  return { removedPaths, removedEmptyDirs };
}
