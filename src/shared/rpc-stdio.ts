import type { Readable, Writable } from "node:stream";

/**
 * Framing-safe NDJSON RPC transport over Unix domain sockets and SSH stdio streams.
 * Pre-handshake lines (e.g. `.bashrc` echo, MOTD banners) are safely ignored by the
 * client until `HQ2_DAEMON_HANDSHAKE_PREFIX` is received on its own line.
 */
export const HQ2_DAEMON_HANDSHAKE_PREFIX = "@@HQ2_DAEMON_V1@@";

export interface Hq2HandshakePayload {
  version: string;
  protocolVersion: 1;
  pid: number;
  platform: NodeJS.Platform;
  hostAlias: string;
  /** Set by preview daemons so clients can verify build/endpoint identity before sending RPCs. */
  previewMode?: boolean;
  /** Build capability tag (e.g. `"redesign-preview"`). */
  buildTag?: string;
  /** Bound absolute CLI command for this preview daemon. */
  cliCommand?: string;
  /** Advertised daemon capabilities (e.g. `"stdio-socket-bridge"`, `"teleport-v1"`). */
  capabilities?: string[];
}

export type RpcFrame =
  | {
      kind: "req";
      id: string;
      method: string;
      params?: unknown;
    }
  | {
      kind: "res";
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
    }
  | {
      kind: "evt";
      event: unknown;
    };

export class NdjsonRpcPeer {
  private buffer = "";
  private nextId = 1;
  private handshakeReceived = false;
  private closed = false;
  private readonly pending = new Map<
    string,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly eventListeners = new Set<(event: unknown) => void>();
  private readonly closeListeners = new Set<(reason?: Error) => void>();
  private handshakeWaiters: Array<{
    resolve: (meta: Hq2HandshakePayload) => void;
    reject: (err: Error) => void;
  }> = [];
  private handshakeMeta: Hq2HandshakePayload | null = null;
  private readonly onReadableData: (chunk: string) => void;
  private readonly onReadableEnd: () => void;
  private readonly onReadableError: (err: unknown) => void;
  private readonly onWritableError: (err: unknown) => void;

