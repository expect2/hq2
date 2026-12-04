import type { AgentSession, DaemonSnapshot } from "../../shared/protocol.js";

/**
 * One thing that needs the human right now. A session appears at most once (even when it is both
 * `waiting_for_input` and has a pending notification-auth request); the hq2 Assistant forms at most
 * ONE special item — its code-edit / bug-report approval, or (with neither pending) its own question /
 * permission card (`waiting_for_input` or a known pending interaction).
 */
export type AttentionItem =
  | {
      kind: "session";
      sessionId: string;
      session: AgentSession;
      /** Why the session needs the human (notification auth wins when both apply). */
      reason: "waiting" | "notify-auth";
      /** Epoch ms used for "oldest first" ordering (`NaN` when unknown). */
      sinceMs: number;
    }
  | {
      kind: "assistant";
      reason: "code-edit" | "bug-report" | "waiting";
      sinceMs: number;
    };

type AttentionSnapshot = Pick<DaemonSnapshot, "sessions" | "assistant" | "pendingNotificationAuthRequests">;

const toMs = (iso: string | undefined): number => {
  if (!iso) return Number.NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NaN;
};

/**
 * Ordered list of everything needing the human. The Assistant item (if any) comes first, then
 * sessions oldest-waiting first (`lastActivityAt` for waiting sessions, `requestedAt` for
 * notification auth); ties / unknown timestamps keep `sidebarOrder` (session ids in sidebar order),
 * falling back to snapshot order.
 */
export function getAttentionItems(
  snapshot: AttentionSnapshot,
  sidebarOrder?: readonly string[],
  opts: {
    /**
     * The Assistant transcript is known to hold a pending structured interaction (the App passes
     * it when its last Assistant transcript, for the current Assistant session, has one).
     */
    assistantInteractionPending?: boolean;
  } = {},
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const asst = snapshot.assistant;
  const asstConfigured = Boolean(asst?.config?.harness && asst.config.enabled !== false);
  if (asst?.pendingCodeEditRequest) {
    items.push({ kind: "assistant", reason: "code-edit", sinceMs: toMs(asst.pendingCodeEditRequest.requestedAt) });
  } else if (asst?.pendingBugReportRequest) {
    items.push({ kind: "assistant", reason: "bug-report", sinceMs: toMs(asst.pendingBugReportRequest.requestedAt) });
  } else if (
    asstConfigured &&
    asst?.session &&
    (asst.session.status === "waiting_for_input" || opts.assistantInteractionPending)
  ) {
    items.push({ kind: "assistant", reason: "waiting", sinceMs: toMs(asst.session.lastActivityAt) });
  }

  const byId = new Map(snapshot.sessions.map((s) => [s.id, s] as const));
  const sessionItems = new Map<string, Extract<AttentionItem, { kind: "session" }>>();
  for (const r of snapshot.pendingNotificationAuthRequests ?? []) {
    const session = byId.get(r.sessionId);
    if (!session) continue;
    const since = toMs(r.requestedAt);
    const prev = sessionItems.get(session.id);
    if (prev && !(since < prev.sinceMs)) continue;
    sessionItems.set(session.id, { kind: "session", sessionId: session.id, session, reason: "notify-auth", sinceMs: since });
  }
  for (const s of snapshot.sessions) {
    if (s.status !== "waiting_for_input" || sessionItems.has(s.id)) continue;
    sessionItems.set(s.id, { kind: "session", sessionId: s.id, session: s, reason: "waiting", sinceMs: toMs(s.lastActivityAt) });
  }

  const orderIdx = new Map<string, number>();
  (sidebarOrder ?? []).forEach((id, i) => {
    if (!orderIdx.has(id)) orderIdx.set(id, i);
  });
  const snapIdx = new Map(snapshot.sessions.map((s, i) => [s.id, i] as const));
  const rank = (id: string) => orderIdx.get(id) ?? (sidebarOrder ? 1e6 : 0) + (snapIdx.get(id) ?? 0);

  const sorted = [...sessionItems.values()].sort((a, b) => {
    const aKnown = Number.isFinite(a.sinceMs);
    const bKnown = Number.isFinite(b.sinceMs);
    if (aKnown && bKnown && a.sinceMs !== b.sinceMs) return a.sinceMs - b.sinceMs;
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    return rank(a.sessionId) - rank(b.sessionId);
  });
  return [...items, ...sorted];
}

/** Stable key for an attention item (used for cycling). */
export function attentionItemKey(item: AttentionItem): string {
  return item.kind === "assistant" ? "assistant" : `session:${item.sessionId}`;
}
