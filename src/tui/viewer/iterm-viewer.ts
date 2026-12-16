/**
 * Zero-dependency native TypeScript iTerm2 Web Browser tab opener for macOS.
 *
 * Connects directly to iTerm2's local Python API Unix socket over RFC 6455 WebSocket
 * (`Sec-WebSocket-Protocol: api.iterm2.com`) and speaks iTerm2's Protobuf `api.proto`
 * wire format (`ListSessionsRequest`, `FocusRequest`, `CreateTabRequest`) to open a
 * local hq2 URL (`http://127.0.0.1` or `http://localhost`) in an iTerm2 Web Browser tab
 * inside the current iTerm2 window.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getHq2Home } from "../../shared/paths.js";
import { isLocalViewerUrl } from "./mac-viewer.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_OPEN_TIMEOUT_MS = 5_000;
const DEFAULT_AUTH_TIMEOUT_MS = 30_000;
const ITERM_LIBRARY_VERSION = "hq2 1.0";
const SAFE_ITERM_SESSION_ID_RE = /^[A-Za-z0-9:._-]+$/;

export type ItermViewerResult =
  | { ok: true; windowId?: string; tabId?: string; sessionId?: string }
  | { ok: false; error: string };

export interface ItermAuthCredentials {
  cookie: string;
  key: string;
}

export interface ItermViewerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  hq2Home?: string;
  socketPath?: string;
  authCachePath?: string;
  cookie?: string;
  key?: string;
  profileName?: string;
  timeoutMs?: number;
  authTimeoutMs?: number;
  requestAuth?: (timeoutMs: number, sessionId?: string) => Promise<ItermAuthCredentials>;
  log?: (message: string) => void;
}

export function getDefaultItermSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): string {
  const fromEnv = env.ITERM2_SOCKET?.trim();
  if (fromEnv) return fromEnv;
  return join(homeDir, "Library", "Application Support", "iTerm2", "private", "socket");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\x00-\x1f\x7f]/g, "").trim();
}

export function sanitizeItermSessionId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_ITERM_SESSION_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function buildOsascriptAuthScript(sessionId?: string): string {
  const safeSessionId = sanitizeItermSessionId(sessionId);
  if (safeSessionId) {
    return `tell application "iTerm2" to request cookie and key for app named "hq2" reusable true session id "${safeSessionId}"`;
  }
  return 'tell application "iTerm2" to request cookie and key for app named "hq2" reusable true';
}

export function parseOsascriptCookieAndKey(output: string): ItermAuthCredentials | null {
  const parts = output.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const cookie = sanitizeHeaderValue(parts[0]!);
  const key = sanitizeHeaderValue(parts[1]!);
  if (!cookie || !key) return null;
  return { cookie, key };
}

export function requestItermAuthViaOsascript(
  timeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
  sessionId?: string,
): Promise<ItermAuthCredentials> {
  const script = buildOsascriptAuthScript(sessionId);
  return new Promise((resolvePromise, reject) => {
    execFile(
      "osascript",
      ["-e", script],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          reject(new Error(`iTerm2 auth request failed: ${detail}`));
          return;
        }
        const parsed = parseOsascriptCookieAndKey(stdout ?? "");
        if (!parsed) {
          reject(new Error("iTerm2 returned an invalid auth cookie and key"));
          return;
        }
        resolvePromise(parsed);
      },
    );
  });
}

function readAuthCache(cachePath: string): ItermAuthCredentials | null {
  if (!existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as { cookie?: unknown; key?: unknown };
    if (typeof raw?.cookie !== "string" || typeof raw?.key !== "string") return null;
    const cookie = sanitizeHeaderValue(raw.cookie);
    const key = sanitizeHeaderValue(raw.key);
    if (!cookie || !key) return null;
    return { cookie, key };
  } catch {
    return null;
  }
}

function writeAuthCacheAtomic(cachePath: string, creds: ItermAuthCredentials): void {
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${cachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = `${JSON.stringify({ cookie: creds.cookie, key: creds.key }, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without chmod
    }
    renameSync(tmpPath, cachePath);
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function deleteAuthCache(cachePath: string): void {
  try {
    if (existsSync(cachePath)) unlinkSync(cachePath);
  } catch {
    // ignore
  }
}

function redactSecrets(message: string, creds?: ItermAuthCredentials | null): string {
  if (!creds) return message;
  let out = message;
  if (creds.cookie && creds.cookie.length >= 4) out = out.split(creds.cookie).join("[redacted]");
  if (creds.key && creds.key.length >= 4) out = out.split(creds.key).join("[redacted]");
  return out;
}

class ItermHandshakeError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "ItermHandshakeError";
    this.statusCode = statusCode;
  }
}

// ── Minimal Protobuf Wire Codec (iTerm2 api.proto subset) ─────────────────────────────────────────

export function encodeVarint(value: number): Buffer {
  let v = BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const bytes: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0n);
  return Buffer.from(bytes);
}

export function decodeVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift < 70n) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: Number(result), nextOffset: pos };
    }
    shift += 7n;
  }
  throw new Error("Malformed protobuf varint");
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(payload.length), payload]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, "utf8"));
}

function iterateProtobufFields(
  buf: Buffer,
  onField: (fieldNumber: number, wireType: number, value: number | Buffer) => void,
): void {
  let offset = 0;
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset);
    offset = tag.nextOffset;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 0x07;
    if (wireType === 0) {
      const val = decodeVarint(buf, offset);
      offset = val.nextOffset;
      onField(fieldNumber, 0, val.value);
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) throw new Error("Truncated protobuf 64-bit field");
      onField(fieldNumber, 1, buf.subarray(offset, offset + 8));
      offset += 8;
    } else if (wireType === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.nextOffset;
      if (len.value < 0 || offset + len.value > buf.length) {
        throw new Error("Truncated protobuf length-delimited field");
      }
      onField(fieldNumber, 2, buf.subarray(offset, offset + len.value));
      offset += len.value;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) throw new Error("Truncated protobuf 32-bit field");
      onField(fieldNumber, 5, buf.subarray(offset, offset + 4));
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
}

export interface ProfilePropertyInput {
  key: string;
  jsonValue: string;
}

export interface CreateTabRequestInput {
  profileName?: string;
  windowId?: string;
  customProfileProperties?: ProfilePropertyInput[];
  selectTab?: boolean;
}

export interface ClientOriginatedMessageInput {
  id: number;
  listSessionsRequest?: true;
  createTabRequest?: CreateTabRequestInput;
  focusRequest?: true;
}

export function encodeProfileProperty(prop: ProfilePropertyInput): Buffer {
  return Buffer.concat([encodeStringField(1, prop.key), encodeStringField(2, prop.jsonValue)]);
}

export function encodeCreateTabRequest(req: CreateTabRequestInput): Buffer {
  const parts: Buffer[] = [];
  if (req.profileName !== undefined) parts.push(encodeStringField(1, req.profileName));
  if (req.windowId !== undefined) parts.push(encodeStringField(2, req.windowId));
  if (req.customProfileProperties) {
    for (const prop of req.customProfileProperties) {
      parts.push(encodeBytesField(5, encodeProfileProperty(prop)));
    }
  }
  if (req.selectTab !== undefined) parts.push(encodeVarintField(6, req.selectTab ? 1 : 0));
  return Buffer.concat(parts);
}

export function encodeClientOriginatedMessage(msg: ClientOriginatedMessageInput): Buffer {
  const parts: Buffer[] = [encodeVarintField(1, msg.id)];
  if (msg.listSessionsRequest) {
    parts.push(encodeBytesField(106, Buffer.alloc(0)));
  }
  if (msg.createTabRequest) {
    parts.push(encodeBytesField(108, encodeCreateTabRequest(msg.createTabRequest)));
  }
  if (msg.focusRequest) {
    parts.push(encodeBytesField(117, Buffer.alloc(0)));
  }
  return Buffer.concat(parts);
}

export interface DecodedListSessionsWindow {
  windowId: string;
  sessionIds: string[];
}

export interface DecodedCreateTabResponse {
  status: number;
  windowId?: string;
  tabId?: string;
  sessionId?: string;
}

export interface DecodedFocusWindow {
  windowStatus: number;
  windowId: string;
}

export interface DecodedServerOriginatedMessage {
  id?: number;
  error?: string;
  listSessionsResponse?: { windows: DecodedListSessionsWindow[] };
  createTabResponse?: DecodedCreateTabResponse;
  focusResponse?: { windows: DecodedFocusWindow[] };
}

function decodeSessionSummaryId(buf: Buffer): string | undefined {
  let id: string | undefined;
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 2 && Buffer.isBuffer(val)) {
      id = val.toString("utf8");
    }
  });
  return id;
}

function collectSplitTreeSessionIds(buf: Buffer, out: string[]): void {
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 2 && wireType === 2 && Buffer.isBuffer(val)) {
      // SplitTreeLink: 1 = SessionSummary session, 2 = SplitTreeNode node
      iterateProtobufFields(val, (linkField, linkWire, linkVal) => {
        if (linkField === 1 && linkWire === 2 && Buffer.isBuffer(linkVal)) {
          const sid = decodeSessionSummaryId(linkVal);
          if (sid) out.push(sid);
        } else if (linkField === 2 && linkWire === 2 && Buffer.isBuffer(linkVal)) {
          collectSplitTreeSessionIds(linkVal, out);
        }
      });
    }
  });
}

function decodeListSessionsResponse(buf: Buffer): { windows: DecodedListSessionsWindow[] } {
  const windows: DecodedListSessionsWindow[] = [];
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 2 && Buffer.isBuffer(val)) {
      let windowId = "";
      const sessionIds: string[] = [];
      iterateProtobufFields(val, (winField, winWire, winVal) => {
        if (winField === 1 && winWire === 2 && Buffer.isBuffer(winVal)) {
          // Tab: 1 = SplitTreeNode root
          iterateProtobufFields(winVal, (tabField, tabWire, tabVal) => {
            if (tabField === 1 && tabWire === 2 && Buffer.isBuffer(tabVal)) {
              collectSplitTreeSessionIds(tabVal, sessionIds);
            }
          });
        } else if (winField === 2 && winWire === 2 && Buffer.isBuffer(winVal)) {
          windowId = winVal.toString("utf8");
        }
      });
      if (windowId) windows.push({ windowId, sessionIds });
    }
  });
  return { windows };
}

function decodeCreateTabResponse(buf: Buffer): DecodedCreateTabResponse {
  const out: DecodedCreateTabResponse = { status: 0 };
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 0 && typeof val === "number") {
      out.status = val;
    } else if (fieldNumber === 2 && wireType === 2 && Buffer.isBuffer(val)) {
      out.windowId = val.toString("utf8");
    } else if (fieldNumber === 3 && wireType === 2 && Buffer.isBuffer(val)) {
      out.tabId = val.toString("utf8");
    } else if (fieldNumber === 4 && wireType === 2 && Buffer.isBuffer(val)) {
      out.sessionId = val.toString("utf8");
    }
  });
  return out;
}

function decodeFocusResponse(buf: Buffer): { windows: DecodedFocusWindow[] } {
  const windows: DecodedFocusWindow[] = [];
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 2 && Buffer.isBuffer(val)) {
      // FocusChangedNotification: 2 = Window
      iterateProtobufFields(val, (notifField, notifWire, notifVal) => {
        if (notifField === 2 && notifWire === 2 && Buffer.isBuffer(notifVal)) {
          let windowStatus = 0;
          let windowId = "";
          iterateProtobufFields(notifVal, (winField, winWire, winVal) => {
            if (winField === 1 && winWire === 0 && typeof winVal === "number") {
              windowStatus = winVal;
            } else if (winField === 2 && winWire === 2 && Buffer.isBuffer(winVal)) {
              windowId = winVal.toString("utf8");
            }
          });
          if (windowId) windows.push({ windowStatus, windowId });
        }
      });
    }
  });
  return { windows };
}

export function decodeServerOriginatedMessage(buf: Buffer): DecodedServerOriginatedMessage {
  const out: DecodedServerOriginatedMessage = {};
  iterateProtobufFields(buf, (fieldNumber, wireType, val) => {
    if (fieldNumber === 1 && wireType === 0 && typeof val === "number") {
      out.id = val;
    } else if (fieldNumber === 2 && wireType === 2 && Buffer.isBuffer(val)) {
      out.error = val.toString("utf8");
    } else if (fieldNumber === 106 && wireType === 2 && Buffer.isBuffer(val)) {
      out.listSessionsResponse = decodeListSessionsResponse(val);
    } else if (fieldNumber === 108 && wireType === 2 && Buffer.isBuffer(val)) {
      out.createTabResponse = decodeCreateTabResponse(val);
    } else if (fieldNumber === 117 && wireType === 2 && Buffer.isBuffer(val)) {
      out.focusResponse = decodeFocusResponse(val);
    }
  });
  return out;
}

const CREATE_TAB_STATUS_NAMES: Record<number, string> = {
  0: "OK",
  1: "INVALID_PROFILE_NAME",
  2: "INVALID_WINDOW_ID",
  3: "INVALID_TAB_INDEX",
  4: "MISSING_SUBSTITUTION",
};

function matchesItermSessionId(candidate: string, envSessionId: string): boolean {
  const trimmed = envSessionId.trim();
  if (!trimmed) return false;
  const colonIdx = trimmed.indexOf(":");
  const uuid = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
  const candLower = candidate.toLowerCase();
  return candLower === trimmed.toLowerCase() || (uuid.length > 0 && candLower === uuid.toLowerCase());
}

// ── RFC 6455 WebSocket Client over node:net Unix Socket ───────────────────────────────────────────

function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = randomBytes(4);
  mask.copy(frame, headerLen);
  const payloadOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[payloadOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

class ItermUnixWsClient {
  private socket: Socket;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private pending = new Map<
    number,
    {
      resolve: (msg: DecodedServerOriginatedMessage) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;
  private closed = false;

  private constructor(socket: Socket, initialLeftover: Buffer) {
    this.socket = socket;
    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("error", (err) => this.failAll(err));
    this.socket.on("close", () => this.failAll(new Error("iTerm2 API connection closed")));
    if (initialLeftover.length > 0) {
      this.onData(initialLeftover);
    }
  }

  static connect(opts: {
    socketPath: string;
    cookie: string;
    key: string;
    timeoutMs: number;
  }): Promise<ItermUnixWsClient> {
    return new Promise((resolvePromise, reject) => {
      const wsKey = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${wsKey}${WS_GUID}`)
        .digest("base64");

      const cookie = sanitizeHeaderValue(opts.cookie);
      const key = sanitizeHeaderValue(opts.key);
      const socket = createConnection(opts.socketPath);
      let handshakeBuf: Buffer = Buffer.alloc(0);
      let settled = false;

      const timer = setTimeout(() => {
        finishErr(new Error(`iTerm2 API handshake timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);

      const cleanupListeners = () => {
        socket.removeListener("connect", onConnect);
        socket.removeListener("data", onHandshakeData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      };

      const onConnect = () => {
        const req = [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Protocol: api.iterm2.com",
          "Origin: ws://localhost/",
          `x-iterm2-cookie: ${cookie}`,
          `x-iterm2-key: ${key}`,
          "x-iterm2-disable-auth-ui: true",
          `x-iterm2-library-version: ${ITERM_LIBRARY_VERSION}`,
          "x-iterm2-advisory-name: hq2",
          "",
          "",
        ].join("\r\n");
        socket.write(req);
      };

      const onHandshakeData = (chunk: Buffer) => {
        handshakeBuf = handshakeBuf.length === 0 ? chunk : Buffer.concat([handshakeBuf, chunk]);
        const headerEnd = handshakeBuf.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (handshakeBuf.length > 64 * 1024) {
            finishErr(new ItermHandshakeError("iTerm2 API handshake response too large"));
          }
          return;
        }
        const rawHeader = handshakeBuf.subarray(0, headerEnd).toString("utf8");
        const leftover = handshakeBuf.subarray(headerEnd + 4);
        const lines = rawHeader.split("\r\n");
        const statusLine = lines[0] ?? "";
        const statusMatch = /^HTTP\/1\.\d\s+(\d{3})\b/i.exec(statusLine);
        const statusCode = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : undefined;
        if (statusCode !== 101) {
          finishErr(
            new ItermHandshakeError(
              `iTerm2 API rejected WebSocket upgrade (${statusLine.trim() || "invalid response"})`,
              statusCode,
            ),
          );
          return;
        }
        const headers = new Map<string, string>();
        for (let i = 1; i < lines.length; i++) {
          const idx = lines[i]!.indexOf(":");
          if (idx <= 0) continue;
          headers.set(lines[i]!.slice(0, idx).trim().toLowerCase(), lines[i]!.slice(idx + 1).trim());
        }
        const accept = headers.get("sec-websocket-accept");
        if (accept !== expectedAccept) {
          finishErr(new Error("iTerm2 API WebSocket handshake returned invalid Sec-WebSocket-Accept"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        resolvePromise(new ItermUnixWsClient(socket, leftover));
      };

      const onError = (err: Error) => {
        finishErr(new Error(`iTerm2 API socket error: ${err.message}`));
      };

      const onClose = () => {
        finishErr(new Error("iTerm2 API closed connection during handshake"));
      };

      socket.on("connect", onConnect);
      socket.on("data", onHandshakeData);
      socket.on("error", onError);
      socket.on("close", onClose);
    });
  }

  request(
    msgWithoutId: Omit<ClientOriginatedMessageInput, "id">,
    timeoutMs: number,
  ): Promise<DecodedServerOriginatedMessage> {
    if (this.closed) {
      return Promise.reject(new Error("iTerm2 API connection is closed"));
    }
    const id = this.nextId++;
    const payload = encodeClientOriginatedMessage({ ...msgWithoutId, id });
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`iTerm2 API request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.socket.write(encodeMaskedClientFrame(0x2, payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
    } catch {
      // ignore
    }
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.failAll(new Error("iTerm2 API connection closed"));
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private onData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0]!;
      const b1 = this.rxBuf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < offset + 2) return;
        payloadLen = this.rxBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < offset + 8) return;
        const bigLen = this.rxBuf.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          this.failAll(new Error("iTerm2 API frame exceeded maximum size"));
          this.close();
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      if (payloadLen > MAX_WS_FRAME_BYTES) {
        this.failAll(new Error("iTerm2 API frame exceeded maximum size"));
        this.close();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.rxBuf.length < offset + maskLen + payloadLen) return;

      let payload: Buffer;
      if (masked) {
        const mask = this.rxBuf.subarray(offset, offset + 4);
        offset += 4;
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this.rxBuf[offset + i]! ^ mask[i & 3]!;
        }
      } else {
        payload = Buffer.from(this.rxBuf.subarray(offset, offset + payloadLen));
      }
      this.rxBuf = this.rxBuf.subarray(offset + payloadLen);

      if (opcode === 0x9) {
        // Ping -> Pong
        try {
          this.socket.write(encodeMaskedClientFrame(0xa, payload));
        } catch {
          // ignore
        }
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x8) {
        // Close
        this.close();
        return;
      }

      if (opcode !== 0x0) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      } else {
        if (this.fragOpcode === null) continue;
        this.fragChunks.push(payload);
      }

      if (fin) {
        const completeOpcode = this.fragOpcode;
        const message =
          this.fragChunks.length === 1 ? this.fragChunks[0]! : Buffer.concat(this.fragChunks);
        this.fragOpcode = null;
        this.fragChunks = [];
        if (completeOpcode === 0x2) {
          this.onBinaryMessage(message);
        }
      }
    }
  }

  private onBinaryMessage(payload: Buffer): void {
    let decoded: DecodedServerOriginatedMessage;
    try {
      decoded = decodeServerOriginatedMessage(payload);
    } catch {
      return;
    }
    if (typeof decoded.id !== "number") return;
    const entry = this.pending.get(decoded.id);
    if (!entry) return;
    this.pending.delete(decoded.id);
    clearTimeout(entry.timer);
    entry.resolve(decoded);
  }
}

/**
 * Opens local hq2 URLs (`http://127.0.0.1` / `http://localhost`) in a new iTerm2 Web Browser tab.
 * Never throws; always resolves `{ ok: true, ... }` or `{ ok: false, error }` within bounded timeouts.
 */
