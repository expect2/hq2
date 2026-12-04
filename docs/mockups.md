# `hq2` — Minimal Pure-Black TUI Mockups (Complete 6-Screen Flow)

> [!TIP]
> You can also click through all 6 TUI screens interactively in [hq2-mockups.html](file://./assets/scratch/hq2-mockups.html).

*Note: these screenshots predate the current interface (slimmer header, single footer hint strip, rounded floating dialogs); the layout and keys described in the text are current.*

````carousel
![1. Agents & Live Terminal Preview](./assets/clean-tui-1.png)
**1. Main View — Agent Selected (`miles`):** Teams & standalone agents on the left (`local` + `ssh:mini`), live terminal preview of the highlighted agent on the right.
<!-- slide -->
![2. Permission Stop](./assets/clean-tui-2.png)
**2. Permission Stop (`jerry`):** Highlighting `jerry` shows the pending permission as a card in the right pane; answer it with `1`..`N` / `y` / `a` / `n` from KEYS or READER mode (press `Esc` first if you are typing — keys typed into a focused composer never answer). Queued board wakeups are held safely meanwhile.
<!-- slide -->
![3. New Team / Session Launch](./assets/clean-tui-3.png)
**3. New Team / Session (`n`):** Pick a Template (`feature`, static `red-team`, `peers`), Task (if needed), and Roster (`harness`, `model`, `effort`, `host`, `permissions`, `swarms/subagents`). Blank names get musician callsigns (`trane`, `mingus`).
<!-- slide -->
![4. Step-In Native CLI](./assets/clean-tui-4.png)
**4. Step-In (`t`):** Full-screen native CLI harness (`claude`, `agy`, `grok`, `codex`) attached via `tmux -L hq2`, with a subtle 1-line bar at top (`Ctrl+\` back to `hq2`, `Ctrl+]` jump to the next agent that needs you).
<!-- slide -->
![5. Team Row Highlighted — Live Team Board Preview](./assets/clean-tui-5.png)
**5. Team Row Selected (`▸ billing-v2`):** Moving your cursor up onto a **Team header row** automatically switches the right pane from an agent's terminal to that team's live Vercel Board feed & open decisions — zero extra sidebars needed.
<!-- slide -->
![6. Full 2-Pane Board View & Reply (`b`)](./assets/clean-tui-6.png)
**6. Board View (`b` or `Enter` on Team row):** Board tab (`b`; `a` returns to Agents): channels rail on the left, chronological feed in the middle, and the thread drawer with an inline reply composer when a thread is open.
````
