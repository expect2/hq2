# `hq2`

**A terminal-native headquarters for running long-lived coding agents and multi-agent teams across Claude Code, Antigravity, Grok Build, and Codex — locally and over SSH.**

---

## Philosophy

Coding agents belong in the terminal, running their own native CLI harnesses. Each harness — `claude`, `agy`, `grok`, `codex` — evolves fast and ships its own interactive TUI, permission flow, and shortcuts. Wrapping them inside a chat GUI strips away the tools you actually chose them for and locks you into one vendor's interface.

At the same time, running more than a couple of agents by hand breaks down quickly: scattered terminal tabs, forgotten SSH sessions, sessions that die on laptop sleep or reboot, and teams with no structured way to coordinate.

`hq2` is built as the calm plumbing in between:

- **Use the harnesses, never replace them.** Every agent runs its genuine interactive CLI TUI inside an isolated PTY managed by `hq2d` and a private `tmux -L hq2` server. Press `Enter` to step straight into the native harness; press `Ctrl+\` to step back out.
- **Program the plumbing, not the decisions.** `hq2` handles PTYs, lifecycle hooks, SSH tunnels, reboot persistence, and Board wakeups. *How* a team collaborates — including whether agents create Git branches or worktrees — lives in editable Markdown **Templates** or board instructions, with no hardcoded workflow engine or vendor lock-in.
- **Daemon-backed permanence.** Closing `hq2` — or opening five `hq2` windows at once — never stops or duplicates work. Agents survive terminal closes, crashes, and OS reboots, resuming deterministically via native `--resume`.
- **Minimal & malleable.** A pitch-black (`#0a0a0c`) 2-pane TUI at the core, paired with [`ide2`](https://github.com/expect2/ide2) (`i`) when you want to read diffs and specs, and extensible through pinned GitHub plugins.

---

## Highlights

- **Multi-instance & persistent:** Multiple `hq2` windows connect live to one `hq2d` daemon over `~/.hq2/hq2d.sock`. Stepping into the exact same agent from another terminal hands over cleanly via `tmux attach -d`.
- **Crash & reboot survival:** `hq2d` registers user-space boot persistence (`LaunchAgent` on macOS, `systemd --user` on Linux) and restores `desiredState: "running"` sessions via native `--resume`, guarded by a 4-crash-in-120s circuit breaker.
- **Prompt-driven Teams & Vercel Board:** Define teams with Markdown templates (`feature`, `red-team`, `peers`, `investigate`, plus repo/user/plugin templates) and coordinate over Vercel Board with zero hardcoded scopes or board names. Idle agents wake automatically on `@mentions` and human replies — and wakeups are held safely while an agent is blocked on a permission prompt or attached.
- **Import existing sessions (`hq2 import` / `m`):** Bring unmanaged `claude`, `agy`, `grok`, or `codex` conversations into `hq2` standalone or straight into a Team role, with live-PID `--fork-session` protection.
- **Remote SSH hosts (`hq2 host`):** Zero open ports — multiplexed framing-safe NDJSON RPC over `ssh <host> hq2 daemon --stdio` with autonomous remote Board polling even when your laptop lid is closed.

---

## Plugins

`hq2` stays minimal at its core by design — and lets you add new **harnesses**, **24/7 daemon automations**, **team templates**, **agent CLI commands (`hq2 x`)**, and **OpenTUI views** through lightweight plugins installed directly from GitHub repositories.

### Installing Plugins from GitHub

Install any plugin via the CLI or the in-app **Plugins** modal (`P`):

```bash
hq2 plugin install owner/repo                          # Install from GitHub (default branch)
hq2 plugin install owner/repo#v0.2.0                   # Pin a tag, branch, or commit SHA
hq2 plugin install owner/repo/packages/my-plugin#main  # Install from a monorepo subdirectory
hq2 plugin install ./my-plugin --link                  # Symlink local plugin with live hot-reload
hq2 plugin init ./my-plugin --id my-plugin             # Scaffold a starter TypeScript/TSX plugin
hq2 plugin list                                        # Show installed plugins, SHAs & permissions
hq2 plugin update [plugin-id]                          # Update to latest upstream commit
hq2 plugin disable <plugin-id>                         # Disable without removing
hq2 plugin remove <plugin-id>                          # Uninstall cleanly
```

