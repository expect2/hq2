# hq2 redesign — specification (revision 6)

2026-12-06. Consensus of fable, astra and neon. Revision 3 applies Meir's ten review comments (Board message 390), the team's findings on them, his decision on groups (411) and the point person (417).

Marks: **[Meir n]** decided by Meir in Board message n · unmarked statements are agreed by the team · **[Open]** needs Meir (section 11).

Approved for implementation on 2026-12-06 (Board message 439), in a new worktree. The existing hq2 stays usable until the new version is verified.

---

## 1. The product

**Today** hq2 is three tools side by side: a list of agent sessions, a Slack-like Board, and an Assistant tab.

**After** it is one chat application for working with teams of agents, in two tiers:

1. **The conversation.** You read and write to a team or to a standalone agent. Agents post what you and the team should know. This is where you spend your time. **[Meir 322, 338]**
2. **The agent's own chat.** Exactly what the agent's CLI shows, with control, for when you want to look closer or take over. **[Meir 322]**

Four rules shape the rest:

- **Known patterns.** Slack and Discord for conversations and notifications; tmux for split panes; the agent CLIs for sessions; a browser page for reading and reviewing work. **[Meir 322]**
- **Reuse before build.** Use an existing library or component wherever one exists (section 5). **[Meir 390]**
- **Small.** Nine concepts, four artifact commands, one way to do each thing. **[Meir 348, 372]**
- **Finished.** Calm, fast and consistent enough to sit beside Amp, Orca and Rex. **[Meir 372]**

**One morning.** You open hq2 and are back in #payments where you left it. Wayne has posted a result with a card for his change. You open it; it appears in your browser, you select one sentence and comment on it, and return to the reply you were writing. Activity shows a command waiting in Exports; you review the machine and the full command and leave it pending. Back in Payments you open the team's panes to watch Wayne and Herbie side by side. Both keep working. Only **Take control** gives your keyboard to Wayne's real CLI.

---

## 2. Concepts

| Concept | Meaning |
|---|---|
| **Conversation** | A chronological stream of posts with one message box. Owned by a team, a standalone agent, a group, or hq2 (the assistant). The same in every case. **[Meir 390]** |
| **Point person** | The one agent in a team or group who answers when you address nobody. **[Meir 417]** |
| **Group** | A conversation you make from existing agents and teams, for as long as you need it, and remove when you are done. **[Meir 411]** |
| **Post** | One message, with author and time. It may carry an artifact card or be a request. |
| **Thread** | The replies under one post. May include a guest (section 3.3). |
| **Request** | A post waiting for you: a question, a decision, or a permission. "Awaiting" until you answer, allow or deny. |
| **Artifact** | Work an agent deliberately publishes for others to reopen, review and revise (section 7). |
| **Session** | One agent's own chat. Two states: *watching* and *in the harness*. |
| **Panes** | A team's sessions side by side, in a layout you arrange. One saved per team. |

Deliberately absent: direct messages **[Meir 348]**; a home dashboard; a separate decisions queue **[Meir 390]**; artifact kinds and approval states; read and type modes; a document reader in the terminal **[Meir 390]**; an agent shown beside the conversation **[Meir 390]**; any imitation of an agent's CLI.

---

## 3. Screens

### 3.1 Conversation (the main screen)

