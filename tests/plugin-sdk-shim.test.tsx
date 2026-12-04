import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { bundlePluginDirectory, CLIENT_SDK_SHIM_EXPORTS } from "../src/daemon/plugins/bundler.js";
import * as clientSdk from "../src/plugin-sdk/client.js";
import type { Hq2PluginManifest } from "../src/shared/plugin-protocol.js";
import type { DaemonSnapshot } from "../src/shared/protocol.js";
import { loadPluginViewComponent, PluginFaultBoundary } from "../src/tui/plugin-runtime.js";
import { renderTui } from "./helpers/tui.js";

describe("plugin client SDK shim", () => {
  it("re-exports exactly PLUGIN_CLIENT_EXPORTS (the bundler's static list never drifts from the SDK)", () => {
    expect([...CLIENT_SDK_SHIM_EXPORTS].sort()).toEqual([...clientSdk.PLUGIN_CLIENT_EXPORTS].sort());
    // …and PLUGIN_CLIENT_EXPORTS itself names every runtime export of the SDK module.
    const runtimeExports = Object.keys(clientSdk).filter((k) => k !== "default");
    expect(runtimeExports.sort()).toEqual([...clientSdk.PLUGIN_CLIENT_EXPORTS].sort());
  });

  it("bundles and loads a plugin that imports the new primitives by name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hq2-sdk-named-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const manifest = {
        id: "named-probe",
        name: "Named Probe",
        version: "0.0.1",
        host: "client",
        permissions: [],
        client: "./src/client.tsx",
        contributes: { views: [{ id: "main", title: "Named" }] },
      } as Hq2PluginManifest;
      writeFileSync(join(dir, "hq2-plugin.json"), JSON.stringify(manifest));
      writeFileSync(
        join(dir, "src", "client.tsx"),
        `import { defineClientPlugin, PluginPanel, Card, KeyHints, SectionLabel, token } from "@expect2/hq2-plugin/client";
export default defineClientPlugin((ctx) => {
  ctx.registerView("main", ({ snapshot, width }) => (
    <PluginPanel title="Named Probe">
      <SectionLabel label="named imports" count={snapshot.sessions.length} />
      <Card title="Named card">
        <text fg={token("ink")}>named body</text>
      </Card>
      <KeyHints hints={[{ key: "r", label: "refresh" }]} width={width - 4} />
    </PluginPanel>
  ));
});
`,
      );
      const out = await bundlePluginDirectory(dir, manifest);
      expect(out.clientOutPath).toBeTruthy();
      const bundled = readFileSync(out.clientOutPath!, "utf8");
      expect(bundled).toContain("__HQ2_PLUGIN_RUNTIME__");
      const View = await loadPluginViewComponent({
        pluginId: "named-probe",
        viewId: "main",
        title: "Named",
        clientBundlePath: out.clientOutPath,
      });
      expect(View).toBeTruthy();
      const snapshot = { sessions: [{}, {}, {}] } as unknown as DaemonSnapshot;
      const tui = await renderTui(
        <PluginFaultBoundary pluginId="named-probe">
          {View ? createElement(View, { snapshot, rpc: async () => undefined as never, width: 60, height: 12 }) : null}
        </PluginFaultBoundary>,
        { columns: 60, rows: 12 },
      );
      const frame = tui.lastFrame();
      expect(frame).toContain("Named Probe");
      expect(frame).toContain("NAMED IMPORTS 3");
      expect(frame).toContain("Named card");
      expect(frame).toContain("named body");
      expect(frame).toContain("r refresh");
      expect(frame).not.toContain("Plugin view error");
      await tui.unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
