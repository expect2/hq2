import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { runPageCodeMode, type PageCodeModeOptions } from "./codemode.js";
import { PageAuthorityStore } from "./store.js";
import {
  type PageActor,
  type PageApplyOp,
  type PageBackupBundle,
  type PageReadRequest,
  type StandingTeamAdmission,
  type ThreadBinding,
  PageAuthorityError,
} from "./types.js";

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024; // 16 MB (allows up to 10 MB base64 assets)
export const AUTHORITY_LOCK_FILENAME = "authority.lock.json";
export const AUTHORITY_CLAIM_FILENAME = "authority.claim.json";
export const AUTHORITY_RECLAIM_LOCK_FILENAME = "authority.reclaim.lock";
export const OPERATOR_AUTH_FILENAME = "operator-auth.json";

export interface AuthorityLockInfo {
  pid: number;
  claimId?: string;
  url: string;
  wsUrl: string;
  serviceToken: string;
  startedAt: string;
}

interface AuthorityClaimRecord {
  pid: number;
  claimId: string;
  startedAt: string;
}

export interface ExclusiveAuthorityClaim {
  claimId: string;
  claimPath: string;
  dataDir: string;
  release: () => void;
}

const activeServersByDataDir = new Set<string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Atomically claims exclusive single-writer ownership of `dataDir` using POSIX `O_CREAT | O_EXCL`
 * (`openSync(..., "wx", 0o600)`), strictly BEFORE binding/listening or running offline restore.
 *
 * - Never check-then-write: concurrent processes racing on a fresh directory yield strictly ONE winner.
 * - If an existing claim belongs to a live PID (or is freshly created mid-write), fails closed with
 *   `409 authority_already_running`.
 * - If an existing claim belongs to a genuinely dead PID (ESRCH), reclaims atomically under a
 *   serialized `O_EXCL` reclaim lock so concurrent recoverers still yield strictly ONE winner.
 */
export function acquireExclusiveAuthorityClaim(dataDir: string): ExclusiveAuthorityClaim {
  const resolvedDir = resolve(dataDir);
  mkdirSync(resolvedDir, { recursive: true });
  if (activeServersByDataDir.has(resolvedDir)) {
    throw new PageAuthorityError(
      "authority_already_running",
      `A PageAuthorityServer is already running on ${resolvedDir}.`,
      409,
    );
  }

  const claimPath = join(resolvedDir, AUTHORITY_CLAIM_FILENAME);
  const reclaimLockPath = join(resolvedDir, AUTHORITY_RECLAIM_LOCK_FILENAME);
  const lockPath = join(resolvedDir, AUTHORITY_LOCK_FILENAME);
  const claimId = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    claimId,
    startedAt: new Date().toISOString(),
  } satisfies AuthorityClaimRecord);

  const tryCreateClaimExclusive = (): boolean => {
    let fd: number | null = null;
    try {
      fd = openSync(claimPath, "wx", 0o600);
      writeSync(fd, payload, 0, "utf8");
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };

  if (!tryCreateClaimExclusive()) {
    // Another claim file already exists — inspect whether its owner PID is genuinely dead
    let existing: Partial<AuthorityClaimRecord> | null = null;
    let fileAgeMs = 0;
    try {
      const st = statSync(claimPath);
      fileAgeMs = Date.now() - st.mtimeMs;
      const raw = readFileSync(claimPath, "utf8").trim();
      if (raw) {
        existing = JSON.parse(raw) as Partial<AuthorityClaimRecord>;
      }
    } catch {
      // File may have been unlinked or is mid-write by another starter; fail closed!
      throw new PageAuthorityError(
        "authority_already_running",
        `Another PageAuthorityServer is starting or running on ${resolvedDir}.`,
        409,
      );
    }

    // Fresh empty/partial claim (< 5s old) -> another process JUST won O_EXCL and is writing its PID
    if (!existing || typeof existing.pid !== "number") {
      if (fileAgeMs < 5_000) {
        throw new PageAuthorityError(
          "authority_already_running",
          `Another PageAuthorityServer is starting on ${resolvedDir}.`,
          409,
        );
      }
    } else if (isPidAlive(existing.pid)) {
      throw new PageAuthorityError(
        "authority_already_running",
        `Another PageAuthorityServer (pid ${existing.pid}) already owns ${resolvedDir}.`,
        409,
      );
    }

    // Owner PID is genuinely dead (ESRCH) -> serialize stale recovery with O_EXCL reclaim lock
    let reclaimFd: number | null = null;
    try {
      reclaimFd = openSync(reclaimLockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // Reclaim stale reclaim lock only if older than 10s
        let staleReclaim = false;
        try {
          if (Date.now() - statSync(reclaimLockPath).mtimeMs > 10_000) {
            unlinkSync(reclaimLockPath);
            staleReclaim = true;
          }
        } catch {
          // ignore
        }
        if (staleReclaim) {
          try {
            reclaimFd = openSync(reclaimLockPath, "wx", 0o600);
          } catch {
            // lost race
          }
        }
        if (reclaimFd === null) {
          throw new PageAuthorityError(
            "authority_already_running",
            `Another process is currently reclaiming ownership of ${resolvedDir}.`,
            409,
          );
        }
      } else {
        throw err;
      }
    }

    try {
      // Re-verify inside reclaim lock that claimPath still belongs to a dead PID
      let current: Partial<AuthorityClaimRecord> | null = null;
      try {
        const raw = readFileSync(claimPath, "utf8").trim();
        if (raw) current = JSON.parse(raw) as Partial<AuthorityClaimRecord>;
      } catch {
        current = null;
      }
      if (current && typeof current.pid === "number" && isPidAlive(current.pid)) {
        throw new PageAuthorityError(
          "authority_already_running",
          `Another PageAuthorityServer (pid ${current.pid}) owns ${resolvedDir}.`,
          409,
        );
      }
      try {
        if (existsSync(claimPath)) unlinkSync(claimPath);
      } catch {
        // ignore
      }
      // Also clear stale authority.lock.json if its PID is dead
      try {
        if (existsSync(lockPath)) {
          const lockRaw = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<AuthorityLockInfo>;
          if (typeof lockRaw.pid !== "number" || !isPidAlive(lockRaw.pid)) {
            unlinkSync(lockPath);
          }
        }
      } catch {
        // ignore
      }
      if (!tryCreateClaimExclusive()) {
        throw new PageAuthorityError(
          "authority_already_running",
          `Lost exclusive authority claim race on ${resolvedDir}.`,
          409,
        );
      }
    } finally {
      try {
        closeSync(reclaimFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(reclaimLockPath);
      } catch {
        // ignore
      }
    }
  }

  activeServersByDataDir.add(resolvedDir);
  let released = false;
  return {
    claimId,
    claimPath,
    dataDir: resolvedDir,
    release: () => {
      if (released) return;
      released = true;
      activeServersByDataDir.delete(resolvedDir);
      try {
        if (existsSync(claimPath)) {
          const cur = JSON.parse(readFileSync(claimPath, "utf8")) as Partial<AuthorityClaimRecord>;
          if (cur.claimId === claimId) {
            unlinkSync(claimPath);
          }
        }
      } catch {
        // ignore
      }
    },
  };
}

function writeSecretJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
  renameSync(tmp, filePath);
}

