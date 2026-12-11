import { chmodSync, existsSync, mkdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { PromptTransformContext } from "../../plugin-sdk/server.js";
import { getHq2Paths } from "../../shared/paths.js";
import type {
  AgentSession,
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  CreateTeamParams,
  DaemonEvent,
  ExternalSessionCandidate,
  InstalledPluginStatus,
  LocalSlackAssignmentSummary,
  PendingInteractionSnapshotItem,
  PluginApprovalConfig,
  PluginApprovalResponse,
  PluginViewRegistration,
  Team,
} from "../../shared/protocol.js";
import {
  isSystemPromptMarkdown,
  loadAllSystemPrompts,
  loadAllTemplatesAndPrompts,
  renderSystemPromptBody,
  type AllTemplatesResult,
  type PluginTemplateEntry,
} from "../../shared/templates.js";
import type {
  HarnessBuildContext,
  HarnessImportContext,
  HarnessResumeContext,
} from "../harnesses/types.js";
import {
  isReadOnlyApprovalPluginCliArgs,
  OPERATOR_ONLY_PLUGIN_CLI_ERROR,
  type Hq2PluginManifest,
  type Hq2PluginPermission,
  type PluginLockEntry,
} from "../../shared/plugin-protocol.js";
import { readJsonFile, writeJsonAtomic } from "../config.js";
import { probeBinary } from "../harnesses/probe.js";
import type { HarnessRegistry } from "../harnesses/registry.js";
import type { BuiltHarnessCommand, HarnessAdapter } from "../harnesses/types.js";
import { bundlePluginDirectory } from "./bundler.js";
import { loadPluginLockfile, readPluginManifest } from "./installer.js";

export interface PluginHostBridge {
  listSessions(): AgentSession[];
  listTeams(): Team[];
  wakeSession(
    sessionId: string,
    message: string,
    options?: {
      threadId?: string;
      channel?: string;
      assignmentId?: string;
      sourceMessageId?: string;
      isHuman?: boolean;
    },
  ): Promise<void>;
  publishLocalAssignments?: (
    pluginId: string,
    assignments: LocalSlackAssignmentSummary[],
  ) => void;
  sendKeys(
    sessionId: string,
    keys: string,
    options?: { literal?: boolean; enter?: boolean },
  ): Promise<void>;
  spawnTeam(params: CreateTeamParams): Promise<Team>;
  postBoard(channel: string, text: string, labels?: Record<string, string>): Promise<void>;
  boardListThreads?: (
    channel?: string,
    options?: { fresh?: boolean; limit?: number },
  ) => Promise<BoardThreadSummary[]>;
  boardReadThread?: (
    threadId: string,
    options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean },
  ) => Promise<BoardThread | null>;
  boardPost?: (params: {
    channel: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }) => Promise<BoardMessage | null>;
  boardReply?: (params: {
    threadId: string;
    text: string;
    labels?: Record<string, string>;
    asProfile?: string;
    idempotencyKey?: string;
  }) => Promise<BoardMessage | null>;
  respondApprovalOnce?: (params: {
    sessionId: string;
    interactionId: string;
    decision: "allow_once" | "deny";
    actorLabel: string;
  }) => Promise<PluginApprovalResponse>;
  getPluginApprovalConfig?: () => PluginApprovalConfig;
  listPendingInteractions?: () => PendingInteractionSnapshotItem[];
  onPluginsChanged?: () => void;
}

/**
 * Every host method a plugin worker may call, and the approved permission
 * `hq2d` requires before doing it on the plugin's behalf (`null` = none).
 *
 * The worker runtime (`runner.ts`) checks the same permissions, but plugin code
 * shares that worker and can post raw `worker-call` messages, so the host
 * re-checks here on every call. Methods missing from this table are refused.
 * `exec` and outbound network access never go through the host: plugin code
 * runs them itself, inside the worker, with the user's own access.
 */
