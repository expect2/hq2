import * as Y from "yjs";
import type {
  PageApplyReceipt,
  PageAskTask,
  PageAssetMeta,
  PageCommentThread,
  PageDecisionResult,
  PageInvite,
  PageReadResult,
  PageRevision,
  RestoreRevisionResult,
  TableData,
} from "../types.js";
import type { ConnectionState, TablePastePatch } from "./table-helpers.js";

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(""));
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "X-HQ2-Page-Request": "1",
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  const resp = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers,
  });
  const text = await resp.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { message: text } };
  }
  if (!resp.ok) {
    const err = (parsed as { error?: { code?: string; message?: string } })?.error;
    throw new Error(err?.message ?? `HTTP ${resp.status}`);
  }
  return parsed as T;
}

export const pageApi = {
  read: (pageId: string) =>
    apiFetch<PageReadResult>(`/api/pages/${encodeURIComponent(pageId)}/read`, {
      method: "POST",
      body: JSON.stringify({
        includeBlocks: true,
        includeProposals: true,
        includeComments: true,
        includeAsks: true,
      }),
    }),
  decideProposal: (
    pageId: string,
    proposalId: string,
    decision: "keep" | "decline",
    decisionOpId = `dec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
  ) =>
    apiFetch<PageDecisionResult>(
      `/api/pages/${encodeURIComponent(pageId)}/proposals/${encodeURIComponent(proposalId)}/decide`,
      {
        method: "POST",
        body: JSON.stringify({ decision, decisionOpId }),
      },
    ),
  createAsk: (
    pageId: string,
    payload: {
      recipientIds: string[];
      instruction: string;
      blockId?: string;
      quotedText?: string;
      tableId?: string;
      targetRowIds?: string[];
    },
  ) =>
    apiFetch<PageApplyReceipt>(`/api/pages/${encodeURIComponent(pageId)}/asks`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  retryTask: (pageId: string, taskId: string) =>
    apiFetch<{ task: PageAskTask }>(
      `/api/pages/${encodeURIComponent(pageId)}/tasks/${encodeURIComponent(taskId)}/retry`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  cancelTask: (pageId: string, taskId: string) =>
    apiFetch<{ task: PageAskTask }>(
      `/api/pages/${encodeURIComponent(pageId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  addComment: async (
    pageId: string,
    payload: { commentThreadId?: string; blockId?: string; quotedText?: string; text: string },
  ) => {
    const receipt = await apiFetch<PageApplyReceipt>(`/api/pages/${encodeURIComponent(pageId)}/apply`, {
      method: "POST",
      body: JSON.stringify({
        opId: `cmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        ops: [{ op: "comment", key: "c1", ...payload }],
      }),
    });
    const result = receipt.results[0];
    if (result?.status !== "delivered" || !result.commentId) {
      throw new Error(result?.reason ?? "The Page could not save this comment.");
    }
    return receipt;
  },
  resolveComment: (pageId: string, threadId: string) =>
    apiFetch<{ thread: PageCommentThread }>(
      `/api/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(threadId)}/resolve`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  reopenComment: (pageId: string, threadId: string) =>
    apiFetch<{ thread: PageCommentThread }>(
      `/api/pages/${encodeURIComponent(pageId)}/comments/${encodeURIComponent(threadId)}/reopen`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  reorderTableRows: (pageId: string, tableId: string, rowOrder: string[]) =>
    apiFetch<{ rowOrder: string[]; seq: number }>(
      `/api/pages/${encodeURIComponent(pageId)}/tables/${encodeURIComponent(tableId)}/reorder`,
      { method: "POST", body: JSON.stringify({ rowOrder }) },
    ),
  batchTablePatch: (pageId: string, tableId: string, patch: TablePastePatch) =>
    apiFetch<{
      seq: number;
      insertedRowIds: string[];
      updatedCells: number;
      revertedCount: number;
      skippedCells: Array<{
        rowId: string;
        colId: string;
        reason: string;
        currentVersion: number;
        currentValue: unknown;
      }>;
      appliedCellVersions: Array<{ rowId: string; colId: string; version: number }>;
      table: TableData;
    }>(
      `/api/pages/${encodeURIComponent(pageId)}/tables/${encodeURIComponent(tableId)}/batch`,
      { method: "POST", body: JSON.stringify(patch) },
    ),
  deleteTableRow: (pageId: string, tableId: string, rowId: string) =>
    apiFetch<{ seq: number }>(
      `/api/pages/${encodeURIComponent(pageId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(rowId)}`,
      { method: "DELETE" },
    ),
  mutateBlocks: (pageId: string, body: Record<string, unknown>) =>
    apiFetch<{ pageId: string; seq: number }>(`/api/pages/${encodeURIComponent(pageId)}/mutate`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createInvite: (
    pageId: string,
    payload: { invitedUserId: string; invitedHandle: string; role: "editor" | "viewer" },
  ) =>
    apiFetch<PageInvite>(`/api/pages/${encodeURIComponent(pageId)}/invites`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  removeMember: (pageId: string, actorId: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/pages/${encodeURIComponent(pageId)}/members/${encodeURIComponent(actorId)}`,
      { method: "DELETE" },
    ),
  listRevisions: (pageId: string) =>
    apiFetch<{ revisions: PageRevision[] }>(`/api/pages/${encodeURIComponent(pageId)}/revisions`),
  saveMilestone: (pageId: string, name: string, summary?: string) =>
    apiFetch<PageRevision>(`/api/pages/${encodeURIComponent(pageId)}/revisions/milestone`, {
      method: "POST",
      body: JSON.stringify({ name, summary }),
    }),
  restoreRevision: (pageId: string, revisionId: string, expectedHeadSeq: number) =>
    apiFetch<RestoreRevisionResult>(
      `/api/pages/${encodeURIComponent(pageId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      {
        method: "POST",
        body: JSON.stringify({
          expectedHeadSeq,
          opId: `rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        }),
      },
    ),
  uploadAsset: (pageId: string, bytesBase64: string, mimeType: string) =>
    apiFetch<PageAssetMeta>(`/api/pages/${encodeURIComponent(pageId)}/assets`, {
      method: "POST",
      body: JSON.stringify({ bytesBase64, mimeType }),
    }),
  exportMarkdown: (pageId: string) =>
    apiFetch<{ markdown: string }>(`/api/pages/${encodeURIComponent(pageId)}/export/markdown`),
};

export interface RoomEventMessage {
  type: "room_event";
  pageId: string;
  eventType: string;
  seq: number;
  docGeneration: number;
  payload?: unknown;
}

export interface QuarantinedDraftSnapshot {
  baseDocGeneration: number;
  serverDocGeneration: number;
  title: string;
  proseText: string;
  blocksJson: string[];
  capturedAt: string;
}

export interface PageRoomCallbacks {
  onConnectionState: (state: ConnectionState, reason?: string) => void;
  onPendingLocalCount: (count: number) => void;
  onSyncInit: (meta: { seq: number; docGeneration: number }) => void;
  onRoomEvent: (event: RoomEventMessage) => void;
  onRemoteYjsApplied: () => void;
  onQuarantinedDraft?: (draft: QuarantinedDraftSnapshot) => void;
}

interface UnackedUpdateRecord {
  clientUpdateId: string;
  update: Uint8Array;
  updateBase64: string;
  baseDocGeneration: number;
}

function captureLocalOfflineDraft(
  ydoc: Y.Doc,
  baseDocGeneration: number,
  serverDocGeneration: number,
): QuarantinedDraftSnapshot {
  const title = ydoc.getText("title").toString();
  const proseText = ydoc.getXmlFragment("default").toString();
  const blocksMap = ydoc.getMap<string>("blocks");
  const order = ydoc.getArray<string>("blockOrder").toArray();
  const blocksJson = order
    .map((id) => blocksMap.get(id))
    .filter((v): v is string => typeof v === "string");
  return {
    baseDocGeneration,
    serverDocGeneration,
    title,
    proseText,
    blocksJson,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Cookie-authenticated WebSocket Yjs sync client that retains EVERY local Yjs update
 * in `unackedUpdates` until the server explicitly ACKs its `clientUpdateId`.
 *
 * - Never drops an update on `ws.send()`: if the transport drops frames before delivery,
 *   reconnect replays all unacked updates idempotently in the same generation and ONLY
 *   transitions to `synced` (with `__hq2Dirty() === false`) once every update is ACKed.
 * - Across a revision restore (`docGeneration` mismatch), quarantines immediately without
 *   sending stale updates, keeping `window.__hq2Dirty() === true` and preserving the restored page.
 */
export class PageRoomClient {
  readonly ydoc: Y.Doc;
  private ws: WebSocket | null = null;
  private docGeneration = 1;
  private nextUpdateSeq = 0;
  private unackedUpdates: UnackedUpdateRecord[] = [];
  private closedPermanently = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private connectionState: ConnectionState = "connecting";

  constructor(
    private readonly pageId: string,
    private readonly callbacks: PageRoomCallbacks,
  ) {
    this.ydoc = new Y.Doc();
    this.ydoc.on("update", this.handleLocalYDocUpdate);
  }

  connect(): void {
    if (this.closedPermanently || this.connectionState === "quarantined") return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws/pages/${encodeURIComponent(this.pageId)}`;
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.reconnectAttempt = 0;
    });

    ws.addEventListener("message", (evt) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "sync_init" && typeof msg.yjsUpdateBase64 === "string") {
        const serverGen = typeof msg.docGeneration === "number" ? msg.docGeneration : 1;

        // Astra #3 & A68@3 #2: Check generation of ALL retained unacked updates BEFORE rewriting docGeneration!
        const mismatched = this.unackedUpdates.find((u) => u.baseDocGeneration !== serverGen);
        if (mismatched) {
          const snapshot = captureLocalOfflineDraft(
            this.ydoc,
            mismatched.baseDocGeneration,
            serverGen,
          );
          this.closedPermanently = true;
          this.callbacks.onQuarantinedDraft?.(snapshot);
          this.callbacks.onPendingLocalCount(this.unackedUpdates.length);
          this.setState(
            "quarantined",
            `Page was restored (gen ${mismatched.baseDocGeneration} → gen ${serverGen}) while offline. Copy, reapply, or discard your draft.`,
          );
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }

        const bytes = base64ToUint8(msg.yjsUpdateBase64);
        if (bytes.length > 0) {
          Y.applyUpdate(this.ydoc, bytes, "remote");
        }
        this.docGeneration = serverGen;
        this.callbacks.onSyncInit({
          seq: typeof msg.seq === "number" ? msg.seq : 0,
          docGeneration: this.docGeneration,
        });

        if (this.unackedUpdates.length > 0) {
          // Stay in `reconnecting` until EVERY retained unacked update has been ACKed by the server!
          this.setState("reconnecting");
          this.resendAllUnackedUpdates();
        } else {
          this.callbacks.onPendingLocalCount(0);
          this.setState("synced");
        }
        return;
      }
      if (msg.type === "yjs_ack") {
        if (typeof msg.updateBase64 === "string" && msg.updateBase64) {
          Y.applyUpdate(this.ydoc, base64ToUint8(msg.updateBase64), "remote");
          this.callbacks.onRemoteYjsApplied();
        }
        if (typeof msg.docGeneration === "number") this.docGeneration = msg.docGeneration;

        const ackId = typeof msg.clientUpdateId === "string" ? msg.clientUpdateId : undefined;
        if (ackId) {
          const idx = this.unackedUpdates.findIndex((u) => u.clientUpdateId === ackId);
          if (idx >= 0) {
            this.unackedUpdates.splice(idx, 1);
          }
        } else if (this.unackedUpdates.length > 0) {
          this.unackedUpdates.shift();
        }
        this.callbacks.onPendingLocalCount(this.unackedUpdates.length);
        if (this.unackedUpdates.length === 0 && this.connectionState !== "quarantined") {
          this.setState("synced");
        }
        return;
      }
      if (msg.type === "yjs_broadcast" && typeof msg.updateBase64 === "string") {
        if (this.connectionState === "quarantined") return;
        Y.applyUpdate(this.ydoc, base64ToUint8(msg.updateBase64), "remote");
        if (typeof msg.docGeneration === "number") this.docGeneration = msg.docGeneration;
        this.callbacks.onRemoteYjsApplied();
        return;
      }
      if (msg.type === "yjs_rejected") {
        const code = typeof msg.code === "string" ? msg.code : "yjs_rejected";
        const message = typeof msg.message === "string" ? msg.message : "Sync rejected by server.";
        if (code === "access_denied") {
          this.closedPermanently = true;
          this.setState("revoked", "Your access to this page was revoked.");
        } else {
          const expectedGen =
            typeof msg.expectedDocGeneration === "number"
              ? msg.expectedDocGeneration
              : this.docGeneration + 1;
          this.callbacks.onQuarantinedDraft?.(
            captureLocalOfflineDraft(this.ydoc, this.docGeneration, expectedGen),
          );
          this.closedPermanently = true;
          this.setState("quarantined", `${code}: ${message}`);
        }
        return;
      }
      if (msg.type === "access_revoked") {
        this.closedPermanently = true;
        this.setState("revoked", "Your access to this page was revoked.");
        return;
      }
      if (msg.type === "room_event") {
        this.callbacks.onRoomEvent(msg as unknown as RoomEventMessage);
      }
    });

    ws.addEventListener("close", (evt) => {
      this.ws = null;
      if (evt.code === 4403) {
        this.closedPermanently = true;
        this.setState("revoked", "Your access to this page was revoked.");
        return;
      }
      if (this.closedPermanently || this.connectionState === "quarantined") return;
      // Retain ALL unackedUpdates across disconnect!
      this.setState("offline");
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // close event handles reconnect/state transition
    });
  }

  destroy(): void {
    this.closedPermanently = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ydoc.off("update", this.handleLocalYDocUpdate);
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  private setState(next: ConnectionState, reason?: string): void {
    this.connectionState = next;
    this.callbacks.onConnectionState(next, reason);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.closedPermanently) return;
    const delayMs = Math.min(10_000, 600 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private handleLocalYDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === "remote" || origin === "init") return;
    if (this.connectionState === "quarantined" || this.connectionState === "revoked") return;

    const record: UnackedUpdateRecord = {
      clientUpdateId: `upd_${Date.now().toString(36)}_${++this.nextUpdateSeq}`,
      update,
      updateBase64: uint8ToBase64(update),
      baseDocGeneration: this.docGeneration,
    };
    this.unackedUpdates.push(record);
    this.callbacks.onPendingLocalCount(this.unackedUpdates.length);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.transmitUpdateRecord(record);
    } else {
      this.setState("offline");
    }
  };

  private resendAllUnackedUpdates(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // Snapshot list in case synchronous test mocks inspect send()
    for (const record of [...this.unackedUpdates]) {
      this.transmitUpdateRecord(record);
    }
  }

  private transmitUpdateRecord(record: UnackedUpdateRecord): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: "yjs_update",
        updateBase64: record.updateBase64,
        baseDocGeneration: record.baseDocGeneration,
        opId: record.clientUpdateId,
        clientUpdateId: record.clientUpdateId,
      }),
    );
  }
}
