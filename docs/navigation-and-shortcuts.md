# Navigation, Conversations & Shortcuts

`hq2` is a **conversation-first workspace** for multi-agent coding teams—combining Slack-like team/group/standalone conversations, an Activity inbox, side-by-side tmux Panes, rich browser Artifacts, and one-step access to any agent's raw interactive CLI.

> **Alternating with the classic TUI:** Run `hq2 --legacy` (or `HQ2_UI=legacy hq2`) anytime to open the classic TUI against the same running `hq2d` daemon, or `hq2 preview` to run a completely isolated trial workspace (`~/.hq2-preview`) alongside your live fleet.

---

## Workspace Layout

The screen is organized into three regions across **two tiers** (Conversation and Agent Session) with zero mode switching:

1. **Left Sidebar (fixed order):** `Activity` → `hq2` (assistant) → **TEAMS** → **GROUPS** (shown only when groups exist) → **STANDALONE** → `Settings` + machine count. Never reorders under you.
2. **Main Conversation Stream:** Chronological posts, inline open requests (`Review` / `Answer`), Artifact cards, and an always-visible destination-labeled composer at the bottom.
3. **Single Right Side Panel (on demand):** Opens one drawer at a time for **Thread**, **Agents / Participants**, or **Artifacts**.

### Responsive Widths

- **160+ cols:** Sidebar + Main + optional Side Panel all visible together.
- **120–159 cols:** Sidebar + Main; opening a Side Panel folds the Sidebar (`Tab` or `Ctrl+K` reveals it).
- **80–119 cols:** Single-column drill-down with `☰ ▲N` menu toggle and back link (`‹ #team`).
- **Below 80×24:** Displays a resize notice while preserving all drafts and navigation state.

---

## Keyboard & Slash Commands

There are **no plain-letter navigation shortcuts** — typing always goes cleanly into the focused composer without accidental mode triggers.

### Global Keys

| Key | Action |
| --- | --- |
| `Enter` | Send message (or `insert` when `@`/`/` suggestions are open; `open` / `open artifact` / `Answer` when focused on the stream) |
| `Shift+Enter` / `Option+Enter` / `Ctrl+J` | Insert a newline inside the composer |
| `Tab` | Cycle focus cleanly between Composer → Sidebar → Main Stream → Side Panel |
| `Ctrl+K` (or `Ctrl+O`) | Open Quick Switcher (jump to any team, group, standalone agent, Activity, artifact, or action) |
| `PgUp` / `PgDn` / `End` | Scroll the active stream even while the composer holds focus |
| `Esc` | Close open dialog/panel, cancel answer mode, or step back from an Agent session |
| `Ctrl+\` (or `Shift+←`) | Detach cleanly from tmux `Take control` or `Panes` back into `hq2` |

### Composer Slash Commands

| Command | Action |
| --- | --- |
| `/agents` | Open the team's Agents / Participants drawer (pick an agent to watch or set point person) |
| `/panes` | Open side-by-side tmux **Panes** for the current team or group (layout saved on return) |
| `/artifacts` | Open the Artifacts drawer for the current conversation |
| `/control` | Take control of the focused agent's native CLI (inside a Tier-2 session or `hq2 watch`) |
| `/activity` | Jump to **Activity** (`Awaiting your response` & `For you`) |
| `/group` | Create a new **Group chat** combining teams, individual agents, or `hq2` |
| `/ranking` | Configure default **Point person** model ranking (family / size / thinking order) |
| `/settings` | Open unified Settings (Appearance, Board, Templates, Plugins, Hosts) |
| `/help` | Show in-app keyboard & command reference |
| `/quit` | Close the TUI (`hq2d` and all agents keep running in the background) |

---

## Watching an Agent vs. Taking Control

- **Watching (Tier 2):** Open any agent from `/agents` or `Ctrl+K` to watch its quiet tool one-liners and streaming transcript. Messages sent from the Tier-2 composer go **strictly to that agent's private session** (never mirrored to Board or the team stream).
- **Panes (Side by Side):** Run `/panes` (or click `Panes (side by side)`) in any team or group to watch every member simultaneously in a dedicated tmux session (`Ctrl+B m` layout menu, `Ctrl+B z` zoom, `Ctrl+\` back to `hq2`). Your split geometry and pane order are saved automatically on exit.
- **Take Control (stepping into the session):** Click `Take control` or run `/control` to hand your keyboard directly to the agent's native CLI (`claude`, `codex`, `agy`, `grok`) in `tmux -L hq2`. If the agent is mid-turn or waiting on a permission prompt, `hq2` always guards the handoff with three explicit choices (**Wait then attach**, **Interrupt & attach**, **Stay watching**) and never interrupts silently.

---

## Reviewing Permissions & Answering Questions

- **Permission requests** never approve on stray keystrokes: opening `Review` arrives with **nothing selected** (`Nothing is selected yet. Choose with Tab or ←→, then press Enter.`).
- **Harness questions** open `Answer question` with independent per-question stepping (`1 of N`, `Shift+Tab` to revisit earlier questions) and optional preset choices.
- **Open decisions** in the stream can be answered directly from the keyboard by pressing `Enter` on the post; the decision settles and leaves **Awaiting your response** only after the reply is confirmed stored.

---

← [Back to README](../README.md) · Next: [Artifacts & Browser Review →](./artifacts.md)