export function readActiveAuthorityClaim(dataDir: string): AuthorityClaimRecord | null {
  const claimPath = join(resolve(dataDir), AUTHORITY_CLAIM_FILENAME);
  if (!existsSync(claimPath)) return null;
  try {
    const st = statSync(claimPath);
    const ageMs = Date.now() - st.mtimeMs;
    const raw = readFileSync(claimPath, "utf8").trim();
    if (!raw) {
      return ageMs < 5_000
        ? { pid: -1, claimId: "starting", startedAt: new Date(st.mtimeMs).toISOString() }
        : null;
    }
    const parsed = JSON.parse(raw) as Partial<AuthorityClaimRecord>;
    if (typeof parsed.pid === "number" && isPidAlive(parsed.pid)) {
      return {
        pid: parsed.pid,
        claimId: typeof parsed.claimId === "string" ? parsed.claimId : "unknown",
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : new Date(st.mtimeMs).toISOString(),
      };
    }
    if (ageMs < 5_000 && typeof parsed.pid !== "number") {
      return { pid: -1, claimId: "starting", startedAt: new Date(st.mtimeMs).toISOString() };
    }
    return null;
  } catch {
    return null;
  }
}

export function readLiveAuthorityLock(dataDir: string): AuthorityLockInfo | null {
  const lockPath = join(resolve(dataDir), AUTHORITY_LOCK_FILENAME);
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<AuthorityLockInfo>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.url !== "string" ||
      !parsed.url ||
      typeof parsed.serviceToken !== "string" ||
      !parsed.serviceToken
    ) {
      return null;
    }
    if (!isPidAlive(parsed.pid)) {
      return null;
    }
    return parsed as AuthorityLockInfo;
  } catch {
    return null;
  }
}

export function readOrCreateOperatorSecret(dataDir: string): string {
  const dir = resolve(dataDir);
  mkdirSync(dir, { recursive: true });
  const authPath = join(dir, OPERATOR_AUTH_FILENAME);
  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, "utf8")) as { operatorSecret?: string };
      if (typeof parsed.operatorSecret === "string" && parsed.operatorSecret.length >= 32) {
        return parsed.operatorSecret;
      }
    } catch {
      // recreate below
    }
  }
  const secret = randomBytes(32).toString("hex");
  writeSecretJsonAtomic(authPath, { operatorSecret: secret, createdAt: new Date().toISOString() });
  return secret;
}

/**
 * If a live single-writer `PageAuthorityServer` holds `authority.lock.json` for `dataDir`,
 * forwards a daemon/MCP/CLI operation to it over `POST /api/service/rpc` using its `0o600` serviceToken.
 */
export async function forwardToLiveAuthority<T>(
  dataDir: string,
  method: string,
  actor: PageActor | null,
  params: Record<string, unknown>,
): Promise<{ forwarded: true; result: T } | { forwarded: false }> {
  const lock = readLiveAuthorityLock(dataDir);
  if (!lock) {
    // A66@4 RESTORE_OWNER: Honor an active exclusive authority.claim.json (e.g. offline restore-backup
    // or starting room) even when no HTTP endpoint is published in authority.lock.json!
    const claim = readActiveAuthorityClaim(dataDir);
    if (claim) {
      throw new PageAuthorityError(
        "authority_busy",
        `Page Authority directory is currently owned by an exclusive operation (pid ${claim.pid}); retry once it finishes.`,
        503,
      );
    }
    return { forwarded: false };
  }

  let resp: Response;
  try {
    resp = await fetch(`${lock.url.replace(/\/$/, "")}/api/service/rpc`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lock.serviceToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method, actor, params }),
    });
  } catch (err) {
    // A66@2 ROOM_DISCONNECT: NEVER fall back to local store while a live room owns authority.lock.json!
    if (isPidAlive(lock.pid)) {
      throw new PageAuthorityError(
        "authority_unreachable",
        `Live Page Authority (pid ${lock.pid}) is temporarily unreachable: ${err instanceof Error ? err.message : String(err)}`,
        503,
      );
    }
    return { forwarded: false };
  }

  const text = await resp.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { code: "internal_error", message: text } };
  }
  if (!resp.ok) {
    const errObj = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> } })
      ?.error;
    throw new PageAuthorityError(
      errObj?.code ?? "authority_rpc_error",
      errObj?.message ?? `Page authority returned HTTP ${resp.status}`,
      resp.status,
      errObj?.details,
    );
  }
  return { forwarded: true, result: (parsed as { result: T }).result };
}

