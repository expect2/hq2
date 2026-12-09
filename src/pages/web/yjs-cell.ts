import * as Y from "yjs";

/**
 * Browser-safe Yjs cell-level table edit helper matching `applyYjsTableCellEdit` in `src/pages/store.ts`.
 * Edits strictly the `(tableId, rowId, colId)` entry in `doc.getMap("tableCells")` so concurrent
 * offline edits across cells/rows merge cleanly.
 */
export function applyBrowserYjsTableCellEdit(
  doc: Y.Doc,
  params: {
    tableId: string;
    rowId: string;
    colId: string;
    value: unknown;
    authorId: string;
    /** Explicit cell version observed when the user started editing (preserves 3-way conflict detection). */
    baseVersion?: number;
    /** Explicit author of the cell version observed when editing started. */
    baseUpdatedBy?: string;
    updatedAt?: string;
  },
): { key: string; version: number } {
  const key = `${params.tableId}:${params.rowId}:${params.colId}`;
  const cellsMap = doc.getMap<string>("tableCells");
  let prevVersion = 0;
  let baseVersion = 0;
  let baseUpdatedBy: string | undefined;
  const existingRaw = cellsMap.get(key);
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as {
        version?: number;
        updatedBy?: string;
        baseVersion?: number;
        baseUpdatedBy?: string;
      };
      if (typeof parsed.version === "number") prevVersion = parsed.version;
      if (typeof parsed.baseVersion === "number" && parsed.updatedBy === params.authorId) {
        baseVersion = parsed.baseVersion;
        baseUpdatedBy = parsed.baseUpdatedBy;
      } else {
        baseVersion = prevVersion;
        baseUpdatedBy = parsed.updatedBy;
      }
    } catch {
      // ignore malformed cell
    }
  }
  if (typeof params.baseVersion === "number") {
    baseVersion = params.baseVersion;
    baseUpdatedBy = params.baseUpdatedBy;
  }
  const version = prevVersion + 1;
  const payload = {
    __hq2TableCell: true,
    ...(baseUpdatedBy !== undefined ? { baseUpdatedBy } : {}),
    baseVersion,
    colId: params.colId,
    rowId: params.rowId,
    tableId: params.tableId,
    updatedAt: params.updatedAt ?? new Date().toISOString(),
    updatedBy: params.authorId,
    value: params.value,
    version,
  };
  doc.transact(() => {
    cellsMap.set(key, JSON.stringify(payload));
  }, `cell:${params.authorId}`);
  return { key, version };
}
