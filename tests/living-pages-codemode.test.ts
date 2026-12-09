import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PageAuthorityServer,
  PageAuthorityStore,
  runPageCodeMode,
  type PageActor,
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
const NEON: PageActor = {
  actorId: "agent:neon",
  kind: "agent",
  handle: "neon",
  harness: "claude",
  teamId: "team-core",
  audienceScope: "team",
};

async function createTwentyRowTablePage(store: PageAuthorityStore): Promise<string> {
  store.setStandingTeamAdmission({
    teamId: "team-core",
    workspaceId: "ws-cm",
    designatedHumanOwner: { actorId: MEIR.actorId, handle: MEIR.handle },
    humanMembers: [{ actorId: MEIR.actorId, handle: MEIR.handle, role: "editor" }],
    agents: [{ actorId: NEON.actorId, handle: NEON.handle, harness: "claude", supportsIsolation: true }],
    grantedBy: MEIR.actorId,
    grantedAt: new Date().toISOString(),
  });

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
      pageKeys: ["apply", "changes", "read", "readTable"],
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

  it("enforces single atomic page.apply() commit limit and leaves zero mutations when script throws before apply", async () => {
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
    expect(store.pageRead(MEIR, { pageId }).commentThreads).toHaveLength(0);

    // Calling page.apply() twice throws single_commit_limit_exceeded on the 2nd call
    const doubleApply = await runPageCodeMode(store, NEON, {
      pageId,
      opId: "cm-double-apply",
      code: `
        const first = await page.apply([{ key: "c1", op: "comment", text: "First commit" }]);
        await page.apply([{ key: "c2", op: "comment", text: "Second forbidden commit" }]);
        return first;
      `,
    });
    expect(doubleApply.ok).toBe(false);
    expect(doubleApply.errorCode).toBe("single_commit_limit_exceeded");
    expect(doubleApply.applyReceipt?.ok).toBe(true);
    // Only the single first comment exists!
    expect(store.pageRead(MEIR, { pageId }).commentThreads).toHaveLength(1);
    expect(store.pageRead(MEIR, { pageId }).commentThreads![0]!.comments[0]!.text).toBe("First commit");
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

    // Level 2 Code Mode: 1 model-facing page_run call reads table, filters 10 unresolved rows, and submits 1 batch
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
                // Assume agent expects empty evidence (row-10 was edited by human -> stale_target!)
                expectedValue: "",
                expectedType: "text",
                proposedValue: "Auto-verified " + rid,
                rationale: "Batch verification pass",
              },
            ],
          }));
          const receipt = await page.apply(ops);
          return {
            scannedRows: tbl.table.rowOrder.length,
            targetedRows: unresolved.length,
            deliveredCount: receipt.results.filter((r) => r.status === "delivered").length,
            staleKeys: receipt.results.filter((r) => r.status === "stale_target").map((r) => r.key),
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
      deliveredCount: 9,
      staleKeys: ["upd-row-10"],
    });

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
        code: `return "a".repeat(2048);`,
      },
      { maxOutputBytes: 256 },
    );
    expect(maxOutRes.ok).toBe(false);
    expect(maxOutRes.errorCode).toBe("output_limit_exceeded");
  });
});
