import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import type { DaemonEvent } from "../../shared/protocol.js";
import type {
  HarnessBuildContext,
  HarnessImportContext,
  HarnessResumeContext,
} from "../harnesses/types.js";
import type { Hq2PluginManifest, Hq2PluginPermission } from "../../shared/plugin-protocol.js";
import type {
  PluginHarnessSpec,
  PromptTransformContext,
  PromptTransformHandler,
  ServerPluginContext,
} from "../../plugin-sdk/server.js";

const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);

interface WorkerInitData {
  pluginId: string;
  manifest: Hq2PluginManifest;
  approvedPermissions: Hq2PluginPermission[];
  serverBundlePath: string;
}

interface HostCallMessage {
  kind: "host-call";
  id: string;
  method: string;
  params?: unknown;
}

interface HostResMessage {
  kind: "host-res";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface EventMessage {
  kind: "event";
  event: DaemonEvent;
}

const data = workerData as WorkerInitData;
const port = parentPort;
if (!port) {
  throw new Error("hq2 plugin runner must execute inside a worker_threads Worker");
}

const permissions = new Set<Hq2PluginPermission>(data.approvedPermissions);
const eventHandlers = new Set<(event: DaemonEvent) => void | Promise<void>>();
const cliHandlers = new Map<string, (args: string[]) => Promise<unknown> | unknown>();
const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>();
const harnessSpecs = new Map<string, PluginHarnessSpec>();
const promptTransforms = new Map<string, Set<PromptTransformHandler>>();
let disposePlugin: (() => void | Promise<void>) | undefined;

let nextReqId = 1;
const pendingToHost = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();

function callHost<T = unknown>(method: string, params?: unknown): Promise<T> {
  const id = `w${nextReqId++}`;
  return new Promise<T>((resolve, reject) => {
    pendingToHost.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
    });
    port!.postMessage({ kind: "worker-call", id, method, params });
  });
}

function assertPermission(perm: Hq2PluginPermission, apiName: string): void {
  if (!permissions.has(perm)) {
    throw new Error(
      `Plugin "${data.pluginId}" called ${apiName}() without approved "${perm}" permission.`,
    );
  }
}

const ctx: ServerPluginContext = {
  pluginId: data.pluginId,
  manifest: data.manifest,
  permissions: data.approvedPermissions,

  registerHarness(adapter) {
    harnessSpecs.set(adapter.id, adapter);
    port.postMessage({
      kind: "register-harness",
      harness: { id: adapter.id, name: adapter.name, binary: adapter.binary },
    });
  },

  onSessionEvent(handler) {
    eventHandlers.add(handler);
    return () => {
      eventHandlers.delete(handler);
    };
  },

  listSessions() {
    return callHost("listSessions");
  },

  listTeams() {
    return callHost("listTeams");
  },

  wakeSession(sessionId, message, options) {
    assertPermission("session-control", "wakeSession");
    return callHost("wakeSession", { sessionId, message, options });
  },

  publishLocalAssignments(assignments) {
    assertPermission("session-control", "publishLocalAssignments");
    return callHost("publishLocalAssignments", { assignments });
  },

  sendKeys(sessionId, keys, options) {
    assertPermission("session-control", "sendKeys");
    return callHost("sendKeys", { sessionId, keys, options });
  },

  spawnTeam(params) {
    assertPermission("session-control", "spawnTeam");
    return callHost("spawnTeam", params);
  },

  postBoard(channel, text, labels) {
    assertPermission("board", "postBoard");
    return callHost("postBoard", { channel, text, labels });
  },

  boardListThreads(channel, options) {
    assertPermission("board", "boardListThreads");
    return callHost("boardListThreads", { channel, options });
  },

  boardReadThread(threadId, options) {
    assertPermission("board", "boardReadThread");
    return callHost("boardReadThread", { threadId, options });
  },

  boardPost(params) {
    assertPermission("board", "boardPost");
    return callHost("boardPost", params);
  },

  boardReply(params) {
    assertPermission("board", "boardReply");
    return callHost("boardReply", params);
  },

  respondApprovalOnce(params) {
    assertPermission("approval-control", "respondApprovalOnce");
    return callHost("respondApprovalOnce", params);
  },

  getPluginApprovalConfig() {
    return callHost("getPluginApprovalConfig");
  },

  listPendingInteractions() {
    return callHost("listPendingInteractions");
  },

  handleCli(subcommand, handler) {
    cliHandlers.set(subcommand, handler);
    port.postMessage({ kind: "register-cli", subcommand });
  },

  registerRpc(method, handler) {
    rpcHandlers.set(method, handler);
  },

  listTemplates(options) {
    return callHost("templates.list", options);
  },

  renderSystemPrompt(name, variables, options) {
    return callHost("templates.renderSystemPrompt", { name, variables, options });
  },

  registerPromptTransform(target, handler) {
    const key = target.trim().toLowerCase() || "*";
    let set = promptTransforms.get(key);
    if (!set) {
      set = new Set();
      promptTransforms.set(key, set);
      port.postMessage({ kind: "register-prompt-transform", target: key });
    }
    set.add(handler);
    return () => {
      const existing = promptTransforms.get(key);
      if (!existing) return;
      existing.delete(handler);
      if (existing.size === 0) {
        promptTransforms.delete(key);
        port.postMessage({ kind: "unregister-prompt-transform", target: key });
      }
    };
  },

  async exec(cmd, args = [], options) {
    assertPermission("exec", "exec");
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        cwd: options?.cwd,
        timeout: options?.timeoutMs ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
        exitCode: typeof e.code === "number" ? e.code : 1,
      };
    }
  },

  storage: {
    get: (key) => callHost("storage.get", { key }),
    set: (key, value) => callHost("storage.set", { key, value }),
    delete: (key) => callHost("storage.delete", { key }),
  },

  log(message) {
    port.postMessage({ kind: "log", message });
  },
};

