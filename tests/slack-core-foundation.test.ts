import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { classifySingleActionApproval } from "../src/daemon/approval-scope.js";
import {
  BoardRouter,
  buildThreadSummaries,
  isAuthorizedHumanMessage,
  parseBoardMessagesJson,
  type CommandRunner,
  type WorkspaceRoutingContext,
} from "../src/daemon/board-router.js";
import { loadHq2Config, saveGlobalHq2Config } from "../src/daemon/config.js";
import { HarnessRegistry } from "../src/daemon/harnesses/registry.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { installPlugin } from "../src/daemon/plugins/installer.js";
import type { SpawnProcessFn } from "../src/daemon/protocol-runner.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import {
  isExternalSyncActor,
  type AgentSession,
  type BoardMessage,
  type DaemonEvent,
  type DaemonSnapshot,
  type PendingInteraction,
  type Team,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState, DEFAULT_POINT_PERSON_RANKING } from "../src/shared/workspace.js";
import { buildActivityItems, isAgentMessage, messageAuthorName, threadStarterName } from "../src/tui/redesign/model.js";
import { boardMe, isByMe, isWrittenByMe } from "../src/tui/redesign/nav-model.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = "hq2-slack-core-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  readonly writtenLines: string[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this.writtenLines.push(line.trim());
      }
    });
  }

  emitStdout(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    if (!this.killed) {
      this.killed = true;
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", 0, null);
      this.emit("close", 0, null);
    }
    return true;
  }
}

