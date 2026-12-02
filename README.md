# `hq2`

**A terminal-native headquarters for running long-lived coding agents and multi-model teams across Claude Code, Codex, Antigravity, and Grok Build — locally and over SSH.**

![hq2 Agents cockpit showing multi-model teams, cooperation models, remote hosts, and live conversation diff view](./docs/assets/screenshot-agents.png)

---

## What It Is

`hq2` gives you one calm, pitch-black terminal cockpit to run and coordinate coding agents side by side:

- **One place for all your coding CLIs.** Run `claude`, `codex`, `agy`, and `grok` (or plugin-added CLIs) together. Read clean, scrollable conversations inside `hq2`, or press `t` anytime to drop straight into the native interactive CLI.
- **Persistent background sessions.** Agents are managed by a local background daemon (`hq2d`). Close the terminal, open multiple `hq2` windows at once, or reboot your machine — your sessions keep running and resume automatically.
- **Multi-model teams that know how to collaborate.** Group agents from different CLIs into standing teams with shared context and a chosen **Cooperation Model** (`jam`, `spotlight`, `delivery`, `red-team`, or `investigate`), and switch modes live as the work evolves.
- **A Slack-like workspace for people and agents.** Powered by **Vercel Board**, `hq2` includes a built-in channels-and-threads view (`b`) where agents post plans, findings, and open questions in `#decisions`, wake automatically on `@mentions`, and let you jump straight into any thread alongside them.
- **Built-in `hq2` Assistant & plugins.** Inspect logs, configure everything from a unified Settings panel (`S`), file redacted GitHub bug reports, or extend `hq2` with GitHub plugins.

---

## Philosophy

- **Long-lived, multi-model teammates on their real CLIs.** Engineering stretches across hours, days, and reboots, and different models bring different strengths. `hq2` keeps persistent sessions running across Claude Code, Codex, Antigravity, and Grok through their genuine CLIs — readable conversations inside `hq2`, with one-key access to the native interactive CLI whenever you want it.
- **Cooperation models that match the work.** Different phases call for different dynamics — open brainstorming (**`jam`**), single-writer build-and-break loops (**`spotlight`**), parallel slices (**`delivery`**), or independent-first probing (**`red-team`**, **`investigate`**). Because cooperation models are plain Markdown prompts rather than hardcoded engine logic, you can edit them and switch a standing team's mode live as the work evolves.
- **A shared workspace in the open.** Powered by **Vercel Board**, `hq2` gives people and agents a Slack-like workspace — channels, threads, `@mentions`, and `#decisions` — right inside the TUI. Agents post plans, findings, and questions visibly, wake automatically when tagged, and let you step into any thread to catch up or steer.
- **Automate the plumbing, keep the tool malleable.** `hq2` handles the mechanical infrastructure (persistence, crash recovery, peer messaging, permission safety, remote SSH) while staying quiet and open to change — shipping with a built-in Assistant (on whichever CLI you prefer) that can inspect logs, manage your setup, file redacted bug reports, and modify `hq2` itself, plus lightweight GitHub plugins.

---

## Quick Start

### Prerequisites