export interface PageAuthorityServerOptions {
  store: PageAuthorityStore;
  host?: string;
  port?: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  publicUrl?: string;
  codeModeOptions?: PageCodeModeOptions;
  /** Optional operational log callback (never receives page content, prompts, or tokens). */
  log?: (entry: { event: string; pageId?: string; actorId?: string; outcome: string }) => void;
}

interface AuthSessionRecord {
  token: string;
  tokenBuf: Buffer;
  actor: PageActor;
  createdAt: number;
}

interface RoomClient {
  ws: WebSocket;
  pageId: string;
  actor: PageActor;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const t = auth.slice("Bearer ".length).trim();
    if (t) return t;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.hq2_page_session) return cookies.hq2_page_session;
  const qToken = url.searchParams.get("token");
  if (qToken && qToken.trim()) return qToken.trim();
  return null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new PageAuthorityError("payload_too_large", "Request body exceeds maximum size.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err));
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PageAuthorityError("invalid_json", "Request body must be a JSON object.", 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof PageAuthorityError) throw err;
    throw new PageAuthorityError("invalid_json", "Invalid JSON body.", 400);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

/**
 * Standalone Living Pages HTTP + WebSocket Authority Server.
 *
 * Exposes ONLY the Page origin (`/p/:pageId`, `/api/pages/*`, `/api/invites/*`, `/api/auth/*`, `/api/service/rpc`, `/ws/pages/:pageId`).
 * Enforces an exclusive single-writer lock (`authority.lock.json`, mode `0600`) per `dataDir`.
 * Never exposes `hq2d` RPC or `/a/` artifacts.
 */
export class PageAuthorityServer {
  readonly store: PageAuthorityStore;
  private server: HttpServer | HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private readonly host: string;
  private readonly requestedPort: number;
  private boundPort: number | null = null;
  private readonly tlsEnabled: boolean;
  private readonly tlsCertPath?: string;
  private readonly tlsKeyPath?: string;
  private readonly publicUrl?: string;
  private readonly codeModeOptions?: PageCodeModeOptions;
  private readonly logFn?: PageAuthorityServerOptions["log"];

  private readonly resolvedDataDir: string;
  private readonly lockPath: string;
  private claim: ExclusiveAuthorityClaim | null = null;
  private serviceToken: string | null = null;
  private operatorSecret: string | null = null;
  private readonly authSessions = new Map<string, AuthSessionRecord>();
  private readonly roomClients = new Map<string, Set<RoomClient>>();
  private unsubRevoked: (() => void) | null = null;
  private unsubEvents: (() => void) | null = null;

  constructor(options: PageAuthorityServerOptions) {
    this.store = options.store;
    this.resolvedDataDir = resolve(options.store.dataDir);
    this.lockPath = join(this.resolvedDataDir, AUTHORITY_LOCK_FILENAME);
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.tlsCertPath = options.tlsCertPath;
    this.tlsKeyPath = options.tlsKeyPath;
    this.tlsEnabled = Boolean(options.tlsCertPath && options.tlsKeyPath);
    this.publicUrl = options.publicUrl;
    this.codeModeOptions = options.codeModeOptions;
    this.logFn = options.log;
  }

  getPort(): number | null {
    return this.boundPort;
  }

  getBaseUrl(): string | null {
    if (this.publicUrl) return this.publicUrl.replace(/\/$/, "");
    if (this.boundPort === null) return null;
    const scheme = this.tlsEnabled ? "https" : "http";
    const displayHost = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return `${scheme}://${displayHost}:${this.boundPort}`;
  }

  getWsBaseUrl(): string | null {
    const base = this.getBaseUrl();
    if (!base) return null;
    return base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  }

  /** Issues a per-person human or per-session agent Bearer/cookie token. */
  issueSessionToken(actor: PageActor): string {
    if (actor.sessionKind === "work") {
      throw new PageAuthorityError(
        "work_helper_forbidden",
        "Refused to issue Living Pages token for ephemeral work session.",
        403,
      );
    }
    const token = randomBytes(32).toString("hex");
    this.authSessions.set(token, {
      token,
      tokenBuf: Buffer.from(token, "utf8"),
      actor: structuredClone(actor),
      createdAt: Date.now(),
    });
    return token;
  }

  revokeToken(token: string): void {
    this.authSessions.delete(token);
  }

  revokeTokensForActor(actorId: string): void {
    for (const [tok, rec] of this.authSessions.entries()) {
      if (rec.actor.actorId === actorId) {
        this.authSessions.delete(tok);
      }
    }
  }

  private resolveActor(token: string | null): PageActor | null {
    if (!token) return null;
    const buf = Buffer.from(token, "utf8");
    let matched: AuthSessionRecord | null = null;
    for (const rec of this.authSessions.values()) {
      if (buf.length === rec.tokenBuf.length && timingSafeEqual(buf, rec.tokenBuf)) {
        matched = rec;
      }
    }
    if (!matched) return null;
    if (matched.actor.sessionKind === "work") return null;
    return matched.actor;
  }

  private isServiceToken(token: string | null): boolean {
    if (!token || !this.serviceToken) return false;
    return constantTimeEquals(token, this.serviceToken);
  }

  async start(): Promise<{ port: number; url: string; wsUrl: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: this.getBaseUrl()!, wsUrl: this.getWsBaseUrl()! };
    }

    // A66@2: Atomically claim exclusive single-writer ownership via POSIX O_CREAT|O_EXCL BEFORE listening!
    const claim = acquireExclusiveAuthorityClaim(this.resolvedDataDir);
    this.claim = claim;
    this.operatorSecret = readOrCreateOperatorSecret(this.resolvedDataDir);

    const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttp(req, res);
    };

    const srv: HttpServer | HttpsServer = this.tlsEnabled
      ? createHttpsServer(
          {
            cert: readFileSync(this.tlsCertPath!),
            key: readFileSync(this.tlsKeyPath!),
          },
          requestHandler,
        )
      : createHttpServer(requestHandler);

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    srv.on("upgrade", (req, socket, head) => {
      this.handleWsUpgrade(req, socket, head);
    });

    this.unsubRevoked = this.store.onMemberRevoked((pageId, actorId) => {
      this.disconnectRevokedMember(pageId, actorId);
    });

    this.unsubEvents = this.store.onPageEvent((pageId, event) => {
      this.broadcastRoom(pageId, {
        type: "room_event",
        pageId,
        eventType: event.type,
        seq: event.seq,
        docGeneration: event.docGeneration,
        ...(event.payload !== undefined ? { payload: event.payload } : {}),
      });
    });

    try {
      await new Promise<void>((resolvePromise, reject) => {
        srv.once("error", reject);
        srv.listen(this.requestedPort, this.host, () => {
          const addr = srv.address() as AddressInfo | null;
          if (!addr || typeof addr.port !== "number") {
            reject(new Error("PageAuthorityServer failed to bind port."));
            return;
          }
          this.server = srv;
          this.boundPort = addr.port;
          resolvePromise();
        });
      });

      this.serviceToken = randomBytes(32).toString("hex");
      const lockInfo: AuthorityLockInfo = {
        pid: process.pid,
        claimId: claim.claimId,
        url: this.getBaseUrl()!,
        wsUrl: this.getWsBaseUrl()!,
        serviceToken: this.serviceToken,
        startedAt: new Date().toISOString(),
      };
      writeSecretJsonAtomic(this.lockPath, lockInfo);
    } catch (err) {
      claim.release();
      this.claim = null;
      this.unsubRevoked?.();
      this.unsubRevoked = null;
      this.unsubEvents?.();
      this.unsubEvents = null;
      throw err;
    }

    return { port: this.boundPort!, url: this.getBaseUrl()!, wsUrl: this.getWsBaseUrl()! };
  }

  async close(): Promise<void> {
    this.unsubRevoked?.();
    this.unsubRevoked = null;
    this.unsubEvents?.();
    this.unsubEvents = null;

    // Release authority.lock.json and exclusive claim ONLY if we still own them
    if (this.serviceToken && existsSync(this.lockPath)) {
      try {
        const cur = JSON.parse(readFileSync(this.lockPath, "utf8")) as Partial<AuthorityLockInfo>;
        if (cur.serviceToken === this.serviceToken) {
          unlinkSync(this.lockPath);
        }
      } catch {
        // ignore
      }
    }
    this.serviceToken = null;
    this.claim?.release();
    this.claim = null;

    for (const clients of this.roomClients.values()) {
      for (const client of clients) {
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    this.roomClients.clear();

    if (this.wss) {
      await new Promise<void>((resolvePromise) => this.wss!.close(() => resolvePromise()));
      this.wss = null;
    }

    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()));
  }

  private disconnectRevokedMember(pageId: string, actorId: string): void {
    const clients = this.roomClients.get(pageId);
    if (!clients) return;
    for (const client of Array.from(clients)) {
      if (client.actor.actorId === actorId) {
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify({ type: "access_revoked", pageId }));
          }
          client.ws.close(4403, "access_revoked");
        } catch {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
        clients.delete(client);
      }
    }
  }

  private broadcastRoom(pageId: string, payload: unknown, exclude?: RoomClient): void {
    const clients = this.roomClients.get(pageId);
    if (!clients) return;
    const text = JSON.stringify(payload);
    for (const client of clients) {
      if (client === exclude) continue;
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.send(text);
        } catch {
          // ignore broken pipe
        }
      }
    }
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/ws\/pages\/([^/]+)$/.exec(url.pathname);
    if (!m || !this.wss) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const pageId = decodeURIComponent(m[1]!);
    const token = extractToken(req, url);
    const actor = this.resolveActor(token);
    if (!actor) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    let yjsInit: { update: Uint8Array; docGeneration: number; seq: number };
    try {
      yjsInit = this.store.getYjsState(actor, pageId);
    } catch {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const client: RoomClient = { ws, pageId, actor };
      let set = this.roomClients.get(pageId);
      if (!set) {
        set = new Set();
        this.roomClients.set(pageId, set);
      }
      set.add(client);

      ws.send(
        JSON.stringify({
          type: "sync_init",
          pageId,
          seq: yjsInit.seq,
          docGeneration: yjsInit.docGeneration,
          yjsUpdateBase64: Buffer.from(yjsInit.update).toString("base64"),
        }),
      );

      ws.on("message", async (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "presence") {
          try {
            this.store.pageRead(actor, {
              pageId,
              includeBlocks: false,
              includeProposals: false,
              includeComments: false,
              includeAsks: false,
            });
          } catch {
            this.disconnectRevokedMember(pageId, actor.actorId);
            return;
          }
          this.broadcastRoom(
            pageId,
            {
              type: "presence",
              pageId,
              actorId: actor.actorId,
              handle: actor.handle,
              state: msg.state ?? {},
            },
            client,
          );
          return;
        }
        if (msg.type === "yjs_update") {
          try {
            const updateBase64 = typeof msg.updateBase64 === "string" ? msg.updateBase64 : "";
            const baseDocGeneration =
              typeof msg.baseDocGeneration === "number" ? msg.baseDocGeneration : 0;
            const opId = typeof msg.opId === "string" ? msg.opId : undefined;
            const res = await this.store.applyHumanYjsUpdate(actor, {
              pageId,
              update: new Uint8Array(Buffer.from(updateBase64, "base64")),
              baseDocGeneration,
              opId,
            });
            // A66@2 LIVE_CONFLICT: Distribute the room's authoritative committed Yjs update
            // (including merged cell.conflicts) to BOTH the sender (yjs_ack) AND all other replicas (yjs_broadcast)!
            const authoritativeUpdateBase64 = Buffer.from(res.committedUpdate).toString("base64");
            ws.send(
              JSON.stringify({
                type: "yjs_ack",
                pageId: res.pageId,
                seq: res.seq,
                docGeneration: res.docGeneration,
                changedBlockIds: res.changedBlockIds,
                ...(res.deduplicated ? { deduplicated: true } : {}),
                updateBase64: authoritativeUpdateBase64,
              }),
            );
            this.broadcastRoom(
              pageId,
              {
                type: "yjs_broadcast",
                pageId,
                updateBase64: authoritativeUpdateBase64,
                seq: res.seq,
                docGeneration: res.docGeneration,
                actorId: actor.actorId,
              },
              client,
            );
          } catch (err) {
            const code = err instanceof PageAuthorityError ? err.code : "yjs_error";
            const message = err instanceof Error ? err.message : String(err);
            const details = err instanceof PageAuthorityError ? err.details : undefined;
            ws.send(JSON.stringify({ type: "yjs_rejected", code, message, ...(details ?? {}) }));
            if (code === "access_denied") {
              ws.close(4403, "access_revoked");
            }
          }
        }
      });

      ws.on("close", () => {
        const room = this.roomClients.get(pageId);
        room?.delete(client);
        if (room && room.size === 0) this.roomClients.delete(pageId);
      });
    });
  }

  private async handleServiceRpc(body: Record<string, unknown>): Promise<unknown> {
    const method = String(body.method ?? "");
    const actor = body.actor as PageActor | null;
    const p = (body.params && typeof body.params === "object" ? body.params : {}) as Record<string, unknown>;

    switch (method) {
      case "page.read":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.pageRead(actor, p as unknown as PageReadRequest);
      case "page.apply":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.pageApply(actor, {
          ...(typeof p.pageId === "string" ? { pageId: p.pageId } : {}),
          ...(p.threadBinding && typeof p.threadBinding === "object"
            ? { threadBinding: p.threadBinding as ThreadBinding }
            : {}),
          opId: String(p.opId ?? ""),
          ops: Array.isArray(p.ops) ? (p.ops as PageApplyOp[]) : [],
          ...(typeof p.requesterId === "string" ? { requesterId: p.requesterId } : {}),
        });
      case "page.run":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return runPageCodeMode(
          this.store,
          actor,
          {
            ...(typeof p.pageId === "string" ? { pageId: p.pageId } : {}),
            ...(p.threadBinding && typeof p.threadBinding === "object"
              ? { threadBinding: p.threadBinding as ThreadBinding }
              : {}),
            opId: String(p.opId ?? ""),
            code: String(p.code ?? ""),
            ...(p.input !== undefined ? { input: p.input } : {}),
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
          },
          this.codeModeOptions,
        );
      case "page.list":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.listPages(actor, {
          workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : undefined,
          includeArchived: p.includeArchived === true,
        });
      case "page.createPrivate":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.createPrivatePage(actor, {
          workspaceId: String(p.workspaceId ?? "default"),
          title: String(p.title ?? "Untitled page"),
        });
      case "page.resolveThread":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.resolveThreadPage(actor, p.threadBinding as ThreadBinding);
      case "page.invite":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.createInvite(actor, String(p.pageId ?? ""), {
          invitedUserId: String(p.invitedUserId ?? ""),
          invitedHandle: String(p.invitedHandle ?? ""),
          role: p.role === "viewer" ? "viewer" : "editor",
          ttlMs: typeof p.ttlMs === "number" ? p.ttlMs : undefined,
        });
      case "page.admitAgent":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.admitAgent(actor, String(p.pageId ?? ""), {
          actorId: String(p.actorId ?? ""),
          handle: String(p.handle ?? ""),
          harness: String(p.harness ?? ""),
          supportsIsolation: p.supportsIsolation as boolean | undefined,
          isolatedSessionId: typeof p.isolatedSessionId === "string" ? p.isolatedSessionId : undefined,
          hasBroaderAudience: p.hasBroaderAudience === true,
        });
      case "page.removeMember":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        await this.store.removeMember(actor, String(p.pageId ?? ""), String(p.targetActorId ?? ""));
        return { ok: true };
      case "page.decide":
        if (!actor) throw new PageAuthorityError("unauthorized", "Actor required.", 401);
        return this.store.decideProposal(actor, String(p.pageId ?? ""), {
          proposalId: String(p.proposalId ?? ""),
          decision: p.decision === "decline" ? "decline" : "keep",
          decisionOpId: String(p.decisionOpId ?? ""),
        });
      case "page.setStandingAdmission":
        this.store.setStandingTeamAdmission(p.admission as StandingTeamAdmission);
        return { ok: true };
      case "page.backup":
        return this.store.createBackup();
      case "page.restoreBackup":
        return this.store.restoreBackup(p.bundle as PageBackupBundle);
      default:
        throw new PageAuthorityError("unknown_method", `Unknown service RPC method "${method}".`, 400);
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const path = url.pathname;

    try {
      // Strictly reject non-Page routes (e.g. /a/ artifacts or /rpc)
      if (
        !path.startsWith("/p/") &&
        !path.startsWith("/api/pages") &&
        !path.startsWith("/api/invites") &&
        !path.startsWith("/api/auth") &&
        path !== "/api/service/rpc"
      ) {
        sendJson(res, 404, { error: { code: "not_found", message: "Route not found on Page origin." } });
        return;
      }

      // Internal single-writer daemon/MCP/CLI service endpoint (strictly serviceToken-authenticated)
      if (method === "POST" && path === "/api/service/rpc") {
        const token = extractToken(req, url);
        if (!this.isServiceToken(token)) {
          throw new PageAuthorityError("unauthorized", "Valid service token required.", 401);
        }
        const body = await readJsonBody(req);
        const result = await this.handleServiceRpc(body);
        sendJson(res, 200, { result });
        return;
      }

      // Supported operator sign-in entry point: POST /api/auth/operator
      if (method === "POST" && path === "/api/auth/operator") {
        const body = await readJsonBody(req);
        const headerToken = extractToken(req, url);
        const presentedSecret = typeof body.operatorSecret === "string" ? body.operatorSecret : "";
        const authorized =
          this.isServiceToken(headerToken) ||
          Boolean(this.operatorSecret && presentedSecret && constantTimeEquals(presentedSecret, this.operatorSecret));
        if (!authorized) {
          throw new PageAuthorityError("unauthorized", "Invalid operator sign-in credentials.", 401);
        }
        const handle =
          typeof body.handle === "string" && body.handle.trim() ? body.handle.trim() : "operator";
        const actorId =
          typeof body.actorId === "string" && body.actorId.trim()
            ? body.actorId.trim()
            : `human:${handle}`;
        const displayName =
          typeof body.displayName === "string" && body.displayName.trim()
            ? body.displayName.trim()
            : handle;
        const actor: PageActor = { actorId, kind: "human", handle, displayName };
        const token = this.issueSessionToken(actor);
        sendJson(
          res,
          200,
          { token, actor },
          {
            "Set-Cookie": `hq2_page_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`,
          },
        );
        return;
      }

      const requireActor = (): PageActor => {
        const token = extractToken(req, url);
        const actor = this.resolveActor(token);
        if (!actor) {
          throw new PageAuthorityError("unauthorized", "Authentication required.", 401);
        }
        return actor;
      };

      // GET /api/auth/me
      if (method === "GET" && path === "/api/auth/me") {
        const actor = requireActor();
        sendJson(res, 200, { actor });
        return;
      }

      // POST /api/pages/standing-admission (supported operator/human entry point)
      if (method === "POST" && path === "/api/pages/standing-admission") {
        const actor = requireActor();
        if (actor.kind !== "human") {
          throw new PageAuthorityError("forbidden", "Human operator access required.", 403);
        }
        const body = await readJsonBody(req);
        const admission = body.admission as StandingTeamAdmission | undefined;
        if (!admission?.teamId || !admission.workspaceId || !admission.designatedHumanOwner?.actorId) {
          throw new PageAuthorityError("invalid_request", "Valid standing team admission required.", 400);
        }
        this.store.setStandingTeamAdmission({
          ...admission,
          grantedBy: actor.actorId,
          grantedAt: admission.grantedAt || new Date().toISOString(),
        });
        sendJson(res, 200, { ok: true, teamId: admission.teamId });
        return;
      }

      // Minimal Slice 1 top-level HTML shell: GET /p/:pageId
      const htmlMatch = /^\/p\/([^/]+)$/.exec(path);
      if (method === "GET" && htmlMatch) {
        const pageId = decodeURIComponent(htmlMatch[1]!);
        const actor = requireActor();
        const page = this.store.pageRead(actor, { pageId, includeBlocks: false });
        const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(page.title)} · hq2 Living Page</title>
</head>
<body data-page-id="${escapeHtml(page.pageId)}" data-doc-generation="${page.docGeneration}">
  <main id="living-page-root">
    <h1>${escapeHtml(page.title)}</h1>
    <p>Living Page Authority Slice 1 shell · seq ${page.seq}</p>
  </main>
</body>
</html>`;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html, "utf8"),
          "Content-Security-Policy": "default-src 'self'; script-src 'none'; object-src 'none'",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // POST /api/invites/:token/redeem
      const redeemMatch = /^\/api\/invites\/([^/]+)\/redeem$/.exec(path);
      if (method === "POST" && redeemMatch) {
        const actor = requireActor();
        const inviteToken = decodeURIComponent(redeemMatch[1]!);
        const result = await this.store.redeemInvite(actor, inviteToken);
        sendJson(res, 200, result);
        return;
      }

      // GET /api/pages
      if (method === "GET" && path === "/api/pages") {
        const actor = requireActor();
        const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
        const pages = this.store.listPages(actor, { workspaceId });
        sendJson(res, 200, { pages });
        return;
      }

      // POST /api/pages (create standalone private page)
      if (method === "POST" && path === "/api/pages") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const page = await this.store.createPrivatePage(actor, {
          workspaceId: String(body.workspaceId ?? "default"),
          title: String(body.title ?? "Untitled page"),
          initialBlocks: Array.isArray(body.initialBlocks) ? (body.initialBlocks as never[]) : undefined,
        });
        sendJson(res, 201, page);
        return;
      }

      // POST /api/pages/resolve-thread
      if (method === "POST" && path === "/api/pages/resolve-thread") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const binding = body.threadBinding as ThreadBinding | undefined;
        if (!binding?.workspaceId || !binding.source || !binding.threadId) {
          throw new PageAuthorityError("invalid_request", "threadBinding is required.", 400);
        }
        const resolved = this.store.resolveThreadPage(actor, binding);
        sendJson(res, 200, resolved);
        return;
      }

      // POST /api/pages/apply (supports threadBinding lazy materialization)
      if (method === "POST" && path === "/api/pages/apply") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const receipt = await this.store.pageApply(actor, {
          pageId: typeof body.pageId === "string" ? body.pageId : undefined,
          threadBinding: body.threadBinding as ThreadBinding | undefined,
          opId: String(body.opId ?? ""),
          ops: Array.isArray(body.ops) ? (body.ops as PageApplyOp[]) : [],
          requesterId: typeof body.requesterId === "string" ? body.requesterId : undefined,
        });
        sendJson(res, 200, receipt);
        return;
      }

      // POST /api/pages/run (Level 2 Code Mode)
      if (method === "POST" && path === "/api/pages/run") {
        const actor = requireActor();
        const body = await readJsonBody(req);
        const result = await runPageCodeMode(
          this.store,
          actor,
          {
            pageId: typeof body.pageId === "string" ? body.pageId : undefined,
            threadBinding: body.threadBinding as ThreadBinding | undefined,
            opId: String(body.opId ?? ""),
            code: String(body.code ?? ""),
            ...(body.input !== undefined ? { input: body.input } : {}),
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          },
          this.codeModeOptions,
        );
        sendJson(res, 200, result);
        return;
      }

      // Page-scoped routes: /api/pages/:pageId/...
      const pageMatch = /^\/api\/pages\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (pageMatch) {
        const actor = requireActor();
        const pageId = decodeURIComponent(pageMatch[1]!);
        const sub = pageMatch[2] ?? "";

        if (method === "GET" && sub === "") {
          const sinceSeqRaw = url.searchParams.get("sinceSeq");
          const tableId = url.searchParams.get("tableId") ?? undefined;
          const result = this.store.pageRead(actor, {
            pageId,
            tableId,
            sinceSeq: sinceSeqRaw !== null ? Number(sinceSeqRaw) : undefined,
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "read") {
          const body = await readJsonBody(req);
          const result = this.store.pageRead(actor, {
            pageId,
            includeBlocks: body.includeBlocks as boolean | undefined,
            blockIds: Array.isArray(body.blockIds) ? (body.blockIds as string[]) : undefined,
            tableId: typeof body.tableId === "string" ? body.tableId : undefined,
            rowIds: Array.isArray(body.rowIds) ? (body.rowIds as string[]) : undefined,
            includeProposals: body.includeProposals as boolean | undefined,
            includeComments: body.includeComments as boolean | undefined,
            includeAsks: body.includeAsks as boolean | undefined,
            sinceSeq: typeof body.sinceSeq === "number" ? body.sinceSeq : undefined,
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "POST" && sub === "apply") {
          const body = await readJsonBody(req);
          const receipt = await this.store.pageApply(actor, {
            pageId,
            opId: String(body.opId ?? ""),
            ops: Array.isArray(body.ops) ? (body.ops as PageApplyOp[]) : [],
            requesterId: typeof body.requesterId === "string" ? body.requesterId : undefined,
          });
          sendJson(res, 200, receipt);
          return;
        }

        if (method === "POST" && sub === "run") {
          const body = await readJsonBody(req);
          const result = await runPageCodeMode(
            this.store,
            actor,
            {
              pageId,
              opId: String(body.opId ?? ""),
              code: String(body.code ?? ""),
              ...(body.input !== undefined ? { input: body.input } : {}),
              timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            },
            this.codeModeOptions,
          );
          sendJson(res, 200, result);
          return;
        }

        if (method === "GET" && sub === "yjs") {
          const yjs = this.store.getYjsState(actor, pageId);
          sendJson(res, 200, {
            pageId,
            seq: yjs.seq,
            docGeneration: yjs.docGeneration,
            updateBase64: Buffer.from(yjs.update).toString("base64"),
          });
          return;
        }

        if (method === "POST" && sub === "yjs") {
          const body = await readJsonBody(req);
          const resYjs = await this.store.applyHumanYjsUpdate(actor, {
            pageId,
            update: new Uint8Array(Buffer.from(String(body.updateBase64 ?? ""), "base64")),
            baseDocGeneration: Number(body.baseDocGeneration ?? 0),
            opId: typeof body.opId === "string" ? body.opId : undefined,
          });
          sendJson(res, 200, resYjs);
          return;
        }

        if (method === "POST" && sub === "mutate") {
          const body = await readJsonBody(req);
          const out = await this.store.humanMutateBlocks(actor, {
            pageId,
            opId: typeof body.opId === "string" ? body.opId : undefined,
            title: typeof body.title === "string" ? body.title : undefined,
            addBlocks: Array.isArray(body.addBlocks) ? (body.addBlocks as never[]) : undefined,
            updateBlocks: Array.isArray(body.updateBlocks) ? (body.updateBlocks as never[]) : undefined,
            moveBlock: body.moveBlock as never,
            deleteBlockIds: Array.isArray(body.deleteBlockIds) ? (body.deleteBlockIds as string[]) : undefined,
          });
          sendJson(res, 200, out);
          return;
        }

        const decideMatch = /^proposals\/([^/]+)\/decide$/.exec(sub);
        if (method === "POST" && decideMatch) {
          const proposalId = decodeURIComponent(decideMatch[1]!);
          const body = await readJsonBody(req);
          const out = await this.store.decideProposal(actor, pageId, {
            proposalId,
            decision: body.decision === "decline" ? "decline" : "keep",
            decisionOpId: String(body.decisionOpId ?? ""),
            itemIds: Array.isArray(body.itemIds) ? (body.itemIds as string[]) : undefined,
            expectedDraftVersion:
              typeof body.expectedDraftVersion === "number" ? body.expectedDraftVersion : undefined,
            insertAfterBlockId: body.insertAfterBlockId as string | null | undefined,
          });
          sendJson(res, 200, out);
          return;
        }

        if (method === "POST" && sub === "invites") {
          const body = await readJsonBody(req);
          const invite = await this.store.createInvite(actor, pageId, {
            invitedUserId: String(body.invitedUserId ?? ""),
            invitedHandle: String(body.invitedHandle ?? ""),
            role: body.role === "viewer" ? "viewer" : "editor",
            ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
          });
          sendJson(res, 201, invite);
          return;
        }

        const revokeInvMatch = /^invites\/([^/]+)$/.exec(sub);
        if (method === "DELETE" && revokeInvMatch) {
          await this.store.revokeInvite(actor, pageId, decodeURIComponent(revokeInvMatch[1]!));
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && sub === "members/agent") {
          const body = await readJsonBody(req);
          const member = await this.store.admitAgent(actor, pageId, {
            actorId: String(body.actorId ?? ""),
            handle: String(body.handle ?? ""),
            displayName: typeof body.displayName === "string" ? body.displayName : undefined,
            harness: String(body.harness ?? ""),
            supportsIsolation: body.supportsIsolation as boolean | undefined,
            isolatedSessionId:
              typeof body.isolatedSessionId === "string" ? body.isolatedSessionId : undefined,
            hasBroaderAudience: body.hasBroaderAudience === true,
          });
          sendJson(res, 201, member);
          return;
        }

        const removeMemberMatch = /^members\/([^/]+)$/.exec(sub);
        if (method === "DELETE" && removeMemberMatch) {
          await this.store.removeMember(actor, pageId, decodeURIComponent(removeMemberMatch[1]!));
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "GET" && sub === "changes") {
          sendJson(res, 200, this.store.getChanges(actor, pageId));
          return;
        }

        if (method === "POST" && sub === "changes/seen") {
          const body = await readJsonBody(req);
          const out = await this.store.markSeen(actor, pageId, Number(body.upToSeq ?? 0));
          sendJson(res, 200, out);
          return;
        }

        if (method === "GET" && sub === "revisions") {
          sendJson(res, 200, { revisions: this.store.listRevisions(actor, pageId) });
          return;
        }

        if (method === "POST" && sub === "revisions/milestone") {
          const body = await readJsonBody(req);
          const rev = await this.store.saveMilestone(actor, pageId, {
            name: String(body.name ?? ""),
            summary: typeof body.summary === "string" ? body.summary : undefined,
          });
          sendJson(res, 201, rev);
          return;
        }

        if (method === "POST" && sub === "revisions/restore") {
          const body = await readJsonBody(req);
          const out = await this.store.restoreRevision(actor, pageId, {
            targetRevisionId: String(body.targetRevisionId ?? ""),
            expectedHeadSeq: Number(body.expectedHeadSeq ?? 0),
            opId: String(body.opId ?? ""),
          });
          sendJson(res, 200, out);
          return;
        }

        const revGetMatch = /^revisions\/([^/]+)$/.exec(sub);
        if (method === "GET" && revGetMatch) {
          const rev = this.store.getRevision(actor, pageId, decodeURIComponent(revGetMatch[1]!));
          sendJson(res, 200, rev);
          return;
        }

        if (method === "POST" && sub === "assets") {
          const body = await readJsonBody(req);
          const bytes = Buffer.from(String(body.bytesBase64 ?? ""), "base64");
          const meta = await this.store.storeAsset(actor, pageId, {
            bytes,
            mimeType: String(body.mimeType ?? ""),
            width: typeof body.width === "number" ? body.width : undefined,
            height: typeof body.height === "number" ? body.height : undefined,
          });
          sendJson(res, 201, meta);
          return;
        }

        const assetMatch = /^assets\/([a-f0-9]{64})$/i.exec(sub);
        if (method === "GET" && assetMatch) {
          const hash = assetMatch[1]!;
          const { meta, bytes } = this.store.readAsset(actor, pageId, hash);
          res.writeHead(200, {
            "Content-Type": meta.mimeType,
            "Content-Length": bytes.length,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(bytes);
          return;
        }

        if (method === "GET" && sub === "export/markdown") {
          sendJson(res, 200, this.store.exportMarkdown(actor, pageId));
          return;
        }
      }

      sendJson(res, 404, { error: { code: "not_found", message: "Endpoint not found." } });
    } catch (err) {
      if (err instanceof PageAuthorityError) {
        this.logFn?.({ event: "http.error", outcome: err.code });
        sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      this.logFn?.({ event: "http.error", outcome: "internal_error" });
      sendJson(res, 500, {
        error: {
          code: "internal_error",
          message: err instanceof Error ? err.message : "Internal server error",
        },
      });
    }
  }
}
