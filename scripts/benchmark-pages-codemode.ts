/**
 * Living Pages Level 2 Code Mode Benchmark
 *
 * Benchmarks 3 MCP execution strategies against a real loopback
 * `PageAuthorityServer` + `Hq2McpServer` (HTTP JSON-RPC 2.0 `tools/call` with
 * per-session Bearer auth, forwarded over `/api/service/rpc` to `PageAuthorityStore`
 * and disposable QuickJS WASM `runPageCodeMode`) on identical 20-row and 200-row
 * Living Page tables:
 *
 *   1. Individual tool calls: `1 page_read` + `N` sequential `page_apply` calls (1 row/call)
 *   2. Level 1 Batched (`page_apply`): `1 page_read` + `1` batched `page_apply` call (2 round trips)
 *   3. Level 2 Code Mode (`page_run` QuickJS WASM): `1` single `page_run` call (1 round trip)
 *
 * Usage:
 *   bun run scripts/benchmark-pages-codemode.ts
 *   bun run scripts/benchmark-pages-codemode.ts --iterations=5 --warmup=1
 *   bun run scripts/benchmark-pages-codemode.ts --json-only
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Hq2McpServer, type Hq2McpServerHost } from "../src/daemon/mcp-server.js";
import {
  PageAuthorityServer,
  PageAuthorityStore,
  forwardToLiveAuthority,
  type PageActor,
  type PageApplyReceipt,
  type PageReadResult,
  type PageRunResult,
  type TableBlock,
  type TableCellProposalItem,
  type TableColumn,
  type TableRow,
} from "../src/pages/index.js";
import type { AgentSession } from "../src/shared/protocol.js";

export type BenchmarkStrategyId = "individual" | "batched" | "codemode";

export interface LatencyStatsMs {
  min: number;
  median: number;
  mean: number;
  p95: number;
  max: number;
  samples: number[];
}

export interface TransferBytesStats {
  requestBytes: number;
  responseBytes: number;
  totalBytes: number;
}

export interface StrategyBenchmarkResult {
  strategy: BenchmarkStrategyId;
  label: string;
  roundTrips: number;
  latencyMs: LatencyStatsMs;
  transferBytes: TransferBytesStats;
  proposedCellCount: number;
  proposalGroupCount: number;
}

export interface EquivalenceReport {
  verified: boolean;
  totalRows: number;
  matchingRows: number;
  unchangedRows: number;
  proposedCellsPerStrategy: Record<BenchmarkStrategyId, number>;
  finalCellsIdenticalAcrossAllModes: boolean;
  zeroPrematureMutations: boolean;
  zeroSilentDataLoss: boolean;
}

export interface ScenarioBenchmarkResult {
  scenarioId: "20-row" | "200-row";
  title: string;
  tableId: string;
  filterDescription: string;
  totalRows: number;
  matchingRows: number;
  warmupRuns: number;
  measuredIterations: number;
  strategies: Record<BenchmarkStrategyId, StrategyBenchmarkResult>;
  comparisons: {
    roundTripReductionVsIndividual: number;
    roundTripReductionVsBatched: number;
    bytesSavedVsIndividualBytes: number;
    bytesReductionVsIndividualPct: number;
    bytesSavedVsBatchedBytes: number;
    bytesReductionVsBatchedPct: number;
    medianSpeedupVsIndividual: number;
    medianLatencyRatioVsBatched: number;
  };
  equivalence: EquivalenceReport;
}

export interface BenchmarkReport {
  benchmark: "living-pages-codemode";
  timestamp: string;
  runtime: {
    platform: string;
    arch: string;
    execPath: string;
    bunVersion: string | null;
    nodeVersion: string;
  };
  config: {
    warmupRuns: number;
    iterations: number;
  };
  scenarios: ScenarioBenchmarkResult[];
}

export interface BenchmarkOptions {
  iterations?: number;
  warmupRuns?: number;
}

interface ScenarioSpec {
  scenarioId: "20-row" | "200-row";
  title: string;
  tableId: string;
  filterDescription: string;
  targetColId: string;
  totalRows: number;
  expectedMatchingRows: number;
  columns: TableColumn[];
  buildRows: () => { rows: Record<string, TableRow>; rowOrder: string[] };
  matchesRow: (row: TableRow) => boolean;
  computeProposedValue: (rowId: string, row: TableRow) => string;
  rationale: string;
  codeModeProgram: string;
}

interface McpCallMetrics {
  roundTrips: number;
  requestBytes: number;
  responseBytes: number;
  totalBytes: number;
}

interface SingleRunOutcome {
  pageId: string;
  durationMs: number;
  metrics: McpCallMetrics;
  proposedCellCount: number;
  proposalGroupCount: number;
}

const BENCH_WORKSPACE_ID = "ws-bench";
const BENCH_TEAM_ID = "team-bench";

const HUMAN_REVIEWER: PageActor = {
  actorId: "human:reviewer",
  kind: "human",
  handle: "Reviewer",
};

const BENCH_AGENT_ACTOR: PageActor = {
  actorId: "agent:bench-agent",
  kind: "agent",
  handle: "bench-agent",
  harness: "claude",
  teamId: BENCH_TEAM_ID,
  audienceScope: "team",
};

function makeBenchAgentSession(cwd: string): AgentSession {
  const now = new Date().toISOString();
  return {
    id: "sess-bench-agent",
    name: "bench-agent",
    kind: "agent",
    teamId: BENCH_TEAM_ID,
    host: "local",
    harness: "claude",
    settings: {},
    cwd,
    tmuxSession: "hq2-bench-agent",
    desiredState: "running",
    status: "waiting_for_input",
    attachedClients: 0,
    queuedWakeups: [],
    restartCountWindow: [],
    createdAt: now,
    lastActivityAt: now,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computeLatencyStats(samples: number[]): LatencyStatsMs {
  if (samples.length === 0) {
    return { min: 0, median: 0, mean: 0, p95: 0, max: 0, samples: [] };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: round2(sorted[0]!),
    median: round2(median),
    mean: round2(sum / sorted.length),
    p95: round2(sorted[p95Idx]!),
    max: round2(sorted[sorted.length - 1]!),
    samples: samples.map(round2),
  };
}

function buildTwentyRowSpec(): ScenarioSpec {
  const tableId = "tbl-bench-20";
  const targetColId = "c_evidence";
  const rationale = "Automated verification pass for unresolved cases";

  return {
    scenarioId: "20-row",
    title: "20-Row Verification Matrix",
    tableId,
    filterDescription: 'status === "unresolved" (10 of 20 rows)',
    targetColId,
    totalRows: 20,
    expectedMatchingRows: 10,
    columns: [
      { colId: "c_case", name: "Case", type: "text" },
      { colId: "c_severity", name: "Severity", type: "text" },
      {
        colId: "c_status",
        name: "Status",
        type: "status",
        options: ["unresolved", "resolved", "verified"],
      },
      { colId: "c_evidence", name: "Evidence", type: "text" },
      { colId: "c_notes", name: "Notes", type: "text" },
    ],
    buildRows: () => {
      const rows: Record<string, TableRow> = {};
      const rowOrder: string[] = [];
      for (let i = 1; i <= 20; i++) {
        const rid = `row-${String(i).padStart(2, "0")}`;
        const status = i % 2 === 0 ? "unresolved" : "resolved";
        const severity = i % 4 === 0 ? "high" : "normal";
        rowOrder.push(rid);
        rows[rid] = {
          rowId: rid,
          cells: {
            c_case: { value: `Case ${String(i).padStart(2, "0")}`, version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_severity: { value: severity, version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_status: { value: status, version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_evidence: { value: "", version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_notes: {
              value: `Context summary for ${rid}: awaiting structured evidence verification across checklist gates.`,
              version: 1,
              updatedAt: "",
              updatedBy: HUMAN_REVIEWER.actorId,
            },
          },
          createdAt: "",
          createdBy: HUMAN_REVIEWER.actorId,
          updatedAt: "",
          updatedBy: HUMAN_REVIEWER.actorId,
        };
      }
      return { rows, rowOrder };
    },
    matchesRow: (row) => row.cells.c_status?.value === "unresolved",
    computeProposedValue: (rowId, row) =>
      `Verified ${rowId} (severity=${String(row.cells.c_severity?.value ?? "normal")})`,
    rationale,
    codeModeProgram: `
      const tbl = await page.readTable(${JSON.stringify(tableId)});
      const matching = tbl.table.rowOrder.filter(
        (rid) => tbl.table.rows[rid].cells.c_status.value === "unresolved"
      );
      const cells = matching.map((rid) => {
        const row = tbl.table.rows[rid];
        const cell = row.cells.c_evidence;
        return {
          rowId: rid,
          colId: "c_evidence",
          expectedValue: cell.value,
          expectedType: "text",
          expectedVersion: cell.version,
          proposedValue: "Verified " + rid + " (severity=" + String(row.cells.c_severity.value) + ")",
          rationale: ${JSON.stringify(rationale)},
        };
      });
      await page.stageApply([
        {
          key: "batch-propose",
          op: "propose_edit",
          tableId: ${JSON.stringify(tableId)},
          cells,
          rationale: ${JSON.stringify(rationale)},
        },
      ]);
      return {
        scannedRows: tbl.table.rowOrder.length,
        matchedRows: matching.length,
      };
    `.trim(),
  };
}

/**
 * 200-row shuffled case-review table inspired by the A57@11 fixture:
 * - Rows `case-001`..`case-200` in deterministic shuffled order `((k * 73 + 18) % 200) + 1`
 * - Matching predicate: `severity === "high"` (`num % 5 === 2` -> 40 matching rows out of 200)
 */