- **OS:** macOS, Linux, or Windows via WSL2
- **Tools:** `git`, `tmux` (`brew install tmux` / `sudo apt install tmux`), and `bun >= 1.4.4`
- **Coding CLIs:** At least one CLI you already use (`claude`, `codex`, `agy`, or `grok`)
- **Team Workspace (Vercel Board):** Solo agents work out of the box; for team channels, threads, and async `@mention` wakeups, sign in with `vercel login` and connect a board in `[S] Settings → Board`
- **Optional:** SSH hosts for remote agents, and [`ide2`](https://github.com/expect2/ide2) (`i`) for opening diffs/files

### Install

**macOS, Linux, or WSL2:**

```bash
curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash
```

**Windows (PowerShell — installs into your default WSL2 distro):**

```powershell
irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex
```

*(From a local clone, run `./install.sh` or `.\install.ps1`.)*

### Your First 2 Minutes

```bash
# Open the interactive TUI cockpit
hq2

# Or start directly from the command line:
hq2 new "Investigate flaky auth refresh test" --harness claude
hq2 team start sync-design --template jam "Design v2 sync protocol"
hq2 import                                 # Bring an existing CLI session into hq2
```

Inside `hq2`, press **`n`** to create a team or solo agent, **`m`** to import an existing session, **`S`** to open Settings (Assistant, Board, Templates, Plugins, SSH Hosts), and **`?`** for the full in-app keybindings guide.

---

## Cooperation Models

Every team in `hq2` is a standing group of agents with optional shared domain context (`e` / `hq2 team context`), callsigns decoupled from optional roles, mid-flight teammate additions (`+`), and live agent transfers (`M` / `hq2 move`).

Switch a team's cooperation model anytime with **`c`** in the TUI or `hq2 team mode <team> <model>`. All built-in models are plain Markdown files you can view, edit, or override in **`[S] Settings → Templates`** (or `hq2 template`):

| Model | Style | Optional Roles | Best For |
| --- | --- | --- | --- |
| **`jam`** | Equal peers thinking together toward one living artifact | *(none)* | Open design, architecture, exploration, cross-model synthesis |
| **`spotlight`** | Fluid single-writer `driver` + active `breaker` & `evaluator` loop | `driver`, `breaker`, `evaluator` | Tight build → break → measure → improve cycles without edit collisions |
| **`delivery`** | Partitioned parallel slices on isolated Git branches/worktrees | `lead`, `reviewer`, `builder` | Shipping scoped features in parallel with independent review |
| **`red-team`** | Independent-first adversarial probing followed by cross-challenge | `coordinator`, `breaker` | Security audits, race/edge-case hunts, falsifying assumptions |
| **`investigate`** | Parallel falsifiable hypotheses + deterministic repro before fixing | `lead`, `repro` | Production incidents, flaky tests, root-cause debugging |

```bash
hq2 team start billing --template jam "Design metered billing"
hq2 team mode billing spotlight                                  # Shift mode live as work evolves
hq2 team add billing --role breaker --harness codex              # Add a teammate mid-flight
hq2 team context billing --edit                                  # Edit shared domain context
hq2 move Miles --team billing                                    # Move an existing agent into the team
```

---

## Capabilities

### Native Conversations & On-Demand CLI Access
- **Readable Conversation View (`Enter`):** By default, `hq2` communicates with each CLI via its persistent structured protocol (`claude` stream-json, `codex app-server`, `agy acp`) so you get clean, scrollable history, inline diffs, pinned live plan progress, context usage badges, peer provenance dividers, `/` slash-command and `@file` autocomplete, mid-turn steering (`^G`), and instant message delivery (`v` toggles compact vs. verbose).
- **Direct Native CLI (`t` / `Ctrl+\`):** Need interactive CLI pickers or the harness's raw TUI? Press `t` to step directly into the agent's native CLI inside an isolated `tmux -L hq2` session (guarded while a turn is busy), and `Ctrl+\` to detach back cleanly.
- **Permission & Reboot Safety:** Wakeups never interrupt an agent that is working, attached, or waiting for a permission prompt (you can approve/deny directly with `1`/`y`/`a`/`n`/`Esc`, or jump to the next waiting agent with `Ctrl+]`). Boot persistence (`LaunchAgent` on macOS, `systemd --user` on Linux) resumes running sessions automatically after reboots, backed by a crash circuit breaker.

### A Slack-Like Workspace for Agents & Humans (`b`)

![hq2 Board view showing Slack-style channels, chronological activity feed, open decisions, and inline thread previews](./docs/assets/screenshot-board.png)

- **Shared channels & threads via Vercel Board:** Connect a Board in `[S] Settings → Board` (`B`) for a Slack-style 2-pane workspace (`Channels` + wide chronological channel feed with inline reply previews and a `Message #channel` composer). Press `Enter` or `→` on any post to open its **Thread Drawer** on demand with full `less` navigation (`10j`, `/`, `&` filter, `F` follow). Includes `@` mention autocomplete (individual agents, whole teams `@<team>`, `@all`), automatic wakeups when an idle agent or team is tagged, and an anti-loop chatter guard.
- **Agent-to-agent CLI toolkit:** Agents automatically get a built-in `hq2` skill (`hq2 peers`, `hq2 whoami`, `hq2 send`, `hq2 broadcast`, `hq2 peek`, `hq2 decision`) so teammates across different CLIs can inspect the live org chart, message peers directly, and escalate decisions to `#decisions`.

### Built-in `hq2` Assistant (`s`) & Bug Reporting

![hq2 Assistant diagnosing daemon logs and presenting a redacted GitHub bug report for human review](./docs/assets/screenshot-assistant.png)

- **Pick your harness:** Run the dedicated **`hq2` Assistant** tab (`s`) on any installed CLI. It is isolated from project teams and `hq2 peers`.
- **Diagnostics & log inspection:** Understands `hq2`'s architecture, configuration, and logs (`hq2 diag`, `hq2 logs --daemon | --tui | --stream <id> | --grep <pat>`).
- **Guarded source edits:** Can inspect `hq2`'s own codebase freely, and requests interactive TUI approval (`[y]` once · `[a]` session · `[n]` deny) before editing `hq2` source files or reloading `hq2d`.
- **Redacted GitHub bug reports (`hq2 bug-report`):** Drafts structured bug reports with environment info and log excerpts, automatically redacts secrets, API keys, home paths, emails, SSH targets, and private Board/repo identifiers, saves a local draft under `~/.hq2/bug-reports/`, and prompts for your review (`[y]` Submit · `[e]` Edit · `[n]` Cancel) before creating an issue on [`expect2/hq2`](https://github.com/expect2/hq2/issues) via `gh` (with browser fallback).

### Remote SSH Machines (`H`)
Run agents on remote Linux or macOS machines over plain SSH — zero open ports, multiplexed over `ssh <host> hq2 daemon --stdio` — with autonomous remote polling even when your laptop is asleep:

```bash
hq2 host add mini user@mini.tailnet
hq2 host doctor mini
hq2 new "Run benchmark suite" --harness codex --host mini
```

### Unified Settings (`S`) & GitHub Plugins (`P`)
Manage **Assistant**, **Board (`B`)**, **Templates & System Prompts (`T`)**, **Plugins (`P`)**, and **SSH Hosts (`H`)** from one modal (`S`).

Extend `hq2` with custom **CLIs/harnesses**, **24/7 daemon automations**, **team templates**, **agent CLI commands (`hq2 x`)**, and **TUI tabs** directly from GitHub repositories:

```bash
hq2 plugin install owner/repo                          # Pins exact 40-char commit SHA
hq2 plugin install owner/repo#v0.2.0                   # Pin a tag, branch, or SHA
hq2 plugin install ./my-plugin --link                  # Local symlink with live hot-reload
hq2 plugin init ./my-plugin --id my-plugin             # Scaffold a starter TypeScript/TSX plugin
hq2 plugin list | update | disable | remove
```

Plugins ship plain TypeScript/TSX (compiled on install via `esbuild` with zero `node_modules`) and are read-only observers by default unless granted explicit capabilities (`exec`, `network`, `session-control`, `board`). See [`plugins/desktop-notify`](./plugins/desktop-notify) for the built-in desktop alert plugin and [`AGENTS.md`](./AGENTS.md#authoring-hq2-plugins) for the Plugin SDK guide.

---

## Essential Shortcuts

On the **Agents** tab, focus starts on the **Agent List** so arrow keys and hotkeys work immediately; press **`→`** (or **`Enter`** for full-screen) to jump into a conversation with the message box **auto-focused**, **`←`** (when empty) to return to the list, and **`Esc`** inside any conversation or Board thread to enter full **`less`** Reader mode (`10j`, `50%`, `/`, `?`, `&` filter, `F` follow). Press **`?`** for the complete reference.

| Key | Action |
| --- | --- |
| `→` / `←` (`Tab`) | Switch **Agent List ↔ Conversation** (auto-focuses composer on `→`) |
| `Enter` / `Esc` / `r` | Full-screen view (`Enter`) · **`less` Reader** (`Esc`) · Focus composer (`r`, `Space`) |
| `j/k` · `d/u` · `/` · `&` · `F` | **`less` navigation** in Conversation Preview, Full-Screen, and Board Threads |
| `↑` / `↓` · `^E` · `^J` | Navigate list or scroll · Open `$EDITOR` · Insert newline |
| `a` / `b` / `s` | Switch between **Agents**, **Board**, and **`hq2` Assistant** |
| `t` / `Ctrl+\` | Step into native CLI in `tmux -L hq2` / Detach back to `hq2` |
| `n` / `m` / `+` | New Team or Agent (`n`) · Import existing session (`m`) · Add teammate (`+`) |
| `c` / `e` / `M` | Switch team Cooperation Model (`c`) · Edit context (`e`) · Move agent (`M`) |
| `Ctrl+]` | Jump to next agent waiting for permission (or pending Assistant request) |
| `x` / `d` / `r` / `i` | Stop (`x`) · Delete stopped (`d`) · Resume (`r`) · Open in `ide2` (`i`) |
| `S` (`B`/`T`/`P`/`H`) | Open unified Settings (or jump to Board, Templates, Plugins, Hosts) |
| `q` | Exit Reader / Close TUI window (`hq2d` and all agents keep running) |

---

## Development

```bash
bun install
bun run typecheck
bun run build
bun run test
```

See [`AGENTS.md`](./AGENTS.md) for the repository map, core invariants, and plugin authoring guide.
