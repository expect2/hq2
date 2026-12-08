# Slack Integration & Phone Approvals

Connect `hq2` to Slack in ~3 minutes to:

- Mirror selected team Board channels into Slack threads via a minimal `@vercel/board/sync-slack` deployment.
- Approve or deny **single-action** agent permission prompts directly from a Slack DM (Socket Mode — no public webhook port on your laptop).
- Receive a daily **Needs-You** digest DM summarizing waiting requests and wait durations.

---

## 3-Minute Setup

### 1. Install the first-party Slack plugin

```bash
hq2 plugin install ./plugins/slack
# Or from GitHub:
# hq2 plugin install expect2/hq2/plugins/slack
```

Review and confirm the `network`, `approval-control`, and `exec` permission prompt on install. No `node_modules` or manual build step is required.

### 2. Create & install the Slack app (2 clicks)

Print the 2-click Slack App Manifest URL:

```bash
hq2 x slack setup
# Or just the URL:
# hq2 x slack manifest --url-only
```

1. Open the printed URL in your browser and choose an existing or new Slack workspace.
2. Click **Create**, then **Install to Workspace**, and copy the **Bot User OAuth Token** (`xoxb-...`).
3. Under **Basic Information → App-Level Tokens**, click **Generate Token and Scopes**, add `connections:write`, and copy the **App-Level Token** (`xapp-...`).
4. In Slack, open your own profile → `⋮` → **Copy member ID** (e.g. `U01234567`).

### 3. Store tokens in Keychain & verify DM connectivity

Read tokens silently into a unique `0600` temp file and ingest them with `--tokens-file ... --delete-tokens-file` so they never enter shell history or process arguments and work cleanly with the background `hq2d` daemon:

```bash
TMP=$(mktemp -t hq2-slack.XXXXXX) && chmod 600 "$TMP"
read -rsp "Bot token (xoxb-...): " BOT && echo
read -rsp "App token (xapp-...): " APP && echo
printf 'BOT_TOKEN=%s\nAPP_TOKEN=%s\n' "$BOT" "$APP" > "$TMP" && unset BOT APP

hq2 x slack setup --user U01234567 --tokens-file "$TMP" --delete-tokens-file
hq2 x slack test
```

- On **macOS**, tokens are stored in your login **Keychain** via `security -i` over stdin (never passed in CLI `argv`).
- On **Linux / WSL2**, tokens are written to an owner-only `0600` file inside a `0700` directory (`~/.hq2/plugins/storage/slack-secrets.json`).
- Non-secret settings live in `ctx.storage` (`~/.hq2/plugins/storage/slack.json`). Run `hq2 x slack clear-tokens` anytime to wipe stored tokens and disconnect Socket Mode.
- Mutating `hq2 x slack` commands (`setup`, `channels add|remove|scaffold`, `clear-tokens`, `test`, `digest`) are reserved for an operator shell and refused inside managed agent, assistant, and helper sessions.

### 4. Scaffold Vercel Board ↔ Slack channel sync (optional)

Map only the team channels you want mirrored to Slack (always quote `#channel` in your shell; helper companion channels `*-helpers` and internal `hq/messages` are always refused):

```bash
hq2 x slack channels add '#team-core' hq/core
hq2 x slack channels scaffold ./board-slack-sync \
  --connector slack/<workspace> \
  --board-name <board-name> \
  --board-scope <vercel-team-scope>
```

The generated Next.js project includes all `@vercel/board` Slack connector dependencies (`@vercel/board`, `@vercel/connect`, `@chat-adapter/slack`, `chat`, `next`, `react`, `react-dom`) and targets your chosen named Board via `board({ name, sync: { slack: slack(connector, channels({ ... })) } }).fetch`.

1. Deploy the generated folder to Vercel:

   ```bash
   cd ./board-slack-sync && npm install && vercel deploy --prod
   ```

