import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHq2Paths } from "../shared/paths.js";
import type {
  AgentSession,
  ConversationItem,
  SessionRuntimeStatus,
  SessionTranscriptSnapshot,
} from "../shared/protocol.js";
import type { BuiltProtocolCommand, ProtocolTransportKind } from "./harnesses/types.js";
import {
  buildDiffPreviewFromInput,
  classifyToolCategory,
  DiskTranscriptReader,
  extractOutputLines,
  extractToolTarget,
  formatTranscriptForPeek,
  truncateSingleLine,
} from "./transcript-reader.js";

export type SpawnProcessFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe" | "ignore", "pipe", "pipe"];
  },
) => ChildProcess;

export interface ProtocolRunnerHooks {
  buildCommand(session: AgentSession, prompt: string): Promise<{
    built: BuiltProtocolCommand;
    env: Record<string, string>;
  }>;
  onSessionIdDiscovered(sessionId: string, harnessSessionId: string): void;
  onModelDiscovered?(sessionId: string, model: string): void;
  onSessionPersisted(sessionId: string): void;
  onStatusChange(sessionId: string, status: SessionRuntimeStatus, detail?: string): void;
  onQueueChanged(sessionId: string, queuedCount: number): void;
  onTurnCompleted(sessionId: string): void;
  onLog?(level: "info" | "warn" | "error", message: string): void;
}

interface PendingPermissionRequest {
  requestId: string;
  toolName: string;
  summary: string;
  permissionItemId?: string;
  input?: Record<string, unknown>;
}

interface ProtocolRuntimeEntry {
  sessionId: string;
  session: AgentSession;
  child: ChildProcess | null;
  transport: ProtocolTransportKind | null;
  busy: boolean;
  queue: string[];
  closingForAttach: boolean;
  closingForStop: boolean;
  pendingPermission: PendingPermissionRequest | null;
  streamedAssistantInTurn: boolean;
  activeAssistantId: string | null;
  activeThinkingId: string | null;
  activeThinkingStartedAt: number | null;
  activeAction?: string;
  turnStartedAt?: string;
  renderedItemIds: Set<string>;
  toolsByCallId: Map<string, Extract<ConversationItem, { kind: "tool" }>>;
  turnFailedError: string | null;
  headlessPermissionDenied: string | null;
  stderrErrors: string[];
}

const MAX_MEMORY_ITEMS = 240;

class SessionItemStore {
  private items: ConversationItem[] = [];
  private loaded = false;
  private seq = 0;

  constructor(private readonly filePath: string) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const loaded: ConversationItem[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as ConversationItem;
          if (parsed && typeof parsed.kind === "string" && typeof parsed.id === "string") {
            loaded.push(parsed);
          }
        } catch {
          // skip corrupt line
        }
      }
      this.items = loaded.slice(-MAX_MEMORY_ITEMS);
      this.seq = this.items.length;
    } catch {
      // ignore read errors
    }
  }

  nextId(prefix: string): string {
    this.ensureLoaded();
    return `${prefix}-${++this.seq}`;
  }

  hasItems(): boolean {
    this.ensureLoaded();
    return this.items.length > 0;
  }

  seedIfEmpty(items: ConversationItem[]): void {
    this.ensureLoaded();
    if (this.items.length > 0 || items.length === 0) return;
    this.items = items.slice(-MAX_MEMORY_ITEMS).map((item) => ({ ...item }));
    this.seq = Math.max(this.seq, this.items.length);
  }

  replaceFromDisk(items: ConversationItem[]): void {
    this.ensureLoaded();
    if (items.length === 0) return;
    this.items = items.slice(-MAX_MEMORY_ITEMS).map((item) => ({ ...item }));
    this.seq = Math.max(this.seq, this.items.length);
    this.persist();
  }

  push(item: ConversationItem): ConversationItem {
    this.ensureLoaded();
    this.items.push(item);
    if (this.items.length > MAX_MEMORY_ITEMS) {
      this.items.splice(0, this.items.length - MAX_MEMORY_ITEMS);
    }
    this.persist();
    return item;
  }

  findById(id: string): ConversationItem | undefined {
    this.ensureLoaded();
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i]!.id === id) return this.items[i];
    }
    return undefined;
  }

  markRunningToolsFinished(status: "ok" | "error" = "ok"): void {
    this.ensureLoaded();
    let changed = false;
    for (const item of this.items) {
      if (item.kind === "tool" && (item.status === "running" || item.status === "waiting_permission")) {
        item.status = status;
        changed = true;
      } else if (item.kind === "thinking" && item.active) {
        item.active = false;
        changed = true;
      } else if (item.kind === "assistant" && item.streaming) {
        item.streaming = false;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  persist(): void {
    try {
      mkdirSync(join(this.filePath, ".."), { recursive: true });
      const body = this.items.map((item) => JSON.stringify(item)).join("\n");
      writeFileSync(this.filePath, body ? `${body}\n` : "", "utf8");
    } catch {
      // non-fatal
    }
  }

  getItems(maxItems = 120): ConversationItem[] {
    this.ensureLoaded();
    return this.items.slice(-maxItems);
  }
}

const defaultSpawnProcess: SpawnProcessFn = (command, args, options) =>
  spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
  });

/**
 * Paseo-style structured protocol execution engine for `hq2d`.
 * - Runs Claude Code via persistent bidirectional `stream-json` (multi-turn, structured `control_request` permissions).
 * - Runs Antigravity (`agy`), Codex (`codex exec --json`), and Grok (`grok --output-format streaming-json`) turn-by-turn.
 * - Maintains structured `ConversationItem[]` (tool trees, diffs, thinking, Markdown, turn telemetry)
 *   and hydrates from disk transcripts so the UI ALWAYS renders a unified Protocol/Conversation View (never raw PTY).
 */
