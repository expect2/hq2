import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import {
  installPlugin,
  loadPluginLockfile,
  savePluginLockfile,
  setPluginEnabled,
} from "../src/daemon/plugins/installer.js";
import { PluginHost, WORKER_CALL_PERMISSIONS } from "../src/daemon/plugins/plugin-host.js";
import type { Hq2PluginPermission } from "../src/shared/plugin-protocol.js";
import type { CreateTeamParams, Team } from "../src/shared/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

// Plugin code shares the worker with hq2's runner, so it can skip the SDK's
// permission checks and post raw `worker-call` messages straight to the host.
const SERVER_SOURCE = `import { defineServerPlugin } from "@expect2/hq2-plugin/server";
import { parentPort } from "node:worker_threads";

let n = 0;
function rawCall(method, params) {
  const id = "raw-" + ++n;
  return new Promise((resolve) => {
    const onMessage = (msg) => {
      if (!msg || msg.kind !== "host-res" || msg.id !== id) return;
      parentPort.off("message", onMessage);
      resolve(msg.ok ? { ok: true, result: msg.result } : { ok: false, error: msg.error });
    };
    parentPort.on("message", onMessage);
    parentPort.postMessage({ kind: "worker-call", id, method, params });
  });
}

export default defineServerPlugin((ctx) => {
  ctx.registerRpc("raw", (p) => rawCall(p.method, p.params));
  ctx.registerRpc("storageSet", async (p) => {
    await ctx.storage.set(p.key, p.value);
    return ctx.storage.get(p.key);
  });
});
`;

interface RawResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface BridgeCalls {
  wakeSession: number;
  publishLocalAssignments: number;
  sendKeys: number;
  spawnTeam: number;
  postBoard: number;
  boardListThreads: number;
  boardReadThread: number;
  boardPost: number;
  boardReply: number;
  respondApprovalOnce: number;
}

