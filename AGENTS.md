# `hq2` — Architecture & Plugin Authoring Guide

This file is the authoritative operational reference for contributors and coding agents working in the `hq2` repository (and for authoring `hq2` plugins).

## Core Invariants (Never Violate)

1. **Pure-black TUI aesthetic:** The ground (`paper`) is always pure black `#0a0a0c`, in every theme. Neutral surfaces and borders come from the theme tokens in `src/tui/theme.ts` (read them via `T.x` from `tokens.ts`, never hard-code hex) — default `obsidian`: pane `#101014`, elevated `#19191f`, selection `#27272f`, border `#2e2e38`, borderStrong `#444452`; text ink `#ededf0`, dim `#a4a4b0`, muted `#90909c`, faint `#5c5c68`. Brand trail accents are unchanged and identical in every theme (`#6dffa6` mint, `#ffe45c` gold, `#ff5d4d` coral, `#3d6bff` cobalt, `#6c92ff` readable cobalt for `focus`/`link`). Never introduce blue (or any tinted) backgrounds.
   - **Colour semantics:** mint `working` = live / working / success; gold `warn` = needs-you / warning **only**; coral `danger` = error / destructive; `focus` = focus rings, links, selection markers; cobalt = brand trail only (wordmark, trail pulse) — never body text. Section titles are ink/dim, not mint.
   - **Key hints** are two-tone `key label` (`↵ send  esc back`), never `[k]` brackets. There is **one global hint strip** (the footer); dialogs carry their own `KeyHints` row inside their single rounded, titled frame.
2. **Never replace CLI harnesses:** Agents always run their vendor's own native CLI (`claude`, `agy`, `grok`, `codex`, or plugin harnesses); `hq2` never reimplements a harness's agent loop. A session runs in one of two modes: **interactive**, the CLI's TUI inside an isolated PTY on `tmux -L hq2`; or **protocol**, the same CLI driven through its own machine interface (`claude` stream-json, `agy acp --stdio` / `grok agent stdio` over ACP, `codex app-server`) by `hq2d`'s protocol drivers (`src/daemon/protocol-runner.ts`, `src/daemon/protocol/`). Attaching to a protocol session opens the native TUI on the same harness session in tmux.
3. **Zero hardcoding:** Never hardcode personal user handles, Vercel team scopes, or board names anywhere in `hq2`.
4. **Permission & attach safety:** `hq2d` must never send Board wakeup keystrokes to interactive tmux PTYs while `status === "needs_permission"`, `status === "working"`, or `attachedClients > 0` — hold them in `queuedWakeups` until `Stop` returns the session to `idle` with `0` attached clients. For protocol-mode sessions with native non-interrupting steering (`claude`, `codex`, `agy`), human direct messages and human replies in the session's single active Board thread steer in place at the next step (never interrupting and never bypassing pending permissions or questions), while peer messages, unrelated threads, and ambiguous multi-thread runs stay queued.
5. **Scoped worktree management:** `hq2` never creates or deletes Git worktrees automatically for persistent agents — persistent agents always run directly in their target `cwd`. The sole exception is ephemeral work sessions spawned via `hq2 spawn`, which `hq2d` creates under `~/.hq2/worktrees/<id>` and removes on `hq2 spawn done` **only** when `git status` is clean and `HEAD` is merged into `main` (otherwise `hq2d` preserves the worktree and asks the user). Never copy or silently upload local `.env` files into worktrees or remote SSH auto-clones.

## Repository Map