2. Configure your **Vercel Connect Slack trigger** to forward Slack events to `https://<your-deployment>/api/board/webhooks/slack`.
3. Invite the Slack bot into each mapped private Slack channel (`/invite @<your-slack-bot>`).
4. Grab your deployment's Vercel project ID (`prj_...` from `.vercel/project.json`), inspect existing grants first, then lock down grants, enable single-document attachments, and pair your hosted Slack identity:

   ```bash
   # 1. Inspect existing Board grants before modifying g2
   vercel board grants list --name <board-name> --scope <vercel-team-scope>

   # 2. Remove broad sync rights from the default global grant
   vercel board grants update g2 --name <board-name> --scope <vercel-team-scope> --can "*=read,post,react,label"

   # 3. Grant sync strictly to your sync deployment on ONLY the mapped channels (repeat --can per channel)
   vercel board grants create --project <prj_...> --name <board-name> --scope <vercel-team-scope> --can "hq/core=read,post,react,label,sync"

   # 4. Enable single-main-document .md artifact attachments on synced channels
   hq2 config slack-channels add hq/core

   # 5. Pair your hosted Slack identity scoped strictly to your sync deployment principal
   hq2 config pair-human add slack:<U01234567> --principal <prj_...>
   ```

### 5. Optional: Daily Needs-You digest

```bash
hq2 x slack setup --digest 09:00    # Send once per day when pending items exist
hq2 x slack digest --dry-run        # Preview the digest locally
hq2 x slack digest                  # Send a digest DM immediately
hq2 x slack setup --digest off      # Disable scheduled digest
```

Both scheduled and manual digests respect the `hq2 config plugin-approvals --teams` allowlist so non-enabled teams are never exported to Slack.

---

## Phone Approval Guardrails

Phone approvals are deliberately narrow and fail-closed:

- **Single-action only (`allow_once` / `deny`) with complete reviewable action:** Buttons appear **only** when the permission prompt has an explicit single-action allow/deny option (`singleActionEligible === true`) **and** the full action detail (including full `proposedEdit` before/after text when present) fits completely in Slack without truncation. Broader-scope prompts (`allow_session`, `allow_always`, persistent denies, questions) and truncated/oversized actions render **zero buttons** and direct you to `hq2` Activity.
- **Built-in assistant never approvable from Slack:** Assistant permission prompts are always refused fail-closed in `hq2d`.
- **Strict caller, private DM, timestamp & host binding:** Every button click is checked against your configured `slackUserId`, your private `dmChannelId`, the exact tracked card's `(channel, ts, host, sessionId, interactionId)`, and active unpaused state. Any mismatch, missing field, wrong/public channel, or untracked message is ignored without calling `respondApprovalOnce`.
- **Idempotent & synchronized:** Answering in `hq2` Activity, interrupting an agent, or tapping a button from Slack updates the DM card in place to remove buttons (`Approved once via Slack`, `Denied via Slack`, `Answered in hq2 Activity`, `Withdrawn — no longer pending`, or `Already answered`). Transient Slack edit failures are persisted and retried automatically on reconciliation/restart.
- **Live off-switch & team allowlist:**

  ```bash
  hq2 config plugin-approvals off                         # Immediately removes buttons from all open Slack cards without answering
  hq2 config plugin-approvals on --teams <teamId1,id2>    # Restrict phone approvals & digests to specific teams
  hq2 config plugin-approvals on --all-teams              # Re-allow all teams
  hq2 config plugin-approvals status                      # Check current switch & allowlist
  ```

---

## Troubleshooting

- **Socket Mode says `stopped` or `connecting`:** Run `hq2 x slack status` to verify both `botToken` (`xoxb-`) and `appToken` (`xapp-`) are stored and `slackUserId` is set, then run `hq2 x slack test`. Ensure the app-level token has the `connections:write` scope and Socket Mode is enabled in the Slack app settings.
- **Slack messages don't wake agents:** Unpaired external Slack accounts are blocked from waking agents or helpers by default. Pair your hosted Slack ID scoped to your sync deployment principal with `hq2 config pair-human add slack:<U...> --principal <prj_...>` and verify with `hq2 config pair-human list`.
- **Buttons disappeared on an open DM:** Either the request was already answered/withdrawn in `hq2`, or phone approvals were paused (`hq2 config plugin-approvals off`). The request remains available in `hq2` Activity if still pending.
- **Artifact `.md` files aren't attaching in Slack:** Only channels explicitly registered with `hq2 config slack-channels add <board/channel>` upload the single main document (`.md` / `.markdown` / `.txt`, up to 4 MiB). Check `hq2 config slack-channels list`.
- **Resetting tokens cleanly:** Run `hq2 x slack clear-tokens` to delete tokens from Keychain / `slack-secrets.json` and close Socket Mode.

---

← [Back to Plugins](./plugins.md) · [Back to README](../README.md)
