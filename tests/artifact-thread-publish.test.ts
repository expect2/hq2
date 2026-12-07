import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hq2Daemon } from "../src/daemon/index.js";
import { BoardRouter, buildThreadSummaries } from "../src/daemon/board-router.js";
import type { BoardMessage, DaemonSnapshot } from "../src/shared/protocol.js";
import { createEmptyWorkspaceState, teamConversationId } from "../src/shared/workspace.js";
import {
  findArtifactForMessage,
  resolveArtifactCardForMessage,
} from "../src/tui/redesign/model.js";
import { extractArtifactPassageRef } from "../src/tui/redesign/SidePanels.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const ESC = "\x1b";
const DOWN = "\x1b[B";

const createdDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface MockBoardCallLog {
  posts: Array<{ channel: string; text: string; asProfile?: string; labels?: Record<string, string> }>;
  replies: Array<{ id: string; threadId: string; text: string; asProfile?: string }>;
}

function attachMockHostedBoard(
  daemon: Hq2Daemon,
  opts?: { failNextReply?: () => boolean; cachedRoot?: BoardMessage },
): MockBoardCallLog {
  const log: MockBoardCallLog = { posts: [], replies: [] };
  let postSeq = 0;
  let replySeq = 0;
  const router = (
    daemon as unknown as {
      boardRouter: {
        getResolvedTarget: () => { configured: boolean };
        getCachedMessage: (id: string) => BoardMessage | undefined;
        postMessage: (p: {
          channel: string;
          text: string;
          asProfile?: string;
          labels?: Record<string, string>;
        }) => Promise<BoardMessage>;
        replyToThread: (p: {
          threadId: string;
          text: string;
          asProfile?: string;
        }) => Promise<BoardMessage>;
        seedSeenMessageIds: (ids: string[]) => void;
      };
    }
  ).boardRouter;

  router.getResolvedTarget = () => ({ configured: true });
  router.getCachedMessage = (id: string) =>
    opts?.cachedRoot && opts.cachedRoot.id === id ? opts.cachedRoot : undefined;
  router.postMessage = async (p) => {
    postSeq += 1;
    log.posts.push(p);
    return {
      id: `msg_root_${postSeq}`,
      channel: p.channel,
      text: p.text,
      labels: p.labels,
      createdAt: new Date().toISOString(),
      by: p.asProfile ? { profile: p.asProfile } : undefined,
    };
  };
  router.replyToThread = async (p) => {
    if (opts?.failNextReply?.()) {
      throw new Error("Simulated Board offline");
    }
    replySeq += 1;
    const id = `msg_reply_${replySeq}`;
    log.replies.push({ id, ...p });
    return {
      id,
      channel: "hq/alpha",
      threadId: p.threadId,
      parentId: p.threadId,
      text: p.text,
      createdAt: new Date().toISOString(),
      by: p.asProfile ? { profile: p.asProfile } : undefined,
    };
  };
  router.seedSeenMessageIds = () => {};
  return log;
}

