import type {
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
} from "../../shared/protocol.js";
import { OPTIMISTIC_ID_PREFIX } from "../BoardView.js";

export interface OptimisticPostEntry {
  tempId: string;
  convId: string;
  channel: string;
  message: BoardMessage;
  pending: boolean;
  confirmedId?: string;
  /** Server IDs already present in this destination before this send started (for 1-to-1 early-echo correlation). */
  baselineServerIds: ReadonlySet<string>;
}

export interface OptimisticReplyEntry {
  tempId: string;
  threadId: string;
  channel: string;
  message: BoardMessage;
  pending: boolean;
  confirmedId?: string;
  /** Server reply IDs already present in this thread before this send started. */
  baselineServerIds: ReadonlySet<string>;
}

export interface UnsettledDecisionRetry {
  threadId: string;
  convId: string;
  label: string;
}

export interface ServerMessageLite {
  id: string;
  text: string;
  isHuman: boolean;
  /** Author handle/label from Board (e.g. `by.handle` or `authorLabel`) for attribution on null receipts (astra 919). */
  authorHandle?: string;
}

const GENERIC_AUTHOR_LABELS = new Set(["human", "you", "unknown"]);

/**
 * Signed-in Board identity used to attribute null-receipt server echoes without guessing from ID shape.
 * Supports either an exact `{ userId, username }` pair (where `userId` is compared byte-for-byte
 * against `BoardAuthStatus.vercelUserId` and `username` case-insensitively against `vercelUser`),
 * or a plain handle/list for backwards compatibility (astra 919, 946; fable 949).
 */
export type VerifiedBoardAuthor =
  | string
  | { userId?: string | null; username?: string | null }
  | readonly (string | null | undefined)[]
  | ReadonlySet<string>
  | null
  | undefined;

/**
 * Normalizes a Board author handle (strips whitespace / leading `@`, lowercases) and rejects
 * empty or generic placeholder labels so unattributed messages cannot impersonate a signed-in user.
 */
export function normalizeAuthorHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!cleaned || GENERIC_AUTHOR_LABELS.has(cleaned)) return null;
  return cleaned;
}

/**
 * Normalizes a case-sensitive Vercel account ID (strips whitespace / leading `@`) and rejects
 * empty or generic placeholder labels.
 */
export function normalizeVerifiedAuthorId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!cleaned || GENERIC_AUTHOR_LABELS.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

export function hasVerifiedBoardAuthor(verified: VerifiedBoardAuthor): boolean {
  if (!verified) return false;
  if (typeof verified === "string") return normalizeAuthorHandle(verified) !== null;
  if (Array.isArray(verified)) return verified.some((v) => normalizeAuthorHandle(v) !== null);
  if (verified instanceof Set) {
    for (const v of verified) {
      if (normalizeAuthorHandle(v) !== null) return true;
    }
    return false;
  }
  const obj = verified as { userId?: string | null; username?: string | null };
  return (
    normalizeVerifiedAuthorId(obj.userId) !== null ||
    normalizeAuthorHandle(obj.username) !== null
  );
}

export function matchesVerifiedBoardAuthor(
  candidateRaw: string | null | undefined,
  verified: VerifiedBoardAuthor,
): boolean {
  if (!verified || !candidateRaw) return false;
  if (typeof verified === "string") {
    const want = normalizeAuthorHandle(verified);
    const cand = normalizeAuthorHandle(candidateRaw);
    return want !== null && cand !== null && cand === want;
  }
  if (Array.isArray(verified)) {
    const cand = normalizeAuthorHandle(candidateRaw);
    if (!cand) return false;
    return verified.some((v) => normalizeAuthorHandle(v) === cand);
  }
  if (verified instanceof Set) {
    const cand = normalizeAuthorHandle(candidateRaw);
    if (!cand) return false;
    for (const v of verified) {
      if (normalizeAuthorHandle(v) === cand) return true;
    }
    return false;
  }
  const obj = verified as { userId?: string | null; username?: string | null };
  const wantId = normalizeVerifiedAuthorId(obj.userId);
  if (wantId !== null) {
    // When an exact account ID is known, never fall back to matching mutable usernames (astra 953).
    const candId = normalizeVerifiedAuthorId(candidateRaw);
    return candId !== null && candId === wantId;
  }
  const wantUser = normalizeAuthorHandle(obj.username);
  if (wantUser !== null) {
    const candUser = normalizeAuthorHandle(candidateRaw);
    return candUser !== null && candUser === wantUser;
  }
  return false;
}