function buildTwoHundredRowSpec(): ScenarioSpec {
  const tableId = "tbl-bench-200";
  const targetColId = "c_decision";
  const rationale = "Triage high-severity cases based on evidence availability";

  return {
    scenarioId: "200-row",
    title: "200-Row Case Review Table",
    tableId,
    filterDescription: 'severity === "high" (40 of 200 shuffled rows)',
    targetColId,
    totalRows: 200,
    expectedMatchingRows: 40,
    columns: [
      { colId: "c_case", name: "Case", type: "text" },
      { colId: "c_severity", name: "Severity", type: "text" },
      { colId: "c_evidence", name: "Evidence", type: "text" },
      { colId: "c_decision", name: "Decision", type: "text" },
      { colId: "c_notes", name: "Notes", type: "text" },
    ],
    buildRows: () => {
      const rows: Record<string, TableRow> = {};
      const rowOrder: string[] = [];
      for (let k = 0; k < 200; k++) {
        const num = ((k * 73 + 18) % 200) + 1;
        const rid = `case-${String(num).padStart(3, "0")}`;
        const isHigh = num % 5 === 2; // 40 rows: case-002, case-007, ..., case-197
        const isAvailable = num % 2 === 0;
        rowOrder.push(rid);
        rows[rid] = {
          rowId: rid,
          cells: {
            c_case: { value: `Incident #${String(num).padStart(3, "0")}`, version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_severity: { value: isHigh ? "high" : "normal", version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_evidence: { value: isAvailable ? "available" : "waiting", version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_decision: { value: "open", version: 1, updatedAt: "", updatedBy: HUMAN_REVIEWER.actorId },
            c_notes: {
              value: `Review record for ${rid}: severity=${isHigh ? "high" : "normal"}, evidence=${isAvailable ? "available" : "waiting"}, triage queue slot ${k + 1}.`,
              version: 1,
              updatedAt: "",
              updatedBy: HUMAN_REVIEWER.actorId,
            },
          },
          createdAt: "",
          createdBy: HUMAN_REVIEWER.actorId,
          updatedAt: "",
          updatedBy: HUMAN_REVIEWER.actorId,
        };
      }
      return { rows, rowOrder };
    },
    matchesRow: (row) => row.cells.c_severity?.value === "high",
    computeProposedValue: (rowId, row) =>
      row.cells.c_evidence?.value === "available"
        ? `ready for review (${rowId})`
        : `awaiting evidence (${rowId})`,
    rationale,
    codeModeProgram: `
      const tbl = await page.readTable(${JSON.stringify(tableId)});
      const matching = tbl.table.rowOrder.filter(
        (rid) => tbl.table.rows[rid].cells.c_severity.value === "high"
      );
      const cells = matching.map((rid) => {
        const row = tbl.table.rows[rid];
        const cell = row.cells.c_decision;
        const evidence = row.cells.c_evidence.value;
        return {
          rowId: rid,
          colId: "c_decision",
          expectedValue: cell.value,
          expectedType: "text",
          expectedVersion: cell.version,
          proposedValue: evidence === "available"
            ? "ready for review (" + rid + ")"
            : "awaiting evidence (" + rid + ")",
          rationale: ${JSON.stringify(rationale)},
        };
      });
      await page.stageApply([
        {
          key: "batch-propose",
          op: "propose_edit",
          tableId: ${JSON.stringify(tableId)},
          cells,
          rationale: ${JSON.stringify(rationale)},
        },
      ]);
      return {
        scannedRows: tbl.table.rowOrder.length,
        matchedRows: matching.length,
      };
    `.trim(),
  };
}

class BenchMcpClient {
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly bearerToken: string,
  ) {}

  async initialize(): Promise<void> {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "hq2-codemode-benchmark", version: "1.0.0" },
      },
    });
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.bearerToken}`,
        "Content-Type": "application/json",
      },
      body,
    });
    if (!res.ok) {
      throw new Error(`MCP initialize failed with HTTP ${res.status}`);
    }
    const parsed = (await res.json()) as { error?: { message?: string } };
    if (parsed.error) {
      throw new Error(`MCP initialize JSON-RPC error: ${parsed.error.message ?? "unknown"}`);
    }
  }

  async callTool<T>(
    toolName: "page_read" | "page_apply" | "page_run",
    args: Record<string, unknown>,
  ): Promise<{ value: T; requestBytes: number; responseBytes: number }> {
    const reqBody = JSON.stringify({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    });
    const requestBytes = Buffer.byteLength(reqBody, "utf8");
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: reqBody,
    });
    const rawResponse = await res.text();
    const responseBytes = Buffer.byteLength(rawResponse, "utf8");
    if (!res.ok) {
      throw new Error(`MCP tools/call (${toolName}) failed with HTTP ${res.status}: ${rawResponse}`);
    }

    const rpc = JSON.parse(rawResponse) as {
      error?: { code: number; message: string };
      result?: {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
    };
    if (rpc.error) {
      throw new Error(`MCP JSON-RPC error on ${toolName}: ${rpc.error.code} ${rpc.error.message}`);
    }
    const text = rpc.result?.content?.[0]?.text ?? "";
    if (rpc.result?.isError) {
      throw new Error(`MCP tool ${toolName} returned isError=true: ${text}`);
    }
    return {
      value: JSON.parse(text) as T,
      requestBytes,
      responseBytes,
    };
  }
}

async function createScenarioPage(
  store: PageAuthorityStore,
  spec: ScenarioSpec,
  uniqueTag: string,
): Promise<string> {
  const { rows, rowOrder } = spec.buildRows();
  const created = await store.humanMutateBlocks(HUMAN_REVIEWER, {
    threadBinding: {
      workspaceId: BENCH_WORKSPACE_ID,
      source: "board",
      threadId: `thr-${spec.scenarioId}-${uniqueTag}`,
      teamId: BENCH_TEAM_ID,
      threadTitle: `${spec.title} (${uniqueTag})`,
    },
    addBlocks: [
      {
        block: {
          type: "table",
          table: {
            tableId: spec.tableId,
            title: spec.title,
            columns: spec.columns,
            rows,
            rowOrder,
          },
        },
      },
    ],
  });
  return created.pageId;
}

function extractTableBlock(readResult: PageReadResult, tableId: string): TableBlock {
  const block = readResult.blocks.find(
    (b): b is TableBlock => b.type === "table" && b.table.tableId === tableId,
  );
  if (!block) {
    throw new Error(`Table "${tableId}" not found in page_read result.`);
  }
  return block;
}

async function executeIndividualStrategy(
  mcp: BenchMcpClient,
  pageId: string,
  spec: ScenarioSpec,
  opPrefix: string,
): Promise<SingleRunOutcome> {
  let roundTrips = 0;
  let requestBytes = 0;
  let responseBytes = 0;
  let proposedCellCount = 0;
  let proposalGroupCount = 0;

  const t0 = performance.now();

  const readCall = await mcp.callTool<PageReadResult>("page_read", {
    pageId,
    tableId: spec.tableId,
    includeProposals: false,
    includeComments: false,
    includeAsks: false,
  });
  roundTrips += 1;
  requestBytes += readCall.requestBytes;
  responseBytes += readCall.responseBytes;

  const tableBlock = extractTableBlock(readCall.value, spec.tableId);
  const matchingRowIds = tableBlock.table.rowOrder.filter((rid) => {
    const row = tableBlock.table.rows[rid];
    return row ? spec.matchesRow(row) : false;
  });

  for (let i = 0; i < matchingRowIds.length; i++) {
    const rowId = matchingRowIds[i]!;
    const row = tableBlock.table.rows[rowId]!;
    const cell = row.cells[spec.targetColId]!;
    const proposedValue = spec.computeProposedValue(rowId, row);

    const applyCall = await mcp.callTool<PageApplyReceipt>("page_apply", {
      pageId,
      opId: `${opPrefix}-row-${i + 1}`,
      ops: [
        {
          key: `upd-${rowId}`,
          op: "propose_edit",
          tableId: spec.tableId,
          cells: [
            {
              rowId,
              colId: spec.targetColId,
              expectedValue: cell.value,
              expectedType: "text",
              expectedVersion: cell.version,
              proposedValue,
              rationale: spec.rationale,
            },
          ],
          rationale: spec.rationale,
        },
      ],
    });
    roundTrips += 1;
    requestBytes += applyCall.requestBytes;
    responseBytes += applyCall.responseBytes;

    const item = applyCall.value.results[0];
    if (!item || item.status !== "delivered") {
      throw new Error(`Individual page_apply failed on ${rowId}: ${JSON.stringify(item)}`);
    }
    proposalGroupCount += 1;
    proposedCellCount += item.cellOutcomes?.filter((c) => c.status === "delivered").length ?? 0;
  }

  const durationMs = performance.now() - t0;
  return {
    pageId,
    durationMs,
    metrics: {
      roundTrips,
      requestBytes,
      responseBytes,
      totalBytes: requestBytes + responseBytes,
    },
    proposedCellCount,
    proposalGroupCount,
  };
}

async function executeBatchedStrategy(
  mcp: BenchMcpClient,
  pageId: string,
  spec: ScenarioSpec,
  opPrefix: string,
): Promise<SingleRunOutcome> {
  let roundTrips = 0;
  let requestBytes = 0;
  let responseBytes = 0;

  const t0 = performance.now();

  const readCall = await mcp.callTool<PageReadResult>("page_read", {
    pageId,
    tableId: spec.tableId,
    includeProposals: false,
    includeComments: false,
    includeAsks: false,
  });
  roundTrips += 1;
  requestBytes += readCall.requestBytes;
  responseBytes += readCall.responseBytes;

  const tableBlock = extractTableBlock(readCall.value, spec.tableId);
  const matchingRowIds = tableBlock.table.rowOrder.filter((rid) => {
    const row = tableBlock.table.rows[rid];
    return row ? spec.matchesRow(row) : false;
  });

  const cells = matchingRowIds.map((rowId) => {
    const row = tableBlock.table.rows[rowId]!;
    const cell = row.cells[spec.targetColId]!;
    return {
      rowId,
      colId: spec.targetColId,
      expectedValue: cell.value,
      expectedType: "text",
      expectedVersion: cell.version,
      proposedValue: spec.computeProposedValue(rowId, row),
      rationale: spec.rationale,
    };
  });

  const applyCall = await mcp.callTool<PageApplyReceipt>("page_apply", {
    pageId,
    opId: `${opPrefix}-batch`,
    ops: [
      {
        key: "batch-propose",
        op: "propose_edit",
        tableId: spec.tableId,
        cells,
        rationale: spec.rationale,
      },
    ],
  });
  roundTrips += 1;
  requestBytes += applyCall.requestBytes;
  responseBytes += applyCall.responseBytes;

  const item = applyCall.value.results[0];
  if (!item || item.status !== "delivered") {
    throw new Error(`Batched page_apply failed: ${JSON.stringify(item)}`);
  }

  const durationMs = performance.now() - t0;
  return {
    pageId,
    durationMs,
    metrics: {
      roundTrips,
      requestBytes,
      responseBytes,
      totalBytes: requestBytes + responseBytes,
    },
    proposedCellCount: item.cellOutcomes?.filter((c) => c.status === "delivered").length ?? 0,
    proposalGroupCount: 1,
  };
}

async function executeCodeModeStrategy(
  mcp: BenchMcpClient,
  pageId: string,
  spec: ScenarioSpec,
  opPrefix: string,
): Promise<SingleRunOutcome> {
  const t0 = performance.now();

  const runCall = await mcp.callTool<PageRunResult>("page_run", {
    pageId,
    opId: `${opPrefix}-codemode`,
    code: spec.codeModeProgram,
  });

  const durationMs = performance.now() - t0;

  if (!runCall.value.ok) {
    throw new Error(`Code Mode page_run failed: ${runCall.value.errorCode} ${runCall.value.error}`);
  }
  const item = runCall.value.applyReceipt?.results[0];
  if (!item || item.status !== "delivered") {
    throw new Error(`Code Mode applyReceipt did not deliver proposal: ${JSON.stringify(runCall.value)}`);
  }

  return {
    pageId,
    durationMs,
    metrics: {
      roundTrips: 1,
      requestBytes: runCall.requestBytes,
      responseBytes: runCall.responseBytes,
      totalBytes: runCall.requestBytes + runCall.responseBytes,
    },
    proposedCellCount: item.cellOutcomes?.filter((c) => c.status === "delivered").length ?? 0,
    proposalGroupCount: 1,
  };
}

interface NormalizedProposalItem {
  tableId: string;
  rowId: string;
  colId: string;
  expectedValue: unknown;
  expectedType: string;
  expectedVersion: number | undefined;
  proposedValue: unknown;
  rationale: string | undefined;
  status: string;
}

function collectNormalizedPendingCellProposals(
  read: PageReadResult,
): NormalizedProposalItem[] {
  const items: NormalizedProposalItem[] = [];
  for (const proposal of read.proposals ?? []) {
    if (proposal.status !== "pending" || proposal.kind !== "table_cells") continue;
    for (const item of proposal.tableCellItems ?? []) {
      items.push(normalizeProposalItem(item));
    }
  }
  items.sort((a, b) =>
    `${a.tableId}::${a.rowId}::${a.colId}`.localeCompare(`${b.tableId}::${b.rowId}::${b.colId}`),
  );
  return items;
}

function normalizeProposalItem(item: TableCellProposalItem): NormalizedProposalItem {
  return {
    tableId: item.tableId,
    rowId: item.rowId,
    colId: item.colId,
    expectedValue: item.expectedValue,
    expectedType: item.expectedType,
    expectedVersion: item.expectedVersion,
    proposedValue: item.proposedValue,
    rationale: item.rationale,
    status: item.status,
  };
}

function extractCanonicalTableSnapshot(
  read: PageReadResult,
  tableId: string,
): { rowOrder: string[]; valuesByRow: Record<string, Record<string, unknown>> } {
  const tableBlock = extractTableBlock(read, tableId);
  const colIds = tableBlock.table.columns.map((c) => c.colId);
  const valuesByRow: Record<string, Record<string, unknown>> = {};
  for (const rowId of tableBlock.table.rowOrder) {
    const row = tableBlock.table.rows[rowId];
    if (!row) {
      throw new Error(`Missing row "${rowId}" in canonical snapshot.`);
    }
    const rowValues: Record<string, unknown> = {};
    for (const colId of colIds) {
      rowValues[colId] = row.cells[colId]?.value ?? null;
    }
    valuesByRow[rowId] = rowValues;
  }
  return {
    rowOrder: [...tableBlock.table.rowOrder],
    valuesByRow,
  };
}

async function verifyOutcomeEquivalence(
  store: PageAuthorityStore,
  spec: ScenarioSpec,
  pageIds: Record<BenchmarkStrategyId, string>,
): Promise<EquivalenceReport> {
  const initialBaseline = spec.buildRows();
  const strategies: BenchmarkStrategyId[] = ["individual", "batched", "codemode"];

  const proposalsByStrategy: Record<BenchmarkStrategyId, NormalizedProposalItem[]> = {
    individual: [],
    batched: [],
    codemode: [],
  };
  const proposedCellsPerStrategy: Record<BenchmarkStrategyId, number> = {
    individual: 0,
    batched: 0,
    codemode: 0,
  };

  let zeroPrematureMutations = true;

  // 1. Before human acceptance: check identical proposed cell sets & zero premature live cell mutations
  for (const strategy of strategies) {
    const pageId = pageIds[strategy];
    const beforeAccept = store.pageRead(HUMAN_REVIEWER, { pageId });
    const normalizedProposals = collectNormalizedPendingCellProposals(beforeAccept);
    proposalsByStrategy[strategy] = normalizedProposals;
    proposedCellsPerStrategy[strategy] = normalizedProposals.length;

    if (normalizedProposals.length !== spec.expectedMatchingRows) {
      throw new Error(
        `Equivalence failure (${spec.scenarioId}/${strategy}): expected ${spec.expectedMatchingRows} proposed cells, got ${normalizedProposals.length}`,
      );
    }

    const preSnapshot = extractCanonicalTableSnapshot(beforeAccept, spec.tableId);
    for (const rowId of initialBaseline.rowOrder) {
      const expectedRow = initialBaseline.rows[rowId]!;
      const actualRow = preSnapshot.valuesByRow[rowId];
      if (!actualRow) {
        zeroPrematureMutations = false;
        throw new Error(`Missing row ${rowId} before acceptance in ${strategy}`);
      }
      for (const col of spec.columns) {
        if (actualRow[col.colId] !== expectedRow.cells[col.colId]?.value) {
          zeroPrematureMutations = false;
          throw new Error(
            `Premature live cell mutation detected in ${strategy} on (${rowId}, ${col.colId})`,
          );
        }
      }
    }
  }

  const refProposalsJson = JSON.stringify(proposalsByStrategy.individual);
  if (
    JSON.stringify(proposalsByStrategy.batched) !== refProposalsJson ||
    JSON.stringify(proposalsByStrategy.codemode) !== refProposalsJson
  ) {
    throw new Error(`Proposed cell payloads diverged across strategies in ${spec.scenarioId}!`);
  }

  // 2. Accept ALL pending proposals on each isolated page copy as the human reviewer
  const finalSnapshots: Record<
    BenchmarkStrategyId,
    { rowOrder: string[]; valuesByRow: Record<string, Record<string, unknown>> }
  > = {
    individual: { rowOrder: [], valuesByRow: {} },
    batched: { rowOrder: [], valuesByRow: {} },
    codemode: { rowOrder: [], valuesByRow: {} },
  };

  for (const strategy of strategies) {
    const pageId = pageIds[strategy];
    const preAccept = store.pageRead(HUMAN_REVIEWER, { pageId });
    const pendingProposals = (preAccept.proposals ?? []).filter((p) => p.status === "pending");

    for (let i = 0; i < pendingProposals.length; i++) {
      const proposal = pendingProposals[i]!;
      const decision = await store.decideProposal(HUMAN_REVIEWER, pageId, {
        proposalId: proposal.proposalId,
        decision: "keep",
        decisionOpId: `keep-${spec.scenarioId}-${strategy}-${i + 1}`,
      });
      if (!decision.ok) {
        throw new Error(
          `Failed to accept proposal ${proposal.proposalId} on ${strategy}: ${decision.status} ${decision.message}`,
        );
      }
    }

    const postAccept = store.pageRead(HUMAN_REVIEWER, { pageId });
    const remainingPending = (postAccept.proposals ?? []).filter((p) => p.status === "pending");
    if (remainingPending.length > 0) {
      throw new Error(
        `Strategy ${strategy} still had ${remainingPending.length} pending proposal(s) after acceptance.`,
      );
    }

    finalSnapshots[strategy] = extractCanonicalTableSnapshot(postAccept, spec.tableId);
  }

  // 3. Assert all 3 accepted pages have identical rowOrder and identical cell values across all rows & columns
  const refFinalJson = JSON.stringify(finalSnapshots.individual);
  const finalCellsIdenticalAcrossAllModes =
    JSON.stringify(finalSnapshots.batched) === refFinalJson &&
    JSON.stringify(finalSnapshots.codemode) === refFinalJson;
  if (!finalCellsIdenticalAcrossAllModes) {
    throw new Error(`Accepted table states diverged across strategies in ${spec.scenarioId}!`);
  }

  // 4. Verify exact per-row values: every matching row updated to computed value, every non-matching row untouched
  let updatedCount = 0;
  let unchangedCount = 0;
  let zeroSilentDataLoss = true;
  const canonical = finalSnapshots.codemode;

  if (JSON.stringify(canonical.rowOrder) !== JSON.stringify(initialBaseline.rowOrder)) {
    zeroSilentDataLoss = false;
    throw new Error(`Row order changed unexpectedly in ${spec.scenarioId}!`);
  }

  for (const rowId of initialBaseline.rowOrder) {
    const baselineRow = initialBaseline.rows[rowId]!;
    const finalRow = canonical.valuesByRow[rowId];
    if (!finalRow) {
      zeroSilentDataLoss = false;
      throw new Error(`Row "${rowId}" lost in ${spec.scenarioId}!`);
    }
    const shouldUpdate = spec.matchesRow(baselineRow);
    const expectedTargetVal = shouldUpdate
      ? spec.computeProposedValue(rowId, baselineRow)
      : baselineRow.cells[spec.targetColId]?.value;

    for (const col of spec.columns) {
      const expectedVal =
        col.colId === spec.targetColId ? expectedTargetVal : baselineRow.cells[col.colId]?.value;
      if (finalRow[col.colId] !== expectedVal) {
        zeroSilentDataLoss = false;
        throw new Error(
          `Data mismatch on (${rowId}, ${col.colId}) in ${spec.scenarioId}: expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(finalRow[col.colId])}`,
        );
      }
    }

    if (shouldUpdate) updatedCount += 1;
    else unchangedCount += 1;
  }

  if (updatedCount !== spec.expectedMatchingRows || updatedCount + unchangedCount !== spec.totalRows) {
    zeroSilentDataLoss = false;
    throw new Error(
      `Row count invariant violated in ${spec.scenarioId}: updated=${updatedCount}, unchanged=${unchangedCount}, total=${spec.totalRows}`,
    );
  }

  return {
    verified: zeroPrematureMutations && finalCellsIdenticalAcrossAllModes && zeroSilentDataLoss,
    totalRows: spec.totalRows,
    matchingRows: updatedCount,
    unchangedRows: unchangedCount,
    proposedCellsPerStrategy,
    finalCellsIdenticalAcrossAllModes,
    zeroPrematureMutations,
    zeroSilentDataLoss,
  };
}

async function runScenario(
  store: PageAuthorityStore,
  mcp: BenchMcpClient,
  spec: ScenarioSpec,
  warmupRuns: number,
  iterations: number,
): Promise<ScenarioBenchmarkResult> {
  const latencySamples: Record<BenchmarkStrategyId, number[]> = {
    individual: [],
    batched: [],
    codemode: [],
  };
  let lastOutcomeByStrategy: Partial<Record<BenchmarkStrategyId, SingleRunOutcome>> = {};

  const totalPasses = warmupRuns + iterations;
  for (let pass = 0; pass < totalPasses; pass++) {
    const isWarmup = pass < warmupRuns;
    const tagPrefix = isWarmup ? `warm-${pass + 1}` : `iter-${pass - warmupRuns + 1}`;

    const pageInd = await createScenarioPage(store, spec, `${tagPrefix}-ind`);
    const pageBat = await createScenarioPage(store, spec, `${tagPrefix}-bat`);
    const pageCm = await createScenarioPage(store, spec, `${tagPrefix}-cm`);

    const ind = await executeIndividualStrategy(mcp, pageInd, spec, `op-${spec.scenarioId}-${tagPrefix}-ind`);
    const bat = await executeBatchedStrategy(mcp, pageBat, spec, `op-${spec.scenarioId}-${tagPrefix}-bat`);
    const cm = await executeCodeModeStrategy(mcp, pageCm, spec, `op-${spec.scenarioId}-${tagPrefix}-cm`);

    if (!isWarmup) {
      latencySamples.individual.push(ind.durationMs);
      latencySamples.batched.push(bat.durationMs);
      latencySamples.codemode.push(cm.durationMs);
      lastOutcomeByStrategy = {
        individual: ind,
        batched: bat,
        codemode: cm,
      };
    }
  }

  const indLast = lastOutcomeByStrategy.individual!;
  const batLast = lastOutcomeByStrategy.batched!;
  const cmLast = lastOutcomeByStrategy.codemode!;

  // Verify exact outcome equivalence on the final measured isolated copies (accepting all pending proposals)
  const equivalence = await verifyOutcomeEquivalence(store, spec, {
    individual: indLast.pageId,
    batched: batLast.pageId,
    codemode: cmLast.pageId,
  });

  const strategies: Record<BenchmarkStrategyId, StrategyBenchmarkResult> = {
    individual: {
      strategy: "individual",
      label: `Individual (1 read + ${spec.expectedMatchingRows} apply)`,
      roundTrips: indLast.metrics.roundTrips,
      latencyMs: computeLatencyStats(latencySamples.individual),
      transferBytes: {
        requestBytes: indLast.metrics.requestBytes,
        responseBytes: indLast.metrics.responseBytes,
        totalBytes: indLast.metrics.totalBytes,
      },
      proposedCellCount: indLast.proposedCellCount,
      proposalGroupCount: indLast.proposalGroupCount,
    },
    batched: {
      strategy: "batched",
      label: "Level 1 Batched (1 read + 1 apply)",
      roundTrips: batLast.metrics.roundTrips,
      latencyMs: computeLatencyStats(latencySamples.batched),
      transferBytes: {
        requestBytes: batLast.metrics.requestBytes,
        responseBytes: batLast.metrics.responseBytes,
        totalBytes: batLast.metrics.totalBytes,
      },
      proposedCellCount: batLast.proposedCellCount,
      proposalGroupCount: batLast.proposalGroupCount,
    },
    codemode: {
      strategy: "codemode",
      label: "Level 2 Code Mode (1 page_run)",
      roundTrips: cmLast.metrics.roundTrips,
      latencyMs: computeLatencyStats(latencySamples.codemode),
      transferBytes: {
        requestBytes: cmLast.metrics.requestBytes,
        responseBytes: cmLast.metrics.responseBytes,
        totalBytes: cmLast.metrics.totalBytes,
      },
      proposedCellCount: cmLast.proposedCellCount,
      proposalGroupCount: cmLast.proposalGroupCount,
    },
  };

  const indBytes = strategies.individual.transferBytes.totalBytes;
  const batBytes = strategies.batched.transferBytes.totalBytes;
  const cmBytes = strategies.codemode.transferBytes.totalBytes;

  return {
    scenarioId: spec.scenarioId,
    title: spec.title,
    tableId: spec.tableId,
    filterDescription: spec.filterDescription,
    totalRows: spec.totalRows,
    matchingRows: spec.expectedMatchingRows,
    warmupRuns,
    measuredIterations: iterations,
    strategies,
    comparisons: {
      roundTripReductionVsIndividual: round2(strategies.individual.roundTrips / strategies.codemode.roundTrips),
      roundTripReductionVsBatched: round2(strategies.batched.roundTrips / strategies.codemode.roundTrips),
      bytesSavedVsIndividualBytes: indBytes - cmBytes,
      bytesReductionVsIndividualPct: indBytes > 0 ? round2(((indBytes - cmBytes) / indBytes) * 100) : 0,
      bytesSavedVsBatchedBytes: batBytes - cmBytes,
      bytesReductionVsBatchedPct: batBytes > 0 ? round2(((batBytes - cmBytes) / batBytes) * 100) : 0,
      medianSpeedupVsIndividual:
        strategies.codemode.latencyMs.median > 0
          ? round2(strategies.individual.latencyMs.median / strategies.codemode.latencyMs.median)
          : 0,
      medianLatencyRatioVsBatched:
        strategies.batched.latencyMs.median > 0
          ? round2(strategies.codemode.latencyMs.median / strategies.batched.latencyMs.median)
          : 0,
    },
    equivalence,
  };
}

export async function runPagesCodeModeBenchmark(
  options?: BenchmarkOptions,
): Promise<BenchmarkReport> {
  const iterations = Math.max(1, Math.floor(options?.iterations ?? 5));
  const warmupRuns = Math.max(0, Math.floor(options?.warmupRuns ?? 1));

  const tempDir = mkdtempSync(join(tmpdir(), "hq2-bench-codemode-"));
  const store = new PageAuthorityStore({ dataDir: tempDir });
  store.setStandingTeamAdmission({
    teamId: BENCH_TEAM_ID,
    workspaceId: BENCH_WORKSPACE_ID,
    designatedHumanOwner: { actorId: HUMAN_REVIEWER.actorId, handle: HUMAN_REVIEWER.handle },
    humanMembers: [{ actorId: HUMAN_REVIEWER.actorId, handle: HUMAN_REVIEWER.handle, role: "editor" }],
    agents: [
      {
        actorId: BENCH_AGENT_ACTOR.actorId,
        handle: BENCH_AGENT_ACTOR.handle,
        harness: "claude",
        supportsIsolation: true,
      },
    ],
    grantedBy: HUMAN_REVIEWER.actorId,
    grantedAt: new Date().toISOString(),
  });

  const authorityServer = new PageAuthorityServer({ store });
  const agentSession = makeBenchAgentSession(tempDir);

  const mcpHost: Hq2McpServerHost = {
    getLocalSession: (sessionId) => (sessionId === agentSession.id ? agentSession : undefined),
    isSessionTeleportFenced: () => false,
    getTeamById: () => undefined,
    getPeersData: () => ({}),
    boardReadThread: async () => null,
    boardListThreads: async () => [],
    boardReplyAs: async () => null,
    boardPostAs: async () => null,
    agentSend: async () => {
      throw new Error("Unexpected agentSend call during benchmark.");
    },
    publishArtifact: async () => {
      throw new Error("Unexpected publishArtifact call during benchmark.");
    },
    pageRead: async (_session, params) => {
      const forwarded = await forwardToLiveAuthority<PageReadResult>(
        store.dataDir,
        "page.read",
        BENCH_AGENT_ACTOR,
        params as unknown as Record<string, unknown>,
      );
      if (!forwarded.forwarded) {
        throw new Error("Expected page.read to forward to live loopback PageAuthorityServer.");
      }
      return forwarded.result;
    },
    pageApply: async (_session, params) => {
      const forwarded = await forwardToLiveAuthority<PageApplyReceipt>(
        store.dataDir,
        "page.apply",
        BENCH_AGENT_ACTOR,
        params as unknown as Record<string, unknown>,
      );
      if (!forwarded.forwarded) {
        throw new Error("Expected page.apply to forward to live loopback PageAuthorityServer.");
      }
      return forwarded.result;
    },
    pageRun: async (_session, params) => {
      const forwarded = await forwardToLiveAuthority<PageRunResult>(
        store.dataDir,
        "page.run",
        BENCH_AGENT_ACTOR,
        params as unknown as Record<string, unknown>,
      );
      if (!forwarded.forwarded) {
        throw new Error("Expected page.run to forward to live loopback PageAuthorityServer.");
      }
      return forwarded.result;
    },
  };

  const mcpServer = new Hq2McpServer(mcpHost);

  try {
    await authorityServer.start();
    await mcpServer.ensureStarted();
    const grant = mcpServer.issueTokenForSession(agentSession.id);
    const mcpClient = new BenchMcpClient(grant.url, grant.token);
    await mcpClient.initialize();

    const specs: ScenarioSpec[] = [buildTwentyRowSpec(), buildTwoHundredRowSpec()];
    const scenarios: ScenarioBenchmarkResult[] = [];
    for (const spec of specs) {
      scenarios.push(await runScenario(store, mcpClient, spec, warmupRuns, iterations));
    }

    const bunGlobal = (globalThis as { Bun?: { version?: string } }).Bun;
    return {
      benchmark: "living-pages-codemode",
      timestamp: new Date().toISOString(),
      runtime: {
        platform: process.platform,
        arch: process.arch,
        execPath: process.execPath,
        bunVersion: bunGlobal?.version ?? null,
        nodeVersion: process.version,
      },
      config: {
        warmupRuns,
        iterations,
      },
      scenarios,
    };
  } finally {
    await mcpServer.close().catch(() => {});
    await authorityServer.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(2)} KB (${bytes.toLocaleString("en-US")} B)`;
}

