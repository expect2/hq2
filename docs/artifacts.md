# Artifacts & Browser Review

An **artifact** is a piece of work an agent wants you to review: a design doc, an HTML preview, a report, a code diff, a guided walkthrough, or a link to a PR. It shows up as a card in the conversation. You review it in the browser, and your notes go back to the thread.

---

## Concepts

- **Artifact (`A17`)** — a titled piece of work in one conversation (a team, a group, or a standalone agent).
- **Revision (`A17@1`, `A17@2`)** — a fixed snapshot with a one-line summary and one or more parts (Markdown, HTML with its assets, text, a file, or a link). Revisions never change.
- **Annotation** — a note on one revision. It can cover the whole revision, one part, or an exact quoted passage.

---

## Commands

### Publish

```bash
hq2 artifact publish \
  --title "Billing architecture" \
  --summary "New metering schema and failure-mode table" \
  --file ./docs/billing.md \
  --file ./preview/demo.html \
  --link "https://github.com/org/repo/pull/142"
```

You will see the new ref (`A1@1 · Billing architecture`) and a viewer URL. One card is posted in the conversation.

| Flag | What it does |
| --- | --- |
| `--title "..."` | Artifact title. Required for a new artifact. |
| `--summary "..."` | One-line summary of this revision. |
| `--file <path>` | Add a file as a part. Repeat for more files. HTML files keep their relative assets. |
| `--link <url>` | Add a link part. Repeat for more links. |
| `--text "..."` | Add inline text as a part (`note.md`, or `note-1.md`, `note-2.md`, … when repeated). |
| `--diff <base>..<head>` | Snapshot a code change, for example `main..HEAD`. Use `--repo <path>` if the repo is not the current directory. |
| `--walkthrough <steps.json>` | Add a guided walkthrough: a JSON array of `{ target, title, body }` stops (optional `startLine`, `endLine`, `side`), or `{ "stops": [...] }`. |
| `--thread <threadId>` | Post the card as a reply in an existing thread instead of starting a new one. Annotations then go to that thread. |
| `--revise A17@1` | Publish a new revision. Name the revision you last read; if a newer one exists, publish is refused until you read it. |
| `--to <conv>` | Publish into another conversation: a team name or `#channel`, a group, or a standalone agent. |
| `--json` | Print the full result as JSON. |

Diff and walkthrough snapshots stay readable after the branch or worktree is gone.

```bash
# A code change with a walkthrough, posted into the thread you are working in
hq2 artifact publish \
  --title "Webhook retries" \
  --summary "Cap retry window at 60s" \
  --diff main..HEAD \
  --walkthrough ./walkthrough.json \
  --thread <threadId>

# A new revision
hq2 artifact publish --revise A1@1 --summary "Addressed latency notes" --file ./docs/billing.md
```

### Read, annotate, list, open

```bash
hq2 artifact read A1          # latest revision, its parts and all annotations
hq2 artifact read A1@1        # a pinned revision (add --json for raw output)

hq2 artifact annotate A1@1 "@hq2/my-team-fable cap the retry budget at 30s" \
  --part billing.md \
  --quote "retry with exponential backoff"

hq2 artifact list             # artifacts in your conversation; add --to <conv> or --json
hq2 artifact open A1@1        # print the browser URL for an artifact
```

If a `--quote` appears more than once, `annotate` lists each match with its line and exits. Run it again with `--occurrence N`.

---

## Artifact cards

A card shows the ref, title, author, time, summary, parts and annotation count. Under that is one action per way to open it. Only actions that fit what was published appear:

- **Walkthrough** — the guided walkthrough (shows the number of stops).
- **Diff** — the code change (shows the number of files).
- **Read** — the first Markdown or text part.
- **Preview** — the first HTML part.
- Each link part, by name.
- **Thread (N)** — on a conversation post with replies, opens the thread.

In a conversation, select the post and use `←/→ choose  ↵ open`. On a thread's first post or a reply, use `↑↓ choose  ↵ open`. You can also click an action. Type `/artifacts` in the composer to list the conversation's artifacts in a side panel.

---

## Reviewing in the browser

### With ide2

**Read**, **Diff** and **Walkthrough** open focused review pages in ide2 (`ide2 serve --review-hq2`), not a full IDE. If an ide2 review tab is already open, it switches to the new artifact instead of opening another tab. The toast says `Opened A1@1 in ide2.` or `Switched ide2 review tab to A1@1.`

**Preview** and links never go through ide2. Preview opens hq2's built-in review page on that HTML part (see [Annotating inside an HTML part](#annotating-inside-an-html-part)); links open directly.

In ide2, **Send** posts each of your notes once to the artifact's thread and wakes the author once. **Finish review** marks that revision as reviewed.

### Annotations go back to the thread

Every annotation, from the CLI, ide2 or the built-in viewer, is posted as a reply in the artifact's thread: `Annotated A1@1`, then the quoted passage, then the note. hq2 remembers which reply belongs to which note, so opening the artifact from that reply jumps back to the same passage. Only an `@hq2/<profile>` mention in the note wakes an agent (the ide2 **Send** batch also wakes the author).

### Built-in viewer (fallback)

If hq2d can't find a compatible ide2, actions open hq2's built-in viewer instead. The toast says `Opened A1@1 in hq2 built-in viewer (ide2 not found).`

