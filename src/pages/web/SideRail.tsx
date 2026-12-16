import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ImageBlock,
  PageAsk,
  PageAskTask,
  PageCommentThread,
  PageProposal,
  PageReadResult,
  PageRevision,
} from "../types.js";
import type { ProseSelectionQuote } from "./ProseEditor.js";
import { CommentMentionInput } from "./CommentMentionInput.js";
import { commentMentions } from "./comment-mentions.js";
import { pageApi } from "./api.js";
import { formatProposalCellTarget } from "./table-helpers.js";

export type RailTab = "proposals" | "asks" | "comments" | "share" | "history";

export interface AskDraftTarget {
  tableId?: string;
  targetRowIds?: string[];
  blockId?: string;
  quotedText?: string;
}

interface SideRailProps {
  page: PageReadResult;
  actorId: string;
  canEdit: boolean;
  isOwner: boolean;
  activeTab: RailTab;
  drawerOpen: boolean;
  askTarget: AskDraftTarget | null;
  selectionQuote: ProseSelectionQuote | null;
  commentRequest: ProseSelectionQuote | null;
  onClearSelection: () => void;
  onSelectTab: (tab: RailTab) => void;
  onCloseDrawer: () => void;
  onClearAskTarget: () => void;
  onComposerDirtyChange: (dirty: boolean) => void;
  onRefreshPage: () => Promise<void>;
}

// Preserve the open picker's layout until the button receives its click. Blurring
// on mousedown closes the inline list and moves the button before mouseup.
function keepMentionFieldFocused(event: React.MouseEvent<HTMLButtonElement>): void {
  const field = event.currentTarget.parentElement?.querySelector('[role="combobox"][aria-expanded="true"]');
  if (event.button === 0 && field && field === document.activeElement) event.preventDefault();
}

function taskBadgeTone(status: PageAskTask["status"]): string {
  switch (status) {
    case "answered":
      return "lp-pill--working";
    case "waiting_to_deliver":
    case "claimed":
      return "lp-pill--warn";
    case "failed":
    case "cancelled":
      return "lp-pill--danger";
  }
}