```
 hq2                   │ # payments                                              Agents (3)   Panes   Artifacts (4)
                       │ ───────────────────────────────────────────────────────────────────────────────────────────────
 Activity       ▲ 2  5 │  Ella  08:22
 hq2               ▲ 1 │  @you Can we tell the team the fix is ready? The webhook still needs a regression test.
                       │  ▲ awaiting your answer · 18m    Answer                                            3 replies ▸
 TEAMS                 │
 # payments        ▲ 2 │  Wayne  08:41
 # exports         ▲ 1 │  Retries now respect the backoff. 5 tests passed, none skipped. @you please review.
 # web-e2e           3 │    A17@2  Webhook retry change                                             Wayne · 08:41
 # sync             41 │    Retries wait for the provider's Retry-After, then back off from 5 s to 60 s.
 # docs                │    walkthrough.md · preview.html · PR #142                               2 annotations
                       │    Open in browser ↗                                                        12 replies ▸
 STANDALONE            │
 ● Parker              │  Wayne  08:44
 ○ Evans               │  Wants to run   pnpm db:migrate --env staging
 ▪ Rollins             │  ▲ awaiting your permission · 1m    Review
 Settings              │
 ● 2 machines · 6 live │ ───────────────────────────────────────────────────────────────────────────────────────────────
                       │  Message #payments
                       │  ▏
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Enter send   Tab next region   Ctrl+K jump to…   / commands   Esc back
```

- **Sidebar** (22–24 columns), fixed order, never reorders: Activity, hq2, Teams, Groups when you have any, Standalone **[Meir 390]**; Settings and a machine status line at the bottom. A team shows a gold count when requests await you, else a plain unread count. A standalone agent shows a presence dot.
- **Header:** the name and three doors. **Agents (n)** lists the team's agents. **Panes** goes straight to the team's split panes. **Artifacts (n)** lists published work. A standalone agent has **Open session** and Artifacts.
- **From a post to its agent:** selecting an author's name opens that agent's session. With Agents and Panes in the header, this is the quick way from a conversation to one agent or to all of them. **[Meir 390]**
- **Posts:** author, time, text; a role only when the team's cooperation model assigns one. Consecutive posts by one author within two minutes share a header, as in Slack.
- **Thread link** under a post that has replies.
- **Artifact card:** reference, title, author and time, summary, parts, annotation count, and **Open in browser**.
- **Request:** author and time, its state in gold, and one action: **Answer** for a question or decision, **Review** for a permission. A command is never approved from the stream.
- **Message box:** always visible, always labelled with where the message goes, in text strong enough to read at a glance; `@` and `/` complete as you type.

**First screen.** The conversation you were last in. If there is none: Activity when something awaits you, else the first team or standalone agent, else an empty workspace offering New team, New agent and Connect Board.

**Existing history.** The Board's current long threads appear as posts with their replies. Nothing is migrated.

**A standalone agent's conversation is the same thing** with one member: the same posts, threads, requests, cards and message box; the agent is the implied addressee. With no Board it is kept on your machine and marked as local; connecting a Board later never publishes earlier local work by itself. **[Meir 390]**

### 3.2 Thread

Beside the conversation (full width at 80 columns): the parent post, the replies, a message box labelled "Reply in thread · #payments", and "also send to #payments". Closing returns to the same post and draft.

### 3.3 Guests in a thread

Mentioning an agent from outside the team, or `@hq2`, invites it into that thread. **[Meir 390: proposal to confirm, section 11]**

- Completion shows who it is and where it comes from, and the message box says "Invite Parker to this thread" before you send. A mention never adds someone by accident.
- The guest reads the thread and replies there. The thread's participants show "Parker · guest" with **Remove**.
- Remove stops deliveries to the guest for that thread, keeps its answers, and leaves its own session and team untouched. A new invitation brings it back.
- A mention in a new top-level post makes that post the thread the guest joins. The team's roster never changes.
- A guest is for one question in one thread. For several agents working together across topics, make a group (3.4).

### 3.4 Groups

A group is a conversation whose members you pick from agents and teams that already exist. **[Meir 390, 411]**

