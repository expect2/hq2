import { randomUUID } from "node:crypto";
import type { AskDispatchContext } from "./store.js";
import type { PageAskTask, PostCommitDispatchIntent } from "./types.js";

const CLAIM_RETRY_BACKOFFS_MS = [150, 300, 600, 1200, 2000] as const;

export interface AskBridgeSessionInfo {
  id: string;
  name: string;
  boardProfile?: string;
  kind?: string;
  status: string;
  desiredState: string;
  runtimeMode?: string;
  attachedClients: number;
  host?: string;
  quotaPaused: boolean;
  busy: boolean;
  hasPendingPermission: boolean;
  remoteDisconnected: boolean;
}

export interface PageAskBridgeDeps {
  findSessionForRecipient: (recipientId: string, recipientHandle: string) => AskBridgeSessionInfo | null;
  getSessionById: (sessionId: string) => AskBridgeSessionInfo | null;
  getAskDispatchContext: (pageId: string, askId: string) => Promise<AskDispatchContext | null>;
  getTaskState?: (pageId: string, taskId: string) => Promise<PageAskTask | null>;
  claimTask: (
    pageId: string,
    taskId: string,
    attemptId: string,
    claimOwnerId?: string,
  ) => Promise<PageAskTask>;
  recordTaskDisconnected: (pageId: string, taskId: string) => Promise<PageAskTask>;
  markTaskEndedWithoutAnswer: (
    pageId: string,
    taskId: string,
    attemptId: string,
    reason?: string,
  ) => Promise<PageAskTask>;
  deliverPromptToSession: (sessionId: string, prompt: string) => Promise<void>;
  log?: (level: "info" | "warn", msg: string) => void;
}

interface ActiveClaimedAsk {
  pageId: string;
  askId: string;
  taskId: string;
  attemptId: string;
}

/**
 * Builds a crisp, self-contained Page Ask wake prompt with pre-seeded Page excerpt,
 * durable IDs, and explicit zero-Board-leakage instructions.
 */
export function buildPageAskWakePrompt(
  intent: PostCommitDispatchIntent,
  ctx: AskDispatchContext | null,
): string {
  const lines: string[] = [
    "[hq2 Living Page Ask]",
    `Page: ${ctx?.title ?? intent.pageId} (pageId: ${intent.pageId}, seq: ${ctx?.seq ?? 0})`,
    `Ask: ${intent.askId} | Task: ${intent.taskId} | Attempt: ${intent.attemptId}`,
    `Instruction: ${intent.instruction}`,
  ];

  if (ctx?.ask.quotedText) {
    lines.push(`Quoted excerpt: ${ctx.ask.quotedText}`);
  }

  if (ctx?.targetBlocks && ctx.targetBlocks.length > 0) {
    lines.push("", "Target blocks (with current versions):");
    for (const blk of ctx.targetBlocks) {
      lines.push(`- blockId=${blk.blockId} type=${blk.type} version=${blk.version}: ${blk.excerpt}`);
    }
  }

  if (ctx?.targetTable) {
    const tbl = ctx.targetTable;
    lines.push(
      "",
      `Target table: ${tbl.title ?? tbl.tableId} (tableId=${tbl.tableId}, blockId=${tbl.blockId})`,
      `Columns: ${tbl.columns.map((c) => `${c.colId}:${c.name}(${c.type}${c.options?.length ? `[${c.options.join("|")}]` : ""})`).join(", ")}`,
      `Target rows (${tbl.rows.length}):`,
    );
    for (const row of tbl.rows) {
      const cellsSummary = Object.entries(row.cells)
        .map(([colId, c]) => `${colId}=${JSON.stringify(c.value)}@v${c.version}`)
        .join(", ");
      lines.push(`- rowId=${row.rowId}: ${cellsSummary}`);
    }
  }

  lines.push(
    "",
    "How to answer:",
    `- Respond on this Living Page using page_run / page_apply (or \`hq2 page apply --json-stdin\`) with:`,
    `  "answerFor": { "askId": "${intent.askId}", "taskId": "${intent.taskId}", "attemptId": "${intent.attemptId}" }`,
    "- NEVER post routine Page edits, proposals, comments, or Ask status updates to Board threads.",
  );

  return lines.join("\n");
}