  constructor(
    private readonly readable: Readable,
    private readonly writable: Writable,
    private readonly options: {
      role: "client" | "server";
      requireHandshake?: boolean;
      onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
      onNonProtocolLine?: (line: string) => void;
    },
  ) {
    if (options.role === "server" || options.requireHandshake === false) {
      this.handshakeReceived = true;
    }

    this.onReadableData = (chunk: string) => this.onData(chunk);
    this.onReadableEnd = () => this.dispose(new Error("RPC stream ended"));
    this.onReadableError = (err: unknown) =>
      this.dispose(err instanceof Error ? err : new Error(String(err)));
    this.onWritableError = (err: unknown) =>
      this.dispose(err instanceof Error ? err : new Error(String(err)));

    this.readable.setEncoding("utf8");
    this.readable.on("data", this.onReadableData);
    this.readable.on("end", this.onReadableEnd);
    this.readable.on("error", this.onReadableError);
    this.writable.on("error", this.onWritableError);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendHandshake(payload: Hq2HandshakePayload): void {
    this.writeRaw(`${HQ2_DAEMON_HANDSHAKE_PREFIX}${JSON.stringify(payload)}\n`);
  }

  waitForHandshake(timeoutMs = 15_000): Promise<Hq2HandshakePayload> {
    if (this.handshakeMeta) {
      return Promise.resolve(this.handshakeMeta);
    }
    if (this.closed) {
      return Promise.reject(new Error("RPC transport already closed before handshake"));
    }
    return new Promise<Hq2HandshakePayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakeWaiters = this.handshakeWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error(`Timed out waiting for hq2d handshake (${timeoutMs}ms)`));
      }, timeoutMs);
      this.handshakeWaiters.push({
        resolve: (meta) => {
          clearTimeout(timer);
          resolve(meta);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  call<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot call "${method}": RPC transport is closed.`));
    }
    const id = `r${this.nextId++}`;
    const frame: RpcFrame = { kind: "req", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`RPC timeout (${timeoutMs}ms) calling "${method}".`));
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      this.writeFrame(frame);
    });
  }

  emitEvent(event: unknown): void {
    if (this.closed) return;
    this.writeFrame({ kind: "evt", event });
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (reason?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  dispose(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.readable.off("data", this.onReadableData);
    this.readable.off("end", this.onReadableEnd);
    this.readable.off("error", this.onReadableError);
    this.writable.off("error", this.onWritableError);
    const err = reason ?? new Error("RPC transport disposed");

    for (const waiter of this.handshakeWaiters) {
      waiter.reject(err);
    }
    this.handshakeWaiters = [];

    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();

    for (const listener of this.closeListeners) {
      try {
        listener(reason);
      } catch {
        // ignore
      }
    }
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let newlineIdx = this.buffer.indexOf("\n");
    while (newlineIdx !== -1 && !this.closed) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.handleLine(rawLine);
      newlineIdx = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;

    if (!this.handshakeReceived) {
      const prefixIdx = line.indexOf(HQ2_DAEMON_HANDSHAKE_PREFIX);
      if (prefixIdx >= 0) {
        const jsonPart = line.slice(prefixIdx + HQ2_DAEMON_HANDSHAKE_PREFIX.length);
        try {
          const meta = JSON.parse(jsonPart) as Hq2HandshakePayload;
          this.handshakeReceived = true;
          this.handshakeMeta = meta;
          const waiters = [...this.handshakeWaiters];
          this.handshakeWaiters = [];
          for (const w of waiters) w.resolve(meta);
          return;
        } catch (err) {
          this.dispose(
            new Error(
              `Malformed hq2d handshake: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
          return;
        }
      }
      this.options.onNonProtocolLine?.(line);
      return;
    }

    let parsed: RpcFrame;
    try {
      parsed = JSON.parse(line) as RpcFrame;
    } catch {
      this.options.onNonProtocolLine?.(line);
      return;
    }

    if (!parsed || typeof parsed !== "object") return;

    if (parsed.kind === "req") {
      void this.handleIncomingRequest(parsed.id, parsed.method, parsed.params);
    } else if (parsed.kind === "res") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (parsed.ok) {
        entry.resolve(parsed.result);
      } else {
        entry.reject(
          new Error(
            typeof parsed.error === "string" && parsed.error.trim()
              ? parsed.error
              : "Remote RPC error",
          ),
        );
      }
    } else if (parsed.kind === "evt") {
      for (const listener of this.eventListeners) {
        try {
          listener(parsed.event);
        } catch {
          // ignore
        }
      }
    }
  }

  private async handleIncomingRequest(id: string, method: string, params: unknown): Promise<void> {
    if (this.closed) return;
    if (method === "__ping") {
      this.writeFrame({ kind: "res", id, ok: true, result: { pong: Date.now() } });
      return;
    }
    if (!this.options.onRequest) {
      this.writeFrame({
        kind: "res",
        id,
        ok: false,
        error: `No RPC request handler registered for "${method}"`,
      });
      return;
    }
    try {
      const result = await this.options.onRequest(method, params);
      this.writeFrame({ kind: "res", id, ok: true, result });
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : typeof err === "string" && err.trim()
            ? err
            : `RPC handler for "${method}" failed`;
      this.writeFrame({
        kind: "res",
        id,
        ok: false,
        error: message,
      });
    }
  }

  private writeFrame(frame: RpcFrame): void {
    this.writeRaw(`${JSON.stringify(frame)}\n`);
  }

  private writeRaw(data: string): void {
    if (this.closed) return;
    try {
      this.writable.write(data);
    } catch (err) {
      this.dispose(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
