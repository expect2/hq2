import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PageBlock, PageReadResult, TableBlock } from "../types.js";
import {
  pageApi,
  PageRoomClient,
  type QuarantinedDraftSnapshot,
  type RoomEventMessage,
} from "./api.js";
import { ProseEditor } from "./ProseEditor.js";
import { SideRail, type AskDraftTarget, type RailTab } from "./SideRail.js";
import { TableBlockView } from "./TableBlockView.js";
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

  const [railTab, setRailTab] = useState<RailTab>("proposals");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [askTarget, setAskTarget] = useState<AskDraftTarget | null>(null);
  const [arrivalNotice, setArrivalNotice] = useState<{ label: string; tab: RailTab } | null>(null);

  const dirtyRef = useRef(false);
  dirtyRef.current = computePageDirtyState({
    pendingLocalUpdates,
    hasUnsavedComposerDraft,
    connectionState,
  });

  // Explicit dirty hook read by native/macos/hq2-viewer/main.swift
  useEffect(() => {
    window.__hq2Dirty = () => dirtyRef.current;
    return () => {
      delete window.__hq2Dirty;
    };
  }, []);

  const refreshPage = useCallback(async () => {
    try {
      const snap = await pageApi.read(pageId);
      setPage(snap);
      setTitle(snap.title);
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
          // Only sync title if user is not currently focused on the title input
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
      // Capture baseline counts after initial load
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
    (myMember ? myMember.role === "owner" || myMember.role === "editor" : true);
  const isOwner = Boolean(page && page.ownerId === actorId);

  const handleTitleChange = (nextTitle: string) => {
    setTitle(nextTitle);
    const yTitle = room.ydoc.getText("title");
    room.ydoc.transact(() => {
      yTitle.delete(0, yTitle.length);
      if (nextTitle) yTitle.insert(0, nextTitle);
    }, `title:${actorId}`);
  };

  const handleInsertTable = async () => {
    if (!canEdit) return;
    await pageApi.mutateBlocks(pageId, {
      addBlocks: [
        {
          block: {
            type: "table",
            table: {
              tableId: `tbl_${Date.now().toString(36)}`,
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
  };

  const handleInsertCallout = async () => {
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
  };

  const handleUploadImage = async (file: File) => {
    if (!canEdit) return;
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
    const meta = await pageApi.uploadAsset(pageId, btoa(binary), file.type || "image/png");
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
  };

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

  const badge = connectionBadge(connectionState);
  const structuredBlocks: PageBlock[] = (page?.blocks ?? []).filter(
    (b) =>
      b.type === "table" ||
      b.type === "callout" ||
      b.type === "diagram" ||
      b.type === "image" ||
      b.type === "options",
  );

  return (
    <div className="lp-shell">
      <header className="lp-topbar">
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

          <ProseEditor
            ydoc={room.ydoc}
            blocks={page?.blocks ?? []}
            actorId={actorId}
            canEdit={canEdit}
            syncReady={syncReady}
            onSelectionQuote={(quote) => {
              setAskTarget({ blockId: quote.blockId, quotedText: quote.quotedText });
            }}
            onInsertTable={() => void handleInsertTable()}
            onInsertCallout={() => void handleInsertCallout()}
            onUploadImage={(file) => void handleUploadImage(file)}
          />

          {structuredBlocks.length > 0 ? (
            <div className="lp-blocks-stack">
              {structuredBlocks.map((blk) => {
                if (blk.type === "table") {
                  return (
                    <TableBlockView
                      key={blk.blockId}
                      pageId={pageId}
                      block={blk as TableBlock}
                      ydoc={room.ydoc}
                      actorId={actorId}
                      canEdit={canEdit}
                      onAskRows={(tableId, rowIds) => {
                        setAskTarget({ tableId, targetRowIds: rowIds });
                        setRailTab("asks");
                        setDrawerOpen(true);
                      }}
                      onRefreshPage={refreshPage}
                    />
                  );
                }
                if (blk.type === "callout") {
                  return (
                    <section
                      key={blk.blockId}
                      className={`lp-block-card lp-callout ${blk.tone ? `lp-callout--${blk.tone}` : ""}`}
                    >
                      {blk.title ? <div className="lp-block-title">{blk.title}</div> : null}
                      <div>{blk.text}</div>
                    </section>
                  );
                }
                if (blk.type === "image") {
                  return (
                    <figure key={blk.blockId} className="lp-block-card" style={{ margin: 0 }}>
                      <img
                        className="lp-image-preview"
                        src={`/api/pages/${encodeURIComponent(pageId)}/assets/${encodeURIComponent(blk.assetHash)}`}
                        alt={blk.altText}
                      />
                      {blk.caption ? <figcaption className="lp-muted">{blk.caption}</figcaption> : null}
                    </figure>
                  );
                }
                if (blk.type === "diagram") {
                  return (
                    <section key={blk.blockId} className="lp-block-card">
                      <div className="lp-block-title">Diagram ({blk.format})</div>
                      <pre className="lp-mono">{blk.source}</pre>
                      {blk.caption ? <div className="lp-muted">{blk.caption}</div> : null}
                    </section>
                  );
                }
                if (blk.type === "options") {
                  return (
                    <section key={blk.blockId} className="lp-block-card">
                      <div className="lp-block-title">Options</div>
                      {blk.items.map((opt) => (
                        <div key={opt.optionId} style={{ marginTop: 6 }}>
                          <strong>{opt.title}</strong>: {opt.body}
                        </div>
                      ))}
                    </section>
                  );
                }
                return null;
              })}
            </div>
          ) : null}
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
            onSelectTab={setRailTab}
            onCloseDrawer={() => setDrawerOpen(false)}
            onClearAskTarget={() => setAskTarget(null)}
            onComposerDirtyChange={setHasUnsavedComposerDraft}
            onRefreshPage={refreshPage}
          />
        ) : null}
      </div>
    </div>
  );
}