- **New group** (from `Ctrl+K` or the sidebar): give it a name, pick members, done. Picking a team adds its agents. It appears in the sidebar under **Groups**, a section shown only when you have one.
- It is an ordinary conversation: the same posts, threads, requests, artifact cards and message box. Members are addressed the same way as in a team: a mention reaches that agent, `@all` reaches each member once, even one who was added both alone and through a team. Its header shows **Participants (n)**, **Panes**, **Artifacts (n)** and **Remove**.
- **Remove group** is one action in the group's header, with a confirmation in which nothing is selected for you. It takes the group out of hq2 and stops delivering its messages, including any that were queued. The agents, their teams and their own sessions are untouched, and artifacts published in the group stay readable by those who had them.
- There is no other life cycle: no expiry, no archive, no states. Members can be added or dropped while it exists.
- A team's conversation can never be removed. The daemon refuses it, not only the screen.

### 3.5 The point person

Every team and group has one **point person**: the agent who answers when you address nobody. **[Meir 417, 426]**

- **One rule for your posts and your thread replies.** No mention: the point person only. A mention: exactly those agents. `@all`: each member once. This replaces today's behaviour, where an unaddressed post reaches nobody and an unaddressed thread reply reaches everyone who ever posted in that thread.
- **Who it is.** Always someone already in the conversation; hq2 only where it is one of the participants. A guest in a thread answers when it is mentioned there; being present never makes it the point person, of the thread or of the conversation. The point person is the same for a conversation's posts and its threads. **[Meir 426]**
- **How the default is chosen.** By the agents' models, from a ranking kept in Settings. First the family: Claude before Gemini before Astra. Within a family, the smaller model, then the lower thinking level. **[Meir 426, 433]** That is the default. One panel in Settings, "Point person", lets you reorder what it ranks by (family, model size, thinking level) and the order of the families, and shows who that would pick on the current roster before you save. A point person you set by hand, and messages already queued, keep their targets. **[Meir 436]** Each agent is ranked by the model it actually runs (the detected model, else the configured one) and its configured thinking level, matched against a small table of known model names; which CLI hosts it does not decide its family; one whose model is not in the table ranks last, and is never treated as small. Ties go to the earlier member. The ranking picks the first point person and any replacement; it never switches who answers while you are typing. The choice stays the same until you change it, in one action from the agents list, and you can pick someone else when a team or group is created.
- If the point person is stopped or leaves, the next in the ranking takes over and the message box says so before your next send. A message already queued stays bound to the agent shown when you sent it; if that agent is gone, you are told it was not delivered.
- Where hq2 is a participant and holds the role, it needs the conversation and thread passed to it so its reply lands there; it has one shared session today, so its answer may wait.
- **You always see who will receive the message, before you send.** The agents list marks the point person. With no mention the message box reads "Message #payments · Ella answers unless you @mention someone"; as you type `@wayne` or `@all` it changes to "→ Wayne" or "→ everyone". The same in a thread. Where space is short it reads "Message #payments · → Ella".
- **What it does.** It answers briefly, in the thread where you asked, from what the conversation already holds and what was published there, with a link; if the record stops at a proposal it says so; if someone else has to answer, it mentions them. It never draws on a private session instruction.
- **If it is busy** the message box says "Queued for Ella" and the message is delivered once.
- Answers to a request still go to the agent that raised it, and one agent's reply never wakes another by this rule.
- A standalone agent is its own point person.

### 3.6 Activity

```
 Activity                                                    newest first · select to jump to the message
 AWAITING YOUR RESPONSE
 Permission  Wayne · # payments     pnpm db:migrate --env staging                      1m   ▲ awaiting
 Question    Ella · # payments      Can we tell the team the fix is ready?            18m   ▲ awaiting
 Permission  Trane · # exports      pnpm db:reset --env staging                       10h   ▲ awaiting
 FOR YOU
 Review      Wayne · # payments     asked you to review A17@2                          5m   ● unread
 Mention     Monk · # web-e2e       @you nightly is green four runs in a row           9m   ● unread
 Mention     Sunra · # exports      @you rerun plan is in A9@1                         2h     read
```

The notifications panel **[Meir 326]**. "Unread" is yours; "awaiting" belongs to the request. Opening a "For you" row marks it read. An awaiting row has no dismiss: it leaves only when the request is answered, allowed, denied or withdrawn, here or elsewhere. Empty: "All clear. Nothing is waiting for you."

