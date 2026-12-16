import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { PageAuthorityServer, PageAuthorityStore, type PageActor, type PageApplyReceipt } from "../src/pages/index.js";
import type { AgentSession, BoardMessage, WakeupEvent } from "../src/shared/protocol.js";

const author: PageActor = { kind: "human", actorId: "human:editor", handle: "editor" };

function agent(home: string, name: string, teamId?: string): AgentSession {
  return {
    id: `session-${name}`, name, boardProfile: name, host: "local", harness: "codex", settings: {},
    cwd: home, tmuxSession: name, desiredState: "running", status: "waiting_for_input", attachedClients: 0,
    queuedWakeups: [], restartCountWindow: [], createdAt: "", lastActivityAt: "", teamId,
  };
}

function observeWakeups(daemon: Hq2Daemon) {
  return vi.spyOn(daemon as unknown as {
    dispatchBoardWakeupBatch(wakes: { sessionId: string; event: WakeupEvent }[]): Promise<unknown>
  }, "dispatchBoardWakeupBatch").mockResolvedValue({ deliveredSessionIds: [], steeredSessionIds: [], queuedSessionIds: [] });
}

describe("Page comment delivery through the daemon", () => {
  it("delivers browser comments from a separate authority on connect and on commit, keeping the group and the quote scoped", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-comment-relay-"));
    const sessions = ["reader", "quoted", "outsider"].map((name) => agent(home, name));
    writeFileSync(join(home, "state.json"), JSON.stringify({ version: 1, teams: [], sessions, hosts: [] }));
    const board = new BoardRouter({
      boardConfig: { url: "https://board.invalid" },
      useDirectHttp: false,
      runner: async () => { throw new Error("Unexpected Board CLI call"); },
    });
    const daemon = new Hq2Daemon({ hq2Home: home, homeDir: home, boardRouter: board, installGlobalHooks: false });
    const group = daemon.workspaceStore.createGroup({ name: "Editors", memberSessionIds: ["session-reader", "session-quoted"] });
    const root: BoardMessage = { id: "msg_group_1", text: "Review", channel: group.boardChannel, createdAt: "" };
    const replies: BoardMessage[] = [];
    vi.spyOn(board, "readThread").mockImplementation(async (id) =>
      id === root.id ? { root, replies: [...replies], authoritative: true } : null);
    const post = vi.spyOn(board, "replyToThread").mockImplementation(async (params) => {
      const reply = { ...params, id: `msg_reply_${replies.length + 1}`, channel: root.channel,
        by: { handle: "relay-account" }, createdAt: new Date().toISOString() };
      replies.push(reply);
      return reply;
    });
    const dispatch = observeWakeups(daemon);
    let now = Date.now();
    const store = new PageAuthorityStore({ dataDir: join(home, "pages"), now: () => now });
    const service = new PageAuthorityServer({ store });
    try {
      const { url } = await service.start();
      const { pageId } = await store.materializeThreadPage(author, {
        workspaceId: "default", source: group.boardChannel, threadId: root.id,
      });
      for (const session of sessions) {
        await store.admitAgent(author, pageId, { actorId: session.boardProfile!, handle: session.name, harness: session.harness });
      }
      const token = service.issueSessionToken(author);
      const apply = async (opId: string, op: Record<string, string>) => {
        const response = await fetch(`${url}/api/pages/${pageId}/apply`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ opId, ops: [{ op: "comment", key: "comment", ...op }] }),
        });
        expect(response.status).toBe(200);
        return await response.json() as PageApplyReceipt;
      };
      const comment = { quotedText: "Old note by @quoted", text: "@reader review with @outsider" };
      const first = await apply("create", comment);
      expect(post).not.toHaveBeenCalled();

      // Simulate losing the Page acknowledgement after Board accepted the reply.
      vi.spyOn(store, "completeCommentDelivery").mockRejectedValueOnce(new Error("authority restarting"));
      await daemon.connectExternalPageEventStream();
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      await daemon.deliverPendingPageComments();
      now += 5 * 60_000;
      await Promise.all([daemon.deliverPendingPageComments(), daemon.deliverPendingPageComments()]);
      expect(store.listPendingCommentDeliveries()).toEqual([]);
      expect(post).toHaveBeenCalledTimes(1);

      await apply("create", comment);
      await apply("reply", { commentThreadId: first.results[0]!.commentThreadId!, text: "Thanks, @reader." });
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      await daemon.deliverPendingPageComments();
      expect(store.listPendingCommentDeliveries()).toEqual([]);
      expect(post.mock.calls.map(([req]) => [req.threadId, req.asProfile])).toEqual([
        [root.id, undefined], [root.id, undefined],
      ]);
      expect(post.mock.calls.every(([req]) => req.noSync === true)).toBe(true);
      expect(replies[0]!.text).toContain("editor");
      expect(replies[0]!.text).not.toContain("@quoted");
      const wakes = dispatch.mock.calls.flatMap(([batch]) => batch);
      expect(wakes.map(({ sessionId, event }) => [sessionId, event.author, event.threadId])).toEqual([
        ["session-reader", "editor", root.id], ["session-reader", "editor", root.id],
      ]);
    } finally {
      await daemon.shutdown();
      await service.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("relays team-agent comments and replies as peer messages through the local Board route", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-page-peer-relay-"));
    const team = { id: "authors", name: "Authors", boardChannel: "hq/authors", createdAt: "" };
    const writer = agent(home, "writer", team.id);
    const reviewer = agent(home, "reader", team.id);
    writeFileSync(join(home, "state.json"), JSON.stringify({ version: 1, teams: [team], sessions: [writer, reviewer], hosts: [] }));
    const daemon = new Hq2Daemon({ hq2Home: home, homeDir: home, installGlobalHooks: false });
    const dispatch = observeWakeups(daemon);
    try {
      await daemon.syncTeamPageAdmission(team.id, { operator: author });
      const convId = `team:${team.id}`;
      const root = daemon.workspaceStore.appendLocalMessage(convId, { text: "Review", channel: team.boardChannel });
      const { pageId } = await daemon.pageStore.materializeThreadPage(author, {
        workspaceId: "default", threadId: root.id, source: "board", teamId: team.id,
      });
      const apply = (opId: string, commentThreadId?: string) => daemon.handleRpcRequest("page.apply", {
        pageId, opId, callerSessionId: writer.id,
        ops: [{ op: "comment", key: "c", text: "Draft from @writer for @reader", commentThreadId }],
      }) as Promise<PageApplyReceipt>;
      const first = await apply("proposal-note");
      await apply("follow-up", first.results[0]!.commentThreadId!);
      await daemon.deliverPendingPageComments();

      const replies = daemon.workspaceStore.findLocalThread(root.id)!.thread.replies;
      expect(replies.map((msg) => [msg.by?.profile, msg.labels?.hq2_page_author_kind, msg.threadId])).toEqual([
        [writer.boardProfile, "agent", root.id], [writer.boardProfile, "agent", root.id],
      ]);
      const delivered = dispatch.mock.calls.flatMap(([batch]) => batch);
      expect(delivered.map(({ sessionId, event }) => [sessionId, event.isHuman, event.author])).toEqual([
        [reviewer.id, false, writer.boardProfile], [reviewer.id, false, writer.boardProfile],
      ]);

      // Backlog recorded offline: the author moves teams before the daemon resumes.
      const offline = new PageAuthorityStore({ dataDir: daemon.pageStore.dataDir });
      const commentThreadId = first.results[0]!.commentThreadId!;
      await offline.pageApply(daemon.buildPageActorForSession(writer), { pageId, opId: "before-move",
        ops: [{ key: "c", op: "comment", text: "Prior team", commentThreadId }] });
      await offline.pageApply(author, { pageId, opId: "after-move",
        ops: [{ key: "c", op: "comment", text: "Current human reply", commentThreadId }] });
      vi.spyOn(daemon as unknown as { getMergedSessions(): AgentSession[] }, "getMergedSessions")
        .mockReturnValue([{ ...writer, teamId: "different-team" }, reviewer]);
      await daemon.deliverPendingPageComments();
      expect(daemon.workspaceStore.findLocalThread(root.id)!.thread.replies.map((m) => m.text))
        .toEqual([replies[0]!.text, replies[1]!.text, expect.stringContaining("Current human reply")]);
      expect(offline.listPendingCommentDeliveries()).toEqual([]);
    } finally {
      await daemon.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("persists the Page author on the original local thread and keeps standalone Page comments local", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-comment-local-"));
    const daemon = new Hq2Daemon({ hq2Home: home, homeDir: home, installGlobalHooks: false });
    const remote = vi.spyOn(daemon.boardRouter, "replyToThread").mockRejectedValue(new Error("Unexpected remote write"));
    try {
      const group = daemon.workspaceStore.createGroup({ name: "Notes" });
      const convId = `group:${group.id}`;
      const root = daemon.workspaceStore.appendLocalMessage(convId, { text: "Notes", channel: group.boardChannel });
      const { pageId } = await daemon.pageStore.materializeThreadPage(author, {
        workspaceId: "default", threadId: root.id, source: group.boardChannel,
      });
      const privatePage = await daemon.pageStore.createPrivatePage(author, { workspaceId: "default", title: "Private" });
      for (const target of [pageId, privatePage.pageId]) {
        await daemon.pageStore.pageApply(author, { opId: "comment", pageId: target,
          ops: [{ key: "comment", op: "comment", text: "Comment" }] });
      }
      await daemon.deliverPendingPageComments();
      const replies = daemon.workspaceStore.findLocalThread(root.id)!.thread.replies;
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ threadId: root.id, by: { name: author.handle },
        labels: { hq2_page_id: pageId, hq2_page_author_id: author.actorId } });
      expect(remote).not.toHaveBeenCalled();
    } finally {
      await daemon.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
