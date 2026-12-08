# Research: opening a URL as an iTerm2 browser split pane

Status: research only, 2026-12-08. Nothing below was run against the live iTerm2.
Target: iTerm2 3.7.7 at `/Applications/iTerm.app`.

## Verdict

Feasible. Use the **Python API**. AppleScript can create the split, but it cannot load a URL:
the app binary rejects `load_url` unless it comes from a Python script ("load_url must be called from a Python script").

Flow: find hq2's own session from `ITERM_SESSION_ID`, then `async_split_pane(profile=<browser profile>)`, then `async_load_url(url)` on the new session.
Later URLs call `async_load_url` on the same session again.

## Evidence

| Fact | Source |
|---|---|
| Set up the browser by installing the plugin, then setting Profile Type to Web Browser | https://iterm2.com/documentation-web.html, https://iterm2.com/browser-plugin.html (the plugin goes in `/Applications`; iTerm2 finds it on its own) |
| Profile key `"Custom Command": "Browser"` selects a browser profile; key `"Initial URL"` sets the start URL | iTerm2 source `sources/Settings/Profiles/ITAddressBookMgr.h` (`KEY_CUSTOM_COMMAND`, `KEY_INITIAL_URL`). The human's existing "Web Browser" profile has `Custom Command = Browser`, which confirms the value. |
| Dynamic Profiles accept every profile key; `Guid` and `Name` are required | https://iterm2.com/documentation-dynamic-profiles.html |
| AppleScript `split vertically/horizontally … with profile "X" [command "…"]` returns the new session. There is no URL command or property. | `/Applications/iTerm.app/Contents/Resources/iTerm2.sdef` |
| `Session.async_load_url(url, timeout)`, `async_split_pane(vertical, before, profile, profile_customizations)`, `LocalWriteOnlyProfile.set_initial_url` | iTerm2 source `api/library/python/iterm2/iterm2/session.py` and `profile.py`; https://iterm2.com/documentation-web.html ("Python API") |
| 3.7.7 includes `load_url`, including the Oct-2026 "prompt answered after the script stopped waiting" fix | `strings` on the 3.7.7 binary |
| The Python API server is already enabled (`EnableAPIServer = 1`) | `~/Library/Preferences/com.googlecode.iterm2.plist` (read only) |
| The plugin exists at `~/Downloads/iTermBrowserPlugin.app`, not in `/Applications`, and a "Web Browser" profile already exists | `mdfind`, preferences plist (read only) |
| Cookies persist per profile user in `WKWebsiteDataStore(forIdentifier:)`. "Dev Null Mode" uses a non-persistent store. | source `sources/Browser/Core/iTermBrowserManager.swift` |
| `http://localhost` and `http://127.0.0.1` are allowed by ATS: `NSAllowsLocalNetworking` plus insecure-HTTP exceptions for both hosts | `Info.plist` `NSAppTransportSecurity` |

## Caveats

- **The first `load_url` for each domain prompts the human.** After approval the domain is remembered globally. Manage approvals in Settings › General › Magic › Manage Permissions. The call blocks until the human answers or the timeout expires.
- **`ITERM_SESSION_ID` exists only in the process that iTerm2 spawned**: the hq2 TUI client. hq2d and agents run under `tmux -L hq2` and do not inherit it. The TUI must pass it along, or run the script itself. Format: `w0t1p0:<UUID>`; the UUID is the Python `session_id`.
- If the human uses tmux `-CC` integration, a split of a tmux pane always gets the tmux profile, not the browser profile (`async_split_pane` docstring).
- **Focus**: iTerm2 normally makes a new split the active pane. The script calls `async_activate()` on hq2's session to give focus back. Verify this live. In browser panes, ⌘[ and ⌘] mean Back/Forward, not pane switching (documentation-web.html).
- An external script may get a one-time "allow connection" prompt from iTerm2, depending on the API security settings.
- The `iterm2` package is on PyPI; the latest is 2.33. It must be recent enough to have `async_load_url`.
- Not found: an escape sequence or AppleScript command that changes a browser pane's URL. `async_eval_javascript` (`window.location=…`) is newer and is not in the 3.7.7 strings.

## Step 1: optional Dynamic Profile

Run this only with the human's consent; it creates a profile. The human's existing "Web Browser" profile also works.
Path: `~/Library/Application Support/iTerm2/DynamicProfiles/hq2-browser.json`

```json
{
  "Profiles": [
    {
      "Name": "hq2 Browser",
      "Guid": "6B1F6E0A-4B2C-4D8E-9A31-2F0C8E7B5D41",
      "Custom Command": "Browser",
      "Initial URL": "about:blank"
    }
  ]
}
```

## Step 2: script for the human to run from an iTerm2 pane (not inside tmux)

```bash
python3 -m venv ~/.hq2/iterm-venv && ~/.hq2/iterm-venv/bin/pip install -U iterm2
~/.hq2/iterm-venv/bin/python iterm2-browser-pane.py "http://localhost:3000" "Web Browser"
```

```python
#!/usr/bin/env python3
# iterm2-browser-pane.py URL [PROFILE]  — open or reuse an hq2 browser split beside this session.
import os, sys, iterm2

URL = sys.argv[1]
PROFILE = sys.argv[2] if len(sys.argv) > 2 else "hq2 Browser"
TAG = "user.hq2_browser"          # session variable that marks our pane

async def main(connection):
    app = await iterm2.async_get_app(connection)
    me_id = os.environ["ITERM_SESSION_ID"].split(":", 1)[1]
    me = app.get_session_by_id(me_id)
    if me is None:
        sys.exit("ITERM_SESSION_ID not found in this iTerm2 instance")
    tab = me.tab
    # Reuse: look in this tab for a session tagged by an earlier run.
    browser = None
    for s in tab.sessions:
        if await s.async_get_variable(TAG) == "1":
            browser = s
            break
    if browser is None:
        browser = await me.async_split_pane(vertical=True, profile=PROFILE)
        await browser.async_set_variable(TAG, "1")
    await browser.async_load_url(URL)   # may prompt once per domain
    await me.async_activate()           # give keyboard focus back to hq2

iterm2.run_until_complete(main)
```

Expected result: the first run adds a vertical browser pane to the right of hq2 and loads the URL. Later runs load into the same pane. Close the pane to reset.
