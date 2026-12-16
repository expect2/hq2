import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PageBlock, PageReadResult } from "../types.js";
import {
  pageApi,
  PageRoomClient,
  uint8ToBase64,
  type QuarantinedDraftSnapshot,
  type RoomEventMessage,
} from "./api.js";
import { ProseEditor, StructuredBlocksContext, type ProseSelectionQuote } from "./ProseEditor.js";
import { SideRail, type AskDraftTarget, type RailTab } from "./SideRail.js";
import { computePageDirtyState, type ConnectionState } from "./table-helpers.js";

declare global {
  interface Window {
    __hq2Dirty?: () => boolean;
  }
}

interface LivingPageAppProps {
  pageId: string;
  actorId: string;
  actorHandle: string;
  initialTitle: string;
}

function connectionBadge(state: ConnectionState): { label: string; cls: string } {
  switch (state) {
    case "synced":
      return { label: "Synced", cls: "lp-pill--working" };
    case "connecting":
    case "reconnecting":
      return { label: "Reconnecting…", cls: "lp-pill--warn" };
    case "offline":
      return { label: "Offline — local edits buffered", cls: "lp-pill--warn" };
    case "quarantined":
      return { label: "Conflict / Quarantined — export or reload", cls: "lp-pill--danger" };
    case "revoked":
      return { label: "Access revoked", cls: "lp-pill--danger" };
  }
}

