# hq2 Assistant & Settings

hq2 has a built-in **assistant** for questions about hq2 itself, and one **Settings** dialog for configuration. This page also covers appearance preferences, quota handling and push notifications.

---

## The hq2 assistant

![hq2 built-in Assistant view showing daemon diagnostics and code-edit planning](./assets/screenshot-assistant.png)

Select **hq2** in the sidebar (just under Activity), or pick `hq2 (assistant)` in the Ctrl+K palette. Type in the message box and press `↵ send`.

- Your message shows at once. The reply appears in the chat as it arrives; you don't need to leave and come back.
- While the assistant works, `hq2 is typing…` shows above the message box, and the sidebar row says `typing…`.
- If it's busy, a note says what happens to your message: `hq2 assistant is busy · reads this after this step`, or `… reads this when done`.
- The assistant runs your choice of `claude`, `codex`, `agy` or `grok` (Settings → Assistant).

It knows hq2's commands, config and logs:

```bash
hq2 diag                     # daemon, harness, Board and log health
hq2 logs                     # daemon log (--tui, --stream <session-id>, --grep <pattern>, -n N)
hq2 assistant status         # also: set-harness <h> | send | reset
```

### Making hq2 change itself

The assistant can read hq2's source at any time. Before it edits hq2's files it asks first, and the request shows in **Activity → NEEDS YOU** as `Code edit request`. To lock edits for good, set **hq2 Code Edits** to `read-only` in Settings → Assistant.

### Bug reports

```bash
hq2 bug-report --title "..." [--summary "..."]
```

The assistant drafts a report with environment details and log excerpts. It removes secrets, API keys, home paths, emails, SSH targets and private Board or repo names, and saves the draft in `~/.hq2/bug-reports/`. Nothing is filed until you approve it.

Open **Activity → NEEDS YOU** and select the assistant’s request. For code edits, press `y` to allow once, `a` to allow for the session, or `n` to deny. For bug reports, inspect the repository and draft, then press `e` to edit, `y` to submit, or `n` to cancel.

---

## Settings

Press `S` in the sidebar, pick **Settings** at the bottom of the sidebar, or type `/settings`. Settings opens on Appearance.

| Section | What it holds |
| --- | --- |
| **Assistant** | Assistant harness, model and effort; hq2 Code Edits; hq2 Source Repo; Bug Report Repo; Default Harness for new agents |
| **Agent prompt** | Inspect any agent's full rendered system prompt, edit user/repo `agent-system-prompt.md` overrides, reset to default, or restart running agents to apply |
| **Appearance** | Theme, mouse support, reduced motion |
| **Board** | Vercel login, team scope, board name or URL, global or repo config |
| **Teams** | Every team with its helper settings; `↵` opens that team's [Team settings](#team-settings) |
| **Templates** | Cooperation templates (added into system prompt) and system templates grouped by Agent System Prompt, Messages Sent to Agents, and Board Notices |
| **Plugins** | Installed plugins |
| **Hosts** | Remote SSH hosts ([Remote SSH Hosts](./remote-hosts.md)) |

Use `↑↓` and `↵` to open a section, `esc` to go back to the list, and `esc` again to close. Values that cycle change with `←→` (or `space` for on/off).

### Agent prompt

Every persistent agent's system prompt is rendered from one editable template: `templates/system/agent-system-prompt.md` (override per-user at `~/.hq2/templates/system/agent-system-prompt.md` or per-repo at `<repo>/.hq2/templates/system/agent-system-prompt.md`).

Open **Settings → Agent prompt** (or `Ctrl+K` → `Settings: Agent prompt`) to:

- Cycle through any real persistent agent (`←→`) and scroll (`j/k`, `PgUp`/`PgDn`) through its exact rendered system prompt, with each composed section labelled (`IDENTITY & RULES`, `SHARED TEAM CONTEXT`, `TEAM COOPERATION & ROLE`, `STANDALONE BOARD RULES`, `HARNESS EXTRAS`).
- Edit the user (`e`) or repo (`E`) override in `$EDITOR`, reset an override back to default (`x`), or restart running persistent agents (`R`) to apply immediately.
- Edits take effect at each agent's next launch. If an override removes critical Board routing rules (`@hq2/<profile>`, `{{agent.profile}}`, or preview-mode CLI binding), hq2 warns after editing and automatically appends a mandatory `hq2 Routing (required)` safeguard at runtime so routing never breaks.

From the command line:

```bash
hq2 prompt show <agent>              # labelled sections of the agent's rendered system prompt
hq2 prompt show <agent> --raw        # exact raw prompt text sent to the harness
hq2 prompt show <agent> --json       # structured JSON preview
hq2 prompt edit [--user | --repo]    # edit agent-system-prompt.md in $EDITOR (operator only)
hq2 prompt reset [--user | --repo]   # remove override and restore default (operator only)
```

