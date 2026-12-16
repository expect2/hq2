import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PageAuthorityStore } from "./store.js";
import {
  type PageActor,
  type PageApplyOp,
  type PageApplyReceipt,
  type PageRunRequest,
  type PageRunResult,
  type TableBlock,
  PageAuthorityError,
} from "./types.js";

export const CODEMODE_DEFAULT_TIMEOUT_MS = 5_000;
export const CODEMODE_MAX_TIMEOUT_MS = 15_000;
export const CODEMODE_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024; // 32 MB
export const CODEMODE_MAX_HOST_CALLS = 32;
export const CODEMODE_MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB
export const CODEMODE_MAX_CODE_BYTES = 32 * 1024; // 32 KB

export interface PageCodeModeOptions {
  timeoutMs?: number;
  memoryLimitBytes?: number;
  maxHostCalls?: number;
  maxOutputBytes?: number;
  maxCodeBytes?: number;
  workerPath?: string;
  /** A binding supplied by a Page client cannot establish a Board destination. */
  unverifiedThreadBinding?: boolean;
  /** Optional lifecycle hook invoked after the guest completes a host read RPC (for deterministic tests). */
  onAfterRead?: (info: { pageId: string; method: string; readCalls: number }) => Promise<void> | void;
  /** Optional lifecycle hook invoked after the guest exits cleanly and BEFORE the host commits or releases results. */
  onBeforeCommit?: (info: { pageId: string; stagedOps: PageApplyOp[] | null }) => Promise<void> | void;
  /** Optional hook notified only when a fresh QuickJS worker process is actually spawned (useful to prove replay skipped execution). */
  onWorkerSpawned?: () => void;
}

interface InFlightRunEntry {
  requestHash: string;
  promise: Promise<PageRunResult>;
}

const inFlightByStore = new WeakMap<PageAuthorityStore, Map<string, InFlightRunEntry>>();

