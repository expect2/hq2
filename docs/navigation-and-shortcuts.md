# Navigation & Shortcuts

`hq2` opens on one screen: a list on the left and what you picked on the right. Teams talk in threads. You read a thread, reply in it, and move on.

```bash
hq2                      # the default screen
hq2 --legacy             # the classic screen, same running hq2d
HQ2_UI=legacy hq2        # same, from the environment (hq2 --redesign overrides it)
```

---

## The screen

### The list (left)

The order is fixed and never changes under you:

| Row | What it opens | What its right side says |
| --- | --- | --- |
| Activity | NEEDS YOU and NEW FOR YOU | `2 need you`, or `5 new for you` |
| hq2 assistant | Chat with the assistant | `asks you`, `typing…` |
| TEAMS | Each `#team`, with its agents indented under it | `asks you`, `3 ask you`, `12 new`, `typing…` |
| GROUPS | Group conversations (only when groups exist) | same as teams |
| AGENTS WITHOUT A TEAM | Standalone agents | the agent's state, `· 2 helpers` |
| Settings | Settings | |

The bottom line shows machines and live agents, for example `1 machine · 4 live`.

### A team's page

Opening a team shows its page:

- **NEEDS YOU** (gold) on top: an agent of this team asks your permission or a question.
- **THREADS**: newest activity first. Each row shows the title, `asks you`, the reply count and `N new`. A second line shows who started it, `newest 8 minutes ago`, any artifact, `sending…` or `someone is typing…`. The latest reply is shown under it.
- One folded line at the bottom, for example `113 single posts between agents and 1 notice from hq2`. Press `↵` on it to read them.
- A message box at the bottom. Text you send there starts a new thread.

Opening a team lands you in the thread you last read there, if it still exists. If the team has exactly one thread, that thread opens. Otherwise you see the list of threads.

### A thread

A thread opens full width, next to the list. On narrow terminals it takes the whole screen. The header shows the title and the reply count. Its message box replies in the thread.

If you were away, a line `new since you left (N)` marks the first reply you had not seen.

Agents invited from other teams show as guests under the header. `p` lists them. `↑ ↓` choose one. `x` twice removes the chosen guest.

### Activity

![hq2 Activity view showing NEEDS YOU permission and decision requests alongside NEW FOR YOU thread updates](./assets/screenshot-activity.png)

Activity has two lists:

- **NEEDS YOU**: an agent waiting for your permission or answer, an open decision, an assistant request, or a helper cleanup. A row stays until you answer it. Opening it does not answer it.
- **NEW FOR YOU**: threads with unread replies that are for you, and review requests. A reply is for you when it names you, answers a message of yours, or comes right after yours. The row says `3 for you · of 12 new`, `mentions you` or `review asked`. It leaves once you have read it.

Click **permission** or **question** beside an agent’s name to open that request. With the keyboard, open **Activity → NEEDS YOU**, select the request, and press Enter. `Ctrl+]` opens a pending request directly. On a permission card, read the command, choose with `← →`, and press Enter. **Allow once** lets the agent continue the same run. Esc leaves the request pending.

- If the row says **Waiting for input in the agent's terminal**, press Enter and answer in its running terminal.
- For an assistant code edit or bug report, click the labeled action or press the key beside it. You can inspect and edit the local report draft before submitting it to GitHub.

### Read marks and "N new"

- Read marks live in `~/.hq2/tui-read-state.json` on your machine. hq2d and other machines do not see them. Several hq2 screens on one machine share the file safely.
- With the newest reply on screen, the whole thread counts as read.
- Scrolled up, every reply you have scrolled past counts as read, and hq2 remembers your place.
- Threads that existed before hq2 started tracking count as read. If one of them changes, it shows `new replies` instead of an exact count.
- A line filter (`&`) does not change what is read.

### Only mine: `m`

In a thread, press `m` to show only the replies by you or to you. Hidden replies show as `… 3 replies not for you, not shown`. Press `m` again for the full thread. In this view, only the replies shown count as read. Turning it on clears a line filter.

---

## Modes

The footer shows the mode on the left and its keys on the right.

| Mode | Where the keys go |
| --- | --- |
| `TYPING` | The message box. Letters are text. |
| `READING` | A thread, a page, Activity or an agent's view. Letters are reading keys. |
| `LIST` | The list on the left. |

`Esc` goes one step back each time: from typing, to the team's threads, to the list. Your draft is kept. Each destination keeps its own draft.

---

## Keys

### Everywhere

| Key | Action |
| --- | --- |
| `Ctrl+K` or `Ctrl+O` | Jump: open the palette (works while typing) |
| `:` | Open the palette (not while typing) |
| `Ctrl+]` | Next request that needs you. With one, it opens. With several, Activity opens. |
| `Esc` | One step back. First it stops follow, clears a count or hides the search highlight. |
| `Ctrl+C` | Copy selected text. With no selection, stop Follow or quit if the message box is empty. An unsent draft stays in the box. |
| `?` | All keys, from the list, a team page or Activity |
| `h` | All keys, while reading a thread, a conversation or an agent's view |

