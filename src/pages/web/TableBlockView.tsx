import React, { useCallback, useEffect, useMemo, useState } from "react";
import { flexRender, tableFeatures, useTable, type ColumnDef } from "@tanstack/react-table";
import type * as Y from "yjs";
import type { TableBlock, TableColumn, TableRow } from "../types.js";
import { pageApi } from "./api.js";
import {
  buildSpreadsheetPastePlan,
  buildVersionedPasteUndoPatch,
  computePersonalTableRowOrder,
  computeSharedReorderFromPersonalView,
  parseSpreadsheetPaste,
  type PersonalSortSpec,
  type TablePastePatch,
  type TablePastePlan,
} from "./table-helpers.js";
import { applyBrowserYjsTableCellEdit } from "./yjs-cell.js";

const features = tableFeatures({});

interface TableBlockViewProps {
  pageId: string;
  block: TableBlock;
  ydoc: Y.Doc;
  actorId: string;
  canEdit: boolean;
  onAskRows: (tableId: string, rowIds: string[]) => void;
  onRefreshPage: () => Promise<void>;
}

interface TableRowItem {
  rowId: string;
  row: TableRow;
}

export function TableBlockView({
  pageId,
  block,
  ydoc,
  actorId,
  canEdit,
  onAskRows,
  onRefreshPage,
}: TableBlockViewProps): React.ReactElement {
  const { table } = block;
  const [sortBy, setSortBy] = useState<PersonalSortSpec | null>(null);
  const [filterText, setFilterText] = useState("");
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [pastePlan, setPastePlan] = useState<TablePastePlan | null>(null);
  const [lastPasteUndo, setLastPasteUndo] = useState<TablePastePatch | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const visibleRowIds = useMemo(
    () => computePersonalTableRowOrder(table, { sortBy, filterText }),
    [table, sortBy, filterText],
  );

  const hasOrderDiff = useMemo(() => {
    if (!sortBy) return false;
    const candidate = computeSharedReorderFromPersonalView(table, visibleRowIds);
    return candidate.some((id, idx) => table.rowOrder[idx] !== id);
  }, [sortBy, table, visibleRowIds]);

  const rowItems = useMemo<TableRowItem[]>(
    () =>
      visibleRowIds
        .map((rowId) => {
          const row = table.rows[rowId];
          return row ? { rowId, row } : null;
        })
        .filter((item): item is TableRowItem => item !== null),
    [table.rows, visibleRowIds],
  );

  const toggleRowSelection = useCallback((rowId: string) => {
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }, []);

  const toggleAllVisible = useCallback(() => {
    setSelectedRowIds((prev) => {
      const allSelected = visibleRowIds.length > 0 && visibleRowIds.every((id) => prev.has(id));
      if (allSelected) return new Set();
      return new Set(visibleRowIds);
    });
  }, [visibleRowIds]);

  const commitCellEdit = useCallback(
    (rowId: string, col: TableColumn, value: unknown) => {
      if (!canEdit) return;
      applyBrowserYjsTableCellEdit(ydoc, {
        tableId: table.tableId,
        rowId,
        colId: col.colId,
        value,
        authorId: actorId,
      });
    },
    [actorId, canEdit, table.tableId, ydoc],
  );

  const handleCellPaste = useCallback(
    (
      e: React.ClipboardEvent<HTMLElement>,
      rowIdx: number,
      colIdx: number,
    ) => {
      if (!canEdit) return;
      const rawText = e.clipboardData.getData("text/plain");
      const rawHtml = e.clipboardData.getData("text/html");
      // Only intercept rectangular multi-cell pastes (tab or multi-line or HTML table)
      const isRectangular = rawText.includes("\t") || rawText.includes("\n") || /<tr[\s>]/i.test(rawHtml);
      if (!isRectangular) return;
      const matrix = parseSpreadsheetPaste(rawText, rawHtml);
      if (matrix.length === 0 || (matrix.length === 1 && (matrix[0]?.length ?? 0) <= 1)) return;
      e.preventDefault();
      const plan = buildSpreadsheetPastePlan(table, rowIdx, colIdx, matrix);
      setPastePlan(plan);
    },
    [canEdit, table],
  );

  const applyPastePlan = useCallback(async () => {
    if (!pastePlan || busy) return;
    setBusy(true);
    try {
      const res = await pageApi.batchTablePatch(pageId, table.tableId, pastePlan.applyPatch);
      const versionedUndo = buildVersionedPasteUndoPatch(pastePlan, res.table, res.insertedRowIds);
      setLastPasteUndo(versionedUndo);
      setPastePlan(null);
      setStatusNote("Paste applied. Press Cmd/Ctrl+Z to undo.");
      await onRefreshPage();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : "Failed to apply paste.");
    } finally {
      setBusy(false);
    }
  }, [busy, onRefreshPage, pageId, pastePlan, table.tableId]);

  const undoLastPaste = useCallback(async () => {
    if (!lastPasteUndo || busy) return;
    setBusy(true);
    try {
      const res = await pageApi.batchTablePatch(pageId, table.tableId, lastPasteUndo);
      setLastPasteUndo(null);
      if (res.skippedCells.length > 0) {
        const preservedList = res.skippedCells
          .map((c) => `${c.rowId}.${c.colId}`)
          .join(", ");
        setStatusNote(
          `Undo reverted ${res.revertedCount} change(s); preserved ${res.skippedCells.length} newer edit(s): ${preservedList}.`,
        );
      } else {
        setStatusNote("Reverted last spreadsheet paste.");
      }
      await onRefreshPage();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : "Undo failed.");
    } finally {
      setBusy(false);
    }
  }, [busy, lastPasteUndo, onRefreshPage, pageId, table.tableId]);

  useEffect(() => {
    if (!lastPasteUndo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        // Avoid hijacking typing inside ProseMirror or composers
        const active = document.activeElement;
        if (active && active.closest(".ProseMirror, .lp-rail")) return;
        e.preventDefault();
        void undoLastPaste();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lastPasteUndo, undoLastPaste]);

  const handleApplySharedOrder = useCallback(async () => {
    if (!canEdit || busy) return;
    setBusy(true);
    try {
      const nextOrder = computeSharedReorderFromPersonalView(table, visibleRowIds);
      await pageApi.reorderTableRows(pageId, table.tableId, nextOrder);
      setSortBy(null);
      setStatusNote("Shared row order updated for everyone.");
      await onRefreshPage();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : "Reorder failed.");
    } finally {
      setBusy(false);
    }
  }, [busy, canEdit, onRefreshPage, pageId, table, visibleRowIds]);

  const handleAddRow = useCallback(async () => {
    if (!canEdit || busy) return;
    setBusy(true);
    try {
      const defaults: Record<string, unknown> = {};
      for (const col of table.columns) {
        if (col.type === "checkbox") defaults[col.colId] = false;
        else if (col.type === "status" && col.options?.[0]) defaults[col.colId] = col.options[0];
        else if (col.type === "number") defaults[col.colId] = 0;
        else defaults[col.colId] = "";
      }
      await pageApi.batchTablePatch(pageId, table.tableId, {
        upsertRows: [{ rowId: `row_${Date.now().toString(36)}`, cells: defaults }],
        updateCells: [],
        summary: "Added table row",
      });
      await onRefreshPage();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : "Add row failed.");
    } finally {
      setBusy(false);
    }
  }, [busy, canEdit, onRefreshPage, pageId, table.columns, table.tableId]);

  const handleDeleteRow = useCallback(
    async (rowId: string) => {
      if (!canEdit || busy) return;
      setBusy(true);
      try {
        await pageApi.deleteTableRow(pageId, table.tableId, rowId);
        setSelectedRowIds((prev) => {
          const next = new Set(prev);
          next.delete(rowId);
          return next;
        });
        await onRefreshPage();
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : "Delete row failed.");
      } finally {
        setBusy(false);
      }
    },
    [busy, canEdit, onRefreshPage, pageId, table.tableId],
  );

  const columns = useMemo<Array<ColumnDef<typeof features, TableRowItem>>>(
    () => [
      {
        id: "__select",
        header: () => (
          <input
            type="checkbox"
            aria-label="Select all rows"
            checked={visibleRowIds.length > 0 && visibleRowIds.every((id) => selectedRowIds.has(id))}
            onChange={toggleAllVisible}
          />
        ),
        cell: ({ row }) => (
          <input
            type="checkbox"
            aria-label={`Select row ${row.original.rowId}`}
            checked={selectedRowIds.has(row.original.rowId)}
            onChange={() => toggleRowSelection(row.original.rowId)}
          />
        ),
      },
      ...table.columns.map(
        (col, colIdx): ColumnDef<typeof features, TableRowItem> => ({
          id: col.colId,
          header: () => {
            const isSorted = sortBy?.colId === col.colId;
            const arrow = isSorted ? (sortBy.desc ? " ↓" : " ↑") : "";
            return (
              <button
                type="button"
                className="lp-sort-btn"
                onClick={() =>
                  setSortBy((prev) =>
                    prev?.colId === col.colId
                      ? prev.desc
                        ? null
                        : { colId: col.colId, desc: true }
                      : { colId: col.colId, desc: false },
                  )
                }
                title="Personal sort (does not change shared row order)"
              >
                <span>{col.name}</span>
                <span className="lp-muted">{arrow}</span>
              </button>
            );
          },
          cell: ({ row }) => {
          const cell = row.original.row.cells[col.colId];
          const val = cell?.value;
          const conflicts = cell?.conflicts;
          const rowId = row.original.rowId;

          let control: React.ReactNode;
          if (col.type === "checkbox") {
            control = (
              <input
                type="checkbox"
                checked={Boolean(val)}
                disabled={!canEdit}
                onChange={(e) => commitCellEdit(rowId, col, e.target.checked)}
              />
            );
          } else if (col.type === "status" && col.options && col.options.length > 0) {
            control = (
              <select
                className="lp-cell-input"
                value={typeof val === "string" ? val : ""}
                disabled={!canEdit}
                onChange={(e) => commitCellEdit(rowId, col, e.target.value)}
              >
                {col.options.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            );
          } else if (col.type === "number") {
            control = (
              <input
                type="number"
                className="lp-cell-input"
                defaultValue={typeof val === "number" ? String(val) : ""}
                key={`${rowId}:${col.colId}:${String(val ?? "")}`}
                disabled={!canEdit}
                onPaste={(e) => handleCellPaste(e, row.index, colIdx)}
                onBlur={(e) => {
                  const next = e.target.value.trim() === "" ? null : Number(e.target.value);
                  if (next !== val && (next === null || Number.isFinite(next))) {
                    commitCellEdit(rowId, col, next);
                  }
                }}
              />
            );
          } else {
            control = (
              <input
                type={col.type === "link" ? "url" : "text"}
                className="lp-cell-input"
                defaultValue={val === null || val === undefined ? "" : String(val)}
                key={`${rowId}:${col.colId}:${String(val ?? "")}`}
                disabled={!canEdit}
                onPaste={(e) => handleCellPaste(e, row.index, colIdx)}
                onBlur={(e) => {
                  if (e.target.value !== String(val ?? "")) {
                    commitCellEdit(rowId, col, e.target.value);
                  }
                }}
              />
            );
          }

          return (
            <div>
              {control}
              {conflicts && conflicts.length > 0 ? (
                <div className="lp-cell-conflict">
                  Conflict: {conflicts.map((c) => `${c.authorHandle}=${String(c.value)}`).join(" vs ")}
                </div>
              ) : null}
            </div>
          );
        },
        }),
      ),
      ...(canEdit
        ? [
            {
              id: "__actions",
              header: () => <span className="lp-muted">Row</span>,
              cell: ({ row }: { row: { original: TableRowItem } }) => (
                <button
                  type="button"
                  className="lp-btn lp-btn--ghost"
                  onClick={() => void handleDeleteRow(row.original.rowId)}
                  title="Delete row"
                >
                  ×
                </button>
              ),
            } satisfies ColumnDef<typeof features, TableRowItem>,
          ]
        : []),
    ],
    [
      canEdit,
      commitCellEdit,
      handleCellPaste,
      handleDeleteRow,
      selectedRowIds,
      sortBy,
      table.columns,
      toggleAllVisible,
      toggleRowSelection,
      visibleRowIds,
    ],
  );

  const tanstackTable = useTable<typeof features, TableRowItem>({
    features,
    data: rowItems,
    columns,
  });

  const selectedVisibleIds = useMemo(
    () => Array.from(selectedRowIds).filter((id) => Boolean(table.rows[id])),
    [selectedRowIds, table.rows],
  );

  return (
    <section className="lp-block-card" data-table-id={table.tableId}>
      <div className="lp-block-header">
        <div className="lp-block-title">
          {table.title || "Table"}{" "}
          <span className="lp-muted">({table.rowOrder.length} rows)</span>
        </div>
        <div className="lp-table-controls">
          <input
            type="search"
            className="lp-input lp-table-filter"
            placeholder="Personal filter…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            aria-label="Personal table filter"
          />
          {hasOrderDiff && canEdit ? (
            <button
              type="button"
              className="lp-btn lp-btn--primary"
              disabled={busy}
              onClick={() => void handleApplySharedOrder()}
            >
              Apply order to shared table
            </button>
          ) : null}
          {lastPasteUndo && canEdit ? (
            <button
              type="button"
              className="lp-btn"
              disabled={busy}
              onClick={() => void undoLastPaste()}
            >
              Undo last paste
            </button>
          ) : null}
          {canEdit ? (
            <button
              type="button"
              className="lp-btn"
              disabled={busy}
              onClick={() => void handleAddRow()}
            >
              + Add row
            </button>
          ) : null}
        </div>
      </div>

      {pastePlan ? (
        <div className="lp-paste-preview" role="region" aria-label="Spreadsheet paste preview">
          <div>
            <strong>Spreadsheet paste preview:</strong> {pastePlan.cellsToUpdateCount} cell(s) to
            update, {pastePlan.rowsToAddCount} row(s) to add.
          </div>
          {pastePlan.warnings.length > 0 ? (
            <div className="lp-cell-conflict">
              Coercion notes: {pastePlan.warnings.slice(0, 3).join(" · ")}
            </div>
          ) : null}
          <div className="lp-card-actions">
            <button
              type="button"
              className="lp-btn lp-btn--working"
              disabled={busy}
              onClick={() => void applyPastePlan()}
            >
              Apply paste
            </button>
            <button
              type="button"
              className="lp-btn"
              disabled={busy}
              onClick={() => setPastePlan(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="lp-table-scroll">
        <table className="lp-table">
          <thead>
            {tanstackTable.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => (
                  <th key={header.id}>
                    {header.isPlaceholder
                      ? null
                      : flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {tanstackTable.getRowModel().rows.map((row) => (
              <tr
                key={row.original.rowId}
                className={selectedRowIds.has(row.original.rowId) ? "is-selected" : undefined}
              >
                {row.getAllCells().map((cell) => (
                  <td key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selectedVisibleIds.length > 0 ? (
        <div className="lp-row-ask-bar">
          <span>
            {selectedVisibleIds.length} row{selectedVisibleIds.length === 1 ? "" : "s"} selected
          </span>
          <div className="lp-card-actions">
            <button
              type="button"
              className="lp-btn lp-btn--primary"
              onClick={() => onAskRows(table.tableId, selectedVisibleIds)}
            >
              Ask agent…
            </button>
            <button
              type="button"
              className="lp-btn lp-btn--ghost"
              onClick={() => setSelectedRowIds(new Set())}
            >
              Clear
            </button>
          </div>
        </div>
      ) : null}

      {statusNote ? <div className="lp-muted" style={{ marginTop: 6 }}>{statusNote}</div> : null}
    </section>
  );
}