- `bin/hq2.mjs` & `src/cli/index.ts` — Unified CLI & TUI entry point.
- `src/shared/` — Domain types (`protocol.ts`), plugin manifest validator & spec parser (`plugin-protocol.ts`), 73-name musician callsign allocator (`callsigns.ts`), Markdown template engine (`templates.ts`), framing-safe NDJSON RPC (`rpc-stdio.ts`), path helpers (`paths.ts`).
- `src/daemon/` — `hq2d` supervisor (`index.ts`), protocol-mode drivers (`protocol-runner.ts`, `protocol/`), `tmux -L hq2` controller (`tmux.ts`), Git repo inspection & exclude helpers (`worktree.ts`), built-in harnesses (`harnesses/{claude,agy,grok,codex,registry}.ts`), external session importer (`importer.ts`), native hooks receiver (`hooks-receiver.ts`), Vercel Board router (`board-router.ts`), boot persistence (`boot.ts`), SSH federation (`ssh-host.ts`), plugin host/bundler/installer/worker (`plugins/`).
- `src/plugin-sdk/` — `@expect2/hq2-plugin/server` (`server.ts`) and `@expect2/hq2-plugin/client` (`client.tsx`).
- `src/pages/` — Living Pages: authoritative page store & revisions (`store.ts`), page HTTP server (`server.ts`), agent `page_apply` / code-mode runtime (`codemode.ts`, `codemode-worker.ts`), Ask bridge to agent sessions (`ask-bridge.ts`), shared types (`types.ts`), and the browser editor (`web/`). See `docs/living-pages.md`.
- `src/tui/redesign/` — The default workspace TUI (`WorkspaceApp.tsx`): Slack-style sidebar, conversation and agent-session panes, prompt box, team pages, artifact cards, and their models (`model.ts`, `nav-model.ts`, `setup-model.ts`, `read-state.ts`). The older cockpit below stays available via `hq2 --legacy`. Spec: `docs/redesign-spec.md`.
- `src/tui/` — OpenTUI session mount & `suspendTerminal` (`session.tsx`), live colour tokens & `applyTheme` (`tokens.ts`) over the theme presets + contrast helpers (`theme.ts`), client-local prefs in `~/.hq2/tui.json` with `HQ2_THEME` / `HQ2_MOUSE` / `HQ2_REDUCED_MOTION` overrides (`prefs.ts`), Markdown renderer (`markdown.ts`), display-width text helpers (`text-wrap.ts`), ANSI pane parser (`ansi.ts`), plugin view runtime & fault boundary (`plugin-runtime.tsx`), legacy cockpit (`App.tsx`, `hq2 --legacy`) composed from shell regions (`shell/`: header, footer hint strip, sidebar, panes, `ModalHost`), shared presentational primitives (`ui/`: `KeyHints`, `ModePill`, `Tabs`, `Card`, `ModalOverlay`, `Scrollbar`, `SectionLabel`, …), and dialogs (`modals/`, built on `modals/dialog.tsx`; Help content is exported as `HELP_SECTIONS`).
- `native/macos/hq2-viewer/main.swift` — macOS hq2 viewer (one AppKit/WebKit window docked beside the terminal; JSON lines on stdin/stdout). Built on demand into `~/.hq2/bin/hq2-viewer` and driven by `src/tui/viewer/mac-viewer.ts`, which falls back to the browser on any failure. `surface` in `viewer.json` (`hq2 config viewer-surface`) selects viewer or browser.
- `templates/` — Built-in Markdown cooperation-model templates (`jam.md`, `spotlight.md`, `red-team.md`, `delivery.md`, `investigate.md`) and system prompts (`templates/system/`).
- `plugins/desktop-notify/` — Reference daemon plugin (`exec` permission + `hq2 x notify`).
- `plugins/slack/` — First-party Slack bridge & phone approvals plugin (`network`, `approval-control`, `exec` + `hq2 x slack`).
- `docs/` — User guides (`teams-and-cooperation.md`, `board.md`, `navigation-and-shortcuts.md`, `assistant-and-settings.md`, `remote-hosts.md`, `plugins.md`, `slack.md`, `artifacts.md` for browser review of agent artifacts, `living-pages.md` for collaborative Living Pages), architecture spec (`spec.md`), redesign specification (`redesign-spec.md`), visual mockups (`mockups.md`), a comparison with Orca Bots (`orca-bots.md`), and parked feature design plans (`teleport-plan.md`).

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

- **Plugins are not sandboxed.** An installed plugin runs as trusted code with the user's access: its server code runs in a `hq2d` worker thread and its client views in the TUI process, and either can import Node built-ins (`node:fs`, `node:child_process`, `fetch`, …). Install only plugins you trust.
- **Declared permissions are what `hq2` does on the plugin's behalf.** They must be declared in the manifest and explicitly approved (`--yes` or confirmation), and are recorded in `~/.hq2/plugins/lock.json`:
  - `"exec"` — `ctx.exec(cmd, args)`
  - `"network"` — outbound network access
  - `"session-control"` — `ctx.wakeSession()`, `ctx.sendKeys()`, `ctx.spawnTeam()`
  - `"board"` — `ctx.postBoard()`
- **The host enforces them.** `PluginHost.handleWorkerCall` (`src/daemon/plugins/plugin-host.ts`) checks every worker call against `WORKER_CALL_PERMISSIONS` and the plugin's *current* approved permissions, refuses unknown methods, and refuses everything from disabled, removed or stale workers. The SDK's in-worker check (`runner.ts`) only gives early errors. `exec` and network never go through the host, so for those the approval records intent rather than a boundary. Any new host method must be added to `WORKER_CALL_PERMISSIONS`.
- Plugin storage (`~/.hq2/plugins/storage/<id>.json`) is written `0600` in a `0700` directory.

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
import { Card, defineClientPlugin, KeyHints, PluginBadge, PluginPanel, SectionLabel } from "@expect2/hq2-plugin/client";

export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot, width }) => (
    <PluginPanel title="Custom View">
      <SectionLabel label="sessions" count={snapshot.sessions.length} />
      <PluginBadge label={`${snapshot.sessions.length} sessions`} tone="working" />
      <Card title="Details">{/* … */}</Card>
      <KeyHints hints={[{ key: "r", label: "refresh" }]} width={width - 4} />
    </PluginPanel>
  ));
});
```

Client views run on the host's React/OpenTUI instances (the bundler shims `react`, the JSX runtime and the SDK to `globalThis.__HQ2_PLUGIN_RUNTIME__`), so the SDK re-exports hq2's own primitives: `PluginPanel`, `PluginBadge`, `Card`, `SectionLabel`, `KeyHints`, `Rule`, `EmptyState`, `Scrollbar`, `toneColor`, `truncateToWidth`, plus live read-only tokens (`PLUGIN_TOKENS`, `token(name)`, `activeThemeName()`). All of them are importable by name (the bundler's static shim list in `src/daemon/plugins/bundler.ts` must match `PLUGIN_CLIENT_EXPORTS`; a test enforces it). See `docs/plugins.md`.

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