export function formatBenchmarkMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Living Pages Code Mode Benchmark");
  lines.push("");
  lines.push(
    `- **Stack:** Real loopback \`PageAuthorityServer\` + \`Hq2McpServer\` (HTTP JSON-RPC \`tools/call\` + Bearer auth + \`PageAuthorityStore\` + QuickJS WASM \`runPageCodeMode\`)`,
  );
  lines.push(
    `- **Config:** ${report.config.warmupRuns} warmup run(s), ${report.config.iterations} measured iteration(s) per strategy/scenario`,
  );
  lines.push(
    `- **Runtime:** ${report.runtime.platform}/${report.runtime.arch}` +
      (report.runtime.bunVersion ? ` · Bun ${report.runtime.bunVersion}` : ` · Node ${report.runtime.nodeVersion}`),
  );
  lines.push("");

  for (const sc of report.scenarios) {
    lines.push(`## ${sc.title} (${sc.totalRows} rows total · ${sc.filterDescription})`);
    lines.push("");
    lines.push(
      "| Strategy | MCP Round Trips | Median Latency (ms) | p95 Latency (ms) | Req Bytes | Resp Bytes | Total MCP JSON Bytes | Proposed Cells |",
    );
    lines.push(
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );

    const order: BenchmarkStrategyId[] = ["individual", "batched", "codemode"];
    for (const id of order) {
      const s = sc.strategies[id];
      lines.push(
        `| ${s.label} | ${s.roundTrips} | ${s.latencyMs.median.toFixed(2)} | ${s.latencyMs.p95.toFixed(2)} | ${s.transferBytes.requestBytes.toLocaleString("en-US")} | ${s.transferBytes.responseBytes.toLocaleString("en-US")} | ${fmtBytes(s.transferBytes.totalBytes)} | ${s.proposedCellCount} |`,
      );
    }

    const indMed = sc.strategies.individual.latencyMs.median;
    const cmMed = sc.strategies.codemode.latencyMs.median;
    const latencySummary =
      sc.comparisons.medianSpeedupVsIndividual >= 1
        ? `**${sc.comparisons.medianSpeedupVsIndividual}x faster** local wall-clock (${indMed.toFixed(2)} ms -> ${cmMed.toFixed(2)} ms)`
        : `${indMed.toFixed(2)} ms -> ${cmMed.toFixed(2)} ms local loopback (includes fresh QuickJS WASM subprocess spawn; eliminates ${sc.strategies.individual.roundTrips - sc.strategies.codemode.roundTrips} LLM tool-call turns)`;

    lines.push("");
    lines.push(
      `- **Code Mode vs Individual:** **${sc.comparisons.roundTripReductionVsIndividual}x fewer round trips** (${sc.strategies.individual.roundTrips} -> ${sc.strategies.codemode.roundTrips}), **${sc.comparisons.bytesReductionVsIndividualPct}% fewer client JSON bytes** (${fmtBytes(sc.comparisons.bytesSavedVsIndividualBytes)} saved), ${latencySummary}.`,
    );
    lines.push(
      `- **Code Mode vs Level 1 Batched:** **${sc.comparisons.roundTripReductionVsBatched}x fewer round trips** (${sc.strategies.batched.roundTrips} -> ${sc.strategies.codemode.roundTrips}), **${sc.comparisons.bytesReductionVsBatchedPct}% fewer client JSON bytes** (${fmtBytes(sc.comparisons.bytesSavedVsBatchedBytes)} saved — avoids pulling ${sc.totalRows} full rows into model context).`,
    );
    lines.push(
      `- **Equivalence Verification:** ${sc.equivalence.verified ? "PASS" : "FAIL"} — accepted all pending proposals on isolated copies; identical final cell values across all ${sc.equivalence.totalRows} rows (${sc.equivalence.matchingRows} updated, ${sc.equivalence.unchangedRows} untouched), zero premature live mutations, zero silent data loss.`,
    );
    lines.push("");
  }

  return lines.join("\n");
}

