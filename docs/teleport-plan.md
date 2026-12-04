# Session & Team Teleport — Design Plan

> **Status:** Parked / Design Complete (not yet implemented)

## Motivation

Engineers frequently start an agent or team locally on a laptop and later want to move that live work onto an always-on workstation or remote SSH machine (or pull a remote session back locally before going offline) **without losing conversation context, working-tree edits, team membership, or live cockpit control**.

Because `hq2d` already maintains a persistent multiplexed RPC channel (`ssh <host> hq2 daemon --stdio`) to every configured SSH host via `RemoteHostProxy`, `hq2` can perform **atomic, symmetric session & team teleportation** across any pair of hosts (`local → remote`, `remote → local`, and `remoteA → remoteB`) with zero manual `ssh`, zero copy-pasted `--resume` commands, and zero split-brain divergence.

---

## Goals & Non-Goals

### Goals
1. **Symmetric host-to-host migration:** Move any session (or entire team) between `local` and any configured SSH host (`mini`, `gpu-box`, etc.), or directly between two remote SSH hosts via the local `hq2d` coordinator.
2. **Continuous `hq2` cockpit control:** Preserve the exact same `session.id`, callsign, title, team membership (`teamId`), cooperation role, Vercel Board `@hq2/<profile>` handle, `autoApprovePermissions`, queued messages, and held wakeups. After cutover, only the session's `@host` changes in the sidebar — stream view, permissions, steering (`^G`), queue controls, and `t` (`ssh -t <host> hq2 attach <id>`) keep working identically.
3. **Zero split-brain:** Guarantee at most one live instance of a session runs at any time. Never retire the source session until the destination host has materialized and verified the bundle; roll back cleanly on any failure.
4. **Clean Git & uncommitted-work transfer:** Support byte-for-byte working-tree transfer (including uncommitted tracked diffs and untracked files) without forcing `wip:` commit pollution into Git history.
5. **Multi-harness support:** Support native session state portability for `claude`, `codex`, and `agy`, while always preserving `hq2`'s own `.items.jsonl` conversation stream (with an explicit opt-in context-handoff fallback for harnesses without portable disk state).

### Non-Goals
- Live migration of running OS child processes (in-flight subshells or dev servers); active turns either finish first or are gracefully interrupted before cutover.
- Teleporting the dedicated `hq2 Assistant` control-plane session (remains local to each host).

---

## User Experience

### 1. TUI Key (`@` in KEYS Mode)
Pressing **`@`** on an Agent row or Team row in KEYS mode (matching the `model@host` sidebar badge) opens the **Teleport Modal**:

- **Source Summary:** `<name> · <harness> (<model>) · <sourceHost> · <cwd> · <branch> (<N> dirty files)`
- **Target Host Picker:** `local` + all configured SSH hosts with live status/RTT (`mini · connected · 9ms`) and target harness availability check.
- **Destination Path:** Auto-mapped from `$HOME`-relative path (`~/git/core-sync` → `<dstHome>/git/core-sync`) plus optional per-host `workspaceRoots` mapping in `HostConfig`, editable inline. Displays `[will git clone origin]` if missing on the destination host and `repoOriginUrl` is known.
- **Working Tree Sync Mode:**
  - **`patch` *(Default when dirty)*** — pushes committed branch to `origin`, bundles `git diff HEAD --binary` + untracked files, checks out exact commit on target, and applies the patch + untracked files (zero `wip:` commits).
  - **`wip-commit`** — commits dirty changes as `wip: teleport <name> (<short-id>)`, pushes branch, and pulls on target.
  - **`branch`** — pushes committed branch and runs `git fetch && git checkout <branch> && git pull --ff-only` on target (requires clean tree unless forced).
  - **`none`** — transfers session & transcript state only (for non-git directories, shared filesystems, or manual repo management).
- **Active Turn Policy *(shown only if `status === "working"`)***:
  - `w` teleport after current turn completes *(default)*
  - `!` interrupt turn & teleport immediately
- **Harness-Specific Toggle *(Claude Code)***:
  - ◉ / ○ Sync project memory/ (`~/.claude/projects/<key>/memory/`) — toggle, on by default

### 2. Composer Slash Command (TYPING Mode)
- `/teleport <host>` (registered in `/` slash-command autocomplete with configured host aliases + `local`).

### 3. CLI
```bash
hq2 teleport <session-or-team> <target-host> [options]

# Examples
hq2 teleport miles mini                        # Move agent to remote SSH host `mini`
hq2 teleport miles local                       # Pull remote agent back to local machine
hq2 teleport sync-protocol mini                # Teleport all members of team `sync-protocol`
hq2 teleport miles mini --git wip-commit       # Override git mode: patch | wip-commit | branch | none
hq2 teleport miles mini --path /srv/core-sync  # Explicit destination directory
hq2 teleport miles mini --interrupt            # Interrupt active turn instead of waiting
```

