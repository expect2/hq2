# `hq2` — Architecture & Plugin Authoring Guide

This file is the authoritative operational reference for contributors and coding agents working in the `hq2` repository (and for authoring `hq2` plugins).

## Core Invariants (Never Violate)

1. **Pure-black TUI aesthetic:** All OpenTUI surfaces use neutral obsidian/pitch black (`#0a0a0c` / `#0d0d10` / `#1c1c22` / `#222228`) with the `hq2` brand trail accents (`#6dffa6` mint, `#ffe45c` gold, `#ff5d4d` coral, `#3d6bff` / `#6c92ff` cobalt). Never introduce blue backgrounds.
2. **Never replace CLI harnesses:** Agents always run their native interactive CLI (`claude`, `agy`, `grok`, `codex`, or plugin harnesses) inside isolated PTYs on `tmux -L hq2`.
3. **Zero hardcoding:** Never hardcode personal user handles, Vercel team scopes, or board names anywhere in `hq2`.
4. **Permission & attach safety:** `hq2d` must never send Board wakeup keystrokes while `status === "needs_permission"`, `status === "working"`, or `attachedClients > 0` — hold them in `queuedWakeups` until `Stop` returns the session to `idle` with `0` attached clients.
5. **No automatic worktree management:** `hq2` never creates or deletes Git worktrees automatically — agents run directly in their target `cwd` (templates or board instructions can ask agents to create branches/worktrees when needed). Never silently upload local `.env` files to remote SSH auto-clones.

## Repository Map

- `bin/hq2.mjs` & `src/cli/index.ts` — Unified CLI & TUI entry point.
- `src/shared/` — Domain types (`protocol.ts`), plugin manifest validator & spec parser (`plugin-protocol.ts`), 73-name musician callsign allocator (`callsigns.ts`), Markdown template engine (`templates.ts`), framing-safe NDJSON RPC (`rpc-stdio.ts`), path helpers (`paths.ts`).
- `src/daemon/` — `hq2d` supervisor (`index.ts`), `tmux -L hq2` controller (`tmux.ts`), Git repo inspection & exclude helpers (`worktree.ts`), built-in harnesses (`harnesses/{claude,agy,grok,codex,registry}.ts`), external session importer (`importer.ts`), native hooks receiver (`hooks-receiver.ts`), Vercel Board router (`board-router.ts`), boot persistence (`boot.ts`), SSH federation (`ssh-host.ts`), plugin host/bundler/installer/worker (`plugins/`).
- `src/plugin-sdk/` — `@expect2/hq2-plugin/server` (`server.ts`) and `@expect2/hq2-plugin/client` (`client.tsx`).
- `src/tui/` — OpenTUI session mount & `suspendTerminal` (`session.tsx`), pure-black tokens (`tokens.ts`), ANSI pane parser (`ansi.ts`), plugin view runtime & fault boundary (`plugin-runtime.tsx`), main 2-pane cockpit (`App.tsx`), and modals (`modals/`).
- `templates/` — Built-in Markdown cooperation-model templates (`jam.md`, `spotlight.md`, `red-team.md`, `delivery.md`, `investigate.md`) and system prompts (`templates/system/`).
- `plugins/desktop-notify/` — Reference daemon plugin (`exec` permission + `hq2 x notify`).
- `docs/` — User guides (`teams-and-cooperation.md`, `board.md`, `navigation-and-shortcuts.md`, `assistant-and-settings.md`, `remote-hosts.md`, `plugins.md`), architecture spec (`spec.md`), visual mockups (`mockups.md`), and parked feature design plans (`teleport-plan.md`).

## Authoring `hq2` Plugins

Plugins are GitHub repositories or local directories containing an `hq2-plugin.json` manifest and plain TypeScript/TSX source files (zero `node_modules` or build step required; `hq2` bundles via `esbuild` on install).

### Manifest (`hq2-plugin.json`)

```json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "0.1.0",
  "description": "What this plugin does",
  "host": "daemon",
  "permissions": ["session-control"],
  "server": "./src/server.ts",
  "client": "./src/client.tsx",
  "templates": ["./templates/custom.md"],
  "skill": "./SKILL.md",
  "contributes": {
    "harnesses": [{ "id": "pi", "name": "Pi Agent", "binary": "pi" }],
    "views": [{ "id": "main", "title": "My View", "shortcut": "u" }],
    "cli": [{ "subcommand": "my-cmd", "description": "Run custom command" }]
  }
}
```

### Permissions Model

- Plugins default to read-only observation (`permissions: []`).
- Elevated capabilities must be declared and explicitly approved (`--yes` or confirmation):
  - `"exec"` — `ctx.exec(cmd, args)`
  - `"network"` — outbound network access
  - `"session-control"` — `ctx.wakeSession()`, `ctx.sendKeys()`, `ctx.spawnTeam()`
  - `"board"` — `ctx.postBoard()`

### Server Entrypoint (`src/server.ts`)

```ts
import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  ctx.onSessionEvent((event) => {
    // React to session.updated, board.activity, etc. 24/7 inside hq2d
  });

  ctx.registerHarness({
    id: "custom",
    name: "Custom CLI",
    binary: "custom-agent",
    buildStartCommand: (c) => ({ argv: ["custom-agent", c.prompt ?? ""] }),
    buildResumeCommand: (c) => ({ argv: ["custom-agent", "--resume", c.session.harnessSessionId ?? ""] }),
  });

  ctx.handleCli("hello", async (args) => `Hello from ${ctx.pluginId}: ${args.join(" ")}`);
  ctx.registerRpc("status", async () => ({ count: (await ctx.listSessions()).length }));
});
```

### Client View Entrypoint (`src/client.tsx`)

```tsx
import { defineClientPlugin, PluginPanel, PluginBadge } from "@expect2/hq2-plugin/client";

export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot }) => (
    <PluginPanel title="Custom View">
      <PluginBadge label={`${snapshot.sessions.length} sessions`} tone="working" />
    </PluginPanel>
  ));
});
```

### Commands

```bash
hq2 plugin init ./my-plugin --id my-plugin
hq2 plugin install ./my-plugin --link --yes   # Live hot-reload on file save
hq2 plugin install owner/repo#v0.1.0 --yes    # Pins 40-char SHA in ~/.hq2/plugins/lock.json
hq2 x <subcommand> [args...]
```

## Verification Commands

```bash
bun run typecheck
bun run build
bun run test
```
