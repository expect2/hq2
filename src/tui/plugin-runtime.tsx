import * as React from "react";
import * as jsxRuntime from "@opentui/react/jsx-runtime";
import { Component, type ComponentType, type ReactNode } from "react";
import { pathToFileURL } from "node:url";
import * as clientSdk from "../plugin-sdk/client.js";
import type { PluginViewProps } from "../plugin-sdk/client.js";
import type { PluginViewRegistration } from "../shared/protocol.js";
import { T } from "./tokens.js";

declare global {
  var __HQ2_PLUGIN_RUNTIME__:
    | {
        React: typeof React;
        jsxRuntime: typeof jsxRuntime;
        sdk: typeof clientSdk;
      }
    | undefined;
}

export function installPluginClientRuntime(): void {
  if (!globalThis.__HQ2_PLUGIN_RUNTIME__) {
    globalThis.__HQ2_PLUGIN_RUNTIME__ = {
      React,
      jsxRuntime,
      sdk: clientSdk,
    };
  }
}

const loadedViews = new Map<string, ComponentType<PluginViewProps>>();

export async function loadPluginViewComponent(
  reg: PluginViewRegistration,
): Promise<ComponentType<PluginViewProps> | null> {
  const key = `${reg.pluginId}:${reg.viewId}`;
  const cached = loadedViews.get(key);
  if (cached) return cached;
  if (!reg.clientBundlePath) return null;

  installPluginClientRuntime();
  const url = `${pathToFileURL(reg.clientBundlePath).href}?t=${Date.now()}`;
  const mod = (await import(url)) as {
    default?: clientSdk.ClientPluginActivate;
  };
  const activate = mod.default;
  if (typeof activate !== "function") return null;

  activate({
    pluginId: reg.pluginId,
    registerView(viewId, comp) {
      loadedViews.set(`${reg.pluginId}:${viewId}`, comp);
    },
  });

  return loadedViews.get(key) ?? null;
}

export class PluginFaultBoundary extends Component<
  { pluginId: string; children: ReactNode },
  { error?: string }
> {
  override state: { error?: string } = {};

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <box
          flexDirection="column"
          backgroundColor={T.pane}
          border
          borderColor={T.danger}
          padding={1}
          flexGrow={1}
        >
          <text fg={T.danger}>
            <b>Plugin view error ({this.props.pluginId})</b>
          </text>
          <text fg={T.dim}>{this.state.error}</text>
        </box>
      );
    }
    return this.props.children;
  }
}
