import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHq2Paths } from "../shared/paths.js";
import type {
  AgentSession,
  ContextUsage,
  ConversationItem,
  PendingInteraction,
  QuotaSignal,
  SessionPlanState,
  SessionRuntimeStatus,
  SessionTranscriptSnapshot,
  SlashCommandInfo,
  UserMessageSource,
} from "../shared/protocol.js";
import { formatQuotaCountdown, formatQuotaHarnessLabel } from "./quota.js";
import type { BuiltProtocolCommand } from "./harnesses/types.js";
import { AcpProtocolDriver } from "./protocol/acp-driver.js";
import { ClaudeStreamDriver } from "./protocol/claude-stream-driver.js";
import { CodexAppServerDriver } from "./protocol/codex-app-server-driver.js";
import { TurnCliDriver } from "./protocol/turn-cli-driver.js";
import {
  defaultSpawnProcess,
  isPrePromptFailure,
  markPrePromptFailure,
  type InteractionResponsePayload,
  type ProtocolDriver,
  type ProtocolDriverCallbacks,
  type SpawnProcessFn,
} from "./protocol/types.js";
import {
  buildMergedTurnText,
  isBoardTraffic,
  splitQueueForDrain,
  type QueuedPrompt,
} from "./board-merge.js";
import {
  buildDiffPreviewFromInput,
  classifyToolCategory,
  DiskTranscriptReader,
  extractOutputLines,
  extractToolTarget,
  formatTranscriptForPeek,
  truncateSingleLine,
} from "./transcript-reader.js";

/** Shown in the transcript when a message reached a busy agent and was handed to it mid-task. */
export const STEERED_NOTICE = "Arrived while busy · read after this step";
/** Shown as a dim notice outside the user bubble when hq2 prepended an interruption context note (Batch J R26). */
export const INTERRUPTED_NOTE_NOTICE = "Noted previous interrupted turn to agent";

export type ProtocolDispatchOutcome = "accepted" | "pre_prompt_failed" | "uncertain";

export type { InteractionResponsePayload, ProtocolDriver, SpawnProcessFn } from "./protocol/types.js";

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
  /** Optional transform applied right before dispatching a non-restored queued direct prompt (Batch I R25). */
  formatQueuedDirectPrompt?(
    sessionId: string,
    item: {
      text: string;
      source?: UserMessageSource;
      directTurn?: { sourceMessageId: string; summary: string };
      restoredFromBoot?: boolean;
    },
  ): string;
  /** Called right before a queued direct (non-Board) prompt is written to the native runner (Batch H N1b / A105@2). */
  onBeforeQueuedDirectPromptWrite?(
    sessionId: string,
    item: {
      text: string;
      source?: UserMessageSource;
      directTurn?: { sourceMessageId: string; summary: string };
      restoredFromBoot?: boolean;
    },
  ): void;
  /** Called once a queued direct prompt dispatch settles so pre-prompt failures can undo its checkpoint. */
  onQueuedDirectPromptSettled?(
    sessionId: string,
    item: {
      text: string;
      source?: UserMessageSource;
      directTurn?: { sourceMessageId: string; summary: string };
    },
    outcome: ProtocolDispatchOutcome,
  ): void;
  onTurnCompleted(
    sessionId: string,
    info?: {
      succeeded?: boolean;
      hitQuota?: boolean;
      hadError?: boolean;
      interrupted?: boolean;
      hadApiActivity?: boolean;
      hadAssistantReply?: boolean;
      completedAnalyticsIds?: string[];
    },
  ): void;
  /**
   * Pending board thread notes to append to the next merged turn. `commit` is called once the
   * turn carrying `text` has either been accepted (`"dispatched"`) or reached an uncertain
   * post-submission drop (`"uncertain"`), and is NEVER called on definite pre-prompt failure.
   * `release` (if provided) always runs in `finally` when the drain finishes or aborts so the
   * host can release its in-flight flush claim.
   */
  takePendingThreadNotes?(
    sessionId: string,
  ): Promise<{
    text: string;
    assignmentId?: string;
    sourceMessageId?: string;
    beforeWrite?(): void;
    commit(status?: "dispatched" | "uncertain"): void;
    release?(): void;
  } | null>;
  onPrivateTurnCompleted?(
    sessionId: string,
    assignmentId: string,
    info?: {
      succeeded?: boolean;
      hadError?: boolean;
      interrupted?: boolean;
    },
  ): void;
  onQuotaSignal?(
    sessionId: string,
    signal: QuotaSignal,
    context: { activeTurnPrompt?: string; activeTurnSource?: UserMessageSource },
  ): void;
  isQuotaPaused?(sessionId: string): boolean;
  onAutoApproveChanged?(sessionId: string, enabled: boolean): void;
  /**
   * Optional per-call live policy check (e.g., hq2 MCP coordination tools honoring the live
   * global/team auto-approve toggle, teleport fence, plan mode, and file-backed artifact_publish guard).
   * Returns `true` to auto-approve THIS call once (`decision: "allow"`, without caching a session-wide rule).
   */
  shouldAutoApprovePermission?(
    sessionId: string,
    interaction: PendingInteraction,
    toolInput?: Record<string, unknown>,
  ): boolean;
  onInteractionAppeared?(sessionId: string, interaction: PendingInteraction): void;
  onInteractionAnswered?(
    sessionId: string,
    interaction: PendingInteraction,
    outcome: "allow" | "allow_session" | "allow_always" | "deny" | "answered",
  ): void;
  onInteractionWithdrawn?(sessionId: string, interaction: PendingInteraction): void;
  onLog?(level: "info" | "warn" | "error", message: string): void;
}

interface ProtocolRuntimeEntry {
  sessionId: string;
  /** Present ONLY on isolated private Slack assignment runtimes (`${ownerSessionId}::assign::${privateAssignmentId}`). */
  ownerSessionId?: string;
  privateAssignmentId?: string;
  session: AgentSession;
  driver: ProtocolDriver | null;
  driverGen: number;
  driverCleanup?: () => void;
  busy: boolean;
  /** Monotonic counter incremented on every dispatched turn so delayed steers never cross into a later run. */
  runSeq: number;
  /** Monotonic counter assigned when each steer request is accepted so late refusals preserve original send order. */
  nextSteerSeq: number;
  /** True while the next turn is being assembled (board notes are being collected). */
  draining: boolean;
  queue: Array<
    QueuedPrompt & { steerOrder?: number; sourceMessageId?: string; restoredFromBoot?: boolean }
  >;
  /** Source message ID currently executing on a private assignment runtime, if any. */
  activeSourceMessageId?: string;
  /** Source message IDs already dispatched on this private assignment runtime during this daemon lifetime. */
  deliveredSourceMessageIds: Set<string>;
  /** Serializes concurrent native steering writes so back-to-back corrections preserve strict send order. */
  steerChain: Promise<unknown>;
  closingForAttach: boolean;
  closingForStop: boolean;
  /** Active pending interactions strictly keyed by `interaction.id` (never overwritten by concurrent requests). */
  pendingInteractions: Map<string, PendingInteraction>;
  pendingInteractionInputs: Map<string, Record<string, unknown> | undefined>;
  pendingPermissionItemIds: Map<string, string>;
  /** Operator-visible scoped interaction ID -> driver-native request ID (differs on private assignments). */
  nativeInteractionIds: Map<string, string>;
  /** Driver-native request ID -> operator-visible scoped interaction ID. */
  scopedInteractionIds: Map<string, string>;
  autoApprovePermissions: boolean;
  allowedTools: Set<string>;
  plan: SessionPlanState | null;
  contextUsage: ContextUsage | null;
  availableCommands: SlashCommandInfo[];
  streamedAssistantInTurn: boolean;
  turnHadModelActivity: boolean;
  turnCompletedInRun: boolean;
  activeAssistantId: string | null;
  activeThinkingId: string | null;
  activeThinkingStartedAt: number | null;
  activeAction?: string;
  turnStartedAt?: string;
  activeTurnPrompt?: string;
  activeTurnSource?: UserMessageSource;
  /** Transient analytics correlation IDs for human messages consumed by the currently running turn. */
  activeTurnAnalyticsIds: string[];
  toolsByCallId: Map<string, Extract<ConversationItem, { kind: "tool" }>>;
  turnFailedError: string | null;
  turnQuotaExhaustedSignal: QuotaSignal | null;
  headlessPermissionDenied: string | null;
  /**
   * Set when the last turn ended needing the human (an unexpected cancel, a refusal, a turn limit,
   * a headless permission denial): the plain reason shown as the session's status detail. Cleared
   * when the next turn starts or the session stops, so reconciliation keeps needs-you until then.
   */
  needsAttention: string | null;
}

const MAX_MEMORY_ITEMS = 240;
const MAX_PRIVATE_DISPATCH_RECEIPTS = 2000;

/** The number at the end of a stream item id (`u-241` → 241), or 0. */
function itemIdNumber(id: string): number {
  const m = /-(\d+)$/.exec(id);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

/** Highest id number among `items`, or their count if larger, so the next id never repeats one. */
export function nextItemSeqAfter(items: readonly ConversationItem[]): number {
  let max = items.length;
  for (const item of items) max = Math.max(max, itemIdNumber(item.id));
  return max;
}

/**
 * Gives every item an id of its own. Older stores restarted their counter at the window size, so a capped
 * stream could hold `u-241` several times; the TUI took a new message for an old one and kept its "sending"
 * copy. The newest item keeps the id; earlier copies get fresh ids from `nextId`. Returns whether any changed.
 */
export function dedupeItemIds(items: ConversationItem[], nextId: (prefix: string) => string): boolean {
  const seen = new Set<string>();
  let changed = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (seen.has(item.id)) {
      const prefix = item.id.replace(/-\d+$/, "") || "item";
      items[i] = { ...item, id: nextId(prefix) } as ConversationItem;
      changed = true;
    } else {
      seen.add(item.id);
    }
  }
  return changed;
}

class SessionItemStore {
  private items: ConversationItem[] = [];
  private loaded = false;
  private seq = 0;

  constructor(private readonly filePath: string) {}

  /**
   * Highest id number handed out, kept beside the stream only when replacing it with native history dropped ids
   * above everything kept; otherwise the stream itself holds it.
   */
  private get seqMarkPath(): string {
    return `${this.filePath}.seq`;
  }

