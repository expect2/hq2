import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import {
  PageAskBridge,
  PageAuthorityServer,
  PageAuthorityStore,
  type PageActor,
  type TableData,
  type ThreadPageResolution,
} from "../src/pages/index.js";
import {
  buildSpreadsheetPastePlan,
  buildVersionedPasteUndoPatch,
  computePageDirtyState,
  computePersonalTableRowOrder,
  computeSharedReorderFromPersonalView,
  parseSpreadsheetPaste,
} from "../src/pages/web/table-helpers.js";
import { Hq2Daemon } from "../src/daemon/index.js";
import { BoardRouter } from "../src/daemon/board-router.js";
import type {
  AgentSession,
  BoardThread,
  BoardThreadSummary,
  DaemonEvent,
  DaemonSnapshot,
} from "../src/shared/protocol.js";
import { createEmptyWorkspaceState } from "../src/shared/workspace.js";
import {
  WorkspaceApp,
  type WorkspaceRedesignBackend,
} from "../src/tui/redesign/WorkspaceApp.js";
import { renderTui } from "./helpers/tui.js";

const ADA: PageActor = { actorId: "human:ada", kind: "human", handle: "ada", displayName: "Ada" };
const BEN: PageActor = { actorId: "human:ben", kind: "human", handle: "ben", displayName: "Ben" };
const AGENT_NEO: PageActor = {
  actorId: "agent:sess-neo",
  kind: "agent",
  handle: "neo",
  displayName: "Neo",
  harness: "claude",
  sessionId: "sess-neo",
  sessionKind: "persistent",
  audienceScope: "page_isolated",
};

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
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeAgent(id: string, name: string, opts: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    name,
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
    ...opts,
  };
}

function makeSnapshot(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  const ws = createEmptyWorkspaceState();
  return {
    daemonPid: 1,
    hostAlias: "local",
    sessions: [],
    teams: [],
    hosts: [{ alias: "local", target: "local", status: "connected", rttMs: 0, harnesses: [] }],
    harnesses: [{ id: "claude", name: "Claude Code", available: true, binary: "claude", source: "builtin" }],
    boardConfigured: true,
    boardStatus: "eng/hq2",
    pluginViews: [],
    plugins: [],
    workspace: ws,
    artifacts: [],
    ...overrides,
  };
}

function makeTuiBackend(
  snapshot: DaemonSnapshot,
  overrides: Partial<WorkspaceRedesignBackend> = {},
): WorkspaceRedesignBackend & { emit(evt: DaemonEvent): void } {
  let listeners: Array<(evt: DaemonEvent) => void> = [];
  return {
    getSnapshot: async () => snapshot,
    subscribe: (l) => {
      listeners.push(l);
      return () => {
        listeners = listeners.filter((x) => x !== l);
      };
    },
    emit(evt: DaemonEvent) {
      for (const l of listeners) l(evt);
    },
    capturePane: async () => "",
    getTranscript: async (sessionId) => ({ sessionId, items: [], queuedMessages: [] }),
    sendInput: vi.fn(async () => {}),
    respondInteraction: vi.fn(async () => ({ ok: true })),
    createSession: async () => snapshot.sessions[0]!,
    createTeam: async () => ({ team: snapshot.teams[0]!, sessions: [] }),
    addTeamMember: async () => snapshot.sessions[0]!,
    stopSession: async () => {},
    startSession: async () => {},
    stopTeam: async () => {},
    startTeam: async () => {},
    discoverExternalSessions: async () => [],
    importSession: async () => snapshot.sessions[0]!,
    listTemplates: async () => [],
    listAllTemplates: async () => ({ team: [], system: [] }),
    listBoardChannels: async () => [],
    listBoardThreads: async () => [],
    readBoardThread: async () => null,
    postBoardMessage: vi.fn(async () => null),
    replyBoardThread: vi.fn(async () => null),
    attachSession: async () => {},
    addHost: async () => {},
    removeHost: async () => {},
    togglePlugin: async () => {},
    removePlugin: async () => {},
    installPlugin: async () => {},
    setLastConversation: async () => {},
    markActivityRead: async () => {},
    ...overrides,
  } as WorkspaceRedesignBackend & { emit(evt: DaemonEvent): void };
}

