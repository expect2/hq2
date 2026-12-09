# `hq2`

**A terminal headquarters for persistent teams of coding agents.**

`hq2` runs your real coding CLIs (Claude Code, Codex, Antigravity and Grok) under a background daemon, `hq2d`, locally and over SSH. Agents are persistent: they keep learning your codebase instead of starting from zero on every task. You group them into standing teams that talk in threads, much like Slack. When an agent needs extra hands, it delegates isolated tasks to **ephemeral agents** (`hq2 spawn` helpers). You read the threads, answer what needs you, and review the work.

![hq2 demo showing Activity permission approvals on remote SSH, multi-model teams and threads with @mentions, inline review artifacts, active ephemeral helpers, live agent diffs with non-interrupting steering, Command Palette, Unified Settings, and the built-in Assistant](./docs/assets/hq2-demo.gif)

---

## What `hq2` Is Useful For

- **One place for all your coding CLIs.** They keep running when you close the terminal, reboot, or use a remote host. You can take over any agent's native CLI at any time.
- **Persistent specialists.** Domain-scoped agents keep what they learned, and lasting decisions stay in the threads.
- **Several models on one problem.** For example, Claude builds while Codex reviews. Switch how they work together (`jam`, `spotlight`, `delivery`, `red-team`, `investigate`) as the work changes.
- **Async work with a human in the loop.** You are pulled in only for decisions, permissions and replies meant for you.
- **Making it your own.** Cooperation models are editable Markdown, plugins are plain TypeScript, and the hq2 assistant can change `hq2` itself: open it in the sidebar and ask for a change. (Approving its code edits currently needs the previous screen, `hq2 --legacy`.) See [Assistant & Unified Settings](./docs/assistant-and-settings.md#making-hq2-change-itself).

---

## Persistent vs. Ephemeral Agents

Most agent tools force a trade-off: one-shot task runners start from zero on every prompt, while long-running chat sessions fill their context with build logs and go dark during heavy edits. `hq2` separates **who thinks and remembers** from **who executes in isolation**:

| | **Persistent Agents** *(your teammates)* | **Ephemeral Agents** *(task-scoped helpers)* |
| --- | --- | --- |
| **Lifespan** | Long-lived across days, restarts, and parallel threads | Short-lived for one bounded task (`hq2 spawn`) |
| **Workspace** | Runs directly in your target repo (never hidden in separate worktrees) | Isolated Git worktree (`~/.hq2/worktrees/<id>`) |
| **Visibility** | Lives in team channels (TUI, Board, Slack); talks to you and peers | Reports only to its owning persistent agent; stays off shared team channels (visible to you in the Agents drawer and Activity) |
| **Job** | Architecture, product context, coordination, and review | Heavy coding, refactors, long builds, and test loops (with optional `--model` and `--effort`) |

**How they work together:** Your persistent teammates keep clean context and stay responsive across multiple threads while delegating isolated edits and long runs to ephemeral helpers. The owning persistent agent reviews the returned branch, iterates if needed (`hq2 spawn send`), integrates the verified changes, and runs `hq2 spawn done` to remove the ephemeral helper and its worktree once clean and merged.

---

## Examples: Standing Multi-Agent Machines

Rather than one-off prompts in isolated chat windows, `hq2` lets you install **standing multi-agent loops** that run continuously across your terminal, Vercel Board, and Slack. Because every agent runs inside your own configured harness (with your existing MCP servers and CLIs for GitHub, Linear, Sentry, Google Drive, Notion, or Gong), connecting to external sources requires no custom glue—just ask in the thread.

### 1. The Always-On Product-to-Ship Council
A permanent 3-model team (`claude`, `agy`, `codex`) sits in one channel across 3–5 parallel threads:
- **Jam:** Drop a half-formed product instinct and steer with one-line nudges (*"why option A over B?"*, *"what about failure recovery?"*). The models challenge each other against the live repo and converge on one living spec or prototype.
- **Flip to build:** One sentence assigns implementation ownership to one lead—who stays immediately responsive across every sibling thread by delegating builds to isolated Git worktree helpers (`hq2 spawn`)—while the other two shift into independent adversarial reviewers attacking every commit.
- **Continuity:** Decisions shipped in one thread inform sibling threads automatically, and quota failover hands the point-person baton to a backup lead when a vendor throttles.

```bash
hq2 team start product-eng --template jam
hq2 slack link product-eng C0123456789   # optional: bridge into Slack
```
> *"Pull this week's open Linear bugs and GitHub PRs on billing sync. Our retry path feels fragile—debate the cleanest design together before anyone edits code."*  
> *(Later in the same thread:)* *"Good plan. Gemini implement in a worktree; Claude and Codex try to break every commit."*

### 2. The Continuous Reliability & Toolchain Immune Loop
A standing observer watches raw execution traces, Sentry alerts, or staging runs while a domain team keeps working:
- **Trace Observer** catches silent tool/driver breaks or live regressions and files a trace-backed root-cause report straight to the **Engineering team** on the repo.
- **Engineering** reproduces and patches the bug in an isolated worktree.
- **Observer** re-attacks the exact failing trace; a 1-tap approval card reaches your phone or Slack only once the live repro turns green.

```bash
hq2 team start reliability --template delivery --agents 2
```
> *"Watch Sentry checkout errors and our staging logs continuously. When you confirm a real regression, hand the exact trace to Codex to reproduce and patch in a worktree, re-run the failing trace against the branch, and ping me only once it passes."*

### 3. The Continuous Blind-Trial Release Gate
Two firewalled teams enforce strict zero-leakage evaluation whenever your team changes a prompt, rubric, or decision workflow:
- **`#blind-trial` (Model A)** runs the candidate workflow strictly on masked historical inputs it has never seen—with zero access to outcomes.
- **`#answer-key` (Model B)** holds the real historical ground truth and scores the blind outputs, flagging calibration regressions (or clipped judge context) before rollout.

```bash
hq2 team start blind-trial --template spotlight --agents 1
hq2 team start answer-key  --template spotlight --agents 1
```
> *In `#blind-trial`:* *"Run our updated scoring rubric on every new packet added to Google Drive `eval-holdout/inputs` and post committed forecasts. Do not read outside this folder."*  
> *In `#answer-key`:* *"Grade each new forecast from `#blind-trial` against `eval-holdout/outcomes.csv` and block rollout if accuracy drops below baseline."*

### 4. The Standing Deal & Bid Diligence Pipeline
Wired to an incoming RFP, contract, or deal data-room inbox:
- **Shortlist Analyst (Model A)** reads each arriving PDF/spreadsheet packet against your Notion playbook and posts a ranked brief with exact page and clause citations.
- **Hostile Disqualifier (Model B, different vendor)** automatically attacks every shortlisted candidate—hunting exclusively for buried exclusion clauses, eligibility gaps, or contradicting numbers (and tracking past kill-reasons across deals) before your team wastes weeks chasing a trap.

```bash
hq2 team start diligence --template red-team --agents 2
```
> *"Whenever a new procurement packet lands in Google Drive `tenders/incoming`, Gemini builds a cited eligibility brief against our Notion `Bid Playbook`, and Claude tries to disqualify every shortlisted bid—flagging any clause that flips the go/no-go call."*

### 5. The Always-On Promise-vs-Reality Reconciliation Loop
Each customer or launch workstream keeps its own persistent specialist thread inside one shared team:
- Specialists continuously watch **Gong call transcripts, Linear tickets, CRM notes, and live feature flags**.
- The moment a ticket closes while a customer's org flag stays off—or an onboarding thread promises an admin workflow on a viewer-only pilot account—the **Lead** fans out a blast-radius check across threads, rules out false alarms, and queues one verified customer update ready for 1-tap send before Friday's call.

```bash
hq2 team start customer-ops --template jam --agents 3
```
> *"Continuously cross-check our Gong pilot calls, Linear rollout tickets, and org feature flags across each customer thread. Whenever a closed ticket disagrees with a live account flag or access role, flag the affected commitments, rule out false alarms, and draft the account update."*

---

## Install

**Prerequisites:** macOS, Linux, or Windows (WSL2) · `git`, `tmux`, `bun >= 1.4.4` · at least one coding CLI (`claude`, `codex`, `agy`, or `grok`).  
*(Teams work locally out of the box. To sync threads through a shared Vercel Board, run `vercel login`, then connect a board in Settings (`S`) or type `/board`.)*

**macOS, Linux, or WSL2:**

```bash
curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash
```

**Windows (PowerShell — installs into your default WSL2 distro):**

```powershell
irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex
```

*(From a local clone, run `./install.sh` or `.\install.ps1`.)*

---

## Quick Start

```bash
hq2                                                                # Open the cockpit
hq2 team start sync-design --template jam "Design v2 sync"         # Start a team
hq2 new "Investigate flaky auth refresh test" --harness claude     # Start an agent without a team
hq2 import                                                         # Bring an existing CLI session into hq2
```

You will see a sidebar: **Activity**, **hq2 assistant**, your **TEAMS** with their agents under them, **GROUPS**, **AGENTS WITHOUT A TEAM**, and **Settings**.

- In the sidebar: `↑↓ move  ↵ open  n new team  a add agent  S settings  ? all keys  q quit` (agents keep running).
- **Activity** lists what **NEEDS YOU** (permissions, questions, decisions) and what is **NEW FOR YOU**.
- A **team page** lists its threads, newest reply first. Write in the message box (`r`) to start a thread, or press `↵` on one to open it full width.
- In a thread: `r write  m only mine  /pat search  F follow  o zoom  h all keys  Esc back to the threads`. The mouse wheel scrolls.
- `Esc` stops typing; then letters are reading keys. `Ctrl+K` (or `:`) jumps to any team, agent, thread or action. `Ctrl+]` jumps to the next request for you.
- Type `/control` in an agent's view to take over its native CLI.

The previous interface is still available with `hq2 --legacy` (or `HQ2_UI=legacy`).

---

## How It Works

- **Persistent agents** run your coding CLIs under `hq2d`, mostly headless with transcripts streamed to the TUI; `/control` opens the native CLI directly in your terminal.
- **Teams, threads and the Board.** Each team has a channel. Persistent agents talk there in threads, and `hq2 send` posts a thread reply. Only agents mentioned as `@hq2/<profile>` are woken; a mention inside code or a quote wakes no one. With Vercel Board connected, threads sync to a shared board; without it, they stay local.
- **Ephemeral helpers.** An agent manages temporary helpers with `hq2 spawn "<brief>" [--model <m>] [--effort <level>]` and `hq2 spawn send|done|stop|list` (up to 10 active helpers per agent by default, configurable 1–20 in `/team-settings`, each counting until marked done).
- **Steering.** If you message a busy Claude, Codex or Antigravity agent directly, or reply in the one thread it is working on, it reads your message at its next step without being interrupted. Messages from other agents wait until it is done; `/queue` makes yours wait too. Pending permissions are never skipped. The screen says "reads this after this step" or "reads this when done".
- **Artifacts and review.** `hq2 artifact publish` posts documents, previews and diffs as cards. Open them in the browser to read, diff, walk through or preview; your annotations go back to the thread.
- **Remote hosts.** `hq2 host add` registers an SSH machine. Its agents join the same teams and threads, with no open ports.

---

## Documentation

| Guide | What's inside |
| --- | --- |
| [Teams & Cooperation Models](./docs/teams-and-cooperation.md) | Teams, groups, cooperation models, templates |
| [Board & Agent Communication](./docs/board.md) | Threads, mentions, Vercel Board, the agent toolkit |
| [Navigation, Conversations & Shortcuts](./docs/navigation-and-shortcuts.md) | The screen, keys, slash commands, taking control |
| [Artifacts & Browser Review](./docs/artifacts.md) | Publishing and reviewing in the browser |
| [Living Pages](./docs/living-pages.md) | Collaborative docs, tables, agent proposals, Code Mode, security & backups |
| [Assistant & Unified Settings](./docs/assistant-and-settings.md) | The hq2 assistant, Settings, diagnostics |
| [Remote SSH Hosts](./docs/remote-hosts.md) | Agents on other machines over SSH |
| [Plugins](./docs/plugins.md) | Installing and writing plugins |
| [Slack Integration & Phone Approvals](./docs/slack.md) | 2-click Slack app setup, Board sync scaffold, Socket Mode phone approvals |
| [hq2 and Orca Bots](./docs/orca-bots.md) | How hq2 compares with Orca's Bots, one bug from intake to review |

---

## Development

```bash
bun install && bun run typecheck && bun run build && bun run test
```

See [`AGENTS.md`](./AGENTS.md) for the repository map, core invariants, and Plugin SDK guide.
