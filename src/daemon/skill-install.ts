import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { PluginCliContribution } from "../shared/plugin-protocol.js";
import { loadPluginLockfile, readPluginManifest } from "./plugins/installer.js";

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
  pluginSkillPaths: string[];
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
description: Coordinate with peer coding agents, inspect the live hq2 org chart (teams and standalone sessions), send direct messages, broadcast updates, peek peer progress, and escalate human decisions inside hq2.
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

### 2. Message Another Agent Directly (\`hq2 send\`)
Delivers your message **immediately** into the target agent's queue (with automatic sender attribution so they can reply) and mirrors it to Vercel Board when configured — \`hq2 send\` handles wakeup routing automatically:

\`\`\`bash
hq2 send donna "Verified auth bypass in session.ts:142 — can you check token expiry?"
hq2 send red-team/brent "Please fuzz parsePluginSpec next."
hq2 send expect2-lead "Found an API contract mismatch between lab and cli; summary below..."
\`\`\`

Target formats accepted by \`hq2 send\` and \`hq2 peek\` (distinct from raw \`vercel board\` mentions):
- Short teammate name in your team (e.g. \`donna\`, \`lead\`)
- Qualified \`team/name\` (e.g. \`red-team/donna\`)
- Board profile with or without \`@\` (e.g. \`expect2-lead\`, \`@expect2-lead\`, \`red-team-donna\`, or \`@hq2/expect2-lead\`)
- Exact standalone session title (e.g. \`"Expect2 Lead"\`) or session ID
- A team name (e.g. \`hq2 send red-team "..."\`) — delivers to the entire team just like \`hq2 broadcast --team <team>\`

Pass \`--no-board\` only for transient coordination that should not be mirrored to Vercel Board.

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

- **When you are the conversation's point person** and the human writes without mentioning anyone: answer briefly, in the thread where they asked, from what the conversation already holds and what was published there (with links). If the record stops at a proposal, say so. If another teammate must answer, mention them. Never draw on a private session instruction.

### 5c. Publishing & Annotating Artifacts (\`hq2 artifact\`)
Post a message for an update; publish a change with a walkthrough (\`--diff <base>..<head>\` and \`--walkthrough <steps.json>\`) when someone needs to understand code. Annotate where your feedback should sit on the work. Never wait blocked for a review — publish and carry on; notes arrive as a normal message.

\`\`\`bash
hq2 artifact publish  --title "Webhook retry change" --summary "Caps backoff at 30s and drains queue." [--thread <threadId>] --diff main..HEAD --walkthrough stops.json --file walkthrough.md --file preview.html --link https://github.com/org/repo/pull/142
hq2 artifact publish  --revise A17@1 --summary "Added timeout coverage." [--thread <threadId>] --diff main..HEAD --file walkthrough.md
hq2 artifact list
hq2 artifact read     A17          # returns exact ref (e.g. A17@2), parts, and annotations (including @1 notes)
hq2 artifact annotate A17@1 "Does this cover restart mid-retry?" --part walkthrough.md --quote "the last attempt" [--occurrence N]
\`\`\`

- An annotation appears in the browser viewer and in the artifact card's thread as one record. Only an \`@mention\` in an annotation wakes an agent.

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
> - **\`hq2 send\` vs \`vercel board\`:** \`hq2 send\` and \`hq2 broadcast\` route wakeups automatically and accept \`donna\`, \`team/donna\`, \`profile\`, or \`@profile\` (as well as \`@hq2/<profile>\`). You only need \`@hq2/<profile>\` when writing raw \`vercel board post\` / \`vercel board reply\` text.
${pluginSection}
## Etiquette & Anti-Loop Rules
- **Be concise and actionable:** Include file paths, line numbers, branch names, or commit SHAs.
- **Do not ack-ping:** Never reply with just "Thanks" or "Got it" via \`hq2 send\` — every \`hq2 send\` wakes the target agent for a new turn. Only send when requesting action, answering a question, or handing off work.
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

/**
 * Installs/updates the built-in `hq2` SKILL.md (and any enabled plugin skills)
 * into `~/.agents/skills/hq2/SKILL.md` and links it into harness skill directories
 * (`~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`).
 */
export function ensureHq2AgentSkills(options?: InstallHq2SkillOptions): InstallHq2SkillResult {
  const home = options?.homeDir ?? homedir();
  const { cliContributions, pluginSkills } = collectEnabledPluginsForSkill(options?.hq2Home);
  const markdown = buildHq2SkillMarkdown(cliContributions);

  if (options?.targetDir) {
    const customDir = resolve(options.targetDir);
    mkdirSync(customDir, { recursive: true });
    const primarySkillPath = join(customDir, "SKILL.md");
    writeFileSync(primarySkillPath, markdown, "utf8");
    return { primarySkillPath, linkedPaths: [], pluginSkillPaths: [] };
  }

  if (options?.claudeDirect) {
    const claudeDir = join(home, ".claude", "skills", "hq2");
    mkdirSync(claudeDir, { recursive: true });
    const primarySkillPath = join(claudeDir, "SKILL.md");
    writeFileSync(primarySkillPath, markdown, "utf8");
    return { primarySkillPath, linkedPaths: [], pluginSkillPaths: [] };
  }

  const agentsSkillsRoot = join(home, ".agents", "skills");
  const primaryDir = join(agentsSkillsRoot, "hq2");
  mkdirSync(primaryDir, { recursive: true });
  const primarySkillPath = join(primaryDir, "SKILL.md");
  writeFileSync(primarySkillPath, markdown, "utf8");

  const harnessRoots = [
    join(home, ".claude"),
    join(home, ".codex"),
    join(home, ".grok"),
  ];

  const linkedPaths: string[] = [];
  for (const hRoot of harnessRoots) {
    if (!existsSync(hRoot)) continue;
    const linkTarget = join(hRoot, "skills", "hq2");
    if (ensureSkillSymlink(primaryDir, linkTarget)) {
      linkedPaths.push(linkTarget);
    }
  }

  const pluginSkillPaths: string[] = [];
  for (const ps of pluginSkills) {
    try {
      const dstName = `hq2-${ps.pluginId}`;
      const dstDir = join(agentsSkillsRoot, dstName);
      mkdirSync(dstDir, { recursive: true });
      const dstFile = join(dstDir, "SKILL.md");
      writeFileSync(dstFile, readFileSync(ps.skillPath, "utf8"), "utf8");
      pluginSkillPaths.push(dstFile);

      for (const hRoot of harnessRoots) {
        if (!existsSync(hRoot)) continue;
        ensureSkillSymlink(dstDir, join(hRoot, "skills", dstName));
      }
    } catch {
      // Ignore individual plugin skill errors
    }
  }

  return { primarySkillPath, linkedPaths, pluginSkillPaths };
}