export const WORKER_CALL_PERMISSIONS: Readonly<Record<string, Hq2PluginPermission | null>> =
  Object.freeze({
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

const STORAGE_FILE_MODE = 0o600;
const STORAGE_DIR_MODE = 0o700;

interface ActivePluginRecord {
  entry: PluginLockEntry;
  manifest: Hq2PluginManifest;
  state: "active" | "disabled" | "error";
  error?: string;
  worker?: Worker;
  watcher?: FSWatcher;
  reloadTimer?: ReturnType<typeof setTimeout>;
  cliSubcommands: Set<string>;
  harnessIds: Set<string>;
  promptTransformTargets: Set<string>;
  clientBundlePath?: string;
  templateFiles: string[];
  systemTemplateFiles: string[];
  pendingCalls: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  nextCallId: number;
  /** Set synchronously when the record is stopped or replaced; it never becomes current again. */
  retired?: boolean;
}

/**
 * Supervises all installed `hq2` plugins inside `hq2d`:
 * - Spawns a `worker_threads` worker (not a sandbox) for `"daemon"` plugins
 * - Watches `--link` plugins for live hot-reload (auto re-bundle + worker restart)
 * - Registers plugin-contributed harnesses into `HarnessRegistry`
 * - Exposes plugin views, templates, and `hq2 x <subcommand>` handlers
 */
export class PluginHost {
  private readonly records = new Map<string, ActivePluginRecord>();
  private readonly hq2Home?: string;
  private runnerPath: string;

  constructor(
    private readonly registry: HarnessRegistry,
    private readonly bridge: PluginHostBridge,
    options?: { hq2Home?: string; runnerPath?: string },
  ) {
    this.hq2Home = options?.hq2Home;
    this.runnerPath = resolveRunnerPath(options?.runnerPath);
  }

  getRunnerPath(): string {
    return this.runnerPath;
  }

  setRunnerPath(preferredPath?: string): void {
    this.runnerPath = resolveRunnerPath(preferredPath);
  }

  async startAll(): Promise<void> {
    const lock = loadPluginLockfile(this.hq2Home);
    for (const entry of Object.values(lock.plugins)) {
      await this.loadEntry(entry);
    }
  }

  async reloadPlugin(pluginId: string): Promise<void> {
    await this.stopPlugin(pluginId);
    const lock = loadPluginLockfile(this.hq2Home);
    const entry = lock.plugins[pluginId];
    if (entry) {
      await this.loadEntry(entry);
    }
    this.bridge.onPluginsChanged?.();
  }

  async stopPlugin(pluginId: string): Promise<void> {
    const rec = this.records.get(pluginId);
    if (!rec) return;
    const worker = this.retireRecord(rec);
    await terminateWorker(worker);
  }

  /**
   * Synchronously takes a record out of service: it stops being the current
   * record, goes inactive and drops its worker, its harnesses are unregistered
   * and its pending calls are rejected. Nothing here awaits, so no worker
   * message, host call or replacement load can see a half-stopped record, and
   * the caller's later `terminate()` touches only the returned worker, never a
   * replacement registered by a reload.
   */
  private retireRecord(rec: ActivePluginRecord): Worker | undefined {
    const pluginId = rec.manifest.id;
    const isCurrent = this.records.get(pluginId) === rec;
    const worker = rec.worker;
    rec.retired = true;
    rec.state = "disabled";
    rec.worker = undefined;
    if (rec.reloadTimer) clearTimeout(rec.reloadTimer);
    rec.reloadTimer = undefined;
    if (rec.watcher) {
      try {
        rec.watcher.close();
      } catch {
        // ignore
      }
      rec.watcher = undefined;
    }
    if (isCurrent) {
      this.records.delete(pluginId);
      this.registry.unregisterPluginHarnesses(pluginId);
      this.bridge.publishLocalAssignments?.(pluginId, []);
    }
    for (const [, p] of rec.pendingCalls) {
      p.reject(new Error(`Plugin "${pluginId}" stopped`));
    }
    rec.pendingCalls.clear();
    return worker;
  }

  /** True only for the plugin's current, non-retired record and (if given) its current worker. */
  private isCurrent(rec: ActivePluginRecord, worker?: Worker): boolean {
    return (
      !rec.retired &&
      this.records.get(rec.manifest.id) === rec &&
      (worker === undefined || rec.worker === worker)
    );
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.records.keys()]) {
      await this.stopPlugin(id);
    }
  }

  broadcastEvent(event: DaemonEvent): void {
    for (const rec of this.records.values()) {
      if (rec.state === "active" && rec.worker) {
        try {
          rec.worker.postMessage({ kind: "event", event });
        } catch {
          // ignore
        }
      }
    }
  }

  /** Sends a scoped DaemonEvent strictly to one active plugin worker (never other plugins). */
  deliverEventToPlugin(pluginId: string, event: DaemonEvent): boolean {
    const rec = this.records.get(pluginId);
    if (!rec || rec.state !== "active" || !rec.worker) return false;
    try {
      rec.worker.postMessage({ kind: "event", event });
      return true;
    } catch {
      return false;
    }
  }

  listStatuses(): InstalledPluginStatus[] {
    const lock = loadPluginLockfile(this.hq2Home);
    const out: InstalledPluginStatus[] = [];
    for (const entry of Object.values(lock.plugins)) {
      const rec = this.records.get(entry.id);
      if (rec) {
        out.push({
          id: rec.manifest.id,
          name: rec.manifest.name,
          version: rec.manifest.version,
          description: rec.manifest.description,
          host: rec.manifest.host,
          enabled: entry.enabled,
          linked: entry.linked,
          source: entry.source,
          commitSha: entry.commitSha,
          permissions: entry.approvedPermissions,
          state: rec.state,
          error: rec.error,
          contributes: {
            harnesses: [...rec.harnessIds],
            views: rec.manifest.contributes?.views?.map((v) => v.id) ?? [],
            cli: [...rec.cliSubcommands],
            templates: rec.templateFiles.length,
            systemTemplates: rec.systemTemplateFiles.length,
          },
        });
      } else {
        out.push({
          id: entry.id,
          name: entry.id,
          version: "0.0.0",
          host: "daemon",
          enabled: entry.enabled,
          linked: entry.linked,
          source: entry.source,
          commitSha: entry.commitSha,
          permissions: entry.approvedPermissions,
          state: entry.enabled ? "error" : "disabled",
        });
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  getPluginTemplateFiles(): string[] {
    return this.getPluginTemplateEntries().map((e) => e.filePath);
  }

  getPluginTemplateEntries(): PluginTemplateEntry[] {
    const out: PluginTemplateEntry[] = [];
    const sorted = [...this.records.values()].sort((a, b) =>
      a.manifest.id.localeCompare(b.manifest.id),
    );
    for (const rec of sorted) {
      if (rec.state === "active") {
        for (const filePath of rec.templateFiles) {
          out.push({ pluginId: rec.manifest.id, filePath });
        }
      }
    }
    return out;
  }

  getPluginSystemTemplateEntries(): PluginTemplateEntry[] {
    const out: PluginTemplateEntry[] = [];
    const sorted = [...this.records.values()].sort((a, b) =>
      a.manifest.id.localeCompare(b.manifest.id),
    );
    for (const rec of sorted) {
      if (rec.state === "active") {
        for (const filePath of rec.systemTemplateFiles) {
          out.push({ pluginId: rec.manifest.id, filePath });
        }
      }
    }
    return out;
  }

  async applyPromptTransforms(input: PromptTransformContext): Promise<string> {
    const matchKeys = new Set<string>(["*"]);
    if (input.kind === "system") {
      matchKeys.add(input.name.toLowerCase());
    } else {
      matchKeys.add(`team:${input.name.toLowerCase()}`);
      matchKeys.add("team:*");
    }

    const sorted = [...this.records.values()].sort((a, b) =>
      a.manifest.id.localeCompare(b.manifest.id),
    );
    let text = input.text;
    for (const rec of sorted) {
      if (rec.state !== "active" || !rec.worker || rec.promptTransformTargets.size === 0) continue;
      const matches = [...matchKeys].some((k) => rec.promptTransformTargets.has(k));
      if (!matches) continue;
      try {
        const next = await this.callWorker(rec, "prompt.transform", { ...input, text });
        if (typeof next === "string") {
          text = next;
        }
      } catch {
        // Isolate prompt transform failures so a buggy plugin cannot break agent launches/wakeups
      }
    }
    return text;
  }

  getPluginViews(): PluginViewRegistration[] {
    const out: PluginViewRegistration[] = [];
    for (const rec of this.records.values()) {
      if (rec.state !== "active") continue;
      for (const view of rec.manifest.contributes?.views ?? []) {
        out.push({
          pluginId: rec.manifest.id,
          viewId: view.id,
          title: view.title,
          shortcut: view.shortcut,
          clientBundlePath: rec.clientBundlePath,
        });
      }
    }
    return out;
  }

  async invokeCli(
    subcommand: string,
    args: string[],
    options?: { callerSessionId?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const callerSessionId = options?.callerSessionId?.trim();
    if (callerSessionId && subcommand.trim().toLowerCase() === "slack" && !isReadOnlyApprovalPluginCliArgs(args)) {
      throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
    }
    for (const rec of this.records.values()) {
      if (rec.state === "active" && rec.cliSubcommands.has(subcommand)) {
        const hasApprovalControl =
          rec.entry.approvedPermissions.includes("approval-control") ||
          rec.manifest.permissions.includes("approval-control");
        if (callerSessionId && hasApprovalControl && !isReadOnlyApprovalPluginCliArgs(args)) {
          throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
        }
        const res = await this.callWorker(rec, "cli", { subcommand, args });
        if (typeof res === "string") {
          return { exitCode: 0, stdout: res, stderr: "" };
        }
        if (res && typeof res === "object") {
          const obj = res as { exitCode?: number; stdout?: string; stderr?: string };
          return {
            exitCode: obj.exitCode ?? 0,
            stdout: obj.stdout ?? "",
            stderr: obj.stderr ?? "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    }
    throw new Error(`No active plugin handles "hq2 x ${subcommand}".`);
  }

  async invokePluginRpc(
    pluginId: string,
    method: string,
    params: unknown,
    options?: { callerSessionId?: string },
  ): Promise<unknown> {
    const callerSessionId = options?.callerSessionId?.trim();
    if (callerSessionId && pluginId.trim().toLowerCase() === "slack") {
      throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
    }
    const rec = this.records.get(pluginId);
    if (!rec || rec.state !== "active" || !rec.worker) {
      throw new Error(`Plugin "${pluginId}" is not active on daemon.`);
    }
    const hasApprovalControl =
      rec.entry.approvedPermissions.includes("approval-control") ||
      rec.manifest.permissions.includes("approval-control");
    if (callerSessionId && hasApprovalControl) {
      throw new Error(OPERATOR_ONLY_PLUGIN_CLI_ERROR);
    }
    return this.callWorker(rec, "rpc", { method, params });
  }

  private async loadEntry(entry: PluginLockEntry): Promise<void> {
    let manifest: Hq2PluginManifest;
    try {
      manifest = readPluginManifest(entry.installDir);
    } catch (err) {
      this.installRecord({
        entry,
        manifest: {
          id: entry.id,
          name: entry.id,
          version: "0.0.0",
          host: "daemon",
          permissions: [],
        },
        state: "error",
        error: err instanceof Error ? err.message : String(err),
        cliSubcommands: new Set(),
        harnessIds: new Set(),
        promptTransformTargets: new Set(),
        templateFiles: [],
        systemTemplateFiles: [],
        pendingCalls: new Map(),
        nextCallId: 1,
      });
      return;
    }

    const templateFiles: string[] = [];
    const systemTemplateFiles: string[] = [];
    const seenSystem = new Set<string>();

    for (const rel of manifest.templates ?? []) {
      const full = resolve(entry.installDir, rel);
      if (!existsSync(full)) continue;
      try {
        const raw = readFileSync(full, "utf8");
        if (isSystemPromptMarkdown(raw)) {
          if (!seenSystem.has(full)) {
            seenSystem.add(full);
            systemTemplateFiles.push(full);
          }
          continue;
        }
      } catch {
        // ignore read errors
      }
      templateFiles.push(full);
    }

    for (const rel of manifest.systemTemplates ?? []) {
      const full = resolve(entry.installDir, rel);
      if (!existsSync(full) || seenSystem.has(full)) continue;
      seenSystem.add(full);
      systemTemplateFiles.push(full);
    }

    const rec: ActivePluginRecord = {
      entry,
      manifest,
      state: entry.enabled ? "active" : "disabled",
      cliSubcommands: new Set(),
      harnessIds: new Set(),
      promptTransformTargets: new Set(),
      templateFiles,
      systemTemplateFiles,
      pendingCalls: new Map(),
      nextCallId: 1,
    };
    this.installRecord(rec);

    if (!entry.enabled) return;

    try {
      const built = await bundlePluginDirectory(entry.installDir, manifest);
      if (!this.isCurrent(rec)) return;
      rec.clientBundlePath = built.clientOutPath;

      if (manifest.server && built.serverOutPath) {
        await this.spawnPluginWorker(rec, built.serverOutPath);
        if (!this.isCurrent(rec)) return;
      }

      if (entry.linked) {
        this.attachLinkWatcher(rec);
      }
    } catch (err) {
      if (!this.isCurrent(rec)) return;
      rec.state = "error";
      rec.error = err instanceof Error ? err.message : String(err);
    }
  }

  /** Makes `rec` current, first retiring any record still registered under its id (overlapping reloads). */
  private installRecord(rec: ActivePluginRecord): void {
    const previous = this.records.get(rec.manifest.id);
    if (previous && previous !== rec) {
      void terminateWorker(this.retireRecord(previous));
    }
    this.records.set(rec.manifest.id, rec);
  }

  private async spawnPluginWorker(rec: ActivePluginRecord, serverBundlePath: string): Promise<void> {
    const worker = new Worker(this.runnerPath, {
      workerData: {
        pluginId: rec.manifest.id,
        manifest: rec.manifest,
        approvedPermissions: rec.entry.approvedPermissions,
        serverBundlePath,
      },
    });
    if (!this.isCurrent(rec)) {
      // Retired while bundling: never let this worker register anything.
      await terminateWorker(worker);
      return;
    }
    rec.worker = worker;

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`Plugin "${rec.manifest.id}" timed out during activation`));
      }, 10_000);

      worker.on("exit", () => {
        clearTimeout(timer);
        rejectReady(new Error(`Plugin "${rec.manifest.id}" worker exited during activation`));
      });

      worker.on("message", async (msg: Record<string, unknown>) => {
        // Late messages from a stopped, replaced or stale worker (harness/CLI/
        // prompt-transform registration, logs, results, host calls) are dropped.
        if (!this.isCurrent(rec, worker)) {
          if (msg.kind === "ready" || msg.kind === "init-error") {
            clearTimeout(timer);
            rejectReady(new Error(`Plugin "${rec.manifest.id}" stopped during activation`));
          }
          return;
        }
        if (msg.kind === "ready") {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (msg.kind === "init-error") {
          clearTimeout(timer);
          rejectReady(new Error(String(msg.error ?? "Plugin activation failed")));
          return;
        }
        if (msg.kind === "register-cli" && typeof msg.subcommand === "string") {
          rec.cliSubcommands.add(msg.subcommand);
          return;
        }
        if (msg.kind === "register-harness" && msg.harness && typeof msg.harness === "object") {
          const h = msg.harness as { id: string; name: string; binary: string };
          rec.harnessIds.add(h.id);
          this.registerWorkerHarnessProxy(rec, h);
          return;
        }
        if (msg.kind === "register-prompt-transform" && typeof msg.target === "string") {
          rec.promptTransformTargets.add(msg.target);
          return;
        }
        if (msg.kind === "unregister-prompt-transform" && typeof msg.target === "string") {
          rec.promptTransformTargets.delete(msg.target);
          return;
        }
        if (msg.kind === "worker-res" && typeof msg.id === "string") {
          const pending = rec.pendingCalls.get(msg.id);
          if (!pending) return;
          rec.pendingCalls.delete(msg.id);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(String(msg.error ?? "Plugin call error")));
          return;
        }
        if (msg.kind === "worker-call" && typeof msg.id === "string" && typeof msg.method === "string") {
          try {
            const result = await this.handleWorkerCall(rec, msg.method, msg.params, worker);
            worker.postMessage({ kind: "host-res", id: msg.id, ok: true, result });
          } catch (err) {
            worker.postMessage({
              kind: "host-res",
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      });

      worker.on("error", (err: unknown) => {
        clearTimeout(timer);
        if (this.isCurrent(rec, worker)) {
          rec.state = "error";
          rec.error = err instanceof Error ? err.message : String(err);
        }
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private registerWorkerHarnessProxy(
    rec: ActivePluginRecord,
    info: { id: string; name: string; binary: string },
  ): void {
    const adapter: HarnessAdapter = {
      id: info.id,
      name: info.name,
      binary: info.binary,
      source: "plugin",
      pluginId: rec.manifest.id,
      probe: () =>
        probeBinary({
          id: info.id,
          name: info.name,
          binary: info.binary,
          source: "plugin",
          pluginId: rec.manifest.id,
        }),
      // Synchronous interface wrapper: for plugin harnesses, start/resume/import default to binary invocation
      // while async builder is also exposed via buildPluginHarnessCommand().
      buildStartCommand: (ctx: HarnessBuildContext): BuiltHarnessCommand => ({
        argv: ctx.prompt ? [info.binary, ctx.prompt] : [info.binary],
        env: {
          ...(ctx.settings.env ?? {}),
          HQ2_SESSION_ID: ctx.hq2SessionId,
          HQ2_SOCKET: ctx.socketPath,
        },
      }),
      buildResumeCommand: (ctx: HarnessResumeContext): BuiltHarnessCommand => ({
        argv: ctx.session.harnessSessionId
          ? [info.binary, "--resume", ctx.session.harnessSessionId]
          : [info.binary],
        env: {
          ...(ctx.session.settings.env ?? {}),
          HQ2_SESSION_ID: ctx.session.id,
          HQ2_SOCKET: ctx.socketPath,
        },
      }),
      buildImportCommand: (ctx: HarnessImportContext): BuiltHarnessCommand => ({
        argv: [info.binary, "--resume", ctx.originalSessionId],
        env: {
          ...(ctx.settings.env ?? {}),
          HQ2_SESSION_ID: ctx.hq2SessionId,
          HQ2_SOCKET: ctx.socketPath,
        },
      }),
      discoverExternalSessions: async (options) => {
        if (!rec.worker || rec.state !== "active") return [];
        const res = await this.callWorker(rec, "harness.discoverExternalSessions", {
          harnessId: info.id,
          options: {
            host: options?.host,
            managedIds: options?.managedIds ? [...options.managedIds] : [],
          },
        }).catch(() => []);
        return Array.isArray(res) ? (res as ExternalSessionCandidate[]) : [];
      },
    };
    this.registry.register(adapter);
  }

  async buildPluginHarnessCommand(
    pluginId: string,
    harnessId: string,
    kind: "start" | "resume" | "import",
    ctx: HarnessBuildContext | HarnessResumeContext | HarnessImportContext,
  ): Promise<BuiltHarnessCommand | null> {
    const rec = this.records.get(pluginId);
    if (!rec || rec.state !== "active" || !rec.worker) return null;
    const method =
      kind === "start"
        ? "harness.buildStartCommand"
        : kind === "resume"
          ? "harness.buildResumeCommand"
          : "harness.buildImportCommand";
    const result = (await this.callWorker(rec, method, { harnessId, ctx })) as {
      argv: string[];
      env?: Record<string, string>;
      preassignedSessionId?: string;
    };
    return {
      argv: result.argv,
      env: result.env ?? {},
      preassignedSessionId: result.preassignedSessionId,
    };
  }

  /**
   * Refuses a worker call unless the plugin is still the live, enabled record
   * (the call comes from its current worker) and its approved permissions,
   * read fresh from `rec.entry` on every call, cover the method.
   */
  private authorizeWorkerCall(rec: ActivePluginRecord, method: string, source?: Worker): void {
    const pluginId = rec.manifest.id;
    if (
      !this.isCurrent(rec) ||
      rec.state !== "active" ||
      !rec.entry.enabled ||
      (source !== undefined && rec.worker !== source)
    ) {
      throw new Error(`Plugin "${pluginId}" is not active; host call "${method}" refused.`);
    }
    if (!Object.prototype.hasOwnProperty.call(WORKER_CALL_PERMISSIONS, method)) {
      throw new Error(`Plugin "${pluginId}" called unknown host method "${method}"; refused.`);
    }
    const required = WORKER_CALL_PERMISSIONS[method];
    if (required && !rec.entry.approvedPermissions.includes(required)) {
      throw new Error(
        `Plugin "${pluginId}" called ${method}() without approved "${required}" permission.`,
      );
    }
  }

  private async handleWorkerCall(
    rec: ActivePluginRecord,
    method: string,
    params: unknown,
    source?: Worker,
  ): Promise<unknown> {
    this.authorizeWorkerCall(rec, method, source);
    const pluginId = rec.manifest.id;
    switch (method) {
      case "listSessions":
        return this.bridge.listSessions();
      case "listTeams":
        return this.bridge.listTeams();
      case "wakeSession": {
        const p = params as {
          sessionId: string;
          message: string;
          options?: {
            threadId?: string;
            channel?: string;
            assignmentId?: string;
            sourceMessageId?: string;
            isHuman?: boolean;
          };
        };
        await this.bridge.wakeSession(p.sessionId, p.message, p.options);
        return { ok: true };
      }
      case "publishLocalAssignments": {
        const p = (params ?? {}) as { assignments?: unknown };
        const rawList = Array.isArray(p.assignments) ? p.assignments : [];
        const sanitized: LocalSlackAssignmentSummary[] = [];
        const validStatuses = new Set([
          "active",
          "muted",
          "delivery_unavailable",
          "uncertain_delivery",
        ]);
        for (const item of rawList) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const recItem = item as Record<string, unknown>;
          if (
            typeof recItem.assignmentId !== "string" ||
            typeof recItem.slackChannelId !== "string" ||
            typeof recItem.rootThreadTs !== "string" ||
            typeof recItem.targetSessionId !== "string" ||
            typeof recItem.agentName !== "string" ||
            typeof recItem.deepLink !== "string" ||
            typeof recItem.status !== "string" ||
            !validStatuses.has(recItem.status)
          ) {
            continue;
          }
          // Privacy sanitizer: copy ONLY safe metadata fields (NEVER message bodies/text!)
          sanitized.push({
            assignmentId: recItem.assignmentId.trim(),
            kind: recItem.kind === "dm" ? "dm" : "channel",
            workspaceTeamId:
              typeof recItem.workspaceTeamId === "string" ? recItem.workspaceTeamId.trim() : "",
            slackChannelId: recItem.slackChannelId.trim(),
            ...(typeof recItem.slackChannelLabel === "string" && recItem.slackChannelLabel.trim()
              ? { slackChannelLabel: recItem.slackChannelLabel.trim() }
              : {}),
            rootThreadTs: recItem.rootThreadTs.trim(),
            targetSessionId: recItem.targetSessionId.trim(),
            ...(typeof recItem.agentKey === "string" && recItem.agentKey.trim()
              ? { agentKey: recItem.agentKey.trim() }
              : {}),
            agentName: recItem.agentName.trim(),
            status: recItem.status as LocalSlackAssignmentSummary["status"],
            deepLink: recItem.deepLink.trim(),
            updatedAt:
              typeof recItem.updatedAt === "string"
                ? recItem.updatedAt
                : new Date().toISOString(),
            ...(typeof recItem.lastError === "string" && recItem.lastError.trim()
              ? { lastError: recItem.lastError.trim().slice(0, 200) }
              : {}),
          });
        }
        this.bridge.publishLocalAssignments?.(pluginId, sanitized);
        return { ok: true, count: sanitized.length };
      }
      case "sendKeys": {
        const p = params as {
          sessionId: string;
          keys: string;
          options?: { literal?: boolean; enter?: boolean };
        };
        await this.bridge.sendKeys(p.sessionId, p.keys, p.options);
        return { ok: true };
      }
      case "spawnTeam":
        return await this.bridge.spawnTeam(params as CreateTeamParams);
      case "postBoard": {
        const p = params as { channel: string; text: string; labels?: Record<string, string> };
        await this.bridge.postBoard(p.channel, p.text, p.labels);
        return { ok: true };
      }
      case "boardListThreads": {
        if (!this.bridge.boardListThreads) {
          return [];
        }
        const p = (params ?? {}) as {
          channel?: string;
          options?: { fresh?: boolean; limit?: number };
        };
        const channel =
          typeof p.channel === "string" && p.channel.trim() ? p.channel.trim() : undefined;
        return await this.bridge.boardListThreads(channel, p.options);
      }
      case "boardReadThread": {
        if (!this.bridge.boardReadThread) {
          return null;
        }
        const p = params as {
          threadId: string;
          options?: { tail?: number; after?: string; authoritative?: boolean; fresh?: boolean };
        };
        return await this.bridge.boardReadThread(String(p?.threadId ?? ""), p?.options);
      }
      case "boardPost": {
        if (!this.bridge.boardPost) {
          throw new Error("boardPost host bridge is unavailable on this daemon.");
        }
        const p = params as {
          channel: string;
          text: string;
          labels?: Record<string, string>;
          asProfile?: string;
          idempotencyKey?: string;
        };
        return await this.bridge.boardPost({
          channel: String(p?.channel ?? ""),
          text: String(p?.text ?? ""),
          labels: p?.labels,
          asProfile: p?.asProfile,
          idempotencyKey: p?.idempotencyKey,
        });
      }
      case "boardReply": {
        if (!this.bridge.boardReply) {
          throw new Error("boardReply host bridge is unavailable on this daemon.");
        }
        const p = params as {
          threadId: string;
          text: string;
          labels?: Record<string, string>;
          asProfile?: string;
          idempotencyKey?: string;
        };
        return await this.bridge.boardReply({
          threadId: String(p?.threadId ?? ""),
          text: String(p?.text ?? ""),
          labels: p?.labels,
          asProfile: p?.asProfile,
          idempotencyKey: p?.idempotencyKey,
        });
      }
      case "respondApprovalOnce": {
        if (!this.bridge.respondApprovalOnce) {
          return { status: "not_found", reason: "Approval hook unavailable on this host" } satisfies PluginApprovalResponse;
        }
        const p = params as {
          sessionId: string;
          interactionId: string;
          decision: unknown;
          actorLabel: string;
        };
        if (p?.decision !== "allow_once" && p?.decision !== "deny") {
          return {
            status: "not_allowed",
            reason: "Invalid approval decision",
          } satisfies PluginApprovalResponse;
        }
        return await this.bridge.respondApprovalOnce({
          sessionId: String(p.sessionId ?? ""),
          interactionId: String(p.interactionId ?? ""),
          decision: p.decision,
          actorLabel: String(p.actorLabel ?? pluginId),
        });
      }
      case "getPluginApprovalConfig": {
        return this.bridge.getPluginApprovalConfig
          ? this.bridge.getPluginApprovalConfig()
          : { enabled: true };
      }
      case "listPendingInteractions": {
        return this.bridge.listPendingInteractions ? this.bridge.listPendingInteractions() : [];
      }
      case "templates.list": {
        const p = (params ?? {}) as { repoRoot?: string };
        const result: AllTemplatesResult = loadAllTemplatesAndPrompts({
          repoRoot: p.repoRoot,
          hq2Home: this.hq2Home,
          pluginTemplateFiles: this.getPluginTemplateEntries(),
          pluginSystemTemplateFiles: this.getPluginSystemTemplateEntries(),
        });
        return result;
      }
      case "templates.renderSystemPrompt": {
        const p = params as {
          name: string;
          variables?: Record<string, string | number | undefined>;
          options?: { repoRoot?: string };
        };
        const targetName = p.name.trim().toLowerCase();
        const prompts = loadAllSystemPrompts({
          repoRoot: p.options?.repoRoot,
          hq2Home: this.hq2Home,
          pluginSystemTemplateFiles: this.getPluginSystemTemplateEntries(),
        });
        const tpl = prompts.find((t) => t.name === targetName);
        if (!tpl) {
          throw new Error(`System prompt template "${p.name}" not found.`);
        }
        const vars = p.variables ?? {};
        const rendered = renderSystemPromptBody(tpl.body, vars);
        const flatVars: Record<string, string> = {};
        for (const [k, v] of Object.entries(vars)) {
          if (v !== undefined) flatVars[k] = String(v);
        }
        return await this.applyPromptTransforms({
          kind: "system",
          name: targetName,
          text: rendered,
          variables: flatVars,
          repoRoot: p.options?.repoRoot,
        });
      }
      case "storage.get": {
        const p = params as { key: string };
        const store = this.readPluginStorage(pluginId);
        return store[p.key];
      }
      case "storage.set": {
        const p = params as { key: string; value: unknown };
        const store = this.readPluginStorage(pluginId);
        store[p.key] = p.value;
        this.writePluginStorage(pluginId, store);
        return { ok: true };
      }
      case "storage.delete": {
        const p = params as { key: string };
        const store = this.readPluginStorage(pluginId);
        delete store[p.key];
        this.writePluginStorage(pluginId, store);
        return { ok: true };
      }
      default:
        throw new Error(`Unsupported host bridge method "${method}"`);
    }
  }

  private readPluginStorage(pluginId: string): Record<string, unknown> {
    const file = join(getHq2Paths(this.hq2Home).pluginStorageDir, `${pluginId}.json`);
    return readJsonFile<Record<string, unknown>>(file) ?? {};
  }

  /** Plugin storage is private to the user: directory 0o700, files 0o600 (existing ones are tightened on write). */
  private writePluginStorage(pluginId: string, data: Record<string, unknown>): void {
    const dir = getHq2Paths(this.hq2Home).pluginStorageDir;
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir, { recursive: true, mode: STORAGE_DIR_MODE });
    chmodSync(dir, STORAGE_DIR_MODE);
    writeJsonAtomic(join(dir, `${pluginId}.json`), data, { mode: STORAGE_FILE_MODE });
  }

  private callWorker(rec: ActivePluginRecord, method: string, params?: unknown): Promise<unknown> {
    if (!rec.worker) {
      return Promise.reject(new Error(`Plugin "${rec.manifest.id}" has no running worker`));
    }
    const id = `h${rec.nextCallId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rec.pendingCalls.delete(id);
        reject(new Error(`Plugin "${rec.manifest.id}" timed out on "${method}"`));
      }, 15_000);
      rec.pendingCalls.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      rec.worker!.postMessage({ kind: "host-call", id, method, params });
    });
  }

  private attachLinkWatcher(rec: ActivePluginRecord): void {
    try {
      const watcher = watch(rec.entry.installDir, { recursive: true }, (_evt, filename) => {
        if (!filename) return;
        const rel = String(filename);
        if (rel.startsWith(".hq2-build") || rel.includes("/.hq2-build") || rel.startsWith(".git")) {
          return;
        }
        if (rec.reloadTimer) clearTimeout(rec.reloadTimer);
        rec.reloadTimer = setTimeout(() => {
          void this.reloadPlugin(rec.manifest.id);
        }, 250);
      });
      rec.watcher = watcher;
    } catch {
      // Recursive fs.watch unavailable on some platforms
    }
  }
}

async function terminateWorker(worker: Worker | undefined): Promise<void> {
  if (!worker) return;
  try {
    worker.postMessage({ kind: "shutdown" });
    await worker.terminate();
  } catch {
    // ignore
  }
}

export function resolveRunnerPath(preferredPath?: string): string {
  if (preferredPath && existsSync(preferredPath)) {
    return preferredPath;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "runner.ts"),
    resolve(here, "runner.js"),
    resolve(here, "..", "..", "..", "dist", "plugin-runner.mjs"),
    resolve(here, "plugin-runner.mjs"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}
