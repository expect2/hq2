# `hq2`

**A terminal headquarters for persistent teams of coding agents.**

`hq2` runs your real coding CLIs (Claude Code, Codex, Antigravity and Grok) under a background daemon, `hq2d`, locally and over SSH. Your agents work with you across threads and days, using a shared record of project decisions. You group them into standing teams that talk in threads, much like Slack. When an agent needs extra hands, it delegates isolated tasks to **ephemeral agents** (`hq2 spawn` helpers). You read the threads, answer what needs you, and review the work.

![hq2 demo showing Activity permission approvals on remote SSH, multi-model teams and threads with @mentions, inline review artifacts, active ephemeral helpers, live agent diffs with non-interrupting steering, Command Palette, Unified Settings, and the built-in Assistant](./docs/assets/hq2-demo.gif)

---

## What `hq2` Is Useful For

- **Long-term team memory.** Decisions stay in threads, project files and team rules. In a new bug thread, ask a teammate, “Find last week’s decision about duplicate posts. Does this retry fix follow it?”
- **Independent review across models.** Have Claude build the fix and Codex write a test that retries the same job and checks that only one result appears. Switch how they work together (`jam`, `spotlight`, `delivery`, `red-team`, `investigate`) as the work changes.
- **Work can continue when an agent stops.** If an agent stalls or reaches its usage limit, a teammate can pick up the task from the same thread and see what remains.
- **One place for all your coding CLIs.** They keep running when you close the terminal, reboot, or use a remote host. You can take over any agent's native CLI at any time.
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

## Examples: Multi-Agent Workflows *(Built with `hq2` Assistant)*

Rather than wiring CLI flags or JSON presets by hand, open the built-in **`hq2` assistant** in the sidebar and describe the team, roles, models, and workflow you want in plain English. The assistant inspects your live roster and quota state, writes team charters and reusable mixed-model presets, wires Board/Slack channels, and starts the team for you. Because every agent runs inside your own configured harness (with your existing MCP servers and CLIs for GitHub, Linear, Sentry, Google Drive, Notion, or Gong), connecting to external sources requires no custom glue—just ask in the thread.

### 1. The Always-On Product-to-Ship Council
A permanent 3-model team (`claude`, `agy`, `codex`) sits in one channel across 3–5 parallel threads:
- **Jam:** Drop a half-formed product instinct and steer with one-line nudges (*"why option A over B?"*, *"what about failure recovery?"*). The models challenge each other against the live repo and converge on one living spec or prototype.
- **Flip to build:** One sentence assigns implementation ownership to one lead—who stays immediately responsive across every sibling thread by delegating builds to isolated Git worktree helpers (`hq2 spawn`)—while the other two shift into independent adversarial reviewers attacking every commit.
- **Continuity:** Teammates can pick up work in a new thread by looking up earlier decisions, and quota failover hands the point-person baton to a backup lead when a vendor throttles.

> *In `hq2` assistant:* *"Create a standing `product-eng` jam team on this repo with Claude, Gemini, and Codex so they can debate designs together, delegate builds to isolated worktree helpers, and adversarially review each other's commits. Link it to our Slack channel too."*  
> *Then in `#product-eng`:* *"Pull this week's open Linear bugs and GitHub PRs on billing sync. Our retry path feels fragile—debate the cleanest design together before anyone edits code."*  
> *(Later in the same thread:)* *"Good plan. Gemini implement in a worktree; Claude and Codex try to break every commit."*

### 2. The Continuous Reliability & Toolchain Immune Loop
A standing observer watches raw execution traces, Sentry alerts, or staging runs while a domain team keeps working:
- **Trace Observer** catches silent tool/driver breaks or live regressions and files a trace-backed root-cause report straight to the **Engineering team** on the repo.
- **Engineering** reproduces and patches the bug in an isolated worktree.
- **Observer** re-attacks the exact failing trace; a 1-tap approval card reaches your phone or Slack only once the live repro turns green.

> *In `hq2` assistant:* *"Set up a 2-agent `reliability` delivery team on this repo: a trace observer watching Sentry checkout errors and staging logs, paired with a Codex engineer that reproduces and patches confirmed regressions in a worktree and re-runs the failing trace before pinging me."*

### 3. The Continuous Blind-Trial Release Gate
Two firewalled teams enforce strict zero-leakage evaluation whenever your team changes a prompt, rubric, or decision workflow:
- **`#blind-trial` (Model A)** runs the candidate workflow strictly on masked historical inputs it has never seen—with zero access to outcomes.
- **`#answer-key` (Model B)** holds the real historical ground truth and scores the blind outputs, flagging calibration regressions (or clipped judge context) before rollout.

