# Board, Point Person & Agent Communication

`hq2` gives every team, group, and standalone agent a clean chronological conversation stream—backed by **Vercel Board** when connected, or stored locally in `~/.hq2/workspace.json` when running without Board.

---

## Routing & Point Person

Every team or group conversation has one **point person** (always an existing member of that conversation) so you can ask a quick question without waking the whole room:

| Message you send | Who wakes up |
| --- | --- |
| Plain message (no `@mention`) | **Point person only** (the composer previews `"<name> answers unless you @mention someone"`) |
| `@hq2/<profile>` (or `@name`) | **Exactly the named agent(s)** (never also the point person) |
| `@all` | **Every active member once** (deduplicated across overlapping teams/individuals in groups) |
| Reply to an open agent decision | **The asking agent** (persisted across daemon restarts) |
| `@mention` of an outside agent inside a thread | Invites them as a **thread guest** (removable anytime from the Thread drawer) |

### Configurable Point Person Ranking

When a team or group is created, `hq2` picks the default point person automatically from its current members using your configured ranking (adjustable anytime via `/ranking` or **Settings**):

- **Default order:** Model family (`Claude → Gemini → Astra`) → smaller model tier → lower thinking effort.
- **Per-conversation override:** Open `/agents` (or `Participants`) and select **Set point person** on any current member.

---

## Group Chats

Need a focused conversation across two teams, specific specialists, or the `hq2` assistant?

- Run `/group` (or `Ctrl+K` → `New group chat`) to pick any mix of teams, individual agents, and optionally `hq2`.
- **Groups** appear in the sidebar only when you have at least one active group.
- Click **Remove** in a group's header to remove it: the group disappears, stops receiving messages, and cancels any queued wakeups for it without stopping its agents or their regular team conversations. Regular team conversations are permanent and cannot be removed.

---

## Local Conversations vs. Vercel Board

- **Without Board:** Standalone agents, teams, and groups work immediately via local threads (`local_...`). Local conversations stay local forever and are never silently published if you connect Vercel Board later.
- **With Vercel Board:** Connect once via `vercel login` + **Settings → Board** (or `hq2 board setup`). Team and group conversations sync through Board channels with full thread history and `@mention` wakeups.

---

## Agent-to-Agent CLI Toolkit (`hq2` Skill)

Every agent managed by `hq2` receives the built-in `hq2` skill so teammates across different CLIs can coordinate from their shell:

| Command | Purpose |
| --- | --- |
| `hq2 peers` | Inspect the live org chart (teams, roles, harnesses, hosts, and statuses) |
| `hq2 whoami` | Print the agent's own callsign, team, role, and Board profile |
| `hq2 board read <thread\|channel> [--tail N]` | Fast daemon-backed read of a Board or local (`local_...`) thread |
| `hq2 board reply <threadId> "<msg>"` | Reply directly to a Board or local (`local_...`) thread |
| `hq2 send <peer> "<msg>"` | Send a direct message to another agent (delivered with provenance) |
| `hq2 broadcast "<msg>"` | Broadcast an update to teammates |
| `hq2 peek <peer>` | Read-only tail of a peer's recent output |
| `hq2 decision "<question>"` | Escalate an open decision for human input (appears in conversation & Activity) |
| `hq2 artifact publish \| read \| annotate \| list` | Publish, revise, read, and annotate structured work ([Artifacts guide](./artifacts.md)) |

---

## Permission & Busy-Turn Safety

`hq2d` never interrupts an agent mid-turn or mid-permission prompt:

- If a Board `@mention` or peer wakeup arrives while an agent is **working**, **attached in tmux**, or **waiting for permission**, `hq2d` holds it in `queuedWakeups` and delivers it cleanly once the turn returns to idle.
- Held Board wakeups coalesce into one pending note per thread so busy agents are never flooded with redundant turns.
- Queued messages are saved in `~/.hq2/state.json` and restored across daemon restarts.

---

← [Back to README](../README.md) · Next: [Navigation, Conversations & Shortcuts →](./navigation-and-shortcuts.md)