  private readSeqMark(): number {
    try {
      const n = Number.parseInt(readFileSync(this.seqMarkPath, "utf8"), 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.seq = this.readSeqMark();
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
      // Continue after the highest id ever written, not the window size: restarting at 240 reissued `u-241`.
      this.seq = Math.max(this.seq, nextItemSeqAfter(loaded));
      if (dedupeItemIds(this.items, (prefix) => `${prefix}-${++this.seq}`)) this.persist();
      // Restored history cannot answer a request owned by the previous process.
      this.withdrawPendingPermissions();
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
    this.adopt(items);
  }

  replaceFromDisk(items: ConversationItem[]): void {
    this.ensureLoaded();
    if (items.length === 0) return;
    this.adopt(items);
    // Native history can drop items hq2 numbered; remember their numbers so a restart does not reissue them.
    // The mark goes first: a stream saved without it would let a restart count from the lower ids it kept.
    if (this.seq > nextItemSeqAfter(this.items)) {
      try {
        writeFileSync(this.seqMarkPath, `${this.seq}\n`, "utf8");
      } catch {
        // Keep the previous stream on disk; the next new item (numbered past every dropped one) saves it all.
        return;
      }
    }
    this.persist();
  }

  /** Takes `items` (read from a harness transcript, numbered from 1) as the window, keeping ids unique. */
  private adopt(items: ConversationItem[]): void {
    this.items = items.slice(-MAX_MEMORY_ITEMS).map((item) => ({ ...item }));
    this.seq = Math.max(this.seq, nextItemSeqAfter(items));
    dedupeItemIds(this.items, (prefix) => `${prefix}-${++this.seq}`);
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

  withdrawPendingPermissions(): void {
    let changed = false;
    for (const item of this.items) {
      if (item.kind === "permission" && item.status === "pending") {
        item.status = "withdrawn";
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  markRunningToolsFinished(status: "ok" | "error" = "ok"): void {
    this.ensureLoaded();
    let changed = false;
    for (const item of this.items) {
      if (
        item.kind === "tool" &&
        (item.status === "running" || item.status === "waiting_permission")
      ) {
        item.status = status;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  persist(): void {
    this.ensureLoaded();
    try {
      const content =
        this.items.length > 0 ? `${this.items.map((it) => JSON.stringify(it)).join("\n")}\n` : "";
      writeFileSync(this.filePath, content, "utf8");
    } catch {
      // non-fatal
    }
  }

  getItems(maxItems = 120): ConversationItem[] {
    this.ensureLoaded();
    return this.items.slice(-Math.max(1, maxItems));
  }
}

/**
 * Unified provider-agnostic protocol session orchestrator.
 *
 * Delegates wire framing and bidirectional RPCs to per-provider `ProtocolDriver`
 * implementations (`ClaudeStreamDriver`, `AcpProtocolDriver`, `CodexAppServerDriver`,
 * and `TurnCliDriver`) while maintaining persistent JSONL transcripts, FIFO message queues,
 * interactive permissions/questions, live plans, context usage, and graceful interrupts/steering.
 */
export class ProtocolSessionManager {
  private readonly streamsDir: string;
  private readonly privateStreamsDir: string;
  private readonly spawnProcess: SpawnProcessFn;
  private readonly diskReader: DiskTranscriptReader;
  private readonly stores = new Map<string, SessionItemStore>();
  private readonly privateStores = new Map<string, SessionItemStore>();
  private readonly entries = new Map<string, ProtocolRuntimeEntry>();
  private readonly privateEntries = new Map<string, ProtocolRuntimeEntry>();
  private readonly privateHarnessSessionIds = new Map<string, string>();
  private readonly persistedPrivateQueues = new Map<
    string,
    {
      ownerSessionId: string;
      assignmentId: string;
      items: Array<QueuedPrompt & { sourceMessageId?: string }>;
    }
  >();
  /**
   * Bounded FIFO durable receipt ledger for native-dispatched private Slack instructions,
   * keyed by `${runtimeKey}\0${sourceMessageId}` and persisted at
   * `<privateStreamsDir>/dispatched-receipts.json` (`0o600` in `0o700` dir).
   */
  private readonly dispatchedPrivateReceipts = new Map<
    string,
    { state: "dispatched" | "uncertain"; recordedAt: string }
  >();

  constructor(
    private readonly hooks: ProtocolRunnerHooks,
    options?: {
      hq2Home?: string;
      homeDir?: string;
      spawnProcess?: SpawnProcessFn;
    },
  ) {
    const paths = getHq2Paths(options?.hq2Home);
    this.streamsDir = join(paths.home, "streams");
    this.privateStreamsDir = join(this.streamsDir, "private-assignments");
    mkdirSync(this.streamsDir, { recursive: true });
    this.spawnProcess = options?.spawnProcess ?? defaultSpawnProcess;
    this.diskReader = new DiskTranscriptReader(options?.homeDir);
    this.loadPrivateQueuesFromDisk();
    this.loadDispatchedPrivateReceiptsFromDisk();
  }

  private getPrivateQueuesFilePath(): string {
    return join(this.privateStreamsDir, "pending-queues.json");
  }

  private getPrivateDispatchReceiptsFilePath(): string {
    return join(this.privateStreamsDir, "dispatched-receipts.json");
  }

  private privateReceiptKey(runtimeKey: string, sourceMessageId: string): string {
    return `${runtimeKey}\0${sourceMessageId}`;
  }

  private loadDispatchedPrivateReceiptsFromDisk(): void {
    const filePath = this.getPrivateDispatchReceiptsFilePath();
    if (!existsSync(filePath)) return;
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        receipts?: Record<string, { state?: unknown; recordedAt?: unknown }>;
      };
      if (parsed?.version !== 1 || !parsed.receipts || typeof parsed.receipts !== "object") return;
      for (const [key, rec] of Object.entries(parsed.receipts)) {
        if (rec?.state !== "dispatched" && rec?.state !== "uncertain") continue;
        const recordedAt =
          typeof rec.recordedAt === "string" && rec.recordedAt.trim()
            ? rec.recordedAt
            : new Date().toISOString();
        this.dispatchedPrivateReceipts.set(key, { state: rec.state, recordedAt });
      }
      while (this.dispatchedPrivateReceipts.size > MAX_PRIVATE_DISPATCH_RECEIPTS) {
        const oldest = this.dispatchedPrivateReceipts.keys().next().value;
        if (!oldest) break;
        this.dispatchedPrivateReceipts.delete(oldest);
      }
    } catch {
      // ignore corrupt receipt sidecar
    }
  }

  private saveDispatchedPrivateReceiptsToDisk(options?: { throwOnError?: boolean }): void {
    const filePath = this.getPrivateDispatchReceiptsFilePath();
    if (this.dispatchedPrivateReceipts.size === 0) {
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch (err) {
          if (options?.throwOnError) throw err;
        }
      }
      return;
    }
    const receipts: Record<string, { state: "dispatched" | "uncertain"; recordedAt: string }> = {};
    for (const [key, val] of this.dispatchedPrivateReceipts.entries()) {
      receipts[key] = val;
    }
    let tmpPath: string | null = null;
    try {
      mkdirSync(this.privateStreamsDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.privateStreamsDir, 0o700);
      } catch {
        // non-fatal
      }
      tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ version: 1, receipts }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // non-fatal
      }
      renameSync(tmpPath, filePath);
      tmpPath = null;
    } catch (err) {
      if (tmpPath && existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  private recordPrivateDispatchReceipt(
    runtimeKey: string,
    sourceMessageId: string,
    state: "dispatched" | "uncertain",
    options?: { throwOnError?: boolean },
  ): void {
    const key = this.privateReceiptKey(runtimeKey, sourceMessageId);
    const snapshot = options?.throwOnError
      ? [...this.dispatchedPrivateReceipts.entries()]
      : undefined;
    // Re-insert so recency order reflects latest update for bounded FIFO eviction
    this.dispatchedPrivateReceipts.delete(key);
    this.dispatchedPrivateReceipts.set(key, {
      state,
      recordedAt: new Date().toISOString(),
    });
    while (this.dispatchedPrivateReceipts.size > MAX_PRIVATE_DISPATCH_RECEIPTS) {
      const oldest = this.dispatchedPrivateReceipts.keys().next().value;
      if (!oldest) break;
      this.dispatchedPrivateReceipts.delete(oldest);
    }
    try {
      this.saveDispatchedPrivateReceiptsToDisk(options);
    } catch (err) {
      if (snapshot) {
        this.dispatchedPrivateReceipts.clear();
        for (const [k, v] of snapshot) {
          this.dispatchedPrivateReceipts.set(k, v);
        }
      }
      throw err;
    }
  }

  private loadPrivateQueuesFromDisk(): void {
    const filePath = this.getPrivateQueuesFilePath();
    if (!existsSync(filePath)) return;
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        queues?: Record<
          string,
          { ownerSessionId?: unknown; assignmentId?: unknown; items?: unknown }
        >;
      };
      if (parsed?.version !== 1 || !parsed.queues || typeof parsed.queues !== "object") return;
      for (const [key, rec] of Object.entries(parsed.queues)) {
        if (
          typeof rec?.ownerSessionId !== "string" ||
          typeof rec?.assignmentId !== "string" ||
          !Array.isArray(rec.items)
        ) {
          continue;
        }
        const items: Array<QueuedPrompt & { sourceMessageId?: string }> = [];
        for (const q of rec.items) {
          if (typeof q === "string" && q.trim().length > 0) {
            items.push({ text: q });
            continue;
          }
          if (
            q &&
            typeof q === "object" &&
            typeof (q as QueuedPrompt).text === "string" &&
            (q as QueuedPrompt).text.trim().length > 0
          ) {
            const obj = q as QueuedPrompt & { sourceMessageId?: unknown };
            items.push({
              text: obj.text,
              ...(obj.source ? { source: obj.source } : {}),
              ...(obj.queuedAt ? { queuedAt: obj.queuedAt } : {}),
              ...(typeof obj.sourceMessageId === "string" && obj.sourceMessageId.trim()
                ? { sourceMessageId: obj.sourceMessageId.trim() }
                : {}),
            });
          }
        }
        if (items.length > 0) {
          this.persistedPrivateQueues.set(key, {
            ownerSessionId: rec.ownerSessionId,
            assignmentId: rec.assignmentId,
            items,
          });
        }
      }
    } catch {
      // ignore corrupt sidecar
    }
  }

  private savePrivateQueuesToDisk(options?: { throwOnError?: boolean }): void {
    const queues: Record<
      string,
      {
        ownerSessionId: string;
        assignmentId: string;
        items: Array<QueuedPrompt & { sourceMessageId?: string }>;
      }
    > = {};
    // Preserve persisted queues for private runtimes not yet hydrated in this process
    for (const [key, rec] of this.persistedPrivateQueues.entries()) {
      if (this.privateEntries.has(key)) continue;
      if (rec.items.length > 0) {
        queues[key] = {
          ownerSessionId: rec.ownerSessionId,
          assignmentId: rec.assignmentId,
          items: rec.items.map(({ text, source, queuedAt, sourceMessageId }) => ({
            text,
            ...(source ? { source } : {}),
            ...(queuedAt ? { queuedAt } : {}),
            ...(sourceMessageId ? { sourceMessageId } : {}),
          })),
        };
      }
    }
    for (const [key, entry] of this.privateEntries.entries()) {
      if (!entry.ownerSessionId || !entry.privateAssignmentId) continue;
      if (entry.queue.length > 0) {
        const items = entry.queue.map(({ text, source, queuedAt, sourceMessageId }) => ({
          text,
          ...(source ? { source } : {}),
          ...(queuedAt ? { queuedAt } : {}),
          ...(sourceMessageId ? { sourceMessageId } : {}),
        }));
        queues[key] = {
          ownerSessionId: entry.ownerSessionId,
          assignmentId: entry.privateAssignmentId,
          items,
        };
      }
    }

    const syncPersistedCache = () => {
      this.persistedPrivateQueues.clear();
      for (const [key, rec] of Object.entries(queues)) {
        this.persistedPrivateQueues.set(key, rec);
      }
    };

    const filePath = this.getPrivateQueuesFilePath();
    if (Object.keys(queues).length === 0) {
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch (err) {
          if (options?.throwOnError) throw err;
        }
      }
      syncPersistedCache();
      return;
    }
    let tmpPath: string | null = null;
    try {
      mkdirSync(this.privateStreamsDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.privateStreamsDir, 0o700);
      } catch {
        // non-fatal on filesystems without chmod
      }
      tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ version: 1, queues }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // non-fatal
      }
      renameSync(tmpPath, filePath);
      tmpPath = null;
      syncPersistedCache();
    } catch (err) {
      if (tmpPath && existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  private privateRuntimeKey(sessionId: string, assignmentId: string): string {
    return `${sessionId}::assign::${assignmentId}`;
  }

  private getPrivateStorePath(ownerSessionId: string, assignmentId: string): string {
    const safeOwner = ownerSessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeAssign = assignmentId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(this.privateStreamsDir, `${safeOwner}__${safeAssign}.items.jsonl`);
  }

  private getPrivateStore(ownerSessionId: string, assignmentId: string): SessionItemStore {
    const key = this.privateRuntimeKey(ownerSessionId, assignmentId);
    let store = this.privateStores.get(key);
    if (!store) {
      mkdirSync(this.privateStreamsDir, { recursive: true, mode: 0o700 });
      store = new SessionItemStore(this.getPrivateStorePath(ownerSessionId, assignmentId));
      this.privateStores.set(key, store);
    }
    return store;
  }

  private getStoreForEntry(entry: ProtocolRuntimeEntry): SessionItemStore {
    if (entry.privateAssignmentId && entry.ownerSessionId) {
      return this.getPrivateStore(entry.ownerSessionId, entry.privateAssignmentId);
    }
    return this.getStore(entry.sessionId);
  }

  private emitStatusChange(
    entry: ProtocolRuntimeEntry,
    status: SessionRuntimeStatus,
    detail?: string,
  ): void {
    if (entry.privateAssignmentId) return;
    this.hooks.onStatusChange(entry.sessionId, status, detail);
  }

  private emitSessionIdDiscovered(entry: ProtocolRuntimeEntry, hid: string): void {
    if (entry.privateAssignmentId) {
      this.privateHarnessSessionIds.set(entry.sessionId, hid);
      entry.session.harnessSessionId = hid;
      return;
    }
    this.hooks.onSessionIdDiscovered(entry.sessionId, hid);
    if (hid !== entry.session.harnessSessionId) {
      entry.session.harnessSessionId = hid;
    }
  }

  private emitSessionPersisted(entry: ProtocolRuntimeEntry): void {
    if (entry.privateAssignmentId) return;
    this.hooks.onSessionPersisted(entry.sessionId);
  }

  private emitQueueChanged(entry: ProtocolRuntimeEntry): void {
    if (entry.privateAssignmentId) return;
    this.hooks.onQueueChanged(entry.sessionId, entry.queue.length);
  }

  private emitTurnCompleted(
    entry: ProtocolRuntimeEntry,
    info?: {
      succeeded?: boolean;
      hitQuota?: boolean;
      hadError?: boolean;
      interrupted?: boolean;
      hadApiActivity?: boolean;
      hadAssistantReply?: boolean;
      completedAnalyticsIds?: string[];
    },
  ): void {
    if (entry.privateAssignmentId && entry.ownerSessionId) {
      this.hooks.onPrivateTurnCompleted?.(entry.ownerSessionId, entry.privateAssignmentId, {
        succeeded: info?.succeeded,
        hadError: info?.hadError,
        interrupted: info?.interrupted,
      });
      return;
    }
    this.hooks.onTurnCompleted(entry.sessionId, info);
  }

  private getOrCreatePrivateEntry(
    ownerSession: AgentSession,
    assignmentId: string,
  ): ProtocolRuntimeEntry {
    const key = this.privateRuntimeKey(ownerSession.id, assignmentId);
    const isolatedHarnessId = this.privateHarnessSessionIds.get(key);
    // Cloned shadow session keeps `id: ownerSession.id` for HQ2_SESSION_ID ownership checks,
    // while using strictly the assignment's own isolated `harnessSessionId` (never the public one!).
    const isolatedSession: AgentSession = {
      ...ownerSession,
      harnessSessionId: isolatedHarnessId,
      activeBoardThreadId: undefined,
      activeBoardThreadIds: undefined,
      activeBoardChannel: undefined,
      queuedWakeups: [],
    };
    let entry = this.privateEntries.get(key);
    if (!entry) {
      entry = {
        sessionId: key,
        ownerSessionId: ownerSession.id,
        privateAssignmentId: assignmentId,
        session: isolatedSession,
        driver: null,
        driverGen: 0,
        busy: false,
        runSeq: 0,
        nextSteerSeq: 0,
        draining: false,
        queue: (this.persistedPrivateQueues.get(key)?.items ?? []).map((q) => ({ ...q })),
        activeSourceMessageId: undefined,
        deliveredSourceMessageIds: new Set(),
        steerChain: Promise.resolve(),
        closingForAttach: false,
        closingForStop: false,
        pendingInteractions: new Map(),
        pendingInteractionInputs: new Map(),
        pendingPermissionItemIds: new Map(),
        nativeInteractionIds: new Map(),
        scopedInteractionIds: new Map(),
        autoApprovePermissions: Boolean(ownerSession.autoApprovePermissions),
        allowedTools: new Set(),
        plan: null,
        contextUsage: null,
        availableCommands: [],
        streamedAssistantInTurn: false,
        turnHadModelActivity: false,
        turnCompletedInRun: false,
        activeAssistantId: null,
        activeThinkingId: null,
        activeThinkingStartedAt: null,
        activeTurnAnalyticsIds: [],
        toolsByCallId: new Map(),
        turnFailedError: null,
        turnQuotaExhaustedSignal: null,
        headlessPermissionDenied: null,
        needsAttention: null,
      };
      this.privateEntries.set(key, entry);
    } else {
      entry.session = {
        ...isolatedSession,
        harnessSessionId: this.privateHarnessSessionIds.get(key) ?? entry.session.harnessSessionId,
      };
    }
    return entry;
  }

  /**
   * Dispatches a private Slack assignment turn in its own isolated native conversation,
   * driver, queue, and private JSONL transcript store (never sharing `harnessSessionId`
   * or `${sessionId}.items.jsonl` with the persistent session's public conversation!).
   */
  async sendPrivateAssignmentMessage(
    ownerSession: AgentSession,
    assignmentId: string,
    prompt: string,
    options?: {
      onBeforePromptWrite?: () => void;
      sourceMessageId?: string;
      /** Internal flag when draining an already-shifted head item from `entry.queue`. */
      fromDrain?: boolean;
    },
  ): Promise<{
    queued: boolean;
    steered: boolean;
    accepted?: boolean;
    dispatchOutcome?: ProtocolDispatchOutcome;
  }> {
    const trimmed = prompt.trim();
    if (!trimmed) return { queued: false, steered: false };
    const entry = this.getOrCreatePrivateEntry(ownerSession, assignmentId);
    entry.closingForAttach = false;
    entry.closingForStop = false;
    const sourceMessageId = options?.sourceMessageId?.trim() || undefined;

    // Source-ID deduplication across durable receipt ledger, active turn, and persisted/in-memory queue
    // (distinct sourceMessageIds with identical text remain distinct instructions!).
    if (sourceMessageId && !options?.fromDrain) {
      const durableReceipt = this.dispatchedPrivateReceipts.get(
        this.privateReceiptKey(entry.sessionId, sourceMessageId),
      );
      if (durableReceipt?.state === "uncertain") {
        return { queued: false, steered: false, accepted: false, dispatchOutcome: "uncertain" };
      }
      if (
        durableReceipt?.state === "dispatched" ||
        entry.activeSourceMessageId === sourceMessageId ||
        entry.deliveredSourceMessageIds.has(sourceMessageId)
      ) {
        return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
      }
      const alreadyQueued = entry.queue.some((q) => q.sourceMessageId === sourceMessageId);
      if (alreadyQueued) {
        if (!entry.busy && !entry.draining && entry.pendingInteractions.size === 0) {
          await this.drainNextQueued(entry);
        }
        return { queued: true, steered: false, accepted: true };
      }
    }

    const shouldQueue =
      entry.busy ||
      entry.pendingInteractions.size > 0 ||
      entry.draining ||
      (!options?.fromDrain && entry.queue.length > 0);
    if (shouldQueue) {
      const prevQueue = [...entry.queue];
      const prevNextSteerSeq = entry.nextSteerSeq;
      this.insertQueuedPrompt(entry, {
        text: trimmed,
        source: { kind: "human", label: `slack-private:${assignmentId}` },
        queuedAt: new Date().toISOString(),
        ...(sourceMessageId ? { sourceMessageId } : {}),
      });
      try {
        this.savePrivateQueuesToDisk({ throwOnError: true });
      } catch (err) {
        // Roll back in-memory queue mutation on persistence failure so retries stay clean!
        entry.queue = prevQueue;
        entry.nextSteerSeq = prevNextSteerSeq;
        throw err;
      }
      if (!entry.busy && !entry.draining && entry.pendingInteractions.size === 0) {
        await this.drainNextQueued(entry);
      }
      return { queued: true, steered: false, accepted: true };
    }

    const prevActiveSourceId = entry.activeSourceMessageId;
    entry.activeSourceMessageId = sourceMessageId;
    const wrappedBeforeWrite =
      sourceMessageId || options?.onBeforePromptWrite
        ? () => {
            if (sourceMessageId) {
              try {
                this.recordPrivateDispatchReceipt(entry.sessionId, sourceMessageId, "uncertain", {
                  throwOnError: true,
                });
              } catch (err) {
                throw markPrePromptFailure(err);
              }
            }
            options?.onBeforePromptWrite?.();
          }
        : undefined;
    const outcome = await this.dispatchTurn(
      entry,
      trimmed,
      { kind: "human", label: `slack-private:${assignmentId}` },
      [],
      wrappedBeforeWrite,
    );
    if (outcome === "accepted") {
      if (sourceMessageId) {
        try {
          this.recordPrivateDispatchReceipt(entry.sessionId, sourceMessageId, "dispatched", {
            throwOnError: true,
          });
          entry.deliveredSourceMessageIds.add(sourceMessageId);
        } catch {
          // Retain durable `"uncertain"` receipt in memory & on disk if confirmation write fails
          entry.activeSourceMessageId = prevActiveSourceId;
        }
      }
      return { queued: false, steered: false, accepted: true, dispatchOutcome: "accepted" };
    }
    if (outcome === "pre_prompt_failed") {
      entry.activeSourceMessageId = prevActiveSourceId;
      return { queued: false, steered: false, accepted: false, dispatchOutcome: "pre_prompt_failed" };
    }
    entry.activeSourceMessageId = prevActiveSourceId;
    if (sourceMessageId) {
      this.recordPrivateDispatchReceipt(entry.sessionId, sourceMessageId, "uncertain");
    }
    return { queued: false, steered: false, accepted: false, dispatchOutcome: "uncertain" };
  }

  /** Operator-local / test diagnostic accessor for an isolated private assignment runtime. */
  getPrivateAssignmentRuntime(
    sessionId: string,
    assignmentId: string,
  ): {
    runtimeKey: string;
    harnessSessionId?: string;
    transcriptPath: string;
    items: ConversationItem[];
    busy: boolean;
    queuedCount: number;
  } {
    const runtimeKey = this.privateRuntimeKey(sessionId, assignmentId);
    const entry = this.privateEntries.get(runtimeKey);
    const store = this.privateStores.get(runtimeKey);
    return {
      runtimeKey,
      harnessSessionId: this.privateHarnessSessionIds.get(runtimeKey) ?? entry?.session.harnessSessionId,
      transcriptPath: this.getPrivateStorePath(sessionId, assignmentId),
      items: store ? store.getItems(200) : [],
      busy: Boolean(entry?.busy),
      queuedCount: entry
        ? entry.queue.length
        : (this.persistedPrivateQueues.get(runtimeKey)?.items.length ?? 0),
    };
  }

  hasPersistedPrivateQueues(sessionId: string): boolean {
    for (const entry of this.privateEntries.values()) {
      if (entry.ownerSessionId === sessionId && entry.queue.length > 0) return true;
    }
    for (const rec of this.persistedPrivateQueues.values()) {
      if (rec.ownerSessionId === sessionId && rec.items.length > 0) return true;
    }
    return false;
  }

  async drainPrivateQueues(ownerSession: AgentSession): Promise<boolean> {
    const assignmentIds = new Set<string>();
    for (const rec of this.persistedPrivateQueues.values()) {
      if (rec.ownerSessionId === ownerSession.id && rec.items.length > 0) {
        assignmentIds.add(rec.assignmentId);
      }
    }
    for (const entry of this.privateEntries.values()) {
      if (
        entry.ownerSessionId === ownerSession.id &&
        entry.privateAssignmentId &&
        entry.queue.length > 0
      ) {
        assignmentIds.add(entry.privateAssignmentId);
      }
    }
    let drainedAny = false;
    for (const assignmentId of assignmentIds) {
      const entry = this.getOrCreatePrivateEntry(ownerSession, assignmentId);
      if (
        entry.queue.length === 0 ||
        entry.busy ||
        entry.draining ||
        entry.pendingInteractions.size > 0
      ) {
        continue;
      }
      entry.closingForAttach = false;
      entry.closingForStop = false;
      const head = entry.queue.shift()!;
      const res = await this.sendPrivateAssignmentMessage(ownerSession, assignmentId, head.text, {
        ...(head.sourceMessageId ? { sourceMessageId: head.sourceMessageId } : {}),
        fromDrain: true,
      });
      if (
        (res.dispatchOutcome === "pre_prompt_failed" || res.accepted === false) &&
        !res.queued &&
        !res.steered
      ) {
        entry.queue.unshift(head);
      } else {
        drainedAny = true;
      }
      this.savePrivateQueuesToDisk();
    }
    return drainedAny;
  }

  private getStore(sessionId: string): SessionItemStore {
    let store = this.stores.get(sessionId);
    if (!store) {
      const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
      store = new SessionItemStore(join(this.streamsDir, `${safeId}.items.jsonl`));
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
        driver: null,
        driverGen: 0,
        busy: false,
        runSeq: 0,
        nextSteerSeq: 0,
        draining: false,
        queue: [],
        activeSourceMessageId: undefined,
        deliveredSourceMessageIds: new Set(),
        steerChain: Promise.resolve(),
        closingForAttach: false,
        closingForStop: false,
        pendingInteractions: new Map(),
        pendingInteractionInputs: new Map(),
        pendingPermissionItemIds: new Map(),
        nativeInteractionIds: new Map(),
        scopedInteractionIds: new Map(),
        autoApprovePermissions: Boolean(session.autoApprovePermissions),
        allowedTools: new Set(),
        plan: null,
        contextUsage: null,
        availableCommands: [],
        streamedAssistantInTurn: false,
        turnHadModelActivity: false,
        turnCompletedInRun: false,
        activeAssistantId: null,
        activeThinkingId: null,
        activeThinkingStartedAt: null,
        activeTurnAnalyticsIds: [],
        toolsByCallId: new Map(),
        turnFailedError: null,
        turnQuotaExhaustedSignal: null,
        headlessPermissionDenied: null,
        needsAttention: null,
      };
      this.entries.set(session.id, entry);
    } else {
      entry.session = session;
      if (session.autoApprovePermissions) {
        entry.autoApprovePermissions = true;
      }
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

  seedError(sessionId: string, message: string): void {
    const store = this.getStore(sessionId);
    store.push({
      id: store.nextId("err"),
      kind: "error",
      text: message,
      timestamp: new Date().toISOString(),
    });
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

  syncFromDisk(session: AgentSession, maxItems = 160): boolean {
    if (!session.harnessSessionId) return false;
    const disk = this.diskReader.readForSession(session, maxItems);
    if (!disk || disk.items.length === 0) return false;
    this.getStore(session.id).replaceFromDisk(disk.items);
    return true;
  }

  getTranscript(session: AgentSession, maxItems = 120): SessionTranscriptSnapshot {
    const entry = this.entries.get(session.id);
    const store = this.getStore(session.id);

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
        queuedMessages: entry?.queue.map((q) => q.text) ?? [],
        model: disk?.model ?? session.model ?? session.settings.model,
        plan: entry?.plan ?? null,
        contextUsage: entry?.contextUsage ?? null,
        availableCommands: entry?.availableCommands.length ? [...entry.availableCommands] : undefined,
      };
    }

    if (!store.hasItems() && session.harnessSessionId) {
      const disk = this.diskReader.readForSession(session, maxItems);
      if (disk && disk.items.length > 0) {
        store.seedIfEmpty(disk.items);
      }
    }

    const items = store.getItems(maxItems);
    const queuedMessages = entry?.queue.map((q) => q.text) ?? [];
    const pendingList = entry ? [...entry.pendingInteractions.values()] : [];
    const activeAction = entry && (entry.busy || pendingList.length > 0)
      ? entry.activeAction ?? "Working"
      : undefined;

    return {
      sessionId: session.id,
      items,
      activeAction,
      turnStartedAt: entry?.busy ? entry.turnStartedAt : undefined,
      queuedMessages,
      model: session.model ?? session.settings.model,
      pendingInteraction: pendingList[0] ?? null,
      ...(pendingList.length > 0 ? { pendingInteractions: pendingList } : {}),
      plan: entry?.plan ?? null,
      contextUsage: entry?.contextUsage ?? null,
      availableCommands: entry?.availableCommands.length ? [...entry.availableCommands] : undefined,
      supportsInterrupt: entry?.driver?.supportsInterrupt ?? false,
      supportsSteer: entry?.driver?.supportsSteer ?? false,
      ...(entry?.driver?.transport === "persistent-acp" ? { persistentAcp: true } : {}),
    };
  }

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
      queuedMessages: entry?.queue.map((q) => q.text) ?? [],
    };
    return formatTranscriptForPeek(snap, lines);
  }

  isActive(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return Boolean(entry && (entry.busy || entry.driver?.isAlive()));
  }

  isBusy(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return Boolean(entry && (entry.busy || entry.pendingInteractions.size > 0));
  }

  /**
   * Returns the monotonic run identity for the currently executing turn, or `null` if idle/draining.
   * Callers preparing a steering prompt across an `await` capture this up front and pass it as
   * `expectedRunSeq` to `tryNativeSteer()` so a late write can never bleed into a subsequent run.
   */
  getActiveRunSeq(sessionId: string): number | null {
    const entry = this.entries.get(sessionId);
    if (!entry || !entry.busy || entry.draining) return null;
    return entry.runSeq;
  }

  /**
   * True while the next turn is being assembled. No turn is running yet, but anything
   * sent now must queue so it cannot start a competing turn.
   */
  isDraining(sessionId: string): boolean {
    return Boolean(this.entries.get(sessionId)?.draining);
  }

  /** The reason the session's last turn needs the human, until the next turn starts or it stops. */
  getNeedsAttention(sessionId: string): string | undefined {
    return this.entries.get(sessionId)?.needsAttention ?? undefined;
  }

  private getEntriesForOwner(sessionId: string): ProtocolRuntimeEntry[] {
    const out: ProtocolRuntimeEntry[] = [];
    const pub = this.entries.get(sessionId);
    if (pub) out.push(pub);
    for (const priv of this.privateEntries.values()) {
      if (priv.ownerSessionId === sessionId) out.push(priv);
    }
    return out;
  }

  hasPendingPermission(sessionId: string): boolean {
    for (const entry of this.getEntriesForOwner(sessionId)) {
      if (entry.pendingInteractions.size > 0) return true;
    }
    return false;
  }

  getPendingInteraction(sessionId: string, interactionId?: string): PendingInteraction | null {
    for (const entry of this.getEntriesForOwner(sessionId)) {
      if (entry.pendingInteractions.size === 0) continue;
      if (interactionId) {
        const found = entry.pendingInteractions.get(interactionId);
        if (found) return found;
      } else {
        const first = entry.pendingInteractions.values().next().value;
        if (first) return first;
      }
    }
    return null;
  }

  getPendingInteractions(sessionId: string): PendingInteraction[] {
    const out: PendingInteraction[] = [];
    for (const entry of this.getEntriesForOwner(sessionId)) {
      if (entry.pendingInteractions.size > 0) {
        out.push(...entry.pendingInteractions.values());
      }
    }
    return out;
  }

  getQueuedCount(sessionId: string): number {
    return this.entries.get(sessionId)?.queue.length ?? 0;
  }

  getQueuedMessages(sessionId: string): string[] {
    return this.entries.get(sessionId)?.queue.map((q) => q.text) ?? [];
  }

  /** Copy of a session's queue, for persisting across daemon restarts. */
  getQueueSnapshot(sessionId: string): QueuedPrompt[] {
    return (this.entries.get(sessionId)?.queue ?? []).map(
      ({ text, source, queuedAt, preserveAcrossRestart, directTurn }) => ({
        text,
        source,
        queuedAt,
        ...(preserveAcrossRestart ? { preserveAcrossRestart: true } : {}),
        ...(directTurn ? { directTurn: { ...directTurn } } : {}),
      }),
    );
  }

  /** Appends previously persisted prompts to a session's queue without starting a turn. */
  restoreQueue(session: AgentSession, items: QueuedPrompt[]): void {
    const valid = items.filter((q) => typeof q?.text === "string" && q.text.trim().length > 0);
    if (valid.length === 0) return;
    const entry = this.getOrCreateEntry(session);
    entry.queue.push(...valid.map((q) => ({ ...q, restoredFromBoot: true })));
    this.hooks.onQueueChanged(session.id, entry.queue.length);
  }

  /**
   * Pops the most recently queued message back out (e.g. so the user can edit it in the composer).
   */
  popQueuedMessage(sessionId: string): string | null {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.queue.length === 0) return null;
    const popped = entry.queue.pop()!;
    this.hooks.onQueueChanged(sessionId, entry.queue.length);
    return popped.text;
  }

