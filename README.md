# `hq2`

**The harness of harnesses—a terminal headquarters for multi-agent teams.**

`hq2` orchestrates your real coding CLIs (Claude Code, Codex, Antigravity, and Grok) in one persistent cockpit across local and SSH machines—so long-lived agents accumulate domain intuition instead of starting from zero on every task. Group different models into standing teams with editable cooperation modes, and give them a shared way to talk: agents message each other directly, post plans and findings in a built-in Slack-like Board, wake teammates with `@mentions`, and pull you in whenever a decision or permission needs a human.

![hq2 demo showing multi-model teams, live conversation diffs, remote SSH permission approvals, Slack-like Board threads with @mentions, and the built-in self-editable Assistant](./docs/assets/hq2-demo.gif)

*Note: this demo recording predates the current interface (slimmer header, single footer hint strip, rounded floating dialogs); the features shown are unchanged.*

---

## What `hq2` Is Useful For

- **Running all your coding CLIs in one persistent place.** Keep `claude`, `codex`, `agy`, and `grok` (or plugin CLIs) running in a background daemon (`hq2d`) across closed terminals, reboots, and remote SSH hosts—with clean readable conversations inside `hq2`, and one key (`t`) to drop into the native CLI anytime.
- **Persistent specialists with living tribal knowledge.** Instead of spinning up amnesiac sessions per ticket—or babysitting external `MEMORY.md` files—keep domain-scoped agents alive over time. Each agent retains codebase intuition via its harness's native auto-compaction, teammates consult each other on demand (`hq2 send`), and lasting decisions stay anchored verbatim on the Board.
- **Putting multiple models on the same problem.** Combine models with different strengths inside a standing team (e.g. Claude driving implementation while Codex breaks or reviews it), and switch how they collaborate live (`jam`, `spotlight`, `delivery`, `red-team`, `investigate`) as the work evolves.
- **Async agent-to-agent & human-in-the-loop workflows.** Let teammates talk directly via `hq2 send` / `hq2 peers` and coordinate visibly in a built-in Slack-like Board (via Vercel Board) with `#channels`, threads, `@mention` auto-wakeups, `#decisions`, and queued permission approvals (`Ctrl+]`).
- **Multi-angle debugging & adversarial review.** Spin up parallel `investigate` or `red-team` teams that test competing hypotheses or hunt for edge cases independently before challenging each other's findings.
- **Making the cockpit your own.** Inspired by DHH's [Omarchy](https://omarchy.org), `hq2` is built to be malleable: cooperation models are editable Markdown (`T`), plugins are plain TypeScript (`P`), and the built-in Assistant (`s`) can modify `hq2` itself.

---

## Install

**Prerequisites:** macOS, Linux, or Windows (WSL2) · `git`, `tmux`, `bun >= 1.4.4` · at least one coding CLI (`claude`, `codex`, `agy`, or `grok`).  
*(Solo agents work out of the box; for shared Board channels & `@mention` wakeups, run `vercel login` and connect a board in Settings → Board (`S`, or `B` directly).)*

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
hq2                                                                # Open the interactive TUI cockpit
hq2 new "Investigate flaky auth refresh test" --harness claude     # Start a standalone agent
hq2 team start sync-design --template jam "Design v2 sync"         # Start a multi-model team
hq2 import                                                         # Bring an existing CLI session into hq2
```

Inside `hq2`: use **`↑`/`↓`** to browse the Agent List, **`→`** to focus a conversation (**`Enter`** for full-screen, **`Esc`** for `less` reader, **`t`** for the native CLI), **`n`** to create a team or agent, **`b`** for the Board, **`s`** for Assistant, **`S`** for Settings, and **`?`** for all shortcuts.

### Making `hq2` Change Itself

Like [Omarchy](https://omarchy.org), `hq2` treats its own source as yours to shape. Press **`s`** to open the built-in Assistant and ask for a change—for example:

> *"Add a status filter for waiting agents"* or *"Change how model badges appear in the sidebar."*

The Assistant inspects `hq2`'s codebase, asks for explicit approval (**`y`** once · **`a`** session · **`n`** deny) before editing any file, and rebuilds so your tweak takes effect right away. See [Assistant & Unified Settings](./docs/assistant-and-settings.md#making-hq2-change-itself) for details.

---

## Documentation

| Guide | What's inside |
| --- | --- |
| [Teams & Cooperation Models](./docs/teams-and-cooperation.md) | Standing teams, `jam` / `spotlight` / `delivery` / `red-team` / `investigate`, live mode switching, custom Markdown templates |
| [Board & Agent Communication](./docs/board.md) | Slack-like Vercel Board workspace (`#channels`, threads, `@mentions`, `#decisions`), `hq2 peers` / `hq2 send` agent toolkit |
| [Navigation, Conversations & Shortcuts](./docs/navigation-and-shortcuts.md) | Conversation view vs. raw CLI (`t`), `less` reader, iTerm2/Emacs text editing, permission safety, full keybindings |
| [Assistant & Unified Settings](./docs/assistant-and-settings.md) | Built-in `hq2` Assistant (`s`), Settings (`S`), log diagnostics, guarded self-edits, redacted GitHub bug reports |
| [Remote SSH Hosts](./docs/remote-hosts.md) | Running agents on remote machines over plain SSH with zero open ports and autonomous polling |
| [Plugins](./docs/plugins.md) | Installing, pinning, scaffolding, and authoring TypeScript/TSX GitHub plugins |

---

## Development

```bash
bun install && bun run typecheck && bun run build && bun run test
```

See [`AGENTS.md`](./AGENTS.md) for the repository map, core invariants, and Plugin SDK guide.