Quitting closes only the screen. hq2d and all agents keep running.

### The palette (`Ctrl+K`)

Type to filter. It has five sections:

| Section | Contents |
| --- | --- |
| Actions | Activity, hq2 assistant, show/hide sidebar, new team or agent, import a session, new group, Settings, point person ranking, help, team settings, add an agent, point person, Panes, interrupt the agent you are viewing, watch a standalone agent |
| Teams | Teams and groups |
| Threads | Threads, by a few words of their title (`#team / title`) |
| Agents | Every agent, with status and host |
| Board | Artifacts. Opens them in the browser. |

`↑ ↓` (or `Ctrl+P` / `Ctrl+N`, `Tab`) move. `↵` runs. `Esc` closes.

### The list (`LIST`)

| Key | Action |
| --- | --- |
| `↑ ↓` or `j k` | Move |
| `g` / `G` | First / last row |
| `↵`, `→` or `l` | Open |
| `Space`, `r` or `i` | Go to the message box |
| `n` | New team or agent |
| `a` | Add an agent to the lit team |
| `m` | Import a running session |
| `S` | Settings |
| `q` | Quit (not while drafts are unsent) |

### A team's page

| Key | Action |
| --- | --- |
| `↑ ↓` or `j k` | Choose a thread. From the message box too, while the cursor is at the edge of your text. |
| `g` / `G` | First / last row |
| `↵`, `→` or `l` | Open the lit row. From the message box: only when it is empty. |
| `r` or `i` | Write in the message box |
| `PgUp` / `PgDn`, `Ctrl+U` / `Ctrl+D` | Scroll a page / half a page |
| `←` or `q` | Back to the list |

### A thread

All reader keys below work here, plus:

| Key | Action |
| --- | --- |
| `m` | Only mine, on or off |
| `↑ ↓` | Choose an artifact action or a linked passage, when the thread has any |
| `↵` | Open the chosen action in the browser. With nothing chosen on screen: go to the message box. |
| `→` or `r` | Reply |
| `←` or `q` | Close the thread, back to the team's threads |
| `p` · `x` `x` | List guests · remove the chosen guest |

### Activity

| Key | Action |
| --- | --- |
| `↑ ↓` or `j k` | Move |
| `d` / `u`, `f` / `b` | Half / full page |
| `g` / `G` | First / last |
| `↵` | Open the request or thread |
| `←`, `h` or `q` | Back to the list |

### Reader keys (less-style)

These work in a thread, in a conversation and in an agent's view. Type a number first to repeat or to give a line: `10j`, `20G`, `50%`.

| Key | Action |
| --- | --- |
| `j` `e` `↓` | Down one line (also `Ctrl+E`, `Ctrl+N`, `Ctrl+J`) |
| `k` `y` `↑` | Up one line (also `Ctrl+P`) |
| `d` / `u` | Half a screen down / up (also `Ctrl+D` / `Ctrl+U`) |
| `Space` `f` `PgDn` | One screen down (also `z`, `Ctrl+F`, `Ctrl+V`) |
| `b` `w` `PgUp` | One screen up (also `Ctrl+B`, `Alt+V`) |
| `g` `<` / `G` `>` | Top / bottom of the full history. `20g` or `20G` goes to line 20. |
| `N%` | Go to N% of the history. A bare `%` goes to the top. |
| `/pat` · `?pat` | Search forward · backward. Smart-case regex. `!pat` finds lines that do not match. |
| `n` · `N` | Next · previous match (wraps) |
| `Alt+U` | Hide or show the search highlight. `Esc` clears it. |
| `&pat` | Show only matching lines. `!pat` negates. `&` then `↵` clears. |
| `F` | Follow new output at the bottom. `Esc`, `q` or `Ctrl+C` stops it, and so does scrolling up with the wheel. |
| `o` | Zoom the pane to full width, or back |
| `r` · `→` | Write in the message box |
| `q` · `←` | Leave: close the thread, or go to the list |
| `h` | All keys |

On a conversation page (a standalone agent or a group), `↑ ↓` choose a post. `↵` opens it: a request opens its card, an artifact opens in the browser, other posts open their thread. `← →` move between an artifact card's actions.

### The message box (`TYPING`)

| Key | Action |
| --- | --- |
| `↵` | Send |
| `Shift+↵`, `Opt+↵` or `Ctrl+J` | New line |
| `@` · `/` | Suggest a name · a command. `↑ ↓` choose, `Tab` completes. |
| `↑ ↓` at the first / last line | Scroll the pane one line |
| `PgUp` / `PgDn` | Read back without leaving the box |
| `Ctrl+U` / `Ctrl+D` on an empty box | Scroll half a page |
| `←` on an empty box | One step back |
| `Esc` | Stop typing. The text is kept. |