export class ProtocolSessionManager {
  private readonly entries = new Map<string, ProtocolRuntimeEntry>();
  private readonly stores = new Map<string, SessionItemStore>();
  private readonly streamsDir: string;
  private readonly spawnFn: SpawnProcessFn;
  private readonly diskReader: DiskTranscriptReader;

  constructor(
    private readonly hooks: ProtocolRunnerHooks,
    options?: { hq2Home?: string; spawnProcess?: SpawnProcessFn; homeDir?: string },
  ) {
    const paths = getHq2Paths(options?.hq2Home);
    this.streamsDir = join(paths.home, "streams");
    mkdirSync(this.streamsDir, { recursive: true });
    this.spawnFn = options?.spawnProcess ?? defaultSpawnProcess;
    this.diskReader = new DiskTranscriptReader(options?.homeDir);
  }

  private getStore(sessionId: string): SessionItemStore {
    let store = this.stores.get(sessionId);
    if (!store) {
      store = new SessionItemStore(join(this.streamsDir, `${sessionId}.items.jsonl`));
      this.stores.set(sessionId, store);
    }
    return store;
  }

  private getOrCreateEntry(session: AgentSession): ProtocolRuntimeEntry {
    let entry = this.entries.get(session.id);
    if (!entry) {
      entry = {
        sessionId: session.id,
        session,
        child: null,
        transport: null,
        busy: false,
        queue: [],
        closingForAttach: false,
        closingForStop: false,
        pendingPermission: null,
        streamedAssistantInTurn: false,
        activeAssistantId: null,
        activeThinkingId: null,
        activeThinkingStartedAt: null,
        activeAction: undefined,
        turnStartedAt: undefined,
        renderedItemIds: new Set(),
        toolsByCallId: new Map(),
        turnFailedError: null,
        headlessPermissionDenied: null,
        stderrErrors: [],
      };
      this.entries.set(session.id, entry);
    } else {
      entry.session = session;
    }
    return entry;
  }

  seedInfo(sessionId: string, message: string): void {
    const store = this.getStore(sessionId);
    if (!store.hasItems()) {
      store.push({
        id: store.nextId("n"),
        kind: "notice",
        text: message,
        timestamp: new Date().toISOString(),
      });
    }
  }

  appendNotice(sessionId: string, message: string): void {
    const store = this.getStore(sessionId);
    store.push({
      id: store.nextId("n"),
      kind: "notice",
      text: message,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Refreshes a session's persisted protocol stream store from its native harness disk transcript
   * (used when handing an interactive tmux session back to protocol mode so tmux turns stay visible).
   */
  syncFromDisk(session: AgentSession, maxItems = 160): boolean {
    if (!session.harnessSessionId) return false;
    const disk = this.diskReader.readForSession(session, maxItems);
    if (!disk || disk.items.length === 0) return false;
    this.getStore(session.id).replaceFromDisk(disk.items);
    return true;
  }

  /**
   * Returns structured `ConversationItem[]` for ANY session (protocol, interactive/tmux, imported, or stopped).
   * Never returns raw PTY/tmux escape dumps.
   */
  getTranscript(session: AgentSession, maxItems = 120): SessionTranscriptSnapshot {
    const entry = this.entries.get(session.id);
    const store = this.getStore(session.id);

    // If running in interactive (tmux) mode, always read live structured disk transcript first!
    if (session.runtimeMode !== "protocol") {
      const disk = this.diskReader.readForSession(session, maxItems);
      const items = disk && disk.items.length > 0 ? disk.items : store.getItems(maxItems);
      const activeAction =
        session.status === "working"
          ? "Working in tmux CLI"
          : session.status === "waiting_for_input"
            ? session.statusDetail
              ? `Waiting: ${session.statusDetail}`
              : "Waiting for input"
            : undefined;
      return {
        sessionId: session.id,
        items,
        activeAction,
        queuedMessages: entry?.queue ? [...entry.queue] : [],
        model: disk?.model ?? session.model ?? session.settings.model,
      };
    }

    // Protocol mode: hydrate from disk transcript if memory store has no turns yet (e.g. imported / after restart)
    if (!store.hasItems() && session.harnessSessionId) {
      const disk = this.diskReader.readForSession(session, maxItems);
      if (disk && disk.items.length > 0) {
        store.seedIfEmpty(disk.items);
      }
    }

    const items = store.getItems(maxItems);
    const queuedMessages = entry?.queue ? [...entry.queue] : [];
    const activeAction = entry?.busy
      ? entry.activeAction ?? "Working"
      : undefined;

    return {
      sessionId: session.id,
      items,
      activeAction,
      turnStartedAt: entry?.busy ? entry.turnStartedAt : undefined,
      queuedMessages,
      model: session.model ?? session.settings.model,
    };
  }

  /**
   * Clean plain-text representation of the structured transcript (used by `hq2 peek` and tests).
   */
  getStreamTail(sessionId: string, lines = 80, session?: AgentSession): string {
    if (session) {
      return formatTranscriptForPeek(this.getTranscript(session, 120), lines);
    }
    const entry = this.entries.get(sessionId);
    const store = this.getStore(sessionId);
    const snap: SessionTranscriptSnapshot = {
      sessionId,
      items: store.getItems(120),
      activeAction: entry?.busy ? entry.activeAction : undefined,
      turnStartedAt: entry?.busy ? entry.turnStartedAt : undefined,
      queuedMessages: entry?.queue ? [...entry.queue] : [],
    };
    return formatTranscriptForPeek(snap, lines);
  }

  isActive(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return Boolean(entry && (entry.busy || entry.child !== null));
  }

  isBusy(sessionId: string): boolean {
    return Boolean(this.entries.get(sessionId)?.busy);
  }

  hasPendingPermission(sessionId: string): boolean {
    return Boolean(this.entries.get(sessionId)?.pendingPermission);
  }

  getQueuedCount(sessionId: string): number {
    return this.entries.get(sessionId)?.queue.length ?? 0;
  }

  /**
   * Enqueues and delivers a user/system message reliably via the harness's structured protocol.
   * If a turn is currently running, the message is queued deterministically and sent immediately
   * when the active turn completes.
   */
  async sendMessage(session: AgentSession, prompt: string): Promise<{ queued: boolean }> {
    const trimmed = prompt.trim();
    if (!trimmed) return { queued: false };

    const entry = this.getOrCreateEntry(session);
    entry.closingForAttach = false;
    entry.closingForStop = false;

    if (entry.busy) {
      entry.queue.push(trimmed);
      this.hooks.onQueueChanged(session.id, entry.queue.length);
      return { queued: true };
    }

    await this.dispatchTurn(entry, trimmed);
    return { queued: false };
  }

  /**
   * Responds to an active structured permission request (e.g. Claude `control_request`).
   */
  respondPermission(sessionId: string, decision: "allow" | "deny"): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry || !entry.pendingPermission || !entry.child || !entry.child.stdin?.writable) {
      return false;
    }
    const req = entry.pendingPermission;
    entry.pendingPermission = null;

    const payload =
      decision === "allow"
        ? {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: req.requestId,
              response: {
                behavior: "allow",
                updatedInput: req.input ?? {},
              },
            },
          }
        : {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: req.requestId,
              response: {
                behavior: "deny",
                message: "Denied by user in hq2",
              },
            },
          };

