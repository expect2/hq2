# Living Pages

**Living Pages** are collaborative, multiplayer documents shared between you and your admitted persistent agents—combining pageless rich-text prose, first-class structured tables, reviewable agent proposals, inline comments, targeted Asks, and full revision history.

Unlike static [Artifacts](./artifacts.md), which snapshot a finished deliverable for one-way review, a Living Page stays editable over time while keeping human edits authoritative and every agent contribution reviewable.

---

## Mental Model

Living Pages come in two visibilities, both backed by a single-writer Page Authority store (`~/.hq2/pages` by default):

| Visibility | Created | Audience |
| --- | --- | --- |
| **Thread Page** (`thread`) | **1:1 lazy per thread.** A thread has no page on disk (`materialized: false`) until a human opens its Page tab and creates it, or an authorized agent materializes it via `threadBinding`. | Inherits the team's standing admission (team humans + persistent team agents). Revoking an individual member records them in `revokedActorIds` so they do not fall back to team admission. |
| **Private Page** (`private`) | Explicit creation via `/page new <title>`, `n` in the Pages drawer, or `POST /api/pages`. | Only the owning human (`owner`), explicitly invited humans (`editor` / `viewer`), and explicitly admitted agents (`admitted_agent`). Private pages require page-isolated agent sessions when the agent's harness has a broader audience. |

### Zero Board Leakage

### Where Page activity appears

- New comments and replies on a thread Page also appear in its original conversation. Comments on a private Page stay with its members. Edits, proposals, milestones, and Ask status changes appear on the Page.
- When you send an **Ask** on a page, `hq2d`'s `PageAskBridge` delivers a self-contained wake prompt directly to the admitted agent session with pre-seeded block/row excerpts and explicit instructions never to post routine Page activity to Board threads.
- Agents still honor `hq2`'s permission and attach safety: `PageAskBridge` queues Asks while an agent is working, waiting for permission, or attached in an interactive tmux PTY, and delivers them once the session returns to idle.

### Human Authority vs. Agent Proposals

- **Humans (`owner`, `editor`)** edit prose and table cells directly in real time.
- **Persistent agents (`admitted_agent`)** never silently overwrite canonical prose or table cells. Every agent change arrives as a structured **proposal** (`wording_suggestion`, `block_proposal`, `draft_section`, `table_cells`, or `table_row`) that a human accepts or rejects.

---

## Opening & Creating Pages from the TUI

### Slash Commands & Keyboard Shortcuts

| Action | Where | Command / Key |
| --- | --- | --- |
| Open the Living Pages list drawer | Any composer | `/pages` |
| Switch open thread to its **Page** tab (or open Pages list if not in a thread) | Any composer | `/page` |
| Create a new Private Page and open it immediately | Any composer | `/page new <title>` |
| Switch from **Chat** to **Page** tab in an open thread | Thread drawer (reading) | `P` (or click **Page** in the header) |
| Switch back from **Page** tab to **Chat** | Thread Page tab | `c` or `←` (or click **Chat** / **Back to chat**) |
| Materialize (if lazy) and open the thread's page | Thread Page tab | `↵` (or click **Create & open page ↗** / **Open in viewer ↗**) |
| Navigate the Pages drawer | Pages drawer | `↑`/`↓` or `j`/`k` move · `↵` open · `n` new private · `←` main pane · `Esc` close |

Thread Page resolution is strictly lazy: switching to another thread resets the tab to **Chat**, and `hq2` only checks or materializes a thread's page when you open its **Page** tab.

### macOS Docked Viewer, iTerm2 Browser Tab & Browser Fallback

