import type { PageBlock, TableBlock, TableColumn, TableData } from "../types.js";

export type ConnectionState = "connecting" | "synced" | "reconnecting" | "offline" | "quarantined" | "revoked";

export interface DirtyStateInput {
  pendingLocalUpdates: number;
  hasUnsavedComposerDraft: boolean;
  activeCellDraftCount?: number;
  connectionState: ConnectionState;
}

/**
 * Explicit dirty predicate wired to `window.__hq2Dirty` for the macOS hq2-viewer hook.
 * Returns true ONLY when local edits are unsynced, a composer or active table cell has an
 * uncommitted draft, or the session is quarantined and needs export/reload.
 */
export function computePageDirtyState(input: DirtyStateInput): boolean {
  return (
    input.pendingLocalUpdates > 0 ||
    input.hasUnsavedComposerDraft ||
    (input.activeCellDraftCount ?? 0) > 0 ||
    input.connectionState === "quarantined"
  );
}

/**
 * Parses clipboard text (TSV) or HTML `<table>` into a clean rectangular 2D string grid.
 */
export function parseSpreadsheetPaste(rawText: string, rawHtml?: string): string[][] {
  if (rawHtml && /<tr[\s>]/i.test(rawHtml)) {
    const htmlRows: string[][] = [];
    const trMatches = rawHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
    for (const tr of trMatches) {
      const cells: string[] = [];
      const tdMatches = tr[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi);
      for (const td of tdMatches) {
        const text = td[1]!
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, "")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&nbsp;/g, " ")
          .trim();
        cells.push(text);
      }
      if (cells.length > 0) htmlRows.push(cells);
    }
    if (htmlRows.length > 0) return htmlRows;
  }

  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmed) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

