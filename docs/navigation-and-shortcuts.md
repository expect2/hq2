# Navigation, Conversations & Shortcuts

`hq2` is designed to feel fast, quiet, and familiar—combining structured conversation views, `less`-style reading, iTerm2/Emacs text editing, and one-key access to any agent's raw interactive CLI.

---

## Conversation View vs. Native Interactive CLI

### Structured Conversation View (Default)
By default, `hq2` talks to each CLI over its persistent structured protocol (`claude` stream-json, `codex app-server`, `agy acp`) so you get:

- Clean, scrollable Markdown conversations, collapsible tool bursts (`v` toggles compact vs. verbose), and inline diffs.
- Pinned live plan progress strips, context usage badges, and peer provenance dividers (`From @peer`).
- `/` slash-command and `@file` path autocomplete inside the composer.
- Message queuing while busy, **`Ctrl+G`** to steer immediately, **`Ctrl+P`** to pop the last queued message back into the composer, and **`Ctrl+X`** to clear the queue.
- Interactive permission, question & notification cards: answer with **`1`..`N`**, **`y`** (allow once), **`a`** (allow always for session, toggleable via `/auto-approve on|off`), **`n`** (deny), or type a comment + `Enter`. Cards are answered from **KEYS** or **READER** mode — if you are typing, press **`Esc`** first. Keys typed into a focused composer are never treated as answers.

### Direct Native CLI (`t` / `Ctrl+\`)
Whenever you want the harness's raw interactive TUI (pickers, custom slash commands, raw terminal output):

- Press **`t`** on any agent to attach directly to its isolated `tmux -L hq2` session. If a stream turn is actively running, `hq2` guards the handoff (`w` wait & attach after turn · `!` interrupt & attach now · `Space` queue a message).
- Press **`Ctrl+\`** (or `Shift+←`) to detach cleanly back into `hq2`.

---

## Modes: TYPING · READER · KEYS

The footer's mode pill always tells you where your keys go:

| Mode | Meaning |
| --- | --- |
| `TYPING` | A composer (message box) has focus — keys type text, `Enter` sends. |
| `READER` | `less`-style reading of a conversation or Board thread. |
| `KEYS` | Single-key shortcuts for lists, tabs and cards. |

There is one global hint strip at the bottom of the screen; it always shows the keys that apply right now, written as two-tone `key label` pairs (e.g. `↵ send  esc back  ? help`).

---

## Pane Focus & `less` Reader Navigation

On the **Agents** tab:
- Focus starts on the **Agent List** (`KEYS`), so `↑`/`↓` and single-key shortcuts work immediately.
- Press **`→`** (or `Tab` / `Space`) to focus the right pane with the message box **auto-focused** (`TYPING`), or **`Enter`** to open **Full-Screen Conversation View**.
- Press **`←`** (when the composer is empty) to jump back to the Agent List.
- Press **`Esc`** inside any conversation (Preview or Full-Screen) or Board Thread to enter **`less` Reader** mode (`READER`).

### `less` Reader Keys (Conversations & Board Threads)

| Key | Action |
| --- | --- |
| `j` / `↓` / `e` · `k` / `↑` / `y` | Scroll down / up 1 line (supports numeric counts, e.g. `10j`, `20k`) |
| `d` / `u` (`Ctrl+D` / `Ctrl+U`) | Scroll down / up half a screen |
| `Space` / `f` · `b` / `w` | Scroll down / up a full screen (`PgDn` / `PgUp`) |
| `g` / `<` · `G` / `>` · `N%` | Jump to top (or line `N`) / bottom / `N%` into history (e.g. `50%`) |
| `/pat` · `?pat` | Search forward / backward (prefix `!` to negate) |
| `n` / `N` · `Alt+u` | Next / previous match · Clear search highlight |
| `&pat` (`&` then `Enter`) | Filter to matching lines (`!pat` negates; empty clears) |
| `F` | Follow mode (tail bottom & auto-scroll new output; `Esc`/`q`/`Ctrl+C` stops) |
| `r` / `→` · `o` · `h` · `q` / `←` | Focus composer · Zoom preview to full-screen · Help · Exit Reader |

---

## Text Box Editing (iTerm2 / macOS / Emacs)

All composers, search prompts, and modal inputs use OpenTUI's native `<textarea>` / `<input>` editing:

- **Cursor & words:** `←`/`→`, `↑`/`↓` inside multi-line drafts, `Option+←`/`→` (`Alt+b`/`Alt+f`, `Ctrl+←`/`→`), `Ctrl+A` / `Ctrl+E`, `Home`/`End`, `Cmd+←`/`→`.
- **Delete & kill:** `Option+Backspace` / `Ctrl+W` (word back), `Option+Delete` / `Alt+d` (word forward), `Ctrl+U` (kill to line start), `Ctrl+K` (kill to line end), `Delete` / `Ctrl+D`.
- **Newlines & `$EDITOR`:** `Shift+Enter`, `Option+Enter`, or `Ctrl+J` inserts a newline at the cursor. `Ctrl+E` jumps to end-of-line when mid-line and opens `$EDITOR` when already at EOL.
- **Undo & clipboard:** `Cmd+Z` / `Cmd+Shift+Z` (`Ctrl+-` / `Ctrl+.`), `Cmd+V` / `Ctrl+V` pastes at cursor, `Ctrl+Y` copies the latest reply (`c` / `Y` copies full view).

---

## Complete Global & Agents Keybindings

Press **`?`** anytime inside `hq2` (or `h` inside the reader) for the live in-app cheat sheet. It is scrollable (`j`/`k`, `PgUp`/`PgDn`, `g`/`G`), switches to two columns on wide terminals (≥ 110 columns), and fits an 80×24 terminal.

| Key | Action |
| --- | --- |
| `Ctrl+O` · `:` | Command palette (`Ctrl+O` anywhere, `:` in `KEYS` mode) |
| `a` / `b` / `s` | Switch between **Agents**, **Board**, and **`hq2` Assistant** (in `KEYS` mode) |
| `→` / `←` (`Tab`) | Switch **Agent List ↔ Conversation** (auto-focuses composer on `→`) |
| `Enter` / `Esc` / `r` | Full-screen view (`Enter`) · `less` Reader (`Esc`) · Focus composer (`r`, `Space`) |
| `t` / `Ctrl+\` | Attach to native CLI in `tmux -L hq2` / Detach back to `hq2` |
| `n` / `m` / `+` | New Team or Agent (`n`) · Import existing CLI session (`m`) · Add teammate (`+`) |
| `c` / `e` / `M` | Switch team Cooperation Model (`c`) · Edit context (`e`) · Move agent (`M`) |
| `Ctrl+]` | Jump to the next agent that needs you (or a pending Assistant request) — even when the Agent List filter hides it |
| `v` | Toggle compact vs. verbose tool output |
| `x` / `d` / `r` | Stop (`x`) · Delete stopped (`d`, then **`y`** confirms — `Enter` does not) · Resume stopped (`r`) |
| `i` | Open repo / diff in [`ide2`](https://github.com/expect2/ide2) |
| `/` | Filter teams and agents on the Agent List |
| `S` (`B` / `T` / `P` / `H`) | Open unified Settings (or jump to Board, Templates, Plugins, Hosts); theme, mouse and motion live under **Settings → Appearance** |
| `q` | Exit Reader / Close TUI client (`hq2d` and all agents keep running) |

---

← [Back to README](../README.md) · Next: [Assistant & Settings →](./assistant-and-settings.md)