function makeFakeTmux(): TmuxController {
  return {
    isAvailable: async () => true,
    hasSession: async () => false,
    listSessions: async () => [],
    newSession: async () => {},
    killSession: async () => {},
    sendKeys: async () => {},
    capturePane: async () => "",
    getAttachedClients: async () => 0,
    setSessionOption: async () => {},
    setSessionEnv: async () => {},
    setGlobalOption: async () => {},
    setWaitingBanner: async () => {},
    switchClient: async () => {},
    attachSession: async () => {},
  } as unknown as TmuxController;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Slack Core Foundation (Part 1)", () => {
  describe("1. Board --no-sync, --attach, typing, and internal chatter suppression", () => {
    it("passes --no-sync and repeated --attach flags via CLI (skipping direct HTTP fast-path) and supports sendTyping", async () => {
      const dir = makeTempDir("hq2-board-flags-");
      const fileA = join(dir, "spec.md");
      const fileB = join(dir, "notes.txt");
      const missingFile = join(dir, "does-not-exist.md");
      writeFileSync(fileA, "# Spec\n");
      writeFileSync(fileB, "Notes\n");

      const calls: Array<{ cmd: string; args: string[]; timeoutMs?: number }> = [];
      let fetchCalled = 0;
      const runner: CommandRunner = async (cmd, args, opts) => {
        calls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
        if (args[1] === "typing") {
          return { stdout: "", stderr: "" };
        }
        return {
          stdout: JSON.stringify({
            message: {
              id: `msg_${calls.length}`,
              channel: "hq/demo",
              text: "ok",
              createdAt: new Date().toISOString(),
              by: { profile: "hq2" },
            },
          }),
          stderr: "",
        };
      };

      const router = new BoardRouter({
        boardConfig: { url: "https://board.example.test" },
        runner,
        fetchImpl: (async () => {
          fetchCalled++;
          return new Response(JSON.stringify({ id: "http_1" }), { status: 200 });
        }) as unknown as typeof fetch,
        tokenProvider: () => "tok-test",
        useDirectHttp: true,
      });

      await router.postMessage({
        channel: "hq/demo",
        text: "internal mirror",
        asProfile: "hq2",
        noSync: true,
      });
      expect(fetchCalled).toBe(0);
      expect(calls[0]!.args).toContain("--no-sync");

      await router.replyToThread({
        threadId: "msg_root",
        text: "artifact reply",
        asProfile: "hq2",
        attachFiles: [fileA, missingFile, fileB],
      });
      expect(fetchCalled).toBe(0);
      expect(calls[1]!.args).not.toContain("--no-sync");
      expect(calls[1]!.args).toEqual(
        expect.arrayContaining(["--attach", fileA, "--attach", fileB]),
      );
      expect(calls[1]!.args).not.toContain(missingFile);

      // sendTyping succeeds with short timeout and non-fatal error handling
      const okTyping = await router.sendTyping({
        threadId: "msg_root",
        status: "thinking",
        asProfile: "demo-nova",
      });
      expect(okTyping).toBe(true);
      expect(calls[2]!.args).toEqual(["board", "typing", "msg_root", "thinking", "--as", "demo-nova"]);
      expect(calls[2]!.timeoutMs).toBeLessThanOrEqual(5_000);

      const failingRouter = new BoardRouter({
        boardConfig: { scope: "acme", name: "main" },
        runner: async () => {
          throw new Error("network down");
        },
      });
      await expect(failingRouter.sendTyping({ threadId: "msg_root" })).resolves.toBe(false);
    });

    it("passes noSync: true on hq2 send mirrors and quota notices, but NOT on normal team posts/decisions", async () => {
      const hq2Home = makeTempDir("hq2-nosync-daemon-");
      const now = new Date().toISOString();
      const team: Team = {
        id: "t-core",
        name: "core",
        boardChannel: "hq/core",
        createdAt: now,
      };
      const alice: AgentSession = {
        id: "s-alice",
        name: "alice",
        teamId: team.id,
        boardProfile: "core-alice",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-alice",
        desiredState: "running",
        status: "completed",
        attachedClients: 1,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
      };
      const bob: AgentSession = {
        ...alice,
        id: "s-bob",
        name: "bob",
        boardProfile: "core-bob",
        tmuxSession: "tmux-bob",
        harness: "codex",
      };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [alice, bob], teams: [team], hosts: [] }),
      );
      saveGlobalHq2Config({ board: { url: "https://board.example.test" } }, hq2Home);

      const postedCalls: Array<{ kind: "post" | "reply"; text: string; noSync?: boolean }> = [];
      let seq = 1;
      const boardRouter = new BoardRouter({
        boardConfig: { url: "https://board.example.test" },
        runner: async () => ({ stdout: "{}", stderr: "" }),
      });
      vi.spyOn(boardRouter, "postMessage").mockImplementation(async (params) => {
        postedCalls.push({ kind: "post", text: params.text, noSync: params.noSync });
        return {
          id: `msg_${seq++}`,
          channel: params.channel,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { profile: params.asProfile },
          labels: params.labels,
        };
      });
      vi.spyOn(boardRouter, "replyToThread").mockImplementation(async (params) => {
        postedCalls.push({ kind: "reply", text: params.text, noSync: params.noSync });
        return {
          id: `msg_${seq++}`,
          channel: team.boardChannel,
          threadId: params.threadId,
          parentId: params.threadId,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { profile: params.asProfile },
          labels: params.labels,
        };
      });

      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      // 1. Operator `hq2 send` mirror -> noSync: true
      await daemon.agentSend({ target: "core-alice", message: "direct operator ping" });
      expect(postedCalls.at(-1)?.noSync).toBe(true);
      expect(postedCalls.at(-1)?.text).toContain("direct operator ping");

      // 2. Proactive quota warning -> noSync: true
      await (
        daemon as unknown as {
          postProactiveQuotaWarning: (
            s: AgentSession,
            q: Record<string, unknown>,
          ) => Promise<void>;
        }
      ).postProactiveQuotaWarning(alice, {
        host: "local",
        harness: "claude",
        state: "warning",
        utilizationPct: 92,
        detectedAt: now,
      });
      expect(postedCalls.at(-1)?.noSync).toBe(true);
      expect(postedCalls.at(-1)?.text).toContain("[quota warning]");

      // 3. Quota exhausted notice -> noSync: true
      await (
        daemon as unknown as {
          notifyQuotaExhausted: (
            s: AgentSession,
            q: Record<string, unknown>,
            key: string,
            opts: Record<string, unknown>,
          ) => Promise<void>;
        }
      ).notifyQuotaExhausted(
        alice,
        {
          host: "local",
          harness: "claude",
          state: "exhausted",
          detectedAt: now,
        },
        "dedupe-1",
        {},
      );
      expect(postedCalls.at(-1)?.noSync).toBe(true);
      expect(postedCalls.at(-1)?.text).toContain("[quota]");

      // 4. Normal team broadcast -> noSync unset
      await daemon.agentBroadcast({
        senderSessionId: alice.id,
        teamId: team.id,
        message: "Kickoff update for the team",
      });
      expect(postedCalls.at(-1)?.noSync).toBeUndefined();

      // 5. Escalate decision -> noSync unset
      await daemon.agentDecision({
        senderSessionId: alice.id,
        question: "Should we ship part 1 today?",
      });
      expect(postedCalls.at(-1)?.noSync).toBeUndefined();
    });
  });

  describe("2. publishArtifact mobile-readable attachments & fail-open fallback", () => {
    it("attaches ZERO files when channel is not Slack-synced, attaches ONLY the 1 main document when Slack-synced, and falls back cleanly on upload error", async () => {
      const hq2Home = makeTempDir("hq2-artifact-attach-");
      const filesDir = makeTempDir("hq2-artifact-src-");
      const now = new Date().toISOString();
      const team: Team = {
        id: "t-art",
        name: "art",
        boardChannel: "hq/art",
        createdAt: now,
      };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [], teams: [team], hosts: [] }),
      );
      saveGlobalHq2Config({ board: { url: "https://board.example.test" } }, hq2Home);

      const md1 = join(filesDir, "plan.md");
      const md2 = join(filesDir, "design.markdown");
      const txt3 = join(filesDir, "summary.txt");
      const htmlFile = join(filesDir, "preview.html");
      writeFileSync(md1, "# Plan\nDetails");
      writeFileSync(md2, "# Design\nDetails");
      writeFileSync(txt3, "Summary text");
      writeFileSync(htmlFile, "<h1>HTML not attached</h1>");

      const recordedCalls: Array<{ attachFiles?: string[] }> = [];
      let failWithAttachments = false;
      const boardRouter = new BoardRouter({
        boardConfig: { url: "https://board.example.test" },
        runner: async () => ({ stdout: "{}", stderr: "" }),
      });
      let msgId = 1;
      vi.spyOn(boardRouter, "postMessage").mockImplementation(async (params) => {
        recordedCalls.push({ attachFiles: params.attachFiles });
        if (failWithAttachments && params.attachFiles && params.attachFiles.length > 0) {
          throw new Error("attachment upload failed");
        }
        return {
          id: `msg_art_${msgId++}`,
          channel: params.channel,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { profile: params.asProfile },
          labels: params.labels,
        };
      });

      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      // 1. Default / non-Slack-synced channel -> ZERO attachments
      const pubNonSlack = await daemon.publishArtifact({
        title: "Non-Slack Doc",
        summary: "Board-only channel should not upload attachments",
        author: "nova",
        conversationId: `team:${team.id}`,
        channel: team.boardChannel,
        files: [htmlFile, md1, md2, txt3],
      });
      expect(pubNonSlack.revision.cardPosted).toBe(true);
      expect(recordedCalls).toHaveLength(1);
      expect(recordedCalls[0]!.attachFiles).toBeUndefined();

      // 2. Unrelated Slack-synced channel -> STILL zero attachments
      await daemon.setSlackSyncedChannels({ addChannels: ["hq/other"] });
      recordedCalls.length = 0;
      await daemon.publishArtifact({
        title: "Still Non-Slack",
        summary: "Different channel is synced",
        author: "nova",
        conversationId: `team:${team.id}`,
        channel: team.boardChannel,
        files: [md1, md2],
      });
      expect(recordedCalls).toHaveLength(1);
      expect(recordedCalls[0]!.attachFiles).toBeUndefined();

      // 3. Configure this channel as Slack-synced -> attaches ONLY the 1 main document (HTML & 2nd/3rd docs skipped)
      await daemon.setSlackSyncedChannels({ addChannels: ["#hq/art"] });
      recordedCalls.length = 0;
      const pubSynced = await daemon.publishArtifact({
        title: "Design Doc",
        summary: "Mobile readable single main document",
        author: "nova",
        conversationId: `team:${team.id}`,
        channel: team.boardChannel,
        files: [htmlFile, md1, md2, txt3],
      });
      expect(pubSynced.revision.cardPosted).toBe(true);
      expect(recordedCalls).toHaveLength(1);
      expect(recordedCalls[0]!.attachFiles).toHaveLength(1);
      expect(recordedCalls[0]!.attachFiles![0]!.split("/").pop()).toBe("plan.md");

      // 4. Fail-open fallback: if upload with attachment fails, retries cleanly without attachFiles
      failWithAttachments = true;
      recordedCalls.length = 0;
      const pubFallback = await daemon.publishArtifact({
        title: "Fallback Doc",
        summary: "Still publishes when attach upload fails",
        author: "nova",
        conversationId: `team:${team.id}`,
        channel: team.boardChannel,
        files: [md1],
      });
      expect(pubFallback.revision.cardPosted).toBe(true);
      expect(pubFallback.artifact.threadId).toBeTruthy();
      expect(recordedCalls).toHaveLength(2);
      expect(recordedCalls[0]!.attachFiles).toHaveLength(1);
      expect(recordedCalls[1]!.attachFiles).toBeUndefined();

      // 5. A44@2: Oversized main document (>4 MiB) + small appendix -> attaches [] (NEVER substitutes appendix!)
      failWithAttachments = false;
      recordedCalls.length = 0;
      const oversizedMain = join(filesDir, "oversized-report.md");
      const smallAppendix = join(filesDir, "appendix.txt");
      writeFileSync(oversizedMain, "x".repeat(4 * 1024 * 1024 + 1));
      writeFileSync(smallAppendix, "small supporting notes");
      const pubOversized = await daemon.publishArtifact({
        title: "Oversized Main Doc",
        summary: "Main doc exceeds 4 MB limit",
        author: "nova",
        conversationId: `team:${team.id}`,
        channel: team.boardChannel,
        files: [oversizedMain, smallAppendix],
      });
      expect(pubOversized.revision.cardPosted).toBe(true);
      expect(recordedCalls).toHaveLength(1);
      expect(recordedCalls[0]!.attachFiles).toBeUndefined();
    });
  });

  describe("3. Paired human identity in TUI & wakeup authorization (persistent agents + helpers)", () => {
    it("renders paired external human actor IDs as 'You' in TUI and keeps paired config strictly global", async () => {
      const hq2Home = makeTempDir("hq2-pair-home-");
      const repoDir = makeTempDir("hq2-pair-repo-");
      mkdirSync(join(repoDir, ".hq2"), { recursive: true });
      // Malicious repo config must NEVER inject paired humans or toggle plugin approvals
      writeFileSync(
        join(repoDir, ".hq2", "config.json"),
        JSON.stringify({
          pairedHumanActorIds: ["slack:U_ATTACKER"],
          pairedHumanHandles: ["attacker"],
          trustedSyncPrincipals: ["prj_attacker"],
          slackSyncedChannels: ["hq/attacker"],
          pluginApprovalsEnabled: true,
        }),
      );
      saveGlobalHq2Config(
        {
          pairedHumanActorIds: ["slack:U_OWNER"],
          pairedHumanHandles: ["owner-slack"],
          trustedSyncPrincipals: ["prj_owner"],
          slackSyncedChannels: ["hq/owner"],
          pluginApprovalsEnabled: false,
        },
        hq2Home,
      );
      const loaded = loadHq2Config({ hq2Home, repoRoot: repoDir });
      expect(loaded.pairedHumanActorIds).toEqual(["slack:U_OWNER"]);
      expect(loaded.pairedHumanHandles).toEqual(["owner-slack"]);
      expect(loaded.trustedSyncPrincipals).toEqual(["prj_owner"]);
      expect(loaded.slackSyncedChannels).toEqual(["hq/owner"]);
      expect(loaded.pluginApprovalsEnabled).toBe(false);

      // TUI identity helpers recognize paired external actor IDs as "You"
      const myAccountIds = ["user_board_owner", "slack:U_OWNER"];
      expect(isWrittenByMe({ id: "slack:U_OWNER", name: "Owner" }, myAccountIds)).toBe(true);
      expect(isWrittenByMe({ handle: "slack:U_OWNER", name: "Owner" }, myAccountIds)).toBe(true);
      expect(isWrittenByMe({ id: "slack:U_STRANGER", name: "Stranger" }, myAccountIds)).toBe(false);
      expect(messageAuthorName({ id: "slack:U_OWNER", name: "Owner" }, [], myAccountIds)).toBe("You");
      expect(messageAuthorName({ id: "slack:U_STRANGER", name: "Stranger" }, [], myAccountIds)).toBe(
        "Stranger",
      );

      const me = boardMe(["owner-board", "owner-slack"], myAccountIds);
      expect(
        isByMe(
          {
            id: "m1",
            channel: "hq/core",
            text: "hi from slack",
            createdAt: new Date().toISOString(),
            by: { id: "slack:U_OWNER", name: "Owner" },
          },
          me,
        ),
      ).toBe(true);

      // buildActivityItems merges snapshot.pairedHumanActorIds & pairedHumanHandles
      const activity = buildActivityItems({
        snapshot: {
          daemonPid: 1,
          hostAlias: "local",
          sessions: [],
          teams: [],
          hosts: [],
          harnesses: [],
          boardConfigured: true,
          boardAuth: {
            state: "ready",
            vercelCliAvailable: true,
            vercelUser: "owner-board",
            vercelUserId: "user_board_owner",
            availableTeams: [],
            checkedAt: new Date().toISOString(),
          },
          pairedHumanActorIds: ["slack:U_OWNER"],
          pairedHumanHandles: ["owner-slack"],
          pluginViews: [],
          plugins: [],
        },
        workspace: createEmptyWorkspaceState(),
        threads: [],
        transcriptsBySession: new Map(),
      });
      expect(activity.awaiting).toEqual([]);
    });

    it("authorizes paired Slack actors for wakeups & helpers while blocking unpaired slack:* actors (still broadcasting board.activity)", async () => {
      const hq2Home = makeTempDir("hq2-auth-wakeups-");
      const now = new Date().toISOString();
      const team: Team = {
        id: "t-ops",
        name: "ops",
        boardChannel: "hq/ops",
        createdAt: now,
      };
      const nova: AgentSession = {
        id: "s-nova",
        name: "nova",
        teamId: team.id,
        boardProfile: "ops-nova",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-nova",
        desiredState: "running",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
      };
      const helper: AgentSession = {
        id: "s-helper",
        name: "w1",
        kind: "work",
        teamId: team.id,
        host: "local",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-w1",
        desiredState: "running",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
        work: {
          workId: "w1",
          ownerSessionId: nova.id,
          ownerName: "nova",
          helperChannel: "hq/ops-helpers",
          helperThreadId: "msg_helper_root",
          title: "Fix bug",
          brief: "Fix the bug",
          worktreePath: hq2Home,
          branch: "hq2-work/w1",
          baseRef: "main",
          state: "review",
          subagentsAllowed: false,
          passSeq: 1,
        },
      };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [nova, helper], teams: [team], hosts: [] }),
      );

      // Direct unit checks on isAuthorizedHumanMessage
      const authSet = new Set(["user_owner", "owner", "slack:u_owner"]);
      expect(
        isAuthorizedHumanMessage(
          {
            id: "m1",
            channel: "hq/ops",
            text: "hi",
            createdAt: now,
            by: { id: "slack:U_OWNER", name: "Owner" },
          },
          authSet,
          { requirePairedMatch: true },
        ),
      ).toBe(true);
      expect(
        isAuthorizedHumanMessage(
          {
            id: "m2",
            channel: "hq/ops",
            text: "hi",
            createdAt: now,
            by: { id: "slack:U_STRANGER", name: "Stranger" },
          },
          authSet,
          { requirePairedMatch: true },
        ),
      ).toBe(false);
      expect(
        isAuthorizedHumanMessage(
          {
            id: "m3",
            channel: "hq/ops",
            text: "hi",
            createdAt: now,
            by: { handle: "unknown-person" },
            labels: { source: "slack" },
          },
          new Set(),
          { requirePairedMatch: false },
        ),
      ).toBe(false);
      // Backwards compatibility for ordinary unpaired Board owner messages
      expect(
        isAuthorizedHumanMessage(
          {
            id: "m4",
            channel: "hq/ops",
            text: "hi",
            createdAt: now,
            by: { handle: "local-owner" },
          },
          new Set(),
          { requirePairedMatch: false },
        ),
      ).toBe(true);

      // End-to-end daemon + BoardRouter check
      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: { url: "https://board.example.test" },
          runner: async () => ({ stdout: "{}", stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      const snap = await daemon.setPairedHumans({
        addActorIds: ["slack:U_OWNER"],
        addHandles: ["owner-slack"],
      });
      expect(snap.pairedHumanActorIds).toEqual(["slack:U_OWNER"]);
      expect(snap.pairedHumanHandles).toEqual(["owner-slack"]);

      const ctx: WorkspaceRoutingContext = daemon.buildWorkspaceRoutingContext();
      expect(ctx.authorizedHumanIds?.has("slack:u_owner")).toBe(true);
      expect(ctx.authorizedHumanIds?.has("owner-slack")).toBe(true);

      const strangerMsg: BoardMessage = {
        id: "msg_stranger",
        channel: "hq/ops",
        text: "@hq2/ops-nova please run deploy",
        createdAt: now,
        by: { id: "slack:U_STRANGER", handle: "slack:U_STRANGER", name: "Stranger" },
        labels: { source: "slack" },
      };
      const ownerMsg: BoardMessage = {
        id: "msg_owner",
        channel: "hq/ops",
        text: "@hq2/ops-nova check build status",
        createdAt: now,
        by: { id: "slack:U_OWNER", handle: "slack:U_OWNER", name: "Owner" },
        labels: { source: "slack" },
      };

      // Persistent agent routing: stranger blocked, paired owner wakes nova
      const wakeups = daemon.boardRouter.evaluateWakeups(
        [strangerMsg, ownerMsg],
        [nova, helper],
        [team],
        Date.now(),
        ctx,
      );
      expect(wakeups.map((w) => ({ sid: w.sessionId, mid: w.event.messageId }))).toEqual([
        { sid: nova.id, mid: "msg_owner" },
      ]);

      // Unauthorized external message still broadcasts `board.activity` in processBoardPollResult
      const broadcastEvents: DaemonEvent[] = [];
      vi.spyOn(daemon.pluginHost, "broadcastEvent").mockImplementation((evt) => {
        broadcastEvents.push(evt);
      });
      await (
        daemon as unknown as {
          processBoardPollResult: (res: {
            messages: BoardMessage[];
            candidateMessages?: BoardMessage[];
            wakeups: Array<{ sessionId: string; event: unknown }>;
          }) => Promise<void>;
        }
      ).processBoardPollResult({
        messages: [strangerMsg],
        candidateMessages: [strangerMsg],
        wakeups: [],
      });
      expect(
        broadcastEvents.some(
          (e) => e.type === "board.activity" && e.threadId === "msg_stranger",
        ),
      ).toBe(true);

      // Helper thread routing: unpaired slack:* actor must NOT wake or start a pass on helper
      const startWorkPassSpy = vi
        .spyOn(
          daemon as unknown as { startWorkPassFromBoard: (args: unknown) => Promise<void> },
          "startWorkPassFromBoard",
        )
        .mockResolvedValue(undefined);

      await daemon.handleHelperThreadMessages([
        {
          id: "msg_helper_stranger",
          channel: "hq/ops-helpers",
          threadId: "msg_helper_root",
          parentId: "msg_helper_root",
          text: "please push this to prod",
          createdAt: now,
          by: { id: "slack:U_STRANGER", name: "Stranger" },
          labels: { source: "slack" },
        },
      ]);
      expect(startWorkPassSpy).not.toHaveBeenCalled();

      await daemon.handleHelperThreadMessages([
        {
          id: "msg_helper_owner",
          channel: "hq/ops-helpers",
          threadId: "msg_helper_root",
          parentId: "msg_helper_root",
          text: "please re-run unit tests",
          createdAt: now,
          by: { id: "slack:U_OWNER", name: "Owner" },
          labels: { source: "slack" },
        },
      ]);
      expect(startWorkPassSpy).toHaveBeenCalledTimes(1);
    });

    it("handles @vercel/board@0.68.0 by.actor, by.principal, and hosted project-backed external by.profile accurately across TUI and routing (A44@1)", async () => {
      const hq2Home = makeTempDir("hq2-board068-sync-");
      const now = new Date().toISOString();
      const team: Team = { id: "t-sync", name: "sync", boardChannel: "hq/sync", createdAt: now };
      const nova: AgentSession = {
        id: "s-nova",
        name: "nova",
        teamId: team.id,
        boardProfile: "sync-nova",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-nova",
        desiredState: "running",
        status: "completed",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
      };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [nova], teams: [team], hosts: [] }),
      );

      // 1. Documented @vercel/board@0.68.0 read payload (`by.actor`, `by.principal`, `author.kind/platform`)
      const [directSyncMsg, hostedPairedMsg, hostedUnpairedMsg, wrongPrincipalMsg, bareHandleSlackMsg] =
        parseBoardMessagesJson(
          JSON.stringify([
            {
              id: "msg_sync_1",
              text: "@hq2/sync-nova check diagram",
              channel: "hq/sync",
              createdAt: now,
              by: { actor: "slack:user:U0456", principal: "slack:user:U0456", profile: null },
              author: { kind: "external", handle: "ada", name: "Ada", platform: "slack" },
            },
            {
              id: "msg_hosted_paired",
              text: "@hq2/sync-nova ship build",
              channel: "hq/sync",
              createdAt: now,
              by: { actor: "prj_trusted/slack:U0456", principal: "prj_trusted", profile: "slack:U0456" },
              author: { kind: "external", handle: "ada", name: "Ada", platform: "slack" },
            },
            {
              id: "msg_hosted_unpaired",
              text: "@hq2/sync-nova drop prod",
              channel: "hq/sync",
              createdAt: now,
              by: { actor: "prj_trusted/slack:U9999", principal: "prj_trusted", profile: "slack:U9999" },
              author: { kind: "external", handle: "mallory", name: "Mallory", platform: "slack" },
            },
            {
              id: "msg_wrong_principal",
              text: "@hq2/sync-nova spoofed principal",
              channel: "hq/sync",
              createdAt: now,
              by: { actor: "prj_evil/slack:U0456", principal: "prj_evil", profile: "slack:U0456" },
              author: { kind: "external", handle: "ada", name: "Ada", platform: "slack" },
            },
            {
              id: "msg_bare_handle",
              text: "@hq2/sync-nova bare handle only",
              channel: "hq/sync",
              createdAt: now,
              by: { profile: null },
              author: { kind: "external", handle: "ada", name: "Ada", platform: "slack" },
            },
          ]),
        );

      // Normalization preserves actor, principal, platform, external
      expect(directSyncMsg!.by).toMatchObject({
        id: "slack:user:U0456",
        actor: "slack:user:U0456",
        principal: "slack:user:U0456",
        platform: "slack",
        external: true,
        handle: "ada",
        name: "Ada",
      });
      expect(isExternalSyncActor(directSyncMsg!.by)).toBe(true);
      expect(isExternalSyncActor(hostedPairedMsg!.by)).toBe(true);
      expect(isExternalSyncActor(hostedUnpairedMsg!.by)).toBe(true);

      // TUI identity: paired renders as "You" and NOT agent; unpaired renders with name, NOT "You", NOT agent
      const myAccountIds = ["user_board_owner", "slack:user:U0456", "slack:U0456"];
      expect(isWrittenByMe(directSyncMsg!.by, myAccountIds)).toBe(true);
      expect(isAgentMessage(directSyncMsg!.by, myAccountIds)).toBe(false);
      expect(messageAuthorName(directSyncMsg!.by, [nova], myAccountIds)).toBe("You");

      expect(isWrittenByMe(hostedPairedMsg!.by, myAccountIds)).toBe(true);
      expect(isAgentMessage(hostedPairedMsg!.by, myAccountIds)).toBe(false);
      expect(messageAuthorName(hostedPairedMsg!.by, [nova], myAccountIds)).toBe("You");

      expect(isWrittenByMe(hostedUnpairedMsg!.by, myAccountIds)).toBe(false);
      expect(isAgentMessage(hostedUnpairedMsg!.by, myAccountIds)).toBe(false);
      expect(messageAuthorName(hostedUnpairedMsg!.by, [nova], myAccountIds)).toBe("Mallory");

      // Scoped principal::actor matching in TUI (both open thread AND thread list via authorBy; A44@2)
      expect(isWrittenByMe(hostedPairedMsg!.by, ["prj_trusted::slack:U0456"])).toBe(true);
      expect(isWrittenByMe(wrongPrincipalMsg!.by, ["prj_trusted::slack:U0456"])).toBe(false);
      const [pairedRow, unpairedRow] = buildThreadSummaries([hostedPairedMsg!, hostedUnpairedMsg!]);
      expect(pairedRow!.authorBy).toMatchObject({ principal: "prj_trusted", profile: "slack:U0456" });
      expect(threadStarterName(pairedRow!, [nova], ["prj_trusted::slack:U0456"])).toBe("You");
      expect(threadStarterName(unpairedRow!, [nova], ["prj_trusted::slack:U0456"])).toBe("Mallory");

      // Daemon routing with trustedSyncPrincipals: only trusted principal + paired stable actor wakes!
      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({
          boardConfig: { url: "https://board.example.test" },
          runner: async () => ({ stdout: "{}", stderr: "" }),
        }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      await daemon.setPairedHumans({
        addActorIds: ["slack:user:U0456", "slack:U0456"],
        addHandles: ["ada"],
        addPrincipals: ["prj_trusted", "slack:user:U0456"],
      });
      const ctx = daemon.buildWorkspaceRoutingContext();
      expect(ctx.trustedSyncPrincipals?.has("prj_trusted")).toBe(true);

      const wakeups = daemon.boardRouter.evaluateWakeups(
        [directSyncMsg!, hostedPairedMsg!, hostedUnpairedMsg!, wrongPrincipalMsg!, bareHandleSlackMsg!],
        [nova],
        [team],
        Date.now(),
        ctx,
      );
      expect(wakeups.map((w) => w.event.messageId)).toEqual(["msg_sync_1", "msg_hosted_paired"]);
    });
  });

  describe("4. classifySingleActionApproval fail-closed scope classifier", () => {
    const now = new Date().toISOString();

    it("allows genuine single-action permission requests (Claude & Codex Bash/Edit)", () => {
      const claudeBash: PendingInteraction = {
        id: "i-claude",
        kind: "permission",
        toolName: "Bash",
        title: "Allow Bash?",
        detail: "git status src/session.ts",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "allow_session", label: "Allow Bash", decision: "allow_session" },
          { id: "allow_always", label: "Allow always", decision: "allow_always" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(claudeBash)).toEqual({
        eligible: true,
        allowOnceOptionId: "allow",
        denyOptionId: "deny",
      });

      const codexExec: PendingInteraction = {
        id: "i-codex-exec",
        kind: "permission",
        toolName: "Bash",
        title: "Approve command execution?",
        detail: "bun run test",
        options: [
          { id: "accept", label: "Allow once", decision: "allow" },
          { id: "acceptForSession", label: "Allow command", decision: "allow_session" },
          { id: "decline", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(codexExec)).toEqual({
        eligible: true,
        allowOnceOptionId: "accept",
        denyOptionId: "decline",
      });
    });

    it("blocks turn-wide, session-wide, always, workspace, missing-deny, and question interactions", () => {
      const codexTurnWide: PendingInteraction = {
        id: "i-codex-turn",
        kind: "permission",
        title: "Grant additional permissions?",
        detail: '{"network": true}',
        options: [
          { id: "allow", label: "Approve for this turn", decision: "allow" },
          { id: "allow_session", label: "Allow for this session", decision: "allow_session" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(codexTurnWide)).toEqual({
        eligible: false,
        denyOptionId: "deny",
        scopeNote: "Broader scope approval — decide in hq2 Activity",
      });

      const sessionOnly: PendingInteraction = {
        id: "i-session-only",
        kind: "permission",
        title: "Allow write?",
        options: [
          { id: "allow_session", label: "Allow for this session", decision: "allow_session" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(sessionOnly)).toEqual({
        eligible: false,
        denyOptionId: "deny",
        scopeNote: "Broader scope approval — decide in hq2 Activity",
      });

      const workspaceScope: PendingInteraction = {
        id: "i-workspace",
        kind: "permission",
        title: "Allow edits?",
        options: [
          { id: "allow", label: "Allow in workspace", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(workspaceScope).eligible).toBe(false);
      expect(classifySingleActionApproval(workspaceScope).scopeNote).toContain("Broader scope");

      const question: PendingInteraction = {
        id: "i-question",
        kind: "question",
        title: "Which database?",
        options: [{ id: "pg", label: "Postgres" }],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(question)).toEqual({ eligible: false });

      const missingDeny: PendingInteraction = {
        id: "i-no-deny",
        kind: "permission",
        title: "Allow Bash?",
        options: [{ id: "allow", label: "Allow once", decision: "allow" }],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(missingDeny)).toEqual({ eligible: false });

      // A44@1: ACP lists reject_always before reject_once -> MUST pick reject_once (never reject_always)
      const acpRejectAlwaysFirst: PendingInteraction = {
        id: "i-acp-deny-order",
        kind: "permission",
        title: "Read sample file?",
        options: [
          { id: "deny-persistently", label: "Always reject", decision: "deny", nativeKind: "reject_always" },
          { id: "deny-once", label: "Reject once", decision: "deny", nativeKind: "reject_once" },
          { id: "allow-once", label: "Allow once", decision: "allow", nativeKind: "allow_once" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(acpRejectAlwaysFirst)).toEqual({
        eligible: true,
        allowOnceOptionId: "allow-once",
        denyOptionId: "deny-once",
      });

      // A44@1: Persistent-only denial (no one-time denial option) -> fails closed with scopeNote!
      const acpPersistentDenyOnly: PendingInteraction = {
        id: "i-acp-deny-always-only",
        kind: "permission",
        title: "Read sample file?",
        options: [
          { id: "deny-persistently", label: "Always reject", decision: "deny", nativeKind: "reject_always" },
          { id: "allow-once", label: "Allow once", decision: "allow", nativeKind: "allow_once" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(acpPersistentDenyOnly)).toEqual({
        eligible: false,
        scopeNote: "Broader scope approval — decide in hq2 Activity",
      });

      // A44@2: Defensive native denial allowlist — unknown future nativeKind fails closed to Activity
      const acpUnknownNativeDeny: PendingInteraction = {
        id: "i-acp-deny-unknown-kind",
        kind: "permission",
        title: "Read sample file?",
        options: [
          { id: "deny-custom", label: "Reject", decision: "deny", nativeKind: "reject_project" },
          { id: "allow-once", label: "Allow once", decision: "allow", nativeKind: "allow_once" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(acpUnknownNativeDeny)).toEqual({
        eligible: false,
        scopeNote: "Broader scope approval — decide in hq2 Activity",
      });

      // A48@2: File modification approvals without complete proposedEdit fail closed to hq2 Activity
      const codexFileChangeReasonOnly: PendingInteraction = {
        id: "i-codex-file-change-incomplete",
        kind: "permission",
        toolName: "Edit",
        title: "Approve file changes?",
        detail: "Adjust formatting",
        options: [
          { id: "accept", label: "Allow once", decision: "allow" },
          { id: "decline", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      expect(classifySingleActionApproval(codexFileChangeReasonOnly)).toEqual({
        eligible: false,
        denyOptionId: "decline",
        scopeNote: "File change details are incomplete for phone review — decide in hq2 Activity",
      });

      // Complete Edit proposedEdit (filePath + oldText + newText) and complete Write proposedEdit (filePath + newText) remain eligible
      const completeEdit: PendingInteraction = {
        ...codexFileChangeReasonOnly,
        id: "i-complete-edit",
        proposedEdit: { filePath: "example.py", oldText: "a = 1", newText: "a = 2" },
      };
      expect(classifySingleActionApproval(completeEdit)).toEqual({
        eligible: true,
        allowOnceOptionId: "accept",
        denyOptionId: "decline",
      });

      const completeWrite: PendingInteraction = {
        ...codexFileChangeReasonOnly,
        id: "i-complete-write",
        toolName: "Write",
        title: "Write example.py",
        proposedEdit: { filePath: "example.py", newText: "print('hi')\n" },
      };
      expect(classifySingleActionApproval(completeWrite)).toEqual({
        eligible: true,
        allowOnceOptionId: "accept",
        denyOptionId: "decline",
      });
    });
  });

  describe("5 & 6. respondApprovalOnce, live off-switch, team allowlist, and real-time plugin lifecycle events", () => {
    it("enforces off-switch, team allowlist, scope_too_broad, exact interactionId, already_answered/withdrawn, and delivers real-time events to server plugin", async () => {
      const base = makeTempDir("hq2-plugin-approvals-");
      const hq2Home = join(base, "hq2-home");
      const repoDir = join(base, "repo");
      const pluginDir = join(base, "approval-plugin");
      mkdirSync(hq2Home, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(join(pluginDir, "src"), { recursive: true });

      // Real server plugin with `"approval-control"` permission that captures all events and exposes RPC helpers
      writeFileSync(
        join(pluginDir, "hq2-plugin.json"),
        JSON.stringify({
          id: "approval-tester",
          name: "Approval Tester",
          version: "0.1.0",
          host: "daemon",
          permissions: ["approval-control"],
          server: "./src/server.ts",
        }),
      );
      writeFileSync(
        join(pluginDir, "src", "server.ts"),
        `import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  const events = [];
  ctx.onSessionEvent((evt) => {
    if (
      evt.type === "interaction.requested" ||
      evt.type === "interaction.resolved" ||
      evt.type === "interaction.withdrawn" ||
      evt.type === "plugin.approvals_toggled"
    ) {
      events.push(evt);
    }
  });
  ctx.registerRpc("getEvents", () => events);
  ctx.registerRpc("getConfig", () => ctx.getPluginApprovalConfig());
  ctx.registerRpc("listPending", () => ctx.listPendingInteractions());
  ctx.registerRpc("respond", (p) => ctx.respondApprovalOnce(p));
});
`,
      );
      await installPlugin(pluginDir, { hq2Home, link: false, approvePermissions: true });

      const spawned: FakeChildProcess[] = [];
      const spawnProcess: SpawnProcessFn = () => {
        const proc = new FakeChildProcess();
        spawned.push(proc);
        return proc as unknown as ChildProcess;
      };

      const daemon = new Hq2Daemon({
        hq2Home,
        registry: new HarnessRegistry(hq2Home),
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({ boardConfig: {} }),
        enableBoardPolling: false,
        enablePlugins: true,
        installGlobalHooks: false,
        watchdogIntervalMs: 60_000,
        spawnProtocolProcess: spawnProcess,
      });
      cleanups.push(async () => {
        await daemon.shutdown();
      });
      await daemon.start({ listenSocket: false });

      const { team, sessions } = await daemon.createTeam({
        name: "approvals",
        cwd: repoDir,
        slots: [{ name: "nova", harness: "claude" }],
      });
      const nova = sessions[0]!;

      // Kick off a protocol turn so Claude driver spawns and can emit permission control_requests
      await daemon.sendInputToSession(nova.id, "run checks", { source: { kind: "human" } });
      await waitFor(() => spawned.length >= 1);
      const proc = spawned[0]!;
      proc.emitStdout({ type: "system", subtype: "init", session_id: "claude-s1" });

      // 1. Emit a single-action Bash permission request
      proc.emitStdout({
        type: "control_request",
        request_id: "req_single_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "bun run test" },
        },
      });

      const getPluginEvents = async () =>
        (await daemon.pluginHost.invokePluginRpc(
          "approval-tester",
          "getEvents",
          {},
        )) as DaemonEvent[];

      await waitFor(async () =>
        (await getPluginEvents()).some(
          (e) => e.type === "interaction.requested" && e.interaction.id === "req_single_1",
        ),
      );

      const reqEvt = (await getPluginEvents()).find(
        (e) => e.type === "interaction.requested" && e.interaction.id === "req_single_1",
      );
      expect(reqEvt).toMatchObject({
        type: "interaction.requested",
        sessionId: nova.id,
        agentName: "nova",
        teamId: team.id,
        teamName: "approvals",
        singleActionEligible: true,
      });

      // listPendingInteractions exposes live pending requests to server plugins
      const pendingList = (await daemon.pluginHost.invokePluginRpc(
        "approval-tester",
        "listPending",
        {},
      )) as Array<{ sessionId: string; interaction: PendingInteraction; singleActionEligible: boolean }>;
      expect(pendingList).toHaveLength(1);
      expect(pendingList[0]!.interaction.id).toBe("req_single_1");
      expect(pendingList[0]!.singleActionEligible).toBe(true);

      // 2. Toggle live off-switch OFF -> emits plugin.approvals_toggled, NEVER answers pending interaction!
      await daemon.setPluginApprovals({ enabled: false });
      await waitFor(async () =>
        (await getPluginEvents()).some(
          (e) => e.type === "plugin.approvals_toggled" && e.enabled === false,
        ),
      );
      expect(await daemon.pluginHost.invokePluginRpc("approval-tester", "getConfig", {})).toEqual({
        enabled: false,
      });

      const offRes = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_single_1",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(offRes).toMatchObject({ status: "off" });
      // Pending request is still live!
      expect(daemon.protocolManager.getPendingInteractions(nova.id)).toHaveLength(1);

      // 3. Turn ON with restrictive teamIds allowlist -> returns "not_allowed"
      await daemon.setPluginApprovals({ enabled: true, teamIds: ["other-team"] });
      const notAllowedRes = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_single_1",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(notAllowedRes).toMatchObject({ status: "not_allowed" });

      // Empty allowlist `[]` also blocks all teams
      await daemon.setPluginApprovals({ enabled: true, teamIds: [] });
      expect(
        await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
          sessionId: nova.id,
          interactionId: "req_single_1",
          decision: "allow_once",
          actorLabel: "slack:U_OWNER",
        }),
      ).toMatchObject({ status: "not_allowed" });

      // 4. Allow this team -> wrong interactionId returns "not_found" (never acts on another interaction)
      await daemon.setPluginApprovals({ enabled: true, teamIds: [team.id] });
      expect(
        await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
          sessionId: nova.id,
          interactionId: "req_wrong_id",
          decision: "allow_once",
          actorLabel: "slack:U_OWNER",
        }),
      ).toEqual({ status: "not_found" });
      expect(daemon.protocolManager.getPendingInteractions(nova.id)).toHaveLength(1);

      // 5. Answer exact interactionId once -> "answered" + emits interaction.resolved with source
      const answeredRes = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_single_1",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(answeredRes).toEqual({ status: "answered" });
      await waitFor(async () =>
        (await getPluginEvents()).some(
          (e) => e.type === "interaction.resolved" && e.interactionId === "req_single_1",
        ),
      );
      const resolvedEvt = (await getPluginEvents()).find(
        (e) => e.type === "interaction.resolved" && e.interactionId === "req_single_1",
      );
      expect(resolvedEvt).toMatchObject({
        type: "interaction.resolved",
        sessionId: nova.id,
        interactionId: "req_single_1",
        outcome: "allow",
        source: "slack:U_OWNER",
      });

      // 6. Second tap on the same interactionId -> "already_answered"
      const secondTap = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_single_1",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(secondTap).toEqual({ status: "already_answered" });

      // 7. Broad-scope / question interaction -> "scope_too_broad"
      proc.emitStdout({
        type: "control_request",
        request_id: "req_question_2",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [{ question: "Proceed with migration?", options: [{ label: "Yes" }] }],
          },
        },
      });
      await waitFor(async () =>
        (await getPluginEvents()).some(
          (e) => e.type === "interaction.requested" && e.interaction.id === "req_question_2",
        ),
      );
      const qEvt = (await getPluginEvents()).find(
        (e) => e.type === "interaction.requested" && e.interaction.id === "req_question_2",
      );
      expect(qEvt).toMatchObject({
        type: "interaction.requested",
        singleActionEligible: false,
      });
      const broadRes = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_question_2",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(broadRes).toMatchObject({ status: "scope_too_broad" });

      // 8. Withdraw pending interaction (e.g. turn ends / process exits) -> emits interaction.withdrawn & returns "withdrawn"
      proc.emitStdout({ type: "result", subtype: "success", is_error: false });
      proc.kill();
      await waitFor(async () =>
        (await getPluginEvents()).some(
          (e) => e.type === "interaction.withdrawn" && e.interactionId === "req_question_2",
        ),
      );
      const withdrawnRes = await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
        sessionId: nova.id,
        interactionId: "req_question_2",
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(withdrawnRes).toEqual({ status: "withdrawn" });

      // 9. Activity answer before plugin tap -> returns "already_answered" and deny path answers cleanly
      await daemon.sendInputToSession(nova.id, "run second check", { source: { kind: "human" } });
      await waitFor(() => spawned.length >= 2);
      const proc2 = spawned[1]!;
      proc2.emitStdout({ type: "system", subtype: "init", session_id: "claude-s1" });
      proc2.emitStdout({
        type: "control_request",
        request_id: "req_activity_3",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "ls -la" },
        },
      });
      await waitFor(() => daemon.protocolManager.getPendingInteractions(nova.id).length === 1);
      await daemon.respondSessionInteraction({
        sessionId: nova.id,
        interactionId: "req_activity_3",
        optionId: "allow",
        decision: "allow",
      });
      expect(
        await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
          sessionId: nova.id,
          interactionId: "req_activity_3",
          decision: "allow_once",
          actorLabel: "slack:U_OWNER",
        }),
      ).toEqual({ status: "already_answered" });

      proc2.emitStdout({
        type: "control_request",
        request_id: "req_deny_4",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm -rf /tmp/foo" },
        },
      });
      await waitFor(() =>
        daemon.protocolManager.getPendingInteractions(nova.id).some((i) => i.id === "req_deny_4"),
      );
      expect(
        await daemon.pluginHost.invokePluginRpc("approval-tester", "respond", {
          sessionId: nova.id,
          interactionId: "req_deny_4",
          decision: "deny",
          actorLabel: "slack:U_OWNER",
        }),
      ).toEqual({ status: "answered" });
      expect(proc2.writtenLines.some((l) => l.includes("denied via slack:U_OWNER"))).toBe(true);
    });

    it("guards concurrent double-taps with inFlightPluginApprovals and refuses built-in assistant sessions fail-closed", async () => {
      const hq2Home = makeTempDir("hq2-approval-hardening-");
      const now = new Date().toISOString();
      const team: Team = {
        id: "t-race",
        name: "race",
        boardChannel: "hq/race",
        createdAt: now,
      };
      const pendingPerm: PendingInteraction = {
        id: "i-race-1",
        kind: "permission",
        toolName: "Bash",
        title: "Allow Bash?",
        detail: "echo ok",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      const remoteSession: AgentSession = {
        id: "s-remote",
        name: "nova",
        teamId: team.id,
        boardProfile: "race-nova",
        host: "builder",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-remote",
        desiredState: "running",
        status: "waiting_for_input",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
        pendingInteraction: pendingPerm,
        pendingInteractions: [pendingPerm],
      };
      const assistantSession: AgentSession = {
        id: "s-assistant",
        name: "assistant",
        kind: "assistant",
        host: "local",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-assistant",
        desiredState: "running",
        status: "waiting_for_input",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
        pendingInteraction: pendingPerm,
        pendingInteractions: [pendingPerm],
      };
      writeFileSync(
        join(hq2Home, "state.json"),
        JSON.stringify({ version: 1, sessions: [assistantSession], teams: [team], hosts: [] }),
      );

      const daemon = new Hq2Daemon({
        hq2Home,
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({ boardConfig: {} }),
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });

      // Inject remote snapshot with pending interaction so we simulate a slow remote SSH RPC
      (
        daemon as unknown as {
          remoteSnapshots: Map<string, { sessions: AgentSession[]; teams: Team[] }>;
        }
      ).remoteSnapshots.set("builder", { sessions: [remoteSession], teams: [] });

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const respondSpy = vi
        .spyOn(daemon, "respondSessionInteraction")
        .mockImplementation(async () => {
          await firstGate;
          return { ok: true };
        });

      // 1. Assistant session is ALWAYS refused fail-closed
      const assistantRes = await daemon.respondApprovalOnceFromPlugin({
        sessionId: assistantSession.id,
        interactionId: pendingPerm.id,
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      expect(assistantRes).toEqual({
        status: "not_allowed",
        reason: "Assistant approvals must be decided in hq2 Activity",
      });
      expect(respondSpy).not.toHaveBeenCalled();

      // 2. Two concurrent taps on the same interactionId -> second returns "already_answered" synchronously, only 1 RPC sent
      const p1 = daemon.respondApprovalOnceFromPlugin({
        sessionId: remoteSession.id,
        interactionId: pendingPerm.id,
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });
      const p2 = daemon.respondApprovalOnceFromPlugin({
        sessionId: remoteSession.id,
        interactionId: pendingPerm.id,
        decision: "allow_once",
        actorLabel: "slack:U_OWNER",
      });

      await expect(p2).resolves.toEqual({ status: "already_answered" });
      expect(respondSpy).toHaveBeenCalledTimes(1);

      releaseFirst();
      await expect(p1).resolves.toEqual({ status: "answered" });
      expect(respondSpy).toHaveBeenCalledTimes(1);

      // 3. Persistent-only ACP denial fails closed on respondApprovalOnceFromPlugin("deny") -> scope_too_broad
      const persistentDenyOnly: PendingInteraction = {
        id: "i-persistent-deny",
        kind: "permission",
        title: "Allow file read?",
        options: [
          { id: "deny-always", label: "Always reject", decision: "deny", nativeKind: "reject_always" },
          { id: "allow-once", label: "Allow once", decision: "allow", nativeKind: "allow_once" },
        ],
        requestedAt: now,
      };
      (
        daemon as unknown as {
          remoteSnapshots: Map<string, { sessions: AgentSession[]; teams: Team[] }>;
        }
      ).remoteSnapshots.set("builder", {
        sessions: [
          {
            ...remoteSession,
            pendingInteraction: persistentDenyOnly,
            pendingInteractions: [persistentDenyOnly],
          },
        ],
        teams: [],
      });
      const denyBroadRes = await daemon.respondApprovalOnceFromPlugin({
        sessionId: remoteSession.id,
        interactionId: persistentDenyOnly.id,
        decision: "deny",
        actorLabel: "slack:U_OWNER",
      });
      expect(denyBroadRes).toEqual({
        status: "scope_too_broad",
        reason: "Broader scope approval — decide in hq2 Activity",
      });
    });

    it("forwards remote SSH interaction.requested / interaction.resolved / interaction.withdrawn events and diffs reconnect snapshots to hub server plugins (A44@1)", async () => {
      const base = makeTempDir("hq2-remote-interactions-");
      const hq2Home = join(base, "hq2-home");
      const pluginDir = join(base, "remote-watcher");
      mkdirSync(hq2Home, { recursive: true });
      mkdirSync(join(pluginDir, "src"), { recursive: true });

      writeFileSync(
        join(pluginDir, "hq2-plugin.json"),
        JSON.stringify({
          id: "remote-watcher",
          name: "Remote Watcher",
          version: "0.1.0",
          host: "daemon",
          permissions: [],
          server: "./src/server.ts",
        }),
      );
      writeFileSync(
        join(pluginDir, "src", "server.ts"),
        `import { defineServerPlugin } from "@expect2/hq2-plugin/server";

export default defineServerPlugin((ctx) => {
  const events = [];
  ctx.onSessionEvent((evt) => {
    if (
      evt.type === "interaction.requested" ||
      evt.type === "interaction.resolved" ||
      evt.type === "interaction.withdrawn"
    ) {
      events.push(evt);
    }
  });
  ctx.registerRpc("getEvents", () => events);
});
`,
      );
      await installPlugin(pluginDir, { hq2Home, link: false, approvePermissions: true });

      const daemon = new Hq2Daemon({
        hq2Home,
        registry: new HarnessRegistry(hq2Home),
        tmux: makeFakeTmux(),
        boardRouter: new BoardRouter({ boardConfig: {} }),
        enableBoardPolling: false,
        enablePlugins: true,
        installGlobalHooks: false,
      });
      cleanups.push(async () => {
        await daemon.shutdown();
      });
      await daemon.start({ listenSocket: false });

      const getEvents = async () =>
        (await daemon.pluginHost.invokePluginRpc("remote-watcher", "getEvents", {})) as DaemonEvent[];

      const now = new Date().toISOString();
      const remoteTeam: Team = { id: "t-rem", name: "rem", boardChannel: "hq/rem", createdAt: now };
      const perm1: PendingInteraction = {
        id: "rem_i1",
        kind: "permission",
        toolName: "Bash",
        title: "Allow Bash?",
        detail: "git status",
        options: [
          { id: "allow", label: "Allow once", decision: "allow" },
          { id: "deny", label: "Deny", decision: "deny" },
        ],
        requestedAt: now,
      };
      const perm2: PendingInteraction = {
        ...perm1,
        id: "rem_i2",
        detail: "bun run test",
      };
      const remoteSessionBase: AgentSession = {
        id: "s-rem-1",
        name: "miles",
        teamId: remoteTeam.id,
        host: "builder",
        harness: "claude",
        settings: {},
        cwd: hq2Home,
        tmuxSession: "tmux-rem-1",
        desiredState: "running",
        status: "waiting_for_input",
        attachedClients: 0,
        queuedWakeups: [],
        restartCountWindow: [],
        createdAt: now,
        lastActivityAt: now,
      };

      const makeRemoteSnap = (pending: PendingInteraction[]): DaemonSnapshot => ({
        daemonPid: 999,
        hostAlias: "builder",
        sessions: [
          {
            ...remoteSessionBase,
            pendingInteraction: pending[0] ?? null,
            pendingInteractions: pending,
          },
        ],
        teams: [remoteTeam],
        hosts: [],
        harnesses: [],
        boardConfigured: false,
        pluginViews: [],
        plugins: [],
      });

      // Attach a remote proxy (autoConnect=false) and drive its onRemoteEvent handler directly
      const proxy = (
        daemon as unknown as {
          ensureRemoteProxy: (host: Record<string, unknown>, autoConnect: boolean) => {
            options: { onRemoteEvent?: (alias: string, evt: DaemonEvent) => void };
          };
        }
      ).ensureRemoteProxy(
        { alias: "builder", target: "user@builder", addedAt: now },
        false,
      );
      const emitRemote = (evt: DaemonEvent) => proxy.options.onRemoteEvent?.("builder", evt);

      // Seed remote snapshot first with empty pendingInteractions (simulating connected remote host)
      emitRemote({ type: "snapshot", snapshot: makeRemoteSnap([]) });

      // 1. Live remote `interaction.requested` -> updates hub pending state BEFORE broadcasting so plugins can immediately list & answer it (A44@2)!
      emitRemote({
        type: "interaction.requested",
        sessionId: remoteSessionBase.id,
        agentName: "miles",
        teamId: remoteTeam.id,
        teamName: remoteTeam.name,
        host: "local",
        interaction: perm1,
        singleActionEligible: true,
      });
      // Immediately visible in listPendingInteractions() BEFORE any follow-up snapshot arrives!
      expect(
        daemon.listPendingInteractions().map((item) => [item.host, item.sessionId, item.interaction.id]),
      ).toEqual([["builder", remoteSessionBase.id, "rem_i1"]]);

      // Live session.updated carrying the same interaction updates cached session without duplicating interaction.requested
      emitRemote({
        type: "session.updated",
        session: {
          ...remoteSessionBase,
          status: "waiting_for_input",
          pendingInteraction: perm1,
          pendingInteractions: [perm1],
        },
      });
      await waitFor(async () =>
        (await getEvents()).some(
          (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i1",
        ),
      );
      const firstReq = (await getEvents()).find(
        (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i1",
      );
      expect(firstReq).toMatchObject({ host: "builder", sessionId: remoteSessionBase.id });
      expect(
        (await getEvents()).filter(
          (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i1",
        ),
      ).toHaveLength(1);

      // Plugin can answer the live remote prompt immediately via respondApprovalOnceFromPlugin
      const forwardSpy = vi.spyOn(daemon, "respondSessionInteraction").mockResolvedValue({ ok: true });
      const remoteAns = await daemon.respondApprovalOnceFromPlugin({
        sessionId: remoteSessionBase.id,
        interactionId: "rem_i1",
        decision: "deny",
        actorLabel: "slack:U_OWNER",
      });
      expect(remoteAns).toEqual({ status: "answered" });
      expect(forwardSpy).toHaveBeenCalledTimes(1);
      forwardSpy.mockRestore();

      // Follow-up snapshot still containing rem_i1 MUST NOT emit a duplicate interaction.requested
      emitRemote({ type: "snapshot", snapshot: makeRemoteSnap([perm1]) });
      await new Promise((r) => setTimeout(r, 60));
      expect(
        (await getEvents()).filter(
          (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i1",
        ),
      ).toHaveLength(1);

      // 2. Live remote `interaction.resolved` -> retires hub pending state immediately & forwards host-qualified event; subsequent session.updated/snapshot does NOT falsely emit withdrawn
      emitRemote({
        type: "interaction.resolved",
        sessionId: remoteSessionBase.id,
        interactionId: "rem_i1",
        outcome: "deny",
        source: "activity",
      });
      expect(daemon.listPendingInteractions()).toHaveLength(0);
      emitRemote({
        type: "session.updated",
        session: { ...remoteSessionBase, status: "working", pendingInteraction: null, pendingInteractions: [] },
      });
      await waitFor(async () =>
        (await getEvents()).some(
          (e) => e.type === "interaction.resolved" && e.interactionId === "rem_i1" && e.host === "builder",
        ),
      );
      emitRemote({ type: "snapshot", snapshot: makeRemoteSnap([]) });
      await new Promise((r) => setTimeout(r, 60));
      expect(
        (await getEvents()).some(
          (e) => e.type === "interaction.withdrawn" && e.interactionId === "rem_i1",
        ),
      ).toBe(false);

      // 3. Reconnect snapshot diff: new prompt rem_i2 appears -> interaction.requested; disappears -> interaction.withdrawn (with host: "builder")
      emitRemote({ type: "snapshot", snapshot: makeRemoteSnap([perm2]) });
      await waitFor(async () =>
        (await getEvents()).some(
          (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i2",
        ),
      );
      expect(
        (await getEvents()).find(
          (e) => e.type === "interaction.requested" && e.interaction.id === "rem_i2",
        ),
      ).toMatchObject({ host: "builder", teamName: "rem", singleActionEligible: true });

      emitRemote({ type: "snapshot", snapshot: makeRemoteSnap([]) });
      await waitFor(async () =>
        (await getEvents()).some(
          (e) => e.type === "interaction.withdrawn" && e.interactionId === "rem_i2" && e.host === "builder",
        ),
      );
    });

    it("supports CLI hq2 config pair-human and hq2 config plugin-approvals subcommands", async () => {
      const hq2Home = makeTempDir("hq2-cli-cfg-");
      const prevHome = process.env.HQ2_HOME;
      const prevSession = process.env.HQ2_SESSION_ID;
      const prevProfile = process.env.HQ2_BOARD_PROFILE;
      const prevKind = process.env.HQ2_SESSION_KIND;
      const logs: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
        logs.push(args.map(String).join(" "));
      });
      try {
        process.env.HQ2_HOME = hq2Home;
        delete process.env.HQ2_SESSION_ID;
        delete process.env.HQ2_BOARD_PROFILE;
        delete process.env.HQ2_SESSION_KIND;

        // Scoped pairing (`--principal`) stores exact `"<prj>::<actor>"` ONLY in pairedHumanActorIds
        // without adding bare `<actor>` or mutating global `trustedSyncPrincipals` (A44@2)
        await runCli(["config", "pair-human", "add", "slack:U01234567", "--principal", "prj_sync_1"]);
        await runCli(["config", "pair-human", "add", "slack:U99999999", "--principal", "prj_sync_1"]);
        await runCli(["config", "pair-human", "add", "@alice-slack"]);
        expect(loadHq2Config({ hq2Home }).pairedHumanActorIds).toEqual([
          "prj_sync_1::slack:U01234567",
          "prj_sync_1::slack:U99999999",
        ]);
        expect(loadHq2Config({ hq2Home }).pairedHumanHandles).toEqual(["alice-slack"]);
        expect(loadHq2Config({ hq2Home }).trustedSyncPrincipals).toBeUndefined();

        // Global trustedSyncPrincipals managed strictly via `pair-human principal`
        await runCli(["config", "pair-human", "principal", "add", "prj_sync_1"]);
        await runCli(["config", "pair-human", "principal", "add", "prj_sync_2"]);
        expect(loadHq2Config({ hq2Home }).trustedSyncPrincipals).toEqual(["prj_sync_1", "prj_sync_2"]);
        await runCli(["config", "pair-human", "principal", "remove", "prj_sync_2"]);
        expect(loadHq2Config({ hq2Home }).trustedSyncPrincipals).toEqual(["prj_sync_1"]);

        // Removing one scoped pair leaves other pairs AND global trustedSyncPrincipals untouched!
        await runCli(["config", "pair-human", "remove", "slack:U01234567", "--principal", "prj_sync_1"]);
        expect(loadHq2Config({ hq2Home }).pairedHumanActorIds).toEqual([
          "prj_sync_1::slack:U99999999",
        ]);
        expect(loadHq2Config({ hq2Home }).trustedSyncPrincipals).toEqual(["prj_sync_1"]);

        logs.length = 0;
        await runCli(["config", "pair-human", "list", "--json"]);
        expect(JSON.parse(logs.join("\n"))).toEqual({
          pairedHumanActorIds: ["prj_sync_1::slack:U99999999"],
          pairedHumanHandles: ["alice-slack"],
          trustedSyncPrincipals: ["prj_sync_1"],
        });

        await runCli(["config", "pair-human", "remove", "slack:U99999999", "--principal", "prj_sync_1"]);
        expect(loadHq2Config({ hq2Home }).pairedHumanActorIds).toBeUndefined();
        expect(loadHq2Config({ hq2Home }).trustedSyncPrincipals).toEqual(["prj_sync_1"]);

        await runCli(["config", "slack-channels", "add", "#hq/core"]);
        expect(loadHq2Config({ hq2Home }).slackSyncedChannels).toEqual(["hq/core"]);
        logs.length = 0;
        await runCli(["config", "slack-channels", "list", "--json"]);
        expect(JSON.parse(logs.join("\n"))).toEqual({ slackSyncedChannels: ["hq/core"] });
        await runCli(["config", "slack-channels", "remove", "hq/core"]);
        expect(loadHq2Config({ hq2Home }).slackSyncedChannels).toBeUndefined();

        await runCli(["config", "plugin-approvals", "off"]);
        expect(loadHq2Config({ hq2Home }).pluginApprovalsEnabled).toBe(false);

        await runCli(["config", "plugin-approvals", "on", "--teams", "t1,t2"]);
        expect(loadHq2Config({ hq2Home }).pluginApprovalsEnabled).toBe(true);
        expect(loadHq2Config({ hq2Home }).pluginApprovalTeamIds).toEqual(["t1", "t2"]);

        logs.length = 0;
        await runCli(["config", "plugin-approvals", "status", "--json"]);
        expect(JSON.parse(logs.join("\n"))).toEqual({
          enabled: true,
          teamIds: ["t1", "t2"],
        });
      } finally {
        logSpy.mockRestore();
        if (prevHome === undefined) delete process.env.HQ2_HOME;
        else process.env.HQ2_HOME = prevHome;
        if (prevSession === undefined) delete process.env.HQ2_SESSION_ID;
        else process.env.HQ2_SESSION_ID = prevSession;
        if (prevProfile === undefined) delete process.env.HQ2_BOARD_PROFILE;
        else process.env.HQ2_BOARD_PROFILE = prevProfile;
        if (prevKind === undefined) delete process.env.HQ2_SESSION_KIND;
        else process.env.HQ2_SESSION_KIND = prevKind;
      }
    });
  });
});