let optimisticIdSeq = 0;

export function nextOptimisticId(): string {
  optimisticIdSeq += 1;
  return `${OPTIMISTIC_ID_PREFIX}${Date.now()}-${optimisticIdSeq}`;
}

export function isHumanBoardMessage(msg: BoardMessage): boolean {
  return !msg.by?.profile;
}

/**
 * Returns the subset of optimistic entries that are NOT yet represented by an independent
 * server message. Performs strict 1-to-1 correlation:
 * - Confirmed entries (`confirmedId`) are hidden iff `serverIds` already contains `confirmedId`
 *   (so stale refreshes never cause `1 -> 0 -> 1` blinks; astra 881 #1).
 * - Still-pending entries are correlated 1-to-1 against newly-appeared human messages
 *   (`!baselineServerIds.has(id)` with matching trimmed text) so early server broadcasts before
 *   the write promise resolves never cause `1 -> 2 -> 1` duplicates, while two intentional
 *   identical sends still produce two rows (astra 881 #1).
 */
export function filterUnmatchedOptimisticEntries<
  T extends {
    message: BoardMessage;
    pending: boolean;
    confirmedId?: string;
    baselineServerIds: ReadonlySet<string>;
  },
>(
  entries: readonly T[],
  serverMessages: readonly ServerMessageLite[],
  reservedServerIds?: ReadonlySet<string>,
  verifiedAuthorHandle?: VerifiedBoardAuthor,
): T[] {
  if (entries.length === 0) return [];
  const serverIds = new Set(serverMessages.map((m) => m.id));
  const checkAuthor = hasVerifiedBoardAuthor(verifiedAuthorHandle);
  const claimedServerIds = new Set<string>();
  // Pre-claim any server IDs already belonging to confirmed entries in this batch so
  // an earlier/later pending entry with identical text can never steal them (astra 893).
  for (const entry of entries) {
    if (entry.confirmedId && serverIds.has(entry.confirmedId)) {
      claimedServerIds.add(entry.confirmedId);
    }
  }
  const kept: T[] = [];

  for (const entry of entries) {
    if (entry.confirmedId) {
      if (serverIds.has(entry.confirmedId)) {
        continue;
      }
      kept.push(entry);
      continue;
    }

    const wantText = entry.message.text.trim();
    const echo = serverMessages.find((m) => {
      if (
        !m.isHuman ||
        claimedServerIds.has(m.id) ||
        reservedServerIds?.has(m.id) ||
        entry.baselineServerIds.has(m.id) ||
        m.text.trim() !== wantText
      ) {
        return false;
      }
      if (checkAuthor) {
        return matchesVerifiedBoardAuthor(m.authorHandle, verifiedAuthorHandle);
      }
      return true;
    });
    if (echo) {
      claimedServerIds.add(echo.id);
      continue;
    }
    kept.push(entry);
  }

  return kept;
}

/**
 * Finds a single unambiguous newly-appeared human server message attributable to the verified
 * signed-in Board author after a missing (`null`) write receipt, excluding baseline IDs and any
 * IDs already reserved by another send's receipt (astra 881 #3, 893 #1, 919, 946).
 *
 * Returns `null` if the signed-in author is unknown, if the candidate's author is unknown or
 * different, or if more than one candidate matches (ambiguous).
 */
