# `hq2` — v1 Design & Architecture Specification

**Status:** Draft 2 · 28 Nov 2026  
**Repository:** `https://github.com/expect2/hq2`  
**CLI Command:** `hq2`  
**Stack:** TypeScript + Bun (`>=1.4.4`) + OpenTUI (`@opentui/core`, `@opentui/react`, React 19) + `tmux` (`-L hq2`)

---

## 1. Purpose & Philosophy

Modern developers run multiple CLI coding agents across tasks, branches, harnesses, and machines — and increasingly want teams of agents collaborating toward a shared goal. Existing tools force an awkward choice: either manually juggle terminal tabs and `ssh`/`tmux` panes with no team coordination, or adopt a heavy GUI wrapper that replaces the CLI harnesses you actually want to use.

**`hq2` in one paragraph:**  
`hq2` is an open-source, terminal-native headquarters for running long-lived coding agents and multi-agent teams across **Claude Code (`claude`)**, **Antigravity (`agy`)**, **Grok Build (`grok`)**, and **Codex CLI (`codex`)** (plus additional harnesses via plugins) — locally and over **SSH**. `hq2` never replaces or wraps a harness's interface: every agent runs its **genuine interactive CLI TUI** inside an isolated PTY managed by a background daemon (`hq2d`) and a private `tmux -L hq2` server. Existing sessions started outside `hq2` can be imported at any time. Teams are defined purely through **Markdown Prompt Templates** and coordinate over a **Vercel Board**, with `hq2d` automatically waking idle agents on relevant board activity, deterministically resuming sessions across crashes and machine reboots, and exposing a GitHub-installable **Plugin System** (`hq2 plugin`) modeled after `ide2`.

### Core Design Principles

1. **Use the harnesses, never replace them:** Stepping into an agent (`t` or `hq2 attach`) gives you 100% of the native `claude`, `agy`, `grok`, or `codex` TUI.
2. **Program the plumbing, not the decisions:** `hq2` owns PTYs, Git worktrees, hooks, SSH tunnels, reboot persistence, and board wakeups. *How* a team collaborates lives in editable Markdown **Templates** — zero hardcoded `vercel board tasks` claims/leases in `hq2`.
3. **Daemon-backed permanence:** Closing `hq2` (or opening 5 `hq2` instances at once) never stops or duplicates work. Agents survive disconnects, crashes, and OS reboots.
4. **Zero-hardcode open source:** No hardcoded user handles, Vercel team scopes, or board names. Standalone sessions work out-of-the-box with zero Vercel setup; connecting a Vercel Board enables multi-agent team coordination.
5. **Malleable & minimal:** Calm 2-pane pure-black (`#0a0a0c`) TUI at the core, extensible via pinned GitHub plugins (`hq2 plugin install owner/repo`) and paired with `ide2` for reading diffs and specs.

---

## 2. System Architecture

```mermaid
flowchart LR
  subgraph Local["Local Machine"]
    TUI1["hq2 TUI #1"]
    TUI2["hq2 TUI #2 / CLI"]
    HQD["hq2d Daemon\n(~/.hq2/hq2d.sock)"]
    PLUG["Plugin Host\n(worker_threads)"]
    TMUX["tmux -L hq2\n(Isolated PTY Server)"]
    A1["claude / agy / grok / codex\n(Native Interactive TUIs)"]
    TUI1 <-->|"NDJSON Unix Socket"| HQD
    TUI2 <-->|"NDJSON Unix Socket"| HQD
    HQD <--> PLUG
    HQD <-->|"control / capture / send-keys"| TMUX
    TMUX <--> A1
    TUI1 -.->|"t: tmux attach"| TMUX
  end

  subgraph Remote["Remote SSH Host (e.g. ssh:mini)"]
    RHQD["Remote hq2d\n(launchd / systemd)"]
    RTMUX["Remote tmux -L hq2"]
    RA1["Remote Harnesses\n(claude / codex / …)"]
    RHQD <--> RTMUX
    RTMUX <--> RA1
  end

  subgraph Cloud["Shared Coordination"]
    VB["Vercel Board\n(vercel board CLI / BOARD_URL)"]
  end

  HQD <-->|"ssh host hq2 daemon --stdio"| RHQD
  TUI1 -.->|"t: ssh -t host hq2 attach"| RTMUX
  HQD <-->|"1 cursor watcher / host"| VB
  RHQD <-->|"1 cursor watcher / host"| VB
```

### 2.1 Process Boundaries & Multi-Instance Behavior
- **`hq2` (Stateless Client TUI & CLI):** Connects to local `hq2d` via `~/.hq2/hq2d.sock` (auto-starting `hq2d` on first run if not running).
  - **Multiple instances:** Any number of `hq2` TUI windows can run simultaneously. All subscribe to `hq2d`'s live state broadcast (`<50ms` updates) and share `hq2d`'s single SSH host pipes and Board poller.
  - **Closing `hq2` (`q` / `Ctrl+C`):** Detaches only that UI client. All local and remote agents, plugins, `hq2d`, and Board wakeups keep running in the background.
