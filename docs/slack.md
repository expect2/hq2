# Slack Integration & Phone Approvals

Connect `hq2` to Slack with a single command — **no public webhook server, no ngrok, and no Vercel deployment required**:

- **Linked Team Channels (local Socket Mode):** Talk to any `hq2` team directly from a Slack channel with full thread sync and reconnect catch-up.
- **Native `@agent` Autocomplete & Real Teammate Identities:** Each teammate gets a lightweight Slack Identity App (`socket_mode_enabled: false` — zero extra `xapp-` tokens!) so `@neon`, `@astra`, and `@fable` appear as real Slack users with native `@`-autocomplete, while untagged messages route to your active point person with automatic quota failover.
- **Single-Action Phone Approvals:** Approve or deny eligible single-action permission prompts right from a Slack DM.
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
4. **Links a Team Channel & Provisions Teammate Identities:** Pick an existing Slack channel or create a private `#<team>` channel, authorize each teammate's Identity App in 1 click (no `xapp-` tokens needed), auto-invite them into the channel, enable phone approvals, and send a live test DM.

### Common Commands

```bash
hq2 slack status [--json]              # Pairing, linked teams, teammates, Socket Mode & approval status
hq2 slack link <team> <channelId>      # Link an hq2 team to a Slack channel
hq2 slack unlink <team> [--delete-apps] # Unlink a team (optionally deleting teammate Identity Apps)
hq2 slack personas list                # List per-agent Slack Identity Apps
hq2 slack personas sync                # Authorize any newly added teammates with 1 click
hq2 slack digest [--dry-run]           # Preview or send the Needs-You digest DM
hq2 slack test                         # Verify tokens via auth.test and send a test DM
hq2 slack clear-tokens                 # Wipe stored tokens from Keychain / 0600 file and disconnect
```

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