### Team settings

Open Settings → Teams, pick the team and press `↵`. Or type `/team-settings` in a team, or pick `Team settings: #my-team` in the Ctrl+K palette.

Each row in Settings → Teams shows the team's helpers per agent, helper effort and whether helpers may use subagents. With no teams it says `No teams yet. Create one with /team.`

- **Subagents** — whether the team's agents may use their harness's own subagents. `default (on)`, `on` or `off`. Idle agents pick it up right away; busy ones the next time they start.
- **Helpers may use subagents** — the same switch for helpers the team's agents start with `hq2 spawn`. The default follows the team's Subagents value.
- **Helpers per agent** — how many open helpers each agent in the team may keep at once (`default (10)`, configurable from `1` to `20`).
- **Helper default effort** — default reasoning effort for new helpers (`inherit (owner)` or `low` / `medium` / `high` / `xhigh` / `max`).
- **Helper model (`<harness>`)** — optional per-harness default model for new helpers (one row per harness in the team; leave empty to inherit the owner's model).

Helpers can never run `hq2 spawn` themselves. Keys: `↑↓ move  ←→ toggle  ↵ save  esc cancel`.

From the command line:

```bash
hq2 team settings my-team                                   # show
hq2 team settings my-team --subagents off
hq2 team settings my-team --ephemeral-subagents on          # on | off | inherit
hq2 team settings my-team --max-helpers 10                  # 1–20 | inherit
hq2 team settings my-team --ephemeral-effort medium         # low | medium | high | xhigh | max | inherit
hq2 team settings my-team --ephemeral-model claude=sonnet   # <harness>=<model|inherit>
```

---

## Appearance and `tui.json`

Appearance changes apply at once. They are saved in `~/.hq2/tui.json` (under `HQ2_HOME` if set), stay on this machine, and are never sent to hq2d.

- **Theme** — `obsidian` (default), `high-contrast` or `soft`. Every theme keeps the pure-black ground and the brand colours; only the grey surfaces and text change.
- **Mouse support** — on by default: wheel scrolling, clicking and copying. Drag across text and release to copy it to your clipboard. Applies on the next launch.
- **Reduced motion** — stops spinners and animated bars.

Environment variables always win over `tui.json`:

```bash
HQ2_THEME=high-contrast hq2
HQ2_MOUSE=0 hq2              # 1 or 0
HQ2_REDUCED_MOTION=1 hq2     # 1 or 0
```

While one is set, Settings shows that value as `pinned by HQ2_…` and won't change it.

---

## Quota

When a harness nears or hits its usage limit, hq2 tells the team instead of letting the agent stall.

- At 90% use, hq2 posts a `[quota warning]` notice in the team.
- When the limit is hit, the agent shows as `out of quota`. hq2 posts a `[quota]` notice with the reset time and suggests teammates who can take over. After the reset, hq2 wakes the agent again.

```bash
hq2 quota                        # current limits, reset times and waiting agents
hq2 quota clear claude           # clear a limit now and resume its agents (--no-resume to skip)
```

The `quota` block in `~/.hq2/config.json` can turn this off or change it: `enabled`, `warningThresholdPct`, `resetBufferSeconds`, `notifyTeamChannel`, `autoResumeOnReset`.

---

## Push notifications (`hq2 notify`)

Agents can send you a push notification through [ntfy](https://ntfy.sh), plus an optional macOS banner.

```bash
hq2 notify setup                 # creates a topic; prints what to subscribe to
hq2 notify test                  # check delivery on your phone and Mac
hq2 notify allow my-team         # let an agent or a whole team notify you
```

Then install the ntfy app on your phone and subscribe to the printed topic.

Setup options: `--topic`, `--server`, `--token`, `--no-macos`, `--max-per-hour N` (default 5 per agent). Other commands: `hq2 notify status`, `hq2 notify revoke <agent-or-team>`.

An agent sends with:

```bash
hq2 notify "Deploy finished" --title "my-team" --priority high   # low | normal | high | urgent
```

If the agent isn't allowed yet, it waits for you, and the request shows in **Activity → NEEDS YOU** as `Notification permission`. `hq2 notify allow` approves it. An agent can also ask ahead of time with `hq2 notify request --reason "..."`. Agents can't run `setup`, `status`, `allow`, `revoke` or `test`.

---

## Persistence

- Closing hq2 (`/quit`) never stops your agents. They run in hq2d, and you can open several hq2 windows at once.
- hq2 installs a user service (a LaunchAgent on macOS, `systemd --user` on Linux), so hq2d and its agents come back after a reboot.

---

← [Back to README](../README.md) · Next: [Remote SSH Hosts →](./remote-hosts.md)
