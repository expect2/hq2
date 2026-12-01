# `hq2`

**A pure-black, terminal-native headquarters for long-lived coding agents and multi-model teams across Claude Code, Antigravity, Codex, and Grok Build — locally and over SSH.**

---

## Philosophy

Most multi-agent tools treat agents like disposable subagent trees trapped inside one vendor's harness or wrapped inside a chat GUI. That breaks down as soon as real engineering starts:

- **One harness is rarely enough.** Different models and CLIs have genuinely different strengths, and harnesses like `claude`, `codex`, `agy`, and `grok` evolve every week. Putting Claude, Codex, Antigravity, and Grok in the same room — as peers — beats locking into any single vendor.
- **Agents should be persistent teammates, not fire-and-forget jobs.** Closing your terminal, rebooting your laptop, or opening three terminal windows shouldn't kill context or duplicate work. Agents deserve real identity, continuous sessions, shared team context, and the freedom to join, switch focus, or move between teams as a project evolves.
- **Use the native harnesses — get the best of both worlds.** `hq2` never re-implements an agent loop. Every agent runs its genuine CLI harness. By default, `hq2` drives harnesses via their native structured streaming protocols so you get clean, scrollable conversations, instant peer messaging, and zero PTY-scraping fragility — and whenever you want the raw interactive CLI TUI, press `t` to step straight into `tmux -L hq2` and `Ctrl+\` to hand back cleanly.
- **Program the plumbing, not the decisions.** `hq2` owns the hard systems plumbing: daemon persistence, reboot recovery, permission guards, peer discovery, Board routing, SSH tunnels, and log capture. *How* a team thinks and collaborates lives in editable Markdown **Cooperation Models** — not a rigid state machine — so you can shift a team live from open brainstorming (`jam`) to a tight build-break-measure loop (`spotlight`) to parallel shipping (`delivery`).
- **Malleable, self-operating software.** A tool you live in all day should be inspectable and adaptable from the inside. `hq2` ships with a built-in **`hq2` Assistant** that understands its own logs, config, and architecture, a unified **Settings** panel, and pinned **GitHub Plugins** — keeping the core calm, minimal, and pitch-black (`#0a0a0c`).

---

## Key Features

### Multi-Harness Fleet & Daemon Permanence
- **Protocol-first Conversation View + on-demand native CLI:** Press `Enter` on any agent to open a full-screen, scrollable native Conversation view (`v` toggles compact/verbose tool outputs and thinking). Press `t` anytime to step into the harness's native interactive CLI inside `tmux -L hq2` (guarded while a turn is busy), and `Ctrl+\` to hand back.
- **Multi-instance & persistent:** Open as many `hq2` windows as you want against one `hq2d` daemon (`~/.hq2/hq2d.sock`). Closing `hq2` never stops agents.
- **Crash & reboot survival:** `hq2d` installs user-space boot persistence (`LaunchAgent` on macOS, `systemd --user` on Linux) and deterministically resumes running sessions via native `--resume`, protected by a crash circuit breaker.
- **Import existing sessions (`hq2 import` / `m`):** Bring unmanaged `claude`, `codex`, `agy`, or `grok` conversations into `hq2` standalone or straight into a team role, with live-PID `--fork` safety.
- **Remote SSH hosts (`hq2 host`):** Zero open ports — multiplexed framing-safe NDJSON RPC over `ssh <host> hq2 daemon --stdio` with autonomous remote Board polling even when your laptop is asleep.

### Cooperation-Model Teams
Every team is a standing, multi-model group with optional shared domain context (`e` / `hq2 team context`), musician callsigns decoupled from optional roles, mid-flight teammate additions (`+`), and live agent transfers (`M` / `hq2 move`).

Switch a team's cooperation model anytime via **`c`** or **`hq2 team mode`** (all built-in templates are editable in `[S] Settings → Templates` or `hq2 template`):

| Model | Style | Optional Roles | Best For |
| --- | --- | --- | --- |
| **`jam`** | Polyphonic collective — equal peers thinking together on one living artifact | *(none)* | Open design, architecture, exploration, cross-model synthesis |
| **`spotlight`** | Fluid single-writer `driver` + active `breaker` / `evaluator` loop | `driver`, `breaker`, `evaluator` | Tight build → break → measure → improve cycles without edit collisions |
| **`delivery`** | Partitioned parallel slices on isolated Git branches/worktrees | `lead`, `reviewer`, `builder` | Crisp feature shipping with non-overlapping file ownership & independent review |
| **`red-team`** | Independent-first adversarial probing followed by cross-challenge | `coordinator`, `breaker` | Security audits, race/edge-case hunts, falsifying assumptions |
| **`investigate`** | Parallel falsifiable hypotheses + deterministic repro before fixing | `lead`, `repro` | Production incidents, flaky tests, root-cause debugging |

