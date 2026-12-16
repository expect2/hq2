import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPageCli } from "../src/cli/page.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { buildHq2SkillMarkdown } from "../src/daemon/skill-install.js";
import {
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
  type PageApplyReceipt,
  type PageReadResult,
  type PageRunResult,
  type ThreadPageResolution,
} from "../src/pages/index.js";
import type { AgentSession, BoardMessage, Team } from "../src/shared/protocol.js";
import { loadAllSystemPrompts } from "../src/shared/templates.js";

const MEIR: PageActor = { actorId: "human:meir", kind: "human", handle: "meir", displayName: "Meir" };
const DANA: PageActor = { actorId: "human:dana", kind: "human", handle: "dana", displayName: "Dana" };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeDaemonSession(id: string, name: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
    boardProfile: name,
    host: "local",
    harness: "claude",
    model: "claude-sonnet-4-6",
    settings: {},
    cwd: `/repo/${name}`,
    tmuxSession: `hq2-${name}`,
    runtimeMode: "protocol",
    desiredState: "stopped",
    status: "stopped",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-09T10:00:00Z",
    lastActivityAt: "2026-12-09T10:00:00Z",
    ...overrides,
  };
}

function makeBoardMessage(id: string, channel: string, text: string): BoardMessage {
  return {
    id,
    channel,
    text,
    createdAt: "2026-12-10T10:00:00Z",
    by: { name: "meir" },
    labels: {},
  };
}

async function callMcpTool<T>(
  url: string,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number; isError: boolean; text: string; parsed?: T }> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const raw = await resp.text();
  if (!resp.ok) {
    return { status: resp.status, isError: true, text: raw };
  }
  const rpc = JSON.parse(raw) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (rpc.error) {
    return { status: resp.status, isError: true, text: rpc.error.message ?? raw };
  }
  const text = rpc.result?.content?.[0]?.text ?? "";
  let parsed: T | undefined;
  try {
    parsed = JSON.parse(text) as T;
  } catch {
    // non-JSON text
  }
  return {
    status: resp.status,
    isError: Boolean(rpc.result?.isError),
    text,
    parsed,
  };
}

function makeFakeBoardRouter(options?: {
  messages?: BoardMessage[];
  onReply?: (params: { threadId: string; text: string; asProfile?: string }) => Promise<BoardMessage | null> | BoardMessage | null;
}) {
  const postedReplies: Array<{
    threadId: string;
    text: string;
    asProfile?: string;
    idempotencyKey?: string;
    labels?: Record<string, string>;
  }> = [];
  const seededMessages = [...(options?.messages ?? [])];
  let replyCounter = 0;

  const router = new BoardRouter({
    cwd: tmpdir(),
    boardConfig: { url: "https://board.test.local" },
    useDirectHttp: false,
    runner: async (_cmd, args) => {
      if (args[0] === "board" && args[1] === "read") {
        const tid = args[2];
        const found = seededMessages.filter((m) => m.id === tid || m.threadId === tid);
        return { stdout: JSON.stringify(found), stderr: "" };
      }
      return { stdout: "[]", stderr: "" };
    },
  });

  if (seededMessages.length > 0) {
    (router as unknown as { mergeCachedMessages: (msgs: BoardMessage[]) => void }).mergeCachedMessages(
      seededMessages,
    );
  }

  vi.spyOn(router, "replyToThread").mockImplementation(async (params) => {
    if (options?.onReply) {
      const custom = await options.onReply({
        threadId: params.threadId,
        text: params.text,
        asProfile: params.asProfile,
      });
      if (custom) {
        postedReplies.push({
          threadId: params.threadId,
          text: params.text,
          asProfile: params.asProfile,
          idempotencyKey: params.idempotencyKey,
          labels: params.labels,
        });
      }
      return custom;
    }
    replyCounter += 1;
    const msg: BoardMessage = {
      id: `msg_notice_${replyCounter}`,
      channel: seededMessages.find((m) => m.id === params.threadId)?.channel ?? "hq/team-a",
      threadId: params.threadId,
      parentId: params.threadId,
      text: params.text,
      createdAt: new Date().toISOString(),
      by: { name: params.asProfile ?? "hq2" },
      labels: params.labels ?? {},
    };
    postedReplies.push({
      threadId: params.threadId,
      text: params.text,
      asProfile: params.asProfile,
      idempotencyKey: params.idempotencyKey,
      labels: params.labels,
    });
    return msg;
  });

  return { router, postedReplies };
}

function makeFakeTmux() {
  return {
    listSessions: async () => [],
    hasSession: async () => false,
    killSession: async () => {},
    createSession: async () => {},
    sendKeys: async () => {},
    capturePane: async () => "",
    listClients: async () => [],
  } as unknown as NonNullable<ConstructorParameters<typeof Hq2Daemon>[0]>["tmux"];
}