### 3.7 Reviewing a request

**Review** opens the same view from the conversation, Activity or a session: agent, machine, working directory, the full command (scrollable), the reason if given, and exactly the choices that agent's CLI offers, plus **Leave pending**.

- No choice has focus on arrival; answering takes a deliberate move and `Enter`.
- The request's identity (machine, session, request) is fixed when the view opens. If it was answered or withdrawn meanwhile the view says so; nothing is ever sent to a different request.
- "Allowed" means authorised. Whether the command ran, and how it ended, is reported separately.
- **Answer** on a question or decision opens the message box labelled "Answer Ella's question"; sending it settles the request. An ordinary reply does not.

### 3.8 Agents list

Opened by **Agents (n)**: one row per agent with presence, machine, what it is doing now, and **Open session**. No message box here **[Meir 348]**.

### 3.9 Panes

A team's sessions side by side **[Meir 230, 338]**, arranged by tmux and not by code of ours **[Meir 390]**. hq2 already requires tmux and already hands it the terminal for Take control.

- **Panes** opens a tmux window with one pane for each agent you chose.
- **Layouts** are tmux's own: side by side, stacked, tiled, one main pane with a stack. They are offered in tmux's built-in menu; resize, swap and zoom are tmux's, by key and, when the mouse is on, by dragging.
- The arrangement is tmux's layout string, saved per team together with the machine and session of each pane, so a reopened pane can never show a different agent. A new agent is added without disturbing it.
- Each pane runs `hq2 watch <agent>`, the same watching view as 3.10, whatever the agent is running in and whichever machine it is on. Showing a pane never attaches to an agent's own terminal, so nobody already attached is pushed out and no agent leaves the mode it runs in. Only **Take control** does that handoff.
- One line at the top names the team and the key that returns to the conversation.
- What hq2 writes: opening the window, the `hq2 watch` view, saving and restoring the layout. Nothing else.
- 80 columns: your chosen split is kept when the names and activity lines still fit (two panes do); otherwise one pane at a time.

Inside Panes the keys are tmux's, with its usual prefix enabled for the panes window only; an agent's own terminal still receives every key untouched, as today. That is the known pattern for people who use tmux; the menu and the mouse cover everyone else.

Cost, measured on a test fixture: six viewers in six panes use about 244 MiB in total (about 41 MiB each) against 62 MiB for one program drawing all six, and appear in about 0.2 seconds either way. Every viewer is closed when you leave the panes.

This is proved before it is built on: a real viewer for an agent on each machine, with someone already attached to one agent's terminal, measuring memory and start-up for a whole team over a long session. If the proof fails, the fallback is panes inside the hq2 screen, laid out by OpenTUI with a small split-tree package for the arrangement.

### 3.10 Session, watching (tier 2)

hq2's live view of the agent's session: your messages, the agent's text, tool calls and their state, in the style of the agent CLIs. Message box "Message Wayne"; mid-turn it queues and says so. **Interrupt** and **Take control** are explicit actions.

What you type here reaches that session only: not posted, not quoted, not traced anywhere **[Meir 348]**. It is sent as session input, never through `hq2 send`, which mirrors to the Board.

### 3.11 Session, in the harness (tier 2)

**Take control** gives you the agent's real CLI, full screen, untouched. hq2 adds one line at the top: the agent, its CLI, and `Ctrl+\` to return. Mid-turn it names the agent and offers what hq2 already has: wait and then take control, interrupt and take control now, or queue a message and keep watching. Returning restores the screen, focus, post and draft you left.

### 3.12 Artifacts open in the browser

**Open in browser** on a card shows the artifact in a page served by the hq2 daemon on your own machine. There is no document reader in the terminal. **[Meir 390]**