> *In `hq2` assistant:* *"Create two separate spotlight teams—`blind-trial` (Model A) and `answer-key` (Model B)—so `blind-trial` only reads masked packets in Google Drive `eval-holdout/inputs` and posts committed forecasts, while `answer-key` grades every forecast against `eval-holdout/outcomes.csv` and blocks rollout on regressions."*

### 4. The Standing Deal & Bid Diligence Pipeline
Wired to an incoming RFP, contract, or deal data-room inbox:
- **Shortlist Analyst (Model A)** reads each arriving PDF/spreadsheet packet against your Notion playbook and posts a ranked brief with exact page and clause citations.
- **Hostile Disqualifier (Model B, different vendor)** automatically attacks every shortlisted candidate—hunting exclusively for buried exclusion clauses, eligibility gaps, or contradicting numbers (and tracking past kill-reasons across deals) before your team wastes weeks chasing a trap.

> *In `hq2` assistant:* *"Spin up a `diligence` red-team with Gemini as shortlist analyst and Claude as hostile disqualifier. Whenever a new procurement packet lands in Google Drive `tenders/incoming`, Gemini writes a cited eligibility brief against our Notion `Bid Playbook` and Claude hunts for any clause that flips the go/no-go call."*

### 5. The Always-On Promise-vs-Reality Reconciliation Loop
Each customer or launch workstream keeps its own persistent specialist thread inside one shared team:
- Specialists continuously watch **Gong call transcripts, Linear tickets, CRM notes, and live feature flags**.
- The moment a ticket closes while a customer's org flag stays off—or an onboarding thread promises an admin workflow on a viewer-only pilot account—the **Lead** fans out a blast-radius check across threads, rules out false alarms, and queues one verified customer update ready for 1-tap send before Friday's call.

> *In `hq2` assistant:* *"Create a 3-agent `customer-ops` jam team that continuously cross-checks Gong pilot calls, Linear rollout tickets, and live org feature flags across per-customer threads. Whenever a closed ticket disagrees with an active account flag or role, rule out false alarms and draft the verified customer update."*

### 6. The Cross-Team Adversarial Bake-Off
For high-stakes build-vs-buy, vendor, or architecture evaluations, describe a custom decision room once—`hq2` assistant inspects who is online or on quota, saves a reusable mixed-model preset (`~/.hq2/presets/`), and wires a live Q&A bridge directly into your standing engineering team:
- **Buyer (Neutral Judge):** Reads primary docs first, cross-examines rival advocates across rounds, requires `[verified]` vs. `[documented]` vs. `unknown` evidence labels, and writes the final decision brief.
- **Rival Advocates + Your Live Engineering Team:** Each candidate option gets a dedicated advocate defending its approach from official docs—while your standing domain team acts as the in-house advocate backed by live repo inspection and test runs.
- **Buyer's Friend (Different Model Family):** An independent skeptical advisor (`friend`) sanity-checks claims, exposes blind spots, and sharpens cross-examination questions before you commit.

> *In `hq2` assistant:* *"Create a comparison team with a neutral `buyer`, one advocate per competing tool on high-reasoning Gemini, a skeptical `friend` on Codex to challenge their claims, and a dedicated Q&A thread into our standing engineering team so `buyer` can interrogate our own codebase directly. Save this as a reusable preset."*

---

## Install

**Prerequisites:** macOS, Linux, or Windows (WSL2) · `tmux`, `bun >= 1.4.4` · at least one coding CLI (`claude`, `codex`, `agy`, or `grok`).
*(Teams work locally out of the box. To sync threads through a shared Vercel Board, run `vercel login`, then connect a board in Settings (`S`) or type `/board`.)*

**macOS, Linux, or WSL2:**

```bash
curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash
```

**Windows (PowerShell — installs into your default WSL2 distro):**

```powershell
irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex
```

**Download from GitHub without Git.** Choose **Code → Download ZIP**, extract the ZIP, and run `bash install.sh` in the extracted folder (on Windows, run `.\install.ps1` there using PowerShell and WSL2). The installer builds a managed copy under `~/.hq2/archive`. You can remove the download after installation. The one-line installer above also uses an archive when Git is unavailable. Archive downloads use `curl` and `tar`. Git is still needed for Git operations such as creating helper worktrees.

From a Git clone, run `./install.sh` or `.\install.ps1` to use that checkout.

