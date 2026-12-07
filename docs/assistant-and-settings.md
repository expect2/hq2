# `hq2` Assistant & Unified Settings

`hq2` ships with an isolated, built-in **Assistant (`s`)** and a single **Settings modal (`S`)** so you can inspect logs, tune configuration, file bug reports, or modify `hq2` itself without leaving the cockpit.

![hq2 Assistant diagnosing daemon logs and presenting a redacted GitHub bug report for human review](./assets/screenshot-assistant.png)

*Note: this screenshot predates the current interface; the text below describes current behaviour.*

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
- **Guarded self-edits:** The Assistant can read `hq2`'s source freely, and asks for explicit interactive approval (**`y`** once · **`a`** for session · **`n`** deny) before modifying `hq2` source files or reloading `hq2d`. Revoke session authorization anytime with **`g`**.
- **Redacted GitHub bug reports (`hq2 bug-report`):** Drafts structured reports with environment details and log excerpts, automatically redacts secrets, API keys, home paths, emails, SSH targets, and private Board/repo identifiers, saves a local draft in `~/.hq2/bug-reports/`, and prompts for your review (**`y`** Submit · **`e`** Edit · **`n`** Cancel) before creating an issue on [`expect2/hq2`](https://github.com/expect2/hq2/issues) via `gh` (with browser fallback).

---

## Making `hq2` Change Itself

Inspired by DHH's [Omarchy](https://omarchy.org), `hq2` is designed to stay open and malleable—not just via Markdown templates (`T`) and GitHub plugins (`P`), but by letting you reshape `hq2` directly from inside the app:

1. Press **`s`** to open the **hq2 Assistant** (or configure your local checkout path under **`S` Settings → Assistant → hq2 Source Repo** if not auto-detected).
2. Describe the tweak you want (a new shortcut, different sidebar sorting, custom TUI layout, or daemon behavior).
3. The Assistant explores the repo in read-only mode, proposes its plan, and raises an inline **Code Edit Authorization** banner before touching any file:
   - **`y`** — approve once (auto-relocks when the task finishes)
   - **`a`** — approve for the current session (press **`g`** anytime to revoke)
   - **`n`** — deny (or switch `hq2 Code Edits` to `read-only` in `S → Assistant` to lock edits permanently)
4. Once approved, it edits the TypeScript/TSX source, runs typecheck/tests/build (`dist/cli.mjs` updates immediately for new TUI windows), and reloads `hq2d` only if daemon code changed.

---

## Unified Settings (`S`)

Press **`S`** (or jump directly with a shortcut) to manage everything from one 2-pane Settings modal:

| Section | Direct Key | Manages |
| --- | --- | --- |
| **Assistant** | `S` | Assistant harness, model, effort, `hq2` code-edit policy, source repo path, bug-report repo, default harness |
| **Appearance** | — | Theme (`obsidian` · `high-contrast` · `soft`) with a live preview, mouse support (on by default), reduced motion |
| **Board** | `B` | Vercel CLI auth (`L` to login), team `--scope`, board name/URL, auto-create (`Ctrl+N`), global vs. repo config |
| **Templates** | `T` | Preview, edit (`e` user / `E` repo), create (`n`), or reset (`r`) cooperation models and system prompts |
| **Plugins** | `P` | Install (`i`), enable/disable (`Space`), and remove (`x`) GitHub or local plugins |
| **Hosts** | `H` | Add (`a`), inspect RTT/available harnesses, and remove (`x`) remote SSH hosts |

In the section list use `↑`/`↓` and `Enter` (or `→`) to open a section; `Esc` goes back to the list, and `Esc` again closes Settings. Form fields show a focus rail (`▎`) on the active row; cyclers read `‹ value ›` and change with `←`/`→` (or `Space`).

### Appearance

Appearance preferences are client-local: they are saved to `~/.hq2/tui.json` (under `HQ2_HOME` if set) and never sent to `hq2d`. Changes apply immediately — no save step.

- **Theme** — `obsidian` (default), `high-contrast` (brighter text and rules) or `soft` (gentler ink, slightly lifted panels). Every theme keeps the same pure-black `#0a0a0c` ground and the brand accents; only the neutral surfaces and text greys change. A preview row shows the theme's surfaces and accents.
- **Mouse support** — off by default. When on, the terminal stops doing plain drag-to-select inside `hq2`: hold `Shift` (or `Option`, depending on your terminal) while dragging to select text. Takes effect the next time you launch `hq2`.
- **Reduced motion** — freezes spinners, shimmer and pulse bars into static glyphs.

Environment overrides always win over `tui.json`: `HQ2_THEME=<name>`, `HQ2_MOUSE=1|0` and `HQ2_REDUCED_MOTION=1|0`. While one is set, Settings shows the setting as *pinned by* that variable and won't change it.

---

## Persistence & Boot Recovery

- **`hq2d` background daemon:** Closing the TUI (`q`) never stops your agents. You can attach multiple `hq2` windows at once.
- **Reboot persistence:** `hq2` installs a user service (`LaunchAgent` on macOS, `systemd --user` on Linux) so running sessions resume automatically after a reboot, protected by a crash circuit breaker.

---

← [Back to README](../README.md) · Next: [Remote SSH Hosts →](./remote-hosts.md)