function getInFlightMap(store: PageAuthorityStore): Map<string, InFlightRunEntry> {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map();
    inFlightByStore.set(store, map);
  }
  return map;
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJsonStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${stableJsonStringify(v)}`);
  }
  return `{${entries.join(",")}}`;
}

export function computePageRunRequestHash(params: {
  pageId: string;
  code: string;
  input?: unknown;
}): string {
  return createHash("sha256")
    .update(
      stableJsonStringify({
        pageId: params.pageId,
        code: params.code,
        input: params.input === undefined ? null : params.input,
      }),
    )
    .digest("hex");
}

export function resolveCodemodeWorkerPath(preferredPath?: string): string {
  if (preferredPath && existsSync(preferredPath)) {
    return preferredPath;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "codemode-worker.ts"),
    resolve(here, "page-codemode-worker.mjs"),
    resolve(here, "..", "..", "dist", "page-codemode-worker.mjs"),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new PageAuthorityError(
      "codemode_worker_missing",
      "Page Code Mode worker entrypoint not found.",
      500,
    );
  }
  return found;
}

interface WorkerRpcCall {
  type: "rpc_call";
  id: number;
  method: "read" | "readTable" | "changes";
  args?: Record<string, unknown>;
}

interface WorkerDoneMessage {
  type: "done";
  ok: boolean;
  result?: unknown;
  stagedOps?: PageApplyOp[] | null;
  returnedBytes?: number;
  error?: string;
  errorCode?: string;
}

type WorkerToParentMessage = WorkerRpcCall | WorkerDoneMessage;

/**
 * Executes agent-submitted JavaScript in a disposable OS subprocess running QuickJS WASM,
 * strictly enforcing A57@11 ("When a run takes effect"):
 *
 * - Deferred host-only commit: inside QuickJS, `page.apply(ops)` / `page.stageApply(ops)` ONLY stages
 *   at most one batch locally in the guest; ONLY the host submits it via `store.pageApply(...)` AFTER
 *   the guest finishes cleanly without throwing, timing out, or exceeding limits.
 * - Durable `opId` idempotency BEFORE evaluating the guest: bound to `(actorId, pageId, requestHash)`.
 *   Replaying a committed run returns the exact stored durable receipt without re-evaluating the guest,
 *   even if the page mutated or the store restarted. Reusing `opId` with a changed program/input throws 409.
 * - Concurrent in-flight deduplication: overlapping duplicate runs share the in-flight outcome; mismatched
 *   in-flight payloads throw 409.
 * - Mid-run revocation enforcement: re-checks live actor access at commit AND before releasing any
 *   read-only result; revocation after read leaves zero proposals, zero peer tasks, and zero edits.
 */
export async function runPageCodeMode(
  store: PageAuthorityStore,
  actor: PageActor,
  req: PageRunRequest,
  options?: PageCodeModeOptions,
): Promise<PageRunResult> {
  const startedAt = Date.now();
  const maxCodeBytes = options?.maxCodeBytes ?? CODEMODE_MAX_CODE_BYTES;
  const memoryLimitBytes = options?.memoryLimitBytes ?? CODEMODE_MEMORY_LIMIT_BYTES;
  const maxHostCalls = options?.maxHostCalls ?? CODEMODE_MAX_HOST_CALLS;
  const maxOutputBytes = options?.maxOutputBytes ?? CODEMODE_MAX_OUTPUT_BYTES;
  const timeoutMs = Math.max(
    100,
    Math.min(req.timeoutMs ?? options?.timeoutMs ?? CODEMODE_DEFAULT_TIMEOUT_MS, CODEMODE_MAX_TIMEOUT_MS),
  );

  if (actor.sessionKind === "work") {
    throw new PageAuthorityError(
      "work_helper_forbidden",
      "Ephemeral work helpers do not have access to Living Pages.",
      403,
    );
  }
  if (!req.opId || typeof req.opId !== "string" || !req.opId.trim()) {
    throw new PageAuthorityError("invalid_op_id", "page_run requires a non-empty opId.", 400);
  }
  if (typeof req.code !== "string" || !req.code.trim()) {
    throw new PageAuthorityError("invalid_code", "page_run requires non-empty JS code.", 400);
  }
  if (Buffer.byteLength(req.code, "utf8") > maxCodeBytes) {
    throw new PageAuthorityError(
      "code_too_large",
      `Code size exceeds maximum ${maxCodeBytes} bytes.`,
      400,
    );
  }

  // 1. Live access check + resolve target pageId
  const accessCheck = store.verifyLiveAccess(
    actor,
    { pageId: req.pageId, threadBinding: req.threadBinding },
    "read",
  );
  const targetPageId = accessCheck.pageId;
  const requestHash = computePageRunRequestHash({
    pageId: targetPageId,
    code: req.code,
    input: req.input,
  });

  // 2. Durable PageRunReceipt check BEFORE spawning/evaluating the guest
  const lookedUp = store.lookupRunReceipt(actor, {
    pageId: req.pageId,
    threadBinding: req.threadBinding,
    opId: req.opId,
    requestHash,
  });
  if (lookedUp.receipt) {
    return {
      ...structuredClone(lookedUp.receipt.result),
      deduplicated: true,
    };
  }

  // 3. In-flight deduplication for overlapping duplicate runs
  const inFlightMap = getInFlightMap(store);
  const inFlightKey = `${actor.actorId}::${targetPageId}::${req.opId}`;
  const existingInFlight = inFlightMap.get(inFlightKey);
  if (existingInFlight) {
    if (existingInFlight.requestHash !== requestHash) {
      throw new PageAuthorityError(
        "idempotency_payload_mismatch",
        `opId "${req.opId}" is already in-flight with a different page_run program or input.`,
        409,
      );
    }
    const shared = await existingInFlight.promise;
    // Re-check live access before releasing shared outcome to this caller
    store.verifyLiveAccess(actor, { pageId: req.pageId, threadBinding: req.threadBinding }, "read");
    return {
      ...structuredClone(shared),
      deduplicated: true,
    };
  }

  const runPromise = (async (): Promise<PageRunResult> => {
    // 4. Execute guest in disposable QuickJS WASM subprocess (read-only RPCs only)
    const workerPath = resolveCodemodeWorkerPath(options?.workerPath);
    options?.onWorkerSpawned?.();
    const child = spawn(process.execPath, [workerPath], {
      env: {}, // Strictly stripped environment: zero secrets, zero credentials, zero host env vars
      stdio: ["pipe", "pipe", "pipe"],
    });

    let readCalls = 0;
    let totalHostCalls = 0;
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };

    const guestOutcome = await new Promise<{
      ok: boolean;
      result?: unknown;
      stagedOps: PageApplyOp[] | null;
      returnedBytes: number;
      error?: string;
      errorCode?: string;
    }>((resolveGuest) => {
      const finishGuest = (out: {
        ok: boolean;
        result?: unknown;
        stagedOps: PageApplyOp[] | null;
        returnedBytes: number;
        error?: string;
        errorCode?: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        killChild();
        resolveGuest(out);
      };

      const hardTimer = setTimeout(() => {
        finishGuest({
          ok: false,
          stagedOps: null,
          returnedBytes: 0,
          error: `page_run timed out after ${timeoutMs}ms and was terminated.`,
          errorCode: "timeout_exceeded",
        });
      }, timeoutMs + 250);

      const handleHostRpc = async (msg: WorkerRpcCall) => {
        totalHostCalls += 1;
        const sendReply = (reply: { ok: boolean; value?: unknown; error?: string; errorCode?: string }) => {
          if (settled || !child.stdin.writable) return;
          try {
            child.stdin.write(`${JSON.stringify({ type: "rpc_result", id: msg.id, ...reply })}\n`);
          } catch {
            // worker already exited
          }
        };

        if (totalHostCalls > maxHostCalls) {
          sendReply({
            ok: false,
            errorCode: "max_calls_exceeded",
            error: `Max host RPC calls (${maxHostCalls}) exceeded.`,
          });
          return;
        }

        try {
          switch (msg.method) {
            case "read": {
              readCalls += 1;
              const args = msg.args ?? {};
              const data = store.pageRead(actor, {
                pageId: req.pageId,
                threadBinding: req.threadBinding,
                blockIds: Array.isArray(args.blockIds) ? (args.blockIds as string[]) : undefined,
                tableId: typeof args.tableId === "string" ? args.tableId : undefined,
                rowIds: Array.isArray(args.rowIds) ? (args.rowIds as string[]) : undefined,
                includeBlocks: args.includeBlocks !== false,
                includeProposals: args.includeProposals !== false,
                includeComments: args.includeComments !== false,
                includeAsks: args.includeAsks !== false,
                sinceSeq: typeof args.sinceSeq === "number" ? args.sinceSeq : undefined,
              });
              if (options?.onAfterRead) {
                await options.onAfterRead({ pageId: targetPageId, method: "read", readCalls });
              }
              sendReply({ ok: true, value: data });
              return;
            }

            case "readTable": {
              readCalls += 1;
              const args = msg.args ?? {};
              const tableId = typeof args.tableId === "string" ? args.tableId : "";
              if (!tableId) {
                throw new PageAuthorityError("invalid_request", "readTable requires a tableId.", 400);
              }
              const data = store.pageRead(actor, {
                pageId: req.pageId,
                threadBinding: req.threadBinding,
                tableId,
                rowIds: Array.isArray(args.rowIds) ? (args.rowIds as string[]) : undefined,
                includeProposals: false,
                includeComments: false,
                includeAsks: false,
              });
              const tableBlock = data.blocks.find(
                (b): b is TableBlock => b.type === "table" && b.table.tableId === tableId,
              );
              if (!tableBlock) {
                throw new PageAuthorityError("table_not_found", `Table "${tableId}" not found.`, 404);
              }
              if (options?.onAfterRead) {
                await options.onAfterRead({ pageId: targetPageId, method: "readTable", readCalls });
              }
              sendReply({
                ok: true,
                value: {
                  pageId: data.pageId,
                  seq: data.seq,
                  blockId: tableBlock.blockId,
                  version: tableBlock.version,
                  table: tableBlock.table,
                },
              });
              return;
            }

            case "changes": {
              readCalls += 1;
              const args = msg.args ?? {};
              const sinceSeq = typeof args.sinceSeq === "number" ? args.sinceSeq : 0;
              const data = store.pageRead(actor, {
                pageId: req.pageId,
                threadBinding: req.threadBinding,
                includeBlocks: false,
                includeProposals: true,
                includeComments: true,
                includeAsks: true,
                sinceSeq,
              });
              if (options?.onAfterRead) {
                await options.onAfterRead({ pageId: targetPageId, method: "changes", readCalls });
              }
              sendReply({
                ok: true,
                value: {
                  pageId: data.pageId,
                  seq: data.seq,
                  changes: data.changesSince ?? [],
                  proposals: data.proposals ?? [],
                },
              });
              return;
            }

            default:
              sendReply({
                ok: false,
                errorCode: "unknown_method",
                error: `Unknown or disallowed sandbox host method "${String(msg.method)}".`,
              });
          }
        } catch (err) {
          if (err instanceof PageAuthorityError) {
            sendReply({ ok: false, errorCode: err.code, error: err.message });
          } else {
            sendReply({
              ok: false,
              errorCode: "host_error",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      };

      const maxStdoutBuf = Math.max(maxOutputBytes * 2 + 65_536, 196_608);
      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (Buffer.byteLength(stdoutBuf, "utf8") > maxStdoutBuf) {
          finishGuest({
            ok: false,
            stagedOps: null,
            returnedBytes: 0,
            error: `Worker stdout buffer exceeded maximum (${maxStdoutBuf} bytes).`,
            errorCode: "output_limit_exceeded",
          });
          return;
        }
        let nl = stdoutBuf.indexOf("\n");
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line) {
            try {
              const msg = JSON.parse(line) as WorkerToParentMessage;
              if (msg.type === "rpc_call") {
                void handleHostRpc(msg);
              } else if (msg.type === "done") {
                finishGuest({
                  ok: msg.ok,
                  result: msg.result,
                  stagedOps: msg.ok && Array.isArray(msg.stagedOps) ? msg.stagedOps : null,
                  returnedBytes: msg.returnedBytes ?? 0,
                  error: msg.error,
                  errorCode: msg.errorCode,
                });
              }
            } catch {
              // ignore non-JSON noise
            }
          }
          nl = stdoutBuf.indexOf("\n");
        }
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
      });

      child.on("error", (err) => {
        finishGuest({
          ok: false,
          stagedOps: null,
          returnedBytes: 0,
          error: `Failed to spawn sandbox worker: ${err.message}`,
          errorCode: "worker_spawn_failed",
        });
      });

      child.on("close", (code, signal) => {
        if (!settled) {
          finishGuest({
            ok: false,
            stagedOps: null,
            returnedBytes: 0,
            error: `Sandbox worker exited unexpectedly (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
            errorCode: signal === "SIGKILL" ? "timeout_exceeded" : "worker_crashed",
          });
        }
      });

      child.stdin.write(
        `${JSON.stringify({
          type: "exec",
          code: req.code,
          ...(req.input !== undefined ? { input: req.input } : {}),
          timeoutMs,
          memoryLimitBytes,
          maxHostCalls,
          maxOutputBytes,
        })}\n`,
      );
    });

    // 5. Guest failed (threw after staging, timed out, OOM, output exceeded): ZERO host mutations!
    if (!guestOutcome.ok) {
      return {
        ok: false,
        error: guestOutcome.error,
        errorCode: guestOutcome.errorCode,
        deduplicated: false,
        metrics: {
          durationMs: Date.now() - startedAt,
          readCalls,
          applyCalls: 0,
          returnedBytes: 0,
        },
      };
    }

    // Optional deterministic test hook right between guest completion and host commit/release
    if (options?.onBeforeCommit) {
      await options.onBeforeCommit({
        pageId: targetPageId,
        stagedOps: guestOutcome.stagedOps,
      });
    }

    // 6. Deferred host-only commit OR live-access-checked read-only release
    let applyReceipt: PageApplyReceipt | undefined;
    let applyCalls = 0;
    const finalMetrics = {
      durationMs: Date.now() - startedAt,
      readCalls,
      applyCalls: guestOutcome.stagedOps !== null ? 1 : 0,
      returnedBytes: guestOutcome.returnedBytes,
    };

    if (guestOutcome.stagedOps !== null) {
      // Re-verify live write/admission access right at commit time!
      store.verifyLiveAccess(
        actor,
        { pageId: req.pageId, threadBinding: req.threadBinding },
        "agent_write",
      );
      // Persist proposals, tasks, opReceipt, AND durable PageRunReceipt atomically BEFORE `page.applied`!
      applyReceipt = await store.pageApply(
        actor,
        {
          pageId: req.pageId ?? (accessCheck.materialized ? targetPageId : undefined),
          threadBinding: req.threadBinding,
          opId: req.opId,
          ops: guestOutcome.stagedOps,
        },
        {
          unverifiedThreadBinding: options?.unverifiedThreadBinding,
          runReceipt: {
            requestHash,
            result: guestOutcome.result,
            metrics: finalMetrics,
          },
        },
      );
      applyCalls = 1;
    } else {
      // Read-only run: re-verify live read access BEFORE releasing any page data to caller!
      store.verifyLiveAccess(
        actor,
        { pageId: req.pageId, threadBinding: req.threadBinding },
        "read",
      );
    }

    const finalResult: PageRunResult = {
      ok: true,
      result: guestOutcome.result,
      ...(applyReceipt ? { applyReceipt } : {}),
      deduplicated: false,
      metrics: {
        ...finalMetrics,
        applyCalls,
      },
    };

    // 7. For read-only materialized runs, persist durable PageRunReceipt on disk
    // (Write runs already persisted PageRunReceipt atomically inside store.pageApply above!)
    if (!applyReceipt && accessCheck.materialized) {
      await store.saveRunReceipt(actor, {
        pageId: targetPageId,
        opId: req.opId,
        requestHash,
        result: finalResult,
      });
    }

    return finalResult;
  })();

  inFlightMap.set(inFlightKey, { requestHash, promise: runPromise });
  try {
    return await runPromise;
  } finally {
    if (inFlightMap.get(inFlightKey)?.promise === runPromise) {
      inFlightMap.delete(inFlightKey);
    }
  }
}
