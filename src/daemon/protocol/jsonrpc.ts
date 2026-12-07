import type { ChildProcess } from "node:child_process";

export interface JsonRpcRequestMessage {
  jsonrpc?: string;
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  jsonrpc?: string;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id: string | number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight NDJSON JSON-RPC 2.0 client/server transport over stdio.
 * Shared by both the ACP driver (`agy acp --stdio`) and Codex App Server (`codex app-server`).
 */
export class JsonRpcStdioTransport {
  private nextId = 1;
  private stdoutBuf = "";
  private stderrBuf = "";
  private readonly stderrLines: string[] = [];
  private readonly pending = new Map<string, PendingRpc>();
  private closed = false;

  constructor(
    private readonly child: ChildProcess,
    private readonly handlers: {
      onNotification(msg: JsonRpcNotificationMessage): void;
      onServerRequest(msg: JsonRpcRequestMessage): void;
      onStderrLine?(line: string): void;
      onExit(code: number | null, signal: NodeJS.Signals | null, stderrLines: string[]): void;
    },
  ) {
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drainStdout();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = this.stderrBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stderrBuf.slice(0, nl).trim();
        this.stderrBuf = this.stderrBuf.slice(nl + 1);
        if (line) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 40) this.stderrLines.shift();
          this.handlers.onStderrLine?.(line);
        }
        nl = this.stderrBuf.indexOf("\n");
      }
    });

    child.on("close", (code, signal) => {
      this.closed = true;
      if (this.stdoutBuf.trim()) {
        this.handleLine(this.stdoutBuf.trim());
        this.stdoutBuf = "";
      }
      if (this.stderrBuf.trim()) {
        const tail = this.stderrBuf.trim();
        this.stderrLines.push(tail);
        this.handlers.onStderrLine?.(tail);
        this.stderrBuf = "";
      }
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(
          new Error(
            `JSON-RPC process exited before "${p.method}" responded (code=${code ?? "null"})`,
          ),
        );
      }
      this.pending.clear();
      this.handlers.onExit(code, signal, [...this.stderrLines]);
    });

    child.on("error", (err) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    });
  }

  get isClosed(): boolean {
    return this.closed || this.child.exitCode !== null;
  }

  getStderrLines(): string[] {
    return [...this.stderrLines];
  }

  private drainStdout(): void {
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line) this.handleLine(line);
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith("{")) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string" && parsed.method.length > 0;

    if (hasId && !hasMethod) {
      // Response to one of our outgoing requests
      const key = String(parsed.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      if (pending.timer) clearTimeout(pending.timer);
      const errObj = parsed.error as { code?: number; message?: string } | undefined;
      if (errObj) {
        const rpcErr = new Error(
          errObj.message || `JSON-RPC error (${errObj.code ?? "unknown"}) on ${pending.method}`,
        ) as Error & { code?: number };
        if (typeof errObj.code === "number") {
          rpcErr.code = errObj.code;
        }
        pending.reject(rpcErr);
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      // Bidirectional server -> client request (e.g. permission approval or ask_user)
      this.handlers.onServerRequest({
        jsonrpc: "2.0",
        id: parsed.id as string | number,
        method: parsed.method as string,
        params: parsed.params,
      });
      return;
    }

    if (hasMethod) {
      this.handlers.onNotification({
        jsonrpc: "2.0",
        method: parsed.method as string,
        params: parsed.params,
      });
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    if (this.isClosed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`Cannot send JSON-RPC "${method}": transport closed`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpc = {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(String(id));
          reject(new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(String(id), entry);
      try {
        this.child.stdin!.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.pending.delete(String(id));
        if (entry.timer) clearTimeout(entry.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): boolean {
    if (this.isClosed || !this.child.stdin || this.child.stdin.destroyed) return false;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  respondResult(id: string | number, result: unknown): boolean {
    if (this.isClosed || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  respondError(id: string | number, code: number, message: string): boolean {
    if (this.isClosed || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`,
      );
      return true;
    } catch {
      return false;
    }
  }
}