describe("Package 4 — publishing and revising artifacts inside existing work threads (--thread)", () => {
  it("1. first publish with --thread posts a reply into the work thread (not a root post) with distinct threadId and cardMessageId, and retries cleanly after Board reconnects", async () => {
    const home = tempDir("hq2-art-th1-");
    const work = tempDir("hq2-art-th1-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const workThreadId = "msg_work_thread_100";
      let failBoard = true;
      const log = attachMockHostedBoard(daemon, { failNextReply: () => failBoard });

      const docV1 = join(work, "plan.md");
      writeFileSync(docV1, "# Rollout Plan\n\nStep 1.\n", "utf8");

      // Offline attempt: persisted locally with threadId = workThreadId, card NOT yet posted
      const offlineRes = await daemon.publishArtifact({
        title: "Rollout Plan",
        summary: "Initial rollout plan",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        threadId: workThreadId,
        files: [docV1],
        idempotencyKey: "k_work_a1_v1",
      });
      expect(offlineRes.artifact.ref).toBe("A1");
      expect(offlineRes.artifact.threadId).toBe(workThreadId);
      expect(offlineRes.artifact.publishedInThread).toBe(true);
      expect(offlineRes.revision.cardPosted).toBeFalsy();
      expect(offlineRes.revision.cardMessageId).toBeUndefined();
      expect(log.posts).toHaveLength(0);
      expect(log.replies).toHaveLength(0);

      // Reconnect + idempotent retry: posts reply into workThreadId (NEVER a new root post!)
      failBoard = false;
      const retryRes = await daemon.publishArtifact({
        title: "Rollout Plan",
        summary: "Initial rollout plan",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        threadId: workThreadId,
        files: [docV1],
        idempotencyKey: "k_work_a1_v1",
      });
      expect(retryRes.deduplicated).toBe(true);
      expect(log.posts).toHaveLength(0);
      expect(log.replies).toHaveLength(1);
      expect(log.replies[0]!.threadId).toBe(workThreadId);
      expect(log.replies[0]!.text).toContain("A1@1");

      // Work thread ID and artifact card message ID are stored distinctly!
      expect(retryRes.artifact.threadId).toBe(workThreadId);
      expect(retryRes.artifact.publishedInThread).toBe(true);
      expect(retryRes.artifact.cardMessageId).toBe("msg_reply_1");
      expect(retryRes.revision.cardMessageId).toBe("msg_reply_1");
      expect(retryRes.revision.cardMessageId).not.toBe(retryRes.artifact.threadId);
      expect(retryRes.revision.cardPosted).toBe(true);

      // Third retry does not double-post
      const thirdRes = await daemon.publishArtifact({
        title: "Rollout Plan",
        summary: "Initial rollout plan",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        threadId: workThreadId,
        files: [docV1],
        idempotencyKey: "k_work_a1_v1",
      });
      expect(thirdRes.deduplicated).toBe(true);
      expect(log.replies).toHaveLength(1);
    } finally {
      await daemon.shutdown();
    }
  });

  it("2 & 3. supports multiple distinct artifacts (A1, A2) in the same work thread and revising A1 preserves A1@1's cardMessageId & metadata without colliding with A2", async () => {
    const home = tempDir("hq2-art-th2-");
    const work = tempDir("hq2-art-th2-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const workThreadId = "msg_work_thread_200";
      const log = attachMockHostedBoard(daemon);

      const a1v1File = join(work, "arch.md");
      writeFileSync(a1v1File, "# Architecture v1\n\nInitial design.\n", "utf8");
      const a2v1File = join(work, "bench.md");
      writeFileSync(a2v1File, "# Benchmarks\n\nP99 = 12ms.\n", "utf8");
      const a1v2File = join(work, "arch-v2.md");
      writeFileSync(a1v2File, "# Architecture v2\n\nAddressed review feedback.\n", "utf8");
      const a1v3File = join(work, "arch-v3.md");
      writeFileSync(a1v3File, "# Architecture v3\n\nFinal polish.\n", "utf8");

      // Publish A1@1 into workThreadId
      const a1v1 = await daemon.publishArtifact({
        title: "Architecture",
        summary: "Architecture draft v1",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        threadId: workThreadId,
        files: [a1v1File],
      });
      // Publish SECOND distinct artifact A2@1 into the SAME workThreadId
      const a2v1 = await daemon.publishArtifact({
        title: "Benchmarks",
        summary: "Latency benchmarks",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-astra",
        threadId: workThreadId,
        files: [a2v1File],
      });

      expect(log.posts).toHaveLength(0);
      expect(log.replies).toHaveLength(2);
      expect(a1v1.artifact.ref).toBe("A1");
      expect(a2v1.artifact.ref).toBe("A2");
      expect(a1v1.artifact.threadId).toBe(workThreadId);
      expect(a2v1.artifact.threadId).toBe(workThreadId);
      expect(a1v1.revision.cardMessageId).toBe("msg_reply_1");
      expect(a2v1.revision.cardMessageId).toBe("msg_reply_2");
      expect(a1v1.revision.cardMessageId).not.toBe(a2v1.revision.cardMessageId);

      // Revise A1 WITHOUT passing --thread: defaults to posting A1@2 into workThreadId!
      const a1v2 = await daemon.publishArtifact({
        revise: "A1@1",
        summary: "Addressed review feedback",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        files: [a1v2File],
      });
      expect(a1v2.artifact.ref).toBe("A1");
      expect(a1v2.revision.ref).toBe("A1@2");
      expect(log.posts).toHaveLength(0);
      expect(log.replies).toHaveLength(3);
      expect(log.replies[2]!.threadId).toBe(workThreadId);
      expect(log.replies[2]!.text).toContain("A1@2");

      // A1@1 cardMessageId and metadata are preserved; A1@2 has its own distinct cardMessageId
      const storedA1 = daemon.artifactStore.get("A1")!;
      expect(storedA1.threadId).toBe(workThreadId);
      expect(storedA1.publishedInThread).toBe(true);
      expect(storedA1.cardMessageId).toBe("msg_reply_3");
      expect(storedA1.revisions).toHaveLength(2);
      expect(storedA1.revisions[0]!.cardMessageId).toBe("msg_reply_1");
      expect(storedA1.revisions[0]!.summary).toBe("Architecture draft v1");
      expect(storedA1.revisions[0]!.parts[0]!.name).toBe("arch.md");
      expect(storedA1.revisions[1]!.cardMessageId).toBe("msg_reply_3");
      expect(storedA1.revisions[1]!.summary).toBe("Addressed review feedback");
      expect(storedA1.revisions[1]!.parts[0]!.name).toBe("arch-v2.md");

      // A2 is completely unaffected!
      const storedA2 = daemon.artifactStore.get("A2")!;
      expect(storedA2.threadId).toBe(workThreadId);
      expect(storedA2.cardMessageId).toBe("msg_reply_2");
      expect(storedA2.revisions).toHaveLength(1);
      expect(storedA2.revisions[0]!.cardMessageId).toBe("msg_reply_2");

      // Stale explicit base revision (--revise A1@1) is STILL refused
      await expect(
        daemon.publishArtifact({
          revise: "A1@1",
          summary: "Stale edit",
          conversationId: "team:t1",
          channel: "hq/alpha",
          author: "alpha-neon",
          files: [a1v3File],
        }),
      ).rejects.toThrow(/A1@2/);

      // Bare ref (--revise A1) revises latest (A1@2 -> A1@3) and stays in workThreadId
      const a1v3 = await daemon.publishArtifact({
        revise: "A1",
        summary: "Final polish",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        files: [a1v3File],
      });
      expect(a1v3.revision.ref).toBe("A1@3");
      expect(a1v3.revision.cardMessageId).toBe("msg_reply_4");
      expect(log.replies[3]!.threadId).toBe(workThreadId);

      // 4. Verify findArtifactForMessage & resolveArtifactCardForMessage resolve A1@1, A1@2, A1@3, A2@1
      //    cleanly EVEN WITHOUT labels (hosted Board replies) and NEVER bind to the work thread root or annotations!
      const summaries = daemon.artifactStore.list("team:t1");
      const workRootMsg: BoardMessage = {
        id: workThreadId,
        channel: "hq/alpha",
        text: "Let's design and benchmark the new router in this thread.",
        createdAt: "2026-12-07T10:00:00Z",
      };
      const replyA1v1: BoardMessage = {
        id: "msg_reply_1",
        channel: "hq/alpha",
        threadId: workThreadId,
        parentId: workThreadId,
        text: log.replies[0]!.text,
        createdAt: "2026-12-07T10:01:00Z",
      };
      const replyA2v1: BoardMessage = {
        id: "msg_reply_2",
        channel: "hq/alpha",
        threadId: workThreadId,
        parentId: workThreadId,
        text: log.replies[1]!.text,
        createdAt: "2026-12-07T10:02:00Z",
      };
      const replyA1v2: BoardMessage = {
        id: "msg_reply_3",
        channel: "hq/alpha",
        threadId: workThreadId,
        parentId: workThreadId,
        text: log.replies[2]!.text,
        createdAt: "2026-12-07T10:03:00Z",
      };
      const annotationReply: BoardMessage = {
        id: "msg_ann_1",
        channel: "hq/alpha",
        threadId: workThreadId,
        parentId: workThreadId,
        text: "Annotated **A1@1** (arch.md):\n> \"Initial design.\"\nLooks solid!",
        labels: {
          kind: "artifact-annotation",
          artifact: "A1",
          artifact_rev: "1",
          artifact_note: "ann_123",
          artifact_part: "arch.md",
        },
        createdAt: "2026-12-07T10:04:00Z",
      };

      // Work thread root is NOT an artifact card
      expect(findArtifactForMessage(workRootMsg, summaries)).toBeUndefined();
      expect(resolveArtifactCardForMessage(workRootMsg, summaries)).toBeUndefined();

      // Annotation reply is NOT an artifact card, and STILL resolves as an annotation passage
      expect(findArtifactForMessage(annotationReply, summaries)).toBeUndefined();
      expect(resolveArtifactCardForMessage(annotationReply, summaries)).toBeUndefined();
      expect(extractArtifactPassageRef(annotationReply)).toMatchObject({
        ref: "A1",
        revision: 1,
        target: "arch.md",
      });

      // Each card reply resolves to its exact artifact and exact revision (even with zero labels!)
      const resolvedA1v1 = resolveArtifactCardForMessage(replyA1v1, summaries);
      expect(resolvedA1v1?.artifact.ref).toBe("A1");
      expect(resolvedA1v1?.revisionNumber).toBe(1);
      expect(resolvedA1v1?.revisionRef).toBe("A1@1");
      expect(resolvedA1v1?.artifact.latestRevisionRef).toBe("A1@1");
      expect(resolvedA1v1?.artifact.summary).toBe("Architecture draft v1");
      expect(resolvedA1v1?.artifact.parts[0]!.name).toBe("arch.md");
      expect(findArtifactForMessage(replyA1v1, summaries)?.ref).toBe("A1");

      const resolvedA1v2 = resolveArtifactCardForMessage(replyA1v2, summaries);
      expect(resolvedA1v2?.artifact.ref).toBe("A1");
      expect(resolvedA1v2?.revisionNumber).toBe(2);
      expect(resolvedA1v2?.revisionRef).toBe("A1@2");
      expect(resolvedA1v2?.artifact.latestRevisionRef).toBe("A1@2");
      expect(resolvedA1v2?.artifact.summary).toBe("Addressed review feedback");
      expect(resolvedA1v2?.artifact.parts[0]!.name).toBe("arch-v2.md");
      expect(findArtifactForMessage(replyA1v2, summaries)?.ref).toBe("A1");

      const resolvedA2v1 = resolveArtifactCardForMessage(replyA2v1, summaries);
      expect(resolvedA2v1?.artifact.ref).toBe("A2");
      expect(resolvedA2v1?.revisionNumber).toBe(1);
      expect(resolvedA2v1?.revisionRef).toBe("A2@1");
      expect(resolvedA2v1?.artifact.summary).toBe("Latency benchmarks");
      expect(findArtifactForMessage(replyA2v1, summaries)?.ref).toBe("A2");
    } finally {
      await daemon.shutdown();
    }
  });

  it("4b. ThreadDrawer renders inline ArtifactCards on thread replies (not the work root) and opens each card at its exact revision", async () => {
    const workRoot: BoardMessage = {
      id: "th_work_42",
      channel: "hq/payments",
      text: "Implement webhook retries and publish review artifacts here",
      createdAt: "2026-12-07T10:00:00Z",
      by: { profile: "meir" },
    };
    const replyA1v1: BoardMessage = {
      id: "msg_a1_v1",
      channel: "hq/payments",
      threadId: "th_work_42",
      parentId: "th_work_42",
      text: "Published artifact **A1@1 · Retry Design**\nInitial draft",
      createdAt: "2026-12-07T10:01:00Z",
      by: { profile: "payments-neon" },
    };
    const replyA2v1: BoardMessage = {
      id: "msg_a2_v1",
      channel: "hq/payments",
      threadId: "th_work_42",
      parentId: "th_work_42",
      text: "Published artifact **A2@1 · Load Test**\nP99 numbers",
      createdAt: "2026-12-07T10:02:00Z",
      by: { profile: "payments-astra" },
    };
    const replyA1v2: BoardMessage = {
      id: "msg_a1_v2",
      channel: "hq/payments",
      threadId: "th_work_42",
      parentId: "th_work_42",
      text: "Updated artifact **A1@2 · Retry Design**\nCapped backoff at 30s",
      createdAt: "2026-12-07T10:03:00Z",
      by: { profile: "payments-neon" },
    };

    const ws = createEmptyWorkspaceState();
    const snap: DaemonSnapshot = {
      daemonPid: 1,
      hostAlias: "local",
      teams: [{ id: "t1", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-07T09:00:00Z" }],
      sessions: [
        {
          id: "s_neon",
          name: "neon",
          teamId: "t1",
          boardProfile: "payments-neon",
          host: "local",
          harness: "claude",
          model: "claude-sonnet-4-6",
          settings: {},
          cwd: "/repo",
          tmuxSession: "hq2-neon",
          runtimeMode: "protocol",
          desiredState: "running",
          status: "completed",
          attachedClients: 0,
          queuedWakeups: [],
          restartCountWindow: [],
          createdAt: "2026-12-07T09:00:00Z",
          lastActivityAt: "2026-12-07T09:00:00Z",
        },
      ],
      hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
      harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
      boardConfigured: true,
      boardStatus: "eng/hq2",
      pluginViews: [],
      plugins: [],
      workspace: ws,
      artifacts: [
        {
          ref: "A1",
          latestRevisionRef: "A1@2",
          latestRevisionNumber: 2,
          title: "Retry Design",
          author: "payments-neon",
          conversationId: "team:t1",
          channel: "hq/payments",
          threadId: "th_work_42",
          cardMessageId: "msg_a1_v2",
          publishedInThread: true,
          summary: "Capped backoff at 30s",
          parts: [{ name: "design-v2.md", kind: "markdown" }],
          annotationCount: 0,
          updatedAt: "2026-12-07T10:03:00Z",
          revisionCards: [
            {
              revision: 1,
              revisionRef: "A1@1",
              messageId: "msg_a1_v1",
              summary: "Initial draft",
              parts: [{ name: "design-v1.md", kind: "markdown" }],
              createdAt: "2026-12-07T10:01:00Z",
            },
            {
              revision: 2,
              revisionRef: "A1@2",
              messageId: "msg_a1_v2",
              summary: "Capped backoff at 30s",
              parts: [{ name: "design-v2.md", kind: "markdown" }],
              createdAt: "2026-12-07T10:03:00Z",
            },
          ],
        },
        {
          ref: "A2",
          latestRevisionRef: "A2@1",
          latestRevisionNumber: 1,
          title: "Load Test",
          author: "payments-astra",
          conversationId: "team:t1",
          channel: "hq/payments",
          threadId: "th_work_42",
          cardMessageId: "msg_a2_v1",
          publishedInThread: true,
          summary: "P99 numbers",
          parts: [{ name: "bench.md", kind: "markdown" }],
          annotationCount: 0,
          updatedAt: "2026-12-07T10:02:00Z",
          revisionCards: [
            {
              revision: 1,
              revisionRef: "A2@1",
              messageId: "msg_a2_v1",
              summary: "P99 numbers",
              parts: [{ name: "bench.md", kind: "markdown" }],
              createdAt: "2026-12-07T10:02:00Z",
            },
          ],
        },
      ],
    };

    const openArtifactUrl = vi.fn(
      async (ref: string, rev?: number, _opts?: { view?: string; target?: string }) => ({
        url: `http://127.0.0.1:1/a/${ref}/${rev ?? 1}`,
        ref: `${ref}@${rev ?? 1}`,
      }),
    );

    const backend: WorkspaceRedesignBackend = {
      subscribe: () => () => {},
      snapshot: async () => snap,
      listBoardThreads: async () => buildThreadSummaries([workRoot, replyA1v1, replyA2v1, replyA1v2]),
      readBoardThread: async () => ({ root: workRoot, replies: [replyA1v1, replyA2v1, replyA1v2] }),
      postBoardMessage: async () => workRoot,
      replyBoardThread: async () => replyA1v2,
      sendInput: async () => ({ delivered: true, queued: false }),
      getLocalMessages: async () => [],
      postLocalMessage: async () => workRoot,
      openArtifactUrl,
      openUrlInBrowser: vi.fn(() => true),
      markActivityRead: async () => {},
      markDecisionSettled: async () => {},
      setLastConversation: async () => {},
      setThreadSeen: async () => {},
      setPointPerson: async () => {},
      removeThreadGuest: async () => {},
      createGroup: async () => ({
        id: "g1",
        name: "g",
        boardChannel: "hq/g",
        memberSessionIds: [],
        createdAt: "2026-12-07T09:00:00Z",
      }),
      updateGroupMembers: async () => {},
      deleteGroup: async () => {},
      getSessionTranscript: async () => ({
        sessionId: "s_neon",
        lines: [],
        totalLines: 0,
        truncated: false,
      }),
      stopSession: async () => {},
      restartSession: async () => {},
      deleteSession: async () => {},
      deleteTeam: async () => {},
      respondInteraction: async () => {},
      ensureAssistant: async () => snap.sessions[0]!,
      spawnStandalone: async () => snap.sessions[0]!,
      spawnTeam: async () => ({ team: snap.teams[0]!, sessions: snap.sessions }),
      spawnTeamMember: async () => snap.sessions[0]!,
      listTemplates: async () => [],
      listHosts: async () => snap.hosts,
      listHarnesses: async () => snap.harnesses,
      getBoardStatus: async () => ({ configured: true, target: "eng/hq2" }),
      setBoardTarget: async () => {},
      addHost: async () => {},
      removeHost: async () => {},
      attachSession: async () => {},
    } as unknown as WorkspaceRedesignBackend;

    const tui = await renderTui(
      createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
      { columns: 140, rows: 42 },
    );
    try {
      await tui.settle();
      await tui.settle();
      const frame = tui.lastFrame();
      // Inline reply cards render all three cards with their exact revision refs and part names!
      expect(frame).toContain("A1@1");
      expect(frame).toContain("design-v1.md");
      expect(frame).toContain("A2@1");
      expect(frame).toContain("bench.md");
      expect(frame).toContain("A1@2");
      expect(frame).toContain("design-v2.md");

      // Enter READER mode (Esc): first reply card (A1@1) action is lit; Enter opens A1 at revision 1!
      tui.stdin.write(ESC);
      await tui.settle();
      tui.stdin.write("\r");
      await tui.settle();
      expect(openArtifactUrl).toHaveBeenNthCalledWith(
        1,
        "A1",
        1,
        expect.objectContaining({ view: "read", target: "design-v1.md" }),
      );

      // Down to A2@1 card -> Enter opens A2 at revision 1!
      tui.stdin.write(DOWN);
      await tui.settle();
      tui.stdin.write("\r");
      await tui.settle();
      expect(openArtifactUrl).toHaveBeenNthCalledWith(
        2,
        "A2",
        1,
        expect.objectContaining({ view: "read", target: "bench.md" }),
      );

      // Down to A1@2 card -> Enter opens A1 at revision 2!
      tui.stdin.write(DOWN);
      await tui.settle();
      tui.stdin.write("\r");
      await tui.settle();
      expect(openArtifactUrl).toHaveBeenNthCalledWith(
        3,
        "A1",
        2,
        expect.objectContaining({ view: "read", target: "design-v2.md" }),
      );
    } finally {
      tui.unmount();
    }
  });

  it("5. publishes and revises artifacts inside a local conversation thread (local_...) when Board is unconfigured (and infers conversation from threadId)", async () => {
    const home = tempDir("hq2-art-local-");
    const work = tempDir("hq2-art-local-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      // Seed an existing local work thread root in team:localteam
      const localRoot = daemon.workspaceStore.appendLocalMessage("team:localteam", {
        channel: "hq/localteam",
        text: "Local work thread root",
        by: { name: "meir" },
      });
      expect(localRoot.id.startsWith("local_")).toBe(true);

      const f1 = join(work, "v1.md");
      writeFileSync(f1, "# Local v1\n", "utf8");
      const f2 = join(work, "v2.md");
      writeFileSync(f2, "# Local v2\n", "utf8");
      const fOther = join(work, "other.md");
      writeFileSync(fOther, "# Second artifact\n", "utf8");

      // Omit conversationId & channel — daemon infers both from localRoot.id!
      const pub1 = await daemon.publishArtifact({
        title: "Local Plan",
        summary: "v1 in local thread",
        author: "local-neon",
        conversationId: "",
        channel: "",
        threadId: localRoot.id,
        files: [f1],
      });
      expect(pub1.artifact.conversationId).toBe("team:localteam");
      expect(pub1.artifact.channel).toBe("hq/localteam");
      expect(pub1.artifact.threadId).toBe(localRoot.id);
      expect(pub1.artifact.publishedInThread).toBe(true);
      expect(pub1.revision.cardMessageId).toBeTruthy();
      expect(pub1.revision.cardMessageId).not.toBe(localRoot.id);

      // Second artifact A2 in the same local work thread
      const pubA2 = await daemon.publishArtifact({
        title: "Second Artifact",
        summary: "A2 in same local thread",
        author: "local-astra",
        conversationId: "team:localteam",
        channel: "hq/localteam",
        threadId: localRoot.id,
        files: [fOther],
      });
      expect(pubA2.artifact.ref).toBe("A2");
      expect(pubA2.artifact.threadId).toBe(localRoot.id);
      expect(pubA2.revision.cardMessageId).not.toBe(pub1.revision.cardMessageId);

      // Revise A1 -> posts A1@2 reply into localRoot.id
      const pub2 = await daemon.publishArtifact({
        revise: "A1@1",
        summary: "v2 in local thread",
        author: "local-neon",
        conversationId: "",
        channel: "",
        files: [f2],
      });
      expect(pub2.revision.ref).toBe("A1@2");
      expect(pub2.artifact.threadId).toBe(localRoot.id);
      expect(pub2.revision.cardMessageId).not.toBe(pub1.revision.cardMessageId);

      const localMsgs = daemon.workspaceStore.getLocalMessages("team:localteam");
      // 1 root + 3 replies (A1@1, A2@1, A1@2) — NO extra top-level root posts created!
      expect(localMsgs.filter((m) => !m.threadId)).toHaveLength(1);
      const replies = localMsgs.filter((m) => m.threadId === localRoot.id);
      expect(replies).toHaveLength(3);
      expect(replies[0]!.labels).toMatchObject({
        kind: "artifact-card",
        artifact: "A1",
        artifact_rev: "1",
      });
      expect(replies[1]!.labels).toMatchObject({
        kind: "artifact-card",
        artifact: "A2",
        artifact_rev: "1",
      });
      expect(replies[2]!.labels).toMatchObject({
        kind: "artifact-card",
        artifact: "A1",
        artifact_rev: "2",
      });

      // Artifact card labels must NOT be misclassified as annotation passages
      for (const r of replies) {
        expect(extractArtifactPassageRef(r)).toBeNull();
      }

      // All three resolve cleanly to their exact artifact & revision
      const summaries = daemon.artifactStore.list("team:localteam");
      expect(findArtifactForMessage(localRoot, summaries)).toBeUndefined();
      expect(resolveArtifactCardForMessage(replies[0]!, summaries)).toMatchObject({
        revisionNumber: 1,
        revisionRef: "A1@1",
      });
      expect(resolveArtifactCardForMessage(replies[1]!, summaries)).toMatchObject({
        revisionNumber: 1,
        revisionRef: "A2@1",
      });
      expect(resolveArtifactCardForMessage(replies[2]!, summaries)).toMatchObject({
        revisionNumber: 2,
        revisionRef: "A1@2",
      });
    } finally {
      await daemon.shutdown();
    }
  });

  it("6. preserves backwards compatibility when publishing WITHOUT --thread (creates top-level Board root post)", async () => {
    const home = tempDir("hq2-art-compat-");
    const work = tempDir("hq2-art-compat-work-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const log = attachMockHostedBoard(daemon);
      const doc = join(work, "spec.md");
      writeFileSync(doc, "# Standalone Spec\n", "utf8");

      const pub1 = await daemon.publishArtifact({
        title: "Standalone Spec",
        summary: "Top-level publish",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        files: [doc],
      });
      expect(log.posts).toHaveLength(1);
      expect(log.replies).toHaveLength(0);
      expect(pub1.artifact.threadId).toBe("msg_root_1");
      expect(pub1.artifact.cardMessageId).toBe("msg_root_1");
      expect(pub1.artifact.publishedInThread).toBeFalsy();
      expect(pub1.revision.cardMessageId).toBe("msg_root_1");
      expect(log.posts[0]!.labels).toMatchObject({
        kind: "artifact-card",
        artifact: "A1",
        artifact_rev: "1",
      });

      const doc2 = join(work, "spec-v2.md");
      writeFileSync(doc2, "# Standalone Spec v2\n", "utf8");
      const pub2 = await daemon.publishArtifact({
        revise: "A1@1",
        summary: "Follow-up revision",
        conversationId: "team:t1",
        channel: "hq/alpha",
        author: "alpha-neon",
        files: [doc2],
      });
      expect(log.posts).toHaveLength(1);
      expect(log.replies).toHaveLength(1);
      expect(log.replies[0]!.threadId).toBe("msg_root_1");
      expect(pub2.artifact.threadId).toBe("msg_root_1");
      expect(pub2.artifact.revisions[0]!.cardMessageId).toBe("msg_root_1");
      expect(pub2.revision.cardMessageId).toBe("msg_reply_1");
    } finally {
      await daemon.shutdown();
    }
  });

  it.each(["local teammate", "local guest", "hosted guest", "hosted standalone"] as const)(
    "7. resolves explicit --thread owning conversation before caller home for %s (astra 941 #1)",
    async (mode) => {
      const hosted = mode.startsWith("hosted");
      const home = tempDir("hq2-art-guest-");
      const boardRecords: Array<{ id: string; kind: "post" | "reply"; channel: string; threadId?: string; text: string }> = [];
      const threadChannels = new Map<string, string>();
      let seq = 1;
      const boardRouter = new BoardRouter({
        boardConfig: hosted ? { scope: "acme", name: "eng" } : {},
        runner: async (_cmd, args) => {
          const sub = args[1];
          if (sub === "post") {
            const channel = args[2]!;
            const text = args[3]!;
            const id = `msg_post_${seq++}`;
            threadChannels.set(id, channel);
            boardRecords.push({ id, kind: "post", channel, text });
            return {
              stdout: JSON.stringify({
                id,
                channel,
                text,
                createdAt: new Date().toISOString(),
                by: { handle: "operator" },
              }),
              stderr: "",
            };
          }
          if (sub === "reply") {
            const threadId = args[2]!;
            const text = args[3]!;
            const id = `msg_reply_${seq++}`;
            const channel = threadChannels.get(threadId) ?? "hq/work";
            boardRecords.push({ id, kind: "reply", channel, threadId, text });
            return {
              stdout: JSON.stringify({
                id,
                channel,
                threadId,
                parentId: threadId,
                text,
                createdAt: new Date().toISOString(),
                by: { profile: "guest-ella" },
              }),
              stderr: "",
            };
          }
          return { stdout: JSON.stringify({ messages: [] }), stderr: "" };
        },
      });
      const daemon = new Hq2Daemon({
        hq2Home: home,
        boardRouter,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });
      try {
        const { team: homeTeam } = await daemon.createTeam({ name: "home", cwd: home, slots: [] });
        const { team: workTeam } = await daemon.createTeam({ name: "work", cwd: home, slots: [] });
        const guest = await daemon.createSession({
          name: "ella",
          harness: "claude",
          cwd: home,
          teamId:
            mode === "hosted standalone"
              ? undefined
              : mode === "local teammate"
                ? workTeam.id
                : homeTeam.id,
          boardProfile: "guest-ella",
        });
        const workConv = teamConversationId(workTeam.id);
        const root = hosted
          ? await boardRouter.postMessage({ channel: workTeam.boardChannel, text: "Review this change" })
          : (await daemon.sendLocalConversationPost({ conversationId: workConv, text: "Review this change" })).message;
        const pub = await daemon.publishArtifact({
          callerSessionId: guest.id,
          author: "",
          conversationId: "",
          channel: "",
          threadId: root!.id,
          title: "Change notes",
          summary: "For the work team",
          texts: [{ content: "Check the docs", name: "notes.md" }],
        });
        const visible = hosted
          ? boardRecords.filter((p) => p.kind === "reply" && p.threadId === root!.id).length
          : (await daemon.readBoardThread(root!.id))!.replies.filter((r) => r.id === pub.revision.cardMessageId).length;
        expect(pub.revision.cardPosted).toBe(true);
        expect(visible).toBe(1);
        expect(pub.artifact.conversationId).toBe(workConv);
        expect(pub.artifact.author).toBe("guest-ella");
      } finally {
        await daemon.shutdown({ stopSessions: true });
      }
    },
  );

  it.each([
    [80, 24],
    [140, 40],
  ] as const)(
    "8. brings reply artifact card into view on Down and blocks blind Enter off-screen at %ix%i (astra 941 #2)",
    async (columns, rows) => {
      const workRoot: BoardMessage = {
        id: "th_work_long",
        channel: "hq/payments",
        text: "Implement webhook retries and publish review artifacts here",
        createdAt: "2026-12-07T10:00:00Z",
        by: { profile: "meir" },
      };
      const replyA1v1: BoardMessage = {
        id: "msg_a1_v1",
        channel: "hq/payments",
        threadId: "th_work_long",
        parentId: "th_work_long",
        text: "Published artifact **A1@1 · Retry Design**\nInitial draft",
        createdAt: "2026-12-07T10:01:00Z",
        by: { profile: "payments-neon" },
      };
      const replyA2v1: BoardMessage = {
        id: "msg_a2_v1",
        channel: "hq/payments",
        threadId: "th_work_long",
        parentId: "th_work_long",
        text: "Published artifact **A2@1 · Load Test**\nP99 numbers",
        createdAt: "2026-12-07T10:02:00Z",
        by: { profile: "payments-astra" },
      };
      const tailReplies: BoardMessage[] = Array.from({ length: 76 }, (_, i) => ({
        id: `note-${i}`,
        channel: "hq/payments",
        threadId: "th_work_long",
        parentId: "th_work_long",
        text: `Other thread reply ${i}`,
        createdAt: new Date(Date.UTC(2026, 11, 7, 10, 4 + i)).toISOString(),
        by: { profile: "payments-neon" },
      }));
      const replies = [replyA1v1, replyA2v1, ...tailReplies];
      const ws = createEmptyWorkspaceState();
      const snap: DaemonSnapshot = {
        daemonPid: 1,
        hostAlias: "local",
        teams: [{ id: "t1", name: "payments", boardChannel: "hq/payments", createdAt: "2026-12-07T09:00:00Z" }],
        sessions: [
          {
            id: "s_neon",
            name: "neon",
            teamId: "t1",
            boardProfile: "payments-neon",
            host: "local",
            harness: "claude",
            model: "claude-sonnet-4-6",
            settings: {},
            cwd: "/repo",
            tmuxSession: "hq2-neon",
            runtimeMode: "protocol",
            desiredState: "running",
            status: "completed",
            attachedClients: 0,
            queuedWakeups: [],
            restartCountWindow: [],
            createdAt: "2026-12-07T09:00:00Z",
            lastActivityAt: "2026-12-07T09:00:00Z",
          },
        ],
        hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
        harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
        boardConfigured: true,
        boardStatus: "eng/hq2",
        pluginViews: [],
        plugins: [],
        workspace: ws,
        artifacts: [
          {
            ref: "A1",
            latestRevisionRef: "A1@1",
            latestRevisionNumber: 1,
            title: "Retry Design",
            author: "payments-neon",
            conversationId: "team:t1",
            channel: "hq/payments",
            threadId: "th_work_long",
            cardMessageId: "msg_a1_v1",
            publishedInThread: true,
            summary: "Initial draft",
            parts: [{ name: "design-v1.md", kind: "markdown" }],
            annotationCount: 0,
            updatedAt: "2026-12-07T10:01:00Z",
            revisionCards: [
              {
                revision: 1,
                revisionRef: "A1@1",
                messageId: "msg_a1_v1",
                summary: "Initial draft",
                parts: [{ name: "design-v1.md", kind: "markdown" }],
                createdAt: "2026-12-07T10:01:00Z",
              },
            ],
          },
          {
            ref: "A2",
            latestRevisionRef: "A2@1",
            latestRevisionNumber: 1,
            title: "Load Test",
            author: "payments-astra",
            conversationId: "team:t1",
            channel: "hq/payments",
            threadId: "th_work_long",
            cardMessageId: "msg_a2_v1",
            publishedInThread: true,
            summary: "P99 numbers",
            parts: [{ name: "bench.md", kind: "markdown" }],
            annotationCount: 0,
            updatedAt: "2026-12-07T10:02:00Z",
            revisionCards: [
              {
                revision: 1,
                revisionRef: "A2@1",
                messageId: "msg_a2_v1",
                summary: "P99 numbers",
                parts: [{ name: "bench.md", kind: "markdown" }],
                createdAt: "2026-12-07T10:02:00Z",
              },
            ],
          },
        ],
      };
      const openArtifactUrl = vi.fn(async (ref: string, rev?: number) => ({
        url: `http://127.0.0.1:1/a/${ref}/${rev ?? 1}`,
        ref: `${ref}@${rev ?? 1}`,
      }));
      const backend = {
        subscribe: () => () => {},
        getSnapshot: async () => snap,
        listBoardThreads: async () => buildThreadSummaries([workRoot, ...replies]),
        readBoardThread: async () => ({ root: workRoot, replies }),
        openArtifactUrl,
        openUrlInBrowser: vi.fn(() => true),
        listTemplates: async () => [],
        listAllTemplates: async () => ({ team: [], system: [] }),
        setLastConversation: async () => {},
        markActivityRead: async () => {},
        capturePane: async () => "",
        getTranscript: async (sessionId: string) => ({ sessionId, items: [], queuedMessages: [] }),
        sendInput: async () => {},
        attachSession: async () => {},
      } as unknown as WorkspaceRedesignBackend;

      const tui = await renderTui(
        createElement(WorkspaceApp, { initialSnapshot: snap, backend, cwd: "/repo" }),
        { columns, rows },
      );
      try {
        await tui.settle();
        await tui.settle();
        tui.stdin.write(ESC);
        await tui.settle();
        tui.stdin.write("G");
        await tui.settle();
        expect(tui.lastFrame()).toContain("Other thread reply 75");

        // Enter while A1@1 is scrolled off-screen MUST NOT open it blind
        tui.stdin.write("\r");
        await tui.settle();
        expect(openArtifactUrl).not.toHaveBeenCalled();

        // Return to READER, press Down to select A2@1 -> brings bench.md into view, then Enter opens A2@1!
        tui.stdin.write(ESC);
        await tui.settle();
        tui.stdin.write(DOWN);
        await tui.settle();
        await tui.settle();
        expect(tui.lastFrame()).toContain("bench.md");
        tui.stdin.write("\r");
        await tui.settle();
        expect(openArtifactUrl).toHaveBeenCalledWith(
          "A2",
          1,
          expect.objectContaining({ view: "read", target: "bench.md" }),
        );
      } finally {
        await tui.unmount();
      }
    },
  );

  it.each(["write available", "write unavailable"] as const)(
    "9. leaves explicit --thread guest publish retryable without assigning to caller's home when hosted thread lookup times out (astra 950): %s",
    async (mode) => {
      const home = tempDir(`hq2-art-lookup-${mode.replace(/\s+/g, "-")}-`);
      let online = false;
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });
      try {
        const log = attachMockHostedBoard(daemon, {
          failNextReply: () => !online && mode === "write unavailable",
        });
        const { team: homeTeam } = await daemon.createTeam({ name: "home", cwd: home, slots: [] });
        const { team: workTeam } = await daemon.createTeam({ name: "work", cwd: home, slots: [] });
        const guest = await daemon.createSession({
          name: "ella",
          harness: "claude",
          cwd: home,
          teamId: homeTeam.id,
          boardProfile: "guest-ella",
        });

        const targetThreadId = "msg_work_timeout_1";
        const workRoot: BoardMessage = {
          id: targetThreadId,
          channel: workTeam.boardChannel,
          text: "Review here",
          createdAt: "2026-12-07T14:00:00Z",
          by: { handle: "operator" },
        };
        const router = (daemon as unknown as { boardRouter: Record<string, unknown> }).boardRouter;
        router.readThread = async () => {
          if (!online) throw new Error("Temporary Board read timeout");
          return { root: workRoot, replies: [] };
        };

        const input = {
          callerSessionId: guest.id,
          threadId: targetThreadId,
          title: "Review",
          summary: "First draft",
          texts: [{ content: "My notes", name: "note.md" }],
          author: "",
          conversationId: "",
          channel: "",
          idempotencyKey: "same-publish",
        };

        await expect(daemon.publishArtifact(input)).rejects.toThrow(/Temporary Board read timeout/);
        expect(daemon.artifactStore.list(teamConversationId(homeTeam.id))).toHaveLength(0);
        expect(daemon.artifactStore.list(teamConversationId(workTeam.id))).toHaveLength(0);
        expect(log.replies).toHaveLength(0);

        online = true;
        const again = await daemon.publishArtifact(input);
        expect(again.artifact.conversationId).toBe(teamConversationId(workTeam.id));
        expect(again.artifact.channel).toBe(workTeam.boardChannel);
        expect(again.artifact.threadId).toBe(targetThreadId);
        expect(again.revision.author).toBe("guest-ella");
        expect(again.revision.cardPosted).toBe(true);
        expect(daemon.artifactStore.list(teamConversationId(homeTeam.id))).toHaveLength(0);
        expect(daemon.artifactStore.list(teamConversationId(workTeam.id))).toHaveLength(1);
        expect(log.replies.filter((r) => r.threadId === targetThreadId)).toHaveLength(1);
      } finally {
        await daemon.shutdown({ stopSessions: true });
      }
    },
  );

  it("10. refuses to file an unmapped hosted --thread channel under the guest's home team before posting anything (astra 955)", async () => {
    const home = tempDir("hq2-art-unmapped-");
    const daemon = new Hq2Daemon({
      hq2Home: home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    try {
      const log = attachMockHostedBoard(daemon);
      const { team: homeTeam } = await daemon.createTeam({ name: "home", cwd: home, slots: [] });
      const guest = await daemon.createSession({
        name: "ella",
        harness: "claude",
        cwd: home,
        teamId: homeTeam.id,
        boardProfile: "home-ella",
      });

      const targetThreadId = "msg_remote_team_1";
      const router = (daemon as unknown as { boardRouter: Record<string, unknown> }).boardRouter;
      router.readThread = async () => ({
        root: {
          id: targetThreadId,
          channel: "hq/team-on-another-host",
          text: "Target work",
          createdAt: "2026-12-07T14:30:00Z",
          by: { handle: "operator" },
        },
        replies: [],
      });

      await expect(
        daemon.publishArtifact({
          callerSessionId: guest.id,
          threadId: targetThreadId,
          title: "Review",
          summary: "For that work thread",
          texts: [{ name: "readme.md", content: "Check this" }],
          author: "",
          conversationId: "",
          channel: "",
          idempotencyKey: "unmapped-publish-1",
        }),
      ).rejects.toThrow(/hq\/team-on-another-host/);

      expect(daemon.artifactStore.list(teamConversationId(homeTeam.id))).toHaveLength(0);
      expect(log.replies.filter((r) => r.threadId === targetThreadId)).toHaveLength(0);
    } finally {
      await daemon.shutdown({ stopSessions: true });
    }
  });
});