### 4. Import Modal (`m`) Integration
When browsing discovered unmanaged sessions on a remote SSH host in the Import modal (`m`), add an **Import & teleport to local** toggle (`t`) so external non-`hq2` sessions on remote machines can be pulled locally in one step.

---

## Bundle Format & Data Model

### Schema Additions (`src/shared/protocol.ts`)

```ts
export type TeleportGitMode = "patch" | "wip-commit" | "branch" | "none";

export interface TeleportProvenance {
  fromHost: string;
  fromCwd: string;
  teleportedAt: string;
  generation: number;
}

// Added to AgentSession:
//   teleport?: TeleportProvenance;

// Optional per-host path prefix mapping on HostConfig:
//   pathMappings?: Record<string, string>; // e.g. { "~/git": "/Volumes/work/git" }

export interface TeleportSessionParams {
  target: string; // session id/name or team id/name
  toHost: "local" | string;
  toCwd?: string;
  gitMode?: TeleportGitMode;
  interruptIfBusy?: boolean;
  syncMemory?: boolean;
  allowContextHandoffFallback?: boolean;
  forceOverwrite?: boolean;
}
```

### `TeleportBundle` Payload

1. **Control-Plane Envelope:**
   - `session: AgentSession` (preserving `id`, `name`, `title`, `role`, `teamId`, `boardProfile`, `harness`, `harnessSessionId`, `settings`, `model`, `autoApprovePermissions`, `queuedWakeups`, `persistentRules`)
   - `queuedMessages: Array<{ text: string; source?: UserMessageSource }>` (drained from `ProtocolSessionManager`)
   - `team?: Team` (included when `session.teamId` is present so the target `hq2d` has the `Team` record for autonomous Board polling while `getMergedTeams()` deduplicates by `team.id`)
   - `streamItemsJsonl: string` (`~/.hq2/streams/<session.id>.items.jsonl`)
   - `sourceHome: string` & `sourceCwd: string`
2. **Git Workspace Payload (optional per `gitMode`):**
   - `originUrl?: string`
   - `branch?: string`
   - `headSha?: string`
   - `binaryDiffPatch?: string` (`git diff HEAD --binary` base64)
   - `untrackedTarGzBase64?: string` (`git ls-files --others --exclude-standard` capped to reasonable size guard, e.g. 50 MB, excluding `.git/`, `node_modules/`, and any `.env*` secret files other than `.env.example`)
3. **Native Harness Archive (`harnessTarGzBase64`):**
   Produced and consumed via optional `HarnessAdapter` methods:
   ```ts
   exportTeleportState?(ctx: {
     session: AgentSession;
     homeDir: string;
     syncMemory?: boolean;
   }): Promise<{ archiveTarGz: Buffer; formatVersion: number } | null>;

   importTeleportState?(ctx: {
     session: AgentSession;
     archiveTarGz: Buffer;
     sourceHome: string;
     sourceCwd: string;
     targetHome: string;
     targetCwd: string;
     forceOverwrite?: boolean;
   }): Promise<void>;
   ```

### Per-Harness State & Path Rewriting

| Harness | Exported Paths | Path Rewriting on Import |
| --- | --- | --- |
| **`claude`** | `~/.claude/projects/<srcKey>/<sid>.jsonl`, sidecar `<sid>/**`, `file-history/<sid>/**`, optional `projects/<srcKey>/memory/**` | Computes `<dstKey> = targetCwd.replace(/[^a-zA-Z0-9-]/g, "-")`; rewrites JSONL `"cwd"` fields (`sourceCwd → targetCwd`, `sourceHome → targetHome`) preserving UTF-8 / lone surrogates |
| **`codex`** | Matching `~/.codex/sessions/**/rollout-*-<sid>.jsonl` + matching line in `~/.codex/session_index.jsonl` | Rewrites `session_meta.payload.cwd` in rollout `.jsonl` and upserts `~/.codex/session_index.jsonl` |
| **`agy`** | `~/.gemini/antigravity-cli/brain/<sid>/**` (`metadata.json`, `conversation.json`, `.system_generated/logs/transcript*.jsonl`) | Rewrites `cwd` and `workspace` fields in brain metadata JSON |
| **`grok` / plugins** | Adapter-specific files when implemented; otherwise `null` | If `null` and `allowContextHandoffFallback` is confirmed, starts a fresh harness session seeded with a compact structured handoff prompt built from `streamItemsJsonl` |

*(Round-trip handling: when `session.teleport.generation > 0` or a local backup marker matches `session.id`, re-importing back onto a previously visited host automatically updates its older stale harness transcript without requiring manual `--force`, while still refusing to clobber unrelated external transcripts.)*

---

## 5-Phase Atomic Cutover Protocol