**macOS note:** `hq2d` runs as a per-user LaunchAgent, so on your first GUI login after installing, macOS shows a standard "Background Items Added — hq2" notification; this is expected. (Over SSH before anyone has logged in at the Mac, `hq2d` starts after that first login.)

**Upgrading.** Run `hq2 update` from any directory (inside your WSL2 distro on Windows). For archive installs, it downloads the configured GitHub source (normally `main`), installs locked dependencies, builds a new copy, then switches the launcher to it. It keeps the previous build after a successful switch. If the download or build fails, the working copy stays active. For a ZIP downloaded from a different branch, tag, or commit, set `HQ2_REF` to that ref when running the installer. For Git installs, it fast-forwards the current branch in the checkout your launcher points to and rebuilds with Bun. A branch without an upstream can fast-forward to the default branch on `origin` when it has no commits of its own. A checkout pinned to a tag or commit stays pinned. If the build fails, fix the error and run `hq2 update` again.

To update Claude Code, Codex, Antigravity, and Grok too, run `hq2 update --harnesses` from your terminal. It runs each installed CLI’s own updater, skips CLIs with a working session, a pending question or approval, or an attached terminal on this machine, and reports each result. Package-manager installations can show a vendor-specific upgrade command. Plain `hq2 update` updates hq2 alone.

Sessions keep running during the hq2 update. Once agents are idle, run `hq2 restart` to load the new build, then reopen the TUI. For older installations that do not recognize `hq2 update`, rerun the installer once (for a local clone, update the clone first).

**Uninstall:** Run `hq2 uninstall` to stop `hq2d` and remove the boot service, `~/.local/bin/hq2` symlink, and agent skill links while keeping `~/.hq2` data (add `--purge` to delete `~/.hq2` as well).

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

## Optional: Jev Mention Hints

[Jev](https://typesafe.ai) (`jev-1.14.0`, TypeSafe's System One structured decision model) can optionally recommend who to `@mention` while you compose a message in a team channel or team thread.

- **What you gain:** When your draft is clearly meant for a non-lead teammate or the whole team, the composer header shows a keyboard-only hint (`tab add @<name>` or `tab add @all · <N>`). Press `Tab` to insert it, `Esc` to dismiss it, or `Enter` to send your draft untouched. Future optional Jev features share the same key gate (`jevAvailable()`).
- **Nothing runs without a key:** Without a Jev API key, `hq2` makes zero Jev API calls, shows zero hints, and emits zero hint telemetry.

**Enable:**

Export `TYPESAFE_API_KEY` (or `JEV_API_KEY`) in your shell profile (`~/.zshrc` or `~/.bashrc`), then run `hq2 restart` or open `hq2`:

```bash
# Add to ~/.zshrc or ~/.bashrc:
export TYPESAFE_API_KEY="your-key-here"   # or JEV_API_KEY

# Reload your shell, then restart hq2d or open the TUI:
hq2 restart
hq2
```

`hq2 restart`, opening the `hq2` TUI, and other shell-started `hq2` commands hand the key to `hq2d` **in memory only** over the local user-only Unix socket — nothing is written to disk (`config.json`, `state.json`, service files, or logs). After a reboot on managed installs (macOS LaunchAgent / Linux systemd), hints stay off until a shell-started `hq2` command or the TUI connects.

Next, open **Settings (`S`) → Appearance**, verify the **Mention hints** row shows the key as detected (instead of `needs a Jev API key`), turn **Mention hints** on, and pick **Mention scope** (`all & peers` or `@all only`).

**What is sent & how to turn it off:** When enabled with a key, `hq2d` sends a redacted, aliased (`Agent-A..Z`) thread context window and your unsent draft to TypeSafe (`https://api.typesafe.ai/v1/systemone`) — scrubbing team names, agent names/profiles, human handles, paths, emails, IPs, secrets, message IDs, and model names fail-closed before any request leaves your machine. To turn it off, toggle **Mention hints** off in **Settings (`S`) → Appearance**, or unset `TYPESAFE_API_KEY` / `JEV_API_KEY` in your shell and run `hq2 restart`. See [Jev Mention Hints](./docs/jev.md).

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
| [Jev Mention Hints](./docs/jev.md) | Optional keyboard-only `@mention` hints, key setup, redaction & opt-out |
| [hq2 and Orca Bots](./docs/orca-bots.md) | How hq2 compares with Orca's Bots, one bug from intake to review |

---

## Development

```bash
bun install && bun run typecheck && bun run build && bun run test
```

See [`AGENTS.md`](./AGENTS.md) for the repository map, core invariants, and Plugin SDK guide.