export function findServerEchoForEntry(
  entry: { message: BoardMessage; baselineServerIds: ReadonlySet<string> },
  serverMessages: readonly ServerMessageLite[],
  reservedServerIds?: ReadonlySet<string>,
  verifiedAuthorHandle?: VerifiedBoardAuthor,
): ServerMessageLite | null {
  if (!hasVerifiedBoardAuthor(verifiedAuthorHandle)) return null;
  const wantText = entry.message.text.trim();
  const matches = serverMessages.filter(
    (m) =>
      m.isHuman &&
      !reservedServerIds?.has(m.id) &&
      !entry.baselineServerIds.has(m.id) &&
      m.text.trim() === wantText &&
      matchesVerifiedBoardAuthor(m.authorHandle, verifiedAuthorHandle),
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Checks whether an independent server read after a missing (`null`) write receipt contains
 * a single unambiguous matching message from the verified signed-in Board author (astra 881 #3, 893 #1, 919, 946).
 */
export function hasServerEchoForEntry(
  entry: { message: BoardMessage; baselineServerIds: ReadonlySet<string> },
  serverMessages: readonly ServerMessageLite[],
  reservedServerIds?: ReadonlySet<string>,
  verifiedAuthorHandle?: VerifiedBoardAuthor,
): boolean {
  return findServerEchoForEntry(entry, serverMessages, reservedServerIds, verifiedAuthorHandle) !== null;
}

/**
 * Prunes confirmed optimistic posts ONLY once an independent server read (`threads` or
 * `localMessagesByConv`) reflects `confirmedId` (never against self-populated caches).
 */
export function pruneConfirmedOptimisticPosts(
  prev: readonly OptimisticPostEntry[],
  threads: readonly BoardThreadSummary[],
  localMessagesByConv: Record<string, BoardMessage[]>,
): OptimisticPostEntry[] {
  if (prev.length === 0) return prev as OptimisticPostEntry[];
  const serverIds = new Set(threads.map((t) => t.id));
  const filtered = prev.filter((p) => {
    if (!p.confirmedId) return true;
    if (serverIds.has(p.confirmedId)) return false;
    const localList = localMessagesByConv[p.convId];
    if (localList?.some((m) => m.id === p.confirmedId)) return false;
    return true;
  });
  return filtered.length === prev.length ? (prev as OptimisticPostEntry[]) : filtered;
}

/**
 * Prunes confirmed optimistic replies ONLY once an independent server read (`threadCache` or
 * `localMessagesByConv`) reflects `confirmedId`.
 */
export function pruneConfirmedOptimisticReplies(
  prev: Record<string, OptimisticReplyEntry[]>,
  threadCache: Record<string, BoardThread>,
  localMessagesByConv: Record<string, BoardMessage[]>,
): Record<string, OptimisticReplyEntry[]> {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;
  let changed = false;
  const next: Record<string, OptimisticReplyEntry[]> = {};
  for (const tid of keys) {
    const list = prev[tid] ?? [];
    const cachedReplies = threadCache[tid]?.replies;
    const filtered = list.filter((r) => {
      if (!r.confirmedId) return true;
      if (cachedReplies?.some((m) => m.id === r.confirmedId)) return false;
      for (const localMsgs of Object.values(localMessagesByConv)) {
        if (localMsgs.some((m) => m.id === r.confirmedId)) return false;
      }
      return true;
    });
    if (filtered.length !== list.length) changed = true;
    if (filtered.length > 0) next[tid] = filtered;
  }
  return changed ? next : prev;
}

export function extractCreatedMessage(res: unknown): BoardMessage | null {
  if (!res || typeof res !== "object") return null;
  if ("message" in res) {
    const nested = (res as { message?: unknown }).message;
    if (nested && typeof nested === "object" && "id" in nested && typeof (nested as { id?: unknown }).id === "string" && (nested as { id: string }).id) {
      return nested as BoardMessage;
    }
  }
  if ("id" in res && typeof (res as { id?: unknown }).id === "string" && (res as { id: string }).id) {
    return res as BoardMessage;
  }
  return null;
}
