# Slack Integration & Phone Approvals

Connect `hq2` to Slack with a single command — **no public webhook server, no ngrok, and no Vercel deployment required**:

- **Single-App Hub-Only Default (1 OAuth Total):** Out of the box, `hq2 slack setup` and `hq2 slack link` require only **one** Slack App (`@hq2`). Teammates post in linked channels and private assignments with distinct display names and deterministic emoji icons (`chat:write.customize`), and plain `@agent` / `@all` mentions route cleanly to your active team sessions (while ignoring code spans, fenced code blocks, and email addresses, and leaving untagged messages for your point person with quota failover).
- **Linked Team Channels & Pre-Link Board Threads (local Socket Mode):** Talk to any `hq2` team directly from a Slack channel with full thread sync, reconnect catch-up, **automatic on-demand materialization** when a pre-link Board thread gets a new reply, and **opt-in bounded backfill** (`hq2 slack backfill`) for existing Board history.
- **Unlinked Private Channel Assignments (Strict Privacy Stay-Put):** Invite `@hq2` (and optionally a named agent identity) into any unlinked private Slack channel and mention `@agent` to start an isolated thread assignment — thread-only `conversations.replies` scope, zero Board or cross-conversation leakage, and clickable operator-local Activity links.
- **Optional Per-Agent Identity Apps & 1:1 DM Inboxes:** Want native Slack `@`-autocomplete or direct 1:1 DMs for specific teammates? Opt in during `hq2 slack setup` or anytime later with `hq2 slack personas sync [<agent>]` and `hq2 slack dm enable <agent>` (reuses the agent's existing Identity App via `apps.manifest.update` — zero duplicate apps!) while keeping phone approvals strictly on the Hub `@hq2` operator DM.
- **Single-Action Phone Approvals:** Approve or deny eligible single-action permission prompts right from the Hub `@hq2` Slack DM.
- **Daily Needs-You Digest:** Receive a daily summary DM of pending requests and wait times.

---

## 1-Command Setup (Recommended)

Run from your operator shell:

```bash
hq2 slack setup
```

The interactive wizard handles everything end to end:

1. **Auto-installs & enables** the bundled `plugins/slack` plugin after your confirmation (permissions: `network`, `approval-control`, `exec`, `board`, `session-control`).
2. **Provisions `@hq2` Hub App** using your Slack App Configuration Refresh Token (`xoxe-...` from `https://api.slack.com/apps`) and a temporary `127.0.0.1` OAuth callback server — or falls back cleanly to manual token paste if your workspace requires Admin Approval.
3. **Verifies Operator Pairing** via OAuth (`authed_user.id` + local confirmation) or a single-use 5-minute DM challenge code. Unauthenticated random DMs are always rejected and never auto-paired.
4. **Links a Team Channel (1 App by Default) & Optional Backfill:** Pick an existing Slack channel or create a private `#<team>` channel, preview and optionally backfill recent Board threads into `#<channel>`, optionally opt into dedicated per-agent Slack Identity Apps (default: **No** — single-app Hub mode marks the team immediately `READY` with zero extra OAuth steps), enable phone approvals, and send a live test DM.

### Common Commands

```bash
hq2 slack status [--json]              # Pairing, linked teams, teammates, Socket Mode & approval status
hq2 slack link <team> <channelId>      # Link an hq2 team to a Slack channel (default: hub_only; pass --per-agent to opt in)
hq2 slack unlink <team> [--delete-apps] # Unlink a team (optionally deleting teammate Identity Apps)
hq2 slack backfill <team> [--limit 10] [--replies 10] [--dry-run] [--threads id1,id2]
                                       # Preview or backfill recent existing Board threads into Slack
hq2 slack personas list                # List optional per-agent Slack Identity Apps
hq2 slack personas sync [<agent>]      # Opt in & authorize a specific teammate (or all team agents) with 1 click
hq2 slack dm enable <agent>            # Upgrade an existing Identity App for 1:1 Slack DMs (zero duplicate apps)
hq2 slack dm disable <agent>           # Disable 1:1 Slack DMs while keeping the channel identity intact
hq2 slack dm status [<agent>]          # Check per-agent 1:1 DM inbox status
hq2 slack assignments [--json]         # List local private Slack thread/DM assignments and delivery status
hq2 slack digest [--dry-run]           # Preview or send the Needs-You digest DM
hq2 slack test                         # Verify tokens via auth.test and send a test DM
hq2 slack clear-tokens                 # Wipe stored tokens from Keychain / 0600 file and disconnect
```

---

## Existing Board Threads in Slack (Materialization & Backfill)

- **Automatic on-demand materialization:** If a Board thread created *before* linking receives a new shareable reply, `hq2` automatically fetches the canonical Board root, posts it once to the linked Slack channel (annotated with `_[Original thread · YYYY-MM-DD HH:MM UTC]_` when it predates the link), binds the thread, and delivers the reply underneath. Concurrent replies are serialized per thread so duplicate Slack roots are never created, and `noSync` / `[quota]` messages never trigger materialization.
- **Bounded opt-in backfill (`hq2 slack backfill`):** Preview existing Board threads with `--dry-run` before posting, or opt in right inside `hq2 slack setup`:

  ```bash
  hq2 slack backfill my-team --dry-run
  hq2 slack backfill my-team --limit 10 --replies 10
  hq2 slack backfill my-team --threads msg_1,msg_2
  ```

  Backfill skips already-bound threads (safe to re-run with zero duplicates), skips `noSync` / `[quota]` roots and replies, truncates long threads to the latest `--replies` with a compact `_...N earlier replies on Board — showing latest K_` context note, throttles posts with automatic Slack `429 Retry-After` handling, and binds every backfilled thread so replies in Slack route right back to the original Board thread.

> All existing `hq2 x slack ...` commands remain 100% backwards compatible. Mutating `hq2 slack` / `hq2 x slack` commands and Slack plugin RPCs are strictly operator-only and refused inside managed agent, assistant, and helper sessions.

---

## Secret Storage & Security

- On **macOS**, all Hub, App Configuration (`xoxe-...`), and per-agent (`xoxb-...`) tokens are stored in your login **Keychain** via `security -i` over stdin (never passed in process `argv`).
- On **Linux / WSL2**, tokens are stored in an owner-only `0600` file inside a `0700` directory (`~/.hq2/plugins/storage/slack-secrets.json`).
- All Slack token prefixes (`xoxe.xoxp-...`, `xoxe-...`, `xoxb-...`, `xapp-...`, `xoxp-...`) are redacted in logs, errors, and CLI output.
- **Socket Mode durability:** Incoming envelopes are durably persisted before acknowledging `{ envelope_id }`; reconnect catch-up replays unseen channel history and replies on tracked threads idempotently.
- **Outbound write-ahead durability:** Agent replies record a write-ahead delivery entry before calling `chat.postMessage`; lost ACKs transition to `uncertain` instead of blindly double-posting, and Slack-originated messages carry `slack_source` labels for zero echo loops.
- **Teammate lifecycle:** Removing a teammate or team automatically deletes its Identity App via `apps.manifest.delete` (auto-rotating expired App Configuration tokens via `tooling.tokens.rotate`) and clears its secret.

---

## Private Channel Assignments & Addressing Rules

Invite `@hq2` (and optionally a teammate Identity App) into any **unlinked** private Slack channel and mention `<@agent>` or `@name` to start an isolated private thread assignment:

- **Strict privacy stay-put:** Private assignment messages, thread context, and final verdicts **never** leave their exact `(workspace, channel, rootThreadTs)`. `hq2` never posts them to Vercel Board, never mirrors them into team channels or shared transcripts, and only reads that single thread via `conversations.replies` (never sweeping channel history).
- **Turn isolation:** An agent can hold a public Board/linked-channel task and one or more unlinked private Slack assignments simultaneously — finishing in any order without cross-contamination. Agents reply exclusively to their owned assignment via `hq2 assignment reply <assignmentId> "..."` or the `assignment_reply` MCP tool.
- **Operator-local TUI visibility:** Active, muted, `uncertain_delivery`, and `delivery_unavailable` assignments appear locally in `hq2` Activity and the Agents drawer with privacy-safe metadata (channel label, agent, status, and clickable `Open in Slack ↗` link — zero private message content).
- **Pre-reaction addressing gate (zero noisy `👀` reactions):**
  - Explicit `@agent` / `<@U_AGENT>` mentions always wake the agent (and react `👀` only after passing the gate and persisting to the durable pre-ACK inbox).
  - Plain follow-ups wake the agent only in an active **single-human** thread that is neither prefixed with `!aside` nor addressing another user (`<@U_OTHER>`).
  - Multi-human side conversations (2+ human participants without mentioning `@agent`), `<@U_OTHER>` messages, and `!aside` notes trigger **zero wakes and zero reactions**.
- **Persistent mute & resume:** Saying `"@agent leave this thread"` (or `"leave this thread"`, `"mute"`, `"stand down"`) durably mutes that thread across restarts (zero wakes/reactions on follow-up chatter). A fresh explicit `@agent` mention resumes the assignment in its exact original thread.
- **Lost-ACK verdict reconciliation & removal safety:**
  - Outbound verdicts record a write-ahead delivery ID and tag Slack `metadata` (`hq2_verdict`). If Slack accepts the post but the client loses the HTTP response, `hq2` reconciles via `conversations.replies` before retrying — settling `delivered` with **zero duplicates**, or marking `uncertain_delivery` locally if confirmation is inconclusive.
  - If the Hub or agent identity is removed from the channel mid-task (`channel_left`, `group_left`, `member_left_channel`, `not_in_channel`, `channel_not_found`, `missing_scope`), the assignment transitions to `delivery_unavailable` locally and **never** spills its verdict to Board, another channel, or a DM.

---

## Optional: Per-Agent 1:1 DM Inbox

By default, teammate Identity Apps run with `socket_mode_enabled: false` (no extra `xapp-` tokens). If you want to DM an agent directly 1:1 in Slack:

```bash
hq2 slack dm enable <agent>            # Reuses the existing Identity App via apps.manifest.update
hq2 slack dm status                    # Verify DM socket connection
hq2 slack dm disable <agent>           # Turn off 1:1 DMs while preserving channel @mentions
```

- **Zero duplicate apps:** `hq2 slack dm enable <agent>` auto-rotates your App Configuration token, updates the agent's existing Identity App manifest in place (`im:read`, `im:history`, `im:write`, `message.im`, `socket_mode_enabled: true`, `interactivity.is_enabled: false`), runs reinstall OAuth, and stores the agent's `xapp-` token in Keychain / `0600` secrets.
- **Strict approval isolation:** 1:1 DMs route strictly as isolated private assignments to that agent (zero Board leakage). Phone approval cards and interactive buttons remain **exclusively** on the Hub `@hq2` paired operator DM — agent DM sockets never render or process approval actions.

---

## Phone Approval Guardrails

Phone approvals are deliberately narrow and fail-closed:

- **Single-action only (`allow_once` / `deny`) with complete reviewable action:** Buttons appear **only** when the permission prompt has an explicit single-action allow/deny option (`singleActionEligible === true`) **and** the full action detail (including full `proposedEdit` before/after text when present) fits completely in Slack without truncation. Broader-scope prompts (`allow_session`, `allow_always`, persistent denies, questions) and truncated/oversized actions render **zero buttons** and direct you to `hq2` Activity.
- **Built-in assistant never approvable from Slack:** Assistant permission prompts are always refused fail-closed in `hq2d`.
- **Strict caller, private DM, timestamp & host binding:** Every button click is checked against your verified `slackUserId`, private `dmChannelId`, and tracked card `(channel, ts, host, sessionId, interactionId)`.
- **Live off-switch & team allowlist:**

  ```bash
  hq2 config plugin-approvals off                         # Immediately removes buttons from all open Slack cards without answering
  hq2 config plugin-approvals on --teams <teamId1,id2>    # Restrict phone approvals & digests to specific teams
  hq2 config plugin-approvals on --all-teams              # Re-allow all teams
  hq2 config plugin-approvals status                      # Check current switch & allowlist
  ```

---

## Optional: Daily Needs-You Digest

```bash
hq2 slack setup --digest 09:00      # Send once per day when pending items exist
hq2 slack digest --dry-run          # Preview the digest locally
hq2 slack digest                    # Send a digest DM immediately
hq2 slack setup --digest off        # Disable scheduled digest
```

---

## Legacy / Optional: Hosted Cloud Sync (`@vercel/board/sync-slack`)

If you prefer a hosted Next.js webhook bridge instead of local Socket Mode channel bridging, you can still scaffold the `@vercel/board/sync-slack` deployment:

```bash
hq2 slack channels add '#team-core' hq/core
hq2 slack channels scaffold ./board-slack-sync --cloud-sync \
  --connector slack/<workspace> \
  --board-name <board-name> \
  --board-scope <vercel-team-scope>
```

After deploying (`vercel deploy --prod`), configure your Vercel Connect Slack trigger to forward Slack events to `https://<your-deployment>/api/board/webhooks/slack`, invite the Slack bot (`/invite @<your-slack-bot>`), lock down Board grants, and pair your hosted identity with `hq2 config pair-human add slack:<U...> --principal <prj_...>`.

---

## Troubleshooting

- **Socket Mode says `stopped` or `connecting`:** Run `hq2 slack status` to verify `botToken` (`xoxb-`), `appToken` (`xapp-`), and `slackUserId`, then run `hq2 slack test`.
- **New teammate joined a linked team:** Run `hq2 slack personas sync` to authorize its Identity App with 1 click and auto-invite it to the channel.
- **Buttons disappeared on an open DM:** Either the request was already answered/withdrawn in `hq2`, or phone approvals were paused (`hq2 config plugin-approvals off`).
- **Resetting tokens cleanly:** Run `hq2 slack clear-tokens` to delete all tokens from Keychain / `slack-secrets.json` and disconnect Socket Mode.

---

← [Back to Plugins](./plugins.md) · [Back to README](../README.md)