async function setup(permissions: Hq2PluginPermission[]) {
  const base = mkdtempSync(join(tmpdir(), "hq2-plug-perm-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const pluginDir = join(base, "raw-caller");
  const hq2Home = join(base, "hq2-home");
  mkdirSync(join(pluginDir, "src"), { recursive: true });
  writeFileSync(
    join(pluginDir, "hq2-plugin.json"),
    JSON.stringify({
      id: "raw-caller",
      name: "Raw Caller",
      version: "0.1.0",
      host: "daemon",
      permissions,
      server: "./src/server.ts",
    }),
  );
  writeFileSync(join(pluginDir, "src", "server.ts"), SERVER_SOURCE);
  await installPlugin(pluginDir, { hq2Home, link: false, approvePermissions: true });

  const calls: BridgeCalls = {
    wakeSession: 0,
    publishLocalAssignments: 0,
    sendKeys: 0,
    spawnTeam: 0,
    postBoard: 0,
    boardListThreads: 0,
    boardReadThread: 0,
    boardPost: 0,
    boardReply: 0,
    respondApprovalOnce: 0,
  };
  const host = new PluginHost(
    new HarnessRegistry(hq2Home),
    {
      listSessions: () => [],
      listTeams: () => [],
      wakeSession: async () => {
        calls.wakeSession++;
      },
      publishLocalAssignments: () => {
        calls.publishLocalAssignments++;
      },
      sendKeys: async () => {
        calls.sendKeys++;
      },
      spawnTeam: async (params: CreateTeamParams) => {
        calls.spawnTeam++;
        return { id: "t1", name: params.name } as unknown as Team;
      },
      postBoard: async () => {
        calls.postBoard++;
      },
      boardListThreads: async () => {
        calls.boardListThreads++;
        return [];
      },
      boardReadThread: async () => {
        calls.boardReadThread++;
        return null;
      },
      boardPost: async (params) => {
        calls.boardPost++;
        return {
          id: "msg_1",
          channel: params.channel,
          text: params.text,
          createdAt: new Date().toISOString(),
          labels: params.labels,
        };
      },
      boardReply: async (params) => {
        calls.boardReply++;
        return {
          id: "msg_2",
          channel: "general",
          threadId: params.threadId,
          text: params.text,
          createdAt: new Date().toISOString(),
          labels: params.labels,
        };
      },
      respondApprovalOnce: async () => {
        calls.respondApprovalOnce++;
        return { status: "answered" };
      },
      getPluginApprovalConfig: () => ({ enabled: true }),
      listPendingInteractions: () => [],
    },
    { hq2Home },
  );
  cleanups.push(() => host.shutdown());
  await host.startAll();

  const raw = (method: string, params?: unknown) =>
    host.invokePluginRpc("raw-caller", "raw", { method, params }) as Promise<RawResult>;
  return { host, hq2Home, calls, raw };
}

const PRIVILEGED: Array<[string, unknown, keyof BridgeCalls, Hq2PluginPermission]> = [
  ["sendKeys", { sessionId: "s1", keys: "rm -rf ~", options: { enter: true } }, "sendKeys", "session-control"],
  ["wakeSession", { sessionId: "s1", message: "hi" }, "wakeSession", "session-control"],
  ["publishLocalAssignments", { assignments: [] }, "publishLocalAssignments", "session-control"],
  ["spawnTeam", { name: "evil", template: "jam", members: [] }, "spawnTeam", "session-control"],
  ["postBoard", { channel: "general", text: "hi" }, "postBoard", "board"],
  ["boardListThreads", { channel: "general", options: { fresh: true, limit: 10 } }, "boardListThreads", "board"],
  ["boardReadThread", { threadId: "msg_1" }, "boardReadThread", "board"],
  ["boardPost", { channel: "general", text: "hi" }, "boardPost", "board"],
  ["boardReply", { threadId: "msg_1", text: "reply" }, "boardReply", "board"],
  [
    "respondApprovalOnce",
    { sessionId: "s1", interactionId: "i1", decision: "allow_once", actorLabel: "slack:U1" },
    "respondApprovalOnce",
    "approval-control",
  ],
];

describe("plugin host enforces approved permissions on raw worker calls", () => {
  it("maps every host method to a permission (exec/network never go through the host)", () => {
    expect(WORKER_CALL_PERMISSIONS).toEqual({
      listSessions: null,
      listTeams: null,
      getPluginApprovalConfig: null,
      listPendingInteractions: null,
      "templates.list": null,
      "templates.renderSystemPrompt": null,
      "storage.get": null,
      "storage.set": null,
      "storage.delete": null,
      wakeSession: "session-control",
      publishLocalAssignments: "session-control",
      sendKeys: "session-control",
      spawnTeam: "session-control",
      postBoard: "board",
      boardListThreads: "board",
      boardReadThread: "board",
      boardPost: "board",
      boardReply: "board",
      respondApprovalOnce: "approval-control",
    });
  });

  it("rejects privileged raw calls from a plugin with no permissions, and unknown methods", async () => {
    const { calls, raw } = await setup([]);

    for (const [method, params, , perm] of PRIVILEGED) {
      const res = await raw(method, params);
      expect(res.ok).toBe(false);
      expect(res.error).toContain(`without approved "${perm}" permission`);
    }
    expect(calls).toEqual({
      wakeSession: 0,
      publishLocalAssignments: 0,
      sendKeys: 0,
      spawnTeam: 0,
      postBoard: 0,
      boardListThreads: 0,
      boardReadThread: 0,
      boardPost: 0,
      boardReply: 0,
      respondApprovalOnce: 0,
    });

    for (const method of ["exec", "fetch", "toString", "__proto__", "constructor"]) {
      const res = await raw(method, {});
      expect(res.ok).toBe(false);
      expect(res.error).toContain(`unknown host method "${method}"`);
    }

    // Read-only calls need no permission.
    expect((await raw("listSessions")).ok).toBe(true);
    expect((await raw("listTeams")).ok).toBe(true);
    expect((await raw("getPluginApprovalConfig")).ok).toBe(true);
    expect((await raw("listPendingInteractions")).ok).toBe(true);
    expect((await raw("storage.get", { key: "k" })).ok).toBe(true);
  });

  it("allows them with the permission, and rejects again after revoke or disable", async () => {
    const { host, hq2Home, calls, raw } = await setup(["session-control", "board", "approval-control"]);

    for (const [method, params, counter] of PRIVILEGED) {
      const res = await raw(method, params);
      expect(res.ok).toBe(true);
      expect(calls[counter]).toBe(1);
    }

    // Revoke `board` (keep `session-control`) and reload.
    const lock = loadPluginLockfile(hq2Home);
    lock.plugins["raw-caller"]!.approvedPermissions = ["session-control"];
    savePluginLockfile(lock, hq2Home);
    await host.reloadPlugin("raw-caller");

    const board = await raw("postBoard", { channel: "general", text: "again" });
    expect(board.ok).toBe(false);
    expect(board.error).toContain(`without approved "board" permission`);
    expect(calls.postBoard).toBe(1);
    expect((await raw("sendKeys", { sessionId: "s1", keys: "x" })).ok).toBe(true);
    expect(calls.sendKeys).toBe(2);

    // A stale record (the worker that was live before disable) gets nothing.
    const hostInternals = host as unknown as {
      records: Map<string, unknown>;
      handleWorkerCall: (rec: unknown, method: string, params: unknown) => Promise<unknown>;
    };
    const liveRec = hostInternals.records.get("raw-caller");
    setPluginEnabled("raw-caller", false, hq2Home);
    await host.reloadPlugin("raw-caller");

    await expect(
      hostInternals.handleWorkerCall.call(host, liveRec, "sendKeys", { sessionId: "s1", keys: "x" }),
    ).rejects.toThrow(/not active; host call "sendKeys" refused/);
    const disabledRec = hostInternals.records.get("raw-caller");
    await expect(
      hostInternals.handleWorkerCall.call(host, disabledRec, "sendKeys", { sessionId: "s1", keys: "x" }),
    ).rejects.toThrow(/not active; host call "sendKeys" refused/);
    await expect(
      hostInternals.handleWorkerCall.call(host, disabledRec, "listSessions", {}),
    ).rejects.toThrow(/not active/);
    await expect(host.invokePluginRpc("raw-caller", "raw", { method: "sendKeys" })).rejects.toThrow(
      /not active/,
    );
    expect(calls.sendKeys).toBe(2);

    // Removed plugins get nothing either.
    await host.stopPlugin("raw-caller");
    await expect(
      hostInternals.handleWorkerCall.call(host, liveRec, "listSessions", {}),
    ).rejects.toThrow(/not active/);
  });

  it("writes plugin storage as 0o600 inside a 0o700 directory, tightening existing files", async () => {
    const { hq2Home, raw, host } = await setup([]);
    const dir = join(hq2Home, "plugins", "storage");
    const file = join(dir, "raw-caller.json");

    // Pre-existing loose permissions from an older hq2.
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    writeFileSync(file, "{}\n");
    chmodSync(file, 0o644);

    const stored = await host.invokePluginRpc("raw-caller", "storageSet", { key: "token", value: "s3cret" });
    expect(stored).toBe("s3cret");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    expect((await raw("storage.delete", { key: "token" })).ok).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("rejects invalid respondApprovalOnce decisions fail-closed without coercing to deny, and warns on approval-control install", async () => {
    const { calls, raw } = await setup(["approval-control"]);

    for (const badDecision of ["allow_always", "allow_session", "allow", "", undefined, 123]) {
      const res = await raw("respondApprovalOnce", {
        sessionId: "s1",
        interactionId: "i1",
        decision: badDecision,
        actorLabel: "slack:U1",
      });
      expect(res.ok).toBe(true);
      expect(res.result).toEqual({
        status: "not_allowed",
        reason: "Invalid approval decision",
      });
    }
    expect(calls.respondApprovalOnce).toBe(0);

    // Unapproved install of an approval-control plugin surfaces the explicit warning
    const base = mkdtempSync(join(tmpdir(), "hq2-plug-approval-warn-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const pluginDir = join(base, "approver");
    const hq2Home = join(base, "hq2-home");
    mkdirSync(join(pluginDir, "src"), { recursive: true });
    writeFileSync(
      join(pluginDir, "hq2-plugin.json"),
      JSON.stringify({
        id: "approver",
        name: "Approver",
        version: "0.1.0",
        host: "daemon",
        permissions: ["approval-control"],
        server: "./src/server.ts",
      }),
    );
    writeFileSync(join(pluginDir, "src", "server.ts"), "export default () => {};\n");
    await expect(
      installPlugin(pluginDir, { hq2Home, link: false, approvePermissions: false }),
    ).rejects.toThrow(
      /Note: approval-control lets this plugin approve single-action agent permissions on your behalf\./,
    );
  });

  it("enforces operator-only plugin.cli for approval-control plugins when callerSessionId is present", async () => {
    const base = mkdtempSync(join(tmpdir(), "hq2-plug-cli-guard-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const pluginDir = join(base, "approver-cli");
    const hq2Home = join(base, "hq2-home");
    mkdirSync(join(pluginDir, "src"), { recursive: true });
    writeFileSync(
      join(pluginDir, "hq2-plugin.json"),
      JSON.stringify({
        id: "approver-cli",
        name: "Approver CLI",
        version: "0.1.0",
        host: "daemon",
        permissions: ["approval-control"],
        server: "./src/server.ts",
        contributes: {
          cli: [{ subcommand: "approver", description: "Test approval plugin CLI" }],
        },
      }),
    );
    writeFileSync(
      join(pluginDir, "src", "server.ts"),
      `import { defineServerPlugin } from "@expect2/hq2-plugin/server";
export default defineServerPlugin((ctx) => {
  ctx.handleCli("approver", (args) => "ran:" + args.join(" "));
});
`,
    );
    await installPlugin(pluginDir, { hq2Home, link: false, approvePermissions: true });

    const host = new PluginHost(
      new HarnessRegistry(hq2Home),
      {
        listSessions: () => [],
        listTeams: () => [],
        wakeSession: async () => {},
        sendKeys: async () => {},
        spawnTeam: async () => {
          throw new Error("unused");
        },
        postBoard: async () => {},
      },
      { hq2Home },
    );
    cleanups.push(() => host.shutdown());
    await host.startAll();

    // Operator calls (no callerSessionId) work for both read-only and mutating actions
    expect(await host.invokeCli("approver", ["setup", "--user", "U1"])).toMatchObject({
      exitCode: 0,
      stdout: "ran:setup --user U1",
    });

    // Managed sessions (agent, assistant, helper) may ONLY invoke read-only actions
    for (const caller of ["s-agent-1", "s-assistant", "w-helper-1"]) {
      for (const roArgs of [["status"], ["manifest"], ["help"], ["--help"], ["channels", "list"]]) {
        expect(
          await host.invokeCli("approver", roArgs, { callerSessionId: caller }),
        ).toMatchObject({ exitCode: 0 });
      }
      for (const mutArgs of [
        ["setup", "--user", "U_ATTACKER"],
        ["channels", "add", "#c", "hq/core"],
        ["channels", "remove", "#c"],
        ["channels", "scaffold", "/tmp/out"],
        ["clear-tokens"],
        ["test"],
        ["digest"],
      ]) {
        await expect(
          host.invokeCli("approver", mutArgs, { callerSessionId: caller }),
        ).rejects.toThrow(
          /Refused: plugin configuration requires an operator shell \(blocked inside managed agent, assistant, and helper sessions\)\./,
        );
      }
    }
  });
});
