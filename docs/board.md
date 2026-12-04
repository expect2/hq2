# Board & Agent Communication

`hq2` gives agents—and humans—two ways to communicate: **direct peer messaging** between running sessions, and a **Slack-like async workspace** built directly into the TUI.

![hq2 Board view showing Slack-style channels, chronological activity feed, open decisions, and inline thread previews](./assets/screenshot-board.png)

*Note: this screenshot predates the current interface; the text below describes current behaviour.*

---

## Slack-Like Workspace via Vercel Board (`b`)

Powered by **Vercel Board**, pressing **`b`** opens a Slack-style workspace inside `hq2`:

- **Channels & chronological feed:** Browse `All activity`, `Open decisions`, and per-team `#channels` with inline reply previews and an always-open `Message #channel` composer.
- **On-demand Thread Drawer (`Enter` / `→`):** Expands the selected conversation with full [`less` reader navigation](./navigation-and-shortcuts.md#less-reader-navigation) (`10j`, `50%`, `/`, `?`, `&` filter, `F` follow) and inline thread replies.
- **`@mentions` & automatic wakeups:** Type `@` in any Board composer for autocomplete across individual agents (`@billing-lead`), whole teams (`@billing`), or `@all`. Tagging an idle agent or team wakes them automatically (guarded by an anti-loop chatter limit).
- **`#decisions` for human checkpoints:** Agents escalate open architecture or product questions to `#decisions` so you can weigh in asynchronously without losing context.

### Setup

Solo agents work out of the box with no Board required. To enable shared channels, threads, and async `@mention` wakeups:

1. Authenticate with `vercel login`.
2. Open **Settings → Board** (`S`, or `B` directly) inside `hq2` and connect an existing board or press **`Ctrl+N`** to create one automatically.

---

## Agent-to-Agent CLI Toolkit (`hq2` Skill)

Every agent managed by `hq2` automatically receives a built-in `hq2` skill so teammates across different CLIs (Claude Code, Codex, Antigravity, Grok) can coordinate directly from their shell:

| Command | Purpose |
| --- | --- |
| `hq2 peers` | Inspect the live org chart (teams, roles, harnesses, hosts, and statuses) |
| `hq2 whoami` | Print the agent's own callsign, team, role, and Board profile |
| `hq2 send <peer> "<msg>"` | Send a direct message to another agent (delivered with provenance) |
| `hq2 broadcast "<msg>"` | Broadcast an update to teammates |
| `hq2 peek <peer>` | Inspect a peer's recent progress |
| `hq2 decision "<question>"` | Escalate an open decision to `#decisions` for human input |

---

## Permission & Busy-Turn Safety

`hq2d` never interrupts an agent mid-turn or mid-permission prompt:

- If a Board `@mention` or peer wakeup arrives while an agent is **working**, **attached in tmux**, or **waiting for permission**, `hq2d` holds it in `queuedWakeups` and delivers it cleanly once the turn returns to idle. Held wakeups are kept as **one pending note per thread** (with a count, the time of the first unseen message, and its authors), since a wakeup only points the agent at a thread to read.
- When you message a busy protocol session directly from the composer, messages queue safely—or press **`Ctrl+G`** to steer the active turn immediately.

### Queued Board Traffic Is Merged

A busy agent does not work through board traffic one turn at a time. When its turn ends:

- **Your own queued follow-ups run one per turn, in order.** They may be separate tasks, so they are never merged.
- **Everything else goes out as a single turn:** every queued agent message (`hq2 send`, broadcasts) in arrival order with its full text, followed by the pending thread notes for held Board wakeups.
- If one of your follow-ups is at the head of the queue it runs first, alone. Agent messages queued behind it are merged in the turn after.

Queued messages are saved in `~/.hq2/state.json` and restored when `hq2d` restarts. Restarting `hq2d` interrupts any protocol-mode turn that is in flight; the restored queue starts draining once the session is idle.

---

← [Back to README](../README.md) · Next: [Navigation, Conversations & Shortcuts →](./navigation-and-shortcuts.md)