describe("Living Pages Slice 2", () => {
  it("1. Browser Auth & Origin Security: drops ?token= query auth, redeems one-time codes & invites via HttpOnly SameSite=Lax cookie + 302 clean URL, enforces CSWSH/CSRF Origin checks, and sets strict CSP + Referrer-Policy", async () => {
    const dir = makeTempDir("hq2-s2-sec-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Security Spec",
    });
    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanups.push(() => server.close());

    const adaBearer = server.issueSessionToken(ADA);

    // 1a. ?token= query auth is rejected on /p/:pageId
    const queryHtmlRes = await fetch(
      `${bound.url}/p/${page.pageId}?token=${encodeURIComponent(adaBearer)}`,
    );
    expect(queryHtmlRes.status).toBe(401);

    // 1b. ?token= query auth is rejected on WebSocket upgrade
    await expect(
      new Promise<void>((res, rej) => {
        const ws = new WebSocket(
          `${bound.wsUrl}/ws/pages/${page.pageId}?token=${encodeURIComponent(adaBearer)}`,
        );
        ws.on("open", () => {
          ws.close();
          res();
        });
        ws.on("error", rej);
      }),
    ).rejects.toThrow(/401/);

    // 1c. One-time operator redeem code sets HttpOnly; SameSite=Lax cookie & redirects 302 to clean /p/:pageId
    const redeemUrl = server.mintBrowserRedeemUrl(ADA, page.pageId)!;
    expect(redeemUrl).toContain(`/p/${page.pageId}/redeem?code=`);
    const redeemRes = await fetch(redeemUrl, { redirect: "manual" });
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("location")).toBe(`/p/${page.pageId}`);
    expect(redeemRes.headers.get("location")).not.toContain("token=");
    expect(redeemRes.headers.get("location")).not.toContain("code=");
    const setCookie = redeemRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("hq2_page_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(redeemRes.headers.get("referrer-policy")).toBe("no-referrer");
    const cookieHeader = setCookie.split(";")[0]!;

    // Single-use code cannot be redeemed twice
    const replayRes = await fetch(redeemUrl, { redirect: "manual" });
    expect(replayRes.status).toBe(401);

    // 1d. Cookie-authenticated GET /p/:pageId serves pure-black #0a0a0c HTML shell with strict CSP & Referrer-Policy
    const htmlRes = await fetch(`${bound.url}/p/${page.pageId}`, {
      headers: { Cookie: cookieHeader },
    });
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await htmlRes.text();
    expect(html).toContain("#0a0a0c");
    expect(html).toContain("/p/assets/page-web.js");
    expect(html).toContain("/p/assets/page-web.css");

    // 1e. Built web assets are served at /p/assets/page-web.js and /p/assets/page-web.css
    const jsRes = await fetch(`${bound.url}/p/assets/page-web.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");
    const cssRes = await fetch(`${bound.url}/p/assets/page-web.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    const cssText = await cssRes.text();
    expect(cssText).toContain("#0a0a0c");
    expect(cssText).toContain("@media (max-width: 959px)");
    expect(cssText).toContain("@media (max-width: 540px)");
    expect(cssText).toContain("@media (max-width: 420px)");

    // 1f. Hydrogen #1: Unauthenticated invite redemption MUST fail 401 with NO Set-Cookie;
    //     signed-in wrong user fails 403; only authenticated invited user (Ben) succeeds!
    const inv = await store.createInvite(ADA, page.pageId, {
      invitedUserId: BEN.actorId,
      invitedHandle: BEN.handle,
      role: "editor",
    });
    const unauthInvGet = await fetch(
      `${bound.url}/p/${page.pageId}/redeem?invite=${encodeURIComponent(inv.token)}`,
      { redirect: "manual" },
    );
    expect(unauthInvGet.status).toBe(401);
    expect(unauthInvGet.headers.get("set-cookie")).toBeNull();

    const unauthInvPost = await fetch(`${bound.url}/api/auth/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: bound.url },
      body: JSON.stringify({ inviteToken: inv.token }),
    });
    expect(unauthInvPost.status).toBe(401);
    expect(unauthInvPost.headers.get("set-cookie")).toBeNull();

    // Signed-in wrong user (Ada) trying to redeem Ben's invite fails 403
    const wrongUserInv = await fetch(
      `${bound.url}/p/${page.pageId}/redeem?invite=${encodeURIComponent(inv.token)}`,
      { redirect: "manual", headers: { Cookie: cookieHeader } },
    );
    expect(wrongUserInv.status).toBe(403);

    // Authenticated invited user (Ben) succeeds with 302 redirect to clean /p/:pageId
    const benToken = server.issueSessionToken(BEN);
    const invRedeemRes = await fetch(
      `${bound.url}/p/${page.pageId}/redeem?invite=${encodeURIComponent(inv.token)}`,
      {
        redirect: "manual",
        headers: { Cookie: `hq2_page_session=${encodeURIComponent(benToken)}` },
      },
    );
    expect(invRedeemRes.status).toBe(302);
    expect(invRedeemRes.headers.get("location")).toBe(`/p/${page.pageId}`);
    // Ben is now an editor on the page
    const benRead = store.pageRead(BEN, { pageId: page.pageId, includeBlocks: false });
    expect(benRead.pageId).toBe(page.pageId);

    // 1g. Cross-origin WS upgrade rejected with 403 before handshake (CSWSH defense)
    await expect(
      new Promise<void>((res, rej) => {
        const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${page.pageId}`, {
          headers: { Cookie: cookieHeader, Origin: "https://evil.example" },
        });
        ws.on("open", () => {
          ws.close();
          res();
        });
        ws.on("error", rej);
      }),
    ).rejects.toThrow(/403/);

    // Same-origin WS with cookie succeeds and sends sync_init
    const syncInit = await new Promise<Record<string, unknown>>((res, rej) => {
      const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${page.pageId}`, {
        headers: { Cookie: cookieHeader, Origin: bound.url },
      });
      ws.once("message", (raw) => {
        ws.close();
        res(JSON.parse(String(raw)) as Record<string, unknown>);
      });
      ws.once("error", rej);
    });
    expect(syncInit.type).toBe("sync_init");

    // 1h. Cross-origin cookie-authenticated POST rejected with 403 origin_not_allowed
    const crossOriginPost = await fetch(`${bound.url}/api/pages/${page.pageId}/mutate`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Hijacked" }),
    });
    expect(crossOriginPost.status).toBe(403);
    expect((await crossOriginPost.json() as { error: { code: string } }).error.code).toBe(
      "origin_not_allowed",
    );

    // Cookie-authenticated POST without Origin / Sec-Fetch-Site / X-HQ2-Page-Request rejected with 403
    const bareCookiePost = await fetch(`${bound.url}/api/pages/${page.pageId}/mutate`, {
      method: "POST",
      headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Forged" }),
    });
    expect(bareCookiePost.status).toBe(403);

    // Same-origin cookie-authenticated POST succeeds
    const sameOriginPost = await fetch(`${bound.url}/api/pages/${page.pageId}/mutate`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: bound.url,
        "X-HQ2-Page-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Security Spec v2" }),
    });
    expect(sameOriginPost.status).toBe(200);

    // 1i. No /a/ or /rpc leakage on Page origin
    expect((await fetch(`${bound.url}/a/A1/1`, { headers: { Cookie: cookieHeader } })).status).toBe(404);
    expect((await fetch(`${bound.url}/rpc`, { headers: { Cookie: cookieHeader } })).status).toBe(404);
  });

  it("2. Web Editor Helpers: dirty state predicate, rectangular TSV/HTML paste + single-step atomic Undo, personal sort/filter vs explicit shared reorder", async () => {
    // 2a. window.__hq2Dirty logic
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 0,
        hasUnsavedComposerDraft: false,
        connectionState: "synced",
      }),
    ).toBe(false);
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 2,
        hasUnsavedComposerDraft: false,
        connectionState: "synced",
      }),
    ).toBe(true);
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 0,
        hasUnsavedComposerDraft: true,
        connectionState: "synced",
      }),
    ).toBe(true);
    expect(
      computePageDirtyState({
        pendingLocalUpdates: 0,
        hasUnsavedComposerDraft: false,
        connectionState: "quarantined",
      }),
    ).toBe(true);

    // 2b. Spreadsheet TSV & HTML rectangular paste + atomic apply & single-step Undo on real PageAuthorityStore
    const dir = makeTempDir("hq2-s2-tbl-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Metrics Table",
      initialBlocks: [
        {
          type: "table",
          table: {
            tableId: "tbl-metrics",
            title: "Launch Checklist",
            columns: [
              { colId: "name", name: "Item", type: "text" },
              { colId: "score", name: "Score", type: "number" },
              { colId: "done", name: "Done", type: "checkbox" },
            ],
            rows: {
              r1: {
                rowId: "r1",
                cells: {
                  name: { value: "Beta", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  score: { value: 20, version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  done: { value: false, version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                },
                createdAt: "2026-12-09T00:00:00Z",
                createdBy: ADA.actorId,
                updatedAt: "2026-12-09T00:00:00Z",
                updatedBy: ADA.actorId,
              },
              r2: {
                rowId: "r2",
                cells: {
                  name: { value: "Alpha", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  score: { value: 10, version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  done: { value: true, version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                },
                createdAt: "2026-12-09T00:00:00Z",
                createdBy: ADA.actorId,
                updatedAt: "2026-12-09T00:00:00Z",
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["r1", "r2"],
          },
        },
      ],
    });

    const tbl = (page.blocks[0] as { type: "table"; table: TableData }).table;
    const tsvMatrix = parseSpreadsheetPaste("Beta Updated\t42\ttrue\nGamma New\t99\tno\n");
    expect(tsvMatrix).toEqual([
      ["Beta Updated", "42", "true"],
      ["Gamma New", "99", "no"],
    ]);
    const htmlMatrix = parseSpreadsheetPaste(
      "",
      "<table><tr><td>X</td><td>7</td></tr><tr><td>Y</td><td>8</td></tr></table>",
    );
    expect(htmlMatrix).toEqual([
      ["X", "7"],
      ["Y", "8"],
    ]);

    const plan = buildSpreadsheetPastePlan(tbl, 1, 0, tsvMatrix, (i) => `row_added_${i}`);
    expect(plan.cellsToUpdateCount).toBe(3); // r2 updated (3 cells)
    expect(plan.rowsToAddCount).toBe(1); // 1 new row added

    const applied = await store.humanBatchTablePatch(ADA, page.pageId, "tbl-metrics", plan.applyPatch);
    expect(applied.insertedRowIds).toEqual(["row_added_1"]);
    expect(applied.table.rowOrder).toEqual(["r1", "r2", "row_added_1"]);
    expect(applied.table.rows["r2"]!.cells["name"]!.value).toBe("Beta Updated");
    expect(applied.table.rows["r2"]!.cells["score"]!.value).toBe(42);
    expect(applied.table.rows["row_added_1"]!.cells["name"]!.value).toBe("Gamma New");
    expect(applied.table.rows["row_added_1"]!.cells["done"]!.value).toBe(false);

    // Single-step atomic Undo reverts the entire paste cleanly!
    const undone = await store.humanBatchTablePatch(ADA, page.pageId, "tbl-metrics", plan.undoPatch);
    expect(undone.table.rowOrder).toEqual(["r1", "r2"]);
    expect(undone.table.rows["row_added_1"]).toBeUndefined();
    expect(undone.table.rows["r2"]!.cells["name"]!.value).toBe("Alpha");
    expect(undone.table.rows["r2"]!.cells["score"]!.value).toBe(10);

    // 2c. Personal sort & filter NEVER mutate shared table.rowOrder
    const personalSorted = computePersonalTableRowOrder(undone.table, {
      sortBy: { colId: "score", desc: false },
    });
    expect(personalSorted).toEqual(["r2", "r1"]);
    expect(undone.table.rowOrder).toEqual(["r1", "r2"]); // unchanged!

    const personalFiltered = computePersonalTableRowOrder(undone.table, { filterText: "alpha" });
    expect(personalFiltered).toEqual(["r2"]);
    expect(undone.table.rowOrder).toEqual(["r1", "r2"]);

    // Explicit "Apply order to shared table" updates shared rowOrder
    const nextSharedOrder = computeSharedReorderFromPersonalView(undone.table, personalSorted);
    const reordered = await store.humanReorderTableRows(ADA, page.pageId, "tbl-metrics", nextSharedOrder);
    expect(reordered.rowOrder).toEqual(["r2", "r1"]);
  });

  it("3. macOS Viewer Explicit Dirty Hook: native/macos/hq2-viewer/main.swift checks window.__hq2Dirty before [contenteditable] fallback", () => {
    const swiftPath = resolve("native/macos/hq2-viewer/main.swift");
    expect(existsSync(swiftPath)).toBe(true);
    const src = readFileSync(swiftPath, "utf8");
    const dirtyIdx = src.indexOf('typeof window.__hq2Dirty === "function"');
    const ceIdx = src.indexOf('document.querySelectorAll("[contenteditable]")');
    expect(dirtyIdx).toBeGreaterThan(0);
    expect(ceIdx).toBeGreaterThan(dirtyIdx);

    // Extract hasUnsavedInput body and evaluate against mock window/document
    const fnMatch = /const hasUnsavedInput = \(\) => \{([\s\S]*?)\n  \};/.exec(src);
    expect(fnMatch).not.toBeNull();
    const runHasUnsaved = (dirtyFn: (() => boolean) | undefined, contentEditableText: string) => {
      const mockWindow: Record<string, unknown> = {};
      if (dirtyFn) mockWindow.__hq2Dirty = dirtyFn;
      const mockDocument = {
        querySelectorAll: (sel: string) =>
          sel === "[contenteditable]"
            ? [{ isContentEditable: true, textContent: contentEditableText }]
            : [],
      };
      const isTextField = () => false;
      const fn = new Function("window", "document", "isTextField", fnMatch![1]!);
      return Boolean(fn(mockWindow, mockDocument, isTextField));
    };

    // Living Page synced with text in Tiptap [contenteditable] -> __hq2Dirty()=false overrides fallback!
    expect(runHasUnsaved(() => false, "Synced document prose")).toBe(false);
    // Living Page dirty -> __hq2Dirty()=true keeps viewer loaded!
    expect(runHasUnsaved(() => true, "")).toBe(true);
    // Non-Page artifact without __hq2Dirty -> falls back cleanly to [contenteditable] heuristic!
    expect(runHasUnsaved(undefined, "Draft note")).toBe(true);
    expect(runHasUnsaved(undefined, "   ")).toBe(false);
  });

  it("4. Daemon Live Ask Bridge: wakes admitted agent with pre-seeded excerpt + IDs, drives waiting_to_deliver -> claimed -> answered / failed + retry, and leaks ZERO messages to Board", async () => {
    const dir = makeTempDir("hq2-s2-ask-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "API Launch Plan",
      initialBlocks: [
        {
          type: "table",
          table: {
            tableId: "tbl-tasks",
            title: "Tasks",
            columns: [
              { colId: "task", name: "Task", type: "text" },
              { colId: "status", name: "Status", type: "status", options: ["todo", "done"] },
            ],
            rows: {
              "row-9": {
                rowId: "row-9",
                cells: {
                  task: { value: "Verify OAuth", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  status: { value: "todo", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                },
                createdAt: "2026-12-09T00:00:00Z",
                createdBy: ADA.actorId,
                updatedAt: "2026-12-09T00:00:00Z",
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["row-9"],
          },
        },
      ],
    });
    await store.admitAgent(ADA, page.pageId, {
      actorId: AGENT_NEO.actorId,
      handle: AGENT_NEO.handle,
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-neo",
    });

    const deliveredPrompts: Array<{ sessionId: string; prompt: string }> = [];
    let neoState = {
      id: "sess-neo",
      name: "neo",
      kind: "persistent",
      status: "completed",
      desiredState: "running",
      runtimeMode: "protocol",
      attachedClients: 0,
      quotaPaused: false,
      busy: false,
      hasPendingPermission: false,
      remoteDisconnected: false,
    };

    const bridge = new PageAskBridge({
      findSessionForRecipient: (recipientId) =>
        recipientId === AGENT_NEO.actorId ? { ...neoState } : null,
      getSessionById: (id) => (id === "sess-neo" ? { ...neoState } : null),
      getAskDispatchContext: async (pid, askId) => store.getAskDispatchContext(pid, askId),
      getTaskState: async (pid, taskId) => {
        const read = store.pageRead(ADA, { pageId: pid, includeBlocks: false, includeAsks: true });
        return read.tasks?.find((t) => t.taskId === taskId) ?? null;
      },
      claimTask: (pid, tid, aid) => store.claimTask(pid, tid, aid),
      recordTaskDisconnected: (pid, tid) => store.recordTaskDisconnected(pid, tid),
      markTaskEndedWithoutAnswer: (pid, tid, aid, reason) =>
        store.markTaskEndedWithoutAnswer(pid, tid, aid, reason),
      deliverPromptToSession: async (sessionId, prompt) => {
        deliveredPrompts.push({ sessionId, prompt });
      },
    });

    // 4a. Busy agent holds Ask in waiting_to_deliver, then claims & delivers when idle
    neoState.busy = true;
    neoState.status = "working";
    const askReceipt1 = await store.pageApply(ADA, {
      pageId: page.pageId,
      opId: "op-ask-1",
      ops: [
        {
          op: "ask_peer",
          key: "a1",
          recipientIds: [AGENT_NEO.actorId],
          instruction: "Check OAuth row and propose status=done",
          tableId: "tbl-tasks",
          targetRowIds: ["row-9"],
        },
      ],
    });
    expect(askReceipt1.dispatchIntents).toHaveLength(1);
    const intent1 = askReceipt1.dispatchIntents[0]!;
    await bridge.handleDispatchIntents(askReceipt1.dispatchIntents);
    expect(deliveredPrompts).toHaveLength(0);
    let task1 = store.pageRead(ADA, { pageId: page.pageId, includeAsks: true }).tasks!.find((t) => t.taskId === intent1.taskId)!;
    expect(task1.status).toBe("waiting_to_deliver");

    // Agent becomes idle -> flushes queue -> status becomes claimed & pre-seeded prompt delivered!
    neoState.busy = false;
    neoState.status = "completed";
    await bridge.flushQueuedForSession("sess-neo");
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]!.prompt).toContain(page.pageId);
    expect(deliveredPrompts[0]!.prompt).toContain(intent1.askId);
    expect(deliveredPrompts[0]!.prompt).toContain(intent1.taskId);
    expect(deliveredPrompts[0]!.prompt).toContain(intent1.attemptId);
    expect(deliveredPrompts[0]!.prompt).toContain("row-9");
    expect(deliveredPrompts[0]!.prompt).toContain("Verify OAuth");
    expect(deliveredPrompts[0]!.prompt).toContain("NEVER post routine Page edits");
    task1 = store.pageRead(ADA, { pageId: page.pageId, includeAsks: true }).tasks!.find((t) => t.taskId === intent1.taskId)!;
    expect(task1.status).toBe("claimed");

    // Agent answers via page_apply with answerFor -> answered!
    const ansRes = await store.pageApply(
      { ...AGENT_NEO, isolatedPageId: page.pageId },
      {
        pageId: page.pageId,
        opId: "op-ans-1",
        ops: [
          {
            op: "propose_edit",
            key: "e1",
            tableId: "tbl-tasks",
            cells: [
              {
                rowId: "row-9",
                colId: "status",
                expectedValue: "todo",
                expectedType: "status",
                proposedValue: "done",
              },
            ],
            answerFor: { askId: intent1.askId, taskId: intent1.taskId, attemptId: intent1.attemptId },
          },
        ],
      },
    );
    expect(ansRes.ok).toBe(true);
    await bridge.onSessionTurnEnded("sess-neo");
    task1 = store.pageRead(ADA, { pageId: page.pageId, includeAsks: true }).tasks!.find((t) => t.taskId === intent1.taskId)!;
    expect(task1.status).toBe("answered");

    // 4b. Agent turn ends WITHOUT calling answerFor -> status transitions cleanly to failed, and Retry mints fresh attemptId
    const askReceipt2 = await store.pageApply(ADA, {
      pageId: page.pageId,
      opId: "op-ask-2",
      ops: [
        {
          op: "ask_peer",
          key: "a2",
          recipientIds: [AGENT_NEO.actorId],
          instruction: "Summarize risks",
        },
      ],
    });
    const intent2 = askReceipt2.dispatchIntents[0]!;
    await bridge.handleDispatchIntents(askReceipt2.dispatchIntents);
    await bridge.onSessionTurnEnded("sess-neo");
    let task2 = store.pageRead(ADA, { pageId: page.pageId, includeAsks: true }).tasks!.find((t) => t.taskId === intent2.taskId)!;
    expect(task2.status).toBe("failed");
    expect(task2.failureReason).toContain("ended without answering");

    const retried = await store.retryTask(ADA, page.pageId, intent2.taskId);
    expect(retried.dispatchIntent.attemptId).not.toBe(intent2.attemptId);
    await bridge.handleDispatchIntents([retried.dispatchIntent]);
    task2 = store.pageRead(ADA, { pageId: page.pageId, includeAsks: true }).tasks!.find((t) => t.taskId === intent2.taskId)!;
    expect(task2.status).toBe("claimed");
    expect(task2.attemptNumber).toBe(2);

    // 4c. Stopped/quota-paused session fails cleanly
    neoState.status = "stopped";
    neoState.desiredState = "stopped";
    const askReceipt3 = await store.pageApply(ADA, {
      pageId: page.pageId,
      opId: "op-ask-3",
      ops: [{ op: "ask_peer", key: "a3", recipientIds: [AGENT_NEO.actorId], instruction: "Draft FAQ" }],
    });
    await bridge.handleDispatchIntents(askReceipt3.dispatchIntents);
    const task3 = store
      .pageRead(ADA, { pageId: page.pageId, includeAsks: true })
      .tasks!.find((t) => t.taskId === askReceipt3.dispatchIntents[0]!.taskId)!;
    expect(task3.status).toBe("failed");
    expect(task3.failureReason).toContain("stopped");

    // 4d. Zero Board leakage on Hq2Daemon during routine Page edits, proposals, comments, and Asks!
    const daemonHome = makeTempDir("hq2-s2-daemon-");
    const boardRouter = new BoardRouter({});
    const postSpy = vi.spyOn(boardRouter, "postMessage").mockResolvedValue({} as never);
    const replySpy = vi.spyOn(boardRouter, "replyToThread").mockResolvedValue({} as never);
    const daemon = new Hq2Daemon({
      hq2Home: daemonHome,
      boardRouter,
      enableBoardPolling: false,
      enablePlugins: false,
      installGlobalHooks: false,
    });
    cleanups.push(() => daemon.shutdown({ stopSessions: false }));

    const dPage = await daemon.pageStore.createPrivatePage(ADA, {
      workspaceId: "default",
      title: "Daemon Zero Leakage Page",
    });
    await daemon.pageStore.humanMutateBlocks(ADA, {
      pageId: dPage.pageId,
      addBlocks: [{ block: { type: "paragraph", text: "Routine edit" } }],
    });
    await daemon.pageStore.pageApply(ADA, {
      pageId: dPage.pageId,
      opId: "op-comment-1",
      ops: [{ op: "comment", key: "c1", text: "Routine comment", quotedText: "Routine edit" }],
    });
    expect(postSpy).not.toHaveBeenCalled();
    expect(replySpy).not.toHaveBeenCalled();
  });

  it("5. TUI Thread Page Tab & Lazy Pages List: lazy resolveThread (materialize:false), explicit Create & open, and /pages + New private page", async () => {
    const teamSession = makeAgent("s-neo", "neo", { teamId: "team-1", boardProfile: "neo" });
    const snap = makeSnapshot({
      sessions: [teamSession],
      teams: [
        {
          id: "team-1",
          name: "alpha",
          repoRoot: "/repo/alpha",
          boardChannel: "alpha",
          createdAt: "2026-12-09T10:00:00Z",
        },
      ],
    });
    const threadSummary: BoardThreadSummary = {
      id: "th-42",
      channel: "alpha",
      title: "Design review",
      preview: "Let us review the launch plan",
      authorLabel: "ada",
      isHuman: true,
      labels: {},
      replyCount: 1,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:05:00Z",
    };
    const threadObj: BoardThread = {
      root: {
        id: "th-42",
        channel: "alpha",
        text: "Design review\nLet us review the launch plan",
        createdAt: "2026-12-09T10:00:00Z",
        by: { name: "ada", profile: "ada" },
      },
      replies: [
        {
          id: "msg-2",
          channel: "alpha",
          threadId: "th-42",
          text: "Ready to help",
          createdAt: "2026-12-09T10:05:00Z",
          by: { name: "neo", profile: "neo" },
        },
      ],
    };

    const resolveCalls: Array<{ materialize?: boolean }> = [];
    const openedUrls: string[] = [];
    const listPagesSpy = vi.fn(async () => [
      {
        pageId: "pg_existing_1",
        title: "Architecture Spec",
        visibility: "private" as const,
        seq: 4,
        updatedAt: "2026-12-09T10:05:00Z",
        openReviewCount: 1,
        stalledAskCount: 0,
      },
    ]);
    const createPrivateSpy = vi.fn(async (params: { workspaceId?: string; title: string }) => ({
      pageId: "pg_new_priv",
      title: params.title,
    }));
    const mintRedeemSpy = vi.fn(async (params: { pageId: string }) => ({
      pageId: params.pageId,
      url: `http://127.0.0.1:4444/p/${params.pageId}/redeem?code=onetime123`,
    }));

    const backend = makeTuiBackend(snap, {
      listBoardThreads: async () => [threadSummary],
      readBoardThread: async () => threadObj,
      listPages: listPagesSpy,
      createPrivatePage: createPrivateSpy,
      mintPageRedeemUrl: mintRedeemSpy,
      openUrlInBrowser: (url) => {
        openedUrls.push(url);
        return true;
      },
      resolveThreadPage: async ({ threadBinding, materialize }): Promise<ThreadPageResolution> => {
        resolveCalls.push({ materialize });
        const fullBinding = {
          workspaceId: threadBinding.workspaceId || "default",
          source: threadBinding.source,
          threadId: threadBinding.threadId,
          ...(threadBinding.teamId ? { teamId: threadBinding.teamId } : {}),
          ...(threadBinding.threadTitle ? { threadTitle: threadBinding.threadTitle } : {}),
        };
        if (materialize) {
          return {
            materialized: true,
            pageId: "pg_thread_42",
            title: "Design review",
            workspaceId: fullBinding.workspaceId,
            threadBinding: fullBinding,
            audiencePreview: [],
            page: {
              pageId: "pg_thread_42",
              materialized: true,
              title: "Design review",
              visibility: "thread",
              ownerId: "human:operator",
              archived: false,
              seq: 1,
              docGeneration: 1,
              blocks: [],
              proposals: [],
              asks: [],
              tasks: [],
              members: [],
            },
          };
        }
        return {
          materialized: false,
          pageId: "pg_thread_42",
          title: "Design review",
          workspaceId: fullBinding.workspaceId,
          threadBinding: fullBinding,
          audiencePreview: [{ actorId: "human:operator", handle: "operator", kind: "human", role: "owner" }],
        };
      },
    });

    const tui = await renderTui(
      React.createElement(WorkspaceApp, {
        initialSnapshot: snap,
        backend,
        cwd: "/repo/alpha",
      }),
      { columns: 140, rows: 36 },
    );
    cleanups.push(() => tui.unmount());
    await tui.settle();

    // 5a. Lazy Pages list: listPages is NOT called before opening /pages
    expect(listPagesSpy).not.toHaveBeenCalled();

    // Type `/pages` in the composer and submit
    tui.stdin.write("/pages\r");
    await tui.settle();
    expect(listPagesSpy).toHaveBeenCalledTimes(1);
    const pagesFrame = tui.lastFrame();
    expect(pagesFrame).toContain("Pages (1)");
    expect(pagesFrame).toContain("Architecture Spec");

    // Press Enter on selected page -> mints one-time redeem URL and opens in viewer/browser
    tui.stdin.write("\r");
    await tui.settle();
    expect(mintRedeemSpy).toHaveBeenCalledWith({ pageId: "pg_existing_1" });
    expect(openedUrls[0]).toBe("http://127.0.0.1:4444/p/pg_existing_1/redeem?code=onetime123");
    expect(openedUrls[0]).not.toContain("token=");

    // Press `n` in Pages drawer -> creates a New private page and opens immediately!
    tui.stdin.write("n");
    await tui.settle();
    expect(createPrivateSpy).toHaveBeenCalledTimes(1);
    expect(mintRedeemSpy).toHaveBeenCalledWith({ pageId: "pg_new_priv" });
    expect(openedUrls[1]).toBe("http://127.0.0.1:4444/p/pg_new_priv/redeem?code=onetime123");

    // Close drawer (Esc) and open thread th-42 -> switch to Page tab via `/page`
    tui.stdin.write("\x1b");
    await tui.settle();
    // Move to thread list & open thread th-42
    tui.stdin.write("\x1b[A"); // up selects thread on team page
    await tui.settle();
    tui.stdin.write("\r"); // open thread
    await tui.settle();
    expect(resolveCalls).toHaveLength(0); // Opening thread Chat tab does NOT resolve/materialize Page!

    // Switch to Page tab via `/page`
    tui.stdin.write("/page\r");
    await tui.settle();
    expect(resolveCalls).toEqual([{ materialize: false }]); // strictly lazy!
    expect(tui.lastFrame()).toContain("No page for this thread yet");
    expect(tui.lastFrame()).toContain("Create & open page");

    // Press Enter on empty Page tab -> explicitly materializes & opens redeem URL!
    tui.stdin.write("\r");
    await tui.settle();
    expect(resolveCalls).toEqual([{ materialize: false }, { materialize: true }]);
    expect(mintRedeemSpy).toHaveBeenCalledWith({ pageId: "pg_thread_42" });
    expect(openedUrls[2]).toBe("http://127.0.0.1:4444/p/pg_thread_42/redeem?code=onetime123");

    // Zero hard-coded hex in our new TUI code in SidePanels.tsx
    const sidePanelsSrc = readFileSync(resolve("src/tui/redesign/SidePanels.tsx"), "utf8");
    expect(sidePanelsSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("6. Pass 2 Regressions (Hydrogen #2): PageAskBridge serializes per-session lifecycle ops and fails claimed tasks when delivery is rejected", async () => {
    const dir = makeTempDir("hq2-s2-bridge-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, { workspaceId: "ws-1", title: "Bridge Test" });
    await store.admitAgent(ADA, page.pageId, {
      actorId: AGENT_NEO.actorId,
      handle: AGENT_NEO.handle,
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-neo",
    });

    const events: string[] = [];
    let shouldRejectDelivery = true;
    const neoState = {
      id: "sess-neo",
      name: "neo",
      kind: "persistent",
      status: "completed",
      desiredState: "running",
      runtimeMode: "protocol",
      attachedClients: 0,
      quotaPaused: false,
      busy: false,
      hasPendingPermission: false,
      remoteDisconnected: false,
    };

    const bridge = new PageAskBridge({
      findSessionForRecipient: (recipientId) =>
        recipientId === AGENT_NEO.actorId ? { ...neoState } : null,
      getSessionById: (id) => (id === "sess-neo" ? { ...neoState } : null),
      getAskDispatchContext: async (pid, askId) => store.getAskDispatchContext(pid, askId),
      getTaskState: async (pid, taskId) =>
        store.pageRead(ADA, { pageId: pid, includeBlocks: false, includeAsks: true }).tasks?.find(
          (t) => t.taskId === taskId,
        ) ?? null,
      claimTask: async (pid, tid, aid) => {
        events.push(`claim:${tid}`);
        await new Promise((r) => setTimeout(r, 15));
        return store.claimTask(pid, tid, aid);
      },
      recordTaskDisconnected: (pid, tid) => store.recordTaskDisconnected(pid, tid),
      markTaskEndedWithoutAnswer: async (pid, tid, aid, reason) => {
        events.push(`fail:${tid}`);
        return store.markTaskEndedWithoutAnswer(pid, tid, aid, reason);
      },
      deliverPromptToSession: async () => {
        if (shouldRejectDelivery) {
          throw new Error("Session rejected Page Ask delivery.");
        }
        events.push("delivered");
      },
    });

    // 6a. Rejected delivery transitions task cleanly from claimed -> failed (never stranded in claimed)
    const r1 = await store.pageApply(ADA, {
      pageId: page.pageId,
      opId: "op-rej-1",
      ops: [{ op: "ask_peer", key: "k1", recipientIds: [AGENT_NEO.actorId], instruction: "Check" }],
    });
    await bridge.handleDispatchIntents(r1.dispatchIntents);
    const t1 = store
      .pageRead(ADA, { pageId: page.pageId, includeAsks: true })
      .tasks!.find((t) => t.taskId === r1.dispatchIntents[0]!.taskId)!;
    expect(t1.status).toBe("failed");
    expect(t1.failureReason).toContain("rejected");

    // 6b. Concurrent dispatch + turnEnd serialize strictly in order per sessionId
    shouldRejectDelivery = false;
    const r2 = await store.pageApply(ADA, {
      pageId: page.pageId,
      opId: "op-ser-2",
      ops: [{ op: "ask_peer", key: "k2", recipientIds: [AGENT_NEO.actorId], instruction: "Second" }],
    });
    const pDispatch = bridge.handleDispatchIntents(r2.dispatchIntents);
    const pTurnEnd = bridge.onSessionTurnEnded("sess-neo");
    await Promise.all([pDispatch, pTurnEnd]);
    const t2 = store
      .pageRead(ADA, { pageId: page.pageId, includeAsks: true })
      .tasks!.find((t) => t.taskId === r2.dispatchIntents[0]!.taskId)!;
    expect(t2.status).toBe("failed"); // settled cleanly after serialized claim+deliver finished
    expect(events.indexOf("delivered")).toBeLessThan(events.lastIndexOf(`fail:${t2.taskId}`));
  });

  it("7. Pass 2 Regressions (Hydrogen #3 + Astra #1, #2, #3): authority proposal accept syncs live Yjs XmlFragment('default'), version-safe paste undo preserves newer edits, and stale docGeneration WS update fails closed", async () => {
    const dir = makeTempDir("hq2-s2-p2-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Pass 2 Parity",
      initialBlocks: [
        { blockId: "intro", type: "paragraph", text: "Pilot on Friday." },
        {
          blockId: "tbl-blk",
          type: "table",
          table: {
            tableId: "tbl-1",
            title: "Grid",
            columns: [
              { colId: "item", name: "Item", type: "text" },
              { colId: "status", name: "Status", type: "status", options: ["todo", "done"] },
            ],
            rows: {
              r1: {
                rowId: "r1",
                cells: {
                  item: { value: "First item", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                  status: { value: "todo", version: 1, updatedAt: "2026-12-09T00:00:00Z", updatedBy: ADA.actorId },
                },
                createdAt: "2026-12-09T00:00:00Z",
                createdBy: ADA.actorId,
                updatedAt: "2026-12-09T00:00:00Z",
                updatedBy: ADA.actorId,
              },
            },
            rowOrder: ["r1"],
          },
        },
      ],
    });
    await store.addHumanMember(ADA, page.pageId, { actorId: BEN.actorId, handle: BEN.handle, role: "editor" });
    await store.admitAgent(ADA, page.pageId, {
      actorId: AGENT_NEO.actorId,
      handle: AGENT_NEO.handle,
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-neo",
    });

    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanups.push(() => server.close());

    // Connect live WS client for Ben and track Y.Doc
    const benTok = server.issueSessionToken(BEN);
    const clientDoc = new Y.Doc();
    let wsRef!: WebSocket;
    let lastRejectedCode: string | null = null;
    let currentGen = 1;

    await new Promise<void>((resolveConn, rejectConn) => {
      const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${page.pageId}`, {
        headers: { Authorization: `Bearer ${benTok}`, Origin: bound.url },
      });
      wsRef = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          type: string;
          yjsUpdateBase64?: string;
          updateBase64?: string;
          docGeneration?: number;
          code?: string;
        };
        if (msg.type === "sync_init" && msg.yjsUpdateBase64) {
          Y.applyUpdate(clientDoc, Buffer.from(msg.yjsUpdateBase64, "base64"));
          currentGen = msg.docGeneration ?? 1;
          resolveConn();
        } else if (msg.type === "yjs_broadcast" && msg.updateBase64) {
          Y.applyUpdate(clientDoc, Buffer.from(msg.updateBase64, "base64"));
          if (typeof msg.docGeneration === "number") currentGen = msg.docGeneration;
        } else if (msg.type === "yjs_rejected" && msg.code) {
          lastRejectedCode = msg.code;
        }
      });
      ws.on("error", rejectConn);
    });
    cleanups.push(() => wsRef.close());

    // Initial Y.XmlFragment("default") has blockId="intro" and inline structured block "tbl-blk" in exact order
    const frag = clientDoc.getXmlFragment("default");
    expect(frag.length).toBe(2);
    const introEl = frag.get(0) as Y.XmlElement;
    expect(introEl.getAttribute("blockId")).toBe("intro");
    expect(introEl.toString()).toContain("Pilot on Friday.");
    const tblEl = frag.get(1) as Y.XmlElement;
    expect(tblEl.nodeName).toBe("hq2StructuredBlock");
    expect(tblEl.getAttribute("blockId")).toBe("tbl-blk");

    // Agent proposes wording suggestion -> Ada accepts -> live WS yjs_broadcast updates clientDoc's XmlFragment("default")!
    const propReceipt = await store.pageApply(
      { ...AGENT_NEO, isolatedPageId: page.pageId },
      {
        pageId: page.pageId,
        opId: "op-prop-mon",
        ops: [
          {
            op: "propose_edit",
            key: "e1",
            blockId: "intro",
            expectedText: "Pilot on Friday.",
            proposedText: "Pilot on Monday.",
          },
        ],
      },
    );
    const proposalId = propReceipt.results[0]!.proposalId!;
    await store.decideProposal(ADA, page.pageId, {
      proposalId,
      decision: "keep",
      decisionOpId: "dec-mon",
    });

    await vi.waitFor(() => {
      const updated = clientDoc.getXmlFragment("default").get(0) as Y.XmlElement;
      expect(updated.getAttribute("blockId")).toBe("intro");
      expect(updated.toString()).toContain("Pilot on Monday.");
      expect(updated.toString()).not.toContain("Friday");
    });

    // Version-safe paste undo preserves Ben's newer cell edit AND modified newly-pasted row!
    const tblBefore = (
      store.pageRead(ADA, { pageId: page.pageId, includeBlocks: true }).blocks.find(
        (b) => b.type === "table",
      ) as { type: "table"; table: TableData }
    ).table;
    const plan = buildSpreadsheetPastePlan(
      tblBefore,
      0,
      0,
      [
        ["Forecast", "done"],
        ["Added Row", "todo"],
      ],
      () => "row_pasted_1",
    );
    const pasted = await store.humanBatchTablePatch(ADA, page.pageId, "tbl-1", plan.applyPatch);
    const versionedUndo = buildVersionedPasteUndoPatch(plan, pasted.table, pasted.insertedRowIds);

    // Ben edits r1.item AND edits row_pasted_1.item while leaving r1.status untouched
    await store.humanEditTableCell(BEN, page.pageId, {
      tableId: "tbl-1",
      rowId: "r1",
      colId: "item",
      value: "Ben confirmed",
    });
    await store.humanEditTableCell(BEN, page.pageId, {
      tableId: "tbl-1",
      rowId: "row_pasted_1",
      colId: "item",
      value: "Ben edited added row",
    });

    const undone = await store.humanBatchTablePatch(ADA, page.pageId, "tbl-1", versionedUndo);
    expect(undone.revertedCount).toBe(1); // r1.status reverted to "todo"
    expect(undone.skippedCells.length).toBeGreaterThanOrEqual(2);
    expect(undone.table.rows["r1"]!.cells["item"]!.value).toBe("Ben confirmed");
    expect(undone.table.rows["r1"]!.cells["status"]!.value).toBe("todo");
    expect(undone.table.rows["row_pasted_1"]!.cells["item"]!.value).toBe("Ben edited added row");

    // Stale baseDocGeneration WS yjs_update after restoreRevision fails closed with doc_generation_mismatch!
    const ms = await store.saveMilestone(ADA, page.pageId, { name: "Pre-restore" });
    const headSeq = store.pageRead(ADA, { pageId: page.pageId, includeBlocks: false }).seq;
    const restored = await store.restoreRevision(ADA, page.pageId, {
      targetRevisionId: ms.revisionId,
      expectedHeadSeq: headSeq,
      opId: "op-rst-gen",
    });
    expect(restored.docGeneration).toBe(2);
    expect(currentGen).toBeGreaterThanOrEqual(1);

    // Send a stale gen=1 yjs_update over WS -> rejected with doc_generation_mismatch!
    const staleDoc = new Y.Doc();
    staleDoc.getText("title").insert(0, "Stale overwrite");
    wsRef.send(
      JSON.stringify({
        type: "yjs_update",
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(staleDoc)).toString("base64"),
        baseDocGeneration: 1,
        opId: "stale-ws-op",
      }),
    );
    await vi.waitFor(() => {
      expect(lastRejectedCode).toBe("doc_generation_mismatch");
    });
    expect(store.pageRead(ADA, { pageId: page.pageId, includeBlocks: false }).title).toBe("Pass 2 Parity");
  });

  it("8. Pass 3 Regressions (A68@3 #1–#4): single CRDT source in Y.XmlFragment('default'), surgical mark-preserving sync, inline structured block order, and clientUpdateId ACK/idempotent replay", async () => {
    const dir = makeTempDir("hq2-s2-a68v3-");
    const store = new PageAuthorityStore({ dataDir: dir });
    const page = await store.createPrivatePage(ADA, {
      workspaceId: "ws-1",
      title: "Multiplayer Convergence",
      initialBlocks: [
        { blockId: "intro", type: "paragraph", text: "Pilot on Friday." },
        {
          blockId: "callout",
          type: "callout",
          title: "Decision",
          text: "Ship only if QA passes.",
          tone: "info",
        },
        { blockId: "end", type: "paragraph", text: "Rollback instructions." },
      ],
    });
    await store.addHumanMember(ADA, page.pageId, { actorId: BEN.actorId, handle: BEN.handle, role: "editor" });
    await store.admitAgent(ADA, page.pageId, {
      actorId: AGENT_NEO.actorId,
      handle: AGENT_NEO.handle,
      harness: "claude",
      supportsIsolation: true,
      isolatedSessionId: "sess-neo",
    });

    // 8a. Inline structured block order inside Y.XmlFragment('default') is ['intro', 'callout', 'end']
    const initYjs = store.getYjsState(ADA, page.pageId);
    const docAda = new Y.Doc();
    const docBen = new Y.Doc();
    Y.applyUpdate(docAda, initYjs.update);
    Y.applyUpdate(docBen, initYjs.update);

    const fragOrder = (doc: Y.Doc) => {
      const f = doc.getXmlFragment("default");
      const out: string[] = [];
      for (let i = 0; i < f.length; i++) {
        out.push(String((f.get(i) as Y.XmlElement).getAttribute("blockId") ?? ""));
      }
      return out;
    };
    expect(fragOrder(docAda)).toEqual(["intro", "callout", "end"]);

    // 8b. Concurrent same-paragraph edits by Ada and Ben directly on Y.XmlFragment('default') converge once (no duplication!)
    const svAda = Y.encodeStateVector(docAda);
    const svBen = Y.encodeStateVector(docBen);
    const adaText = (docAda.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const benText = (docBen.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    // Also apply bold formatting to "Pilot" in Ada's edit
    adaText.format(0, 5, { bold: {} });
    adaText.insert(adaText.length, " Ada.");
    benText.insert(benText.length, " Ben.");

    const adaDelta = Y.encodeStateAsUpdate(docAda, svAda);
    const benDelta = Y.encodeStateAsUpdate(docBen, svBen);

    await store.applyHumanYjsUpdate(ADA, {
      pageId: page.pageId,
      update: adaDelta,
      baseDocGeneration: 1,
      opId: "conc-ada",
    });
    await store.applyHumanYjsUpdate(BEN, {
      pageId: page.pageId,
      update: benDelta,
      baseDocGeneration: 1,
      opId: "conc-ben",
    });

    const agentRead = store.pageRead({ ...AGENT_NEO, isolatedPageId: page.pageId }, {
      pageId: page.pageId,
      includeBlocks: true,
    });
    const storedIntro = (agentRead.blocks.find((b) => b.blockId === "intro") as { text: string }).text;
    expect(["Pilot on Friday. Ada. Ben.", "Pilot on Friday. Ben. Ada."]).toContain(storedIntro);
    expect(agentRead.blocks.map((b) => b.blockId)).toEqual(["intro", "callout", "end"]);
    const mdLine = store
      .exportMarkdown(ADA, page.pageId)
      .markdown.split("\n")
      .find((l) => l.includes("Pilot"));
    expect(mdLine).toBe(storedIntro);

    // 8c. Surgical Y.XmlFragment sync: adding an unrelated Callout preserves bold mark on "Pilot"!
    await store.humanMutateBlocks(BEN, {
      pageId: page.pageId,
      addBlocks: [{ block: { blockId: "callout-2", type: "callout", title: "Note", text: "Second note" } }],
    });
    const postCalloutDoc = new Y.Doc();
    Y.applyUpdate(postCalloutDoc, store.getYjsState(ADA, page.pageId).update);
    const introXmlText = (postCalloutDoc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const deltaOps = introXmlText.toDelta() as Array<{ insert: string; attributes?: Record<string, unknown> }>;
    expect(deltaOps[0]?.insert).toBe("Pilot");
    expect(deltaOps[0]?.attributes).toHaveProperty("bold");
    expect(fragOrder(postCalloutDoc)).toEqual(["intro", "callout", "end", "callout-2"]);

    // 8d. WS clientUpdateId echo in yjs_ack + idempotent duplicate replay
    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanups.push(() => server.close());
    const benTok = server.issueSessionToken(BEN);

    const endDoc = new Y.Doc();
    const acks: Array<{ clientUpdateId?: string; deduplicated?: boolean }> = [];
    const sendReplay = async (updateB64: string, clientUpdateId: string) =>
      new Promise<void>((res, rej) => {
        const ws = new WebSocket(`${bound.wsUrl}/ws/pages/${page.pageId}`, {
          headers: { Authorization: `Bearer ${benTok}`, Origin: bound.url },
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as {
            type: string;
            yjsUpdateBase64?: string;
            clientUpdateId?: string;
            deduplicated?: boolean;
          };
          if (msg.type === "sync_init") {
            ws.send(
              JSON.stringify({
                type: "yjs_update",
                updateBase64: updateB64,
                baseDocGeneration: 1,
                opId: clientUpdateId,
                clientUpdateId,
              }),
            );
          } else if (msg.type === "yjs_ack") {
            acks.push({ clientUpdateId: msg.clientUpdateId, deduplicated: msg.deduplicated });
            ws.close();
            res();
          }
        });
        ws.on("error", rej);
      });

    Y.applyUpdate(endDoc, store.getYjsState(BEN, page.pageId).update);
    const svEnd = Y.encodeStateVector(endDoc);
    const endEl = endDoc.getXmlFragment("default").get(2) as Y.XmlElement;
    const endTxt = endEl.get(0) as Y.XmlText;
    endTxt.insert(endTxt.length, " Verified.");
    const endDeltaB64 = Buffer.from(Y.encodeStateAsUpdate(endDoc, svEnd)).toString("base64");

    await sendReplay(endDeltaB64, "upd_replay_1");
    await sendReplay(endDeltaB64, "upd_replay_1");
    expect(acks).toEqual([
      { clientUpdateId: "upd_replay_1", deduplicated: undefined },
      { clientUpdateId: "upd_replay_1", deduplicated: true },
    ]);
    const finalEnd = (
      store.pageRead(ADA, { pageId: page.pageId, includeBlocks: true }).blocks.find(
        (b) => b.blockId === "end",
      ) as { text: string }
    ).text;
    expect(finalEnd).toBe("Rollback instructions. Verified.");
  });

  it("9. A68@4 regressions: authority initializes legacy Y.XmlFragment once on load and preserves structured block deletion", async () => {
    const dir = makeTempDir("lp-slice2-a68v4-");
    const store1 = new PageAuthorityStore({ dataDir: dir });
    const page = await store1.createPrivatePage(ADA, {
      workspaceId: "ws-v4",
      title: "Upgrade & Replace",
      initialBlocks: [
        { blockId: "intro", type: "paragraph", text: "Pilot on Friday." },
        { blockId: "callout", type: "callout", title: "Decision", text: "Ship only if QA passes.", tone: "info" },
        { blockId: "end", type: "paragraph", text: "Rollback instructions." },
      ],
    });
    await store1.addHumanMember(ADA, page.pageId, { actorId: BEN.actorId, handle: BEN.handle, role: "editor" });

    // Simulate a legacy Slice-1 page on disk whose `.yjs` / `yjsStateBase64` has an empty `default` XmlFragment
    const legacyDoc = new Y.Doc();
    legacyDoc.getText("title").insert(0, "Upgrade & Replace");
    const legacyBytes = Y.encodeStateAsUpdate(legacyDoc);
    const jsonPath = join(dir, "pages", `${page.pageId}.json`);
    const yjsPath = join(dir, "pages", `${page.pageId}.yjs`);
    const rawJson = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
    rawJson.yjsStateBase64 = Buffer.from(legacyBytes).toString("base64");
    writeFileSync(jsonPath, JSON.stringify(rawJson, null, 2), "utf8");
    writeFileSync(yjsPath, legacyBytes);

    // Reopen with a fresh authority (Store 2): even if an operator runs createBackup() FIRST,
    // backup must keep its migrated clone detached so the first getYjsState() still durably persists
    // `default` XmlFragment + marker before serving the first snapshot!
    const store2 = new PageAuthorityStore({ dataDir: dir });
    const preOpenBackup = store2.createBackup();
    expect(preOpenBackup.pages[page.pageId]).toBeTruthy();
    const snapA1 = store2.getYjsState(ADA, page.pageId).update;
    const docA = new Y.Doc();
    Y.applyUpdate(docA, snapA1);

    // Restart room (Store 3) BEFORE anyone types, then reconnect Editor A and open Editor B
    const store3 = new PageAuthorityStore({ dataDir: dir });
    const snapA2 = store3.getYjsState(ADA, page.pageId).update;
    const snapB = store3.getYjsState(BEN, page.pageId).update;
    Y.applyUpdate(docA, snapA2);
    const docB = new Y.Doc();
    Y.applyUpdate(docB, snapB);
    const idsOf = (d: Y.Doc) => {
      const f = d.getXmlFragment("default");
      const out: string[] = [];
      for (let i = 0; i < f.length; i++) {
        const el = f.get(i);
        if (el instanceof Y.XmlElement) out.push(String(el.getAttribute("blockId") ?? ""));
      }
      return out;
    };
    expect(idsOf(docA)).toEqual(["intro", "callout", "end"]);
    expect(idsOf(docB)).toEqual(["intro", "callout", "end"]);
    expect(docA.getMap("meta").get("xmlFragmentInitialized")).toBe(true);

    // Select-all replacement removes the Decision callout; adding a new callout must NOT resurrect the deleted one
    const svBefore = Y.encodeStateVector(docA);
    docA.transact(() => {
      const f = docA.getXmlFragment("default");
      f.delete(0, f.length);
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      t.insert(0, "Replacement plan.");
      p.insert(0, [t]);
      f.insert(0, [p]);
    });
    await store3.applyHumanYjsUpdate(ADA, {
      pageId: page.pageId,
      update: Y.encodeStateAsUpdate(docA, svBefore),
      baseDocGeneration: 1,
      opId: "replace-all-v4",
    });

    const afterReplace = store3.pageRead(ADA, { pageId: page.pageId, includeBlocks: true }).blocks;
    expect(afterReplace.map((b) => b.type)).toEqual(["paragraph"]);
    expect((afterReplace[0] as { text: string }).text).toBe("Replacement plan.");

    await store3.humanMutateBlocks(ADA, {
      pageId: page.pageId,
      addBlocks: [{ block: { blockId: "new-note", type: "callout", title: "Note", text: "Fresh note.", tone: "info" } }],
    });
    const afterAdd = store3.pageRead(ADA, { pageId: page.pageId, includeBlocks: true }).blocks;
    const callouts = afterAdd.filter((b) => b.type === "callout") as Array<{ blockId: string; title?: string }>;
    expect(callouts.map((c) => c.blockId)).toEqual(["new-note"]);
    expect(callouts.map((c) => c.title)).toEqual(["Note"]);

    // Deliberately clearing the entire page and restarting keeps it empty (never re-seeds!)
    const docClear = new Y.Doc();
    Y.applyUpdate(docClear, store3.getYjsState(ADA, page.pageId).update);
    const svClear = Y.encodeStateVector(docClear);
    docClear.transact(() => {
      const f = docClear.getXmlFragment("default");
      f.delete(0, f.length);
    });
    await store3.applyHumanYjsUpdate(ADA, {
      pageId: page.pageId,
      update: Y.encodeStateAsUpdate(docClear, svClear),
      baseDocGeneration: 1,
      opId: "clear-all-v4",
    });
    const store4 = new PageAuthorityStore({ dataDir: dir });
    const reopenedEmpty = new Y.Doc();
    Y.applyUpdate(reopenedEmpty, store4.getYjsState(ADA, page.pageId).update);
    expect(reopenedEmpty.getXmlFragment("default").length).toBe(0);
    expect(store4.pageRead(ADA, { pageId: page.pageId, includeBlocks: true }).blocks).toEqual([]);
  });

  it("10. A88@2 regression: rendered Thread Page tab resolves team configured workspace (default & editorial) for both preview and Enter open", async () => {
    for (const workspaceId of ["default", "editorial"] as const) {
      const home = makeTempDir(`hq2-a88v2-${workspaceId}-`);
      const now = new Date().toISOString();
      const team = {
        id: "team-1",
        name: "alpha",
        repoRoot: "/repo/alpha",
        boardChannel: "alpha",
        createdAt: now,
      };
      const human: PageActor = { actorId: "human:operator", kind: "human", handle: "operator" };
      const agent = {
        id: "s-neo",
        name: "neo",
        boardProfile: "neo",
        teamId: team.id,
        host: "local",
        harness: "codex",
        cwd: team.repoRoot,
        settings: {},
        desiredState: "stopped",
        status: "stopped",
        runtimeMode: "protocol",
        attachedClients: 0,
        queuedWakeups: [],
        createdAt: now,
        lastActivityAt: now,
      };
      const root = {
        id: "msg_11111111-2222-4333-a444-555555555555_1",
        channel: "alpha",
        text: "Design review",
        createdAt: now,
      };
      const summary = {
        id: root.id,
        channel: root.channel,
        title: root.text,
        preview: root.text,
        authorLabel: "operator",
        isHuman: true,
        labels: {},
        replyCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      writeFileSync(
        join(home, "state.json"),
        JSON.stringify({ version: 1, teams: [team], sessions: [agent], hosts: [] }),
      );
      const seedStore = new PageAuthorityStore({ dataDir: join(home, "pages") });
      seedStore.setStandingTeamAdmission({
        teamId: team.id,
        workspaceId,
        designatedHumanOwner: human,
        humanMembers: [{ ...human, role: "editor" }],
        agents: [{ actorId: "neo", handle: "neo", supportsIsolation: true, harness: "codex" }],
        grantedBy: human.actorId,
        grantedAt: now,
      });
      const config = { url: "https://board.invalid" };
      const router = new BoardRouter({
        cwd: home,
        boardConfig: config,
        useDirectHttp: false,
        runner: async (_cmd, args) => ({
          stdout: JSON.stringify(
            args[1] === "read"
              ? { message: root, replies: [] }
              : args[1] === "reply"
                ? { message: { ...root, id: root.id.replace(/_1$/, "_2"), re: root.id } }
                : [],
          ),
          stderr: "",
        }),
      });
      const tmux = {
        listSessions: async () => [],
        hasSession: async () => false,
        listClients: async () => [],
      };
      const daemon = new Hq2Daemon({
        hq2Home: home,
        tmux: tmux as never,
        boardRouter: router,
        enablePlugins: false,
        enableBoardPolling: false,
        installGlobalHooks: false,
      });
      let tui: Awaited<ReturnType<typeof renderTui>> | undefined;
      try {
        await daemon.start({ listenSocket: false });
        router.setConfig(config, home);
        const draft = (await daemon.handleRpcRequest("page.apply", {
          callerSessionId: agent.id,
          threadId: root.id,
          opId: "draft-1",
          ops: [{ key: "intro", op: "propose_block", block: { type: "paragraph", text: "Talk opening." } }],
        })) as { pageId: string };
        const snap = { ...daemon.getSnapshot(), boardConfigured: true, boardStatus: "alpha" };
        const calls: Array<{ requestedWorkspace?: string; materialize?: boolean; pageId?: string; materialized?: boolean }> = [];
        const opened: string[] = [];
        const backend = makeTuiBackend(snap, {
          listBoardThreads: async () => [summary],
          readBoardThread: async () => ({ root, replies: [] }),
          resolveThreadPage: async (params) => {
            const call: { requestedWorkspace?: string; materialize?: boolean; pageId?: string; materialized?: boolean } = {
              requestedWorkspace: params.threadBinding?.workspaceId,
              materialize: params.materialize,
            };
            calls.push(call);
            const r = (await daemon.handleRpcRequest(
              "page.resolveThread",
              params as unknown as Record<string, unknown>,
            )) as ThreadPageResolution;
            call.pageId = r.pageId;
            call.materialized = r.materialized;
            return r;
          },
          mintPageRedeemUrl: async ({ pageId }) => {
            opened.push(pageId);
            return { pageId, url: "https://viewer.invalid/" };
          },
          openUrlInBrowser: () => true,
        });
        tui = await renderTui(
          React.createElement(WorkspaceApp, {
            initialSnapshot: snap,
            backend,
            cwd: team.repoRoot,
          }),
          { columns: 140, rows: 36 },
        );
        for (const input of ["\x1b[A", "\r", "/page\r"]) {
          tui.stdin.write(input);
          await tui.settle();
        }
        expect(calls.length).toBeGreaterThan(0);
        expect(calls[0]).toMatchObject({
          requestedWorkspace: undefined,
          materialize: false,
          materialized: true,
          pageId: draft.pageId,
        });
        tui.stdin.write("\r");
        await tui.settle();
        expect(opened).toEqual([draft.pageId]);
      } finally {
        tui?.unmount();
        await daemon.shutdown({ stopSessions: false });
      }
    }
  });
});