- The page: title, author, revision switcher, parts. Markdown is rendered with diagrams and highlighted code; an HTML part is shown in a sandboxed frame; links go to the pull request or run.
- **Annotate** by selecting text and typing, as in ide2. An HTML part takes comments on the whole part.
- An annotation is saved on the revision you were reading and appears as a reply in the card's thread in the terminal. Replies to it show in both places.
- A later revision shows notes made on an earlier one, labelled "on @1" with a link back. A note never moves from the text it was made on.
- An artifact made on another machine opens the same way, and still opens after its author's checkout is gone.

### 3.13 hq2, the assistant

Second in the sidebar: a conversation between you and hq2. In a team's thread it is a guest like any other (3.3), and it can be a member of a group: `@hq2` asks it there, and its answer is posted there. Its own requests are ordinary requests. **[Name: Meir 230]**

### 3.14 Widths

| Width | Normal | A side panel open (thread, agents, artifacts list) |
|---|---|---|
| 160×45 | Sidebar 24 · conversation | Sidebar 24 · conversation 84 · panel 50 |
| 120×32 | Sidebar 22 · conversation 97 | Sidebar folds · conversation 62 · panel 57 |
| 80×24 | One column; sidebar behind a menu; a gold count in the header when requests await | The panel replaces the conversation, with a way back |
| smaller | A plain notice asking for a larger terminal; drafts and selection are kept | |

Column counts are examples; spare cells go to the conversation. One side panel at a time. A folded sidebar is shown by tabbing to it or by "Show sidebar" in `Ctrl+K`. A state is never shown by colour alone.

---

## 4. Interaction

1. **Typing always goes to a message box.** One region owns the keyboard at a time and is marked. Entering a conversation, thread or session puts you in its message box. The agents list has none; a request review opens on its summary with no choice selected. Going back restores the focus you had.
2. **No action on a plain letter key.** Letters are text.
3. **Focus and scroll never move by themselves.** New posts below the view show a small "3 new · End" marker.
4. **A button is pressed on purpose:** focused first, then `Enter`. `Enter` in a message box only sends.
5. **Drafts are never lost and never move.** A draft belongs to the exact destination it was started for and returns with its caret and reading position.
6. **One truthful receipt per action,** at the place it applies, only after the backend confirms. A failure keeps the draft and says what happened. A retry never posts twice. If the Board disconnects, confirmed content and drafts stay and the state is shown.
7. **Replies stay where they were written** unless you also send them to the conversation.
8. **Nothing but an explicit answer grants a permission.**

