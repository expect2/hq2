import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { tableFeatures, useTable, type ColumnDef } from "@tanstack/react-table";
import type * as Y from "yjs";
import type { TableBlock, TableCell, TableColumn, TableRow } from "../types.js";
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
  onCellDraftDirtyChange?: (cellKey: string, dirty: boolean) => void;
  onRefreshPage: () => Promise<void>;
}

interface TableRowItem {
  rowId: string;
  row: TableRow;
}

interface CellCommitMeta {
  baseVersion?: number;
  baseUpdatedBy?: string;
}

type ColumnDensity =
  | "select"
  | "actions"
  | "checkbox"
  | "number"
  | "status"
  | "participant"
  | "link"
  | "compact"
  | "prose";

function unwrapDisplayValue(raw: unknown): unknown {
  let cur = raw;
  let depth = 0;
  while (
    depth < 8 &&
    cur &&
    typeof cur === "object" &&
    !Array.isArray(cur) &&
    Object.prototype.hasOwnProperty.call(cur, "value")
  ) {
    cur = (cur as { value: unknown }).value;
    depth += 1;
  }
  return cur;
}

function formatCellDisplayString(raw: unknown, colType: TableColumn["type"]): string {
  const value = unwrapDisplayValue(raw);
  if (colType === "number") {
    return typeof value === "number" ? String(value) : "";
  }
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => String(item)).join(", ");
  return String(value);
}

function computeColumnDensity(col: TableColumn, rows: Record<string, TableRow>): ColumnDensity {
  if (col.type === "checkbox") return "checkbox";
  if (col.type === "number") return "number";
  if (col.type === "status") return "status";
  if (col.type === "participant") return "participant";
  if (col.type === "link") return "link";
  let maxLen = 0;
  let hasAnyValue = false;
  for (const row of Object.values(rows)) {
    const s = formatCellDisplayString(row.cells[col.colId]?.value, col.type).trim();
    if (s.length > 0) {
      hasAnyValue = true;
      if (s.length > maxLen) maxLen = s.length;
    }
  }
  if (hasAnyValue && maxLen <= 16 && col.name.trim().length <= 12) {
    return "compact";
  }
  return "prose";
}

interface EditableCellInputProps {
  tableId: string;
  col: TableColumn;
  rowId: string;
  rowPosition: number;
  colIdx: number;
  cell: TableCell | undefined;
  canEdit: boolean;
  onCommit: (rowId: string, col: TableColumn, value: unknown, meta?: CellCommitMeta) => void;
  onPaste: (e: React.ClipboardEvent<HTMLElement>, rowId: string, colIdx: number) => void;
  onCellDraftDirtyChange?: (cellKey: string, dirty: boolean) => void;
}

/**
 * Stable focus-preserving table cell control:
 * - Uses an auto-growing wrapped `<textarea>` for `text` columns so multi-sentence speaking cues
 *   wrap cleanly across lines with zero horizontal clipping.
 * - Never unmounts on unrelated room events.
 * - Tracks explicit `isDirtyRef` (only set inside `onChange`), so blurring an untouched cell sends
 *   ZERO writes and remote edits appear immediately while untouched.
 * - Preserves `Enter` to commit (`Shift+Enter` for newline in text cells), `Escape` to revert,
 *   `blur` to commit, `Tab` navigation, causal `baseVersion`/`baseUpdatedBy` conflict tracking,
 *   `window.__hq2Dirty()`, and `useLayoutEffect([rowPosition])` focus/selection restoration.
 */
