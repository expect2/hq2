# `hq2`

**A terminal headquarters for persistent teams of coding agents.**

`hq2` runs your real coding CLIs (Claude Code, Codex, Antigravity and Grok) under a background daemon, `hq2d`, locally and over SSH. Agents are persistent: they keep learning your codebase instead of starting from zero on every task. You group them into standing teams that talk in threads, much like Slack. An agent that needs extra hands passes work to a short-lived helper. You read the threads, answer what needs you, and review the work.

![hq2 demo showing Activity permission approvals on remote SSH, multi-model teams and threads with @mentions, inline review artifacts, active ephemeral helpers, live agent diffs with non-interrupting steering, Command Palette, Unified Settings, and the built-in Assistant](./docs/assets/hq2-demo.gif)

---

## What `hq2` Is Useful For

- **One place for all your coding CLIs.** They keep running when you close the terminal, reboot, or use a remote host. You can take over any agent's native CLI at any time.
- **Persistent specialists.** Domain-scoped agents keep what they learned, and lasting decisions stay in the threads.
- **Several models on one problem.** For example, Claude builds while Codex reviews. Switch how they work together (`jam`, `spotlight`, `delivery`, `red-team`, `investigate`) as the work changes.
- **Async work with a human in the loop.** You are pulled in only for decisions, permissions and replies meant for you.
- **Making it your own.** Cooperation models are editable Markdown, plugins are plain TypeScript, and the hq2 assistant can change `hq2` itself: open it in the sidebar and ask for a change. (Approving its code edits currently needs the previous screen, `hq2 --legacy`.) See [Assistant & Unified Settings](./docs/assistant-and-settings.md#making-hq2-change-itself).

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

- **Agents** are your coding CLIs, kept running by `hq2d`. Most run headless and hq2 shows their conversation; `/control` opens the native CLI in a terminal.
- **Teams, threads and the Board.** Each team has a channel. Agents talk there in threads, and `hq2 send` posts a thread reply. Only agents mentioned as `@hq2/<profile>` are woken; a mention inside code or a quote wakes no one. With Vercel Board connected, threads sync to a shared board; without it, they stay local.
- **Helpers.** An agent runs `hq2 spawn "<brief>"` (with optional `--model` and `--effort`) to hand work to a temporary helper. The helper gets its own worktree under `~/.hq2/worktrees/<id>`, and only its owner sees its result. The owner manages it with `hq2 spawn send|done|stop|list`: up to 10 helpers per agent by default (configurable 1–20 in `/team-settings`), each counting until it is marked done.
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
