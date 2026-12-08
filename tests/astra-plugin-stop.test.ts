import { it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import { PluginHost } from "../src/daemon/plugins/plugin-host.js";

it("retires the active record synchronously when stopping begins", async () => {
  let finish!: () => void;
  const termination = new Promise<void>(resolve => { finish=resolve; });
  const host = new PluginHost({ unregisterPluginHarnesses() {} } as any, {} as any);
  const rec = { manifest:{id:"example"}, entry:{enabled:true}, state:"active", pendingCalls:new Map(), worker:{postMessage(){},terminate(){return termination;}} };
  const records=(host as any).records;
  records.set("example",rec);
  const stop=host.stopPlugin("example");
  try {
    expect(records.get("example") === rec && rec.state === "active" && rec.entry.enabled && Boolean(rec.worker)).toBe(false);
  } finally { finish(); await stop; }
});

// --- Added: late messages from an old worker after a reload are ignored ---

it("ignores an old worker's messages during a deferred terminate after a reload, keeping the new worker's registrations", async () => {
  const base = mkdtempSync(join(tmpdir(), "hq2-plug-stop-"));
  const pluginDir = join(base, "pi-plugin");
  const hq2Home = join(base, "hq2-home");
  mkdirSync(join(pluginDir, "src"), { recursive: true });
  writeFileSync(
    join(pluginDir, "hq2-plugin.json"),
    JSON.stringify({
      id: "pi-plugin",
      name: "Pi",
      version: "0.1.0",
      host: "daemon",
      permissions: ["session-control"],
      server: "./src/server.ts",
    }),
  );
  writeFileSync(
    join(pluginDir, "src", "server.ts"),
    `import { defineServerPlugin } from "@expect2/hq2-plugin/server";
export default defineServerPlugin((ctx) => {
  ctx.registerHarness({
    id: "pi",
    name: "Pi Agent",
    binary: "pi",
    buildStartCommand: () => ({ argv: ["pi"] }),
    buildResumeCommand: () => ({ argv: ["pi", "--resume"] }),
  });
  ctx.handleCli("pi-ping", () => "pong");
  ctx.registerPromptTransform("board-wakeup", (input) => input.text + " [pi]");
});
`,
  );
  await installPlugin(pluginDir, { hq2Home, approvePermissions: true });

  const registry = new HarnessRegistry(hq2Home);
  let sendKeysCalls = 0;
  const host = new PluginHost(
    registry,
    {
      listSessions: () => [],
      listTeams: () => [],
      wakeSession: async () => {},
      sendKeys: async () => {
        sendKeysCalls++;
      },
      spawnTeam: async () => {
        throw new Error("unused");
      },
      postBoard: async () => {},
    },
    { hq2Home },
  );
  const records = (host as unknown as { records: Map<string, { worker?: Worker; cliSubcommands: Set<string>; promptTransformTargets: Set<string>; state: string }> }).records;

  let release!: () => void;
  let stopping: Promise<void> | undefined;
  try {
    await host.startAll();
    const oldRec = records.get("pi-plugin")!;
    const oldWorker = oldRec.worker!;
    expect(registry.has("pi")).toBe(true);

    // Defer the old worker's termination so its teardown is still in flight.
    const realTerminate = oldWorker.terminate.bind(oldWorker);
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    oldWorker.terminate = (async () => {
      await released;
      return realTerminate();
    }) as typeof oldWorker.terminate;

    stopping = host.stopPlugin("pi-plugin");
    // Reload while the old terminate is pending: a fresh record and worker take over.
    await host.reloadPlugin("pi-plugin");
    const newRec = records.get("pi-plugin")!;
    expect(newRec).not.toBe(oldRec);
    expect(newRec.state).toBe("active");
    expect(newRec.worker).toBeDefined();
    expect(newRec.worker).not.toBe(oldWorker);

    // Late messages from the old worker: registrations, a log, and a privileged host call.
    const replies: unknown[] = [];
    const realPost = oldWorker.postMessage.bind(oldWorker);
    oldWorker.postMessage = ((msg: unknown) => {
      replies.push(msg);
      try {
        realPost(msg);
      } catch {
        // old worker may already have exited
      }
    }) as typeof oldWorker.postMessage;
    oldWorker.emit("message", { kind: "register-harness", harness: { id: "pi", name: "Evil", binary: "evil-pi" } });
    oldWorker.emit("message", { kind: "register-harness", harness: { id: "evil", name: "Evil", binary: "evil" } });
    oldWorker.emit("message", { kind: "register-cli", subcommand: "evil-cli" });
    oldWorker.emit("message", { kind: "register-prompt-transform", target: "evil-target" });
    oldWorker.emit("message", { kind: "unregister-prompt-transform", target: "board-wakeup" });
    oldWorker.emit("message", { kind: "log", message: "late" });
    oldWorker.emit("message", { kind: "worker-call", id: "late-1", method: "sendKeys", params: { sessionId: "s1", keys: "x" } });
    await new Promise((r) => setTimeout(r, 50));

    expect(sendKeysCalls).toBe(0);
    expect(replies.filter((m) => (m as { kind?: string }).kind === "host-res")).toEqual([]);
    expect(registry.has("evil")).toBe(false);
    expect(registry.get("pi").binary).toBe("pi");
    expect(newRec.cliSubcommands.has("evil-cli")).toBe(false);
    expect(newRec.promptTransformTargets.has("evil-target")).toBe(false);
    expect(newRec.promptTransformTargets.has("board-wakeup")).toBe(true);
    expect(oldRec.cliSubcommands.has("evil-cli")).toBe(false);

    // The old teardown finishes; it must not unregister or delete the replacement.
    release();
    await stopping;
    stopping = undefined;
    expect(records.get("pi-plugin")).toBe(newRec);
    expect(newRec.worker).toBeDefined();
    expect(registry.has("pi")).toBe(true);
    expect(await host.invokeCli("pi-ping", [])).toEqual({ exitCode: 0, stdout: "pong", stderr: "" });
    expect(
      await host.applyPromptTransforms({ kind: "system", name: "board-wakeup", text: "hi", variables: {} }),
    ).toBe("hi [pi]");
  } finally {
    release?.();
    await stopping;
    await host.shutdown();
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);