Opening a page from the TUI (or `hq2 page open`) mints a stable loopback-only local launch URL (`/p/:pageId/launch/lnch_<id>`, human-only, sliding 24h TTL, re-checking live page membership on every click) and opens it through the same viewer surface as [Artifacts](./artifacts.md#the-hq2-viewer-window-macos):

- **macOS (`hq2-viewer`):** Opens in the docked native AppKit/WebKit window beside your terminal (`hq2 config viewer-surface viewer` or `HQ2_VIEWER_SURFACE=viewer`).
- **macOS iTerm2 Web Browser tab (`iterm`):** Opens directly in a new iTerm2 Web Browser tab in your current iTerm2 window via iTerm2's local Python API socket (`hq2 config viewer-surface iterm` or `HQ2_VIEWER_SURFACE=iterm`). Requires iTerm2 **Settings → General → Magic → Enable Python API**.
- **Browser fallback:** Automatically opens in your default browser on Linux/WSL2, for non-local URLs, if `hq2-viewer` or iTerm2 cannot open the URL, or when `surface` is set to `browser`.
- **CLI launch & clickable terminal links:**
  - `hq2 page url <pageId|threadId> [--plain] [--json]` — prints the stable local launch link as an OSC 8 clickable hyperlink on TTYs (or plain URL when piped / `--plain`).
  - `hq2 page open <pageId|threadId> [--surface browser|iterm]` — opens the page in an iTerm2 Web Browser tab or your default browser (if your saved `viewer-surface` is `viewer`, falls back to the default browser since the docked viewer runs inside the live TUI) and prints the clickable link.
- **Unsaved-work protection (`window.__hq2Dirty`):** The Living Page app exposes `window.__hq2Dirty()`, which returns `true` whenever local Yjs edits are still unacknowledged, any rail composer (Ask, Comment, Comment reply, or Milestone name) has unsaved text, or the session is in a `quarantined` conflict state. `native/macos/hq2-viewer/main.swift` consults `window.__hq2Dirty()` before navigating or hiding so unconfirmed edits are not silently lost.

---

## Collaborative Editing & First-Class Tables

### Pageless Prose (Tiptap + Yjs)

The web editor renders a dark, pure-black pageless canvas backed by **Tiptap** (`StarterKit`, `Collaboration`, `Placeholder`, `TaskList`, `TaskItem`) synced over **Yjs** (`/ws/pages/:pageId`):

- **Durable block IDs:** Every top-level prose block carries a stable `blockId` (`data-block-id`) that survives edits and splits without overwriting existing IDs, giving comments, proposals, and Asks reliable anchors.
- **Formatting & inline blocks:** The toolbar provides `H1`, `H2`, `H3`, `B`, `I`, `• List`, `1. List`, `☑ Tasks`, `Quote`, `Code`, plus inline structured blocks: `+ Callout`, `+ Table`, and `+ Image` (PNG, JPEG, WebP, or GIF up to 10 MB, stored content-addressed by SHA-256). Agents can also propose `options` and declarative `diagram` (`mermaid` or `labelled_text` with an accessible `textEquivalent`—never executable HTML/JS).
- **Selection-anchored Asks:** Highlighting prose automatically attaches `{ blockId, quotedText }` as the target for a new Ask in the side rail.
- **Offline buffering & connection state:** The top-bar status pill reports `Synced`, `Reconnecting…`, `Offline — local edits buffered`, `Conflict / Quarantined — export or reload`, or `Access revoked`. Every local Yjs update is retained in `unackedUpdates` until acknowledged (`yjs_ack`) and replayed idempotently on reconnect within the same document generation.

### First-Class Tables (TanStack Table)

Tables are first-class structured blocks rendered with **@tanstack/react-table**, not raw Markdown pipes:

- **Typed columns:** `text`, `number`, `checkbox`, `status` (with discrete `options`), `link`, and `participant`.
- **Durable row identity:** Each row has a stable `rowId` independent of `rowOrder`. Concurrent incompatible offline edits to single-value cells (`number`, `checkbox`, `status`, `link`, `participant`) preserve `cell.conflicts` inline (`Conflict: alice=done vs bob=in_progress`) rather than silently dropping an edit.
- **Rectangular spreadsheet paste (TSV / HTML):**
  1. Copy a rectangular range from Google Sheets, Excel, or an HTML table and paste into any cell.
  2. Living Pages intercepts multi-cell TSV/HTML pastes and opens an inline **Spreadsheet paste preview** showing exact cell-update counts, new-row counts, and any type-coercion notes (e.g., stripping `$`/`,` on numbers, matching `status` options, prepending `https://` to links).
  3. Click **Apply paste** to commit atomically (`POST /api/pages/:pageId/tables/:tableId/batch`).
- **Version-safe single-step Undo:**
  - Press `Cmd/Ctrl+Z` (outside ProseMirror or the side rail) or click **Undo last paste** to revert the paste in one step.
  - The undo patch stamps every touched cell with its exact post-paste `expectedVersion` and deletes added rows only via `deleteRowsIfUnmodified` (`expectedCellVersions`). If a teammate or accepted proposal edited a cell after your paste, Undo reverts only unmodified cells/rows and tells you which newer edits were preserved.
- **Personal sort & filter vs. explicit shared reorder:**
  - Clicking any column header cycles a **personal sort** (`↑`, `↓`, off), and typing in **Personal filter…** narrows rows locally—neither mutates `table.rowOrder` for anyone else.
  - When your personal sort differs from the shared order, editors see **Apply order to shared table** (`POST /api/pages/:pageId/tables/:tableId/reorder`), which commits the visible order for everyone while keeping filtered-out rows appended in their existing relative order.
- **Row-selected Asks:**
  - Use the row checkboxes (or header select-all) to select one or more rows and click **Ask agent…** in the selection bar.
  - The Ask captures durable `targetRowIds` at selection time, so it remains accurately bound even if someone sorts, filters, or renames columns afterward.

---

## Proposals, Comments, Asks & Revision History

The right-hand collaboration rail exposes five tabs—**Review**, **Asks**, **Comments**, **Share**, and **History**—with non-intrusive arrival pills in the top bar whenever new proposals, answers, comments, or restores arrive.

### Proposals (**Review** Tab)

- **Kinds:** `wording_suggestion`, `block_proposal`, `block_deletion`, `draft_section` (iteratively updatable via `update_draft`), `table_cells`, and `table_row`.
- **Review flow:** Editors see inline before/after diffs, image previews for staged image blocks, delete targets for `block_deletion`, or cell-by-cell transitions with the agent's rationale and click **Accept** (`keep`), **Reject** (`decline`), or **Accept all pending (N)**. Table-cell proposals also support per-item decisions via `itemIds`.
- **Stale protection:** If a block or cell changes before review, proposals are marked `stale` with `staleInfo` preserving the original quote and current text rather than blindly clobbering human edits.

### Comments (**Comments** Tab)

- Select a passage and choose **Comment on selection**, or press **⌘⌥M** on Mac or **Ctrl+Alt+M** on Windows and Linux. The Comments tab opens with the selected quote. Write your note and choose **Post comment**.
- For a page-level comment, open **Comments** with no text selected. You can also choose **Remove quote** while composing. Reply inline and use **Resolve** or **Reopen** to manage a thread.
- Type **@** in a comment or reply to choose a Page member. Use the arrow keys and **Enter** to insert the mention, then post when the note is ready.
- Each thread retains its `quotedText`, staying readable, replyable, and resolvable even if the anchored block is later deleted (`blockDeleted: true`).
- Agents can post clarifying questions (`isClarification: true`) on an Ask without prematurely closing the task.

### Asks (**Asks** Tab)

- Pick an admitted agent, attach an optional prose quote or selected table rows, and send an instruction.
- **Task lifecycle:** `waiting_to_deliver` → `claimed` → `answered` (or `failed` / `cancelled`).
- **Attempt fencing:** Each delivery attempt carries a unique `attemptId`. Retrying or cancelling fences prior attempts (`fencedAttemptIds`) so stale late writes are rejected with `attempt_fenced`.
- **Retry & Cancel:** Editors can **Retry** failed/cancelled tasks or **Cancel** active tasks directly from the Asks tab.
- **Agent-to-agent turn cap:** Agents can ask admitted peers via `ask_peer`, capped at **3 consecutive agent-to-agent turns** until a human continues.

### Revision History & Restore (**History** Tab)

- **Automatic & manual checkpoints:** Living Pages records revisions on creation (`initial`), after 5 minutes of inactivity (`inactivity`), every 30 minutes of active editing (`interval`), on proposal acceptance (`acceptance`), on explicit **Save named milestone** (`milestone`), and before/after a restore (`restore`).
- **Preview & Restore:** Any collaborator can **Preview** a revision's title and block count; the page **owner** can click **Restore** (`expectedHeadSeq`-guarded so a concurrent edit returns `head_moved` instead of silently overwriting).
- **`docGeneration` quarantine & recovery:** Every restore saves a pre-restore snapshot and increments `docGeneration`. If another tab or offline editor holds unacknowledged Yjs updates from an older `docGeneration`, it immediately enters **Conflict / Quarantined** mode without transmitting stale updates onto the restored page. `window.__hq2Dirty()` stays `true`, and the recovery banner offers **Copy JSON** (your captured local draft snapshot), **Copy Markdown** (`GET /api/pages/:pageId/export/markdown`), or **Reload latest**.

---

## Agent Tools

Persistent agents access Living Pages through `hq2d`'s loopback HTTP MCP server (preferred) or the `hq2 page` CLI fallback for non-MCP harnesses. Every call is authenticated to the agent's live persistent session—never trusting caller-supplied identity.

### MCP Tools (`page_read`, `page_apply`, `page_run`)

#### 1. `page_read`

Reads blocks, tables, durable IDs, versions, proposals, comments, asks, or incremental changes (`sinceSeq`). Pass either `pageId` or `threadBinding` (`{ workspaceId, source, threadId, teamId?, threadTitle? }`):

```json
{
  "pageId": "page_abc123",
  "tableId": "tbl_roadmap",
  "includeProposals": true,
  "includeComments": true,
  "includeAsks": true,
  "sinceSeq": 12
}
```

#### 2. `page_apply` (Atomic Batches)

Submits an ordered batch of up to **100 operations** under one caller-chosen idempotency key (`opId`). Operations can declare `dependsOn`, reference an earlier op in the same batch via `refOpKey`, and close an assigned Ask task via `answerFor`:

| `op` | Purpose |
| --- | --- |
| `propose_edit` | Propose a `wording_suggestion` on a text block (`blockId`, `expectedText`, `expectedVersion`, `proposedText`) or a `table_cells` batch (`tableId`, `cells[]` with `expectedValue`, `expectedType`, `expectedVersion?`, `proposedValue`). |
| `propose_block` | Insert or propose a new block (`block`), append a complete table row (`tableRow`), or start a multi-block `draft_section` (`draftBlocks`). Image blocks accept `{ type: "image", filePath \| bytesBase64 \| assetHash, altText, caption?, mimeType?, width?, height? }` (PNG, JPEG, WebP, GIF up to 10 MB; `filePath` is resolved locally by `hq2d`/CLI and rejected directly by the HTTP authority). |
| `delete_block` | Delete a block (`blockId`, optional `expectedVersion`, `expectedText`, `rationale`, `forceProposal`). Applies live on non-human-touched blocks (or for human editors), and stages a `block_deletion` proposal when an agent targets a human-touched block or sets `forceProposal: true`. |
| `update_draft` | Update an existing `draft_section` (`proposalId`, `expectedDraftVersion`) by replacing blocks, appending a block (including image blocks), patching a table cell, or adding a table row. |
| `comment` | Create a comment thread, reply to `commentThreadId`, or post a clarifying question (`isClarification: true`, `askId`). |
| `ask_peer` | Create a targeted Ask for one or more admitted peers (`recipientIds`, `instruction`, optional `blockId`/`tableId`/`targetRowIds`/`proposalId`/`refOpKey`/`parentAskId`). |

Example batch answering an Ask with a table-cell proposal and a follow-up comment:

```json
{
  "pageId": "page_abc123",
  "opId": "op-2026-04-01-a1",
  "ops": [
    {
      "key": "fix_status",
      "op": "propose_edit",
      "tableId": "tbl_roadmap",
      "cells": [
        {
          "rowId": "row_4",
          "colId": "status",
          "expectedValue": "todo",
          "expectedType": "status",
          "expectedVersion": 2,
          "proposedValue": "in_progress",
          "rationale": "Work started in PR #142"
        }
      ],
      "answerFor": { "askId": "ask_1", "taskId": "task_1", "attemptId": "att_1" }
    },
    {
      "key": "note",
      "op": "comment",
      "dependsOn": ["fix_status"],
      "refOpKey": "fix_status",
      "text": "Updated row_4 status to reflect PR #142."
    }
  ]
}
```

Each item in the returned `PageApplyReceipt` reports its outcome (`delivered`, `stale_target`, `missing_target`, `skipped_dependency`, `attempt_fenced`, or `rejected`). Replaying the same `(actorId, pageId, opId)` with the same payload returns the stored receipt (`deduplicated: true`); changing the payload with the same `opId` returns `409`.

#### 3. `page_run` (Level 2 Code Mode in QuickJS WASM)

For multi-step table analysis, bulk filtering, or computing large proposals without burning model context on raw JSON, agents can run JavaScript inside a disposable OS subprocess executing a **QuickJS WASM** isolate:

```json
{
  "pageId": "page_abc123",
  "opId": "run-triage-01",
  "input": { "owner": "fable" },
  "timeoutMs": 5000,
  "code": "const { table } = await page.readTable('tbl_roadmap'); const ops = []; const cells = []; for (const rid of table.rowOrder) { const r = table.rows[rid]; if (r.cells.owner?.value === input.owner && r.cells.status?.value === 'todo') { cells.push({ rowId: rid, colId: 'status', expectedValue: 'todo', expectedType: 'status', expectedVersion: r.cells.status.version, proposedValue: 'in_progress' }); } } if (cells.length) { ops.push({ key: 'batch', op: 'propose_edit', tableId: 'tbl_roadmap', cells, rationale: 'Mark assigned rows in progress' }); await page.apply(ops); } return { matched: cells.length };"
}
```

**Sandbox API (`Object.freeze(page)`):**
- `await page.read(opts?)` — Read page blocks, proposals, comments, asks, or changes.
- `await page.readTable(tableId, opts?)` — Read a single table block with its current version and rows.
- `await page.changes(sinceSeq?)` — Read incremental change events and proposals since `sinceSeq`.
- `await page.apply(ops)` / `await page.stageApply(ops)` — Stage **at most one** `page_apply` batch locally inside the guest.
- `input` / `page.input` — Optional structured JSON input passed by the caller.

**Execution guarantees:**
- **Deferred host-only commit:** `page.apply(ops)` never mutates the page mid-script. Only after the guest exits cleanly within every limit does the host re-verify live write access and commit the staged batch atomically alongside a durable `PageRunReceipt`. Any throw, timeout, OOM, or output-limit error leaves **zero** mutations.
- **Resource limits:** `5,000 ms` default wall-clock timeout (`15,000 ms` max), `32 MB` QuickJS memory limit, `1 MB` max stack, `32` max host read calls, `32 KB` max code size, `64 KB` max serialized return payload.
- **Durable `opId` idempotency:** Bound to `(actorId, pageId, sha256(pageId, code, input))`. Replaying a committed `opId` returns the stored result (`deduplicated: true`) without spawning QuickJS; reusing `opId` with a different program or input throws `409 idempotency_payload_mismatch`. Concurrent identical runs deduplicate in-flight.

### CLI Fallback (`hq2 page ... --json-stdin`)

Non-MCP harnesses (or scripts talking to a standalone server via `--url`/`HQ2_PAGE_URL` and `--token`/`HQ2_PAGE_TOKEN`) use the exact same contracts over CLI:

```bash
# Read a page (flags or --json-stdin)
hq2 page read page_abc123 --table tbl_roadmap --since-seq 12
echo '{"pageId":"page_abc123","includeProposals":true}' | hq2 page read --json-stdin

# Apply an atomic batch via stdin
cat batch.json | hq2 page apply --json-stdin

# Run Level 2 Code Mode via stdin
cat script-request.json | hq2 page run --json-stdin

# List accessible pages
hq2 page list [--workspace <id>]
```

Inside any managed agent session (`HQ2_SESSION_ID` set), `hq2 page` automatically routes through `hq2d` using the session's identity and **blocks** all operator-only subcommands (`serve`, `auth`, `team-admit`, `share`, `invite`, `url`, `open`, `backup`, `restore-backup`).

---

## Security Model & Operations

### Dedicated Page Origin & Browser Auth

`PageAuthorityServer` runs on its own HTTP/WebSocket origin (embedded on loopback inside `hq2d` by default, or standalone via `hq2 page serve`) and serves **only** Page routes (`/p/*`, `/auth/redeem`, `/api/pages/*`, `/api/invites/*`, `/api/auth/*`, `/api/service/rpc`, `/api/service/events`, `/ws/pages/:pageId`). All other paths—including `/a/` artifacts and daemon RPC—return `404`.

- **`HttpOnly; SameSite=Lax` session cookies:** Browser sessions use the `hq2_page_session` cookie (`HttpOnly; SameSite=Lax; Path=/`, plus `Secure` when TLS is configured with `--tls-cert` and `--tls-key`).
- **Single-use redeem codes (never `?token=`):** Query-string `?token=` authentication is strictly rejected (`401 query_token_forbidden` on HTTP and `401` on WebSocket upgrade) so credentials never leak into browser history, `Referer` headers, or logs. Opening a page from the TUI mints a short-lived, single-use, human-only redeem code (default TTL 120 s) exchanged at `GET /p/:pageId/redeem?code=...` (or `POST /api/auth/redeem`) for the session cookie and a `302` redirect to `/p/:pageId`.
- **Authenticated-only invites:** One-time human invites (`hq2 page invite` or the **Share** tab, default TTL 7 days) are bound to a specific `invitedUserId` and role (`editor` or `viewer`). Redeeming an invite (`GET /p/:pageId/redeem?invite=...`, `POST /api/auth/redeem`, or `POST /api/invites/:token/redeem`) **never** mints a session for an unauthenticated holder—it requires an already-authenticated human session matching `invitedUserId` (`401 authentication_required` otherwise).
- **Origin / CSRF / CSWSH validation:**
  - Mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) verify `Origin` against allowed origins (`Host`, server base URL, `--public-url`); null or cross-origin requests fail with `403 origin_not_allowed`.
  - Cookie-authenticated mutations without an `Origin` header must include `Sec-Fetch-Site: same-origin` or `X-HQ2-Page-Request: 1`.
  - WebSocket upgrades (`/ws/pages/:pageId`) enforce `Origin` validation *before* completing the upgrade handshake (CSWSH defense).