/**
 * Coordinates live Page Ask delivery from PageAuthorityStore -> admitted hq2d sessions,
 * serializing all operations per sessionId so delivery, turn-end settlement, queue flush,
 * and unavailability transitions NEVER race, and honoring permission/attach/busy safety
 * with zero Board leakage.
 */
export class PageAskBridge {
  private readonly claimOwnerId = `bridge_${randomUUID().slice(0, 12)}`;
  private readonly seenAttempts = new Set<string>();
  private readonly claimRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queuedBySession = new Map<string, PostCommitDispatchIntent[]>();
  private readonly activeBySession = new Map<string, ActiveClaimedAsk[]>();
  private readonly sessionChains = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly deps: PageAskBridgeDeps) {}

  dispose(): void {
    this.disposed = true;
    for (const timer of this.claimRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.claimRetryTimers.clear();
  }

  private clearClaimRetryTimer(attemptKey: string): void {
    const existing = this.claimRetryTimers.get(attemptKey);
    if (existing) {
      clearTimeout(existing);
      this.claimRetryTimers.delete(attemptKey);
    }
  }

  /** Serializes all state transitions for a given sessionId on a single FIFO promise chain. */
  private enqueueSessionOp(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.sessionChains.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.finally(() => {
      if (this.sessionChains.get(sessionId) === tail) {
        this.sessionChains.delete(sessionId);
      }
    });
    this.sessionChains.set(sessionId, tail);
    return run;
  }

  async handleDispatchIntents(intents: PostCommitDispatchIntent[]): Promise<void> {
    for (const intent of intents) {
      await this.dispatchSingleIntent(intent);
    }
  }

  private async dispatchSingleIntent(
    intent: PostCommitDispatchIntent,
    retryCount = 0,
  ): Promise<void> {
    if (this.disposed) return;
    const attemptKey = `${intent.taskId}:${intent.attemptId}`;
    if (this.seenAttempts.has(attemptKey)) return;
    this.clearClaimRetryTimer(attemptKey);
    this.seenAttempts.add(attemptKey);

    const initialSession = this.deps.findSessionForRecipient(
      intent.recipientId,
      intent.recipientHandle,
    );
    if (!initialSession) {
      await this.safeMarkFailed(
        intent.pageId,
        intent.taskId,
        intent.attemptId,
        `Target agent session "${intent.recipientHandle}" not found.`,
      );
      return;
    }

    await this.enqueueSessionOp(initialSession.id, async () => {
      const session = this.deps.getSessionById(initialSession.id);
      if (!session) {
        await this.safeMarkFailed(
          intent.pageId,
          intent.taskId,
          intent.attemptId,
          `Target agent session "${intent.recipientHandle}" not found.`,
        );
        return;
      }

      if (session.kind === "work") {
        await this.safeMarkFailed(
          intent.pageId,
          intent.taskId,
          intent.attemptId,
          "Ephemeral work sessions cannot receive Living Page Asks.",
        );
        return;
      }

      const unavailReason = this.getHardUnavailableReason(session);
      if (unavailReason) {
        if (session.remoteDisconnected) {
          await this.safeRecordDisconnected(intent.pageId, intent.taskId);
        }
        await this.safeMarkFailed(intent.pageId, intent.taskId, intent.attemptId, unavailReason);
        return;
      }

      if (!this.canDeliverNow(session)) {
        const q = this.queuedBySession.get(session.id) ?? [];
        q.push(intent);
        this.queuedBySession.set(session.id, q);
        this.deps.log?.(
          "info",
          `page.ask.queued task=${intent.taskId} session=${session.id} status=${session.status} attached=${session.attachedClients}`,
        );
        return;
      }

      await this.deliverNowUnlocked(session, intent, retryCount);
    });
  }

  private getHardUnavailableReason(session: AskBridgeSessionInfo): string | null {
    if (session.desiredState === "stopped" || session.status === "stopped") {
      return `Agent session "${session.name}" is stopped.`;
    }
    if (session.status === "crashed") {
      return `Agent session "${session.name}" crashed.`;
    }
    if (session.quotaPaused || session.status === "quota_limited") {
      return `Agent session "${session.name}" is quota-paused.`;
    }
    if (session.remoteDisconnected) {
      return `Remote host for agent session "${session.name}" is disconnected.`;
    }
    return null;
  }

  private canDeliverNow(session: AskBridgeSessionInfo): boolean {
    if (this.getHardUnavailableReason(session)) return false;
    if (session.hasPendingPermission) return false;
    if (session.status === "needs_permission" || session.status === "working") return false;
    if (session.busy) return false;
    if (session.runtimeMode !== "protocol" && session.attachedClients > 0) return false;
    return true;
  }

  private async deliverNowUnlocked(
    session: AskBridgeSessionInfo,
    intent: PostCommitDispatchIntent,
    retryCount = 0,
  ): Promise<void> {
    // Claim strictly under the authority page lock (`waiting_to_deliver` + matching `attemptId`,
    // or idempotent re-verification when THIS exact bridge instance owns the live claimed lease
    // after a lost HTTP claim response). Other workers, cancelled tasks, or stale attempts are fenced.
    const attemptKey = `${intent.taskId}:${intent.attemptId}`;
    try {
      await this.deps.claimTask(intent.pageId, intent.taskId, intent.attemptId, this.claimOwnerId);
      this.clearClaimRetryTimer(attemptKey);
    } catch (err) {
      const status =
        (err as { status?: number; statusCode?: number } | null)?.status ??
        (err as { statusCode?: number } | null)?.statusCode;
      const code = (err as { code?: string } | null)?.code;
      const isTerminalClaimReject =
        status === 404 ||
        status === 409 ||
        status === 403 ||
        code === "attempt_fenced" ||
        code === "task_not_found" ||
        code === "page_not_found" ||
        code === "task_not_claimable" ||
        code === "stale_attempt" ||
        code === "forbidden";
      if (!isTerminalClaimReject) {
        this.seenAttempts.delete(attemptKey);
        if (!this.disposed && retryCount < CLAIM_RETRY_BACKOFFS_MS.length) {
          if (!this.claimRetryTimers.has(attemptKey)) {
            const delayMs = CLAIM_RETRY_BACKOFFS_MS[retryCount]!;
            const timer = setTimeout(() => {
              this.claimRetryTimers.delete(attemptKey);
              if (this.disposed) return;
              void this.dispatchSingleIntent(intent, retryCount + 1).catch(() => {});
            }, delayMs);
            timer.unref?.();
            this.claimRetryTimers.set(attemptKey, timer);
          }
        } else if (!this.disposed) {
          // Retries exhausted: if the authority actually committed our claim before the reply dropped,
          // surface an explicit retryable failure instead of leaving the task silently stuck in `claimed`.
          const latest = this.deps.getTaskState
            ? await this.deps.getTaskState(intent.pageId, intent.taskId).catch(() => null)
            : null;
          if (
            latest &&
            latest.status === "claimed" &&
            latest.attemptId === intent.attemptId &&
            latest.claimedBy === this.claimOwnerId
          ) {
            await this.safeMarkFailed(
              intent.pageId,
              intent.taskId,
              intent.attemptId,
              "Lost claim confirmation before agent wake; retry Ask.",
            );
          }
        }
      }
      this.deps.log?.(
        "warn",
        `page.ask.claim_skipped task=${intent.taskId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const ctx = await this.deps
      .getAskDispatchContext(intent.pageId, intent.askId)
      .catch(() => null);
    const prompt = buildPageAskWakePrompt(intent, ctx);

    const activeList = this.activeBySession.get(session.id) ?? [];
    activeList.push({
      pageId: intent.pageId,
      askId: intent.askId,
      taskId: intent.taskId,
      attemptId: intent.attemptId,
    });
    this.activeBySession.set(session.id, activeList);

    try {
      await this.deps.deliverPromptToSession(session.id, prompt);
      this.deps.log?.("info", `page.ask.delivered task=${intent.taskId} session=${session.id}`);
    } catch (err) {
      this.removeActive(session.id, intent.taskId, intent.attemptId);
      await this.safeMarkFailed(
        intent.pageId,
        intent.taskId,
        intent.attemptId,
        `Failed to deliver Ask to "${session.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Called when an agent's turn finishes (protocol `onTurnCompleted` or interactive `Stop` hook).
   * Atomically settles unanswered claimed tasks FIRST, then flushes the next queued Ask in the
   * exact same serialized per-session critical section.
   */
  async onSessionTurnEnded(sessionId: string): Promise<void> {
    await this.enqueueSessionOp(sessionId, async () => {
      const active = this.activeBySession.get(sessionId);
      if (active && active.length > 0) {
        this.activeBySession.delete(sessionId);
        for (const item of active) {
          // Settle directly via authority-scoped (pageId, taskId, attemptId); answered, cancelled,
          // and already-failed tasks are atomic no-ops under the page lock.
          await this.safeMarkFailed(
            item.pageId,
            item.taskId,
            item.attemptId,
            "Agent session ended without answering.",
          );
        }
      }
      await this.flushQueuedUnlocked(sessionId);
    });
  }

  /**
   * Called when a session becomes idle/detached so any queued (`waiting_to_deliver`) Asks deliver safely.
   */
  async flushQueuedForSession(sessionId: string): Promise<void> {
    await this.enqueueSessionOp(sessionId, async () => {
      await this.flushQueuedUnlocked(sessionId);
    });
  }

  private async flushQueuedUnlocked(sessionId: string): Promise<void> {
    const queue = this.queuedBySession.get(sessionId);
    if (!queue || queue.length === 0) return;
    const session = this.deps.getSessionById(sessionId);
    if (!session) {
      this.queuedBySession.delete(sessionId);
      for (const intent of queue) {
        await this.safeMarkFailed(
          intent.pageId,
          intent.taskId,
          intent.attemptId,
          "Target agent session was removed.",
        );
      }
      return;
    }

    const hardReason = this.getHardUnavailableReason(session);
    if (hardReason) {
      this.queuedBySession.delete(sessionId);
      for (const intent of queue) {
        if (session.remoteDisconnected) {
          await this.safeRecordDisconnected(intent.pageId, intent.taskId);
        }
        await this.safeMarkFailed(intent.pageId, intent.taskId, intent.attemptId, hardReason);
      }
      return;
    }

    if (!this.canDeliverNow(session)) return;

    const next = queue.shift();
    if (queue.length === 0) this.queuedBySession.delete(sessionId);
    if (next) {
      await this.deliverNowUnlocked(session, next);
    }
  }

  /**
   * Called when a session stops, crashes, is removed, becomes quota-paused, or disconnects.
   */
  async onSessionUnavailable(
    sessionId: string,
    reason: string,
    opts?: { disconnected?: boolean },
  ): Promise<void> {
    await this.enqueueSessionOp(sessionId, async () => {
      const active = this.activeBySession.get(sessionId) ?? [];
      this.activeBySession.delete(sessionId);
      const queued = this.queuedBySession.get(sessionId) ?? [];
      this.queuedBySession.delete(sessionId);

      for (const item of active) {
        if (opts?.disconnected) {
          await this.safeRecordDisconnected(item.pageId, item.taskId);
        }
        await this.safeMarkFailed(item.pageId, item.taskId, item.attemptId, reason);
      }
      for (const intent of queued) {
        if (opts?.disconnected) {
          await this.safeRecordDisconnected(intent.pageId, intent.taskId);
        }
        await this.safeMarkFailed(intent.pageId, intent.taskId, intent.attemptId, reason);
      }
    });
  }

  private removeActive(sessionId: string, taskId: string, attemptId: string): void {
    const list = this.activeBySession.get(sessionId);
    if (!list) return;
    const next = list.filter((i) => !(i.taskId === taskId && i.attemptId === attemptId));
    if (next.length === 0) this.activeBySession.delete(sessionId);
    else this.activeBySession.set(sessionId, next);
  }

  private async safeRecordDisconnected(pageId: string, taskId: string): Promise<void> {
    try {
      await this.deps.recordTaskDisconnected(pageId, taskId);
    } catch {
      // ignore if already removed/fenced
    }
  }

  private async safeMarkFailed(
    pageId: string,
    taskId: string,
    attemptId: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.deps.markTaskEndedWithoutAnswer(pageId, taskId, attemptId, reason);
    } catch {
      // ignore if already answered/cancelled/fenced
    }
  }
}
