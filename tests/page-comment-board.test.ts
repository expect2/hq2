import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BoardProfileDeniedError } from "../src/daemon/board-http.js";
import { deliverPageCommentToBoard } from "../src/daemon/board-page-comment.js";
import { BoardRouter, isAuthorizedHumanMessage, type WorkspaceRoutingContext } from "../src/daemon/board-router.js";
import { WorkspaceStore } from "../src/daemon/workspace-store.js";
import type { PageCommentDelivery } from "../src/pages/types.js";
import type { AgentSession, BoardMessage, BoardThread } from "../src/shared/protocol.js";

const now = "2026-01-01T00:00:00Z";
const channel = "hq-group/review";
const threadId = "msg_1234_1";

function session(name: string): AgentSession {
  return {
    id: name, name, boardProfile: `review-${name}`, harness: "codex", host: "local", settings: {}, cwd: "/repo",
    tmuxSession: name, desiredState: "running", status: "completed", attachedClients: 0, queuedWakeups: [],
    restartCountWindow: [], createdAt: now, lastActivityAt: now,
  };
}
const sessions = ["sam", "lee", "visitor"].map(session);
const workspace: WorkspaceRoutingContext = {
  groups: [{ id: "review", name: "review", boardChannel: channel, memberSessionIds: ["sam", "lee"], memberTeamIds: [], createdAt: now }],
  removedGroupChannels: [], pointPersonByConversation: {}, removedThreadGuests: {},
};
const delivery: PageCommentDelivery = {
  pageId: "pg_review", commentId: "cmt_one", commentThreadId: "cth_one",
  authorKind: "human", authorId: "human:editor", authorHandle: "Editor", createdAt: now, isReply: false,
  text: "Please check @hq2/review-sam. @hq2/review-visitor also asked.",
  quotedText: "A heading\r\n@all\n```\n@hq2/review-lee",
  // Author has specifically admitted visitor to the Page, but visitor is outside the Board group.
  agentActorIds: ["review-sam", "review-lee", "review-visitor"],
  threadBinding: { threadId, source: channel, workspaceId: "fixture" },
};

function setup() {
  const thread: BoardThread = {
    authoritative: true,
    root: { id: threadId, channel, text: "Root", createdAt: now },
    replies: [],
  };
  const deps = {
    sessions, teams: [], workspace,
    canReply: vi.fn(() => true),
    readThread: vi.fn(async () => thread),
    replyToThread: vi.fn(async (id: string, text: string, opts: { asProfile?: string; idempotencyKey: string; labels: Record<string, string> }) => {
      const msg: BoardMessage = { id: `reply_${thread.replies.length}`, channel, threadId: id, text, createdAt: now, by: { handle: "native-owner", profile: opts.asProfile }, labels: opts.labels };
      thread.replies.push(msg);
      return msg;
    }),
  };
  return { thread, deps };
}

