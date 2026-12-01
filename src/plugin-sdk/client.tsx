import type { ComponentType, ReactNode } from "react";
import type { DaemonSnapshot } from "../shared/protocol.js";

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

/** Pure-black surface primitives matching hq2's minimal TUI tokens. */
export const PLUGIN_TOKENS = {
  paper: "#0a0a0c",
  pane: "#0d0d10",
  elevated: "#141419",
  selection: "#1c1c22",
  border: "#222228",
  ink: "#ededf0",
  dim: "#7e7e8a",
  muted: "#52525c",
  working: "#4ade80",
  warn: "#facc15",
  danger: "#f87171",
} as const;

export function PluginPanel(props: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <box
      flexDirection="column"
      backgroundColor={PLUGIN_TOKENS.pane}
      border
      borderColor={PLUGIN_TOKENS.border}
      padding={1}
      flexGrow={1}
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={PLUGIN_TOKENS.ink}>
          <b>{props.title}</b>
        </text>
        {props.subtitle ? <text fg={PLUGIN_TOKENS.dim}>{props.subtitle}</text> : null}
      </box>
      {props.children}
    </box>
  );
}

export function PluginBadge(props: {
  label: string;
  tone?: "default" | "working" | "warn" | "danger";
}) {
  const fg =
    props.tone === "working"
      ? PLUGIN_TOKENS.working
      : props.tone === "warn"
        ? PLUGIN_TOKENS.warn
        : props.tone === "danger"
          ? PLUGIN_TOKENS.danger
          : PLUGIN_TOKENS.dim;
  return <text fg={fg}>[{props.label}]</text>;
}