export function SideRail({
  page,
  actorId,
  canEdit,
  isOwner,
  activeTab,
  drawerOpen,
  askTarget,
  selectionQuote,
  commentRequest,
  onClearSelection,
  onSelectTab,
  onCloseDrawer,
  onClearAskTarget,
  onComposerDirtyChange,
  onRefreshPage,
}: SideRailProps): React.ReactElement {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({});

  // Ask composer state
  const admittedAgents = (page.members ?? []).filter((m) => m.kind === "agent");
  const [selectedAgentId, setSelectedAgentId] = useState<string>(admittedAgents[0]?.actorId ?? "");
  const [askInstruction, setAskInstruction] = useState("");

  const mentions = useMemo(() => commentMentions(page.members), [page.members]);

  // Comment composer state
  const [commentText, setCommentText] = useState("");
  // Before typing, the composer follows the document selection. A started
  // draft owns its target until posted or explicitly retargeted by its author.
  const [draftTarget, setDraftTarget] = useState<ProseSelectionQuote | null>();
  const commentTarget = draftTarget === undefined ? selectionQuote : draftTarget;
  const commentInput = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (!commentRequest) return;
    commentInput.current?.focus();
    setDraftTarget(commentRequest);
  }, [commentRequest]);

  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  // Share / invite state
  const [inviteUserId, setInviteUserId] = useState("");
  const [inviteHandle, setInviteHandle] = useState("");
  const [inviteRole, setInviteRole] = useState<"editor" | "viewer">("editor");
  const [generatedInviteUrl, setGeneratedInviteUrl] = useState<string | null>(null);

  // History state
  const [revisions, setRevisions] = useState<PageRevision[]>([]);
  const [milestoneName, setMilestoneName] = useState("");
  const [previewRevId, setPreviewRevId] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedAgentId && admittedAgents[0]?.actorId) {
      setSelectedAgentId(admittedAgents[0].actorId);
    }
  }, [admittedAgents, selectedAgentId]);

  // Keep window.__hq2Dirty synchronously accurate for any non-empty open composer draft
  useLayoutEffect(() => {
    const hasReplyDraft = Object.values(replyDrafts).some((v) => v.trim().length > 0);
    const dirty =
      askInstruction.trim().length > 0 ||
      commentText.trim().length > 0 ||
      hasReplyDraft ||
      milestoneName.trim().length > 0;
    onComposerDirtyChange(dirty);
  }, [askInstruction, commentText, milestoneName, onComposerDirtyChange, replyDrafts]);

  useEffect(() => {
    if (activeTab !== "history") return;
    void pageApi
      .listRevisions(page.pageId)
      .then((res) => setRevisions(res.revisions))
      .catch((err) => setErrorMsg(err instanceof Error ? err.message : "Failed to load history"));
  }, [activeTab, page.pageId, page.seq]);

  const proposals: PageProposal[] = page.proposals ?? [];
  const pendingProposals = proposals.filter((p) => p.status === "pending");
  const asks: PageAsk[] = page.asks ?? [];
  const tasks: PageAskTask[] = page.tasks ?? [];
  const commentThreads: PageCommentThread[] = page.commentThreads ?? [];
  const openCommentsCount = commentThreads.filter((t) => t.status === "open").length;
  const openTasksCount = tasks.filter(
    (t) => t.status === "waiting_to_deliver" || t.status === "claimed",
  ).length;

  const handleDecide = async (proposalId: string, decision: "keep" | "decline") => {
    setBusyId(proposalId);
    setErrorMsg(null);
    try {
      const res = await pageApi.decideProposal(page.pageId, proposalId, decision);
      if (!res.ok) {
        const msg =
          res.message ||
          `Cannot ${decision === "keep" ? "accept" : "reject"} proposal (${res.status}).`;
        setProposalErrors((prev) => ({ ...prev, [proposalId]: msg }));
        setErrorMsg(msg);
      } else {
        setProposalErrors((prev) => {
          if (!(proposalId in prev)) return prev;
          const next = { ...prev };
          delete next[proposalId];
          return next;
        });
      }
      await onRefreshPage();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Decision failed.";
      setProposalErrors((prev) => ({ ...prev, [proposalId]: msg }));
      setErrorMsg(msg);
    } finally {
      setBusyId(null);
    }
  };

  const handleAcceptAll = async () => {
    setBusyId("__accept_all__");
    setErrorMsg(null);
    const nextErrors: Record<string, string> = {};
    const messages: string[] = [];
    try {
      for (const prop of pendingProposals) {
        try {
          const res = await pageApi.decideProposal(page.pageId, prop.proposalId, "keep");
          if (!res.ok) {
            const msg = res.message || `Cannot accept proposal (${res.status}).`;
            nextErrors[prop.proposalId] = msg;
            messages.push(msg);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Accept failed.";
          nextErrors[prop.proposalId] = msg;
          messages.push(msg);
        }
      }
      setProposalErrors((prev) => {
        const updated = { ...prev };
        for (const prop of pendingProposals) {
          if (nextErrors[prop.proposalId]) {
            updated[prop.proposalId] = nextErrors[prop.proposalId]!;
          } else {
            delete updated[prop.proposalId];
          }
        }
        return updated;
      });
      if (messages.length > 0) {
        setErrorMsg(messages.join(" "));
      }
      await onRefreshPage();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Accept all failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmitAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAgentId || !askInstruction.trim()) return;
    setBusyId("__ask__");
    setErrorMsg(null);
    try {
      await pageApi.createAsk(page.pageId, {
        recipientIds: [selectedAgentId],
        instruction: askInstruction.trim(),
        ...(askTarget?.tableId ? { tableId: askTarget.tableId } : {}),
        ...(askTarget?.targetRowIds?.length ? { targetRowIds: askTarget.targetRowIds } : {}),
        ...(askTarget?.blockId ? { blockId: askTarget.blockId } : {}),
        ...(askTarget?.quotedText ? { quotedText: askTarget.quotedText } : {}),
      });
      setAskInstruction("");
      onClearAskTarget();
      await onRefreshPage();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Ask failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !commentText.trim()) return;
    setBusyId("__comment__");
    setErrorMsg(null);
    try {
      await pageApi.addComment(page.pageId, {
        text: commentText.trim(),
        ...(commentTarget ?? { quotedText: page.title }),
      });
      setCommentText("");
      setDraftTarget(undefined);
      onClearSelection();
      await onRefreshPage();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Comment failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleReplyComment = async (threadId: string) => {
    const text = (replyDrafts[threadId] ?? "").trim();
    if (!text) return;
    setBusyId(threadId);
    setErrorMsg(null);
    try {
      await pageApi.addComment(page.pageId, { commentThreadId: threadId, text });
      setReplyDrafts((prev) => ({ ...prev, [threadId]: "" }));
      await onRefreshPage();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Reply failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const handle = inviteHandle.trim();
    const userId = inviteUserId.trim() || (handle ? `human:${handle}` : "");
    if (!userId || !handle) return;
    setBusyId("__invite__");
    setErrorMsg(null);
    try {
      const inv = await pageApi.createInvite(page.pageId, {
        invitedUserId: userId,
        invitedHandle: handle,
        role: inviteRole,
      });
      const redeemUrl = `${window.location.origin}/p/${encodeURIComponent(page.pageId)}/redeem?invite=${encodeURIComponent(inv.token)}`;
      setGeneratedInviteUrl(redeemUrl);
      setInviteUserId("");
      setInviteHandle("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Invite failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveMilestone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!milestoneName.trim()) return;
    setBusyId("__milestone__");
    setErrorMsg(null);
    try {
      await pageApi.saveMilestone(page.pageId, milestoneName.trim());
      setMilestoneName("");
      const res = await pageApi.listRevisions(page.pageId);
      setRevisions(res.revisions);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Save milestone failed.");
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (revisionId: string) => {
    setBusyId(revisionId);
    setErrorMsg(null);
    try {
      await pageApi.restoreRevision(page.pageId, revisionId, page.seq);
      await onRefreshPage();
      const res = await pageApi.listRevisions(page.pageId);
      setRevisions(res.revisions);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Restore failed.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <aside
      className={`lp-rail ${drawerOpen ? "is-drawer-open" : ""}`}
      aria-label="Page collaboration panel"
    >
      <div className="lp-rail-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "proposals"}
          className={`lp-tab ${activeTab === "proposals" ? "is-active" : ""}`}
          onClick={() => onSelectTab("proposals")}
        >
          Review ({pendingProposals.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "asks"}
          className={`lp-tab ${activeTab === "asks" ? "is-active" : ""}`}
          onClick={() => onSelectTab("asks")}
        >
          Asks ({openTasksCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "comments"}
          className={`lp-tab ${activeTab === "comments" ? "is-active" : ""}`}
          onClick={() => onSelectTab("comments")}
        >
          Comments ({openCommentsCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "share"}
          className={`lp-tab ${activeTab === "share" ? "is-active" : ""}`}
          onClick={() => onSelectTab("share")}
        >
          Share
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "history"}
          className={`lp-tab ${activeTab === "history" ? "is-active" : ""}`}
          onClick={() => onSelectTab("history")}
        >
          History
        </button>
        <button
          type="button"
          className="lp-btn lp-btn--ghost lp-rail-toggle-btn"
          style={{ marginLeft: "auto" }}
          onClick={onCloseDrawer}
        >
          Close
        </button>
      </div>

      <div className="lp-rail-body">
        {errorMsg ? (
          <div className="lp-card" style={{ borderColor: "var(--lp-danger)", color: "var(--lp-danger)" }}>
            {errorMsg}
          </div>
        ) : null}

        {activeTab === "proposals" ? (
          <>
            {canEdit && pendingProposals.length > 1 ? (
              <button
                type="button"
                className="lp-btn lp-btn--working"
                disabled={busyId !== null}
                onClick={() => void handleAcceptAll()}
              >
                Accept all pending ({pendingProposals.length})
              </button>
            ) : null}
            {proposals.length === 0 ? (
              <div className="lp-muted">No agent proposals yet.</div>
            ) : (
              proposals.map((prop) => {
                const previewImages: ImageBlock[] = [
                  ...(prop.proposedBlock?.type === "image" ? [prop.proposedBlock] : []),
                  ...(prop.draftBlocks ?? []).filter((b): b is ImageBlock => b.type === "image"),
                ];
                return (
                <article key={prop.proposalId} className="lp-card">
                  <div className="lp-card-head">
                    <strong>{prop.authorHandle}</strong>
                    <span
                      className={`lp-pill ${
                        prop.status === "kept"
                          ? "lp-pill--working"
                          : prop.status === "pending"
                            ? "lp-pill--warn"
                            : "lp-pill--danger"
                      }`}
                    >
                      {prop.status}
                    </span>
                  </div>
                  <div className="lp-muted">
                    {prop.kind === "block_deletion" ? "Delete block" : prop.kind.replace(/_/g, " ")}
                  </div>
                  {prop.rationale ? <div>{prop.rationale}</div> : null}
                  {prop.expectedText !== undefined ? (
                    <div className="lp-diff-before">- {prop.expectedText}</div>
                  ) : null}
                  {prop.proposedText !== undefined ? (
                    <div className="lp-diff-after">+ {prop.proposedText}</div>
                  ) : null}
                  {previewImages.length > 0 ? (
                    <div className="lp-proposal-images">
                      {previewImages.map((img) => (
                        <figure key={img.blockId} className="lp-proposal-image">
                          <img
                            className="lp-proposal-image-preview"
                            src={`/api/pages/${encodeURIComponent(page.pageId)}/assets/${encodeURIComponent(img.assetHash)}`}
                            alt={img.altText}
                          />
                          {img.caption ? (
                            <figcaption className="lp-muted lp-image-caption">{img.caption}</figcaption>
                          ) : null}
                        </figure>
                      ))}
                    </div>
                  ) : null}
                  {prop.tableCellItems && prop.tableCellItems.length > 0 ? (
                    <div className="lp-mono">
                      {prop.tableCellItems.map((ci) => {
                        const target = formatProposalCellTarget(
                          page.blocks,
                          ci.tableId ?? prop.tableId,
                          ci.rowId,
                          ci.colId,
                          ci.expectedValue,
                        );
                        return (
                          <div key={ci.itemId}>
                            <strong title={target.tooltip}>{target.label}</strong>: {String(ci.expectedValue ?? "")} →{" "}
                            <span style={{ color: "var(--lp-working)" }}>
                              {String(ci.proposedValue ?? "")}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {proposalErrors[prop.proposalId] ? (
                    <div className="lp-muted" role="alert" style={{ color: "var(--lp-danger)" }}>
                      {proposalErrors[prop.proposalId]}
                    </div>
                  ) : null}
                  {prop.status === "pending" && canEdit ? (
                    <div className="lp-card-actions">
                      <button
                        type="button"
                        className="lp-btn lp-btn--working"
                        disabled={busyId !== null}
                        onClick={() => void handleDecide(prop.proposalId, "keep")}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="lp-btn lp-btn--danger"
                        disabled={busyId !== null}
                        onClick={() => void handleDecide(prop.proposalId, "decline")}
                      >
                        Reject
                      </button>
                    </div>
                  ) : null}
                </article>
                );
              })
            )}
          </>
        ) : null}

        {activeTab === "asks" ? (
          <>
            {canEdit ? (
              <form className="lp-card" onSubmit={(e) => void handleSubmitAsk(e)}>
                <div className="lp-card-head">
                  <strong>Ask an admitted agent</strong>
                  {askTarget?.targetRowIds?.length ? (
                    <button
                      type="button"
                      className="lp-btn lp-btn--ghost"
                      onClick={onClearAskTarget}
                    >
                      {askTarget.targetRowIds.length} row(s) ×
                    </button>
                  ) : askTarget?.quotedText ? (
                    <button
                      type="button"
                      className="lp-btn lp-btn--ghost"
                      onClick={onClearAskTarget}
                      title={`Block ${askTarget.blockId ?? ""}`}
                    >
                      Quote: “{askTarget.quotedText.slice(0, 28)}” ×
                    </button>
                  ) : null}
                </div>
                {admittedAgents.length === 0 ? (
                  <div className="lp-muted">No agents are admitted to this page yet.</div>
                ) : (
                  <>
                    <select
                      className="lp-select"
                      value={selectedAgentId}
                      onChange={(e) => setSelectedAgentId(e.target.value)}
                      aria-label="Target agent"
                    >
                      {admittedAgents.map((a) => (
                        <option key={a.actorId} value={a.actorId}>
                          {a.handle} ({a.harness ?? "agent"})
                        </option>
                      ))}
                    </select>
                    <textarea
                      className="lp-textarea"
                      placeholder="What should this agent review, draft, or update?"
                      value={askInstruction}
                      onChange={(e) => setAskInstruction(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="lp-btn lp-btn--primary"
                      disabled={busyId !== null || !askInstruction.trim()}
                    >
                      Send Ask
                    </button>
                  </>
                )}
              </form>
            ) : null}

            {asks.length === 0 ? (
              <div className="lp-muted">No Asks on this page yet.</div>
            ) : (
              asks.map((ask) => {
                const askTasks = tasks.filter((t) => t.askId === ask.askId);
                return (
                  <article key={ask.askId} className="lp-card">
                    <div className="lp-card-head">
                      <strong>{ask.requesterHandle}</strong>
                      <span className="lp-muted">
                        {ask.targetRowIds?.length ? `${ask.targetRowIds.length} rows` : "page"}
                      </span>
                    </div>
                    <div>{ask.instruction}</div>
                    {askTasks.map((task) => (
                      <div key={task.taskId} className="lp-card" style={{ background: "var(--lp-paper)" }}>
                        <div className="lp-card-head">
                          <span>@{task.recipientHandle}</span>
                          <span className={`lp-pill ${taskBadgeTone(task.status)}`}>
                            <span className="lp-pill-dot" />
                            {task.status}
                          </span>
                        </div>
                        {task.failureReason ? (
                          <div className="lp-muted" style={{ color: "var(--lp-danger)" }}>
                            {task.failureReason}
                          </div>
                        ) : null}
                        {canEdit && task.status !== "answered" ? (
                          <div className="lp-card-actions">
                            {(task.status === "failed" || task.status === "cancelled") ? (
                              <button
                                type="button"
                                className="lp-btn lp-btn--primary"
                                disabled={busyId !== null}
                                onClick={async () => {
                                  setBusyId(task.taskId);
                                  try {
                                    await pageApi.retryTask(page.pageId, task.taskId);
                                    await onRefreshPage();
                                  } finally {
                                    setBusyId(null);
                                  }
                                }}
                              >
                                Retry
                              </button>
                            ) : null}
                            {task.status !== "cancelled" ? (
                              <button
                                type="button"
                                className="lp-btn lp-btn--danger"
                                disabled={busyId !== null}
                                onClick={async () => {
                                  setBusyId(task.taskId);
                                  try {
                                    await pageApi.cancelTask(page.pageId, task.taskId);
                                    await onRefreshPage();
                                  } finally {
                                    setBusyId(null);
                                  }
                                }}
                              >
                                Cancel
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </article>
                );
              })
            )}
          </>
        ) : null}

        {activeTab === "comments" ? (
          <>
            {canEdit ? (
              <form className="lp-card" onSubmit={(e) => void handleCreateComment(e)}>
                <strong>New comment</strong>
                <span className="lp-muted">
                  {page.commentBoardChannel
                    ? `Also posts to the original thread in #${page.commentBoardChannel.replace(/^#/, "")}.`
                    : "Visible to members of this Page."}
                </span>
                {commentTarget ? (
                  <>
                    <blockquote className="lp-comment-quote">{commentTarget.quotedText}</blockquote>
                    <button
                      type="button"
                      className="lp-btn lp-btn--ghost"
                      onClick={() => {
                        setDraftTarget(commentText ? null : undefined);
                        onClearSelection();
                      }}
                    >
                      Remove quote
                    </button>
                  </>
                ) : null}
                <CommentMentionInput
                  id="lp-new-comment"
                  commentRef={commentInput}
                  mentions={mentions}
                  value={commentText}
                  onChange={(value) => {
                    setDraftTarget(value ? commentTarget : undefined);
                    setCommentText(value);
                  }}
                />
                <button
                  type="submit"
                  className="lp-btn lp-btn--primary"
                  onMouseDown={keepMentionFieldFocused}
                  disabled={busyId !== null || !commentText.trim()}
                >
                  Post comment
                </button>
              </form>
            ) : null}
            {commentThreads.length === 0 ? (
              <div className="lp-muted">No comments yet.</div>
            ) : (
              commentThreads.map((thread) => (
                <article key={thread.commentThreadId} className="lp-card">
                  <div className="lp-card-head">
                    <span className="lp-muted lp-comment-quote">{thread.quotedText || "Page comment"}</span>
                    <span className={`lp-pill ${thread.status === "open" ? "lp-pill--warn" : "lp-pill--working"}`}>
                      {thread.status}
                    </span>
                  </div>
                  {thread.comments.map((c) => (
                    <div key={c.commentId}>
                      <strong>{c.authorHandle}:</strong> {c.text}
                    </div>
                  ))}
                  {canEdit ? (
                    <div className="lp-card-actions">
                      <CommentMentionInput
                        id={`lp-reply-${thread.commentThreadId}`}
                        mentions={mentions}
                        value={replyDrafts[thread.commentThreadId] ?? ""}
                        onChange={(value) => setReplyDrafts((prev) => ({
                          ...prev,
                          [thread.commentThreadId]: value,
                        }))}
                      />
                      <button
                        type="button"
                        className="lp-btn"
                        disabled={busyId !== null || !(replyDrafts[thread.commentThreadId] ?? "").trim()}
                        onMouseDown={keepMentionFieldFocused}
                        onClick={() => void handleReplyComment(thread.commentThreadId)}
                      >
                        Reply
                      </button>
                      <button
                        type="button"
                        className="lp-btn lp-btn--ghost"
                        disabled={busyId !== null}
                        onClick={async () => {
                          setBusyId(thread.commentThreadId);
                          try {
                            if (thread.status === "open") {
                              await pageApi.resolveComment(page.pageId, thread.commentThreadId);
                            } else {
                              await pageApi.reopenComment(page.pageId, thread.commentThreadId);
                            }
                            await onRefreshPage();
                          } finally {
                            setBusyId(null);
                          }
                        }}
                      >
                        {thread.status === "open" ? "Resolve" : "Reopen"}
                      </button>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </>
        ) : null}

        {activeTab === "share" ? (
          <>
            <div className="lp-card">
              <strong>Members ({(page.members ?? []).length})</strong>
              {(page.members ?? []).map((m) => (
                <div key={m.actorId} className="lp-card-head">
                  <div>
                    <strong>{m.handle}</strong>{" "}
                    <span className="lp-muted">
                      {m.kind} · {m.role}
                    </span>
                  </div>
                  {isOwner && m.actorId !== actorId && m.role !== "owner" ? (
                    <button
                      type="button"
                      className="lp-btn lp-btn--danger"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId(m.actorId);
                        try {
                          await pageApi.removeMember(page.pageId, m.actorId);
                          await onRefreshPage();
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      Revoke
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
            {isOwner ? (
              <form className="lp-card" onSubmit={(e) => void handleCreateInvite(e)}>
                <strong>Generate one-time invite link</strong>
                <input
                  type="text"
                  className="lp-input"
                  placeholder="Handle (e.g. alex)"
                  value={inviteHandle}
                  onChange={(e) => setInviteHandle(e.target.value)}
                />
                <input
                  type="text"
                  className="lp-input"
                  placeholder="Actor ID (optional, defaults to human:<handle>)"
                  value={inviteUserId}
                  onChange={(e) => setInviteUserId(e.target.value)}
                />
                <select
                  className="lp-select"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value === "viewer" ? "viewer" : "editor")}
                >
                  <option value="editor">Editor</option>
                  <option value="viewer">Viewer</option>
                </select>
                <button
                  type="submit"
                  className="lp-btn lp-btn--primary"
                  disabled={busyId !== null || !inviteHandle.trim()}
                >
                  Create invite link
                </button>
                {generatedInviteUrl ? (
                  <div className="lp-card" style={{ background: "var(--lp-paper)" }}>
                    <div className="lp-mono">{generatedInviteUrl}</div>
                    <button
                      type="button"
                      className="lp-btn"
                      onClick={() => void navigator.clipboard?.writeText(generatedInviteUrl)}
                    >
                      Copy invite URL
                    </button>
                  </div>
                ) : null}
              </form>
            ) : null}
          </>
        ) : null}

        {activeTab === "history" ? (
          <>
            {canEdit ? (
              <form className="lp-card" onSubmit={(e) => void handleSaveMilestone(e)}>
                <strong>Save named milestone</strong>
                <input
                  type="text"
                  className="lp-input"
                  placeholder="Milestone name…"
                  value={milestoneName}
                  onChange={(e) => setMilestoneName(e.target.value)}
                />
                <button
                  type="submit"
                  className="lp-btn lp-btn--primary"
                  disabled={busyId !== null || !milestoneName.trim()}
                >
                  Save milestone
                </button>
              </form>
            ) : null}
            {revisions.length === 0 ? (
              <div className="lp-muted">No revisions recorded yet.</div>
            ) : (
              [...revisions].reverse().map((rev) => (
                <article key={rev.revisionId} className="lp-card">
                  <div className="lp-card-head">
                    <strong>{rev.name || `${rev.kind} · seq ${rev.seq}`}</strong>
                    <span className="lp-muted">rev {rev.seq}</span>
                  </div>
                  <div className="lp-muted">{rev.summary}</div>
                  {previewRevId === rev.revisionId ? (
                    <div className="lp-mono" style={{ background: "var(--lp-paper)", padding: 6, borderRadius: 4 }}>
                      Title: {rev.title} ({rev.blockSnapshots.length} blocks)
                    </div>
                  ) : null}
                  <div className="lp-card-actions">
                    <button
                      type="button"
                      className="lp-btn lp-btn--ghost"
                      onClick={() =>
                        setPreviewRevId((cur) => (cur === rev.revisionId ? null : rev.revisionId))
                      }
                    >
                      {previewRevId === rev.revisionId ? "Hide preview" : "Preview"}
                    </button>
                    {isOwner ? (
                      <button
                        type="button"
                        className="lp-btn lp-btn--warn"
                        disabled={busyId !== null}
                        onClick={() => void handleRestore(rev.revisionId)}
                      >
                        Restore
                      </button>
                    ) : null}
                  </div>
                </article>
              ))
            )}
          </>
        ) : null}
      </div>
    </aside>
  );
}
