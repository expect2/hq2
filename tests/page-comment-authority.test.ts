import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageAuthorityStore } from "../src/pages/store.js";
import type { PageActor, PageApplyRequest, ThreadBinding } from "../src/pages/types.js";

const author: PageActor = { kind: "human", actorId: "human:author", handle: "Editor" };
const agent: PageActor = { kind: "agent", actorId: "sample-agent", handle: "Sample Agent" };
const binding: ThreadBinding = { workspaceId: "work", source: "hq/sample", threadId: "root-sample" };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "hq2-comment-authority-"));
  dirs.push(dataDir);
  let time = Date.parse("2025-01-01T00:00:00Z");
  const open = () => new PageAuthorityStore({ dataDir, now: () => time });
  return { dataDir, store: open(), open, expireLease: () => { time += 5 * 60_000; } };
}

describe("Board-bound Page comment outbox", () => {
  it("emits a deliverable reference only after a successful durable save", async () => {
    const { store, open, dataDir } = fixture();
    const { pageId } = await store.materializeThreadPage(author, binding);
    const yjsPath = join(dataDir, "pages", `${pageId}.yjs`);
    rmSync(yjsPath);
    mkdirSync(yjsPath);
    const events = vi.fn();
    store.onCommentDeliveries(events);
    const req: PageApplyRequest = { pageId, opId: "retry", ops: [{ op: "comment", key: "c", text: "Hello" }] };
    await expect(store.pageApply(author, req)).rejects.toThrow();
    expect(events).not.toHaveBeenCalled();
    expect(open().listPendingCommentDeliveries()).toEqual([]);
    expect(store.pageRead(author, { pageId }).commentThreads).toEqual([]);
    rmSync(yjsPath, { recursive: true });
    await store.pageApply(author, req);
    expect(events).toHaveBeenCalledTimes(1);
    expect(open().listPendingCommentDeliveries()).toHaveLength(1);
  });

  it("commits once with the comment, fences duplicate sends, and orders replies across a restart", async () => {
    const { store, open, expireLease } = fixture();
    const events = vi.fn();
    store.onCommentDeliveries(events);
    const req: PageApplyRequest = {
      threadBinding: binding,
      opId: "post",
      ops: [{ key: "c", op: "comment", text: "Please help @sample-agent", quotedText: "Selected @other" }],
    };
    const { pageId, results } = await store.pageApply(author, req);
    const commentId = results[0]!.commentId!;
    const commentThreadId = results[0]!.commentThreadId!;
    expect(events).toHaveBeenCalledWith([{ pageId, commentId }]);
    expect((await store.pageApply(author, req)).deduplicated).toBe(true);
    expect(events).toHaveBeenCalledTimes(1);
    const reply = await store.pageApply(author, {
      pageId,
      threadBinding: { ...binding, threadId: "unrelated" },
      opId: "reply",
      ops: [{ key: "r", op: "comment", commentThreadId, text: "More details" }],
    });
    const replyId = reply.results[0]!.commentId!;
    expect(await store.claimCommentDelivery(pageId, replyId, "premature")).toBeNull();
    const claim = await store.claimCommentDelivery(pageId, commentId, "first");
    expect(claim).toMatchObject({
      pageId, commentId, commentThreadId, threadBinding: binding,
      authorId: author.actorId, authorHandle: author.handle, isReply: false,
      text: "Please help @sample-agent", quotedText: "Selected @other",
    });
    const restarted = open();
    expect(await restarted.claimCommentDelivery(pageId, commentId, "second")).toBeNull();
    expect(await restarted.claimCommentDelivery(pageId, commentId, "first")).toEqual(claim);
    expireLease();
    expect(restarted.listPendingCommentDeliveries()).toEqual([{ pageId, commentId }, { pageId, commentId: replyId }]);
    expect(await restarted.claimCommentDelivery(pageId, commentId, "second")).toEqual(claim);
    expect(await store.completeCommentDelivery(pageId, commentId, "first")).toBe(false);
    expect(await restarted.completeCommentDelivery(pageId, commentId, "second")).toBe(true);
    expect(await store.claimCommentDelivery(pageId, replyId, "reply-claim")).toMatchObject({
      threadBinding: binding, text: "More details", quotedText: "Selected @other", isReply: true,
    });
    expect(await store.completeCommentDelivery(pageId, replyId, "reply-claim")).toBe(true);
    expect(open().listPendingCommentDeliveries()).toEqual([]);
  });

  it("publishes authorized authors, rechecks their ACL, and returns current eligible agent identities", async () => {
    const { store } = fixture();
    const viewer: PageActor = { kind: "human", actorId: "human:viewer", handle: "Viewer" };
    const teamBinding = { ...binding, teamId: "sample" };
    store.setStandingTeamAdmission({
      workspaceId: binding.workspaceId, teamId: "sample", designatedHumanOwner: author,
      humanMembers: [{ ...viewer, role: "viewer" }],
      agents: [agent, { kind: "agent", actorId: "revoked", handle: "Revoked" }]
        .map((a) => ({ actorId: a.actorId, handle: a.handle, harness: "codex" })),
      grantedBy: author.actorId, grantedAt: new Date().toISOString(),
    });
    const { pageId } = await store.materializeThreadPage(author, teamBinding);
    const ops = [{ op: "comment" as const, key: "c", text: "Please review" }];
    await expect(store.pageApply(viewer, { pageId, opId: "viewer", ops })).rejects.toMatchObject({ statusCode: 403 });
    await store.pageApply(agent, { pageId, opId: "agent", ops });
    await store.pageApply(author, {
      pageId, opId: "missing",
      ops: [{ op: "comment", key: "bad", text: "reply", commentThreadId: "missing" }],
    });
    expect(store.listPendingCommentDeliveries()).toEqual([]);
    const added = await store.pageApply(author, { pageId, opId: "human", ops });
    await store.removeMember(author, pageId, "revoked");
    await store.admitAgent(author, pageId, {
      actorId: "isolated", handle: "Isolated", harness: "codex", supportsIsolation: true,
      hasBroaderAudience: true, isolatedSessionId: "isolated-session",
    });
    const delivery = await store.claimCommentDelivery(pageId, added.results[0]!.commentId!, "take");
    expect(delivery).toMatchObject({ authorKind: "human", agentActorIds: [agent.actorId] });

    const writer: PageActor = { ...agent, sessionId: "session-sample", sessionKind: "agent", teamId: "sample" };
    const agentReq = { pageId, opId: "agent-ordinary", ops };
    const posted = await store.pageApply(writer, agentReq);
    expect((await store.pageApply(writer, agentReq)).deduplicated).toBe(true);
    const commentId = posted.results[0]!.commentId!;
    expect(await store.claimCommentDelivery(pageId, commentId, "agent-claim")).toMatchObject({
      authorId: agent.actorId, authorHandle: agent.handle, authorKind: "agent", authorSessionId: writer.sessionId,
      threadBinding: teamBinding, isReply: false,
    });
    expect(await store.completeCommentDelivery(pageId, commentId, "agent-claim")).toBe(true);
    const agentReply = await store.pageApply(writer, {
      pageId, opId: "agent-reply", ops: [{ ...ops[0]!, commentThreadId: posted.results[0]!.commentThreadId }],
    });
    const replyId = agentReply.results[0]!.commentId!;
    expect(store.listPendingCommentDeliveries()).toEqual([{ pageId, commentId: replyId }]);
    await store.removeMember(author, pageId, agent.actorId);
    expect(await store.claimCommentDelivery(pageId, replyId, "revoked")).toBeNull();
    expect(store.listPendingCommentDeliveries()).toEqual([]);
  });

  it("keeps Ask answers, clarification discussions and their public-looking replies on the Page", async () => {
    const { store } = fixture();
    const writer = { ...agent, sessionId: "session-agent", teamId: "sample" };
    const teamBinding = { ...binding, teamId: "sample" };
    store.setStandingTeamAdmission({
      workspaceId: binding.workspaceId, teamId: "sample", designatedHumanOwner: author, humanMembers: [],
      agents: [{ actorId: agent.actorId, handle: agent.handle, harness: "codex" }],
      grantedBy: author.actorId, grantedAt: new Date().toISOString(),
    });
    const { pageId } = await store.materializeThreadPage(author, teamBinding);
    const request = await store.pageApply(author, {
      pageId, opId: "ask",
      ops: [
        { key: "ask", op: "ask_peer", recipientIds: [agent.actorId], instruction: "Review" },
        { key: "note", op: "comment", refOpKey: "ask", text: "Ask context" },
      ],
    });
    const { taskId, askId, attemptId } = request.dispatchIntents[0]!;
    await store.claimTask(pageId, taskId, attemptId);
    const comments = await store.pageApply(writer, {
      pageId, opId: "internal",
      ops: [
        { key: "ask-linked", op: "comment", askId, text: "@editor Question" },
        { key: "clarification", op: "comment", isClarification: true, text: "@editor Clarify" },
        { key: "answer", op: "comment", answerFor: { taskId, askId, attemptId }, text: "@editor Answer" },
      ],
    });
    expect(store.getTaskState(pageId, taskId)?.status).toBe("answered");
    const historical = store.createBackup();
    const answerThreadId = comments.results[2]!.commentThreadId!;
    delete historical.pages[pageId]!.state.commentThreads[answerThreadId]!.comments[0]!.askId;
    store.restoreBackup(historical);
    for (const internal of [request.results[1]!, ...comments.results]) {
      await store.pageApply(author, {
        pageId, opId: `follow-up-${internal.key}`,
        ops: [{ key: "follow-up", op: "comment", text: "@sample-agent Thanks", commentThreadId: internal.commentThreadId }],
      });
    }
    await store.pageApply({ ...writer, teamId: "unrelated" }, {
      pageId, opId: "wrong-team", ops: [{ key: "wrong", op: "comment", text: "@sample-agent" }],
    });
    await store.pageApply({ ...writer, audienceScope: "page_isolated", isolatedPageId: pageId }, {
      pageId, opId: "isolated", ops: [{ key: "isolated", op: "comment", text: "@sample-agent" }],
    });
    expect(store.listPendingCommentDeliveries()).toEqual([]);
  });

  it("keeps private and public-client-originated Pages local and restores history without replay", async () => {
    const { store, open } = fixture();
    const ops = [{ op: "comment" as const, key: "c", text: "@sample-agent" }];
    const priv = await store.createPrivatePage(author, { workspaceId: "work", title: "Personal" });
    await store.pageApply(author, { pageId: priv.pageId, threadBinding: binding, opId: "private", ops });
    const clientBinding = { ...binding, threadId: "client-thread" };
    const client = await store.pageApply(author, { threadBinding: clientBinding, opId: "client", ops }, { unverifiedThreadBinding: true });
    await open().pageApply(author, { pageId: client.pageId, opId: "again", ops });
    expect(store.listPendingCommentDeliveries()).toEqual([]);

    const original = await store.pageApply(author, { threadBinding: binding, opId: "original", ops });
    const oldBackup = store.createBackup();
    expect(store.listPendingCommentDeliveries()).toHaveLength(1);
    store.restoreBackup(oldBackup);
    expect(store.listPendingCommentDeliveries()).toEqual([]);
    expect((await store.pageApply(author, { threadBinding: binding, opId: "original", ops })).deduplicated).toBe(true);
    const reply = await store.pageApply(author, {
      pageId: original.pageId, opId: "after-upgrade",
      ops: [{ op: "comment", key: "reply", text: "New reply", commentThreadId: original.results[0]!.commentThreadId }],
    });
    expect(store.listPendingCommentDeliveries()).toEqual([{ pageId: original.pageId, commentId: reply.results[0]!.commentId }]);
  });
});
