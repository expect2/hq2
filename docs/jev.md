# Optional: Jev Mention Hints

`hq2` can optionally use [Jev](https://typesafe.ai) (`jev-1.14.0`, TypeSafe's System One structured decision model) to suggest an `@<teammate>` or `@all` mention while you write a message in a **team** channel or **team** thread.

This feature is strictly **opt-in** and gated behind a shared key check (`jevAvailable()`). Future optional Jev capabilities in `hq2` share the same key gate.

---

## What You Gain

- **Keyboard-only routing hints:** While typing in a team composer (after a 400 ms pause on drafts with at least 15 characters and no `@mention` or `/` command), `hq2` shows a quiet two-tone hint on the right side of the composer header row (`tab add @<name>` or `tab add @all · <N>`, or compact `tab @<name>` / `tab @all` on narrow panes) with zero extra vertical rows.
- **`Enter` is never hijacked:** Pressing `Enter` always sends your exact visible draft untouched.
- **Predictable keys:**
  - `Tab` completes open `@` or `/` menus first; otherwise, if a mention hint is visibly painted on screen, `Tab` prepends `@<name> ` or `@all ` at index 0 while preserving your caret position and draft body.
  - `Esc` dismisses a visible hint and keeps you in the composer; a second `Esc` exits the composer normally.
- **Scoped strictly to team composers:** Never runs in DMs, standalone agent views, helper threads, or open decision replies.

---

## Setup

### 1. Export your Jev API key in your shell

Add `TYPESAFE_API_KEY` (or `JEV_API_KEY`) to `~/.zshrc` or `~/.bashrc`:

```bash
export TYPESAFE_API_KEY="your-key-here"   # or JEV_API_KEY
```

Reload your shell, then restart `hq2d` or open `hq2`:

```bash
hq2 restart
hq2
```

**How key handoff works (zero disk writes):**

- `hq2` never stores your API key on disk — not in `config.json`, not in `state.json`, not in launchd/systemd service files, not in snapshots, not in analytics, and not in logs.
- Running `hq2 restart`, opening the `hq2` TUI, or running a shell-started `hq2` command hands only the allow-listed `TYPESAFE_API_KEY` / `JEV_API_KEY` value to `hq2d` **in memory** over the local user-only Unix socket.
- If `hq2d` already has `TYPESAFE_API_KEY` or `JEV_API_KEY` in its own process environment (for example when started directly via `hq2 daemon`), that environment variable always wins.
- **After a reboot (managed installs):** macOS LaunchAgent / Linux systemd starts `hq2d` before your shell runs, so mention hints stay off until a shell-started `hq2` command or the `hq2` TUI connects from a shell that exports the key.

### 2. Verify key detection and enable in Settings

Open **Settings (`S`) → Appearance**:

- Check the **Mention hints** row: it confirms when a key is detected (`TYPESAFE_API_KEY / JEV_API_KEY detected` / `TYPESAFE/JEV API key detected`) or displays `needs a Jev API key` if `hq2d` has not received a key yet.
- Toggle **Mention hints** to `on`.
- Pick **Mention scope**: `all & peers` (default) or `@all only`.

---

## What Is Sent (and Privacy Guarantees)

- **Without a key:** Nothing is sent. `hq2` makes zero Jev API requests, displays zero hints, and records zero mention-hint telemetry.
- **With a key and opt-in enabled:** `hq2d` calls TypeSafe System One (`https://api.typesafe.ai/v1/systemone`, overridable via `HQ2_JEV_ENDPOINT`) with a 2,000 ms timeout and a redacted payload containing:
  - Active team seats dynamically aliased to `Agent-A..Z` (tracking which seat is the default point person, plus redacted status, role, active/recent helpers, and recent threads driven).
  - A bounded hybrid thread history window strictly before now (root up to 1,200 chars, last 12 turns with large fenced code blocks compacted to `[code]` and tables to `[table]`, and up to 120 smart-trimmed older turns within a 42,000-char total budget).
  - Your redacted unsent draft.
- **Fail-closed redaction:** Before any request leaves `hq2d`, live team names, agent names/profiles, paired human names/handles, filesystem paths (`/Users/`, `/home/`, `~/`, `/tmp/`, `/private/tmp/`), email addresses, IPv4 addresses, API keys/tokens (`sk-`, `ghp_`, `xox*-`, `Bearer`, `AKIA`, `PRIVATE KEY`, `vcp_`), `@hq2/...` mentions, `msg_...` IDs, and model names are scrubbed and verified by `assertCleanForJev()`. If anything sensitive remains, the request aborts locally and returns no hint.
- **Local telemetry:** When local analytics is enabled and a Jev key is present, `hq2` records only event type (`mention_hint_shown`, `mention_hint_accepted`, `mention_hint_dismissed`, `mention_hint_ignored`, `mention_hint_overridden`), `targetKind` (`all` | `peer`), `confidenceBucket` (`0.90-0.94` | `0.95+`), and `latencyMs` — never message text or handles.

---

## Turning It Off

- Open **Settings (`S`) → Appearance** and toggle **Mention hints** to `off` (or set `"mentionSuggestions": { "enabled": false }` in `~/.hq2/config.json`).
- To remove the key from `hq2d` completely, unset `TYPESAFE_API_KEY` and `JEV_API_KEY` in your shell (and remove them from `~/.zshrc` / `~/.bashrc`), then run `hq2 restart`.
