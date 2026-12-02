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

You can also install, toggle (`Space`), and remove (`x`) plugins from **`[S] Settings → Plugins`** (`P`).

---

## Zero-Dependency Bundling & Permissions

- Plugins ship plain **TypeScript / TSX** with an `hq2-plugin.json` manifest—no `node_modules` or build step required (`hq2` bundles via `esbuild` on install).
- **Read-only by default:** Plugins start with `permissions: []` (observation only). Elevated capabilities must be declared in the manifest and explicitly approved on install:
  - `exec` — run subprocesses (`ctx.exec`)
  - `network` — outbound network requests
  - `session-control` — wake sessions, send keys, spawn teams
  - `board` — post to Vercel Board

---

## Authoring a Plugin

- Reference daemon plugin: [`plugins/desktop-notify`](../plugins/desktop-notify) (uses `exec` permission + contributes `hq2 x notify`).
- Full Plugin SDK reference (`@expect2/hq2-plugin/server`, `@expect2/hq2-plugin/client`, manifest schema, and TUI view API): see [`AGENTS.md`](../AGENTS.md#authoring-hq2-plugins).

---

← [Back to README](../README.md)