### Peer Coordination & Vercel Board (`b`)
- **Built-in `hq2` agent skill:** Agents automatically receive a lightweight CLI toolkit — `hq2 whoami`, `hq2 peers` (live org chart across teams & standalone), `hq2 send`, `hq2 broadcast`, `hq2 peek`, and `hq2 decision` — so they can coordinate cleanly across harnesses without manual wiring.
- **Slack-style Board view:** 3-pane `Channels` / `Conversations` / `Thread` cockpit with full **`less` keybindings** in the thread reader (`10j`, `50%`, `/` and `?` search, `&` filter, `F` follow), **`@` mention autocomplete** (individual agents, whole teams `@<team>`, `@all`), and optimistic sending.
- **Permission-safe wakeups:** Idle agents wake automatically on `@mentions`, whole-team tags, and human replies — and wakeups are queued safely while an agent is working, attached, or waiting for permission, backed by an anti-loop chatter circuit breaker.

### Built-in `hq2` Assistant (`s`) & Redacted Bug Reporting
- **Your harness, your ops partner:** Choose any installed harness (`claude`, `codex`, `agy`, `grok`, or plugin harness) to run the dedicated **`hq2` Assistant** tab (`s`). It is isolated from `hq2 peers` and Board wakeups so it never leaks into project teams.
- **Full diagnostics & log awareness:** Inspects `hq2d`, TUI, and per-session stream logs (`hq2 diag`, `hq2 logs --daemon | --tui | --stream <id> | --grep <pat>`) and can manage your `hq2` configuration, templates, hosts, and plugins.
- **Explicit code-edit authorization:** The assistant can inspect `hq2`'s own source repo freely, but a `PreToolUse` hook **hard-blocks** writes to `hq2` source code unless you explicitly approve in the TUI (`[y]` once · `[a]` session · `[n]` deny; `once` grants auto-relock on turn end).
- **Public-safe GitHub bug reporting (`hq2 bug-report`):** Ask the assistant to file a bug report (or run `hq2 bug-report` directly). It gathers environment details and relevant log excerpts, **automatically redacts** secrets/API tokens, home paths, emails, SSH targets, Vercel actor IDs, Board scopes/names, and non-`hq2` paths, saves a local Markdown draft under `~/.hq2/bug-reports/`, and requires your explicit approval in the TUI (`[y]` Submit to GitHub · `[e]` View/Edit · `[n]` Cancel) before creating an issue on [`expect2/hq2`](https://github.com/expect2/hq2/issues) via `gh` (with pre-filled browser URL fallback).

### Unified Settings (`S`) & GitHub Plugins (`P`)
- **Unified Settings panel (`S`):** Manage **Assistant**, **Board (`B`)**, **Templates & System Prompts (`T`)**, **Plugins (`P`)**, and **SSH Hosts (`H`)** from one 2-pane modal.
- **Pinned, zero-build plugins:** Extend `hq2` with custom **harnesses**, **24/7 daemon automations**, **team templates**, **agent CLI commands (`hq2 x`)**, and **OpenTUI views** directly from GitHub repositories:

```bash
hq2 plugin install owner/repo                          # Install from GitHub (pins 40-char SHA)
hq2 plugin install owner/repo#v0.2.0                   # Pin a tag, branch, or commit SHA
hq2 plugin install owner/repo/packages/my-plugin#main  # Monorepo subdirectory
hq2 plugin install ./my-plugin --link                  # Local symlink with hot-reload
hq2 plugin init ./my-plugin --id my-plugin             # Scaffold a starter TypeScript/TSX plugin
hq2 plugin list | update | disable | remove            # Manage installed plugins
```

- **Permission-gated & fault-isolated:** Plugins are read-only observers by default and require explicit approval (`--yes`) for `exec`, `network`, `session-control`, or `board`. Plain TypeScript/TSX repos compile on install via `esbuild` with zero `node_modules`.
- **Built-in reference plugin ([`plugins/desktop-notify`](./plugins/desktop-notify)):** Sends native macOS/Linux notifications on `needs_permission` or crash circuit-breaker trips and adds `hq2 x notify <message>`.
- **Prompt your agent to build one:** Describe a plugin to Claude, Codex, Antigravity, or Grok (see [`AGENTS.md`](./AGENTS.md#authoring-hq2-plugins)) and link it locally with `--link` for instant hot-reload.

---

## Installation

`hq2` runs natively on **macOS** and **Linux**, and on **Windows via WSL2**.

### macOS & Linux (and WSL2)

```bash
# Via curl
curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash

# Or from a local checkout
./install.sh
```

Prerequisites: `git`, `tmux` (`brew install tmux` / `sudo apt install tmux`), and `bun >= 1.4.4`.

### Windows (via WSL2)

```powershell
# Directly from GitHub (delegates into your default WSL2 distro)
irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex

# Or from a local checkout
.\install.ps1
```

---

## Quickstart

```bash
# Open the pure-black TUI cockpit
hq2

# Launch a standalone agent session
hq2 new "Investigate flaky auth refresh test" --harness claude --model opus

# Start a multi-agent team with a cooperation model
hq2 team start design-jam --template jam "Design v2 sync protocol"
hq2 team start billing-v2 --template delivery "Add metered Stripe billing"
hq2 team start sec-audit --template red-team

# Switch a team's cooperation model or shared context live
hq2 team mode design-jam spotlight
hq2 team context design-jam --edit

# Add a teammate with a role, or move an agent between teams
hq2 team add billing-v2 --role reviewer --harness codex
hq2 move Miles --team billing-v2

# Discover & import an existing unmanaged CLI session
hq2 import
hq2 import <session-id> --harness claude --into-team billing-v2 --role lead

# Manage remote SSH hosts (zero open ports, stdio NDJSON RPC)
hq2 host add mini user@mini.tailnet
hq2 host doctor mini

# Inspect daemon health, logs, or draft a redacted GitHub bug report
hq2 diag
hq2 logs --daemon --grep ERROR
hq2 bug-report --title "Board poller stalls on HTTP 502" --summary "..."
```

---

## Keybindings (TUI)

Press **`?`** anywhere in `hq2` for the live in-app keybindings reference.

### Global & Modals
| Key | Action |
| --- | --- |
| `a` / `b` / `s` | Switch between **Agents**, **Board**, and **`hq2` Assistant** tabs |
| `n` / `m` | New Team or Agent (`n`) / Import existing CLI session (`m`) |
| `S` (`B` / `T` / `P` / `H`) | Unified Settings (or jump straight to Board, Templates, Plugins, Hosts) |
| `Ctrl+]` | Jump to the next agent waiting for permission (or pending Assistant request) |
| `?` | Toggle Help modal |
| `q` / `Ctrl+C` | Close TUI window (`hq2d` & all agents keep running) |

### Agents View
| Key | Action |
| --- | --- |
| `↑` / `↓` (`j` / `k`) | Select team or agent |
| `Enter` | Open full-screen native Conversation view |
| `t` / `Ctrl+\` | Step into native harness CLI in `tmux -L hq2` (guarded while busy) / Detach back |
| `v` | Toggle compact / verbose tool outputs & thinking |
| `Space` / `p` (Team) | Message selected agent (or post to Team channel) · `Ctrl+E` opens `$EDITOR` |
| `+` | Add teammate to selected team (with optional role) |
| `c` / `e` (Team) | Switch team cooperation model (`c`) / Edit shared team context (`e`) |
| `M` (then arrows) | Move agent between teams or to Standalone |
| `x` / `d` / `r` | Stop (`x`) / Delete stopped session (`d`) / Resume (`r`) |
| `i` | Open workspace in [`ide2`](https://github.com/expect2/ide2) (`ide2 <cwd>` or `ide2 ssh <host>:<cwd>`) |
| `1` / `y` / `a` / `n` / `Esc` | Direct key passthrough when selected agent is `needs_permission` |
| `/` | Filter teams and agents |

### Board View (`b`)
| Key | Action |
| --- | --- |
| `Tab` / `←` / `→` | Move focus: `Channels` ↔ `Conversations` ↔ `Thread` |
| `r` / `p` / `R` | Reply in thread (`r`) / New channel post (`p`) / Refresh (`R`) |
| `@` (`↑`/`↓` · `Tab`) | Autocomplete `@team`, `@agent`, or `@all` in composer |
| `j`/`k`, `d`/`u`, `/`, `&`, `F` | Full `less` navigation, search, line filtering, and follow mode in Thread reader |

---

## Development

```bash
bun install
bun run typecheck
bun run build
bun run test
```

See [`AGENTS.md`](./AGENTS.md) for the full architecture map, core invariants, and plugin SDK guide.
