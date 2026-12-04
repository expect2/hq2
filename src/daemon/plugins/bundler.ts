import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, resolve } from "node:path";
import type { Hq2PluginManifest } from "../../shared/plugin-protocol.js";

const localRequire = createRequire(import.meta.url);

export interface BundledPluginArtifacts {
  serverOutPath?: string;
  clientOutPath?: string;
}

const SERVER_SDK_SHIM = `
module.exports = {
  defineServerPlugin: (fn) => fn,
};
`;

const CLIENT_REACT_SHIM = `
const R = globalThis.__HQ2_PLUGIN_RUNTIME__?.React;
if (!R) throw new Error("hq2 plugin runtime React bridge is missing");
export default R;
export const {
  Children, Component, Fragment, PureComponent, StrictMode, Suspense,
  cloneElement, createContext, createElement, createRef, forwardRef,
  isValidElement, lazy, memo, startTransition, use, useActionState,
  useCallback, useContext, useDebugValue, useDeferredValue, useEffect,
  useId, useImperativeHandle, useInsertionEffect, useLayoutEffect,
  useMemo, useOptimistic, useReducer, useRef, useState, useSyncExternalStore,
  useTransition
} = R;
`;

const CLIENT_JSX_SHIM = `
const J = globalThis.__HQ2_PLUGIN_RUNTIME__?.jsxRuntime;
if (!J) throw new Error("hq2 plugin runtime jsx-runtime bridge is missing");
export const { Fragment, jsx, jsxs, jsxDEV } = J;
`;

/**
 * Every named runtime export of `@expect2/hq2-plugin/client` (`src/plugin-sdk/client.tsx`).
 * Kept as a static list here (the daemon must not import the React/OpenTUI client SDK); a unit
 * test fails if it ever drifts from `PLUGIN_CLIENT_EXPORTS`.
 */
export const CLIENT_SDK_SHIM_EXPORTS = [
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

const CLIENT_SDK_SHIM = `
const S = globalThis.__HQ2_PLUGIN_RUNTIME__?.sdk;
if (!S) throw new Error("hq2 plugin client SDK bridge is missing");
export const {
  ${CLIENT_SDK_SHIM_EXPORTS.join(",\n  ")},
} = S;
export default S;
`;

/**
 * Compiles a plugin's `server` and/or `client` entrypoints (TypeScript, TSX, or JS)
 * into `<pluginDir>/.hq2-build/{server.cjs, client.mjs}` using `esbuild` with shared
 * runtime shims so plugin repos need zero `node_modules` or build step.
 */
export async function bundlePluginDirectory(
  pluginDir: string,
  manifest: Hq2PluginManifest,
): Promise<BundledPluginArtifacts> {
  const buildDir = resolve(pluginDir, ".hq2-build");
  mkdirSync(buildDir, { recursive: true });

  const out: BundledPluginArtifacts = {};
  let esbuildMod: typeof import("esbuild") | null = null;
  try {
    esbuildMod = localRequire("esbuild") as typeof import("esbuild");
  } catch {
    esbuildMod = null;
  }

  if (manifest.server) {
    const srcServer = resolve(pluginDir, manifest.server);
    if (!existsSync(srcServer)) {
      throw new Error(`Plugin "${manifest.id}" server entry not found: ${manifest.server}`);
    }
    const dstServer = resolve(buildDir, "server.cjs");
    if (esbuildMod) {
      await esbuildMod.build({
        entryPoints: [srcServer],
        outfile: dstServer,
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node20",
        logLevel: "silent",
        plugins: [
          {
            name: "hq2-server-sdk-shim",
            setup(build) {
              build.onResolve(
                { filter: /^(@expect2\/hq2-plugin\/server|hq2\/plugin\/server)$/ },
                () => ({ path: "hq2-server-sdk", namespace: "hq2-shim" }),
              );
              build.onLoad({ filter: /^hq2-server-sdk$/, namespace: "hq2-shim" }, () => ({
                contents: SERVER_SDK_SHIM,
                loader: "js",
              }));
            },
          },
        ],
      });
    } else if (/\.(cjs|js)$/i.test(extname(srcServer))) {
      copyFileSync(srcServer, dstServer);
    } else {
      transpileFallback(srcServer, dstServer, "cjs");
    }
    out.serverOutPath = dstServer;
  }

  if (manifest.client) {
    const srcClient = resolve(pluginDir, manifest.client);
    if (!existsSync(srcClient)) {
      throw new Error(`Plugin "${manifest.id}" client entry not found: ${manifest.client}`);
    }
    const dstClient = resolve(buildDir, "client.mjs");
    if (esbuildMod) {
      await esbuildMod.build({
        entryPoints: [srcClient],
        outfile: dstClient,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "es2022",
        jsx: "automatic",
        jsxImportSource: "@opentui/react",
        logLevel: "silent",
        plugins: [
          {
            name: "hq2-client-runtime-shim",
            setup(build) {
              build.onResolve({ filter: /^react$/ }, () => ({
                path: "react",
                namespace: "hq2-client-shim",
              }));
              build.onResolve(
                { filter: /^(@opentui\/react|react)\/jsx(-dev)?-runtime$/ },
                () => ({
                  path: "react-jsx",
                  namespace: "hq2-client-shim",
                }),
              );
              build.onResolve(
                { filter: /^(@expect2\/hq2-plugin\/client|hq2\/plugin\/client)$/ },
                () => ({
                  path: "hq2-client-sdk",
                  namespace: "hq2-client-shim",
                }),
              );
              build.onLoad({ filter: /^react$/, namespace: "hq2-client-shim" }, () => ({
                contents: CLIENT_REACT_SHIM,
                loader: "js",
              }));
              build.onLoad({ filter: /^react-jsx$/, namespace: "hq2-client-shim" }, () => ({
                contents: CLIENT_JSX_SHIM,
                loader: "js",
              }));
              build.onLoad({ filter: /^hq2-client-sdk$/, namespace: "hq2-client-shim" }, () => ({
                contents: CLIENT_SDK_SHIM,
                loader: "js",
              }));
            },
          },
        ],
      });
    } else if (/\.(mjs|js)$/i.test(extname(srcClient))) {
      copyFileSync(srcClient, dstClient);
    } else {
      transpileFallback(srcClient, dstClient, "esm");
    }
    out.clientOutPath = dstClient;
  }

  return out;
}

function transpileFallback(srcPath: string, _dstPath: string, _mode: "cjs" | "esm"): void {
  throw new Error(
    `Cannot compile TypeScript plugin entry "${srcPath}" because esbuild is not available in this environment.`,
  );
}