port.on("message", async (msg: HostCallMessage | HostResMessage | EventMessage | { kind: "shutdown" }) => {
  if (msg.kind === "host-res") {
    const p = pendingToHost.get(msg.id);
    if (!p) return;
    pendingToHost.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? "Host call failed"));
    return;
  }

  if (msg.kind === "event") {
    for (const h of eventHandlers) {
      try {
        await h(msg.event);
      } catch (err) {
        port.postMessage({
          kind: "log",
          message: `Event handler error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return;
  }

  if (msg.kind === "shutdown") {
    try {
      await disposePlugin?.();
    } finally {
      process.exit(0);
    }
    return;
  }

  if (msg.kind === "host-call") {
    try {
      const result = await handleHostCall(msg.method, msg.params);
      port.postMessage({ kind: "worker-res", id: msg.id, ok: true, result });
    } catch (err) {
      port.postMessage({
        kind: "worker-res",
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
});

async function handleHostCall(method: string, params: unknown): Promise<unknown> {
  if (method === "cli") {
    const p = params as { subcommand: string; args: string[] };
    const handler = cliHandlers.get(p.subcommand);
    if (!handler) {
      throw new Error(`Plugin "${data.pluginId}" has no CLI handler for "${p.subcommand}"`);
    }
    return await handler(p.args ?? []);
  }
  if (method === "rpc") {
    const p = params as { method: string; params: unknown };
    const handler = rpcHandlers.get(p.method);
    if (!handler) {
      throw new Error(`Plugin "${data.pluginId}" has no RPC handler for "${p.method}"`);
    }
    return await handler(p.params);
  }
  if (method === "harness.buildStartCommand") {
    const p = params as { harnessId: string; ctx: HarnessBuildContext };
    const spec = harnessSpecs.get(p.harnessId);
    if (!spec) throw new Error(`Unknown plugin harness "${p.harnessId}"`);
    return spec.buildStartCommand(p.ctx);
  }
  if (method === "harness.buildResumeCommand") {
    const p = params as { harnessId: string; ctx: HarnessResumeContext };
    const spec = harnessSpecs.get(p.harnessId);
    if (!spec) throw new Error(`Unknown plugin harness "${p.harnessId}"`);
    return spec.buildResumeCommand(p.ctx);
  }
  if (method === "harness.buildImportCommand") {
    const p = params as { harnessId: string; ctx: HarnessImportContext };
    const spec = harnessSpecs.get(p.harnessId);
    if (!spec) throw new Error(`Unknown plugin harness "${p.harnessId}"`);
    if (spec.buildImportCommand) return spec.buildImportCommand(p.ctx);
    return spec.buildStartCommand(p.ctx);
  }
  if (method === "harness.discoverExternalSessions") {
    const p = params as { harnessId: string; options?: { host?: string; managedIds?: string[] } };
    const spec = harnessSpecs.get(p.harnessId);
    if (!spec || !spec.discoverExternalSessions) return [];
    return await spec.discoverExternalSessions(p.options);
  }
  if (method === "prompt.transform") {
    const input = params as PromptTransformContext;
    const keysToRun: string[] = [];
    if (input.kind === "system") {
      keysToRun.push(input.name.toLowerCase());
    } else {
      keysToRun.push(`team:${input.name.toLowerCase()}`, "team:*");
    }
    keysToRun.push("*");

    let text = input.text;
    const seen = new Set<PromptTransformHandler>();
    for (const key of keysToRun) {
      const handlers = promptTransforms.get(key);
      if (!handlers) continue;
      for (const h of handlers) {
        if (seen.has(h)) continue;
        seen.add(h);
        const next = await h({ ...input, text });
        if (typeof next === "string") {
          text = next;
        }
      }
    }
    return text;
  }
  throw new Error(`Unknown worker method "${method}"`);
}

async function boot(): Promise<void> {
  try {
    const loaded = req(data.serverBundlePath) as
      | { default?: (ctx: ServerPluginContext) => unknown }
      | ((ctx: ServerPluginContext) => unknown);
    const activate = typeof loaded === "function" ? loaded : loaded?.default;
    if (typeof activate !== "function") {
      throw new Error(`Plugin "${data.pluginId}" server module did not export a default activate function.`);
    }
    const maybeDispose = await activate(ctx);
    if (typeof maybeDispose === "function") {
      disposePlugin = maybeDispose as () => void | Promise<void>;
    }
    port!.postMessage({ kind: "ready" });
  } catch (err) {
    port!.postMessage({
      kind: "init-error",
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
  }
}

void boot();