    try {
      entry.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      return false;
    }

    const store = this.getStore(sessionId);
    if (req.permissionItemId) {
      const permItem = store.findById(req.permissionItemId);
      if (permItem?.kind === "permission") {
        permItem.status = decision === "allow" ? "approved" : "denied";
        store.persist();
      }
    }
    entry.activeAction =
      decision === "allow" ? `Running ${req.toolName}` : "Continuing after denial";
    this.hooks.onStatusChange(sessionId, "working");
    return true;
  }

  /**
   * Gracefully stops any running protocol child process for `sessionId` (e.g. before stepping
   * into an interactive tmux TUI or stopping the session).
   */
  async stopSession(
    sessionId: string,
    options?: { forAttach?: boolean; clearQueue?: boolean },
  ): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;

    if (options?.forAttach) {
      entry.closingForAttach = true;
    } else {
      entry.closingForStop = true;
    }
    if (options?.clearQueue) {
      entry.queue.length = 0;
      this.hooks.onQueueChanged(sessionId, 0);
    }
    entry.pendingPermission = null;
    entry.activeAction = undefined;
    entry.turnStartedAt = undefined;

    const child = entry.child;
    if (!child) {
      entry.busy = false;
      return;
    }

    await new Promise<void>((resolveStop) => {
      let done = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (killTimer) clearTimeout(killTimer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        resolveStop();
      };

      killTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        fallbackTimer = setTimeout(finish, 250);
        fallbackTimer.unref?.();
      }, 1500);
      killTimer.unref?.();

      child.once("close", finish);
      child.once("exit", finish);

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // ignore
      }

      try {
        child.kill("SIGINT");
      } catch {
        // ignore
      }
    });

    entry.child = null;
    entry.busy = false;
    this.getStore(sessionId).markRunningToolsFinished("ok");
  }

  async shutdownAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map((id) => this.stopSession(id, { clearQueue: true })));
    this.entries.clear();
  }

  private async dispatchTurn(entry: ProtocolRuntimeEntry, prompt: string): Promise<void> {
    const session = entry.session;
    const store = this.getStore(session.id);

    // Hydrate prior history from disk before pushing the new turn so conversation context is intact
    if (!store.hasItems() && session.harnessSessionId) {
      const disk = this.diskReader.readForSession(session, 160);
      if (disk && disk.items.length > 0) {
        store.seedIfEmpty(disk.items);
      }
    }

    entry.busy = true;
    entry.streamedAssistantInTurn = false;
    entry.activeAssistantId = null;
    entry.activeThinkingId = null;
    entry.activeThinkingStartedAt = null;
    entry.activeAction = "Thinking";
    entry.turnStartedAt = new Date().toISOString();
    entry.renderedItemIds.clear();
    entry.toolsByCallId.clear();
    entry.turnFailedError = null;
    entry.headlessPermissionDenied = null;
    entry.stderrErrors = [];
    entry.pendingPermission = null;

    store.push({
      id: store.nextId("u"),
      kind: "user",
      text: prompt,
      timestamp: entry.turnStartedAt,
    });
    this.hooks.onStatusChange(session.id, "working");

    // Fast path: persistent Claude stream-json process already alive!
    if (
      entry.transport === "persistent-claude-stream-json" &&
      entry.child &&
      entry.child.exitCode === null &&
      !entry.child.killed &&
      entry.child.stdin?.writable
    ) {
      const written = this.writeClaudeUserMessage(entry, prompt);
      if (written) return;
      entry.child = null;
    }

    let built: BuiltProtocolCommand;
    let env: Record<string, string>;
    try {
      const builtRes = await this.hooks.buildCommand(session, prompt);
      built = builtRes.built;
      env = builtRes.env;
    } catch (err) {
      entry.busy = false;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      const msg = err instanceof Error ? err.message : String(err);
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: `Failed to build protocol command: ${msg}`,
        timestamp: new Date().toISOString(),
      });
      this.hooks.onStatusChange(session.id, "crashed", msg);
      return;
    }

    if (built.preassignedSessionId && !session.harnessSessionId) {
      this.hooks.onSessionIdDiscovered(session.id, built.preassignedSessionId);
    }

    entry.transport = built.transport;
    const [bin, ...args] = built.argv;
    if (!bin) {
      entry.busy = false;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      this.hooks.onStatusChange(session.id, "crashed", "Empty protocol argv");
      return;
    }

    const isPersistent = built.transport === "persistent-claude-stream-json";
    const child = this.spawnFn(bin, args, {
      cwd: session.cwd,
      env: { ...process.env, ...env },
      stdio: [isPersistent ? "pipe" : "ignore", "pipe", "pipe"],
    });
    entry.child = child;

    if (child.stdin) {
      child.stdin.on("error", (err) => {
        this.hooks.onLog?.("warn", `Protocol stdin error (${session.id}): ${err.message}`);
      });
    }

    let stdoutBuf = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.processStdoutLine(entry, line);
      }
    });

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
      const lines = stderrBuf.split("\n");
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) {
        this.processStderrLine(entry, line);
      }
    });

    child.on("error", (err) => {
      if (entry.child === child) entry.child = null;
      entry.busy = false;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: `Process error: ${err.message}`,
        timestamp: new Date().toISOString(),
      });
      if (!entry.closingForAttach && !entry.closingForStop) {
        this.hooks.onStatusChange(session.id, "crashed", err.message);
      }
    });

    child.on("close", (code, signal) => {
      if (stdoutBuf.trim()) {
        this.processStdoutLine(entry, stdoutBuf);
        stdoutBuf = "";
      }
      if (stderrBuf.trim()) {
        this.processStderrLine(entry, stderrBuf);
        stderrBuf = "";
      }

      if (entry.child === child) {
        entry.child = null;
      }

      if (entry.closingForAttach || entry.closingForStop) {
        entry.busy = false;
        entry.pendingPermission = null;
        entry.activeAction = undefined;
        entry.turnStartedAt = undefined;
        store.markRunningToolsFinished("ok");
        return;
      }

      const wasBusy = entry.busy;
      entry.busy = false;
      entry.pendingPermission = null;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;

      if (wasBusy) {
        if (entry.turnFailedError) {
          store.markRunningToolsFinished("error");
          this.hooks.onStatusChange(session.id, "crashed", entry.turnFailedError);
        } else if (entry.headlessPermissionDenied) {
          store.markRunningToolsFinished("error");
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: `${entry.headlessPermissionDenied} — press [Esc → t] to continue in interactive tmux, or add the command to permissions.allow.`,
            timestamp: new Date().toISOString(),
          });
          this.hooks.onSessionPersisted(session.id);
          this.hooks.onStatusChange(
            session.id,
            "waiting_for_input",
            "Headless permission denied — press [Esc → t] for tmux",
          );
        } else if (code && code !== 0) {
          const stderrSummary = entry.stderrErrors.join(" | ");
          const reason = stderrSummary
            ? `Exited with code ${code}: ${stderrSummary}`
            : `Exited with code ${code}${signal ? ` (${signal})` : ""}`;
          store.markRunningToolsFinished("error");
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: reason,
            timestamp: new Date().toISOString(),
          });
          this.hooks.onStatusChange(session.id, "crashed", reason);
        } else if (!entry.streamedAssistantInTurn && entry.stderrErrors.length > 0) {
          const reason = entry.stderrErrors.join(" | ");
          store.markRunningToolsFinished("error");
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: `Turn ended without a response: ${reason}`,
            timestamp: new Date().toISOString(),
          });
          this.hooks.onSessionPersisted(session.id);
          this.hooks.onStatusChange(session.id, "completed", reason);
          this.hooks.onTurnCompleted(session.id);
          this.drainNextQueued(entry);
        } else {
          store.markRunningToolsFinished("ok");
          this.hooks.onSessionPersisted(session.id);
          this.hooks.onStatusChange(session.id, "completed");
          this.hooks.onTurnCompleted(session.id);
          this.drainNextQueued(entry);
        }
      }
    });

    if (isPersistent) {
      this.writeClaudeUserMessage(entry, prompt);
    }
  }

  private writeClaudeUserMessage(entry: ProtocolRuntimeEntry, prompt: string): boolean {
    if (!entry.child?.stdin?.writable) return false;
    try {
      const payload = {
        type: "user",
        message: { role: "user", content: prompt },
      };
      entry.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private drainNextQueued(entry: ProtocolRuntimeEntry): void {
    if (entry.closingForAttach || entry.closingForStop || entry.busy) return;
    const next = entry.queue.shift();
    if (!next) return;
    this.hooks.onQueueChanged(entry.sessionId, entry.queue.length);
    void this.dispatchTurn(entry, next);
  }

  private appendAssistantDelta(entry: ProtocolRuntimeEntry, delta: string): void {
    if (!delta) return;
    const store = this.getStore(entry.sessionId);
    this.finishActiveThinking(entry);
    entry.streamedAssistantInTurn = true;
    entry.activeAction = "Writing response";

    if (entry.activeAssistantId) {
      const existing = store.findById(entry.activeAssistantId);
      if (existing?.kind === "assistant") {
        existing.text += delta;
        existing.streaming = true;
        return;
      }
    }
    const created = store.push({
      id: store.nextId("a"),
      kind: "assistant",
      text: delta,
      streaming: true,
      timestamp: new Date().toISOString(),
    });
    entry.activeAssistantId = created.id;
  }

  private finishActiveAssistant(entry: ProtocolRuntimeEntry): void {
    if (!entry.activeAssistantId) return;
    const store = this.getStore(entry.sessionId);
    const existing = store.findById(entry.activeAssistantId);
    if (existing?.kind === "assistant") {
      existing.streaming = false;
      store.persist();
    }
    entry.activeAssistantId = null;
  }

  private appendThinkingDelta(entry: ProtocolRuntimeEntry, delta: string): void {
    if (!delta) return;
    const store = this.getStore(entry.sessionId);
    entry.activeAction = "Thinking";

    if (entry.activeThinkingId) {
      const existing = store.findById(entry.activeThinkingId);
      if (existing?.kind === "thinking") {
        existing.text += delta;
        existing.active = true;
        return;
      }
    }
    entry.activeThinkingStartedAt = Date.now();
    const created = store.push({
      id: store.nextId("th"),
      kind: "thinking",
      text: delta,
      active: true,
      timestamp: new Date().toISOString(),
    });
    entry.activeThinkingId = created.id;
  }

  private finishActiveThinking(entry: ProtocolRuntimeEntry): void {
    if (!entry.activeThinkingId) return;
    const store = this.getStore(entry.sessionId);
    const existing = store.findById(entry.activeThinkingId);
    if (existing?.kind === "thinking") {
      existing.active = false;
      if (entry.activeThinkingStartedAt) {
        existing.durationMs = Math.max(0, Date.now() - entry.activeThinkingStartedAt);
      }
      store.persist();
    }
    entry.activeThinkingId = null;
    entry.activeThinkingStartedAt = null;
  }

  private recordToolStart(
    entry: ProtocolRuntimeEntry,
    rawName: string,
    input: unknown,
    callId?: string,
  ): Extract<ConversationItem, { kind: "tool" }> {
    const store = this.getStore(entry.sessionId);
    this.finishActiveThinking(entry);
    this.finishActiveAssistant(entry);

    if (callId && entry.toolsByCallId.has(callId)) {
      return entry.toolsByCallId.get(callId)!;
    }

    const { displayName, category } = classifyToolCategory(rawName);
    const target = extractToolTarget(rawName, input, entry.session.cwd);
    const diff =
      category === "edit" || category === "write"
        ? buildDiffPreviewFromInput(input)
        : undefined;

    const item: Extract<ConversationItem, { kind: "tool" }> = {
      id: store.nextId("t"),
      kind: "tool",
      callId,
      name: displayName,
      category,
      target,
      status: "running",
      outputLines: [],
      totalOutputLines: 0,
      diff,
      timestamp: new Date().toISOString(),
    };
    store.push(item);
    if (callId) {
      entry.toolsByCallId.set(callId, item);
    }
    entry.activeAction = target
      ? `Running ${displayName}(${truncateSingleLine(target, 42)})`
      : `Running ${displayName}`;
    return item;
  }

  private recordToolResult(
    entry: ProtocolRuntimeEntry,
    callId: string | undefined,
    rawContent: unknown,
    options?: { isError?: boolean; exitCode?: number },
  ): void {
    const store = this.getStore(entry.sessionId);
    let targetTool = callId ? entry.toolsByCallId.get(callId) : undefined;
    if (!targetTool) {
      // Fall back to the most recent running tool
      const items = store.getItems(20);
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]!;
        if (it.kind === "tool" && (it.status === "running" || it.status === "waiting_permission")) {
          targetTool = it;
          break;
        }
      }
    }
    if (!targetTool) return;

    const out = extractOutputLines(rawContent, { category: targetTool.category });
    targetTool.outputLines = out.outputLines;
    targetTool.totalOutputLines = out.totalOutputLines;
    const code = options?.exitCode ?? out.exitCode;
    if (code !== undefined) targetTool.exitCode = code;
    targetTool.status =
      options?.isError || (code !== undefined && code !== 0) ? "error" : "ok";
    store.persist();
  }

  private ensureBusyForSpontaneousActivity(entry: ProtocolRuntimeEntry, action: string): void {
    if (entry.closingForAttach || entry.closingForStop) return;
    if (!entry.busy) {
      entry.busy = true;
      entry.streamedAssistantInTurn = false;
      entry.activeAssistantId = null;
      entry.activeThinkingId = null;
      entry.activeThinkingStartedAt = null;
      entry.turnStartedAt = new Date().toISOString();
      entry.activeAction = action;
      this.hooks.onStatusChange(entry.sessionId, "working", action);
    } else if (!entry.activeAction) {
      entry.activeAction = action;
    }
  }

  private processStderrLine(entry: ProtocolRuntimeEntry, rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    // Antigravity background task status (`root agent idle; waiting for N background task(s) to finish`)
    const bgTaskMatch = /waiting for (\d+) background task/i.exec(trimmed);
    if (bgTaskMatch) {
      const count = bgTaskMatch[1]!;
      const label = `Waiting for ${count} background task${count === "1" ? "" : "s"}`;
      this.getStore(entry.sessionId).markRunningToolsFinished("ok");
      entry.busy = true;
      entry.activeAction = label;
      if (!entry.turnStartedAt) entry.turnStartedAt = new Date().toISOString();
      this.hooks.onStatusChange(entry.sessionId, "working", label);
      return;
    }
    if (
      /^warning:/i.test(trimmed) ||
      /rmcp::transport::worker/i.test(trimmed) ||
      /clamping .* hook timeout/i.test(trimmed) ||
      /^Reading additional input from stdin/i.test(trimmed)
    ) {
      return;
    }
    const permMatch =
      /no output produced\s*[—–-]\s*a tool required the ["']?([^"']+)["']?\s+permission/i.exec(
        trimmed,
      );
    if (permMatch || /headless mode cannot prompt for.*auto-denied/i.test(trimmed)) {
      const permName = permMatch?.[1] ?? "tool";
      entry.headlessPermissionDenied = `Tool auto-denied in headless mode (required "${permName}" permission)`;
      this.hooks.onLog?.("warn", `protocol stderr (${entry.sessionId}): ${trimmed.slice(0, 240)}`);
      return;
    }
    if (entry.stderrErrors.length < 4 && !/^AGY_ERROR:/i.test(trimmed)) {
      entry.stderrErrors.push(trimmed.slice(0, 240));
    }
    this.hooks.onLog?.("warn", `protocol stderr (${entry.sessionId}): ${trimmed.slice(0, 240)}`);
  }

  private processStdoutLine(entry: ProtocolRuntimeEntry, rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (entry.transport) {
      case "persistent-claude-stream-json":
        this.handleClaudeEvent(entry, obj);
        break;
      case "turn-agy-stream-json":
        this.handleAgyEvent(entry, obj);
        break;
      case "turn-codex-exec-json":
        this.handleCodexEvent(entry, obj);
        break;
      case "turn-grok-stream-json":
        this.handleGrokEvent(entry, obj);
        break;
      default:
        break;
    }
  }

  private handleClaudeEvent(entry: ProtocolRuntimeEntry, obj: Record<string, unknown>): void {
    const store = this.getStore(entry.sessionId);
    if (typeof obj.session_id === "string" && obj.session_id.trim()) {
      this.hooks.onSessionIdDiscovered(entry.sessionId, obj.session_id.trim());
    }

    const type = typeof obj.type === "string" ? obj.type : "";

    if (type === "system" && typeof obj.model === "string" && obj.model.trim()) {
      this.hooks.onModelDiscovered?.(entry.sessionId, obj.model.trim());
    }

    if (type === "stream_event") {
      const event = obj.event as Record<string, unknown> | undefined;
      if (event?.type === "content_block_delta") {
        const delta = event.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          this.ensureBusyForSpontaneousActivity(entry, "Writing response");
          this.appendAssistantDelta(entry, delta.text);
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          this.ensureBusyForSpontaneousActivity(entry, "Thinking");
          this.appendThinkingDelta(entry, delta.thinking);
        }
      } else if (event?.type === "content_block_stop") {
        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);
      }
      return;
    }

    if (type === "assistant") {
      const message = obj.message as {
        model?: string;
        content?: Array<Record<string, unknown>>;
      } | undefined;
      if (typeof message?.model === "string" && message.model.trim() && message.model !== "<synthetic>") {
        this.hooks.onModelDiscovered?.(entry.sessionId, message.model.trim());
      }
      const blocks = Array.isArray(message?.content) ? message.content : [];
      if (blocks.length > 0) {
        this.ensureBusyForSpontaneousActivity(entry, "Working");
      }
      for (const block of blocks) {
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          if (!entry.activeThinkingId) {
            store.push({
              id: store.nextId("th"),
              kind: "thinking",
              text: block.thinking.trim(),
              timestamp: new Date().toISOString(),
            });
          } else {
            this.finishActiveThinking(entry);
          }
        } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          if (!entry.streamedAssistantInTurn) {
            this.finishActiveThinking(entry);
            store.push({
              id: store.nextId("a"),
              kind: "assistant",
              text: block.text.trim(),
              timestamp: new Date().toISOString(),
            });
          } else {
            this.finishActiveAssistant(entry);
          }
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const callId = typeof block.id === "string" ? block.id : undefined;
          this.recordToolStart(entry, block.name, block.input, callId);
        }
      }
      return;
    }

    if (type === "user") {
      // Claude stream-json emits `tool_result` blocks inside synthetic `user` messages!
      const message = obj.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        if (block && typeof block === "object" && block.type === "tool_result") {
          const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
          this.recordToolResult(entry, callId, block.content, {
            isError: block.is_error === true,
          });
        }
      }
      return;
    }

    if (type === "control_request") {
      const requestId = typeof obj.request_id === "string" ? obj.request_id : "";
      const request = obj.request as Record<string, unknown> | undefined;
      if (requestId && request?.subtype === "can_use_tool") {
        const rawToolName = typeof request.tool_name === "string" ? request.tool_name : "tool";
        const input =
          request.input && typeof request.input === "object"
            ? (request.input as Record<string, unknown>)
            : undefined;
        const { displayName } = classifyToolCategory(rawToolName);
        const summary = extractToolTarget(rawToolName, input, entry.session.cwd) ?? "";
        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);

        const permItem = store.push({
          id: store.nextId("perm"),
          kind: "permission",
          toolName: displayName,
          summary: summary || undefined,
          status: "pending",
          timestamp: new Date().toISOString(),
        });

        entry.pendingPermission = {
          requestId,
          toolName: displayName,
          summary,
          permissionItemId: permItem.id,
          input,
        };
        entry.activeAction = `Permission: ${displayName}`;
        this.hooks.onStatusChange(
          entry.sessionId,
          "waiting_for_input",
          summary ? `${displayName}: ${summary}` : displayName,
        );
      }
      return;
    }

    if (type === "result") {
      this.finishActiveThinking(entry);
      this.finishActiveAssistant(entry);
      const isError = obj.is_error === true || obj.subtype === "error";
      const resultText = typeof obj.result === "string" ? obj.result.trim() : "";
      if (isError) {
        const errMsg = resultText || "Claude turn failed";
        store.markRunningToolsFinished("error");
        store.push({
          id: store.nextId("err"),
          kind: "error",
          text: errMsg,
          timestamp: new Date().toISOString(),
        });
        entry.busy = false;
        entry.pendingPermission = null;
        entry.activeAction = undefined;
        entry.turnStartedAt = undefined;
        this.hooks.onStatusChange(entry.sessionId, "crashed", errMsg);
        return;
      }

      if (resultText && !entry.streamedAssistantInTurn) {
        store.push({
          id: store.nextId("a"),
          kind: "assistant",
          text: resultText,
          timestamp: new Date().toISOString(),
        });
      }

      store.markRunningToolsFinished("ok");
      const durationMs = typeof obj.duration_ms === "number" ? obj.duration_ms : undefined;
      const usage = obj.usage as Record<string, unknown> | undefined;
      const inputTokens =
        typeof usage?.input_tokens === "number"
          ? usage.input_tokens +
            (typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0) +
            (typeof usage.cache_creation_input_tokens === "number"
              ? usage.cache_creation_input_tokens
              : 0)
          : undefined;
      const outputTokens =
        typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined;
      if (durationMs !== undefined || inputTokens !== undefined || outputTokens !== undefined) {
        store.push({
          id: store.nextId("meta"),
          kind: "turn_meta",
          durationMs,
          inputTokens,
          outputTokens,
          model: entry.session.model,
          timestamp: new Date().toISOString(),
        });
      }

      entry.busy = false;
      entry.pendingPermission = null;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      this.hooks.onSessionPersisted(entry.sessionId);
      this.hooks.onStatusChange(entry.sessionId, "completed");
      this.hooks.onTurnCompleted(entry.sessionId);
      this.drainNextQueued(entry);
    }
  }

  private handleAgyEvent(entry: ProtocolRuntimeEntry, obj: Record<string, unknown>): void {
    const store = this.getStore(entry.sessionId);
    const event = typeof obj.event === "string" ? obj.event : "";

    const convId =
      (typeof obj.conversation_id === "string" && obj.conversation_id) ||
      (typeof (obj.step_update as Record<string, unknown> | undefined)?.conversation_id === "string" &&
        ((obj.step_update as Record<string, unknown>).conversation_id as string)) ||
      (typeof (obj.result as Record<string, unknown> | undefined)?.conversation_id === "string" &&
        ((obj.result as Record<string, unknown>).conversation_id as string)) ||
      "";
    if (convId) {
      this.hooks.onSessionIdDiscovered(entry.sessionId, convId);
    }
    const agyModel =
      (typeof obj.model === "string" && obj.model.trim()) ||
      (typeof (obj.result as Record<string, unknown> | undefined)?.model === "string" &&
        ((obj.result as Record<string, unknown>).model as string).trim()) ||
      "";
    if (agyModel) {
      this.hooks.onModelDiscovered?.(entry.sessionId, agyModel);
    }

    if (event === "step_update") {
      const su = obj.step_update as Record<string, unknown> | undefined;
      if (!su) return;
      const stepType = typeof su.step_type === "string" ? su.step_type : "";
      const stepTypeLower = stepType.toLowerCase();
      if (typeof su.thinking_delta === "string" && su.thinking_delta.length > 0) {
        this.ensureBusyForSpontaneousActivity(entry, "Thinking");
        this.appendThinkingDelta(entry, su.thinking_delta);
      } else if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
        this.ensureBusyForSpontaneousActivity(entry, "Writing response");
        store.markRunningToolsFinished("ok");
        this.appendAssistantDelta(entry, su.text_delta);
      } else if (
        stepType &&
        stepTypeLower !== "user_input" &&
        stepTypeLower !== "agent_response" &&
        stepTypeLower !== "system_message"
      ) {
        const key = `agy:${String(su.step_index ?? stepType)}:${stepType}`;
        const rawToolName = typeof su.tool_name === "string" ? su.tool_name : stepType;
        if (!entry.renderedItemIds.has(key)) {
          // Close any earlier sequential running tool steps before starting the next step
          store.markRunningToolsFinished("ok");
          entry.renderedItemIds.add(key);
          this.ensureBusyForSpontaneousActivity(entry, `Running ${rawToolName}`);
          this.recordToolStart(
            entry,
            rawToolName,
            su.tool_input ?? su.args ?? su.arguments ?? su.input ?? su.metadata,
            key,
          );
        }
        const statusUpper = typeof su.status === "string" ? su.status.toUpperCase() : "";
        const isDone =
          statusUpper === "DONE" ||
          statusUpper === "COMPLETED" ||
          statusUpper === "SUCCESS" ||
          statusUpper === "SUCCEEDED";
        const isError =
          statusUpper === "ERROR" ||
          statusUpper === "FAILED" ||
          statusUpper === "CANCELED" ||
          statusUpper === "CANCELLED";
        if (su.output !== undefined || su.result !== undefined || isDone || isError) {
          this.recordToolResult(entry, key, su.output ?? su.result ?? "", {
            isError,
          });
        }
      }
      return;
    }

    if (event === "result") {
      this.finishActiveThinking(entry);
      this.finishActiveAssistant(entry);
      const res = obj.result as Record<string, unknown> | undefined;
      const status = typeof res?.status === "string" ? res.status.toUpperCase() : "SUCCESS";
      if (status === "ERROR") {
        const errMsg = typeof res?.error === "string" && res.error ? res.error : "Antigravity turn failed";
        entry.turnFailedError = errMsg;
        store.markRunningToolsFinished("error");
        store.push({
          id: store.nextId("err"),
          kind: "error",
          text: errMsg,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      const response = typeof res?.response === "string" ? res.response.trim() : "";
      if (response && !entry.streamedAssistantInTurn) {
        entry.streamedAssistantInTurn = true;
        store.push({
          id: store.nextId("a"),
          kind: "assistant",
          text: response,
          timestamp: new Date().toISOString(),
        });
      }
      store.markRunningToolsFinished("ok");
      const durSec = typeof res?.duration_seconds === "number" ? res.duration_seconds : undefined;
      if (durSec !== undefined) {
        store.push({
          id: store.nextId("meta"),
          kind: "turn_meta",
          durationMs: Math.round(durSec * 1000),
          model: agyModel || entry.session.model,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  private handleCodexEvent(entry: ProtocolRuntimeEntry, obj: Record<string, unknown>): void {
    const store = this.getStore(entry.sessionId);
    const type = typeof obj.type === "string" ? obj.type : "";
    if (typeof obj.model === "string" && obj.model.trim()) {
      this.hooks.onModelDiscovered?.(entry.sessionId, obj.model.trim());
    }

    if (type === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id.trim()) {
      this.hooks.onSessionIdDiscovered(entry.sessionId, obj.thread_id.trim());
      return;
    }

    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = obj.item as Record<string, unknown> | undefined;
      if (!item) return;
      const itemId = typeof item.id === "string" ? item.id : "";
      const itemType = typeof item.type === "string" ? item.type : "";

      if (itemType === "agent_message" && type === "item.completed" && typeof item.text === "string") {
        if (itemId && entry.renderedItemIds.has(itemId)) return;
        if (itemId) entry.renderedItemIds.add(itemId);
        this.finishActiveThinking(entry);
        entry.streamedAssistantInTurn = true;
        store.push({
          id: store.nextId("a"),
          kind: "assistant",
          text: item.text.trim(),
          timestamp: new Date().toISOString(),
        });
      } else if (itemType === "command_execution") {
        const key = itemId || `cmd:${String(item.command ?? "")}`;
        const cmd = typeof item.command === "string" ? item.command : "";
        if (!entry.toolsByCallId.has(key)) {
          this.recordToolStart(entry, "Bash", { command: cmd }, key);
        }
        if (type === "item.completed") {
          const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
          this.recordToolResult(
            entry,
            key,
            item.aggregated_output ?? item.output ?? "",
            {
              exitCode,
              isError: item.status === "failed" || (exitCode !== undefined && exitCode !== 0),
            },
          );
        }
      } else if (itemType === "file_change" && type === "item.completed") {
        if (itemId && entry.renderedItemIds.has(itemId)) return;
        if (itemId) entry.renderedItemIds.add(itemId);
        const changes = Array.isArray(item.changes)
          ? (item.changes as Array<{ path?: string; kind?: string }>)
          : [];
        const paths = changes.map((c) => c.path).filter(Boolean).join(", ");
        const toolItem = this.recordToolStart(entry, "Edit", { path: paths }, itemId || undefined);
        toolItem.status = item.status === "failed" ? "error" : "ok";
        if (changes.length > 0) {
          toolItem.outputLines = changes.map(
            (c) => `${c.kind ?? "update"} ${c.path ?? ""}`.trim(),
          );
          toolItem.totalOutputLines = changes.length;
        }
        store.persist();
      } else if (itemType === "reasoning" && type === "item.completed" && typeof item.text === "string") {
        if (itemId && entry.renderedItemIds.has(itemId)) return;
        if (itemId) entry.renderedItemIds.add(itemId);
        store.push({
          id: store.nextId("th"),
          kind: "thinking",
          text: item.text.trim(),
          timestamp: new Date().toISOString(),
        });
      } else if (itemType === "error" && typeof item.message === "string") {
        if (!/clamping .* hook timeout/i.test(item.message)) {
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: item.message.trim(),
            timestamp: new Date().toISOString(),
          });
        }
      }
      return;
    }

    if (type === "turn.completed") {
      this.finishActiveThinking(entry);
      this.finishActiveAssistant(entry);
      store.markRunningToolsFinished("ok");
      const usage = obj.usage as Record<string, unknown> | undefined;
      const inputTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined;
      const outputTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined;
      const durationMs = entry.turnStartedAt
        ? Math.max(0, Date.now() - Date.parse(entry.turnStartedAt))
        : undefined;
      store.push({
        id: store.nextId("meta"),
        kind: "turn_meta",
        durationMs,
        inputTokens,
        outputTokens,
        model: entry.session.model,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const errMsg =
        typeof obj.message === "string"
          ? obj.message
          : typeof (obj.error as Record<string, unknown> | undefined)?.message === "string"
            ? ((obj.error as Record<string, unknown>).message as string)
            : "Codex turn failed";
      entry.turnFailedError = errMsg;
      store.markRunningToolsFinished("error");
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: errMsg,
        timestamp: new Date().toISOString(),
      });
    }
  }

  private handleGrokEvent(entry: ProtocolRuntimeEntry, obj: Record<string, unknown>): void {
    const store = this.getStore(entry.sessionId);
    const type = typeof obj.type === "string" ? obj.type : "";

    if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
      this.hooks.onSessionIdDiscovered(entry.sessionId, obj.sessionId.trim());
    }

    if (type === "text" && typeof obj.data === "string") {
      this.appendAssistantDelta(entry, obj.data);
      return;
    }

    if ((type === "tool_use" || type === "tool_call") && typeof obj.name === "string") {
      const callId = typeof obj.id === "string" ? obj.id : undefined;
      this.recordToolStart(entry, obj.name, obj.input ?? obj.args, callId);
      return;
    }

    if (type === "tool_result") {
      const callId = typeof obj.id === "string" ? obj.id : undefined;
      this.recordToolResult(entry, callId, obj.output ?? obj.data ?? obj.result, {
        isError: obj.is_error === true || obj.error === true,
      });
      return;
    }

    if (type === "error") {
      const errMsg =
        typeof obj.message === "string"
          ? obj.message
          : typeof obj.data === "string"
            ? obj.data
            : "Grok turn failed";
      entry.turnFailedError = errMsg;
      store.markRunningToolsFinished("error");
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: errMsg,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (type === "end") {
      this.finishActiveThinking(entry);
      this.finishActiveAssistant(entry);
      store.markRunningToolsFinished("ok");
      const durationMs = entry.turnStartedAt
        ? Math.max(0, Date.now() - Date.parse(entry.turnStartedAt))
        : undefined;
      store.push({
        id: store.nextId("meta"),
        kind: "turn_meta",
        durationMs,
        model: entry.session.model,
        timestamp: new Date().toISOString(),
      });
    }
  }
}