- **Pinned & permission-gated:** Every GitHub install pins the exact **40-character commit SHA** in `~/.hq2/plugins/lock.json`. Plugins are read-only observers by default and require explicit approval (`--yes`) for elevated capabilities (`exec`, `network`, `session-control`, `board`).
- **Zero publisher build step:** Plugin repos ship plain TypeScript/TSX (`src/server.ts`, `src/client.tsx`) with zero `node_modules` — `hq2` compiles them on install via `esbuild` against shared runtime shims.
- **Daemon & Client execution:** `"host": "daemon"` plugins *(default)* run inside `hq2d` (`worker_threads`) and stay active 24/7 even when all `hq2` windows are closed (ideal for custom harness adapters like `pi`/`opencode`/`aider`, Telegram/Slack permission bridges, or CI gates). `"host": "client"` plugins contribute OpenTUI tabs rendered inside `<PluginFaultBoundary>`.
- **Built-in reference plugin — Desktop Attention Alerts ([`plugins/desktop-notify`](./plugins/desktop-notify)):** Sends native macOS/Linux desktop notifications whenever an agent hits `needs_permission` or trips the crash circuit breaker, and exposes `hq2 x notify <message>` for agents to ping you directly.

### Create a Plugin with Your Coding Agent

You don't have to write plugins by hand — just describe what you want to **Claude Code**, **Antigravity**, **Grok Build**, or **Codex**:

> ```text
> Build an hq2 plugin that sends a Slack webhook whenever any agent enters needs_permission
> or crashes, and adds an `hq2 x ping` command agents can call when a PR is ready for review.
> Link it locally with `hq2 plugin install ./my-plugin --link` so I can test it right away.
> ```

Edits hot-reload automatically inside `hq2d`. Full plugin SDK and manifest details live in [`AGENTS.md`](./AGENTS.md#authoring-hq2-plugins).

---

## Installation

`hq2` runs natively on **macOS** and **Linux**, and on **Windows via WSL2** (since `hq2` hosts native harness PTYs inside `tmux -L hq2` and communicates over POSIX Unix sockets).

### macOS & Linux (and WSL2)

```bash
# From a local checkout
./install.sh

# Or via curl
curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash
```

Prerequisites: `git`, `tmux` (`brew install tmux` / `sudo apt install tmux`), and `bun >= 1.4.4`.

### Windows (via WSL2)

```powershell
# From PowerShell (delegates installation into your default WSL2 distro)
.\install.ps1

# Or directly from GitHub
irm https://raw.githubusercontent.com/expect2/hq2/main/install.ps1 | iex
```

---

## Quickstart

```bash
# Open the pure-black 2-pane TUI cockpit
hq2

# Launch a standalone session
hq2 new "Investigate flaky auth refresh test" --harness claude --model opus

# Start a multi-agent team from a Markdown template
hq2 team start billing-v2 --template feature "Add metered Stripe billing"

# Start a static template (no task required)
hq2 team start sec-audit --template red-team

# Discover & import an existing session
hq2 import
hq2 import <session-id> --harness claude --into-team billing-v2 --role lead

# Manage remote SSH hosts (zero open ports, stdio NDJSON RPC)
hq2 host add mini user@mini.tailnet
hq2 host doctor mini

# Invoke a plugin-contributed CLI command
hq2 x notify "PR #42 ready for review"
```

---

## Keybindings (TUI)

| Key | Action |
| --- | --- |
| `↑` / `↓` (`j` / `k`) | Navigate teams, agents, or board threads |
| `Enter` | Step into agent PTY (`tmux attach -d` / `ssh -t`), or open Board from a Team row |
| `Ctrl+\` | Detach from attached PTY back to `hq2` |
| `Ctrl+]` | Jump straight to the next agent in `⚠ NEEDS PERMISSION` |
| `1` / `y` / `a` / `n` / `Esc` | Direct key passthrough when selected agent is `needs_permission` |
| `Space` | Quick inline message to selected agent |
| `n` / `m` / `+` | New Team/Session (`n`), Import Existing Session (`m`), Add Teammate (`+`) |
| `x` / `r` | Stop (`x`) / Resume (`r`) |
| `i` | Open agent workspace in `ide2` (`ide2 <cwd>` or `ide2 ssh <host>:<cwd>`) |
| `a` / `b` | Switch between Agents and Board views |
| `/` | Filter agents and teams |
| `H` / `P` | Open SSH Hosts (`H`) or Plugins (`P`) modal |
| `q` | Close TUI window (`hq2d` & all agents keep running) |

---

## Development

```bash
bun install
bun run typecheck
bun run build
bun run test
```