| Key | Does |
|---|---|
| `Ctrl+K` | Jump to a conversation, agent, artifact, Settings, Help, a plugin view, New team or New agent. Handled before the message box sees it; `Ctrl+O` becomes an alias |
| `Tab` / `Shift+Tab` | Next / previous region |
| arrows, `Home` `End` | Move within the focused list or set of buttons |
| `PgUp` / `PgDn` | Scroll the posts even while the message box has focus |
| `Enter` | Send, or press the focused item |
| `Shift+Enter` / `Ctrl+J` | New line in the message box (as today) |
| `Esc` | Close a panel or go back. Never discards a draft or answers a request |
| `/` at the start | Commands: `/panes`, `/control`, `/activity`, `/artifacts`, `/settings`, `/help`, `/quit` |
| `Ctrl+F`, `Ctrl+Y` | In the posts region: search, filter, copy (as the reader does today) |
| `Ctrl+\` | Leave an agent's CLI or the panes (as today). The only key hq2 keeps there |
| `Ctrl+C` | On an empty message box, quit; agents keep running. With text in the box it only says how to quit |

---

## 5. Reuse, and look and feel

**What is reused, and from where** **[Meir 390]**

| Part | Reused from |
|---|---|
| Conversations, posts, threads, mentions | The Board, as today |
| Scrolling stream, text input, lists and tabs, Markdown, code and diffs | OpenTUI's own components, already installed: ScrollBox, Textarea, Select, TabSelect, Markdown, Code, Diff |
| One picker for jump, commands and settings; one message box used everywhere; corner notices that never take focus; tool calls as quiet one-liners | OpenCode's patterns (`dialog-select`, `prompt`, `toast`), our reference because it is built on OpenTUI like hq2 |
| Key hints, dialogs, footer, palette, themes, settings and plugin screens | hq2's own, in `src/tui/` |
| Arranging panes | tmux |
| Take control | The daemon's existing handoff |
| Artifact page, annotation by selection | ide2's Markdown viewer and annotation anchor |

A new component is written only when none of these has one, and that is stated in the pull request.

**Design system** (all from the theme tokens, never literal colours; `AGENTS.md` invariant 1)

| Layer | Used for |
|---|---|
| Ground (pure black, every theme) | The conversation, a session |
| Pane | Sidebar, side panels, the footer |
| Elevated | Cards, the focused message box, dialogs |
| Selection | The current sidebar row, the focused item |
| Text: ink → dim → muted → faint | Names and titles → body → times and metadata → dividers |

Mint only for live, working or confirmed success. Gold only for what needs you. Coral only for errors and destructive choices. The focus colour for the focus marker, links, mentions, references and actions. No tinted backgrounds. Colour is always paired with a word or a shape.

**Rules**

1. **Surfaces, not boxes.** Cards and panels are a raised surface; no drawn frames in the stream. Dialogs keep their single titled frame.
2. **Air.** One blank row between posts; grouped posts sit tight; nothing touches an edge.
3. **One line of chrome at the top, one at the bottom.**
4. **Motion only when it informs:** a pulse on a working dot, text streaming in. Still when reduced motion is set.
5. **Instant.** A key press shows in the next frame. A send appears at once as pending, then confirmed.
6. **Words.** Plain, short, one word per thing. Times relative under an hour, clock time after. Text is cut at a word with an ellipsis, and wraps inside cards and dialogs.
7. **Truthful marks.** "Passed" only with a recorded test result for that revision.
8. **Empty states** say what to do next in one sentence.

Restraint is taken from Amp, Orca and Rex: near-monochrome, rows led by the work, almost no chrome. Every screen is judged from rendered screenshots at 80, 120 and 160 columns, before and after.

---

## 6. What agents post

One piece of guidance in the shared `hq2` skill and tool descriptions that every agent receives, the same for every cooperation model. It is not part of the templates. **[Meir 390]**

It follows Slack's own guidance on threads (slack.com/help/articles/115000769927):

> Start a post for a new topic. Reply in the existing thread when you continue that topic, including progress, questions and results. Answer where you were asked. If what a thread concluded matters to others in the conversation, post a short summary there with a link back.

The tools enforce what words cannot: a reply tool that takes the thread, a post tool that starts one. Publishing an artifact has its own tool (section 7).

---

## 7. Artifacts

Work an agent deliberately publishes, that others can reopen, review and revise. A message says something happened; an artifact is the thing. A single file diff is evidence inside one. You do not write artifacts; you annotate them, and so do agents **[Meir 348]**.

| Thing | Holds |
|---|---|
| Artifact | reference (`A17`), title, author, home conversation |
| Revision | number, time, required plain summary, ordered parts; fixed once published |
| Part | text, a file, or a link (a pull request at a named commit, a test run) |
| Annotation | author, time, the revision, optionally a part and the selected passage with its surrounding context, text |

No kinds, no approval states, no resolved flag. A reply to an annotation is an ordinary thread reply.

```
hq2 artifact publish  --title "…" --summary "…" [--file <path>]… [--link <url>]… [--text "…"] [--to <conversation>] [--revise A17@1]
hq2 artifact read     A17[@1]
hq2 artifact annotate A17@1 "text" [--part <name>] [--quote "exact words"] [--occurrence N]
hq2 artifact list
```

- **publish** copies every part, returns `A17@1`, and posts one card in the author's current conversation, or the one named with `--to` when that is ambiguous. `--revise A17@1` publishes `A17@2` on the same card; a stale base is refused with the current reference. A retry never makes a second card. A local file an HTML page needs and cannot find is refused by name.
- **read** returns the exact reference opened, the parts and the annotations, including labelled ones from earlier revisions.
- **annotate** targets the artifact, a part, or a passage. In the browser the selection says exactly where. From the command line, a quote that occurs more than once returns numbered places and the agent repeats the command with `--occurrence N`. Only an `@mention` in an annotation asks someone to act.
- **list** shows the conversation's artifacts.

The instruction agents get: *post a message for an update; publish an artifact when someone can use or review the work itself; annotate when your feedback should travel with the work.*

**Where it lives.** The daemon keeps the published copies and their annotations in one folder under its data root, next to the state and streams already there. With a Board, its attachments carry the parts between machines and that folder is a local copy; with none, it is the store. Neither you nor an agent handles it directly. It exists so the page on your machine can open work made elsewhere, and so a standalone agent with no Board can publish. **[Answer to Meir 390]**

**Done when:** two reviewers, two revisions, one phrase that occurs twice; each reviewer reopens exactly what they annotated, and the author sees both notes on the latest revision.

---

## 8. How it maps onto hq2 today

| This spec | Exists today | Change |
|---|---|---|
| Conversation, posts, threads | Board channel `#hq/<team>`, posts and replies (`src/daemon/board-router.ts`) | Show a channel as posts with threads |
| Standalone conversation with no Board | Nothing | A local store of posts with the same shape, dispatching to the existing session |
| Groups | Nothing. `team.remove` removes the member sessions (`src/daemon/index.ts:2616`), so it must not be reused | A group has its own identity and its own channel, separate from team channels. Deliveries are checked against its current members on every machine before the general mention rules. Removal is by group identity; afterwards late messages on its channel stay out of Activity and the sidebar, and a new group with the same name starts clean |
| Who a message from the user reaches | No mention in a new post wakes nobody; no mention in a thread wakes every earlier participant, and so does a mention of one agent (`board-router.ts`, `evaluateWakeups`) | One decision per message: point person, the mentioned agents, or everyone |
| Waking an agent with `@`; guests | The router already wakes an outside profile on a mention and earlier participants on later replies (`board-router.ts:1076–1112`) | Remove must stop those deliveries for that thread, across restarts |
| Requests | Harness permission prompts; `hq2 decision` posting to `#decisions` | Questions and decisions are raised in the conversation and listed in Activity; `#decisions` is retired as a place to visit, its threads stay reachable **[Meir 390]** |
| Session, watching | Protocol-mode stream view | Restyle; route its message box to session input; also available as `hq2 watch` |
| Take control | Attach handoff (`src/daemon/index.ts:2657–2708`); the session returns to stream mode on the next message after you leave (`:2815–2826`) | One explicit action; daemon reused as is |
| Panes | tmux, already required | Open a window, save and restore its layout |
| Artifacts | Board attachments; the `hq2` CLI | Four commands, the daemon's folder, a card, a page served by the daemon |
| Posting guidance | The `hq2` skill | One paragraph and two tools |
| Assistant | Its own tab | A conversation |

