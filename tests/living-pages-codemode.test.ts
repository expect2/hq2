import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PageAuthorityServer,
  PageAuthorityStore,
  runPageCodeMode,
  type PageActor,
  type PageReadResult,
  type TableBlock,
  type TableRow,
} from "../src/pages/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const MEIR: PageActor = { actorId: "human:meir", kind: "human", handle: "Meir" };
const DANA: PageActor = { actorId: "human:dana", kind: "human", handle: "Dana" };
const NEON: PageActor = {
  actorId: "agent:neon",
  kind: "agent",
  handle: "neon",
  harness: "claude",
  teamId: "team-core",
  audienceScope: "team",
};
const ASTRA: PageActor = {
  actorId: "agent:astra",
  kind: "agent",
  handle: "astra",
  harness: "codex",
  teamId: "team-core",
  audienceScope: "team",
};

function setupTeam(store: PageAuthorityStore): void {
  store.setStandingTeamAdmission({
    teamId: "team-core",
    workspaceId: "ws-cm",
    designatedHumanOwner: { actorId: MEIR.actorId, handle: MEIR.handle },
    humanMembers: [
      { actorId: MEIR.actorId, handle: MEIR.handle, role: "editor" },
      { actorId: DANA.actorId, handle: DANA.handle, role: "editor" },
    ],
    agents: [
      { actorId: NEON.actorId, handle: NEON.handle, harness: "claude", supportsIsolation: true },
      { actorId: ASTRA.actorId, handle: ASTRA.handle, harness: "codex", supportsIsolation: true },
    ],
    grantedBy: MEIR.actorId,
    grantedAt: new Date().toISOString(),
  });
}

async function createTwentyRowTablePage(store: PageAuthorityStore): Promise<string> {
  setupTeam(store);

  const rows: Record<string, TableRow> = {};
  const rowOrder: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const rid = `row-${String(i).padStart(2, "0")}`;
    rowOrder.push(rid);
    rows[rid] = {
      rowId: rid,
      cells: {
        c_case: { value: `Case ${i}`, version: 1, updatedAt: "", updatedBy: MEIR.actorId },
        c_status: {
          value: i % 2 === 0 ? "unresolved" : "resolved",
          version: 1,
          updatedAt: "",
          updatedBy: MEIR.actorId,
        },
        c_evidence: { value: "", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
      },
      createdAt: "",
      createdBy: MEIR.actorId,
      updatedAt: "",
      updatedBy: MEIR.actorId,
    };
  }

  const created = await store.humanMutateBlocks(MEIR, {
    threadBinding: {
      workspaceId: "ws-cm",
      source: "board",
      threadId: "thr-20-rows",
      teamId: "team-core",
      threadTitle: "20-row verification matrix",
    },
    addBlocks: [
      {
        block: {
          type: "table",
          table: {
            tableId: "tbl-20",
            title: "Verification Matrix",
            columns: [
              { colId: "c_case", name: "Case", type: "text" },
              { colId: "c_status", name: "Status", type: "status", options: ["unresolved", "resolved", "verified"] },
              { colId: "c_evidence", name: "Evidence", type: "text" },
            ],
            rows,
            rowOrder,
          },
        },
      },
    ],
  });
  return created.pageId;
}

/**
 * Builds the exact 200-row shuffled fixture from A57@11 (`code-mode-review-case.json`):
 * - Rows `case-001`..`case-200` in shuffled order `((k * 73 + 18) % 200) + 1` (gcd(73, 200) = 1).
 * - High-severity + available evidence rows are `case-002`, `case-012`, ..., `case-192` (20 rows).
 * - High-severity + waiting evidence rows are `case-007`, `case-017`, ..., `case-197` (20 rows).
 */