- **`hq2d` (Persistent Host Supervisor):** Pure Bun/Node background daemon running on `local` and on each registered SSH host:
  - Owns `~/.hq2/state.json` (atomic temp-file + `rename` writes).
  - Manages session lifecycle inside `tmux -L hq2 -f ~/.hq2/tmux.conf`.
  - Discovers & imports pre-existing harness sessions on demand.
  - Listens for native **Lifecycle Hook** events (`hq2 internal hook-event`) from harnesses.
  - Runs the host's single **Vercel Board Wakeup Router** cursor loop and **Plugin Host**.
  - Maintains persistent multiplexed stdio RPC connections (`ssh <host> hq2 daemon --stdio`) to registered remote hosts.
- **Dedicated `tmux -L hq2` Server:**
  - Completely isolated from the user's personal `tmux` socket and `~/.tmux.conf`.
  - Configured with `default-terminal "tmux-256color"`, `Tc` truecolor overrides, `history-limit 50000`, `mouse on`, `escape-time 0`, and **zero `Ctrl+B` prefix capture** (so `Ctrl+B` reaches the harness untouched).
  - Renders a whisper-quiet 1-row top status bar (`status-position top`, `#121216` ground) **only while attached**:
    `● <team>/<agent> · <harness> (<model> · <effort>) · <host> · <branch> │ ▲ <N need you> · Ctrl+\ back to hq2 · Ctrl+] next agent that needs you`
  - **Multi-terminal attach behavior:** Stepping into *different* agents in side-by-side terminal splits works concurrently at each pane's native dimensions. Stepping into the *exact same* agent from a second terminal runs `tmux attach -d` (**hand-over**): it cleanly detaches the first terminal back to its `hq2` list so the new terminal gets crisp native `cols × rows` with zero size conflict.

---

## 3. Core Domain Model

### 3.1 Entities (`~/.hq2/state.json`)

```ts
export type HarnessId = "claude" | "agy" | "grok" | "codex" | (string & {});

export type SessionRuntimeStatus =
  | "starting"
  | "working"           // Active turn / tool running
  | "needs_permission"  // Blocked on TUI permission prompt (wakeups held!)
  | "idle"              // Waiting at harness input prompt (eligible for wakeups)
  | "stopped"           // Explicitly stopped by user (desiredState = "stopped")
  | "crashed";          // Circuit-breaker tripped after repeated exits

export interface HarnessSettings {
  model?: string;                                          // Optional model ID/alias
  effort?: "low" | "medium" | "high" | "xhigh" | "max";    // Optional reasoning effort
  permissions?: "inherit" | "auto" | "accept-edits" | "plan" | "bypass";
  sandbox?: "inherit" | "workspace" | "read-only" | "off";
  subagents?: "inherit" | "on" | "off";
  swarmsAndWorkflows?: "inherit" | "on" | "off";
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface AgentSession {
  id: string;                      // Stable hq2 UUID
  name: string;                    // Role name ("lead") or musician callsign ("miles")
  teamId?: string;                 // Present if part of a Team; absent for standalone
  boardProfile?: string;           // e.g. "billing-v2-miles" (--as profile on Vercel Board)
  host: "local" | string;          // "local" or registered SSH host alias ("mini")
  harness: HarnessId;
  settings: HarnessSettings;
  repoRoot?: string;               // Canonical main repo path on that host
  repoOriginUrl?: string;          // Git origin URL (for cross-host cloning/worktrees)
  cwd: string;                     // Actual working directory (worktree or in-place path)
  branch?: string;                 // e.g. "hq/billing-v2/miles"
  workspaceMode: "worktree" | "in-place";
  harnessSessionId?: string;       // Native session UUID (pre-assigned, hook-captured, or imported)
  importedFrom?: {                 // Provenance when imported from an external session
    originalSessionId: string;
    forked: boolean;
    importedAt: string;
  };
  desiredState: "running" | "stopped";
  status: SessionRuntimeStatus;
  statusDetail?: string;           // e.g. "git push -u origin hq/billing-v2/jerry"
  attachedClients: number;         // >0 when human is stepped into this PTY
  queuedWakeups: WakeupEvent[];    // Held while status === "needs_permission" or attachedClients > 0; at most one entry per threadId (count + authors)
  restartCountWindow: number[];    // Timestamps for crash-loop circuit breaker
  createdAt: string;
  lastActivityAt: string;
}

export interface Team {
  id: string;
  name: string;                    // Slug, e.g. "billing-v2"
  templateName: string;            // e.g. "feature", "red-team", "peers"
  task?: string;                   // Optional for static templates, required for goal templates
  boardChannel: string;            // Default: "hq/<team-name>"
  repoRoot?: string;
  repoOriginUrl?: string;
  baseRef?: string;
  createdAt: string;
}
```

### 3.2 Curated Musician Callsign Pool
When a session (standalone, team slot, or unnamed import) is created without an explicit `name`, `hq2` selects the **first currently-inactive callsign** from a deterministic curated pool of **69 lowercase single-word handles** (keeping `vercel board actors` profiles bounded across runs; customizable via `callsigns` in `~/.hq2/config.json`):

