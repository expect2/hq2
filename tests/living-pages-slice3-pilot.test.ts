import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { runPageCli } from "../src/cli/page.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import type { TmuxController } from "../src/daemon/tmux.js";
import {
  PageAuthorityError,
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
  type PageApplyReceipt,
  type PageReadResult,
  type PageRunResult,
  type TableBlock,
  type TableData,
  type TableRow,
} from "../src/pages/index.js";
import {
  buildSpreadsheetPastePlan,
  buildVersionedPasteUndoPatch,
  computePageDirtyState,
  computePersonalTableRowOrder,
  formatProposalCellTarget,
  parseSpreadsheetPaste,
} from "../src/pages/web/table-helpers.js";
import { applyBrowserYjsTableCellEdit } from "../src/pages/web/yjs-cell.js";
import type { AgentSession, Team } from "../src/shared/protocol.js";

const ADA: PageActor = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const BEN: PageActor = { actorId: "human:ben", kind: "human", handle: "ben", displayName: "Ben" };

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
    desiredState: "running",
    status: "completed",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: "2026-12-09T10:00:00Z",
    lastActivityAt: "2026-12-09T10:00:00Z",
    ...overrides,
  };
}

interface McpCallMetrics {
  roundTrips: number;
  requestBytes: number;
  responseBytes: number;
}

async function callMcpTool<T>(
  url: string,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
  metrics?: McpCallMetrics,
): Promise<{ status: number; isError: boolean; text: string; parsed?: T }> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  });
  if (metrics) {
    metrics.roundTrips += 1;
    metrics.requestBytes += Buffer.byteLength(body, "utf8");
  }
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body,
  });
  const raw = await resp.text();
  if (metrics) {
    metrics.responseBytes += Buffer.byteLength(raw, "utf8");
  }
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
    // plain text error or message
  }
  return {
    status: resp.status,
    isError: Boolean(rpc.result?.isError),
    text,
    parsed,
  };
}

async function redeemBrowserCookie(redeemUrl: string): Promise<{ cookieHeader: string; location: string }> {
  const res = await fetch(redeemUrl, { redirect: "manual" });
  expect(res.status).toBe(302);
  const location = res.headers.get("location") ?? "";
  expect(location).not.toContain("token=");
  expect(location).not.toContain("code=");
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("hq2_page_session=");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Lax");
  const cookieHeader = setCookie.split(";")[0]!;
  return { cookieHeader, location };
}

async function openAuthenticatedWs(
  wsUrl: string,
  origin: string,
  cookieHeader: string,
): Promise<{
  ws: WebSocket;
  syncInit: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl, {
      headers: { Cookie: cookieHeader, Origin: origin },
    });
    const messages: Array<Record<string, unknown>> = [];
    let resolved = false;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      messages.push(msg);
      if (!resolved && msg.type === "sync_init") {
        resolved = true;
        resolvePromise({ ws, syncInit: msg, messages });
      }
    });
    ws.once("error", (err) => {
      if (!resolved) rejectPromise(err);
    });
  });
}

async function waitFor<T>(
  predicate: () => T | undefined | false | null,
  timeoutMs = 5_000,
  label = "condition",
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function buildTwentyRowTableData(tableId = "tbl-pilot", authorId = ADA.actorId): TableData {
  const rows: Record<string, TableRow> = {};
  const rowOrder: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const rid = `row_${String(i).padStart(2, "0")}`;
    rowOrder.push(rid);
    rows[rid] = {
      rowId: rid,
      cells: {
        item: { value: `Check ${i}`, version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: authorId },
        status: {
          value: i % 2 === 0 ? "unresolved" : "resolved",
          version: 1,
          updatedAt: "2026-12-09T10:00:00Z",
          updatedBy: authorId,
        },
        evidence: { value: "", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: authorId },
      },
      createdAt: "2026-12-09T10:00:00Z",
      createdBy: authorId,
      updatedAt: "2026-12-09T10:00:00Z",
      updatedBy: authorId,
    };
  }
  return {
    tableId,
    title: "Pilot Launch Matrix",
    columns: [
      { colId: "item", name: "Item", type: "text" },
      { colId: "status", name: "Status", type: "status", options: ["unresolved", "resolved", "verified", "blocked"] },
      { colId: "evidence", name: "Evidence", type: "text" },
    ],
    rows,
    rowOrder,
  };
}