Unchanged: agents run their own CLIs in tmux; no automatic worktrees; themes, tokens and plugins.

---

## 9. Build and verification order

Ours to choose **[Meir 390]**; Meir reviews when all of it is done.

1. Conversations: sidebar, team and standalone conversations, threads, message box, keys, drafts, posting guidance.
2. Activity and request review.
3. Sessions: agents list, watching, take control, panes.
4. Artifacts: the four commands, the folder, the card, the browser page.
5. The point person, guests in a thread, and groups.

The checks in section 10 that apply to a phase are run at that phase; the full set is run after the last.

---

## 10. Acceptance

Run by someone who has never seen the app, with no help text, in isolated terminals at 80×24 and 120×32, with a layout check at 160×45 and a keyboard-only pass. For each task: a replay of the keys, the first wrong turn, any misrouted input or lost state. Screens are compared before and after as images. Meir drives the same tasks himself at the end.

| Scenario | Passes when |
|---|---|
| First visit and return | Says who will receive a message before sending, in a team conversation, a thread, a standalone conversation, hq2 and a session. Starts a draft, opens an artifact in the browser, returns to the same post, caret and draft. |
| Permission during a draft | Two similar requests from two machines arrive while typing. Focus does not move. Reviews both, answers only the intended one, one receipt, draft intact. |
| A night away | Activity alone shows what awaits; reading everything leaves every unanswered request listed. |
| Two revisions, two reviewers, a repeated phrase | Section 7's test, with one reviewer in the browser and one agent on the command line. |
| Work from the other machine; no Board | An artifact published on the remote machine opens in the local browser and takes an annotation, after its author's checkout is gone. A standalone agent with no Board publishes and is annotated the same way. |
| From a conversation to its agents | Reaches one agent's session, and the team's panes, in one action each; returns to the same post and draft. |
| Panes | Two agents side by side, one of them on the other machine and one with someone already attached to its terminal. Change the layout, resize, zoom. No turn is interrupted, no typed key reaches an agent, the other person stays attached. Leave and reopen: the layout is as it was, and the conversation draft is intact. Take control mid-turn and idle; return. |
| Direct instruction stays private | A message typed in a session reaches that session once and produces no Board post. |
| A group | Make a group from one team and one standalone agent. Send `@all`: each member receives it once. Mention one member on a new topic: only that one receives it. Remove the group while one member has a reply queued, then restart: the group stays gone, the queued message does not bring it back, and the team's own conversation and every agent's session still work. A team conversation offers no remove and the daemon refuses one. |
| The point person | In a thread where three agents have posted, ask a question with no mention: only the point person receives it and answers once, in that thread, with a link. Mention one agent: only that agent receives it. `@all`: each once. While the point person is busy the message shows as queued and is delivered once. The default is the highest-ranked member: a large Claude agent on high thinking is chosen over a small Gemini agent; between two Claude agents the smaller, then the one with less thinking. Move Gemini above Claude in Settings, save and relaunch: a new mixed group picks the Gemini agent, and one set by hand keeps its choice. With hq2 a member and point person of two groups, ask both at the same moment: each answer lands in its own thread. |
| A guest | Invite an outside agent into a thread; it replies there; a follow-up is queued while it is busy; remove it; restart; the follow-up is not delivered; a new invitation and its other work still are. |
| Failure and competition | Failed upload, retried send, request answered elsewhere, two revisions from one base: no duplicates, no misrouted draft, no overwrite, no untrue success. |
| Visual audit | Pure black ground, no tinted backgrounds, nothing clipped at the three sizes, two-tone footer hints, no letter key acting while typing. |

---

## 11. For Meir

Settled by your review and applied: the Standalone label; panes by library (tmux); artifacts in the browser; posting guidance in the shared skill, by Slack's practice; no agent beside the conversation, with quick ways to the panes and to one agent; one conversation model for teams and standalone agents; `#decisions` retired; the build order is ours.

Also settled since: guests in a thread and groups (3.3, 3.4), with removal as the only life cycle **[Meir 411]**; the point person, always a participant, chosen by model with family first **[Meir 417, 426, 433]**; tmux for the panes, agreed by all three after measurement.

Approved for implementation **[Meir 439]**: neon implements in a new worktree; astra and fable review results and key decisions; the existing hq2 stays usable and switching between the two versions must be smooth.

---

## 12. Not doing

Direct messages. A home dashboard. A document reader in the terminal. Our own pane-layout code. Artifact kinds, statuses, approval flows. Notifications while you are away (worth its own proposal: two permissions waited 7.5 and 10.9 hours in the usage report). Any change to how agents run their CLIs.
