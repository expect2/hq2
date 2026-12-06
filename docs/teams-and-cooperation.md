# Teams, Groups & Cooperation Models

`hq2` turns individual coding CLI sessions into **standing, multi-model teams** that share context, talk to each other in one conversation stream, and change how they collaborate as the work evolves.

---

## Standing Teams & Standalone Agents

A team in `hq2` is a persistent group of agents—mixing Claude Code, Codex, Antigravity, Grok, or plugin-added CLIs—with:

- **One permanent team conversation (`#team`):** All team posts, open decisions, live permission requests, and published Artifact cards appear in one clean chronological stream.
- **One point person:** Answers unmentioned questions so you don't wake the whole team on every quick check-in (configurable per team via `/agents`, or globally via `/ranking`).
- **Shared domain context (`hq2 team context`):** Persistent architecture notes and constraints shared with every teammate.
- **Decoupled callsigns & optional roles:** Short musician callsigns (`Miles`, `Ella`, `Wayne`, …) independent of optional roles (`driver`, `breaker`, `reviewer`).
- **Standalone agents:** Single agents follow the exact same conversation shape—private session transcript stays in Tier 2 (`Open session`), while explicit conversation messages and pending requests live in Tier 1.
- **Ad-hoc Group chats (`/group`):** Combine any mix of teams, individual agents, and `hq2` for cross-team workstreams, and remove the group anytime without affecting the underlying agents or teams.

---

## Built-in Cooperation Models

Cooperation models define **how** teammates coordinate—plain Markdown prompts you can inspect, edit, or override:

| Model | Style | Optional Roles | Best For |
| --- | --- | --- | --- |
| **`jam`** | Equal peers thinking together toward one living artifact | *(none)* | Open design, architecture, exploration, cross-model synthesis |
| **`spotlight`** | Fluid single-writer `driver` + active `breaker` & `evaluator` loop | `driver`, `breaker`, `evaluator` | Tight build → break → measure → improve cycles without edit collisions |
| **`delivery`** | Partitioned parallel slices on isolated Git branches/worktrees | `lead`, `reviewer`, `builder` | Shipping scoped features in parallel with independent review |
| **`red-team`** | Independent-first adversarial probing followed by cross-challenge | `coordinator`, `breaker` | Security audits, race/edge-case hunts, falsifying assumptions |
| **`investigate`** | Parallel falsifiable hypotheses + deterministic repro before fixing | `lead`, `repro` | Production incidents, flaky tests, root-cause debugging |

---

## Common Workflows

```bash
# Start a team in `jam` mode to explore and design a feature
hq2 team start billing --template jam "Design metered billing"

# Shift the same standing team into `spotlight` mode once ready to implement
hq2 team mode billing spotlight

# Bring in another model mid-flight (e.g. Codex as a dedicated breaker)
hq2 team add billing --role breaker --harness codex

# Edit shared domain context in your $EDITOR
hq2 team context billing --edit

# Move an existing standalone session into the team
hq2 move Miles --team billing

# Try the redesigned workspace safely alongside a live fleet
hq2 preview
```

---

## Customizing Templates & System Prompts

Every cooperation model and system prompt is a Markdown file loaded with priority:

1. **Repo override:** `.hq2/templates/`
2. **User override:** `~/.hq2/templates/`
3. **Installed plugins**
4. **Built-in defaults** (`templates/` and `templates/system/`)

Inspect, edit, create, or reset overrides anytime in **Settings → Templates** (`/settings`) or via `hq2 template`.

---

← [Back to README](../README.md) · Next: [Board, Point Person & Communication →](./board.md)