export function coerceCellValueForColumn(
  raw: string,
  col: TableColumn,
): { value: unknown; ok: boolean; warning?: string } {
  const trimmed = raw.trim();
  switch (col.type) {
    case "number": {
      if (trimmed === "") return { value: null, ok: true };
      const cleaned = trimmed.replace(/[$,%]/g, "").replace(/,/g, "");
      const num = Number(cleaned);
      if (Number.isFinite(num)) return { value: num, ok: true };
      return { value: null, ok: false, warning: `"${raw}" is not a valid number for column "${col.name}"` };
    }
    case "checkbox": {
      const lower = trimmed.toLowerCase();
      if (["true", "yes", "1", "x", "checked", "✓", "☑"].includes(lower)) return { value: true, ok: true };
      if (["false", "no", "0", "", "unchecked", "☐"].includes(lower)) return { value: false, ok: true };
      return { value: false, ok: false, warning: `"${raw}" is not a valid boolean for column "${col.name}"` };
    }
    case "status": {
      if (trimmed === "") return { value: "", ok: true };
      if (col.options && col.options.length > 0) {
        const match = col.options.find((opt) => opt.toLowerCase() === trimmed.toLowerCase());
        if (match) return { value: match, ok: true };
        return {
          value: col.options[0] ?? trimmed,
          ok: false,
          warning: `"${raw}" is not in allowed status options [${col.options.join(", ")}]`,
        };
      }
      return { value: trimmed, ok: true };
    }
    case "link": {
      if (trimmed === "") return { value: "", ok: true };
      if (/^https?:\/\//i.test(trimmed)) return { value: trimmed, ok: true };
      return {
        value: `https://${trimmed}`,
        ok: false,
        warning: `Prepended https:// to link "${raw}" in column "${col.name}"`,
      };
    }
    case "participant":
    case "text":
    default:
      return { value: raw, ok: true };
  }
}

export interface TablePastePatch {
  upsertRows: Array<{ rowId: string; cells: Record<string, unknown> }>;
  updateCells: Array<{ rowId: string; colId: string; value: unknown; expectedVersion?: number }>;
  deleteRowIds?: string[];
  deleteRowsIfUnmodified?: Array<{
    rowId: string;
    expectedCellVersions: Record<string, number>;
  }>;
  summary?: string;
}

/**
 * Stamps a paste undo patch with exact post-paste cell versions from the authority response
 * so Undo reverts ONLY cells that actually applied and whose version still matches
 * (preserving skipped cells and later concurrent edits including edits to newly pasted rows).
 */
export function buildVersionedPasteUndoPatch(
  plan: TablePastePlan,
  postPasteTable: TableData,
  insertedRowIds: string[],
  appliedCellVersions?: Array<{ rowId: string; colId: string; version: number }>,
): TablePastePatch {
  const appliedMap = appliedCellVersions
    ? new Map(appliedCellVersions.map((c) => [`${c.rowId}::${c.colId}`, c.version]))
    : null;

  const versionedUpdateCells: Array<{ rowId: string; colId: string; value: unknown; expectedVersion?: number }> = [];
  for (const entry of plan.undoPatch.updateCells) {
    if (appliedMap) {
      const appliedVer = appliedMap.get(`${entry.rowId}::${entry.colId}`);
      if (appliedVer === undefined) continue; // Skipped during Apply — never undo!
      versionedUpdateCells.push({ ...entry, expectedVersion: appliedVer });
    } else {
      const curVer = postPasteTable.rows[entry.rowId]?.cells[entry.colId]?.version;
      versionedUpdateCells.push({
        ...entry,
        ...(typeof curVer === "number" ? { expectedVersion: curVer } : {}),
      });
    }
  }

  const deleteRowsIfUnmodified = insertedRowIds.map((rowId) => {
    const row = postPasteTable.rows[rowId];
    const expectedCellVersions: Record<string, number> = {};
    if (row) {
      for (const [colId, cell] of Object.entries(row.cells)) {
        expectedCellVersions[colId] = cell.version;
      }
    }
    return { rowId, expectedCellVersions };
  });

  return {
    upsertRows: [],
    updateCells: versionedUpdateCells,
    deleteRowsIfUnmodified,
    summary: plan.undoPatch.summary,
  };
}

export interface TablePastePreviewCellDetail {
  prevValue: unknown;
  nextValue: unknown;
  expectedVersion: number;
}

export interface TablePastePlan {
  rowsToAddCount: number;
  cellsToUpdateCount: number;
  warnings: string[];
  previewRows: Array<{
    action: "update" | "add";
    rowId: string;
    cells: Record<string, unknown>;
    cellDetails?: Record<string, TablePastePreviewCellDetail>;
  }>;
  applyPatch: TablePastePatch;
  undoPatch: TablePastePatch;
}

/**
 * Builds an atomic rectangular paste plan + single-step atomic Undo patch for a TableData block.
 * When `targetRowOrder` (the user's currently visible filtered/sorted rowIds) is provided, targets
 * strictly those frozen visible rowIds — never hidden rows or shared `table.rowOrder` indices —
 * and captures each target cell's `expectedVersion` at preview time.
 */
export function buildSpreadsheetPastePlan(
  table: TableData,
  startRowIdx: number,
  startColIdx: number,
  matrix: string[][],
  generateRowId: (index: number) => string = (i) =>
    `row_paste_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 6)}`,
  targetRowOrder?: string[],
): TablePastePlan {
  const effectiveRowOrder = targetRowOrder ?? table.rowOrder;
  const warnings: string[] = [];
  const updateCells: Array<{ rowId: string; colId: string; value: unknown; expectedVersion?: number }> = [];
  const restoreCells: Array<{ rowId: string; colId: string; value: unknown }> = [];
  const upsertRows: Array<{ rowId: string; cells: Record<string, unknown> }> = [];
  const insertedRowIds: string[] = [];
  const previewRows: TablePastePlan["previewRows"] = [];

  for (let r = 0; r < matrix.length; r++) {
    const srcRow = matrix[r] ?? [];
    const targetRowIdx = startRowIdx + r;
    const existingRowId = effectiveRowOrder[targetRowIdx];

    if (existingRowId && table.rows[existingRowId]) {
      const existingRow = table.rows[existingRowId]!;
      const previewCellMap: Record<string, unknown> = {};
      const cellDetails: Record<string, TablePastePreviewCellDetail> = {};
      for (let c = 0; c < srcRow.length; c++) {
        const col = table.columns[startColIdx + c];
        if (!col) continue;
        const coerced = coerceCellValueForColumn(srcRow[c] ?? "", col);
        if (!coerced.ok && coerced.warning) warnings.push(coerced.warning);
        const prevCell = existingRow.cells[col.colId];
        const prevVal = prevCell?.value ?? null;
        const expectedVersion = prevCell?.version ?? 0;
        updateCells.push({
          rowId: existingRowId,
          colId: col.colId,
          value: coerced.value,
          expectedVersion,
        });
        restoreCells.push({ rowId: existingRowId, colId: col.colId, value: prevVal });
        previewCellMap[col.colId] = coerced.value;
        cellDetails[col.colId] = {
          prevValue: prevVal,
          nextValue: coerced.value,
          expectedVersion,
        };
      }
      previewRows.push({
        action: "update",
        rowId: existingRowId,
        cells: previewCellMap,
        cellDetails,
      });
    } else {
      const newRowId = generateRowId(r);
      const cellMap: Record<string, unknown> = {};
      for (let c = 0; c < srcRow.length; c++) {
        const col = table.columns[startColIdx + c];
        if (!col) continue;
        const coerced = coerceCellValueForColumn(srcRow[c] ?? "", col);
        if (!coerced.ok && coerced.warning) warnings.push(coerced.warning);
        cellMap[col.colId] = coerced.value;
      }
      upsertRows.push({ rowId: newRowId, cells: cellMap });
      insertedRowIds.push(newRowId);
      previewRows.push({ action: "add", rowId: newRowId, cells: cellMap });
    }
  }

  return {
    rowsToAddCount: upsertRows.length,
    cellsToUpdateCount: updateCells.length,
    warnings,
    previewRows,
    applyPatch: {
      upsertRows,
      updateCells,
      summary: `Pasted ${matrix.length} row(s) (${upsertRows.length} added, ${updateCells.length} cells updated)`,
    },
    undoPatch: {
      upsertRows: [],
      updateCells: restoreCells,
      deleteRowIds: insertedRowIds,
      summary: `Undid rectangular paste (${insertedRowIds.length} row(s) removed, ${restoreCells.length} cell(s) restored)`,
    },
  };
}

export interface PersonalSortSpec {
  colId: string;
  desc: boolean;
}

/**
 * Computes personally sorted & filtered row IDs WITHOUT mutating `table.rowOrder`.
 */
export function computePersonalTableRowOrder(
  table: TableData,
  opts: { sortBy?: PersonalSortSpec | null; filterText?: string },
): string[] {
  const query = (opts.filterText ?? "").trim().toLowerCase();
  const baseOrder = table.rowOrder.filter((rid) => Boolean(table.rows[rid]));

  const filtered = query
    ? baseOrder.filter((rid) => {
        const row = table.rows[rid];
        if (!row) return false;
        return table.columns.some((col) => {
          const val = row.cells[col.colId]?.value;
          return val !== null && val !== undefined && String(val).toLowerCase().includes(query);
        });
      })
    : [...baseOrder];

  if (!opts.sortBy) return filtered;
  const { colId, desc } = opts.sortBy;
  const col = table.columns.find((c) => c.colId === colId);
  if (!col) return filtered;

  return [...filtered].sort((aId, bId) => {
    const aVal = table.rows[aId]?.cells[colId]?.value;
    const bVal = table.rows[bId]?.cells[colId]?.value;
    let cmp = 0;
    if (col.type === "number") {
      const na = typeof aVal === "number" ? aVal : Number.NEGATIVE_INFINITY;
      const nb = typeof bVal === "number" ? bVal : Number.NEGATIVE_INFINITY;
      cmp = na - nb;
    } else if (col.type === "checkbox") {
      cmp = Number(Boolean(aVal)) - Number(Boolean(bVal));
    } else {
      cmp = String(aVal ?? "").localeCompare(String(bVal ?? ""), undefined, { numeric: true });
    }
    return desc ? -cmp : cmp;
  });
}

/**
 * Computes the complete shared rowOrder if a human explicitly chooses "Apply order to shared table".
 * Keeps any currently filtered-out rows appended in their existing relative order so no rows are dropped.
 */
export function computeSharedReorderFromPersonalView(
  table: TableData,
  visibleOrderedRowIds: string[],
): string[] {
  const seen = new Set(visibleOrderedRowIds);
  const tail = table.rowOrder.filter((id) => !seen.has(id) && Boolean(table.rows[id]));
  return [...visibleOrderedRowIds, ...tail];
}

const PROPOSAL_ROW_LABEL_MAX_CHARS = 36;

/**
 * Formats a table cell proposal target into a human-readable `"<rowLabel> · <colName>"` label
 * with a raw `"<rowId>.<colId>"` tooltip for Review cards.
 */
export function formatProposalCellTarget(
  blocks: PageBlock[] | undefined,
  tableId: string | undefined,
  rowId: string,
  colId: string,
  _expectedValue?: unknown,
): { label: string; tooltip: string } {
  const tableBlocks = (blocks ?? []).filter((b): b is TableBlock => b.type === "table");
  const matchedBlock =
    (tableId ? tableBlocks.find((b) => b.table.tableId === tableId) : undefined) ??
    tableBlocks.find((b) => Boolean(b.table.rows[rowId]) || b.table.rowOrder.includes(rowId));
  const table = matchedBlock?.table;

  const col = table?.columns.find((c) => c.colId === colId);
  const colName = col?.name?.trim() ? col.name : colId;

  let rowLabel: string | null = null;
  if (table) {
    const row = table.rows[rowId];
    const rowIndex = table.rowOrder.indexOf(rowId);
    const primaryCol = table.columns.find((c) => c.type !== "checkbox");
    if (row && primaryCol && primaryCol.colId !== colId) {
      const rawPrimary = row.cells[primaryCol.colId]?.value;
      if (typeof rawPrimary === "string" && rawPrimary.trim().length > 0) {
        const trimmed = rawPrimary.trim();
        rowLabel =
          trimmed.length > PROPOSAL_ROW_LABEL_MAX_CHARS
            ? `${trimmed.slice(0, PROPOSAL_ROW_LABEL_MAX_CHARS - 1).trimEnd()}…`
            : trimmed;
      } else if (typeof rawPrimary === "number" && Number.isFinite(rawPrimary)) {
        const text = String(rawPrimary);
        rowLabel =
          text.length > PROPOSAL_ROW_LABEL_MAX_CHARS
            ? `${text.slice(0, PROPOSAL_ROW_LABEL_MAX_CHARS - 1)}…`
            : text;
      }
    }
    if (!rowLabel) {
      rowLabel = rowIndex >= 0 ? `Row ${rowIndex + 1}` : rowId;
    }
  } else {
    rowLabel = rowId;
  }

  return {
    label: `${rowLabel} · ${colName}`,
    tooltip: `${rowId}.${colId}`,
  };
}
