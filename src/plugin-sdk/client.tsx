import type { ComponentType, ReactNode } from "react";
import type { DaemonSnapshot } from "../shared/protocol.js";
import { truncateToWidth } from "../tui/text-wrap.js";
import { getActiveThemeName, T, type ThemeName } from "../tui/tokens.js";
import { Card, EmptyState, KeyHints, Rule, Scrollbar, SectionLabel, toneColor, type Tone } from "../tui/ui/index.js";

/**
 * `@expect2/hq2-plugin/client` — TUI view SDK for hq2 plugins.
 *
 * Bundled plugin code never ships its own React / OpenTUI / SDK copy: hq2's esbuild step rewrites
 * `react`, `@opentui/react/jsx-runtime` and this module to shims that read the host's live
 * instances from `globalThis.__HQ2_PLUGIN_RUNTIME__` (installed by `src/tui/plugin-runtime.tsx`).
 * Every component exported here therefore renders with the host's React and reads the host's live
 * theme tokens — the same primitives hq2's own screens use.
 */

export interface PluginViewProps {
  snapshot: DaemonSnapshot;
  rpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  width: number;
  height: number;
}

export interface ClientPluginContext {
  readonly pluginId: string;
  registerView(viewId: string, component: ComponentType<PluginViewProps>): void;
}

export type ClientPluginActivate = (ctx: ClientPluginContext) => void | (() => void);

export function defineClientPlugin(activate: ClientPluginActivate): ClientPluginActivate {
  return activate;
}

// ── Tokens ─────────────────────────────────────────────────────────────────────────────────────

/** Colour token names a plugin may read. */
export type PluginTokenName =
  | "paper"
  | "pane"
  | "elevated"
  | "selection"
  | "border"
  | "borderStrong"
  | "ink"
  | "dim"
  | "muted"
  | "faint"
  | "working"
  | "warn"
  | "danger"
  | "focus"
  | "link"
  | "cobalt";

const TOKEN_NAMES: readonly PluginTokenName[] = [
  "paper",
  "pane",
  "elevated",
  "selection",
  "border",
  "borderStrong",
  "ink",
  "dim",
  "muted",
  "faint",
  "working",
  "warn",
  "danger",
  "focus",
  "link",
  "cobalt",
];

/**
 * Read-only, live view of hq2's colour tokens (follows the active theme: `obsidian`,
 * `high-contrast`, `soft`). Semantics: `working` mint = live/success · `warn` gold = needs-you /
 * warning only · `danger` coral = error/destructive · `focus` = focus, links, selection markers ·
 * `cobalt` = brand trail only. Read at render time; never cache the values across renders.
 */
export const PLUGIN_TOKENS: Readonly<Record<PluginTokenName, string>> = Object.freeze(
  Object.defineProperties(
    {},
    Object.fromEntries(
      TOKEN_NAMES.map((name) => [name, { enumerable: true, get: () => T[name] }]),
    ),
  ) as Record<PluginTokenName, string>,
);

/** Returns the live hex colour for a token (e.g. `token("focus")`). */
export function token(name: PluginTokenName): string {
  return T[name];
}

/** Name of the active hq2 theme. */
export function activeThemeName(): ThemeName {
  return getActiveThemeName();
}

// ── Shared primitives (same components hq2's own screens use) ─────────────────────────────────

export { Card, EmptyState, KeyHints, Rule, Scrollbar, SectionLabel, toneColor, truncateToWidth };
export type { CardProps, CardTone, EmptyStateProps, KeyHint, KeyHintsProps, RuleProps, ScrollbarProps, SectionLabelProps, Tone } from "../tui/ui/index.js";

export type PluginBadgeTone = "default" | "working" | "warn" | "danger" | "focus";

function badgeColor(tone: PluginBadgeTone | undefined): string {
  if (!tone || tone === "default") return T.dim;
  return toneColor(tone as Tone);
}

/**
 * Plugin view frame: one rounded, titled panel on the elevated surface (label in the border,
 * optional subtitle in the bottom border). Fills its parent.
 */
export function PluginPanel(props: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <box
      flexDirection="column"
      backgroundColor={T.elevated}
      border
      borderStyle="rounded"
      borderColor={T.borderStrong}
      title={` ${props.title} `}
      titleColor={T.ink}
      titleAlignment="left"
      bottomTitle={props.subtitle ? ` ${props.subtitle} ` : undefined}
      bottomTitleAlignment="right"
      paddingLeft={1}
      paddingRight={1}
      flexGrow={1}
    >
      {props.children}
    </box>
  );
}

/** Small status badge: `● label` in the tone colour (no brackets). */
export function PluginBadge(props: { label: string; tone?: PluginBadgeTone }) {
  const fg = badgeColor(props.tone);
  return (
    <text wrapMode="none" height={1}>
      <span fg={fg}>{"● "}</span>
      <span fg={props.tone && props.tone !== "default" ? T.ink : T.dim}>{props.label}</span>
    </text>
  );
}

/**
 * Names of every runtime export of this module. hq2's plugin bundler re-exports exactly these
 * names from the host bridge, so they are importable by name from bundled plugins.
 */
export const PLUGIN_CLIENT_EXPORTS = [
  "defineClientPlugin",
  "PluginPanel",
  "PluginBadge",
  "PLUGIN_TOKENS",
  "token",
  "activeThemeName",
  "Card",
  "EmptyState",
  "KeyHints",
  "Rule",
  "Scrollbar",
  "SectionLabel",
  "toneColor",
  "truncateToWidth",
  "PLUGIN_CLIENT_EXPORTS",
] as const;