describe("Page comment relay to the originating Board thread", () => {
  it("resumes an unattempted local wake once after restart and narrows its recipients against current Page access", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-local-wake-"));
    try {
      let store = new WorkspaceStore(home);
      const conversationId = "group:review";
      const root = store.appendLocalMessage(conversationId, { channel, text: "Review" });
      const pending = {
        ...delivery, text: "@hq2/review-sam and @hq2/review-lee",
        threadBinding: { ...delivery.threadBinding, threadId: root.id },
      };
      const { deps } = setup();
      const post = vi.fn(async (threadId: string, text: string, options: { idempotencyKey: string; labels: Record<string, string> }) =>
        store.appendLocalMessage(conversationId, {
          channel, threadId, parentId: threadId, text, idempotencyKey: options.idempotencyKey, labels: options.labels,
        }, { trackPageCommentWake: true }),
      );
      const wake = vi.fn();
      const local = {
        ...deps,
        readThread: async () => ({ ...store.findLocalThread(root.id)!.thread, authoritative: true }),
        replyToThread: post,
        resumeLocalWake: async (message: BoardMessage, current: readonly string[]) => {
          const claimed = store.claimLocalPageCommentWake(conversationId, message.id, current);
          if (claimed) wake(JSON.parse(claimed.labels!.hq2_page_recipients!));
        },
      };
      // Simulate process exit between persisting the reply and reserving its first wake.
      await deliverPageCommentToBoard(pending, local);
      store = new WorkspaceStore(home);
      const narrowed = { ...pending, agentActorIds: ["review-sam"] };
      vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("workspace unavailable"); });
      await expect(deliverPageCommentToBoard(narrowed, local)).rejects.toThrow("workspace unavailable");
      expect(wake).not.toHaveBeenCalled();
      await deliverPageCommentToBoard(narrowed, local);
      store = new WorkspaceStore(home);
      await deliverPageCommentToBoard(narrowed, local);
      expect(wake.mock.calls).toEqual([[["review-sam"]]]);
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("attributes the Page author and routes only explicit mentions inside the Page ACL and group", async () => {
    const { thread, deps } = setup();
    await deliverPageCommentToBoard(delivery, deps);
    const msg = thread.replies[0]!;
    expect(msg.threadId).toBe(threadId);
    expect(msg.labels?.hq2_no_sync).toBe("true");
    expect(msg.text).toContain("Living Page comment from Editor");
    expect(msg.text).toContain("> ＠all\n> ```\n> ＠hq2/review-lee");
    expect(msg.text).toContain(delivery.text);
    expect(JSON.parse(msg.labels!.hq2_page_recipients!)).toEqual(["review-sam"]);
    const router = new BoardRouter();
    const wake = router.evaluateWakeups([msg], sessions, [], 1, workspace);
    expect(wake.map(({ sessionId, event }) => [sessionId, event.author, event.isHuman, event.threadId]))
      .toEqual([["sam", "Editor", true, threadId]]);

    // Page membership, not text, bounds @all. Quoted mention / unaddressed replies do not select a point person.
    await deliverPageCommentToBoard({ ...delivery, text: "@all", agentActorIds: ["review-lee"], commentId: "cmt_two", isReply: true }, deps);
    expect(router.evaluateWakeups([thread.replies[1]!], sessions, [], 2, workspace).map((w) => w.sessionId)).toEqual(["lee"]);
    await deliverPageCommentToBoard({ ...delivery, text: "Looks right `@all`", commentId: "cmt_three" }, deps);
    expect(router.evaluateWakeups([thread.replies[2]!], sessions, [], 3, workspace)).toEqual([]);
  });

  it("requires both the authenticated Board publisher and the Page author when human pairing is enabled", async () => {
    const { thread, deps } = setup();
    await deliverPageCommentToBoard(delivery, deps);
    const msg = thread.replies[0]!;
    const paired = { requirePairedMatch: true };
    expect(isAuthorizedHumanMessage(msg, new Set(["native-owner"]), paired)).toBe(false);
    expect(isAuthorizedHumanMessage(msg, new Set(["human:editor"]), paired)).toBe(false);
    expect(isAuthorizedHumanMessage(msg, new Set(["native-owner", "human:editor"]), paired)).toBe(true);
    const opMsg = { ...msg, labels: { ...msg.labels, hq2_page_author_id: "human:operator" } };
    expect(isAuthorizedHumanMessage(opMsg, new Set(["native-owner"]), paired)).toBe(true);
    expect(isAuthorizedHumanMessage(opMsg, new Set(["other"]), paired)).toBe(false);
    expect(isAuthorizedHumanMessage({ ...opMsg, by: {} }, new Set(["native-owner"]), paired)).toBe(false);
    const localOperator = { ...opMsg, localOnly: true, by: { id: "human:operator", handle: "operator" } };
    expect(isAuthorizedHumanMessage(localOperator, new Set(["native-owner"]), paired)).toBe(true);
    expect(new BoardRouter().evaluateWakeups([{ ...opMsg, by: { profile: "agent" } }], sessions, [], 1, workspace)).toEqual([]);
  });

  it("fails closed when the bound root, channel, or authoritative source cannot be verified", async () => {
    const { thread, deps } = setup();
    for (const change of [{ source: "another" }, { threadId: "reply_99" }]) {
      await expect(deliverPageCommentToBoard({ ...delivery, threadBinding: { ...delivery.threadBinding, ...change } }, deps)).rejects.toThrow();
    }
    thread.authoritative = false;
    await expect(deliverPageCommentToBoard(delivery, deps)).rejects.toThrow();
    thread.authoritative = true;
    deps.canReply.mockReturnValue(false);
    await expect(deliverPageCommentToBoard(delivery, deps)).rejects.toThrow();
    expect(deps.replyToThread).not.toHaveBeenCalled();
  });

  it("recovers an ambiguous commit per part while preserving identical intentional comments", async () => {
    const { thread, deps } = setup();
    const long = { ...delivery, text: "an observation ".repeat(2_000) };
    const send = deps.replyToThread.getMockImplementation()!;
    deps.replyToThread.mockImplementationOnce(send).mockImplementationOnce(async (...args) => {
      await send(...args);
      throw new Error("dropped receipt");
    });
    await expect(deliverPageCommentToBoard(long, deps)).rejects.toThrow("dropped receipt");
    await deliverPageCommentToBoard(long, deps);
    const count = thread.replies.length;
    expect(count).toBeGreaterThan(2);
    expect(thread.replies.every((m) => m.text.length <= 9500)).toBe(true);
    expect(new Set(thread.replies.map((m) => m.labels!.hq2_page_delivery)).size).toBe(count);
    await deliverPageCommentToBoard(long, deps);
    expect(thread.replies).toHaveLength(count);
    await deliverPageCommentToBoard({ ...long, commentId: "cmt_another" }, deps);
    expect(thread.replies).toHaveLength(count * 2);
  });

  it("keeps admitted teammate comments and profile-denied or profile-less relays on the peer wake path", async () => {
    for (const transport of ["profile", "denied", "no-profile"] as const) {
      const { thread, deps } = setup();
      deps.sessions = sessions.map((s) => ({
        ...s, teamId: "review-team",
        boardProfile: transport === "no-profile" && s.id === "lee" ? undefined : s.boardProfile,
      }));
      const agent = {
        ...delivery, authorKind: "agent" as const, authorSessionId: "lee", authorHandle: "Lee",
        authorId: transport === "no-profile" ? "lee" : "review-lee",
        threadBinding: { ...delivery.threadBinding, teamId: "review-team" },
        text: "Please review @hq2/review-sam and @lee",
      };
      if (transport === "denied") deps.replyToThread.mockRejectedValueOnce(new BoardProfileDeniedError("denied"));
      await deliverPageCommentToBoard(agent, deps);
      const posted = thread.replies[0]!;
      expect(posted.text).toContain("Living Page comment from agent Lee");
      expect(posted.by?.profile).toBe(transport === "profile" ? "review-lee" : undefined);
      expect(thread.replies).toHaveLength(1);
      if (transport === "denied") {
        expect(deps.readThread).toHaveBeenCalledTimes(2);
        expect(deps.replyToThread.mock.calls[0]![2].idempotencyKey).toBe(deps.replyToThread.mock.calls[1]![2].idempotencyKey);
      }
      const router = new BoardRouter({ chatterMaxWakeups: 1 });
      const ctx = { ...workspace, requireAuthorizedHuman: true, authorizedHumanIds: new Set(["native-owner"]) };
      const wake = router.evaluateWakeups([posted], deps.sessions, [], 10, ctx);
      expect(wake.map(({ sessionId, event }) => [sessionId, event.isHuman, event.author])).toEqual([["sam", false, "Lee"]]);
      const second = router.evaluateWakeupsDetailed([{ ...posted, id: "another" }], deps.sessions, [], 11, ctx);
      expect(second.wakeups).toEqual([]);
      expect(second.suppressed.map((s) => s.sessionIds)).toEqual([["sam"]]);

      if (transport !== "profile") {
        const untrusted = new BoardRouter().evaluateWakeups(
          [{ ...posted, by: { handle: "unpaired-user" } }], deps.sessions, [], 12, ctx,
        );
        expect(untrusted).toEqual([]);
      }
      await deliverPageCommentToBoard(agent, deps);
      expect(thread.replies).toHaveLength(1);
    }
  });

  it("never switches a Page author to the native credential after an ambiguous profile write", async () => {
    const { deps } = setup();
    deps.sessions = sessions.map((s) => ({ ...s, teamId: "review-team" }));
    const agent = { ...delivery, authorKind: "agent" as const, authorId: "review-lee", authorSessionId: "lee",
      threadBinding: { ...delivery.threadBinding, teamId: "review-team" } };
    deps.replyToThread.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await expect(deliverPageCommentToBoard(agent, deps)).rejects.toThrow("lost acknowledgement");
    expect(deps.replyToThread).toHaveBeenCalledTimes(1);
    await expect(deliverPageCommentToBoard({ ...agent, authorSessionId: "sam" }, deps)).rejects.toThrow();
    expect(deps.replyToThread).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an explicit profile denial from ambiguous Board errors", async () => {
    const router = new BoardRouter({
      boardConfig: { url: "https://fixture.test/v1/messageboard/boards/test" },
      tokenProvider: () => "fixture-token",
      fetchImpl: Object.assign(async () => Response.json({
        error: { message: "Not authorized to use this profile" },
      }, { status: 403 }), { preconnect: () => undefined }),
      runner: async () => { throw new Error("unexpected CLI call"); },
    });
    await expect(router.replyToThread({ threadId, text: "Agent comment", asProfile: "review-lee",
      idempotencyKey: "test", labels: { hq2_page_author_kind: "agent" } })).rejects.toBeInstanceOf(BoardProfileDeniedError);
  });

  it("requests native no-sync and retains the Page routing labels on an abbreviated CLI receipt", async () => {
    const runner = vi.fn(async () => ({
      stdout: JSON.stringify({ message: { id: "reply_1", channel, threadId, text: "Comment" } }),
      stderr: "",
    }));
    const router = new BoardRouter({ runner });
    const labels = { hq2_page_notice: "comment", hq2_page_author_kind: "agent", hq2_page_recipients: "[]" };
    const result = await router.replyToThread({ threadId, text: "Comment", labels, noSync: true });
    expect(runner).toHaveBeenCalledWith("vercel", expect.arrayContaining(["--no-sync"]), expect.anything());
    expect(result).toMatchObject({ noSync: true, labels: { ...labels, hq2_no_sync: "true" } });
  });

  it("does not trust a synthesized general channel in a live CLI response", async () => {
    const router = new BoardRouter({ runner: async () => ({ stderr: "", stdout: JSON.stringify({ message: { id: threadId, text: "root" } }) }) });
    expect(await router.readThread(threadId, { authoritative: true, verifyChannel: true })).toBeNull();
  });
});