function parseCliArgs(argv: string[]): { iterations: number; warmupRuns: number; jsonOnly: boolean } {
  let iterations = 5;
  let warmupRuns = 1;
  let jsonOnly = false;

  for (const arg of argv) {
    if (arg === "--json-only" || arg === "--json") {
      jsonOnly = true;
    } else if (arg.startsWith("--iterations=")) {
      const val = Number(arg.slice("--iterations=".length));
      if (!Number.isFinite(val) || val < 1) {
        throw new Error(`Invalid --iterations value: "${arg}" (must be >= 1).`);
      }
      iterations = Math.floor(val);
    } else if (arg.startsWith("--warmup=")) {
      const val = Number(arg.slice("--warmup=".length));
      if (!Number.isFinite(val) || val < 0) {
        throw new Error(`Invalid --warmup value: "${arg}" (must be >= 0).`);
      }
      warmupRuns = Math.floor(val);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run scripts/benchmark-pages-codemode.ts [--iterations=5] [--warmup=1] [--json-only]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }

  return { iterations, warmupRuns, jsonOnly };
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const report = await runPagesCodeModeBenchmark({
      iterations: cli.iterations,
      warmupRuns: cli.warmupRuns,
    });
    if (cli.jsonOnly) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatBenchmarkMarkdown(report));
      console.log("## Exact JSON Report\n");
      console.log("```json");
      console.log(JSON.stringify(report, null, 2));
      console.log("```");
    }
    process.exit(0);
  } catch (err) {
    console.error("Benchmark failed:", err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  }
}