export class ItermViewer {
  private readonly opts: ItermViewerOptions;

  constructor(opts: ItermViewerOptions = {}) {
    this.opts = opts;
  }

  get platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  async open(url: string): Promise<ItermViewerResult> {
    if (!isLocalViewerUrl(url)) {
      return {
        ok: false,
        error: "iTerm2 browser tab only opens http://127.0.0.1 and http://localhost URLs",
      };
    }
    if (this.platform !== "darwin") {
      return { ok: false, error: "iTerm2 browser tab requires macOS" };
    }

    const env = this.opts.env ?? process.env;
    const timeoutMs = Math.max(50, this.opts.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS);
    const authTimeoutMs = Math.max(50, this.opts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS);
    const socketPath = this.opts.socketPath ?? getDefaultItermSocketPath(env);
    const authCachePath = this.resolveAuthCachePath(env);
    const safeSessionId = sanitizeItermSessionId(env.ITERM_SESSION_ID);

    if (!existsSync(socketPath)) {
      return {
        ok: false,
        error: `iTerm2 Python API socket not found at ${socketPath} (enable Settings → General → Magic → Enable Python API)`,
      };
    }

    let resolvedAuth: { creds: ItermAuthCredentials; source: "opts" | "env" | "cache" | "requested" };
    try {
      resolvedAuth = await this.resolveCredentials(env, authCachePath, authTimeoutMs, safeSessionId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    let creds = resolvedAuth.creds;
    let client: ItermUnixWsClient | null = null;
    try {
      let deadline = Date.now() + timeoutMs;
      const remainingMs = () => Math.max(1, deadline - Date.now());

      try {
        client = await ItermUnixWsClient.connect({
          socketPath,
          cookie: creds.cookie,
          key: creds.key,
          timeoutMs: remainingMs(),
        });
      } catch (connectErr) {
        if (
          connectErr instanceof ItermHandshakeError &&
          connectErr.statusCode === 401 &&
          resolvedAuth.source === "cache"
        ) {
          // Cached cookie expired or was revoked — delete stale cache, request one fresh reusable cookie, and retry once.
          deleteAuthCache(authCachePath);
          const fresh = await this.requestFreshCredentials(authTimeoutMs, safeSessionId);
          creds = fresh;
          writeAuthCacheAtomic(authCachePath, fresh);
          deadline = Date.now() + timeoutMs;
          client = await ItermUnixWsClient.connect({
            socketPath,
            cookie: fresh.cookie,
            key: fresh.key,
            timeoutMs: remainingMs(),
          });
        } else {
          throw connectErr;
        }
      }

      if (resolvedAuth.source === "requested") {
        writeAuthCacheAtomic(authCachePath, creds);
      }

      const targetWindowId = await this.resolveTargetWindowId(client, env, remainingMs);

      const customProfileProperties: ProfilePropertyInput[] = [
        { key: "Custom Command", jsonValue: JSON.stringify("Browser") },
        { key: "Initial URL", jsonValue: JSON.stringify(url) },
      ];

      let createResp = await client.request(
        {
          createTabRequest: {
            ...(this.opts.profileName ? { profileName: this.opts.profileName } : {}),
            ...(targetWindowId ? { windowId: targetWindowId } : {}),
            customProfileProperties,
            selectTab: true,
          },
        },
        remainingMs(),
      );

      if (createResp.error) {
        return { ok: false, error: redactSecrets(`iTerm2 API error: ${createResp.error}`, creds) };
      }

      // If the targeted window closed concurrently (INVALID_WINDOW_ID = 2), retry once without window_id
      if (targetWindowId && createResp.createTabResponse?.status === 2) {
        createResp = await client.request(
          {
            createTabRequest: {
              ...(this.opts.profileName ? { profileName: this.opts.profileName } : {}),
              customProfileProperties,
              selectTab: true,
            },
          },
          remainingMs(),
        );
        if (createResp.error) {
          return { ok: false, error: redactSecrets(`iTerm2 API error: ${createResp.error}`, creds) };
        }
      }

      const tabResp = createResp.createTabResponse;
      if (!tabResp) {
        return { ok: false, error: "iTerm2 API did not return a CreateTabResponse" };
      }
      if (tabResp.status !== 0) {
        const statusName = CREATE_TAB_STATUS_NAMES[tabResp.status] ?? `STATUS_${tabResp.status}`;
        return { ok: false, error: `iTerm2 CreateTab failed (${statusName})` };
      }
      return {
        ok: true,
        ...(tabResp.windowId ? { windowId: tabResp.windowId } : {}),
        ...(tabResp.tabId ? { tabId: tabResp.tabId } : {}),
        ...(tabResp.sessionId ? { sessionId: tabResp.sessionId } : {}),
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), creds);
      this.opts.log?.(`iTerm2 viewer open failed: ${msg}`);
      return { ok: false, error: msg };
    } finally {
      client?.close();
    }
  }

  private resolveAuthCachePath(env: NodeJS.ProcessEnv): string {
    if (this.opts.authCachePath) return this.opts.authCachePath;
    const baseHome = this.opts.hq2Home ?? env.HQ2_HOME?.trim() ?? getHq2Home();
    return join(baseHome, "iterm2-auth.json");
  }

  private async requestFreshCredentials(
    timeoutMs: number,
    sessionId?: string,
  ): Promise<ItermAuthCredentials> {
    const requester = this.opts.requestAuth ?? requestItermAuthViaOsascript;
    return requester(timeoutMs, sessionId);
  }

  private async resolveCredentials(
    env: NodeJS.ProcessEnv,
    authCachePath: string,
    timeoutMs: number,
    sessionId?: string,
  ): Promise<{ creds: ItermAuthCredentials; source: "opts" | "env" | "cache" | "requested" }> {
    if (this.opts.cookie && this.opts.key) {
      return { creds: { cookie: this.opts.cookie, key: this.opts.key }, source: "opts" };
    }
    const envCookie = env.ITERM2_COOKIE?.trim();
    const envKey = env.ITERM2_KEY?.trim();
    if (envCookie && envKey) {
      return { creds: { cookie: envCookie, key: envKey }, source: "env" };
    }
    const cached = readAuthCache(authCachePath);
    if (cached) {
      return { creds: cached, source: "cache" };
    }
    const fresh = await this.requestFreshCredentials(timeoutMs, sessionId);
    return { creds: fresh, source: "requested" };
  }

  private async resolveTargetWindowId(
    client: ItermUnixWsClient,
    env: NodeJS.ProcessEnv,
    remainingMs: () => number,
  ): Promise<string | undefined> {
    const itermSessionId = env.ITERM_SESSION_ID?.trim();
    if (itermSessionId) {
      try {
        const resp = await client.request({ listSessionsRequest: true }, remainingMs());
        const windows = resp.listSessionsResponse?.windows ?? [];
        for (const win of windows) {
          if (win.sessionIds.some((sid) => matchesItermSessionId(sid, itermSessionId))) {
            return win.windowId;
          }
        }
      } catch (err) {
        // If overall timeout expired, propagate so open() fails promptly rather than hanging
        if (remainingMs() <= 1) throw err;
      }
    }

    try {
      const focusResp = await client.request({ focusRequest: true }, remainingMs());
      const focusWindows = focusResp.focusResponse?.windows ?? [];
      const keyWin = focusWindows.find((w) => w.windowStatus === 0);
      if (keyWin) return keyWin.windowId;
      const curWin = focusWindows.find((w) => w.windowStatus === 1);
      if (curWin) return curWin.windowId;
    } catch (err) {
      if (remainingMs() <= 1) throw err;
    }

    return undefined;
  }
}