- **Grateful Dead & Family (16):** `jerry`, `bobby`, `phil`, `pigpen`, `mickey`, `kreutz`, `keith`, `donna`, `brent`, `vince`, `hornsby`, `tc`, `hunter`, `barlow`, `owsley`, `merl`
- **Jazz Greats (30):** `miles`, `trane`, `monk`, `mingus`, `dizzy`, `bird`, `herbie`, `wayne`, `evans`, `ella`, `chet`, `sonny`, `ornette`, `sunra`, `pharoah`, `alice`, `dolphy`, `clifford`, `cannonball`, `wes`, `grant`, `mccoy`, `elvin`, `blakey`, `roach`, `horace`, `morgan`, `freddie`, `dexter`, `nina`, `billie`, `rahsaan`, `jaco`, `chick` *(34)*
- **Bossa Nova, Samba & MPB (19):** `jobim`, `joao`, `astrud`, `elis`, `baden`, `milton`, `caetano`, `gil`, `gal`, `vinicius`, `toquinho`, `valle`, `airto`, `flora`, `hermeto`, `egberto`, `chico`, `jorge`, `rita`
- **The Beatles (4):** `john`, `paul`, `george`, `ringo`

---

## 4. Per-Harness Adapters & Existing Session Import

Each built-in or plugin-contributed harness implements `HarnessAdapter`:
`probe()`, `discoverExternalSessions()`, `buildStartCommand()`, `buildResumeCommand()`, `buildImportCommand()`, and `configureHooks()`.

### 4.1 Flag & Environment Mapping Matrix

| Setting | `claude` (Claude Code) | `agy` (Antigravity CLI) | `grok` (Grok Build) | `codex` (Codex CLI) |
| --- | --- | --- | --- | --- |
| **Initial Launch** | `claude --session-id <uuid> -n <label> [flags] "<prompt>"` | `agy -i "<prompt>" [flags]` | `grok -s <uuid> [flags] "<prompt>"` | `codex -C <cwd> [flags] "<prompt>"` |
| **Crash/Boot Resume** | `claude --resume <id> "<nudge>"` | `agy --resume <id> -i "<nudge>"` | `grok -r <id> "<nudge>"` | `codex resume <id> "<nudge>"` |
| **`model`** | `--model <m>` | `--model <m>` | `-m <m>` | `-m <m>` |
| **`effort`** | `--effort <e>` | `--effort <e>` | `--effort <e>` | `-c model_reasoning_effort="<e>"` |
| **`permissions: inherit`** | *(no flag)* | *(no flag)* | *(no flag)* | *(no flag)* |
| **`permissions: auto`** | `--permission-mode auto` | `--mode auto` | `--permission-mode auto` | `--approve-for-me` |
| **`permissions: accept-edits`** | `--permission-mode acceptEdits` | `--mode accept-edits` | `--permission-mode acceptEdits` | `-a on-request -s workspace-write` |
| **`permissions: plan`** | `--permission-mode plan` | `--mode plan --sandbox` | `--permission-mode plan --sandbox read-only` | `-s read-only -a on-request` |
| **`permissions: bypass`** | `--dangerously-skip-permissions` | `--dangerously-skip-permissions` | `--always-approve` | `--dangerously-bypass-approvals-and-sandbox` |
| **`sandbox`** (explicit) | `--settings '{"sandbox":...}'` | `--sandbox` | `--sandbox <workspace\|read-only\|off>` | `-s <workspace-write\|read-only\|danger-full-access>` |
| **`subagents: off`** | `--disallowedTools "Agent"` | `--settings` `permissions.deny: ["invoke_subagent","define_subagent"]` | `--no-subagents` | `--disable multi_agent -c agents.enabled=false` |
| **`swarmsAndWorkflows: on`** | `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` | *(enabled by default)* | `GROK_WORKFLOWS=1 GROK_SUBAGENTS=1` | `--enable multi_agent_v2 --enable goals` |
| **`swarmsAndWorkflows: off`** | `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0 CLAUDE_CODE_DISABLE_WORKFLOWS=1` | `--settings` `permissions.deny: ["swarm","run_workflow"]` | `GROK_WORKFLOWS=0 GROK_GOAL=0` | `--disable multi_agent_v2 --disable goals` |
| **Team `vercel board` Allow** | `--allowedTools "Bash(vercel board *)"` | `--settings` `permissions.allow: ["command(vercel board)"]` | `--allow "Bash(vercel board *)"` | Rule allow for `vercel board` |
| **Persistent Rules** | `--append-system-prompt "<rules>"` | `.agents/rules/hq2-session.md` (git-excluded via `.git/info/exclude`) | `--rules "<rules>"` | `-c developer_instructions="<rules>"` |

