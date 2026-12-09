import { createInterface } from "node:readline";
import { getQuickJS, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten";

interface WorkerInitMessage {
  type: "exec";
  code: string;
  input?: unknown;
  timeoutMs: number;
  memoryLimitBytes: number;
  maxHostCalls: number;
  maxOutputBytes: number;
}

interface HostRpcResponseMessage {
  type: "rpc_result";
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
  errorCode?: string;
}

type ParentToWorkerMessage = WorkerInitMessage | HostRpcResponseMessage;

function sendToParent(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function jsToQuickJs(vm: QuickJSContext, value: unknown): QuickJSHandle {
  const json = JSON.stringify(value === undefined ? null : value);
  const strHandle = vm.newString(json);
  const jsonObj = vm.getProp(vm.global, "JSON");
  const parseFn = vm.getProp(jsonObj, "parse");
  const res = vm.callFunction(parseFn, jsonObj, strHandle);
  strHandle.dispose();
  parseFn.dispose();
  jsonObj.dispose();
  if (res.error) {
    const err = vm.dump(res.error);
    res.error.dispose();
    throw new Error(`Failed to marshal host value into QuickJS: ${String(err)}`);
  }
  return res.value;
}

async function runSandbox(
  init: WorkerInitMessage,
  pendingRpc: Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error & { code?: string }) => void;
    }
  >,
): Promise<void> {
  const qjs = await getQuickJS();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(init.memoryLimitBytes);
  runtime.setMaxStackSize(1024 * 1024);

  const vm = runtime.newContext();
  const deadline = Date.now() + init.timeoutMs;
  let timedOut = false;
  let oomExceeded = false;
  let interruptTicks = 0;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    interruptTicks += 1;
    if (interruptTicks % 8 === 0) {
      try {
        const usageHandle = runtime.computeMemoryUsage();
        const usage = vm.dump(usageHandle) as { memory_used_size?: number };
        usageHandle.dispose();
        if (typeof usage.memory_used_size === "number" && usage.memory_used_size > init.memoryLimitBytes) {
          oomExceeded = true;
          return true;
        }
      } catch {
        // ignore if already shutting down
      }
    }
    return false;
  });

  let nextRpcId = 1;
  let hostCalls = 0;
  // A57@11 deferred host-only commit: guest stages at most ONE batch locally and NEVER commits mid-script.
  let stagedOps: unknown[] | null = null;
  let disposed = false;

  const rejectHandle = (message: string): QuickJSHandle => {
    const deferred = vm.newPromise();
    const errHandle = vm.newError(message);
    deferred.reject(errHandle);
    errHandle.dispose();
    return deferred.handle;
  };

  const resolveHandle = (value: unknown): QuickJSHandle => {
    const deferred = vm.newPromise();
    const valHandle = jsToQuickJs(vm, value);
    deferred.resolve(valHandle);
    valHandle.dispose();
    return deferred.handle;
  };

  const callHostRead = (method: "read" | "readTable" | "changes", args: unknown): QuickJSHandle => {
    if (Date.now() > deadline) {
      timedOut = true;
      return rejectHandle("timeout_exceeded: Execution timeout exceeded.");
    }
    if (hostCalls >= init.maxHostCalls) {
      return rejectHandle(`max_calls_exceeded: Max host RPC calls (${init.maxHostCalls}) exceeded.`);
    }
    hostCalls += 1;

    const id = nextRpcId++;
    const deferred = vm.newPromise();
    pendingRpc.set(id, {
      resolve: (val) => {
        if (disposed) return;
        try {
          const handle = jsToQuickJs(vm, val);
          deferred.resolve(handle);
          handle.dispose();
          const jobRes = runtime.executePendingJobs();
          if (jobRes.error) jobRes.error.dispose();
        } catch (err) {
          const errHandle = vm.newError(err instanceof Error ? err.message : String(err));
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      },
      reject: (err) => {
        if (disposed) return;
        const msg = err.code ? `${err.code}: ${err.message}` : err.message;
        const errHandle = vm.newError(msg);
        deferred.reject(errHandle);
        errHandle.dispose();
        const jobRes = runtime.executePendingJobs();
        if (jobRes.error) jobRes.error.dispose();
      },
    });
    sendToParent({ type: "rpc_call", id, method, args });
    return deferred.handle;
  };

  const stageBatch = (opsHandle: QuickJSHandle | undefined): QuickJSHandle => {
    if (Date.now() > deadline) {
      timedOut = true;
      return rejectHandle("timeout_exceeded: Execution timeout exceeded.");
    }
    if (stagedOps !== null) {
      return rejectHandle(
        "single_commit_limit_exceeded: page.apply() / page.stageApply() may only be called once per page_run.",
      );
    }
    const rawOps = opsHandle ? vm.dump(opsHandle) : [];
    if (!Array.isArray(rawOps) || rawOps.length === 0) {
      return rejectHandle("invalid_ops: page.apply() requires a non-empty array of operations.");
    }
    // Deep-clone via JSON so later guest mutations to arrays/objects cannot alter the staged batch
    stagedOps = JSON.parse(JSON.stringify(rawOps)) as unknown[];
    return resolveHandle({ staged: true, opCount: stagedOps.length });
  };

  // Expose ONLY the minimal frozen `page` API inside QuickJS (zero fs/net/env/process/require)
  const pageObj = vm.newObject();

  const readFn = vm.newFunction("read", (optsHandle) => {
    const opts = optsHandle ? vm.dump(optsHandle) : {};
    return callHostRead("read", opts);
  });
  vm.setProp(pageObj, "read", readFn);
  readFn.dispose();

  const readTableFn = vm.newFunction("readTable", (tableIdHandle, optsHandle) => {
    const tableId = tableIdHandle ? vm.dump(tableIdHandle) : "";
    const opts = optsHandle ? vm.dump(optsHandle) : {};
    return callHostRead("readTable", { tableId, ...(opts && typeof opts === "object" ? opts : {}) });
  });
  vm.setProp(pageObj, "readTable", readTableFn);
  readTableFn.dispose();

  const changesFn = vm.newFunction("changes", (sinceSeqHandle) => {
    const sinceSeq = sinceSeqHandle ? vm.dump(sinceSeqHandle) : undefined;
    return callHostRead("changes", { sinceSeq });
  });
  vm.setProp(pageObj, "changes", changesFn);
  changesFn.dispose();

  const applyFn = vm.newFunction("apply", (opsHandle) => stageBatch(opsHandle));
  vm.setProp(pageObj, "apply", applyFn);
  applyFn.dispose();

  const stageApplyFn = vm.newFunction("stageApply", (opsHandle) => stageBatch(opsHandle));
  vm.setProp(pageObj, "stageApply", stageApplyFn);
  stageApplyFn.dispose();

  if (init.input !== undefined) {
    const inputHandle = jsToQuickJs(vm, init.input);
    vm.setProp(pageObj, "input", inputHandle);
    vm.setProp(vm.global, "input", inputHandle);
    inputHandle.dispose();
  }

  vm.setProp(vm.global, "page", pageObj);
  pageObj.dispose();

  const freezeRes = vm.evalCode("Object.freeze(page);");
  if (freezeRes.error) freezeRes.error.dispose();
  else freezeRes.value.dispose();

  try {
    const wrapped = `(async () => {\n"use strict";\n${init.code}\n})()`;
    const evalRes = vm.evalCode(wrapped, "page_run.js");
    if (evalRes.error) {
      const dumped = vm.dump(evalRes.error);
      evalRes.error.dispose();
      const message =
        dumped && typeof dumped === "object" && "message" in dumped
          ? String((dumped as { message: unknown }).message)
          : String(dumped);
      const errorCode = oomExceeded
        ? "memory_limit_exceeded"
        : timedOut
          ? "timeout_exceeded"
          : /out of memory/i.test(message)
            ? "memory_limit_exceeded"
            : /single_commit_limit_exceeded/.test(message)
              ? "single_commit_limit_exceeded"
              : "sandbox_error";
      // Never emit stagedOps on error!
      sendToParent({
        type: "done",
        ok: false,
        error: oomExceeded ? `QuickJS memory limit (${init.memoryLimitBytes} bytes) exceeded.` : message,
        errorCode,
      });
      return;
    }

    const promise = vm.resolvePromise(evalRes.value);
    evalRes.value.dispose();
    const jobRes = runtime.executePendingJobs();
    if (jobRes.error) jobRes.error.dispose();

    const settled = await promise;
    if (settled.error) {
      const dumped = vm.dump(settled.error);
      settled.error.dispose();
      const message =
        dumped && typeof dumped === "object" && "message" in dumped
          ? String((dumped as { message: unknown }).message)
          : String(dumped);
      const errorCode = oomExceeded
        ? "memory_limit_exceeded"
        : timedOut
          ? "timeout_exceeded"
          : /out of memory/i.test(message)
            ? "memory_limit_exceeded"
            : /single_commit_limit_exceeded/.test(message)
              ? "single_commit_limit_exceeded"
              : /Max host RPC calls/.test(message)
                ? "max_calls_exceeded"
                : "script_error";
      // Never emit stagedOps on thrown error!
      sendToParent({
        type: "done",
        ok: false,
        error: oomExceeded ? `QuickJS memory limit (${init.memoryLimitBytes} bytes) exceeded.` : message,
        errorCode,
      });
      return;
    }

    const resultValue = vm.dump(settled.value);
    settled.value.dispose();
    const serialized = JSON.stringify(resultValue === undefined ? null : resultValue);
    const returnedBytes = Buffer.byteLength(serialized, "utf8");
    if (returnedBytes > init.maxOutputBytes) {
      // Output limit violation before host commit -> ZERO stagedOps emitted!
      sendToParent({
        type: "done",
        ok: false,
        error: `Script output (${returnedBytes} bytes) exceeds maximum (${init.maxOutputBytes} bytes).`,
        errorCode: "output_limit_exceeded",
      });
      return;
    }

    // Program completed cleanly within all resource bounds: hand stagedOps to host for commit.
    sendToParent({
      type: "done",
      ok: true,
      result: resultValue,
      stagedOps,
      returnedBytes,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorCode = oomExceeded
      ? "memory_limit_exceeded"
      : timedOut
        ? "timeout_exceeded"
        : /out of memory/i.test(message)
          ? "memory_limit_exceeded"
          : "sandbox_error";
    sendToParent({ type: "done", ok: false, error: message, errorCode });
  } finally {
    disposed = true;
    for (const p of pendingRpc.values()) {
      p.reject(new Error("Sandbox terminated."));
    }
    pendingRpc.clear();
    try {
      vm.dispose();
    } catch {
      // ignore
    }
    try {
      runtime.dispose();
    } catch {
      // ignore
    }
  }
}

const pendingRpc = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: Error & { code?: string }) => void }
>();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: ParentToWorkerMessage;
  try {
    msg = JSON.parse(trimmed) as ParentToWorkerMessage;
  } catch {
    return;
  }
  if (msg.type === "exec") {
    void runSandbox(msg, pendingRpc).finally(() => {
      rl.close();
      process.exit(0);
    });
  } else if (msg.type === "rpc_result") {
    const waiter = pendingRpc.get(msg.id);
    if (!waiter) return;
    pendingRpc.delete(msg.id);
    if (msg.ok) {
      waiter.resolve(msg.value);
    } else {
      const err = new Error(msg.error ?? "Host RPC failed") as Error & { code?: string };
      if (msg.errorCode) err.code = msg.errorCode;
      waiter.reject(err);
    }
  }
});