async function createA57v11TwoHundredRowPage(
  store: PageAuthorityStore,
  threadId = "thr-a57v11-200",
): Promise<string> {
  setupTeam(store);
  const rows: Record<string, TableRow> = {};
  const rowOrder: string[] = [];

  for (let k = 0; k < 200; k++) {
    const num = ((k * 73 + 18) % 200) + 1;
    const rid = `case-${String(num).padStart(3, "0")}`;
    const isHigh = num % 5 === 2; // 2, 7, 12, 17, ...
    const isAvailable = num % 2 === 0; // even numbers have available evidence
    rowOrder.push(rid);
    rows[rid] = {
      rowId: rid,
      cells: {
        c_severity: { value: isHigh ? "high" : "normal", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
        c_evidence: { value: isAvailable ? "available" : "waiting", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
        c_decision: { value: "open", version: 1, updatedAt: "", updatedBy: MEIR.actorId },
      },
      createdAt: "",
      createdBy: MEIR.actorId,
      updatedAt: "",
      updatedBy: MEIR.actorId,
    };
  }

  const created = await store.humanMutateBlocks(MEIR, {
    threadBinding: {
      workspaceId: "ws-cm",
      source: "board",
      threadId,
      teamId: "team-core",
      threadTitle: "A57@11 200-row Code Mode reliability",
    },
    addBlocks: [
      {
        block: {
          type: "table",
          table: {
            tableId: "tbl-review",
            title: "Case Review Table",
            columns: [
              { colId: "c_severity", name: "Severity", type: "text" },
              { colId: "c_evidence", name: "Evidence", type: "text" },
              { colId: "c_decision", name: "Decision", type: "text" },
            ],
            rows,
            rowOrder,
          },
        },
      },
    ],
  });
  return created.pageId;
}

describe("Living Pages Level 2 Code Mode (page_run — Disposable QuickJS WASM Sandbox)", () => {
  it("blocks require/import/process/fs/fetch/Deno/Bun and leaks zero host env secrets", async () => {
    const prevSecret = process.env.HQ2_CODEMODE_SECRET_CANARY;
    process.env.HQ2_CODEMODE_SECRET_CANARY = "ULTRA_SECRET_TOKEN_XYZ_999";
    cleanups.push(() => {
      if (prevSecret === undefined) delete process.env.HQ2_CODEMODE_SECRET_CANARY;
      else process.env.HQ2_CODEMODE_SECRET_CANARY = prevSecret;
    });

    const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-sec-") });
    const pageId = await createTwentyRowTablePage(store);

    const res = await runPageCodeMode(store, NEON, {
      pageId,
      opId: "cm-sec-probe-1",
      code: `
        const globals = {
          hasRequire: typeof require !== "undefined",
          hasProcess: typeof process !== "undefined",
          hasFetch: typeof fetch !== "undefined",
          hasBun: typeof Bun !== "undefined",
          hasDeno: typeof Deno !== "undefined",
          hasFs: typeof fs !== "undefined",
          hasGlobalProcess: typeof globalThis.process !== "undefined",
          pageKeys: Object.keys(page).sort(),
          isFrozen: Object.isFrozen(page),
        };
        let importBlocked = false;
        try {
          await import("node:fs");
        } catch (e) {
          importBlocked = true;
        }
        return { ...globals, importBlocked };
      `,
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      hasRequire: false,
      hasProcess: false,
      hasFetch: false,
      hasBun: false,
      hasDeno: false,
      hasFs: false,
      hasGlobalProcess: false,
      pageKeys: ["apply", "changes", "read", "readTable", "stageApply"],
      isFrozen: true,
      importBlocked: true,
    });
    expect(JSON.stringify(res)).not.toContain("ULTRA_SECRET_TOKEN_XYZ_999");
  });

  it("terminates infinite loops on timeout and enforces 32MB QuickJS memory cap", async () => {
    const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-limits-") });
    const pageId = await createTwentyRowTablePage(store);

    const loopRes = await runPageCodeMode(store, NEON, {
      pageId,
      opId: "cm-infinite-loop",
      timeoutMs: 350,
      code: `while (true) {}`,
    });
    expect(loopRes.ok).toBe(false);
    expect(loopRes.errorCode).toBe("timeout_exceeded");
    expect(loopRes.metrics.durationMs).toBeLessThan(3_000);

    const oomRes = await runPageCodeMode(
      store,
      NEON,
      {
        pageId,
        opId: "cm-oom",
        timeoutMs: 3_000,
        code: `
          const chunks = [];
          for (let i = 0; i < 200000; i++) {
            chunks.push({ i, payload: "x".repeat(256) + i });
          }
          return chunks.length;
        `,
      },
      { memoryLimitBytes: 8 * 1024 * 1024 },
    );
    expect(oomRes.ok).toBe(false);
    expect(oomRes.errorCode).toBe("memory_limit_exceeded");
  });

  it("enforces deferred host-only single commit: second page.apply() fails AND leaves zero mutations on error", async () => {
    const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-atomic-") });
    const pageId = await createTwentyRowTablePage(store);

    // Throwing before page.apply leaves zero mutations
    const failBefore = await runPageCodeMode(store, NEON, {
      pageId,
      opId: "cm-throw-before",
      code: `
        const tbl = await page.readTable("tbl-20");
        if (tbl.table.rowOrder.length === 20) {
          throw new Error("Abort before commit!");
        }
        await page.apply([{ key: "c", op: "comment", text: "should never run" }]);
      `,
    });
    expect(failBefore.ok).toBe(false);
    expect(failBefore.applyReceipt).toBeUndefined();
    expect(failBefore.metrics.applyCalls).toBe(0);
    expect(store.pageRead(MEIR, { pageId }).commentThreads).toHaveLength(0);

    // Calling page.apply() twice rejects with single_commit_limit_exceeded AND because commit is deferred until guest exit,
    // ZERO comments are committed!
    const doubleApply = await runPageCodeMode(store, NEON, {
      pageId,
      opId: "cm-double-apply",
      code: `
        const first = await page.apply([{ key: "c1", op: "comment", text: "First staged commit" }]);
        await page.apply([{ key: "c2", op: "comment", text: "Second forbidden commit" }]);
        return first;
      `,
    });
    expect(doubleApply.ok).toBe(false);
    expect(doubleApply.errorCode).toBe("single_commit_limit_exceeded");
    expect(doubleApply.applyReceipt).toBeUndefined();
    expect(doubleApply.metrics.applyCalls).toBe(0);
    expect(store.pageRead(MEIR, { pageId }).commentThreads).toHaveLength(0);
  });

  it("executes 20-row table filter+transform in 1 page_run call, preserves concurrent human edit as stale_target, and matches direct page_apply bit-for-bit (also works on built dist worker)", async () => {
    const storeCodeMode = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-20a-") });
    const storeDirect = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-20b-") });
    const pageIdA = await createTwentyRowTablePage(storeCodeMode);
    const pageIdB = await createTwentyRowTablePage(storeDirect);

    // Simulate a human editing row-10 on BOTH pages so cell conflict reporting is verified
    await storeCodeMode.humanEditTableCell(MEIR, pageIdA, {
      tableId: "tbl-20",
      rowId: "row-10",
      colId: "c_evidence",
      value: "Human verified row 10 manually",
    });
    await storeDirect.humanEditTableCell(MEIR, pageIdB, {
      tableId: "tbl-20",
      rowId: "row-10",
      colId: "c_evidence",
      value: "Human verified row 10 manually",
    });

    // Level 2 Code Mode: 1 model-facing page_run call reads table, filters 10 unresolved rows, and stages 1 batch
    const builtWorker = resolve(import.meta.dirname, "..", "dist", "page-codemode-worker.mjs");
    const runRes = await runPageCodeMode(
      storeCodeMode,
      NEON,
      {
        pageId: pageIdA,
        opId: "op-20row-transform",
        code: `
          const tbl = await page.readTable("tbl-20");
          const unresolved = tbl.table.rowOrder.filter(
            (rid) => tbl.table.rows[rid].cells.c_status.value === "unresolved"
          );
          const ops = unresolved.map((rid) => ({
            key: "upd-" + rid,
            op: "propose_edit",
            tableId: "tbl-20",
            cells: [
              {
                rowId: rid,
                colId: "c_evidence",
                expectedValue: "",
                expectedType: "text",
                proposedValue: "Auto-verified " + rid,
                rationale: "Batch verification pass",
              },
            ],
          }));
          await page.apply(ops);
          return {
            scannedRows: tbl.table.rowOrder.length,
            targetedRows: unresolved.length,
          };
        `,
      },
      { workerPath: builtWorker },
    );

    expect(runRes.ok).toBe(true);
    expect(runRes.metrics.readCalls).toBe(1);
    expect(runRes.metrics.applyCalls).toBe(1);
    expect(runRes.result).toEqual({
      scannedRows: 20,
      targetedRows: 10,
    });
    expect(runRes.applyReceipt!.results.filter((r) => r.status === "delivered")).toHaveLength(9);
    expect(runRes.applyReceipt!.results.filter((r) => r.status === "stale_target").map((r) => r.key)).toEqual([
      "upd-row-10",
    ]);

    // Compare against direct page_apply on identical page -> exact same per-key statuses & cell outcomes!
    const directRead = storeDirect.pageRead(NEON, { pageId: pageIdB, tableId: "tbl-20" });
    const directTbl = directRead.blocks[0] as TableBlock;
    const directOps = directTbl.table.rowOrder
      .filter((rid) => directTbl.table.rows[rid]!.cells.c_status!.value === "unresolved")
      .map((rid) => ({
        key: `upd-${rid}`,
        op: "propose_edit" as const,
        tableId: "tbl-20",
        cells: [
          {
            rowId: rid,
            colId: "c_evidence",
            expectedValue: "",
            expectedType: "text" as const,
            proposedValue: `Auto-verified ${rid}`,
            rationale: "Batch verification pass",
          },
        ],
      }));
    const directReceipt = await storeDirect.pageApply(NEON, {
      pageId: pageIdB,
      opId: "op-20row-transform",
      ops: directOps,
    });

    const normalize = (items: typeof directReceipt.results) =>
      items.map((r) => ({
        key: r.key,
        op: r.op,
        status: r.status,
        cellOutcomes: r.cellOutcomes,
      }));
    expect(normalize(runRes.applyReceipt!.results)).toEqual(normalize(directReceipt.results));

    // Human edit on row-10 is strictly preserved on page A
    const finalTblA = storeCodeMode.pageRead(MEIR, { pageId: pageIdA }).blocks[0] as TableBlock;
    expect(finalTblA.table.rows["row-10"]!.cells.c_evidence!.value).toBe("Human verified row 10 manually");

    // Also verify HTTP POST /api/pages/:pageId/run works over PageAuthorityServer
    const server = new PageAuthorityServer({ store: storeCodeMode });
    const bound = await server.start();
    cleanups.push(() => server.close());
    const neonToken = server.issueSessionToken(NEON);
    const httpRun = await fetch(`${bound.url}/api/pages/${pageIdA}/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${neonToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        opId: "cm-http-read-only",
        code: `const c = await page.changes(0); return { seq: c.seq, count: c.changes.length };`,
      }),
    });
    expect(httpRun.status).toBe(200);
    const httpJson = (await httpRun.json()) as { ok: boolean; result: { seq: number; count: number } };
    expect(httpJson.ok).toBe(true);
    expect(httpJson.result.count).toBeGreaterThan(0);
  });

  it("refuses work helpers and enforces max host RPC calls and output size caps", async () => {
    const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-cm-caps-") });
    const pageId = await createTwentyRowTablePage(store);

    const workHelper: PageActor = {
      ...NEON,
      actorId: "agent:work-helper",
      sessionKind: "work",
    };
    await expect(
      runPageCodeMode(store, workHelper, {
        pageId,
        opId: "cm-work-denied",
        code: `return await page.read();`,
      }),
    ).rejects.toMatchObject({ code: "work_helper_forbidden", statusCode: 403 });

    const maxCallsRes = await runPageCodeMode(
      store,
      NEON,
      {
        pageId,
        opId: "cm-max-calls",
        code: `
          for (let i = 0; i < 10; i++) {
            await page.changes(0);
          }
          return "done";
        `,
      },
      { maxHostCalls: 3 },
    );
    expect(maxCallsRes.ok).toBe(false);
    expect(maxCallsRes.errorCode).toBe("max_calls_exceeded");

    const maxOutRes = await runPageCodeMode(
      store,
      NEON,
      {
        pageId,
        opId: "cm-max-out",
        code: `
          await page.stageApply([{ key: "c1", op: "comment", text: "must NOT commit when output exceeds cap" }]);
          return "a".repeat(2048);
        `,
      },
      { maxOutputBytes: 256 },
    );
    expect(maxOutRes.ok).toBe(false);
    expect(maxOutRes.errorCode).toBe("output_limit_exceeded");
    expect(maxOutRes.applyReceipt).toBeUndefined();
    expect(store.pageRead(MEIR, { pageId }).commentThreads).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // A57@11 Code Mode Reliability Gate (200-row fixture + restart replay + failures)
  // -------------------------------------------------------------------------

  it("A57@11 200-row reliability: concurrent human edit + reorder between read and commit, 19 pending + 1 stale, 1 peer Ask (case-032) + 1 skipped (case-072), restart replay without re-running guest, in-flight dedup, and 409 on payload change", async () => {
    const dataDir = makeTempDir("hq2-a57v11-200-");
    const store = new PageAuthorityStore({ dataDir });
    const pageId = await createA57v11TwoHundredRowPage(store);

    const server = new PageAuthorityServer({ store });
    const bound = await server.start();
    cleanups.push(() => server.close());
    const danaToken = server.issueSessionToken(DANA);

    const reviewProgram = `
      const tbl = await page.readTable("tbl-review");
      const targets = tbl.table.rowOrder.filter((rid) => {
        const r = tbl.table.rows[rid];
        return r.cells.c_severity.value === "high" && r.cells.c_evidence.value === "available";
      });
      const cells = targets.map((rid) => ({
        rowId: rid,
        colId: "c_decision",
        expectedValue: tbl.table.rows[rid].cells.c_decision.value,
        expectedType: "text",
        expectedVersion: tbl.table.rows[rid].cells.c_decision.version,
        proposedValue: "ready for review",
        rationale: "High-severity case with available evidence",
      }));
      await page.stageApply([
        {
          key: "decisions",
          op: "propose_edit",
          tableId: "tbl-review",
          cells,
          rationale: "Mark all 20 high-severity available-evidence cases ready for review",
        },
        {
          key: "ask-case-032",
          op: "ask_peer",
          dependsOn: ["decisions:case-032"],
          refOpKey: "decisions",
          recipientIds: [page.input.peerId],
          tableId: "tbl-review",
          targetRowIds: ["case-032"],
          instruction: "Check case-032 proposal",
        },
        {
          key: "ask-case-072",
          op: "ask_peer",
          dependsOn: ["decisions:case-072"],
          refOpKey: "decisions",
          recipientIds: [page.input.peerId],
          tableId: "tbl-review",
          targetRowIds: ["case-072"],
          instruction: "Check case-072 proposal",
        },
      ]);
      return { matchedCount: targets.length };
    `;

    let workerSpawns = 0;
    const req = {
      pageId,
      opId: "op-a57v11-review-200",
      code: reviewProgram,
      input: { peerId: ASTRA.actorId },
    };

    // Pause deterministically between read and host commit while two humans edit & reorder!
    const firstRun = await runPageCodeMode(store, NEON, req, {
      onWorkerSpawned: () => {
        workerSpawns += 1;
      },
      onAfterRead: async () => {
        // Human 1 changes case-072 decision to "wait for site report"
        await store.humanEditTableCell(MEIR, pageId, {
          tableId: "tbl-review",
          rowId: "case-072",
          colId: "c_decision",
          value: "wait for site report",
        });
        // Human 2 reverses the visible row order
        const liveTbl = store.pageRead(DANA, { pageId, tableId: "tbl-review" }).blocks[0] as TableBlock;
        await store.humanReorderTableRows(DANA, pageId, "tbl-review", [...liveTbl.table.rowOrder].reverse());
      },
    });

    expect(workerSpawns).toBe(1);
    expect(firstRun.ok).toBe(true);
    expect(firstRun.deduplicated).toBe(false);
    expect(firstRun.result).toEqual({ matchedCount: 20 });
    expect(firstRun.metrics.applyCalls).toBe(1);

    // Verify from a SECOND authenticated client (Dana via HTTP GET /api/pages/:pageId)
    const danaResp = await fetch(`${bound.url}/api/pages/${pageId}`, {
      headers: { Authorization: `Bearer ${danaToken}` },
    });
    expect(danaResp.status).toBe(200);
    const danaView = (await danaResp.json()) as PageReadResult;

    // 1 pending proposal group with exact 19 pending rows + 1 stale row (case-072)
    expect(danaView.proposals).toHaveLength(1);
    const proposalGroup = danaView.proposals![0]!;
    expect(proposalGroup.kind).toBe("table_cells");
    const pendingRows = proposalGroup.tableCellItems!
      .filter((i) => i.status === "pending")
      .map((i) => i.rowId)
      .sort();
    const staleRows = proposalGroup.tableCellItems!
      .filter((i) => i.status === "stale")
      .map((i) => i.rowId)
      .sort();

    expect(pendingRows).toEqual([
      "case-002",
      "case-012",
      "case-022",
      "case-032",
      "case-042",
      "case-052",
      "case-062",
      "case-082",
      "case-092",
      "case-102",
      "case-112",
      "case-122",
      "case-132",
      "case-142",
      "case-152",
      "case-162",
      "case-172",
      "case-182",
      "case-192",
    ]);
    expect(staleRows).toEqual(["case-072"]);

    // Human edit on case-072 is preserved; ZERO accepted edits by agent on any cell
    const liveTbl = danaView.blocks[0] as TableBlock;
    expect(liveTbl.table.rows["case-072"]!.cells.c_decision!.value).toBe("wait for site report");
    for (const rid of pendingRows) {
      expect(liveTbl.table.rows[rid]!.cells.c_decision!.value).toBe("open");
    }

    // Exact 1 peer Ask created for case-032, 0 for case-072 (skipped_dependency)
    expect(danaView.asks).toHaveLength(1);
    expect(danaView.asks![0]!.targetRowIds).toEqual(["case-032"]);
    expect(danaView.tasks).toHaveLength(1);
    expect(firstRun.applyReceipt!.results.find((r) => r.key === "ask-case-032")!.status).toBe("delivered");
    expect(firstRun.applyReceipt!.results.find((r) => r.key === "ask-case-072")!.status).toBe("skipped_dependency");

    // Simulate dropped response after commit: mutate the table AGAIN, restart PageAuthorityStore from disk,
    // and retry page_run with the same opId -> returns exact stored receipt WITHOUT spawning/re-evaluating guest!
    await store.humanEditTableCell(MEIR, pageId, {
      tableId: "tbl-review",
      rowId: "case-002",
      colId: "c_decision",
      value: "escalated by human after commit",
    });

    const reloadedStore = new PageAuthorityStore({ dataDir });
    let retrySpawns = 0;
    const retried = await runPageCodeMode(reloadedStore, NEON, req, {
      onWorkerSpawned: () => {
        retrySpawns += 1;
      },
    });
    expect(retrySpawns).toBe(0); // NEVER spawned or re-evaluated against the newer table!
    expect(retried.ok).toBe(true);
    expect(retried.deduplicated).toBe(true);
    expect(retried.applyReceipt).toEqual(firstRun.applyReceipt);
    const afterRetryView = reloadedStore.pageRead(DANA, { pageId });
    expect(afterRetryView.proposals).toHaveLength(1);
    expect(afterRetryView.tasks).toHaveLength(1);

    // Reusing same opId with changed code or changed input rejects with 409 idempotency_payload_mismatch
    await expect(
      runPageCodeMode(reloadedStore, NEON, {
        ...req,
        code: `${reviewProgram}\n// modified`,
      }),
    ).rejects.toMatchObject({ code: "idempotency_payload_mismatch", statusCode: 409 });

    await expect(
      runPageCodeMode(reloadedStore, NEON, {
        ...req,
        input: { peerId: "agent:someone-else" },
      }),
    ).rejects.toMatchObject({ code: "idempotency_payload_mismatch", statusCode: 409 });

    // Concurrent in-flight deduplication: overlapping duplicates share one worker & one outcome,
    // while mismatched in-flight payload rejects with 409
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((r) => {
      releaseRead = r;
    });
    let readEntered!: () => void;
    const waitForRead = new Promise<void>((r) => {
      readEntered = r;
    });
    let inFlightSpawns = 0;
    const inFlightReq = {
      pageId,
      opId: "op-inflight-dedup-1",
      code: `const c = await page.changes(0); return { seq: c.seq };`,
    };
    const p1 = runPageCodeMode(reloadedStore, NEON, inFlightReq, {
      onWorkerSpawned: () => {
        inFlightSpawns += 1;
      },
      onAfterRead: async () => {
        readEntered();
        await readPaused;
      },
    });
    await waitForRead;
    const p2 = runPageCodeMode(reloadedStore, NEON, inFlightReq, {
      onWorkerSpawned: () => {
        inFlightSpawns += 1;
      },
    });
    const pMismatch = runPageCodeMode(reloadedStore, NEON, {
      ...inFlightReq,
      code: `return { different: true };`,
    });
    await expect(pMismatch).rejects.toMatchObject({
      code: "idempotency_payload_mismatch",
      statusCode: 409,
    });
    releaseRead();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(inFlightSpawns).toBe(1);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r2.deduplicated).toBe(true);
    expect(r2.result).toEqual(r1.result);
  });

  it("A57@11 fresh-run failure cases: (a) throw after staging batch, (b) timeout after staging batch, (c) admission revoked after read and before commit (plus read-only revocation) all leave ZERO effects", async () => {
    // (a) Program stages batch via page.apply(ops) then throws -> 0 proposals, 0 tasks, 0 accepted edits
    {
      const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a57v11-fail-a-") });
      const pageId = await createA57v11TwoHundredRowPage(store, "thr-fail-a");
      const res = await runPageCodeMode(store, NEON, {
        pageId,
        opId: "op-fail-throw-after-stage",
        code: `
          await page.readTable("tbl-review");
          await page.apply([
            {
              key: "d",
              op: "propose_edit",
              tableId: "tbl-review",
              cells: [{ rowId: "case-032", colId: "c_decision", expectedValue: "open", expectedType: "text", proposedValue: "ready for review" }],
            },
            {
              key: "ask",
              op: "ask_peer",
              dependsOn: ["d:case-032"],
              recipientIds: ["agent:astra"],
              instruction: "Check case-032",
            },
          ]);
          throw new Error("Simulated crash after staging batch!");
        `,
      });
      expect(res.ok).toBe(false);
      expect(res.applyReceipt).toBeUndefined();
      expect(res.metrics.applyCalls).toBe(0);
      const state = store.pageRead(MEIR, { pageId });
      expect(state.proposals).toHaveLength(0);
      expect(state.tasks).toHaveLength(0);
      expect((state.blocks[0] as TableBlock).table.rows["case-032"]!.cells.c_decision!.value).toBe("open");
    }

    // (b) Deadline/timeout after staging batch -> 0 proposals, 0 tasks, 0 accepted edits
    {
      const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a57v11-fail-b-") });
      const pageId = await createA57v11TwoHundredRowPage(store, "thr-fail-b");
      const res = await runPageCodeMode(store, NEON, {
        pageId,
        opId: "op-fail-timeout-after-stage",
        timeoutMs: 300,
        code: `
          await page.readTable("tbl-review");
          await page.stageApply([
            {
              key: "d",
              op: "propose_edit",
              tableId: "tbl-review",
              cells: [{ rowId: "case-032", colId: "c_decision", expectedValue: "open", expectedType: "text", proposedValue: "ready for review" }],
            },
          ]);
          while (true) {}
        `,
      });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("timeout_exceeded");
      expect(res.applyReceipt).toBeUndefined();
      const state = store.pageRead(MEIR, { pageId });
      expect(state.proposals).toHaveLength(0);
      expect(state.tasks).toHaveLength(0);
      expect((state.blocks[0] as TableBlock).table.rows["case-032"]!.cells.c_decision!.value).toBe("open");
    }

    // (c) Agent admission revoked after read and before commit -> 403, 0 proposals, 0 tasks, 0 accepted edits
    {
      const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a57v11-fail-c-") });
      const pageId = await createA57v11TwoHundredRowPage(store, "thr-fail-c");
      await expect(
        runPageCodeMode(
          store,
          NEON,
          {
            pageId,
            opId: "op-fail-revoked-before-commit",
            code: `
              await page.readTable("tbl-review");
              await page.stageApply([
                {
                  key: "d",
                  op: "propose_edit",
                  tableId: "tbl-review",
                  cells: [{ rowId: "case-032", colId: "c_decision", expectedValue: "open", expectedType: "text", proposedValue: "ready for review" }],
                },
                {
                  key: "ask",
                  op: "ask_peer",
                  dependsOn: ["d:case-032"],
                  recipientIds: ["agent:astra"],
                  instruction: "Check case-032",
                },
              ]);
              return { ok: true };
            `,
          },
          {
            onBeforeCommit: async () => {
              await store.removeMember(MEIR, pageId, NEON.actorId);
            },
          },
        ),
      ).rejects.toMatchObject({ code: "access_denied", statusCode: 403 });

      const state = store.pageRead(MEIR, { pageId });
      expect(state.proposals).toHaveLength(0);
      expect(state.tasks).toHaveLength(0);
      expect((state.blocks[0] as TableBlock).table.rows["case-032"]!.cells.c_decision!.value).toBe("open");
    }

    // (d) Read-only run revoked mid-run before releasing result -> 403, ZERO page data released
    {
      const store = new PageAuthorityStore({ dataDir: makeTempDir("hq2-a57v11-fail-d-") });
      const pageId = await createA57v11TwoHundredRowPage(store, "thr-fail-d");
      await expect(
        runPageCodeMode(
          store,
          NEON,
          {
            pageId,
            opId: "op-fail-revoked-readonly",
            code: `
              const tbl = await page.readTable("tbl-review");
              return { secretRowCount: tbl.table.rowOrder.length };
            `,
          },
          {
            onBeforeCommit: async () => {
              await store.removeMember(MEIR, pageId, NEON.actorId);
            },
          },
        ),
      ).rejects.toMatchObject({ code: "access_denied", statusCode: 403 });
    }
  });

  it("A66@1 RECEIPT + Hydrogen stdoutBuf cap: child exiting on page.applied preserves durable PageRunReceipt for zero-worker replay, and unbounded newline-free worker stdout is killed cleanly", async () => {
    const dataDir = makeTempDir("hq2-a66-receipt-");
    const store = new PageAuthorityStore({ dataDir });
    const pageId = await createA57v11TwoHundredRowPage(store, "thr-a66-exit");

    const code = `
      const tbl = await page.readTable("tbl-review");
      const targets = tbl.table.rowOrder.filter((rid) => {
        const r = tbl.table.rows[rid];
        return r.cells.c_severity.value === "high" && r.cells.c_evidence.value === "available";
      });
      const cells = targets.map((rid) => ({
        rowId: rid,
        colId: "c_decision",
        expectedValue: tbl.table.rows[rid].cells.c_decision.value,
        expectedType: "text",
        expectedVersion: tbl.table.rows[rid].cells.c_decision.version,
        proposedValue: "ready for review",
      }));
      await page.apply([
        { key: "edits", op: "propose_edit", tableId: "tbl-review", cells },
        { key: "ask-032", op: "ask_peer", dependsOn: ["edits:case-032"], refOpKey: "edits", recipientIds: ["agent:astra"], tableId: "tbl-review", targetRowIds: ["case-032"], instruction: "Check 032" },
      ]);
      return targets.length;
    `;
    const req = { pageId, opId: "crash-on-page-applied", code };

    const childScript = `
      import { readFileSync } from "node:fs";
      import { PageAuthorityStore, runPageCodeMode } from "./src/pages/index.ts";
      const { dataDir, actor, req } = JSON.parse(readFileSync(0, "utf8"));
      const authority = new PageAuthorityStore({ dataDir });
      authority.onPageEvent((id, ev) => {
        if (id === req.pageId && ev.type === "page.applied") process.exit(73);
      });
      await runPageCodeMode(authority, actor, req);
    `;
    const exited = spawnSync(process.execPath, ["-e", childScript], {
      cwd: resolve(import.meta.dirname, ".."),
      input: JSON.stringify({ dataDir, actor: NEON, req }),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(exited.status, exited.stderr).toBe(73);

    const restarted = new PageAuthorityStore({ dataDir });
    await restarted.humanEditTableCell(MEIR, pageId, {
      tableId: "tbl-review",
      rowId: "case-002",
      colId: "c_decision",
      value: "mutated after crash",
    });
    let spawned = 0;
    const replay = await runPageCodeMode(restarted, NEON, req, {
      onWorkerSpawned: () => {
        spawned += 1;
      },
    });
    expect(spawned).toBe(0);
    expect(replay).toMatchObject({ ok: true, deduplicated: true, result: 20 });
    expect(replay.applyReceipt?.ok).toBe(true);

    // Hydrogen _126 stdoutBuf cap: misbehaving worker flooding stdout without newlines is killed cleanly
    const floodWorkerPath = join(makeTempDir("hq2-flood-"), "flood-worker.mjs");
    writeFileSync(
      floodWorkerPath,
      `process.stdout.write("A".repeat(400_000)); setTimeout(() => {}, 5000);\n`,
      "utf8",
    );
    const floodRes = await runPageCodeMode(
      restarted,
      NEON,
      { pageId, opId: "stdout-flood-test", code: `return 1;` },
      { workerPath: floodWorkerPath, maxOutputBytes: 1024 },
    );
    expect(floodRes.ok).toBe(false);
    expect(floodRes.errorCode).toBe("output_limit_exceeded");
  });
});