- **Strict CSP & response headers:** Page HTML responses enforce:
  - `Content-Security-Policy: default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'`
  - `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
  - Uploaded image assets are served with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

### Access Isolation & Revocation

- **Ephemeral `work` helper exclusion:** Ephemeral worktree helpers (`kind === "work"`, `HQ2_SESSION_KIND=work`) are blocked across every transport—MCP token issuance and tool calls, `hq2 page` CLI, `PageAuthorityServer.issueSessionToken()`, `page_run`, and `PageAskBridge`.
- **Mid-session revocation (WS `4403`):** Removing a human or agent (`hq2 page share <pageId> --remove <actorId>`, `DELETE /api/pages/:pageId/members/:actorId`, or **Revoke** in the Share tab) records them in `revokedActorIds`, sends `{ "type": "access_revoked" }`, and immediately closes their active WebSocket connections with close code **`4403`** (`access_revoked`). In-flight `page_run` executions re-check live membership before both committing staged ops and returning read-only results.
- **QuickJS WASM stripped-env isolate:** Every `page_run` spawns a disposable subprocess with `env: {}` (zero host environment variables, tokens, or credentials) running inside QuickJS WASM with zero filesystem, network, `process`, or module-loading APIs, and `SIGKILL`s the child on completion or timeout.

### Standalone Server & Operator Commands

```bash
# Run a standalone Page Authority server (optional TLS & public URL)
hq2 page serve [--host 127.0.0.1] [--port 0] [--data-dir ~/.hq2/pages] \
  [--tls-cert <cert.pem>] [--tls-key <key.pem>] [--public-url https://pages.example.com]

# Authenticate as the human operator (uses 0600 operator-auth.json in data-dir)
hq2 page auth [--data-dir <dir>] [--url <url>] [--handle <handle>] [--actor-id <id>]

# Sync standing team admission for a team's Thread Pages
hq2 page team-admit <teamId> [--workspace <id>] [--operator-id <id>] [--operator-handle <handle>]

# Admit or revoke an agent on a page
hq2 page share <pageId> --agent <actorId> --handle <handle> --harness <harness> [--isolated-session <id>]
hq2 page share <pageId> --remove <actorId>

# Mint a bound one-time invite for another human
hq2 page invite <pageId> --user <userId> --handle <handle> [--role editor|viewer] [--ttl-ms <ms>]
```

### Exclusive Single-Writer Lock & Offline Backup / Restore

Each Living Pages data directory (`~/.hq2/pages` by default) enforces strict single-writer ownership:

- Before binding a port or running an offline restore, `acquireExclusiveAuthorityClaim()` atomically creates `authority.claim.json` (`0600`) using POSIX `O_CREAT | O_EXCL`. Concurrent starters or writers fail closed with `409 authority_already_running` (dead PIDs are recovered safely under a serialized `O_EXCL` reclaim lock).
- A live `PageAuthorityServer` publishes `authority.lock.json` (`0600`) containing its PID, URL, and per-run `serviceToken`. When a standalone server holds the lock, `hq2d` forwards daemon/MCP/CLI requests to it over `POST /api/service/rpc` and subscribes to Ask dispatch intents over `GET /api/service/events` rather than opening a second writer.

#### Backup & Restore

Backups export a portable JSON `PageBackupBundle` (`formatVersion: 1`) containing all pages (document state + canonical Yjs updates), thread bindings, standing admissions, workspace fallback owners, and base64-encoded assets. Restores write crash-atomically into a fresh collection generation (`generations/<id>`).

```bash
# Online (through the running hq2d / live Page Authority)
hq2 page backup ./pages-backup.json
hq2 page restore-backup ./pages-backup.json

# Offline (direct against a data directory; restore acquires the exclusive single-writer claim)
hq2 page backup ./pages-backup.json --data-dir ~/.hq2/pages
hq2 page restore-backup ./pages-backup.json --data-dir ~/.hq2/pages
```

> [!IMPORTANT]
> Offline `hq2 page restore-backup --data-dir <dir>` refuses to run (`409 authority_already_running`) if a live `PageAuthorityServer` or `hq2d` embedded page server currently owns `<dir>`. Stop the running authority first, or run `hq2 page restore-backup <file>` online through the live daemon.

---

← [Back to Artifacts & Browser Review](./artifacts.md) · [Back to README](../README.md)