  /**
   * Clears all pending queued follow-up messages (does NOT touch pending permissions!).
   */
  clearQueuedMessages(sessionId: string): number {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.queue.length === 0) return 0;
    const count = entry.queue.length;
    entry.queue.length = 0;
    this.hooks.onQueueChanged(sessionId, 0);
    return count;
  }

  supportsSteerForSession(session: AgentSession): boolean {
    if (session.runtimeMode !== "protocol") return false;
    const entry = this.entries.get(session.id);
    if (entry?.driver) {
      return Boolean(entry.driver.supportsSteer && entry.driver.steerTurn);
    }
    return session.harness === "claude" || session.harness === "codex" || session.harness === "agy";
  }

  /**
   * Queues a message without starting a turn (used e.g. when an interactive tmux session
   * is busy, waiting for input, or attached and must not be interrupted or torn down).
   */
  enqueueMessage(
    session: AgentSession,
    prompt: string,
    options?: {
      source?: UserMessageSource;
      preserveAcrossRestart?: boolean;
      analyticsId?: string;
      directTurn?: { sourceMessageId: string; summary: string };
    },
  ): boolean {
    const trimmed = prompt.trim();
    if (!trimmed) return false;
    const entry = this.getOrCreateEntry(session);
    entry.queue.push({
      text: trimmed,
      source: options?.source,
      queuedAt: new Date().toISOString(),
      ...(options?.preserveAcrossRestart ? { preserveAcrossRestart: true } : {}),
      ...(options?.analyticsId ? { analyticsId: options.analyticsId } : {}),
      ...(options?.directTurn ? { directTurn: { ...options.directTurn } } : {}),
    });
    this.hooks.onQueueChanged(session.id, entry.queue.length);
    return true;
  }

  /**
   * Inserts a queued prompt into `entry.queue` in original receipt order (`steerOrder`),
   * keeping restored/unnumbered items ahead of newly received items.
   */
  private insertQueuedPrompt(
    entry: ProtocolRuntimeEntry,
    item: QueuedPrompt & { steerOrder?: number; sourceMessageId?: string },
  ): void {
    const itemOrder = item.steerOrder ?? ++entry.nextSteerSeq;
    const tagged = { ...item, steerOrder: itemOrder };
    const idx = entry.queue.findIndex(
      (existing) => (existing.steerOrder ?? 0) > itemOrder,
    );
    if (idx >= 0) {
      entry.queue.splice(idx, 0, tagged);
    } else {
      entry.queue.push(tagged);
    }
    this.emitQueueChanged(entry);
  }

  /**
   * Removes and returns all queued prompts for a session (used when flushing queued DMs
   * to a non-protocol interactive tmux session once it becomes idle and detached).
   */
  takeQueuedPrompts(sessionId: string): QueuedPrompt[] {
    const items = this.takeQueuedPromptsSilent(sessionId);
    if (items.length > 0) {
      this.hooks.onQueueChanged(sessionId, 0);
    }
    return items;
  }

  /**
   * Removes and returns all queued prompts WITHOUT firing `onQueueChanged`, so callers can
   * atomically persist queue removal and ownership transfer (`activeAcceptedTurn`) in one
   * `saveState()` commit (A105@4). Preserves `restoredFromBoot` across round-trip requeues
   * (Fable #260 #2).
   */
  takeQueuedPromptsSilent(
    sessionId: string,
  ): Array<QueuedPrompt & { restoredFromBoot?: boolean }> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.queue.length === 0) return [];
    return entry.queue
      .splice(0, entry.queue.length)
      .map(({ text, source, queuedAt, preserveAcrossRestart, directTurn, restoredFromBoot }) => ({
        text,
        source,
        queuedAt,
        ...(preserveAcrossRestart ? { preserveAcrossRestart: true } : {}),
        ...(directTurn ? { directTurn: { ...directTurn } } : {}),
        ...(restoredFromBoot ? { restoredFromBoot: true } : {}),
      }));
  }

  /**
   * Restores a batch back to the front of a session's queue ahead of any newly arrived
   * messages WITHOUT firing `onQueueChanged`, used to roll back a definite pre-write refusal
   * atomically in a single `saveState()` commit (A105@4).
   */
  prependQueuedPromptsSilent(
    sessionId: string,
    items: Array<QueuedPrompt & { restoredFromBoot?: boolean }>,
  ): void {
    if (items.length === 0) return;
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.queue.unshift(...items.map((q) => ({ ...q })));
  }

  /**
   * Attempts native in-place steering on an active run WITHOUT ever interrupting the turn or
   * bypassing a pending permission/question interaction. Returns `true` iff the driver accepted
   * the correction in-flight; returns `false` so the caller can cleanly queue instead.
   */
  async tryNativeSteer(
    session: AgentSession,
    prompt: string,
    options?: { source?: UserMessageSource; expectedRunSeq?: number; steerSeq?: number; analyticsId?: string },
  ): Promise<boolean> {
    const outcome = await this.tryNativeSteerOutcome(session, prompt, options);
    return outcome.status === "steered";
  }

  /**
   * Like `tryNativeSteer()`, but distinguishes `"queue"` (busy / overlap refusal / run changed —
   * caller should queue) from `"rejected"` (harness already rejected the correction with a
   * non-overlap error — caller must NOT queue or replay).
   */
  async tryNativeSteerOutcome(
    session: AgentSession,
    prompt: string,
    options?: {
      source?: UserMessageSource;
      expectedRunSeq?: number;
      steerSeq?: number;
      analyticsId?: string;
      formatPrompt?: (text: string) => string;
      onBeforePromptWrite?: () => void;
      onRollback?: () => void;
    },
  ): Promise<{ status: "steered" | "queue" | "rejected" | "uncertain"; error?: string }> {
    const trimmed = prompt.trim();
    if (!trimmed) return { status: "queue" };
    const entry = this.entries.get(session.id);
    if (!entry) return { status: "queue" };

    // Bind to the active run and original send order synchronously BEFORE queueing on `steerChain`
    // so a delayed ack can never spill into a later run and late refusals drain in send order.
    const expectedRunSeq =
      options?.expectedRunSeq ?? (entry.busy && !entry.draining ? entry.runSeq : null);
    if (expectedRunSeq === null) return { status: "queue" };
    const steerSeq = options?.steerSeq ?? ++entry.nextSteerSeq;

    const run = async (): Promise<{
      status: "steered" | "queue" | "rejected" | "uncertain";
      error?: string;
    }> => {
      if (
        entry.runSeq !== expectedRunSeq ||
        !entry.busy ||
        entry.draining ||
        entry.pendingInteractions.size > 0 ||
        !entry.driver?.supportsSteer ||
        !entry.driver.steerTurn
      ) {
        return { status: "queue" };
      }
      // Format the steer text INSIDE the serialized steerChain so concurrent operator follow-ups
      // observe resolution state left by earlier steers in exact dispatch order (A106@3 #2).
      const effectivePrompt = options?.formatPrompt ? options.formatPrompt(trimmed) : trimmed;
      let writeTriggered = false;
      const onBeforePromptWrite = options?.onBeforePromptWrite
        ? () => {
            options.onBeforePromptWrite?.();
            writeTriggered = true;
          }
        : undefined;
      let res: boolean | { rejected: true; error?: string } | { uncertain: true; error?: string };
      try {
        res = await entry.driver.steerTurn(
          effectivePrompt,
          options?.source,
          steerSeq,
          onBeforePromptWrite ? { onBeforePromptWrite } : undefined,
        );
      } catch (err) {
        if (writeTriggered) {
          return {
            status: "uncertain",
            error: err instanceof Error ? err.message : String(err),
          };
        }
        options?.onRollback?.();
        return { status: "queue" };
      }
      if (typeof res === "object" && res !== null) {
        if ("uncertain" in res && res.uncertain) {
          return { status: "uncertain", error: res.error };
        }
        if ("rejected" in res && res.rejected) {
          options?.onRollback?.();
          return { status: "rejected", error: res.error };
        }
      }
      if (!res) {
        options?.onRollback?.();
        return { status: "queue" };
      }
      if (options?.analyticsId) {
        entry.activeTurnAnalyticsIds.push(options.analyticsId);
      }
      const store = this.getStore(entry.sessionId);
      store.push({
        id: store.nextId("u"),
        kind: "user",
        text: trimmed,
        source: options?.source,
        timestamp: new Date().toISOString(),
      });
      if (effectivePrompt !== trimmed) {
        this.appendNotice(entry.sessionId, INTERRUPTED_NOTE_NOTICE);
      }
      this.appendNotice(entry.sessionId, STEERED_NOTICE);
      return { status: "steered" };
    };

    const next = entry.steerChain.then(run, run);
    entry.steerChain = next.catch(() => {});
    return next;
  }

  /**
   * Enqueues or delivers a user/peer/board message reliably via the harness's structured protocol.
   * When `options.steerIfBusy` is true and the agent is mid-run (with no pending permission/question)
   * on a native-steering driver, delivers in-flight without interrupting; otherwise queues cleanly.
   * Note: NEVER auto-denies a pending permission prompt and NEVER interrupts on ordinary sends!
   */
  async sendMessage(
    session: AgentSession,
    prompt: string,
    options?: {
      source?: UserMessageSource;
      bypassQuotaPause?: boolean;
      steerIfBusy?: boolean;
      analyticsId?: string;
      onBeforePromptWrite?: () => void;
      onSteerRollback?: () => void;
      formatFreshTurnPrompt?: (text: string) => string;
      formatSteerPrompt?: (text: string) => string;
      directTurn?: { sourceMessageId: string; summary: string };
    },
  ): Promise<{
    queued: boolean;
    steered: boolean;
    accepted?: boolean;
    dispatchOutcome?: ProtocolDispatchOutcome;
    rejected?: boolean;
    error?: string;
  }> {
    const trimmed = prompt.trim();
    if (!trimmed) return { queued: false, steered: false };

    const entry = this.getOrCreateEntry(session);
    entry.closingForAttach = false;
    entry.closingForStop = false;

    const isLocalModelSwitch = /^\/model(?:\s|$)/i.test(trimmed);
    // Explicit human composer messages (`source.kind === "human"`) act as a live probe when quota-paused
    // (e.g. after upgrading a subscription), while automated/board/peer/programmatic prompts stay parked.
    const isDirectHumanMessage = options?.source?.kind === "human";
    let attemptedSteerSeq: number | undefined;
    if (
      entry.busy &&
      !entry.draining &&
      entry.pendingInteractions.size === 0 &&
      !isLocalModelSwitch &&
      options?.steerIfBusy === true
    ) {
      const expectedRunSeq = entry.runSeq;
      attemptedSteerSeq = ++entry.nextSteerSeq;
      const outcome = await this.tryNativeSteerOutcome(session, trimmed, {
        source: options?.source,
        expectedRunSeq,
        steerSeq: attemptedSteerSeq,
        analyticsId: options?.analyticsId,
        formatPrompt: options?.formatSteerPrompt,
        onBeforePromptWrite: options?.onBeforePromptWrite,
        onRollback: options?.onSteerRollback,
      });
      if (outcome.status === "steered") {
        return { queued: false, steered: true };
      }
      if (outcome.status === "uncertain") {
        // Steer frame/RPC was already written before transport dropped: NEVER silently enqueue a duplicate!
        return {
          queued: false,
          steered: false,
          dispatchOutcome: "uncertain",
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }
      if (outcome.status === "rejected") {
        options?.onSteerRollback?.();
        // Correction was explicitly rejected with a non-overlap error (already surfaced in transcript):
        // do NOT emit a success receipt and do NOT queue it for replay.
        return {
          queued: false,
          steered: false,
          accepted: false,
          rejected: true,
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }
      // Definite pre-write refusal / overlap (`"queue"`): roll back any pre-write steer attachment
      // before queueing or falling through to a fresh turn dispatch.
      options?.onSteerRollback?.();
    }

    if (
      entry.busy ||
      entry.pendingInteractions.size > 0 ||
      entry.draining ||
      (!options?.bypassQuotaPause &&
        !isLocalModelSwitch &&
        !isDirectHumanMessage &&
        this.hooks.isQuotaPaused?.(session.id))
    ) {
      this.insertQueuedPrompt(entry, {
        text: trimmed,
        source: options?.source,
        queuedAt: new Date().toISOString(),
        steerOrder: attemptedSteerSeq,
        ...(options?.analyticsId ? { analyticsId: options.analyticsId } : {}),
        ...(options?.directTurn ? { directTurn: { ...options.directTurn } } : {}),
      });
      return { queued: true, steered: false };
    }

    const dispatchText = options?.formatFreshTurnPrompt
      ? options.formatFreshTurnPrompt(trimmed)
      : trimmed;
    const dispatchOutcome = await this.dispatchTurn(
      entry,
      dispatchText,
      options?.source,
      options?.analyticsId ? [options.analyticsId] : [],
      options?.onBeforePromptWrite,
      trimmed,
    );
    if (dispatchOutcome === "accepted") {
      return { queued: false, steered: false };
    }
    if (dispatchOutcome === "pre_prompt_failed") {
      return {
        queued: false,
        steered: false,
        accepted: false,
        dispatchOutcome: "pre_prompt_failed",
      };
    }
    return {
      queued: false,
      steered: false,
      dispatchOutcome: "uncertain",
    };
  }

  /**
   * Explicit user Interrupt also withdraws outstanding ACP requests after the turn ends.
   */
  async interruptTurn(sessionId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry?.driver?.interruptTurn || !this.isBusy(sessionId)) return false;
    if (entry.busy) entry.activeAction = "Interrupting…";
    const ok = await entry.driver.interruptTurn({ withdrawBackgroundRequests: true });
    if (ok) {
      this.appendNotice(sessionId, "Interrupt requested");
    }
    return ok;
  }

  /**
   * Steers an active turn immediately:
   * - If the driver natively supports `steerTurn` (e.g. Codex `turn/steer`), delivers in-flight.
   * - Otherwise interrupts the active turn and places the steering prompt at the front of the queue.
   * - If idle, starts the turn immediately.
   */
  async steerTurn(
    session: AgentSession,
    prompt: string,
    options?: {
      source?: UserMessageSource;
      analyticsId?: string;
      onBeforePromptWrite?: () => void;
      onSteerRollback?: () => void;
      formatFreshTurnPrompt?: (text: string) => string;
      formatSteerPrompt?: (text: string) => string;
      directTurn?: { sourceMessageId: string; summary: string };
    },
  ): Promise<{
    steered: boolean;
    queued: boolean;
    accepted?: boolean;
    dispatchOutcome?: ProtocolDispatchOutcome;
    rejected?: boolean;
    error?: string;
  }> {
    const trimmed = prompt.trim();
    if (!trimmed) return { steered: false, queued: false };

    const entry = this.getOrCreateEntry(session);
    if (entry.draining && !entry.busy) {
      // The next turn is being assembled; run the steering prompt first, on its own.
      entry.queue.unshift({
        text: trimmed,
        source: options?.source,
        queuedAt: new Date().toISOString(),
        ...(options?.analyticsId ? { analyticsId: options.analyticsId } : {}),
        ...(options?.directTurn ? { directTurn: { ...options.directTurn } } : {}),
      });
      this.hooks.onQueueChanged(session.id, entry.queue.length);
      return { steered: false, queued: true };
    }
    if (entry.pendingInteractions.size > 0) {
      entry.queue.push({
        text: trimmed,
        source: options?.source,
        queuedAt: new Date().toISOString(),
        ...(options?.analyticsId ? { analyticsId: options.analyticsId } : {}),
        ...(options?.directTurn ? { directTurn: { ...options.directTurn } } : {}),
      });
      this.hooks.onQueueChanged(session.id, entry.queue.length);
      return { steered: false, queued: true };
    }
    if (!entry.busy) {
      const dispatchText = options?.formatFreshTurnPrompt
        ? options.formatFreshTurnPrompt(trimmed)
        : trimmed;
      const outcome = await this.dispatchTurn(
        entry,
        dispatchText,
        options?.source,
        options?.analyticsId ? [options.analyticsId] : [],
        options?.onBeforePromptWrite,
        trimmed,
      );
      if (outcome === "pre_prompt_failed") {
        return {
          steered: false,
          queued: false,
          accepted: false,
          dispatchOutcome: "pre_prompt_failed",
        };
      }
      if (outcome === "uncertain") {
        return {
          steered: false,
          queued: false,
          dispatchOutcome: "uncertain",
        };
      }
      return { steered: true, queued: false, dispatchOutcome: "accepted" };
    }

    if (entry.driver?.supportsSteer && entry.driver.steerTurn) {
      const outcome = await this.tryNativeSteerOutcome(session, trimmed, {
        source: options?.source,
        analyticsId: options?.analyticsId,
        formatPrompt: options?.formatSteerPrompt,
        onBeforePromptWrite: options?.onBeforePromptWrite,
        onRollback: options?.onSteerRollback,
      });
      if (outcome.status === "steered") {
        return { steered: true, queued: false };
      }
      if (outcome.status === "uncertain") {
        // Steer frame/RPC was already written before transport dropped: NEVER enqueue a duplicate!
        return {
          steered: false,
          queued: false,
          dispatchOutcome: "uncertain",
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }
      if (outcome.status === "rejected") {
        options?.onSteerRollback?.();
        return {
          steered: false,
          queued: false,
          accepted: false,
          rejected: true,
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      }
      options?.onSteerRollback?.();
    }

    // Fallback: interrupt active turn and front-load steering prompt so it executes next
    entry.queue.unshift({
      text: trimmed,
      source: options?.source,
      queuedAt: new Date().toISOString(),
      ...(options?.analyticsId ? { analyticsId: options.analyticsId } : {}),
      ...(options?.directTurn ? { directTurn: { ...options.directTurn } } : {}),
    });
    this.hooks.onQueueChanged(session.id, entry.queue.length);
    if (entry.driver?.interruptTurn) {
      await entry.driver.interruptTurn();
      return { steered: true, queued: true };
    }
    return { steered: false, queued: true };
  }

  /**
   * Responds to an active structured permission or question interaction.
   */
  respondInteraction(
    sessionId: string,
    response: InteractionResponsePayload & { interactionId?: string },
  ): boolean {
    let entry: ProtocolRuntimeEntry | undefined;
    let interaction: PendingInteraction | undefined;
    for (const candidate of this.getEntriesForOwner(sessionId)) {
      if (candidate.pendingInteractions.size === 0 || !candidate.driver) continue;
      const hit = response.interactionId
        ? candidate.pendingInteractions.get(response.interactionId)
        : candidate.pendingInteractions.values().next().value;
      if (hit) {
        entry = candidate;
        interaction = hit;
        break;
      }
    }
    if (!entry || !interaction || !entry.driver) {
      return false;
    }

    const matchedOption = response.optionId
      ? interaction.options.find((o) => o.id === response.optionId)
      : undefined;
    const effectiveDecision = response.decision ?? matchedOption?.decision;
    const permItemId = entry.pendingPermissionItemIds.get(interaction.id) ?? null;
    const nativeId = entry.nativeInteractionIds.get(interaction.id) ?? interaction.id;

    const isDeny = effectiveDecision === "deny";
    const isAllowAlways =
      interaction.kind === "permission" && effectiveDecision === "allow_always";
    const isAllowSession =
      interaction.kind === "permission" && effectiveDecision === "allow_session";

    const toolInput = entry.pendingInteractionInputs.get(interaction.id);
    const fileBackedArtifactPublish = isFileBackedArtifactPublishCall(interaction.toolName, toolInput);
    const prevAutoApprove = entry.autoApprovePermissions;
    const addedTool =
      isAllowSession &&
      entry.driver.transport !== "persistent-acp" &&
      interaction.toolName &&
      !/\s/.test(interaction.toolName.trim()) &&
      interaction.toolName.trim().length <= 40 &&
      !fileBackedArtifactPublish
        ? interaction.toolName.trim()
        : null;
    if (isAllowAlways) {
      entry.autoApprovePermissions = true;
    } else if (addedTool) {
      entry.allowedTools.add(addedTool);
    }

    const { interactionId: _scopedId, ...driverPayload } = response;
    const ok = entry.driver.respondInteraction(nativeId, {
      ...driverPayload,
      decision: effectiveDecision,
    });
    if (!ok) {
      entry.autoApprovePermissions = prevAutoApprove;
      if (addedTool) entry.allowedTools.delete(addedTool);
      return false;
    }

    if (isAllowAlways && !entry.privateAssignmentId) {
      this.hooks.onAutoApproveChanged?.(sessionId, true);
    }

    entry.pendingInteractions.delete(interaction.id);
    entry.pendingInteractionInputs.delete(interaction.id);
    entry.pendingPermissionItemIds.delete(interaction.id);
    entry.nativeInteractionIds.delete(interaction.id);
    entry.scopedInteractionIds.delete(nativeId);

    const outcome =
      interaction.kind === "question"
        ? "answered"
        : isDeny
          ? "deny"
          : isAllowAlways
            ? "allow_always"
            : isAllowSession
              ? "allow_session"
              : "allow";
    this.hooks.onInteractionAnswered?.(sessionId, interaction, outcome);

    const store = this.getStoreForEntry(entry);
    if (permItemId) {
      const permItem = store.findById(permItemId);
      if (permItem?.kind === "permission") {
        permItem.status = isDeny ? "denied" : "approved";
        if (response.comment?.trim()) {
          permItem.comment = response.comment.trim();
        } else if (isAllowAlways) {
          permItem.comment = "always allowed for this session";
        }
        store.persist();
      }
    }

    const action = isDeny
      ? "Continuing after denial"
      : interaction.toolName
        ? `Running ${interaction.toolName}`
        : "Continuing";
    this.refreshInteractionStatus(entry, action);
    return true;
  }

  private refreshInteractionStatus(entry: ProtocolRuntimeEntry, continuingAction: string): void {
    const pending = entry.pendingInteractions.values().next().value;
    if (pending) {
      entry.activeAction = pending.kind === "question"
        ? `Question: ${truncateSingleLine(pending.title, 48)}`
        : `Permission required: ${pending.toolName ?? "Tool"}`;
      this.emitStatusChange(
        entry,
        "waiting_for_input",
        pending.detail
          ? `${pending.toolName ?? pending.title}: ${truncateSingleLine(pending.detail, 80)}`
          : pending.title,
      );
    } else if (entry.busy) {
      entry.activeAction = continuingAction;
      this.emitStatusChange(entry, "working");
    } else {
      // The foreground result can precede the final background answer or withdrawal.
      entry.activeAction = undefined;
      if (this.hooks.isQuotaPaused?.(entry.ownerSessionId ?? entry.sessionId)) {
        this.emitStatusChange(entry, "quota_limited");
      } else {
        this.emitStatusChange(
          entry,
          entry.turnFailedError ? "crashed" : "completed",
          entry.turnFailedError ?? undefined,
        );
      }
      queueMicrotask(() => void this.drainNextQueued(entry));
    }
  }

  /**
   * Enables or disables automatic permission approval for a session.
   * When enabled while permission prompts are already pending, immediately approves them.
   */
  setAutoApprovePermissions(sessionId: string, enabled: boolean): boolean {
    const entry = this.entries.get(sessionId);
    if (entry) {
      entry.autoApprovePermissions = enabled;
      if (!enabled) {
        entry.allowedTools.clear();
      } else if (entry.driver) {
        const pendingPerms = [...entry.pendingInteractions.values()].filter(
          (i) => i.kind === "permission",
        );
        if (pendingPerms.length > 0) {
          for (const perm of pendingPerms) {
            this.respondInteraction(sessionId, {
              interactionId: perm.id,
              decision: "allow_always",
            });
          }
          return true;
        }
      }
    }
    this.hooks.onAutoApproveChanged?.(sessionId, enabled);
    return true;
  }

  /**
   * Backwards-compatible shorthand for approving/denying an active permission request.
   */
  respondPermission(sessionId: string, decision: "allow" | "deny", comment?: string): boolean {
    return this.respondInteraction(sessionId, { decision, comment });
  }

  private withdrawPendingInteractions(entry: ProtocolRuntimeEntry): void {
    for (const interaction of entry.pendingInteractions.values()) {
      this.hooks.onInteractionWithdrawn?.(entry.ownerSessionId ?? entry.sessionId, interaction);
    }
    this.getStoreForEntry(entry).withdrawPendingPermissions();
    entry.pendingInteractions.clear();
    entry.pendingInteractionInputs.clear();
    entry.pendingPermissionItemIds.clear();
    entry.nativeInteractionIds.clear();
    entry.scopedInteractionIds.clear();
  }

  async stopSession(
    sessionId: string,
    options?: {
      forAttach?: boolean;
      clearQueue?: boolean;
      /** Set ONLY by daemon-wide shutdown/restart (`stopAll`) so persisted private queues survive ordinary restarts. */
      preservePersistedPrivateQueues?: boolean;
    },
  ): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (entry) {
      entry.needsAttention = null;

      if (options?.forAttach) {
        entry.closingForAttach = true;
      } else {
        entry.closingForStop = true;
      }
      if (options?.clearQueue) {
        entry.queue.length = 0;
        this.hooks.onQueueChanged(sessionId, 0);
      }
      this.withdrawPendingInteractions(entry);
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      entry.activeTurnAnalyticsIds.length = 0;
      entry.busy = false;

      entry.driverGen += 1;
      const cleanup = entry.driverCleanup;
      entry.driverCleanup = undefined;
      const driver = entry.driver;
      entry.driver = null;
      if (driver) {
        await driver.stop(false);
      }
      cleanup?.();
    }

    // Always stop any isolated private assignment runtimes owned by this session even when
    // no public runtime entry exists in `this.entries`!
    // Persist private queue cancellation fail-closed BEFORE acknowledging stop so a storage
    // error leaves cancellation retryable instead of falsely confirming Stop.
    if (!options?.forAttach) {
      const ownedPrivateEntries = [...this.privateEntries.entries()].filter(
        ([, privEntry]) => privEntry.ownerSessionId === sessionId,
      );
      if (!options?.preservePersistedPrivateQueues) {
        const savedQueues = new Map<
          string,
          Array<QueuedPrompt & { steerOrder?: number; sourceMessageId?: string }>
        >();
        const savedPersisted = new Map(this.persistedPrivateQueues);
        let persistedPrivateChanged = false;

        for (const [key, privEntry] of ownedPrivateEntries) {
          savedQueues.set(key, [...privEntry.queue]);
          if (privEntry.queue.length > 0) {
            privEntry.queue.length = 0;
            persistedPrivateChanged = true;
          }
        }
        for (const [key, rec] of [...this.persistedPrivateQueues.entries()]) {
          if (rec.ownerSessionId === sessionId) {
            this.persistedPrivateQueues.delete(key);
            persistedPrivateChanged = true;
          }
        }
        if (persistedPrivateChanged) {
          try {
            this.savePrivateQueuesToDisk({ throwOnError: true });
          } catch (err) {
            // Roll back in-memory queue & persisted cache so cancellation stays retryable!
            for (const [key, prevQ] of savedQueues.entries()) {
              const privEntry = this.privateEntries.get(key);
              if (privEntry) privEntry.queue = prevQ;
            }
            this.persistedPrivateQueues.clear();
            for (const [k, v] of savedPersisted.entries()) {
              this.persistedPrivateQueues.set(k, v);
            }
            throw err;
          }
        }
      }

      for (const [key, privEntry] of ownedPrivateEntries) {
        privEntry.closingForStop = true;
        if (options?.clearQueue) {
          privEntry.queue.length = 0;
        }
        privEntry.activeSourceMessageId = undefined;
        this.withdrawPendingInteractions(privEntry);
        privEntry.busy = false;
        privEntry.driverGen += 1;
        const privCleanup = privEntry.driverCleanup;
        privEntry.driverCleanup = undefined;
        const privDriver = privEntry.driver;
        privEntry.driver = null;
        if (privDriver) {
          await privDriver.stop(false).catch(() => {});
        }
        privCleanup?.();
        if (options?.clearQueue) {
          this.privateEntries.delete(key);
        }
      }
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    await Promise.all(
      ids.map((id) =>
        this.stopSession(id, { clearQueue: true, preservePersistedPrivateQueues: true }),
      ),
    );
    for (const [key, privEntry] of [...this.privateEntries.entries()]) {
      privEntry.closingForStop = true;
      privEntry.queue.length = 0;
      privEntry.activeSourceMessageId = undefined;
      this.withdrawPendingInteractions(privEntry);
      privEntry.busy = false;
      privEntry.driverGen += 1;
      const privCleanup = privEntry.driverCleanup;
      privEntry.driverCleanup = undefined;
      const privDriver = privEntry.driver;
      privEntry.driver = null;
      if (privDriver) {
        await privDriver.stop(false).catch(() => {});
      }
      privCleanup?.();
      this.privateEntries.delete(key);
    }
  }

  async shutdownAll(): Promise<void> {
    await this.stopAll();
  }

  private async dispatchTurn(
    entry: ProtocolRuntimeEntry,
    prompt: string,
    source?: UserMessageSource,
    analyticsIds: string[] = [],
    onBeforePromptWrite?: () => void,
    displayText?: string,
  ): Promise<ProtocolDispatchOutcome> {
    const store = this.getStoreForEntry(entry);
    const shownText = displayText ?? prompt;
    const hasPrependedNote = displayText !== undefined && prompt !== displayText;
    store.push({
      id: store.nextId("u"),
      kind: "user",
      text: shownText,
      source,
      timestamp: new Date().toISOString(),
    });

    entry.busy = true;
    entry.runSeq += 1;
    entry.streamedAssistantInTurn = false;
    entry.turnHadModelActivity = false;
    entry.turnCompletedInRun = false;
    entry.activeAssistantId = null;
    entry.activeThinkingId = null;
    entry.activeThinkingStartedAt = null;
    entry.activeAction = "Thinking";
    entry.turnStartedAt = new Date().toISOString();
    entry.activeTurnPrompt = shownText;
    entry.activeTurnSource = source;
    entry.activeTurnAnalyticsIds = [...analyticsIds];
    entry.toolsByCallId.clear();
    entry.turnFailedError = null;
    entry.turnQuotaExhaustedSignal = null;
    entry.headlessPermissionDenied = null;
    entry.needsAttention = null;
    this.emitStatusChange(entry, "working");

    // Wrap caller's pre-write hook so any storage/checkpoint failure thrown BEFORE stdin.write
    // is explicitly tagged as a pre-prompt failure (never misclassified as uncertain and never
    // retiring a healthy persistent driver; Astra #91).
    let beforePromptWriteThrew = false;
    const wrappedBeforePromptWrite = onBeforePromptWrite
      ? () => {
          try {
            onBeforePromptWrite();
          } catch (err) {
            beforePromptWriteThrew = true;
            throw markPrePromptFailure(err);
          }
        }
      : undefined;

    // Reuse an already-alive persistent driver!
    if (entry.driver && entry.driver.persistent && entry.driver.isAlive()) {
      const reusedDriver = entry.driver;
      const reusedGen = entry.driverGen;
      try {
        await reusedDriver.startTurn(
          prompt,
          wrappedBeforePromptWrite ? { onBeforePromptWrite: wrappedBeforePromptWrite } : undefined,
        );
        if (entry.driverGen !== reusedGen || entry.driver !== reusedDriver) {
          return "uncertain";
        }
        if (hasPrependedNote) {
          this.appendNotice(entry.sessionId, INTERRUPTED_NOTE_NOTICE);
        }
        return "accepted";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isCurrent = entry.driverGen === reusedGen && entry.driver === reusedDriver;
        if (beforePromptWriteThrew && isPrePromptFailure(err)) {
          // Pre-write hook failed before touching the persistent driver: keep the healthy driver
          // alive, reset busy state back to completed, and return pre_prompt_failed for clean retry!
          if (isCurrent) {
            entry.busy = false;
            entry.activeAction = undefined;
            entry.turnStartedAt = undefined;
            entry.activeTurnAnalyticsIds.splice(0);
            this.emitStatusChange(entry, "completed");
          }
          return "pre_prompt_failed";
        }
        if (isCurrent) {
          entry.driverGen += 1;
          const prevCleanup = entry.driverCleanup;
          entry.driverCleanup = undefined;
          await reusedDriver.stop(true).catch(() => {});
          entry.driver = null;
          prevCleanup?.();
        } else {
          await reusedDriver.stop(true).catch(() => {});
        }
        if (!isPrePromptFailure(err)) {
          // Prompt was already written to stdin before the transport failed (e.g. Codex dropped
          // confirmation after `turn/start`). Never respawn and re-submit a second copy!
          if (!isCurrent) return "uncertain";
          entry.busy = false;
          entry.activeAction = undefined;
          entry.turnStartedAt = undefined;
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: `Protocol turn failed: ${msg}`,
            timestamp: new Date().toISOString(),
          });
          const completedAnalyticsIds = entry.activeTurnAnalyticsIds.splice(0);
          this.emitStatusChange(entry, "crashed", msg);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hadError: true,
            interrupted: true,
            hadAssistantReply: false,
            completedAnalyticsIds,
          });
          return "uncertain";
        }
        this.hooks.onLog?.("warn", `Persistent driver write failed (${msg}); respawning driver`);
      }
    }

    let built: BuiltProtocolCommand;
    let extraEnv: Record<string, string>;
    try {
      const res = await this.hooks.buildCommand(entry.session, prompt);
      built = res.built;
      extraEnv = res.env;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isMissingBinary =
        err instanceof Error && (err as Error & { code?: string }).code === "HQ2_MISSING_HARNESS_BINARY";
      entry.busy = false;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: isMissingBinary ? msg : `Failed to launch protocol turn: ${msg}`,
        timestamp: new Date().toISOString(),
      });
      this.emitStatusChange(entry, isMissingBinary ? "error" : "crashed", msg);
      return "pre_prompt_failed";
    }

    if (built.preassignedSessionId && !entry.session.harnessSessionId) {
      this.emitSessionIdDiscovered(entry, built.preassignedSessionId);
    }

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...extraEnv,
      ...built.env,
    };

    const driverGen = (entry.driverGen += 1);
    let driverRetired = false;
    const retireDriver = () => {
      if (driverRetired) return;
      driverRetired = true;
      built.acpConfig?.onDriverRetired?.();
      built.onDriverRetired?.();
    };
    const driver = this.createDriver(entry, built, mergedEnv, retireDriver, driverGen);
    entry.driver = driver;
    entry.driverCleanup = retireDriver;

    try {
      await driver.startTurn(
        prompt,
        wrappedBeforePromptWrite ? { onBeforePromptWrite: wrappedBeforePromptWrite } : undefined,
      );
      if (driverRetired || entry.driverGen !== driverGen || entry.driver !== driver) {
        return "uncertain";
      }
      if (hasPrependedNote) {
        this.appendNotice(entry.sessionId, INTERRUPTED_NOTE_NOTICE);
      }
      return "accepted";
    } catch (err) {
      const outcome: ProtocolDispatchOutcome = isPrePromptFailure(err)
        ? "pre_prompt_failed"
        : "uncertain";
      const isCurrent = entry.driverGen === driverGen && entry.driver === driver;
      if (isCurrent) {
        entry.driverGen += 1;
        entry.driver = null;
        entry.driverCleanup = undefined;
      }
      await driver.stop(true).catch(() => {});
      retireDriver();
      if (!isCurrent) return outcome;
      if (beforePromptWriteThrew && outcome === "pre_prompt_failed") {
        // Pre-write hook failed before sending any frame to the driver: restore session back to
        // completed/idle so the very next retry dispatches cleanly without a crashed state.
        entry.busy = false;
        entry.activeAction = undefined;
        entry.turnStartedAt = undefined;
        entry.activeTurnAnalyticsIds.splice(0);
        this.emitStatusChange(entry, "completed");
        return outcome;
      }
      const msg = err instanceof Error ? err.message : String(err);
      entry.busy = false;
      entry.activeAction = undefined;
      entry.turnStartedAt = undefined;
      store.push({
        id: store.nextId("err"),
        kind: "error",
        text: `Protocol turn failed: ${msg}`,
        timestamp: new Date().toISOString(),
      });
      const completedAnalyticsIds = entry.activeTurnAnalyticsIds.splice(0);
      this.emitStatusChange(entry, "crashed", msg);
      this.emitTurnCompleted(entry, {
        succeeded: false,
        hadError: true,
        interrupted: true,
        hadAssistantReply: false,
        completedAnalyticsIds,
      });
      return outcome;
    }
  }

  private createDriver(
    entry: ProtocolRuntimeEntry,
    built: BuiltProtocolCommand,
    env: NodeJS.ProcessEnv,
    onDriverRetired?: () => void,
    driverGen = entry.driverGen,
  ): ProtocolDriver {
    const callbacks = this.buildDriverCallbacks(entry, onDriverRetired, driverGen);

    if (built.transport === "persistent-claude-stream-json") {
      return new ClaudeStreamDriver({
        argv: built.argv,
        cwd: entry.session.cwd,
        env,
        spawnProcess: this.spawnProcess,
        callbacks,
      });
    }

    if (built.transport === "persistent-acp") {
      return new AcpProtocolDriver({
        argv: built.argv,
        cwd: entry.session.cwd,
        env,
        resumeSessionId:
          built.acpConfig?.resumeSessionId ??
          (entry.session.harnessSessionId &&
          (entry.session.harnessSessionPersisted || entry.session.importedFrom)
            ? entry.session.harnessSessionId
            : undefined),
        acpConfig: built.acpConfig,
        spawnProcess: this.spawnProcess,
        callbacks,
      });
    }

    if (built.transport === "persistent-codex-app-server") {
      return new CodexAppServerDriver({
        argv: built.argv,
        cwd: entry.session.cwd,
        env,
        resumeThreadId:
          entry.session.harnessSessionId &&
          (entry.session.harnessSessionPersisted || entry.session.importedFrom)
            ? entry.session.harnessSessionId
            : undefined,
        config: built.codexAppServerConfig,
        spawnProcess: this.spawnProcess,
        callbacks,
      });
    }

    return new TurnCliDriver({
      transport: built.transport,
      argv: built.argv,
      cwd: entry.session.cwd,
      env,
      spawnProcess: this.spawnProcess,
      callbacks,
    });
  }

  private buildDriverCallbacks(
    entry: ProtocolRuntimeEntry,
    onDriverRetired?: () => void,
    driverGen = entry.driverGen,
  ): ProtocolDriverCallbacks {
    const store = this.getStoreForEntry(entry);
    const isCurrentDriver = () => entry.driverGen === driverGen;

    return {
      onSessionId: (hid) => {
        if (!isCurrentDriver()) return;
        if (hid) {
          this.emitSessionIdDiscovered(entry, hid);
        }
      },

      onModel: (model) => {
        if (model) {
          if (!entry.privateAssignmentId) {
            this.hooks.onModelDiscovered?.(entry.sessionId, model);
          }
          entry.session.model = model;
        }
      },

      onActiveAction: (label) => {
        if (entry.busy && entry.pendingInteractions.size === 0) {
          entry.activeAction = label;
          if (label && /waiting for .*background task/i.test(label)) {
            store.markRunningToolsFinished("ok");
            this.emitStatusChange(entry, "working", label);
          }
        }
      },

      onThinkingDelta: (delta) => {
        entry.turnHadModelActivity = true;
        this.ensureBusyForSpontaneousActivity(entry, "Thinking");
        this.appendThinkingDelta(entry, delta);
      },

      onThinkingComplete: (text, durationMs) => {
        entry.turnHadModelActivity = true;
        if (entry.activeThinkingId) {
          this.finishActiveThinking(entry);
          return;
        }
        store.push({
          id: store.nextId("th"),
          kind: "thinking",
          text,
          durationMs,
          timestamp: new Date().toISOString(),
        });
      },

      onAssistantDelta: (delta) => {
        entry.turnHadModelActivity = true;
        this.ensureBusyForSpontaneousActivity(entry, "Writing response");
        store.markRunningToolsFinished("ok");
        this.appendAssistantDelta(entry, delta);
      },

      onAssistantMessage: (text) => {
        entry.turnHadModelActivity = true;
        this.ensureBusyForSpontaneousActivity(entry, "Writing response");
        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);
        store.markRunningToolsFinished("ok");
        entry.streamedAssistantInTurn = true;
        store.push({
          id: store.nextId("a"),
          kind: "assistant",
          text,
          timestamp: new Date().toISOString(),
        });
      },

      onToolStart: ({ callId, name, input, target, subagent }) => {
        entry.turnHadModelActivity = true;
        const { displayName, category } = classifyToolCategory(name);
        this.ensureBusyForSpontaneousActivity(entry, `Running ${displayName}`);
        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);

        const resolvedTarget = target ?? extractToolTarget(displayName, input);
        const diff = buildDiffPreviewFromInput(input);
        const item: Extract<ConversationItem, { kind: "tool" }> = {
          id: store.nextId("t"),
          kind: "tool",
          callId,
          name: displayName,
          category,
          target: resolvedTarget,
          status: "running",
          outputLines: [],
          totalOutputLines: 0,
          diff,
          subagent,
          timestamp: new Date().toISOString(),
        };
        store.push(item);
        if (callId) entry.toolsByCallId.set(callId, item);
        entry.activeAction = resolvedTarget
          ? `Running ${displayName}(${truncateSingleLine(resolvedTarget, 42)})`
          : `Running ${displayName}`;
      },

      onToolOutputDelta: (callId, chunk) => {
        const item = entry.toolsByCallId.get(callId);
        if (!item) return;
        const lines = chunk.replace(/\r\n/g, "\n").split("\n").filter((l) => l.length > 0);
        if (lines.length === 0) return;
        item.outputLines = [...item.outputLines, ...lines].slice(-40);
        item.totalOutputLines += lines.length;
        store.persist();
      },

      onToolResult: ({ callId, output, exitCode, isError, diff }) => {
        const item = callId ? entry.toolsByCallId.get(callId) : undefined;
        if (!item) return;
        const extracted = extractOutputLines(output);
        if (extracted.outputLines.length > 0) {
          item.outputLines = extracted.outputLines;
          item.totalOutputLines = extracted.totalOutputLines;
        }
        if (diff && !item.diff) item.diff = diff;
        const finalExitCode = exitCode ?? extracted.exitCode;
        if (finalExitCode !== undefined) item.exitCode = finalExitCode;
        item.status =
          isError || (finalExitCode !== undefined && finalExitCode !== 0) ? "error" : "ok";
        store.persist();
      },

      onPlanUpdate: (plan) => {
        entry.plan = plan;
      },

      onContextUsage: (usage) => {
        entry.contextUsage = usage;
      },

      onCompaction: (info) => {
        store.push({
          id: store.nextId("cmp"),
          kind: "compaction",
          preTokens: info.preTokens,
          postTokens: info.postTokens,
          trigger: info.trigger,
          timestamp: new Date().toISOString(),
        });
      },

      onCommandsDiscovered: (commands) => {
        entry.availableCommands = commands;
      },

      onInteractionRequest: (interaction, toolInput) => {
        if (!isCurrentDriver()) return;
        if (interaction.kind === "permission" && entry.driver) {
          const fileBackedArtifactPublish = isFileBackedArtifactPublishCall(
            interaction.toolName,
            toolInput,
          );
          if (this.hooks.shouldAutoApprovePermission?.(entry.sessionId, interaction, toolInput)) {
            if (entry.driver.respondInteraction(interaction.id, { decision: "allow" })) return;
          }
          if (
            entry.autoApprovePermissions ||
            (interaction.toolName &&
              !fileBackedArtifactPublish &&
              entry.allowedTools.has(interaction.toolName.trim()))
          ) {
            const autoDecision = isHq2ArtifactPublishTool(interaction.toolName)
              ? "allow"
              : "allow_always";
            if (entry.driver.respondInteraction(interaction.id, { decision: autoDecision })) return;
          }
        }
        const nativeId = interaction.id;
        const scopedId = entry.privateAssignmentId
          ? `priv:${entry.privateAssignmentId}:${nativeId}`
          : nativeId;
        const scopedInteraction: PendingInteraction =
          scopedId === nativeId ? interaction : { ...interaction, id: scopedId };
        entry.nativeInteractionIds.set(scopedId, nativeId);
        entry.scopedInteractionIds.set(nativeId, scopedId);
        entry.pendingInteractions.set(scopedId, scopedInteraction);
        entry.pendingInteractionInputs.set(scopedId, toolInput);
        const interactionSessionId = entry.ownerSessionId ?? entry.sessionId;
        this.hooks.onInteractionAppeared?.(interactionSessionId, scopedInteraction);
        const permItem = store.push({
          id: store.nextId("perm"),
          kind: "permission",
          toolName: interaction.toolName ?? (interaction.kind === "question" ? "Question" : "Tool"),
          summary: interaction.detail
            ? truncateSingleLine(interaction.detail, 140)
            : interaction.title,
          status: "pending",
          timestamp: interaction.requestedAt,
        });
        entry.pendingPermissionItemIds.set(scopedId, permItem.id);
        entry.activeAction =
          interaction.kind === "question"
            ? `Question: ${truncateSingleLine(interaction.title, 48)}`
            : `Permission required: ${interaction.toolName ?? "Tool"}`;
        this.emitStatusChange(
          entry,
          "waiting_for_input",
          interaction.detail
            ? `${interaction.toolName ?? interaction.title}: ${truncateSingleLine(interaction.detail, 80)}`
            : interaction.title,
        );
      },

      onInteractionResolved: (id, status, comment) => {
        const scopedId = entry.scopedInteractionIds.get(id) ?? id;
        const resolvedInteraction = entry.pendingInteractions.get(scopedId);
        if (!entry.pendingInteractions.delete(scopedId)) return;
        entry.pendingInteractionInputs.delete(scopedId);
        entry.nativeInteractionIds.delete(scopedId);
        entry.scopedInteractionIds.delete(id);
        if (resolvedInteraction && status === "withdrawn") {
          this.hooks.onInteractionWithdrawn?.(
            entry.ownerSessionId ?? entry.sessionId,
            resolvedInteraction,
          );
        }
        const permItemId = entry.pendingPermissionItemIds.get(scopedId);
        if (permItemId) {
          const permItem = store.findById(permItemId);
          if (permItem?.kind === "permission") {
            permItem.status = status;
            if (comment?.trim()) permItem.comment = comment.trim();
            store.persist();
          }
          entry.pendingPermissionItemIds.delete(scopedId);
        }
        if (status === "withdrawn") {
          this.refreshInteractionStatus(entry, "Working");
        }
      },

      onTurnCompleted: (meta) => {
        if (!isCurrentDriver()) return;
        entry.turnCompletedInRun = true;
        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);
        store.markRunningToolsFinished(
          entry.turnFailedError || (meta?.needsAttention && !meta.interrupted) ? "error" : "ok",
        );

        if (
          meta &&
          (meta.durationMs !== undefined ||
            meta.inputTokens !== undefined ||
            meta.outputTokens !== undefined)
        ) {
          store.push({
            id: store.nextId("meta"),
            kind: "turn_meta",
            durationMs: meta.durationMs,
            inputTokens: meta.inputTokens,
            outputTokens: meta.outputTokens,
            model: meta.model ?? entry.session.model,
            timestamp: new Date().toISOString(),
          });
        }

        if (meta?.interrupted) {
          store.push({
            id: store.nextId("n"),
            kind: "notice",
            text: "Turn interrupted",
            timestamp: new Date().toISOString(),
          });
        }
        const needsAttention = meta?.needsAttention?.trim() || undefined;
        if (needsAttention && !meta?.interrupted) {
          store.push({
            id: store.nextId("n"),
            kind: "notice",
            text: needsAttention,
            timestamp: new Date().toISOString(),
          });
        }

        const quotaSig = entry.turnQuotaExhaustedSignal;
        const hadError = Boolean(entry.turnFailedError);
        const errDetail = entry.turnFailedError ?? undefined;
        const promptWasSlash = Boolean(
          entry.activeTurnPrompt && /^\/[a-z]/i.test(entry.activeTurnPrompt.trim()),
        );
        const hasTokens = (meta?.inputTokens ?? 0) > 0 || (meta?.outputTokens ?? 0) > 0;
        const hadApiActivity = hasTokens || (!promptWasSlash && entry.turnHadModelActivity);
        const succeeded = !quotaSig && !hadError && !meta?.interrupted && !needsAttention;
        entry.busy = false;
        const transport = entry.driver?.transport;
        const acceptsBackgroundRequests =
          transport === "persistent-claude-stream-json" || transport === "persistent-acp";
        if (!acceptsBackgroundRequests) this.withdrawPendingInteractions(entry);
        entry.activeAction = undefined;
        entry.turnStartedAt = undefined;
        entry.activeTurnPrompt = undefined;
        entry.activeTurnSource = undefined;
        entry.activeSourceMessageId = undefined;
        entry.turnQuotaExhaustedSignal = null;
        entry.turnHadModelActivity = false;
        const completedAnalyticsIds = entry.activeTurnAnalyticsIds.splice(0);
        this.emitSessionPersisted(entry);
        if (quotaSig) {
          const detail = quotaSig.resetsAt
            ? `Quota resets in ${formatQuotaCountdown(quotaSig.resetsAt)}`
            : "Quota reached";
          if (entry.pendingInteractions.size > 0) this.refreshInteractionStatus(entry, "Working");
          else this.emitStatusChange(entry, "quota_limited", detail);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hitQuota: true,
            hadError,
            interrupted: Boolean(meta?.interrupted),
            hadApiActivity,
            hadAssistantReply: entry.streamedAssistantInTurn,
            completedAnalyticsIds,
          });
          return;
        }
        if (entry.pendingInteractions.size > 0) {
          this.refreshInteractionStatus(entry, "Working");
        } else if (hadError) {
          this.emitStatusChange(entry, "crashed", errDetail);
        } else if (needsAttention && !meta?.interrupted) {
          entry.needsAttention = needsAttention;
          this.emitStatusChange(entry, "waiting_for_input", needsAttention);
        } else {
          this.emitStatusChange(entry, "completed", errDetail);
        }
        this.emitTurnCompleted(entry, {
          succeeded,
          hitQuota: false,
          hadError,
          interrupted: Boolean(meta?.interrupted),
          hadApiActivity,
          hadAssistantReply: entry.streamedAssistantInTurn,
          completedAnalyticsIds,
        });
        // Read any background requests following this result in the same stdout batch first.
        if (acceptsBackgroundRequests) queueMicrotask(() => void this.drainNextQueued(entry));
        else void this.drainNextQueued(entry);
      },

      onQuotaSignal: (signal) => {
        if (!isCurrentDriver()) return;
        if (signal.severity === "exhausted") {
          entry.turnQuotaExhaustedSignal = signal;
          store.markRunningToolsFinished("error");
          const countdown = signal.resetsAt
            ? ` (resets in ${formatQuotaCountdown(signal.resetsAt)})`
            : "";
          store.push({
            id: store.nextId("n"),
            kind: "notice",
            text: `Quota reached for ${formatQuotaHarnessLabel(signal.harness, signal.bucket)}${countdown} — pausing until reset.`,
            timestamp: new Date().toISOString(),
          });
        }
        this.hooks.onQuotaSignal?.(entry.sessionId, signal, {
          activeTurnPrompt: entry.activeTurnPrompt,
          activeTurnSource: entry.activeTurnSource,
        });
      },

      onError: (message, options) => {
        if (!isCurrentDriver()) return;
        if (!options?.steerFailure) {
          entry.turnFailedError = message;
          if (options?.headlessPermissionDenied) {
            entry.headlessPermissionDenied = options.headlessPermissionDenied;
          }
          store.markRunningToolsFinished("error");
        }
        store.push({
          id: store.nextId("err"),
          kind: "error",
          text: message,
          timestamp: new Date().toISOString(),
        });
      },

      onSteerRejected: (prompt, reason, source, steerSeq) => {
        const trimmed = prompt.trim();
        if (trimmed) {
          this.insertQueuedPrompt(entry, {
            text: trimmed,
            source,
            queuedAt: new Date().toISOString(),
            steerOrder: steerSeq,
          });
        }
        store.push({
          id: store.nextId("n"),
          kind: "notice",
          text: `Couldn't take this mid-task (${reason}) · read when done`,
          timestamp: new Date().toISOString(),
        });
      },

      onNotice: (message) => {
        store.push({
          id: store.nextId("n"),
          kind: "notice",
          text: message,
          timestamp: new Date().toISOString(),
        });
      },

      onProcessExit: (code, signal, stderrLines) => {
        onDriverRetired?.();
        if (entry.driverCleanup === onDriverRetired) {
          entry.driverCleanup = undefined;
        }
        if (!isCurrentDriver()) {
          return;
        }
        const wasPersistent = entry.driver?.persistent ?? false;
        entry.driver = null;
        if (entry.closingForAttach || entry.closingForStop) {
          entry.busy = false;
          entry.activeAction = undefined;
          entry.turnStartedAt = undefined;
          return;
        }

        // If a turn-by-turn driver already fired onTurnCompleted cleanly, nothing left to do
        if (!wasPersistent && entry.turnCompletedInRun) {
          return;
        }

        this.finishActiveThinking(entry);
        this.finishActiveAssistant(entry);
        const hadPending = entry.pendingInteractions.size > 0;
        this.withdrawPendingInteractions(entry);
        entry.activeAction = undefined;
        entry.turnStartedAt = undefined;

        const wasBusy = entry.busy;
        entry.busy = false;

        if (!wasBusy && wasPersistent) {
          if (hadPending) this.refreshInteractionStatus(entry, "Working");
          return;
        }

        const failed = (code !== null && code !== 0) || Boolean(signal);
        const quotaSig = entry.turnQuotaExhaustedSignal;
        const completedAnalyticsIds = entry.activeTurnAnalyticsIds.splice(0);
        entry.activeTurnPrompt = undefined;
        entry.activeTurnSource = undefined;
        entry.activeSourceMessageId = undefined;
        entry.turnQuotaExhaustedSignal = null;
        if (quotaSig) {
          store.markRunningToolsFinished("error");
          const detail = quotaSig.resetsAt
            ? `Quota resets in ${formatQuotaCountdown(quotaSig.resetsAt)}`
            : "Quota reached";
          this.emitSessionPersisted(entry);
          this.emitStatusChange(entry, "quota_limited", detail);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hitQuota: true,
            hadAssistantReply: false,
            completedAnalyticsIds,
          });
          return;
        }
        if (entry.headlessPermissionDenied) {
          store.markRunningToolsFinished("error");
          const denied = entry.headlessPermissionDenied;
          const detail = `Run ended after "${denied}" was denied. Use /control to retry in the native CLI.`;
          entry.needsAttention = detail;
          this.emitSessionPersisted(entry);
          this.emitStatusChange(entry, "waiting_for_input", detail);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hadAssistantReply: false,
            completedAnalyticsIds,
          });
          return;
        }

        if (failed) {
          store.markRunningToolsFinished("error");
          const tail = stderrLines.slice(-4).join(" | ");
          const msg =
            entry.turnFailedError ||
            tail ||
            `Process exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
          if (!entry.turnFailedError) {
            store.push({
              id: store.nextId("err"),
              kind: "error",
              text: msg,
              timestamp: new Date().toISOString(),
            });
          }
          this.emitStatusChange(entry, "crashed", msg);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hadError: true,
            hadAssistantReply: false,
            completedAnalyticsIds,
          });
          return;
        }

        // Exit 0 with no assistant response & stderr error lines
        const errStderr = stderrLines.filter(
          (l) => /\b(error|failed|denied|refused|no output produced|unauthorized|forbidden)\b/i.test(l),
        );
        if (!entry.streamedAssistantInTurn && !entry.turnFailedError && errStderr.length > 0) {
          const msg = errStderr.slice(-3).join(" | ");
          store.markRunningToolsFinished("error");
          store.push({
            id: store.nextId("err"),
            kind: "error",
            text: msg,
            timestamp: new Date().toISOString(),
          });
          this.emitSessionPersisted(entry);
          this.emitStatusChange(entry, "crashed", msg);
          this.emitTurnCompleted(entry, {
            succeeded: false,
            hadError: true,
            hadAssistantReply: false,
            completedAnalyticsIds,
          });
          return;
        }

        store.markRunningToolsFinished(entry.turnFailedError ? "error" : "ok");
        this.emitSessionPersisted(entry);
        this.emitStatusChange(
          entry,
          entry.turnFailedError ? "crashed" : "completed",
          entry.turnFailedError ?? undefined,
        );
        this.emitTurnCompleted(entry, {
          succeeded: !entry.turnFailedError,
          hadError: Boolean(entry.turnFailedError),
          hadAssistantReply: entry.streamedAssistantInTurn,
          completedAnalyticsIds,
        });
        void this.drainNextQueued(entry);
      },
    };
  }

  private ensureBusyForSpontaneousActivity(entry: ProtocolRuntimeEntry, action: string): void {
    if (entry.busy) return;
    entry.busy = true;
    entry.runSeq += 1;
    entry.streamedAssistantInTurn = false;
    entry.turnHadModelActivity = false;
    entry.turnCompletedInRun = false;
    entry.turnStartedAt = new Date().toISOString();
    if (entry.pendingInteractions.size === 0) {
      entry.activeAction = action;
      this.emitStatusChange(entry, "working");
    }
  }

  private appendThinkingDelta(entry: ProtocolRuntimeEntry, delta: string): void {
    if (!delta) return;
    const store = this.getStoreForEntry(entry);
    let item = entry.activeThinkingId ? store.findById(entry.activeThinkingId) : undefined;
    if (!item || item.kind !== "thinking") {
      entry.activeThinkingStartedAt = Date.now();
      item = store.push({
        id: store.nextId("th"),
        kind: "thinking",
        text: delta,
        active: true,
        timestamp: new Date().toISOString(),
      });
      entry.activeThinkingId = item.id;
    } else {
      item.text += delta;
      item.active = true;
      store.persist();
    }
    entry.activeAction = "Thinking";
  }

  private finishActiveThinking(entry: ProtocolRuntimeEntry): void {
    if (!entry.activeThinkingId) return;
    const store = this.getStoreForEntry(entry);
    const item = store.findById(entry.activeThinkingId);
    if (item && item.kind === "thinking") {
      item.active = false;
      if (entry.activeThinkingStartedAt) {
        item.durationMs = Math.max(0, Date.now() - entry.activeThinkingStartedAt);
      }
      store.persist();
    }
    entry.activeThinkingId = null;
    entry.activeThinkingStartedAt = null;
  }

  private appendAssistantDelta(entry: ProtocolRuntimeEntry, delta: string): void {
    if (!delta) return;
    this.finishActiveThinking(entry);
    const store = this.getStoreForEntry(entry);
    entry.streamedAssistantInTurn = true;
    let item = entry.activeAssistantId ? store.findById(entry.activeAssistantId) : undefined;
    if (!item || item.kind !== "assistant") {
      item = store.push({
        id: store.nextId("a"),
        kind: "assistant",
        text: delta,
        streaming: true,
        timestamp: new Date().toISOString(),
      });
      entry.activeAssistantId = item.id;
    } else {
      item.text += delta;
      item.streaming = true;
      store.persist();
    }
    entry.activeAction = "Writing response";
  }

  private finishActiveAssistant(entry: ProtocolRuntimeEntry): void {
    if (!entry.activeAssistantId) return;
    const store = this.getStoreForEntry(entry);
    const item = store.findById(entry.activeAssistantId);
    if (item && item.kind === "assistant") {
      item.streaming = false;
      store.persist();
    }
    entry.activeAssistantId = null;
  }

  /** Starts the next queued turn for an idle session (no-op while a turn is running). */
  async drainQueue(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.closingForAttach = false;
    entry.closingForStop = false;
    await this.drainNextQueued(entry);
  }

  /**
   * Starts the next turn from the queue. An operator entry at the head runs alone.
   * Otherwise all queued board traffic (agent messages) plus the session's pending
   * board thread notes go out as one turn, so a busy agent is not fed stale messages
   * one turn at a time.
   */
  private async drainNextQueued(entry: ProtocolRuntimeEntry): Promise<void> {
    if (
      entry.busy ||
      entry.pendingInteractions.size > 0 ||
      entry.draining ||
      entry.closingForAttach ||
      entry.closingForStop ||
      this.hooks.isQuotaPaused?.(entry.sessionId)
    ) {
      return;
    }

    const head = entry.queue[0];
    if (entry.privateAssignmentId) {
      if (!head) return;
      entry.queue.shift();
      if (head.sourceMessageId) {
        const existingReceipt = this.dispatchedPrivateReceipts.get(
          this.privateReceiptKey(entry.sessionId, head.sourceMessageId),
        );
        if (existingReceipt || entry.deliveredSourceMessageIds.has(head.sourceMessageId)) {
          this.savePrivateQueuesToDisk();
          if (entry.queue.length > 0) {
            await this.drainNextQueued(entry);
          }
          return;
        }
      }
      const prevActiveSourceId = entry.activeSourceMessageId;
      entry.activeSourceMessageId = head.sourceMessageId;
      const beforeWrite = head.sourceMessageId
        ? () => {
            try {
              this.recordPrivateDispatchReceipt(entry.sessionId, head.sourceMessageId!, "uncertain", {
                throwOnError: true,
              });
            } catch (err) {
              throw markPrePromptFailure(err);
            }
          }
        : undefined;
      const outcome = await this.dispatchTurn(
        entry,
        head.text,
        head.source,
        head.analyticsId ? [head.analyticsId] : [],
        beforeWrite,
      );
      if (outcome === "pre_prompt_failed") {
        entry.activeSourceMessageId = prevActiveSourceId;
        entry.queue.unshift(head);
      } else if (head.sourceMessageId) {
        if (outcome === "accepted") {
          try {
            this.recordPrivateDispatchReceipt(entry.sessionId, head.sourceMessageId, "dispatched", {
              throwOnError: true,
            });
            entry.deliveredSourceMessageIds.add(head.sourceMessageId);
          } catch {
            entry.activeSourceMessageId = prevActiveSourceId;
          }
        } else {
          entry.activeSourceMessageId = prevActiveSourceId;
          this.recordPrivateDispatchReceipt(entry.sessionId, head.sourceMessageId, "uncertain");
        }
      } else if (outcome !== "accepted") {
        entry.activeSourceMessageId = prevActiveSourceId;
      }
      this.savePrivateQueuesToDisk();
      return;
    }
    if (head && !isBoardTraffic(head)) {
      entry.queue.shift();
      this.emitQueueChanged(entry);
      const isDirectHuman = Boolean(head.directTurn || head.source?.kind === "human");
      const dispatchText =
        isDirectHuman && !head.restoredFromBoot && this.hooks.formatQueuedDirectPrompt
          ? this.hooks.formatQueuedDirectPrompt(entry.sessionId, head)
          : head.text;
      const beforeWrite =
        isDirectHuman && this.hooks.onBeforeQueuedDirectPromptWrite
          ? () => this.hooks.onBeforeQueuedDirectPromptWrite!(entry.sessionId, head)
          : undefined;
      const outcome = await this.dispatchTurn(
        entry,
        dispatchText,
        head.source,
        head.analyticsId ? [head.analyticsId] : [],
        beforeWrite,
        head.text,
      );
      if (isDirectHuman) {
        this.hooks.onQueuedDirectPromptSettled?.(entry.sessionId, head, outcome);
      }
      return;
    }
    if (!head && !this.hooks.takePendingThreadNotes) return;

    // Mark the entry as draining while notes are collected, so a message arriving in the
    // meantime queues instead of starting a competing turn. `busy` is left alone: no turn
    // is running yet, and attach/steer/status readers must not see one.
    entry.draining = true;
    let notes: {
      text: string;
      assignmentId?: string;
      sourceMessageId?: string;
      beforeWrite?(): void;
      commit(status?: "dispatched" | "uncertain"): void;
      release?(): void;
    } | null = null;
    try {
      notes = (await this.hooks.takePendingThreadNotes?.(entry.sessionId)) ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.hooks.onLog?.("warn", `Failed to collect board thread notes: ${msg}`);
    } finally {
      entry.draining = false;
    }

    try {
      // Uncommitted notes stay pending; whatever is queued drains when that turn ends.
      if (
        entry.busy ||
        entry.pendingInteractions.size > 0 ||
        entry.closingForAttach ||
        entry.closingForStop ||
        this.hooks.isQuotaPaused?.(entry.sessionId)
      ) {
        return;
      }

      // Isolated private assignment wake: NEVER merge with public Board messages and NEVER
      // run inside the persistent session's public native conversation/transcript!
      if (notes?.assignmentId && notes.text) {
        const privRes = await this.sendPrivateAssignmentMessage(
          entry.session,
          notes.assignmentId,
          notes.text,
          {
            onBeforePromptWrite: notes.beforeWrite,
            ...(notes.sourceMessageId ? { sourceMessageId: notes.sourceMessageId } : {}),
          },
        );
        if (privRes.dispatchOutcome === "accepted" || privRes.queued) {
          notes.commit("dispatched");
        } else if (privRes.dispatchOutcome === "uncertain") {
          notes.commit("uncertain");
        }
        return;
      }

      const { turn, rest } = splitQueueForDrain(entry.queue);
      const messages = turn.filter(isBoardTraffic);
      if (messages.length === 0 && !notes?.text) {
        // Nothing mergeable; an operator message may have arrived while collecting.
        notes?.release?.();
        notes = null;
        if (entry.queue.length > 0) await this.drainNextQueued(entry);
        return;
      }
      if (messages.length > 0) {
        entry.queue = rest;
        this.emitQueueChanged(entry);
      }

      const text = buildMergedTurnText(messages, notes?.text || null);
      const itemCount = messages.length + (notes?.text ? 1 : 0);
      const source: UserMessageSource | undefined =
        itemCount > 1 || messages.length === 0
          ? { kind: "board", label: "merged" }
          : messages[0]!.source;
      const batchAnalyticsIds = messages
        .map((m) => m.analyticsId)
        .filter((id): id is string => Boolean(id));
      const outcome = await this.dispatchTurn(
        entry,
        text,
        source,
        batchAnalyticsIds,
        notes?.beforeWrite ? () => notes?.beforeWrite?.() : undefined,
      );
      if (outcome === "accepted") {
        if (notes?.text) notes.commit("dispatched");
      } else if (outcome === "uncertain") {
        // Prompt was already submitted before transport dropped: record terminal `"uncertain"`
        // receipt so the post is NEVER automatically duplicated onto another agent.
        if (notes?.text) notes.commit("uncertain");
      } else if (messages.length > 0) {
        // Definite pre-prompt startup failure (e.g. ACP `session/new` or Codex `thread/start`
        // rejected): restore dequeued board messages to the front of `entry.queue` without
        // committing `notes` so both stay retryable.
        entry.queue.unshift(...messages);
        this.hooks.onQueueChanged(entry.sessionId, entry.queue.length);
      }
    } finally {
      notes?.release?.();
    }
  }
}

function isHq2ArtifactPublishTool(toolName: string | undefined): boolean {
  return typeof toolName === "string" && /^mcp__[^_]+(?:_[^_]+)*__artifact_publish$/i.test(toolName.trim());
}

function isFileBackedArtifactPublishCall(
  toolName: string | undefined,
  toolInput: Record<string, unknown> | undefined,
): boolean {
  if (!isHq2ArtifactPublishTool(toolName)) return false;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return true;
  }
  if (toolInput.files === undefined) return false;
  return !Array.isArray(toolInput.files) || toolInput.files.length > 0;
}