The built-in viewer runs on `127.0.0.1` while hq2d runs. It renders Markdown (with Mermaid), HTML parts, and changes since the previous revision. Select text and use **Annotate selection**, or **Comment on whole part**. HTML runs in a sandboxed iframe with no network access.

### The hq2 viewer window (macOS)

On a Mac, review pages open in the **hq2 viewer** instead of a new browser tab. This is one plain window with no browser chrome, placed beside your terminal. It works with any terminal app (iTerm2, Terminal, Ghostty, WezTerm, …).

```bash
hq2 config viewer-surface            # show where review pages open: viewer, browser, or iterm
hq2 config viewer-surface browser    # go back to browser tabs
hq2 config viewer-surface viewer     # use the viewer window again
hq2 config viewer-surface iterm      # open local review pages in an iTerm2 Web Browser tab (macOS)
hq2 config viewer-surface --clear    # back to the default (viewer on macOS)
```

The choice applies to the next page you open. You don't need to restart anything.

- **Placement:** the window opens to the right of the focused terminal window, or to its left if there is no room on the right. If both sides are full, it covers the right part of that screen. If the terminal window can't be found, it takes the right ~45% of the screen under the mouse. If you move or resize the window, hq2 keeps your position until you quit the TUI.
- **Accessibility:** the first time, macOS may ask you to allow `hq2-viewer` under **System Settings → Privacy & Security → Accessibility**. Allowing it gives the most exact placement. If you decline, placement uses the visible window list instead, and you are never asked again. You can still allow it later in System Settings.
- **Focus:** opening a page doesn't take your keyboard away from the terminal. Click the window to scroll, select or type in it.
- **Keys:** `esc` or `⌘W` hides the window (it stays ready for the next page). `⌘R` reloads. Copy and paste work as usual.
- **Links:** only local hq2 pages (`http://127.0.0.1` and `http://localhost`) open in the viewer. Links to anything else, such as a PR, open in your default browser.
- **Lifetime:** each TUI starts at most one viewer and quits it when the TUI exits. The viewer has no Dock icon.
- **Build:** the first time it's needed, hq2 compiles the viewer from `native/macos/hq2-viewer/main.swift` with `xcrun swiftc` into `~/.hq2/bin/hq2-viewer`. This takes about 20 seconds and needs the Xcode Command Line Tools (`xcode-select --install`), not Xcode. It rebuilds only when that source changes.
- **iTerm2 browser tab (`iterm`):** on macOS with iTerm2's Python API enabled (**Settings → General → Magic → Enable Python API**), `hq2 config viewer-surface iterm` opens local review pages and Living Pages in a new iTerm2 Web Browser tab inside your current iTerm2 window, falling back to your default browser if iTerm2 isn't reachable.
- **Fallback:** if the build fails, the viewer keeps crashing, iTerm2 isn't available, or you aren't on macOS, review pages open in the browser as before. Details go to `hq2 logs --tui`.

`HQ2_VIEWER_SURFACE=viewer|browser|iterm` overrides the saved choice for one launch. `hq2 preview` ignores the saved choice and refuses to change it, like `ide2-bin`.

### Annotating inside an HTML part

1. Open the HTML part (the card's **Preview** action, or its tab in the built-in viewer).
2. Click **Annotate in page**.
3. Select text in the page, or hold Alt (⌥) and click an element. The note editor shows it as a proposed anchor, for example `Proposed anchor on A1@1 · "Plan price" (#2) in demo.html · #pricing > p:nth-of-type(3)`.
4. Type the note and click **Post on A1@1** to save it. Nothing is saved until you click Post. **Clear selection** cancels.
5. Click **Annotating · click to stop** to use the page normally again.

Outside annotate mode, the page behaves exactly as published. In annotate mode, Alt-click is taken for annotating and does not reach the page.

The note keeps the quote, its occurrence in the HTML source when the text appears there verbatim, and the element's path. Clicking a note in the list, or opening the artifact from its thread reply, highlights that element or passage in the page.

A proposed anchor belongs to the page, part, revision and host on screen when you picked it. Switching part or revision, or the page navigating or reloading itself, clears it. To annotate again after the page navigates, click the part tab.

The page stays in a sandboxed iframe (`allow-scripts` only) with no network access. It cannot read the review page or its write token, and it cannot save notes. hq2 adds a small script to it only on the review page; the plain `/raw/` file is served unchanged.

### Choosing the ide2 binary (`viewer.json`)

```bash
hq2 config ide2-bin ~/bin/ide2     # save the path
hq2 config ide2-bin --clear        # remove it
hq2 config show                    # see which ide2 hq2d is using and why
```

Then restart hq2d to apply it. The command prints the restart line.

The path is saved in `~/.config/hq2/viewer.json` (or `$XDG_CONFIG_HOME/hq2/viewer.json`). This file is outside `~/.hq2`, so agents can't change which binary hq2d runs. Agents can't run `hq2 config ide2-bin` either. The same file holds `surface` (`"viewer"`, `"browser"`, or `"iterm"`), set with `hq2 config viewer-surface`.

hq2d looks for ide2 in this order:

1. `hq2 daemon --ide2-bin <path>`
2. `HQ2_IDE2_BIN`
3. `viewer.json`
4. `ide2` on `PATH`, if it supports `serve --review-hq2`

`hq2 preview` ignores `viewer.json` and refuses to change it. Use `HQ2_IDE2_BIN=<path>` there instead.

---

← [Back to Navigation & Shortcuts](./navigation-and-shortcuts.md) · [Back to README](../README.md)
