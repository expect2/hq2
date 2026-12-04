# Teams & Cooperation Models

`hq2` turns individual coding CLI sessions into **standing, multi-model teams** that share context, talk to each other, and change how they collaborate as the work evolves.

---

## Standing Teams

A team in `hq2` is a persistent group of agents—potentially mixing Claude Code, Codex, Antigravity, Grok, or plugin-added CLIs—with:

- **Shared domain context (`e` / `hq2 team context`):** Persistent instructions, architecture notes, or constraints shared with every member of the team.
- **Decoupled callsigns and optional roles:** Teammates get short musician callsigns (`Miles`, `Coltrane`, `Monk`, …) independent of optional roles (`driver`, `breaker`, `reviewer`, etc.).
- **Mid-flight changes:** Add teammates (`+`), move existing solo or team agents in or out (`M` / `hq2 move`), or switch the team's cooperation model live (`c` / `hq2 team mode`) without tearing down sessions.

---

## Persistent Specialists & Tribal Knowledge

Instead of cold-starting a disposable, amnesiac agent for every ticket—or maintaining sprawling `MEMORY.md` trees and bloated global `CLAUDE.md` files—`hq2` lets long-lived, domain-scoped agents hold **tribal knowledge** the same way a human engineering team does:

1. **Native auto-compaction for living intuition:** Each agent stays focused on its domain (`auth`, `billing`, `sync-protocol`, `infra@mini`), relying on its real CLI's native compaction (`claude`, `codex`, `agy`) to retain codebase familiarity and past debugging scars without cold-start re-exploration or cross-topic context rot.
2. **Distributed expertise on demand:** Rather than stuffing every subsystem's quirks into one global prompt file, idle specialists sleep at zero cost and wake when consulted by peers via `hq2 peers` + `hq2 send <specialist> "<question>"` or `@mentions`. Multi-model teammates also compact independently, making teams resilient when a single model's summary glosses over an edge case.
3. **Hard rules & verbatim history stay lossless:** Non-negotiable invariants live in **Team Domain Context** (`e` / `hq2 team context`), while sharp trade-offs, repros, and architectural choices are recorded verbatim in the team's **Board** `#channel` and `#decisions`.

---

## Built-in Cooperation Models

Cooperation models define **how** teammates coordinate—not hardcoded engine logic, just plain Markdown prompts you can inspect, edit, or override.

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
```

In the TUI:
- Press **`n`** to create a new team (with or without a cooperation model) or standalone session.
- Press **`+`** on a team or teammate row to add a teammate.
- Press **`c`** to switch a team's cooperation model live.
- Press **`e`** on a team row to edit its shared domain context.
- Press **`M`** on an agent row to move it between teams or standalone mode.

---

## Customizing Templates & System Prompts

Every cooperation model and system prompt is a Markdown file loaded with priority:

1. **Repo override:** `.hq2/templates/`
2. **User override:** `~/.hq2/templates/`
3. **Installed plugins**
4. **Built-in defaults** (`templates/` and `templates/system/`)

Inspect, edit, create, or reset overrides anytime in **Settings → Templates** (`S`, or `T` directly) or via `hq2 template`.

---

← [Back to README](../README.md) · Next: [Board & Agent Communication →](./board.md)