`Tab` only completes. It never moves focus.

### Commands

Type these in a message box. `/help` shows the keys.

| Command | Action |
| --- | --- |
| `/new`, `/team`, `/agent` | Create a team or standalone agent |
| `/agents` | The team's agents. Pick one to watch, open its workspace in ide2, or make it point person. |
| `/panes` | All of the team's agents side by side in tmux |
| `/watch` | Watch a standalone agent |
| `/control` | Take over the agent's own terminal |
| `/review` | Open the waiting permission or question |
| `/queue <text>` | Send to the agent, to read after its current run |
| `/activity` · `/artifacts` | Activity · the conversation's artifacts |
| `/walkthrough <topic>` | Start a live walkthrough in the browser |
| `/group` · `/ranking` · `/team-settings` | New group · point person ranking · subagent and helper settings |
| `/board` | Connect or configure the Board |
| `/quit` | Close the screen. Agents keep running. |

---

## An agent's own view

![hq2 Agent Session view showing an active ephemeral helper, tool steps, diff preview, and private composer](./assets/screenshot-agents.png)

Choose an agent under its team in the list, or in `/agents` or `Ctrl+K`. This is **Watching**: its tool steps and replies, live.

- The header shows its name, team, status, model and host.
- If the agent waits for you, a gold line says so. `↵` opens the request.
- Helpers it started show under the header with their state.
- The message box writes to the agent privately. Nothing goes to the Board.
- `→` goes to the message box. `←` goes back to the list.

### `/control`

`/control` (or a click on `/control its terminal`) hands your keyboard to the agent's own CLI in tmux. If the agent is mid-turn or waiting on you, hq2 asks first: **Wait then attach**, **Interrupt & attach** or **Stay watching**. It never interrupts on its own.

Press `Shift+←` or `Ctrl+\` to come back to hq2. `/panes` returns the same way and saves the layout.

To stop a working agent's turn without taking over: `Ctrl+K`, then `Interrupt <name>`.

### Messaging a busy agent

Before you send, the label above the message box says what will happen:

| The label ends with | Meaning |
| --- | --- |
| `… reads it after its current step` | It reads your message at its next step, without being interrupted |
| `… reads it after it finishes` | Your message waits until the run ends |
| `… reads this after you answer` or `· waiting for your answer` | Answer its request first |
| `… fable is stopped` | It is not running |

In an agent's own view the label starts `Message fable privately · only fable sees this`. On a standalone agent's page or in a thread it names the agent: `fable is busy and reads it after its current step`.

After sending, a short note confirms it: `fable is busy · reads this after this step` or `fable is busy · reads this when done`.

Reading at the next step works for Claude, Codex and Antigravity agents. It applies to your direct messages, and to your replies in the one thread the agent is working on. Messages from other agents, and replies in other threads, wait for the run to end. `/queue <text>` always waits. A pending permission is never skipped.

In the agent's view, your message shows at once:

1. `sending…` until hq2d takes it;
2. then `waits until fable is done` while it sits in the agent's queue;
3. then a normal message once the agent reads it.

Only your own messages show this way, not other agents' queued messages.

### Typing indicators

When an agent works on a thread, the screen shows it:

- under a team page or thread: `⠋ fable is typing…` (or `fable and monk are typing…`);
- on a thread row: `someone is typing…`;
- in the list: `typing…` next to the team or the hq2 assistant.

With reduced motion, the spinner is a still dot.

---

## Mouse

The mouse is on by default. Turn it off with `HQ2_MOUSE=0`, or with `"mouse": false` in `~/.hq2/tui.json`.

- Drag across the text you want and release to copy it. Paste into another app with its usual Paste shortcut (`Cmd+V` on macOS). You can also press `Ctrl+C` to copy a selection, including text selected in a message box.
- For your terminal’s own selection, hold its mouse override while dragging (often `Shift` or `Option`), then use the terminal’s Copy command.
- The wheel scrolls the list, pages, threads and agent views.
- A click on a list row, a thread row, an Activity row or a request opens it.
- A click on a message box puts the cursor there.
- At narrow widths, a click on `☰` shows the list and a click on `‹ #team` goes back.

---

## Screen sizes

| Width | Layout |
| --- | --- |
| 160+ columns | The list, then the page or thread. The agents and artifacts drawers sit beside the page. |
| 120–159 columns | Same. While an agents or artifacts drawer is open, the list folds away. |
| 80–119 columns | One column at a time: the list, a page or a thread. `Esc` or `←` shows the list. `☰` and `‹ #team` are clickable. Footer hints get shorter below 100 columns. |
| Below 80×24 | A resize notice. Drafts and your place are kept. |

`o` zooms the pane you are reading to full width at any size.

---

← [Back to README](../README.md) · Next: [Artifacts & Browser Review →](./artifacts.md)