function EditableCellInput({
  tableId,
  col,
  rowId,
  rowPosition,
  colIdx,
  cell,
  canEdit,
  onCommit,
  onPaste,
  onCellDraftDirtyChange,
}: EditableCellInputProps): React.ReactElement {
  const isTextArea = col.type === "text";
  const value = cell?.value;
  const cellVersion = cell?.version ?? 0;
  const cellUpdatedBy = cell?.updatedBy;
  const cellKey = `${tableId}:${rowId}:${col.colId}`;

  const stringVal = formatCellDisplayString(value, col.type);

  const [draft, setDraft] = useState(stringVal);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isFocusedRef = useRef(false);
  const selectionRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const isDirtyRef = useRef(false);
  const baseVersionRef = useRef<number>(cellVersion);
  const baseUpdatedByRef = useRef<string | undefined>(cellUpdatedBy);
  const dirtyCallbackRef = useRef(onCellDraftDirtyChange);
  dirtyCallbackRef.current = onCellDraftDirtyChange;

  const syncTextareaHeight = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight, 24)}px`;
  }, []);

  // Keep draft and causal base synced with incoming room updates ONLY while the user hasn't typed.
  useEffect(() => {
    if (!isDirtyRef.current) {
      setDraft(stringVal);
      baseVersionRef.current = cellVersion;
      baseUpdatedByRef.current = cellUpdatedBy;
    }
  }, [cellUpdatedBy, cellVersion, stringVal]);

  // Auto-grow wrapped textareas whenever content changes or the cell width resizes.
  useLayoutEffect(() => {
    if (!isTextArea) return;
    syncTextareaHeight(textareaRef.current);
  }, [draft, isTextArea, syncTextareaHeight]);

  useEffect(() => {
    if (!isTextArea) return;
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      if (nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        syncTextareaHeight(el);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isTextArea, syncTextareaHeight]);

  // If a peer's shared row reorder moves this <tr> in the DOM via insertBefore, browsers can drop
  // focus on the moved descendant. Re-attach focus + cursor selection synchronously after commit.
  useLayoutEffect(() => {
    const el = isTextArea ? textareaRef.current : inputRef.current;
    if (isFocusedRef.current && el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
      if (col.type !== "number" && selectionRef.current.start !== null && selectionRef.current.end !== null) {
        try {
          el.setSelectionRange(selectionRef.current.start, selectionRef.current.end);
        } catch {
          // Ignore selection restoration errors on unsupported input types.
        }
      }
    }
  }, [col.type, isTextArea, rowPosition]);

  // Ensure unmounting an edited cell clears its dirty registration.
  useEffect(() => {
    return () => {
      if (isDirtyRef.current) {
        isDirtyRef.current = false;
        dirtyCallbackRef.current?.(cellKey, false);
      }
    };
  }, [cellKey]);

  const commitValue = useCallback(
    (rawVal: string) => {
      if (!isDirtyRef.current) return;
      const commitMeta: CellCommitMeta = {
        baseVersion: baseVersionRef.current,
        baseUpdatedBy: baseUpdatedByRef.current,
      };
      if (col.type === "number") {
        const next = rawVal.trim() === "" ? null : Number(rawVal);
        if (next === null || Number.isFinite(next)) {
          onCommit(rowId, col, next, commitMeta);
        }
      } else {
        onCommit(rowId, col, rawVal, commitMeta);
      }
      isDirtyRef.current = false;
      dirtyCallbackRef.current?.(cellKey, false);
    },
    [cellKey, col, onCommit, rowId],
  );

  const handleFocus = () => {
    isFocusedRef.current = true;
    if (!isDirtyRef.current) {
      baseVersionRef.current = cellVersion;
      baseUpdatedByRef.current = cellUpdatedBy;
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (!isDirtyRef.current) {
      isDirtyRef.current = true;
      dirtyCallbackRef.current?.(cellKey, true);
    }
    if (col.type !== "number") {
      selectionRef.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
    }
    setDraft(e.target.value);
  };

  const handleSelect = (e: React.SyntheticEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (col.type !== "number") {
      const el = e.currentTarget;
      selectionRef.current = { start: el.selectionStart, end: el.selectionEnd };
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === "Escape" && isDirtyRef.current) {
      e.preventDefault();
      e.stopPropagation();
      isDirtyRef.current = false;
      dirtyCallbackRef.current?.(cellKey, false);
      setDraft(stringVal);
      baseVersionRef.current = cellVersion;
      baseUpdatedByRef.current = cellUpdatedBy;
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commitValue(e.currentTarget.value);
      e.currentTarget.blur();
    }
  };

  const handleBlur = (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    isFocusedRef.current = false;
    commitValue(e.target.value);
  };

  if (isTextArea) {
    return (
      <textarea
        ref={textareaRef}
        rows={1}
        className="lp-cell-input lp-cell-textarea"
        aria-label={`${col.name} (${rowId})`}
        value={draft}
        disabled={!canEdit}
        onFocus={handleFocus}
        onChange={handleChange}
        onSelect={handleSelect}
        onKeyDown={handleKeyDown}
        onPaste={(e) => onPaste(e, rowId, colIdx)}
        onBlur={handleBlur}
      />
    );
  }

  return (
    <input
      ref={inputRef}
      type={col.type === "number" ? "number" : col.type === "link" ? "url" : "text"}
      className="lp-cell-input"
      aria-label={`${col.name} (${rowId})`}
      value={draft}
      disabled={!canEdit}
      onFocus={handleFocus}
      onChange={handleChange}
      onSelect={handleSelect}
      onKeyDown={handleKeyDown}
      onPaste={(e) => onPaste(e, rowId, colIdx)}
      onBlur={handleBlur}
    />
  );
}

interface TableDataCellViewProps {
  tableId: string;
  col: TableColumn;
  colIdx: number;
  rowId: string;
  rowPosition: number;
  cell: TableCell | undefined;
  canEdit: boolean;
  onCommit: (rowId: string, col: TableColumn, value: unknown, meta?: CellCommitMeta) => void;
  onPaste: (e: React.ClipboardEvent<HTMLElement>, rowId: string, colIdx: number) => void;
  onCellDraftDirtyChange?: (cellKey: string, dirty: boolean) => void;
}

function TableDataCellView({
  tableId,
  col,
  colIdx,
  rowId,
  rowPosition,
  cell,
  canEdit,
  onCommit,
  onPaste,
  onCellDraftDirtyChange,
}: TableDataCellViewProps): React.ReactElement {
  const val = cell?.value;
  const conflicts = cell?.conflicts;
  const commitMeta: CellCommitMeta = {
    baseVersion: cell?.version ?? 0,
    baseUpdatedBy: cell?.updatedBy,
  };

  let control: React.ReactNode;
  if (col.type === "checkbox") {
    control = (
      <input
        type="checkbox"
        checked={Boolean(val)}
        disabled={!canEdit}
        onChange={(e) => onCommit(rowId, col, e.target.checked, commitMeta)}
      />
    );
  } else if (col.type === "status" && col.options && col.options.length > 0) {
    control = (
      <select
        className="lp-cell-input"
        value={typeof val === "string" ? val : ""}
        disabled={!canEdit}
        onChange={(e) => onCommit(rowId, col, e.target.value, commitMeta)}
      >
        {col.options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    );
  } else {
    control = (
      <EditableCellInput
        tableId={tableId}
        col={col}
        rowId={rowId}
        rowPosition={rowPosition}
        colIdx={colIdx}
        cell={cell}
        canEdit={canEdit}
        onCommit={onCommit}
        onPaste={onPaste}
        onCellDraftDirtyChange={onCellDraftDirtyChange}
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
}

export function TableBlockView({
  pageId,
  block,
  ydoc,
  actorId,
  canEdit,
  onAskRows,
  onCellDraftDirtyChange,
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
    (rowId: string, col: TableColumn, value: unknown, meta?: CellCommitMeta) => {
      if (!canEdit) return;
      applyBrowserYjsTableCellEdit(ydoc, {
        tableId: table.tableId,
        rowId,
        colId: col.colId,
        value,
        authorId: actorId,
        ...(typeof meta?.baseVersion === "number" ? { baseVersion: meta.baseVersion } : {}),
        ...(meta?.baseUpdatedBy !== undefined ? { baseUpdatedBy: meta.baseUpdatedBy } : {}),
      });
    },
    [actorId, canEdit, table.tableId, ydoc],
  );

  const handleCellPaste = useCallback(
    (
      e: React.ClipboardEvent<HTMLElement>,
      rowId: string,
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
      const visibleStartIdx = visibleRowIds.indexOf(rowId);
      if (visibleStartIdx < 0) return;
      e.preventDefault();
      // Bind paste strictly to currently visible rowIds + freeze each target cell's expectedVersion!
      const plan = buildSpreadsheetPastePlan(
        table,
        visibleStartIdx,
        colIdx,
        matrix,
        undefined,
        visibleRowIds,
      );
      setPastePlan(plan);
    },
    [canEdit, table, visibleRowIds],
  );

  const stalePreviewTargets = useMemo(() => {
    if (!pastePlan) return [];
    return pastePlan.applyPatch.updateCells.filter((u) => {
      if (u.expectedVersion === undefined) return false;
      const curVer = table.rows[u.rowId]?.cells[u.colId]?.version ?? 0;
      return curVer !== u.expectedVersion;
    });
  }, [pastePlan, table.rows]);

  const applyPastePlan = useCallback(async () => {
    if (!pastePlan || busy) return;
    setBusy(true);
    try {
      const res = await pageApi.batchTablePatch(pageId, table.tableId, pastePlan.applyPatch);
      const versionedUndo = buildVersionedPasteUndoPatch(
        pastePlan,
        res.table,
        res.insertedRowIds,
        res.appliedCellVersions,
      );
      const hasAppliedChanges =
        versionedUndo.updateCells.length > 0 || (versionedUndo.deleteRowsIfUnmodified?.length ?? 0) > 0;
      setLastPasteUndo(hasAppliedChanges ? versionedUndo : null);
      setPastePlan(null);
      if (res.skippedCells.length > 0) {
        const preserved = res.skippedCells
          .map((c) => `${c.rowId}.${c.colId} (now ${JSON.stringify(c.currentValue)})`)
          .join(", ");
        setStatusNote(
          `Preserved ${res.skippedCells.length} cell(s) changed while preview was open: ${preserved}.${
            res.updatedCells > 0 || res.insertedRowIds.length > 0
              ? ` Applied ${res.updatedCells} cell(s) and ${res.insertedRowIds.length} row(s).`
              : ""
          }`,
        );
      } else {
        setStatusNote("Paste applied. Press Cmd/Ctrl+Z to undo.");
      }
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

  const colSignature = useMemo(
    () => table.columns.map((c) => `${c.colId}:${c.type}`).join("|"),
    [table.columns],
  );
  const colIndexById = useMemo(() => {
    const map = new Map<string, { col: TableColumn; colIdx: number; density: ColumnDensity }>();
    table.columns.forEach((col, colIdx) =>
      map.set(col.colId, { col, colIdx, density: computeColumnDensity(col, table.rows) }),
    );
    return map;
  }, [table.columns, table.rows]);

  // Keep TanStack ColumnDefs purely declarative (zero inline component identities!) so React never
  // unmounts focused table cell inputs when unrelated proposals/comments/edits arrive via WebSocket.
  const columns = useMemo<Array<ColumnDef<typeof features, TableRowItem>>>(
    () => [
      { id: "__select" },
      ...table.columns.map((col): ColumnDef<typeof features, TableRowItem> => ({
        id: col.colId,
      })),
      ...(canEdit ? [{ id: "__actions" } satisfies ColumnDef<typeof features, TableRowItem>] : []),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canEdit, colSignature],
  );

  const tanstackTable = useTable<typeof features, TableRowItem>({
    features,
    data: rowItems,
    columns,
    getRowId: (item) => item.rowId,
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
          {stalePreviewTargets.length > 0 ? (
            <div className="lp-cell-conflict">
              Changed since preview opened ({stalePreviewTargets.length} cell
              {stalePreviewTargets.length === 1 ? "" : "s"} will be preserved):{" "}
              {stalePreviewTargets.map((u) => `${u.rowId}.${u.colId}`).join(", ")}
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
                {hg.headers.map((header) => {
                  const colId = header.column.id;
                  if (colId === "__select") {
                    return (
                      <th key={header.id} data-col-density="select">
                        <input
                          type="checkbox"
                          aria-label="Select all rows"
                          checked={
                            visibleRowIds.length > 0 && visibleRowIds.every((id) => selectedRowIds.has(id))
                          }
                          onChange={toggleAllVisible}
                        />
                      </th>
                    );
                  }
                  if (colId === "__actions") {
                    return (
                      <th key={header.id} data-col-density="actions">
                        <span className="lp-muted">Row</span>
                      </th>
                    );
                  }
                  const entry = colIndexById.get(colId);
                  if (!entry) return <th key={header.id} />;
                  const { col, density } = entry;
                  const isSorted = sortBy?.colId === col.colId;
                  const arrow = isSorted ? (sortBy.desc ? " ↓" : " ↑") : "";
                  return (
                    <th
                      key={header.id}
                      data-col-type={col.type}
                      data-col-density={density}
                      style={typeof col.width === "number" ? { width: `${col.width}px` } : undefined}
                    >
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
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {tanstackTable.getRowModel().rows.map((row, rowPosition) => (
              <tr
                key={row.original.rowId}
                className={selectedRowIds.has(row.original.rowId) ? "is-selected" : undefined}
              >
                {row.getAllCells().map((cell) => {
                  const colId = cell.column.id;
                  const cellDomKey = `${row.original.rowId}:${colId}`;
                  if (colId === "__select") {
                    return (
                      <td key={cellDomKey} data-col-density="select">
                        <input
                          type="checkbox"
                          aria-label={`Select row ${row.original.rowId}`}
                          checked={selectedRowIds.has(row.original.rowId)}
                          onChange={() => toggleRowSelection(row.original.rowId)}
                        />
                      </td>
                    );
                  }
                  if (colId === "__actions") {
                    return (
                      <td key={cellDomKey} data-col-density="actions">
                        <button
                          type="button"
                          className="lp-btn lp-btn--ghost"
                          onClick={() => void handleDeleteRow(row.original.rowId)}
                          title="Delete row"
                        >
                          ×
                        </button>
                      </td>
                    );
                  }
                  const entry = colIndexById.get(colId);
                  if (!entry) return <td key={cellDomKey} />;
                  return (
                    <td
                      key={cellDomKey}
                      data-col-type={entry.col.type}
                      data-col-density={entry.density}
                    >
                      <TableDataCellView
                        tableId={table.tableId}
                        col={entry.col}
                        colIdx={entry.colIdx}
                        rowId={row.original.rowId}
                        rowPosition={rowPosition}
                        cell={row.original.row.cells[entry.col.colId]}
                        canEdit={canEdit}
                        onCommit={commitCellEdit}
                        onPaste={handleCellPaste}
                        onCellDraftDirtyChange={onCellDraftDirtyChange}
                      />
                    </td>
                  );
                })}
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
