# Plugins

Extend `hq2` directly from GitHub repositories or local folders with custom **coding CLIs/harnesses**, **24/7 daemon automations**, **team & system templates**, **agent CLI subcommands (`hq2 x <cmd>`)**, and **custom TUI tabs**.

---

## Installing & Managing Plugins

```bash
hq2 plugin install owner/repo                 # Pins exact 40-char commit SHA
hq2 plugin install owner/repo#v0.2.0          # Pin a tag, branch, or commit SHA
hq2 plugin install ./my-plugin --link         # Local symlink with live hot-reload
hq2 plugin init ./my-plugin --id my-plugin    # Scaffold a starter TypeScript/TSX plugin
hq2 plugin list
hq2 plugin update [id]
hq2 plugin disable <id>
hq2 plugin remove <id>
```

You can also install (`i`), toggle (`Space`), and remove (`x`) plugins from **Settings → Plugins** (`S`, or `P` directly).

---

## Zero-Dependency Bundling & Permissions

- Plugins ship plain **TypeScript / TSX** with an `hq2-plugin.json` manifest—no `node_modules` or build step required (`hq2` bundles via `esbuild` on install).
- **Install only plugins you trust.** An installed plugin runs as trusted code with your user's access. Its server code runs in a worker thread inside `hq2d`, its views inside `hq2`, and both can use Node directly (read and write files, start processes, open network connections). `hq2` does not sandbox it.
- **Permissions are what `hq2` will do on the plugin's behalf.** A plugin declares them in its manifest and you approve them on install (`--yes` or the confirmation prompt):
  - `exec` — run subprocesses (`ctx.exec`)
  - `network` — outbound network requests
  - `session-control` — wake sessions, send keys, spawn teams
  - `board` — post to Vercel Board
- **`hq2d` enforces them on every call.** If a plugin asks `hq2d` to send keys, wake a session, spawn a team or post to the Board without the matching approved permission, `hq2d` refuses, even if the plugin bypasses the SDK. A disabled or removed plugin gets nothing. Reading sessions, teams, templates and the plugin's own storage needs no permission.
- **Permissions do not limit the plugin's own code.** `exec` and `network` happen inside the plugin, not through `hq2d`, so a plugin can do both without asking. The approval tells you what it intends to do. It does not stop it.
- **Storage is private to your user.** `ctx.storage` lives in `~/.hq2/plugins/storage/<id>.json`, written with mode `0600` in a `0700` directory.

---

## TUI Views: `@expect2/hq2-plugin/client`

Plugin views render inside `hq2` with the **host's** React, OpenTUI and theme: on install, `esbuild` rewrites `react`, the JSX runtime and `@expect2/hq2-plugin/client` to shims that read the live host instances (`globalThis.__HQ2_PLUGIN_RUNTIME__`), so a bundled plugin never carries its own copy and there are no duplicate-React traps. That also means your view uses the exact same primitives as `hq2`'s own screens and follows the active theme.

| Export | What it is |
| --- | --- |
| `defineClientPlugin(activate)` | Entry point; call `ctx.registerView(id, Component)` |
| `PluginPanel` `{ title, subtitle? }` | The view frame: one rounded panel with the title in the border (subtitle in the bottom border) |
| `PluginBadge` `{ label, tone? }` | `● label` status badge; `tone`: `default` · `working` · `warn` · `danger` · `focus` |
| `Card` `{ title, tone?, bottomTitle? }` | Rounded, titled card (`neutral` · `info` · `warn` · `danger`) |
| `SectionLabel` `{ label, count? }` | Small dim upper-case section heading (`RECENT 3`) |
| `KeyHints` `{ hints, width }` | Two-tone `key label` hint row; drops low-priority hints when narrow |
| `Rule` `{ width? }` | Hairline separator |
| `EmptyState` `{ title, hints?, keyHints?, width }` | Centred empty-state block |
| `Scrollbar` `{ total, visible, offset, height }` | 1-column scrollbar for your own scrolling lists |
| `toneColor(tone)` · `truncateToWidth(text, cols)` | Tone → colour; display-width-aware truncation |
| `PLUGIN_TOKENS` · `token(name)` · `activeThemeName()` | Read-only, live colour tokens (`paper`, `pane`, `elevated`, `selection`, `border`, `borderStrong`, `ink`, `dim`, `muted`, `faint`, `working`, `warn`, `danger`, `focus`, `link`, `cobalt`) |

Follow `hq2`'s colour semantics: `working` (mint) = live / success, `warn` (gold) = needs-you / warning only, `danger` (coral) = error / destructive, `focus` = focus, links and selection markers, `cobalt` = brand trail only. Read tokens at render time (they change when the user switches theme) and write key hints as `key label`, never `[k]`.

```tsx
import {
  Card,
  defineClientPlugin,
  KeyHints,
  PLUGIN_TOKENS,
  PluginBadge,
  PluginPanel,
  SectionLabel,
} from "@expect2/hq2-plugin/client";

export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot, width }) => (
    <PluginPanel title="Deploys" subtitle="v0.2.0">
      <SectionLabel label="sessions" count={snapshot.sessions.length} />
      <PluginBadge label="healthy" tone="working" />
      <Card title="Last deploy">
        <text fg={PLUGIN_TOKENS.ink}>main → production</text>
      </Card>
      <KeyHints hints={[{ key: "r", label: "refresh" }]} width={width - 4} />
    </PluginPanel>
  ));
});
```

Every export listed above can be imported by name (the default export also exposes them all as one object). If a view throws, `hq2` shows a coral "Plugin view error" card in its place and keeps running.

---

## Authoring a Plugin

- Reference daemon plugin: [`plugins/desktop-notify`](../plugins/desktop-notify) (uses `exec` permission + contributes `hq2 x notify`).
- First-party Slack bridge & phone approvals plugin: [`plugins/slack`](../plugins/slack) — see [Slack Integration & Phone Approvals](./slack.md).
- Full Plugin SDK reference (`@expect2/hq2-plugin/server`, `@expect2/hq2-plugin/client`, manifest schema, and TUI view API): see [`AGENTS.md`](../AGENTS.md#authoring-hq2-plugins).

---

← [Back to README](../README.md)
