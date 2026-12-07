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
 * Normalizes a Board author handle (strips whitespace / leading `@`, lowercases) and rejects
 * empty or generic placeholder labels so unattributed messages cannot impersonate a signed-in user.
 */
export function normalizeAuthorHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!cleaned || GENERIC_AUTHOR_LABELS.has(cleaned)) return null;
  return cleaned;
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
  verifiedAuthorHandle?: string | null,
): T[] {
  if (entries.length === 0) return [];
  const serverIds = new Set(serverMessages.map((m) => m.id));
  const wantAuthor = normalizeAuthorHandle(verifiedAuthorHandle);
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
      if (wantAuthor !== null) {
        return normalizeAuthorHandle(m.authorHandle) === wantAuthor;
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
 * IDs already reserved by another send's receipt (astra 881 #3, 893 #1, 919).
 *
 * Returns `null` if the signed-in author is unknown, if the candidate's author is unknown or
 * different, or if more than one candidate matches (ambiguous).
 */
export function findServerEchoForEntry(
  entry: { message: BoardMessage; baselineServerIds: ReadonlySet<string> },
  serverMessages: readonly ServerMessageLite[],
  reservedServerIds?: ReadonlySet<string>,
  verifiedAuthorHandle?: string | null,
): ServerMessageLite | null {
  const wantAuthor = normalizeAuthorHandle(verifiedAuthorHandle);
  if (!wantAuthor) return null;
  const wantText = entry.message.text.trim();
  const matches = serverMessages.filter(
    (m) =>
      m.isHuman &&
      !reservedServerIds?.has(m.id) &&
      !entry.baselineServerIds.has(m.id) &&
      m.text.trim() === wantText &&
      normalizeAuthorHandle(m.authorHandle) === wantAuthor,
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Checks whether an independent server read after a missing (`null`) write receipt contains
 * a single unambiguous matching message from the verified signed-in Board author (astra 881 #3, 893 #1, 919).
 */
export function hasServerEchoForEntry(
  entry: { message: BoardMessage; baselineServerIds: ReadonlySet<string> },
  serverMessages: readonly ServerMessageLite[],
  reservedServerIds?: ReadonlySet<string>,
  verifiedAuthorHandle?: string | null,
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