export function LivingPageApp({
  pageId,
  actorId,
  actorHandle,
  initialTitle,
}: LivingPageAppProps): React.ReactElement {
  const [page, setPage] = useState<PageReadResult | null>(null);
  const [title, setTitle] = useState(initialTitle);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [connectionReason, setConnectionReason] = useState<string | null>(null);
  const [quarantinedDraft, setQuarantinedDraft] = useState<QuarantinedDraftSnapshot | null>(null);
  const [pendingLocalUpdates, setPendingLocalUpdates] = useState(0);
  const [hasUnsavedComposerDraft, setHasUnsavedComposerDraft] = useState(false);
  const [syncReady, setSyncReady] = useState(false);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const topbarRef = useRef<HTMLElement | null>(null);
  const composerDirtyRef = useRef(false);
  const activeCellDraftsRef = useRef<Set<string>>(new Set());
  const handleComposerDirtyChange = useCallback((dirty: boolean) => {
    composerDirtyRef.current = dirty;
    setHasUnsavedComposerDraft(dirty);
  }, []);
  const handleCellDraftDirtyChange = useCallback((cellKey: string, dirty: boolean) => {
    if (dirty) {
      activeCellDraftsRef.current.add(cellKey);
    } else {
      activeCellDraftsRef.current.delete(cellKey);
    }
  }, []);

  // Keep --lp-topbar-h in sync with actual wrapped topbar height (critical at 420px Mac viewer width)
  useEffect(() => {
    const topbar = topbarRef.current;
    const shell = shellRef.current;
    if (!topbar || !shell) return;
    const syncHeight = () => {
      const h = Math.ceil(topbar.getBoundingClientRect().height);
      if (h > 0) shell.style.setProperty("--lp-topbar-h", `${h}px`);
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncHeight);
    ro.observe(topbar, { box: "border-box" });
    return () => ro.disconnect();
  }, []);

  const [railTab, setRailTab] = useState<RailTab>("proposals");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [askTarget, setAskTarget] = useState<AskDraftTarget | null>(null);
  const [selectionQuote, setSelectionQuote] = useState<ProseSelectionQuote | null>(null);
  const [commentRequest, setCommentRequest] = useState<ProseSelectionQuote | null>(null);
  const captureSelection = useCallback((quote: ProseSelectionQuote | null) => {
    setSelectionQuote(quote);
    if (quote) setAskTarget(quote);
  }, []);
  const startComment = useCallback((quote: ProseSelectionQuote) => {
    setCommentRequest({ ...quote });
    setRailTab("comments");
    setDrawerOpen(true);
  }, []);
  const [arrivalNotice, setArrivalNotice] = useState<{ label: string; tab: RailTab } | null>(null);

  const pendingLocalRef = useRef(pendingLocalUpdates);
  pendingLocalRef.current = pendingLocalUpdates;
  const connectionStateRef = useRef(connectionState);
  connectionStateRef.current = connectionState;
  const dirtyRef = useRef(false);
  dirtyRef.current = computePageDirtyState({
    pendingLocalUpdates,
    hasUnsavedComposerDraft: composerDirtyRef.current || hasUnsavedComposerDraft,
    connectionState,
  });

  // Explicit dirty hook read by native/macos/hq2-viewer/main.swift
  useEffect(() => {
    window.__hq2Dirty = () =>
      computePageDirtyState({
        pendingLocalUpdates: pendingLocalRef.current,
        hasUnsavedComposerDraft: composerDirtyRef.current,
        activeCellDraftCount: activeCellDraftsRef.current.size,
        connectionState: connectionStateRef.current,
      });
    return () => {
      delete window.__hq2Dirty;
    };
  }, []);

  const refreshPage = useCallback(async () => {
    try {
      const snap = await pageApi.read(pageId);
      setPage(snap);
      if (document.activeElement?.getAttribute("data-title-input") !== "1") {
        setTitle(snap.title);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load page.");
    }
  }, [pageId]);

  const roomRef = useRef<PageRoomClient | null>(null);
  const prevCountsRef = useRef({ pendingProposals: 0, answeredTasks: 0, comments: 0 });

  const handleRoomEvent = useCallback(
    (evt: RoomEventMessage) => {
      // Refresh structured metadata without ever stealing focus or jumping scroll
      void pageApi
        .read(pageId)
        .then((snap) => {
          const nextPending = (snap.proposals ?? []).filter((p) => p.status === "pending").length;
          const nextAnswered = (snap.tasks ?? []).filter((t) => t.status === "answered").length;
          const nextComments = (snap.commentThreads ?? []).length;
          const prev = prevCountsRef.current;

          if (nextPending > prev.pendingProposals) {
            const diff = nextPending - prev.pendingProposals;
            setArrivalNotice({
              label: `${diff} new proposal${diff === 1 ? "" : "s"}`,
              tab: "proposals",
            });
          } else if (nextAnswered > prev.answeredTasks) {
            setArrivalNotice({ label: "Agent answered", tab: "asks" });
          } else if (nextComments > prev.comments) {
            setArrivalNotice({ label: "New comment", tab: "comments" });
          } else if (evt.eventType === "revision.restored") {
            setArrivalNotice({ label: "Revision restored", tab: "history" });
          }

          prevCountsRef.current = {
            pendingProposals: nextPending,
            answeredTasks: nextAnswered,
            comments: nextComments,
          };
          setPage(snap);
          if (document.activeElement?.getAttribute("data-title-input") !== "1") {
            setTitle(snap.title);
          }
        })
        .catch(() => {
          // ignore transient poll failures while reconnecting
        });
    },
    [pageId],
  );

  const room = useMemo(() => {
    const client = new PageRoomClient(pageId, {
      onConnectionState: (st, reason) => {
        setConnectionState(st);
        if (reason) setConnectionReason(reason);
      },
      onPendingLocalCount: (count) => setPendingLocalUpdates(count),
      onSyncInit: () => {
        setSyncReady(true);
      },
      onRoomEvent: handleRoomEvent,
      onRemoteYjsApplied: () => {
        void refreshPage();
      },
      onQuarantinedDraft: (draft) => {
        setQuarantinedDraft(draft);
      },
    });
    roomRef.current = client;
    return client;
  }, [handleRoomEvent, pageId, refreshPage]);

  useEffect(() => {
    void refreshPage().then(() => {
      void pageApi
        .read(pageId)
        .then((snap) => {
          prevCountsRef.current = {
            pendingProposals: (snap.proposals ?? []).filter((p) => p.status === "pending").length,
            answeredTasks: (snap.tasks ?? []).filter((t) => t.status === "answered").length,
            comments: (snap.commentThreads ?? []).length,
          };
        })
        .catch(() => {});
    });
    room.connect();
    return () => {
      room.destroy();
    };
  }, [pageId, refreshPage, room]);

  const myMember = (page?.members ?? []).find((m) => m.actorId === actorId);
  const canEdit =
    connectionState !== "revoked" &&
    !page?.archived &&
    (myMember?.role === "owner" || myMember?.role === "editor");
  const isOwner = Boolean(page && page.ownerId === actorId);

  const handleTitleChange = (nextTitle: string) => {
    setTitle(nextTitle);
    const yTitle = room.ydoc.getText("title");
    room.ydoc.transact(() => {
      yTitle.delete(0, yTitle.length);
      if (nextTitle) yTitle.insert(0, nextTitle);
    }, `title:${actorId}`);
  };

  const handleInsertTable = useCallback(async () => {
    if (!canEdit) return;
    const uniqueSuffix =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
        : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
    await pageApi.mutateBlocks(pageId, {
      addBlocks: [
        {
          block: {
            type: "table",
            table: {
              tableId: `tbl_${uniqueSuffix}`,
              title: "New Table",
              columns: [
                { colId: "item", name: "Item", type: "text" },
                { colId: "status", name: "Status", type: "status", options: ["todo", "in_progress", "done"] },
                { colId: "owner", name: "Owner", type: "participant" },
                { colId: "ready", name: "Ready", type: "checkbox" },
              ],
              rows: {
                row_1: {
                  rowId: "row_1",
                  cells: {
                    item: { value: "First item", version: 1, updatedAt: new Date().toISOString(), updatedBy: actorId },
                    status: { value: "todo", version: 1, updatedAt: new Date().toISOString(), updatedBy: actorId },
                    owner: { value: actorHandle, version: 1, updatedAt: new Date().toISOString(), updatedBy: actorId },
                    ready: { value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: actorId },
                  },
                },
              },
              rowOrder: ["row_1"],
            },
          },
        },
      ],
    });
    await refreshPage();
  }, [canEdit, pageId, refreshPage]);

  const handleInsertCallout = useCallback(async () => {
    if (!canEdit) return;
    await pageApi.mutateBlocks(pageId, {
      addBlocks: [
        {
          block: {
            type: "callout",
            tone: "info",
            title: "Note",
            text: "Key decision or context.",
          },
        },
      ],
    });
    await refreshPage();
  }, [canEdit, pageId, refreshPage]);

  const handleUploadImage = useCallback(async (file: File) => {
    if (!canEdit) return;
    try {
      setLoadError(null);
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const meta = await pageApi.uploadAsset(pageId, uint8ToBase64(bytes), file.type || "image/png");
      await pageApi.mutateBlocks(pageId, {
        addBlocks: [
          {
            block: {
              type: "image",
              assetHash: meta.hash,
              altText: file.name || "Uploaded image",
              mimeType: meta.mimeType,
            },
          },
        ],
      });
      await refreshPage();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to upload image.");
    }
  }, [canEdit, pageId, refreshPage]);

  const handleCopyRecoveryJson = async () => {
    const dump = JSON.stringify(
      quarantinedDraft ?? {
        pageId,
        title,
        exportedAt: new Date().toISOString(),
        blocks: page?.blocks ?? [],
        proseText: room.ydoc.getXmlFragment("default").toString(),
      },
      null,
      2,
    );
    await navigator.clipboard?.writeText(dump);
  };

  const handleCopyMarkdown = async () => {
    const { markdown } = await pageApi.exportMarkdown(pageId);
    await navigator.clipboard?.writeText(markdown);
  };

  const blocksById = useMemo(() => {
    const map = new Map<string, PageBlock>();
    for (const b of page?.blocks ?? []) {
      map.set(b.blockId, b);
    }
    return map;
  }, [page?.blocks]);

  const structuredContextValue = useMemo(
    () => ({
      pageId,
      blocksById,
      ydoc: room.ydoc,
      actorId,
      canEdit,
      onAskRows: (tableId: string, rowIds: string[]) => {
        setAskTarget({ tableId, targetRowIds: rowIds });
        setRailTab("asks");
        setDrawerOpen(true);
      },
      onCellDraftDirtyChange: handleCellDraftDirtyChange,
      onRefreshPage: refreshPage,
    }),
    [actorId, blocksById, canEdit, handleCellDraftDirtyChange, pageId, refreshPage, room.ydoc],
  );

  const badge = connectionBadge(connectionState);

  return (
    <div ref={shellRef} className="lp-shell">
      <header ref={topbarRef} className="lp-topbar">
        <div className="lp-topbar-left">
          <span className="lp-wordmark">hq2 · Living Page</span>
          <span className={`lp-pill ${badge.cls}`} data-connection-state={connectionState}>
            <span className="lp-pill-dot" />
            {badge.label}
          </span>
          {arrivalNotice ? (
            <button
              type="button"
              className="lp-pill lp-pill--focus"
              onClick={() => {
                setRailTab(arrivalNotice.tab);
                setDrawerOpen(true);
                setArrivalNotice(null);
              }}
            >
              {arrivalNotice.label}
            </button>
          ) : null}
        </div>
        <div className="lp-topbar-right">
          {canEdit && selectionQuote ? (
            <button
              type="button"
              className="lp-btn"
              aria-keyshortcuts="Control+Alt+M Meta+Alt+M"
              onClick={() => startComment(selectionQuote)}
            >
              Comment on selection
            </button>
          ) : null}
          <span className="lp-muted">
            {actorHandle}
            {page ? ` · seq ${page.seq}` : ""}
          </span>
          <button
            type="button"
            className="lp-btn lp-rail-toggle-btn"
            onClick={() => setDrawerOpen((o) => !o)}
          >
            {drawerOpen ? "Hide panel" : "Review / Asks"}
          </button>
        </div>
      </header>

      {connectionState === "quarantined" ? (
        <div className="lp-banner lp-banner--danger" role="alert">
          <span>
            <strong>Sync conflict / quarantined:</strong>{" "}
            {connectionReason ?? "Document generation changed while offline. Copy your work or reload."}
          </span>
          <div className="lp-card-actions">
            <button type="button" className="lp-btn" onClick={() => void handleCopyRecoveryJson()}>
              Copy JSON
            </button>
            <button type="button" className="lp-btn" onClick={() => void handleCopyMarkdown()}>
              Copy Markdown
            </button>
            <button
              type="button"
              className="lp-btn lp-btn--danger"
              onClick={() => window.location.reload()}
            >
              Reload latest
            </button>
          </div>
        </div>
      ) : null}

      {connectionState === "revoked" ? (
        <div className="lp-banner lp-banner--danger" role="alert">
          <span>
            <strong>Access revoked:</strong>{" "}
            {connectionReason ?? "You no longer have access to this Living Page. Live sync stopped."}
          </span>
        </div>
      ) : null}

      {loadError ? (
        <div className="lp-banner lp-banner--warn" role="alert">
          <span>{loadError}</span>
          <button type="button" className="lp-btn" onClick={() => void refreshPage()}>
            Retry
          </button>
        </div>
      ) : null}

      <div className="lp-workspace">
        <main className="lp-canvas">
          <input
            type="text"
            className="lp-title-input"
            data-title-input="1"
            value={title}
            disabled={!canEdit}
            aria-label="Page title"
            placeholder="Untitled Living Page"
            onChange={(e) => handleTitleChange(e.target.value)}
          />
          <div className="lp-meta-row">
            <span>{page?.visibility === "private" ? "Private page" : "Thread page"}</span>
            {page?.members ? <span>· {page.members.length} collaborator(s)</span> : null}
            {pendingLocalUpdates > 0 ? (
              <span style={{ color: "var(--lp-warn)" }}>· {pendingLocalUpdates} unsynced edit(s)</span>
            ) : null}
          </div>

          <StructuredBlocksContext.Provider value={structuredContextValue}>
            <ProseEditor
              ydoc={room.ydoc}
              blocks={page?.blocks ?? []}
              canEdit={canEdit}
              syncReady={syncReady}
              onSelectionQuote={captureSelection}
              onStartComment={startComment}
              onInsertTable={handleInsertTable}
              onInsertCallout={handleInsertCallout}
              onUploadImage={handleUploadImage}
            />
          </StructuredBlocksContext.Provider>
        </main>

        {page ? (
          <SideRail
            page={page}
            actorId={actorId}
            canEdit={canEdit}
            isOwner={isOwner}
            activeTab={railTab}
            drawerOpen={drawerOpen}
            askTarget={askTarget}
            selectionQuote={selectionQuote}
            commentRequest={commentRequest}
            onClearSelection={() => setSelectionQuote(null)}
            onSelectTab={setRailTab}
            onCloseDrawer={() => setDrawerOpen(false)}
            onClearAskTarget={() => setAskTarget(null)}
            onComposerDirtyChange={handleComposerDirtyChange}
            onRefreshPage={refreshPage}
          />
        ) : null}
      </div>
    </div>
  );
}
