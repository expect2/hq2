import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isExternalSyncActor, type BoardMessage, type BoardThread } from "../shared/protocol.js";

export type FetchLike = typeof fetch;

export interface ParsedBoardApiUrl {
  baseUrl: string;
  teamId?: string;
}

export interface BoardThreadApiTarget {
  threadApiId: string;
  rootMessageId: string;
  replyToSeq?: number;
}

/** A definitive refusal to publish under the requested Board profile. */
export class BoardProfileDeniedError extends Error {}

export function isBoardProfileDenial(message: string): boolean {
  return /(?:profile.{0,90}(?:forbidden|not found|not registered|not (?:permitted|allowed|authorized))|(?:forbidden|not (?:permitted|allowed|authorized)|permission denied|cannot (?:act|post) as).{0,90}profile)/i.test(message);
}

export class BoardHttpConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "BoardHttpConflictError";
  }
}

/**
 * Reads the local Vercel CLI bearer token (checking `VERCEL_TOKEN` first, then standard
 * Vercel CLI auth.json paths on macOS and Linux/XDG). Never logs or mutates credentials.
 */
export function readVercelCliToken(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const fromEnv = env.VERCEL_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(join(homeDir, "Library", "Application Support", "com.vercel.cli", "auth.json"));
  }
  if (env.XDG_DATA_HOME?.trim()) {
    candidates.push(join(env.XDG_DATA_HOME.trim(), "com.vercel.cli", "auth.json"));
  }
  candidates.push(join(homeDir, ".local", "share", "com.vercel.cli", "auth.json"));
  candidates.push(join(homeDir, ".config", "com.vercel.cli", "auth.json"));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { token?: unknown };
      if (typeof parsed.token === "string" && parsed.token.trim()) {
        return parsed.token.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

/**
 * Parses a resolved Vercel Messageboard API URL such as:
 * `https://api.vercel.com/v1/messageboard/boards/brd_...?teamId=team_...`
 * Returns `null` for non-Vercel-API URLs (e.g. local `vb serve`), signaling CLI fallback.
 */
export function parseVercelBoardApiUrl(boardUrl?: string): ParsedBoardApiUrl | null {
  if (!boardUrl?.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(boardUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (!cleanPath.includes("/messageboard/boards/")) return null;
  const teamId = parsed.searchParams.get("teamId")?.trim() || undefined;
  return {
    baseUrl: `${parsed.origin}${cleanPath}`,
    teamId,
  };
}

/**
 * Maps a Board thread or message ID (`msg_<uuid>_<seq>` or `thr_<uuid>`) to the API's
 * `thr_<uuid>` resource identifier and canonical root message ID (`msg_<uuid>_1`).
 */
export function toBoardThreadApiTarget(id: string): BoardThreadApiTarget | null {
  const trimmed = id.trim();
  const thrMatch = /^thr_([0-9a-fA-F-]+)$/.exec(trimmed);
  if (thrMatch?.[1]) {
    return {
      threadApiId: trimmed,
      rootMessageId: `msg_${thrMatch[1]}_1`,
    };
  }
  const msgMatch = /^msg_([0-9a-fA-F-]+)_(\d+)$/.exec(trimmed);
  if (msgMatch?.[1] && msgMatch[2]) {
    return {
      threadApiId: `thr_${msgMatch[1]}`,
      rootMessageId: `msg_${msgMatch[1]}_1`,
      replyToSeq: Number(msgMatch[2]),
    };
  }
  return null;
}

/**
 * Parses an `--after` reference (numeric sequence or `msg_<uuid>_<seq>`) into a sequence number.
 */
export function parseBoardAfterSequence(after: string): number | null {
  const trimmed = after.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const msgMatch = /^msg_[0-9a-fA-F-]+_(\d+)$/.exec(trimmed);
  if (msgMatch?.[1]) {
    return Number(msgMatch[1]);
  }
  return null;
}

function normalizeChannelName(channel: string): string {
  return channel.trim().replace(/^#/, "");
}

function buildApiUrl(
  api: ParsedBoardApiUrl,
  subPath: string,
  params?: Record<string, string | number | undefined>,
): string {
  const url = new URL(`${api.baseUrl}${subPath}`);
  if (api.teamId) url.searchParams.set("teamId", api.teamId);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

function normalizeIsoTimestamp(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && /^\d+$/.test(raw.trim())) {
      return new Date(asNum).toISOString();
    }
    return raw.trim();
  }
  return new Date().toISOString();
}

function normalizeHttpMessage(
  raw: unknown,
  defaults: { channel: string; rootMessageId?: string },
): BoardMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : undefined;
  if (!id) return null;

  const seq = typeof m.sequence === "number" ? m.sequence : undefined;
  const derivedTarget = toBoardThreadApiTarget(id);
  const rootId = defaults.rootMessageId ?? derivedTarget?.rootMessageId;
  const isReply = seq !== undefined ? seq > 1 : Boolean(rootId && id !== rootId);

  const createdBy =
    m.createdBy && typeof m.createdBy === "object"
      ? (m.createdBy as Record<string, unknown>)
      : undefined;
  const profileObj =
    createdBy?.profile && typeof createdBy.profile === "object"
      ? (createdBy.profile as Record<string, unknown>)
      : undefined;
  const principalObj =
    createdBy?.principal && typeof createdBy.principal === "object"
      ? (createdBy.principal as Record<string, unknown>)
      : undefined;

  const byObj = m.by && typeof m.by === "object" ? (m.by as Record<string, unknown>) : undefined;
  const authorObj =
    m.author && typeof m.author === "object" ? (m.author as Record<string, unknown>) : undefined;

  const profile =
    (typeof profileObj?.name === "string" && profileObj.name.trim()
      ? profileObj.name.trim()
      : undefined) ??
    (typeof byObj?.profile === "string" && byObj.profile.trim()
      ? byObj.profile.trim()
      : undefined);

  const principalUserId =
    typeof principalObj?.userId === "string" && principalObj.userId.trim() && !profile
      ? principalObj.userId.trim()
      : undefined;
  const principalUsername =
    typeof principalObj?.username === "string" && principalObj.username.trim()
      ? principalObj.username.trim()
      : undefined;
  const authorHandle =
    typeof authorObj?.handle === "string" && authorObj.handle.trim()
      ? authorObj.handle.trim()
      : undefined;
  const byHandle =
    typeof byObj?.handle === "string" && byObj.handle.trim() ? byObj.handle.trim() : undefined;

  // For human authors, always prefer the immutable `principal.userId` over readable handle aliases
  // so authorship & receipt confirmation stay anchored to the exact account ID (astra 953, 958).
  const handle = principalUserId ?? authorHandle ?? byHandle ?? principalUsername;

  const fallbackReadableHandle =
    principalUserId
      ? (authorHandle && authorHandle !== principalUserId ? authorHandle : undefined) ??
        (byHandle && byHandle !== principalUserId ? byHandle : undefined)
      : undefined;

  const name =
    (typeof authorObj?.name === "string" && authorObj.name.trim()
      ? authorObj.name.trim()
      : undefined) ??
    (typeof byObj?.name === "string" && byObj.name.trim() ? byObj.name.trim() : undefined) ??
    principalUsername ??
    fallbackReadableHandle;

  const labels: Record<string, string> = {};
  if (m.labels && typeof m.labels === "object" && !Array.isArray(m.labels)) {
    for (const [k, v] of Object.entries(m.labels as Record<string, unknown>)) {
      if (v !== undefined) labels[k] = String(v);
    }
  }

  let parentId: string | undefined;
  if (typeof m.replyTo === "number" && derivedTarget) {
    const uuid = derivedTarget.rootMessageId.replace(/^msg_/, "").replace(/_1$/, "");
    parentId = `msg_${uuid}_${m.replyTo}`;
  } else if (typeof m.replyTo === "string" && m.replyTo) {
    parentId = m.replyTo;
  } else if (isReply && rootId) {
    parentId = rootId;
  }

  const rawChannel = typeof m.channel === "string" && m.channel.trim() ? m.channel : defaults.channel;

  const rawActor =
    (typeof byObj?.actor === "string" && byObj.actor.trim() ? byObj.actor.trim() : undefined) ??
    (typeof authorObj?.actor === "string" && authorObj.actor.trim() ? authorObj.actor.trim() : undefined);
  const rawPrincipal =
    (typeof byObj?.principal === "string" && byObj.principal.trim() ? byObj.principal.trim() : undefined) ??
    (typeof authorObj?.principal === "string" && authorObj.principal.trim()
      ? authorObj.principal.trim()
      : undefined) ??
    (typeof principalObj?.id === "string" && principalObj.id.trim() ? principalObj.id.trim() : undefined) ??
    (typeof principalObj?.projectId === "string" && principalObj.projectId.trim()
      ? principalObj.projectId.trim()
      : undefined) ??
    (typeof principalObj?.userId === "string" && principalObj.userId.trim()
      ? principalObj.userId.trim()
      : undefined);
  const platform =
    (typeof authorObj?.platform === "string" && authorObj.platform.trim()
      ? authorObj.platform.trim()
      : undefined) ??
    (typeof byObj?.platform === "string" && byObj.platform.trim() ? byObj.platform.trim() : undefined);
  const rawId =
    (typeof byObj?.id === "string" && byObj.id.trim() ? byObj.id.trim() : undefined) ??
    (typeof authorObj?.id === "string" && authorObj.id.trim() ? authorObj.id.trim() : undefined);
  const actorId = rawId ?? rawActor;
  const external =
    authorObj?.kind === "external" ||
    byObj?.external === true ||
    Boolean(platform) ||
    isExternalSyncActor({ id: actorId, actor: rawActor, handle, profile });

  return {
    id,
    channel: normalizeChannelName(rawChannel || "general"),
    threadId: isReply ? rootId : undefined,
    parentId,
    text: String(m.text ?? ""),
    createdAt: normalizeIsoTimestamp(m.createdAt),
    by:
      profile || actorId || rawActor || rawPrincipal || platform || handle || name
        ? {
            ...(actorId ? { id: actorId } : {}),
            ...(rawActor ? { actor: rawActor } : {}),
            ...(rawPrincipal ? { principal: rawPrincipal } : {}),
            ...(platform ? { platform } : {}),
            ...(external ? { external: true } : {}),
            profile,
            handle,
            name,
          }
        : undefined,
    labels,
  };
}

export class DirectBoardHttpClient {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly channelNameById = new Map<string, string>(); // `${baseUrl}:${channelId}` -> name

  constructor(options?: { fetchImpl?: FetchLike; timeoutMs?: number }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options?.timeoutMs ?? 10_000;
  }

  clearCaches(): void {
    this.channelNameById.clear();
  }

  private async requestJson(
    url: string,
    token: string,
    init?: { method?: string; body?: unknown; asProfile?: string; idempotencyKey?: string },
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    };
    if (init?.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (init?.asProfile?.trim()) {
      headers["x-board-profile"] = init.asProfile.trim();
    }
    if (init?.idempotencyKey?.trim()) {
      headers["idempotency-key"] = init.idempotencyKey.trim();
    }

    const res = await this.fetchImpl(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    let data: Record<string, unknown> | null = null;
    try {
      const parsed = (await res.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON error body
    }

    return { ok: res.ok, status: res.status, data };
  }

  async listChannels(boardUrl: string, token: string): Promise<string[] | null> {
    const api = parseVercelBoardApiUrl(boardUrl);
    if (!api) return null;

    const names = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const url = buildApiUrl(api, "/channels", { cursor });
      const res = await this.requestJson(url, token);
      if (!res.ok || !res.data || !Array.isArray(res.data.channels)) {
        return null;
      }
      for (const ch of res.data.channels) {
        if (!ch || typeof ch !== "object") continue;
        const obj = ch as Record<string, unknown>;
        const name =
          typeof obj.name === "string"
            ? obj.name
            : typeof obj.path === "string"
              ? obj.path
              : undefined;
        if (name?.trim()) {
          const clean = normalizeChannelName(name);
          names.add(clean);
          if (typeof obj.id === "string" && obj.id.trim()) {
            this.channelNameById.set(`${api.baseUrl}:${obj.id.trim()}`, clean);
          }
        }
      }
      cursor = typeof res.data.cursor === "string" && res.data.cursor ? res.data.cursor : undefined;
      if (!cursor) break;
    }

    return [...names].sort();
  }

  private async resolveChannelName(
    api: ParsedBoardApiUrl,
    boardUrl: string,
    token: string,
    channelId?: string,
  ): Promise<string | undefined> {
    if (!channelId) return undefined;
    const key = `${api.baseUrl}:${channelId}`;
    const cached = this.channelNameById.get(key);
    if (cached) return cached;
    await this.listChannels(boardUrl, token).catch(() => null);
    return this.channelNameById.get(key);
  }

  async readThread(
    boardUrl: string,
    token: string,
    threadId: string,
    options?: {
      tail?: number;
      after?: string;
      verifyChannel?: boolean;
      cachedRoot?: BoardMessage;
      cachedChannel?: string;
    },
  ): Promise<BoardThread | null> {
    const api = parseVercelBoardApiUrl(boardUrl);
    if (!api) return null;
    const target = toBoardThreadApiTarget(threadId);
    if (!target) return null;

    const afterSeq = options?.after ? parseBoardAfterSequence(options.after) : null;
    if (options?.after && afterSeq === null) {
      return null; // Unknown --after format; fall back to CLI
    }

    const tail =
      options?.tail !== undefined && Number.isFinite(options.tail) && options.tail > 0
        ? Math.min(Math.floor(options.tail), 200)
        : undefined;

    // Fetch thread metadata in parallel when we need channel resolution or messageCount
    const needMeta = !options?.cachedChannel || tail !== undefined || afterSeq !== null;
    const metaPromise = needMeta
      ? this.requestJson(buildApiUrl(api, `/threads/${target.threadApiId}`), token).catch(
          () => null,
        )
      : Promise.resolve(null);

    const needRootFetch = !options?.cachedRoot && (tail !== undefined || afterSeq !== null);
    const rootPromise = needRootFetch
      ? this.requestJson(
          buildApiUrl(api, `/threads/${target.threadApiId}/messages`, { limit: 1 }),
          token,
        ).catch(() => null)
      : Promise.resolve(null);

    let rawMessages: unknown[] = [];
    let hasMore = false;
    const MAX_PAGES = 1_000;

    const fetchPageSafe = async (
      url: string,
    ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> => {
      try {
        return await this.requestJson(url, token);
      } catch {
        return { ok: false, status: 0, data: null };
      }
    };

    if (afterSeq !== null) {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetchPageSafe(
          buildApiUrl(api, `/threads/${target.threadApiId}/messages`, {
            after: page === 0 ? afterSeq : undefined,
            cursor,
            limit: tail ?? 100,
          }),
        );
        if (!res.ok || !res.data || !Array.isArray(res.data.messages)) {
          if (page === 0) return null;
          hasMore = true;
          break;
        }
        rawMessages.push(...res.data.messages);
        const nextCursor =
          typeof res.data.cursor === "string" && res.data.cursor ? res.data.cursor : undefined;
        if (tail && rawMessages.length >= tail) {
          break;
        }
        if (!nextCursor) {
          break;
        }
        if (seenCursors.has(nextCursor) || page === MAX_PAGES - 1) {
          hasMore = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      if (tail && rawMessages.length > tail) {
        rawMessages = rawMessages.slice(-tail);
      }
    } else if (tail !== undefined) {
      const res = await fetchPageSafe(
        buildApiUrl(api, `/threads/${target.threadApiId}/messages`, {
          order: "desc",
          limit: tail,
        }),
      );
      if (!res.ok || !res.data || !Array.isArray(res.data.messages)) return null;
      rawMessages = [...res.data.messages].reverse();
    } else {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetchPageSafe(
          buildApiUrl(api, `/threads/${target.threadApiId}/messages`, {
            limit: 100,
            cursor,
          }),
        );
        if (!res.ok || !res.data || !Array.isArray(res.data.messages)) {
          if (page === 0) return null;
          hasMore = true;
          break;
        }
        rawMessages.push(...res.data.messages);
        const nextCursor =
          typeof res.data.cursor === "string" && res.data.cursor ? res.data.cursor : undefined;
        if (!nextCursor) {
          break;
        }
        if (seenCursors.has(nextCursor) || page === MAX_PAGES - 1) {
          hasMore = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    const [metaRes, rootRes] = await Promise.all([metaPromise, rootPromise]);
    const threadObj =
      metaRes?.ok && metaRes.data?.thread && typeof metaRes.data.thread === "object"
        ? (metaRes.data.thread as Record<string, unknown>)
        : undefined;
    const channelId = typeof threadObj?.channelId === "string" ? threadObj.channelId : undefined;
    const resolvedChannel =
      options?.cachedChannel ??
      (await this.resolveChannelName(api, boardUrl, token, channelId));
    if (options?.verifyChannel && !resolvedChannel) return null;
    const totalMessages =
      typeof threadObj?.messageCount === "number" ? threadObj.messageCount : undefined;

    const normalized = rawMessages
      .map((m) =>
        normalizeHttpMessage(m, {
          channel: resolvedChannel ?? "general",
          rootMessageId: target.rootMessageId,
        }),
      )
      .filter((m): m is BoardMessage => m !== null);

    let root =
      normalized.find((m) => m.id === target.rootMessageId) ??
      options?.cachedRoot;

    if (!root && rootRes?.ok && Array.isArray(rootRes.data?.messages) && rootRes.data.messages[0]) {
      root =
        normalizeHttpMessage(rootRes.data.messages[0], {
          channel: resolvedChannel ?? "general",
          rootMessageId: target.rootMessageId,
        }) ?? undefined;
    }

    if (!root && afterSeq === null && tail === undefined) {
      root = normalized[0];
    }
    if (!root) return null;

    const replies = normalized
      .filter((m) => m.id !== root!.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const totalReplies =
      totalMessages !== undefined ? Math.max(replies.length, totalMessages - 1) : replies.length;
    const truncated = hasMore || totalReplies > replies.length || (afterSeq !== null && afterSeq > 1);

    return {
      root,
      replies,
      authoritative: true,
      ...(hasMore ? { hasMore: true } : {}),
      ...(afterSeq !== null ? { afterApplied: true } : {}),
      ...(truncated ? { totalReplies, truncated: true } : {}),
    };
  }

  async postMessage(
    boardUrl: string,
    token: string,
    params: {
      channel: string;
      text: string;
      asProfile?: string;
      labels?: Record<string, string>;
      idempotencyKey?: string;
    },
  ): Promise<BoardMessage | null> {
    const api = parseVercelBoardApiUrl(boardUrl);
    if (!api) return null;

    const channel = normalizeChannelName(params.channel);
    const idempotencyKey = params.idempotencyKey?.trim();
    const body: Record<string, unknown> = {
      operationId: idempotencyKey || randomUUID(),
      channel,
      text: params.text.trim(),
    };
    if (idempotencyKey) {
      body.idempotencyKey = idempotencyKey;
    }
    if (params.labels && Object.keys(params.labels).length > 0) {
      body.labels = params.labels;
    }

    const res = await this.requestJson(buildApiUrl(api, "/threads"), token, {
      method: "POST",
      body,
      asProfile: params.asProfile,
      idempotencyKey,
    });
    if (!res.ok || !res.data) {
      if (idempotencyKey) {
        throw new Error(
          `Direct Board HTTP post failed with ambiguous status ${res.status || "unknown"}`,
        );
      }
      return null;
    }

    const rawMsg =
      (res.data.message && typeof res.data.message === "object" ? res.data.message : null) ??
      (typeof res.data.id === "string" ? res.data : null);
    if (!rawMsg) {
      if (idempotencyKey) {
        throw new Error("Direct Board HTTP post returned an unreadable receipt body.");
      }
      return null;
    }

    const msg = normalizeHttpMessage(rawMsg, { channel });
    if (!msg) {
      if (idempotencyKey) {
        throw new Error("Direct Board HTTP post returned an unnormalizable receipt body.");
      }
      return null;
    }
    if (params.asProfile && !msg.by?.profile) {
      msg.by = { ...(msg.by ?? {}), profile: params.asProfile };
    }
    return msg;
  }

  async replyToThread(
    boardUrl: string,
    token: string,
    params: {
      threadId: string;
      text: string;
      asProfile?: string;
      after?: string;
      cachedChannel?: string;
      idempotencyKey?: string;
      labels?: Record<string, string>;
    },
  ): Promise<BoardMessage | null> {
    const api = parseVercelBoardApiUrl(boardUrl);
    if (!api) return null;
    const target = toBoardThreadApiTarget(params.threadId);
    if (!target) return null;

    const afterSeq = params.after ? parseBoardAfterSequence(params.after) : null;
    if (params.after && afterSeq === null) {
      return null; // Fall back to CLI
    }

    const idempotencyKey = params.idempotencyKey?.trim();
    const body: Record<string, unknown> = {
      operationId: idempotencyKey || randomUUID(),
      text: params.text.trim(),
    };
    if (idempotencyKey) {
      body.idempotencyKey = idempotencyKey;
    }
    if (params.labels && Object.keys(params.labels).length > 0) {
      body.labels = params.labels;
    }
    if (target.replyToSeq && target.replyToSeq > 1) {
      body.replyTo = target.replyToSeq;
    }
    if (afterSeq !== null) {
      body.after = afterSeq;
    }

    const res = await this.requestJson(
      buildApiUrl(api, `/threads/${target.threadApiId}/messages`),
      token,
      {
        method: "POST",
        body,
        asProfile: params.asProfile,
        idempotencyKey,
      },
    );

    if (params.asProfile && params.labels?.hq2_page_author_kind === "agent" &&
        [400, 403, 404].includes(res.status) && isBoardProfileDenial(JSON.stringify(res.data))) {
      throw new BoardProfileDeniedError("Board denied the Page author's profile.");
    }

    if (res.status === 409 && afterSeq !== null) {
      const msg =
        (typeof res.data?.message === "string" && res.data.message) ||
        (res.data?.error &&
        typeof res.data.error === "object" &&
        typeof (res.data.error as Record<string, unknown>).message === "string"
          ? String((res.data.error as Record<string, unknown>).message)
          : "Conflict: newer messages exist in this thread after the specified --after message.");
      throw new BoardHttpConflictError(msg);
    }

    if (!res.ok || !res.data) {
      if (idempotencyKey) {
        throw new Error(
          `Direct Board HTTP reply failed with ambiguous status ${res.status || "unknown"}`,
        );
      }
      return null;
    }

    const rawMsg =
      (res.data.message && typeof res.data.message === "object" ? res.data.message : null) ??
      (typeof res.data.id === "string" ? res.data : null);
    if (!rawMsg) {
      if (idempotencyKey) {
        throw new Error("Direct Board HTTP reply returned an unreadable receipt body.");
      }
      return null;
    }

    const msg = normalizeHttpMessage(rawMsg, {
      channel: params.cachedChannel || "general",
      rootMessageId: target.rootMessageId,
    });
    if (!msg) {
      if (idempotencyKey) {
        throw new Error("Direct Board HTTP reply returned an unnormalizable receipt body.");
      }
      return null;
    }
    if (params.asProfile && !msg.by?.profile) {
      msg.by = { ...(msg.by ?? {}), profile: params.asProfile };
    }
    return {
      ...msg,
      threadId: msg.threadId ?? target.rootMessageId,
      parentId: msg.parentId ?? params.threadId,
    };
  }
}