describe("Living Pages Slice 3 — E2E Two-Human / Two-Harness Pilot Gates", () => {
  it("Gate A — Two Humans (Ada & Ben) + Two Harnesses (MCP page_run + CLI page apply): prose/table paste, Ask bridge wake with zero Board leakage, per-item conflict preservation, peer Ask & full convergence", async () => {
    const hq2Home = makeTempDir("hq2-s3-gate-a-");
    const boardRouter = new BoardRouter({});
    const boardPostSpy = vi.spyOn(boardRouter, "postMessage").mockResolvedValue({} as never);
    const boardReplySpy = vi.spyOn(boardRouter, "replyToThread").mockResolvedValue({} as never);

    const daemon = new Hq2Daemon({
      hq2Home,
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const team: Team = {
      id: "team-pilot",
      name: "pilot",
      repoRoot: "/repo/pilot",
      boardChannel: "pilot",
      createdAt: "2026-12-09T10:00:00Z",
    };
    const agent1 = makeDaemonSession("sess-atlas", "atlas", {
      teamId: team.id,
      harness: "claude",
      boardProfile: "atlas",
      runtimeMode: "protocol",
    });
    const agent2 = makeDaemonSession("sess-bravo", "bravo", {
      teamId: team.id,
      harness: "codex",
      boardProfile: "bravo",
      runtimeMode: "protocol",
    });

    const daemonInternal = daemon as unknown as {
      state: { sessions: AgentSession[]; teams: Team[] };
      sendInputToSession: (
        sessionId: string,
        text: string,
        opts?: unknown,
      ) => Promise<{ delivered: boolean; queued: boolean; steered: boolean; rejected?: boolean; error?: string }>;
    };
    daemonInternal.state.teams.push(team);
    daemonInternal.state.sessions.push(agent1, agent2);

    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    vi.spyOn(daemonInternal, "sendInputToSession").mockImplementation(async (sessionId, prompt) => {
      deliveredPrompts.push({ sessionId, prompt });
      return { delivered: true, queued: false, steered: false };
    });

    // Start real Hq2McpServer (loopback HTTP) and issue token for Agent 1
    await daemon.mcpServer.ensureStarted();
    const agent1McpGrant = daemon.mcpServer.issueTokenForSession(agent1.id);

    // Start real PageAuthorityServer on daemon's PageAuthorityStore
    const pageServer = new PageAuthorityServer({
      store: daemon.pageStore,
      onDispatchIntents: (intents) => {
        void daemon.pageAskBridge.handleDispatchIntents(intents).catch(() => {});
      },
    });
    const bound = await pageServer.start();
    cleanups.push(() => pageServer.close());

    // Configure standing team admission (Ada owner, Ben editor, Atlas & Bravo admitted agents)
    daemon.pageStore.setStandingTeamAdmission({
      teamId: team.id,
      workspaceId: "ws-pilot",
      designatedHumanOwner: { actorId: ADA.actorId, handle: ADA.handle, displayName: ADA.displayName },
      humanMembers: [
        { actorId: ADA.actorId, handle: ADA.handle, displayName: ADA.displayName, role: "editor" },
        { actorId: BEN.actorId, handle: BEN.handle, displayName: BEN.displayName, role: "editor" },
      ],
      agents: [
        { actorId: "atlas", handle: "atlas", displayName: "Atlas", harness: "claude", supportsIsolation: true },
        { actorId: "bravo", handle: "bravo", displayName: "Bravo", harness: "codex", supportsIsolation: true },
      ],
      grantedBy: ADA.actorId,
      grantedAt: "2026-12-09T10:00:00Z",
    });

    // Materialize 1:1 Thread Page with initial intro paragraph + empty seed table
    const threadBinding = {
      workspaceId: "ws-pilot",
      source: "board",
      threadId: "thr-pilot-01",
      teamId: team.id,
      threadTitle: "Pilot Release Checklist",
    };
    const mat = await daemon.pageStore.materializeThreadPage(ADA, threadBinding);
    const pageId = mat.pageId;
    await daemon.pageStore.humanMutateBlocks(ADA, {
      pageId,
      addBlocks: [
        { block: { blockId: "blk-intro", type: "paragraph", text: "Initial pilot scope." } },
        {
          block: {
            blockId: "blk-tbl",
            type: "table",
            table: {
              tableId: "tbl-pilot",
              title: "Pilot Launch Matrix",
              columns: [
                { colId: "item", name: "Item", type: "text" },
                { colId: "status", name: "Status", type: "status", options: ["unresolved", "resolved", "verified", "blocked"] },
                { colId: "evidence", name: "Evidence", type: "text" },
              ],
              rows: {},
              rowOrder: [],
            },
          },
        },
      ],
    });

    // 1. Authenticate Ada & Ben via single-use redeem codes (HttpOnly; SameSite=Lax cookie, zero ?token=)
    const adaRedeemUrl = pageServer.mintBrowserRedeemUrl(ADA, pageId)!;
    const benRedeemUrl = pageServer.mintBrowserRedeemUrl(BEN, pageId)!;
    const adaSession = await redeemBrowserCookie(adaRedeemUrl);
    const benSession = await redeemBrowserCookie(benRedeemUrl);
    expect(adaSession.location).toBe(`/p/${pageId}`);
    expect(benSession.location).toBe(`/p/${pageId}`);

    const adaWsConn = await openAuthenticatedWs(
      `${bound.wsUrl}/ws/pages/${pageId}`,
      bound.url,
      adaSession.cookieHeader,
    );
    const benWsConn = await openAuthenticatedWs(
      `${bound.wsUrl}/ws/pages/${pageId}`,
      bound.url,
      benSession.cookieHeader,
    );
    cleanups.push(() => {
      adaWsConn.ws.close();
      benWsConn.ws.close();
    });

    // 2. Ada & Ben edit prose collaboratively via Yjs updates + Ada pastes a 20-row structured table
    const adaYDoc = new Y.Doc();
    Y.applyUpdate(adaYDoc, new Uint8Array(Buffer.from(String(adaWsConn.syncInit.yjsUpdateBase64), "base64")));
    const benYDoc = new Y.Doc();
    Y.applyUpdate(benYDoc, new Uint8Array(Buffer.from(String(benWsConn.syncInit.yjsUpdateBase64), "base64")));

    const adaUpdatePromise = new Promise<Uint8Array>((resolveUpdate) => {
      adaYDoc.once("update", (u: Uint8Array) => resolveUpdate(u));
    });
    const adaFrag = adaYDoc.getXmlFragment("default");
    const introEl = new Y.XmlElement("paragraph");
    introEl.setAttribute("blockId", "blk-intro");
    const introText = new Y.XmlText("Pilot scope reviewed by Ada and Ben.");
    introEl.insert(0, [introText]);
    adaYDoc.transact(() => {
      if (adaFrag.length > 0) adaFrag.delete(0, 1);
      adaFrag.insert(0, [introEl]);
    });
    const adaUpdate = await adaUpdatePromise;
    adaWsConn.ws.send(
      JSON.stringify({
        type: "yjs_update",
        updateBase64: Buffer.from(adaUpdate).toString("base64"),
        baseDocGeneration: Number(adaWsConn.syncInit.docGeneration),
        clientUpdateId: "ada-prose-1",
      }),
    );

    const benBroadcast = await waitFor(
      () => benWsConn.messages.find((m) => m.type === "yjs_broadcast"),
      5_000,
      "Ben receiving Ada's prose update over WS",
    );
    Y.applyUpdate(
      benYDoc,
      new Uint8Array(Buffer.from(String(benBroadcast.updateBase64), "base64")),
    );
    expect(benYDoc.getXmlFragment("default").toString()).toContain("Pilot scope reviewed by Ada and Ben.");

    // Build 20-row TSV spreadsheet paste & apply via cookie-authenticated HTTP batch endpoint
    const tsvLines: string[] = [];
    for (let i = 1; i <= 20; i++) {
      tsvLines.push(`Check ${i}\t${i % 2 === 0 ? "unresolved" : "resolved"}\t`);
    }
    const matrix = parseSpreadsheetPaste(tsvLines.join("\n"));
    expect(matrix).toHaveLength(20);
    const snapBeforePaste = (await (
      await fetch(`${bound.url}/api/pages/${pageId}`, {
        headers: { Cookie: adaSession.cookieHeader },
      })
    ).json()) as PageReadResult;
    const emptyTbl = (snapBeforePaste.blocks.find((b) => b.type === "table") as TableBlock).table;
    const pastePlan = buildSpreadsheetPastePlan(
      emptyTbl,
      0,
      0,
      matrix,
      (idx) => `row_${String(idx + 1).padStart(2, "0")}`,
    );
    expect(pastePlan.rowsToAddCount).toBe(20);

    const pasteResp = await fetch(`${bound.url}/api/pages/${pageId}/tables/tbl-pilot/batch`, {
      method: "POST",
      headers: {
        Cookie: adaSession.cookieHeader,
        Origin: bound.url,
        "X-HQ2-Page-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(pastePlan.applyPatch),
    });
    expect(pasteResp.status).toBe(200);

    // Verify Ben sees all 20 rows immediately
    const benAfterPaste = (await (
      await fetch(`${bound.url}/api/pages/${pageId}`, {
        headers: { Cookie: benSession.cookieHeader },
      })
    ).json()) as PageReadResult;
    const benTable = (benAfterPaste.blocks.find((b) => b.type === "table") as TableBlock).table;
    expect(benTable.rowOrder).toHaveLength(20);
    expect(benTable.rows["row_02"]!.cells["status"]!.value).toBe("unresolved");

    // 3. Ada selects 6 unresolved rows and submits an Ask to Agent 1 (atlas),
    //    while Ben concurrently edits row_02's status to "blocked"!
    const targetRowIds = ["row_02", "row_04", "row_06", "row_08", "row_10", "row_12"];
    const askResp = await fetch(`${bound.url}/api/pages/${pageId}/asks`, {
      method: "POST",
      headers: {
        Cookie: adaSession.cookieHeader,
        Origin: bound.url,
        "X-HQ2-Page-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recipientIds: ["atlas"],
        instruction: "Verify selected rows and hand off evidence check to bravo",
        tableId: "tbl-pilot",
        targetRowIds,
      }),
    });
    expect(askResp.status).toBe(201);
    const askReceipt = (await askResp.json()) as PageApplyReceipt;
    expect(askReceipt.ok).toBe(true);
    expect(askReceipt.dispatchIntents).toHaveLength(1);
    const atlasIntent = askReceipt.dispatchIntents[0]!;

    // Wait for PageAskBridge to wake Agent 1 with pre-seeded prompt
    const atlasWake = await waitFor(
      () => deliveredPrompts.find((p) => p.sessionId === agent1.id),
      5_000,
      "PageAskBridge wake for Agent 1 (atlas)",
    );
    expect(atlasWake.prompt).toContain(pageId);
    expect(atlasWake.prompt).toContain("tbl-pilot");
    expect(atlasWake.prompt).toContain(atlasIntent.askId);
    expect(atlasWake.prompt).toContain(atlasIntent.taskId);
    expect(atlasWake.prompt).toContain(atlasIntent.attemptId);
    for (const rid of targetRowIds) {
      expect(atlasWake.prompt).toContain(rid);
    }
    expect(atlasWake.prompt).toContain("@v1");
    expect(atlasWake.prompt).toContain("NEVER post routine Page edits");
    expect(boardPostSpy).not.toHaveBeenCalled();
    expect(boardReplySpy).not.toHaveBeenCalled();

    // Ben concurrently edits row_02.status -> "blocked" BEFORE Agent 1 commits!
    const benEditResp = await fetch(`${bound.url}/api/pages/${pageId}/tables/tbl-pilot/cells`, {
      method: "POST",
      headers: {
        Cookie: benSession.cookieHeader,
        Origin: bound.url,
        "X-HQ2-Page-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        rowId: "row_02",
        colId: "status",
        value: "blocked",
      }),
    });
    expect(benEditResp.status).toBe(200);

    // 4. Agent 1 executes ONE Level 2 Code Mode (`page_run`) call over Hq2McpServer!
    //    Reads the table, uses the stale expectedValue/expectedVersion for row_02 (from Ask time)
    //    and current values for the other 5 rows, stages propose_edit (with answerFor) + ask_peer to bravo,
    //    and commits atomically in 1 round trip!
    const mcpMetrics: McpCallMetrics = { roundTrips: 0, requestBytes: 0, responseBytes: 0 };
    const codeModeRes = await callMcpTool<PageRunResult>(
      agent1McpGrant.url,
      agent1McpGrant.token,
      "page_run",
      {
        pageId,
        opId: "atlas-cm-pilot-1",
        input: {
          tableId: "tbl-pilot",
          targetRowIds,
          answerFor: {
            askId: atlasIntent.askId,
            taskId: atlasIntent.taskId,
            attemptId: atlasIntent.attemptId,
          },
        },
        code: `
          const tblRes = await page.readTable(input.tableId, { rowIds: input.targetRowIds });
          const cells = [];
          for (const rowId of input.targetRowIds) {
            const row = tblRes.table.rows[rowId];
            if (!row) continue;
            // For row_02, deliberately assert the pre-concurrent value/version captured when Ask arrived
            // so authority conflict detection preserves Ben's concurrent edit cleanly.
            const isRow02 = rowId === "row_02";
            const statusCell = row.cells.status;
            const evCell = row.cells.evidence;
            cells.push({
              rowId,
              colId: "status",
              expectedValue: isRow02 ? "unresolved" : statusCell.value,
              expectedType: "status",
              expectedVersion: isRow02 ? 1 : statusCell.version,
              proposedValue: "verified",
              rationale: "Atlas verified via Code Mode",
            });
            cells.push({
              rowId,
              colId: "evidence",
              expectedValue: evCell.value,
              expectedType: "text",
              expectedVersion: evCell.version,
              proposedValue: "verified-by-atlas:" + rowId,
              rationale: "Evidence recorded",
            });
          }
          await page.apply([
            {
              op: "propose_edit",
              key: "verify_rows",
              tableId: input.tableId,
              cells,
              rationale: "Verify 6 selected pilot rows",
              answerFor: input.answerFor,
            },
            {
              op: "ask_peer",
              key: "peer_bravo",
              dependsOn: ["verify_rows"],
              refOpKey: "verify_rows",
              recipientIds: ["bravo"],
              tableId: input.tableId,
              targetRowIds: ["row_04", "row_06"],
              instruction: "Bravo: confirm evidence notes on verified rows via CLI fallback",
            },
          ]);
          return { scanned: input.targetRowIds.length, stagedCells: cells.length };
        `,
      },
      mcpMetrics,
    );

    expect(mcpMetrics.roundTrips).toBe(1);
    expect(codeModeRes.status).toBe(200);
    expect(codeModeRes.isError).toBe(false);
    expect(codeModeRes.parsed?.ok).toBe(true);
    expect(codeModeRes.parsed?.applyReceipt?.ok).toBe(true);

    const editOutcome = codeModeRes.parsed!.applyReceipt!.results.find((i) => i.key === "verify_rows")!;
    expect(editOutcome.status).toBe("delivered");
    expect(editOutcome.proposalId).toBeTruthy();
    const row02StatusOutcome = editOutcome.cellOutcomes!.find(
      (c) => c.rowId === "row_02" && c.colId === "status",
    )!;
    expect(row02StatusOutcome.status).toBe("stale_target");
    expect(row02StatusOutcome.currentValue).toBe("blocked");
    const row04StatusOutcome = editOutcome.cellOutcomes!.find(
      (c) => c.rowId === "row_04" && c.colId === "status",
    )!;
    expect(row04StatusOutcome.status).toBe("delivered");

    const peerAskOutcome = codeModeRes.parsed!.applyReceipt!.results.find((i) => i.key === "peer_bravo")!;
    expect(peerAskOutcome.status).toBe("delivered");
    expect(peerAskOutcome.askId).toBeTruthy();

    // Agent 1's Ask task is now answered; Agent 2 (bravo) receives peer Ask wake with zero Board leakage!
    const bravoWake = await waitFor(
      () => deliveredPrompts.find((p) => p.sessionId === agent2.id),
      5_000,
      "PageAskBridge wake for Agent 2 (bravo)",
    );
    expect(bravoWake.prompt).toContain(peerAskOutcome.askId!);
    expect(bravoWake.prompt).toContain("row_04");
    expect(bravoWake.prompt).toContain("row_06");
    expect(boardPostSpy).not.toHaveBeenCalled();
    expect(boardReplySpy).not.toHaveBeenCalled();

    const bravoIntent = codeModeRes.parsed!.applyReceipt!.dispatchIntents.find(
      (d) => d.recipientId === "bravo",
    )!;
    expect(bravoIntent).toBeTruthy();

    // 5. Agent 2 answers the peer Ask via the CLI fallback `runPageCli(["apply", "--json-stdin"])`!
    const cliStdout: string[] = [];
    await runPageCli(["apply", "--json-stdin"], {
      env: { ...process.env, HQ2_SESSION_ID: agent2.id },
      stdinText: async () =>
        JSON.stringify({
          pageId,
          opId: "bravo-cli-answer-1",
          ops: [
            {
              op: "comment",
              key: "bravo_confirm",
              rowId: "row_04",
              quotedText: "Check 4",
              text: "Bravo confirmed evidence via CLI fallback.",
              answerFor: {
                askId: bravoIntent.askId,
                taskId: bravoIntent.taskId,
                attemptId: bravoIntent.attemptId,
              },
            },
          ],
        }),
      stdout: (line) => cliStdout.push(line),
      client: {
        call: <T>(method: string, params?: Record<string, unknown>) =>
          daemon.handleRpcRequest(method, params) as Promise<T>,
      },
    });
    const bravoReceipt = JSON.parse(cliStdout.join("\n")) as PageApplyReceipt;
    expect(bravoReceipt.ok).toBe(true);
    expect(bravoReceipt.results[0]!.status).toBe("delivered");

    // Verify both Ask tasks are answered
    const snapBeforeAccept = daemon.pageStore.pageRead(ADA, {
      pageId,
      includeProposals: true,
      includeAsks: true,
      includeComments: true,
    });
    expect(snapBeforeAccept.tasks!.find((t) => t.taskId === atlasIntent.taskId)!.status).toBe("answered");
    expect(snapBeforeAccept.tasks!.find((t) => t.taskId === bravoIntent.taskId)!.status).toBe("answered");

    // 6. Ada accepts Agent 1's proposal -> unconflicted rows apply, Ben's row_02="blocked" stays preserved!
    const decideResp = await fetch(
      `${bound.url}/api/pages/${pageId}/proposals/${encodeURIComponent(editOutcome.proposalId!)}/decide`,
      {
        method: "POST",
        headers: {
          Cookie: adaSession.cookieHeader,
          Origin: bound.url,
          "X-HQ2-Page-Request": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          decision: "keep",
          decisionOpId: "ada-keep-pilot-1",
        }),
      },
    );
    expect(decideResp.status).toBe(200);

    // 7. Verify exact convergence across Ada, Ben, reopened store, MCP Agent 1, CLI Agent 2, and exportMarkdown!
    const adaFinal = (await (
      await fetch(`${bound.url}/api/pages/${pageId}`, { headers: { Cookie: adaSession.cookieHeader } })
    ).json()) as PageReadResult;
    const benFinal = (await (
      await fetch(`${bound.url}/api/pages/${pageId}`, { headers: { Cookie: benSession.cookieHeader } })
    ).json()) as PageReadResult;

    const reopenedStore = new PageAuthorityStore({ dataDir: daemon.pageStore.dataDir });
    const reopenedFinal = reopenedStore.pageRead(ADA, { pageId });

    const atlasRead = await callMcpTool<PageReadResult>(
      agent1McpGrant.url,
      agent1McpGrant.token,
      "page_read",
      { pageId },
    );
    expect(atlasRead.isError).toBe(false);

    const bravoReadOut: string[] = [];
    await runPageCli(["read", pageId], {
      env: { ...process.env, HQ2_SESSION_ID: agent2.id },
      stdout: (line) => bravoReadOut.push(line),
      client: {
        call: <T>(method: string, params?: Record<string, unknown>) =>
          daemon.handleRpcRequest(method, params) as Promise<T>,
      },
    });
    const bravoRead = JSON.parse(bravoReadOut.join("\n")) as PageReadResult;

    const extractTableSnapshot = (snap: PageReadResult) => {
      const tbl = (snap.blocks.find((b) => b.type === "table") as TableBlock).table;
      return {
        seq: snap.seq,
        rowOrder: tbl.rowOrder,
        cells: Object.fromEntries(
          tbl.rowOrder.map((rid) => [
            rid,
            {
              item: tbl.rows[rid]!.cells.item?.value,
              status: tbl.rows[rid]!.cells.status?.value,
              evidence: tbl.rows[rid]!.cells.evidence?.value,
            },
          ]),
        ),
      };
    };

    const adaTblSnap = extractTableSnapshot(adaFinal);
    expect(adaTblSnap.cells["row_02"]!.status).toBe("blocked"); // Ben's concurrent edit preserved!
    expect(adaTblSnap.cells["row_04"]!.status).toBe("verified");
    expect(adaTblSnap.cells["row_04"]!.evidence).toBe("verified-by-atlas:row_04");
    expect(adaTblSnap.cells["row_12"]!.status).toBe("verified");
    expect(adaTblSnap.cells["row_01"]!.status).toBe("resolved"); // untouched row preserved

    expect(extractTableSnapshot(benFinal)).toEqual(adaTblSnap);
    expect(extractTableSnapshot(reopenedFinal)).toEqual(adaTblSnap);
    expect(extractTableSnapshot(atlasRead.parsed!)).toEqual(adaTblSnap);
    expect(extractTableSnapshot(bravoRead)).toEqual(adaTblSnap);

    const exportResp = await fetch(`${bound.url}/api/pages/${pageId}/export/markdown`, {
      headers: { Cookie: adaSession.cookieHeader },
    });
    expect(exportResp.status).toBe(200);
    const { markdown } = (await exportResp.json()) as { markdown: string };
    expect(markdown).toContain("Pilot scope reviewed by Ada and Ben.");
    expect(markdown).toContain("blocked");
    expect(markdown).toContain("verified-by-atlas:row_04");
    expect(markdown).toContain("verified-by-atlas:row_12");

    // Zero Board leakage across the entire multi-human, multi-harness workflow!
    expect(boardPostSpy).not.toHaveBeenCalled();
    expect(boardReplySpy).not.toHaveBeenCalled();
  });

  it("Gate B — Mid-Session Revocation (Ben WS 4403 + HTTP/WS refusal; Agent 1 MCP + CLI refusal) & Ephemeral Work Helper Isolation", async () => {
    const hq2Home = makeTempDir("hq2-s3-gate-b-");
    const daemon = new Hq2Daemon({
      hq2Home,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const agent1 = makeDaemonSession("sess-agent1", "atlas", {
      harness: "claude",
      boardProfile: "atlas",
      teamId: "team-b",
    });
    const workHelper = makeDaemonSession("sess-work-1", "work-helper", {
      kind: "work",
      harness: "claude",
      boardProfile: "work-helper",
      teamId: "team-b",
    });
    const daemonInternal = daemon as unknown as {
      state: { sessions: AgentSession[]; teams: Team[] };
    };
    daemonInternal.state.sessions.push(agent1, workHelper);

    await daemon.mcpServer.ensureStarted();
    const agent1Grant = daemon.mcpServer.issueTokenForSession(agent1.id);
    expect(() => daemon.mcpServer.issueTokenForSession(workHelper.id)).toThrow(/ephemeral work/i);

    const pageServer = new PageAuthorityServer({ store: daemon.pageStore });
    const bound = await pageServer.start();
    cleanups.push(() => pageServer.close());

    daemon.pageStore.setStandingTeamAdmission({
      teamId: "team-b",
      workspaceId: "ws-b",
      designatedHumanOwner: { actorId: ADA.actorId, handle: ADA.handle },
      humanMembers: [
        { actorId: ADA.actorId, handle: ADA.handle, role: "editor" },
        { actorId: BEN.actorId, handle: BEN.handle, role: "editor" },
      ],
      agents: [{ actorId: "atlas", handle: "atlas", harness: "claude", supportsIsolation: true }],
      grantedBy: ADA.actorId,
      grantedAt: "2026-12-09T10:00:00Z",
    });

    const page = await daemon.pageStore.materializeThreadPage(ADA, {
      workspaceId: "ws-b",
      source: "board",
      threadId: "thr-revoke-1",
      teamId: "team-b",
      threadTitle: "Revocation Gate Page",
    });
    const pageId = page.pageId;
    await daemon.pageStore.humanMutateBlocks(ADA, {
      pageId,
      addBlocks: [{ block: { blockId: "blk-1", type: "paragraph", text: "Clean initial text." } }],
    });

    const adaSession = await redeemBrowserCookie(pageServer.mintBrowserRedeemUrl(ADA, pageId)!);
    const benSession = await redeemBrowserCookie(pageServer.mintBrowserRedeemUrl(BEN, pageId)!);
    const benWs = await openAuthenticatedWs(
      `${bound.wsUrl}/ws/pages/${pageId}`,
      bound.url,
      benSession.cookieHeader,
    );
    cleanups.push(() => {
      try {
        benWs.ws.close();
      } catch {
        // already closed
      }
    });

    // Listen for Ben's WS close code 4403
    const benClosePromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
      benWs.ws.once("close", (code, reasonBuf) => {
        resolveClose({ code, reason: reasonBuf.toString("utf8") });
      });
    });

    // 1. Revoke Ben mid-session
    const revokeBenResp = await fetch(
      `${bound.url}/api/pages/${pageId}/members/${encodeURIComponent(BEN.actorId)}`,
      {
        method: "DELETE",
        headers: {
          Cookie: adaSession.cookieHeader,
          Origin: bound.url,
          "X-HQ2-Page-Request": "1",
        },
      },
    );
    expect(revokeBenResp.status).toBe(200);

    const benClose = await benClosePromise;
    expect(benClose.code).toBe(4403);
    expect(benWs.messages.some((m) => m.type === "access_revoked")).toBe(true);

    // Subsequent HTTP & WS requests by Ben are refused with 403
    const benReadAfter = await fetch(`${bound.url}/api/pages/${pageId}`, {
      headers: { Cookie: benSession.cookieHeader },
    });
    expect(benReadAfter.status).toBe(403);

    const benMutateAfter = await fetch(`${bound.url}/api/pages/${pageId}/mutate`, {
      method: "POST",
      headers: {
        Cookie: benSession.cookieHeader,
        Origin: bound.url,
        "X-HQ2-Page-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Unauthorized edit" }),
    });
    expect(benMutateAfter.status).toBe(403);

    await expect(
      openAuthenticatedWs(`${bound.wsUrl}/ws/pages/${pageId}`, bound.url, benSession.cookieHeader),
    ).rejects.toThrow(/403/);

    // Page stays completely clean
    const cleanAfterBen = daemon.pageStore.pageRead(ADA, { pageId });
    expect(cleanAfterBen.title).toBe("Revocation Gate Page");
    expect((cleanAfterBen.blocks[0] as { text: string }).text).toBe("Clean initial text.");

    // 2. Verify Agent 1 works before revocation, then revoke Agent 1 -> MCP & CLI refused!
    const beforeRevokeRead = await callMcpTool<PageReadResult>(
      agent1Grant.url,
      agent1Grant.token,
      "page_read",
      { pageId },
    );
    expect(beforeRevokeRead.isError).toBe(false);

    const revokeAgentResp = await fetch(
      `${bound.url}/api/pages/${pageId}/members/${encodeURIComponent("atlas")}`,
      {
        method: "DELETE",
        headers: {
          Cookie: adaSession.cookieHeader,
          Origin: bound.url,
          "X-HQ2-Page-Request": "1",
        },
      },
    );
    expect(revokeAgentResp.status).toBe(200);

    // MCP page_read / page_apply / page_run all refused
    const mcpReadDenied = await callMcpTool(agent1Grant.url, agent1Grant.token, "page_read", { pageId });
    expect(mcpReadDenied.isError).toBe(true);
    const mcpApplyDenied = await callMcpTool(agent1Grant.url, agent1Grant.token, "page_apply", {
      pageId,
      opId: "denied-apply-1",
      ops: [{ op: "comment", key: "c1", text: "Should fail" }],
    });
    expect(mcpApplyDenied.isError).toBe(true);
    const mcpRunDenied = await callMcpTool(agent1Grant.url, agent1Grant.token, "page_run", {
      pageId,
      opId: "denied-run-1",
      code: "return await page.read({});",
    });
    expect(mcpRunDenied.isError).toBe(true);

    // CLI read / apply / run for revoked Agent 1 all refused
    const cliClient = {
      call: <T>(method: string, params?: Record<string, unknown>) =>
        daemon.handleRpcRequest(method, params) as Promise<T>,
    };
    await expect(
      runPageCli(["read", pageId], {
        env: { ...process.env, HQ2_SESSION_ID: agent1.id },
        client: cliClient,
      }),
    ).rejects.toThrow(/access|denied|revoked|not a member/i);
    await expect(
      runPageCli(["apply", "--json-stdin"], {
        env: { ...process.env, HQ2_SESSION_ID: agent1.id },
        stdinText: async () =>
          JSON.stringify({
            pageId,
            opId: "cli-denied-1",
            ops: [{ op: "comment", key: "c1", text: "Blocked" }],
          }),
        client: cliClient,
      }),
    ).rejects.toThrow(/access|denied|revoked|not a member/i);

    // 3. Ephemeral work helpers are strictly excluded across MCP, CLI, and daemon RPC
    expect(() => daemon.mcpServer.issueTokenForSession(workHelper.id)).toThrow(/ephemeral work/i);

    await expect(
      runPageCli(["read", pageId], {
        env: { ...process.env, HQ2_SESSION_KIND: "work", HQ2_SESSION_ID: workHelper.id },
        client: cliClient,
      }),
    ).rejects.toThrow(/ephemeral work/i);

    await expect(
      daemon.handleRpcRequest("page.read", { callerSessionId: workHelper.id, pageId }),
    ).rejects.toThrow(/ephemeral work/i);
  });

  it("Gate C — Native hq2-viewer Dirty Hook (source + swiftc parse) & Full Offline Backup/Restore Round Trip", async () => {
    // 1. Verify native/macos/hq2-viewer/main.swift checks window.__hq2Dirty first and parses cleanly with xcrun swiftc
    const swiftPath = resolve("native/macos/hq2-viewer/main.swift");
    expect(existsSync(swiftPath)).toBe(true);
    const swiftSrc = readFileSync(swiftPath, "utf8");
    const dirtyIdx = swiftSrc.indexOf('typeof window.__hq2Dirty === "function"');
    const ceIdx = swiftSrc.indexOf('document.querySelectorAll("[contenteditable]")');
    expect(dirtyIdx).toBeGreaterThan(0);
    expect(ceIdx).toBeGreaterThan(dirtyIdx);

    if (process.platform === "darwin") {
      const swiftCheck = spawnSync("xcrun", ["swiftc", "-parse", swiftPath], { encoding: "utf8" });
      expect(swiftCheck.status, swiftCheck.stderr).toBe(0);
    }

    // 2. Build rich page with prose formatting (Yjs), callout, 20-row table, comment, milestone, and PNG image asset
    const srcDir = makeTempDir("hq2-s3-backup-src-");
    const dstDir = makeTempDir("hq2-s3-backup-dst-");
    const backupFile = join(makeTempDir("hq2-s3-backup-out-"), "pages-backup.json");

    const srcStore = new PageAuthorityStore({ dataDir: srcDir });
    const page = await srcStore.createPrivatePage(ADA, {
      workspaceId: "ws-backup",
      title: "Backup Round-Trip Spec",
      initialBlocks: [
        { blockId: "blk-h1", type: "heading", level: 1, text: "Architecture Overview" },
        { blockId: "blk-p1", type: "paragraph", text: "Formatted prose preserved across restore." },
        { blockId: "blk-callout", type: "callout", tone: "warn", title: "Caution", text: "Single writer only." },
        { blockId: "blk-tbl", type: "table", table: buildTwentyRowTableData("tbl-backup") },
      ],
    });

    // Apply rich Yjs bold mark update so Yjs formatting state is persisted
    const yState = srcStore.getYjsState(ADA, page.pageId);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, yState.update);
    const updateBytes = await new Promise<Uint8Array>((resolveUpd) => {
      ydoc.once("update", (u: Uint8Array) => resolveUpd(u));
      ydoc.transact(() => {
        const frag = ydoc.getXmlFragment("default");
        const p = new Y.XmlElement("paragraph");
        p.setAttribute("blockId", "blk-p1");
        const t = new Y.XmlText();
        t.insert(0, "Formatted ", { bold: {} });
        t.insert(10, "prose preserved across restore.");
        p.insert(0, [t]);
        frag.insert(frag.length, [p]);
      });
    });
    await srcStore.applyHumanYjsUpdate(ADA, {
      pageId: page.pageId,
      update: updateBytes,
      baseDocGeneration: yState.docGeneration,
      opId: "op-bold-backup",
    });

    // Upload a valid 1x1 PNG asset & reference it in an image block
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
      "base64",
    );
    const assetMeta = await srcStore.storeAsset(ADA, page.pageId, {
      bytes: png1x1,
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
    await srcStore.humanMutateBlocks(ADA, {
      pageId: page.pageId,
      addBlocks: [
        {
          block: {
            blockId: "blk-img",
            type: "image",
            assetHash: assetMeta.hash,
            altText: "1x1 pixel canary",
            mimeType: "image/png",
            width: 1,
            height: 1,
          },
        },
      ],
    });
    await srcStore.saveMilestone(ADA, page.pageId, { name: "Pre-Backup Checkpoint" });

    const origSnap = srcStore.pageRead(ADA, {
      pageId: page.pageId,
      includeProposals: true,
      includeComments: true,
    });
    const origYjs = srcStore.getYjsState(ADA, page.pageId);
    const origMd = srcStore.exportMarkdown(ADA, page.pageId).markdown;

    // 3. Offline CLI backup -> fresh store restore!
    const backupOut: string[] = [];
    await runPageCli(["backup", backupFile, "--data-dir", srcDir], {
      stdout: (line) => backupOut.push(line),
    });
    expect(JSON.parse(backupOut.join("\n")).ok).toBe(true);

    const restoreOut: string[] = [];
    await runPageCli(["restore-backup", backupFile, "--data-dir", dstDir], {
      stdout: (line) => restoreOut.push(line),
    });
    const restoreSummary = JSON.parse(restoreOut.join("\n")) as {
      ok: boolean;
      pageCount: number;
      assetCount: number;
    };
    expect(restoreSummary.ok).toBe(true);
    expect(restoreSummary.pageCount).toBe(1);
    expect(restoreSummary.assetCount).toBe(1);

    // 4. Open fresh store on dstDir and assert byte-for-byte preservation!
    const restoredStore = new PageAuthorityStore({ dataDir: dstDir });
    const restoredSnap = restoredStore.pageRead(ADA, {
      pageId: page.pageId,
      includeProposals: true,
      includeComments: true,
    });
    expect(restoredSnap.title).toBe(origSnap.title);
    expect(restoredSnap.blocks).toEqual(origSnap.blocks);
    expect(restoredStore.exportMarkdown(ADA, page.pageId).markdown).toBe(origMd);

    // Verify Yjs bold formatting survived restore
    const restoredYjs = restoredStore.getYjsState(ADA, page.pageId);
    const restoredDoc = new Y.Doc();
    Y.applyUpdate(restoredDoc, restoredYjs.update);
    const origDoc = new Y.Doc();
    Y.applyUpdate(origDoc, origYjs.update);
    expect(restoredDoc.getXmlFragment("default").toString()).toBe(
      origDoc.getXmlFragment("default").toString(),
    );

    // Verify binary PNG asset survived byte-for-byte
    const restoredAsset = restoredStore.readAsset(ADA, page.pageId, assetMeta.hash);
    expect(restoredAsset.meta.mimeType).toBe("image/png");
    expect(Buffer.compare(restoredAsset.bytes, png1x1)).toBe(0);
    expect(restoredStore.listRevisions(ADA, page.pageId).some((r) => r.name === "Pre-Backup Checkpoint")).toBe(
      true,
    );
  });

  it("Deterministic Code Mode Equivalence — Individual vs Level 1 Batch vs Level 2 Code Mode converge identically, with Code Mode in strictly 1 MCP round trip", async () => {
    const hq2Home = makeTempDir("hq2-s3-bench-eq-");
    const daemon = new Hq2Daemon({
      hq2Home,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const agent = makeDaemonSession("sess-bench", "atlas", {
      teamId: "team-eq",
      harness: "claude",
      boardProfile: "atlas",
    });
    (daemon as unknown as { state: { sessions: AgentSession[] } }).state.sessions.push(agent);
    await daemon.mcpServer.ensureStarted();
    const grant = daemon.mcpServer.issueTokenForSession(agent.id);

    const server = new PageAuthorityServer({ store: daemon.pageStore });
    await server.start();
    cleanups.push(() => server.close());

    daemon.pageStore.setStandingTeamAdmission({
      teamId: "team-eq",
      workspaceId: "ws-eq",
      designatedHumanOwner: { actorId: ADA.actorId, handle: ADA.handle },
      humanMembers: [{ actorId: ADA.actorId, handle: ADA.handle, role: "editor" }],
      agents: [{ actorId: "atlas", handle: "atlas", harness: "claude", supportsIsolation: true }],
      grantedBy: ADA.actorId,
      grantedAt: "2026-12-09T10:00:00Z",
    });

    const createCopy = async (threadId: string) => {
      const mat = await daemon.pageStore.materializeThreadPage(ADA, {
        workspaceId: "ws-eq",
        source: "board",
        threadId,
        teamId: "team-eq",
        threadTitle: `Benchmark Copy ${threadId}`,
      });
      await daemon.pageStore.humanMutateBlocks(ADA, {
        pageId: mat.pageId,
        addBlocks: [{ block: { blockId: "blk-tbl", type: "table", table: buildTwentyRowTableData("tbl-eq") } }],
      });
      return mat.pageId;
    };

    const pageIndiv = await createCopy("thr-indiv");
    const pageBatch = await createCopy("thr-batch");
    const pageCodeMode = await createCopy("thr-codemode");

    // 1. Strategy 1 — Individual tool calls (1 page_read + 10 sequential page_apply calls = 11 round trips)
    const indivMetrics: McpCallMetrics = { roundTrips: 0, requestBytes: 0, responseBytes: 0 };
    const indivRead = await callMcpTool<PageReadResult>(
      grant.url,
      grant.token,
      "page_read",
      { pageId: pageIndiv, tableId: "tbl-eq" },
      indivMetrics,
    );
    expect(indivRead.isError).toBe(false);
    const indivTbl = (indivRead.parsed!.blocks.find((b) => b.type === "table") as TableBlock).table;
    const matchingIds = indivTbl.rowOrder.filter((rid) => indivTbl.rows[rid]!.cells.status?.value === "unresolved");
    expect(matchingIds).toHaveLength(10);

    for (const rid of matchingIds) {
      const r = indivTbl.rows[rid]!;
      const applyRes = await callMcpTool<PageApplyReceipt>(
        grant.url,
        grant.token,
        "page_apply",
        {
          pageId: pageIndiv,
          opId: `indiv-${rid}`,
          ops: [
            {
              op: "propose_edit",
              key: `edit-${rid}`,
              tableId: "tbl-eq",
              cells: [
                {
                  rowId: rid,
                  colId: "status",
                  expectedValue: r.cells.status!.value,
                  expectedType: "status",
                  expectedVersion: r.cells.status!.version,
                  proposedValue: "verified",
                },
                {
                  rowId: rid,
                  colId: "evidence",
                  expectedValue: r.cells.evidence!.value,
                  expectedType: "text",
                  expectedVersion: r.cells.evidence!.version,
                  proposedValue: `checked:${rid}`,
                },
              ],
            },
          ],
        },
        indivMetrics,
      );
      expect(applyRes.isError).toBe(false);
    }
    expect(indivMetrics.roundTrips).toBe(11);

    // 2. Strategy 2 — Level 1 Batched page_apply (1 page_read + 1 batched page_apply = 2 round trips)
    const batchMetrics: McpCallMetrics = { roundTrips: 0, requestBytes: 0, responseBytes: 0 };
    const batchRead = await callMcpTool<PageReadResult>(
      grant.url,
      grant.token,
      "page_read",
      { pageId: pageBatch, tableId: "tbl-eq" },
      batchMetrics,
    );
    const batchTbl = (batchRead.parsed!.blocks.find((b) => b.type === "table") as TableBlock).table;
    const batchCells = batchTbl.rowOrder
      .filter((rid) => batchTbl.rows[rid]!.cells.status?.value === "unresolved")
      .flatMap((rid) => {
        const r = batchTbl.rows[rid]!;
        return [
          {
            rowId: rid,
            colId: "status" as const,
            expectedValue: r.cells.status!.value,
            expectedType: "status" as const,
            expectedVersion: r.cells.status!.version,
            proposedValue: "verified",
          },
          {
            rowId: rid,
            colId: "evidence" as const,
            expectedValue: r.cells.evidence!.value,
            expectedType: "text" as const,
            expectedVersion: r.cells.evidence!.version,
            proposedValue: `checked:${rid}`,
          },
        ];
      });
    const batchApply = await callMcpTool<PageApplyReceipt>(
      grant.url,
      grant.token,
      "page_apply",
      {
        pageId: pageBatch,
        opId: "batch-all-1",
        ops: [{ op: "propose_edit", key: "batch_rows", tableId: "tbl-eq", cells: batchCells }],
      },
      batchMetrics,
    );
    expect(batchApply.isError).toBe(false);
    expect(batchMetrics.roundTrips).toBe(2);

    // 3. Strategy 3 — Level 2 Code Mode page_run (strictly 1 MCP round trip!)
    const cmMetrics: McpCallMetrics = { roundTrips: 0, requestBytes: 0, responseBytes: 0 };
    const cmRes = await callMcpTool<PageRunResult>(
      grant.url,
      grant.token,
      "page_run",
      {
        pageId: pageCodeMode,
        opId: "cm-all-1",
        code: `
          const { table } = await page.readTable("tbl-eq");
          const cells = [];
          for (const rid of table.rowOrder) {
            const r = table.rows[rid];
            if (!r || r.cells.status?.value !== "unresolved") continue;
            cells.push({
              rowId: rid,
              colId: "status",
              expectedValue: r.cells.status.value,
              expectedType: "status",
              expectedVersion: r.cells.status.version,
              proposedValue: "verified",
            });
            cells.push({
              rowId: rid,
              colId: "evidence",
              expectedValue: r.cells.evidence.value,
              expectedType: "text",
              expectedVersion: r.cells.evidence.version,
              proposedValue: "checked:" + rid,
            });
          }
          await page.apply([{ op: "propose_edit", key: "cm_rows", tableId: "tbl-eq", cells }]);
          return { updatedRows: cells.length / 2 };
        `,
      },
      cmMetrics,
    );
    expect(cmRes.isError).toBe(false);
    expect(cmRes.parsed?.ok).toBe(true);
    expect(cmMetrics.roundTrips).toBe(1);
    expect(cmMetrics.requestBytes + cmMetrics.responseBytes).toBeLessThan(
      indivMetrics.requestBytes + indivMetrics.responseBytes,
    );

    // Accept all pending proposals on all 3 pages and verify EXACT authority-state equivalence!
    const acceptAllAndExtract = async (pid: string) => {
      const snap = daemon.pageStore.pageRead(ADA, { pageId: pid, includeProposals: true });
      for (const prop of (snap.proposals ?? []).filter((p) => p.status === "pending")) {
        await daemon.pageStore.decideProposal(ADA, pid, {
          proposalId: prop.proposalId,
          decision: "keep",
          decisionOpId: `keep-${prop.proposalId}`,
        });
      }
      const finalSnap = daemon.pageStore.pageRead(ADA, { pageId: pid });
      const tbl = (finalSnap.blocks.find((b) => b.type === "table") as TableBlock).table;
      return {
        rowOrder: tbl.rowOrder,
        values: tbl.rowOrder.map((rid) => ({
          rowId: rid,
          item: tbl.rows[rid]!.cells.item?.value,
          status: tbl.rows[rid]!.cells.status?.value,
          evidence: tbl.rows[rid]!.cells.evidence?.value,
        })),
      };
    };

    const stateIndiv = await acceptAllAndExtract(pageIndiv);
    const stateBatch = await acceptAllAndExtract(pageBatch);
    const stateCodeMode = await acceptAllAndExtract(pageCodeMode);

    expect(stateBatch).toEqual(stateIndiv);
    expect(stateCodeMode).toEqual(stateIndiv);
    expect(stateCodeMode.values.filter((r) => r.status === "verified")).toHaveLength(10);
  });

  it("A77@1 Table Editing Regressions — edit-start baseVersion 3-way conflict, synchronous cell-draft dirty predicate, visible-rowId filtered/sorted paste, and version-guarded paste preview + applied-only Undo", async () => {
    // 1. Synchronous activeCellDraftCount in computePageDirtyState
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 0,
        hasUnsavedComposerDraft: false,
        activeCellDraftCount: 0,
        connectionState: "synced",
      }),
    ).toBe(false);
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 0,
        hasUnsavedComposerDraft: false,
        activeCellDraftCount: 1,
        connectionState: "synced",
      }),
    ).toBe(true);

    // 2. Edit-start baseVersion preserves concurrent single-value conflict even after peer sync arrived
    const dir = makeTempDir("hq2-s3-a77-reg-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const now = "2026-12-09T10:00:00Z";
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-a77",
      title: "Table Regressions",
      initialBlocks: [
        {
          blockId: "blk-t",
          type: "table",
          table: {
            tableId: "tbl-reg",
            title: "Milestones",
            columns: [
              { colId: "item", name: "Item", type: "text" },
              { colId: "owner", name: "Owner", type: "text" },
              { colId: "score", name: "Score", type: "number" },
            ],
            rows: {
              r1: {
                rowId: "r1",
                cells: {
                  item: { value: "Zulu", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  owner: { value: "Unassigned", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  score: { value: 10, version: 1, updatedAt: now, updatedBy: ADA.actorId },
                },
                createdAt: now,
                createdBy: ADA.actorId,
                updatedAt: now,
                updatedBy: ADA.actorId,
              },
              r2: {
                rowId: "r2",
                cells: {
                  item: { value: "Bravo", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  owner: { value: "Unassigned", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  score: { value: 20, version: 1, updatedAt: now, updatedBy: ADA.actorId },
                },
                createdAt: now,
                createdBy: ADA.actorId,
                updatedAt: now,
                updatedBy: ADA.actorId,
              },
              r3: {
                rowId: "r3",
                cells: {
                  item: { value: "Alpha", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  owner: { value: "Unassigned", version: 1, updatedAt: now, updatedBy: ADA.actorId },
                  score: { value: 30, version: 1, updatedAt: now, updatedBy: ADA.actorId },
                },
                createdAt: now,
                createdBy: ADA.actorId,
                updatedAt: now,
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["r1", "r2", "r3"],
          },
        },
      ],
    });
    await store.addHumanMember(ADA, page.pageId, {
      actorId: BEN.actorId,
      handle: BEN.handle,
      role: "editor",
    });

    // Ada starts editing r1.score at baseVersion=1 while Ben commits 15 (bumping server version to 2)
    const adaDoc = new Y.Doc();
    const initYjs = store.getYjsState(ADA, page.pageId);
    Y.applyUpdate(adaDoc, initYjs.update, "init");

    const benDoc = new Y.Doc();
    Y.applyUpdate(benDoc, initYjs.update, "init");
    const benUpdate = await new Promise<Uint8Array>((resolveUpd) => {
      benDoc.once("update", (u: Uint8Array) => resolveUpd(u));
      applyBrowserYjsTableCellEdit(benDoc, {
        tableId: "tbl-reg",
        rowId: "r1",
        colId: "score",
        value: 15,
        authorId: BEN.actorId,
        baseVersion: 1,
        baseUpdatedBy: ADA.actorId,
      });
    });
    const benCommitted = await store.applyHumanYjsUpdate(BEN, {
      pageId: page.pageId,
      update: benUpdate,
      baseDocGeneration: initYjs.docGeneration,
      opId: "ben-score-15",
    });
    // Ben's sync arrives in Ada's Y.Doc BEFORE Ada blurs her active draft ("12")
    Y.applyUpdate(adaDoc, benCommitted.committedUpdate, "remote");

    // Ada blurs her real draft ("12") with explicit edit-start baseVersion=1 & baseUpdatedBy=human:ada
    const adaUpdate = await new Promise<Uint8Array>((resolveUpd) => {
      adaDoc.once("update", (u: Uint8Array) => resolveUpd(u));
      applyBrowserYjsTableCellEdit(adaDoc, {
        tableId: "tbl-reg",
        rowId: "r1",
        colId: "score",
        value: 12,
        authorId: ADA.actorId,
        baseVersion: 1,
        baseUpdatedBy: ADA.actorId,
      });
    });
    await store.applyHumanYjsUpdate(ADA, {
      pageId: page.pageId,
      update: adaUpdate,
      baseDocGeneration: initYjs.docGeneration,
      opId: "ada-score-12",
    });

    const afterConflict = (
      store.pageRead(ADA, { pageId: page.pageId }).blocks[0] as TableBlock
    ).table.rows.r1!.cells.score!;
    const choices = new Set([afterConflict.value, ...(afterConflict.conflicts ?? []).map((c) => c.value)]);
    expect(choices.has(15)).toBe(true);
    expect(choices.has(12)).toBe(true);

    // 3. Visible-rowId paste planning under filter ("Bravo" -> r2) and sort (ascending -> r3 first)
    const tblCurrent = (store.pageRead(ADA, { pageId: page.pageId }).blocks[0] as TableBlock).table;
    const filteredVisible = computePersonalTableRowOrder(tblCurrent, { filterText: "Bravo" });
    expect(filteredVisible).toEqual(["r2"]);
    const filteredPlan = buildSpreadsheetPastePlan(
      tblCurrent,
      0,
      0,
      parseSpreadsheetPaste("Review ready\tAda"),
      undefined,
      filteredVisible,
    );
    expect(filteredPlan.applyPatch.updateCells.every((c) => c.rowId === "r2")).toBe(true);
    expect(filteredPlan.applyPatch.updateCells.every((c) => c.expectedVersion === 1)).toBe(true);
    const filteredApplied = await store.humanBatchTablePatch(
      ADA,
      page.pageId,
      "tbl-reg",
      filteredPlan.applyPatch,
    );
    expect(filteredApplied.table.rows.r1!.cells.item!.value).toBe("Zulu"); // hidden row untouched!
    expect(filteredApplied.table.rows.r2!.cells.item!.value).toBe("Review ready");
    expect(filteredApplied.table.rows.r2!.cells.owner!.value).toBe("Ada");

    const sortedVisible = computePersonalTableRowOrder(filteredApplied.table, {
      sortBy: { colId: "item", desc: false },
    });
    expect(sortedVisible[0]).toBe("r3"); // "Alpha" first
    const sortedPlan = buildSpreadsheetPastePlan(
      filteredApplied.table,
      0,
      0,
      parseSpreadsheetPaste("Alpha updated\tAda"),
      undefined,
      sortedVisible,
    );
    expect(sortedPlan.applyPatch.updateCells.every((c) => c.rowId === "r3")).toBe(true);

    // 4. Version-guarded paste preview preserves concurrent teammate edit on r1.owner & scopes Undo to applied cells only
    const previewPlan = buildSpreadsheetPastePlan(
      filteredApplied.table,
      0,
      0,
      parseSpreadsheetPaste("Zulu updated\tAda"),
      undefined,
      filteredApplied.table.rowOrder,
    );
    // Ben concurrently saves "Ben" on r1.owner BEFORE Ada clicks Apply!
    await store.humanEditTableCell(BEN, page.pageId, {
      tableId: "tbl-reg",
      rowId: "r1",
      colId: "owner",
      value: "Ben",
    });

    const guardedApply = await store.humanBatchTablePatch(
      ADA,
      page.pageId,
      "tbl-reg",
      previewPlan.applyPatch,
    );
    expect(guardedApply.table.rows.r1!.cells.item!.value).toBe("Zulu updated"); // unconflicted cell applied
    expect(guardedApply.table.rows.r1!.cells.owner!.value).toBe("Ben"); // Ben's concurrent edit preserved!
    expect(guardedApply.skippedCells).toHaveLength(1);
    expect(guardedApply.skippedCells[0]!.rowId).toBe("r1");
    expect(guardedApply.skippedCells[0]!.colId).toBe("owner");

    // Applied-only Undo reverts ONLY r1.item and never touches skipped r1.owner
    const appliedOnlyUndo = buildVersionedPasteUndoPatch(
      previewPlan,
      guardedApply.table,
      guardedApply.insertedRowIds,
      guardedApply.appliedCellVersions,
    );
    expect(appliedOnlyUndo.updateCells).toHaveLength(1);
    expect(appliedOnlyUndo.updateCells[0]!.colId).toBe("item");
    const undone = await store.humanBatchTablePatch(ADA, page.pageId, "tbl-reg", appliedOnlyUndo);
    expect(undone.table.rows.r1!.cells.item!.value).toBe("Zulu");
    expect(undone.table.rows.r1!.cells.owner!.value).toBe("Ben");

    // 5. Shared reorder, single-cell HTTP edit, and row deletion immediately emit room events
    //    (with Yjs deltas) so connected editors converge with zero follow-up edits.
    const emitted: Array<{ type: string; seq: number; hasYjs: boolean; payload?: Record<string, unknown> }> = [];
    const unsub = store.onPageEvent((pid, ev) => {
      if (pid === page.pageId) {
        emitted.push({
          type: ev.type,
          seq: ev.seq,
          hasYjs: Boolean(ev.yjsUpdateBase64 && ev.yjsUpdateBase64.length > 0),
          payload: ev.payload as Record<string, unknown> | undefined,
        });
      }
    });
    try {
      const reordered = await store.humanReorderTableRows(BEN, page.pageId, "tbl-reg", ["r3", "r2", "r1"]);
      expect(reordered.rowOrder).toEqual(["r3", "r2", "r1"]);
      expect(emitted.some((e) => e.type === "table.patched" && e.seq === reordered.seq && e.hasYjs)).toBe(true);

      const edited = await store.humanEditTableCell(BEN, page.pageId, {
        tableId: "tbl-reg",
        rowId: "r2",
        colId: "owner",
        value: "Ben2",
      });
      expect(emitted.some((e) => e.type === "table.patched" && e.seq === edited.seq && e.hasYjs)).toBe(true);

      const deleted = await store.humanDeleteTableRow(BEN, page.pageId, "tbl-reg", "r3");
      expect(emitted.some((e) => e.type === "table.patched" && e.seq === deleted.seq && e.hasYjs)).toBe(true);
    } finally {
      unsub();
    }
  });

  it("Pilot Follow-up 1 — Standalone SSE Ask-bridge delivery when server starts BEFORE daemon", async () => {
    const hq2Home = makeTempDir("hq2-s3-sse-before-");
    const pagesDir = join(hq2Home, "pages");

    // 1. Start standalone PageAuthorityServer FIRST (no in-memory link to Hq2Daemon)
    const standaloneStore = new PageAuthorityStore({ dataDir: pagesDir });
    const standaloneServer = new PageAuthorityServer({ store: standaloneStore });
    const bound = await standaloneServer.start();
    cleanups.push(() => standaloneServer.close());

    const page = await standaloneStore.createPrivatePage(ADA, {
      workspaceId: "ws-sse",
      title: "Standalone SSE Before Daemon",
      initialBlocks: [{ blockId: "blk-1", type: "paragraph", text: "Initial body." }],
    });
    await standaloneStore.admitAgent(ADA, page.pageId, {
      actorId: "agent:atlas",
      handle: "atlas",
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-atlas",
    });

    // 2. Start Hq2Daemon on the same pagesDir (separate store instance)
    const fakeTmux = {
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

    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const daemonInternal = daemon as unknown as {
      state: { sessions: AgentSession[] };
      reconcileTmuxAndRecover: () => Promise<void>;
      sendInputToSession: (
        sessionId: string,
        text: string,
        opts?: unknown,
      ) => Promise<{ delivered: boolean; queued: boolean; steered: boolean; rejected?: boolean; error?: string }>;
      externalPageEventsAbort: AbortController | null;
      externalPageEventsKey: string | null;
      externalPageEventsRetryTimer: ReturnType<typeof setTimeout> | null;
      watchdogTimer: ReturnType<typeof setInterval> | null;
    };
    vi.spyOn(daemonInternal, "reconcileTmuxAndRecover").mockResolvedValue();
    daemonInternal.state.sessions.push(
      makeDaemonSession("sess-atlas", "atlas", {
        harness: "claude",
        boardProfile: "atlas",
        runtimeMode: "protocol",
      }),
    );
    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    vi.spyOn(daemonInternal, "sendInputToSession").mockImplementation(async (sessionId, prompt) => {
      deliveredPrompts.push({ sessionId, prompt });
      return { delivered: true, queued: false, steered: false };
    });

    await daemon.start({ listenSocket: false });
    await waitFor(() => Boolean(daemonInternal.externalPageEventsKey), 3_000, "daemon SSE connection");

    // 3. Submit browser HTTP POST /api/pages/:id/asks directly to standalone server
    const { cookieHeader } = await redeemBrowserCookie(standaloneServer.mintBrowserRedeemUrl(ADA, page.pageId)!);
    const askRes = await fetch(`${bound.url}/api/pages/${encodeURIComponent(page.pageId)}/asks`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: bound.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recipientIds: ["agent:atlas"],
        instruction: "Review section 1 over standalone SSE",
      }),
    });
    expect(askRes.status).toBe(201);
    const askReceipt = (await askRes.json()) as PageApplyReceipt;
    expect(askReceipt.ok).toBe(true);
    const taskId = askReceipt.dispatchIntents[0]!.taskId;

    // 4. Assert Hq2Daemon automatically receives SSE dispatch_intents and claims/delivers the Ask
    await waitFor(() => deliveredPrompts.length === 1, 5_000, "standalone SSE Ask delivery");
    expect(deliveredPrompts[0]!.sessionId).toBe("sess-atlas");
    expect(deliveredPrompts[0]!.prompt).toContain("Review section 1 over standalone SSE");

    await waitFor(
      () => standaloneStore.getTaskState(page.pageId, taskId)?.status === "claimed",
      5_000,
      "standalone task claimed",
    );
  });

  it("Pilot Follow-up 2 — Standalone SSE Ask-bridge delivery when server starts AFTER daemon and Ask is submitted BEFORE watchdog tick connects", async () => {
    const hq2Home = makeTempDir("hq2-s3-sse-after-");
    const pagesDir = join(hq2Home, "pages");

    const fakeTmux = {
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

    // 1. Start Hq2Daemon FIRST (no external PageAuthorityServer running yet)
    const daemon = new Hq2Daemon({
      hq2Home,
      tmux: fakeTmux,
      boardRouter: new BoardRouter({}),
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
      watchdogIntervalMs: 250,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const daemonInternal = daemon as unknown as {
      state: { sessions: AgentSession[] };
      reconcileTmuxAndRecover: () => Promise<void>;
      sendInputToSession: (
        sessionId: string,
        text: string,
        opts?: unknown,
      ) => Promise<{ delivered: boolean; queued: boolean; steered: boolean; rejected?: boolean; error?: string }>;
      externalPageEventsAbort: AbortController | null;
      externalPageEventsKey: string | null;
      externalPageEventsRetryTimer: ReturnType<typeof setTimeout> | null;
      watchdogTimer: ReturnType<typeof setInterval> | null;
    };
    vi.spyOn(daemonInternal, "reconcileTmuxAndRecover").mockResolvedValue();
    daemonInternal.state.sessions.push(
      makeDaemonSession("sess-atlas", "atlas", {
        harness: "claude",
        boardProfile: "atlas",
        runtimeMode: "protocol",
      }),
    );
    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    vi.spyOn(daemonInternal, "sendInputToSession").mockImplementation(async (sessionId, prompt) => {
      deliveredPrompts.push({ sessionId, prompt });
      return { delivered: true, queued: false, steered: false };
    });

    await daemon.start({ listenSocket: false });
    expect(daemonInternal.externalPageEventsKey).toBeNull();

    // 2. Start standalone PageAuthorityServer AFTER daemon and immediately submit an Ask
    //    BEFORE the next watchdog tick connects!
    const standaloneStore = new PageAuthorityStore({ dataDir: pagesDir });
    const standaloneServer = new PageAuthorityServer({ store: standaloneStore });
    const bound = await standaloneServer.start();
    cleanups.push(() => standaloneServer.close());

    const page = await standaloneStore.createPrivatePage(ADA, {
      workspaceId: "ws-sse-after",
      title: "Standalone SSE After Daemon",
      initialBlocks: [{ blockId: "blk-1", type: "paragraph", text: "Pre-connect Ask body." }],
    });
    await standaloneStore.admitAgent(ADA, page.pageId, {
      actorId: "agent:atlas",
      handle: "atlas",
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-atlas",
    });

    const { cookieHeader } = await redeemBrowserCookie(standaloneServer.mintBrowserRedeemUrl(ADA, page.pageId)!);
    const askRes = await fetch(`${bound.url}/api/pages/${encodeURIComponent(page.pageId)}/asks`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: bound.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recipientIds: ["agent:atlas"],
        instruction: "Handle pre-connect Ask via initial SSE snapshot",
      }),
    });
    expect(askRes.status).toBe(201);
    const askReceipt = (await askRes.json()) as PageApplyReceipt;
    const taskId = askReceipt.dispatchIntents[0]!.taskId;

    // Verify listPendingDispatchIntents sees the waiting task (if not yet connected)
    const pendingBeforeOrDuring = standaloneStore.listPendingDispatchIntents();
    expect(
      pendingBeforeOrDuring.some((i) => i.taskId === taskId) ||
        standaloneStore.getTaskState(page.pageId, taskId)?.status === "claimed",
    ).toBe(true);

    // 3. Wait for the watchdog tick to connect, receive the initial pending dispatch_intents
    //    snapshot over SSE, and automatically claim/deliver the Ask!
    await waitFor(() => deliveredPrompts.length === 1, 5_000, "watchdog SSE initial snapshot delivery");
    expect(deliveredPrompts[0]!.sessionId).toBe("sess-atlas");
    expect(deliveredPrompts[0]!.prompt).toContain("Handle pre-connect Ask via initial SSE snapshot");

    await waitFor(
      () => standaloneStore.getTaskState(page.pageId, taskId)?.status === "claimed",
      5_000,
      "pre-connect task claimed after watchdog SSE connect",
    );

    // 4. Clean shutdown leaves zero open SSE controllers/keys/retry timers/watchdog timers
    await daemon.shutdown({ stopSessions: false });
    expect(daemonInternal.externalPageEventsAbort).toBeNull();
    expect(daemonInternal.externalPageEventsKey).toBeNull();
    expect(daemonInternal.externalPageEventsRetryTimer).toBeNull();
    expect(daemonInternal.watchdogTimer).toBeNull();
  });

  it("Pilot Follow-up 3 — formatProposalCellTarget renders human-readable labels, primary-column fallback, missing-row fallback & raw tooltip", () => {
    const tableBlock: TableBlock = {
      blockId: "blk-tbl-fmt",
      type: "table",
      version: 1,
      updatedAt: "2026-12-09T10:00:00Z",
      updatedBy: ADA.actorId,
      table: {
        tableId: "tbl-pilot",
        title: "Pilot Tasks",
        columns: [
          { colId: "done", name: "Done", type: "checkbox" },
          { colId: "item", name: "Item", type: "text" },
          { colId: "owner", name: "Owner", type: "participant" },
        ],
        rows: {
          row_paste_mxhb4qzc_17_jhyt: {
            rowId: "row_paste_mxhb4qzc_17_jhyt",
            cells: {
              done: { value: false, version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
              item: { value: "Pilot task 18", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
              owner: { value: "Pending review", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
            },
            createdAt: "2026-12-09T10:00:00Z",
            createdBy: ADA.actorId,
            updatedAt: "2026-12-09T10:00:00Z",
            updatedBy: ADA.actorId,
          },
          row_long_label: {
            rowId: "row_long_label",
            cells: {
              done: { value: false, version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
              item: {
                value: "A very long pilot task title that should truncate cleanly beyond thirty-six chars",
                version: 1,
                updatedAt: "2026-12-09T10:00:00Z",
                updatedBy: ADA.actorId,
              },
              owner: { value: "ada", version: 1, updatedAt: "2026-12-09T10:00:00Z", updatedBy: ADA.actorId },
            },
            createdAt: "2026-12-09T10:00:00Z",
            createdBy: ADA.actorId,
            updatedAt: "2026-12-09T10:00:00Z",
            updatedBy: ADA.actorId,
          },
        },
        rowOrder: ["row_paste_mxhb4qzc_17_jhyt", "row_long_label"],
      },
    };

    // Human-readable primary column label (skips leading checkbox column) + raw tooltip
    const ownerTarget = formatProposalCellTarget(
      [tableBlock],
      "tbl-pilot",
      "row_paste_mxhb4qzc_17_jhyt",
      "owner",
      "Pending review",
    );
    expect(ownerTarget).toEqual({
      label: "Pilot task 18 · Owner",
      tooltip: "row_paste_mxhb4qzc_17_jhyt.owner",
    });

    // Primary-column edit falls back to 1-based Row index ("Row 1 · Item")
    const primaryEditTarget = formatProposalCellTarget(
      [tableBlock],
      "tbl-pilot",
      "row_paste_mxhb4qzc_17_jhyt",
      "item",
      "Pilot task 18",
    );
    expect(primaryEditTarget).toEqual({
      label: "Row 1 · Item",
      tooltip: "row_paste_mxhb4qzc_17_jhyt.item",
    });

    // Long primary cell truncates cleanly at <= 36 chars with ellipsis
    const longTarget = formatProposalCellTarget([tableBlock], undefined, "row_long_label", "owner");
    expect(longTarget.tooltip).toBe("row_long_label.owner");
    const [rowPart, colPart] = longTarget.label.split(" · ");
    expect(colPart).toBe("Owner");
    expect(rowPart!.length).toBeLessThanOrEqual(36);
    expect(rowPart!.endsWith("…")).toBe(true);

    // Missing row falls back to raw rowId while still resolving column name when table exists
    const missingRowTarget = formatProposalCellTarget([tableBlock], "tbl-pilot", "row_gone_99", "owner");
    expect(missingRowTarget).toEqual({
      label: "row_gone_99 · Owner",
      tooltip: "row_gone_99.owner",
    });

    // Missing table falls back to raw rowId and colId
    const missingTableTarget = formatProposalCellTarget([], "tbl-unknown", "row_gone_99", "owner");
    expect(missingTableTarget).toEqual({
      label: "row_gone_99 · owner",
      tooltip: "row_gone_99.owner",
    });
  });

  it("A85@1 regression — transient 503 during claimTask clears seenAttempts so replayed SSE Ask wakes cleanly on recovery", async () => {
    const waitCond = async (fn: () => boolean, ms: number, label: string): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!fn() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (!fn()) throw new Error(`Timed out waiting for ${label}`);
    };
    const runCase = async (failFirstClaim: boolean) => {
      const home = mkdtempSync(join(tmpdir(), "hq2-a85-replay-"));
      tempDirs.push(home);
      const store = new PageAuthorityStore({ dataDir: join(home, "pages") });
      const server = new PageAuthorityServer({ store });
      const daemon = new Hq2Daemon({
        hq2Home: home,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
      });
      const ada: PageActor = { actorId: "human:ada", kind: "human", handle: "ada" };
      let claims = 0;
      let wakes = 0;
      let snapshots = 0;
      const origClaim = store.claimTask.bind(store);
      const origList = store.listPendingDispatchIntents.bind(store);
      store.claimTask = (...args) => {
        claims += 1;
        if (failFirstClaim && claims === 1) {
          throw new PageAuthorityError("authority_busy", "Temporary authority refusal", 503);
        }
        return origClaim(...args);
      };
      store.listPendingDispatchIntents = () => {
        snapshots += 1;
        return origList();
      };
      try {
        const { url } = await server.start();
        const page = await store.createPrivatePage(ada, { workspaceId: "w", title: "Replay test" });
        await store.admitAgent(ada, page.pageId, {
          actorId: "agent:review",
          handle: "review",
          harness: "claude",
          supportsIsolation: true,
          isolatedSessionId: "sess-review",
        });
        (daemon as unknown as { state: { sessions: unknown[] } }).state.sessions.push({
          id: "sess-review",
          name: "review",
          boardProfile: "review",
          host: "local",
          kind: "agent",
          harness: "claude",
          settings: {},
          cwd: home,
          desiredState: "running",
          status: "completed",
          runtimeMode: "protocol",
          attachedClients: 0,
          queuedWakeups: [],
        });
        (daemon as unknown as { sendInputToSession: () => Promise<unknown> }).sendInputToSession = async () => {
          wakes += 1;
          return { delivered: true, steered: false, queued: false };
        };

        await daemon.connectExternalPageEventStream();
        await waitCond(() => snapshots === 1, 4000, "initial SSE subscription");
        const redeemUrl = server.mintBrowserRedeemUrl(ada, page.pageId);
        expect(redeemUrl).toBeTruthy();
        const auth = await fetch(redeemUrl!, { redirect: "manual" });
        const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
        const askRes = await fetch(`${url}/api/pages/${page.pageId}/asks`, {
          method: "POST",
          headers: { Origin: url, Cookie: cookie, "content-type": "application/json" },
          body: JSON.stringify({ recipientIds: ["agent:review"], instruction: "Read the paragraph." }),
        });
        expect(askRes.status).toBe(201);
        const receipt = (await askRes.json()) as { dispatchIntents: Array<{ taskId: string }> };
        const taskId = receipt.dispatchIntents[0]!.taskId;

        await waitCond(() => claims > 0, 4000, "first claim attempt");
        await new Promise((r) => setTimeout(r, 80));

        // Force SSE stream drop & reconnect to trigger initial pending snapshot replay
        const clients = (server as unknown as { serviceEventClients: Set<{ end(): void }> }).serviceEventClients;
        for (const c of clients) c.end();
        await waitCond(() => snapshots >= 2, 4000, "reconnected SSE subscription");
        await waitCond(() => wakes === 1, 2000, "Ask wake after recovery");

        return {
          claims,
          wakes,
          snapshots,
          status: store.getTaskState(page.pageId, taskId)?.status,
        };
      } finally {
        (daemon as unknown as { shuttingDown: boolean }).shuttingDown = true;
        (daemon as unknown as { externalPageEventsAbort: AbortController | null }).externalPageEventsAbort?.abort();
        await server.close();
      }
    };

    const control = await runCase(false);
    expect(control.claims).toBe(1);
    expect(control.wakes).toBe(1);
    expect(control.status).toBe("claimed");

    const recovery = await runCase(true);
    expect(recovery.claims).toBe(2);
    expect(recovery.wakes).toBe(1);
    expect(recovery.status).toBe("claimed");
  });

  it("A85@2 regression — bounded claim retry recovers on healthy SSE stream & lost claim reply while fencing foreign workers and cancelled attempts", async () => {
    const home = mkdtempSync(join(tmpdir(), "hq2-a85-v2-"));
    tempDirs.push(home);
    const store = new PageAuthorityStore({ dataDir: join(home, "pages") });
    const ada: PageActor = { actorId: "human:ada", kind: "human", handle: "ada" };
    const page = await store.createPrivatePage(ada, { workspaceId: "w", title: "Lease fencing" });
    await store.admitAgent(ada, page.pageId, {
      actorId: "agent:review",
      handle: "review",
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-review",
    });

    // 1. Direct store lease-owner fencing check: same owner re-verifies; foreign owner & cancelled attempt throw 409
    const ask1 = await store.pageApply(ada, {
      pageId: page.pageId,
      opId: "a85-v2-lease-ask-1",
      ops: [
        {
          key: "k1",
          op: "ask_peer",
          recipientIds: ["agent:review"],
          instruction: "Check lease ownership.",
        },
      ],
    });
    const t1 = ask1.dispatchIntents[0]!;
    const claimed1 = await store.claimTask(page.pageId, t1.taskId, t1.attemptId, "bridge_owner_a");
    expect(claimed1.status).toBe("claimed");
    expect(claimed1.claimedBy).toBe("bridge_owner_a");
    // Same owner re-claiming after lost reply succeeds idempotently
    const sameOwnerReclaim = await store.claimTask(page.pageId, t1.taskId, t1.attemptId, "bridge_owner_a");
    expect(sameOwnerReclaim.status).toBe("claimed");
    // Different worker is fenced with 409
    await expect(
      store.claimTask(page.pageId, t1.taskId, t1.attemptId, "bridge_owner_b"),
    ).rejects.toThrow(/waiting to deliver/i);
    // Cancelled attempt is fenced with 409 even for same owner
    await store.cancelTask(ada, page.pageId, t1.taskId);
    await expect(
      store.claimTask(page.pageId, t1.taskId, t1.attemptId, "bridge_owner_a"),
    ).rejects.toThrow(/waiting to deliver/i);

    // 2. Healthy-SSE 503 self-recovery + lost claim-reply self-recovery (zero SSE drop required)
    const runMode = async (mode: "refuse-before-claim" | "lose-claim-reply") => {
      const mHome = mkdtempSync(join(tmpdir(), `hq2-a85-v2-${mode}-`));
      tempDirs.push(mHome);
      const mStore = new PageAuthorityStore({ dataDir: join(mHome, "pages") });
      const mServer = new PageAuthorityServer({ store: mStore });
      const mDaemon = new Hq2Daemon({
        hq2Home: mHome,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 250,
      });
      const fetchReal = globalThis.fetch;
      let claims = 0;
      let wakes = 0;
      let lostOnce = false;
      const origClaim = mStore.claimTask.bind(mStore);
      mStore.claimTask = (...args) => {
        claims += 1;
        if (mode === "refuse-before-claim" && claims === 1) {
          throw new PageAuthorityError("authority_busy", "Temporary authority refusal", 503);
        }
        return origClaim(...args);
      };
      if (mode === "lose-claim-reply") {
        globalThis.fetch = (async (request: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const resp = await fetchReal(request, init);
          if (
            !lostOnce &&
            resp.ok &&
            String(request).endsWith("/api/service/rpc") &&
            typeof init?.body === "string" &&
            (JSON.parse(init.body) as { method?: string }).method === "page.claimTask"
          ) {
            await resp.arrayBuffer();
            lostOnce = true;
            throw new TypeError("Simulated lost claim response");
          }
          return resp;
        }) as typeof fetch;
      }
      try {
        const { url } = await mServer.start();
        const mPage = await mStore.createPrivatePage(ada, { workspaceId: "w", title: mode });
        await mStore.admitAgent(ada, mPage.pageId, {
          actorId: "agent:review",
          handle: "review",
          harness: "claude",
          supportsIsolation: true,
          isolatedSessionId: "sess-review",
        });
        (mDaemon as unknown as { state: { sessions: unknown[] } }).state.sessions.push({
          id: "sess-review",
          name: "review",
          boardProfile: "review",
          host: "local",
          kind: "agent",
          harness: "claude",
          settings: {},
          cwd: mHome,
          desiredState: "running",
          status: "completed",
          runtimeMode: "protocol",
          attachedClients: 0,
          queuedWakeups: [],
        });
        (mDaemon as unknown as { sendInputToSession: () => Promise<unknown> }).sendInputToSession = async () => {
          wakes += 1;
          return { delivered: true, steered: false, queued: false };
        };
        await mDaemon.start({ listenSocket: false });
        const redeemUrl = mServer.mintBrowserRedeemUrl(ada, mPage.pageId)!;
        const auth = await fetch(redeemUrl, { redirect: "manual" });
        const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
        const askRes = await fetch(`${url}/api/pages/${mPage.pageId}/asks`, {
          method: "POST",
          headers: { Origin: url, Cookie: cookie, "content-type": "application/json" },
          body: JSON.stringify({ recipientIds: ["agent:review"], instruction: "Verify recovery." }),
        });
        expect(askRes.status).toBe(201);
        const receipt = (await askRes.json()) as { dispatchIntents: Array<{ taskId: string }> };
        const taskId = receipt.dispatchIntents[0]!.taskId;

        const deadline = Date.now() + 5000;
        while (wakes < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(claims).toBe(2);
        expect(wakes).toBe(1);
        expect(mStore.getTaskState(mPage.pageId, taskId)?.status).toBe("claimed");
      } finally {
        globalThis.fetch = fetchReal;
        await mDaemon.shutdown({ stopSessions: false });
        await mServer.close();
      }
    };

    await runMode("refuse-before-claim");
    await runMode("lose-claim-reply");

    // 3. A85@3 regression: 6 consecutive 503 refusals on a healthy SSE stream still recover on the 7th attempt
    //    at capped backoff without giving up after the 5th retry.
    {
      const mHome = mkdtempSync(join(tmpdir(), "hq2-a85-v3-six-"));
      tempDirs.push(mHome);
      const mStore = new PageAuthorityStore({ dataDir: join(mHome, "pages") });
      const mServer = new PageAuthorityServer({ store: mStore });
      const mDaemon = new Hq2Daemon({
        hq2Home: mHome,
        enableBoardPolling: false,
        enablePlugins: false,
        installGlobalHooks: false,
        watchdogIntervalMs: 250,
      });
      let claims = 0;
      let wakes = 0;
      const origClaim = mStore.claimTask.bind(mStore);
      mStore.claimTask = (...args) => {
        claims += 1;
        if (claims <= 6) {
          throw new PageAuthorityError("authority_busy", "Temporary authority refusal", 503);
        }
        return origClaim(...args);
      };
      try {
        const { url } = await mServer.start();
        const mPage = await mStore.createPrivatePage(ada, { workspaceId: "w", title: "six-503" });
        await mStore.admitAgent(ada, mPage.pageId, {
          actorId: "agent:review",
          handle: "review",
          harness: "claude",
          supportsIsolation: true,
          isolatedSessionId: "sess-review",
        });
        (mDaemon as unknown as { state: { sessions: unknown[] } }).state.sessions.push({
          id: "sess-review",
          name: "review",
          boardProfile: "review",
          host: "local",
          kind: "agent",
          harness: "claude",
          settings: {},
          cwd: mHome,
          desiredState: "running",
          status: "completed",
          runtimeMode: "protocol",
          attachedClients: 0,
          queuedWakeups: [],
        });
        (mDaemon as unknown as { sendInputToSession: () => Promise<unknown> }).sendInputToSession = async () => {
          wakes += 1;
          return { delivered: true, steered: false, queued: false };
        };
        await mDaemon.start({ listenSocket: false });
        const redeemUrl = mServer.mintBrowserRedeemUrl(ada, mPage.pageId)!;
        const auth = await fetch(redeemUrl, { redirect: "manual" });
        const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
        const askRes = await fetch(`${url}/api/pages/${mPage.pageId}/asks`, {
          method: "POST",
          headers: { Origin: url, Cookie: cookie, "content-type": "application/json" },
          body: JSON.stringify({ recipientIds: ["agent:review"], instruction: "Six 503 recovery." }),
        });
        expect(askRes.status).toBe(201);
        const receipt = (await askRes.json()) as { dispatchIntents: Array<{ taskId: string }> };
        const taskId = receipt.dispatchIntents[0]!.taskId;

        const deadline = Date.now() + 12_000;
        while (wakes < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(claims).toBe(7);
        expect(wakes).toBe(1);
        expect(mStore.getTaskState(mPage.pageId, taskId)?.status).toBe("claimed");
      } finally {
        await mDaemon.shutdown({ stopSessions: false });
        await mServer.close();
      }
    }
  }, 20_000);
});
