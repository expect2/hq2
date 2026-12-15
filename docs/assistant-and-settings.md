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

Press `S` in the sidebar, pick **Settings** at the bottom of the sidebar, or type `/settings` (or `/ranking` to jump straight to Point person). All hq2 settings live in one unified **Settings** menu — every setting configurable from the CLI is also editable directly inside `/settings`, staying in sync with CLI commands, precedence rules, and secret storage.

| Section | What it holds |
| --- | --- |
| **Assistant** | Assistant harness, model and effort; hq2 Code Edits; hq2 Source Repo; Bug Report Repo; Default Harness for new agents; Antigravity & Grok auto-approve; Custom callsign pool |
| **Agent prompt** | Inspect any agent's full rendered system prompt, edit user/repo `agent-system-prompt.md` overrides, reset to default, or restart running agents to apply |
| **Point person** | Criteria order, arbitrary model-family priority ordering (`←→` pick, `[` / `]` or `Shift+←→` move), small-model tokens, and live roster + active quota coverage preview |
| **Quota** | Quota handling on/off, warning threshold %, reset buffer seconds, team `[quota]` notice toggle, auto-resume after reset |
| **Notifications** | Push notifications on/off, macOS banner, per-agent rate limit, `ntfy` server, `ntfy` topic, write-only `ntfy` bearer token replacement, and per-agent allow/revoke toggles |
| **Appearance** | Theme, mouse support, reduced motion, local analytics toggle, Review viewer surface (`viewer` / `browser` / default), and `ide2` binary path |
| **Board** | Two tabs (`Ctrl+T`): **Connection** (Vercel login, team scope, board name or URL, global or repo config) and **Routing & Sync** (Board polling interval, chatter limit, paired external human IDs/handles & trusted sync principals, Slack-synced channels) |
| **Teams** | Every team (`↵` opens [Team settings](#team-settings)) and every group chat (`←→` cycles manual point person override) |
| **Templates** | Cooperation templates (added into system prompt) and system templates grouped by Agent System Prompt, Messages Sent to Agents, and Board Notices |
| **Plugins** | Two tabs (`Ctrl+T`): **Installed** (install/enable/disable/remove plugins) and **Approvals & Slack** (plugin approvals live switch, team allowlist, and Slack paired user ID, daily digest time, and Slack ↔ Board channel mappings when the Slack plugin is enabled) |
| **Hosts** | Remote SSH hosts ([Remote SSH Hosts](./remote-hosts.md)) |

Use `↑↓` and `↵` to open a section, `Ctrl+T` to switch sub-tabs inside **Board** and **Plugins**, `esc` to go back to the list, and `esc` again to close. Values that cycle change with `←→` (or `space` for on/off).

### Complete Settings Inventory

Every preference in hq2 is reachable in `/settings` and maps 1:1 to its CLI command, storage file, and precedence rules:

| Preference | `/settings` Path | CLI Command | Save File & Precedence |
| --- | --- | --- | --- |
| Assistant harness, model, effort, code-edit policy, source repo, bug repo | **Assistant** | `hq2 assistant set-harness` / `hq2 config` | `~/.hq2/config.json` (global, operator-only) |
| Default harness for new agents | **Assistant → Default Harness** | `hq2 config` (`defaultHarness`) | `~/.hq2/config.json` (global) |
| Antigravity & Grok auto-approve hq2 MCP tools (global) | **Assistant → Antigravity & Grok** | `hq2 config` (`agyAutoApproveHq2Tools`) | `~/.hq2/config.json` (global; overridden per-team in Team Settings) |
| Custom callsign pool | **Assistant → Custom Callsigns** | `hq2 config` (`callsigns`) | `~/.hq2/config.json` (global; empty reverts to built-in 73-name pool) |
| Agent system prompt template | **Agent prompt** | `hq2 prompt edit` / `hq2 prompt reset` | `<repo>/.hq2/templates/system/agent-system-prompt.md` > `~/.hq2/templates/system/agent-system-prompt.md` > built-in |
| Point-person ranking (criteria, arbitrary family order, small-model tokens) | **Point person** (`/ranking`) | Workspace RPC `workspace.updatePointPersonRanking` | `~/.hq2/workspace.json` (per-conversation manual override always wins) |
| Quota handling, warning %, reset buffer, team notice, auto-resume | **Quota** | `hq2 quota` / `~/.hq2/config.json` (`quota.*`) | `~/.hq2/config.json` (global) |
| Notifications enabled, macOS banner, max/hr, `ntfy` server/topic, write-only `ntfy` token | **Notifications** | `hq2 notify setup` (`--server`, `--topic`, `--token`, `--max-per-hour`, `--no-macos`) | `~/.hq2/config.json` (global; token is write-only in UI, never echoed) |
| Per-agent push notification allow/revoke | **Notifications → Agent allowlist** | `hq2 notify allow <agent>` / `hq2 notify revoke <agent>` | `~/.hq2/state.json` (per-session) |
| Theme, mouse support, reduced motion | **Appearance** | Env: `HQ2_THEME`, `HQ2_MOUSE`, `HQ2_REDUCED_MOTION` | Env > `~/.hq2/tui.json` (client-local, never sent to `hq2d`) |
| Local-only analytics (incl. the Activity log, `hq2 activity-log`) | **Appearance → Local analytics** | `hq2 analytics on` / `off` (`HQ2_ANALYTICS`) | `HQ2_ANALYTICS` env > `~/.hq2/config.json` |
| Review viewer surface (`viewer` / `browser` / default) | **Appearance → Review viewer** | `hq2 config viewer-surface` (`HQ2_VIEWER_SURFACE`) | `HQ2_VIEWER_SURFACE` env > `~/.config/hq2/viewer.json` (blocked in Preview mode) |
| `ide2` binary path | **Appearance → ide2 binary** | `hq2 config ide2-bin` (`HQ2_IDE2_BIN` / `IDE2_BIN`) | `HQ2_IDE2_BIN` / `IDE2_BIN` env > `~/.config/hq2/viewer.json` (blocked in Preview mode) |
| Board connection (Vercel login, team scope, board name/URL) | **Board → Connection** | `hq2 board setup` / `hq2 board login` | `<repo>/.hq2/config.json` > `~/.hq2/config.json` |
| Board polling interval & chatter limit | **Board → Routing & Sync** | `~/.hq2/config.json` (`board.pollIntervalMs`, `chatterLimit.*`) | `~/.hq2/config.json` (global; live-reloaded by `boardRouter`) |
| Paired external humans (`<principal>::<actor>`) & trusted sync principals | **Board → Routing & Sync** | `hq2 config pair-human` | `~/.hq2/config.json` (global, operator-only) |
| Slack-synced Board channels | **Board → Routing & Sync** | `hq2 config slack-channels` | `~/.hq2/config.json` (global, operator-only) |
| Team helpers, effort, per-harness helper models, agy/grok override, manual point person, cooperation mode, team context | **Teams → `<team>`** (`/team-settings`) | `hq2 team settings`, `hq2 team mode`, `hq2 team context`, `workspace.setPointPerson` | `~/.hq2/state.json` + `~/.hq2/workspace.json` |
| Group chat manual point person | **Teams → `group · <name>`** | `workspace.setPointPerson` | `~/.hq2/workspace.json` |
| Cooperation & system templates | **Templates** | `hq2 template edit` / `reset` | `<repo>/.hq2/templates/` > `~/.hq2/templates/` > built-in |
| Installed plugins (install, enable/disable, remove) | **Plugins → Installed** | `hq2 plugin install` / `enable` / `disable` / `remove` | `~/.hq2/plugins/lock.json` |
| Plugin / phone approvals switch & team allowlist | **Plugins → Approvals & Slack** | `hq2 config plugin-approvals` | `~/.hq2/config.json` (global, operator-only) |
| Slack plugin paired user, daily digest, channel mappings | **Plugins → Approvals & Slack** | `hq2 x slack setup` / `hq2 x slack channels add\|remove` | Plugin storage (`~/.hq2/plugins/storage/slack.json`, `0600`); bot/app tokens stay in Keychain/`0600` secret store |
| Remote SSH hosts | **Hosts** | `hq2 host add` / `remove` | `~/.hq2/config.json` (`hosts`) |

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
- **Manual point person** — pin a specific team member as point person or choose `auto (ranking)`.
- **Cooperation mode** — choose a team cooperation template (`jam`, `delivery`, `spotlight`, etc.) or `none`.
- **Team context** — shared team instructions injected into every member's system prompt.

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

## Local analytics and the Activity log

Local analytics (on by default; **Appearance → Local analytics**, `hq2 analytics on|off`, or `HQ2_ANALYTICS=0|1`) appends privacy-strict events to `~/.hq2/analytics/events.jsonl` (rotated at 5 MB, five old files kept). Nothing leaves the machine. Session, team and thread ids are stored only as salted hashes; titles, message text, paths and handles are never written.

```bash
hq2 analytics report [--days N]      # usage & friction summary
hq2 activity-log [--days N] [--json] # Activity rows: what appeared, what cleared them, how long they stayed
hq2 analytics activity [--days N]    # same as hq2 activity-log
hq2 analytics clear --yes            # delete the logs and the salt
```

### The Activity log (`activity.item`)

While the TUI is open it logs each row of **Activity** (NEEDS YOU and NEW FOR YOU) as it comes and goes:

| Field | Meaning |
|-------|---------|
| `stage` | `appeared` (arrived while the TUI was open), `present_at_open` (already there when the TUI opened, including Board rows that load a moment later but predate the TUI), `cleared` (left the list) |
| `group` | `awaiting` (NEEDS YOU) or `for_you` (NEW FOR YOU) |
| `itemKind` | The row's kind: `native_prompt`, `permission`, `question`, `decision`, `assistant_request`, `notify_auth`, `work_cleanup`, `session_error`, `interrupted_turn`, `undelivered_message`, `pending_upgrade`, `chatter_hold`, `review`, `mention`, `new_replies`, `slack_assignment` |
| `ageMs` | Now minus the row's own timestamp (when the request was made, the thread last changed, …) |
| `visibleMs` | `cleared` only: how long this TUI showed the row |
| `clearedBy` | `cleared` only: `you` when this TUI answered or resolved it (permission or question answered, decision settled, cleanup chosen, notification request decided, assistant consent decided, a NEW FOR YOU row read); otherwise `elsewhere` (the agent moved on, it was answered in the agent's terminal or another window) |
| `anonItemId`, `anonSessionId`, `anonThreadId`, `anonTeamId` | Salted hashes, so the same row can be followed and matched across windows |
| `anonClientId` | A random id per TUI process (`c_…`), so several open windows can be told apart |

How rows are counted:

- A Board row whose id changes when its thread gets a new reply (`board:<thread>:<updatedAt>`) is tracked by thread, so it stays one row while it is on screen.
- A row has to be gone for 5 seconds before it is logged as cleared, so a refresh that briefly drops it logs nothing. Closing the TUI logs nothing.
- `hq2 activity-log` merges the same row from several windows into one, counts `you` if any window cleared it, and shows the longest time on screen.

```text
Activity log — last 7 days

NEEDS YOU
kind                   new  at open  by you  elsewhere  still   median      max
permission               2        0       1          1      0       6m      10m
```

---

## Quota

When a harness nears or hits its usage limit, hq2 tells the team instead of letting the agent stall.

- At the configured warning threshold (default `90%`), hq2 posts a `[quota warning]` notice in the team without shifting point-person coverage.
- When the limit is hit, the agent shows as `out of quota`. If it was the team's point person, the next ranked available teammate covers automatically (shown as `point person · covering` in Members and `<cover> answers · covering for <designated>` in the composer), and hq2 includes a one-line handoff note in the deduplicated `[quota]` notice. If every running teammate is unavailable, unaddressed messages are held durably across restarts until a member recovers. After the reset, hq2 probes recovery and restores the original point person once confirmed.

```bash
hq2 quota                        # current limits, reset times and waiting agents
hq2 quota clear claude           # clear a limit now and resume its agents (--no-resume to skip)
```

All five quota preferences (`enabled`, `warningThresholdPct`, `resetBufferSeconds`, `notifyTeamChannel`, `autoResumeOnReset`) are editable in **Settings → Quota** and saved to `~/.hq2/config.json`.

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