Local `hq2d` orchestrates any `sourceHost → targetHost` transfer over two internal daemon RPCs (`session.teleportExport` and `session.teleportImport`):

1. **Phase 1 — Preflight:**
   - Verify `targetHost` is connected (or local) and `session.harness` is available on `targetHost`.
   - Resolve `targetCwd` (`toCwd` override → `HostConfig.pathMappings` → `$HOME` prefix mapping).
   - Inspect source Git state (verify remote/branch pushability when `gitMode !== "none"`, check untracked size cap).
   - Probe target for unrelated transcript collision.
2. **Phase 2 — Quiesce & Lock Source:**
   - Mark source session `teleporting` in memory (incoming messages/wakeups queue onto `queuedWakeups` / `queue` instead of starting a turn).
   - If busy: await current turn completion (or call `interruptTurn()` if `interruptIfBusy`).
   - Stop protocol child driver (`forAttach: true`) and/or kill `tmux` session cleanly; run final `syncFromDisk`.
3. **Phase 3 — Export Bundle (`session.teleportExport`):**
   - If `gitMode === "wip-commit"`: create WIP commit & push branch.
   - If `gitMode === "patch"` or `"branch"`: push committed `HEAD` to `origin/<branch>` (if ahead) and capture binary diff + untracked archive for `"patch"`.
   - Pack `.items.jsonl`, `AgentSession` + `Team` metadata, queued messages, and harness `archiveTarGz`.
4. **Phase 4 — Stage, Materialize & Verify on Target (`session.teleportImport`):**
   - Extract into a temporary staging directory first.
   - Ensure `targetCwd` exists (auto-cloning `originUrl` if absent), `git fetch origin`, checkout branch/`headSha`, and `git apply --3way` + extract untracked files (for `patch`).
   - Run `adapter.importTeleportState(...)` with path rewriting.
   - Write `~/.hq2/streams/<id>.items.jsonl` + append notice item:
     `── Teleported <sourceHost> → <targetHost> (<targetCwd> · <branch>) ──`
   - Upsert `Team` (if applicable) and `AgentSession` (`host: targetHost`, incremented `teleport.generation`) on target `hq2d`.
   - Re-render `persistentRules` if host/cwd interpolation appears in system rules.
5. **Phase 5 — Commit Cutover (or Rollback):**
   - **On Phase 4 success:** Archive a compact safety snapshot on source (`~/.hq2/teleport-backups/<id>.tgz`, keeping last N), remove `session` from source `hq2d`'s `state.sessions` + `protocolManager`, refresh snapshots, broadcast `snapshot`, and drain any carried-over `queuedMessages` / `queuedWakeups` on `targetHost`.
   - **On any Phase 1–4 error:** Clean up target staging state, clear `teleporting` lock on source, restore source `desiredState`, and surface the exact error in TUI/CLI with zero data loss.

---

## Mixed-Host Team Coordination (`hq2 peers` & `hq2 send`)

When a team spans both `local` and a remote SSH host (e.g., `Evans` on `local` and teleported `Miles` on `mini`):
- **Board Wakeups:** Each host's `boardRouter` polls Vercel Board independently and only wakes sessions in its own `this.state.sessions` — so `Miles@mini` wakes autonomously even when the laptop is asleep, with zero duplicate wakeups when both are online.
- **Direct Peer Messaging (`hq2 peers` / `hq2 send`):**
  - `local → mini`: Already routed via `RemoteHostProxy`.
  - `mini → local`: Extend `attachStdioPeer` (`hq2 daemon --stdio`) so a remote daemon can query its connected parent peer for merged `peers.list` and forward reverse `peer.deliver` calls while the laptop is connected — automatically falling back to posting a `@hq2/<profile>` Board mention (or holding delivery) when the laptop is offline.

---

## Planned Implementation Phases (When Resumed)

1. **Phase 1 — Harness Bundlers & Path Rewriter:** Implement `exportTeleportState` / `importTeleportState` + unit tests for `claude`, `codex`, and `agy` (including JSONL `cwd` rewriting and round-trip idempotency).
2. **Phase 2 — Git Workspace Sync (`patch` / `wip-commit` / `branch` / `none`):** Implement clean binary-diff + untracked bundler, auto-clone on missing `targetCwd`, and rollback-safe `git apply`.
3. **Phase 3 — Daemon Coordinator & Atomic Cutover RPCs:** Wire `session.teleportExport`, `session.teleportImport`, `session.teleport`, team teleport fan-out, and reverse stdio peer routing in `Hq2Daemon`.
4. **Phase 4 — CLI & TUI (`@` Teleport Modal, `/teleport`, `m` Import Pull):** Add `hq2 teleport`, `TeleportModal.tsx`, `/teleport` slash command, and loopback SSH end-to-end tests (`local → remote → local`).
