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

### 1. Provide a Jev API key

Set `TYPESAFE_API_KEY` (or `JEV_API_KEY`) in the environment where `hq2d` runs:

```bash
export TYPESAFE_API_KEY="your-key-here"
hq2 restart
```

Alternatively, store the key in global `~/.hq2/config.json` (never in a repository's `.hq2/config.json`; `hq2` ignores repo-level `jev` and `mentionSuggestions` settings and never exposes keys in snapshots or logs):

```json
{
  "jev": {
    "apiKey": "your-key-here"
  },
  "mentionSuggestions": {
    "enabled": true,
    "scope": "all_and_peers",
    "threshold": 0.9
  }
}
```

### 2. Enable in Settings

Open **Settings** (`S`) → **Appearance**:

- **Mention hints:** Toggle `on` (shows `needs a Jev API key` if no key is configured).
- **Mention scope:** Choose `all & peers` (default) or `@all only`.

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

- Open **Settings (`S`) → Appearance** and toggle **Mention hints** to `off`, or set `"mentionSuggestions": { "enabled": false }` in `~/.hq2/config.json`.
- To disable all Jev features completely, unset `TYPESAFE_API_KEY` and `JEV_API_KEY` (and remove `jev.apiKey` from `~/.hq2/config.json`), then run `hq2 restart`.
