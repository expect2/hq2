import { spawn } from "node:child_process";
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
}

export function resolveCodemodeWorkerPath(): string {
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
  method: "read" | "readTable" | "changes" | "apply";
  args?: Record<string, unknown>;
}

interface WorkerDoneMessage {
  type: "done";
  ok: boolean;
  result?: unknown;
  returnedBytes?: number;
  error?: string;
  errorCode?: string;
}

type WorkerToParentMessage = WorkerRpcCall | WorkerDoneMessage;

/**
 * Executes agent-submitted JavaScript in a disposable OS subprocess running QuickJS WASM.
 *
 * Security invariants:
 * - NEVER uses `node:vm`.
 * - Subprocess runs with stripped `env: {}` (zero host secrets/env).
 * - QuickJS has zero fs, net, process, fetch, require, import, Deno, or Bun globals.
 * - Strict wall-clock timeout (QuickJS interrupt handler + hard SIGKILL).
 * - Strict 32 MB WASM memory cap, 32 max host RPC calls, 64 KB output cap, 32 KB code cap.
 * - Single atomic commit: `page.apply(ops)` may execute at most once under the caller's `opId`.
 * - Every host call executes through `PageAuthorityStore` with live actor access checks.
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

  // Up-front live read/access verification before spawning worker
  const initialCheck = store.pageRead(actor, {
    ...(req.pageId ? { pageId: req.pageId } : {}),
    ...(req.threadBinding ? { threadBinding: req.threadBinding } : {}),
    includeBlocks: false,
    includeProposals: false,
    includeComments: false,
    includeAsks: false,
  });
  const targetPageId = initialCheck.pageId;

  const workerPath = options?.workerPath ?? resolveCodemodeWorkerPath();
  const child = spawn(process.execPath, [workerPath], {
    env: {}, // Strictly stripped environment: zero secrets, zero credentials, zero host env vars
    stdio: ["pipe", "pipe", "pipe"],
  });

  let readCalls = 0;
  let applyCalls = 0;
  let totalHostCalls = 0;
  let applyReceipt: PageApplyReceipt | undefined;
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

  return await new Promise<PageRunResult>((resolvePromise) => {
    const finish = (res: PageRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      killChild();
      resolvePromise(res);
    };

    const hardTimer = setTimeout(() => {
      finish({
        ok: false,
        error: `page_run timed out after ${timeoutMs}ms and was terminated.`,
        errorCode: "timeout_exceeded",
        ...(applyReceipt ? { applyReceipt } : {}),
        metrics: {
          durationMs: Date.now() - startedAt,
          readCalls,
          applyCalls,
          returnedBytes: 0,
        },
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

          case "apply": {
            if (applyCalls >= 1) {
              sendReply({
                ok: false,
                errorCode: "single_commit_limit_exceeded",
                error: "page.apply() may only be called once per page_run.",
              });
              return;
            }
            applyCalls += 1;
            const ops = Array.isArray(msg.args?.ops) ? (msg.args!.ops as PageApplyOp[]) : [];
            const receipt = await store.pageApply(actor, {
              pageId: req.pageId ?? (initialCheck.materialized ? targetPageId : undefined),
              threadBinding: req.threadBinding,
              opId: req.opId,
              ops,
            });
            applyReceipt = receipt;
            sendReply({ ok: true, value: receipt });
            return;
          }

          default:
            sendReply({
              ok: false,
              errorCode: "unknown_method",
              error: `Unknown sandbox host method "${String(msg.method)}".`,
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

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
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
              finish({
                ok: msg.ok,
                ...(msg.ok ? { result: msg.result } : { error: msg.error, errorCode: msg.errorCode }),
                ...(applyReceipt ? { applyReceipt } : {}),
                metrics: {
                  durationMs: Date.now() - startedAt,
                  readCalls,
                  applyCalls,
                  returnedBytes: msg.returnedBytes ?? 0,
                },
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
      finish({
        ok: false,
        error: `Failed to spawn sandbox worker: ${err.message}`,
        errorCode: "worker_spawn_failed",
        metrics: {
          durationMs: Date.now() - startedAt,
          readCalls,
          applyCalls,
          returnedBytes: 0,
        },
      });
    });

    child.on("close", (code, signal) => {
      if (!settled) {
        finish({
          ok: false,
          error: `Sandbox worker exited unexpectedly (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
          errorCode: signal === "SIGKILL" ? "timeout_exceeded" : "worker_crashed",
          ...(applyReceipt ? { applyReceipt } : {}),
          metrics: {
            durationMs: Date.now() - startedAt,
            readCalls,
            applyCalls,
            returnedBytes: 0,
          },
        });
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        type: "exec",
        code: req.code,
        timeoutMs,
        memoryLimitBytes,
        maxHostCalls,
        maxOutputBytes,
      })}\n`,
    );
  });
}
