# `hq2` Assistant & Unified Settings

`hq2` ships with an isolated, built-in **Assistant (`s`)** and a single **Settings modal (`S`)** so you can inspect logs, tune configuration, file bug reports, or modify `hq2` itself without leaving the cockpit.

![hq2 Assistant diagnosing daemon logs and presenting a redacted GitHub bug report for human review](./assets/screenshot-assistant.png)

---

## Built-in `hq2` Assistant (`s`)

Press **`s`** to open the dedicated Assistant tab.

- **Pick any installed CLI:** Choose `claude`, `codex`, `agy`, or `grok` during first-time setup (or change it anytime in `S → Assistant`). The Assistant is isolated from your project teams and `hq2 peers`.
- **Logs & diagnostics:** Knows `hq2`'s architecture, configuration, and log commands:
  ```bash
  hq2 diag
  hq2 logs --daemon
  hq2 logs --tui
  hq2 logs --stream <session-id>
  hq2 logs --grep <pattern>
  ```
- **Guarded self-edits:** The Assistant can read `hq2`'s source freely, and asks for explicit interactive approval (**`[y]`** once · **`[a]`** for session · **`[n]`** deny) before modifying `hq2` source files or reloading `hq2d`. Revoke session authorization anytime with **`g`**.
- **Redacted GitHub bug reports (`hq2 bug-report`):** Drafts structured reports with environment details and log excerpts, automatically redacts secrets, API keys, home paths, emails, SSH targets, and private Board/repo identifiers, saves a local draft in `~/.hq2/bug-reports/`, and prompts for your review (**`[y]`** Submit · **`[e]`** Edit · **`[n]`** Cancel) before creating an issue on [`expect2/hq2`](https://github.com/expect2/hq2/issues) via `gh` (with browser fallback).

---

## Unified Settings (`S`)

Press **`S`** (or jump directly with a shortcut) to manage everything from one 2-pane Settings modal:

| Section | Direct Key | Manages |
| --- | --- | --- |
| **Assistant** | `S` | Assistant harness, model, effort, `hq2` code-edit policy, source repo path, bug-report repo, default harness |
| **Board** | `B` | Vercel CLI auth (`L` to login), team `--scope`, board name/URL, auto-create (`Ctrl+N`), global vs. repo config |
| **Templates** | `T` | Preview, edit (`e` user / `E` repo), create (`n`), or reset (`r`) cooperation models and system prompts |
| **Plugins** | `P` | Install (`i`), enable/disable (`Space`), and remove (`x`) GitHub or local plugins |
| **Hosts** | `H` | Add (`a`), inspect RTT/available harnesses, and remove (`x`) remote SSH hosts |

---

## Persistence & Boot Recovery

- **`hq2d` background daemon:** Closing the TUI (`q`) never stops your agents. You can attach multiple `hq2` windows at once.
- **Reboot persistence:** `hq2` installs a user service (`LaunchAgent` on macOS, `systemd --user` on Linux) so running sessions resume automatically after a reboot, protected by a crash circuit breaker.

---

← [Back to README](../README.md) · Next: [Remote SSH Hosts →](./remote-hosts.md)