describe("Living Pages Natural Adoption & Zero-Friction Thread Binding", () => {
  it("1. TUI / MCP / CLI page-ID parity on pre-existing team + boot auto-admission without clobbering config", async () => {
    const hq2Home = makeTempDir("hq2-adopt-parity-");
    const teamA: Team = {
      id: "team-a",
      name: "team-a",
      boardChannel: "hq/team-a",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const teamFresh: Team = {
      id: "team-fresh",
      name: "team-fresh",
      boardChannel: "hq/team-fresh",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const neon = makeDaemonSession("s-neon", "neon", {
      teamId: teamA.id,
      boardProfile: "team-a-neon",
      harness: "agy",
    });
    const astra = makeDaemonSession("s-astra", "astra", {
      teamId: teamA.id,
      boardProfile: "team-a-astra",
      harness: "codex",
    });
    const freshAgent = makeDaemonSession("s-fresh", "fable", {
      teamId: teamFresh.id,
      boardProfile: "team-fresh-fable",
      harness: "claude",
    });

    // Persist pre-existing daemon state BEFORE Hq2Daemon.start()
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({
        version: 1,
        sessions: [neon, astra, freshAgent],
        teams: [teamA, teamFresh],
        hosts: [],
      }),
      "utf8",
    );

    // Pre-populate custom StandingTeamAdmission for team-a (custom owner Meir + viewer Dana)
    // AND an existing page with an explicit per-page revocation for astra!
    const preStore = new PageAuthorityStore({ dataDir: join(hq2Home, "pages") });
    preStore.setStandingTeamAdmission({
      teamId: teamA.id,
      workspaceId: "default",
      designatedHumanOwner: { actorId: MEIR.actorId, handle: MEIR.handle, displayName: MEIR.displayName },
      humanMembers: [
        { actorId: MEIR.actorId, handle: MEIR.handle, displayName: MEIR.displayName, role: "editor" },
        { actorId: DANA.actorId, handle: DANA.handle, displayName: DANA.displayName, role: "viewer" },
      ],
      agents: [
        { actorId: "team-a-neon", handle: "team-a-neon", harness: "agy", supportsIsolation: true },
        { actorId: "team-a-astra", handle: "team-a-astra", harness: "codex", supportsIsolation: true },
      ],
      grantedBy: MEIR.actorId,
      grantedAt: "2026-12-09T09:00:00Z",
    });
    const preMat = await preStore.materializeThreadPage(MEIR, {
      workspaceId: "default",
      source: "hq/team-a",
      teamId: teamA.id,
      threadId: "msg_existing_revoked",
      threadTitle: "Pre-existing page",
    });
    await preStore.removeMember(MEIR, preMat.pageId, "team-a-astra");
    expect(preStore.getPageStateInternal(preMat.pageId)?.revokedActorIds).toContain("team-a-astra");

    const { router, postedReplies } = makeFakeBoardRouter({
      messages: [
        makeBoardMessage("msg_parity_1", "hq/team-a", "Living Pages adoption plan\nDetails here"),
        makeBoardMessage("msg_fresh_1", "hq/team-fresh", "Fresh team draft"),
      ],
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      boardRouter: router,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    // Boot auto-admission preserved custom human owner, roles, AND explicit per-page revocation
    const syncedA = daemon.pageStore.getStandingTeamAdmission(teamA.id);
    expect(syncedA?.designatedHumanOwner.actorId).toBe(MEIR.actorId);
    expect(syncedA?.humanMembers).toEqual([
      { actorId: MEIR.actorId, handle: MEIR.handle, displayName: MEIR.displayName, role: "editor" },
      { actorId: DANA.actorId, handle: DANA.handle, displayName: DANA.displayName, role: "viewer" },
    ]);
    expect(daemon.pageStore.getPageStateInternal(preMat.pageId)?.revokedActorIds).toContain("team-a-astra");
    expect(() =>
      daemon.pageStore.pageRead(daemon.buildPageActorForSession(astra), { pageId: preMat.pageId }),
    ).toThrow(/access/i);

    // Boot auto-admission ALSO admitted the previously-unconfigured team-fresh
    const syncedFresh = daemon.pageStore.getStandingTeamAdmission(teamFresh.id);
    expect(syncedFresh?.agents.map((a) => a.actorId)).toContain("team-fresh-fable");

    // Start MCP server for neon
    await daemon.mcpServer.ensureStarted();
    const neonGrant = daemon.mcpServer.issueTokenForSession(neon.id);

    // 1a. MCP: materialize via plain `{ threadId }` (NO workspaceId, NO teamId, NO source!)
    const mcpApply = await callMcpTool<PageApplyReceipt>(neonGrant.url, neonGrant.token, "page_apply", {
      threadId: "msg_parity_1",
      opId: "op-parity-1",
      ops: [
        {
          key: "intro",
          op: "propose_block",
          block: { type: "paragraph", text: "Co-authored adoption spec draft." },
        },
      ],
    });
    expect(mcpApply.isError).toBe(false);
    const mcpPageId = mcpApply.parsed!.pageId;
    expect(mcpPageId).toBeTruthy();
    expect(mcpApply.parsed!.materialized).toBe(true);

    // 1b. TUI: `page.resolveThread` with `source: teamA.boardChannel`
    const tuiRes = (await daemon.handleRpcRequest("page.resolveThread", {
      operatorId: MEIR.actorId,
      operatorHandle: MEIR.handle,
      threadBinding: {
        workspaceId: "default",
        source: teamA.boardChannel,
        teamId: teamA.id,
        threadId: "msg_parity_1",
        threadTitle: "Living Pages adoption plan",
      },
      materialize: false,
    })) as ThreadPageResolution;
    expect(tuiRes.materialized).toBe(true);
    expect(tuiRes.pageId).toBe(mcpPageId);

    // 1c. CLI: `hq2 page read --thread msg_parity_1` AND `--json-stdin` with `{ threadId }`
    const cliLines1: string[] = [];
    await runPageCli(["read", "--thread", "msg_parity_1"], {
      env: { HQ2_SESSION_ID: neon.id },
      stdout: (l) => cliLines1.push(l),
      client: {
        call: (method, params) => daemon.handleRpcRequest(method, params) as Promise<never>,
      },
    });
    const cliRes1 = JSON.parse(cliLines1.join("\n")) as PageReadResult;
    expect(cliRes1.pageId).toBe(mcpPageId);
    expect(cliRes1.materialized).toBe(true);

    const cliLines2: string[] = [];
    await runPageCli(["read", "--json-stdin"], {
      env: { HQ2_SESSION_ID: neon.id },
      stdinText: async () => JSON.stringify({ threadId: "msg_parity_1" }),
      stdout: (l) => cliLines2.push(l),
      client: {
        call: (method, params) => daemon.handleRpcRequest(method, params) as Promise<never>,
      },
    });
    const cliRes2 = JSON.parse(cliLines2.join("\n")) as PageReadResult;
    expect(cliRes2.pageId).toBe(mcpPageId);

    // 1d. MCP `page_run` with plain `threadId` also hits the exact same pageId
    const mcpRun = await callMcpTool<PageRunResult>(neonGrant.url, neonGrant.token, "page_run", {
      threadId: "msg_parity_1",
      opId: "op-parity-run-1",
      code: "const p = await page.read(); return { pageId: p.pageId, blocks: (p.blocks || []).length, proposals: (p.proposals || []).length };",
    });
    expect(mcpRun.isError).toBe(false);
    expect(mcpRun.parsed?.ok).toBe(true);
    expect(mcpRun.parsed?.result).toEqual({ pageId: mcpPageId, blocks: 1, proposals: 0 });

    // 1e. Omitting threadId works when session has ONE unambiguous active thread
    const liveNeon = (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.find(
      (s) => s.id === neon.id,
    )!;
    liveNeon.activeBoardThreadId = "msg_parity_1";
    liveNeon.activeBoardThreadIds = ["msg_parity_1"];
    const omittedRead = await callMcpTool<PageReadResult>(neonGrant.url, neonGrant.token, "page_read", {});
    expect(omittedRead.isError).toBe(false);
    expect(omittedRead.parsed?.pageId).toBe(mcpPageId);

    // First-draft pointer was posted once for msg_parity_1
    expect(postedReplies).toHaveLength(1);
    expect(postedReplies[0]!.threadId).toBe("msg_parity_1");
    expect(postedReplies[0]!.text).toContain(mcpPageId);
  });

  it("2. Thread ownership, bare 'board' vs channel parity, guest refusal, and ambiguity safety", async () => {
    const hq2Home = makeTempDir("hq2-adopt-owner-");
    const teamA: Team = {
      id: "team-a",
      name: "team-a",
      boardChannel: "hq/team-a",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const teamB: Team = {
      id: "team-b",
      name: "team-b",
      boardChannel: "hq/team-b",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const agentA = makeDaemonSession("s-a", "alpha", { teamId: teamA.id, boardProfile: "team-a-alpha" });
    const guestB = makeDaemonSession("s-b", "bravo", { teamId: teamB.id, boardProfile: "team-b-bravo" });

    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, sessions: [agentA, guestB], teams: [teamA, teamB], hosts: [] }),
      "utf8",
    );

    const { router } = makeFakeBoardRouter({
      messages: [
        makeBoardMessage("msg_team_a_thr", "hq/team-a", "Team A architecture thread"),
        makeBoardMessage("msg_team_b_thr", "hq/team-b", "Team B thread"),
      ],
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      boardRouter: router,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.mcpServer.ensureStarted();
    const grantA = daemon.mcpServer.issueTokenForSession(agentA.id);
    const grantB = daemon.mcpServer.issueTokenForSession(guestB.id);

    // 2a. Guest agent from Team B calling page_read({ threadId }) on Team A's thread resolves Team A
    // as owner (NOT Team B!) and is refused cleanly (403 / access denied)
    const canonicalOwner = await daemon.resolveCanonicalThreadBinding({
      threadId: "msg_team_a_thr",
      callerSessionId: guestB.id,
    });
    expect(canonicalOwner.teamId).toBe(teamA.id);
    expect(canonicalOwner.source).toBe("hq/team-a");

    const guestRead = await callMcpTool<PageReadResult>(grantB.url, grantB.token, "page_read", {
      threadId: "msg_team_a_thr",
    });
    expect(guestRead.isError).toBe(true);
    expect(guestRead.text.toLowerCase()).toMatch(/not authorized|access/);

    // Guest write is also refused and leaves thread unmaterialized
    const guestWrite = await callMcpTool<PageApplyReceipt>(grantB.url, grantB.token, "page_apply", {
      threadId: "msg_team_a_thr",
      opId: "guest-write-1",
      ops: [{ key: "k1", op: "propose_block", block: { type: "paragraph", text: "Unauthorized" } }],
    });
    expect(guestWrite.isError).toBe(true);
    expect(daemon.pageStore.findThreadPageBinding("default", "msg_team_a_thr")).toBeNull();

    // 2b. Bare source: "board" and source: "hq/team-a" resolve to the EXACT same pageId
    const readWithBoard = await callMcpTool<PageReadResult>(grantA.url, grantA.token, "page_read", {
      threadBinding: {
        workspaceId: "default",
        source: "board",
        teamId: teamA.id,
        threadId: "msg_team_a_thr",
      },
    });
    const readWithChannel = await callMcpTool<PageReadResult>(grantA.url, grantA.token, "page_read", {
      threadBinding: {
        workspaceId: "default",
        source: "hq/team-a",
        teamId: teamA.id,
        threadId: "msg_team_a_thr",
      },
    });
    expect(readWithBoard.isError).toBe(false);
    expect(readWithChannel.isError).toBe(false);
    expect(readWithBoard.parsed!.pageId).toBe(readWithChannel.parsed!.pageId);

    // Also verify store-level canonical lookup even if a legacy caller materialized directly with source: "board"
    const directStore = new PageAuthorityStore({ dataDir: makeTempDir("hq2-store-canonical-") });
    directStore.setStandingTeamAdmission({
      teamId: teamA.id,
      workspaceId: "default",
      designatedHumanOwner: MEIR,
      humanMembers: [{ ...MEIR, role: "editor" }],
      agents: [{ actorId: "team-a-alpha", handle: "team-a-alpha", harness: "claude", supportsIsolation: true }],
      grantedBy: MEIR.actorId,
      grantedAt: "2026-12-10T00:00:00Z",
    });
    const legacyMat = await directStore.materializeThreadPage(MEIR, {
      workspaceId: "default",
      source: "board",
      teamId: teamA.id,
      threadId: "msg_legacy_1",
      threadTitle: "Legacy bound",
    });
    const tuiLookup = directStore.resolveThreadPage(MEIR, {
      workspaceId: "default",
      source: "hq/team-a",
      teamId: teamA.id,
      threadId: "msg_legacy_1",
    });
    expect(tuiLookup.materialized).toBe(true);
    expect(tuiLookup.pageId).toBe(legacyMat.pageId);

    // 2c. Omitting threadId when session has multiple active threads returns clear actionable error
    const liveA = (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.find(
      (s) => s.id === agentA.id,
    )!;
    liveA.activeBoardThreadIds = ["msg_team_a_thr", "msg_team_b_thr"];
    const ambigRes = await callMcpTool<PageReadResult>(grantA.url, grantA.token, "page_read", {});
    expect(ambigRes.isError).toBe(true);
    expect(ambigRes.text).toMatch(/Ambiguous thread/i);

    // 2d. Unknown threadId with no matching channel/conversation and no explicit teamId+source fails cleanly
    const unknownRes = await callMcpTool<PageReadResult>(grantA.url, grantA.token, "page_read", {
      threadId: "msg_completely_unknown_999",
    });
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.text).toMatch(/resolve owner/i);
  });

  it("3. First-draft pointer durability: quiet non-drafts, blank-tab + first draft, concurrent writers, and restart recovery", async () => {
    const hq2Home = makeTempDir("hq2-adopt-notice-");
    const teamA: Team = {
      id: "team-a",
      name: "team-a",
      boardChannel: "hq/team-a",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const neon = makeDaemonSession("s-neon", "neon", { teamId: teamA.id, boardProfile: "team-a-neon" });
    const astra = makeDaemonSession("s-astra", "astra", { teamId: teamA.id, boardProfile: "team-a-astra" });
    const outsider = makeDaemonSession("s-out", "outsider", { boardProfile: "solo-outsider" });

    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, sessions: [neon, astra, outsider], teams: [teamA], hosts: [] }),
      "utf8",
    );

    const messages = [
      makeBoardMessage("msg_quiet_1", "hq/team-a", "Quiet tab & comment test"),
      makeBoardMessage("msg_concurrent_1", "hq/team-a", "Concurrent first draft race"),
      makeBoardMessage("msg_retry_1", "hq/team-a", "Transient failure recovery thread"),
    ];

    let failNextBoardReply = false;
    let replySeq = 0;
    const { router, postedReplies } = makeFakeBoardRouter({
      messages,
      onReply: async (params) => {
        if (failNextBoardReply) {
          throw new Error("Simulated transient Board 503");
        }
        replySeq += 1;
        return {
          id: `msg_posted_${replySeq}`,
          channel: "hq/team-a",
          threadId: params.threadId,
          parentId: params.threadId,
          text: params.text,
          createdAt: new Date().toISOString(),
          by: { name: params.asProfile ?? "hq2" },
          labels: {},
        };
      },
    });

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      boardRouter: router,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    await daemon.mcpServer.ensureStarted();
    const neonGrant = daemon.mcpServer.issueTokenForSession(neon.id);
    const astraGrant = daemon.mcpServer.issueTokenForSession(astra.id);
    const outGrant = daemon.mcpServer.issueTokenForSession(outsider.id);

    // 3a. None of these operations produces a first-draft notice.
    // - resolveThread(materialize: false)
    await daemon.handleRpcRequest("page.resolveThread", {
      threadId: "msg_quiet_1",
      materialize: false,
    });
    // - resolveThread(materialize: true) (blank tab!)
    const blankMat = (await daemon.handleRpcRequest("page.resolveThread", {
      threadId: "msg_quiet_1",
      materialize: true,
    })) as ThreadPageResolution;
    expect(blankMat.materialized).toBe(true);
    // - page_read
    await callMcpTool<PageReadResult>(neonGrant.url, neonGrant.token, "page_read", {
      threadId: "msg_quiet_1",
    });
    expect(postedReplies).toHaveLength(0);
    // A comment-only page_apply relays the user-visible discussion.
    const commentOnly = await callMcpTool<PageApplyReceipt>(neonGrant.url, neonGrant.token, "page_apply", {
      threadId: "msg_quiet_1",
      opId: "op-comment-only",
      ops: [{ key: "c1", op: "comment", quotedText: "topic", text: "Just a comment, no draft yet." }],
    });
    expect(commentOnly.isError).toBe(false);
    expect(commentOnly.parsed?.firstDraftNoticePending).toBe(false);
    // - refused write by outsider
    const refused = await callMcpTool<PageApplyReceipt>(outGrant.url, outGrant.token, "page_apply", {
      threadId: "msg_quiet_1",
      opId: "op-refused",
      ops: [{ key: "b1", op: "propose_block", block: { type: "paragraph", text: "Nope" } }],
    });
    expect(refused.isError).toBe(true);
    await daemon.deliverPendingPageComments();
    expect(postedReplies).toMatchObject([{
      threadId: "msg_quiet_1", labels: { hq2_page_notice: "comment", hq2_page_author_kind: "agent" },
      text: expect.stringContaining("Just a comment, no draft yet."),
    }]);

    // 3b. Prior blank tab + first accepted propose_block -> EXACTLY 1 credential-free notice!
    const firstDraft = await callMcpTool<PageApplyReceipt>(neonGrant.url, neonGrant.token, "page_apply", {
      threadId: "msg_quiet_1",
      opId: "op-first-draft-1",
      ops: [
        {
          key: "p1",
          op: "propose_block",
          block: { type: "paragraph", text: "First real draft paragraph." },
        },
      ],
    });
    expect(firstDraft.isError).toBe(false);
    expect(firstDraft.parsed?.firstDraftNoticePending).toBe(true);
    expect(postedReplies).toHaveLength(2);
    const notice1 = postedReplies[1]!;
    expect(notice1.threadId).toBe("msg_quiet_1");
    expect(notice1.text).toContain(blankMat.pageId);
    expect(notice1.text.toLowerCase()).not.toContain("redeem");
    expect(notice1.text.toLowerCase()).not.toContain("code=");
    expect(notice1.text.toLowerCase()).not.toContain("token=");
    expect(notice1.text).not.toContain("@all");

    // Subsequent edit & idempotent replay -> 0 additional notices
    await callMcpTool<PageApplyReceipt>(neonGrant.url, neonGrant.token, "page_apply", {
      threadId: "msg_quiet_1",
      opId: "op-first-draft-1",
      ops: [
        {
          key: "p1",
          op: "propose_block",
          block: { type: "paragraph", text: "First real draft paragraph." },
        },
      ],
    });
    await callMcpTool<PageApplyReceipt>(astraGrant.url, astraGrant.token, "page_apply", {
      threadId: "msg_quiet_1",
      opId: "op-second-draft-1",
      ops: [
        {
          key: "p2",
          op: "propose_block",
          block: { type: "paragraph", text: "Second contribution." },
        },
      ],
    });
    expect(postedReplies).toHaveLength(2);

    // 3c. Two simultaneous first writers (Promise.all) -> EXACTLY 1 notice!
    const [sim1, sim2] = await Promise.all([
      callMcpTool<PageApplyReceipt>(neonGrant.url, neonGrant.token, "page_apply", {
        threadId: "msg_concurrent_1",
        opId: "op-sim-neon",
        ops: [{ key: "b1", op: "propose_block", block: { type: "paragraph", text: "Neon first" } }],
      }),
      callMcpTool<PageApplyReceipt>(astraGrant.url, astraGrant.token, "page_apply", {
        threadId: "msg_concurrent_1",
        opId: "op-sim-astra",
        ops: [{ key: "b1", op: "propose_block", block: { type: "paragraph", text: "Astra first" } }],
      }),
    ]);
    expect(sim1.isError).toBe(false);
    expect(sim2.isError).toBe(false);
    expect(sim1.parsed!.pageId).toBe(sim2.parsed!.pageId);
    const concurrentNotices = postedReplies.filter((r) => r.threadId === "msg_concurrent_1");
    expect(concurrentNotices).toHaveLength(1);

    // 3d. Transient Board post failure + Hq2Daemon restart + recovery delivers notice EXACTLY ONCE!
    failNextBoardReply = true;
    const failedDeliveryApply = await callMcpTool<PageApplyReceipt>(
      neonGrant.url,
      neonGrant.token,
      "page_apply",
      {
        threadId: "msg_retry_1",
        opId: "op-retry-1",
        ops: [{ key: "b1", op: "propose_block", block: { type: "paragraph", text: "Draft during outage." } }],
      },
    );
    expect(failedDeliveryApply.isError).toBe(false);
    expect(postedReplies.filter((r) => r.threadId === "msg_retry_1")).toHaveLength(0);
    // Durable pending state persisted on disk
    expect(
      daemon.pageStore.listPendingFirstDraftNotices().some((n) => n.threadId === "msg_retry_1"),
    ).toBe(true);

    // Shutdown daemon and start a fresh Hq2Daemon on the same hq2Home (Board now healthy!)
    await daemon.shutdown();
    failNextBoardReply = false;
    const { router: router2, postedReplies: postedAfterRestart } = makeFakeBoardRouter({
      messages,
    });
    const daemon2 = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      boardRouter: router2,
      tmux: makeFakeTmux(),
    });
    await daemon2.start({ listenSocket: false });
    cleanups.push(() => daemon2.shutdown());

    // Restart drained the durable pending notice exactly once
    expect(postedAfterRestart).toHaveLength(1);
    expect(postedAfterRestart[0]!.threadId).toBe("msg_retry_1");
    expect(postedAfterRestart[0]!.text).toContain(failedDeliveryApply.parsed!.pageId);
    expect(daemon2.pageStore.listPendingFirstDraftNotices()).toHaveLength(0);

    // Draining again or replaying opId produces 0 additional notices
    expect(await daemon2.deliverPendingFirstDraftNotices()).toBe(0);
    await daemon2.mcpServer.ensureStarted();
    const neonGrant2 = daemon2.mcpServer.issueTokenForSession(neon.id);
    await callMcpTool<PageApplyReceipt>(neonGrant2.url, neonGrant2.token, "page_apply", {
      threadId: "msg_retry_1",
      opId: "op-retry-1",
      ops: [{ key: "b1", op: "propose_block", block: { type: "paragraph", text: "Draft during outage." } }],
    });
    expect(postedAfterRestart).toHaveLength(1);
  });

  it("3b. External PageAuthorityServer lock: syncTeamPageAdmission reads live standing admission via /api/service/rpc without clobbering", async () => {
    const hq2Home = makeTempDir("hq2-adopt-ext-srv-");
    const teamA: Team = {
      id: "team-ext",
      name: "team-ext",
      boardChannel: "hq/team-ext",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const agentA = makeDaemonSession("s-ext", "ext-agent", {
      teamId: teamA.id,
      boardProfile: "team-ext-agent",
    });
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, sessions: [agentA], teams: [teamA], hosts: [] }),
      "utf8",
    );

    // Run a live PageAuthorityServer holding authority.lock.json with custom owner Meir
    const pagesDir = join(hq2Home, "pages");
    const extStore = new PageAuthorityStore({ dataDir: pagesDir });
    extStore.setStandingTeamAdmission({
      teamId: teamA.id,
      workspaceId: "ws-custom",
      designatedHumanOwner: MEIR,
      humanMembers: [
        { ...MEIR, role: "editor" },
        { ...DANA, role: "viewer" },
      ],
      agents: [],
      grantedBy: MEIR.actorId,
      grantedAt: "2026-12-09T08:00:00Z",
    });
    const extServer = new PageAuthorityServer({ store: extStore });
    await extServer.start();
    cleanups.push(() => extServer.close());

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    // Live external authority got the persistent agent WITHOUT clobbering workspaceId, owner, or viewer role
    const liveAdmission = extStore.getStandingTeamAdmission(teamA.id);
    expect(liveAdmission?.workspaceId).toBe("ws-custom");
    expect(liveAdmission?.designatedHumanOwner.actorId).toBe(MEIR.actorId);
    expect(liveAdmission?.humanMembers).toEqual([
      { ...MEIR, role: "editor" },
      { ...DANA, role: "viewer" },
    ]);
    expect(liveAdmission?.agents.map((a) => a.actorId)).toContain("team-ext-agent");
  });

  it("4. Prompt, template, wakeup, and SKILL.md crisp Page-vs-Artifact contract checks", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const tmp = makeTempDir("hq2-adopt-prompts-");
    const sysPrompts = loadAllSystemPrompts({ hq2Home: tmp });

    const agentPrompt = sysPrompts.find((p) => p.name === "agent-system-prompt")!.rawContent;
    expect(agentPrompt).toContain("Living Pages");
    expect(agentPrompt).toContain('page_apply({ threadId: "<threadId>", ... })');
    expect(agentPrompt).toContain("immutable review snapshots");
    expect(agentPrompt).toContain("unmaterialized");

    const wakeup = sysPrompts.find((p) => p.name === "board-wakeup")!.rawContent;
    expect(wakeup).toContain('page_apply({ threadId: "{{event.threadId}}", ... })');
    expect(wakeup).toContain("hq2 artifact publish --thread {{event.threadId}}");
    expect(wakeup).toContain("unmaterialized");

    const wakeupBatch = sysPrompts.find((p) => p.name === "board-wakeup-batch")!.rawContent;
    expect(wakeupBatch).toContain('page_apply({ threadId: "<id>", ... })');
    expect(wakeupBatch).toContain("hq2 artifact publish --thread <id>");
    expect(wakeupBatch).toContain("never mix threads");

    const jam = readFileSync(join(repoRoot, "templates", "jam.md"), "utf8");
    expect(jam.toLowerCase()).not.toContain("living artifact");
    expect(jam).toContain("Living Page");
    expect(jam).toContain('page_apply({ threadId: "<threadId>", ... })');
    expect(jam).toContain("immutable review snapshots");

    for (const tplName of ["delivery.md", "spotlight.md", "investigate.md", "red-team.md"]) {
      const text = readFileSync(join(repoRoot, "templates", tplName), "utf8");
      expect(text).toContain("Living Page");
      expect(text).toContain("immutable review snapshots");
    }

    const skill = buildHq2SkillMarkdown();
    expect(skill).not.toContain('"workspaceId": "ws1"');
    expect(skill).not.toContain('"teamId": "<team-id>"');
    expect(skill).toContain('"threadId": "<threadId>"');
    expect(skill).toContain("co-authored evolving work");
    expect(skill).toContain("immutable review snapshots");
    expect(skill).toContain("plain Board replies");
  });

  it("5. Local conversation thread binding & first-draft notice delivery stay strictly scoped to owning local conversation", async () => {
    const hq2Home = makeTempDir("hq2-adopt-local-");
    const teamL: Team = {
      id: "team-local",
      name: "team-local",
      boardChannel: "hq/team-local",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const localAgent = makeDaemonSession("s-local", "fable", {
      teamId: teamL.id,
      boardProfile: "team-local-fable",
    });
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, sessions: [localAgent], teams: [teamL], hosts: [] }),
      "utf8",
    );

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    const wsStore = (
      daemon as unknown as {
        workspaceStore: {
          appendLocalMessage: (convId: string, msg: Record<string, unknown>) => BoardMessage;
          getLocalMessages: (convId: string) => BoardMessage[];
        };
      }
    ).workspaceStore;
    const convId = `team:${teamL.id}`;
    const rootMsg = wsStore.appendLocalMessage(convId, {
      channel: teamL.boardChannel,
      text: "Local offline spec thread\nLet us co-edit here.",
      by: { name: "meir" },
    });

    await daemon.mcpServer.ensureStarted();
    const grant = daemon.mcpServer.issueTokenForSession(localAgent.id);

    const applyRes = await callMcpTool<PageApplyReceipt>(grant.url, grant.token, "page_apply", {
      threadId: rootMsg.id,
      opId: "op-local-first-1",
      ops: [{ key: "p1", op: "propose_block", block: { type: "paragraph", text: "Local draft." } }],
    });
    expect(applyRes.isError).toBe(false);

    const msgs = wsStore.getLocalMessages(convId);
    const notices = msgs.filter((m) => m.threadId === rootMsg.id && m.id !== rootMsg.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain(applyRes.parsed!.pageId);
    expect(notices[0]!.text.toLowerCase()).not.toContain("redeem");
    expect(notices[0]!.text.toLowerCase()).not.toContain("token=");
    expect(daemon.pageStore.listPendingFirstDraftNotices()).toHaveLength(0);

    // Passing a reply ID from the same local thread must canonicalize to the root thread's exact same Page
    const replyRead = await callMcpTool<PageReadResult>(grant.url, grant.token, "page_read", {
      threadId: notices[0]!.id,
    });
    expect(replyRead.isError).toBe(false);
    expect(replyRead.parsed!.pageId).toBe(applyRes.parsed!.pageId);
    expect(replyRead.parsed!.threadBinding?.threadId).toBe(rootMsg.id);
  });

  it("6. Crash between first-draft post and markPosted reconciles cleanly without duplicate notices (local & hosted Board)", async () => {
    const hq2Home = makeTempDir("hq2-adopt-crash-dedup-");
    const teamC: Team = {
      id: "team-crash",
      name: "team-crash",
      boardChannel: "hq/team-crash",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const agentC = makeDaemonSession("s-crash", "neon", {
      teamId: teamC.id,
      boardProfile: "team-crash-neon",
    });
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, sessions: [agentC], teams: [teamC], hosts: [] }),
      "utf8",
    );

    const daemon = new Hq2Daemon({
      hq2Home,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      tmux: makeFakeTmux(),
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());

    // (a) Local thread crash-between-post-and-mark
    const wsStore = (
      daemon as unknown as {
        workspaceStore: {
          appendLocalMessage: (convId: string, msg: Record<string, unknown>) => BoardMessage;
          getLocalMessages: (convId: string) => BoardMessage[];
        };
      }
    ).workspaceStore;
    const convId = `team:${teamC.id}`;
    const localRoot = wsStore.appendLocalMessage(convId, {
      channel: teamC.boardChannel,
      text: "Local crash test thread",
      by: { name: "meir" },
    });

    const actor = {
      actorId: agentC.boardProfile!,
      kind: "agent" as const,
      handle: agentC.boardProfile!,
      harness: agentC.harness,
    };
    const localBinding = await daemon.resolveCanonicalThreadBinding({ threadId: localRoot.id });
    const localReceipt = await daemon.pageStore.pageApply(actor, {
      threadBinding: localBinding,
      opId: "op-crash-local-1",
      ops: [{ key: "p1", op: "propose_block", block: { type: "paragraph", text: "Draft." } }],
    });
    expect(daemon.pageStore.listPendingFirstDraftNotices().map((n) => n.pageId)).toContain(
      localReceipt.pageId,
    );

    // Simulate crash right AFTER local message was appended, BEFORE markFirstDraftNoticePosted ran
    const preExistingLocal = wsStore.appendLocalMessage(convId, {
      channel: teamC.boardChannel,
      threadId: localRoot.id,
      parentId: localRoot.id,
      text: `Started Living Page "${localReceipt.pageId}" (${localReceipt.pageId}) — open draft in hq2.`,
      by: { name: agentC.boardProfile },
      labels: { hq2_page_id: localReceipt.pageId, hq2_page_notice: "first_draft" },
    });

    const deliveredLocal = await daemon.deliverPendingFirstDraftNotices();
    expect(deliveredLocal).toBe(1);
    const localNotices = wsStore
      .getLocalMessages(convId)
      .filter((m) => m.labels?.hq2_page_notice === "first_draft" && m.labels?.hq2_page_id === localReceipt.pageId);
    expect(localNotices).toHaveLength(1);
    expect(localNotices[0]!.id).toBe(preExistingLocal.id);
    expect(daemon.pageStore.listPendingFirstDraftNotices()).toHaveLength(0);

    // (b) Hosted Board thread crash-between-post-and-mark + Board reply-ID canonicalization
    const boardRootId = "msg_crash_board_1";
    const boardReplyId = "msg_crash_board_2";
    const boardNoticeId = "msg_crash_board_3";
    const boardReplies: BoardMessage[] = [];
    let replyCalls = 0;

    const fakeRouter = daemon.boardRouter as unknown as {
      getResolvedTarget: () => { configured: boolean; scope?: string; name?: string; cliFlags: string[]; env: NodeJS.ProcessEnv };
      getCachedMessage: (id: string) => BoardMessage | undefined;
      readThread: (id: string, opts?: { tail?: number }) => Promise<{ root: BoardMessage; replies: BoardMessage[] } | null>;
      replyToThread: (params: Record<string, unknown>) => Promise<BoardMessage>;
    };
    const boardRootMsg: BoardMessage = {
      id: boardRootId,
      channel: teamC.boardChannel,
      threadId: boardRootId,
      text: "Hosted crash test thread",
      createdAt: "2026-12-10T09:00:00Z",
      by: { name: "meir" },
    };
    const boardReplyMsg: BoardMessage = {
      id: boardReplyId,
      channel: teamC.boardChannel,
      threadId: boardRootId,
      parentId: boardRootId,
      text: "A reply inside the thread",
      createdAt: "2026-12-10T09:01:00Z",
      by: { name: "meir" },
    };
    fakeRouter.getResolvedTarget = () => ({ configured: true, cliFlags: [], env: process.env });
    fakeRouter.getCachedMessage = (id: string) =>
      id === boardRootId ? boardRootMsg : id === boardReplyId ? boardReplyMsg : undefined;
    fakeRouter.readThread = async (id: string) =>
      id === boardRootId || id === boardReplyId ? { root: boardRootMsg, replies: [...boardReplies] } : null;
    fakeRouter.replyToThread = async () => {
      replyCalls += 1;
      throw new Error("Should not call replyToThread when labeled notice already exists on Board");
    };

    // Passing reply ID resolves canonical binding to root thread ID
    const canonicalFromReply = await daemon.resolveCanonicalThreadBinding({ threadId: boardReplyId });
    expect(canonicalFromReply.threadId).toBe(boardRootId);
    expect(canonicalFromReply.source).toBe(teamC.boardChannel);
    expect(canonicalFromReply.teamId).toBe(teamC.id);

    const boardReceipt = await daemon.pageStore.pageApply(actor, {
      threadBinding: canonicalFromReply,
      opId: "op-crash-board-1",
      ops: [{ key: "p1", op: "propose_block", block: { type: "paragraph", text: "Hosted draft." } }],
    });
    expect(daemon.pageStore.listPendingFirstDraftNotices().map((n) => n.pageId)).toContain(
      boardReceipt.pageId,
    );

    // Simulate crash right AFTER Board reply landed, BEFORE markFirstDraftNoticePosted ran
    boardReplies.push({
      id: boardNoticeId,
      channel: teamC.boardChannel,
      threadId: boardRootId,
      parentId: boardRootId,
      text: `Started Living Page "${boardReceipt.pageId}" (${boardReceipt.pageId}) — open draft in hq2.`,
      createdAt: "2026-12-10T09:02:00Z",
      by: { name: agentC.boardProfile },
      labels: { hq2_page_id: boardReceipt.pageId, hq2_page_notice: "first_draft" },
    });

    const deliveredBoard = await daemon.deliverPendingFirstDraftNotices();
    expect(deliveredBoard).toBe(1);
    expect(replyCalls).toBe(0);
    expect(daemon.pageStore.listPendingFirstDraftNotices()).toHaveLength(0);
  });

  it("7. A88@1 regressions: cold hosted reply root canonicalization, named workspace standing admission, and remote CLI --thread parity & access control", async () => {
    const hq2Home = makeTempDir("hq2-adopt-a88-");
    const now = "2026-12-10T10:00:00Z";
    const teamW: Team = {
      id: "writers",
      name: "writers",
      boardChannel: "hq/writers",
      createdAt: now,
    };
    const writerAgent = makeDaemonSession("s-writers-1", "first", {
      teamId: teamW.id,
      boardProfile: "writers-first",
    });
    mkdirSync(hq2Home, { recursive: true });
    writeFileSync(
      join(hq2Home, "state.json"),
      JSON.stringify({ version: 1, teams: [teamW], sessions: [writerAgent], hosts: [] }),
      "utf8",
    );

    const rootId = "msg_11111111-2222-4333-a444-555555555555_1";
    const replyId = "msg_11111111-2222-4333-a444-555555555555_2";
    const rootMsg = { id: rootId, channel: teamW.boardChannel, text: "Talk outline", createdAt: now };
    const replyMsg = {
      id: replyId,
      channel: teamW.boardChannel,
      text: "Please add a closing slide.",
      re: rootId,
      replyTo: rootId,
      createdAt: now,
    };
    const posted: Array<Record<string, unknown>> = [];
    const boardConfig = { url: "https://board.invalid" };
    const router = new BoardRouter({
      cwd: hq2Home,
      boardConfig,
      useDirectHttp: false,
      runner: async (_cmd, args) => {
        if (args[1] === "read") {
          return { stdout: JSON.stringify({ message: rootMsg, replies: [replyMsg, ...posted] }), stderr: "" };
        }
        if (args[1] === "reply") {
          const labels = Object.fromEntries(
            args.flatMap((a, i) => (a === "--label" ? [args[i + 1]!.split("=")] : [])),
          );
          const msg = {
            id: rootId.replace(/_1$/, `_${3 + posted.length}`),
            text: args[3],
            re: rootId,
            channel: teamW.boardChannel,
            labels,
            createdAt: now,
          };
          posted.push(msg);
          return { stdout: JSON.stringify({ message: msg }), stderr: "" };
        }
        return { stdout: "[]", stderr: "" };
      },
    });

    // Pre-existing standing admission in custom named workspace "editorial" + pre-existing bound Page
    const seedStore = new PageAuthorityStore({ dataDir: join(hq2Home, "pages") });
    seedStore.setStandingTeamAdmission({
      teamId: teamW.id,
      workspaceId: "editorial",
      designatedHumanOwner: MEIR,
      humanMembers: [{ ...MEIR, role: "editor" }],
      agents: [
        {
          actorId: writerAgent.boardProfile!,
          handle: "first",
          harness: "codex",
          supportsIsolation: true,
        },
      ],
      grantedBy: MEIR.actorId,
      grantedAt: now,
    });
    const customBind = {
      workspaceId: "editorial",
      source: teamW.boardChannel,
      teamId: teamW.id,
      threadId: rootId,
      threadTitle: "Talk outline",
    };
    const preexisting = await seedStore.materializeThreadPage(MEIR, customBind);

    const daemon = new Hq2Daemon({
      hq2Home,
      boardRouter: router,
      tmux: makeFakeTmux(),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    await daemon.start({ listenSocket: false });
    cleanups.push(() => daemon.shutdown());
    router.setConfig(boardConfig, hq2Home);

    await daemon.mcpServer.ensureStarted();
    const grant = daemon.mcpServer.issueTokenForSession(writerAgent.id);

    // Cold hosted reply lookup must canonicalize to rootId AND derive workspace "editorial" -> same Page!
    const input = {
      opId: "a88-write-1",
      ops: [{ key: "p", op: "propose_block", block: { type: "paragraph", text: "First draft." } }],
    };
    const appliedFromReply = await callMcpTool<PageApplyReceipt>(grant.url, grant.token, "page_apply", {
      threadId: replyId,
      ...input,
    });
    expect(appliedFromReply.isError).toBe(false);
    expect(appliedFromReply.parsed!.pageId).toBe(preexisting.pageId);

    // Replaying same opId with rootId must deduplicate to the same Page & 1 single notice
    const replayFromRoot = await callMcpTool<PageApplyReceipt>(grant.url, grant.token, "page_apply", {
      threadId: rootId,
      ...input,
    });
    expect(replayFromRoot.isError).toBe(false);
    expect(replayFromRoot.parsed!.pageId).toBe(preexisting.pageId);
    expect(replayFromRoot.parsed!.deduplicated).toBe(true);
    expect(posted).toHaveLength(1);

    // Authenticated remote standalone PageAuthorityServer CLI --thread parity + unauthorized 403 refusal
    const remoteServer = new PageAuthorityServer({ store: daemon.pageStore });
    const { url } = await remoteServer.start();
    cleanups.push(() => remoteServer.close());

    const envMeir = { HQ2_PAGE_URL: url, HQ2_PAGE_TOKEN: remoteServer.issueSessionToken(MEIR) };
    let readOut = "";
    await runPageCli(["read", "--thread", rootId], {
      env: envMeir,
      stdinText: async () => "",
      stdout: (s) => {
        readOut += s;
      },
    });
    expect(JSON.parse(readOut).pageId).toBe(preexisting.pageId);

    let applyOut = "";
    await runPageCli(["apply", "--thread", rootId, "--json-stdin"], {
      env: envMeir,
      stdinText: async () =>
        JSON.stringify({
          opId: "a88-remote-apply-1",
          ops: [{ key: "p2", op: "propose_block", block: { type: "paragraph", text: "Remote draft." } }],
        }),
      stdout: (s) => {
        applyOut += s;
      },
    });
    expect(JSON.parse(applyOut).pageId).toBe(preexisting.pageId);

    let runOut = "";
    await runPageCli(["run", "--thread", rootId, "--json-stdin"], {
      env: envMeir,
      stdinText: async () => JSON.stringify({ opId: "a88-remote-run-1", code: "return 42" }),
      stdout: (s) => {
        runOut += s;
      },
    });
    expect(JSON.parse(runOut).result).toBe(42);

    // Unadmitted actor must be refused (403), never bypassing admission via --thread
    const outsider: PageActor = { actorId: "human:outsider", kind: "human", handle: "outsider" };
    const envOutsider = { HQ2_PAGE_URL: url, HQ2_PAGE_TOKEN: remoteServer.issueSessionToken(outsider) };
    await expect(
      runPageCli(["read", "--thread", rootId], {
        env: envOutsider,
        stdinText: async () => "",
        stdout: () => {},
      }),
    ).rejects.toThrow(/403|access|forbidden/i);
  });
});
