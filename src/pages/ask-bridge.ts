import type { AskDispatchContext } from "./store.js";
import type { PageAskTask, PostCommitDispatchIntent } from "./types.js";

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
  getTaskState: (pageId: string, taskId: string) => Promise<PageAskTask | null>;
  claimTask: (pageId: string, taskId: string, attemptId: string) => Promise<PageAskTask>;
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
  private readonly seenAttempts = new Set<string>();
  private readonly queuedBySession = new Map<string, PostCommitDispatchIntent[]>();
  private readonly activeBySession = new Map<string, ActiveClaimedAsk[]>();
  private readonly sessionChains = new Map<string, Promise<void>>();

  constructor(private readonly deps: PageAskBridgeDeps) {}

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

  private async dispatchSingleIntent(intent: PostCommitDispatchIntent): Promise<void> {
    const attemptKey = `${intent.taskId}:${intent.attemptId}`;
    if (this.seenAttempts.has(attemptKey)) return;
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

      await this.deliverNowUnlocked(session, intent);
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
  ): Promise<void> {
    // Re-check task state before claiming (may have been cancelled while queued)
    const currentTask = await this.deps.getTaskState(intent.pageId, intent.taskId).catch(() => null);
    if (
      currentTask &&
      (currentTask.status === "cancelled" ||
        currentTask.status === "answered" ||
        currentTask.attemptId !== intent.attemptId)
    ) {
      return;
    }

    const ctx = await this.deps
      .getAskDispatchContext(intent.pageId, intent.askId)
      .catch(() => null);
    const prompt = buildPageAskWakePrompt(intent, ctx);

    try {
      await this.deps.claimTask(intent.pageId, intent.taskId, intent.attemptId);
    } catch (err) {
      this.deps.log?.(
        "warn",
        `page.ask.claim_skipped task=${intent.taskId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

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
          const latest = await this.deps.getTaskState(item.pageId, item.taskId).catch(() => null);
          if (!latest) continue;
          if (latest.attemptId !== item.attemptId) continue;
          if (
            latest.status === "answered" ||
            latest.status === "cancelled" ||
            latest.status === "failed"
          ) {
            continue;
          }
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