The table above is the interactive tmux launch. In protocol mode Grok runs persistent ACP over `grok agent --no-leader stdio` (the same driver as Antigravity's `agy acp --stdio`). `agent stdio` ignores top-level `--allow`/`--deny`/`--rules` and a user's `[ui] permission_mode = "always-approve"` would otherwise apply, so hq2 sets everything explicitly:
- **Rules:** `_meta.rules` on `session/new` (Grok stores them in the session's system prompt). On resume Grok keeps the stored prompt, so hq2 prefixes the first resumed prompt with the current rules only when `system_prompt.txt` lacks them.
- **Model/effort:** ACP `session/set_config_option` (`model`, `reasoning_effort`; `max` → `xhigh`).
- **Permissions:** always `_meta.yoloMode: false`. `inherit`/`accept-edits`/`bypass` → Ask (`GROK_AUTO_PERMISSION_MODE=0`); `auto` → `_meta.autoMode: true`; `plan` → `grok --permission-mode plan` + `GROK_SANDBOX=read-only`. Approvals arrive as `session/request_permission` in Activity; `bypass` is approved by hq2 after its deny rules, so helper denies and `subagents: off` (`GROK_SUBAGENTS=0`, deny `spawn_subagent`) always hold. hq2 auto-approves, from a shell-exec tool only and never in plan mode or for helpers, just these exact shapes after sh-style parsing (any unquoted metacharacter, expansion, glob, assignment, comment or parse error, and any other flag, goes to Activity): `hq2 board reply <thread> <text>`, `hq2 board post <channel> <text>`, `hq2 board read <id> [--tail N | --all | --after <id>]`, `hq2 send <peer> <text> [--thread <id>] [--no-board]`, `hq2 peers [--json]`, `hq2 whoami`, `hq2 peek <name> [--lines N]`. Positional words may not start with `-`.
- **Resume/fork:** `session/resume` (no history replay); imported forks use `_x.ai/session/fork`. `/control` reopens the same id with `grok -r <id>`.
- **Outcome:** a turn Grok ends `cancelled` (not by the human's interrupt), `refusal` or `max_turn_requests` shows as needs-you with the reason, never as completed. `HQ2_GROK_TRANSPORT=print` on the daemon falls back to one-shot `grok -p`.

### 4.2 Native Lifecycle Hooks & State Detection
Every managed session receives env vars `HQ2_SESSION_ID=<id>` and `HQ2_SOCKET=~/.hq2/hq2d.sock`, wiring session-scoped lifecycle hooks to `hq2 internal hook-event` (**preserving** all existing user hooks):
1. **`SessionStart`** → Records exact native `session_id` / `conversation_id` / `thread_id`.
2. **`UserPromptSubmit` / `PreToolUse`** → Marks `working` (with tool summary).
3. **`PermissionRequest`** (`claude`, `codex`) **or `PreToolUse` stall + `tmux capture-pane` prompt check** (`agy`, `grok`) → Marks **`needs_permission`**, extracts 1-line command summary, and **holds** Board Wakeups.
4. **`PostToolUse`** → Clears `needs_permission` back to `working`.
5. **`Stop`** → Marks **`idle`** and flushes queued Board Wakeups after `1.5s` if `attachedClients === 0`.
6. **`SessionEnd` / PTY exit** → Triggers crash/restart evaluator if `desiredState === "running"`.

### 4.3 Discovering & Importing Existing Sessions (`hq2 import` / `m` in TUI)
Users frequently start an exploratory conversation in a plain terminal (`claude`, `agy`, `grok`, or `codex`) — locally or on an SSH host — and later decide to bring it under `hq2` supervision (either as a long-lived **Standalone Session** or promoted into a **Team** role such as `lead`!).

#### Per-Harness Session Discovery (`discoverExternalSessions()`)
`hq2d` scans sessions not yet managed in `state.json` (both on `local` and across connected `ssh` hosts):

| Harness | Discovery Source on Host | Extracted Metadata | Import / Fork Mechanics |
| --- | --- | --- | --- |
| **`claude`** | `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` + `claude agents --all --json` + `~/.claude/sessions/*.json` (live PID check) | `sessionId`, `cwd`, `gitBranch`, display title / first prompt, `updatedAt`, `isLiveElsewhere` | Resume: `claude --resume <id>`<br>Fork (if live or moving into new worktree): `claude --resume <id> --fork-session --session-id <new-uuid>` |
| **`agy`** | `agy conversations list --sort age` + `~/.gemini/antigravity-cli/brain/<conv-id>/` metadata | `conversationId`, workspace path, title, `updatedAt`, run state | Resume: `agy --resume <conv-id>` |
| **`grok`** | `grok sessions list --all` + `~/.grok/sessions/<url-encoded-cwd>/<id>/` + `~/.grok/active_sessions.json` | `sessionId`, `cwd`, title / summary, `updatedAt`, `isLiveElsewhere` | Resume: `grok -r <id>`<br>Fork: `grok -r <id> --fork-session -s <new-uuid>` |
| **`codex`** | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<uuid>.jsonl` (`session_meta` header + first user message) | `sessionId`, `cwd`, `gitBranch`, prompt preview, `updatedAt` | Resume: `codex resume <id>`<br>Fork: `codex fork <id>` |

#### Safe Import Rules & Destinations
1. **Live-Process Collision Guard:** If an external session is **currently open in another terminal** (`isLiveElsewhere === true`, or background `claude --bg` running):
   - For `claude --bg` background sessions: `hq2` offers **"Stop external background runner & adopt into `hq2`"** or **"Fork a copy into `hq2`"**.
   - For interactive sessions open in another terminal tab: `hq2` defaults to **Fork into `hq2`** (`--fork-session` / `codex fork`) — or lets the user close the external tab first to adopt the original ID without corrupting the transcript.
2. **Workspace Choice on Import:**
   - **`in-place` *(default for standalone imports)*:** Resumes right inside the session's original `cwd` so all uncommitted files match its memory.
   - **`worktree` *(default when importing into a multi-agent Team)*:** Creates an isolated `hq/<team>/<name>` worktree (copying `.worktreeinclude` files) and forks/resumes there so teammates don't collide.
3. **Importing Directly Into a Team:**
   - You can import an existing session as **any slot in a new Team** (e.g., turning a 40-minute architecture chat in Claude Code into `lead` of a new 4-agent `feature` team!) or **mid-flight into a running Team**. `hq2` resumes the conversation with its full prior context intact and sends the rendered Team/Board brief as the next prompt turn (+ persistent rules).

---

## 5. Team Templates, Roster Presets & Mid-Flight Operations

### 5.1 Team Template Format
Templates live in `<repo>/.hq2/templates/*.md` (highest priority), `~/.hq2/templates/*.md`, and built-in presets (`feature`, `red-team`, `peers`, `investigate`, plus plugin-contributed templates):

```markdown
---
name: feature
description: Plan, implement, and verify a feature across parallel worktrees
task: required          # "required" | "optional" (optional/omitted for static templates like red-team)
suggested_roles:
  - lead
  - reviewer
defaults:
  permissions: auto
  swarms_and_workflows: off
---
## Shared
You are `{{agent.name}}` on team `{{team.name}}` (repo `{{repo.name}}`, branch `{{agent.branch}}`, host `{{agent.host}}`).
Communicate on Vercel Board in channel `{{team.channel}}` passing `--as {{agent.profile}}` on every write (`{{board.flags}}`).
Post questions requiring human product/merge decisions to `#decisions` with `--label status=open --label team={{team.name}}`.

Teammates:
{{team.roster}}

{{#if task}}
Team Goal:
{{task}}
{{/if}}

## Agent: lead
Inspect the codebase, post a concise plan and slice breakdown in `{{team.channel}}`, @mentioning each teammate...

## Agent: reviewer
Review completed teammate branches (`git fetch` / diff against `{{team.baseRef}}`) for regressions and missing tests...

## Rest
Read `{{team.channel}}`, take ownership of your slice on branch `{{agent.branch}}`, commit & push when tests pass, and @mention `@{{team.name}}-lead`...
```

- **Compaction-safe split:** `## Shared` identity & board rules go into the harness's persistent system/rules flag; `## Agent: <name>` (or `## Rest`) + `{{task}}` go into the initial prompt turn.

### 5.2 Roster Presets (`~/.hq2/presets/*.json`)
Personal multi-harness/multi-host roster configurations stored separately from portable Templates (`name`, `template`, `workspaceMode`, and `members[]` with per-slot `name?`, `harness`, `model?`, `effort?`, `host?`, `permissions?`, `subagents?`, `swarmsAndWorkflows?`).

### 5.3 Mid-Flight Team Mutations
- **Add / Import Teammate (`+` in TUI or `hq2 team add`):** Allocates worktree & branch `hq/<team>/<name>`, renders the team Template + Mid-Flight Joiner Brief (or imports an existing session via `--import <id>`), and posts a 1-line join notice (`--as hq2`) to `{{team.channel}}`.
- **Remove Teammate (`x` in TUI or `hq2 rm`):** Stops the session, **preserves its Git worktree & branch by default**, and posts a 1-line departure note to `{{team.channel}}`.

---

## 6. Vercel Board Integration & Wakeup Router

### 6.1 Zero-Hardcode Board Resolution
Resolved in order:
1. `<repo>/.hq2/config.json` or `~/.hq2/config.json` (`{ "board": { "scope": "...", "name": "...", "url": "..." } }`).
2. `BOARD_URL` env var (hosted Vercel Board or local `@vercel/board` `vb serve`).
3. Repo's `vercel link` context (`vercel board whoami --json`).

### 6.2 `hq2d` Wakeup Router (Anti-Loop & Permission-Safe)
- **One serialized poller per host:** Runs `vercel board read --after <cursor> --json` every `30s` (full `read --limit 500` every 10th cycle for label changes).
- **Targeted Wakeup Triggers Only:** Wakes an agent **only** when a message not authored by that agent:
  1. Explicitly **`@mentions`** `@<agent.boardProfile>` (or `@<agent.name>` in its own `hq/<team>` channel, or `@all`), **OR**
  2. Is a **human reply** (`by.profile` absent) in a thread started or participated in by that agent.
- **Delivery & Queuing Rules:**
  - If `status === "idle"` and `attachedClients === 0` → sends pointer-only wakeup via `tmux send-keys`:
    `New activity on Vercel Board in thread msg_… (#hq/…). Read the thread with vercel board read and act on it if needed.`
  - If `status === "needs_permission"`, `status === "working"`, or `attachedClients > 0` → **queues** in `queuedWakeups` so keystrokes never hit an open permission dialog or collide with human typing; flushes automatically once `Stop` returns the session to `idle` with `0` attached clients.
  - **Chatter Circuit-Breaker:** Pauses auto-wakeups on a channel if >8 rapid back-and-forth wakeups occur within 5 minutes with zero commits or file edits.

---

## 7. Git Worktrees (`.worktreeinclude`), Remote SSH & Persistence

### 7.1 Git Worktrees, `.worktreeinclude` & `ide2` Synergy
- **Location:** `~/.hq2/worktrees/<repo-slug>-<hash8>/<team-or-solo>/<agent>/` on branch `hq/<team>/<agent>` (or `hq/<agent>`). Keeps user repos clean while `git worktree list --porcelain` exposes every worktree automatically to **`ide2`**.
- **Declarative `.worktreeinclude` File Copying:**
  - Fresh Git worktrees lack gitignored local files like `.env`, `.env.local`, or `.dev.vars`.
  - On worktree creation, `hq2d` checks `<repo>/.worktreeinclude` (falling back to `<repo>/.hq2/worktreeinclude` or user config `defaultWorktreeInclude`, e.g. `[".env", ".env.*"]` excluding `.env.example` if already tracked).
  - Matching untracked files inside the main checkout (strictly verified via `realpath` containment inside `repoRoot`) are copied preserving relative paths into the new worktree *before* launching the agent.
- **Optional Setup Script:** If `<repo>/.hq2/setup.sh` exists and is trusted, `hq2d` runs it once in the new worktree with `HQ2_MAIN_WORKTREE=<repoRoot>`.

### 7.2 Remote SSH Hosts (`hq2 host`)
- **One-Command Bootstrap (`hq2 host add <alias> <user@host> [--ssh-opt "..."]`):**
  - Verifies `tmux` & `git`, probes installed harnesses + `vercel` CLI, installs `~/.hq2/` runtime, and configures user-space boot auto-start (`~/Library/LaunchAgents/dev.expect2.hq2d.plist` on macOS; `~/.config/systemd/user/hq2d.service` + `@reboot` fallback on Linux).
- **Zero-Port Transport:** Multiplexed framing-safe NDJSON RPC over `ssh <host> hq2 daemon --stdio` (`@@HQ2_DAEMON_V1@@` handshake, live RTT measurement, exponential-backoff reconnect).
- **Cross-Host Teams:** Remote `hq2d` auto-clones/fetches `repoOriginUrl` into `~/.hq2/repos/<org>/<repo>` when missing and creates isolated worktrees; teammates across hosts share code via `origin` branches, while remote `hq2d`'s local Board poller keeps remote agents running even when your laptop lid is closed.

### 7.3 Crash & Reboot Recovery
- On `hq2d` startup (including OS boot) or unexpected `tmux` exit while `desiredState === "running"`, `hq2d` respawns the session in `session.cwd` via `adapter.buildResumeCommand(session)` (`--resume <harnessSessionId>`).
- **Crash-loop circuit breaker:** `>= 4` exits within `120s` trips `status = "crashed"` and halts retries until manual `r` / `hq2 start`.

---

## 8. Plugin System (`hq2 plugin`)

Modeled directly on `ide2`'s GitHub plugin architecture so both tools share one mental model and authoring workflow.

### 8.1 Installing & Developing Plugins
```bash
hq2 plugin install owner/repo                        # Clone from GitHub & pin 40-char commit SHA
hq2 plugin install owner/repo#v0.2.0                 # Pin specific tag/branch/SHA
hq2 plugin install ./my-plugin --link                # Symlink local plugin with live hot-reload
hq2 plugin init ./my-plugin --id my-plugin           # Scaffold starter TypeScript/TSX plugin
hq2 plugin list | update [id] | disable <id> | remove <id>
```
- **Immutable SHA pinning & explicit permissions:** Recorded in `~/.hq2/plugins/lock.json`. Elevated capabilities (`"exec"`, `"network"`, `"session-control"`, `"board"`) declared in `hq2-plugin.json` require explicit user approval on install or permission escalation. They define what `hq2d` does on a plugin's behalf, and `hq2d` checks them on every host call. They are not a sandbox: an installed plugin runs as trusted code with the user's access.
- **Zero publisher build boilerplate:** Plugin repos ship plain TypeScript/TSX (`src/server.ts`, `src/client.tsx`) with zero `node_modules` — `hq2` compiles them on install via `esbuild` against shared `@opentui/react`, `react`, and `@expect2/hq2-plugin/*` runtime shims.
- **Dual-host affinity (`"host": "client" | "daemon"`, default `"daemon"`):**
  - `"daemon"`: Runs inside `hq2d` (in its own worker thread, not a sandbox), staying active 24/7 even when all `hq2` TUI windows are closed (ideal for harness adapters, Telegram/Slack alerts, CI/`expect2` gates, and issue intake!).
  - `"client"`: Contributes TUI tabs or right-pane inspector views inside `hq2`.

### 8.2 Manifest (`hq2-plugin.json`) & Extension Surfaces
```json
{
  "id": "telegram-bridge",
  "name": "Telegram Attention Bridge",
  "version": "0.1.0",
  "description": "Sends Telegram alerts on permission stops & open decisions, with inline reply",
  "host": "daemon",
  "permissions": ["network", "session-control", "board"],
  "server": "./src/server.ts",
  "client": "./src/client.tsx",
  "templates": ["./templates/oncall-triage.md"],
  "skill": "./SKILL.md",
  "contributes": {
    "harnesses": [{ "id": "pi", "name": "Pi Coding Agent", "binary": "pi" }],
    "views": [{ "id": "usage", "title": "Usage", "shortcut": "u" }],
    "cli": [{ "subcommand": "notify", "description": "Send custom alert from an agent" }]
  }
}
```

1. **Custom Harness Adapters (`ctx.registerHarness(adapter)`):** Add first-class support for `pi`, `opencode`, `aider`, `goose`, or internal company harnesses (start, resume, hooks, external session discovery/import) without touching `hq2` core.
2. **Lifecycle Automation & Remote Bridges (`ctx.onSessionEvent`, `ctx.sendKeys`, `ctx.wakeSession`, `ctx.spawnTeam`):** React to `needs_permission`, `idle`, `crashed`, or new `#decisions` threads even when `hq2` TUI is closed (e.g., Slack/Telegram mobile approvals, running `expect2` verification when a branch goes `idle`, or auto-spawning teams from GitHub/Linear webhooks).
3. **Templates, Agent Skills & `hq2 x <subcommand>` (`templates`, `skill`, `ctx.handleCli`):** Distribute reusable team templates, `SKILL.md` skills, and agent-callable CLI extensions (`hq2 x ...`) in one package.
4. **Custom OpenTUI Views (`ctx.registerView(id, Component)`):** Render custom TUI tabs (e.g. a `Usage` view on `u`, a `PR Queue` view on `p`) inside an OpenTUI `<PluginFaultBoundary>` using `hq2`'s pure-black design primitives.

---

## 9. TUI Design & Keyboard Ergonomics

> **Historical:** sections 9.1–9.2 describe the original tabbed screen, still available with `hq2 --legacy`. The default screen (sidebar of teams and agents, team pages of threads, Activity) is described in [navigation-and-shortcuts.md](./navigation-and-shortcuts.md).

### 9.1 Layout & Visual Tokens (Pure Black)
- **Palette (`src/tui/theme.ts`, read live via `T.x` from `src/tui/tokens.ts`):** pure-black ground `paper: "#0a0a0c"` in every theme; neutral surfaces and borders from the active theme (default `obsidian`: pane `#101014`, elevated `#19191f`, selection `#27272f`, border `#2e2e38`, borderStrong `#444452`; ink `#ededf0`, dim `#a4a4b0`, muted `#90909c`, faint `#5c5c68`). Brand trail accents are identical in every theme: mint `working` (live / success), gold `warn` (needs-you / warning only), coral `danger` (error / destructive), `focus` / `link` `#6c92ff`, cobalt `#3d6bff` (brand trail only).
- **Chrome:** a one-row header (wordmark, tabs `a Agents · b Board · s Assistant` plus plugin views, attention count), hairline-separated panes, rounded borders only for floating elements (composers, dialogs, toasts), and one global footer hint strip with two-tone `key label` hints (never `[k]` brackets) that adapts to the current mode: **TYPING** (composer focused), **READER** (less-style reading) or **KEYS** (single-key shortcuts).
- **Agents tab (`a`):** the sidebar lists teams (selectable team rows with indented agents) and standalone sessions across `local` and `ssh` hosts, grouped with a `NEEDS YOU` section first; the right pane shows the selected agent's live conversation (tool calls, diffs, request cards) with an inline composer, or the team overview for a team row.
- **Board tab (`b`):** channels rail, chronological feed (newest at the bottom) and a thread drawer with an inline reply composer.

### 9.2 Keybindings

The in-app Help (`?`, `h` inside the reader) is the authoritative list (`HELP_SECTIONS` in `src/tui/modals/HelpModal.tsx`); see also [navigation-and-shortcuts.md](./navigation-and-shortcuts.md). The essentials:

| Key | Context | Action |
| --- | --- | --- |
| `↑` / `↓` (`j` / `k`) | Lists (KEYS) | Move selection across teams, agents, or board messages |
| `→` / `Tab` · `Enter` | Agent row (KEYS) | Message the agent (TYPING) · full-screen conversation view |
| `Esc` | TYPING | Leave the composer for READER / KEYS |
| `t` · `Ctrl+\` | Agent row · attached PTY | **Step In** to the native harness in `tmux -L hq2` (`ssh -t` if remote) · **Step Out** back to `hq2` |
| `Ctrl+]` | Anywhere (also attached PTY) | Jump to the next agent or Assistant request that needs you |
| `1..N` / `y` / `a` / `n` | Request card on screen (KEYS / READER) | Answer the permission / question / notification card; keys typed into a focused composer never answer |
| `n` · `m` · `+` | KEYS | **New Team / Session** · **Import Existing Session** · add a teammate to the selected team |
| `x` · `r` · `d` | Agent / Team row | Stop · resume · delete a stopped agent or team (a dialog asks; `y` confirms, `Enter` does not) |
| `i` | Agent row | Open the agent's repo in **`ide2`** (`ide2 <cwd>` or `ide2 ssh <host>:<cwd>`) |
| `a` · `b` · `s` | KEYS | Agents · Board · hq2 Assistant |
| `/` | Lists (KEYS) | Filter agents/teams by name, harness, repo, or host |
| `S` · `B` `T` `P` `H` | KEYS | Settings · open Settings at Board / Templates / Plugins / Hosts |
| `Ctrl+O` · `:` | Anywhere · KEYS / READER | Command palette |
| `Ctrl+Y` | Anywhere | Copy the latest reply |
| `q` | KEYS | Close the `hq2` TUI (agents, plugins & `hq2d` keep running) |

---

## 10. CLI Reference & Repository Layout

### 10.1 CLI Commands
```bash
hq2                                                  # Open the hq2 interactive TUI
hq2 new [prompt] [--harness claude] [--host mini] [--model opus] [--effort high]
hq2 import [session-id] [--harness claude] [--host mini] [--into-team billing-v2] [--role lead] [--fork]
hq2 team start <name> --template feature "Add metered Stripe billing"
hq2 team start <name> --template red-team            # Static template (no task required)
hq2 team start <name> --preset jazz-quartet "Build webhook retry engine"
hq2 team add <team> [name] --harness codex [--host mini] [--import <session-id>]
hq2 attach <agent-or-team/agent>                     # Step directly into an agent's live PTY
hq2 ls [--json]                                      # List all teams, sessions, hosts, and statuses
hq2 stop <target>                                    # Gracefully stop session or team (keeps worktrees)
hq2 start <target>                                   # Resume a stopped/crashed session or team
hq2 rm <target> [--delete-worktree]                  # Remove session/team from hq2
hq2 host add <alias> <user@host> | ls | doctor | rm  # Manage remote SSH hosts
hq2 template ls | init <name>                        # List or scaffold custom Markdown templates
hq2 plugin install <spec> [--link] | init | list | update | disable | remove
hq2 x <subcommand> [args...]                         # Invoke plugin-contributed agent CLI command
hq2 down                                             # Stop all local sessions and shut down hq2d
```

### 10.2 Repository Structure (`hq2/`)
```text
hq2/
├── install.sh                      # One-step curl-pipeable & local bash installer
├── package.json                    # Bun >=1.4.4, @opentui/core, @opentui/react, React 19, esbuild, Vitest
├── README.md
├── AGENTS.md                       # Architecture & complete hq2 plugin authoring specification
├── CLAUDE.md                       # @AGENTS.md
├── bin/
│   └── hq2.mjs                     # Unified CLI & TUI dispatcher
├── templates/                      # Built-in Markdown team templates (feature, red-team, peers, investigate)
├── plugins/                        # Optional built-in reference plugin (e.g. desktop-notify or pi-harness)
├── src/
│   ├── shared/
│   │   ├── protocol.ts             # Client <-> hq2d & Local <-> SSH NDJSON RPC types
│   │   ├── plugin-protocol.ts      # hq2-plugin.json manifest validator & GitHub spec parser
│   │   ├── callsigns.ts            # Curated musician callsign pool & allocator
│   │   ├── templates.ts            # YAML frontmatter + Shared/Agent/Rest parser & renderer
│   │   └── rpc-stdio.ts            # Framing-safe NDJSON transport (Unix socket & SSH stdio)
│   ├── plugin-sdk/
│   │   ├── server.ts               # @expect2/hq2-plugin/server SDK
│   │   └── client.tsx              # @expect2/hq2-plugin/client OpenTUI SDK
│   ├── daemon/
│   │   ├── index.ts                # hq2d supervisor, state store, crash-loop recovery
│   │   ├── tmux.ts                 # Dedicated `tmux -L hq2` controller & ANSI pane capture
│   │   ├── hooks-receiver.ts       # Native lifecycle hook handler (`SessionStart`, `PermissionRequest`, `Stop`)
│   │   ├── importer.ts             # External session scanner & safe resume/fork importer (local & SSH)
│   │   ├── board-router.ts         # Vercel Board CLI wrapper, cursor poller & wakeup queue
│   │   ├── worktree.ts             # Git worktree isolation, `.worktreeinclude` copier & setup.sh runner
│   │   ├── ssh-host.ts             # Remote SSH host bootstrap, LaunchAgent/systemd installer & proxy
│   │   ├── harnesses/              # Built-in adapters (`claude.ts`, `agy.ts`, `grok.ts`, `codex.ts`)
│   │   └── plugins/                # `installer.ts` (40-char SHA lock), `bundler.ts`, `plugin-host.ts`, `runner.ts`
│   └── tui/
│       ├── session.tsx             # OpenTUI mount, fault boundary & `suspendTerminal` attach handoff
│       ├── tokens.ts               # Pure-black minimal palette & pixel `hq2` wordmark
│       ├── ansi.ts                 # `tmux capture-pane -e` ANSI sequence -> OpenTUI styled spans
│       ├── App.tsx                 # Main 2-pane Agents/Board/Plugin TUI & keymap
│       └── modals/                 # NewTeamModal, ImportSessionModal, AddTeammateModal, HostModal, PluginModal
└── tests/                          # Vitest suite
```

---

## 11. Verification & Testing Plan

1. **Templates, Callsigns, `.worktreeinclude` & Harness Flags:** Unit tests for `task: required | optional`, `Shared` / `Agent:<name>` / `Rest` rendering, musician callsign allocation, `.worktreeinclude` path-safe copying, and exact flag/env translation across `claude`, `agy`, `grok`, and `codex`.
2. **External Session Discovery & Import Suite:** Fixture stores for `~/.claude/projects`, `agy conversations`, `~/.grok/sessions`, and `~/.codex/sessions` testing standalone import, import-into-team, and live-PID collision `--fork-session` protection.
3. **Real `tmux -L hq2` + Hook Lifecycle & Crash Recovery E2E:** Spawn mock interactive TUIs in `tmux -L hq2`, emit `SessionStart` → `PermissionRequest` → `Stop`, verify held wakeups during permission stops, verify `--resume` after kill, and verify the 4-crash circuit breaker.
4. **Board Router & Anti-Loop Tests:** Recorded `vercel board` fixtures verifying `@mention` and human-reply wakeups, self-post ignoring, and chatter circuit-breaker cutoff.
5. **Plugin System & SSH Federation E2E:** Install a TypeScript plugin from a local Git repo with 40-char SHA pinning + `--link` hot-reload (registering a custom harness + lifecycle listener), and bootstrap a loopback SSH host running `hq2 daemon --stdio` with two concurrent headless OpenTUI clients synced live.
